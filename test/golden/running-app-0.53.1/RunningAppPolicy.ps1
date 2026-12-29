# PSADT 4.1.8 policy generator and endpoint functions. Never executes an installer.
function Get-FactoryRunningAppIdentities($Recipe,$Msi,$Release){
    Get-FactoryDetectionIdentities $Recipe $Msi $Release
}
function Set-FactoryRunningAppPolicy([string]$Script,$Recipe,[string]$Source,$BuildContext=$null,$MsiMetadata=$null){
    if(-not $Recipe.runningApp.enabled){return $Script}
    $folder=Join-Path $Source 'SupportFiles\FactoryScripts';New-Item -ItemType Directory -Path $folder -Force | Out-Null
    Copy-Item -LiteralPath $PSCommandPath -Destination (Join-Path $folder 'RunningAppPolicy.ps1') -Force
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'RunningAppRollback.ps1') -Destination (Join-Path $folder 'RunningAppRollback.ps1') -Force
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'RunningAppDiscovery.ps1') -Destination (Join-Path $folder 'RunningAppDiscovery.ps1') -Force
    $policy=$Recipe.runningApp | ConvertTo-Json -Depth 12 | ConvertFrom-Json
    $extended=@('discoverFromInstallLocation','deferIntervalHours','silentDays' | Where-Object {$policy.PSObject.Properties[$_]}).Count -gt 0
    if($extended){
        $id=([guid]$BuildContext.markerId).ToString('D').ToLowerInvariant()
        $identities=@(Get-FactoryRunningAppIdentities $Recipe $MsiMetadata $BuildContext.release)
        $root=[string]$Recipe.detectionPath
        if($root -and $Recipe.detectionFile -and [IO.Path]::GetDirectoryName([string]$Recipe.detectionFile)){$root=Join-Path $root ([IO.Path]::GetDirectoryName([string]$Recipe.detectionFile))}
        $policy | Add-Member -NotePropertyName discovery -NotePropertyValue @{markerId=$id;identities=$identities;profiles=@(Get-FactoryRegisteredProductData $identities);detectionRoot=$root;architecture=[string]$Recipe.architecture}
    }
    if($Recipe.installerPolicy){$policy | Add-Member -NotePropertyName returnCodes -NotePropertyValue @($Recipe.installerPolicy.returnCodes)}
    $encoded=ConvertTo-FactoryJsonExpression $policy
    $parameter="    [ValidateSet('Install','Update')]`r`n    [string]`$FactoryDeploymentPurpose = 'Install',`r`n"
    foreach($marker in @("    # Default is 'Install'.",'    $adtSession = Open-ADTSession @adtSession @iadtParams -PassThru')){if(([regex]::Matches($Script,[regex]::Escape($marker))).Count -ne 1){throw ('PSADT running-app placeholder missing or duplicated: '+$marker)}}
    $Script=$Script.Replace("    # Default is 'Install'.",$parameter+"    # Default is 'Install'.")
    # This is a factory parameter, not a parameter accepted by Open-ADTSession.
    $Script=$Script.Replace('    $adtSession = Open-ADTSession @adtSession @iadtParams -PassThru',"    [void]`$iadtParams.Remove('FactoryDeploymentPurpose')`r`n    `$adtSession = Open-ADTSession @adtSession @iadtParams -PassThru")
    $load=". (Join-Path `$adtSession.DirSupportFiles 'FactoryScripts\RunningAppPolicy.ps1')`r`n`$FactoryRunningAppPolicy = $encoded`r`n"
    if($extended){$load+=". (Join-Path `$adtSession.DirSupportFiles 'FactoryScripts\RunningAppDiscovery.ps1')`r`nfunction Convert-FactoryProductName {"+(Get-FactoryDetectionFunction 'Convert-FactoryProductName')+"}`r`n`$script:FactoryRunningRecordPolicy = `$FactoryRunningAppPolicy`r`nAdd-ADTModuleCallback -Hookpoint OnFinish -Callback (Get-Command Complete-FactoryRunningRecord)`r`n"}
    if(-not $Script.Contains('## MARK: Invocation')){throw 'PSADT invocation marker missing'}
    $Script=$Script.Replace('## MARK: Invocation',"## MARK: Invocation`r`n"+$load)
    $patterns=@('(?s)    ## Show Welcome Message, close processes.*?    Show-ADTInstallationWelcome @saiwParams','(?s)    ## If there are processes to close, show Welcome Message with a 60 second countdown before automatically closing\.\s+    if \(\$adtSession.AppProcessesToClose.Count -gt 0\)\s+\{\s+Show-ADTInstallationWelcome -CloseProcesses \$adtSession.AppProcessesToClose -CloseProcessesCountdown 60\s+\}')
    $replacement="    Invoke-FactoryRunningAppPolicy -Policy `$FactoryRunningAppPolicy -Action `$FactoryDeploymentPurpose.ToLowerInvariant()"
    if([regex]::Matches($Script,$patterns[0]).Count -ne 1){throw 'PSADT install welcome marker changed'}
    $Script=[regex]::Replace($Script,$patterns[0],[Text.RegularExpressions.MatchEvaluator]{param($m) $replacement})
    # Replace the uninstall occurrence only; repair retains the existing toolkit behavior.
    $rx=[regex]::new($patterns[1]);if($rx.Matches($Script).Count -lt 1){throw 'PSADT uninstall welcome marker changed'}
    $Script=$rx.Replace($Script,"    Invoke-FactoryRunningAppPolicy -Policy `$FactoryRunningAppPolicy -Action 'uninstall'",1)
    $Script
}
function Write-FactoryRunningAppOutcome([string]$Status,[string]$Reason,[int]$ExitCode=0){
    $time=if($script:FactoryRunningExtended){Get-FactoryRunningNow}else{[DateTime]::UtcNow}
    $record=[ordered]@{schema='factory.running-app.v1';time=$time.ToString('o');action=$script:FactoryRunningAction;status=$Status;reason=$Reason;exitCode=$ExitCode;installationConfirmed=$false}
    if($script:FactoryRunningExtended){
        $record.rootsExamined=@($script:FactoryRunningDiscovery.roots | Where-Object {$_}).Count
        $record.discoveredExecutables=@($script:FactoryRunningDiscovery.names | Where-Object {$_} | ForEach-Object {$_+'.exe'})
        $record.signal=if($script:FactoryRunningSignal){$script:FactoryRunningSignal}else{'none'}
        $record.windowState=if($script:FactoryRunningCadence){$script:FactoryRunningCadence.window}else{'not-evaluated'}
        $record.intervalState=if($script:FactoryRunningCadence){$script:FactoryRunningCadence.interval}else{'not-evaluated'}
        $record.snapshot=if($script:FactoryRunningSnapshot){$script:FactoryRunningSnapshot}else{'not-evaluated'}
    }
    Write-ADTLogEntry -Message ('FACTORY_OUTCOME '+($record | ConvertTo-Json -Compress -Depth 4))
}
function Complete-FactoryRunningAppOutcome {
    # The unavailability episode ends only when the run's last snapshot was complete.
    if($script:FactoryRunningSnapshot -eq 'complete' -and $script:FactoryRunningMarker){Clear-FactoryRunningUnavailableSince $script:FactoryRunningMarker}
    $code=(Get-ADTSession).GetExitCode()
    $mapping=@($script:FactoryRunningReturnCodes | Where-Object {$_.returnCode -eq $code} | Select-Object -First 1)
    if($code -eq 1602){Write-FactoryRunningAppOutcome 'waiting' $(if($script:FactoryRunningWaiting){$script:FactoryRunningReason}else{'installer-cancelled'}) $code}
    elseif($code -eq 1618){Write-FactoryRunningAppOutcome 'retry' 'concurrent-installation' $code}
    elseif($mapping.Count -and $mapping[0].type -eq 'retry'){Write-FactoryRunningAppOutcome 'retry' 'deployment-exit' $code}
    elseif(($mapping.Count -and $mapping[0].type -in @('softReboot','hardReboot')) -or (-not $mapping.Count -and $code -in @(1641,3010))){Write-FactoryRunningAppOutcome 'reboot-required' 'deployment-exit' $code}
    elseif(($mapping.Count -and $mapping[0].type -eq 'success') -or $code -eq 0){Write-FactoryRunningAppOutcome 'deployment-completed' 'endpoint-detection-still-required' $code}
    else{Write-FactoryRunningAppOutcome 'failed' 'deployment-exit' $code}
}
function ConvertTo-FactoryProcessDefinition($Processes){
    # PSADT 4.1.8 casts hashtable values directly to CLR strings. Pipeline
    # strings can retain PSObject wrappers; preserve names and selection here.
    foreach($process in $Processes){@{Name=[string]$process.Name;Description=[string]$process.Description}}
}
function Get-FactoryRunningConflicts($Policy,$Processes){
    $running=@();if(@($Processes).Count){$running=@(Get-ADTRunningProcesses -ProcessObjects @(ConvertTo-FactoryProcessDefinition $Processes))}
    $discovery=$null
    if($Policy.discoverFromInstallLocation){$discovery=Get-FactoryRunningDiscovery $Policy}
    if($Policy.discoverFromInstallLocation -and $discovery.complete){
        $running=@($running | Where-Object {
            $explicitName=if($_.Process.ProcessName){$_.Process.ProcessName}elseif($_.Name){ConvertTo-FactoryRunningName ([string]$_.Name)}else{$_.ProcessName}
            $instances=@($discovery.candidates | Where-Object {(ConvertTo-FactoryRunningName ([string]$_.Name)) -ieq $explicitName})
            # A just-started/missing instance is uncertain, not permission to
            # close it. Only this deployment's own process tree is excluded.
            -not $instances.Count -or @($instances | Where-Object {-not $discovery.excludedIds.ContainsKey([int]$_.ProcessId)}).Count -gt 0
        })
    }
    $merged=@($Processes)
    foreach($name in @($discovery.names)){
        if(-not $name){continue}
        if(-not @($merged | Where-Object {$_.Name -ieq $name}).Count){$merged+=@{Name=$name;Description=$name}}
    }
    $script:FactoryRunningDiscovery=$discovery
    $script:FactoryRunningSignal=(@($(if($running.Count){'explicit-list'}),$(if($discovery.signal -ne 'none'){$discovery.signal})) | Where-Object {$_}) -join '+'
    $names=@(@($running | ForEach-Object {if($_.Process.ProcessName){$_.Process.ProcessName}elseif($_.Name){[IO.Path]::GetFileNameWithoutExtension([string]$_.Name)}else{$_.ProcessName}})+@($discovery.names) | Where-Object {$_} | Sort-Object -Unique)
    $script:FactoryRunningConflictNames=$names
    $conflict=($running.Count -gt 0 -or ($null -ne $discovery -and $discovery.names.Count -gt 0))
    $script:FactoryRunningSnapshot=if(-not $Policy.discoverFromInstallLocation){'not-used'}elseif($discovery.complete){'complete'}elseif($discovery.snapshot -eq 'partial'){'partial'}else{'unavailable'}
    # An incomplete discovery without a positive match checked nothing; it is not "no conflict".
    @{processes=@(ConvertTo-FactoryProcessDefinition $merged);names=$names;instances=@($discovery.candidates);snapshotComplete=[bool]$discovery.complete;conflict=$conflict;unavailable=([bool]$Policy.discoverFromInstallLocation -and -not $conflict -and -not $discovery.complete)}
}
function Stop-FactoryRunningUnavailable($Policy,[string]$Action,[switch]$KeepEpisode,[string]$Reason='discovery-unavailable'){
    # No verified names exist, so neither a prompt nor closing is attempted. After a
    # conflict observed earlier in this run, it is a conflict wait: the episode,
    # and so the 24-hour limit, is neither started, refreshed nor ended.
    if(-not $KeepEpisode -and -not (Get-FactoryRunningUnavailableSince $Policy.discovery.markerId $Action)){Set-FactoryRunningUnavailableSince $Policy.discovery.markerId $Action (Get-FactoryRunningNow)}
    $script:FactoryRunningWaiting=$true;$script:FactoryRunningReason=$Reason;Write-FactoryRunningAppOutcome 'waiting' $script:FactoryRunningReason 1602;Close-ADTSession -ExitCode 1602
}
function Invoke-FactoryRunningUnavailable($Policy,$Rule,[string]$Action,$Processes){
    # Without installation evidence nothing can be running, so a first install
    # proceeds. Otherwise wait until 24 hours of continuous unavailability, so a
    # device whose process snapshot never works still receives updates; proceeding
    # ends the episode, so the next unavailable run starts a fresh wait.
    $reason='discovery-unavailable-not-installed'
    if(Get-FactoryRunningInstalledEvidence $Policy){
        $first=Get-FactoryRunningUnavailableSince $Policy.discovery.markerId $Action
        if(-not $first -or ((Get-FactoryRunningNow)-$first).TotalHours -lt 24){Stop-FactoryRunningUnavailable $Policy $Action;return}
        $reason='discovery-unavailable-limit-reached'
        Clear-FactoryRunningUnavailableSince $Policy.discovery.markerId
    }
    if($Rule.blockRelaunch -and @($Processes).Count){Block-ADTAppExecution -Processes @(ConvertTo-FactoryProcessDefinition $Processes)}
    Write-FactoryRunningAppOutcome 'proceed' $reason
}
function Invoke-FactoryRunningAppPolicy($Policy,[ValidateSet('install','update','uninstall')][string]$Action){
    if(-not $Policy.enabled){return}
    $rule=$Policy.$Action;$script:FactoryRunningAction=$Action;$script:FactoryRunningReason='conflict';$script:FactoryRunningReturnCodes=@($Policy.returnCodes)
    $script:FactoryRunningExtended=[bool]$Policy.discovery;$script:FactoryRunningDiscovery=$null;$script:FactoryRunningSignal='none'
    $script:FactoryRunningCadence=$null;$script:FactoryRunningWaiting=$false;$script:FactoryRunningConflictNames=@();$script:FactoryRunningSnapshot=$null
    $script:FactoryRunningMarker=if($Policy.discoverFromInstallLocation -and $Policy.discovery){[string]$Policy.discovery.markerId}else{''}
    Add-ADTModuleCallback -Hookpoint OnFinish -Callback (Get-Command Complete-FactoryRunningAppOutcome)
    if($rule.blockRelaunch -and -not (Test-ADTCallerIsAdmin)){$script:FactoryRunningWaiting=$true;$script:FactoryRunningReason='relaunch-blocking-requires-administrator';Write-FactoryRunningAppOutcome 'waiting' $script:FactoryRunningReason 1602;Close-ADTSession -ExitCode 1602;return}
    $processes=@($Policy.processes | ForEach-Object { @{Name=$(if($Policy.discoverFromInstallLocation){ConvertTo-FactoryRunningName ([string]$_.name)}else{$_.name});Description=$(if($_.description){$_.description}else{$_.name})} })
    $conflicts=Get-FactoryRunningConflicts $Policy $processes;$processes=$conflicts.processes
    if($script:FactoryRunningDiscovery.names.Count){$script:FactoryRunningReason='discovered-conflict'}
    if($conflicts.unavailable -and $rule.behavior -ne 'proceed'){Invoke-FactoryRunningUnavailable $Policy $rule $Action $processes;return}
    if($conflicts.unavailable){if($rule.blockRelaunch -and $processes.Count){Block-ADTAppExecution -Processes @(ConvertTo-FactoryProcessDefinition $processes)};Write-FactoryRunningAppOutcome 'proceed' 'policy';return}
    if(-not $conflicts.conflict){if($Policy.discovery){Reset-FactoryRunningWindow $Policy.discovery.markerId};if($rule.blockRelaunch -and $processes.Count){Block-ADTAppExecution -Processes @(ConvertTo-FactoryProcessDefinition $processes)};Write-FactoryRunningAppOutcome 'proceed' 'no-conflict';return}
    if($Policy.discovery -and $Policy.silentDays -gt 0 -and $rule.behavior -eq 'prompt'){
        $first=Get-FactoryRunningWindow $Policy.discovery.markerId $Action
        if(-not $first -or $first -gt (Get-FactoryRunningNow)){Set-FactoryRunningWindow $Policy.discovery.markerId $Action (Get-FactoryRunningNow)}
    }
    $session=Get-ADTSession
    $users=@(Get-ADTLoggedOnUser)
    $interactive=(-not $session.IsSilent()) -and (-not $session.IsNonInteractive()) -and $users.Count -eq 1 -and $users[0].IsActiveUserSession
    $behavior=$rule.behavior
    if($behavior -eq 'prompt' -and -not $interactive){$behavior=$rule.noUserBehavior;$script:FactoryRunningReason='unattended-or-multiple-sessions'}
    if($Policy.discovery -and $behavior -eq 'prompt'){$script:FactoryRunningCadence=Get-FactoryRunningCadence $Policy $rule $Action}
    if($Policy.discoverFromInstallLocation -and $behavior -in @('prompt','close')){
        # A name handed to 4.1.8 is a potential force-close authorization. Refresh
        # all instances, including unmatchable paths sharing that image name.
        $observed=@{discovery=$script:FactoryRunningDiscovery;signal=$script:FactoryRunningSignal}
        $conflicts=Get-FactoryRunningConflicts $Policy $processes;$processes=$conflicts.processes
        $welcomeProcesses=@($processes | Where-Object {$conflicts.names -icontains $_.Name})
        # Names that could not be re-verified must not reach the welcome dialog. The
        # record keeps what this run observed; its snapshot field describes the re-snapshot.
        if($conflicts.unavailable){$script:FactoryRunningDiscovery=$observed.discovery;$script:FactoryRunningSignal=$observed.signal;Stop-FactoryRunningUnavailable $Policy $Action -KeepEpisode -Reason 'conflict-recheck-unavailable';return}
        if(-not $conflicts.conflict){Reset-FactoryRunningWindow $Policy.discovery.markerId;if($rule.blockRelaunch -and $processes.Count){Block-ADTAppExecution -Processes @(ConvertTo-FactoryProcessDefinition $processes)};Write-FactoryRunningAppOutcome 'proceed' 'no-conflict';return}
        if($behavior -eq 'prompt'){
            $freshUsers=@(Get-ADTLoggedOnUser)
            $storedSid='';$storedUser=$null
            try{$storedUser=(Get-ADTEnvironmentTable).RunAsActiveUser;$storedSid=[string]$storedUser.SID}catch{}
            if($freshUsers.Count -eq 1 -and $freshUsers[0].IsActiveUserSession -and (-not $storedSid -or $storedSid -cne [string]$freshUsers[0].SID -or [string]::IsNullOrWhiteSpace([string]$storedUser.SessionId) -or [string]$storedUser.SessionId -cne [string]$freshUsers[0].SessionId)){
                $behavior=$rule.noUserBehavior;$script:FactoryRunningReason='interactive-user-changed'
                Write-FactoryRunningAppOutcome 'conflict' $script:FactoryRunningReason
            }
            elseif($freshUsers.Count -ne 1 -or -not $freshUsers[0].IsActiveUserSession -or (($rule.timeoutAction -ne 'close' -or $Policy.closeAfterDeferrals) -and -not (Test-FactoryRunningUserCanClose $conflicts $freshUsers[0]))){
                $behavior=$rule.noUserBehavior;$script:FactoryRunningReason='conflict-outside-user-session'
                Write-FactoryRunningAppOutcome 'conflict' $script:FactoryRunningReason
            }
        }
    }
    if($behavior -eq 'proceed'){Write-FactoryRunningAppOutcome 'proceed' $(if($script:FactoryRunningDiscovery.names.Count){'policy-proceed-with-conflict'}else{'policy'});return}
    if($behavior -eq 'skip'){$script:FactoryRunningWaiting=$true;Write-FactoryRunningAppOutcome 'waiting' $script:FactoryRunningReason 1602;Close-ADTSession -ExitCode 1602;return}
    if($behavior -eq 'prompt' -and $script:FactoryRunningCadence.reason){$script:FactoryRunningReason=$script:FactoryRunningCadence.reason;$script:FactoryRunningWaiting=$true;Write-FactoryRunningAppOutcome 'waiting' $script:FactoryRunningReason 1602;Close-ADTSession -ExitCode 1602;return}
    $params=@{CloseProcesses=@(ConvertTo-FactoryProcessDefinition $(if($Policy.discoverFromInstallLocation){$welcomeProcesses}else{$processes}));BlockExecution=([bool]$rule.blockRelaunch -and -not $Policy.discoverFromInstallLocation)};$originalUI=$null;$originalMessage=$null;$changedMessage=$false
    if($behavior -eq 'close'){$params.Silent=$true;Write-FactoryRunningAppOutcome 'closing' $(if($Policy.discoverFromInstallLocation){'explicit-close'}else{'forced-process-closure'})}
    else{
        # 4.1.8 exposes mutable configuration/string tables through these supported accessors.
        $config=Get-ADTConfig;$originalUI=@{DeferExitCode=$config.UI.DeferExitCode;DefaultExitCode=$config.UI.DefaultExitCode;DefaultTimeout=$config.UI.DefaultTimeout};$config.UI.DeferExitCode=1602;$config.UI.DefaultExitCode=1602;$config.UI.DefaultTimeout=[int]$rule.timeoutSeconds
        if($rule.message){$originalMessage=(Get-ADTStringTable).CloseAppsPrompt.CustomMessage;$changedMessage=$true;(Get-ADTStringTable).CloseAppsPrompt.CustomMessage=[string]$rule.message;$params.CustomText=$true}
        if($rule.deferTimes -gt 0 -or $rule.deferDeadline){$params.AllowDeferCloseProcesses=$true;if($rule.deferTimes -gt 0){$params.DeferTimes=[uint32]$rule.deferTimes};if($rule.deferDeadline){$params.DeferDeadline=[DateTime]::Parse($rule.deferDeadline,[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind)}}
        if($script:FactoryRunningCadence.deadlineReached){[void]$params.Remove('AllowDeferCloseProcesses');[void]$params.Remove('DeferTimes');[void]$params.Remove('DeferDeadline')}
        elseif($Policy.deferIntervalHours -gt 0 -and $params.AllowDeferCloseProcesses -and $script:FactoryRunningCadence.interval -ne 'repair-failed'){$params.DeferRunInterval=[TimeSpan]::FromHours($Policy.deferIntervalHours)}
        if($rule.timeoutAction -eq 'close'){
            if($Policy.closeAfterDeferrals){$params.CloseProcessesCountdown=[uint32]$rule.timeoutSeconds;$params.HideCloseButton=$true}
            else{$params.ForceCloseProcessesCountdown=[uint32]$rule.timeoutSeconds}
            $config.UI.DefaultTimeout=[int]$rule.timeoutSeconds+30
            if($Policy.discoverFromInstallLocation){Write-FactoryRunningAppOutcome 'closing' $(if($Policy.closeAfterDeferrals){'platform-after-deferrals'}else{'explicit-close'})}
        }
        else{$params.HideCloseButton=$true}
        $script:FactoryRunningWaiting=$true;$script:FactoryRunningReason='user-deferral-or-prompt-timeout'
        Write-FactoryRunningAppOutcome 'prompting' 'awaiting-user'
    }
    try{Show-ADTInstallationWelcome @params}finally{
        if($originalUI){foreach($key in $originalUI.Keys){$config.UI[$key]=$originalUI[$key]}}
        if($changedMessage){(Get-ADTStringTable).CloseAppsPrompt.CustomMessage=$originalMessage}
    }
    # PSADT can close remaining names after its dialog; recheck every session
    # anyway. A new same-name instance during the dialog remains a documented race.
    if((Get-FactoryRunningConflicts $Policy $processes).conflict){$script:FactoryRunningWaiting=$true;$script:FactoryRunningReason='remaining-conflict';Close-ADTSession -ExitCode 1602;return}
    $script:FactoryRunningWaiting=$false
    # Conflicts are cleared only by a complete recheck.
    if($script:FactoryRunningSnapshot -in @('partial','unavailable')){Invoke-FactoryRunningUnavailable $Policy $rule $Action $processes;return}
    if($Policy.discovery){Reset-FactoryRunningWindow $Policy.discovery.markerId}
    if($Policy.discoverFromInstallLocation -and $rule.blockRelaunch -and $processes.Count){Block-ADTAppExecution -Processes @(ConvertTo-FactoryProcessDefinition $processes)}
    Write-FactoryRunningAppOutcome 'proceed' 'conflicts-cleared'
}
