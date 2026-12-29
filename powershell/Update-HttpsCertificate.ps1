#requires -Version 5.1
#requires -RunAsAdministrator
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$DnsName,[ValidateSet('Pfx','Store')][string]$CertificateMode='Pfx',[string]$PfxPath,[Security.SecureString]$PfxPassword,[string]$CertificateThumbprint,[string]$ResultFile)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Platform-InstallSupport.ps1')
. (Join-Path $PSScriptRoot 'Platform-Identity.ps1')
. (Join-Path $PSScriptRoot 'Platform-UpdateSupport.ps1')
$Root=[IO.Path]::GetFullPath($Root).TrimEnd('\');$private=Join-Path $Root 'data\private';$configFile=Join-Path $private 'server.json'
$config=Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json
$taskName=Get-FlytimpTaskName -Root $Root;$task=Get-ScheduledTask -TaskName $taskName
$node=$task.Actions.Execute
if(-not $node -or [IO.Path]::GetFileName($node) -ne 'node.exe'){throw 'The installed startup task does not use Node.js.'}
if($config.publicUrl -and ([Uri]$config.publicUrl).DnsSafeHost -ne $DnsName){throw 'Renewal must retain the configured console hostname. Change the console address separately with identity providers disabled.'}
$certificate=if($CertificateMode -eq 'Store'){Read-FlytimpStoreCertificate -Thumbprint $CertificateThumbprint -DnsName $DnsName}else{Read-FlytimpPfx -Path $PfxPath -Password $PfxPassword -DnsName $DnsName}
Protect-FlytimpDirectory $private
$work=Join-Path $private ('https-renewal-'+[Guid]::NewGuid().ToString('N'));$checkPrivate=Join-Path $work 'data\private'
New-Item -ItemType Directory -Path $checkPrivate -Force | Out-Null
Protect-FlytimpDirectory $work
$accepted=$false;$installedPfx=Join-Path $private ('https-current-'+[Guid]::NewGuid().ToString('N')+'.pfx')
$changed=$false;$stopped=$false;$restored=$false;$candidate=Join-Path $work 'https.pfx'
$mutexName='Global\FLYTIMP-Install-'+([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($Root.ToLowerInvariant())))).Replace('-','')
$mutex=New-Object Threading.Mutex($false,$mutexName);$held=$false
try{
    try{$held=$mutex.WaitOne(0)}catch [Threading.AbandonedMutexException]{$held=$true};if(-not $held){throw 'Another installer or certificate renewal is using this directory.'}
    Write-FlytimpInstallStage $private 'HTTPS renewal' 'Preparing and validating the replacement certificate.'
    if($CertificateMode -eq 'Store'){$pass=[Guid]::NewGuid().ToString('N')+[Guid]::NewGuid().ToString('N');Export-PfxCertificate -Cert $certificate -FilePath $candidate -Password (ConvertTo-SecureString $pass -AsPlainText -Force) | Out-Null}
    else{Copy-Item -LiteralPath $PfxPath -Destination $candidate;$pass='';if($PfxPassword){$pointer=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($PfxPassword);try{$pass=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)}}}
    $replacement=$config | Select-Object *;$replacement.pfx=$candidate;$replacement.passphrase=$pass;$pass=$null
    $utf8=New-Object Text.UTF8Encoding($false)
    [IO.File]::WriteAllText((Join-Path $checkPrivate 'server.json'),($replacement | ConvertTo-Json),$utf8)
    [IO.File]::WriteAllBytes((Join-Path $checkPrivate 'https-public.cer'),$certificate.RawData)
    & $node (Join-Path $Root 'tools\verify-installation.mjs') certificate $work $DnsName
    if($LASTEXITCODE -ne 0){throw 'The replacement certificate did not pass validation. The running service is unchanged.'}
    Copy-Item -LiteralPath $configFile -Destination (Join-Path $work 'previous-server.json')
    Copy-Item -LiteralPath (Join-Path $private 'https-public.cer') -Destination (Join-Path $work 'previous-public.cer')
    & $node --no-warnings (Join-Path $Root 'tools\verify-installation.mjs') idle $Root
    if($LASTEXITCODE -ne 0){throw 'Platform work is active. Wait for jobs and updates to finish before renewing HTTPS.'}
    Write-FlytimpInstallStage $private 'HTTPS renewal' 'Restarting the service with the replacement certificate.'
    Disable-ScheduledTask -TaskName $taskName | Out-Null
    $stopped=$true;Stop-ScheduledTask -TaskName $taskName
    for($attempt=0;$attempt -lt 20;$attempt++){if(-not(Get-NetTCPConnection -LocalPort $config.port -State Listen -ErrorAction SilentlyContinue)){break};Start-Sleep -Milliseconds 500}
    if(Get-NetTCPConnection -LocalPort $config.port -State Listen -ErrorAction SilentlyContinue){throw 'The HTTPS listener did not stop. No certificate files were replaced.'}
    & $node --no-warnings (Join-Path $Root 'tools\verify-installation.mjs') idle $Root
    if($LASTEXITCODE -ne 0){throw 'New platform work appeared while stopping. Certificate replacement was cancelled.'}
    Move-Item -LiteralPath $candidate -Destination $installedPfx
    $replacement.pfx=$installedPfx
    [IO.File]::WriteAllText((Join-Path $checkPrivate 'server.json'),($replacement | ConvertTo-Json),$utf8)
    $changed=$true
    Copy-Item -LiteralPath (Join-Path $checkPrivate 'server.json') -Destination $configFile -Force
    Copy-Item -LiteralPath (Join-Path $checkPrivate 'https-public.cer') -Destination (Join-Path $private 'https-public.cer') -Force
    Enable-ScheduledTask -TaskName $taskName | Out-Null;Start-ScheduledTask -TaskName $taskName
    & $node (Join-Path $Root 'tools\verify-installation.mjs') health $Root $DnsName
    if($LASTEXITCODE -ne 0){throw 'HTTPS did not pass health verification with the replacement certificate.'}
    $accepted=$true
    Remove-FlytimpRetiredHttps $private $installedPfx
    Write-FlytimpInstallStage $private 'Complete' 'HTTPS certificate replaced and verified; superseded private material removed.'
}catch{
    if($changed -and -not $accepted){
        Stop-ScheduledTask -TaskName $taskName
        for($attempt=0;$attempt -lt 20;$attempt++){if(-not(Get-NetTCPConnection -LocalPort $config.port -State Listen -ErrorAction SilentlyContinue)){break};Start-Sleep -Milliseconds 500}
        Copy-Item -LiteralPath (Join-Path $work 'previous-server.json') -Destination $configFile -Force
        Copy-Item -LiteralPath (Join-Path $work 'previous-public.cer') -Destination (Join-Path $private 'https-public.cer') -Force
        $restored=$true
    }
    if($stopped){Enable-ScheduledTask -TaskName $taskName | Out-Null;Start-ScheduledTask -TaskName $taskName}
    Write-FlytimpInstallStage $private 'Failed' $(if($accepted){'The new HTTPS certificate passed verification, but retired material cleanup needs host review.'}else{'Certificate renewal stopped. Review the protected renewal evidence if rollback could not finish.'})
    throw
}finally{
    if($ResultFile){[IO.File]::WriteAllText($ResultFile,(@{accepted=$accepted;restored=$restored;changed=$changed;stopped=$stopped}|ConvertTo-Json -Compress),(New-Object Text.UTF8Encoding($false)))}
    if((-not $changed -or $restored) -and (Test-Path -LiteralPath $installedPfx)){Remove-Item -LiteralPath $installedPfx -Force}
    if(($accepted -or -not $changed -or $restored) -and (Test-Path -LiteralPath $work)){if(-not [IO.Path]::GetFullPath($work).StartsWith($private+'\https-renewal-',[StringComparison]::OrdinalIgnoreCase)){throw 'Renewal cleanup path escaped private directory.'};Remove-Item -LiteralPath $work -Recurse -Force}
    $certificate.Dispose();if($held){$mutex.ReleaseMutex()};$mutex.Dispose()}
