param([string]$Workspace,[string]$Scratch,[string]$Helper='')
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/RunningAppDiscovery.ps1')
. (Join-Path $Workspace 'powershell/InstallerLogging.ps1')
if($Helper){. $Helper}
$start=[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime();$script:now=$start
function Get-FactoryRunningNow {$script:now}
function Get-FactoryInstallerNow {$script:now}
function Get-FactoryRunningProfileRoots {@()}
function Get-FactoryRunningUserFolders {@()}
function Get-FactoryRunningServices {@()}
function Get-FactoryRunningCandidates {$script:candidates}
function Get-FactoryRunningExcludedIds {param($Candidates) @{}}
function Get-FactoryRunningRegistrations {param($Policy,$Watch) $script:entries}
function Get-FactoryRunningVersionInfo {param($Path,$Milliseconds) @{matched=$script:identity}}
function Test-FactoryRunningIdentity {param($Policy,$Path,$Info) [bool]$Info.matched}
function Write-ADTLogEntry {param($Message,$Severity) if($Severity -eq 2){$script:warnings+=@($Message)}}
function Assert($Value,[string]$Name){if(-not $Value){throw $Name}}
$env:ProgramFiles=Join-Path $Scratch 'programs';$env:ProgramW6432=$env:ProgramFiles;$env:USERPROFILE=Join-Path $Scratch 'profile';$env:TEMP=Join-Path $env:USERPROFILE 'temp';$env:TMP=$env:TEMP
$current=Join-Path $env:ProgramFiles 'current';$former=Join-Path $env:ProgramFiles 'former';$nested=Join-Path $current 'bin';$outside=Join-Path $Scratch 'outside\application';$detected=Join-Path $env:ProgramFiles 'detected'
foreach($root in @($current,$former,$nested,$outside,$detected)){[void][IO.Directory]::CreateDirectory($root)}
$script:registry='SOFTWARE\FactoryRootExpiryFixture-'+[guid]::NewGuid().ToString('N')
function Get-FactoryRunningRegistryRoot {$script:registry}
function Open-FactoryRunningRecordBase {[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)}
function Set-FactoryRunningRecordAcl {param($Key)}
$id='928f65ec-9011-5db8-b0af-b8537fafddbd';$policy=@{discoverFromInstallLocation=$true;discovery=@{markerId=$id;detectionRoot=''}};$nativePolicy=@{markerId=$id;context='system'}
$script:FactoryRunningRecordPolicy=$policy
$session=[pscustomobject]@{DeploymentType='Install'};$session | Add-Member ScriptMethod GetExitCode {0}
function Get-ADTSession {$session}
function Reset {
    Remove-FactoryRunningRecord $id
    $script:now=$start;$script:entries=@();$script:candidates=@();$script:identity=$false;$script:warnings=@();$policy.discovery.detectionRoot=''
}
function Write-Record($Record){
    $base=Open-FactoryRunningRecordBase;$key=$null
    try{$key=$base.CreateSubKey($script:registry+'\'+$id);$key.SetValue('Record',($Record | ConvertTo-Json -Compress -Depth 6),[Microsoft.Win32.RegistryValueKind]::String)}finally{if($key){$key.Dispose()};$base.Dispose()}
}
function Observation($Record,[string]$Root){@($Record.rootObservations | Where-Object {$_.root -ieq $Root})[0]}
try{
    # Legacy ages must be captured before a fresh successful-install rewrite.
    Reset
    Write-Record @{schema=1;markerId=$id;observedUtc=$start.ToString('o');roots=@($current,$former,$nested,$outside);firstConflictUtc=''}
    $script:now=$start.AddDays(179);$script:entries=@(@{installLocation=$current});Complete-FactoryRunningRecord
    $script:now=$start.AddDays(180)
    Assert ((Get-FactoryRunningRecord $id).roots.Count -eq 4) 'ROOT_180_DAY_BOUNDARY_EARLY'
    $script:now=$script:now.AddTicks(1);$record=Get-FactoryRunningRecord $id
    Assert ($record.roots -contains $current -and $record.roots -notcontains $former -and $record.roots -notcontains $nested -and $record.roots -notcontains $outside) 'ROOT_LEGACY_REWRITE_REFRESHED_UNOBSERVED_ROOTS'

    # Fresh native evidence and trusted identity directories refresh their exact
    # roots, while unreadable metadata under an old root supplies no refresh.
    Reset
    Set-FactoryRunningRecord $id @($current,$former,$nested,$outside) '' @('fixture.exe')
    $script:now=$start.AddDays(90);Save-FactoryInstallerConflict $nativePolicy @{executables=@(@{name='fixture.exe';root=$outside})}
    $script:now=$start.AddDays(179);$script:entries=@(@{installLocation=$current});$script:identity=$true
    $script:candidates=@(@{ExecutablePath=(Join-Path $nested 'identity.exe');Name='identity.exe';ProcessId=87654;ParentProcessId=0;SessionId=3})
    $discovered=Get-FactoryRunningDiscovery $policy;$record=Get-FactoryRunningRecord $id
    foreach($root in @($current,$former,$nested,$outside)){Assert ($discovered.roots -contains $root -and $record.roots -contains $root) 'ROOT_PRECISE_UNION_LOST'}
    Assert (($record.roots -join '|') -ceq ((@($current,$former,$nested,$outside) | Sort-Object -Unique) -join '|')) 'ROOT_PRECISE_ORDER_CHANGED'
    Assert ((Observation $record $current).firstLearnedUtc -ceq $start.ToString('o') -and (Observation $record $current).lastObservedUtc -ceq $script:now.ToString('o')) 'ROOT_REGISTRATION_REFRESH_MISSED'
    Assert ((Observation $record $nested).lastObservedUtc -ceq $script:now.ToString('o')) 'ROOT_IDENTITY_REFRESH_MISSED'
    Assert ((Observation $record $outside).lastObservedUtc -ceq $start.AddDays(90).ToString('o')) 'ROOT_NATIVE_REFRESH_WIDENED'
    $script:now=$start.AddDays(180).AddTicks(1);$record=Get-FactoryRunningRecord $id
    Assert ($record.roots -notcontains $former -and $record.roots -contains $current -and $record.roots -contains $nested -and $record.roots -contains $outside) 'ROOT_FORMER_LOCATION_DID_NOT_EXPIRE'
    $script:identity=$false;$script:candidates=@(@{ExecutablePath=(Join-Path $former 'fixture.exe');Name='fixture.exe';ProcessId=87654;ParentProcessId=0;SessionId=3})
    Assert ((Get-FactoryRunningDiscovery $policy).names.Count -eq 0) 'ROOT_EXPIRED_FORMER_LOCATION_STILL_CONFLICTS'

    Reset
    Set-FactoryRunningRecord $id @($current,$former)
    $script:now=$start.AddDays(179);$script:candidates=@(@{ExecutablePath=(Join-Path $former 'fixture.exe');Name='fixture.exe';ProcessId=87654;ParentProcessId=0;SessionId=3})
    $null=Get-FactoryRunningDiscovery $policy
    Set-FactoryRunningRecord $id @($current,$former)
    $script:now=$start.AddDays(180).AddTicks(1)
    Assert ((Get-FactoryRunningRecord $id).roots.Count -eq 0) 'ROOT_PERSISTENCE_OR_PATH_MATCH_RESET_AGE'

    # A real, configured detection folder can refresh only its matching root.
    Reset
    Set-FactoryRunningRecord $id @($current,$detected,$former)
    $script:now=$start.AddDays(179);$policy.discovery.detectionRoot=$detected;$script:entries=@(@{installLocation=$current})
    $null=Get-FactoryRunningDiscovery $policy
    $script:now=$start.AddDays(180).AddTicks(1);$record=Get-FactoryRunningRecord $id
    Assert ($record.roots -contains $detected -and $record.roots -notcontains $former) 'ROOT_DETECTION_REFRESH_MISSED'

    Reset
    $missing=Join-Path $env:ProgramFiles 'missing';Set-FactoryRunningRecord $id @($missing)
    $script:now=$start.AddDays(179);$policy.discovery.detectionRoot=$missing
    $null=Get-FactoryRunningDiscovery $policy
    $script:now=$start.AddDays(180).AddTicks(1)
    Assert (-not (Get-FactoryRunningRecord $id)) 'ROOT_MISSING_DETECTION_FOLDER_REFRESHED'

    # Invalid metadata drops one root, retaining other valid guarded roots.
    Reset
    Set-FactoryRunningRecord $id @($current,$former)
    $record=Get-FactoryRunningRecord $id
    (Observation $record $former).lastObservedUtc=$start.AddTicks(1).ToString('o');Write-Record $record
    $record=Get-FactoryRunningRecord $id
    Assert ($record.roots -contains $current -and $record.roots -notcontains $former) 'ROOT_FUTURE_OBSERVATION_ACCEPTED'
    Assert ($script:warnings -contains 'FACTORY_RUNNING record-root-ignored') 'ROOT_REJECTED_OBSERVATION_WARNING_MISSING'
    Reset
    Set-FactoryRunningRecord $id @($current,$former)
    $record=Get-FactoryRunningRecord $id
    (Observation $record $former).lastObservedUtc='malformed';$record.rootObservations=@($null)+@($record.rootObservations);Write-Record $record
    $record=Get-FactoryRunningRecord $id
    Assert ($record.roots -contains $current -and $record.roots -notcontains $former) 'ROOT_MALFORMED_OBSERVATION_DROPPED_OTHER_ROOTS'
    $script:now=$start.AddDays(181)
    Assert (-not (Get-FactoryRunningRecord $id)) 'ROOT_RECORD_LEVEL_EXPIRY_LOST'
    'ROOT_EXPIRY_PASSED'
}finally{$base=Open-FactoryRunningRecordBase;try{$base.DeleteSubKeyTree($script:registry,$false)}finally{$base.Dispose()}}
