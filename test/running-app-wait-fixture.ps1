param([string]$Workspace,[string]$Scratch,[string]$Helper='',[string]$Kind='policy')
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'test/psadt-process-types.ps1') -ToolkitRoot $Workspace
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
if($Helper){. $Helper}
function Assert($Value,[string]$Message){if(-not $Value){throw $Message}}
function Get-FactoryRunningNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
function Get-FactoryUpdateNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
$script:messages=@();$script:code=0
function Write-ADTLogEntry {param($Message,$Severity) $script:messages+=@($Message)}
$script:session=[pscustomobject]@{DeploymentType='Install';AppName='Fixture';AppVersion='1.0';DirSupportFiles=$Scratch}
$script:session | Add-Member ScriptMethod GetExitCode {$script:code}
$script:session | Add-Member ScriptMethod IsSilent {$true}
$script:session | Add-Member ScriptMethod IsNonInteractive {$false}
function Get-ADTSession {$script:session}
function Get-ADTConfig {@{UI=@{DefaultExitCode=60012;DeferExitCode=60013}}}
function Get-ADTRunningProcesses {param([PSADT.ProcessManagement.ProcessDefinition[]]$ProcessObjects) [pscustomobject]@{Name='fixture'}}
function Get-ADTLoggedOnUser {}
function Add-ADTModuleCallback {param($Hookpoint,$Callback)}
function Close-ADTSession {param([int]$ExitCode) $script:code=$ExitCode;throw 'FIXTURE_CLOSED'}
if($Kind -eq 'policy'){
    $policy=@{enabled=$true;processes=@(@{name='fixture'});update=@{behavior='skip';blockRelaunch=$false}}
    try{Invoke-FactoryRunningAppPolicy $policy update}catch{if($_.Exception.Message -ne 'FIXTURE_CLOSED'){throw}}
    Assert ($script:code -eq 1602) 'WAIT_EXIT_NOT_1602'
    $outcome=($script:messages | Where-Object {$_ -like 'FACTORY_OUTCOME *'} | Select-Object -Last 1).Substring(16) | ConvertFrom-Json
    Assert ($outcome.status -ceq 'waiting') 'WAIT_OUTCOME_NOT_WAITING'
    $script:code=1618;Complete-FactoryRunningAppOutcome
    Assert ($script:messages[-1] -match 'concurrent-installation') 'INSTALLER_1618_REASON_WRONG'
}else{
    $script:FactoryUpdateRegistryRootForTests='SOFTWARE\FactoryWaitTest-'+[guid]::NewGuid().ToString('N')
    function Open-FactoryUpdateMarkerBase {param($Context) [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64)}
    $id='928f65ec-9011-5db8-b0af-b8537fafddbd'
    $script:FactoryUpdateResilience=@{markerId=$id;context='user';returnCodes=@(@{returnCode=0;type='success'},@{returnCode=1618;type='retry'})}
    try{
        . (Join-Path $Workspace 'powershell/HealthScripts/Detect-FlytimpUpdateHealth.ps1')
        $collect=@{Hive='CurrentUser';MarkerRoot=$script:FactoryUpdateRegistryRootForTests;CooldownRoot=($script:FactoryUpdateRegistryRootForTests+'-absent');EnvironmentProbe={@{ime='running';gb=42}};Now=(Get-FactoryUpdateNow)}
        $legacy=@{Hive=$collect.Hive;MarkerRoot=$collect.MarkerRoot;CooldownRoot=$collect.CooldownRoot;OpenKeyProbe={param($base,$path) $base.OpenSubKey($path)}}
        $script:FactoryRunningWaiting=$true;$script:FactoryRunningReason='defer-interval';$script:code=1602
        Complete-FactoryUpdateResilience
        Assert ($null -eq (Get-FactoryUpdateMarker $id 'user' $collect.MarkerRoot)) 'WAIT_CREATED_A_LEGACY_MARKER'
        # The shared reader is the unchanged legacy collector, including its exact State validation.
        $before=Read-HealthState @legacy
        Assert ($before.Markers.Count -eq 0 -and -not $before.Bad) 'LEGACY_READER_REJECTED_WAIT_ONLY'
        $read=ConvertFrom-Json (Invoke-HealthDetection @collect).Json
        Assert ($read.n -eq 0 -and $read.w[0].i -ceq $id -and $read.w[0].r -ceq 'defer-interval') 'WAIT_ONLY_REASON_LOST'
        $script:FactoryRunningWaiting=$false;$script:code=5;Complete-FactoryUpdateResilience
        $marker=Get-FactoryUpdateMarker $id 'user' $collect.MarkerRoot
        Assert ($marker.State -ceq 'failed' -and $marker.LastExitCode -eq 5 -and $marker.Attempts -eq 1) 'REAL_FAILURE_NOT_RECORDED'
        $script:FactoryRunningWaiting=$true;$script:FactoryRunningReason='defer-interval';$script:code=1602
        Complete-FactoryUpdateResilience
        $legacyMarker=Read-HealthState @legacy
        Assert (-not $legacyMarker.Bad -and $legacyMarker.Markers[0].State -ceq 'failed' -and $legacyMarker.Markers[0].Attempts -eq 1) 'LEGACY_STATE_CHANGED'
        $read=ConvertFrom-Json (Invoke-HealthDetection @collect).Json
        Assert ($read.m[0].s -ceq 'f' -and $read.m[0].a -eq 1 -and $read.w[0].r -ceq 'defer-interval' -and $read.w[0].v -ceq '1.0') 'WAIT_REASON_LOST_IN_COLLECTION'
        $script:FactoryRunningWaiting=$false;$script:code=5;Complete-FactoryUpdateResilience
        $read=ConvertFrom-Json (Invoke-HealthDetection @collect).Json
        Assert ($read.m[0].a -eq 2 -and -not $read.w) 'NEWER_OUTCOME_LEFT_STALE_WAIT'
        foreach($withMarker in @($true,$false)){
            $script:FactoryRunningWaiting=$true;$script:code=1602;Complete-FactoryUpdateResilience
            $read=ConvertFrom-Json (Invoke-HealthDetection @collect).Json
            Assert ($read.n -eq [int]$withMarker -and $read.w[0].i -ceq $id) 'REMOVE_FIXTURE_EXPECTED_A_WAIT'
            Remove-FactoryUpdateMarker $id 'user' $collect.MarkerRoot
            $read=ConvertFrom-Json (Invoke-HealthDetection @collect).Json
            Assert ($read.n -eq 0 -and -not $read.w) 'REMOVE_LEFT_STALE_WAIT'
        }
    }finally{$base=Open-FactoryUpdateMarkerBase 'user';try{$key=$base.OpenSubKey($script:FactoryUpdateRegistryRootForTests);if($key){$key.Dispose();$base.DeleteSubKeyTree($script:FactoryUpdateRegistryRootForTests,$false)}}finally{$base.Dispose()}}
}
'WAIT_CHECKS_PASSED'
