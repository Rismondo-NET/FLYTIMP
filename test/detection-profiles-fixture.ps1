param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
function Assert($v,$m){if(-not $v){throw $m}}
$template=Join-Path $Scratch 'version.dll'
Add-Type -TypeDefinition '[assembly:System.Reflection.AssemblyFileVersion("2.0.0.0")][assembly:System.Reflection.AssemblyProduct("Fabrikam Editor")] public class DetectionFixture {}' -OutputAssembly $template -OutputType Library
foreach($arch in @('x86','x64','arm64','neutral')){
    $bytes=[IO.File]::ReadAllBytes($template);$offset=[BitConverter]::ToUInt32($bytes,60)
    if($arch -ne 'neutral'){
        $machine=switch($arch){'x86'{0x14c}'x64'{0x8664}'arm64'{0xaa64}}
        [BitConverter]::GetBytes([uint16]$machine).CopyTo($bytes,$offset+4)
        if($arch -eq 'x86'){[BitConverter]::GetBytes([uint32]0).CopyTo($bytes,$offset+24+208)}
    }
    [IO.File]::WriteAllBytes((Join-Path $Scratch ($arch+'.exe')),$bytes)
}
$base=@{name='Fabrikam Editor 1.0.0 ESR (x64 en-US)';publisher='Example Corporation';version='0.1';key='{11111111-1111-1111-1111-111111111111}';view='Registry32';icon='"'+(Join-Path $Scratch 'x64.exe')+'",0'}
$recipe=@{source='winget';wingetId='Unfamiliar.Product';name='Fabrikam Editor ESR';publisher='Example Corporation';architecture='x64';detectionRegistryKey='SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\{22222222-2222-2222-2222-222222222222}'}
$cases=@()
function Case($Name,$Entries,$Target='3.0',$Eligible=$false,$Detected=$false,$Architecture='x64',$Msi=$null,$Release=@{},$ExtraMock=''){
    $r=$recipe.Clone();$r.architecture=$Architecture
    $q=Get-FactoryVersionQuery $r $Msi $Release
    # Substitute only the OS inventory boundary. Matching, PE inspection, file
    # versions and generated Intune scripts execute in a fresh PowerShell process.
    $json=ConvertTo-Json -InputObject @($Entries) -Compress -Depth 6
    $mock='function Get-FactoryInstalledEntries { ConvertFrom-Json '+(Quote-PS $json)+' }'+"`r`n"
    $q=$q.Replace('$versions = @()',$mock+$ExtraMock+'$versions = @()')
    $rules=New-FactoryVersionRules $q $Target
    foreach($kind in @('detection','requirement')){Set-Content (Join-Path $Scratch ($Name+'-'+$kind+'.ps1')) $rules[$kind] -Encoding UTF8}
    $script:cases+=@{name=$Name;eligible=$Eligible;detected=$Detected}
}
Case 'older-binary-stale-registry' @($base) '3.0' $true
Case 'equal' @($base) '2.0' $false $true
Case 'newer' @($base) '1.0' $false $true
$entry=$base.Clone();$entry.view='Registry64';Case 'other-view' @($entry) '3.0' $true
$entry=$base.Clone();$entry.icon=Join-Path $Scratch 'x86.exe';Case 'wrong-architecture' @($entry)
Case 'x86-target' @($entry) '3.0' $true $false 'x86'
$entry=$base.Clone();$entry.icon=Join-Path $Scratch 'arm64.exe';Case 'arm64-target' @($entry) '3.0' $true $false 'arm64'
$entry=$base.Clone();$entry.icon=Join-Path $Scratch 'neutral.exe';Case 'ambiguous-architecture' @($entry)
$entry.view='Registry64';Case 'neutral-single-registration' @($entry) '2.0' $false $true
$entry=$base.Clone();$entry.publisher='Different Corporation';Case 'wrong-publisher' @($entry)
$entry=$base.Clone();$entry.name='Fabrikam Editor (x64 en-US)';Case 'different-channel' @($entry)
$entry=$base.Clone();$entry.name='Fabrikam Editor ESR Tools';Case 'different-product' @($entry)
$entry=$base.Clone();$entry.icon=(Join-Path $Scratch 'x64.exe')+' /quiet';Case 'icon-command-rejected' @($entry)
$entry=$base.Clone();$entry.icon=Join-Path $Scratch 'missing.exe';Case 'unverifiable-match-blocks-update' @($base,$entry)
Case 'absent' @()
# A copy installed per user for the SYSTEM account lives in its profile, where no user can run it: it neither counts
# as installed nor makes the device eligible for an update.
$entry=$base.Clone();$entry.installLocation='C:\WINDOWS\system32\config\systemprofile\AppData\Local\Programs\Fabrikam Editor';Case 'installed-for-system-only' @($entry)
Case 'msi-package-exe-installation' @($base) '3.0' $true $false 'x64' @{UpgradeCode='{E20A0836-38C7-414C-BF15-DAB1498E55EC}';ProductName='Fabrikam Editor ESR';Manufacturer='Example Corporation';IsWrapper=$false}
# Exact package identities can survive a catalogue/installed publisher mismatch.
# A name alone never relaxes the publisher check.
$entry=$base.Clone();$entry.publisher='Actual Publisher';$entry.key='{22222222-2222-2222-2222-222222222222}'
Case 'exact-registration-code' @($entry) '2.0' $false $true
$entry.key='{33333333-3333-3333-3333-333333333333}'
Case 'manifest-product-code' @($entry) '2.0' $false $true 'x64' $null @{productCode=$entry.key}
Case 'manifest-arp-code-without-publisher' @($entry) '2.0' $false $true 'x64' $null @{appsAndFeaturesEntries=@(@{DisplayName=$recipe.name;ProductCode=$entry.key})}
$entry.name='Fabrikam Editor Beta'
Case 'exact-code-wrong-channel' @($entry) '2.0' $false $false 'x64' $null @{productCode=$entry.key}

$bundle=@{name='Fabrikam Editor ESR';publisher='Actual Publisher';key='{22222222-2222-2222-2222-222222222222}';view='Registry32';version='90.0';icon=(Join-Path $Scratch 'x86.exe');bundleProviderKey='bundle-provider';bundleUpgradeCodes=@('{44444444-4444-4444-4444-444444444444}')}
$productCode='{55555555-5555-5555-5555-555555555555}'
$provider=@{productCode=$productCode;dependents=@('bundle-provider')}
$product=@{name='Fabrikam Editor ESR';publisher='Actual Publisher';architecture='x64';version='2.0'}
function BundleCase($Name,$Bundle,$Providers,$Products,$Target='2.0',$Eligible=$false,$Detected=$false,$Release=@{}){
    $mock='function Get-FactoryDependencyProviders { ConvertFrom-Json '+(Quote-PS (ConvertTo-Json -InputObject @($Providers) -Compress -Depth 5))+' }'+"`r`n"
    $mock+='function Get-FactoryInstalledMsiEvidence($ProductCode) { $products=ConvertFrom-Json '+(Quote-PS (ConvertTo-Json -InputObject $Products -Compress -Depth 5))+'; $products.$ProductCode }'+"`r`n"
    Case $Name @($Bundle) $Target $Eligible $Detected 'x64' $null $Release $mock
}
BundleCase 'bundle-x86-launcher-x64-product' $bundle @($provider) @{$productCode=$product} '2.0' $false $true
BundleCase 'bundle-product-older-than-target' $bundle @($provider) @{$productCode=$product} '3.0' $true
BundleCase 'bundle-product-newer-than-target' $bundle @($provider) @{$productCode=$product} '1.0' $false $true
BundleCase 'bundle-no-dependency-edge' $bundle @() @{$productCode=$product}
$unrelated=$provider.Clone();$unrelated.dependents=@('another-bundle')
BundleCase 'bundle-unrelated-provider' $bundle @($unrelated) @{$productCode=$product}
BundleCase 'bundle-product-absent' $bundle @($provider) @{}
$prerequisite=$product.Clone();$prerequisite.name='Fabrikam Runtime';$prerequisite.version='99.0'
BundleCase 'bundle-runtime-is-not-application' $bundle @($provider) @{$productCode=$prerequisite}
$wrong=$product.Clone();$wrong.architecture='x86'
BundleCase 'bundle-wrong-product-architecture' $bundle @($provider) @{$productCode=$wrong}
$wrong=$product.Clone();$wrong.publisher='Unrelated Publisher'
BundleCase 'bundle-wrong-component-publisher' $bundle @($provider) @{$productCode=$wrong}
$newBundle=$bundle.Clone();$newBundle.key='{66666666-6666-6666-6666-666666666666}'
BundleCase 'bundle-changed-code-no-family-match' $newBundle @($provider) @{$productCode=$product}
BundleCase 'bundle-upgrade-family' $newBundle @($provider) @{$productCode=$product} '2.0' $false $true @{appsAndFeaturesEntries=@(@{DisplayName=$recipe.name;UpgradeCode=$bundle.bundleUpgradeCodes[0]})}

# Exercise the MSI evidence guard with a Windows Installer API substitute. No
# products are installed and no machine registry keys are modified by this test.
$api=[pscustomobject]@{state=5;values=@{AssignmentType='1';LocalPackage=$template;ProductName='Fabrikam Editor ESR';Publisher='Actual Publisher';VersionString='2.0'}}
$api|Add-Member ScriptMethod ProductState {param($code) $this.state}
$api|Add-Member ScriptMethod ProductInfo {param($code,$property) $this.values[$property]}
$savedMsiArchitecture=${function:Get-FactoryMsiArchitecture}
function Get-FactoryMsiArchitecture {param($Path) 'x64'}
Assert ((Get-FactoryInstalledMsiEvidence $productCode $api).version -eq '2.0') 'Installed machine product rejected'
foreach($state in @(1,2,-1)){$api.state=$state;Assert ($null -eq (Get-FactoryInstalledMsiEvidence $productCode $api)) 'Advertised or absent MSI counted as installed'}
$api.state=5;$api.values.AssignmentType='0'
Assert ($null -eq (Get-FactoryInstalledMsiEvidence $productCode $api)) 'Per-user or SYSTEM-only MSI counted as installed'
$api.values.AssignmentType='1';$api.values.LocalPackage=Join-Path $Scratch 'missing.msi'
Assert ($null -eq (Get-FactoryInstalledMsiEvidence $productCode $api)) 'MSI without cached architecture evidence accepted'
${function:Get-FactoryMsiArchitecture}=$savedMsiArchitecture
$q=Get-FactoryVersionQuery @{name='Custom';publisher='Example';architecture='x64';detectionPath=$Scratch;detectionFile='x64.exe';detectionRegistryKey=$recipe.detectionRegistryKey} $null
Assert (-not $q.Contains('Get-FactoryRegisteredVersions')) 'Explicit file probe was replaced'
$q=Get-FactoryVersionQuery @{name='Custom';publisher='Example';architecture='x64';detectionRegistryKey='SOFTWARE\Custom\Product'} $null
Assert (-not $q.Contains('Get-FactoryRegisteredVersions')) 'Custom registry probe was replaced'
$q=Get-FactoryVersionQuery @{name='Marketing name';publisher='Example';architecture='x64'} $null @{appsAndFeaturesEntries=@(@{DisplayName='Fabrikam Editor ESR';Publisher='Example Corporation'})}
. (Join-Path $PSScriptRoot 'generated-script-assertions.ps1')
$identities=Get-FixtureAssignmentValue (Get-FixtureScriptAst $q) 'identities'
Assert (@($identities | Where-Object {$_.name -eq 'Fabrikam Editor ESR' -and $_.publisher -eq 'Example Corporation'}).Count -eq 1) 'Manifest ARP identity was discarded'
Assert ((Convert-FactoryProductName 'Product 365') -eq 'product 365') 'Integer product edition was stripped'
Assert ((Convert-FactoryProductName 'Product 1.2 ESR (x86 de)') -eq 'product esr') 'Version normalization lost channel'
$cases | ConvertTo-Json | Set-Content (Join-Path $Scratch 'cases.json') -Encoding UTF8
'GENERAL_DETECTION_PASSED'
