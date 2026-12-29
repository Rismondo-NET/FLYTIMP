# Shared validation and installation helpers for guided and unattended setup.
Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security') -Force
Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Utility') -Force
function Test-FlytimpManagementScope([string[]]$AllowedNetworks) {
    if(-not $AllowedNetworks.Count){throw 'Specify at least one management IP address or CIDR network.'}
    foreach($network in $AllowedNetworks){
        $parts=$network.Trim().Split('/');$address=$null;$prefix=0
        if($parts.Count -gt 2 -or -not [Net.IPAddress]::TryParse($parts[0],[ref]$address)){throw "Invalid management network: $network"}
        if($address.Equals([Net.IPAddress]::Any) -or $address.Equals([Net.IPAddress]::IPv6Any)){throw 'Specify the actual management subnet, not an unspecified address.'}
        if($parts.Count -eq 2 -and (-not [int]::TryParse($parts[1],[ref]$prefix) -or $prefix -lt 1 -or $prefix -gt $(if($address.AddressFamily -eq 'InterNetwork'){32}else{128}))){throw 'Use an explicit management subnet; all-address /0 firewall access is not supported by setup.'}
    }
}
function Test-FlytimpInstallInput {
    param([string]$Root,[string]$DnsName,[int]$Port,[string[]]$AllowedNetworks,[string]$IpAddress,[switch]$SkipScope)
    if($Root -notmatch '^[A-Za-z]:\\' -or $Root -match '[<>"|?*]' -or [IO.Path]::GetFullPath($Root).TrimEnd('\').Length -lt 4){throw 'Choose an absolute local installation folder, not a drive root or network share.'}
    $full=[IO.Path]::GetFullPath($Root).TrimEnd('\')
    foreach($reserved in @($env:WINDIR,$env:ProgramFiles,${env:ProgramFiles(x86)},$env:USERPROFILE)){
        if($reserved -and $full.Equals($reserved.TrimEnd('\'),[StringComparison]::OrdinalIgnoreCase)){throw 'Choose a dedicated installation folder.'}
    }
    if($DnsName.Length -gt 253 -or $DnsName -notmatch '^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$' -or @($DnsName.Split('.') | Where-Object {$_.Length -gt 63 -or $_ -notmatch '^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$'}).Count){throw 'Enter the DNS hostname staff will use, without https:// or a port.'}
    if($Port -lt 1 -or $Port -gt 65535){throw 'HTTPS port must be between 1 and 65535.'}
    if(-not $SkipScope){Test-FlytimpManagementScope $AllowedNetworks}
    if($IpAddress){$parsed=$null;if(-not [Net.IPAddress]::TryParse($IpAddress,[ref]$parsed)){throw 'The optional certificate IP address is invalid.'}}
    $cursor=$full
    while($cursor){if(Test-Path -LiteralPath $cursor){if((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Install into a local folder without junctions or symbolic links.'}};$parent=Split-Path -Parent $cursor;if($parent -eq $cursor){break};$cursor=$parent}
    return $full
}
function Read-FlytimpPfx {
    param([string]$Path,[Security.SecureString]$Password,[string]$DnsName)
    if(-not(Test-Path -LiteralPath $Path -PathType Leaf)){throw 'Choose a PFX certificate file.'}
    $cert=New-Object Security.Cryptography.X509Certificates.X509Certificate2
    try{$cert.Import($Path,$Password,[Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet)}catch{$cert.Dispose();throw 'The PFX could not be opened. Check its password and format.'}
    $chainCertificates=New-Object Security.Cryptography.X509Certificates.X509Certificate2Collection
    try{
        $plain='';if($Password){$pointer=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($Password);try{$plain=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)}}
        $chainCertificates.Import($Path,$plain,[Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet);$plain=$null
        Test-FlytimpCertificate -Certificate $cert -DnsName $DnsName -ExtraCertificates $chainCertificates;return $cert
    }catch{$cert.Dispose();throw}finally{$plain=$null;foreach($item in $chainCertificates){$item.Dispose()}}
}
function Test-FlytimpCertificate {
    param($Certificate,[string]$DnsName,$ExtraCertificates)
    $cert=$Certificate
        if(-not $cert.HasPrivateKey){throw 'The PFX must include its private key.'}
        if($cert.NotBefore -gt (Get-Date) -or $cert.NotAfter -le (Get-Date).AddDays(1)){throw 'The certificate is not valid yet, expired, or expires within one day.'}
        $eku=@($cert.Extensions | Where-Object {$_.Oid.Value -eq '2.5.29.37'})
        if($eku.Count -and -not @($eku[0].EnhancedKeyUsages | Where-Object {$_.Value -eq '1.3.6.1.5.5.7.3.1'}).Count){throw 'The certificate must permit Server Authentication.'}
        $names=@();$san=@($cert.Extensions | Where-Object {$_.Oid.Value -eq '2.5.29.17'})
        if($san.Count){
            $bytes=$san[0].RawData;$offset=1
            $readLength={param([byte[]]$Data,[ref]$At) $n=[int]$Data[$At.Value];$At.Value++;if($n -band 128){$count=$n -band 127;if($count -lt 1 -or $count -gt 4){throw 'Invalid certificate name encoding.'};$n=0;for($i=0;$i -lt $count;$i++){$n=($n -shl 8) -bor $Data[$At.Value];$At.Value++}};return $n}
            $null=& $readLength $bytes ([ref]$offset)
            while($offset -lt $bytes.Length){$tag=$bytes[$offset];$offset++;$length=& $readLength $bytes ([ref]$offset);if($length -lt 0 -or $offset+$length -gt $bytes.Length){throw 'Invalid certificate name encoding.'};if($tag -eq 130){$names+=@([Text.Encoding]::ASCII.GetString($bytes,$offset,$length))};$offset+=$length}
        }else{$names+=@($cert.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::DnsName,$false))}
        $matched=@($names | Where-Object {$_ -ieq $DnsName -or ($_.StartsWith('*.') -and $DnsName -match ('^[^.]+\.'+[regex]::Escape($_.Substring(2))+'$'))})
        if(-not $matched.Count){throw 'The PFX certificate does not cover the selected console DNS name.'}
        $chain=New-Object Security.Cryptography.X509Certificates.X509Chain
        try{
            $chain.ChainPolicy.RevocationMode=[Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck
            $chain.ChainPolicy.VerificationFlags=[Security.Cryptography.X509Certificates.X509VerificationFlags]::AllowUnknownCertificateAuthority
            if($ExtraCertificates){$chain.ChainPolicy.ExtraStore.AddRange($ExtraCertificates)}
            $valid=$chain.Build($cert)
            $errors=@($chain.ChainStatus | Where-Object {$_.Status -notin @('NoError','UntrustedRoot')})
            if(-not $valid -or $errors.Count){throw 'The certificate chain is incomplete or invalid. Include the issuing chain in the PFX or install the required CA certificates through your approved trust process.'}
        }finally{$chain.Dispose()}

}
function Read-FlytimpStoreCertificate {
    param([string]$Thumbprint,[string]$DnsName)
    if($Thumbprint -notmatch '^[A-Fa-f0-9]{40,64}$'){throw 'Select a certificate from LocalMachine\My.'}
    $cert=Get-Item -LiteralPath ('Cert:\LocalMachine\My\'+$Thumbprint)
    Test-FlytimpCertificate -Certificate $cert -DnsName $DnsName
    return $cert
}
function Test-FlytimpInstallSource {
    param([string]$Source)
    foreach($required in @('package.json','package-lock.json','server\index.js','powershell\Initialize-Runtime.ps1')){if(-not(Test-Path -LiteralPath (Join-Path $Source $required) -PathType Leaf)){throw 'Choose the complete extracted FLYTIMP release.'}}
    $manifestFile=Join-Path $Source 'release-manifest.json'
    if(-not(Test-Path -LiteralPath $manifestFile)){return $null}
    $manifest=Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json
    if($manifest.dirty -ne $false -or $manifest.version -ne (Get-Content (Join-Path $Source 'package.json') -Raw | ConvertFrom-Json).version){throw 'Release manifest identity is invalid.'}
    $seen=New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach($entry in $manifest.files){
        if($entry.path -notmatch '^(server/|public/|powershell/|catalog/|docs/|test/|tools/|node_modules/|package\.json$|package-lock\.json$|README\.md$|CONTRIBUTING\.md$|SECURITY\.md$|\.gitignore$|Setup\.cmd$)' -or $entry.path -match '[\\:\x00-\x1f<>"|?*]' -or @($entry.path.Split('/') | Where-Object {$_ -in @('','..','.') -or $_ -match '[. ]$'}).Count -or -not $seen.Add($entry.path)){throw 'Release manifest contains an unsafe or duplicate path.'}
        $file=Join-Path $Source $entry.path
        if(-not(Test-Path -LiteralPath $file -PathType Leaf) -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $entry.sha256){throw ('Release file verification failed: '+$entry.path)}
        $current=Get-Item -LiteralPath $file -Force
        if($current.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Release files cannot be symbolic links.'}
        $current=$current.Directory
        while($current -and $current.FullName.Length -ge $Source.TrimEnd('\').Length){if($current.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Release files cannot be symbolic links.'};$current=$current.Parent}
    }
    foreach($required in @('package.json','package-lock.json','server/index.js','powershell/Initialize-Runtime.ps1','tools/verify-installation.mjs')){if(-not $seen.Contains($required)){throw ('Release manifest is incomplete: '+$required)}}
    return $manifest
}
function Write-FlytimpInstallStage {
    param([string]$Private,[string]$Stage,[string]$Message)
    $record=[ordered]@{at=[DateTime]::UtcNow.ToString('o');stage=$Stage;message=$Message}
    $record | ConvertTo-Json -Compress | Add-Content -LiteralPath (Join-Path $Private 'installation.log') -Encoding UTF8
    Write-Output ($Stage+': '+$Message)
}

function Read-FlytimpInstallState([string]$Root) {
    $file=Join-Path $Root 'data\private\install-state.json'
    if(Test-Path -LiteralPath $file){
        try{$receipt=Get-Content -LiteralPath $file -Encoding UTF8 -Raw | ConvertFrom-Json}
        catch{throw 'Cannot read the setup receipt. Check the installation folder.'}
        if($receipt.status -notin @('failed','installing','completed') -or -not $receipt.version -or
            -not $receipt.dnsName -or ($receipt.port -as [int]) -lt 1 -or ($receipt.port -as [int]) -gt 65535 -or $receipt.certificateMode -notin @('Pfx','Store','Lab')){
            throw 'Invalid setup receipt. Check the destination or choose a new folder.'
        }
        return $receipt
    }
}

# Until the HTTPS configuration or the database exists, no earlier answer is in use.
function Test-FlytimpConfigured([string]$Root) {
    return (Test-Path -LiteralPath (Join-Path $Root 'data\factory.sqlite')) -or (Test-Path -LiteralPath (Join-Path $Root 'data\private\server.json'))
}

# Windows PowerShell 5.1 turns redirected error output of a program into an exception, so only the
# exit code decides here.
function Test-FlytimpIdle([string]$Node,[string]$Root) {
    $ErrorActionPreference='Continue'
    try{
        & $Node --no-warnings (Join-Path $Root 'tools\verify-installation.mjs') idle $Root 2>&1 | Out-Null
        return $LASTEXITCODE -eq 0
    }catch{return $false}
}

function Test-FlytimpRetryListener($Facts,[scriptblock]$Idle) {
    if($Facts.PortUnknown -or $Facts.Folder -ne 'interrupted' -or $Facts.State.status -notin @('failed','installing') -or
        $Facts.Task -ne 'own' -or $Facts.Listeners.Count -ne 1 -or -not $Facts.Listeners[0].Own){return $false}
    $result=& $Idle
    return $result -is [bool] -and $result
}

function Get-FlytimpInstallChecks {
    param($Root,$DnsName,$Port,$CertificateMode,$Version,$Facts)
    function Result($id,$label,$state,$observed,$nextStep=''){
        [pscustomobject][ordered]@{id=$id;label=$label;state=$state;observed=$observed;nextStep=$nextStep}
    }
    if($Facts.Admin){Result admin 'Administrator' passed 'Elevated'}
    else{Result admin 'Administrator' blocked 'No elevation' 'Run setup as a local administrator.'}
    if($Facts.Desktop64){Result shell 'PowerShell' passed 'x64 Windows PowerShell'}
    else{Result shell 'PowerShell' blocked "$($Facts.Shell) $($Facts.Architecture)" 'Use x64 Windows PowerShell 5.1 on x64 Windows.'}
    $system=if($Facts.Server){
        if($Facts.Build -ge 26100){'Windows Server 2025'}elseif($Facts.Build -ge 20348){'Windows Server 2022'}
    }elseif($null -ne $Facts.Server -and $Facts.Build -ge 22000){'Windows 11'}
    if($system){Result windows Windows passed "$system (build $($Facts.Build))"}
    else{Result windows Windows blocked "Unsupported or unknown Windows build $($Facts.Build)" 'Use Windows Server 2022/2025 or Windows 11.'}
    $space=if($null -eq $Facts.Free){"Cannot read free space for $Root"}else{'{0:N1} GiB free for {1}' -f ($Facts.Free/1GB),$Root}
    if($Facts.Free -ge 10GB){Result disk 'Free space' passed $space}
    else{Result disk 'Free space' blocked $space 'Choose a local drive with at least 10 GiB free.'}
    $saved=$Facts.State
    switch($Facts.Folder){
        new {Result folder Destination passed "$Root is available."}
        installed {Result folder Destination blocked "$Root is already installed." 'Use Settings > Platform updates.'}
        interrupted {
            $description="Interrupted release $($saved.version), $($saved.dnsName):$($saved.port), $($saved.certificateMode)"
            if($null -ne $saved.allowedNetworks){
                $description+=", management networks $($saved.allowedNetworks -join ', ')"
            }
            if($null -ne $saved.ipAddress){
                $recordedIp=if($saved.ipAddress){$saved.ipAddress}else{'none'}
                $description+=", certificate IP $recordedIp"
            }
            if($Facts.Configured -and ($saved.version -ne $Version -or $saved.dnsName -ne $DnsName -or $saved.port -ne $Port -or ($CertificateMode -and $saved.certificateMode -ne $CertificateMode))){
                Result folder Destination blocked $description 'Resume with the recorded release, hostname, port and certificate choice.'
            }else{Result folder Destination warning $description 'Review the restored settings before retrying.'}
        }
        default {Result folder Destination blocked "$Root contains other files or could not be inspected." 'Choose an empty local folder.'}
    }
    if($Facts.Task -eq 'none'){Result task 'Startup task' passed 'No existing platform task.'}
    elseif($Facts.Task -eq 'own' -and $Facts.Folder -eq 'interrupted'){Result task 'Startup task' passed "$($Facts.TaskName) belongs to $Root."}
    elseif($Facts.Task -eq 'own' -and $Facts.Folder -eq 'new'){Result task 'Startup task' passed "$($Facts.TaskName) is left from a deleted installation in $Root. Setup replaces it."}
    elseif($Facts.TaskOwner -and $Facts.TaskOwnerGone){Result task 'Startup task' blocked "Startup task $($Facts.TaskName) belongs to $($Facts.TaskOwner), which no longer exists." 'Choose that folder. Setup then replaces the old task.'}
    elseif($Facts.TaskOwner){Result task 'Startup task' blocked "Startup task $($Facts.TaskName) belongs to $($Facts.TaskOwner)." 'Choose that folder to finish its setup with its release. If it already runs, use Settings > Platform updates in its console.'}
    else{Result task 'Startup task' blocked "Startup task $($Facts.TaskName) could not be matched to $Root. $($Facts.TaskNote)".Trim() 'Check this task in Task Scheduler. Use Platform updates for an existing installation.'}
    if($Facts.PortUnknown){Result port HTTPS blocked "Could not inspect port $Port." 'Check Windows networking permissions.'}
    elseif(-not $Facts.Listeners.Count){Result port HTTPS passed "Port $Port is free."}
    else{
        $owners=($Facts.Listeners | ForEach-Object {"$($_.Name) (ID $($_.Id))"}) -join ', '
        $description="Port $Port is in use by $owners."
        if(Test-FlytimpRetryListener $Facts {$true}){Result port HTTPS warning $description 'Setup will restart its own task only if platform work is idle.'}
        elseif($Facts.Folder -eq 'interrupted' -and $Facts.Configured){Result port HTTPS blocked $description "This setup already uses port $Port. Free the port, then check again."}
        else{Result port HTTPS blocked $description 'Choose another HTTPS port or wait for the port to become free.'}
    }
    if($Facts.Resolved){Result dns DNS passed "$DnsName resolves here."}
    else{Result dns DNS warning "$DnsName did not resolve here." 'Confirm DNS with your administrator before browser sign-in.'}
    foreach($download in $Facts.Downloads){
        if($download.Reachable){Result $download.Host Download passed "HTTPS reached $($download.Host)."}
        else{
            $level=if($download.Required){'blocked'}else{'warning'}
            Result $download.Host Download $level "No HTTPS answer from $($download.Host) within 8 seconds." 'Check DNS, firewall and proxy for this host and try again.'
        }
    }
}

function Get-FlytimpDownloadPlan($Root,$Source,$SkipRuntime) {
    . (Join-Path $PSScriptRoot 'RuntimeIntegrity.ps1')
    $lock=Get-FactoryRuntimeLock
    $runtime=Join-Path $Root 'runtime'
    function Cached($name,$hash){
        $path=Join-Path $runtime $name
        return (Test-Path -LiteralPath $path -PathType Leaf) -and (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -eq $hash
    }
    function Endpoint([uri]$url,$required){
        [pscustomobject]@{Host=$url.Host;Url=$url;Required=$required;Reachable=$false}
    }
    $pin=$lock.node.'24.14.0'
    if(-not (Test-Path -LiteralPath (Join-Path $runtime 'node-v24.14.0-win-x64\node.exe')) -and -not (Cached 'node-v24.14.0-win-x64.zip' $pin.sha256)){
        Endpoint $pin.url $true
    }
    if(-not (Test-Path -LiteralPath (Join-Path $Source 'release-manifest.json'))){Endpoint 'https://registry.npmjs.org/' $false}
    if($SkipRuntime){return}
    if(-not (Get-PackageProvider -Name NuGet -ListAvailable -ErrorAction SilentlyContinue | Where-Object {$_.Version -ge [version]'2.8.5.201'})){
        Endpoint 'https://cdn.oneget.org/providers/providers.masterList.feed.swidtag' $true
    }
    foreach($module in $lock.modules){
        if(-not (Cached ($module.name+'.'+$module.version+'.nupkg') $module.sha256) -or
            -not (Test-Path -LiteralPath (Join-Path $runtime ('Modules\'+$module.name+'\'+$module.version)))){
            Endpoint ('https://www.powershellgallery.com/api/v2/package/'+$module.name+'/'+$module.version) $true
            break
        }
    }
    # Keep the PSADT pin in Initialize-Runtime as the single source of truth.
    $initializer=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'Initialize-Runtime.ps1') -Raw
    if($initializer -notmatch "Get-FactoryPinnedArchive \`$archive '(https://[^']+)' '([a-fA-F0-9]{64})'"){throw 'Cannot determine the PSADT download. Extract the complete release again.'}
    $uri=$Matches[1];$hash=$Matches[2]
    $needsDefinitions=-not (Test-FactoryEvergreenApps (Join-Path $runtime 'EvergreenApps'))
    if(-not (Cached 'PSADT-4.1.8.zip' $hash)){Endpoint $uri $true}
    elseif($needsDefinitions){Endpoint 'https://github.com/' $true}
    Endpoint 'https://api.github.com/' $needsDefinitions
    if(-not (Cached 'IntuneWinAppUtil.exe' $lock.contentPrep.sha256)){Endpoint $lock.contentPrep.url $true}
}

# The host answered. Some download hosts refuse HEAD (the Gallery with 404), so only answers of a
# proxy or gateway in between count as unreachable.
function Test-FlytimpHostAnswer([int]$Status) {return $Status -notin @(407,502,503,504)}

function Get-FlytimpConnectivity($Facts,$DnsName) {
    Add-Type -AssemblyName System.Net.Http
    $handler=[Net.Http.HttpClientHandler]::new()
    if($handler.PSObject.Properties['SslProtocols']){$handler.SslProtocols=[Security.Authentication.SslProtocols]::Tls12}
    $client=[Net.Http.HttpClient]::new($handler)
    $client.DefaultRequestHeaders.UserAgent.ParseAdd('FLYTIMP-Setup/1.0')
    $client.Timeout=[TimeSpan]::FromSeconds(8)
    $pending=@()
    try{
        $dns=[Net.Dns]::GetHostAddressesAsync($DnsName)
        foreach($item in $Facts.Downloads){
            $request=[Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Head,$item.Url)
            $pending+=@{Item=$item;Request=$request;Task=$client.SendAsync($request)}
        }
        try{$null=[Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]](@($dns)+@($pending | ForEach-Object {$_.Task})),8500)}catch{}
        $Facts.Resolved=$dns.Status -eq 'RanToCompletion' -and $dns.Result.Length -gt 0
        foreach($probe in $pending){
            if($probe.Task.Status -eq 'RanToCompletion'){
                $response=$probe.Task.Result
                $probe.Item.Reachable=Test-FlytimpHostAnswer ([int]$response.StatusCode)
                $response.Dispose()
            }
        }
    }finally{foreach($probe in $pending){$probe.Request.Dispose()};$client.Dispose()}
}

function Get-FlytimpLocalFacts($Root,$Source,$Port) {
    $facts=@{Configured=$true;Folder='unknown';Task='unknown';Listeners=@();PortUnknown=$true}
    try{
        $facts.Configured=Test-FlytimpConfigured $Root
        $facts.State=Read-FlytimpInstallState $Root
        if($facts.State.status -in @('installing','failed')){$facts.Folder='interrupted'}
        elseif($facts.State -or $facts.Configured){$facts.Folder='installed'}
        elseif($Root -ne $Source -and (Test-Path -LiteralPath $Root) -and
            ((Test-Path -LiteralPath $Root -PathType Leaf) -or (Get-ChildItem -LiteralPath $Root -Force | Select-Object -First 1))){$facts.Folder='foreign'}
        else{$facts.Folder='new'}
    }catch{$facts.Folder='unknown'}
    $node=Join-Path $Root 'runtime\node-v24.14.0-win-x64\node.exe'
    try{
        $facts.TaskName=Get-FlytimpTaskName -Root $Root
        try{$tasks=@(Get-ScheduledTask -TaskName $facts.TaskName -ErrorAction Stop)}
        catch{if($_.FullyQualifiedErrorId -notlike 'CmdletizationQuery_NotFound*'){throw};$tasks=@()}
        if(-not $tasks.Count){$facts.Task='none'}
        elseif($tasks.Count -eq 1 -and $tasks[0].TaskPath -eq '\' -and @($tasks[0].Actions).Count -eq 1){
            $action=$tasks[0].Actions[0]
            if($action.Execute -eq $node -and $action.WorkingDirectory -eq $Root -and
                $action.Arguments -eq ('"'+(Join-Path $Root 'server\index.js')+'"')){
                $facts.Task='own'
                $facts.Running=$tasks[0].State -eq 'Running'
            }
        }
    }catch{
        $facts.Task='unknown';$facts.TaskNote=$_.Exception.Message
        if(-not $facts.TaskName){$facts.TaskName='FLYTIMP'}
        $facts.TaskOwner=Get-ScheduledTask -TaskName $facts.TaskName -ErrorAction SilentlyContinue | ForEach-Object {$_.Actions} |
            ForEach-Object {$_.WorkingDirectory} | Where-Object {$_ -and $_.TrimEnd('\') -ne $Root} | Select-Object -First 1
        $facts.TaskOwnerGone=$facts.TaskOwner -and -not (Test-Path -LiteralPath $facts.TaskOwner)
    }
    try{
        $owners=Get-NetTCPConnection -ErrorAction Stop | Where-Object {$_.LocalPort -eq $Port -and $_.State -eq 'Listen'} | Select-Object -ExpandProperty OwningProcess -Unique
        foreach($owner in $owners){
            $process=Get-Process -Id $owner -ErrorAction SilentlyContinue
            $name=if($process){$process.ProcessName}else{'Unknown process'}
            $facts.Listeners+=@{Name=$name;Id=$owner;Own=($facts.Running -and $process.Path -eq $node)}
        }
        $facts.PortUnknown=$false
    }catch{$facts.PortUnknown=$true}
    return $facts
}

function Get-FlytimpServerFacts($Root,$Source,$Port,$DnsName,$SkipRuntime) {
    $facts=Get-FlytimpLocalFacts $Root $Source $Port
    $facts.Shell="$($PSVersionTable.PSEdition) $($PSVersionTable.PSVersion)"
    $facts.Architecture=$env:PROCESSOR_ARCHITECTURE
    $facts.Desktop64=[Environment]::Is64BitOperatingSystem -and [Environment]::Is64BitProcess -and
        $facts.Architecture -eq 'AMD64' -and $PSVersionTable.PSEdition -eq 'Desktop'
    try{
        $principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
        $facts.Admin=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    }catch{$facts.Admin=$false}
    try{
        $os=Get-CimInstance Win32_OperatingSystem -OperationTimeoutSec 10 -ErrorAction Stop
        $facts.Build=[int]$os.BuildNumber
        $facts.Server=$os.ProductType -in @(2,3)
    }catch{$facts.Build=[Environment]::OSVersion.Version.Build}
    try{$facts.Free=[IO.DriveInfo]::new([IO.Path]::GetPathRoot($Root)).AvailableFreeSpace}catch{$facts.Free=$null}
    $facts.Downloads=@(Get-FlytimpDownloadPlan $Root $Source $SkipRuntime)
    Get-FlytimpConnectivity $facts $DnsName
    return $facts
}
