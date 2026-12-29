param([string]$Workspace,[string]$Scratch,[string]$Holder='')
$ErrorActionPreference='Stop'
function Assert($Value,[string]$Message){if(-not $Value){throw $Message}}
function Write-ADTLogEntry {param($Message,$Severity) $script:messages+=@($Message)}
$script:messages=@()
. (Join-Path $Workspace 'powershell/RunningAppDiscovery.ps1')
. (Join-Path $Workspace 'powershell/RunningAppRollback.ps1')
. (Join-Path $Workspace 'test/running-app-rollback-boundary-fixture.ps1')
$boundary=Initialize-TestRollbackTrustBoundary $Scratch
function New-FactoryRollbackSecurity {New-TestRollbackSecurity}
$env:ProgramFiles=Join-Path $boundary 'programs';$env:ProgramW6432=$env:ProgramFiles
$env:USERPROFILE=Join-Path $boundary 'profile';$env:TEMP=Join-Path $env:USERPROFILE 'temp';$env:TMP=$env:TEMP
[void][IO.Directory]::CreateDirectory($env:TEMP,(New-FactoryRollbackSecurity))
$script:area=Join-Path $env:ProgramFiles 'FLYTIMP\Rollback'
function Get-FactoryRollbackArea {$script:area}
function Open-TestLock([string]$Kind){New-FactoryRollbackLock $script:area}
if($Holder){
    $lock=Open-TestLock $Holder
    try{[IO.File]::WriteAllText((Join-Path $boundary ($Holder+'.ready')),'ready');Start-Sleep -Seconds 20}finally{$lock.Dispose()}
    return
}
function Get-TestNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
function Get-FactoryRollbackNow {Get-TestNow}
function Get-FactoryRunningNow {Get-TestNow}
function Test-FactoryRollbackMachine {$true}
function Get-FactoryRunningProfileRoots {@()}
function Get-FactoryRunningUserFolders {@()}
function Get-FactoryRollbackFreeSpace {param($Path) 10GB}
$app=Join-Path $env:ProgramFiles 'fixture'
function Get-FactoryRunningRegistrations {param($Config,$Watch) @()}
function Get-FactoryRunningRecord {param($MarkerId) @{roots=@($app);executables=@('fixture.exe')}}
$script:FactoryInstallerFailurePolicy=@{markerId='928f65ec-9011-5db8-b0af-b8537fafddbd';context='system';signatures=(Get-Content (Join-Path $Workspace 'catalog/installer-failure-signatures.json') -Raw | ConvertFrom-Json);discovery=@{discovery=@{identities=@();profiles=@()}}}
function Get-FactoryInstallerFailurePolicy {$script:FactoryInstallerFailurePolicy}
    Assert (-not [IO.Directory]::Exists($script:area)) 'SNAPSHOT_AREA_NOT_ABSENT'
    [void][IO.Directory]::CreateDirectory($app,(New-FactoryRollbackSecurity))
    [IO.File]::WriteAllText((Join-Path $app 'fixture.exe'),'original fixture bytes')
    $snapshot=Start-FactoryRollbackSnapshot 'inno'
    try{
        Assert ([IO.Directory]::Exists($script:area) -and (Test-FactoryRollbackStorageSecurity $script:area)) 'SNAPSHOT_AREA_NOT_PROTECTED'
        Assert ($snapshot -and $snapshot.path) ('SHARED_AREA_SNAPSHOT_REFUSED '+($script:messages -join ';'))
        $manifest=Read-FactoryRollbackManifest $snapshot.path $snapshot.id (Get-FactoryRollbackLimits)
        Assert ($manifest.files.Count -eq 1 -and $manifest.files[0].size -eq 22) 'SHARED_AREA_SNAPSHOT_CHANGED'
        $copy=Join-Path $snapshot.path ('files\'+$manifest.files[0].root+'\'+$manifest.files[0].path)
        Assert ([IO.File]::ReadAllText($copy) -ceq 'original fixture bytes') 'SHARED_AREA_SNAPSHOT_BYTES_CHANGED'
    }finally{Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded}
    $acl=[IO.Directory]::GetAccessControl($script:area)
    $bad=New-FactoryRollbackSecurity
    $bad.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')),'Write','ContainerInherit,ObjectInherit','None','Allow')))
    [IO.Directory]::SetAccessControl($script:area,$bad)
    $before=[IO.Directory]::GetAccessControl($script:area).GetSecurityDescriptorSddlForm('All')
    $reason='';try{$storage=New-FactoryRollbackArea;$storage.pins.Dispose()}catch{$reason=$_.Exception.Message}
    Assert ($reason -ceq 'area-untrusted') 'SNAPSHOT_UNSAFE_AREA_NOT_PRECISELY_SKIPPED'
    Assert ([IO.Directory]::GetAccessControl($script:area).GetSecurityDescriptorSddlForm('All') -ceq $before) 'SNAPSHOT_UNSAFE_AREA_RECLAIMED'
    [IO.Directory]::SetAccessControl($script:area,$acl)
    [IO.Directory]::Delete($script:area,$false)
    $outside=Join-Path $boundary 'outside';[void][IO.Directory]::CreateDirectory($outside,(New-FactoryRollbackSecurity))
    [IO.File]::WriteAllText((Join-Path $outside 'keep.bin'),'untouched')
    [void](New-Item -ItemType Junction -Path $script:area -Target $outside)
    try{
        $reason='';try{$storage=New-FactoryRollbackArea;$storage.pins.Dispose()}catch{$reason=$_.Exception.Message}
        Assert ($reason -ceq 'area-reparse') 'SNAPSHOT_REDIRECT_NOT_PRECISELY_SKIPPED'
        Assert ([IO.File]::ReadAllText((Join-Path $outside 'keep.bin')) -ceq 'untouched') 'SNAPSHOT_REDIRECT_RECLAIMED'
    }finally{[IO.Directory]::Delete($script:area,$false)}
    $storage=New-FactoryRollbackArea;$storage.pins.Dispose()
    foreach($kind in @('optional')){
        $name='.optional.lock'
        [IO.File]::WriteAllText((Join-Path $script:area $name),'left after power loss')
        try{$lock=Open-TestLock $kind;$lock.Dispose()}catch{throw ($kind.ToUpperInvariant()+'_STALE_LOCK_BLOCKED')}
        $lock=Open-TestLock $kind
        try{
            $reason='';try{$other=Open-TestLock $kind;$other.Dispose()}catch{$reason=$_.Exception.Message}
            $expected='area-lock-contended'
            Assert ($reason -ceq $expected) ($kind.ToUpperInvariant()+'_HELD_LOCK_NOT_CONTENDED')
        }finally{$lock.Dispose()}
        Assert (-not [IO.File]::Exists((Join-Path $script:area $name))) ($kind.ToUpperInvariant()+'_LOCK_NOT_DELETE_ON_CLOSE')
        $info=New-Object Diagnostics.ProcessStartInfo;$info.FileName='powershell.exe';$info.UseShellExecute=$false;$info.CreateNoWindow=$true
        $info.Arguments='-NoProfile -NonInteractive -File "'+$PSCommandPath+'" -Workspace "'+$Workspace+'" -Scratch "'+$Scratch+'" -Holder '+$kind
        $child=[Diagnostics.Process]::Start($info)
        try{
            $clock=[Diagnostics.Stopwatch]::StartNew();$ready=Join-Path $boundary ($kind+'.ready')
            while(-not [IO.File]::Exists($ready) -and $clock.Elapsed.TotalSeconds -lt 30){Start-Sleep -Milliseconds 20}
            Assert ([IO.File]::Exists($ready)) ($kind.ToUpperInvariant()+'_HOLDER_NOT_READY')
            $reason='';try{$other=Open-TestLock $kind;$other.Dispose()}catch{$reason=$_.Exception.Message}
            Assert ($reason -ceq $expected) ($kind.ToUpperInvariant()+'_CHILD_LOCK_NOT_CONTENDED')
            $child.Kill();Assert ($child.WaitForExit(30000)) ($kind.ToUpperInvariant()+'_HOLDER_NOT_EXITED')
        }finally{if(-not $child.HasExited){$child.Kill();[void]$child.WaitForExit(30000)};$child.Dispose()}
        $lock=Open-TestLock $kind;$lock.Dispose()
    }
    'PROTECTIVE_AREA_CHECKS_PASSED'
