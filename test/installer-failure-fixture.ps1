param([string]$Workspace,[string]$Scratch,[string]$Helper='',[string]$Case='all')
$ErrorActionPreference='Stop'
function Get-FactoryInstallerNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
function Get-FactoryInstallerNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
. (Join-Path $Workspace 'powershell/RunningAppDiscovery.ps1')
if($Helper){. $Helper}
function Get-FactoryInstallerNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
function Get-FactoryRollbackNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
function Assert($Value,[string]$Message){if(-not $Value){throw $Message}}
function Get-FactoryRunningNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
function Get-FactoryRunningProfileRoots {@()}
function Get-FactoryRunningUserFolders {@()}
# This engine/exit fixture models a machine install in temp; real ACL/pin rules
# are exercised without replacements by running-app-rollback-security-fixture.
function Test-FactoryRollbackRootSecurity {param($Path) $true}
function Get-FactoryRollbackTrustCallback {[Func[Security.AccessControl.DirectorySecurity,bool]]{param($Acl) $true}}
function Test-FactoryRollbackPins {param($Pins) $true}
$env:ProgramFiles=Join-Path $Scratch 'programs';$env:ProgramW6432=$env:ProgramFiles
$env:USERPROFILE=Join-Path $Scratch 'profile';$env:TEMP=Join-Path $env:USERPROFILE 'temp';$env:TMP=$env:TEMP
[void][IO.Directory]::CreateDirectory($env:TEMP)
$root=Join-Path $env:ProgramFiles 'fixture';[void][IO.Directory]::CreateDirectory($root)
$path=Join-Path $root 'fixture.exe';[IO.File]::WriteAllText($path,'inert')
$script:messages=@();$script:code=5;$script:closed=0;$script:starts=0
function Write-ADTLogEntry {param($Message,$Severity) $script:messages+=@($Message)}
$script:session=[pscustomobject]@{InstallName='Fixture';DeploymentType='Install';AppSuccessExitCodes=@(0,1707);AppRebootExitCodes=@(3010,1641)}
$script:session | Add-Member ScriptMethod GetExitCode {$script:code}
function Get-ADTSession {$script:session}
function Get-ADTConfig {@{Toolkit=@{LogPath=(Join-Path $Scratch 'logs')}}}
function Close-ADTSession {param($ExitCode) $script:closed=$ExitCode;throw 'FIXTURE_CLOSED'}
$script:testRoot='SOFTWARE\FactoryFailureTest-'+[guid]::NewGuid().ToString('N')
function Open-FactoryRunningRecordBase {[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)}
function Set-FactoryRunningRecordAcl {param($Key)}
function Get-FactoryRunningRegistryRoot {$script:testRoot}
$id='928f65ec-9011-5db8-b0af-b8537fafddbd'
$script:FactoryInstallerFailurePolicy=@{markerId=$id;context='system';signatures=(Get-FactoryInstallerFailureSignatures $Workspace);discovery=@{enabled=$true;discoverFromInstallLocation=$true;discovery=@{markerId=$id;identities=@();profiles=@();detectionRoot=''}}}
function Find-FixtureInstallerFailure($Path,$Engine,$Signatures){
    $code=@{inno=5;msi=1603;burn=-2147024864;nullsoft=2}[$Engine]
    Find-FactoryInstallerFailure $Path $Engine $Signatures $code
}
$log=Join-Path $Scratch 'native.log'
try{
    $inno="RestartManager found an application using one of our files: Fixture`r`nCan use RestartManager to avoid reboot? No (2: Session Mismatch)`r`nDest filename: $path`r`nDeleteFile: The existing file appears to be in use (5). Retrying.`r`nDefaulting to Abort for suppressed message box`r`nRolling back changes."
    [IO.File]::WriteAllText($log,$inno)
    $match=Find-FixtureInstallerFailure $log 'inno' $script:FactoryInstallerFailurePolicy.signatures
    Assert ($match.class -eq 'application-in-use') 'INNO_SIGNATURE_MISSED'
    Assert ($match.executables.Count -eq 1 -and $match.executables[0].name -ceq 'fixture.exe' -and $match.executables[0].root -eq $root) 'FAILED_EXECUTABLE_NOT_EXACT'
    Assert (-not (Find-FixtureInstallerFailure $log 'msi' $script:FactoryInstallerFailurePolicy.signatures)) 'WRONG_ENGINE_MATCHED'
    Assert (-not (Find-FixtureInstallerFailure $log 'nullsoft' $script:FactoryInstallerFailurePolicy.signatures)) 'NSIS_GUESSED_FAILURE'
    foreach($entry in $script:FactoryInstallerFailurePolicy.signatures.engines){
        foreach($rule in $entry.rules){
            $text=$rule.allOf -join "`r`n"
            if($rule.failureActions){$text+="`r`nAction ended 00:00:00: "+$rule.failureActions[0]+". Return value 3."}
            if($rule.requireGuardedExecutable){$text+="`r`nError 0x80070020: Failed to execute package path: '"+$path+"'"}
            [IO.File]::WriteAllText($log,$text)
            Assert ((Find-FixtureInstallerFailure $log $entry.engine $script:FactoryInstallerFailurePolicy.signatures).class -eq 'application-in-use') ('ENGINE_CONFORMANCE_'+$entry.engine)
        }
    }
    [IO.File]::WriteAllText($log,('The file '+$path+' is being held in use by the following process: Name: fixture, Id: 87654'+"`r`nAction ended 00:00:00: InstallFiles. Return value 3.`r`nMainEngineThread is returning 1603"))
    $msiMatch=Find-FixtureInstallerFailure $log 'msi' $script:FactoryInstallerFailurePolicy.signatures
    Assert ($msiMatch.executables.Count -eq 1 -and $msiMatch.executables[0].root -ceq $root) 'MSI_HELD_FILE_NOT_LEARNED'
    [IO.File]::WriteAllText($log,'DeleteFile failed; code 5. Access is denied.')
    Assert (-not (Find-FixtureInstallerFailure $log 'inno' $script:FactoryInstallerFailurePolicy.signatures)) 'ACCESS_DENIED_WAS_IN_USE'
    [IO.File]::WriteAllText($log,('x'*(4MB+1))+$inno)
    Assert (-not (Find-FixtureInstallerFailure $log 'inno' $script:FactoryInstallerFailurePolicy.signatures)) 'LOG_SIZE_BOUND_IGNORED'
    [IO.File]::WriteAllText($log,$inno)
    function Start-ADTProcess {
        [CmdletBinding()]param($FilePath,$ArgumentList,[switch]$ExitOnProcessFailure)
        $script:starts++
        if($ArgumentList -match '/LOG="([^"]+)"'){[IO.File]::WriteAllText($Matches[1],$script:logText)}
        $errorRecord=New-Object Management.Automation.ErrorRecord (New-Object Runtime.InteropServices.ExternalException('Synthetic installer failure',$script:code)),'ProcessExitCodeError','InvalidResult',([pscustomobject]@{ExitCode=$script:code})
        $PSCmdlet.ThrowTerminatingError($errorRecord)
    }
    Set-FactoryRunningRecord $id @($root) '' @()
    function Get-FactoryRunningCandidates {[pscustomobject]@{ProcessId=87654;ParentProcessId=0;ExecutablePath=$path;Name='fixture.exe'}}
    $script:closed=0
    try{Invoke-FactoryLearnedConflictGate}catch{if($_.Exception.Message -ne 'FIXTURE_CLOSED'){throw}}
    Assert ($script:closed -eq 0) 'ORDINARY_DISCOVERY_REINTERPRETED_AS_FAILURE'
    function Get-FactoryRunningCandidates {}
    $script:logText=$inno
    try{Start-FactoryLoggedProcess 'fixture.exe' '/quiet' 'inno'}catch{if($_.Exception.Message -ne 'FIXTURE_CLOSED'){throw}}
    Assert ($script:closed -eq 1602) 'IN_USE_EXIT_NOT_1602'
    $record=Get-FactoryRunningRecord $id
    Assert ($record.roots -contains $root -and $record.executables -contains 'fixture.exe') 'GUARDED_EVIDENCE_NOT_DURABLE'
    $outcome=($script:messages | Where-Object {$_ -like 'FACTORY_OUTCOME *'} | Select-Object -Last 1).Substring(16) | ConvertFrom-Json
    Assert ($outcome.reason -eq 'application-in-use' -and $outcome.discoveredExecutables.Count -eq 1 -and $outcome.discoveredExecutables[0] -ceq 'fixture.exe') 'IN_USE_OUTCOME_MISSING'
    Assert ($outcome.action -ceq 'install' -and $outcome.time -cmatch '^2026-10-15T12:00:00') 'IN_USE_OUTCOME_CONTEXT_MISSING'
    Assert (($outcome | ConvertTo-Json -Compress) -notmatch [regex]::Escape($root)) 'OUTCOME_LEAKED_PATH'
    function Get-FactoryRunningCandidates {[pscustomobject]@{ProcessId=87654;ParentProcessId=0;ExecutablePath=$path;Name='fixture.exe'}}
    $before=$script:starts;$script:closed=0
    try{Start-FactoryLoggedProcess 'fixture.exe' '/quiet' 'inno'}catch{if($_.Exception.Message -ne 'FIXTURE_CLOSED'){throw}}
    Assert ($script:closed -eq 1602 -and $script:starts -eq $before) 'LEARNED_CONFLICT_REACHED_INSTALLER'
    function Get-FactoryRunningCandidates {[pscustomobject]@{ProcessId=87654;ParentProcessId=0;ExecutablePath=$null;Name='fixture.exe'}}
    $script:closed=0
    try{Start-FactoryLoggedProcess 'fixture.exe' '/quiet' 'inno'}catch{if($_.Exception.Message -ne 'FIXTURE_CLOSED'){throw}}
    Assert ($script:closed -eq 1602 -and $script:starts -eq $before) 'LEARNED_UNREADABLE_PATH_REACHED_INSTALLER'
    function Get-FactoryRunningCandidates {}
    $base=Open-FactoryRunningRecordBase;$key=$base.OpenSubKey($script:testRoot);if($key){$key.Dispose();$base.DeleteSubKeyTree($script:testRoot,$false)};$base.Dispose()
    $script:logText=$inno.Replace($root,$env:ProgramFiles);$script:closed=0
    try{Start-FactoryLoggedProcess 'fixture.exe' '/quiet' 'inno'}catch{if($_.Exception.Message -ne 'FIXTURE_CLOSED'){throw}}
    Assert (-not (Get-FactoryRunningRecord $id).roots.Count) 'BROAD_ROOT_PERSISTED'
    $script:logText='Permission denied';$script:closed=0
    try{Start-FactoryLoggedProcess 'fixture.exe' '/quiet' 'inno'}catch{if($_.Exception.Message -ne 'FIXTURE_CLOSED'){throw}}
    Assert ($script:closed -eq 5) 'NATIVE_EXIT_MASKED'
    $script:logText=$inno;$script:code=1618;$script:closed=0
    $beforeMessages=$script:messages.Count
    try{Start-FactoryLoggedProcess 'fixture.exe' '/quiet' 'inno'}catch{if($_.Exception.Message -ne 'FIXTURE_CLOSED'){throw}}
    Assert ($script:closed -eq 1618 -and -not @($script:messages | Select-Object -Skip $beforeMessages | Where-Object {$_ -like 'FACTORY_OUTCOME *application-in-use*'}).Count) 'CONCURRENT_EXIT_RECLASSIFIED'
    $script:code=5;$script:closed=0
    $beforeMessages=$script:messages.Count
    try{Start-FactoryLoggedProcess 'fixture.exe' '/quiet' 'inno' 'Uninstall'}catch{if($_.Exception.Message -ne 'FIXTURE_CLOSED'){throw}}
    Assert ($script:closed -eq 5 -and -not @($script:messages | Select-Object -Skip $beforeMessages | Where-Object {$_ -like 'FACTORY_OUTCOME *application-in-use*'}).Count) 'UNINSTALL_RECLASSIFIED'
    function Test-ADTCallerIsAdmin {$true}
    function Start-ADTMsiProcess {
        [CmdletBinding()]param($Action,$FilePath,$Transforms,$Patches,$AdditionalArgumentList,$LogFileName,[switch]$ExitOnProcessFailure)
        Assert ($LogFileName -cmatch '^Factory_[a-f0-9]{32}$' -and -not $ExitOnProcessFailure) 'MSI_LOG_CONTRACT_CHANGED'
        $script:msiCalled=$true
    }
    $script:msiCalled=$false
    Start-FactoryLoggedMsiProcess -FilePath 'fixture.msi' -AdditionalArgumentList 'ALLUSERS=1'
    Assert $script:msiCalled 'MSI_WRAPPER_NOT_CALLED'
    $script:msiCalled=$false
    Start-FactoryLoggedMsiProcess -AdditionalArgumentList 'ALLUSERS=1' -Operation {
        Start-ADTMsiProcess -Action Install -FilePath 'fixture.msi' -AdditionalArgumentList 'ALLUSERS=1'
    }
    Assert $script:msiCalled 'MSI_OPERATION_DEFAULTS_NOT_BOUND'
    $savedDefaults=$PSDefaultParameterValues
    try{
        $PSDefaultParameterValues=@{'Disabled'=$true;'UnusedFixtureCommand:Mode'='keep-disabled'}
        $callerDefaults=$PSDefaultParameterValues
        Start-FactoryLoggedMsiProcess -AdditionalArgumentList 'ALLUSERS=1' -Operation {
            Start-ADTMsiProcess -Action Install -FilePath 'fixture.msi' -AdditionalArgumentList 'ALLUSERS=1'
            Assert (-not $PSDefaultParameterValues.ContainsKey('UnusedFixtureCommand:Mode')) 'DISABLED_AUTHOR_DEFAULT_REACTIVATED'
        }
        Assert ([Object]::ReferenceEquals($PSDefaultParameterValues,$callerDefaults) -and $PSDefaultParameterValues['Disabled']) 'CALLER_DEFAULTS_CHANGED'
        $PSDefaultParameterValues=@{'Start-ADTMsi*:LogFileName'='author-log';'Start-ADTMsi*:ExitOnProcessFailure'=$true;'UnusedFixtureCommand:Mode'='keep-enabled'}
        $callerDefaults=$PSDefaultParameterValues
        Start-FactoryLoggedMsiProcess -AdditionalArgumentList 'ALLUSERS=1' -Operation {
            Start-ADTMsiProcess -Action Install -FilePath 'fixture.msi' -AdditionalArgumentList 'ALLUSERS=1'
            Assert ($PSDefaultParameterValues['UnusedFixtureCommand:Mode'] -ceq 'keep-enabled') 'UNRELATED_AUTHOR_DEFAULT_REMOVED'
        }
        Assert ([Object]::ReferenceEquals($PSDefaultParameterValues,$callerDefaults) -and $PSDefaultParameterValues['Start-ADTMsi*:LogFileName'] -ceq 'author-log') 'CALLER_DEFAULTS_CHANGED'
    }finally{$PSDefaultParameterValues=$savedDefaults}

    function Test-ADTCallerIsAdmin {$false}
    function Remove-ADTInvalidFileNameChars {param($Name) 'fixture-user'}
    Start-FactoryLoggedMsiProcess -FilePath 'fixture.msi' -AdditionalArgumentList 'ALLUSERS=1'
    Assert $script:msiCalled 'MSI_USER_LOG_CONTRACT_CHANGED'
    Set-FactoryRunningRecord $id @($root) '' @('fixture.EXE')
    $caseRecord=Get-FactoryRunningRecord $id
    Assert (@($caseRecord.executables | Where-Object {$_}).Count -eq 1 -and $caseRecord.executables[0] -ceq 'fixture.EXE') 'EXECUTABLE_CASE_LOST'
    'INSTALLER_FAILURE_CHECKS_PASSED'
}finally{$base=Open-FactoryRunningRecordBase;try{$key=$base.OpenSubKey($script:testRoot);if($key){$key.Dispose();$base.DeleteSubKeyTree($script:testRoot,$false)}}finally{$base.Dispose()}}
