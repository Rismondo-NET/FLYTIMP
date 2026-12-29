param([string]$Root,[string]$Output)
$ErrorActionPreference='Stop'
. (Join-Path $Root 'powershell/Factory.Core.ps1')
. (Join-Path $Root 'test/running-app-legacy-generator.ps1')
function Assert($value,$message){if(-not $value){throw $message}}
$rows=Get-Content -LiteralPath (Join-Path $Output 'cases.json') -Raw | ConvertFrom-Json
$template=Get-Content -LiteralPath (Join-Path $Root 'runtime/PSADT/Invoke-AppDeployToolkit.ps1') -Raw
$count=0
foreach($row in $rows){
    $recipe=$row.recipe;$release=$row.release
    $legacy=$recipe | ConvertTo-Json -Depth 20 | ConvertFrom-Json
    $legacy.runningApp.PSObject.Properties.Remove('discoverFromInstallLocation')
    Assert ((Set-FactoryRunningAppPolicy $template $legacy $Output) -ceq (Set-LegacyRunningAppPolicy $template $legacy $Output)) 'Catalogue legacy output bytes changed'
    Assert ($recipe.runningApp.discoverFromInstallLocation -eq $true) 'Discovery field lost before composition'
    Assert ($recipe.runningApp.enabled -eq $true) 'Enabled field lost before composition'
    $script=Set-FactoryRunningAppPolicy $template $recipe $Output -BuildContext @{markerId='928f65ec-9011-5db8-b0af-b8537fafddbd';release=$release}
    Assert ($script -is [string]) ('Generator returned '+$script.GetType().FullName+' with '+@($script).Count+' items')
    $beforeCustomization=$script.Contains('RunningAppDiscovery.ps1')
    $script=Set-FactoryCustomization $script $recipe $release $Output
    $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseInput($script,[ref]$tokens,[ref]$errors)
    Assert (-not $errors) 'Catalogue generated syntax failed'
    Assert ($script.IndexOf('Invoke-FactoryRunningAppPolicy -Policy') -lt $script.IndexOf('FactoryScripts\preInstall.ps1')) 'Catalogue hook precedes custom pre-install'
    Assert ($script.Contains('FactoryScripts\postInstall.ps1') -and $script.Contains('FactoryDeploymentPurpose')) 'Catalogue lifecycle or Update purpose lost'
    Assert ($script.Contains('RunningAppDiscovery.ps1')) ('Catalogue discovery runtime omitted at index '+$count+'; before customization '+$beforeCustomization)
    $assignment=$ast.Find({param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq '$FactoryRunningAppPolicy'},$true)
    $policy=& ([scriptblock]::Create($assignment.Right.Extent.Text))
    Assert ($policy.discovery.identities.Count -gt 0) 'Catalogue package identity not embedded'
    Assert ($policy.discovery.identities[0].name -ceq $recipe.name) 'Catalogue package name changed'
    $count++
}
# Verify the explicit build context carries release/MSI metadata.
function Compose($Job){$msi=@{ProductName=$Job.recipe.name;Manufacturer=$Job.recipe.publisher};Set-FactoryRunningAppPolicy $template $Job.recipe $Output -BuildContext $Job -MsiMetadata $msi}
$script=Compose @{recipe=$rows[0].recipe;release=$rows[0].release;markerId='928f65ec-9011-5db8-b0af-b8537fafddbd'}
$ast=[Management.Automation.Language.Parser]::ParseInput($script,[ref]$tokens,[ref]$errors)
$assignment=$ast.Find({param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq '$FactoryRunningAppPolicy'},$true)
$policy=& ([scriptblock]::Create($assignment.Right.Extent.Text))
Assert ($policy.discovery.identities.Count -ge 2) 'Explicit MSI metadata was lost'
@{valid=$true;entries=$count} | ConvertTo-Json -Compress
