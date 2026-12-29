function Test-FactoryCustomScripts($Recipe){
    $checked=@()
    foreach($property in $Recipe.PSObject.Properties | Where-Object {$_.Name -like '*Script' -and $_.Value}){
        $tokens=$null;$errors=$null
        [void][Management.Automation.Language.Parser]::ParseInput([string]$property.Value,[ref]$tokens,[ref]$errors)
        if($errors){throw ($property.Name+': '+(($errors | ForEach-Object {'line '+$_.Extent.StartLineNumber+': '+$_.Message}) -join '; '))}
        $checked+=$property.Name
    }
    @{valid=$true;checked=$checked;message='PowerShell syntax checked without executing scripts.'}
}
function Get-FactoryScriptContext($Recipe,$Release){
    "`$FactoryTargetVersion = $(Quote-PS $Release.version)`r`n`$FactoryArchitecture = $(Quote-PS $Recipe.architecture)`r`n`$FactoryAppName = $(Quote-PS $Recipe.name)`r`n"
}
function Set-FactoryCustomization([string]$Script,$Recipe,$Release,[string]$Source){
    [void](Test-FactoryCustomScripts $Recipe)
    $phases=[ordered]@{preInstall='Pre-Installation';postInstall='Post-Installation';preUninstall='Pre-Uninstallation';postUninstall='Post-Uninstallation';preRepair='Pre-Repair';postRepair='Post-Repair';install='Installation';uninstall='Uninstallation';repair='Repair'}
    foreach($phase in $phases.Keys){
        $code=$Recipe.($phase+'Script');if(-not $code){continue}
        $folder=Join-Path $Source 'SupportFiles\FactoryScripts';New-Item -ItemType Directory -Path $folder -Force | Out-Null
        $file=$phase+'.ps1';Set-Content -LiteralPath (Join-Path $folder $file) -Value ([string]$code) -Encoding UTF8
        $marker='## <Perform '+$phases[$phase]+' tasks here>'
        if(-not $Script.Contains($marker)){throw ('PSADT customization placeholder missing: '+$marker)}
        $invoke=(Get-FactoryScriptContext $Recipe $Release)+". (Join-Path `$adtSession.DirSupportFiles 'FactoryScripts\$file')"
        $Script=$Script.Replace($marker,$invoke)
    }
    $Script
}
function New-FactoryDetectionRules($Recipe,$Release,$Msi,$Msix,$Patch=$null,[string]$MarkerId='',[switch]$VerifyPreviousRemoval){
    if($Recipe.updateResilience -eq 'off'){$MarkerId=''}
    $factoryRemovalProfileId=if($Recipe.requirementScript -and $MarkerId){[string]$Recipe.id}
    $context=Get-FactoryScriptContext $Recipe $Release
    $customRequirement=if($Recipe.requirementScript){$context+"& {`r`n"+$Recipe.requirementScript+"`r`n}"}
    $versionQuery=$null;$rules=$null
    try{
        if($Patch){$rules=New-FactoryPatchRules $Recipe $Patch -CustomRequirement $customRequirement}
        else{
            $target=if($Msi -and $Msi.DetectionVersion){$Msi.DetectionVersion}elseif($Msi){$Msi.ProductVersion}else{$Release.version}
            $days=if($Recipe.failedUpdateDays){[int]$Recipe.failedUpdateDays}else{7}
            $verifyVersion=if($VerifyPreviousRemoval -or $factoryRemovalProfileId){[string]$Release.version}else{''}
            if($Msix -and $Msix.isBundle){
                $rules=New-FactoryBundleRules $Msix $MarkerId $days $verifyVersion -RecoveryVersion $Release.version
                if($factoryRemovalProfileId){$versionQuery=Get-FactoryBundleQuery $Msix;$target=$Msix.version}
            }
            else{
                $versionQuery=if($Msix){Get-FactoryMsixQuery $Msix}else{Get-FactoryVersionQuery $Recipe $Msi $Release -DetectionTarget $target}
                $ruleContext=if($Recipe.installContext -eq 'user'){'user'}else{'machine'}
                $options=@{Context=$ruleContext;MarkerId=$MarkerId;FailedUpdateDays=$days;VerifyRemovalVersion=$verifyVersion;RecoveryVersion=$Release.version}
                $rules=New-FactoryVersionRules $versionQuery $target @options
                if($Msi.PatchedProductCode -and -not $Msi.IsWrapper){
                    $installedQuery=Get-FactoryVersionQuery $Recipe $Msi $Release -DetectionTarget $target -InstalledIdentityOnly
                    $rules.detection=(New-FactoryVersionRules $installedQuery $target @options).detection
                }
            }
        }
    }catch{if($Patch -or $Recipe.detectionMode -ne 'custom' -or $_.Exception.Data['FactoryCode']){throw}}
    $detection=if($Recipe.detectionMode -eq 'custom'){$context+"& {`r`n"+$Recipe.detectionScript+"`r`n}"}else{$rules.detection}
    $requirement=if($customRequirement -and -not $Patch){$customRequirement}elseif($rules){$rules.requirement}else{"Write-Output 'False'; exit 0"}
    if($factoryRemovalProfileId -and $rules -and $versionQuery -and -not $Patch){
        $markerContext=if($Recipe.installContext -eq 'user'){'user'}else{'machine'}
        $pending=New-FactoryFailedUpdateRequirementClause $MarkerId -Context $markerContext -PreviousRemovalOnly -ProfileId $factoryRemovalProfileId -PackageVersion $Release.version
        # Only a missing installation needs the removal exception. Keep custom restrictions
        # on older installations and reject a current, newer, or unverifiable version.
        $recover=@"
& {
    `$ErrorActionPreference = 'Stop'
    $(Get-FactoryInstalledVersionParser)
    try {
        `$repairVersions = @(); `$factoryUserMsiError = `$null
        $versionQuery
        if (`$factoryUserMsiError) { Write-Output 'False'; exit 0 }
        if (-not `$versions.Count -and -not `$repairVersions.Count) { Write-Output 'True'; exit 0 }
        `$target = [version]$(Quote-PS ((Convert-FactoryVersion $target).ToString()))
        foreach (`$version in `$versions) {
            `$installed = Convert-InstalledVersion `$version
            if (-not `$installed -or `$installed -ge `$target) { Write-Output 'False'; exit 0 }
        }
        foreach (`$version in `$repairVersions) {
            `$installed = Convert-InstalledVersion `$version
            if (-not `$installed -or `$installed -gt `$target) { Write-Output 'False'; exit 0 }
        }
    } catch { if (`$Explain) { Write-Host ('Removal recovery query failed: ' + `$_.Exception.Message) }; Write-Output 'False'; exit 0 }
}
"@
        $requirement=('$Explain = $args -contains ''-Explain''',$pending,'if ($factoryFailedUpdate) {',$recover,'}',$requirement) -join [Environment]::NewLine
    }
    if($Msix -and (Test-FactoryMsixBundle32BitOnly $Msix $Recipe.architecture)){
        $requirement="if ([Environment]::Is64BitOperatingSystem) { Write-Output 'False'; exit 0 }`r`n"+$requirement
    }
    if($Recipe.installContext -eq 'user'){
        if($Recipe.detectionMode -eq 'custom'){$detection=Add-FactoryUserQueryGuard $detection detection}
        if($Recipe.requirementScript -or -not $rules){$requirement=Add-FactoryUserQueryGuard $requirement requirement}
    }
    @{detection=$detection;requirement=$requirement;updatesSupported=[bool]($Recipe.requirementScript -or $rules)}
}
