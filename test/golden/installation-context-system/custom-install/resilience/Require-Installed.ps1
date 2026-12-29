$Explain = $args -contains '-Explain'
$ErrorActionPreference = 'Stop'
function Convert-InstalledVersion {param([string]$Value)

    if($Value -notmatch '^\s*v?([0-9]+(?:\.[0-9]+)+)'){return}
    $parts=$Matches[1].Split('.')
    if($parts.Count -gt 4){return}
    while($parts.Count -lt 4){$parts+=0}
    $version=$null
    if([version]::TryParse(($parts -join '.'),[ref]$version)){$version}
}

try {
$repairVersions = @()
function Convert-FactoryArchitecture {param([string]$Value)

    switch($Value.Trim().ToLowerInvariant()){
        {$_ -in @('x86','i386','i686','intel','32-bit')} {'x86';break}
        {$_ -in @('x64','amd64','64-bit')} {'x64';break}
        {$_ -in @('arm64','aarch64')} {'arm64';break}
        {$_ -in @('arm64ec','arm64x','neutral')} {$_;break}
        default {'unknown'}
    }
}
function Get-FactoryPEArchitecture {param([string]$Path)

    $stream=[IO.File]::Open($Path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    $reader=New-Object IO.BinaryReader($stream)
    try{
        if($stream.Length -lt 64 -or $reader.ReadUInt16() -ne 0x5A4D){throw 'Not a valid executable image'}
        $stream.Position=0x3C;$offset=$reader.ReadUInt32()
        if($offset -gt 1048576 -or $offset+24 -gt $stream.Length){throw 'Executable header offset is invalid'}
        $stream.Position=$offset;if($reader.ReadUInt32() -ne 0x4550){throw 'Executable PE signature is invalid'}
        $machine=$reader.ReadUInt16();$sections=$reader.ReadUInt16()
        $stream.Position=$offset+20;$optionalSize=$reader.ReadUInt16();$optional=$offset+24
        if($optional+$optionalSize -gt $stream.Length -or $sections -gt 96){throw 'Executable headers are truncated'}
        $architecture=switch($machine){0x14C{'x86'} 0x8664{'x64'} 0xAA64{'arm64'} 0xA641{'arm64ec'} 0xA64E{'arm64x'} default{'unknown'}}
        # IL-only AnyCPU is neutral; required/preferred 32-bit EXEs are x86 evidence.
        if($architecture -eq 'x86' -and $optionalSize -ge 216){
            $stream.Position=$optional;$magic=$reader.ReadUInt16()
            if($magic -eq 0x10B){
                $stream.Position=$optional+208;$clrRva=$reader.ReadUInt32()
                if($clrRva){for($i=0;$i -lt $sections;$i++){
                    $section=$optional+$optionalSize+40*$i;if($section+40 -gt $stream.Length){throw 'Executable section table is truncated'}
                    $stream.Position=$section+8;$virtualSize=$reader.ReadUInt32();$virtualAddress=$reader.ReadUInt32();$rawSize=$reader.ReadUInt32();$rawOffset=$reader.ReadUInt32()
                    if($clrRva -ge $virtualAddress -and $clrRva -lt $virtualAddress+[Math]::Max($virtualSize,$rawSize)){
                        $flagsOffset=[long]$rawOffset+$clrRva-$virtualAddress+16;if($flagsOffset+4 -gt $stream.Length){throw 'Managed executable header is truncated'}
                        $stream.Position=$flagsOffset;$flags=$reader.ReadUInt32();if(($flags -band 1) -and -not ($flags -band 0x20002)){$architecture='neutral'};break
                    }
                }}
            }
        }
        $architecture
    }finally{$reader.Dispose();$stream.Dispose()}
}
function Get-FactoryMsiArchitecture {param([string]$Path) $payload.recipe.architecture}
function Test-FactoryArchitectureMatch {param([string]$Observed, [string]$Expected, $Registration=$null, [string]$Path='', [object[]]$PeerRegistrations=@(), [switch]$RegistrationOnly)

    $observed=Convert-FactoryArchitecture $Observed;$expected=Convert-FactoryArchitecture $Expected
    # Installer, MSI, MSIX and explicit-file callers retain strict matching.
    if($observed -ne 'neutral' -or $null -eq $Registration){
        return ($observed -ne 'unknown') -and ($observed -eq $expected -or ($expected -eq 'arm64' -and $observed -in @('arm64ec','arm64x')))
    }
    $host64=[Environment]::Is64BitOperatingSystem
    $nativeRoot=if($env:ProgramW6432){$env:ProgramW6432}else{$env:ProgramFiles}
    $x86Root=if(${env:ProgramFiles(x86)}){${env:ProgramFiles(x86)}}else{$env:ProgramFiles}
    # Keep path handling local to this helper so detection and removal embed the same rules.
    $classify={param($Location,$Executable,[bool]$AllowMissingExecutable=$false,[bool]$IsPeer=$false)
        $result=@{root='custom';source='registration';file='';reason=''}
        $location=[Environment]::ExpandEnvironmentVariables([string]$Location).Trim()
        if($location.Length -ge 2 -and $location.StartsWith('"') -and $location.EndsWith('"')){$location=$location.Substring(1,$location.Length-2).Trim()}
        $location=$location.Replace('/','\')
        try{
            if($location -and $location -notmatch '^[A-Za-z]:\\[^:*?"<>|\r\n]*$') {throw 'Invalid local path'}
            if($Executable){
                if($Executable -notmatch '^[A-Za-z]:\\'){throw 'Invalid executable path'}
                $result.file=[IO.Path]::GetFullPath($Executable)
            }elseif(-not $AllowMissingExecutable){throw 'Missing executable path'}
            if($location){
                $location=[IO.Path]::GetFullPath($location).TrimEnd('\')
                if(-not $IsPeer -and $result.file -and -not $result.file.StartsWith($location+'\',[StringComparison]::OrdinalIgnoreCase)){$result.reason='executable is outside the registered install location'}
            }elseif($result.file){$location=[IO.Path]::GetDirectoryName($result.file).TrimEnd('\');$result.source='executable'}
            if($x86Root -and ($location+'\').StartsWith([IO.Path]::GetFullPath($x86Root).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)){$result.root='x86'}
            elseif($host64 -and $nativeRoot -and ($location+'\').StartsWith([IO.Path]::GetFullPath($nativeRoot).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)){$result.root='native64'}
        }catch{$result.reason='registered install location is not a valid absolute local path'}
        $result
    }
    $evidence=& $classify $Registration.installLocation $Path ([bool]$RegistrationOnly)
    $view=[string]$Registration.view;$root=$evidence.root;$effective='neutral';$ambiguous=$evidence.reason;$competing=$false
    if(-not $ambiguous -and (($view -eq 'Registry32' -and $root -eq 'native64') -or ($view -eq 'Registry64' -and ($root -eq 'x86' -or -not $host64)))){$ambiguous='registry view and install root or OS bitness conflict'}
    if(-not $ambiguous -and $host64 -and $view -notin @('Registry32','Registry64','Default') -and $root -eq 'custom'){$ambiguous='registry view and Program Files evidence are unavailable'}
    foreach($peer in $PeerRegistrations){
        $peerFile='';$icon=[Environment]::ExpandEnvironmentVariables(([string]$peer.icon).Trim())
        if($icon -match '^"([A-Za-z]:\\[^"\r\n]+\.exe)"(?:\s*,\s*-?\d+)?$' -or $icon -match '^([A-Za-z]:\\[^"\r\n]+\.exe)(?:\s*,\s*-?\d+)?$'){$peerFile=$Matches[1]}
        # A peer may be MSI or have only an icon; its view/folder can still distinguish builds.
        $peerEvidence=& $classify $peer.installLocation $peerFile $true $true
        # Multiple keys for the same file in one view describe one installation.
        if($peer.view -ieq $view -and $evidence.file -and $peerEvidence.file -ieq $evidence.file){continue}
        $otherView=($view -eq 'Registry64' -and $peer.view -eq 'Registry32') -or ($view -eq 'Registry32' -and $peer.view -eq 'Registry64')
        $otherRoot=($root -eq 'native64' -and $peerEvidence.root -eq 'x86') -or ($root -eq 'x86' -and $peerEvidence.root -eq 'native64')
        $peerConflict=($peer.view -eq 'Registry32' -and $peerEvidence.root -eq 'native64') -or ($peer.view -eq 'Registry64' -and ($peerEvidence.root -eq 'x86' -or -not $host64))
        if($peerEvidence.reason -or $peerConflict -or -not ($otherView -or $otherRoot)){
            if(-not $ambiguous){$ambiguous='competing registrations do not establish a distinct application architecture'}
            break
        }
        $competing=$true
    }
    if(-not $host64 -or $view -eq 'Registry32' -or $root -eq 'x86'){$effective='x86'}
    elseif($competing){
        if($view -eq 'Registry64' -or $root -eq 'native64'){$effective='x64'}
        elseif(-not $ambiguous){$ambiguous='competing registrations do not establish a distinct application architecture'}
    }
    if($expected -notin @('x86','x64')){$ambiguous='neutral managed metadata does not establish the requested native architecture'}
    if((Test-Path variable:Explain) -and $Explain){Write-Host ('Registered neutral architecture: view='+$view+'; installRoot='+$root+'; rootSource='+$evidence.source+'; OS64='+$host64+'; competing='+$competing+'; effective='+$effective+'; expected='+$expected+'; registrationOnly='+[bool]$RegistrationOnly+$(if($ambiguous){'; ambiguous='+$ambiguous}))}
    if($ambiguous){throw ('Registered executable has no unambiguous application architecture; configure an explicit detection probe: '+$ambiguous)}
    # Registration-only evidence can exclude a build, never establish installation.
    if($RegistrationOnly -and ($effective -eq 'neutral' -or $effective -eq $expected)){throw 'Matching registration has no verifiable executable or MSI identity; configure an explicit detection probe'}
    ($effective -eq 'neutral' -or $effective -eq $expected)
}
function Convert-FactoryProductName {param([string]$Value)

    # Remove version tokens and conventional locale/architecture suffixes only.
    # Edition/channel words (ESR, Beta, Enterprise, etc.) remain part of identity.
    $value=$Value.Trim() -replace '(?i)\s*\((?:(?:x86|x64|arm64|32-bit|64-bit)(?:\s+[a-z]{2}(?:-[a-z]{2})?)?|[a-z]{2}-[a-z]{2})\)\s*$',''
    ($value -replace '(?<!\S)v?\d+(?:\.\d+){1,3}(?!\S)','' -replace '\s+',' ').Trim().ToLowerInvariant()
}
function Get-FactoryInstalledEntries {
    # Read both views explicitly, including when Intune uses 32-bit PowerShell.
    foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){
        if($view -eq [Microsoft.Win32.RegistryView]::Registry64 -and -not [Environment]::Is64BitOperatingSystem){continue}
        $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine,$view)
        try{
            $root=$base.OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall')
            if(-not $root){continue}
            try{foreach($keyName in $root.GetSubKeyNames()){
                $key=$root.OpenSubKey($keyName);if(-not $key){continue}
                try{
                    if($key.GetValue('SystemComponent') -eq 1){continue}
                    @{key=$keyName;view=[string]$view;name=[string]$key.GetValue('DisplayName');publisher=[string]$key.GetValue('Publisher');version=[string]$key.GetValue('DisplayVersion');icon=[string]$key.GetValue('DisplayIcon');windowsInstaller=$key.GetValue('WindowsInstaller');installLocation=[string]$key.GetValue('InstallLocation');quietUninstall=[string]$key.GetValue('QuietUninstallString');uninstall=[string]$key.GetValue('UninstallString');bundleProviderKey=[string]$key.GetValue('BundleProviderKey');bundleUpgradeCodes=@($key.GetValue('BundleUpgradeCode'))}
                }finally{$key.Dispose()}
            }}finally{$root.Dispose()}
        }finally{$base.Dispose()}
    }
}
function Get-FactoryDependencyProviders {
    # WiX stores provider IDs and their dependent bundles here. A cached setup
    # executable and dependency registration alone do not prove installation.
    foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){
        if($view -eq [Microsoft.Win32.RegistryView]::Registry64 -and -not [Environment]::Is64BitOperatingSystem){continue}
        $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine,$view)
        try{
            $root=$base.OpenSubKey('SOFTWARE\Classes\Installer\Dependencies');if(-not $root){continue}
            try{foreach($name in $root.GetSubKeyNames()){
                $key=$root.OpenSubKey($name);if(-not $key){continue}
                try{
                    $dependents=$key.OpenSubKey('Dependents');if(-not $dependents){continue}
                    try{@{productCode=[string]$key.GetValue('');dependents=@($dependents.GetSubKeyNames())}}finally{$dependents.Dispose()}
                }finally{$key.Dispose()}
            }}finally{$root.Dispose()}
        }finally{$base.Dispose()}
    }
}
function Get-FactoryInstalledMsiEvidence {param([string]$ProductCode, $Installer=$null)

    $ownsInstaller=$null -eq $Installer
    if($ownsInstaller){$Installer=New-Object -ComObject WindowsInstaller.Installer}
    try{
        # ProductState INSTALLSTATE_DEFAULT (5) excludes absent/advertised products.
        if($installer.ProductState($ProductCode) -ne 5){return}
        $scope=[string]$installer.ProductInfo($ProductCode,'AssignmentType')
        if($scope -ne '1'){return}
        $path=[string]$installer.ProductInfo($ProductCode,'LocalPackage')
        if(-not $path -or -not (Test-Path -LiteralPath $path -PathType Leaf)){return}
        @{name=[string]$installer.ProductInfo($ProductCode,'ProductName');publisher=[string]$installer.ProductInfo($ProductCode,'Publisher');version=[string]$installer.ProductInfo($ProductCode,'VersionString');architecture=Get-FactoryMsiArchitecture $path}
    }finally{if($ownsInstaller){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)}}
}
function Get-FactoryBundleVersions {param($Entry, [string]$Architecture)

    $codes=@(Get-FactoryDependencyProviders | Where-Object {
        $_.dependents -contains $Entry.bundleProviderKey -and
        $_.productCode -match '^\{[a-fA-F0-9-]{36}\}$' -and $_.productCode -ine $Entry.bundleProviderKey
    } | ForEach-Object {$_.productCode} | Select-Object -Unique)
    foreach($code in $codes){
        $product=Get-FactoryInstalledMsiEvidence $code
        if(-not $product){continue}
        # Bundles may also contain drivers and runtimes; those cannot establish
        # that the application itself is installed, even with a dependency edge.
        if(-not $Entry.name -or -not $Entry.publisher -or
            (Convert-FactoryProductName $product.name) -ne (Convert-FactoryProductName $Entry.name) -or
            $product.publisher.Trim() -ine $Entry.publisher.Trim()){continue}
        if(-not (Test-FactoryArchitectureMatch $product.architecture $Architecture)){continue}
        if((Test-Path variable:Explain) -and $Explain){Write-Host ('Installed bundle product: '+$code+' = '+$product.version+' ('+$product.architecture+')')}
        $product.version
    }
}
function Get-FactoryRegisteredVersions {param($Identities, [string]$Architecture, $Entries=$null, $Profiles=$FactoryRegisteredProducts)

    $candidateSubset=$null -ne $Entries;$architectureEntries=$null
    if($null -eq $Entries){$Entries=@(Get-FactoryInstalledEntries)}
    foreach($entry in $Entries){
        $matched=@($Identities | Where-Object {
            $sameName=$_.name -and (Convert-FactoryProductName $_.name) -eq (Convert-FactoryProductName $entry.name)
            $exactCode=($_.productCode -and $_.productCode -ieq $entry.key) -or
                ($_.upgradeCode -and $entry.bundleProviderKey -and $entry.bundleUpgradeCodes -contains $_.upgradeCode)
            $sameName -and ($exactCode -or ($_.publisher -and $_.publisher.Trim() -ieq $entry.publisher.Trim()))
        }).Count -gt 0
        if(-not $matched){continue}
        try {
        # A copy installed per user for the SYSTEM account lives in its profile, where no user can run it.
        if([string]$entry.installLocation -match '(?i)\\config\\systemprofile(?:\\|$)'){if((Test-Path variable:Explain) -and $Explain){Write-Host ('Skipping '+$entry.name+': installed for the SYSTEM account only')};continue}
        if((Test-Path variable:Explain) -and $Explain){Write-Host ('Registered product: '+$entry.name+' ['+$entry.view+']')}
        if($entry.bundleProviderKey){
            Get-FactoryBundleVersions -Entry $entry -Architecture $Architecture
            continue
        }
        # MSI identity is stronger than its icon (which may be shared or point to
        # a launcher). Do not let an unusable icon invalidate native MSI detection.
        if($entry.windowsInstaller -eq 1 -and $entry.key -match '^\{[a-fA-F0-9-]{36}\}$'){
            $installer=New-Object -ComObject WindowsInstaller.Installer
            try{
                $localPackage=[string]$installer.ProductInfo($entry.key,'LocalPackage')
                if(-not $localPackage){throw 'Registered MSI has no cached identity'}
                if([string]$installer.ProductInfo($entry.key,'AssignmentType') -ne '1'){if((Test-Path variable:Explain) -and $Explain){Write-Host ('Skipping '+$entry.name+': not installed for all users')};continue}
                if(Test-FactoryArchitectureMatch (Get-FactoryMsiArchitecture $localPackage) $Architecture){[string]$installer.ProductInfo($entry.key,'VersionString')}
            }finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)}
            continue
        }
        # DisplayIcon is a path with an optional resource index, never a command.
        $icon=[Environment]::ExpandEnvironmentVariables(([string]$entry.icon).Trim())
        $file=''
        if($icon -match '^"([A-Za-z]:\\[^"\r\n]+\.exe)"(?:\s*,\s*-?\d+)?$'){$file=$Matches[1]}
        elseif($icon -match '^([A-Za-z]:\\[^"\r\n]+\.exe)(?:\s*,\s*-?\d+)?$'){$file=$Matches[1]}
        if($file -and (Test-Path -LiteralPath $file -PathType Leaf)){
            $observed=Get-FactoryPEArchitecture $file
            $peers=@()
            if($observed -eq 'neutral'){
                if($null -eq $architectureEntries){
                    # Removal verifies one candidate at a time; retain full inventory for peer evidence.
                    $architectureEntries=@($Entries)
                    if($candidateSubset){$architectureEntries+=@(Get-FactoryInstalledEntries)}
                    $architectureEntries=@($architectureEntries | Where-Object {(-not $_.context -or $_.context -eq 'machine') -and [string]$_.installLocation -notmatch '(?i)\\config\\systemprofile(?:\\|$)'})
                }
                $peers=@($architectureEntries | Where-Object {
                    ($_.key -ine $entry.key -or $_.view -ine $entry.view) -and
                    (($_.key -and $_.key -ieq $entry.key) -or
                        (($_.publisher -and $_.publisher.Trim() -ieq $entry.publisher.Trim()) -and
                            (Convert-FactoryProductName $_.name) -eq (Convert-FactoryProductName $entry.name)))
                })
            }
            if(-not (Test-FactoryArchitectureMatch $observed $Architecture -Registration $entry -Path $file -PeerRegistrations $peers)){
                if((Test-Path variable:Explain) -and $Explain){Write-Host ('Skipping '+$file+': architecture '+$observed+' differs from '+$Architecture)}
                continue
            }
            $info=[Diagnostics.FileVersionInfo]::GetVersionInfo($file)
            $profile=@($Profiles | Where-Object {
                $_.name -ieq (Convert-FactoryProductName $entry.name) -and
                $_.publisher -ieq $entry.publisher.Trim() -and $_.registryKey -ieq $entry.key -and
                $_.binaryProductNames -icontains $info.ProductName.Trim() -and
                $_.binaryCompanyName -ieq $info.CompanyName.Trim() -and
                $_.binaryFileName -ieq [IO.Path]::GetFileName($file)
            } | Select-Object -First 1)
            if($profile.Count){
                # An exact metadata exception must still point inside the registered install folder.
                $location=[Environment]::ExpandEnvironmentVariables([string]$entry.installLocation).Trim()
                if($location.Length -ge 2 -and $location.StartsWith('"') -and $location.EndsWith('"')){$location=$location.Substring(1,$location.Length-2).Trim()}
                $location=$location.TrimEnd('\')
                if(-not $location -or -not [IO.Path]::GetFullPath($file).StartsWith([IO.Path]::GetFullPath($location)+'\',[StringComparison]::OrdinalIgnoreCase)){
                    throw 'Registered executable is outside the application install location'
                }
            }
            # Registration identity was matched exactly above. Binary marketing names
            # may omit publisher/edition words or add a descriptor. Require a whole
            # product-name phrase in common, not a partial word or an installer icon.
            $binaryName=Convert-FactoryProductName $info.ProductName
            $registeredName=Convert-FactoryProductName $entry.name
            $related=$binaryName -and ($binaryName -eq $registeredName -or
                $binaryName -match ('(?:^|\s)'+[regex]::Escape($registeredName)+'(?:$|\s)') -or
                $registeredName -match ('(?:^|\s)'+[regex]::Escape($binaryName)+'(?:$|\s)'))
            if((-not $related -and -not $profile.Count) -or [IO.Path]::GetFileName($file) -match '^(?i:unins|(?:setup|installer|updater)(?:[\d_.-]|\.exe|$))'){
                throw 'Registered executable does not establish the application identity; configure an explicit detection probe'
            }
            $version=('{0}.{1}.{2}.{3}' -f $info.FileMajorPart,$info.FileMinorPart,$info.FileBuildPart,$info.FilePrivatePart)
            if($version -eq '0.0.0.0'){throw 'Registered executable has no usable version'}
            # Some vendors encode 2.11 as binary 2.1.1.0. Only reviewed product
            # metadata can choose DisplayVersion; other products keep binary evidence.
            if($profile.Count -and $profile[0].versionSource -eq 'registration'){
                $version=[string]$entry.version
            }
            if((Test-Path variable:Explain) -and $Explain){Write-Host ('Executable version: '+$file+' = '+$version)}
            $version
        }else{
            # An iconless peer cannot supply a version, but consistent 32-bit evidence
            # can rule it out of an x64 query without invalidating a verified x64 build.
            if($Architecture -eq 'x64' -and -not (Test-FactoryArchitectureMatch neutral x64 -Registration $entry -RegistrationOnly)){
                if((Test-Path variable:Explain) -and $Explain){Write-Host ('Skipping registration '+$entry.key+': its architecture differs from '+$Architecture)}
                continue
            }
            throw 'Matching registration has no verifiable executable or MSI identity; configure an explicit detection probe'
        }
        } catch {
            if((Test-Path variable:Explain) -and $Explain){Write-Host ('Skipping registration '+$entry.key+': '+$_.Exception.Message)}
        }
    }
}
$FactoryRegisteredProducts = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('W10=')) | ConvertFrom-Json
$repairVersions = @()
$versions = @()
$installer = New-Object -ComObject WindowsInstaller.Installer
$factorySystemAccount = [Security.Principal.WindowsIdentity]::GetCurrent().IsSystem
try {
$versions += @(foreach ($product in @('{CA711C9E-1FCA-4EF4-964A-989C9080E309}')) {
    try {
    $factoryScope = [string]$installer.ProductInfo($product, 'AssignmentType')
    if ($factoryScope -ne '1' -and -not ($factoryScope -eq '0' -and $factorySystemAccount)) { continue }
    $localPackage = [string]$installer.ProductInfo($product, 'LocalPackage'); if (-not $localPackage -or -not (Test-FactoryArchitectureMatch (Get-FactoryMsiArchitecture $localPackage) 'x64')) { continue }
    # A SYSTEM-only copy needs repair but must never satisfy successful-installation detection.
    if ($factoryScope -eq '0') { $repairVersions += [string]$installer.ProductInfo($product, 'VersionString'); continue }
    [string]$installer.ProductInfo($product, 'VersionString')
    } catch { if ($Explain) { Write-Host ('Skipping MSI registration '+$product+': '+$_.Exception.Message) } }
})
} finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer) }
$identities = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('W3sibmFtZSI6ImN1c3RvbS1pbnN0YWxsIiwicHVibGlzaGVyIjoiRml4dHVyZSBWZW5kb3IifV0=')) | ConvertFrom-Json
$versions += @(Get-FactoryRegisteredVersions -Identities $identities -Architecture 'x64')
$versions = @($versions | ForEach-Object {
    $parsed = Convert-InstalledVersion ([string]$_)
    if ($parsed) { $parsed } elseif ($Explain) { Write-Host 'Skipping an installation with no usable numeric version.' }
})
$repairVersions = @($repairVersions | ForEach-Object { Convert-InstalledVersion ([string]$_) })
$target = [version]'1.0.0.0'
$currentOrNewer = @($versions | Where-Object { $_ -ge $target }).Count -gt 0
$repairNewer = @($repairVersions | Where-Object { $_ -gt $target }).Count -gt 0
if ($Explain) {
    Write-Host ('Target version: ' + $target)
    Write-Host ('Installed versions: ' + ($versions -join ', '))
    if ($repairVersions.Count) { Write-Host ('SYSTEM-only installations needing repair: ' + ($repairVersions -join ', ')) }
    if (-not $versions.Count -and -not $repairVersions.Count) { Write-Host 'No installation matched the configured identity, path and architecture.' }
    elseif ($currentOrNewer) { Write-Host 'An equal or newer version is installed; an update is not required.' }
    elseif ($repairNewer) { Write-Host 'A newer SYSTEM-only installation exists; this package must not downgrade it.' }
    elseif ($repairVersions.Count) { Write-Host 'A matching SYSTEM-only installation is eligible for repair.' }
    else { Write-Host 'An older matching installation is eligible for update.' }
}
$factoryFailedUpdate = $false
$factoryMarkerBase = $null; $factoryMarker = $null
try {
    $factoryMarkerBase = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine,[Microsoft.Win32.RegistryView]::Registry64)
    $factoryMarker = $factoryMarkerBase.OpenSubKey('SOFTWARE\FLYTIMP\UpdateHealth\3f2504e0-4f89-41d3-9a0c-0305e82c3301',$false)
    if ($factoryMarker -and $factoryMarker.GetValueKind('State') -eq [Microsoft.Win32.RegistryValueKind]::String -and $factoryMarker.GetValueKind('RecipeId') -eq [Microsoft.Win32.RegistryValueKind]::String) {
        if ($factoryMarker.GetValue('State') -ceq 'failed' -and $factoryMarker.GetValue('RecipeId') -ieq '3f2504e0-4f89-41d3-9a0c-0305e82c3301') {
            $factoryNames = $factoryMarker.GetValueNames()
            $factoryFailedUpdate = $factoryNames -contains 'PreviousRemovalPending' -and
                $factoryMarker.GetValueKind('PreviousRemovalPending') -eq [Microsoft.Win32.RegistryValueKind]::DWord -and
                $factoryMarker.GetValue('PreviousRemovalPending') -eq 1
            if (-not $factoryFailedUpdate) {
                $factoryAttempt = [DateTimeOffset]::MinValue
                $factoryStamp = if ($factoryNames -contains 'FirstFailureUtc') { 'FirstFailureUtc' } else { 'LastAttemptUtc' }
                $factoryNow = [DateTime]::UtcNow
                $factoryFailedUpdate = $factoryMarker.GetValueKind($factoryStamp) -eq [Microsoft.Win32.RegistryValueKind]::String -and
                    [DateTimeOffset]::TryParseExact($factoryMarker.GetValue($factoryStamp), 'o', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$factoryAttempt) -and
                    $factoryAttempt.UtcDateTime -le $factoryNow -and $factoryAttempt.UtcDateTime -ge $factoryNow.AddDays(-7)
            }
        }
    }
} catch { $factoryFailedUpdate = $false } finally {
    try {
        if ($factoryMarker) { $factoryMarker.Dispose() }
        if ($factoryMarkerBase) { $factoryMarkerBase.Dispose() }
    } catch { $factoryFailedUpdate = $false }
}
if ($Explain -and $factoryFailedUpdate) { Write-Host 'A failed update marker exists for this application' }
Write-Output ([bool](($versions.Count -gt 0 -or $repairVersions.Count -gt 0 -or $factoryFailedUpdate) -and -not $currentOrNewer -and -not $repairNewer)).ToString()
} catch { if ($Explain) { Write-Host ('Detection failed: ' + $_.Exception.Message) }; Write-Output 'False' }
exit 0
