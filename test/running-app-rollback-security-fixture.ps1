param([string]$Workspace,[string]$Scratch,[string]$Helper='',[string]$Case='all')
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/RunningAppDiscovery.ps1')
if($Helper){. $Helper}else{. (Join-Path $Workspace 'powershell/RunningAppRollback.ps1')}
function Assert($Value,[string]$Name){if(-not $Value){throw $Name}}
function Get-FactoryRollbackNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
function Get-FactoryRunningNow {Get-FactoryRollbackNow}
# No storage/root/pin/trust substitutions: stock folders are inspected read-only.
if($Case -in @('all','stock')){
$programs=if($env:ProgramW6432){$env:ProgramW6432}else{$env:ProgramFiles}
Assert ((Get-FactoryRollbackArea) -ieq (Join-Path $programs 'FLYTIMP\Rollback')) 'ROLLBACK_STOCK_STORAGE_ANCESTORS_BLOCKED'
Assert (Test-FactoryRollbackRootSecurity (Get-FactoryRollbackArea)) 'ROLLBACK_STOCK_STORAGE_ANCESTORS_BLOCKED'
Assert (Test-FactoryRollbackRootSecurity $programs) 'ROLLBACK_PROGRAM_FILES_REJECTED'
Assert (Test-FactoryRollbackRootSecurity $env:SystemRoot) 'ROLLBACK_WINDOWS_REJECTED'
Assert (-not (Test-FactoryRollbackRootSecurity $env:ProgramData)) 'ROLLBACK_WRITABLE_ANCESTOR_ACCEPTED'
$pins=New-FactoryRollbackPins (Join-Path $programs '.read-only-rollback-probe') $false
try{Assert (Test-FactoryRollbackPins $pins) 'ROLLBACK_STOCK_PINS_REJECTED'}finally{$pins.Dispose()}
if($Case -eq 'stock'){'ROLLBACK_STOCK_SECURITY_PASSED';return}
}
Initialize-FactoryRollbackIo
. (Join-Path $Workspace 'test/running-app-rollback-boundary-fixture.ps1')
$fixtureRoot=Initialize-TestRollbackTrustBoundary $Scratch
Remove-Variable -Scope Script -Name FactoryRollbackTestTrustedOwnerSids
$admin=New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
$self=[Security.Principal.WindowsIdentity]::GetCurrent().User
$area=Join-Path $fixtureRoot 'area';$outside=Join-Path $fixtureRoot 'outside'
[void][IO.Directory]::CreateDirectory($outside)
[IO.File]::WriteAllText((Join-Path $outside 'keep.bin'),'untouched')
$security=New-FactoryRollbackSecurity;$security.SetOwner($admin)
Assert (Test-FactoryRollbackStorageAcl $security) 'ROLLBACK_PROTECTED_AREA_REJECTED'
$local=New-FactoryRollbackSecurity;$local.SetOwner($self)
[void][IO.Directory]::CreateDirectory($area,$local)
try{
    Assert (-not (Test-FactoryRollbackStorageSecurity $area)) 'ROLLBACK_UNTRUSTED_OWNER_ACCEPTED'
    $bad=New-FactoryRollbackSecurity;$bad.SetOwner($self)
    Assert (-not (Test-FactoryRollbackStorageSecurity $area)) 'ROLLBACK_UNTRUSTED_OWNER_ACCEPTED'
    Assert (-not ((Get-FactoryRollbackTrustCallback).Invoke($bad))) 'ROLLBACK_TRUST_CALLBACK_BYPASSED'
    $script:FactoryRollbackTestTrustedOwnerSids=@($self.Value)
    $bad=New-FactoryRollbackSecurity;$bad.SetOwner($admin)
    $bad.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')),'ReadAndExecute, Write','ContainerInherit,ObjectInherit','None','Allow')))
    Assert (-not (Test-FactoryRollbackStorageAcl $bad)) 'ROLLBACK_USERS_WRITABLE_AREA_ACCEPTED'
    $bad.SetOwner($self)
    $access=[IO.Directory]::GetAccessControl($area);$access.SetSecurityDescriptorSddlForm($bad.GetSecurityDescriptorSddlForm('Access'),'Access');[IO.Directory]::SetAccessControl($area,$access)
    Assert (-not (Test-FactoryRollbackStorageSecurity $area)) 'ROLLBACK_USERS_WRITABLE_AREA_ACCEPTED'
    Assert (-not (Test-FactoryRollbackRootSecurity $area)) 'ROLLBACK_UNSAFE_ROOT_SECURITY_BYPASSED'
    $pins=[Factory.RollbackIo]::Pin((Join-Path $area 'probe'),$false)
    try{Assert (-not (Test-FactoryRollbackPins $pins)) 'ROLLBACK_UNSAFE_PIN_CHECK_BYPASSED'}finally{$pins.Dispose()}
    [IO.Directory]::Delete($area,$false)
    [void](New-Item -ItemType Junction -Path $area -Target $outside)
    Assert (-not (Test-FactoryRollbackStorageSecurity $area)) 'ROLLBACK_AREA_JUNCTION_ACCEPTED'
    Assert ([IO.File]::Exists((Join-Path $outside 'keep.bin')) -and [IO.File]::ReadAllText((Join-Path $outside 'keep.bin')) -ceq 'untouched') 'ROLLBACK_UNSAFE_PRECREATION_RECLAIMED'
}finally{
    if([IO.Directory]::Exists($area)){
        if(([IO.File]::GetAttributes($area) -band [IO.FileAttributes]::ReparsePoint) -ne 0){[IO.Directory]::Delete($area,$false)}else{$access=[IO.Directory]::GetAccessControl($area);$access.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($self,'FullControl','ContainerInherit,ObjectInherit','None','Allow')));[IO.Directory]::SetAccessControl($area,$access)}
    }
}
'ROLLBACK_REAL_SECURITY_PASSED'
