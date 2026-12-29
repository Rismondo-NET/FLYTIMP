#requires -Version 5.1
[CmdletBinding(DefaultParameterSetName='Online')]
param(
    [string]$Version,
    [Parameter(ParameterSetName='Online')][Security.SecureString]$Token,
    [Parameter(Mandatory=$true,ParameterSetName='Offline')][string]$Archive,
    [Parameter(ParameterSetName='Offline')][string]$Sha256,
    [string]$WorkFolder='C:\FLYTIMP-Setup',
    [switch]$NoLaunch
)

$stablePattern='(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
$releaseApi='https://api.github.com/repos/Rismondo-NET/FLYTIMP/releases'

function Test-ReleaseInteger($Value) {
    return (($Value -is [int] -or $Value -is [long]) -and $Value -ge 1 -and $Value -le 9007199254740991)
}

function Select-FlytimpAsset($Release,[string]$Requested) {
    if($Release.draft -or $Release.prerelease -or $Release.tag_name -cnotmatch "^v$stablePattern\z" -or
       ($Requested -and $Release.tag_name -cne "v$Requested")){
        throw 'Choose a published stable vX.Y.Z release.'
    }
    $name='FLYTIMP-'+$Release.tag_name.Substring(1)+'.zip'
    $assets=@($Release.assets | Where-Object { $_.name -ceq $name -and $_.state -ceq 'uploaded' })
    $asset=$assets[0]
    if($assets.Count -ne 1 -or !(Test-ReleaseInteger $Release.id) -or !(Test-ReleaseInteger $asset.id) -or
       !(Test-ReleaseInteger $asset.size) -or $asset.size -gt 1GB -or $asset.digest -notmatch '^sha256:[a-f0-9]{64}\z'){
        throw "Expected one uploaded ZIP named $name with a SHA-256 digest and size up to 1 GiB. Check the release assets."
    }
    return $asset
}

function Copy-ReleaseStream($Stream,[string]$Path,[long]$Size) {
    $file=[IO.File]::Open($Path,'CreateNew','Write','None')
    $total=0L
    $clock=[Diagnostics.Stopwatch]::StartNew()
    $next=1000
    try {
        $buffer=New-Object byte[] 65536
        while($true){
            try { $count=$Stream.Read($buffer,0,$buffer.Length) }
            catch { throw "Download interrupted. Expected $Size bytes, received $total. Check connectivity and retry." }
            if(!$count){break}
            $total+=$count
            if($total -gt $Size){break}
            $file.Write($buffer,0,$count)
            if($clock.ElapsedMilliseconds -ge $next){
                if($clock.Elapsed.TotalMinutes -gt 30){throw "Download timed out. Expected $Size bytes, received $total. Retry."}
                Write-Progress -Activity 'Copying FLYTIMP release' -Status "$total of $Size bytes" -PercentComplete (100*$total/$Size)
                $next=$clock.ElapsedMilliseconds+1000
            }
        }
        if($total -ne $Size){throw "Expected $Size bytes, received $total. Get a fresh copy and retry."}
    } finally {
        $file.Dispose()
        Write-Progress -Activity 'Copying FLYTIMP release' -Completed
    }
}

function Invoke-ReleaseRequest([uri]$Uri,$Session,[string]$Path,[long]$Size,
    [scriptblock]$Transport={param($Address) [Net.WebRequest]::Create($Address)}) {
    $api=$true
    $redirects=0
    while($true){
        if($Uri.Scheme -ne 'https' -or !$Uri.IsDefaultPort -or $Uri.UserInfo -or
           ($api -and $Uri.Host -ne 'api.github.com') -or
           (!$api -and $Uri.Host -notin @('release-assets.githubusercontent.com','objects.githubusercontent.com'))){
            throw 'Unsafe GitHub redirect. Check the release or use a verified offline ZIP.'
        }
        $response=$null
        try {
            try {
                $request=& $Transport $Uri
                $request.AllowAutoRedirect=$false
                $request.Timeout=30000
                $request.ReadWriteTimeout=30000
                $request.UserAgent='FLYTIMP-Setup'
                $request.Accept='application/vnd.github+json'
                if($Path){$request.Accept='application/octet-stream'}
                if($api -and $Session.Authenticated){
                    $request.Headers['Authorization']='Bearer '+[Net.NetworkCredential]::new('', $Session.Token).Password
                }
                $response=$request.GetResponse()
            } catch [Net.WebException] {
                $response=$_.Exception.Response
            } catch { throw 'GitHub request failed. Check HTTPS access and retry.' }
            if(!$response){throw 'GitHub did not respond. Check HTTPS access and retry.'}
            $status=[int]$response.StatusCode
            if($status -eq 200){
                $stream=$response.GetResponseStream()
                if($Path){Copy-ReleaseStream $stream $Path $Size; return}
                try {
                    $reader=[IO.StreamReader]::new($stream)
                    $chars=New-Object char[] 2097152
                    $length=$reader.ReadBlock($chars,0,$chars.Length)
                    if($length -eq $chars.Length){throw 'Too large'}
                    return ([string]::new($chars,0,$length) | ConvertFrom-Json)
                } catch {throw 'Invalid GitHub release metadata. Check the release and retry.'}
            }
            if($Path -and $status -in 301,302,303,307,308 -and $redirects -lt 4){
                $redirects++
                $api=$false
                try {$Uri=[uri]::new($Uri,$response.Headers['Location'])}
                catch {throw 'Invalid GitHub redirect. Retry with a verified offline ZIP.'}
                continue
            }
            $limited=$status -eq 429 -or ($status -eq 403 -and ($response.Headers['X-RateLimit-Remaining'] -eq '0' -or $response.Headers['Retry-After']))
            if($status -eq 407){throw 'The proxy asks for a sign-in, which this script does not support. Use an offline ZIP.'}
            # The limit for anonymous requests counts per address, so a token still helps.
            if($api -and ($limited -or $status -in 401,403,404)){
                $help="GitHub returned $status. Check the version and supply a GitHub token with Contents read access to Rismondo-NET/FLYTIMP."
                if($limited){$help='GitHub rate limit reached. Wait for the limit to reset, supply a GitHub token or use an offline ZIP.'}
                if($Session.Authenticated){throw $help}
                if(!$Session.Token){
                    if(!$Session.Interactive){throw $help}
                    Write-Host $help
                    $Session.Token=Read-Host 'GitHub token' -AsSecureString
                }
                if(!$Session.Token -or !$Session.Token.Length){throw $help}
                if([Net.NetworkCredential]::new('', $Session.Token).Password -match '[^\x21-\x7e]'){throw 'The token contains spaces or line breaks. Copy it again.'}
                $Session.Authenticated=$true
                continue
            }
            throw "GitHub returned HTTP $status. Check the release and retry."
        } finally {if($response){$response.Dispose()}}
    }
}

# The installer holds this lock while it works on a folder.
function Test-SetupRunning([string]$Root) {
    $sha=[Security.Cryptography.SHA256]::Create()
    try {$digest=[BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Root.ToLowerInvariant()))).Replace('-','')}
    finally {$sha.Dispose()}
    $lock=$null
    try {
        if(![Threading.Mutex]::TryOpenExisting("Global\FLYTIMP-Install-$digest",[ref]$lock)){return $false}
        try {$free=$lock.WaitOne(0)} catch [Threading.AbandonedMutexException] {$free=$true}
        if($free){$lock.ReleaseMutex()}
        return !$free
    } catch {return $true}
    finally {if($lock){$lock.Dispose()}}
}

function Assert-FreshServer([string]$Root,$Tasks) {
    $own=@($Tasks | Where-Object { $_.TaskName -in 'FLYTIMP','PackageFactoryConsole' })
    # Setup can use another folder. Its startup task names it.
    $taskFolders=@($own | ForEach-Object {$_.Actions} | ForEach-Object {$_.WorkingDirectory} | Where-Object {$_})
    $unfinished=$null
    $deleted=$null
    foreach($folder in @(@($Root)+$taskFolders | ForEach-Object {$_.TrimEnd('\')} | Select-Object -Unique)){
        $receipt=Join-Path $folder 'data/private/install-state.json'
        $state=$null
        if(Test-Path -LiteralPath $receipt){
            try {$state=Get-Content -LiteralPath $receipt -Encoding UTF8 -Raw | ConvertFrom-Json} catch {}
        }
        if($state.status -in 'installing','failed'){
            if(Test-SetupRunning $folder){throw "Setup is running in $folder. Wait until it finishes."}
            $unfinished=@{Folder=$folder;Version=$state.version}
        } elseif(($folder -in $taskFolders) -and !((Test-Path -LiteralPath $folder) -and (Get-ChildItem -LiteralPath $folder -Force | Select-Object -First 1))){
            $deleted=$folder
        } elseif(($folder -in $taskFolders) -or ((Test-Path -LiteralPath $folder) -and (Get-ChildItem -LiteralPath $folder -Force | Select-Object -First 1))){
            throw "$folder already holds an installation or other files. Update an installation in its console under Settings, Platform updates."
        }
    }
    if($own.Count -and !$taskFolders.Count){
        throw 'A FLYTIMP startup task already exists. Open Settings, Platform updates in the console.'
    }
    if($unfinished){
        Write-Host "Unfinished setup found in $($unfinished.Folder). To continue it, use release $($unfinished.Version) (-Version $($unfinished.Version)) and choose that folder in setup."
        return $unfinished.Folder
    }
    if($deleted){
        Write-Host "A startup task is left from an installation removed from $deleted. Choose that folder in setup, which then replaces the task."
        return $deleted
    }
    return $Root
}

function Test-SetupHost([string]$Folder) {
    if($env:OS -ne 'Windows_NT' -or $PSVersionTable.PSEdition -ne 'Desktop' -or
       ![Environment]::Is64BitProcess -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64'){
        throw 'Open 64-bit Windows PowerShell 5.1 on x64 Windows Server 2022 or 2025.'
    }
    $principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if(!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){
        throw 'Elevation required. Open Windows PowerShell with Run as administrator.'
    }
    $os=Get-CimInstance Win32_OperatingSystem
    if($os.ProductType -eq 1 -or $os.BuildNumber -notin '20348','26100'){
        throw 'Use x64 Windows Server 2022 or 2025.'
    }
    $target=Assert-FreshServer 'C:\FLYTIMP' (Get-ScheduledTask)
    if($Folder -notmatch '^[a-z]:\\[a-z0-9_-]+\z'){
        throw 'Use a local drive and a simple work folder prefix, for example D:\FLYTIMP-Setup.'
    }
    $drive=[IO.DriveInfo]::new($Folder.Substring(0,3))
    if($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS'){
        throw 'Choose a local fixed NTFS drive for the work folder.'
    }
    if($drive.AvailableFreeSpace -lt 10GB){
        throw 'Free at least 10 GiB on the work drive or choose another drive with -WorkFolder.'
    }
    $type=(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').InstallationType
    return @{Core=$type -eq 'Server Core';Root=$target}
}

function Assert-PlainItem($Item) {
    if($Item.Attributes -band [IO.FileAttributes]::ReparsePoint){
        throw 'Links are unsafe. Choose a new local work folder.'
    }
}

# Windows may add the auto-inherited flag when it returns a protected list. It grants nothing.
function Get-AccessText($Acl) {return $Acl.GetSecurityDescriptorSddlForm('Access') -replace '^D:PAI\(','D:P('}

function Open-SetupFolder([string]$Folder) {
    $directory=[IO.DirectoryInfo]::new($Folder)
    $policy=[Security.AccessControl.DirectorySecurity]::new()
    $policy.SetSecurityDescriptorSddlForm('O:BAD:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)')
    if(!$directory.Exists){$directory.Create($policy)}
    $directory.Refresh()
    Assert-PlainItem $directory
    $acl=$directory.GetAccessControl()
    if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin 'S-1-5-32-544','S-1-5-18' -or
       (Get-AccessText $acl) -cne (Get-AccessText $policy)){
        throw 'Work folder permissions are unsafe. Choose a new -WorkFolder prefix.'
    }
}

function Initialize-SetupContents([string]$Folder,[string]$Name) {
    # Never adopt an unrelated directory just because its file names look familiar.
    $marker=Join-Path $Folder '.flytimp-setup'
    $content=@(Get-ChildItem -LiteralPath $Folder -Force)
    $content | ForEach-Object {Assert-PlainItem $_}
    # An interrupted first run can leave only an empty marker.
    if(!($content | Where-Object {$_.PSIsContainer -or $_.Name -cne '.flytimp-setup' -or $_.Length})){
        [IO.File]::WriteAllText($marker,$Name)
    }
    if(![IO.File]::Exists($marker)){throw 'Unexpected work folder content. Choose another -WorkFolder prefix.'}
    $identity=Get-Item -LiteralPath $marker -Force
    Assert-PlainItem $identity
    if($identity.Length -ne $Name.Length -or [IO.File]::ReadAllText($marker) -cne $Name){
        throw 'Unexpected work folder identity. Choose another -WorkFolder prefix.'
    }
    foreach($item in Get-ChildItem -LiteralPath $Folder -Force){
        Assert-PlainItem $item
        if(($item.PSIsContainer -and $item.Name -cne 'release') -or
           (!$item.PSIsContainer -and $item.Name -cnotin $Name,'.flytimp-setup','download.partial','expand.ps1')){
            throw 'Unexpected work folder content. Choose another -WorkFolder prefix.'
        }
    }
}

function Get-OfflineRelease([string]$File,[string]$Hash,[string]$Requested) {
    $item=Get-Item -LiteralPath $File -Force
    Assert-PlainItem $item
    if($item.Name -cnotmatch "^FLYTIMP-($stablePattern)\.zip\z" -or $item.PSIsContainer -or
       $item.Length -lt 1 -or $item.Length -gt 1GB){
        throw 'Choose a versioned FLYTIMP-X.Y.Z.zip between 1 byte and 1 GiB.'
    }
    $selected=$Matches[1]
    if($Requested -and $Requested -ne $selected){throw "Expected $Requested, found $selected. Choose the matching ZIP."}
    if(!$Hash){
        $sidecar=$item.FullName+'.sha256'
        if(![IO.File]::Exists($sidecar)){throw 'Place the .zip.sha256 beside the ZIP or supply -Sha256.'}
        $check=Get-Item -LiteralPath $sidecar -Force
        Assert-PlainItem $check
        if($check.Length -gt 1024){throw 'Invalid checksum file. Supply -Sha256.'}
        $line=[IO.File]::ReadAllText($sidecar).Trim()
        if($line -notmatch '^([a-f0-9]{64})(?:  (.+))?\z' -or ($Matches[2] -and $Matches[2] -cne $item.Name)){
            throw 'Check the checksum file and ZIP name or supply -Sha256.'
        }
        $Hash=$Matches[1]
    }
    if($Hash -notmatch '^[a-f0-9]{64}\z'){throw 'Supply a 64-digit hexadecimal SHA-256 checksum.'}
    return @{Version=$selected;Name=$item.Name;Size=$item.Length;Hash=$Hash;File=$item.FullName}
}

function Save-SetupArchive($Release,$Folder,$Session,[scriptblock]$Download={
    param($Asset,$State,$Target)
    Invoke-ReleaseRequest "$releaseApi/assets/$($Asset.Id)" $State $Target $Asset.Size
}) {
    Initialize-SetupContents $Folder $Release.Name
    $target=Join-Path $Folder $Release.Name
    $partial=Join-Path $Folder 'download.partial'
    [IO.File]::Delete($partial)
    if([IO.File]::Exists($target)){
        if((Get-Item -LiteralPath $target).Length -eq $Release.Size -and
           (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -eq $Release.Hash){return $target}
        if($Release.File -eq $target){throw 'The source checksum changed. Choose a fresh ZIP outside the work folder.'}
        [IO.File]::Delete($target)
    }
    try {
        if($Release.File){
            $source=[IO.File]::OpenRead($Release.File)
            try {Copy-ReleaseStream $source $partial $Release.Size} finally {$source.Dispose()}
        } else {& $Download $Release $Session $partial}
        $actual=(Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash
        if($actual -ne $Release.Hash){
            throw "Expected SHA-256 $($Release.Hash), observed $actual. Get a fresh ZIP and verify the checksum."
        }
        [IO.File]::Move($partial,$target)
        return $target
    } finally {[IO.File]::Delete($partial)}
}

# Only remove files belonging to this verified ZIP, including an incomplete extraction.
function Clear-SetupExtraction($Destination,$Entries) {
    if(!(Test-Path -LiteralPath $Destination)){return}
    $allowed=@{}
    foreach($entry in $Entries){
        $part=$entry.FullName.TrimEnd('/')
        while($part){
            $allowed[$part]=$true
            $part=$part -replace '(^|/)[^/]+$',''
        }
    }
    $pending=[Collections.Generic.Stack[string]]::new()
    $pending.Push($Destination)
    while($pending.Count){
        $dir=$pending.Pop()
        foreach($item in Get-ChildItem -LiteralPath $dir -Force){
            Assert-PlainItem $item
            $relative=$item.FullName.Substring($Destination.Length+1).Replace('\','/')
            if(!$allowed.ContainsKey($relative)){throw 'Unexpected extraction content. Choose another -WorkFolder prefix.'}
            if($item.PSIsContainer){$pending.Push($item.FullName)}
        }
    }
    Remove-Item -LiteralPath $Destination -Recurse -Force
}

function Expand-SetupArchive($File,$Folder,$Selected) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Add-Type -AssemblyName System.IO.Compression
    $destination=Join-Path $Folder 'release'
    $helper=Join-Path $Folder 'expand.ps1'
    $zip=[IO.Compression.ZipFile]::OpenRead($File)
    try {
        $entry=$zip.GetEntry('powershell/Expand-PlatformRelease.ps1')
        if(!$entry -or $entry.Length -gt 1MB -or $zip.Entries.Count -gt 20000){
            throw 'Release extractor missing or invalid. Get a fresh release ZIP.'
        }
        Clear-SetupExtraction $destination $zip.Entries
        [IO.File]::Delete($helper)
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,$helper)
    } finally {$zip.Dispose()}
    try {& $helper -Archive $File -Destination $destination}
    finally {[IO.File]::Delete($helper)}
    $manifest=Get-Content -LiteralPath (Join-Path $destination 'release-manifest.json') -Raw | ConvertFrom-Json
    if($manifest.version -cne $Selected){
        throw "Expected version $Selected, observed $($manifest.version). Get the matching release ZIP."
    }
    return $destination
}

function Start-SetupRelease($Source,$Unattended,$Target) {
    $scripts=Join-Path $Source 'powershell'
    if($Unattended){
        # An unfinished setup can be bound to the port and certificate choice it recorded.
        $port=8443
        $mode='Store'
        $recorded=''
        $address=''
        $receipt="$Target/data/private/install-state.json"
        if(Test-Path -LiteralPath $receipt){
            $state=Get-Content -LiteralPath $receipt -Encoding UTF8 -Raw | ConvertFrom-Json
            if("$($state.port)" -match '^\d{1,5}\z'){$port=$state.port}
            if($state.certificateMode -in 'Pfx','Store','Lab'){$mode=$state.certificateMode}
            if($state.dnsName -match '^[a-zA-Z0-9.-]+\z'){$recorded="The unfinished setup used the host name $($state.dnsName)."}
            if($state.ipAddress -match '^[0-9a-fA-F:.]+\z'){$address=" -IpAddress $($state.ipAddress)"}
        }
        $names='$DnsName, $AllowedNetworks (an array)'
        $certificate=''
        if($mode -eq 'Store'){
            $names+=', $CertificateThumbprint'
            $certificate=' -CertificateThumbprint $CertificateThumbprint'
        } elseif($mode -eq 'Pfx'){
            $names+=', $PfxPath, $PfxPassword (a SecureString)'
            $certificate=' -PfxPath $PfxPath -PfxPassword $PfxPassword'
        }
        if($recorded){Write-Host $recorded}
        Write-Host "Set $names for your server, then run in elevated Windows PowerShell:"
        Write-Host "& '$scripts\Install-Platform.ps1' -Source '$Source' -Root '$Target' -DnsName `$DnsName -Port $port -AllowedNetworks `$AllowedNetworks -CertificateMode $mode$certificate$address"
    } else {
        Start-Process -FilePath (Join-Path $scripts 'Setup.cmd') -WorkingDirectory $scripts
    }
}

if($MyInvocation.InvocationName -eq '.'){return}
$ErrorActionPreference='Stop'
$session=@{Token=$Token;Authenticated=$false;Interactive=$false}
$previousTls=[Net.ServicePointManager]::SecurityProtocol
$code=1
try {
    $server=Test-SetupHost $WorkFolder
    if($Version -and $Version -notmatch "^$stablePattern\z"){throw 'Supply a stable -Version X.Y.Z.'}
    if($Archive){
        $release=Get-OfflineRelease $Archive $Sha256 $Version
    } else {
        $session.Interactive=[Environment]::UserInteractive -and ![Console]::IsInputRedirected -and
            !([Environment]::GetCommandLineArgs() | Where-Object { $_ -like '-noni*' -and '-NonInteractive'.StartsWith($_,[StringComparison]::OrdinalIgnoreCase) })
        [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
        $endpoint="$releaseApi/latest"
        if($Version){$endpoint="$releaseApi/tags/v$Version"}
        $metadata=Invoke-ReleaseRequest $endpoint $session
        $asset=Select-FlytimpAsset $metadata $Version
        $release=@{Version=$metadata.tag_name.Substring(1);Name=$asset.name;Size=$asset.size;Hash=$asset.digest.Substring(7);Id=$asset.id}
    }
    $folder="$WorkFolder-$($release.Version)"
    Open-SetupFolder $folder
    Write-Host "Checking $($release.Name) in $folder"
    $file=Save-SetupArchive $release $folder $session
    Write-Host 'SHA-256 matches. The ZIP is complete and matches the supplied or GitHub checksum. This is not a signature.'
    $source=Expand-SetupArchive $file $folder $release.Version
    Start-SetupRelease $source ($server.Core -or $NoLaunch) $server.Root
    $code=0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
} finally {
    if($session.Token){$session.Token.Dispose()}
    [Net.ServicePointManager]::SecurityProtocol=$previousTls
}
exit $code
