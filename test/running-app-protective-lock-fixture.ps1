param([string]$Workspace,[string]$Scratch,[switch]$Holder,[string]$Helper='',[string]$Logger='')
$ErrorActionPreference='Stop'
if($Helper){. $Helper}else{. (Join-Path $Workspace 'powershell/RunningAppRollback.ps1')}
function Assert($Value,[string]$Message){if(-not $Value){throw $Message}}
if($Holder){
    $handle=New-FactoryRollbackLock $Scratch
    try{[IO.File]::WriteAllText((Join-Path $Scratch 'ready'),'ready');Start-Sleep -Seconds 15}finally{$handle.Dispose()}
    return
}
# Inert installer entry point proves optional snapshot failure cannot change invocation or exit.
if($Logger){. $Logger}else{. (Join-Path $Workspace 'powershell/InstallerLogging.ps1')}
# InstallerLogging loads its shipped rollback helper; apply the requested mutant afterward.
if($Helper){. $Helper}
function Invoke-FactoryLearnedConflictGate {}
function Get-FactoryNativeLogPolicy {'none'}
function Write-ADTLogEntry {param($Message,$Severity)}
function Start-FactoryRollbackSnapshot {param($Engine) $script:FactoryRollbackBusy=$true;$null}
function Get-FactoryRollbackPreFacts {$null}
function Complete-FactoryRollbackSnapshot {param($Context,$Code,[switch]$Succeeded)}
$script:installerCalls=0;$script:installerExit=0
function Start-ADTProcess {$script:installerCalls++}
function Close-ADTSession {param($ExitCode) $script:installerExit=$ExitCode;throw 'INERT_INSTALLER_EXIT'}
try{Start-FactoryLoggedProcess 'inert.exe' '/quiet' 'unknown'}catch{if($_.Exception.Message -ne 'INERT_INSTALLER_EXIT'){throw}}
Assert ($script:installerCalls -eq 1 -and $script:installerExit -eq 0) 'OPTIONAL_INSTALLER_GATED'
# This primitive test uses ordinary scratch storage; production callers must pin/validate it first.
[void][IO.Directory]::CreateDirectory($Scratch)
# A power loss can leave an unheld file despite delete-on-close. Reopen it.
[IO.File]::WriteAllText((Join-Path $Scratch '.optional.lock'),'stale')
try{$stale=New-FactoryRollbackLock $Scratch;$stale.Dispose()}catch{throw 'OPTIONAL_STALE_LOCK_BLOCKED'}
$first=New-FactoryRollbackLock $Scratch
try{
    $reason='';try{$unexpected=New-FactoryRollbackLock $Scratch;$unexpected.Dispose()}catch{$reason=$_.Exception.Message}
    Assert ($reason -eq 'area-lock-contended') 'OPTIONAL_FILE_LOCK_NOT_EXCLUSIVE'
}finally{$first.Dispose()}
Assert (-not [IO.File]::Exists((Join-Path $Scratch '.optional.lock'))) 'OPTIONAL_LOCK_NOT_DELETE_ON_CLOSE'
$info=New-Object Diagnostics.ProcessStartInfo;$info.FileName='powershell.exe';$info.UseShellExecute=$false;$info.CreateNoWindow=$true
$info.Arguments='-NoProfile -NonInteractive -File "'+$PSCommandPath+'" -Workspace "'+$Workspace+'" -Scratch "'+$Scratch+'" -Holder'
$child=[Diagnostics.Process]::Start($info)
try{
    $clock=[Diagnostics.Stopwatch]::StartNew()
    while(-not [IO.File]::Exists((Join-Path $Scratch 'ready')) -and $clock.Elapsed.TotalSeconds -lt 30){Start-Sleep -Milliseconds 20}
    Assert ([IO.File]::Exists((Join-Path $Scratch 'ready'))) 'OPTIONAL_HOLDER_NOT_READY'
    $reason='';try{$unexpected=New-FactoryRollbackLock $Scratch;$unexpected.Dispose()}catch{$reason=$_.Exception.Message}
    Assert ($reason -eq 'area-lock-contended') 'OPTIONAL_CHILD_LOCK_NOT_EXCLUSIVE'
    $child.Kill();Assert ($child.WaitForExit(30000)) 'OPTIONAL_HOLDER_NOT_EXITED'
}finally{if(-not $child.HasExited){$child.Kill();[void]$child.WaitForExit(30000)};$child.Dispose()}
$after=New-FactoryRollbackLock $Scratch;$after.Dispose()
$foreign=@()
try{
    foreach($name in @('Global\FLYTIMP-Rollback-area','Global\FLYTIMP-Rollback-3f2504e0-4f89-41d3-9a0c-0305e82c3301')){$mutex=New-Object Threading.Mutex($false,$name);[void]$mutex.WaitOne();$foreign+=@($mutex)}
    $after=New-FactoryRollbackLock $Scratch;$after.Dispose()
    Start-FactoryLoggedProcess 'inert.exe' '/quiet' 'unknown'
    Assert ($script:installerCalls -eq 2 -and $script:installerExit -eq 0) 'OPTIONAL_FOREIGN_MUTEX_GATED_INSTALLER'
}finally{foreach($mutex in $foreign){$mutex.ReleaseMutex();$mutex.Dispose()}}
'OPTIONAL_LOCK_CHECKS_PASSED'
