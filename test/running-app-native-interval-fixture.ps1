param(
    [Parameter(Mandatory=$true)][string]$Root,
    [Parameter(Mandatory=$true)][string]$Output,
    [string]$DiscoveryHelper='',
    [ValidateSet('all','future','invalid')][string]$HistoryCase='all'
)
$ErrorActionPreference='Stop'
if(-not $DiscoveryHelper){$DiscoveryHelper=Join-Path $Root 'powershell/RunningAppDiscovery.ps1'}

# Execute the installed 4.1.8 welcome function in its real module scope. The sole
# body change is the clock expression below; Get/Set-ADTDeferHistory and
# Test-ADTUserIsBusy stay native. Busy sources are synthetic, never inspected.
# CommandTable side effects are replaced in memory and restored in finally.
# No deployment session, registry, actual process, client/server or UI is opened.
$module=Import-Module (Join-Path $Root 'runtime\PSADT\PSAppDeployToolkit\PSAppDeployToolkit.psd1') -Force -PassThru
try {
    $evidence=& $module {
        param($FixtureOutput,$FixtureDiscoveryHelper,$FixtureHistoryCase)
        function Assert-Fixture($Condition,$Message) { if(-not $Condition){throw $Message} }
        Assert-Fixture ($ExecutionContext.SessionState.Module.Version.ToString() -eq '4.1.8') 'Characterization requires PSADT 4.1.8'
        $welcome=Get-Command Show-ADTInstallationWelcome
        $originalWelcome=$welcome.ScriptBlock
        $originalGet=(Get-Command Get-ADTDeferHistory).ScriptBlock.ToString()
        $originalSet=(Get-Command Set-ADTDeferHistory).ScriptBlock.ToString()
        $originalBusy=(Get-Command Test-ADTUserIsBusy).ScriptBlock.ToString()
        $clockExpression='$currentDateTimeLocal = [System.DateTime]::Now'
        $clockReplacement='$currentDateTimeLocal = $Script:NativeIntervalClock'
        $welcomeText=$originalWelcome.ToString()
        Assert-Fixture ([regex]::Matches($welcomeText,[regex]::Escape($clockExpression)).Count -eq 1) 'Native clock seam changed'
        Assert-Fixture ([regex]::Matches($welcomeText,'\[System\.DateTime\]::Now').Count -eq 1) 'Unexpected extra native welcome clock'
        $clockedWelcome=$welcomeText.Replace($clockExpression,$clockReplacement)
        Assert-Fixture ($clockedWelcome.Replace($clockReplacement,$clockExpression) -ceq $welcomeText) 'Only the native clock expression may change'

        # CommandTable is a constant ReadOnlyDictionary. Its protected Dictionary
        # property exposes the existing backing dictionary for this isolated child
        # PowerShell only; neither the vendor files nor module constant are edited.
        $dictionaryProperty=$Script:CommandTable.GetType().GetProperty('Dictionary',[Reflection.BindingFlags]'Instance,NonPublic')
        Assert-Fixture ($null -ne $dictionaryProperty) 'Native command-table backing dictionary was not found'
        $dictionary=$dictionaryProperty.GetValue($Script:CommandTable,$null)
        $savedCommands=@{}
        foreach($key in $dictionary.Keys){$savedCommands[$key]=$dictionary[$key]}
        $savedLanguage=$Script:ADT.Language
        try {
            $Script:NativeIntervalClock=[datetime]::SpecifyKind([datetime]'2030-06-01T12:00:00',[DateTimeKind]::Local)
            $Script:NativeIntervalState=[pscustomobject]@{
                History=$null; Writes=0; Prompts=0; ExitCode=$null; CanDefer=$null; ProcessOperations=0
                DialogResult=[PSADT.UserInterface.DialogResults.CloseAppsDialogResult]::Defer
            }
            $Script:NativeIntervalSession=[pscustomobject]@{DeploymentType=[PSADT.Module.DeploymentType]::Install;InstallTitle='Fixture'}
            $Script:NativeIntervalSession | Add-Member ScriptMethod IsSilent {return $false}
            $Script:NativeIntervalSession | Add-Member ScriptMethod IsNonInteractive {return $false}
            $Script:NativeIntervalSession | Add-Member ScriptMethod GetDeferHistory {return $Script:NativeIntervalState.History}
            $Script:NativeIntervalSession | Add-Member ScriptMethod SetDeferHistory {
                param($Times,$Deadline,$Interval,$LastTime)
                $Script:NativeIntervalState.Writes++
                if($null -eq $Script:NativeIntervalState.History){
                    $Script:NativeIntervalState.History=[pscustomobject]@{DeferTimesRemaining=$null;DeferDeadline=$null;DeferRunInterval=$null;DeferRunIntervalLastTime=$null}
                }
                if($null -ne $Times){$Script:NativeIntervalState.History.DeferTimesRemaining=$Times}
                if($null -ne $Deadline){$Script:NativeIntervalState.History.DeferDeadline=$Deadline}
                if($null -ne $Interval){$Script:NativeIntervalState.History.DeferRunInterval=$Interval}
                if($null -ne $LastTime){$Script:NativeIntervalState.History.DeferRunIntervalLastTime=$LastTime}
            }
            $moduleBase=$ExecutionContext.SessionState.Module.ModuleBase
            $Script:NativeIntervalStrings=Import-PowerShellDataFile (Join-Path $moduleBase 'Strings\strings.psd1')
            $Script:NativeIntervalConfig=@{
                UI=@{DialogStyle='Classic';DefaultExitCode=1602;DeferExitCode=1602;DefaultTimeout=600;DefaultPromptPersistInterval=60;FluentAccentColor=$null}
                Assets=@{Logo=[IO.Path]::Combine($moduleBase,'Assets\AppIcon.png');LogoDark=[IO.Path]::Combine($moduleBase,'Assets\AppIcon.png');Banner=[IO.Path]::Combine($moduleBase,'Assets\Banner.Classic.png')}
            }
            $Script:ADT.Language=[Globalization.CultureInfo]::GetCultureInfo('en-US')
            Assert-Fixture ([IO.File]::Exists($Script:NativeIntervalConfig.Assets.Logo)) 'Fixture native asset was not found'
            function script:FixtureNativeUnexpected {throw 'Unexpected native dependency: fixture blocks every unapproved command-table operation'}
            function script:FixtureNativeSession {return $Script:NativeIntervalSession}
            function script:FixtureNativeConfig {return $Script:NativeIntervalConfig}
            function script:FixtureNativeStrings {return $Script:NativeIntervalStrings}
            function script:FixtureNativeNoop {param($Cmdlet,$SessionState,$Message,$Severity)}
            function script:FixtureNativeUser {param([switch]$AllowSystemFallback) return [pscustomobject]@{IsLocalAdmin=$true;NTAccount='FixtureUser'}}
            $Script:NativeClosingMode=$false;$Script:NativeClosingRunning=$true;$Script:NativeClosedNames=@()
            function script:FixtureNativeProcesses {
                param([PSADT.ProcessManagement.ProcessDefinition[]]$ProcessObjects,$InformationAction)
                if($Script:NativeClosingMode -and -not $Script:NativeClosingRunning){return}
                Assert-Fixture ($ProcessObjects.Count -eq 1 -and $ProcessObjects[0].Name -eq 'fixtureapp') 'Unexpected process request'
                return [pscustomobject]@{Name='fixtureapp';Description='Fixture';Username='FixtureUser';Process=[pscustomobject]@{ProcessName='fixtureapp'}}
            }
            function script:FixtureNativeStop {
                param($Name,$InputObject,[switch]$Force)
                if($Script:NativeClosingMode){$Script:NativeClosedNames+=@($Name);$Script:NativeClosingRunning=$false;return}
                $Script:NativeIntervalState.ProcessOperations++
                throw 'Native Stop-Process was requested; no actual process operation is allowed'
            }
            function script:FixtureNativeDialog {
                param([switch]$InitCloseAppsDialog,[switch]$ShowModalDialog,$User,$CloseProcesses,$DialogType,$DialogStyle,$Options)
                if($InitCloseAppsDialog){return $true}
                Assert-Fixture $ShowModalDialog 'Unexpected native client/server request'
                $Script:NativeIntervalState.Prompts++
                if($Script:NativeClosingMode){$Script:NativeClosingCountdown=$Options.CountdownDuration}
                $Script:NativeIntervalState.CanDefer=($null -ne $Options.DeferralsRemaining -or $null -ne $Options.DeferralDeadline)
                return $Script:NativeIntervalState.DialogResult
            }
            function script:FixtureNativeClose {
                param($ExitCode)
                $Script:NativeIntervalState.ExitCode=$ExitCode
                throw ('FIXTURE_NATIVE_EXIT_'+$ExitCode)
            }
            function script:FixtureNativeError {param($Cmdlet,$SessionState,$ErrorRecord) throw $ErrorRecord}
            $Script:NativeBusySignals=@{microphone=$false;presentation=$false;powerPoint=$false;failure=''}
            function script:FixtureNativeMicrophone {
                if($Script:NativeBusySignals.failure -eq 'microphone'){throw 'FIXTURE_BUSY_microphone'}
                return $Script:NativeBusySignals.microphone
            }
            function script:FixtureNativePresentation {
                if($Script:NativeBusySignals.failure -eq 'presentation'){throw 'FIXTURE_BUSY_presentation'}
                if($Script:NativeBusySignals.presentation){return [pscustomobject]@{NTAccount='FixtureUser';SID='S-1-5-21-0-0-0-1001'}}
            }
            function script:FixtureNativePowerPoint {
                if($Script:NativeBusySignals.failure -eq 'powerPoint'){throw 'FIXTURE_BUSY_powerPoint'}
                return $Script:NativeBusySignals.powerPoint
            }
            $pureCommands=@('Sort-Object','Get-Unique','Measure-Object','Get-Variable','Select-Object','Get-ADTDeferHistory','Set-ADTDeferHistory')
            $stubCommands=@{
                'Initialize-ADTModuleIfUnitialized'='FixtureNativeSession';'Get-ADTSession'='FixtureNativeSession'
                'Get-ADTConfig'='FixtureNativeConfig';'Get-ADTStringTable'='FixtureNativeStrings'
                'Initialize-ADTFunction'='FixtureNativeNoop';'Complete-ADTFunction'='FixtureNativeNoop';'Write-ADTLogEntry'='FixtureNativeNoop'
                'Get-ADTClientServerUser'='FixtureNativeUser';'Get-ADTRunningProcesses'='FixtureNativeProcesses'
                'Invoke-ADTClientServerOperation'='FixtureNativeDialog';'Close-ADTSession'='FixtureNativeClose'
                'Stop-Process'='FixtureNativeStop';'Write-Error'='FixtureNativeError';'Invoke-ADTFunctionErrorHandler'='FixtureNativeError'
                'Test-ADTMicrophoneInUse'='FixtureNativeMicrophone';'Get-ADTPresentationSettingsEnabledUsers'='FixtureNativePresentation';'Test-ADTPowerPoint'='FixtureNativePowerPoint'
            }
            foreach($key in @($dictionary.Keys)){
                if($key -in $pureCommands){continue}
                $stubName=if($stubCommands.ContainsKey($key)){$stubCommands[$key]}else{'FixtureNativeUnexpected'}
                $dictionary[$key]=Get-Command $stubName
            }
            Set-Item -LiteralPath Function:script:Show-ADTInstallationWelcome -Value ([scriptblock]::Create($clockedWelcome)) -Force
            function Set-FixtureHistory($Remaining,$LastTime,$Deadline=$null){
                $Script:NativeIntervalState.History=[pscustomobject]@{DeferTimesRemaining=$Remaining;DeferDeadline=$Deadline;DeferRunInterval=[timespan]::FromHours(24);DeferRunIntervalLastTime=$LastTime}
            }
            function Invoke-FixtureWelcome($At,$Extra=@{},[switch]$Timeout){
                $Script:NativeIntervalClock=$At
                $state=$Script:NativeIntervalState
                $state.Prompts=0;$state.Writes=0;$state.ExitCode=$null;$state.CanDefer=$null
                $state.DialogResult=if($Timeout){[PSADT.UserInterface.DialogResults.CloseAppsDialogResult]::Timeout}else{[PSADT.UserInterface.DialogResults.CloseAppsDialogResult]::Defer}
                $parameters=@{CloseProcesses=@(@{Name='fixtureapp';Description='Fixture'});AllowDeferCloseProcesses=$true;DeferTimes=3;DeferRunInterval=[timespan]::FromHours(24);HideCloseButton=$true;Title='Fixture';Subtitle='Fixture'}
                foreach($key in $Extra.Keys){$parameters[$key]=$Extra[$key]}
                try {Show-ADTInstallationWelcome @parameters;throw 'Native welcome did not exit'}
                catch {if($_.Exception.Message -notmatch 'FIXTURE_NATIVE_EXIT_1602'){throw}}
                Assert-Fixture ($state.ProcessOperations -eq 0) 'A process operation was attempted'
                $result=@{exitCode=$state.ExitCode;prompts=$state.Prompts;writes=$state.Writes;remaining=$state.History.DeferTimesRemaining}
                if($Timeout){$result.canDefer=$state.CanDefer}
                return $result
            }

            $start=$Script:NativeIntervalClock
            $results=[ordered]@{moduleVersion='4.1.8';nativeClockReplacements=1;nativeHistoryFunctionsUnchanged=$false;processOperations=0}
            $results.first=Invoke-FixtureWelcome $start
            Assert-Fixture ($Script:NativeIntervalState.History.DeferRunInterval -eq [timespan]::FromHours(24)) 'Native Set-ADTDeferHistory lost the interval'
            Assert-Fixture ($Script:NativeIntervalState.History.DeferRunIntervalLastTime -eq $start) 'Native Set-ADTDeferHistory did not persist the pinned clock'
            $results.second=Invoke-FixtureWelcome $start.AddMinutes(5)
            $results.secondTimestampUnchanged=($Script:NativeIntervalState.History.DeferRunIntervalLastTime -eq $start)
            $results.intervalBefore=Invoke-FixtureWelcome $start.AddHours(24).AddTicks(-1)
            $results.intervalEqual=Invoke-FixtureWelcome $start.AddHours(24)
            Set-FixtureHistory 2 $start
            $results.intervalAfter=Invoke-FixtureWelcome $start.AddHours(24).AddTicks(1)
            Set-FixtureHistory 0 $start
            $results.exhausted=Invoke-FixtureWelcome $start.AddMinutes(5) @{} -Timeout
            foreach($boundary in @(@{Name='Before';Ticks=-1},@{Name='Equal';Ticks=0},@{Name='After';Ticks=1})){
                $deadline=$start.AddMinutes(5)
                $at=$deadline.AddTicks($boundary.Ticks)
                Set-FixtureHistory 2 $start
                $results[('explicit'+$boundary.Name)]=Invoke-FixtureWelcome $at @{DeferDeadline=$deadline} -Timeout:($boundary.Ticks -gt 0)
                Set-FixtureHistory 2 $start $deadline
                $results[('days'+$boundary.Name)]=Invoke-FixtureWelcome $at @{DeferDays=1} -Timeout:($boundary.Ticks -ge 0)
            }
            # Exercise the real module's after-deferrals countdown. Only its
            # command-table side effects are synthetic; no real process is closed.
            $Script:NativeClosingMode=$true
            $Script:NativeIntervalState.History=$null
            $Script:NativeIntervalState.DialogResult=[PSADT.UserInterface.DialogResults.CloseAppsDialogResult]::Timeout
            $Script:NativeClosingCountdown=$null
            $closingParams=@{CloseProcesses=@(@{Name='fixtureapp';Description='Fixture'});AllowDeferCloseProcesses=$true;DeferTimes=3;CloseProcessesCountdown=600;HideCloseButton=$true;Title='Fixture';Subtitle='Fixture'}
            try{Show-ADTInstallationWelcome @closingParams}catch{if($_.Exception.Message -notmatch 'FIXTURE_NATIVE_EXIT_1602'){throw}}
            Assert-Fixture ($null -eq $Script:NativeClosingCountdown -and $Script:NativeClosedNames.Count -eq 0 -and $Script:NativeIntervalState.CanDefer) 'REVIEW_NATIVE_FIRST_PROMPT_CLOSED'
            $results.closingFirst=@{countdown=$false;closed=0;canDefer=$true}
            Set-FixtureHistory 0 $start
            $Script:NativeIntervalState.DialogResult=[PSADT.UserInterface.DialogResults.CloseAppsDialogResult]::Close
            Show-ADTInstallationWelcome @closingParams
            Assert-Fixture ($Script:NativeClosingCountdown.TotalSeconds -eq 600 -and $Script:NativeClosedNames.Count -eq 1 -and $Script:NativeClosedNames[0] -ceq 'fixtureapp' -and -not $Script:NativeIntervalState.CanDefer) 'REVIEW_NATIVE_EXHAUSTED_CLOSE_MISSED'
            $results.closingExhausted=@{countdown=600;closed=@($Script:NativeClosedNames);canDefer=$false}
            $Script:NativeClosingMode=$false
            $results.nativeHistoryFunctionsUnchanged=((Get-Command Get-ADTDeferHistory).ScriptBlock.ToString() -ceq $originalGet) -and ((Get-Command Set-ADTDeferHistory).ScriptBlock.ToString() -ceq $originalSet)
            $busy=[ordered]@{none=(Test-ADTUserIsBusy);dependencyErrors=[ordered]@{}}
            foreach($signal in @('microphone','presentation','powerPoint')){
                $Script:NativeBusySignals[$signal]=$true
                $busy[$signal]=Test-ADTUserIsBusy
                $Script:NativeBusySignals[$signal]=$false
                $Script:NativeBusySignals.failure=$signal
                $threw=$false
                try {$null=Test-ADTUserIsBusy}
                catch {
                    Assert-Fixture ($_.Exception.Message -eq ('FIXTURE_BUSY_'+$signal)) 'Native busy detection changed a dependency error'
                    $threw=$true
                }
                $busy.dependencyErrors[$signal]=$threw
                $Script:NativeBusySignals.failure=''
            }
            $busy.nativeFunctionUnchanged=(Get-Command Test-ADTUserIsBusy).ScriptBlock.ToString() -ceq $originalBusy
            $results.busy=$busy

            # Run the discovery cadence against the same real native history
            # functions and in-memory session used above. Only its clock and log
            # sink are test seams; no endpoint history or logging is accessed.
            . $FixtureDiscoveryHelper
            function Get-FactoryRunningNow {return $Script:NativeIntervalClock.ToUniversalTime()}
            function Write-FactoryRunningWarning {param($Reason)}
            function Get-FactoryRunningBusy {param($MarkerId,$Action)}
            function Set-FactoryRunningBusy {param($MarkerId,$Action,$Value)}
            $repairDeadline=$start.AddDays(4)
            $repairPolicy=[pscustomobject]@{silentDays=0;deferIntervalHours=24}
            $repairRule=[pscustomobject]@{deferTimes=3;deferDeadline=$repairDeadline.ToUniversalTime().ToString('o')}
            foreach($case in @('future','invalid')){
                if($FixtureHistoryCase -ne 'all' -and $FixtureHistoryCase -ne $case){continue}
                $Script:NativeIntervalClock=$start
                $stamp=if($case -eq 'future'){$start.AddHours(48)}else{'not-a-fixture-date'}
                Set-FixtureHistory 2 $stamp $repairDeadline
                $state=$Script:NativeIntervalState
                $state.Writes=0;$state.Prompts=0;$state.ExitCode=$null
                $cadence=Get-FactoryRunningCadence $repairPolicy $repairRule install
                $marker=if($case -eq 'future'){'REVIEW_NATIVE_FUTURE_HISTORY_NOT_REPAIRED'}else{'REVIEW_NATIVE_INVALID_HISTORY_NOT_REPAIRED'}
                $timestampRepaired=$state.History.DeferRunIntervalLastTime -is [datetime] -and $state.History.DeferRunIntervalLastTime -eq $start -and $state.History.DeferRunIntervalLastTime.Kind -eq [DateTimeKind]::Local
                Assert-Fixture ($cadence.interval -eq 'clock-reset' -and $cadence.reason -eq 'defer-interval' -and $timestampRepaired -and $state.Writes -eq 1 -and $state.Prompts -eq 0 -and $state.History.DeferTimesRemaining -eq 2 -and $state.History.DeferDeadline -eq $repairDeadline -and $state.History.DeferRunInterval -eq [timespan]::FromHours(24)) ($marker+': repair must persist the pinned local clock once through native Set-ADTDeferHistory without consuming count or changing deadline')
                $repair=[ordered]@{
                    interval=$cadence.interval;reason=$cadence.reason;writes=$state.Writes;prompts=$state.Prompts
                    remaining=$state.History.DeferTimesRemaining;timestampRepaired=$timestampRepaired
                    deadlineUnchanged=($state.History.DeferDeadline -eq $repairDeadline)
                }
                $Script:NativeIntervalClock=$start.AddMinutes(5)
                $state.Writes=0;$state.Prompts=0
                $retryCadence=Get-FactoryRunningCadence $repairPolicy $repairRule install
                Assert-Fixture ($retryCadence.interval -eq 'not-due' -and $retryCadence.reason -eq 'defer-interval' -and $state.Writes -eq 0 -and $state.Prompts -eq 0 -and $state.History.DeferTimesRemaining -eq 2 -and $state.History.DeferRunIntervalLastTime -eq $start -and $state.History.DeferDeadline -eq $repairDeadline) ($marker+': five-minute retry must be suppressed without history writes or count consumption')
                $repair.retryCadence=@{interval=$retryCadence.interval;reason=$retryCadence.reason;writes=$state.Writes;prompts=$state.Prompts;remaining=$state.History.DeferTimesRemaining}
                $repair.nativeRetry=Invoke-FixtureWelcome $start.AddMinutes(5)
                Assert-Fixture ($repair.nativeRetry.exitCode -eq 1602 -and $repair.nativeRetry.prompts -eq 0 -and $repair.nativeRetry.writes -eq 0 -and $repair.nativeRetry.remaining -eq 2 -and $state.History.DeferRunIntervalLastTime -eq $start -and $state.History.DeferDeadline -eq $repairDeadline) ($marker+': real native welcome must suppress the repaired interval retry without consuming a deferral')
                $results[($case+'HistoryRepair')]=$repair
            }
            $results.repairNativeHistoryFunctionsUnchanged=((Get-Command Get-ADTDeferHistory).ScriptBlock.ToString() -ceq $originalGet) -and ((Get-Command Set-ADTDeferHistory).ScriptBlock.ToString() -ceq $originalSet)
            Assert-Fixture $results.repairNativeHistoryFunctionsUnchanged 'Native history functions changed during cadence repair regression'
            $results.processOperations=$Script:NativeIntervalState.ProcessOperations
            $json=$results | ConvertTo-Json -Depth 6 -Compress
            [IO.File]::WriteAllText((Join-Path $FixtureOutput 'native-interval-evidence.json'),$json)
            return $json
        }
        finally {
            foreach($key in $savedCommands.Keys){$dictionary[$key]=$savedCommands[$key]}
            Set-Item -LiteralPath Function:script:Show-ADTInstallationWelcome -Value $originalWelcome -Force
            $Script:ADT.Language=$savedLanguage
        }
    } $Output $DiscoveryHelper $HistoryCase
    Write-Output $evidence
}
finally {Remove-Module PSAppDeployToolkit -Force}
