param([string]$Root,[string]$Output,[string]$Source)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
$generatedConfig=Import-PowerShellDataFile (Join-Path $Source 'Config\config.psd1')
$helpers=Join-Path $Source 'SupportFiles\FactoryScripts'
. (Join-Path $helpers 'InstallerLogging.ps1')
. (Join-Path $Root 'test/running-app-flow-fixture.ps1') -Root $Root -Output $Output -DefinitionsOnly -PolicyHelper (Join-Path $helpers 'RunningAppPolicy.ps1') -DiscoveryHelper (Join-Path $helpers 'RunningAppDiscovery.ps1')
function Get-FactoryInstallerNow {$script:now}
function Get-FactoryRollbackNow {$script:now}
# No scheduler, service, registry, installer or process mutation may escape this fixture.
function Save-FactoryInstallerConflict {param($Policy,$Match)}
function Start-ADTProcess {throw 'INSTALLER_MUST_NOT_RUN'}
function Get-FactoryRollbackPreFacts {throw 'INSTALLER_MUST_NOT_RUN'}
function Start-FactoryRollbackSnapshot {param($Engine) Write-FactoryRollbackOutcome 'snapshot-skipped-area-lock-contended';$null}
function Test-ADTCallerIsAdmin {$script:admin}
function Write-FactoryRollbackOutcome {param($Reason,$Facts,$ExitCode)}
function Get-GeneratedValue($Ast,[string]$Name){
    $nodes=@($Ast.FindAll({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left -is [Management.Automation.Language.VariableExpressionAst] -and $n.Left.VariablePath.UserPath -ceq $Name},$true))
    Assert ($nodes.Count -eq 1) ('Generated assignment missing: '+$Name)
    & ([scriptblock]::Create($nodes[0].Right.Extent.Text))
}
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $Source 'Invoke-AppDeployToolkit.ps1'),[ref]$null,[ref]$null)
$generatedPolicy=Get-GeneratedValue $ast 'FactoryRunningAppPolicy'
$generatedFailurePolicy=Get-GeneratedValue $ast 'script:FactoryInstallerFailurePolicy'
$rows=New-Object Collections.ArrayList
function Add-Result([string]$Name,[int]$Code,[string]$Reason){[void]$rows.Add(@{name=$Name;code=$Code;reason=$Reason})}
Add-Result 'configuration-deferral' $generatedConfig.UI.DeferExitCode 'configuration'
Add-Result 'configuration-timeout' $generatedConfig.UI.DefaultExitCode 'configuration'
function Reset-Generated {
    Reset
    $script:policy=$generatedPolicy | ConvertTo-Json -Depth 20 | ConvertFrom-Json
    $script:rule=$script:policy.update
    $script:config=$generatedConfig.Clone();$script:config.UI=$generatedConfig.UI.Clone()
    $script:config.UI.DefaultTimeout=3300
    $script:admin=$true;$script:promptResult='remaining'
}
function Show-ADTInstallationWelcome {
    param([PSADT.ProcessManagement.ProcessDefinition[]]$CloseProcesses,[switch]$BlockExecution,[switch]$Silent,[switch]$AllowDeferCloseProcesses,[uint32]$DeferTimes,[datetime]$DeferDeadline,[uint32]$ForceCloseProcessesCountdown,[switch]$HideCloseButton,[timespan]$DeferRunInterval)
    $script:welcome+=$PSBoundParameters
    if($script:promptResult -eq 'defer'){Close-ADTSession -ExitCode $script:config.UI.DeferExitCode}
    if($script:promptResult -eq 'timeout'){Close-ADTSession -ExitCode $script:config.UI.DefaultExitCode}
}
function Capture([string]$Name,[scriptblock]$Operation){
    $script:code=0
    try{& $Operation}catch{if($_.Exception.Message -notmatch '^FIXTURE_EXIT_\d+$'){throw}}
    Assert ($script:code -ne 0) ($Name+': did not wait')
    Add-Result $Name $script:code (Last-Outcome).reason
}
foreach($case in @('prompt-deferral','prompt-timeout','unattended-skip','outside-session','interactive-user-changed','silent-window','defer-interval','busy-user','remaining-conflict','relaunch-without-admin','discovery-unavailable','conflict-recheck-unavailable')){
    Reset-Generated
    switch($case){
        'prompt-deferral' {$script:promptResult='defer'}
        'prompt-timeout' {$script:promptResult='timeout'}
        'unattended-skip' {$script:silent=$true}
        'outside-session' {$script:candidates[0].SessionId=0}
        'interactive-user-changed' {$script:environmentUser=[pscustomobject]@{SID='changed';SessionId=55}}
        'silent-window' {$script:policy.silentDays=2}
        'defer-interval' {$script:history=@{DeferRunIntervalLastTime=$script:now.AddMinutes(-5);DeferTimesRemaining=0}}
        'busy-user' {$script:busy=$true}
        'relaunch-without-admin' {$script:rule.blockRelaunch=$true;$script:admin=$false}
        'conflict-recheck-unavailable' {$script:recheckError=$true}
        'discovery-unavailable' {$script:discoveryError=$true;$script:record=[pscustomobject]@{roots=@($folder)}}
    }
    Capture $case {Invoke-FactoryRunningAppPolicy $script:policy update}
}
Reset-Generated
$script:FactoryInstallerFailurePolicy=$generatedFailurePolicy
$log=Join-Path $Output 'native.log'
$inno="RestartManager found an application using one of our files: Fixture`r`nCan use RestartManager to avoid reboot? No (2: Session Mismatch)`r`nDeleteFile: The existing file appears to be in use (5). Retrying.`r`nDefaulting to Abort for suppressed message box`r`nRolling back changes."
[IO.File]::WriteAllText($log,$inno)
$failure=New-Object Management.Automation.ErrorRecord (New-Object Runtime.InteropServices.ExternalException('Synthetic native failure',5)),'ProcessExitCodeError','InvalidResult',([pscustomobject]@{ExitCode=5})
Capture 'native-log-in-use' {Complete-FactoryNativeInstallerFailure $failure $log 'inno' 'Install' @{complete=$true;damaged=$false} $null}
$script:record=[pscustomobject]@{roots=@($folder);executables=@($product.binaryFileName)}
Capture 'learned-root-conflict' {Invoke-FactoryLearnedConflictGate}
$script:candidates=@([pscustomobject]@{Name=$product.binaryFileName;ExecutablePath=$null;ProcessId=87654;ParentProcessId=0})
Capture 'learned-root-uncertain' {Invoke-FactoryLearnedConflictGate}
$script:record=$null
$script:optionalInstallerCalls=0;$script:code=0
function Start-ADTProcess {$script:optionalInstallerCalls++}
function Get-FactoryRollbackPreFacts {$null}
function Complete-FactoryRollbackSnapshot {param($Context,$Code,[switch]$Succeeded)}
Start-FactoryLoggedProcess 'inert.exe' '/quiet' 'unknown'
Assert ($script:optionalInstallerCalls -eq 1 -and $script:code -eq 0) 'OPTIONAL_LOCK_BUSY_GATED_INSTALLER'
Reset-Generated
$script:FactorySourceCodes=[pscustomobject]@{'5'=@{exitCode=1602}}
Capture 'source-reported-in-use' {Complete-FactoryNativeInstallerFailure $failure (Join-Path $Output 'unwritten-native.log') 'inno' 'Install' @{complete=$true;damaged=$false}}
$script:FactoryRunningWaiting=$false
$script:FactorySourceCodes=[pscustomobject]@{'5'=@{exitCode=1618}}
$script:code=0
try{Complete-FactoryNativeInstallerFailure $failure $log 'inno' 'Install'}catch{if($_.Exception.Message -ne 'FIXTURE_EXIT_1618'){throw}}
$concurrencyExitCode=$script:code
Remove-Variable FactorySourceCodes -Scope Script
# Enumerate every literal Close-ADTSession exit in the emitted policy/logging helpers.
$sites=@()
foreach($file in @('RunningAppPolicy.ps1','InstallerLogging.ps1')){
    $helperAst=[Management.Automation.Language.Parser]::ParseFile((Join-Path $helpers $file),[ref]$null,[ref]$null)
    foreach($command in @($helperAst.FindAll({param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Close-ADTSession'},$true))){
        $parts=$command.CommandElements
        for($i=1;$i -lt $parts.Count-1;$i++){
            if($parts[$i] -is [Management.Automation.Language.CommandParameterAst] -and $parts[$i].ParameterName -eq 'ExitCode' -and $parts[$i+1] -is [Management.Automation.Language.ConstantExpressionAst]){
                $owner=$command.Parent
                while($owner -and $owner -isnot [Management.Automation.Language.FunctionDefinitionAst]){$owner=$owner.Parent}
                $sites+=@{file=$file;line=$command.Extent.StartLineNumber;functionName=$owner.Name;code=[int]$parts[$i+1].Value}
            }
        }
    }
}
@{outcomes=@($rows);literalExitSites=$sites;concurrencyExitCode=$concurrencyExitCode} | ConvertTo-Json -Depth 8 -Compress
