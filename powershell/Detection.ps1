function Convert-FactoryProductName([string]$Value){
    # Remove version tokens and conventional locale/architecture suffixes only.
    # Edition/channel words (ESR, Beta, Enterprise, etc.) remain part of identity.
    $value=$Value.Trim() -replace '(?i)\s*\((?:(?:x86|x64|arm64|32-bit|64-bit)(?:\s+[a-z]{2}(?:-[a-z]{2})?)?|[a-z]{2}-[a-z]{2})\)\s*$',''
    ($value -replace '(?<!\S)v?\d+(?:\.\d+){1,3}(?!\S)','' -replace '\s+',' ').Trim().ToLowerInvariant()
}
function Get-FactoryInstalledEntriesMachine {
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
function Get-FactoryDependencyProvidersMachine {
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
function Get-FactoryInstalledMsiEvidenceMachine([string]$ProductCode,$Installer=$null){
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
function Get-FactoryBundleVersionsMachine($Entry,[string]$Architecture){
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
function Get-FactoryRegisteredProductData($Identities=$null) {
    # Product metadata contains exact identities, never executable paths or commands.
    $products=Get-Content -LiteralPath (Join-Path (Split-Path $PSScriptRoot -Parent) 'catalog/registered-products.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if($null -eq $Identities){foreach($product in $products){$product};return}
    if($FactoryBuildSelections){$FactoryBuildSelections.registeredIdentities.Add(@($Identities))}
    $selected=(Invoke-FactoryBuildCatalogue 'registered-products.json' @($products) @{identities=@($Identities)}).result
    foreach($product in $selected){$product}
}
function Get-FactoryRegisteredVersionsMachine($Identities,[string]$Architecture,$Entries=$null,$Profiles=$FactoryRegisteredProducts){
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
function Get-FactoryDetectionIdentities($Recipe,$Msi,$Release){
    # Source-provided names are data, never a source-ID to executable-path lookup.
    $identities=@()
    if($Recipe.name -and $Recipe.publisher){$identities+=@{name=[string]$Recipe.name;publisher=[string]$Recipe.publisher}}
    if($Msi.ProductName -and $Msi.Manufacturer){$identities+=@{name=[string]$Msi.ProductName;publisher=[string]$Msi.Manufacturer}}
    foreach($entry in @($Release.appsAndFeaturesEntries)){
        $name=if($entry.DisplayName){[string]$entry.DisplayName}else{[string]$Recipe.name}
        if($name -and ($entry.Publisher -or $entry.ProductCode -or $entry.UpgradeCode)){$identities+=@{name=$name;publisher=[string]$entry.Publisher;productCode=[string]$entry.ProductCode;upgradeCode=[string]$entry.UpgradeCode}}
    }
    if($Release.productCode -and $Recipe.name){$identities+=@{name=[string]$Recipe.name;productCode=[string]$Release.productCode}}
    if($Recipe.name -and $Recipe.detectionRegistryKey -match '^SOFTWARE\\(?:WOW6432Node\\)?Microsoft\\Windows\\CurrentVersion\\Uninstall\\([^\\]+)$'){
        $identities+=@{name=[string]$Recipe.name;productCode=$Matches[1]}
    }
    $identities
}
function Get-FactoryRegisteredQuery($Recipe,$Msi,$Release,[ValidateSet('machine','user')][string]$Context,[bool]$ArchitectureKnown,[bool]$FileProbe,[bool]$NativeMsi=$false,[switch]$AllowPartialMsi){
    $identities=@(Get-FactoryDetectionIdentities $Recipe $Msi $Release)
    $registeredProbe=$ArchitectureKnown -and -not $FileProbe -and $identities.Count -gt 0 -and
        (-not $Recipe.detectionRegistryKey -or $Recipe.detectionRegistryKey -match '^SOFTWARE\\(?:WOW6432Node\\)?Microsoft\\Windows\\CurrentVersion\\Uninstall\\[^\\]+$')
    if(-not $registeredProbe){return}
    $helpers=''
    if($Context -eq 'user' -and -not $NativeMsi){
        foreach($name in @('Get-FactoryMsiProductValue','Get-FactoryUserMsiProducts')){$helpers+='function '+$name+' {'+(Get-FactoryDetectionFunction $name -Context $Context)+"}`r`n"}
    }
    foreach($name in @('Convert-FactoryProductName','Get-FactoryInstalledEntries','Get-FactoryDependencyProviders','Get-FactoryInstalledMsiEvidence','Get-FactoryBundleVersions','Get-FactoryRegisteredVersions')){$helpers+='function '+$name+' {'+(Get-FactoryDetectionFunction $name -Context $Context)+"}`r`n"}
    $helpers+="`$FactoryRegisteredProducts = "+(ConvertTo-FactoryJsonExpression @(Get-FactoryRegisteredProductData $identities))+"`r`n"
    $expected=Get-FactoryInstalledArchitectureExpression $Recipe $Release
    $scope=if($Context -eq 'user'){' -Context user'}else{''}
    if($Context -eq 'user' -and $AllowPartialMsi){$scope+=' -ReadState $factoryUserMsiRead'}
    $probe="`$identities = "+(ConvertTo-FactoryJsonExpression @($identities))+"`r`n`$versions += @(Get-FactoryRegisteredVersions -Identities `$identities -Architecture "+$expected+$scope+")"
    @{helpers=$helpers;probe=$probe}
}
function Get-FactoryFileVersionProbe($Recipe,$Release,[switch]$User){
    $folderExpansion=if(-not $User){@'
# Match Windows environment variable names without relying on the PowerShell host's bitness.
$nativeProgramFiles = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$x86ProgramFiles = if (${env:ProgramFiles(x86)}) { ${env:ProgramFiles(x86)} } else { $env:ProgramFiles }
$folder = [regex]::Replace($folder, '(?i)%Program(?:Files(?:\(x86\))?|W6432)%', {
    param($token)
    switch ($token.Value) {
        '%ProgramW6432%' { $nativeProgramFiles }
        '%ProgramFiles(x86)%' { $x86ProgramFiles }
        default {
            if ($expectedArchitecture -eq 'x86') { $x86ProgramFiles }
            elseif ($expectedArchitecture -in @('x64','arm64')) { $nativeProgramFiles }
            else { $env:ProgramFiles }
        }
    }
})
'@}
    @"
`$folder = $(Quote-PS $Recipe.detectionPath)
`$expectedArchitecture = $(Get-FactoryInstalledArchitectureExpression $Recipe $Release)
$folderExpansion
`$file = Join-Path ([Environment]::ExpandEnvironmentVariables(`$folder)) $(Quote-PS $Recipe.detectionFile)
if (`$Explain) { Write-Host ('Executable probe: ' + `$file + ' (expected ' + `$expectedArchitecture + ')') }
if (Test-Path -LiteralPath `$file -PathType Leaf) {
    if (`$expectedArchitecture -in @('x86','x64','arm64')) {
        `$observed = Get-FactoryPEArchitecture `$file
        if (-not (Test-FactoryArchitectureMatch `$observed `$expectedArchitecture) -and -not (`$observed -eq 'neutral' -and `$expectedArchitecture -in @('x86','x64'))) {
            throw 'Installed executable architecture differs from the requested application variant'
        }
    }
    `$info = [Diagnostics.FileVersionInfo]::GetVersionInfo(`$file)
    if (`$info.FileMajorPart -eq 0 -and `$info.FileMinorPart -eq 0 -and `$info.FileBuildPart -eq 0 -and `$info.FilePrivatePart -eq 0) { throw 'Installed executable has no usable version resource (0.0.0.0)' }
    `$versions += ("{0}.{1}.{2}.{3}" -f `$info.FileMajorPart, `$info.FileMinorPart, `$info.FileBuildPart, `$info.FilePrivatePart)
}
"@
}
function Get-FactoryPatchedMsiCandidates($Msi,[string]$Installer){
    $codes='@('+(Quote-PS $Msi.ProductCode)+', '+(Quote-PS $Msi.PatchedProductCode)+')'
    if($Msi.UpgradeCode){$codes+=' + @('+$Installer+'.RelatedProducts('+(Quote-PS $Msi.UpgradeCode)+'))'}
    '@('+$codes+' | Select-Object -Unique)'
}
# A major patch can replace the original code. Require complete evidence for an update
# and query only the replacement code when confirming a successful installation.
function Get-FactoryPatchedMsiMachineProbe($Msi,[string]$Architecture){
    $codes=if($Msi.PatchedProductCode){Get-FactoryPatchedMsiCandidates $Msi '$installer'}else{'@('+(Quote-PS $Msi.ProductCode)+')'}
    $checkArchitecture=if($Architecture -in @('x86','x64','arm64')){@"
        `$cache = [string]`$installer.ProductInfo(`$product, 'LocalPackage')
        if (-not `$cache) { throw 'Installed MSI has no cached package' }
        `$observed = Get-FactoryMsiArchitecture `$cache
        if (`$observed -eq 'unknown') { throw 'Unable to verify the installed MSI architecture' }
        if (-not (Test-FactoryArchitectureMatch `$observed $(Quote-PS $Architecture))) { continue }
"@}
    @"
`$installer = New-Object -ComObject WindowsInstaller.Installer
`$factorySystemAccount = [Security.Principal.WindowsIdentity]::GetCurrent().IsSystem
try {
    foreach (`$product in $codes) {
        `$state = `$installer.ProductState(`$product)
        if (`$state -in @(-1,1,2)) { continue }
        if (`$state -ne 5) { throw "Unable to verify MSI installation state for `$product" }
        `$scope = [string]`$installer.ProductInfo(`$product, 'AssignmentType')
        if (`$scope -eq '0' -and -not `$factorySystemAccount) { continue }
        if (`$scope -notin @('0','1')) { throw "Unable to verify MSI installation scope for `$product" }
$checkArchitecture
        `$version = [string]`$installer.ProductInfo(`$product, 'VersionString')
        `$parsed = `$null
        if (-not [version]::TryParse(`$version, [ref]`$parsed)) { throw "Unable to verify the installed MSI version for `$product" }
        if (`$scope -eq '0') { `$repairVersions += `$version } else { `$versions += `$version }
    }
} finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject(`$installer) }
"@
}
function Get-FactoryVersionQueryMachine($Recipe,$Msi,$Release){
    $probes=@()
    $architecture=[string]$Recipe.architecture
    $architectureKnown=$architecture -in @('x86','x64','arm64')
    $fileProbe=[bool]($Recipe.detectionPath -and $Recipe.detectionFile)
    $helpers=''
    if($architectureKnown){
        foreach($functionName in @('Convert-FactoryArchitecture','Get-FactoryPEArchitecture','Get-FactoryMsiArchitecture','Test-FactoryArchitectureMatch')){$helpers+='function '+$functionName+' {'+(Get-FactoryDetectionFunction $functionName)+"}`r`n"}
    }
    if($Msi.MajorPatchIdentity){$probes+=Get-FactoryPatchedMsiMachineProbe $Msi $architecture}
    elseif($Msi -and ($Msi.UpgradeCode -or $Msi.ProductCode) -and -not $Msi.IsWrapper){$probes+=@"
`$installer = New-Object -ComObject WindowsInstaller.Installer
`$factorySystemAccount = [Security.Principal.WindowsIdentity]::GetCurrent().IsSystem
try {
`$versions += @(foreach (`$product in $(if($Msi.UpgradeCode){"`$installer.RelatedProducts("+(Quote-PS $Msi.UpgradeCode)+")"}else{"@("+(Quote-PS $Msi.ProductCode)+")"})) {
    try {
    `$factoryScope = [string]`$installer.ProductInfo(`$product, 'AssignmentType')
    if (`$factoryScope -ne '1' -and -not (`$factoryScope -eq '0' -and `$factorySystemAccount)) { continue }
    $(if($architectureKnown){"`$localPackage = [string]`$installer.ProductInfo(`$product, 'LocalPackage'); if (-not `$localPackage -or -not (Test-FactoryArchitectureMatch (Get-FactoryMsiArchitecture `$localPackage) "+(Quote-PS $architecture)+")) { continue }"})
    # A SYSTEM-only copy needs repair but must never satisfy successful-installation detection.
    if (`$factoryScope -eq '0') { `$repairVersions += [string]`$installer.ProductInfo(`$product, 'VersionString'); continue }
    [string]`$installer.ProductInfo(`$product, 'VersionString')
    } catch { if (`$Explain) { Write-Host ('Skipping MSI registration '+`$product+': '+`$_.Exception.Message) } }
})
} finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject(`$installer) }
"@}
    $registered=Get-FactoryRegisteredQuery $Recipe $Msi $Release machine $architectureKnown $fileProbe
    $registeredProbe=$null -ne $registered
    if($registeredProbe){$helpers+=$registered.helpers;$probes+=$registered.probe}
    if($Recipe.detectionRegistryKey -and -not $registeredProbe -and (-not $architectureKnown -or -not $fileProbe)){
        if($architecture -eq 'arm64' -and -not ($Msi -and $Msi.UpgradeCode -and -not $Msi.IsWrapper)){throw 'ARM64 automatic detection requires an installed executable path or a native MSI identity; registry version alone cannot distinguish x64'}
        if($architecture -eq 'x86'){$probes+=@"
`$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine,[Microsoft.Win32.RegistryView]::Registry32)
try {
    `$key = `$base.OpenSubKey($(Quote-PS ($Recipe.detectionRegistryKey -replace '^SOFTWARE\\WOW6432Node\\','SOFTWARE\')))
    if (`$key) { try { `$value = `$key.GetValue('DisplayVersion'); `$versions += [string]`$value } finally { `$key.Dispose() } }
} finally { `$base.Dispose() }
"@}elseif($architecture -ne 'arm64'){$probes+=@"
$(if($architecture -eq 'x64'){"if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() -eq 'Arm64') { throw 'x64 registry-only identity is ambiguous on ARM64; configure an executable probe' }"})
`$key = $(Quote-PS ('HKLM:\'+$Recipe.detectionRegistryKey))
if (Test-Path -LiteralPath `$key) {
    `$entry = Get-ItemProperty -LiteralPath `$key -ErrorAction Stop
    `$versions += [string]`$entry.DisplayVersion
}
"@}}
    if($fileProbe){$probes+=Get-FactoryFileVersionProbe $Recipe $Release}
    if(-not $probes.Count){throw 'A stable MSI UpgradeCode, registry version key or version-based file detection rule is required'}
    $helpers+"`$repairVersions = @()`r`n`$versions = @()`r`n"+($probes -join "`r`n")
}
function Get-FactoryInstalledVersionParser {
    'function Convert-InstalledVersion {'+${function:Convert-FactoryNumericVersion}.ToString()+"}`r`n"
}
function Get-FactoryVersionRemovalClause([string]$MarkerId,[string]$Context,[string]$ReleaseVersion,[switch]$BundleQuery){
    $clause=New-FactoryRemovalVerificationClause $MarkerId $Context $ReleaseVersion
    if(-not $BundleQuery -or -not $clause){return $clause}
    # Detection already requires the bundle target. Supply the corresponding release to the marker check.
    return "`r`n& {`r`n"+'$versions = @([version]'+(Quote-PS ((Convert-FactoryVersion $ReleaseVersion).ToString()))+')'+$clause+"}`r`n"
}
function Get-FactoryBundleQueryFailure([ValidateSet('detect','require')][string]$Rule){
    $action=if($Rule -eq 'detect'){"[Console]::Error.WriteLine(`$_.Exception.Message); exit 1"}else{"Write-Output 'True'; exit 0"}
    'if ($_.Exception.Data[''FactoryCode''] -eq ''UNKNOWN_APPX_BUNDLE_IDENTITY'') { '+$action+' }; '
}
function New-FactoryVersionRules([string]$Query,[string]$Target,[ValidateSet('machine','user')][string]$Context='machine',[string]$MarkerId='',[ValidateRange(1,365)][int]$FailedUpdateDays=7,[string]$VerifyRemovalVersion='',[switch]$BundleQuery,[string]$RecoveryVersion=$Target){
    if($Context -eq 'user'){return New-FactoryUserVersionRules $Query $Target $MarkerId $FailedUpdateDays $VerifyRemovalVersion -BundleQuery:$BundleQuery -RecoveryVersion $RecoveryVersion}
    $normalizedTarget=Convert-FactoryVersion $Target
    $common=@"
`$Explain = `$args -contains '-Explain'
`$ErrorActionPreference = 'Stop'
$(Get-FactoryInstalledVersionParser)
try {
`$repairVersions = @()
$Query
`$versions = @(`$versions | ForEach-Object {
    `$parsed = Convert-InstalledVersion ([string]`$_)
    if (`$parsed) { `$parsed } elseif (`$Explain) { Write-Host 'Skipping an installation with no usable numeric version.' }
})
`$repairVersions = @(`$repairVersions | ForEach-Object { Convert-InstalledVersion ([string]`$_) })
`$target = [version]$(Quote-PS $normalizedTarget.ToString())
`$currentOrNewer = @(`$versions | Where-Object { `$_ -ge `$target }).Count -gt 0
`$repairNewer = @(`$repairVersions | Where-Object { `$_ -gt `$target }).Count -gt 0
if (`$Explain) {
    Write-Host ('Target version: ' + `$target)
    Write-Host ('Installed versions: ' + (`$versions -join ', '))
    if (`$repairVersions.Count) { Write-Host ('SYSTEM-only installations needing repair: ' + (`$repairVersions -join ', ')) }
    if (-not `$versions.Count -and -not `$repairVersions.Count) { Write-Host 'No installation matched the configured identity, path and architecture.' }
    elseif (`$currentOrNewer) { Write-Host 'An equal or newer version is installed; an update is not required.' }
    elseif (`$repairNewer) { Write-Host 'A newer SYSTEM-only installation exists; this package must not downgrade it.' }
    elseif (`$repairVersions.Count) { Write-Host 'A matching SYSTEM-only installation is eligible for repair.' }
    else { Write-Host 'An older matching installation is eligible for update.' }
}
"@
    # Any equal/newer installation blocks an update, including an older side-by-side copy.
    $confirmRemoval=Get-FactoryVersionRemovalClause $MarkerId system $VerifyRemovalVersion -BundleQuery:$BundleQuery
    $detectFailure=if($BundleQuery){Get-FactoryBundleQueryFailure detect}else{''}
    $requireFailure=if($BundleQuery){Get-FactoryBundleQueryFailure require}else{''}
    $rules=@{detection=$common+"`r`nif (`$currentOrNewer) { ${confirmRemoval}Write-Output 'Installed'; exit 0 }; exit 1`r`n} catch { ${detectFailure}if (`$Explain) { Write-Host ('Detection failed: ' + `$_.Exception.Message) }; exit 1 }";
      requirement=$common+"`r`nWrite-Output ([bool]((`$versions.Count -gt 0 -or `$repairVersions.Count -gt 0) -and -not `$currentOrNewer -and -not `$repairNewer)).ToString()`r`n} catch { ${requireFailure}if (`$Explain) { Write-Host ('Detection failed: ' + `$_.Exception.Message) }; Write-Output 'False' }`r`nexit 0"}
    if(-not [string]::IsNullOrWhiteSpace($MarkerId)){
        $clause=New-FactoryFailedUpdateRequirementClause $MarkerId machine $FailedUpdateDays -PackageVersion $RecoveryVersion
        $rules.requirement=$rules.requirement.Replace("`r`nWrite-Output ","`r`n"+$clause+'Write-Output ').Replace('($versions.Count -gt 0 -or $repairVersions.Count -gt 0)','($versions.Count -gt 0 -or $repairVersions.Count -gt 0 -or $factoryFailedUpdate)')
    }
    $rules
}

# Separate endpoint implementations keep machine and user scope independent.
function Get-FactoryInstalledEntriesUser([string]$Context='user') {
    # HKCU Software is shared between views: read it once for the executing user.
    foreach($view in @([Microsoft.Win32.RegistryView]::Default)){
        if($view -eq [Microsoft.Win32.RegistryView]::Registry64 -and -not [Environment]::Is64BitOperatingSystem){continue}
        $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,$view)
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
function Get-FactoryDependencyProvidersUser([string]$Context='user') {
    # WiX stores provider IDs and their dependent bundles here. A cached setup
    # executable and dependency registration alone do not prove installation.
    foreach($view in @([Microsoft.Win32.RegistryView]::Default)){
        if($view -eq [Microsoft.Win32.RegistryView]::Registry64 -and -not [Environment]::Is64BitOperatingSystem){continue}
        $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,$view)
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
function Get-FactoryMsiProductValue($Product,[string]$Name){
    # IProduct's scalar properties are not exposed by every PowerShell COM adapter.
    if([Runtime.InteropServices.Marshal]::IsComObject($Product)){return $Product.GetType().InvokeMember($Name,[Reflection.BindingFlags]::GetProperty,$null,$Product,$null)}
    $Product.$Name
}
function Get-FactoryUserMsiProducts([string]$ProductCode,[string]$UpgradeCode,$Installer=$null,[string]$UserSid=([Security.Principal.WindowsIdentity]::GetCurrent().User.Value),[hashtable]$ReadState,[string]$PatchedProductCode,[switch]$RequireVersion){
    $ownsInstaller=$null -eq $Installer
    if($ownsInstaller){$Installer=New-Object -ComObject WindowsInstaller.Installer}
    try{
        # Verified locally against Windows Installer COM: ProductsEx(ProductCode, UserSid, Context).
        # Empty UserSid means the executing user; 3 = USERMANAGED (1) | USERUNMANAGED (2).
        # Never use S-1-1-0 (all users), MACHINE (4), or context-free ProductInfo here.
        # RelatedProducts supplies candidate codes only; ProductsEx establishes each user's instance.
        # InstallProperty uses that instance's ProductCode, UserSid and Context (MsiGetProductInfoEx).
        $codes=if($UpgradeCode){@($Installer.RelatedProducts($UpgradeCode))}else{@($ProductCode)}
        if($PatchedProductCode){$codes=@(@($ProductCode,$PatchedProductCode)+@($codes) | Select-Object -Unique)}
        foreach($code in $codes){
            try{$products=$Installer.ProductsEx([string]$code,'',3)}
            catch{if($null -eq $ReadState){throw};$ReadState.error=$_.Exception.Message;continue}
            foreach($product in $products){
                try{
                    $context=[int](Get-FactoryMsiProductValue $product 'Context')
                    $sid=[string](Get-FactoryMsiProductValue $product 'UserSid')
                    if($context -notin @(1,2) -or $sid -ne $UserSid){continue}
                    if([string]$product.InstallProperty('State') -ne '5'){continue}
                    $path=[string]$product.InstallProperty('LocalPackage')
                    if(-not $path -or -not (Test-Path -LiteralPath $path -PathType Leaf)){throw 'Installed user MSI has no readable cached identity'}
                    $version=[string]$product.InstallProperty('VersionString');$parsed=$null
                    if($RequireVersion -and -not [version]::TryParse($version,[ref]$parsed)){throw 'Installed user MSI has no readable numeric version'}
                    @{productCode=[string](Get-FactoryMsiProductValue $product 'ProductCode');context=$context;userSid=$sid;localPackage=$path;name=[string]$product.InstallProperty('ProductName');publisher=[string]$product.InstallProperty('Publisher');version=$version}
                }catch{if($null -eq $ReadState){throw};$ReadState.error=$_.Exception.Message}
            }
        }
    }finally{if($ownsInstaller){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($Installer)}}
}
function Get-FactoryInstalledMsiEvidenceUser([string]$ProductCode,$Installer=$null,[string]$Context='user',[string]$UserSid=([Security.Principal.WindowsIdentity]::GetCurrent().User.Value),[hashtable]$ReadState){
    foreach($product in @(Get-FactoryUserMsiProducts -ProductCode $ProductCode -Installer $Installer -UserSid $UserSid -ReadState $ReadState -RequireVersion)){
        try{
            $product.architecture=Get-FactoryMsiArchitecture $product.localPackage
            $product
        }catch{if($null -eq $ReadState){throw};$ReadState.error=$_.Exception.Message}
    }
}
function Get-FactoryBundleVersionsUser($Entry,[string]$Architecture,[string]$Context='user'){
    $codes=@(Get-FactoryDependencyProviders -Context user | Where-Object {
        $_.dependents -contains $Entry.bundleProviderKey -and
        $_.productCode -match '^\{[a-fA-F0-9-]{36}\}$' -and $_.productCode -ine $Entry.bundleProviderKey
    } | ForEach-Object {$_.productCode} | Select-Object -Unique)
    foreach($code in $codes){
        foreach($product in @(Get-FactoryInstalledMsiEvidence $code -Context user)){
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
}
function Get-FactoryRegisteredVersionsUser($Identities,[string]$Architecture,$Entries=$null,$Profiles=$FactoryRegisteredProducts,[string]$Context='user',$Installer=$null,[string]$UserSid=([Security.Principal.WindowsIdentity]::GetCurrent().User.Value),[hashtable]$ReadState){
    $candidateSubset=$null -ne $Entries;$architectureEntries=$null
    if($null -eq $Entries){$Entries=@(Get-FactoryInstalledEntries -Context user)}
    foreach($entry in $Entries){
        if(($entry.context -and $entry.context -ne 'user') -or ($entry.userSid -and $entry.userSid -ne $UserSid)){continue}
        $matched=@($Identities | Where-Object {
            $sameName=$_.name -and (Convert-FactoryProductName $_.name) -eq (Convert-FactoryProductName $entry.name)
            $exactCode=($_.productCode -and $_.productCode -ieq $entry.key) -or
                ($_.upgradeCode -and $entry.bundleProviderKey -and $entry.bundleUpgradeCodes -contains $_.upgradeCode)
            $sameName -and ($exactCode -or ($_.publisher -and $_.publisher.Trim() -ieq $entry.publisher.Trim()))
        }).Count -gt 0
        if(-not $matched){continue}
        try {
        if((Test-Path variable:Explain) -and $Explain){Write-Host ('Registered product: '+$entry.name+' ['+$entry.view+']')}
        if($entry.bundleProviderKey){
            Get-FactoryBundleVersions -Entry $entry -Architecture $Architecture -Context user
            continue
        }
        # MSI identity is stronger than its icon (which may be shared or point to
        # a launcher). Do not let an unusable icon invalidate native MSI detection.
        if($entry.windowsInstaller -eq 1 -and $entry.key -match '^\{[a-fA-F0-9-]{36}\}$'){
            foreach($product in @(Get-FactoryInstalledMsiEvidence -ProductCode $entry.key -Installer $Installer -Context user -UserSid $UserSid -ReadState $ReadState)){
                if(Test-FactoryArchitectureMatch $product.architecture $Architecture){$product.version}
            }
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
                    if($candidateSubset){$architectureEntries+=@(Get-FactoryInstalledEntries -Context user)}
                    $architectureEntries=@($architectureEntries | Where-Object {(-not $_.context -or $_.context -eq 'user') -and (-not $_.userSid -or $_.userSid -eq $UserSid)})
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
function Get-FactoryInstalledEntries([ValidateSet('machine','user')][string]$Context='machine'){
    if($Context -eq 'user'){Get-FactoryInstalledEntriesUser}else{Get-FactoryInstalledEntriesMachine}
}
function Get-FactoryDependencyProviders([ValidateSet('machine','user')][string]$Context='machine'){
    if($Context -eq 'user'){Get-FactoryDependencyProvidersUser}else{Get-FactoryDependencyProvidersMachine}
}
function Get-FactoryInstalledMsiEvidence([string]$ProductCode,$Installer=$null,[ValidateSet('machine','user')][string]$Context='machine',[string]$UserSid=([Security.Principal.WindowsIdentity]::GetCurrent().User.Value),[hashtable]$ReadState){
    if($Context -eq 'user'){Get-FactoryInstalledMsiEvidenceUser $ProductCode $Installer -UserSid $UserSid -ReadState $ReadState}else{Get-FactoryInstalledMsiEvidenceMachine $ProductCode $Installer}
}
function Get-FactoryBundleVersions($Entry,[string]$Architecture,[ValidateSet('machine','user')][string]$Context='machine'){
    if($Context -eq 'user'){Get-FactoryBundleVersionsUser $Entry $Architecture}else{Get-FactoryBundleVersionsMachine $Entry $Architecture}
}
function Get-FactoryRegisteredVersions($Identities,[string]$Architecture,$Entries=$null,$Profiles=$FactoryRegisteredProducts,[ValidateSet('machine','user')][string]$Context='machine',$Installer=$null,[string]$UserSid=([Security.Principal.WindowsIdentity]::GetCurrent().User.Value),[hashtable]$ReadState){
    if($Context -eq 'user'){Get-FactoryRegisteredVersionsUser $Identities $Architecture $Entries $Profiles -Installer $Installer -UserSid $UserSid -ReadState $ReadState}
    else{
        if($null -ne $Entries){$Entries=@($Entries | Where-Object {-not $_.context -or $_.context -eq 'machine'})}
        Get-FactoryRegisteredVersionsMachine $Identities $Architecture $Entries $Profiles
    }
}
function Get-FactoryDetectionFunction([string]$Name,[ValidateSet('machine','user')][string]$Context='machine'){
    # Embed the selected scope under the shared endpoint function name.
    # User scripts embed only user implementations, using the same public names.
    $implementation=$Name+$(if($Context -eq 'user'){'User'}else{'Machine'})
    if(-not (Test-Path ('function:\'+$implementation))){$implementation=$Name}
    (Get-Item ('function:\'+$implementation)).ScriptBlock.ToString()
}

function Get-FactoryVersionQueryUser($Recipe,$Msi,$Release,[string]$DetectionTarget=''){
    $probes=@()
    $architecture=[string]$Recipe.architecture
    $architectureKnown=$architecture -in @('x86','x64','arm64')
    $fileProbe=[bool]($Recipe.detectionPath -and $Recipe.detectionFile)
    $helpers=''
    if($fileProbe -and ($Recipe.detectionPath -notmatch '^(?i)%(LocalAppData|AppData|UserProfile)%(?:[\\/]|$)' -or $Recipe.detectionPath -match '(?:^|[\\/])\.\.(?:[\\/]|$)')){New-FactoryError -Code 'USER_CONTEXT_UNSUPPORTED_OPTION' -Message "user detection must point at the user's profile"}
    if($architectureKnown){
        foreach($functionName in @('Convert-FactoryArchitecture','Get-FactoryPEArchitecture','Get-FactoryMsiArchitecture','Test-FactoryArchitectureMatch')){$helpers+='function '+$functionName+' {'+(Get-FactoryDetectionFunction $functionName -Context user)+"}`r`n"}
    }
    $nativeMsi=$Msi -and ($Msi.UpgradeCode -or $Msi.ProductCode) -and -not $Msi.IsWrapper
    if($nativeMsi){
        foreach($functionName in @('Get-FactoryMsiProductValue','Get-FactoryUserMsiProducts')){$helpers+='function '+$functionName+' {'+(Get-FactoryDetectionFunction $functionName -Context user)+"}`r`n"}
        # Removal and architecture guards require a complete inventory. Detection can still
        # recognize a confirmed current copy if another candidate is unreadable.
        $readOption=' -RequireVersion'
        if($DetectionTarget){$readOption+=' -ReadState $factoryUserMsiRead'}
        if($Msi.PatchedProductCode){$readOption+=' -PatchedProductCode '+(Quote-PS $Msi.PatchedProductCode)}
        $onError=if($DetectionTarget){'$factoryUserMsiRead.error = $_.Exception.Message'}else{'throw'}
        $probes+=@"
`$versions += @(foreach (`$product in @(Get-FactoryUserMsiProducts -ProductCode $(Quote-PS $Msi.ProductCode) -UpgradeCode $(Quote-PS $Msi.UpgradeCode)$readOption)) {
    try {
        $(if($architectureKnown -and $Msi.MajorPatchIdentity){"`$observed = Get-FactoryMsiArchitecture `$product.localPackage; if (`$observed -eq 'unknown') { throw 'Unable to verify the installed MSI architecture' }; if (-not (Test-FactoryArchitectureMatch `$observed "+(Quote-PS $architecture)+")) { continue }"}elseif($architectureKnown){"if (-not (Test-FactoryArchitectureMatch (Get-FactoryMsiArchitecture `$product.localPackage) "+(Quote-PS $architecture)+")) { continue }"})
        `$product.version
    } catch { $onError }
})
"@
    }
    $registered=Get-FactoryRegisteredQuery $Recipe $Msi $Release user $architectureKnown $fileProbe $nativeMsi -AllowPartialMsi:([bool]$DetectionTarget)
    $registeredProbe=$null -ne $registered
    if($registeredProbe){$helpers+=$registered.helpers;$probes+=$registered.probe}
    if($Recipe.detectionRegistryKey -and -not $registeredProbe -and (-not $architectureKnown -or -not $fileProbe)){
        if($architecture -eq 'arm64' -and -not $nativeMsi){throw 'ARM64 automatic detection requires an installed executable path or a native MSI identity; registry version alone cannot distinguish x64'}
        $probes+=@"
`$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)
try {
    `$key = `$base.OpenSubKey($(Quote-PS ($Recipe.detectionRegistryKey -replace '^SOFTWARE\\WOW6432Node\\','SOFTWARE\')))
    if (`$key) { try { `$value = `$key.GetValue('DisplayVersion'); `$versions += [string]`$value } finally { `$key.Dispose() } }
} finally { `$base.Dispose() }
"@
    }
    if($fileProbe){$probes+=Get-FactoryFileVersionProbe $Recipe $Release -User}
    if(-not $probes.Count){throw 'A stable MSI UpgradeCode, registry version key or version-based file detection rule is required'}
    $query="`$versions = @()`r`n"+($probes -join "`r`n")
    if($DetectionTarget -and ($nativeMsi -or $registeredProbe)){
        $target=(Convert-FactoryVersion $DetectionTarget).ToString()
        $query="`$factoryUserMsiRead = @{error=`$null}`r`n"+$query+@"

`$factoryUserMsiError = `$factoryUserMsiRead.error
if (`$factoryUserMsiError) {
    # A verified current version settles detection. An unreadable sibling cannot authorize an update.
    `$verifiedCurrent = @(`$versions | Where-Object { (Convert-InstalledVersion ([string]`$_)) -ge [version]$(Quote-PS $target) }).Count -gt 0
    if (-not `$verifiedCurrent) { throw `$factoryUserMsiError }
}
"@
    }
    $helpers+$query
}
function Get-FactoryVersionQuery($Recipe,$Msi,$Release,[string]$DetectionTarget='',[switch]$InstalledIdentityOnly){
    if($Msi.PatchedProductCode -and -not $Msi.IsWrapper){
        # A namesake or the original MSI at the target version cannot confirm a major patch.
        $Recipe=@{architecture=$Recipe.architecture;installContext=$Recipe.installContext}
        $Release=@{}
        $Msi=if($InstalledIdentityOnly){@{MajorPatchIdentity=$true;ProductCode=$Msi.PatchedProductCode}}else{@{MajorPatchIdentity=$true;ProductCode=$Msi.ProductCode;PatchedProductCode=$Msi.PatchedProductCode;UpgradeCode=$Msi.UpgradeCode}}
    }
    if($Recipe.installContext -eq 'user'){Get-FactoryVersionQueryUser $Recipe $Msi $Release -DetectionTarget $DetectionTarget}else{Get-FactoryVersionQueryMachine $Recipe $Msi $Release}
}
function Add-FactoryUserQueryGuard([string]$Script,[ValidateSet('detection','requirement')][string]$Kind){
    $definition='function Test-FactoryUserIdentity {'+${function:Test-FactoryUserIdentity}.ToString()+"}`r`n"
    $exit=if($Kind -eq 'requirement'){"Write-Output 'False'; exit 0"}else{'exit 1'}
    $definition+@"
if (-not (Test-FactoryUserIdentity -Sid ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value))) {
    [Console]::Error.WriteLine('User-context evaluation requires the intended Windows user; service identity refused.')
    $exit
}
"@+"`r`n"+$Script
}
function New-FactoryUserVersionRules([string]$Query,[string]$Target,[string]$MarkerId='',[ValidateRange(1,365)][int]$FailedUpdateDays=7,[string]$VerifyRemovalVersion='',[switch]$BundleQuery,[string]$RecoveryVersion=$Target){
    $normalizedTarget=Convert-FactoryVersion $Target
    $common=@"
`$Explain = `$args -contains '-Explain'
`$ErrorActionPreference = 'Stop'
$(Get-FactoryInstalledVersionParser)
try {
$Query
`$versions = @(`$versions | ForEach-Object {
    `$parsed = Convert-InstalledVersion ([string]`$_)
    if (`$parsed) { `$parsed } elseif (`$Explain) { Write-Host 'Skipping an installation with no usable numeric version.' }
})
`$target = [version]$(Quote-PS $normalizedTarget.ToString())
`$currentOrNewer = @(`$versions | Where-Object { `$_ -ge `$target }).Count -gt 0
if (`$Explain) { Write-Host ('Target version: ' + `$target); Write-Host ('Installed user versions: ' + (`$versions -join ', ')) }
"@
    $confirmRemoval=Get-FactoryVersionRemovalClause $MarkerId user $VerifyRemovalVersion -BundleQuery:$BundleQuery
    $detection=$common+"`r`nif (`$currentOrNewer) { ${confirmRemoval}Write-Output 'Installed'; exit 0 }; exit 1`r`n} catch { [Console]::Error.WriteLine('Detection query failed: ' + `$_.Exception.Message); exit 1 }"
    $requireFailure=if($BundleQuery){Get-FactoryBundleQueryFailure require}else{''}
    $requirement=$common+"`r`nWrite-Output ([bool](`$versions.Count -gt 0 -and -not `$currentOrNewer)).ToString(); exit 0`r`n} catch { ${requireFailure}if (`$Explain) { Write-Host ('Requirement query failed: ' + `$_.Exception.Message) }; Write-Output 'False'; exit 0 }"
    if(-not [string]::IsNullOrWhiteSpace($MarkerId)){
        $clause=New-FactoryFailedUpdateRequirementClause $MarkerId user $FailedUpdateDays -PackageVersion $RecoveryVersion
        $requirement=$requirement.Replace("`r`nWrite-Output ","`r`n"+$clause+'Write-Output ').Replace('$versions.Count -gt 0 -and -not $currentOrNewer','($versions.Count -gt 0 -or $factoryFailedUpdate) -and -not $currentOrNewer')
    }
    @{detection=(Add-FactoryUserQueryGuard $detection detection);requirement=(Add-FactoryUserQueryGuard $requirement requirement)}
}
