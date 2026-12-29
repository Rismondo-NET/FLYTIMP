# Windows Installer patches (MSP). A patch updates products that are already installed, so a package
# built from one is an update-only app: its detection and update requirement come from the patch's own
# applicability data (the products it targets, the versions it accepts and the version it produces).
if(-not ('FactoryMsiPatchNative' -as [type])){
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FactoryMsiPatchNative {
    [DllImport("msi.dll", CharSet = CharSet.Unicode)]
    private static extern uint MsiExtractPatchXMLDataW(string szPatchPath, uint dwReserved, StringBuilder szXMLData, ref uint pcchXMLData);
    public static string Extract(string path) {
        uint size = 0;
        uint result = MsiExtractPatchXMLDataW(path, 0, null, ref size);
        if (result != 0 && result != 234) { throw new InvalidOperationException("Windows Installer could not read the patch (error " + result + ")."); }
        size += 1;
        StringBuilder buffer = new StringBuilder((int)size);
        result = MsiExtractPatchXMLDataW(path, 0, buffer, ref size);
        if (result != 0) { throw new InvalidOperationException("Windows Installer could not read the patch (error " + result + ")."); }
        return buffer.ToString();
    }
}
'@
}
$FactoryGuidPattern='^\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}$'
# Reads the applicability XML Windows Installer extracts from a patch. Element names are matched without
# their namespace, as Windows Installer versions differ in how they declare it.
function ConvertFrom-FactoryPatchXml([string]$Xml){
    $document=New-Object Xml.XmlDocument;$document.XmlResolver=$null
    try{$document.LoadXml($Xml)}catch{throw 'The patch applicability data is not valid XML'}
    $root=$document.DocumentElement
    if(-not $root -or $root.LocalName -ne 'MsiPatch'){throw 'The file is not a Windows Installer patch'}
    $child={param($node,[string]$name) $node.SelectSingleNode("*[local-name()='$name']")}
    $patchCode=([string]$root.GetAttribute('PatchGUID')).ToUpperInvariant()
    if($patchCode -notmatch $FactoryGuidPattern){throw 'The patch has no valid patch code'}
    $targets=@(foreach($node in $root.SelectNodes("*[local-name()='TargetProduct']")){
        $code=& $child $node 'TargetProductCode';$version=& $child $node 'TargetVersion';$updated=& $child $node 'UpdatedVersion';$upgrade=& $child $node 'UpgradeCode'
        $productCode=([string]$code.InnerText).Trim().ToUpperInvariant()
        if($productCode -notmatch $FactoryGuidPattern){throw 'The patch names a target product without a valid product code'}
        $replacement=& $child $node 'UpdatedProductCode'
        $updatedProductCode=if($replacement){([string]$replacement.InnerText).Trim().ToUpperInvariant()}else{$productCode}
        if($updatedProductCode -notmatch $FactoryGuidPattern){throw 'The patch declares an invalid updated product code'}
        $upgradeCode=if($upgrade){([string]$upgrade.InnerText).Trim().ToUpperInvariant()}else{''}
        if($upgradeCode -and $upgradeCode -notmatch $FactoryGuidPattern){throw 'The patch names a target product with an invalid upgrade code'}
        $updatedVersion=if($updated){([string]$updated.InnerText).Trim()}else{''}
        if($updatedVersion -and $updatedVersion -notmatch '^\d+(\.\d+){1,3}$'){throw 'The patch declares a non-numeric updated version'}
        $targetVersion=if($version){([string]$version.InnerText).Trim()}else{''}
        [pscustomobject][ordered]@{productCode=$productCode;updatedProductCode=$updatedProductCode;upgradeCode=$upgradeCode;targetVersion=$targetVersion;comparison=if($version){[string]$version.GetAttribute('ComparisonType')}else{''};filter=if($version){[string]$version.GetAttribute('ComparisonFilter')}else{''};validate=[bool]($version -and $version.GetAttribute('Validate') -eq 'true');updatedVersion=$updatedVersion}
    })
    if(-not $targets.Count){throw 'The patch does not name the products it updates'}
    $obsoletes=@(foreach($node in $root.SelectNodes("*[local-name()='ObsoletedPatch']")){$value=([string]$node.InnerText).Trim().ToUpperInvariant();if($value -match $FactoryGuidPattern){$value}})
    [pscustomobject][ordered]@{patchCode=$patchCode;targets=$targets;obsoletes=$obsoletes;applicabilityXml=$root.OuterXml}
}
function Read-FactoryPatch([string]$Path){
    if(-not (Test-Path -LiteralPath $Path -PathType Leaf)){throw 'The patch file is missing'}
    ConvertFrom-FactoryPatchXml ([FactoryMsiPatchNative]::Extract([IO.Path]::GetFullPath($Path)))
}
# The version a patch produces. Detection and the update requirement compare versions, so every target
# must declare a version the patch raises it to; a patch that leaves versions unchanged needs custom detection.
function Get-FactoryPatchVersion($Patch,[string[]]$ProductCodes=@(),[switch]$ForSourceInspection){
    $targets=@($Patch.targets | Where-Object {-not $ProductCodes.Count -or $_.productCode -in $ProductCodes})
    if(-not $targets.Count){throw 'The patch does not update this product'}
    foreach($target in $targets){
        if(-not $target.updatedVersion){
            if($ForSourceInspection){throw 'Windows Installer cannot verify the declared upload version. This patch omits the resulting product version.'}
            throw 'The patch does not change the version of every product it updates, so installation cannot be confirmed by version. Use custom detection and a custom update requirement.'
        }
        if($target.targetVersion -match '^\d+(\.\d+){1,3}$'){
            $change=(Convert-FactoryVersion $target.updatedVersion).CompareTo((Convert-FactoryVersion $target.targetVersion))
            if($change -lt 0){throw 'The patch declares a lower resulting product version.'}
            if($change -eq 0 -and -not $ForSourceInspection){throw 'The patch keeps the product version it updates, so installation cannot be confirmed by version. Use custom detection and a custom update requirement.'}
        }
    }
    ($targets | Sort-Object {Convert-FactoryVersion $_.updatedVersion} -Descending | Select-Object -First 1).updatedVersion
}
# Only the target rows for the uploaded MSI describe its installed identity.
function Get-FactoryAttachedPatchResult($Patch,[string]$ProductCode,[int]$PatchCount){
    $version=Get-FactoryPatchVersion $Patch @($ProductCode)
    $targets=@($Patch.targets | Where-Object {$_.productCode -eq $ProductCode})
    $codes=@($targets | ForEach-Object {if($_.updatedProductCode){$_.updatedProductCode}else{$_.productCode}} | Select-Object -Unique)
    if($codes.Count -ne 1){throw 'The attached patch declares multiple resulting product codes for this MSI. Upload a patch with one resulting identity.'}
    if($codes[0] -ne $ProductCode){
        if($PatchCount -ne 1){throw 'Windows Installer cannot sequence a major upgrade patch with other updates. Attach the major upgrade patch on its own.'}
        if(@($targets.updatedVersion | Select-Object -Unique).Count -ne 1){throw 'The major upgrade patch declares multiple resulting versions for this MSI. Upload a patch with one resulting version.'}
    }
    @{productCode=$codes[0];version=$version}
}
# Evaluate the embedded applicability XML against the installed machine product, including
# transform validation and obsolete/superseded patches. This API only reads installer state.
function Test-FactoryPatchSequence([string]$ProductCode,[string]$Xml){
    if(-not $Xml){return $false}
    if(-not ('FactoryPatchSequence' -as [type])){
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FactoryPatchSequence {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PatchInfo {
        [MarshalAs(UnmanagedType.LPWStr)] public string Data;
        public int DataType;
        public int Order;
        public uint Status;
    }
    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiDeterminePatchSequenceW(string product, IntPtr userSid,
        uint context, uint count, [In, Out] ref PatchInfo patch);
    public static bool Applies(string product, string xml) {
        const int XmlBlob = 2;
        const uint Machine = 4;
        var patch = new PatchInfo { Data = xml, DataType = XmlBlob, Order = -1 };
        return MsiDeterminePatchSequenceW(product, IntPtr.Zero, Machine, 1, ref patch) == 0
            && patch.Status == 0 && patch.Order >= 0;
    }
}
'@
    }
    [FactoryPatchSequence]::Applies($ProductCode,$Xml)
}
# Installed versions of the patch's target products. A version at or above the patched version counts
# as installed; an older one only when the patch accepts it, so the update requirement never offers the
# patch to a device Windows Installer would refuse.
function Get-FactoryPatchQuery($Recipe,$Patch){
    $architecture=[string]$Recipe.architecture
    $architectureKnown=$architecture -in @('x86','x64','arm64')
    $helpers=''
    if($architectureKnown){foreach($functionName in @('Convert-FactoryArchitecture','Get-FactoryMsiArchitecture','Test-FactoryArchitectureMatch')){$helpers+='function '+$functionName+' {'+(Get-Item ('function:\'+$functionName)).ScriptBlock.ToString()+"}`r`n"}}
    $targets=ConvertTo-FactoryJsonExpression @($Patch.targets | ForEach-Object {[ordered]@{productCode=$_.productCode;updatedProductCode=if($_.updatedProductCode){$_.updatedProductCode}else{$_.productCode};targetVersion=$_.targetVersion;comparison=$_.comparison;filter=$_.filter;validate=$_.validate;updatedVersion=$_.updatedVersion}})
    $architectureProbe=if($architectureKnown){@"
    `$localPackage = [string]`$installer.ProductInfo(`$Code, 'LocalPackage')
    if (-not `$localPackage) { throw ('Missing cached MSI for ' + `$Code) }
    `$observed = Get-FactoryMsiArchitecture `$localPackage
    if (-not `$observed -or `$observed -eq 'unknown') { throw ('Unable to verify MSI architecture for ' + `$Code) }
    if (-not (Test-FactoryArchitectureMatch `$observed $(Quote-PS $architecture))) { return }
"@}
    $helpers+='function Test-FactoryPatchSequence {'+${function:Test-FactoryPatchSequence}.ToString()+"}`r`n"
    $helpers+@"
function Test-FactoryPatchTarget([version]`$Installed, `$Target) {
    if (-not `$Target.validate -or `$Target.comparison -eq 'None' -or `$Target.filter -eq 'None') { return `$true }
    if (`$Target.targetVersion -notmatch '^\d+(\.\d+){1,3}$') { return `$false }
    `$fields = switch (`$Target.filter) { 'Major' { 1 } 'MajorMinor' { 2 } 'MajorMinorUpdate' { 3 } default { 4 } }
    `$cut = { param([version]`$Value) [version](@(`$Value.Major, `$(if (`$fields -ge 2) { `$Value.Minor } else { 0 }), `$(if (`$fields -ge 3) { `$Value.Build } else { 0 }), `$(if (`$fields -ge 4) { [Math]::Max(0, `$Value.Revision) } else { 0 })) -join '.') }
    `$a = & `$cut `$Installed; `$b = & `$cut (Convert-InstalledVersion `$Target.targetVersion)
    switch (`$Target.comparison) { 'Equal' { `$a -eq `$b } 'LessThan' { `$a -lt `$b } 'LessThanOrEqual' { `$a -le `$b } 'GreaterThan' { `$a -gt `$b } 'GreaterThanOrEqual' { `$a -ge `$b } 'NotEqual' { `$a -ne `$b } default { `$false } }
}
function Get-InstalledPatchProductVersion([string]`$Code) {
    `$state = `$installer.ProductState(`$Code)
    if (`$state -in @(-1,1,2)) { return }
    if (`$state -ne 5) { throw ('Unable to verify MSI installation state for ' + `$Code) }
    `$scope = [string]`$installer.ProductInfo(`$Code, 'AssignmentType')
    if (`$scope -eq '0') { return }
    if (`$scope -ne '1') { throw ('Unable to verify installation scope for ' + `$Code) }
$architectureProbe
    `$raw = [string]`$installer.ProductInfo(`$Code, 'VersionString')
    `$version = if (`$raw -match '^[0-9]+(?:\.[0-9]+){1,3}$') { Convert-InstalledVersion `$raw }
    if (-not `$version) { throw ('Unable to verify installed version for ' + `$Code) }
    `$version
}
`$factoryPatchXml = $(Quote-PS $Patch.applicabilityXml)
`$factoryPatchApplicable = `$false
`$factoryPatchInstalled = `$false
`$factoryTargets = $targets
`$installer = New-Object -ComObject WindowsInstaller.Installer
try {
    foreach (`$target in `$factoryTargets) {
        try {
        `$replacement = Get-InstalledPatchProductVersion `$target.updatedProductCode
        `$patchedVersion = Convert-InstalledVersion `$target.updatedVersion
        `$raisesVersion = `$patchedVersion -and (`$patchedVersion -gt (Convert-InstalledVersion `$target.targetVersion))
        if (`$raisesVersion -and `$replacement -and `$replacement -ge `$patchedVersion) {
            `$factoryPatchInstalled = `$true
            if (`$Explain) { Write-Host ('Patched product version: ' + `$replacement) }
            continue
        }
        `$installed = if (`$target.updatedProductCode -eq `$target.productCode) { `$replacement } else { Get-InstalledPatchProductVersion `$target.productCode }
        if (-not `$installed -or (`$patchedVersion -and `$installed -gt `$patchedVersion) -or (`$raisesVersion -and `$installed -eq `$patchedVersion)) { continue }
        if ((Test-FactoryPatchTarget `$installed `$target) -and (Test-FactoryPatchSequence `$target.productCode `$factoryPatchXml)) {
            `$factoryPatchApplicable = `$true
            if (`$Explain) { Write-Host ('Windows Installer accepts this patch for ' + `$target.productCode + ' at ' + `$installed) }
        } elseif (`$Explain) { Write-Host 'Windows Installer does not accept this patch for the installed product.' }
        } catch { if (`$Explain) { Write-Host ('Skipping patch target '+`$target.productCode+': '+`$_.Exception.Message) } }
    }
} finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject(`$installer) }
"@
}
function New-FactoryPatchRules($Recipe,$Patch,[string]$MarkerId='',[string]$CustomRequirement=''){
    if($Recipe.detectionMode -ne 'custom' -or -not $Recipe.detectionScript -or -not $CustomRequirement){
        [void](Get-FactoryPatchVersion $Patch)
    }
    # Patching always requires an applicable installed product, regardless of update markers.
    $common=@"
`$Explain = `$args -contains '-Explain'
`$ErrorActionPreference = 'Stop'
$(Get-FactoryInstalledVersionParser)
try {
$(Get-FactoryPatchQuery $Recipe $Patch)
"@
    $decision=if($CustomRequirement){
        # A profile can narrow applicability only after Windows Installer identifies an eligible product.
        "if (-not `$factoryPatchApplicable) { Write-Output 'False'; exit 0 }`r`n"+$CustomRequirement
    }else{'Write-Output $factoryPatchApplicable.ToString()'}
    @{
        detection=$common+"`r`nif (`$factoryPatchInstalled -and -not `$factoryPatchApplicable) { Write-Output 'Installed'; exit 0 }; exit 1`r`n} catch { if (`$Explain) { Write-Host ('Patch detection failed: ' + `$_.Exception.Message) }; exit 1 }"
        requirement=$common+"`r`n"+$decision+"`r`n} catch { if (`$Explain) { Write-Host ('Patch applicability check failed: ' + `$_.Exception.Message) }; Write-Output 'False' }`r`nexit 0"
    }
}
