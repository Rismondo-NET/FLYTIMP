param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
Import-Module (Join-Path $Workspace 'runtime/PSADT/PSAppDeployToolkit/PSAppDeployToolkit.psd1') -Force
Remove-Module PSAppDeployToolkit -Force
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
function Assert($Value,[string]$Message){if(-not $Value){throw $Message}}
$template=Get-Content -LiteralPath (Join-Path $Workspace 'runtime/PSADT/Invoke-AppDeployToolkit.ps1') -Raw
$recipe=[pscustomobject]@{runningApp=@{enabled=$true;language='auto'};postInstallScript="Show-ADTInstallationProgress -StatusMessage 'Explicit request'"}
Assert ((Set-FactoryRunningAppUi $template @{deployMode='Silent'} $recipe) -ceq $template) 'SILENT_SCRIPT_BYTES_CHANGED'
Assert ((Set-FactoryRunningAppUi $template @{deployMode='Auto'} @{runningApp=@{enabled=$false}}) -ceq $template) 'DISABLED_UI_SCRIPT_CHANGED'
$auto=Set-FactoryRunningAppUi $template @{deployMode='Auto'} $recipe
Assert ($auto -notmatch '(?m)^    Show-ADTInstallationProgress\r?$') 'AUTO_PROGRESS_REMAINED'
$source=Join-Path $Scratch 'source';[void][IO.Directory]::CreateDirectory($source)
$ui=Set-FactoryPsadtBranding @{deployMode='Auto'} $recipe $source
Assert ($ui.uiConfig -match 'BalloonNotifications = \$false') 'AUTO_BALLOON_REMAINED'
$silent=Set-FactoryPsadtBranding @{deployMode='Silent'} $recipe $source
Assert ($silent.uiConfig -notmatch 'BalloonNotifications') 'SILENT_CONFIG_CHANGED'
$explicit=Set-FactoryPsadtBranding @{deployMode='Auto'} @{runningApp=@{enabled=$true;language='auto'};postInstallScript="Show-ADTBalloonTip -BalloonTipText 'Requested'"} $source
Assert ($explicit.uiConfig -notmatch 'BalloonNotifications') 'EXPLICIT_BALLOON_REQUEST_REMOVED'
$custom=Set-FactoryCustomization $auto $recipe @{version='1.0'} $source
Assert ((Get-Content (Join-Path $source 'SupportFiles/FactoryScripts/postInstall.ps1') -Raw) -match 'Explicit request') 'CUSTOM_UI_REQUEST_REMOVED'
# Execute the real 4.1.8 balloon function with its supported configuration; UI boundary throws if reached.
$tokens=$null;$errors=$null
$moduleAst=[Management.Automation.Language.Parser]::ParseFile((Join-Path $Workspace 'runtime/PSADT/PSAppDeployToolkit/PSAppDeployToolkit.psm1'),[ref]$tokens,[ref]$errors)
$balloon=$moduleAst.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Show-ADTBalloonTip'},$true)
. ([scriptblock]::Create($balloon.Extent.Text))
$script:bypassed=$false
$script:CommandTable=@{
    'Initialize-ADTModuleIfUnitialized'={}
    'Initialize-ADTFunction'={}
    'Complete-ADTFunction'={}
    'Get-ADTConfig'={@{UI=@{DialogStyle='Classic';BalloonNotifications=$false}}}
    'Write-ADTLogEntry'={param($Message) if($Message -like '*Bypassing*'){$script:bypassed=$true}}
    'Get-ADTClientServerUser'={throw 'UI_BOUNDARY_REACHED'}
    'Invoke-ADTFunctionErrorHandler'={throw 'NATIVE_UI_FUNCTION_FAILED'}
}
Show-ADTBalloonTip -BalloonTipText 'Fixture' -BalloonTipTitle 'Fixture'
Assert $script:bypassed 'NATIVE_BALLOON_CONFIG_IGNORED'
'UI_HYGIENE_CHECKS_PASSED'
