param([string]$Root,[string]$Output,[string]$PolicyHelper='',[string]$DiscoveryHelper='',[switch]$SkipSlow)
# An unavailable or incomplete process snapshot is not "no conflict". Needs no
# toolkit runtime: every PSADT command is an in-memory stub and every registry
# write goes to a per-run HKCU key that is removed at the end.
$ErrorActionPreference='Stop'
. (Join-Path $Root 'powershell/Factory.Core.ps1')
. $(if($DiscoveryHelper){$DiscoveryHelper}else{Join-Path $Root 'powershell/RunningAppDiscovery.ps1'})
. $(if($PolicyHelper){$PolicyHelper}else{Join-Path $Root 'powershell/RunningAppPolicy.ps1'})
function Assert($value,$message){if(-not $value){throw $message}}
$script:start=[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime();$script:now=$script:start
function Get-FactoryRunningNow {$script:now}
$product=@(Get-FactoryRegisteredProductData)[0]
$env:ProgramFiles=Join-Path $Output 'installed';$env:ProgramW6432=$env:ProgramFiles
${env:ProgramFiles(x86)}=Join-Path $Output 'installed32'
$env:USERPROFILE=Join-Path $Output 'profiles\fixture'
$env:TEMP=Join-Path $Output 'profiles\fixture\AppData\Local\Temp';$env:TMP=$env:TEMP
New-Item -ItemType Directory -Path $env:TEMP -Force | Out-Null
$folder=Join-Path $Output 'installed\application'
$marker='5b0c2f1e-7d3a-4c8e-9a61-0f2d3c4b5a69'
$script:testRoot='SOFTWARE\FLYTIMP-UnavailableFixture-'+[guid]::NewGuid().ToString('N')
function Open-FactoryRunningRecordBase {[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64)}
function Get-FactoryRunningRegistryRoot {$script:testRoot}
function Open-FactoryRunningRegistrationBase {param($View) Open-FactoryRunningRecordBase}
function Get-FactoryRunningRegistrationRoot {$script:testRoot+'\Uninstall'}
function Set-FactoryRunningRecordAcl {param($Key) if($script:aclFail){throw 'Fixture ACL failure'}}
function Get-FactoryRunningServices {@()}
function Get-FactoryRunningProfileRoots {@()}
function Get-FactoryRunningUserFolders {@()}
function Get-FactoryRunningOwnerSid {param($Candidate) $Candidate.OwnerSid}
function Get-FactoryRunningVersionInfo {param($Path,$Milliseconds)
    $candidate=@($script:candidates | Where-Object {$_.ExecutablePath -eq $Path})[0]
    if($script:slowVersion){$script:slowVersion=$false;Start-Sleep -Milliseconds 5200}
    $candidate.info
}
# The real Get-FactoryRunningCandidates runs; only the CIM cmdlet is replaced.
function Get-CimInstance {[CmdletBinding()]param($ClassName,$Property,$OperationTimeoutSec,$Filter)
    $script:cimCalls++;$script:cimTimeouts+=@($OperationTimeoutSec)
    Assert ($ClassName -eq 'Win32_Process') 'Unexpected CIM class'
    # A real snapshot contains this deployment's own process; withSelf=$false removes it.
    $list=@($script:candidates)+@(if($script:withSelf){[pscustomobject]@{ExecutablePath=(Join-Path $PSHOME 'powershell.exe');Name='powershell.exe';ProcessId=$PID;ParentProcessId=0;SessionId=55}})
    switch($script:mode){
        'list' {$list}
        'empty' {}
        'throw' {throw 'Fixture CIM provider failure'}
        'timeout' {throw (New-Object TimeoutException 'The WS-Management service cannot complete the operation within the time specified')}
        'fail-once' {if($script:cimCalls -eq 1){throw 'Fixture transient CIM failure'};$list}
        'slow-fail' {Start-Sleep -Milliseconds 3200;throw 'Fixture slow CIM failure'}
        'list-then-throw' {if($script:cimCalls -eq 1){$list}else{throw 'Fixture CIM failure on re-snapshot'}}
        'list-twice-then-throw' {if($script:cimCalls -le 2){$list}else{throw 'Fixture CIM failure on post-dialog recheck'}}
    }
}
function Get-ADTRunningProcesses {param($ProcessObjects) if($script:explicitRunning){[pscustomobject]@{Process=[pscustomobject]@{ProcessName='explicitfixture'};Name='explicitfixture';Description='Fixture'}}}
function Get-ADTLoggedOnUser {$script:users}
function Get-ADTEnvironmentTable {@{RunAsActiveUser=$script:users[0]}}
function Get-ADTSession {$script:session}
function Add-ADTModuleCallback {param($Hookpoint,$Callback) $script:callback=$Callback}
function Write-ADTLogEntry {param($Message,$Severity) $script:messages+=@([string]$Message)}
function Test-ADTCallerIsAdmin {$script:admin}
function Test-ADTUserIsBusy {$false}
function Get-ADTDeferHistory {$null}
function Get-ADTConfig {$script:config}
function Get-ADTStringTable {@{CloseAppsPrompt=@{CustomMessage=''}}}
function Block-ADTAppExecution {param($Processes) $script:blocked+=@($Processes)}
function Close-ADTSession {param([int]$ExitCode) $script:code=$ExitCode;& $script:callback;throw ('FIXTURE_EXIT_'+$ExitCode)}
function Show-ADTInstallationWelcome {$script:welcome+=@($args.Count);if($script:clearOnWelcome){$script:candidates=@()};if($script:deferOnWelcome){Close-ADTSession -ExitCode 1602}}
function Candidate([string]$Path,$Info,[int]$Id){[pscustomobject]@{ExecutablePath=$Path;Name=[IO.Path]::GetFileName($Path);ProcessId=$Id;ParentProcessId=0;SessionId=55;OwnerSid='S-1-5-21-111-222-333-1001';info=$Info}}
function Matching {Candidate (Join-Path $folder $product.binaryFileName) @{ProductName=$product.binaryProductNames[0];CompanyName=$product.binaryCompanyName} 87654}
function Unrelated([int]$Id){Candidate (Join-Path $Output ('other\unrelated'+$Id+'.exe')) $null $Id}
function Key {$base=Open-FactoryRunningRecordBase;try{$base.CreateSubKey($script:testRoot+'\'+$marker)}finally{$base.Dispose()}}
function Stamp {$key=Key;try{$key.GetValue('UnavailableSinceUtc_'+$script:action)}finally{$key.Dispose()}}
function Set-RawStamp($Value,$Kind=[Microsoft.Win32.RegistryValueKind]::String){$key=Key;try{$key.SetValue('UnavailableSinceUtc_'+$script:action,$Value,$Kind)}finally{$key.Dispose()}}
function Clear-Device {
    $base=Open-FactoryRunningRecordBase;try{$base.DeleteSubKeyTree($script:testRoot,$false)}finally{$base.Dispose()}
    if(Test-Path -LiteralPath $folder){Remove-Item -LiteralPath $folder -Recurse -Force}
}
function Add-Registration {$base=Open-FactoryRunningRecordBase;try{$key=$base.CreateSubKey((Get-FactoryRunningRegistrationRoot)+'\'+$product.registryKey);$key.SetValue('DisplayName',$product.name);$key.SetValue('Publisher',$product.publisher);$key.Dispose()}finally{$base.Dispose()}}
function Add-Record {Set-FactoryRunningRecord $marker @($folder)}
function Reset([string]$Mode='throw',[string]$Behavior='prompt'){
    Clear-Device
    $script:mode=$Mode;$script:cimCalls=0;$script:cimTimeouts=@();$script:candidates=@();$script:explicitRunning=$false;$script:slowVersion=$false;$script:withSelf=$true;$script:clearOnWelcome=$false;$script:deferOnWelcome=$false
    $script:code=0;$script:messages=@();$script:welcome=@();$script:blocked=@();$script:aclFail=$false;$script:admin=$true;$script:now=$script:start;$script:action='update'
    $script:users=@([pscustomobject]@{IsActiveUserSession=$true;SessionId=55;SID='S-1-5-21-111-222-333-1001'})
    $script:config=@{UI=@{DeferExitCode=1602;DefaultExitCode=1602;DefaultTimeout=600}}
    $script:session=[pscustomobject]@{DirFiles=''};$script:session | Add-Member ScriptMethod GetExitCode {$script:code};$script:session | Add-Member ScriptMethod IsSilent {$false};$script:session | Add-Member ScriptMethod IsNonInteractive {$false}
    $rule=[pscustomobject]@{behavior=$Behavior;noUserBehavior='skip';deferTimes=3;deferDeadline='';timeoutSeconds=600;timeoutAction='retry';blockRelaunch=$false;message=''}
    $uninstall=[pscustomobject]@{behavior='proceed';noUserBehavior='skip';deferTimes=3;deferDeadline='';timeoutSeconds=600;timeoutAction='retry';blockRelaunch=$false;message=''}
    $script:policy=[pscustomobject]@{enabled=$true;processes=@();discoverFromInstallLocation=$true;install=$rule;update=$rule;uninstall=$uninstall;discovery=[pscustomobject]@{markerId=$marker;identities=@(@{name=$product.name;publisher=$product.publisher;productCode=$product.registryKey});profiles=@($product);detectionRoot='';architecture='x64'}}
}
function Run {
    $script:installerInvoked=$false;$script:code=0;$script:cimCalls=0;$script:cimTimeouts=@();$script:messages=@();$script:welcome=@();$script:blocked=@()
    $script:callback=$null
    try{Invoke-FactoryRunningAppPolicy $script:policy $script:action;$script:installerInvoked=$true}catch{if($_.Exception.Message -notmatch '^FIXTURE_EXIT_\d+$'){throw}}
    # The toolkit runs its OnFinish callbacks when a run that proceeded ends.
    if($script:installerInvoked -and $script:callback){& $script:callback}
}
function Outcomes {@($script:messages | Where-Object {$_ -like 'FACTORY_OUTCOME *'} | ForEach-Object {$_.Substring(16) | ConvertFrom-Json} | Where-Object {$_.status -ne 'deployment-completed'})}
function Last-Outcome {@(Outcomes)[-1]}
function Assert-Waiting([string]$Message,[string]$Reason='discovery-unavailable'){
    $o=Last-Outcome
    Assert (-not $script:installerInvoked -and $script:code -eq 1602 -and $o.status -eq 'waiting' -and $o.reason -eq $Reason -and $o.exitCode -eq 1602) $Message
    Assert ($script:welcome.Count -eq 0 -and $script:blocked.Count -eq 0) ($Message+'_PROMPTED_OR_BLOCKED')
    Assert (-not @(Outcomes | Where-Object {$_.reason -eq 'no-conflict'}).Count) ($Message+'_NO_CONFLICT_WRITTEN')
}
# A failed re-snapshot after a conflict observed in the same run: its own reason, and both
# records keep the observed signal and names, while snapshot describes the re-snapshot.
function Assert-RecheckWait([string]$Message){
    Assert-Waiting $Message 'conflict-recheck-unavailable'
    $waits=@(Outcomes | Where-Object {$_.status -eq 'waiting'})
    Assert ($waits.Count -eq 2 -and -not @($waits | Where-Object {$_.reason -ne 'conflict-recheck-unavailable'}).Count) ($Message+'_REASON_NOT_DISTINCT')
    Assert (-not @(Outcomes | Where-Object {$_.reason -eq 'discovery-unavailable'}).Count) ($Message+'_REPORTED_AS_NOTHING_CHECKED')
    foreach($o in $waits){Assert ($o.signal -match 'identity' -and $o.discoveredExecutables -contains $product.binaryFileName -and $o.rootsExamined -gt 0 -and $o.snapshot -eq 'unavailable') ($Message+'_OBSERVATION_LOST')}
}
function Assert-Proceed([string]$Reason,[string]$Message){
    $o=Last-Outcome
    Assert ($script:installerInvoked -and $script:code -eq 0 -and $o.status -eq 'proceed' -and $o.reason -eq $Reason) $Message
    Assert ($script:welcome.Count -eq 0) ($Message+'_PROMPTED')
}
$scenarios=0
Set-StrictMode -Version 1
try{
    # 1. A CIM provider failure without installation evidence is a first install: proceed, distinctly.
    Reset 'throw';Run
    Assert-Proceed 'discovery-unavailable-not-installed' 'UNAVAILABLE_TREATED_AS_NO_CONFLICT'
    Assert ((Last-Outcome).snapshot -eq 'unavailable' -and (Last-Outcome).signal -eq 'none') 'UNAVAILABLE_SNAPSHOT_FIELD_WRONG'
    Assert ($script:cimCalls -eq 2 -and @($script:messages | Where-Object {$_ -eq 'FACTORY_RUNNING process-snapshot-retry'}).Count -eq 1) 'SNAPSHOT_RETRY_MISSING'
    Assert ($null -eq (Stamp)) 'UNAVAILABLE_NOT_INSTALLED_STAMPED';$scenarios++
    # A configured detection folder that does not exist is no evidence.
    Reset 'throw';$script:policy.discovery.detectionRoot=$folder;Run
    Assert-Proceed 'discovery-unavailable-not-installed' 'UNAVAILABLE_MISSING_DETECTION_FOLDER_COUNTED';$scenarios++
    # 2. Each kind of installation evidence, read without the process snapshot, waits.
    foreach($evidence in @('registration','record','detection')){
        Reset 'throw'
        switch($evidence){
            'registration' {Add-Registration}
            'record' {Add-Record}
            'detection' {New-Item -ItemType Directory -Path $folder -Force | Out-Null;$script:policy.discovery.detectionRoot=$folder}
        }
        Run;Assert-Waiting ('UNAVAILABLE_INSTALLED_PROCEEDED_'+$evidence)
        Assert ((Last-Outcome).snapshot -eq 'unavailable') ('UNAVAILABLE_SNAPSHOT_FIELD_WRONG_'+$evidence)
        Assert ([string](Stamp) -ceq $script:now.ToString('o')) ('UNAVAILABLE_STAMP_NOT_RECORDED_'+$evidence);$scenarios++
    }
    # 3. A timed-out CIM query uses the two-second operation timeout and waits.
    Reset 'timeout';Add-Registration;Run;Assert-Waiting 'UNAVAILABLE_TIMEOUT_PROCEEDED'
    Assert ($script:cimCalls -eq 2 -and @($script:cimTimeouts | Where-Object {$_ -ne 2}).Count -eq 0) 'CIM_TIMEOUT_NOT_BOUNDED';$scenarios++
    # A transient failure recovered by the second attempt is a complete discovery.
    Reset 'fail-once';Add-Registration;Run;Assert-Proceed 'no-conflict' 'SNAPSHOT_RETRY_RESULT_LOST'
    Assert ((Last-Outcome).snapshot -eq 'complete') 'COMPLETE_SNAPSHOT_FIELD_WRONG';$scenarios++
    # 4. Candidate cap: a truncated snapshot without a match is incomplete, not "no conflict".
    Reset 'list';Add-Registration;$script:candidates=@(1..4097 | ForEach-Object {[pscustomobject]@{Name='unrelatedfixture.exe';ExecutablePath=$null;ProcessId=(90000+$_);ParentProcessId=0;SessionId=55}})
    Run;Assert-Waiting 'UNAVAILABLE_TRUNCATED_PROCEEDED';Assert ((Last-Outcome).snapshot -eq 'partial') 'PARTIAL_SNAPSHOT_FIELD_WRONG';$scenarios++
    # A positive match in a truncated snapshot remains a conflict.
    Reset 'list' 'skip';$script:candidates=@(@(Matching)+@(1..4096 | ForEach-Object {[pscustomobject]@{Name='unrelatedfixture.exe';ExecutablePath=$null;ProcessId=(90000+$_);ParentProcessId=0;SessionId=55}}))
    Run;$o=Last-Outcome
    Assert (-not $script:installerInvoked -and $script:code -eq 1602 -and $o.reason -eq 'discovered-conflict' -and $o.snapshot -eq 'partial' -and $o.discoveredExecutables -contains $product.binaryFileName) 'PARTIAL_MATCH_NOT_CONFLICT';$scenarios++
    # 5. The explicit list still conflicts while discovery is unavailable.
    Reset 'throw' 'skip';Add-Registration;$script:policy.processes=@(@{name='explicitfixture'});$script:explicitRunning=$true;Run;$o=Last-Outcome
    Assert (-not $script:installerInvoked -and $script:code -eq 1602 -and $o.reason -eq 'conflict' -and $o.signal -eq 'explicit-list' -and $o.snapshot -eq 'unavailable') 'EXPLICIT_CONFLICT_LOST_WHEN_UNAVAILABLE'
    Assert ($null -eq (Stamp)) 'EXPLICIT_CONFLICT_STAMPED_UNAVAILABLE';$scenarios++
    # 6. Neither prompting nor closing is attempted, unattended or not.
    foreach($behavior in @('prompt','close','skip')){
        Reset 'throw' $behavior;Add-Registration;Run;Assert-Waiting ('UNAVAILABLE_BEHAVIOR_'+$behavior)
    }
    Reset 'throw';Add-Registration;$script:users=@();Run;Assert-Waiting 'UNAVAILABLE_UNATTENDED';$scenarios++
    # 7. The 24-hour limit, measured from the recorded first unavailability.
    Reset 'throw';Add-Registration;Run;Assert-Waiting 'UNAVAILABLE_FIRST_RUN'
    $script:now=$script:start.AddHours(24).AddSeconds(-1);Run;Assert-Waiting 'UNAVAILABLE_LIMIT_EARLY'
    Assert ([string](Stamp) -ceq $script:start.ToString('o')) 'UNAVAILABLE_STAMP_REFRESHED'
    $script:now=$script:start.AddHours(24);Run;Assert-Proceed 'discovery-unavailable-limit-reached' 'UNAVAILABLE_LIMIT_NOT_REACHED'
    Assert ((Last-Outcome).snapshot -eq 'unavailable') 'LIMIT_SNAPSHOT_FIELD_WRONG'
    Assert ($null -eq (Stamp)) 'UNAVAILABLE_LIMIT_EPISODE_NOT_ENDED'
    # Proceeding ended the episode: the next unavailable run starts a fresh 24-hour wait.
    $script:now=$script:start.AddHours(30);Run;Assert-Waiting 'UNAVAILABLE_LIMIT_OUTLIVED_EPISODE'
    Assert ([string](Stamp) -ceq $script:now.ToString('o')) 'UNAVAILABLE_NEW_EPISODE_NOT_RECORDED'
    $script:now=$script:start.AddHours(54);Run;Assert-Proceed 'discovery-unavailable-limit-reached' 'UNAVAILABLE_NEW_EPISODE_LIMIT_NOT_REACHED';$scenarios++
    # Reproduction A: limit-reached install, successful completion, then one transient failure 20 days later waits.
    Reset 'throw';Add-Registration;Run;$script:now=$script:start.AddHours(24);Run;Assert-Proceed 'discovery-unavailable-limit-reached' 'REPRO_A_LIMIT_NOT_REACHED'
    Set-RawStamp $script:start.ToString('o')
    $script:FactoryRunningRecordPolicy=$script:policy;$script:session | Add-Member -Force DeploymentType 'Install';$script:code=0;Complete-FactoryRunningRecord
    Assert ($null -eq (Stamp)) 'UNAVAILABLE_STAMP_NOT_CLEARED_BY_SUCCESS'
    # Within the seven-day window too, so the seven-day rule alone cannot hide a surviving origin.
    $script:now=$script:start.AddDays(3);Run;Assert-Waiting 'REPRO_A_STALE_LIMIT_REUSED'
    $script:now=$script:start.AddDays(20);Run;Assert-Waiting 'REPRO_A_STALE_LIMIT_REUSED_20_DAYS';$scenarios++
    # Reproduction B: a complete discovery for another action ends the episode for every action.
    Reset 'throw';Add-Registration;Run;Assert-Waiting 'REPRO_B_FIRST_RUN'
    $script:action='install';$script:mode='list';$script:now=$script:start.AddHours(2);Run;Assert-Proceed 'no-conflict' 'REPRO_B_INSTALL_NOT_COMPLETE'
    $script:action='update';Assert ($null -eq (Stamp)) 'UNAVAILABLE_STAMP_NOT_CLEARED_BY_OTHER_ACTION'
    $script:mode='throw';$script:now=$script:start.AddDays(3);Run;Assert-Waiting 'REPRO_B_STALE_LIMIT_REUSED'
    $script:now=$script:start.AddDays(30);Run;Assert-Waiting 'REPRO_B_STALE_LIMIT_REUSED_30_DAYS';$scenarios++
    # Future, malformed, wrongly typed and expired origins read as absent and restart the wait.
    $cases=@(
        @{name='future';value=$script:start.AddHours(1).ToString('o');kind=[Microsoft.Win32.RegistryValueKind]::String},
        @{name='malformed';value='not-a-time';kind=[Microsoft.Win32.RegistryValueKind]::String},
        @{name='dword';value=1;kind=[Microsoft.Win32.RegistryValueKind]::DWord},
        @{name='abandoned';value=$script:start.AddDays(-7).AddMinutes(-1).ToString('o');kind=[Microsoft.Win32.RegistryValueKind]::String}
    )
    foreach($case in $cases){
        Reset 'throw';Add-Registration;Set-RawStamp $case.value $case.kind;Run
        Assert-Waiting ('UNAVAILABLE_STAMP_TRUSTED_'+$case.name)
        Assert ([string](Stamp) -ceq $script:now.ToString('o')) ('UNAVAILABLE_STAMP_NOT_RESTARTED_'+$case.name);$scenarios++
    }
    # An origin just under seven days old still belongs to the episode.
    Reset 'throw';Add-Registration;Set-RawStamp $script:start.AddDays(-7).AddMinutes(1).ToString('o');Run
    Assert-Proceed 'discovery-unavailable-limit-reached' 'UNAVAILABLE_STAMP_EXPIRY_TOO_SHORT';$scenarios++
    # 4b. An empty snapshot, or one without this deployment's own process, is unavailable, not complete.
    Reset 'empty';Add-Registration;Run;Assert-Waiting 'EMPTY_SNAPSHOT_TREATED_COMPLETE'
    Assert ($script:cimCalls -eq 2 -and (Last-Outcome).snapshot -eq 'unavailable') 'EMPTY_SNAPSHOT_FIELD_WRONG'
    Reset 'empty';Run;Assert-Proceed 'discovery-unavailable-not-installed' 'EMPTY_SNAPSHOT_FIRST_INSTALL_WAITED'
    Reset 'list';Add-Registration;$script:withSelf=$false;$script:candidates=@(Unrelated 87700);Run;Assert-Waiting 'SELFLESS_SNAPSHOT_TREATED_COMPLETE';$scenarios++
    # 10b. The post-dialog recheck: only a complete recheck clears conflicts.
    Reset 'list-twice-then-throw';$script:candidates=@(Matching);Run
    Assert ($script:welcome.Count -eq 1 -and -not $script:installerInvoked -and $script:code -eq 1602 -and (Last-Outcome).reason -eq 'discovery-unavailable' -and (Last-Outcome).snapshot -eq 'unavailable') 'POSTDIALOG_UNAVAILABLE_PROCEEDED'
    Assert (-not @(Outcomes | Where-Object {$_.reason -eq 'conflicts-cleared'}).Count) 'POSTDIALOG_UNAVAILABLE_CLEARED'
    Reset 'list';$script:candidates=@(Matching);$script:clearOnWelcome=$true;Run
    Assert ($script:welcome.Count -eq 1 -and $script:installerInvoked -and (Last-Outcome).reason -eq 'conflicts-cleared' -and (Last-Outcome).snapshot -eq 'complete') 'POSTDIALOG_COMPLETE_NOT_CLEARED';$scenarios++
    # 10c. Daily runs whose first snapshot is complete but whose later snapshot fails stay in one episode:
    # waits inside 24 hours keep the first stamp, and the first run at the limit proceeds.
    $sequences=@(
        @{mode='list-twice-then-throw';behavior='close';name='POSTDIALOG_close'},
        @{mode='list-twice-then-throw';behavior='prompt';name='POSTDIALOG_prompt'}
    )
    foreach($sequence in $sequences){
        Reset $sequence.mode $sequence.behavior;$script:candidates=@(Matching)
        foreach($hours in @(0,23)){
            $script:now=$script:start.AddHours($hours);Run
            Assert (-not $script:installerInvoked -and $script:code -eq 1602 -and (Last-Outcome).reason -eq 'discovery-unavailable') ('MIDRUN_CLEAR_'+$sequence.name+'_WAIT_'+$hours)
            Assert ([string](Stamp) -ceq $script:start.ToString('o')) ('MIDRUN_CLEAR_'+$sequence.name+'_STAMP_'+$hours)
        }
        $script:now=$script:start.AddHours(24);Run
        Assert ($script:installerInvoked -and (Last-Outcome).status -eq 'proceed' -and (Last-Outcome).reason -eq 'discovery-unavailable-limit-reached') ('MIDRUN_CLEAR_'+$sequence.name+'_LIMIT')
        Assert ($null -eq (Stamp)) ('MIDRUN_CLEAR_'+$sequence.name+'_EPISODE_NOT_ENDED');$scenarios++
    }
    # 10d. A failed re-snapshot before the dialog, after a conflict this run observed, is a
    # conflict wait: no limit, and the episode stamp is neither written nor changed.
    foreach($behavior in @('prompt','close')){
        Reset 'list-then-throw' $behavior;$script:candidates=@(Matching)
        foreach($hours in @(0,23,24,48,200)){
            $script:now=$script:start.AddHours($hours);Run
            Assert-RecheckWait ('PREDIALOG_OBSERVED_CONFLICT_PROCEEDED_'+$behavior+'_'+$hours)
            Assert ($null -eq (Stamp)) ('PREDIALOG_OBSERVED_CONFLICT_STAMPED_'+$behavior+'_'+$hours)
        }
        # An existing stamp already past the limit neither applies here nor changes.
        $script:now=$script:start.AddHours(201);Set-RawStamp $script:now.AddHours(-30).ToString('o');Run
        Assert-RecheckWait ('PREDIALOG_OBSERVED_CONFLICT_LIMIT_APPLIED_'+$behavior)
        Assert ([string](Stamp) -ceq $script:now.AddHours(-30).ToString('o')) ('PREDIALOG_OBSERVED_CONFLICT_STAMP_CHANGED_'+$behavior);$scenarios++
    }
    # Mix: day 0 fully unavailable (stamp), day 1 conflict then failed re-snapshot (wait, stamp
    # untouched), day 2 fully unavailable (the limit counts from day 0 and the run proceeds).
    Reset 'throw';$script:candidates=@(Matching);Add-Record;Run;Assert-Waiting 'MIX_DAY0_NOT_WAITING'
    Assert ([string](Stamp) -ceq $script:start.ToString('o')) 'MIX_DAY0_NOT_STAMPED'
    $script:mode='list-then-throw';$script:now=$script:start.AddHours(24);Run;Assert-RecheckWait 'MIX_DAY1_OBSERVED_CONFLICT_PROCEEDED'
    Assert ([string](Stamp) -ceq $script:start.ToString('o')) 'MIX_DAY1_STAMP_CHANGED'
    $script:mode='throw';$script:now=$script:start.AddHours(48);Run;Assert-Proceed 'discovery-unavailable-limit-reached' 'MIX_DAY2_LIMIT_NOT_FROM_DAY0'
    Assert ($null -eq (Stamp)) 'MIX_DAY2_EPISODE_NOT_ENDED';$scenarios++
    # A run that ends in a deferral after complete snapshots ends the episode.
    Reset 'list';$script:candidates=@(Matching);Add-Record;Set-RawStamp $script:start.AddHours(-1).ToString('o');$script:deferOnWelcome=$true;Run
    Assert ($script:welcome.Count -eq 1 -and $script:code -eq 1602 -and -not $script:installerInvoked) 'DEFERRAL_FIXTURE_DID_NOT_DEFER'
    Assert ($null -eq (Stamp)) 'DEFERRAL_DID_NOT_END_EPISODE';$scenarios++
    # 8. An origin that cannot be written fails safe: wait, log a generic warning, never reach the limit.
    Reset 'throw';Add-Record;$script:aclFail=$true;Run;Assert-Waiting 'UNAVAILABLE_WRITE_FAILURE_PROCEEDED'
    Assert (@($script:messages | Where-Object {$_ -eq 'FACTORY_RUNNING window-write-failed'}).Count -ge 1) 'UNAVAILABLE_WRITE_FAILURE_NOT_LOGGED'
    $script:now=$script:start.AddHours(25);Run;Assert-Waiting 'UNAVAILABLE_UNWRITTEN_LIMIT_REACHED';$scenarios++
    # 9. A later complete discovery clears the origin, with or without a match.
    Reset 'throw';Add-Registration;Run;Assert-Waiting 'UNAVAILABLE_BEFORE_CLEAR'
    $script:mode='list';$script:now=$script:start.AddHours(1);Run;Assert-Proceed 'no-conflict' 'COMPLETE_DISCOVERY_NOT_NO_CONFLICT'
    Assert ($null -eq (Stamp)) 'UNAVAILABLE_STAMP_NOT_CLEARED'
    $script:mode='throw';$script:now=$script:start.AddHours(25);Run;Assert-Waiting 'UNAVAILABLE_CLEARED_STAMP_REUSED'
    Reset 'throw' 'skip';Add-Registration;Run;$script:mode='list';$script:candidates=@(Matching);$script:now=$script:start.AddHours(1);Run
    Assert ((Last-Outcome).reason -eq 'discovered-conflict' -and (Last-Outcome).snapshot -eq 'complete') 'COMPLETE_MATCH_NOT_CONFLICT'
    Assert ($null -eq (Stamp)) 'UNAVAILABLE_STAMP_NOT_CLEARED_BY_MATCH';$scenarios++
    # 10. The re-snapshot before the welcome dialog: unavailable waits, with or without evidence.
    foreach($behavior in @('prompt','close')){
        Reset 'list-then-throw' $behavior;$script:candidates=@(Matching);Run
        Assert-RecheckWait ('RESNAPSHOT_UNAVAILABLE_NOT_WAITING_'+$behavior)
        Assert ($script:cimCalls -eq 3 -and ((Outcomes) | Where-Object {$_.status -eq 'waiting'} | Select-Object -First 1).snapshot -eq 'unavailable') ('RESNAPSHOT_UNAVAILABLE_FIELD_WRONG_'+$behavior);$scenarios++
    }
    Reset 'list-then-throw';$script:candidates=@(Matching);Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction SilentlyContinue
    $originalRecord=${function:Get-FactoryRunningRecord};function Get-FactoryRunningRecord {param($MarkerId)}
    try{Run}finally{Set-Item function:\Get-FactoryRunningRecord $originalRecord}
    Assert-RecheckWait 'RESNAPSHOT_UNAVAILABLE_WITHOUT_EVIDENCE_PROCEEDED';$scenarios++
    # 11. Policy without discovery is unchanged and records that discovery was not used.
    Reset 'throw';Add-Registration;$script:policy.discoverFromInstallLocation=$false;$script:policy.processes=@(@{name='explicitfixture'});Run
    Assert-Proceed 'no-conflict' 'NO_DISCOVERY_POLICY_CHANGED'
    Assert ($script:cimCalls -eq 0 -and (Last-Outcome).snapshot -eq 'not-used') 'NO_DISCOVERY_SNAPSHOT_FIELD_WRONG'
    Reset 'throw';$script:policy=[pscustomobject]@{enabled=$true;processes=@(@{name='explicitfixture'});update=$script:policy.update};Run
    Assert ($script:installerInvoked -and (Last-Outcome).reason -eq 'no-conflict' -and -not (Last-Outcome).PSObject.Properties['snapshot']) 'LEGACY_POLICY_CHANGED';$scenarios++
    # 12. Uninstall: an empty platform rule (proceed) is unchanged, but never "no conflict" when unchecked.
    Reset 'throw';Add-Registration;$script:action='uninstall';Run
    Assert-Proceed 'policy' 'UNINSTALL_PROCEED_RULE_CHANGED';Assert ((Last-Outcome).snapshot -eq 'unavailable') 'UNINSTALL_SNAPSHOT_FIELD_WRONG'
    Reset 'throw';Add-Registration;$script:action='uninstall';$script:policy.uninstall=$script:policy.update;Run;Assert-Waiting 'UNINSTALL_RULE_UNAVAILABLE_PROCEEDED'
    Assert ([string](Stamp) -ceq $script:now.ToString('o')) 'UNINSTALL_STAMP_NOT_PER_ACTION';$scenarios++
    # 13. Before discovery runs, the record says it was not evaluated.
    Reset 'throw';$script:policy.update.blockRelaunch=$true;$script:admin=$false;Run
    Assert ((Last-Outcome).reason -eq 'relaunch-blocking-requires-administrator' -and (Last-Outcome).snapshot -eq 'not-evaluated') 'NOT_EVALUATED_SNAPSHOT_FIELD_WRONG';$scenarios++
    if(-not $SkipSlow){
        # 14. A first attempt that used the room for a second one is not retried.
        Reset 'slow-fail';Add-Registration;Run;Assert-Waiting 'UNAVAILABLE_SLOW_FAILURE_PROCEEDED'
        Assert ($script:cimCalls -eq 1) 'SNAPSHOT_RETRY_EXCEEDS_BUDGET';$scenarios++
        # 15. Budget exceeded during processing: without a match wait, with a match conflict.
        Reset 'list';Add-Registration;$script:candidates=@((Unrelated 87700),(Unrelated 87701));$script:slowVersion=$true;Run
        Assert-Waiting 'UNAVAILABLE_BUDGET_PROCEEDED';Assert ((Last-Outcome).snapshot -eq 'partial') 'BUDGET_SNAPSHOT_FIELD_WRONG';$scenarios++
        Reset 'list' 'skip';$script:candidates=@((Matching),(Unrelated 87701));$script:slowVersion=$true;Run;$o=Last-Outcome
        Assert (-not $script:installerInvoked -and $script:code -eq 1602 -and $o.reason -eq 'discovered-conflict' -and $o.snapshot -eq 'partial') 'BUDGET_PARTIAL_MATCH_NOT_CONFLICT';$scenarios++
    }
    @{valid=$true;scenarios=$scenarios} | ConvertTo-Json -Compress
}finally{Clear-Device}
