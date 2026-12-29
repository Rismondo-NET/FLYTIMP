param([string]$Workspace)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
function Assert($Condition,[string]$Message){if(-not $Condition){throw $Message}}
# The generated removal step runs against a scripted Windows Installer: the packaged product and a newer
# one are installed for the SYSTEM account only ('0'), one is installed for all users ('1'), and one the
# installer no longer knows.
$packaged='{11111111-1111-1111-1111-111111111111}';$family='{99999999-9999-9999-9999-999999999999}'
$script:scopes=@{$packaged='0';'{22222222-2222-2222-2222-222222222222}'='1';'{33333333-3333-3333-3333-333333333333}'='0'}
$script:removed=@();$script:logged=@()
function New-Object {param([string]$ComObject)
    if($ComObject -ne 'WindowsInstaller.Installer'){throw 'Only Windows Installer is expected'}
    $installer=[pscustomobject]@{}
    $installer | Add-Member ScriptMethod RelatedProducts {param($UpgradeCode) if($UpgradeCode -ne '{99999999-9999-9999-9999-999999999999}'){throw 'Unexpected upgrade code'};@('{22222222-2222-2222-2222-222222222222}','{33333333-3333-3333-3333-333333333333}','{44444444-4444-4444-4444-444444444444}')}
    $installer | Add-Member ScriptMethod ProductInfo {param($Product,$Property) if($Property -ne 'AssignmentType'){throw 'Unexpected property'};if(-not $script:scopes.ContainsKey($Product)){throw 'Unknown product'};$script:scopes[$Product]}
    $installer
}
function Start-ADTMsiProcess {param([string]$Action,$ProductCode) $script:removed+=($Action+' '+$ProductCode)}
function Write-ADTLogEntry {param([string]$Message) $script:logged+=$Message}
foreach($msi in @(@{ProductCode=$packaged;UpgradeCode=$family},@{ProductCode=$packaged})){
    $line=Get-FactorySystemProfileMsiCleanup $msi
    $errors=$null;[void][Management.Automation.Language.Parser]::ParseInput($line,[ref]$null,[ref]$errors)
    Assert (-not $errors) 'The generated removal step does not parse'
    Assert ($line -notmatch '[\r\n]') 'The generated removal step spans lines'
    $script:removed=@();$script:logged=@()
    Invoke-Expression $line
    $expected=if($msi.UpgradeCode){'Uninstall {33333333-3333-3333-3333-333333333333},Uninstall '+$packaged}else{'Uninstall '+$packaged}
    Assert (($script:removed -join ',') -eq $expected) ('Unexpected removals: '+($script:removed -join ','))
    Assert ($script:logged.Count -eq $script:removed.Count -and $script:logged[0] -match 'installed for the SYSTEM account only') 'A removal was not logged'
}
# Detection counts only installations for all users.
$query=Get-FactoryVersionQuery @{name='Fabrikam Viewer';publisher='Example';architecture='x64'} @{UpgradeCode=$family;ProductName='Fabrikam Viewer';Manufacturer='Example';IsWrapper=$false}
Assert ($query.Contains("if (`$factoryScope -eq '0') { `$repairVersions +=")) 'The MSI probe must track a SYSTEM-only copy separately from detected versions'
Write-Output 'MSI_SCOPE_CHECKS_PASSED'
