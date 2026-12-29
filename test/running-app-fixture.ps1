param([string]$Root,[string]$Output)
$ErrorActionPreference='Stop'
# Load vendor metadata before generator filesystem utilities import PowerShell modules.
Import-Module (Join-Path $Root 'runtime\PSADT\PSAppDeployToolkit\PSAppDeployToolkit.psd1') -Force
$nativeSets=(Get-Command Show-ADTInstallationWelcome).ParameterSets
Remove-Module PSAppDeployToolkit -Force
. (Join-Path $Root 'powershell\Factory.Core.ps1')
. (Join-Path $Root 'powershell\RunningAppPolicy.ps1')
function Assert($condition,$message){if(-not $condition){throw $message}}
$recipe=Get-Content (Join-Path $Output 'recipe.json') -Raw | ConvertFrom-Json
$source=Join-Path $Output 'Source';New-Item -ItemType Directory $source -Force | Out-Null
$template=Get-Content (Join-Path $Root 'runtime\PSADT\Invoke-AppDeployToolkit.ps1') -Raw
Assert ((Set-FactoryRunningAppPolicy $template ([pscustomobject]@{runningApp=@{enabled=$false}}) $source) -ceq $template) 'Disabled policy changed legacy script'
$generated=Set-FactoryRunningAppPolicy $template $recipe $source
$generated=Set-FactoryCustomization $generated $recipe @{version='2.0'} $source
$scriptFile=Join-Path $source 'Invoke-AppDeployToolkit.ps1';Set-Content -LiteralPath $scriptFile $generated -Encoding UTF8
$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseInput($generated,[ref]$tokens,[ref]$errors)
Assert (-not $errors) ('Generated syntax: '+($errors.Message -join ';'))
Assert ($generated.IndexOf('Invoke-FactoryRunningAppPolicy -Policy') -lt $generated.IndexOf("FactoryScripts\preInstall.ps1")) 'Conflict handling must precede custom pre-install hook'
Assert ($generated.Contains("FactoryScripts\postInstall.ps1")) 'Post install custom hook missing'
Assert ($generated.Contains('FactoryDeploymentPurpose')) 'Update purpose parameter missing'
Assert ($generated.Contains("Remove('FactoryDeploymentPurpose')")) 'Factory parameter leaks into toolkit session'
Assert (Test-Path (Join-Path $source 'SupportFiles\FactoryScripts\RunningAppPolicy.ps1')) 'Runtime helper was not copied'
# Compile installed 4.1.8 function metadata without executing the module or touching endpoint state.
$native=[Management.Automation.Language.Parser]::ParseFile((Join-Path $Root 'runtime\PSADT\PSAppDeployToolkit\PSAppDeployToolkit.psm1'),[ref]$tokens,[ref]$errors)
$welcome=$native.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Show-ADTInstallationWelcome'},$true)
$valid=@($welcome.Body.ParamBlock.Parameters | ForEach-Object {$_.Name.VariablePath.UserPath})
# Importing command metadata does not open a deployment session or execute installer/UI/process operations.
$script:seen=@();$script:messages=@();$script:running=$true;$script:users=@([pscustomobject]@{IsActiveUserSession=$true});$script:silent=$false;$script:nonInteractive=$false;$script:exitCode=0;$script:result='close';$script:blocked=$false;$script:admin=$true
$script:session=[pscustomobject]@{};$script:session | Add-Member ScriptMethod IsSilent {$script:silent};$script:session | Add-Member ScriptMethod IsNonInteractive {$script:nonInteractive};$script:session | Add-Member ScriptMethod GetExitCode {$script:exitCode}
function Get-ADTSession {$script:session}
function Get-ADTLoggedOnUser {$script:users}
function Get-ADTRunningProcesses {param([PSADT.ProcessManagement.ProcessDefinition[]]$ProcessObjects) if($script:running){[pscustomobject]@{Name='fixture'}}}
function Add-ADTModuleCallback {param($Hookpoint,$Callback) Assert ($Hookpoint -eq 'OnFinish') 'Unsupported callback';$script:callback=$Callback}
function Write-ADTLogEntry {param($Message) $script:messages+=$Message}
function Block-ADTAppExecution {param([PSADT.ProcessManagement.ProcessDefinition[]]$Processes) $script:blocked=$true}
function Test-ADTCallerIsAdmin {$script:admin}
$script:config=@{UI=@{DeferExitCode=1602;DefaultExitCode=1602;DefaultTimeout=3300}};$script:strings=@{CloseAppsPrompt=@{CustomMessage=''}}
function Get-ADTConfig {$script:config}
function Get-ADTStringTable {$script:strings}
function Close-ADTSession {param([int]$ExitCode) $script:exitCode=$ExitCode;& $script:callback;throw ('FIXTURE_EXIT_'+$ExitCode)}
function Show-ADTInstallationWelcome {
    param([PSADT.ProcessManagement.ProcessDefinition[]]$CloseProcesses,[switch]$BlockExecution,[switch]$Silent,[switch]$CustomText,[switch]$AllowDeferCloseProcesses,[uint32]$DeferTimes,[datetime]$DeferDeadline,[uint32]$ForceCloseProcessesCountdown,[switch]$HideCloseButton)
    foreach($key in $PSBoundParameters.Keys){Assert ($valid -contains $key) ('Unsupported installed PSADT parameter '+$key)}
    $boundKeys=@($PSBoundParameters.Keys);$compatible=@($nativeSets | Where-Object {$names=@($_.Parameters.Name);-not @($boundKeys | Where-Object {$_ -notin $names}).Count})
    Assert ($compatible.Count -gt 0) ('Incompatible native PSADT parameter set: '+($boundKeys -join ','))
    $captured=@{};foreach($key in $PSBoundParameters.Keys){$captured[$key]=$PSBoundParameters[$key]};$script:seen+=,$captured
    if($CustomText){Assert ($script:strings.CloseAppsPrompt.CustomMessage -eq $recipe.runningApp.update.message) 'Branded message missing during prompt';Assert ($script:config.UI.DeferExitCode -eq 1602) 'Deferral became genuine failure'}
    if($script:result -eq 'defer'){Close-ADTSession -ExitCode $script:config.UI.DeferExitCode}
    if($script:result -eq 'timeout'){Close-ADTSession -ExitCode $script:config.UI.DefaultExitCode}
    if($script:result -eq 'close'){$script:running=$false}
}
function Run-Policy($action){try{Invoke-FactoryRunningAppPolicy $recipe.runningApp $action}catch{if($_.Exception.Message -notmatch '^FIXTURE_EXIT_1602$'){throw}}}
Run-Policy 'install';Assert ($script:seen.Count -eq 0) 'Proceed should not prompt or close'
Run-Policy 'update';Assert ($script:seen.Count -eq 1 -and $script:seen[0].AllowDeferCloseProcesses) 'Interactive update prompt missing';Assert ($script:config.UI.DefaultTimeout -eq 3300 -and $script:strings.CloseAppsPrompt.CustomMessage -eq '') 'Custom hook UI defaults were not restored'
$script:running=$true;$script:result='defer';Run-Policy 'update';Assert ($script:exitCode -eq 1602) 'Deferral should request retry';Assert ($script:messages[-1] -match '"status":"waiting"') 'Deferral was reported as success'
$script:result='timeout';Run-Policy 'update';Assert ($script:exitCode -eq 1602) 'Timeout should request retry'
$script:result='close';$script:silent=$true;$before=$script:seen.Count;Run-Policy 'update';Assert ($script:seen.Count -eq $before) 'Silent policy should skip without displaying UI'
$script:silent=$false;$script:nonInteractive=$true;Run-Policy 'update';Assert ($script:seen.Count -eq $before) 'NonInteractive policy should skip'
$script:nonInteractive=$false;$script:users=@();Run-Policy 'update';Assert ($script:seen.Count -eq $before) 'SYSTEM no user policy should skip'
$script:users=@([pscustomobject]@{IsActiveUserSession=$true},[pscustomobject]@{IsActiveUserSession=$false});Run-Policy 'update';Assert ($script:seen.Count -eq $before) 'Terminal server should not close other sessions using interactive prompt'
Run-Policy 'uninstall';Assert ($script:seen[-1].Silent) 'Explicit close should use native Silent closure'
$script:users=@([pscustomobject]@{IsActiveUserSession=$true});$script:running=$true;$script:result='remaining';Run-Policy 'update';Assert ($script:messages[-1] -match 'remaining-conflict') 'A different session conflict was treated as cleared'
$recipe.runningApp.update.deferTimes=0;$recipe.runningApp.update.deferDeadline='';$recipe.runningApp.update.timeoutAction='close';$script:result='close';Run-Policy 'update';Assert (-not $script:seen[-1].ContainsKey('AllowDeferCloseProcesses')) 'Zero deferrals unexpectedly enabled deferral';Assert ($script:seen[-1].ForceCloseProcessesCountdown -eq 600) 'Force-close timeout missing'
$recipe.runningApp.update.blockRelaunch=$true;$script:running=$false;Run-Policy 'update';Assert $script:blocked 'Relaunch must block even when conflict is currently closed'
$script:admin=$false;$script:blocked=$false;Run-Policy 'update';Assert (-not $script:blocked -and $script:messages[-1] -match 'requires-administrator') 'Unprivileged relaunch blocking must request retry';$script:admin=$true
$script:exitCode=3010;Complete-FactoryRunningAppOutcome;Assert ($script:messages[-1] -match 'reboot-required') 'Reboot result changed'
$script:exitCode=1618;Complete-FactoryRunningAppOutcome;Assert ($script:messages[-1] -match 'concurrent-installation') 'CONCURRENT_INSTALLER_NOT_RETRY'
$script:exitCode=1603;Complete-FactoryRunningAppOutcome;Assert ($script:messages[-1] -match '"status":"failed"') 'Genuine installer failure hidden'
$script:exitCode=0;Complete-FactoryRunningAppOutcome;Assert ($script:messages[-1] -match '"installationConfirmed":false') 'Exit success should not assert detection'
$script:FactoryRunningReturnCodes=@(@{returnCode=42;type='success'},@{returnCode=7020;type='softReboot'},@{returnCode=1234;type='retry'});foreach($pair in @(@{code=42;status='deployment-completed'},@{code=7020;status='reboot-required'},@{code=1234;status='retry'})){$script:exitCode=$pair.code;Complete-FactoryRunningAppOutcome;Assert ($script:messages[-1] -match ('"status":"'+$pair.status+'"')) 'Captured installer-policy return code classification was lost'}
@{valid=$true;scenarios=15;nativeToolkit='4.1.8';generatedScript=$scriptFile;outcomes=$script:messages.Count} | ConvertTo-Json -Compress
