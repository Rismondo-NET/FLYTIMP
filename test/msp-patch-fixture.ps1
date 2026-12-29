param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules/'+$builtin+'/'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/Factory.Operations.ps1')
function Assert($v,$m){if(-not $v){throw $m}}
function Throws([scriptblock]$Block,[string]$Pattern,[string]$Message){try{& $Block;throw "NOT_THROWN: $Message"}catch{if($_.Exception.Message -like 'NOT_THROWN*' -or $_.Exception.Message -notmatch $Pattern){throw "$Message ($($_.Exception.Message))"}}}

# The shape Windows Installer extracts from a vendor minor-upgrade patch: one target product, the exact
# version it accepts and the version it produces. Identifiers are fictional.
$product='{11111111-2222-3333-4444-555555555555}';$second='{66666666-7777-8888-9999-AAAAAAAAAAAA}'
function PatchXml([string]$Targets,[string]$Namespace=' xmlns="http://www.microsoft.com/msi/patch_applicability.xsd"'){"<MsiPatch$Namespace SchemaVersion=`"1.0.0.0`" PatchGUID=`"{ABCDEF01-2345-6789-ABCD-EF0123456789}`" MinMsiVersion=`"5`">$Targets<TargetProductCode>$product</TargetProductCode><ObsoletedPatch>{ABCDEF01-2345-6789-ABCD-EF0123456780}</ObsoletedPatch></MsiPatch>"}
function Target([string]$Code,[string]$Target,[string]$Updated,[string]$Comparison='Equal',[string]$Validate='true'){"<TargetProduct MinMsiVersion=`"500`"><TargetProductCode Validate=`"true`">$Code</TargetProductCode><TargetVersion Validate=`"$Validate`" ComparisonType=`"$Comparison`" ComparisonFilter=`"MajorMinorUpdate`">$Target</TargetVersion>$(if($Updated){"<UpdatedVersion>$Updated</UpdatedVersion>"})<TargetLanguage Validate=`"false`">0</TargetLanguage><UpgradeCode Validate=`"true`">{12121212-3434-5656-7878-909090909090}</UpgradeCode></TargetProduct>"}

$patch=ConvertFrom-FactoryPatchXml (PatchXml (Target $product.ToLowerInvariant() '2.0.0' '2.1.0'))
Assert ($patch.patchCode -eq '{ABCDEF01-2345-6789-ABCD-EF0123456789}') 'Patch code was not read'
Assert ($patch.targets.Count -eq 1 -and $patch.targets[0].productCode -eq $product) 'Target product code was not read in upper case'
Assert ($patch.targets[0].comparison -eq 'Equal' -and $patch.targets[0].filter -eq 'MajorMinorUpdate' -and $patch.targets[0].validate -eq $true -and $patch.targets[0].targetVersion -eq '2.0.0') 'Applicability was not read'
Assert ($patch.obsoletes.Count -eq 1) 'Obsoleted patches were not read'
Assert ((ConvertFrom-FactoryPatchXml (PatchXml (Target $product '2.0.0' '2.1.0') '')).targets.Count -eq 1) 'XML without a namespace was not read'
Assert ((Get-FactoryPatchVersion $patch) -eq '2.1.0') 'Patched version was not returned'
$two=ConvertFrom-FactoryPatchXml (PatchXml ((Target $product '2.0.0' '2.1.0')+(Target $second '1.0' '2.2.0' 'LessThanOrEqual' 'false')))
Assert ((Get-FactoryPatchVersion $two) -eq '2.2.0') 'The highest patched version was not returned'
Assert ((Get-FactoryPatchVersion $two @($product)) -eq '2.1.0') 'Product filter was ignored'
Throws {Get-FactoryPatchVersion $patch @('{00000000-0000-0000-0000-000000000000}')} 'does not update this product' 'A patch for another product was accepted'
Throws {Get-FactoryPatchVersion (ConvertFrom-FactoryPatchXml (PatchXml (Target $product '2.0.0' '')))} 'does not change the version' 'A small update was accepted for version detection'
Throws {Get-FactoryPatchVersion (ConvertFrom-FactoryPatchXml (PatchXml (Target $product '2.1.0' '2.1.0')))} 'keeps the product version' 'A patch that keeps the version was accepted'
Throws {ConvertFrom-FactoryPatchXml '<MsiDatabase/>'} 'not a Windows Installer patch' 'Another document was read as a patch'
Throws {ConvertFrom-FactoryPatchXml 'not xml'} 'not valid XML' 'Invalid XML was read'
Throws {ConvertFrom-FactoryPatchXml ((PatchXml (Target $product '2.0.0' '2.1.0')).Replace('PatchGUID="{ABCDEF01-2345-6789-ABCD-EF0123456789}"',''))} 'no valid patch code' 'A patch without a patch code was read'
Throws {ConvertFrom-FactoryPatchXml (PatchXml '')} 'does not name the products' 'A patch without targets was read'
Throws {ConvertFrom-FactoryPatchXml (PatchXml (Target 'not-a-guid' '2.0.0' '2.1.0'))} 'valid product code' 'An invalid product code was read'
Throws {ConvertFrom-FactoryPatchXml (PatchXml (Target $product '2.0.0' 'latest'))} 'non-numeric' 'A non-numeric updated version was read'

# Upload verification can attest a declared product version even when this particular patch leaves it unchanged.
$neutral=ConvertFrom-FactoryPatchXml (PatchXml (Target $product '2.1.0' '2.1.0'))
Assert ((Get-FactoryPatchVersion $neutral -ForSourceInspection) -eq '2.1.0') 'Unchanged version was unavailable to upload inspection'
$unversioned=ConvertFrom-FactoryPatchXml (PatchXml (Target $product '2.1.0' ''))
Throws {Get-FactoryPatchVersion $unversioned -ForSourceInspection} 'verify the declared upload version' 'Upload without version evidence was accepted'
# Discovery: a patch profile takes only patches; an installer profile never takes one.
function Import-FactoryModule {param($Name,$Version)}
$script:feed=@([pscustomobject]@{Version='2.0.0';Type='msi';Architecture='x64';URI='https://download.example.test/app.msi'},[pscustomobject]@{Version='2.1.0';Type='Reader';Architecture='x64';URI='https://download.example.test/AppUpd210.msp'})
function Get-EvergreenApp {param($Name) $script:feed}
$recipe=@{source='evergreen';evergreenName='Fixture';architecture='x64';filters=[pscustomobject]@{}}
Assert ((Get-FactoryRelease $recipe).type -eq 'msi') 'An installer profile did not select the installer'
$recipe.patch=$true;$release=Get-FactoryRelease $recipe
Assert ($release.type -eq 'msp' -and $release.version -eq '2.1.0') 'A patch profile did not select the patch'
$script:feed=@($script:feed[0])
Throws {Get-FactoryRelease $recipe} 'no update patch' 'A patch profile accepted an installer'

# Device checks, run in a fresh PowerShell process by the test. Only the Windows Installer object and
# the architecture of the cached package are substituted.
$cases=@()
function Case([string]$Name,$Products,[bool]$Eligible,[bool]$Detected,$Patch=$two){
    $rules=New-FactoryPatchRules @{architecture='x64'} $Patch
    $query=$rules.requirement
    $json=ConvertTo-Json -InputObject $Products -Compress -Depth 4
    $mock=@"
`$factoryProducts = ConvertFrom-Json '$json'
function Test-FactoryPatchSequence { param(`$ProductCode,`$Xml) if (-not ([xml]`$Xml).MsiPatch) { throw 'Missing applicability XML' }; [bool]`$factoryProducts.`$ProductCode.sequenceAccepted }
function Get-FactoryMsiArchitecture { param(`$Path) foreach (`$p in `$factoryProducts.PSObject.Properties) { if (`$p.Value.LocalPackage -eq `$Path) { return `$p.Value.arch } } }
`$installer = [pscustomobject]@{}
`$installer | Add-Member ScriptMethod ProductState { param(`$code) if (`$factoryProducts.`$code) { `$factoryProducts.`$code.state } else { -1 } }
`$installer | Add-Member ScriptMethod ProductInfo { param(`$code, `$property) `$p = `$factoryProducts.`$code; if (-not `$p) { throw 'Unknown product' }; `$p.`$property }
"@
    Assert ($query.Contains('$installer = New-Object -ComObject WindowsInstaller.Installer')) 'Generated patch query changed shape'
    foreach($kind in @('detection','requirement')){
        $script=$rules[$kind].Replace('$installer = New-Object -ComObject WindowsInstaller.Installer',$mock).Replace('[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)','')
        Set-Content (Join-Path $Scratch ($Name+'-'+$kind+'.ps1')) $script -Encoding UTF8
    }
    $script:cases+=@{name=$Name;eligible=$Eligible;detected=$Detected}
}
function Installed([string]$Version,[string]$Scope='1',[string]$Arch='x64',[int]$State=5,[bool]$SequenceAccepted=$true){@{state=$State;sequenceAccepted=$SequenceAccepted;AssignmentType=$Scope;LocalPackage="C:\Windows\Installer\$([guid]::NewGuid()).msi";VersionString=$Version;arch=$Arch}}
$major=ConvertFrom-FactoryPatchXml (PatchXml ((Target $product '2.0.0' '2.1.0').Replace('</TargetProductCode>',"</TargetProductCode><UpdatedProductCode>$second</UpdatedProductCode>")))
Throws {ConvertFrom-FactoryPatchXml $major.applicabilityXml.Replace($second,'invalid-code')} 'invalid updated product code' 'An invalid replacement identity was accepted'
Assert (-not (Test-FactoryPatchSequence ([guid]::NewGuid().ToString('B')) $major.applicabilityXml)) 'Native Windows Installer sequence accepted an unknown machine product'
$nativeComparison=ConvertFrom-FactoryPatchXml (PatchXml ((Target $product '2.0.0' '2.1.0').Replace('ComparisonType="Equal"','ComparisonType="None"')))
Case 'native-comparison' @{$product=(Installed '1.9.0')} $true $false $nativeComparison
Case 'replacement-product-detected' @{$second=(Installed '2.1.0')} $false $true $major
Case 'predecessor-only-after-target' @{$product=(Installed '2.2.0')} $false $false $major
Case 'broken-replacement' @{$product=(Installed '2.0.0');$second=(Installed '2.1.0' '1' 'x64' 0)} $false $false $major
Case 'unknown-replacement-version' @{$product=(Installed '2.0.0');$second=(Installed 'unreadable')} $false $false $major
Case 'unknown-predecessor-current-replacement' @{$product=(Installed 'unreadable');$second=(Installed '2.1.0')} $false $true $major
Case 'both-identities' @{$product=(Installed '2.0.0');$second=(Installed '2.2.0')} $false $true $major
Case 'major-upgrade-eligible' @{$product=(Installed '2.0.0')} $true $false $major
Case 'advertised-older' @{$product=(Installed '2.0.0' '1' 'x64' 1)} $false $false $patch
Case 'advertised-current' @{$product=(Installed '2.1.0' '1' 'x64' 1)} $false $false $patch
Case 'sequence-refused' @{$product=(Installed '2.0.0' '1' 'x64' 5 $false)} $false $false $patch
Case 'accepted-version' @{$product=(Installed '2.0.0')} $true $false $patch
Case 'already-patched' @{$product=(Installed '2.1.0')} $false $true $patch
Case 'newer-version' @{$product=(Installed '3.0.0')} $false $true $patch
Case 'version-the-patch-refuses' @{$product=(Installed '1.9.0')} $false $false $patch
Case 'not-installed' @{} $false $false $patch
Case 'per-user-copy' @{$product=(Installed '2.0.0' '0')} $false $false $patch
Case 'other-architecture' @{$product=(Installed '2.0.0' '1' 'x86')} $false $false $patch
Case 'unvalidated-second-target' @{$second=(Installed '1.0')} $true $false $two
$cases | ConvertTo-Json | Set-Content (Join-Path $Scratch 'cases.json') -Encoding UTF8

# Verify the attached MSI upload through its real inspection entry point under inert metadata readers.
& {
    $uploadPath=Join-Path $Scratch 'attached-source.msi'
    [IO.File]::WriteAllText($uploadPath,'inert')
    $entry=@{path='upgrade.msp';name='upgrade.msp'}
    $inputData=@{type='msi';path=$uploadPath;patches=@($entry);expectedVersion='2.1.0'}
    function Get-AuthenticodeSignature {param($LiteralPath) @{Status='NotSigned'}}
    function Read-FactoryMsi {param($Path) @{ProductCode=$product;ProductVersion='2.0.0'}}
    function Read-FactoryPatch {param($Path) $major}
    function Get-FactoryMsiArchitecture {param($Path) 'x64'}
    $evidence=Get-FactoryCustomBinaryEvidence $inputData
    Assert (-not $evidence.installerIconVerified) 'A source without a readable icon was reported as having one'
    function Export-FactoryInstallerIcon($Installer,$Type,$Destination){
        [IO.File]::Copy((Join-Path $Workspace 'public/brand/favicon-32.png'),$Destination)
    }
    $evidence=Get-FactoryCustomBinaryEvidence $inputData
    Assert ($evidence.installerIconVerified -eq $true) 'A usable installer icon was not confirmed'
    Assert (-not @(Get-ChildItem -LiteralPath $Scratch -Filter '.icon-*.png').Count) 'Icon verification left temporary files'
    Assert ($evidence.version -eq '2.1.0' -and $evidence.patches[0].updatedProductCode -eq $second) 'MSI upload lost the product code changed by an attached patch'
    $inputData.patches+=@{path='extra.msp';name='extra.msp'}
    Throws {Get-FactoryCustomBinaryEvidence $inputData} 'cannot sequence a major upgrade patch' 'Upload accepted multiple patches with a major upgrade'
    $inputData.patches=@($entry)
    $major=ConvertFrom-FactoryPatchXml (PatchXml ((Target $product '2.0.0' '2.1.0')+(Target $product '2.0.0' '2.1.0').Replace('</TargetProductCode>',"</TargetProductCode><UpdatedProductCode>$second</UpdatedProductCode>")))
    Throws {Get-FactoryCustomBinaryEvidence $inputData} 'multiple resulting product codes' 'Upload accepted conflicting identities for the same MSI'
}

# Real patches cached by Windows, when this machine has any: every one must be readable.
$cached=@(Get-ChildItem -LiteralPath (Join-Path $env:SystemRoot 'Installer') -Filter *.msp -ErrorAction SilentlyContinue | Select-Object -First 25)
foreach($file in $cached){$read=Read-FactoryPatch $file.FullName;Assert ($read.patchCode -and $read.targets.Count) "Cached patch $($file.Name) was not read"}
"MSP_PATCH_PASSED:$($cached.Count)"
