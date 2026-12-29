#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$Root,
    [string]$Source,
    [string]$DnsName=$env:COMPUTERNAME,
    [string]$IpAddress,
    [ValidateRange(1,65535)][int]$Port=8443,
    [string[]]$AllowedNetworks,
    [ValidateSet('Pfx','Store','Lab')][string]$CertificateMode='Pfx',
    [string]$PfxPath,
    [string]$CertificateThumbprint,
    [Security.SecureString]$PfxPassword,
    [switch]$SkipRuntime,
    [switch]$CheckOnly
)
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
if(-not $Source){$Source=Split-Path $PSScriptRoot -Parent}
$Source=[IO.Path]::GetFullPath($Source).TrimEnd('\')
if(-not $Root){$Root=$Source}
. (Join-Path $PSScriptRoot 'Platform-InstallSupport.ps1')
. (Join-Path $PSScriptRoot 'Platform-Identity.ps1')
$version=(Get-Content -LiteralPath (Join-Path $Source 'package.json') -Raw | ConvertFrom-Json).version
$checks=@()
try{
    $Root=Test-FlytimpInstallInput -Root $Root -DnsName $DnsName -Port $Port -AllowedNetworks $AllowedNetworks -IpAddress $IpAddress -SkipScope
    $facts=Get-FlytimpServerFacts $Root $Source $Port $DnsName $SkipRuntime
    $checks=@(Get-FlytimpInstallChecks $Root $DnsName $Port $CertificateMode $version $facts)
    try{Test-FlytimpManagementScope $AllowedNetworks}
    catch{$checks+=[pscustomobject]@{id='scope';label='Management scope';state='blocked';observed=$_.Exception.Message;nextStep='Supply the management addresses with -AllowedNetworks.'}}
}catch{
    $checks=@([pscustomobject]@{id='input';label='Setup';state='blocked';observed=$_.Exception.Message;nextStep='Check the settings and extracted release.'})
}
$blocked=@($checks | Where-Object state -eq blocked)
if($CheckOnly){
    foreach($row in $checks){
        Write-Host "[$($row.state)] $($row.label): $($row.observed) $($row.nextStep)"
        Write-Output $row
    }
    if($blocked.Count){exit 1}
    exit 0
}
if($blocked.Count){throw (($blocked | ForEach-Object {"$($_.label): $($_.observed) $($_.nextStep)"}) -join [Environment]::NewLine)}
$private=Join-Path $Root 'data\private';$stateFile=Join-Path $private 'install-state.json'
$taskName=$facts.TaskName
$certificate=$null
if($CertificateMode -eq 'Pfx'){$certificate=Read-FlytimpPfx -Path $PfxPath -Password $PfxPassword -DnsName $DnsName}
if($CertificateMode -eq 'Store'){$certificate=Read-FlytimpStoreCertificate -Thumbprint $CertificateThumbprint -DnsName $DnsName}
$mutexName='Global\FLYTIMP-Install-'+([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($Root.ToLowerInvariant())))).Replace('-','')
$mutex=New-Object Threading.Mutex($false,$mutexName);$held=$false
try{
    try{$held=$mutex.WaitOne(0)}catch [Threading.AbandonedMutexException]{$held=$true}
    if(-not $held){throw 'Another installer is working on this directory.'}
    # Re-read volatile facts after acquiring the lock. Never act on the wizard snapshot.
    $current=Get-FlytimpLocalFacts $Root $Source $Port
    $localChecks=Get-FlytimpInstallChecks $Root $DnsName $Port $CertificateMode $version $current
    $conflicts=@($localChecks | Where-Object {$_.id -in @('folder','task','port') -and $_.state -eq 'blocked'})
    if($conflicts.Count){throw (($conflicts | ForEach-Object {"$($_.observed) $($_.nextStep)"}) -join [Environment]::NewLine)}
    if($current.TaskName -ne $taskName){throw 'The startup task changed. Check this server again.'}
    if($current.Listeners.Count){
        $owner=($localChecks | Where-Object id -eq port).observed
        $node=Join-Path $Root 'runtime\node-v24.14.0-win-x64\node.exe'
        $idle={Test-FlytimpIdle $node $Root}
        if(-not (Test-FlytimpRetryListener $current $idle)){throw "$owner Work is active or could not be verified. Wait and check again."}
        $latest=Get-FlytimpLocalFacts $Root $Source $Port
        $latestFolder=Get-FlytimpInstallChecks $Root $DnsName $Port $CertificateMode $version $latest | Where-Object id -eq folder
        if($latestFolder.state -eq 'blocked' -or $latest.PortUnknown -or $latest.TaskName -ne $taskName -or -not (Test-FlytimpRetryListener $latest {$true}) -or
            $latest.Listeners[0].Id -ne $current.Listeners[0].Id){throw "$owner The listener or task changed. Check again."}
        Stop-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction Stop
        for($attempt=0;$attempt -lt 20;$attempt++){
            Start-Sleep -Milliseconds 250
            if(-not (Get-NetTCPConnection -ErrorAction Stop | Where-Object {$_.LocalPort -eq $Port -and $_.State -eq 'Listen'})){break}
        }
        if($attempt -eq 20){throw "$owner Port did not become free. Check again."}
    }
    New-Item -ItemType Directory -Path $private -Force | Out-Null
    & icacls.exe $Root /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
    if($LASTEXITCODE -ne 0){throw 'Could not secure the installation directory.'}
    $installState=@{status='installing';version=$version;dnsName=$DnsName;port=$Port;certificateMode=$CertificateMode;allowedNetworks=@($AllowedNetworks);ipAddress=$IpAddress;startedAt=[DateTime]::UtcNow.ToString('o')}
    $installState | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding UTF8
    Write-FlytimpInstallStage $private 'Verify' 'Checking release files before installation.'
    $manifest=Test-FlytimpInstallSource -Source $Source
    if($Root -ne $Source){
        if(-not $manifest){throw 'The graphical installer requires the complete FLYTIMP release asset with its manifest.'}
        foreach($entry in $manifest.files){$target=Join-Path $Root $entry.path;New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null;Copy-Item -LiteralPath (Join-Path $Source $entry.path) -Destination $target -Force}
        Copy-Item -LiteralPath (Join-Path $Source 'release-manifest.json') -Destination $Root -Force
    }
    [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
    $runtime=Join-Path $Root 'runtime';New-Item -ItemType Directory -Path $runtime -Force | Out-Null
    $nodeVersion='24.14.0';$nodeDir=Join-Path $runtime ('node-v'+$nodeVersion+'-win-x64');$node=Join-Path $nodeDir 'node.exe'
    Write-FlytimpInstallStage $private 'Node.js' ('Preparing isolated Node.js '+$nodeVersion+'.')
    # An interrupted extraction can leave a damaged file. The archive then replaces it.
    $works=$false
    if(Test-Path -LiteralPath $node){try{$works=(& $node --version) -eq ('v'+$nodeVersion)}catch{}}
    if(-not $works){
        $name='node-v'+$nodeVersion+'-win-x64.zip';$zip=Join-Path $runtime $name
        . (Join-Path $PSScriptRoot 'RuntimeIntegrity.ps1')
        $nodePin=(Get-FactoryRuntimeLock).node.$nodeVersion
        if(-not $nodePin){throw 'The selected Node.js version has no reviewed runtime pin.'}
        Get-FactoryPinnedArchive $zip $nodePin.url $nodePin.sha256
        Expand-Archive -LiteralPath $zip -DestinationPath $runtime -Force
    }
    if((& $node --version) -ne ('v'+$nodeVersion)){throw 'The isolated Node.js version is incorrect.'}
    $env:PATH=$nodeDir+';'+$env:PATH
    Write-FlytimpInstallStage $private 'Dependencies' 'Checking bundled application dependencies.'
    Push-Location -LiteralPath $Root
    try{
        if($manifest){& $node tools/verify-installation.mjs dependencies $Root;if($LASTEXITCODE -ne 0){throw 'Bundled dependency verification failed. Download a complete release again.'}}
        else{& (Join-Path $nodeDir 'npm.cmd') ci --omit=dev --no-fund --no-audit;if($LASTEXITCODE -ne 0){throw 'npm dependency installation failed.'}}
    }finally{Pop-Location}
    if(-not $SkipRuntime){Write-FlytimpInstallStage $private 'Packaging tools' 'Installing Evergreen, IntuneWin32App, PSADT and the Intune content tool.';& (Join-Path $Root 'powershell\Initialize-Runtime.ps1') -Root $Root}
    Write-FlytimpInstallStage $private 'HTTPS' 'Validating the certificate and configuring the HTTPS listener.'
    $serverFile=Join-Path $private 'server.json'
    if(-not(Test-Path -LiteralPath $serverFile)){
        $pfx=Join-Path $private 'https.pfx'
        if($CertificateMode -in @('Lab','Store')){
          if($CertificateMode -eq 'Lab'){
            $san='2.5.29.17={text}DNS='+$DnsName;if($IpAddress){$san+='&IPAddress='+$IpAddress}
            $certificate=New-SelfSignedCertificate -Subject ('CN='+$DnsName) -TextExtension @($san,'2.5.29.37={text}1.3.6.1.5.5.7.3.1') -CertStoreLocation 'Cert:\LocalMachine\My' -FriendlyName 'FLYTIMP lab HTTPS' -NotAfter (Get-Date).AddYears(1) -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -KeyExportPolicy Exportable
          }
            $random=New-Object byte[] 32;$rng=[Security.Cryptography.RandomNumberGenerator]::Create();try{$rng.GetBytes($random)}finally{$rng.Dispose()};$pass=[Convert]::ToBase64String($random)
            try{Export-PfxCertificate -Cert $certificate -FilePath $pfx -Password (ConvertTo-SecureString $pass -AsPlainText -Force) | Out-Null}catch{throw 'The selected certificate private key cannot be exported for the Node HTTPS listener. Choose an exportable certificate or a PFX.'}
        }else{
            Copy-Item -LiteralPath $PfxPath -Destination $pfx -Force
            $pass=''
            if($PfxPassword){$pointer=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($PfxPassword);try{$pass=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)}}
        }
        [IO.File]::WriteAllBytes((Join-Path $private 'https-public.cer'),$certificate.RawData)
        $pendingConfig=Join-Path $private 'server.pending.json'
        [IO.File]::WriteAllText($pendingConfig,(@{host='0.0.0.0';port=$Port;pfx=$pfx;passphrase=$pass;publicUrl=('https://'+$DnsName+':'+$Port)} | ConvertTo-Json),(New-Object Text.UTF8Encoding($false)))
        $pass=$null
    }
    & $node (Join-Path $Root 'tools\verify-installation.mjs') certificate $Root $DnsName $IpAddress
    if($LASTEXITCODE -ne 0){throw 'Certificate validation failed. Check the DNS/IP names, certificate validity and PFX compatibility, then choose the corrected PFX and retry.'}
    if($pendingConfig){Move-Item -LiteralPath $pendingConfig -Destination $serverFile -Force}
    Write-FlytimpInstallStage $private 'Service' 'Registering the startup task and scoped firewall rule.'
    $action=New-ScheduledTaskAction -Execute $node -Argument ('"'+(Join-Path $Root 'server\index.js')+'"') -WorkingDirectory $Root
    $trigger=New-ScheduledTaskTrigger -AtStartup
    $principal=New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    # The interactive HTTP server and its helpers must not inherit the background default (7).
    $settings.Priority=4
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'FLYTIMP application delivery and packaging worker' -Force | Out-Null
    $firewallName=$taskName+'-HTTPS'
    if(Get-NetFirewallRule -Name $firewallName -ErrorAction SilentlyContinue){Set-NetFirewallRule -Name $firewallName -Enabled True -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -RemoteAddress $AllowedNetworks -Program $node | Out-Null}
    else{New-NetFirewallRule -Name $firewallName -DisplayName 'FLYTIMP HTTPS' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -RemoteAddress $AllowedNetworks -Program $node | Out-Null}
    Start-ScheduledTask -TaskName $taskName
    Write-FlytimpInstallStage $private 'Health' 'Waiting for the HTTPS service and checking its certificate and version.'
    & $node (Join-Path $Root 'tools\verify-installation.mjs') health $Root $DnsName
    if($LASTEXITCODE -ne 0){throw 'The HTTPS health check did not pass. Inspect data/private/installation.log and the startup task before retrying.'}
    $installState.status='completed';$installState.completedAt=[DateTime]::UtcNow.ToString('o');$installState | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding UTF8
    Write-FlytimpInstallStage $private 'Complete' ('Open https://'+$DnsName+':'+$Port+' and continue guided browser setup. Initial credentials: '+(Join-Path $private 'first-login.txt'))
}catch{
    if($held -and $installState){$installState.status='failed';$installState.failedAt=[DateTime]::UtcNow.ToString('o');$installState | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding UTF8;Write-FlytimpInstallStage $private 'Failed' 'Setup stopped. Correct the reported issue and retry with the same installation settings.'}
    throw
}finally{if($certificate){$certificate.Dispose()};if($held){$mutex.ReleaseMutex()};$mutex.Dispose()}
