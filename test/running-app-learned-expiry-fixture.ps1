param([string]$Workspace,[string]$Scratch,[string]$Helper='')
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/RunningAppDiscovery.ps1')
. (Join-Path $Workspace 'powershell/InstallerLogging.ps1')
if($Helper){. $Helper}
$script:now=[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime();$start=$script:now
function Get-FactoryRunningNow {$script:now}
function Get-FactoryInstallerNow {$script:now}
function Get-FactoryRollbackNow {$script:now}
function Get-FactoryRunningProfileRoots {@()}
function Get-FactoryRunningUserFolders {@()}
function Assert($Value,[string]$Name){if(-not $Value){throw $Name}}
$env:ProgramFiles=Join-Path $Scratch 'programs';$env:ProgramW6432=$env:ProgramFiles;$env:USERPROFILE=Join-Path $Scratch 'profile';$env:TEMP=Join-Path $env:USERPROFILE 'temp';$env:TMP=$env:TEMP
$root=Join-Path $env:ProgramFiles 'fixture';[void][IO.Directory]::CreateDirectory($root)
$script:registry='SOFTWARE\FactoryLearnedExpiryFixture-'+[guid]::NewGuid().ToString('N')
function Get-FactoryRunningRegistryRoot {$script:registry}
function Open-FactoryRunningRecordBase {[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)}
function Set-FactoryRunningRecordAcl {param($Key)}
function Write-ADTLogEntry {param($Message,$Severity)}
$id='928f65ec-9011-5db8-b0af-b8537fafddbd';$policy=@{markerId=$id;context='system'}
$script:FactoryRunningRecordPolicy=@{discovery=@{markerId=$id};returnCodes=@()}
$session=[pscustomobject]@{DeploymentType='Install'};$session | Add-Member ScriptMethod GetExitCode {0}
function Get-ADTSession {$session}
function Get-FactoryRunningRegistrations {param($Policy,$Watch) @{installLocation=$root;view='Registry64';key='fixture'}}
try{
    Set-FactoryRunningRecord $id @($root) '' @('first.exe')
    $script:now=$start.AddDays(90);Save-FactoryInstallerConflict $policy @{executables=@(@{name='second.exe';root=$root})}
    $script:now=$start.AddDays(179);Complete-FactoryRunningRecord
    $script:now=$start.AddDays(180)
    Assert ((Get-FactoryRunningRecord $id).executables -contains 'first.exe') 'LEARNED_180_DAY_BOUNDARY_EARLY'
    $script:now=$script:now.AddTicks(1);$record=Get-FactoryRunningRecord $id
    Assert ($record.roots -contains $root -and $record.executables -notcontains 'first.exe' -and $record.executables -contains 'second.exe') 'LEARNED_NAME_REFRESHED_BY_SUCCESS'
    $script:FactoryInstallerFailurePolicy=$policy;$script:closed=0
    function Get-FactoryRunningExcludedIds {param($Candidates) @{}}
    function Close-ADTSession {param($ExitCode) $script:closed=$ExitCode}
    function Gate {try{Invoke-FactoryLearnedConflictGate}catch{if($_.Exception.Message -ne 'A learned application conflict remains'){throw}}}
    function Get-FactoryRunningCandidates {@{ProcessId=87654;Name=$script:candidateName;ExecutablePath=(Join-Path $root $script:candidateName)}}
    $script:candidateName='first.exe';Gate
    Assert ($script:closed -eq 0) 'LEARNED_EXPIRED_NAME_STILL_GATES'
    $script:candidateName='second.exe';Gate
    Assert ($script:closed -eq 1602) 'LEARNED_ACTIVE_NAME_NOT_GATED'
    Save-FactoryInstallerConflict $policy @{executables=@(@{name='first.exe';root=$root})}
    $script:now=$start.AddDays(269);Complete-FactoryRunningRecord
    $script:now=$start.AddDays(270).AddTicks(1);$record=Get-FactoryRunningRecord $id
    Assert ($record.executables -contains 'first.exe' -and $record.executables -notcontains 'second.exe') 'LEARNED_OTHER_NAME_REFRESHED_BY_NEW_LOG'
    # A legacy record keeps its original learned age when the root is refreshed.
    $script:now=$start
    $base=Open-FactoryRunningRecordBase;$key=$base.CreateSubKey($script:registry+'\'+$id)
    $old=@{schema=1;markerId=$id;observedUtc=$start.ToString('o');roots=@($root);executables=@('legacy.exe');firstConflictUtc=''}
    $key.SetValue('Record',($old | ConvertTo-Json -Compress),[Microsoft.Win32.RegistryValueKind]::String);$key.Dispose();$base.Dispose()
    $script:now=$start.AddDays(179);Complete-FactoryRunningRecord
    $script:now=$start.AddDays(180).AddTicks(1);$record=Get-FactoryRunningRecord $id
    Assert ($record.roots -contains $root -and $record.executables -notcontains 'legacy.exe') 'LEARNED_LEGACY_AGE_RESET'
    'LEARNED_EXPIRY_PASSED'
}finally{$base=Open-FactoryRunningRecordBase;try{$base.DeleteSubKeyTree($script:registry,$false)}finally{$base.Dispose()}}
