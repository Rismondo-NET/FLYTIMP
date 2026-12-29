param([string]$Root,[string]$Output,[string]$PolicyHelper='', [switch]$Cadence,[string]$DiscoveryHelper='', [switch]$DefinitionsOnly,[switch]$PackageScope)
$ErrorActionPreference='Stop'
. (Join-Path $Root 'test/psadt-process-types.ps1') -ToolkitRoot $Root
. (Join-Path $Root 'powershell/Factory.Core.ps1')
. (Join-Path $Root 'powershell/RunningAppDiscovery.ps1')
if($DiscoveryHelper){. $DiscoveryHelper}
if($PolicyHelper){. $PolicyHelper}
function Assert($value,$message){if(-not $value){throw $message}}
$script:now=[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()
function Get-FactoryRunningNow {$script:now}
$product=@(Get-FactoryRegisteredProductData)[0]
$folder=Join-Path $Output 'installed\application'
$env:ProgramFiles=Join-Path $Output 'installed';$env:ProgramW6432=$env:ProgramFiles
${env:ProgramFiles(x86)}=Join-Path $Output 'installed32'
$env:USERPROFILE=Join-Path $Output 'profiles\fixture'
$env:TEMP=Join-Path $Output 'profiles\fixture\AppData\Local\Temp';$env:TMP=$env:TEMP
New-Item -ItemType Directory -Path $env:TEMP -Force | Out-Null
function Get-FactoryRunningServices {if($script:servicePath){$script:serviceCalls++;if((-not $script:serviceFailOnRecheck -and $script:serviceCalls -lt 2) -or ($script:serviceFailOnRecheck -and $script:serviceCalls -ge 2)){throw 'Fixture service query timeout'};return @([pscustomobject]@{PathName=('"'+$script:servicePath+'"');ProcessId=$script:servicePid})};@()}
function Get-FactoryRunningProfileRoots {@()}
function Get-FactoryRunningUserFolders {@()}
$script:record=$null
function Get-FactoryRunningRecord {param($MarkerId) $script:record}
function Set-FactoryRunningRecord {param($MarkerId,$Roots,$FirstConflictUtc) $script:record=[pscustomobject]@{roots=@($Roots);firstConflictUtc=$FirstConflictUtc}}
function Get-FactoryRunningRegistrations {param($Policy,$Watch) if($script:registrationError -or ($script:registrationErrorOnRecheck -and $script:snapshots -ge 2)){throw 'Fixture registration error'}}
function Get-FactoryRunningVersionInfo {param($Path,$Milliseconds) if([IO.Path]::GetFileName($Path) -ne 'explicitfixture.exe'){@{ProductName=$product.binaryProductNames[0];CompanyName=$product.binaryCompanyName}}}
function Get-FactoryRunningCandidates {
    if($script:discoveryError){throw 'Fixture read error'}
    if($script:recheckError -and $script:snapshots -ge 1){throw 'Fixture re-snapshot error'}
    $script:snapshots++
    if($null -ne $script:liveOverride -and $script:snapshots -ge 2){$script:lastCandidates=$script:liveOverride;return $script:liveOverride}
    $script:lastCandidates=$script:candidates
    if(-not ($script:disappear -and $script:snapshots -ge 2)){$script:candidates}
    if($script:explicitRunning){[pscustomobject]@{Name=($script:explicitName+'.exe');ExecutablePath=(Join-Path $Output ('other\'+$script:explicitName+'.exe'));ProcessId=87656;ParentProcessId=0;SessionId=55;OwnerSid='S-1-5-21-111-222-333-1001'}}
    if($script:appear -and $script:snapshots -ge 2){[pscustomobject]@{Name=$product.binaryFileName;ExecutablePath=(Join-Path $folder $product.binaryFileName);ProcessId=87657;ParentProcessId=0;SessionId=0;OwnerSid='S-1-5-18'}}
}
function Get-FactoryRunningOwnerSid {param($Candidate) $Candidate.OwnerSid}
function Get-ADTRunningProcesses {param([Parameter(Mandatory=$true)][ValidateNotNullOrEmpty()][PSADT.ProcessManagement.ProcessDefinition[]]$ProcessObjects) if($script:psadtByName){foreach($definition in $ProcessObjects){foreach($candidate in @($script:lastCandidates)){if([string]::Equals([IO.Path]::GetFileNameWithoutExtension([string]$candidate.Name),[string]$definition.Name,[StringComparison]::OrdinalIgnoreCase)){[pscustomobject]@{Process=[pscustomobject]@{ProcessName=[IO.Path]::GetFileNameWithoutExtension([string]$candidate.Name);Id=$candidate.ProcessId};Description='Fixture';FileName=$candidate.ExecutablePath;Arguments='';Username=''}}}};return};if($script:explicitRunning -and @($ProcessObjects | Where-Object {$_.Name -eq $script:explicitName}).Count){[pscustomobject]@{Process=[pscustomobject]@{ProcessName=$script:explicitName};Description='Fixture';FileName='explicitfixture.exe';Arguments='';Username=''}}}
function Get-ADTLoggedOnUser {$script:users}
function Get-ADTEnvironmentTable {@{RunAsActiveUser=$script:environmentUser}}
function Get-ADTSession {$script:session}
function Add-ADTModuleCallback {param($Hookpoint,$Callback) $script:callback=$Callback}
function Write-ADTLogEntry {param($Message,$Severity) $script:messages+=@($Message)}
function Test-ADTCallerIsAdmin {$true}
function Test-ADTUserIsBusy {$script:busy}
function Get-ADTDeferHistory {$script:history}
function Get-FactoryRunningBusy {param($MarkerId,$Action) if($script:busyState -and $script:busyState.count -ge 1 -and $script:busyState.count -le 3){$script:busyState}}
function Set-FactoryRunningBusy {param($MarkerId,$Action,$Value) $script:busyState=$Value}
function Get-FactoryRunningWindow {param($MarkerId,$Action) $script:window}
function Set-FactoryRunningWindow {param($MarkerId,$Action,$Value) $script:window=$Value}
function Get-FactoryRunningUnavailableSince {param($MarkerId,$Action) $script:unavailableSince}
function Set-FactoryRunningUnavailableSince {param($MarkerId,$Action,$Value) $script:unavailableSince=$Value}
function Get-ADTConfig {$script:config}
function Get-ADTStringTable {@{CloseAppsPrompt=@{CustomMessage=''}}}
function Block-ADTAppExecution {param([Parameter(Mandatory=$true)][ValidateNotNullOrEmpty()][PSADT.ProcessManagement.ProcessDefinition[]]$Processes) $script:blocked+=@($Processes)}
function Close-ADTSession {param([int]$ExitCode) $script:code=$ExitCode;& $script:callback;throw ('FIXTURE_EXIT_'+$ExitCode)}
function Show-ADTInstallationWelcome {
    param([PSADT.ProcessManagement.ProcessDefinition[]]$CloseProcesses,[switch]$BlockExecution,[switch]$Silent,[switch]$AllowDeferCloseProcesses,[uint32]$DeferTimes,[datetime]$DeferDeadline,[uint32]$CloseProcessesCountdown,[uint32]$ForceCloseProcessesCountdown,[switch]$HideCloseButton,[timespan]$DeferRunInterval)
    $script:welcome+=$PSBoundParameters
    if($script:result -eq 'clear'){$script:candidates=@();$script:explicitRunning=$false}
    if($script:result -eq 'keepUnsafe'){$script:candidates=@($script:candidates | Where-Object {$_.ExecutablePath -eq $script:unsafePath});$script:liveOverride=$null}
    if($script:lateExplicit){$script:explicitRunning=$true}
}
function Reset {
    $script:code=0;$script:messages=@();$script:welcome=@();$script:explicitRunning=$false;$script:silent=$false;$script:result='remaining';$script:busy=$false;$script:history=$null;$script:record=$null;$script:discoveryError=$false;$script:recheckError=$false
    $script:snapshots=0;$script:appear=$false;$script:lateExplicit=$false;$script:disappear=$false;$script:blocked=@();$script:explicitName='explicitfixture';$script:liveOverride=$null;$script:psadtByName=$false;$script:lastCandidates=@();$script:registrationError=$false;$script:registrationErrorOnRecheck=$false;$script:unsafeOnRecheck=$false;$script:noIdentity=$false;$script:servicePath=$null;$script:servicePid=0;$script:serviceCalls=0;$script:serviceFailOnRecheck=$false;$script:unsafePath=$null;$script:throwPathOnRecheck=$null
    $script:window=$null;$script:busyState=$null;$script:unavailableSince=$null;$script:now=[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()
    $script:users=@([pscustomobject]@{IsActiveUserSession=$true;SessionId=55;SID='S-1-5-21-111-222-333-1001'})
    $script:environmentUser=$script:users[0]
    $script:config=@{UI=@{DeferExitCode=1602;DefaultExitCode=60012;DefaultTimeout=3300}}
    $script:session=[pscustomobject]@{};$script:session | Add-Member ScriptMethod GetExitCode {$script:code};$script:session | Add-Member ScriptMethod IsSilent {$script:silent};$script:session | Add-Member ScriptMethod IsNonInteractive {$false}
    $script:candidates=@([pscustomobject]@{Name=$product.binaryFileName;ExecutablePath=(Join-Path $folder $product.binaryFileName);ProcessId=87654;ParentProcessId=0;SessionId=55;OwnerSid='S-1-5-21-111-222-333-1001'})
    $script:policy=[pscustomobject]@{enabled=$true;processes=@(@{name='explicitfixture'});discoverFromInstallLocation=$true;discovery=@{markerId='928f65ec-9011-5db8-b0af-b8537fafddbd';identities=@(@{name=$product.name;publisher=$product.publisher});profiles=@($product);detectionRoot=''}}
    $script:rule=[pscustomobject]@{behavior='prompt';noUserBehavior='skip';deferTimes=3;deferDeadline='';timeoutSeconds=600;timeoutAction='retry';blockRelaunch=$false;message=''}
    $script:policy | Add-Member update $script:rule
}
function Run {
    $script:installerInvoked=$false
    try{Invoke-FactoryRunningAppPolicy $script:policy update;$script:installerInvoked=$true}catch{if($_.Exception.Message -notmatch '^FIXTURE_EXIT_1602$'){throw}}
}
function Last-Outcome {($script:messages | Where-Object {$_ -like 'FACTORY_OUTCOME *'} | Select-Object -Last 1).Substring(16) | ConvertFrom-Json}
if($DefinitionsOnly){return}
Set-StrictMode -Version 1
if($PackageScope){
    $identity=@{name='Fixture.Application';publisherId='8wekyb3d8bbwe';context='system'}
    $packageFolder=$identity.name+'_2.3.4.5_arm64_~_'+$identity.publisherId
    $packageImage=Join-Path $env:ProgramFiles ('WindowsApps\'+$packageFolder+'\bin\'+$product.binaryFileName)
    $imageName=[IO.Path]::GetFileNameWithoutExtension($product.binaryFileName)
    $script:foreignImage=$null
    function Test-FactoryRunningSafePath([string]$Path){if($script:throwPathOnRecheck -and $Path -eq $script:throwPathOnRecheck -and $script:snapshots -ge 2){throw 'Discovery budget exceeded'};-not (($script:unsafeOnRecheck -and $script:snapshots -ge 2) -or ($script:unsafePath -and $Path -eq $script:unsafePath))}
    function Get-FactoryRunningVersionInfo {param($Path,$Milliseconds)
        if(-not $script:noIdentity -and $Path -ne $script:foreignImage){@{ProductName=$product.binaryProductNames[0];CompanyName=$product.binaryCompanyName}}
    }
    function Candidate([string]$Path,[int]$Id,[int]$Parent=0){
        [pscustomobject]@{Name=[IO.Path]::GetFileName($Path);ExecutablePath=$Path;ProcessId=$Id;ParentProcessId=$Parent;SessionId=55;OwnerSid=$script:users[0].SID}
    }
    function Discover-Msix {
        Reset
        $script:policy.processes=@()
        $script:policy.discovery.msix=$identity
        $script:policy.discovery.detectionRoot=$folder
        $script:record=@{roots=@($folder)}
    }
    function Assert-Shared([string]$Message){
        $outcome=Last-Outcome
        Assert (-not $script:installerInvoked -and $script:welcome.Count -eq 0 -and $script:code -eq 1602 -and $outcome.status -eq 'waiting' -and $outcome.reason -eq 'conflict-name-shared') $Message
        Assert (-not $script:unavailableSince -and -not @($script:messages | Where-Object {$_ -match '"status":"(prompting|closing)"'}).Count) 'Shared name created an unavailable episode or logged a Welcome call'
    }

    Discover-Msix;Run
    Assert ($script:installerInvoked -and $script:welcome.Count -eq 0 -and (Last-Outcome).reason -eq 'no-conflict') 'MSIX matched a foreign same-named executable'
    Discover-Msix;$script:candidates=@(Candidate $packageImage 87658);Run
    Assert ($script:welcome.Count -eq 1 -and $script:welcome[0].CloseProcesses.Count -eq 1 -and $script:welcome[0].CloseProcesses[0].Name -ceq $imageName -and -not $script:welcome[0].Silent) 'MSIX own executable did not use the normal name-based prompt'
    Discover-Msix;$script:candidates=@(Candidate $packageImage.ToUpperInvariant() 87658)
    $thread=[Threading.Thread]::CurrentThread;$culture=$thread.CurrentCulture
    try{$thread.CurrentCulture=[Globalization.CultureInfo]::GetCultureInfo('tr-TR');Run}finally{$thread.CurrentCulture=$culture}
    Assert ($script:welcome.Count -eq 1) 'MSIX folder matching depended on the Windows culture'
    foreach($invalid in @($packageImage.Replace('_2.3.4.5_','_65536.3.4.5_'),$packageImage.Replace($identity.publisherId,'0000000000000'),$packageImage.Replace('\bin\','\..\OtherPackage\'))){
        Discover-Msix;$script:candidates=@(Candidate $invalid 87658);Run
        Assert ($script:installerInvoked -and $script:welcome.Count -eq 0) 'MSIX discovery accepted an invalid package path'
    }
    $packageUpdater=Join-Path ([IO.Path]::GetDirectoryName($packageImage)) 'Updater.UI.exe'
    Discover-Msix;$script:candidates=@(Candidate $packageUpdater 87667);Run
    Assert (-not $script:installerInvoked -and $script:welcome.Count -eq 1 -and $script:welcome[0].CloseProcesses[0].Name -ceq 'Updater.UI') 'MSIX ignored an updater-named process in its own package folder'
    Discover-Msix;$script:candidates=@(Candidate $packageUpdater 87667);$script:rule.behavior='skip';Run
    Assert (-not $script:installerInvoked -and $script:code -eq 1602) 'MSIX skip proceeded while an updater-named package process ran'
    Discover-Msix;$script:candidates=@(Candidate ('Z:\WindowsApps\'+$packageFolder+'\bin\'+$product.binaryFileName) 87658);Run
    Assert ($script:welcome.Count -eq 1) 'MSIX discovery missed its package on another package volume'
    Discover-Msix;$script:candidates=@(Candidate ('Z:\Copies\WindowsApps\'+$packageFolder+'\bin\'+$product.binaryFileName) 87658);Run
    Assert ($script:installerInvoked -and $script:welcome.Count -eq 0) 'MSIX discovery accepted a WindowsApps folder outside a volume root'
    foreach($behavior in @('prompt','close')){
        Discover-Msix;$script:candidates+=@(Candidate $packageImage 87658);$script:rule.behavior=$behavior;Run
        Assert-Shared ('MSIX and foreign copies reached Welcome for '+$behavior)
    }

    Reset;$script:policy.processes=@()
    $script:candidates=@(Candidate ('Z:\WindowsApps\'+$packageFolder+'\bin\'+$product.binaryFileName) 87658);Run
    # Native discovery keeps 0.53.1's identity matching in package stores, so an EXE that provisions an MSIX app
    # (a bootstrapper) still finds its own running payload.
    Assert ($script:welcome.Count -eq 1) 'Native discovery missed its identity-matched process in a package store'
    Reset;$script:policy.processes=@()
    $script:foreignImage=Join-Path $Output ('foreign\'+$product.binaryFileName)
    $script:candidates+=@(Candidate $script:foreignImage 87658);Run
    Assert-Shared 'Native discovery handed a shared name to Welcome'
    # Native: the same image runs as a user process and as a service; the recheck's service query fails.
    # Without that list the service cannot be told apart, so the name is not handed to the toolkit.
    Reset;$script:policy.processes=@();$script:rule.behavior='close';$script:psadtByName=$true
    $script:servicePath=$script:candidates[0].ExecutablePath;$script:servicePid=87681;$script:serviceFailOnRecheck=$true
    $script:candidates+=@(Candidate $script:servicePath 87681);$script:candidates[1].SessionId=0;Run
    Assert-Shared 'A failed recheck service query let a native service name reach Welcome'
    # Wildcard names: PSADT's name-based Stop-Process is reachable only through Close or a countdown,
    # and is a risk only when PowerShell's own matcher selects an out-of-scope process.
    foreach($case in @(@{behavior='close';timeout='retry';shared=$false},@{behavior='prompt';timeout='retry';shared=$false},@{behavior='prompt';timeout='close';shared=$true})){
        Reset;$script:policy.processes=@();$script:rule.behavior=$case.behavior;$script:rule.timeoutAction=$case.timeout
        $script:record=@{roots=@($folder)};$script:foreignImage=Join-Path $Output 'foreign\appc.exe'
        $script:candidates=@((Candidate (Join-Path $folder 'app[copy].exe') 87658),(Candidate $script:foreignImage 87670));Run
        if($case.shared){Assert-Shared 'A wildcard name reached a countdown that closes an unrelated match'}
        else{Assert ($script:welcome.Count -eq 1) ('A wildcard name was refused where only exact closing is reachable: '+$case.behavior+'/'+$case.timeout)}
    }
    foreach($image in @('app[copy].exe','app].exe')){
        Reset;$script:policy.processes=@();$script:rule.timeoutAction='close';$script:record=@{roots=@($folder)}
        $script:candidates=@(Candidate (Join-Path $folder $image) 87658);Run
        Assert ($script:welcome.Count -eq 1) ('A bracketed name without an unrelated match was refused: '+$image)
    }
    # An unmatched [ is not a valid pattern: Stop-Process -Name then selects nothing, so it is no risk
    # and must not abort the policy, with an unrelated process present to force the evaluation.
    foreach($case in @(@{behavior='close';timeout='retry'},@{behavior='prompt';timeout='close'})){
        Reset;$script:policy.processes=@();$script:rule.behavior=$case.behavior;$script:rule.timeoutAction=$case.timeout;$script:record=@{roots=@($folder)}
        $script:foreignImage=Join-Path $Output 'foreign\other.exe'
        $script:candidates=@((Candidate (Join-Path $folder 'app[.exe') 87658),(Candidate $script:foreignImage 87671));Run
        Assert ($script:welcome.Count -eq 1) ('An unmatched bracket aborted or refused closing: '+$case.behavior+'/'+$case.timeout)
    }

    Discover-Msix;$script:candidates+=@(Candidate $packageImage 87658)
    $script:policy.processes=@(@{name=$imageName});$script:explicitRunning=$true;$script:explicitName=$imageName;Run
    Assert ($script:welcome.Count -eq 1 -and $script:welcome[0].CloseProcesses[0].Name -ceq $imageName) 'An operator-authored name was subject to discovery scope'
    # The package's own image running inside the deployment tree stays in scope by path.
    Discover-Msix;$script:candidates=@((Candidate $packageImage 87658),(Candidate $packageImage 87659 $PID));$script:rule.behavior='close';Run
    Assert ($script:welcome.Count -eq 1 -and $script:welcome[0].Silent) 'A deployment-tree instance of the package image blocked silent Welcome'
    # A foreign same-named copy inside the deployment's own process tree is not exempt.
    Discover-Msix;$script:foreignImage=Join-Path $Output ('foreign\'+$product.binaryFileName)
    $script:candidates=@((Candidate $packageImage 87658),(Candidate $script:foreignImage 87659 $PID));$script:rule.behavior='close';Run
    Assert-Shared 'A foreign copy in the deployment tree reached silent Welcome'
    # A recycled PID running a foreign image is not the package process.
    Discover-Msix;$script:candidates=@(Candidate $packageImage 87658);$script:liveOverride=@(Candidate $script:foreignImage 87658);Run
    Assert ($script:welcome.Count -eq 0 -and $script:installerInvoked) 'A recycled PID with a foreign image reached Welcome'
    # A second instance of the package's own image is in scope.
    Discover-Msix;$script:candidates=@(Candidate $packageImage 87658);$script:liveOverride=@((Candidate $packageImage 87658),(Candidate $packageImage 87660));Run
    Assert ($script:welcome.Count -eq 1) 'A second instance of the package image blocked Welcome'
    # The guard compares names ordinally, without wildcard or culture rules.
    Discover-Msix;$script:candidates=@(Candidate $packageImage 87658);$script:liveOverride=@((Candidate $packageImage 87658),(Candidate ($script:foreignImage.Replace($product.binaryFileName,$product.binaryFileName.ToUpperInvariant())) 87661))
    $thread=[Threading.Thread]::CurrentThread;$culture=$thread.CurrentCulture
    try{$thread.CurrentCulture=[Globalization.CultureInfo]::GetCultureInfo('tr-TR');Run}finally{$thread.CurrentCulture=$culture}
    Assert-Shared 'A differently cased foreign copy escaped the guard under tr-TR'
    # An unreadable live process list counts as shared.
    Discover-Msix;$script:candidates=@(Candidate $packageImage 87658);$script:liveOverride=@(1..4097 | ForEach-Object {Candidate $packageImage (90000+$_)});Run
    $outcome=Last-Outcome;Assert (-not $script:installerInvoked -and $script:welcome.Count -eq 0 -and $script:code -eq 1602) ('A truncated live process list reached Welcome: '+$outcome.reason)
    # Under tr-TR, Stop-Process -Name matches a dotted capital I; only reachable names are refused.
    $turkishImage=Join-Path $env:ProgramFiles ('WindowsApps\'+$packageFolder+'\bin\file.exe')
    $turkishForeign=Join-Path $Output ('foreign\f'+[char]0x130+'le.exe')
    foreach($case in @(@{timeout='close';shared=$true},@{timeout='retry';shared=$false})){
        Discover-Msix;$script:candidates=@((Candidate $turkishImage 87658),(Candidate $turkishForeign 87662));$script:rule.timeoutAction=$case.timeout
        $thread=[Threading.Thread]::CurrentThread;$culture=$thread.CurrentCulture
        try{$thread.CurrentCulture=[Globalization.CultureInfo]::GetCultureInfo('tr-TR');Run}finally{$thread.CurrentCulture=$culture}
        if($case.shared){Assert-Shared 'A culture-equivalent foreign name reached a name-based close'}
        else{Assert ($script:welcome.Count -eq 1) 'A culture-equivalent name blocked a prompt without name-based close'}
    }
    # The package process exited and a foreign copy keeps the merged name: wait, never close it or read it as gone.
    Discover-Msix;$script:psadtByName=$true;$script:foreignImage=Join-Path $Output ('foreign\'+$product.binaryFileName)
    $script:candidates=@((Candidate $packageImage 87658),(Candidate $script:foreignImage 87663));$script:liveOverride=@(Candidate $script:foreignImage 87663);Run
    Assert-Shared 'A foreign copy carrying the merged name reached Welcome after the package process exited'
    # Prompt-close keeps deferrals usable: the deferred countdown is withheld instead of the prompt.
    Reset;$script:policy.processes=@();$script:record=@{roots=@($folder)};$script:rule.timeoutAction='close'
    $script:policy | Add-Member closeAfterDeferrals $true -Force
    $script:foreignImage=Join-Path $Output 'foreign\appc.exe'
    $script:candidates=@((Candidate (Join-Path $folder 'app[copy].exe') 87658),(Candidate $script:foreignImage 87670));Run
    Assert ($script:welcome.Count -eq 1 -and -not $script:welcome[0].ContainsKey('CloseProcessesCountdown') -and $script:welcome[0].HideCloseButton) 'A wildcard name kept the deferred countdown or lost its prompt'
    $script:policy.PSObject.Properties.Remove('closeAfterDeferrals')
    # A registration failure after a complete process list keeps that list for the guard.
    Reset;$script:policy.processes=@();$script:rule.behavior='close';$script:registrationError=$true;Run
    Assert ($script:welcome.Count -eq 1 -and $script:welcome[0].Silent) 'A registration failure discarded a complete process list'
    # The same holds when the first match came from the install root and the recheck's registration read fails.
    Reset;$script:policy.processes=@();$script:rule.behavior='close';$script:psadtByName=$true;$script:record=@{roots=@($folder)}
    $script:foreignImage=Join-Path $folder $product.binaryFileName;$script:registrationErrorOnRecheck=$true;Run
    Assert ($script:welcome.Count -eq 1 -and $script:welcome[0].Silent) 'A recheck registration failure discarded a complete process list'
    # A same-named process whose image path cannot be read is never clearance.
    Reset;$script:policy.processes=@();$script:rule.behavior='close';$script:psadtByName=$true;$script:foreignImage=$null
    $script:liveOverride=@([pscustomobject]@{Name=$product.binaryFileName;ExecutablePath=$null;ProcessId=87654;ParentProcessId=0;SessionId=55;OwnerSid=$script:users[0].SID});Run
    Assert ($script:welcome.Count -eq 0 -and -not $script:installerInvoked) 'A known process with an unreadable path was treated as gone (native)'
    Discover-Msix;$script:rule.behavior='close';$script:psadtByName=$true;$script:candidates=@(Candidate $packageImage 87658)
    $script:liveOverride=@([pscustomobject]@{Name=$product.binaryFileName;ExecutablePath=$null;ProcessId=87658;ParentProcessId=0;SessionId=55;OwnerSid=$script:users[0].SID});Run
    Assert ($script:welcome.Count -eq 0 -and -not $script:installerInvoked) 'A known process with an unreadable path was treated as gone (MSIX)'
    # A foreign copy in another session keeps the merged name after the MSIX process exits: the deployment waits.
    Discover-Msix;$script:psadtByName=$true;$script:foreignImage=Join-Path $Output ('foreign\'+$product.binaryFileName)
    $other=Candidate $script:foreignImage 87664;$other.SessionId=7;$other.OwnerSid='S-1-5-21-111-222-333-2002'
    $script:candidates=@((Candidate $packageImage 87658),$other);$script:liveOverride=@($other);Run
    Assert (-not $script:installerInvoked -and $script:welcome.Count -eq 0) 'A foreign copy in another session reached Welcome after the MSIX process exited'
    # Two package spellings under tr-TR: each actual spelling is checked against Stop-Process -Name.
    $upper=Join-Path $env:ProgramFiles ('WindowsApps\'+$packageFolder+'\bin\FILE.exe');$lower=Join-Path $env:ProgramFiles ('WindowsApps\'+$packageFolder+'\tools\file.exe')
    Discover-Msix;$script:rule.timeoutAction='close';$script:candidates=@((Candidate $upper 87658),(Candidate $lower 87665),(Candidate $turkishForeign 87666))
    $thread=[Threading.Thread]::CurrentThread;$culture=$thread.CurrentCulture
    try{$thread.CurrentCulture=[Globalization.CultureInfo]::GetCultureInfo('tr-TR');Run}finally{$thread.CurrentCulture=$culture}
    Assert-Shared 'A second package spelling let a culture-equivalent foreign name reach a countdown'
    # MSIX: the same process still runs but the recheck's path check fails; the merged name still finds it, as in 0.53.1.
    Discover-Msix;$script:rule.behavior='close';$script:psadtByName=$true;$script:candidates=@(Candidate $packageImage 87658);$script:unsafeOnRecheck=$true;Run
    Assert ($script:welcome.Count -eq 1 -and $script:welcome[0].Silent) 'An MSIX process skipped by the recheck was not closed by its merged name'
    # MSIX: an unrelated program reusing the exited process's ID with an unreadable path does not hold the deployment.
    Discover-Msix;$script:rule.behavior='close';$script:candidates=@(Candidate $packageImage 87658)
    $script:liveOverride=@([pscustomobject]@{Name='unrelated.exe';ExecutablePath=$null;ProcessId=87658;ParentProcessId=0;SessionId=55;OwnerSid=$script:users[0].SID});Run
    Assert ($script:installerInvoked -and $script:welcome.Count -eq 0) 'A reused process ID with another name held an MSIX deployment'
    # Native: a relaunch from another version folder while the recheck's registration read fails is not gone.
    Reset;$script:policy.processes=@();$script:rule.behavior='close';$script:psadtByName=$true;$script:noIdentity=$true;$script:foreignImage=$null
    $script:record=@{roots=@($folder)};$script:candidates=@(Candidate (Join-Path $folder ('v1\'+$product.binaryFileName)) 87672)
    $script:liveOverride=@(Candidate (Join-Path $folder ('v2\'+$product.binaryFileName)) 87673);$script:registrationErrorOnRecheck=$true;Run
    Assert (-not $script:installerInvoked) ('A relaunched application was treated as gone after a partial recheck: '+(Last-Outcome).reason)
    # MSIX: a relaunch from the same image whose path check fails is still found by its merged name.
    Discover-Msix;$script:rule.behavior='close';$script:psadtByName=$true;$script:candidates=@(Candidate $packageImage 87658);$script:unsafeOnRecheck=$true;$script:liveOverride=@(Candidate $packageImage 87674);Run
    Assert ($script:welcome.Count -eq 1 -and $script:welcome[0].Silent) 'An MSIX relaunch with a failed path check was not closed by its merged name'
    # Native: a relaunch from another version folder whose path check fails is not gone.
    Reset;$script:policy.processes=@();$script:rule.behavior='close';$script:psadtByName=$true;$script:noIdentity=$true;$script:foreignImage=$null
    $script:record=@{roots=@($folder)};$script:candidates=@(Candidate (Join-Path $folder ('v1\'+$product.binaryFileName)) 87675)
    $script:liveOverride=@(Candidate (Join-Path $folder ('v2\'+$product.binaryFileName)) 87676);$script:unsafeOnRecheck=$true;Run
    Assert (-not $script:installerInvoked) ('A relaunch skipped by a failed path check was treated as gone: '+(Last-Outcome).reason)
    # A shared-name wait neither starts, refreshes nor ends an existing unavailability episode.
    Discover-Msix;$script:rule.behavior='close';$script:psadtByName=$true;$script:candidates=@(Candidate $packageImage 87658);$seeded=$script:now.AddHours(-23);$script:unavailableSince=$seeded
    $script:liveOverride=@([pscustomobject]@{Name=$product.binaryFileName;ExecutablePath=$null;ProcessId=87658;ParentProcessId=0;SessionId=55;OwnerSid=$script:users[0].SID});Run
    Assert (-not $script:installerInvoked -and $script:unavailableSince -eq $seeded) 'A shared-name wait reset the unavailability episode'
    # A process the recheck positively identifies as a service is never handed over; services alone let the run proceed.
    Discover-Msix;$script:rule.behavior='close';$script:psadtByName=$true;$script:servicePath=$packageImage;$script:servicePid=87677;$script:candidates=@(Candidate $packageImage 87677);$script:candidates[0].SessionId=0;Run
    Assert ($script:installerInvoked -and $script:welcome.Count -eq 0) ('An MSIX service in session 0 reached Welcome: '+(Last-Outcome).reason)
    # An in-package image whose path check fails is still found through its merged name: the run does not install over it.
    Discover-Msix;$script:candidates=@(Candidate $packageImage 87658);$seeded=$script:now.AddHours(-23);$script:unavailableSince=$seeded;$script:unsafeOnRecheck=$true;$script:psadtByName=$true;Run
    Assert (-not $script:installerInvoked) 'An in-package image with a failed path check was treated as gone'
    # Services: a partial recheck keeps its confirmed services, and service-only names are not conflicts.
    Reset;$script:policy.processes=@();$script:rule.behavior='close';$script:psadtByName=$true;$script:foreignImage=$null
    $script:servicePath=Join-Path $folder $product.binaryFileName;$script:servicePid=87654;$script:registrationErrorOnRecheck=$true;Run
    Assert (-not $script:installerInvoked -and $script:welcome.Count -eq 0 -and (Last-Outcome).reason -eq 'conflict-name-shared') ('A confirmed service reached Welcome after a partial recheck: '+(Last-Outcome).reason)
    # A failed second service query does not make a service confirmed by the first scan closable: without
    # the service list the recheck is not complete, so nothing is handed over. A per-user service runs in
    # the user's session, so session 0 alone does not cover it.
    $agent=Join-Path $env:ProgramFiles ('WindowsApps\'+$packageFolder+'\svc\AgentSvc.exe')
    foreach($agentSession in @(0,55)){
        Discover-Msix;$script:rule.behavior='close';$script:psadtByName=$true;$script:servicePath=$agent;$script:servicePid=87680;$script:serviceFailOnRecheck=$true
        $script:candidates=@((Candidate $packageImage 87658),(Candidate $agent 87680));$script:candidates[1].SessionId=$agentSession;Run
        Assert-Shared ('A service confirmed by the first scan reached Welcome after a failed service recheck, session '+$agentSession)
    }
    # A confirmed service alone lets the prompt modes proceed too, before any session check.
    foreach($timeout in @('retry','close')){
        Discover-Msix;$script:rule.timeoutAction=$timeout;$script:psadtByName=$true;$script:servicePath=$packageImage;$script:servicePid=87677;$script:candidates=@(Candidate $packageImage 87677)
        $script:candidates[0].SessionId=0;$script:candidates[0].OwnerSid='S-1-5-18';Run
        Assert ($script:installerInvoked -and $script:welcome.Count -eq 0) ('A confirmed service blocked a prompt mode: '+$timeout+' '+(Last-Outcome).reason)
    }
    # An in-package program whose path check fails is still the package's own program: no install over it.
    $helper=Join-Path $env:ProgramFiles ('WindowsApps\'+$packageFolder+'\bin\Helper.exe')
    Discover-Msix;$script:unsafePath=$helper;$seeded=$script:now.AddHours(-23);$script:unavailableSince=$seeded
    $script:candidates=@((Candidate $packageImage 87658),(Candidate $helper 87681));$script:liveOverride=@(Candidate $helper 87681);Run
    Assert (-not $script:installerInvoked) ('An in-package program with a failed path check was treated as gone: '+(Last-Outcome).reason)
    # After Welcome, an in-package program that is still running keeps the run waiting, even with a failed path check.
    Discover-Msix;$script:rule.behavior='close';$script:unsafePath=$helper;$script:result='keepUnsafe'
    $script:candidates=@((Candidate $packageImage 87658),(Candidate $helper 87681));Run
    Assert (-not $script:installerInvoked -and $script:welcome.Count -eq 1) ('An in-package program left running after Welcome was treated as gone: '+(Last-Outcome).reason)
    # A recheck that stops mid-loop is not a complete process list: the guard waits instead of judging it.
    $late=Join-Path $folder 'bin\Late.exe'
    Reset;$script:policy.processes=@();$script:rule.behavior='close';$script:psadtByName=$true;$script:foreignImage=$null
    $script:record=@{roots=@($folder)};$script:throwPathOnRecheck=$late
    $script:candidates=@((Candidate (Join-Path $folder $product.binaryFileName) 87658),(Candidate $late 87682));Run
    Assert (-not $script:installerInvoked -and $script:welcome.Count -eq 0) ('A recheck that stopped mid-loop was judged complete: '+(Last-Outcome).reason)    # An explicit name together with a service-only discovered name never proceeds past the running explicit process.
    Reset;$script:policy.processes=@(@{name='explicitfixture'});$script:explicitRunning=$true;$script:rule.behavior='close';$script:psadtByName=$true;$script:foreignImage=$null
    $script:servicePath=Join-Path $folder $product.binaryFileName;$script:servicePid=87654;Run
    Assert (-not $script:installerInvoked -or $script:welcome.Count -ge 1) ('A service-only name let the run skip a running explicit process: '+(Last-Outcome).reason)    # A WindowsApps folder inside an ordinary installation is not a package store.
    Reset;$script:policy.processes=@();$script:record=@{roots=@($folder)}
    $script:candidates=@(Candidate (Join-Path $folder ('Resources\WindowsApps\'+$packageFolder+'\'+$product.binaryFileName)) 87658);Run
    Assert ($script:welcome.Count -eq 1) 'Native discovery skipped its own Resources\WindowsApps subtree'

    @{valid=$true} | ConvertTo-Json -Compress
    exit 0
}
Reset;$script:policy.processes=@();$script:candidates=@();$script:rule.blockRelaunch=$true;Run
Assert ($script:installerInvoked -and $script:blocked.Count -eq 0) 'Discovery-only no-conflict relaunch block called native API empty'
Reset;$script:candidates=@();$script:rule.blockRelaunch=$true;Run
Assert ($script:installerInvoked -and @($script:blocked | Where-Object {$_.Name -eq 'explicitfixture'}).Count -eq 1) 'Configured inactive name lost no-conflict relaunch block'
Reset;$script:disappear=$true;$script:rule.blockRelaunch=$true;Run
Assert ($script:installerInvoked -and $script:welcome.Count -eq 0 -and @($script:blocked | Where-Object {$_.Name -eq 'explicitfixture'}).Count -eq 1) 'Refreshed no-conflict path lost relaunch block'
Reset;$script:result='clear';$script:rule.blockRelaunch=$true;Run
Assert ($script:installerInvoked -and @($script:blocked | Where-Object {$_.Name -eq 'explicitfixture'}).Count -eq 1) 'Inactive explicit name lost relaunch block after welcome'
Reset;$script:policy.processes=@();$script:result='clear';Run
Assert ($script:installerInvoked -and $script:welcome.Count -eq 1) 'Discovery-only policy failed native empty-list binding'
Reset;$script:result='clear';$script:lateExplicit=$true;Run
Assert (-not $script:installerInvoked -and $script:code -eq 1602) 'Explicit-only process starting during welcome escaped recheck'
Reset
for($i=0;$i -lt 4095;$i++){$script:candidates+=([pscustomobject]@{Name='unrelatedfixture.exe';ExecutablePath=$null;ProcessId=(90000+$i);ParentProcessId=0;SessionId=55})}
$script:candidates+=([pscustomobject]@{Name=$product.binaryFileName;ExecutablePath=(Join-Path $folder $product.binaryFileName);ProcessId=99999;ParentProcessId=0;SessionId=0;OwnerSid='S-1-5-18'})
Run
Assert ($script:welcome.Count -eq 0 -and -not $script:installerInvoked -and $script:code -eq 1602) 'Truncated snapshot authorized closure'
Reset;$script:rule.behavior='skip';Run;Assert (-not $script:installerInvoked -and $script:code -eq 1602) 'Discovered skip conflict reached installer'
foreach($behavior in @('prompt','close')){Reset;$script:rule.behavior=$behavior;Run;Assert (-not $script:installerInvoked -and $script:code -eq 1602) ('Remaining '+$behavior+' conflict reached installer')}
Reset;$script:result='clear';$script:explicitRunning=$true;$script:policy.processes+=@(@{name='inactivefixture'});Run;Assert $script:installerInvoked 'Cleared conflict did not proceed'
Assert (@($script:welcome[0].CloseProcesses | Where-Object {$_.Name -eq 'explicitfixture'}).Count -eq 1) 'Explicit-list union lost'
Assert (@($script:welcome[0].CloseProcesses | Where-Object {$_.Name -eq ([IO.Path]::GetFileNameWithoutExtension($product.binaryFileName))}).Count -eq 1) 'Discovered names not merged into welcome'
$expected=@('explicitfixture',[IO.Path]::GetFileNameWithoutExtension($product.binaryFileName) | Sort-Object)
$actual=@($script:welcome[0].CloseProcesses | ForEach-Object {$_.Name} | Sort-Object)
Assert ($actual.Count -eq 2 -and ($actual -join '|') -ceq ($expected -join '|')) 'VERIFY_WELCOME_NAMES_NOT_EXACT'
Reset;$script:rule.behavior='proceed';Run;Assert $script:installerInvoked 'Explicit proceed exception lost';Assert (($script:messages -join '') -match 'policy-proceed-with-conflict') 'Risky proceed outcome missing'
Reset;$script:silent=$true;$script:rule.noUserBehavior='proceed';Run;Assert $script:installerInvoked 'Unattended proceed exception lost';Assert (($script:messages -join '') -match 'policy-proceed-with-conflict') 'Unattended risky proceed outcome missing'
Reset;$script:silent=$true;Run;Assert (-not $script:installerInvoked -and $script:code -eq 1602 -and $script:welcome.Count -eq 0) 'No-user conflict attempted install or prompt'
Reset;$script:candidates=@();Run;Assert $script:installerInvoked 'No conflict did not proceed'
Reset;$script:candidates=@();$script:explicitRunning=$true;$script:rule.behavior='skip';Run;Assert (-not $script:installerInvoked) 'Explicit conflict ignored with discovery enabled'
Reset;$script:discoveryError=$true;Run;Assert $script:installerInvoked 'Discovery errors became conflicts'
Assert ((Last-Outcome).reason -eq 'discovery-unavailable-not-installed' -and (Last-Outcome).snapshot -eq 'unavailable') 'Unavailable discovery without installation evidence reported as no conflict'
Reset;$script:discoveryError=$true;$script:record=[pscustomobject]@{roots=@($folder)};Run
Assert (-not $script:installerInvoked -and $script:code -eq 1602 -and $script:welcome.Count -eq 0 -and (Last-Outcome).reason -eq 'discovery-unavailable') 'Unavailable discovery of an installed application reached the installer'
Reset;$script:recheckError=$true;Run
Assert (-not $script:installerInvoked -and $script:code -eq 1602 -and $script:welcome.Count -eq 0 -and (Last-Outcome).reason -eq 'conflict-recheck-unavailable' -and (Last-Outcome).discoveredExecutables -contains $product.binaryFileName) 'Failed re-snapshot after an observed conflict lost its reason or names'
Reset;$script:candidates+=([pscustomobject]@{Name=$product.binaryFileName;ExecutablePath=(Join-Path $folder $product.binaryFileName);ProcessId=87658;ParentProcessId=0;SessionId=0;OwnerSid='S-1-5-18'});Run
Assert (-not $script:installerInvoked -and $script:code -eq 1602 -and $script:welcome.Count -eq 0) 'Shared name outside user session reached welcome';Assert (($script:messages -join '') -match 'conflict-outside-user-session') 'Outside-session reason missing'
Reset;$script:candidates[0].OwnerSid=$null;Run;Assert ($script:welcome.Count -eq 0 -and -not $script:installerInvoked) 'Unknown owner authorized closure'
Reset;$script:candidates[0].SessionId=99;Run;Assert ($script:welcome.Count -eq 0 -and -not $script:installerInvoked) 'Same owner in another session authorized closure'
foreach($close in @('behavior','timeoutAction')){Reset;$script:candidates[0].OwnerSid='S-1-5-18';$script:rule.$close='close';Run;Assert ($script:welcome.Count -eq 1 -and $script:welcome[0].CloseProcesses.Count -gt 0) 'Explicit closure lost conflict names';Assert (($script:messages -join '') -match 'explicit-close') 'Explicit close reason missing'}
Reset;$script:appear=$true;Run;Assert ($script:snapshots -ge 2 -and $script:welcome.Count -eq 0 -and -not $script:installerInvoked) 'Re-snapshot failed to catch newly shared name'
Reset;$script:rule.behavior='proceed';Run
$outcome=($script:messages | Where-Object {$_ -like 'FACTORY_OUTCOME *'} | Select-Object -Last 1).Substring(16) | ConvertFrom-Json
Assert ($outcome.rootsExamined -gt 0 -and $outcome.discoveredExecutables -contains $product.binaryFileName) 'Secret-free discovery summary missing'
Assert ($outcome.signal -match 'identity' -and $outcome.windowState -eq 'not-evaluated' -and $outcome.intervalState -eq 'not-evaluated') 'Outcome states missing'
Assert ($outcome.snapshot -eq 'complete') 'Outcome snapshot state missing'
Assert (-not $outcome.installationConfirmed -and ($script:messages -join '') -notmatch [regex]::Escape($folder) -and ($script:messages -join '') -notmatch 'S-1-5-21') 'Outcome leaked path, user identity or claimed installation'
if(-not $Cadence){@{valid=$true;scenarios=10} | ConvertTo-Json -Compress;exit 0}
Reset;$script:policy | Add-Member silentDays 2;$script:silent=$true;Run;Assert ($script:window -eq $script:now -and $script:welcome.Count -eq 0) 'Unattended conflict did not establish window origin'
Reset;$script:policy | Add-Member silentDays 2;Run
Assert (-not $script:installerInvoked -and $script:welcome.Count -eq 0 -and $script:window -eq $script:now) 'Silent window did not start durably'
Assert (($script:messages -join '') -match 'silent-window') 'Silent-window reason missing'
Assert ((Last-Outcome).windowState -eq 'active' -and (Last-Outcome).installationConfirmed -eq $false) 'Window outcome state wrong'
$first=$script:window;$script:now=$script:now.AddDays(2);$script:result='clear';Run;Assert ($script:welcome.Count -eq 1 -and $script:installerInvoked) 'Silent window did not expire at boundary'
Assert ($null -eq $script:window) 'No-conflict recheck did not reset window'
Reset;$script:policy | Add-Member silentDays 2;$script:window=$script:now.AddDays(1);Run;Assert ($script:window -eq $script:now) 'Future first-conflict time did not reset'
Reset;$script:policy | Add-Member deferIntervalHours 24;$script:history=@{DeferRunIntervalLastTime=$script:now.AddMinutes(-5);DeferTimesRemaining=0};Run
Assert ($script:welcome.Count -eq 0 -and -not $script:installerInvoked -and $script:code -eq 1602) 'Interval ignored after last deferral';Assert (($script:messages -join '') -match 'defer-interval') 'Interval reason missing'
Assert ((Last-Outcome).intervalState -eq 'not-due') 'Interval outcome state wrong'
$script:now=$script:now.AddHours(24);Run;Assert ($script:welcome.Count -eq 1 -and $script:welcome[0].DeferRunInterval.TotalHours -eq 24) 'Expired interval or native parameter missing'
Reset;$script:busy=$true;Run;Assert ($script:welcome.Count -eq 0 -and -not $script:installerInvoked -and ($script:messages -join '') -match 'user-busy') 'Busy user prompted'
Assert ((Last-Outcome).reason -eq 'user-busy' -and (Last-Outcome).rootsExamined -gt 0) 'Busy outcome lost discovery summary'
Reset;$script:busy=$true;$script:policy | Add-Member silentDays 100;$script:policy | Add-Member deferIntervalHours 24;$script:history=@{DeferRunIntervalLastTime=$script:now.AddMinutes(-5)};$script:rule.deferDeadline=$script:now.ToString('o');Run
Assert ($script:welcome.Count -eq 1 -and -not $script:welcome[0].ContainsKey('AllowDeferCloseProcesses')) 'Explicit deadline did not bound cadence at equality'
@{valid=$true;scenarios=18} | ConvertTo-Json -Compress
