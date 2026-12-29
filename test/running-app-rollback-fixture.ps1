param([string]$Workspace,[string]$Scratch,[string]$Helper='',[string]$Case='all',[string]$CrossArea='',[string]$Logger='',[string]$UpdateHelper='')
$ErrorActionPreference='Stop'
function Assert($Value,[string]$Message){if(-not $Value){throw $Message}}
. (Join-Path $Workspace 'powershell/RunningAppDiscovery.ps1')
if($Logger){. $Logger}else{. (Join-Path $Workspace 'powershell/InstallerLogging.ps1')}
$helperPath=if($Helper){$Helper}else{Join-Path $Workspace 'powershell/RunningAppRollback.ps1'}
if(Test-Path -LiteralPath $helperPath){. $helperPath}
Assert ([bool](Get-Command Start-FactoryRollbackSnapshot -ErrorAction SilentlyContinue)) 'ROLLBACK_SNAPSHOT_NOT_CREATED'
. (Join-Path $Workspace 'test/running-app-rollback-boundary-fixture.ps1')
$script:fixtureRoot=Initialize-TestRollbackTrustBoundary $Scratch
function Get-FactoryRollbackNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
function Get-FactoryRunningNow {Get-FactoryRollbackNow}
function Get-FactoryRunningProfileRoots {@()}
function Get-FactoryRunningUserFolders {@()}
function Test-FactoryRollbackMachine {$true}
$script:area=Join-Path $script:fixtureRoot 'protected';function Get-FactoryRollbackArea {$script:area}
$script:messages=@();function Write-ADTLogEntry {param($Message,$Severity) $script:messages+=@($Message)}
function Get-FactoryInstallerNow {Get-FactoryRollbackNow}
$script:originalLimits=(Get-Command Get-FactoryRollbackLimits).ScriptBlock
$script:limits=& $script:originalLimits
function Get-FactoryRollbackLimits {$script:limits.Clone()}
$script:clockExpired=$false
$script:expireAfterCopy=$false
$script:expireOnStage=$false
$script:expiredWatch=$null
if($Case -ne 'review-capacity'){
function Get-FactoryRollbackElapsed($Watch){
    $partial=$script:expireAfterCopy -and [IO.Directory]::Exists($script:area) -and @([IO.Directory]::GetFiles($script:area,'*',[IO.SearchOption]::AllDirectories)).Count -gt 0
    $staged=$script:expireOnStage -and [IO.Directory]::Exists($script:app) -and @([IO.Directory]::GetFiles($script:app,'.factory-restore-*',[IO.SearchOption]::AllDirectories)).Count -gt 0
    if(-not $script:expiredWatch -and ($script:clockExpired -or $partial -or $staged)){$script:expiredWatch=$Watch}
    if([object]::ReferenceEquals($script:expiredWatch,$Watch)){1000}else{$Watch.Elapsed.TotalSeconds}
}
}
$script:freeSpace=10GB
function Get-FactoryRollbackFreeSpace {param($Path) $script:freeSpace}
$env:ProgramFiles=Join-Path $script:fixtureRoot 'programs';$env:ProgramW6432=$env:ProgramFiles
$env:USERPROFILE=Join-Path $script:fixtureRoot 'profile';$env:TEMP=Join-Path $env:USERPROFILE 'temp';$env:TMP=$env:TEMP
[void][IO.Directory]::CreateDirectory($env:TEMP)
$script:app=Join-Path $env:ProgramFiles 'fixture';[void][IO.Directory]::CreateDirectory($script:app)
$script:testRegistry='SOFTWARE\Classes\CLSID\{'+[guid]::NewGuid().ToString('D')+'}'
function Open-FactoryRunningRegistrationBase($View){[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,$View)}
function Get-FactoryRunningRegistrationRoot {$script:testRegistry}
$script:learnedRoots=@()
$script:recordReader=(Get-Command Get-FactoryRunningRecord).ScriptBlock
function Get-FactoryRunningRecord {param($MarkerId) @{roots=@($script:learnedRoots);executables=@('fixture.exe')}}
function Convert-FactoryProductName($Name){$Name.ToLowerInvariant()}
$script:FactoryInstallerFailurePolicy=@{markerId='928f65ec-9011-5db8-b0af-b8537fafddbd';context='system';signatures=(Get-Content (Join-Path $Workspace 'catalog/installer-failure-signatures.json') -Raw | ConvertFrom-Json);discovery=@{discovery=@{identities=@(@{name='Fixture';publisher='Fixture vendor'});profiles=@()}}}
$script:seedAlternate=$true
# File-system I/O remains real. Add only this fixture principal to the protected test area.
$script:securityFactory=(Get-Command New-FactoryRollbackSecurity).ScriptBlock
$script:storageValidator=(Get-Command Test-FactoryRollbackStorageSecurity).ScriptBlock
$script:rootValidator=(Get-Command Test-FactoryRollbackRootSecurity).ScriptBlock
function New-FactoryRollbackSecurity {New-TestRollbackSecurity}
function Set-FactoryRollbackDirectorySecurity($Path){[IO.Directory]::SetAccessControl($Path,(New-TestRollbackSecurity))}
$script:storageTrusted=$true
function Test-FactoryRollbackStorageSecurity($Path){$script:storageTrusted -and (& $script:storageValidator $Path)}
$script:rootTrusted=$true
function Test-FactoryRollbackRootSecurity($Path){($Path -ieq $script:area -or $script:rootTrusted) -and (& $script:rootValidator $Path)}
# All trust/pin spies delegate to the real implementation, including ancestor checks.
# Only trust scenarios inspect the detailed trace. Other scenarios use the real functions directly.
if($Case -like 'trust-*'){. (Join-Path $Workspace 'test/running-app-rollback-trust-spies.ps1')}
$script:copyOperation=(Get-Command Copy-FactoryRollbackFile).ScriptBlock
$script:growSource=$false
function Copy-FactoryRollbackFile($Source,$Destination,$Watch,$Seconds,$ExpectedSize=-1,$Pinned=$false){
    if($script:growSource -and $Source -ieq (Join-Path $script:app 'fixture.exe')){$script:growSource=$false;[IO.File]::AppendAllText($Source,'source changed after inventory')}
    if($script:appendTarget -and $Source -ieq $script:appendTarget){
        $wait=[Diagnostics.Stopwatch]::StartNew()
        while((New-Object IO.FileInfo($Source)).Length -le $ExpectedSize -and $wait.Elapsed.TotalSeconds -lt 30){Start-Sleep -Milliseconds 5}
        Assert ((New-Object IO.FileInfo($Source)).Length -gt $ExpectedSize) 'ROUND2_CHILD_DID_NOT_APPEND_AFTER_INVENTORY'
    }
    & $script:copyOperation $Source $Destination $Watch $Seconds $ExpectedSize $Pinned
}
$script:registryWrite=(Get-Command Write-FactoryRollbackRegistryValue).ScriptBlock
$script:failRegistryWrite=$false
function Write-FactoryRollbackRegistryValue($Key,$Value,$Limit){if($script:failRegistryWrite){throw 'Synthetic registry write failure'};& $script:registryWrite $Key $Value $Limit}
function New-Registration {
    foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){
        $base=Open-FactoryRunningRegistrationBase $view
        try{$key=$base.CreateSubKey($script:testRegistry+'\fixture');try{
            $key.SetValue('DisplayName','Fixture');$key.SetValue('Publisher','Fixture vendor');$key.SetValue('InstallLocation',$script:app)
            $key.SetValue('Version',$(if($view -eq [Microsoft.Win32.RegistryView]::Registry64){7}else{8}),[Microsoft.Win32.RegistryValueKind]::DWord)
            $key.SetValue('Binary',[byte[]]@(0,1,2,255),[Microsoft.Win32.RegistryValueKind]::Binary)
            $key.SetValue('Multi',[string[]]@('one','two'),[Microsoft.Win32.RegistryValueKind]::MultiString)
            $key.SetValue('Expanded','%ProgramFiles%\Fixture',[Microsoft.Win32.RegistryValueKind]::ExpandString)
            $key.SetValue('Large',[long]4294967297,[Microsoft.Win32.RegistryValueKind]::QWord)
            $key.SetValue('','Fixture default')
        }finally{$key.Dispose()}}finally{$base.Dispose()}
    }
    if($script:seedAlternate -and -not [Environment]::Is64BitProcess){
        $script:seedAlternate=$false
        $seed=Join-Path $script:fixtureRoot 'seed-view.ps1'
        @'
param($Root)
$base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry32)
try{$key=$base.OpenSubKey($Root+'\fixture',$true);try{$key.SetValue('Expanded','%ProgramFiles%\Fixture',[Microsoft.Win32.RegistryValueKind]::ExpandString)}finally{$key.Dispose()}}finally{$base.Dispose()}
'@ | Set-Content -LiteralPath $seed -Encoding UTF8
        & (Join-Path $env:WINDIR 'Sysnative\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -NonInteractive -File $seed -Root $script:testRegistry
        Assert ($LASTEXITCODE -eq 0) 'ROLLBACK_VIEW_SEED_FAILED'
    }
}
function Remove-Registration {foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){$base=Open-FactoryRunningRegistrationBase $view;try{$base.DeleteSubKeyTree($script:testRegistry+'\fixture',$false)}finally{$base.Dispose()}}}
function Has-Registration {foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){$base=Open-FactoryRunningRegistrationBase $view;try{$key=$base.OpenSubKey($script:testRegistry+'\fixture');try{if(-not $key){return $false}}finally{if($key){$key.Dispose()}}}finally{$base.Dispose()}};$true}
function Assert-RegistrationOriginal {
    foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){
        $base=Open-FactoryRunningRegistrationBase $view;$key=$base.OpenSubKey($script:testRegistry+'\fixture')
        try{Assert ($key.GetValue('Version') -eq $(if($view -eq [Microsoft.Win32.RegistryView]::Registry64){7}else{8})) 'ROLLBACK_REGISTRY_VIEW_MIXED'
            $expanded='%ProgramFiles%\Fixture'
            Assert (($key.GetValue('Binary') -join ',') -ceq '0,1,2,255' -and ($key.GetValue('Multi') -join ',') -ceq 'one,two' -and $key.GetValue('Large') -eq [long]4294967297 -and $key.GetValue('Expanded',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) -ceq $expanded -and $key.GetValue('') -ceq 'Fixture default') 'ROLLBACK_REGISTRY_VALUES_CHANGED'
        }finally{$key.Dispose();$base.Dispose()}
    }
}
function Reset-Fixture {
    if([IO.Directory]::Exists($script:area)){foreach($directory in [IO.Directory]::GetDirectories($script:area)){Remove-FactoryRollbackTree $directory}}
    if([IO.Directory]::Exists($script:app)){[IO.Directory]::Delete($script:app,$true)}
    [void][IO.Directory]::CreateDirectory($script:app);[void][IO.Directory]::CreateDirectory((Join-Path $script:app 'Languages'))
    foreach($file in @('fixture.exe','dependency.dll','unins000.exe','Languages\fixture.lng')){[IO.File]::WriteAllText((Join-Path $script:app $file),('original '+$file))}
    Remove-Registration;New-Registration;$script:messages=@();$script:limits=& $script:originalLimits;$script:clockExpired=$false;$script:expireAfterCopy=$false;$script:expireOnStage=$false;$script:expiredWatch=$null;$script:freeSpace=10GB
    $script:FactoryInstallerFailurePolicy.context='system';$script:learnedRoots=@()
    $script:FactoryRunningWaiting=$false;$script:FactoryRunningReason=''
}
function Take-Snapshot {Start-FactoryRollbackSnapshot 'inno'}
function Check-Skip([string]$Reason,[string]$Assertion){
    $snapshot=Take-Snapshot
    if($snapshot){Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded}
    Assert (-not $snapshot.path -and [bool]@($script:messages | Where-Object {$_ -like ('*snapshot-skipped-'+$Reason+'*')}).Count) $Assertion
    Assert (-not @([IO.Directory]::GetDirectories($script:area) | Where-Object {$_ -like '*.tmp-*'}).Count) 'ROLLBACK_PARTIAL_NOT_CLEANED'
}
function Check-SnapshotRemoved($Snapshot,[string]$Assertion){Assert (-not [IO.Directory]::Exists($Snapshot.path)) $Assertion}
$script:mutexPrefix='Global\FLYTIMP-Rollback-'
function Get-FactoryRollbackMutexName($Name){$script:mutexPrefix+$Name}
$script:failMarkerLock=$false
$script:realOptionalLock=${function:New-FactoryRollbackLock}
function New-FactoryRollbackLock($Name){if($script:failMarkerLock){throw 'area-lock-denied'};& $script:realOptionalLock $Name}
function Test-ChildCanAcquireMarker {
    $probeScript=Join-Path $script:fixtureRoot 'probe-mutex.ps1'
    @'
param($Name)
$stream=$null
try{$stream=New-Object IO.FileStream($Name,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None,1,[IO.FileOptions]::DeleteOnClose);'acquired'}catch{'busy'}finally{if($stream){$stream.Dispose()}}
'@ | Set-Content -LiteralPath $probeScript -Encoding UTF8
    $result=& powershell.exe -NoProfile -NonInteractive -File $probeScript -Name (Join-Path $script:area '.optional.lock')
    Assert ($LASTEXITCODE -eq 0) 'ROLLBACK_MUTEX_PROBE_FAILED'
    $result -ceq 'acquired'
}
function Run-DeletionInstaller {
    $installer=Join-Path $script:fixtureRoot 'delete-fixture.ps1'
    @'
param($Root,$Registry)
foreach($file in [IO.Directory]::GetFiles($Root,'*',[IO.SearchOption]::AllDirectories)){try{[IO.File]::Delete($file)}catch{}}
foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){
 $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,$view)
 try{$base.DeleteSubKeyTree($Registry+'\fixture',$false)}finally{$base.Dispose()}
}
exit 5
'@ | Set-Content -LiteralPath $installer -Encoding UTF8
    & powershell.exe -NoProfile -NonInteractive -File $installer -Root $script:app -Registry $script:testRegistry
    $LASTEXITCODE
}
function Start-LockChild([string]$Mode,[string]$Value){
    $ready=Join-Path $script:fixtureRoot ([guid]::NewGuid().ToString('N')+'.ready');$release=$ready+'.release'
    $childScript=Join-Path $script:fixtureRoot 'hold-fixture.ps1'
    @'
param($Mode,$Value,$Ready,$Release)
$lock=$null;$stream=$null;$foreign=@()
try{
 if($Mode -eq 'foreign'){foreach($name in @($Value,'Global\FLYTIMP-Rollback-area')){$item=New-Object Threading.Mutex($false,$name);[void]$item.WaitOne();$foreign+=@($item)}}
 elseif($Mode -eq 'optional'){$stream=New-Object IO.FileStream($Value,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None,1,[IO.FileOptions]::DeleteOnClose)}
 elseif($Mode -eq 'mutex'){$lock=New-Object Threading.Mutex($false,$Value);[void]$lock.WaitOne()}
 elseif($Mode -in @('writer','append')){$stream=[IO.File]::Open($Value,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))}
 elseif($Mode -eq 'locked'){$stream=[IO.File]::Open($Value,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)}
 else{$stream=[IO.File]::Open($Value,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)}
 [IO.File]::WriteAllText($Ready,'ready');$watch=[Diagnostics.Stopwatch]::StartNew()
 while(-not [IO.File]::Exists($Release) -and $watch.Elapsed.TotalSeconds -lt 30){
  if($Mode -eq 'append'){[void]$stream.Seek(0,[IO.SeekOrigin]::End);$stream.WriteByte(65);$stream.Flush()}
  Start-Sleep -Milliseconds 5
 }
}finally{foreach($item in $foreign){$item.ReleaseMutex();$item.Dispose()};if($stream){$stream.Dispose()};if($lock){$lock.ReleaseMutex();$lock.Dispose()}}
'@ | Set-Content -LiteralPath $childScript -Encoding UTF8
    $start=New-Object Diagnostics.ProcessStartInfo;$start.FileName='powershell.exe';$start.UseShellExecute=$false;$start.CreateNoWindow=$true
    $start.Arguments='-NoProfile -NonInteractive -File "'+$childScript+'" -Mode "'+$Mode+'" -Value "'+$Value+'" -Ready "'+$ready+'" -Release "'+$release+'"'
    $process=[Diagnostics.Process]::Start($start);$watch=[Diagnostics.Stopwatch]::StartNew()
    while(-not [IO.File]::Exists($ready) -and $watch.Elapsed.TotalSeconds -lt 30){Start-Sleep -Milliseconds 20}
    Assert ([IO.File]::Exists($ready)) 'ROLLBACK_CHILD_NOT_READY'
    @{process=$process;release=$release}
}
function Release-Child($Child){[IO.File]::WriteAllText($Child.release,'release');Assert ($Child.process.WaitForExit(30000)) 'ROLLBACK_CHILD_DID_NOT_EXIT';$Child.process.Dispose()}
try{
    if($Case -like 'trust-*'){
        . (Join-Path $Workspace 'test/running-app-rollback-trust-cases.ps1')
        return
    }
    # Inspect a real protected directory; restore fixture access before cleanup.
    $descriptor=& $script:securityFactory;$descriptor.SetOwner((New-Object Security.Principal.SecurityIdentifier('S-1-5-18')))
    $users=New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')
    $descriptor.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($users,'CreateDirectories','Allow')))
    Assert (Test-FactoryRollbackDirectoryAcl $descriptor) 'ROLLBACK_NORMAL_ANCESTOR_ACL_REFUSED'
    $descriptor.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($users,'WriteData','Allow')))
    Assert (-not (Test-FactoryRollbackDirectoryAcl $descriptor)) 'ROLLBACK_REPARSE_WRITE_ACL_ACCEPTED'
    foreach($right in @('GW','GA')){$generic=New-Object Security.AccessControl.DirectorySecurity;$generic.SetSecurityDescriptorSddlForm(('O:SYG:SYD:(A;;'+$right+';;;BU)'));Assert (-not (Test-FactoryRollbackDirectoryAcl $generic)) 'ROLLBACK_GENERIC_WRITE_ACL_ACCEPTED'}
    $probe=Join-Path $script:fixtureRoot 'acl-probe';$security=& $script:securityFactory;$security.SetOwner(([Security.Principal.WindowsIdentity]::GetCurrent().User))
    [void][IO.Directory]::CreateDirectory($probe,$security)
    try{
        $actual=[IO.Directory]::GetAccessControl($probe)
        $allowed=@($actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object {$_.AccessControlType -eq 'Allow'} | ForEach-Object {$_.IdentityReference.Value} | Sort-Object -Unique)
        Assert ($actual.AreAccessRulesProtected -and ($allowed -join ',') -ceq 'S-1-5-18,S-1-5-32-544') 'ROLLBACK_STORAGE_ACL_NOT_RESTRICTED'
        $actual.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-1-0')),'Write','Allow')))
        [IO.Directory]::SetAccessControl($probe,$actual)
        Assert (-not (& $script:storageValidator $probe)) 'ROLLBACK_STORAGE_DACL_NOT_VALIDATED'
    }finally{$access=[IO.Directory]::GetAccessControl($probe);$access.SetSecurityDescriptorSddlForm((New-TestRollbackSecurity).GetSecurityDescriptorSddlForm('Access'),'Access');[IO.Directory]::SetAccessControl($probe,$access)}
    New-Registration
    if($Case -like 'review-damage-*'){
        Reset-Fixture;$scenario=$Case.Substring('review-damage-'.Length)
        if($UpdateHelper){. $UpdateHelper}else{. (Join-Path $Workspace 'powershell/UpdateResilience.ps1')}
        function Get-FactoryUpdateNow {Get-FactoryRollbackNow}
        function Open-FactoryRunningRecordBase {[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)}
        function Get-FactoryRunningRegistryRoot {$script:testRegistry+'\Learned'}
        function Set-FactoryRunningRecordAcl {param($Key)}
        ${function:Get-FactoryRunningRecord}=$script:recordReader
        Set-FactoryRunningRecord $script:FactoryInstallerFailurePolicy.markerId @($script:app) '' @()
        $script:FactoryUpdateRegistryRootForTests=$script:testRegistry+'\Health'
        $script:FactoryUpdateResilience=@{markerId=$script:FactoryInstallerFailurePolicy.markerId;context='user';returnCodes=@(@{returnCode=0;type='success'},@{returnCode=1618;type='retry'})}
        if($scenario -eq 'skipped-retry'){$script:FactoryUpdateResilience.returnCodes+=@(@{returnCode=5;type='retry'})}
        if($scenario -eq 'user'){$script:FactoryInstallerFailurePolicy.context='user'}
        if($scenario -eq 'overcap'){foreach($i in 4..5000){[IO.File]::WriteAllText((Join-Path $script:app ('bounded-'+$i+'.bin')),'x')}}
        $script:session=[pscustomobject]@{DeploymentType='Install';InstallName='Fixture';AppName='Fixture';AppVersion='2.0';DirSupportFiles=$Scratch}
        $script:closed=0;$script:session | Add-Member ScriptMethod GetExitCode {$script:closed}
        function Get-ADTSession {$script:session}
        function Get-ADTConfig {@{Toolkit=@{LogPath=(Join-Path $script:fixtureRoot 'logs')};UI=@{DefaultExitCode=1602;DeferExitCode=1602}}}
        function Close-ADTSession {param($ExitCode) $script:closed=$ExitCode;throw 'FIXTURE_CLOSED'}
        function Get-FactoryRunningCandidates {@()}
        if($scenario -in @('user','overcap')){
            $script:learningCalls=0;$script:realLearning=${function:Save-FactoryInstallerConflict}
            function Save-FactoryInstallerConflict($Policy,$Match){$script:learningCalls++;& $script:realLearning $Policy $Match}
            $script:realFacts=${function:Get-FactoryRollbackPreFacts}
            function Get-FactoryRollbackPreFacts {$script:boundedPreFacts=& $script:realFacts;$script:boundedPreFacts}
        }
        if($scenario -in @('skipped','skipped-retry','count-only','registration-only','executable-only')){$script:limits.Bytes=1}
        if($scenario -eq 'executable-only'){[IO.File]::WriteAllText((Join-Path $script:app 'extra.bin'),'survivor')}
        if($scenario -eq 'partial'){foreach($i in 1..6){[IO.File]::WriteAllText((Join-Path $script:app ('extra'+$i+'.bin')),'snapshot contents')}}
        if($scenario -eq 'partial'){
            $script:realFacts=${function:Get-FactoryRollbackPreFacts}
            function Get-FactoryRollbackPreFacts {$script:partialPreFacts=& $script:realFacts;$script:partialPreFacts}
        }
        if($scenario -eq 'without-snapshot'){function Start-FactoryRollbackSnapshot {$script:FactoryRollbackBusy=$false}}
        if($scenario -eq 'unknown'){function Get-FactoryRollbackPreFacts {@{complete=$false;roots=@();registration=@();executables=@();count=0}}}
        function Start-ADTProcess {
            [CmdletBinding()]param($FilePath,$ArgumentList,[switch]$ExitOnProcessFailure)
            if($ArgumentList -match '/LOG="([^"]+)"'){
                $text='Dest filename: '+(Join-Path $script:app 'fixture.exe')+"`r`nDeleteFile: The existing file appears to be in use (5). Retrying.`r`nDefaulting to Abort for suppressed message box`r`nRolling back changes."
                [IO.File]::WriteAllText($Matches[1],$text)
            }
            if($scenario -eq 'failed'){
                $file=Join-Path $script:area ($script:FactoryInstallerFailurePolicy.markerId+'\files\0\fixture.exe');$bytes=[IO.File]::ReadAllBytes($file);$bytes[0]=$bytes[0] -bxor 1;[IO.File]::WriteAllBytes($file,$bytes)
            }
            if($scenario -eq 'partial'){
                $file=Join-Path $script:area ($script:FactoryInstallerFailurePolicy.markerId+'\files\0\dependency.dll');$bytes=[IO.File]::ReadAllBytes($file);$bytes[0]=$bytes[0] -bxor 1;[IO.File]::WriteAllBytes($file,$bytes)
            }
            if($scenario -eq 'count-only'){[IO.File]::Delete((Join-Path $script:app 'dependency.dll'));[IO.File]::Delete((Join-Path $script:app 'Languages\fixture.lng'))}
            elseif($scenario -eq 'registration-only'){Remove-Registration}
            elseif($scenario -eq 'executable-only'){[IO.File]::Delete((Join-Path $script:app 'fixture.exe'))}
            elseif($scenario -notin @('none','unknown','user','overcap')){[void](Run-DeletionInstaller)}
            $errorRecord=New-Object Management.Automation.ErrorRecord (New-Object Runtime.InteropServices.ExternalException('Synthetic installer failure',5)),'ProcessExitCodeError','InvalidResult',([pscustomobject]@{ExitCode=5})
            $PSCmdlet.ThrowTerminatingError($errorRecord)
        }
        try{Start-FactoryLoggedProcess -FilePath (Join-Path $script:fixtureRoot 'inert.exe') -Engine inno}catch{Assert ($_.Exception.Message -eq 'FIXTURE_CLOSED') 'DAMAGE_NATIVE_EXCEPTION_CHANGED'}
        if($scenario -eq 'partial'){
            $post=Test-FactoryRollbackDamage $script:partialPreFacts
            Assert ($post.complete -and -not $post.damaged) 'DAMAGE_PARTIAL_THRESHOLD_PRECONDITION'
            $repair=@($script:messages | Where-Object {$_ -like 'FACTORY_OUTCOME *'} | ForEach-Object {$_.Substring(16) | ConvertFrom-Json} | Where-Object {$_.reason -eq 'snapshot-deletion-damage'})
            Assert ($repair.Count -eq 1 -and $repair[0].restored -eq 9 -and $repair[0].failed -eq 1 -and -not $repair[0].verified -and [IO.File]::Exists((Join-Path $script:app 'fixture.exe')) -and -not [IO.File]::Exists((Join-Path $script:app 'dependency.dll'))) 'DAMAGE_PARTIAL_REPAIR_PRECONDITION'
        }
        $unrepaired=$scenario -in @('skipped','skipped-retry','failed','partial','without-snapshot','count-only','registration-only','executable-only')
        $nativeFailure=$unrepaired -or $scenario -in @('unknown','user','overcap')
        if($scenario -in @('user','overcap')){Assert (-not $script:boundedPreFacts.complete) 'ROUND2_UNCERTAIN_FACTS_BECAME_COMPLETE'}
        if($scenario -eq 'overcap'){Assert ($script:boundedPreFacts.count -le 5000 -and [bool]@($script:messages | Where-Object {$_ -like '*snapshot-skipped-file-count-cap*'}).Count) 'ROUND2_OVER_CAP_NOT_EXERCISED'}
        Assert ($script:closed -eq $(if($nativeFailure){5}else{1602})) ('DAMAGE_EXIT_'+$scenario)
        Complete-FactoryUpdateResilience
        $marker=Get-FactoryUpdateMarker $script:FactoryInstallerFailurePolicy.markerId 'user' $script:FactoryUpdateRegistryRootForTests
        if($nativeFailure){Assert ($marker.State -eq 'failed' -and $marker.LastExitCode -eq 5 -and $marker.Attempts -eq 1) ('DAMAGE_MARKER_'+$scenario)}
        else{Assert ($null -eq $marker) ('DAMAGE_WAIT_CREATED_FAILURE_'+$scenario)}
        if($scenario -eq 'user'){Assert ($script:learningCalls -eq 1 -and -not @((Get-FactoryRunningRecord $script:FactoryInstallerFailurePolicy.markerId).executables).Count) 'ROUND2_USER_LEARNING_GUARDS_BYPASSED'}
        else{Assert ((Get-FactoryRunningRecord $script:FactoryInstallerFailurePolicy.markerId).executables -contains 'fixture.exe') ('DAMAGE_LEARNING_'+$scenario)}
        if($scenario -eq 'overcap'){Assert ($script:learningCalls -eq 1) 'ROUND2_OVER_CAP_LEARNING_NOT_REQUESTED'}
        $outcomes=@($script:messages | Where-Object {$_ -like 'FACTORY_OUTCOME *'} | ForEach-Object {$_.Substring(16) | ConvertFrom-Json})
        $native=@($outcomes | Where-Object {$_.reason -eq 'application-in-use'} | Select-Object -Last 1)
        Assert ($native.Count -eq 1 -and $native[0].damage -eq $(if($unrepaired){'damage-unrepaired'}elseif($scenario -in @('unknown','user','overcap')){'damage-unverified'}elseif($scenario -eq 'repaired'){'repaired'}else{'none'})) ('DAMAGE_OUTCOME_'+$scenario)
        'ROLLBACK_REVIEW_DAMAGE_PASSED';return
    }
    if($Case -eq 'review-nested'){
        Reset-Fixture;$script:learnedRoots=@(Join-Path $script:app 'bin');[void][IO.Directory]::CreateDirectory($script:learnedRoots[0])
        $snapshot=Take-Snapshot
        try{Assert ($snapshot.path -and @((Read-FactoryRollbackManifest $snapshot.path $snapshot.id (Get-FactoryRollbackLimits)).roots).Count -eq 1) 'ROLLBACK_NESTED_ROOTS_DISABLED_PROTECTION'}finally{Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded}
        'ROLLBACK_REVIEW_NESTED_PASSED';return
    }
    if($Case -eq 'review-writer'){
        foreach($mode in @('writer','locked')){
            Reset-Fixture;$log=Join-Path $script:app 'activity.log';[IO.File]::WriteAllText($log,'live application data');$child=Start-LockChild $mode $log
            try{
                $snapshot=Take-Snapshot;Assert $snapshot.path 'ROLLBACK_WRITER_DISABLED_SNAPSHOT'
                $manifest=Read-FactoryRollbackManifest $snapshot.path $snapshot.id (Get-FactoryRollbackLimits)
                if($mode -eq 'writer'){Assert (@($manifest.files | Where-Object {$_.path -ceq 'activity.log'}).Count -eq 1) 'ROLLBACK_WRITABLE_FILE_NOT_COPIED'}
                else{Assert ($manifest.skippedUnreadable -eq 1 -and -not @($manifest.files | Where-Object {$_.path -ceq 'activity.log'}).Count) 'ROLLBACK_UNREADABLE_FILE_NOT_SKIPPED'}
                Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded
            }finally{Release-Child $child}
        }
        Reset-Fixture;[IO.File]::Delete((Join-Path $script:app 'fixture.exe'));Check-Skip 'required-executable-missing' 'ROLLBACK_MISSING_MAIN_ACCEPTED'
        'ROLLBACK_REVIEW_WRITER_PASSED';return
    }
    if($Case -eq 'round2-changing'){
        foreach($name in @('activity.log','fixture.exe')){
            Reset-Fixture;$script:appendTarget=Join-Path $script:app $name
            if(-not [IO.File]::Exists($script:appendTarget)){[IO.File]::WriteAllText($script:appendTarget,'live log')}
            $child=Start-LockChild 'append' $script:appendTarget;$snapshot=$null
            try{
                $snapshot=Take-Snapshot
                if($name -eq 'activity.log'){
                    Assert ([bool]$snapshot.path) 'ROUND2_GROWING_LOG_ABORTED_SNAPSHOT'
                    $manifest=Read-FactoryRollbackManifest $snapshot.path $snapshot.id (Get-FactoryRollbackLimits)
                    Assert ($manifest.skippedUnreadable -eq 1 -and @($manifest.skippedFiles).Count -eq 1 -and $manifest.skippedFiles[0].path -ceq 'activity.log' -and $manifest.skippedFiles[0].reason -ceq 'source-changed' -and -not @($manifest.files | Where-Object {$_.path -ceq 'activity.log'}).Count) 'ROUND2_GROWING_LOG_NOT_RECORDED'
                    Assert (-not [IO.File]::Exists((Join-Path $snapshot.path 'files\0\activity.log'))) 'ROUND2_CHANGED_PARTIAL_COPY_RETAINED'
                }else{
                    Assert (-not $snapshot.path -and [bool]@($script:messages | Where-Object {$_ -like '*snapshot-skipped-source-changed*'}).Count) 'ROUND2_GROWING_EXECUTABLE_ACCEPTED'
                }
            }finally{Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded;Release-Child $child;$script:appendTarget=$null}
        }
        'ROUND2_CHANGING_PASSED';return
    }
    if($Case -eq 'round2-leftover'){
        foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){
            Reset-Fixture
            $snapshot=Take-Snapshot;$snapshot.mutex.Dispose();$snapshot.mutex=$null;$snapshot.areaPins.Dispose();$snapshot.areaPins=$null
            [IO.File]::Delete((Join-Path $script:app 'unins000.exe'));[IO.File]::WriteAllText((Join-Path $script:app 'unins001.exe'),'new version uninstaller')
            [void][IO.Directory]::CreateDirectory((Join-Path $script:app 'bin'));[IO.File]::Move((Join-Path $script:app 'dependency.dll'),(Join-Path $script:app 'bin\dependency.dll'))
            Remove-Registration
            $base=Open-FactoryRunningRegistrationBase $view;$key=$base.CreateSubKey($script:testRegistry+'\fixture-v2')
            try{$key.SetValue('DisplayName','Fixture');$key.SetValue('Publisher','Fixture vendor');$key.SetValue('InstallLocation',$script:app);$key.SetValue('Version',99)}finally{$key.Dispose();$base.Dispose()}
            $fresh=Take-Snapshot
            try{
                Assert (-not [IO.File]::Exists((Join-Path $script:app 'unins000.exe')) -and -not [IO.File]::Exists((Join-Path $script:app 'dependency.dll'))) 'ROUND2_NEW_KEY_INJECTED_FILES'
                Assert (-not (Has-Registration)) 'ROUND2_NEW_KEY_RECREATED_OLD_REGISTRATION'
                Assert (-not $fresh.path -and [bool]@($script:messages | Where-Object {$_ -like '*snapshot-registration-new-identity-key*'}).Count) 'ROUND2_NEW_KEY_NOT_REFUSED'
                $base=Open-FactoryRunningRegistrationBase $view;$key=$base.OpenSubKey($script:testRegistry+'\fixture-v2')
                try{Assert ($key -and $key.GetValue('Version') -eq 99) 'ROUND2_NEW_KEY_MODIFIED'}finally{if($key){$key.Dispose()};$base.Dispose()}
            }finally{
                Complete-FactoryRollbackSnapshot $fresh 0 -Succeeded
                $base=Open-FactoryRunningRegistrationBase $view;try{$base.DeleteSubKeyTree($script:testRegistry+'\fixture-v2',$false)}finally{$base.Dispose()}
            }
        }
        Reset-Fixture;$snapshot=Take-Snapshot;$snapshot.mutex.Dispose();$snapshot.mutex=$null;$snapshot.areaPins.Dispose();$snapshot.areaPins=$null
        [void](Run-DeletionInstaller)
        $base=Open-FactoryRunningRegistrationBase ([Microsoft.Win32.RegistryView]::Registry64);$key=$base.CreateSubKey($script:testRegistry+'\unrelated')
        try{$key.SetValue('DisplayName','Unrelated');$key.SetValue('Publisher','Other vendor')}finally{$key.Dispose();$base.Dispose()}
        $context=@{id=$snapshot.id;path=$snapshot.path;verifyRegistration=$true}
        Assert (Restore-FactoryRollbackSnapshot $context 5) 'ROUND2_CONSISTENT_LEFTOVER_NOT_RESTORED'
        Assert ((Has-Registration) -and [IO.File]::ReadAllText((Join-Path $script:app 'dependency.dll')) -ceq 'original dependency.dll') 'ROUND2_CONSISTENT_LEFTOVER_BYTES'
        Assert-RegistrationOriginal
        Complete-FactoryRollbackSnapshot $context 0 -Succeeded
        'ROUND2_LEFTOVER_PASSED';return
    }
    if($Case -eq 'review-leftover'){
        Reset-Fixture;[void][IO.Directory]::CreateDirectory((Join-Path $script:app 'bin'))
        $snapshot=Take-Snapshot;$snapshot.mutex.Dispose();$snapshot.mutex=$null;$snapshot.areaPins.Dispose();$snapshot.areaPins=$null
        [IO.File]::Delete((Join-Path $script:app 'unins000.exe'));[IO.File]::Move((Join-Path $script:app 'dependency.dll'),(Join-Path $script:app 'bin\dependency.dll'))
        foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){$base=Open-FactoryRunningRegistrationBase $view;$key=$base.OpenSubKey($script:testRegistry+'\fixture',$true);$key.SetValue('Version',99);$key.Dispose();$base.Dispose()}
        $fresh=Take-Snapshot
        try{Assert (-not [IO.File]::Exists((Join-Path $script:app 'unins000.exe')) -and -not [IO.File]::Exists((Join-Path $script:app 'dependency.dll'))) 'ROLLBACK_STALE_VERSION_FILES_INJECTED'}finally{Complete-FactoryRollbackSnapshot $fresh 0 -Succeeded}
        'ROLLBACK_REVIEW_LEFTOVER_PASSED';return
    }
    if($Case -eq 'review-capacity'){
        Reset-Fixture
        for($i=4;$i -lt 5000;$i++){[IO.File]::WriteAllText((Join-Path $script:app ('file-'+$i+'.bin')),'bounded fixture bytes')}
        $script:guardCalls=0;$script:guardBuilder=(Get-Command New-FactoryRunningRootGuard).ScriptBlock
        function New-FactoryRunningRootGuard {$script:guardCalls++;& $script:guardBuilder}
        $watch=[Diagnostics.Stopwatch]::StartNew();$snapshot=Take-Snapshot
        Assert ($script:guardCalls -le 3) 'ROLLBACK_GUARD_REBUILT_PER_FILE'
        Assert ($snapshot.path -and $watch.Elapsed.TotalSeconds -lt 20) 'ROLLBACK_5000_FILE_SNAPSHOT_TIME_STARVED'
        $snapshotMilliseconds=$watch.ElapsedMilliseconds
        Assert (@((Read-FactoryRollbackManifest $snapshot.path $snapshot.id (Get-FactoryRollbackLimits)).files).Count -eq 5000) 'ROLLBACK_5000_FILE_CAP_CHANGED'
        [IO.Directory]::Delete($script:app,$true);Remove-Registration;$watch.Restart();Complete-FactoryRollbackSnapshot $snapshot 5
        Assert ($watch.Elapsed.TotalSeconds -lt 20 -and [IO.File]::Exists((Join-Path $script:app 'file-4999.bin')) -and (Has-Registration)) 'ROLLBACK_5000_FILE_RESTORE_TIME_STARVED'
        Assert ($script:guardCalls -le 5) 'ROLLBACK_GUARD_REBUILT_PER_FILE'
        Write-Output ('ROLLBACK_CAPACITY snapshotMs='+$snapshotMilliseconds+' restoreAndCleanupMs='+$watch.ElapsedMilliseconds+' guardCalls='+$script:guardCalls)
        'ROLLBACK_REVIEW_CAPACITY_PASSED';return
    }
    [IO.File]::WriteAllText((Join-Path $script:app 'fixture.exe'),'original executable')
    [void][IO.Directory]::CreateDirectory((Join-Path $script:app 'Languages'))
    [IO.File]::WriteAllText((Join-Path $script:app 'Languages\fixture.lng'),'original language')
    $snapshot=Start-FactoryRollbackSnapshot 'inno'
    Assert ([bool]$snapshot) 'ROLLBACK_SNAPSHOT_NOT_CREATED'
    [IO.File]::Delete((Join-Path $script:app 'fixture.exe'));[IO.File]::Delete((Join-Path $script:app 'Languages\fixture.lng'));Remove-Registration
    Complete-FactoryRollbackSnapshot $snapshot 5
    Assert ([IO.File]::ReadAllText((Join-Path $script:app 'fixture.exe')) -ceq 'original executable') 'ROLLBACK_EXECUTABLE_NOT_RESTORED'
    Assert ([IO.File]::ReadAllText((Join-Path $script:app 'Languages\fixture.lng')) -ceq 'original language') 'ROLLBACK_DEPENDENCY_NOT_RESTORED'
    Assert (Has-Registration) 'ROLLBACK_REGISTRATION_NOT_RESTORED'
    Assert-RegistrationOriginal
    Check-SnapshotRemoved $snapshot 'ROLLBACK_REPAIRED_SNAPSHOT_RETAINED'

    # Pinning the parent prevents directory replacement during a file operation.
    Reset-Fixture;Initialize-FactoryRollbackIo;$pins=[Factory.RollbackIo]::Pin((Join-Path $script:app 'fixture.exe'),$false)
    try{$renamed=$false;try{[IO.Directory]::Move($script:app,$script:app+'-moved');$renamed=$true}catch{};Assert (-not $renamed) 'ROLLBACK_DIRECTORY_RACE_NOT_PINNED'}finally{$pins.Dispose()}
    $denied=Join-Path $script:fixtureRoot 'untrusted-parent\child\file.bin';$rejected=$false
    try{$pins=[Factory.RollbackIo]::Pin($denied,$true,[Func[Security.AccessControl.DirectorySecurity,bool]]{param($Acl) $false},$null);$pins.Dispose()}catch{$rejected=$true}
    Assert ($rejected -and -not [IO.Directory]::Exists((Join-Path $script:fixtureRoot 'untrusted-parent'))) 'ROLLBACK_UNTRUSTED_PARENT_USED_BEFORE_VALIDATION'

    # Faithful deletion rollback: an independent child keeps one image loaded/open.
    Reset-Fixture;$child=Start-LockChild 'file' (Join-Path $script:app 'fixture.exe')
    try{
        $snapshot=Take-Snapshot;Assert ([bool]$snapshot) 'ROLLBACK_LOCKED_SOURCE_NOT_COPIED'
        $manifest=Get-Content (Join-Path $snapshot.path 'manifest.json') -Raw | ConvertFrom-Json
        $code=Run-DeletionInstaller
        Assert ($code -eq 5 -and [IO.File]::Exists((Join-Path $script:app 'fixture.exe')) -and -not [IO.File]::Exists((Join-Path $script:app 'dependency.dll')) -and -not (Has-Registration)) 'ROLLBACK_DELETION_STANDIN_NOT_FAITHFUL'
        Complete-FactoryRollbackSnapshot $snapshot $code
        foreach($entry in $manifest.files){Assert ((Get-FactoryRollbackHash (Join-Path $script:app $entry.path)) -ceq $entry.hash) 'ROLLBACK_DELETED_FILE_NOT_IDENTICAL'}
        Assert ($code -eq 5 -and (Has-Registration) -and @($script:messages | Where-Object {$_ -like '*"exitCode":5*"updated":false*'}).Count) 'ROLLBACK_FAILURE_MASKED'
    }finally{Release-Child $child}

    Reset-Fixture
    function Get-ADTConfig {@{Toolkit=@{LogPath=(Join-Path $script:fixtureRoot 'logs')}}}
    function Get-ADTSession {@{InstallName='Fixture'}}
    function Get-FactoryRunningCandidates {@()}
    $script:closed=0
    $script:starts=0
    function Close-ADTSession {param($ExitCode) $script:closed=$ExitCode;throw 'FIXTURE_CLOSED'}
    function Start-ADTProcess {
        [CmdletBinding()]param($FilePath,$ArgumentList,[switch]$ExitOnProcessFailure)
        $script:starts++
        $code=Run-DeletionInstaller
        $errorRecord=New-Object Management.Automation.ErrorRecord (New-Object Runtime.InteropServices.ExternalException('Synthetic installer failure',$code)),'ProcessExitCodeError','InvalidResult',([pscustomobject]@{ExitCode=$code})
        $PSCmdlet.ThrowTerminatingError($errorRecord)
    }
    try{Start-FactoryLoggedProcess -FilePath (Join-Path $script:fixtureRoot 'inert.exe') -Engine inno}catch{Assert ($_.Exception.Message -eq 'FIXTURE_CLOSED') 'ROLLBACK_NATIVE_FAILURE_NOT_PRESERVED'}
    Assert ($script:closed -eq 5 -and [IO.File]::Exists((Join-Path $script:app 'fixture.exe')) -and (Has-Registration)) 'ROLLBACK_NATIVE_EXIT_CHANGED'
    Reset-Fixture;$script:limits.Bytes=1;$script:closed=0
    try{Start-FactoryLoggedProcess -FilePath (Join-Path $script:fixtureRoot 'inert.exe') -Engine inno}catch{Assert ($_.Exception.Message -eq 'FIXTURE_CLOSED') 'ROLLBACK_CAP_NATIVE_FAILURE_NOT_PRESERVED'}
    Assert ($script:closed -eq 5 -and -not [IO.File]::Exists((Join-Path $script:app 'fixture.exe')) -and -not (Has-Registration) -and @($script:messages | Where-Object {$_ -like '*snapshot-skipped-byte-cap*'}).Count) 'ROLLBACK_CAP_OFF_BEHAVIOR_CHANGED'
    Reset-Fixture;$script:limits.Bytes=1;$skipped=Take-Snapshot
    try{Assert (-not $skipped.path -and -not (Test-ChildCanAcquireMarker)) 'ROLLBACK_SKIPPED_SNAPSHOT_RELEASED_LOCK'}finally{Complete-FactoryRollbackSnapshot $skipped 5}
    Assert (Test-ChildCanAcquireMarker) 'ROLLBACK_SKIPPED_SNAPSHOT_LEAKED_LOCK'
    Reset-Fixture;$script:limits.Bytes=1;$child=Start-LockChild 'file' (Join-Path $script:app 'fixture.exe')
    try{
        $skipped=Take-Snapshot;$code=Run-DeletionInstaller;Complete-FactoryRollbackSnapshot $skipped $code
        Assert ($code -eq 5 -and [IO.File]::Exists((Join-Path $script:app 'fixture.exe')) -and -not [IO.File]::Exists((Join-Path $script:app 'dependency.dll')) -and -not (Has-Registration) -and @($script:messages | Where-Object {$_ -like '*snapshot-skipped-byte-cap*'}).Count) 'ROLLBACK_CAPPED_LOCKED_STANDIN_CHANGED'
    }finally{Release-Child $child}
    Reset-Fixture;$script:failMarkerLock=$true;$before=$script:starts;$script:closed=0
    try{try{Start-FactoryLoggedProcess -FilePath (Join-Path $script:fixtureRoot 'inert.exe') -Engine inno}catch{Assert ($_.Exception.Message -eq 'FIXTURE_CLOSED') 'ROLLBACK_LOCK_FAILURE_NOT_PRESERVED'}}finally{$script:failMarkerLock=$false}
    Assert ($script:starts -eq ($before+1) -and $script:closed -eq 5) 'ROLLBACK_LOCK_FAILURE_GATED_INSTALLER'

    Reset-Fixture;$snapshot=Take-Snapshot
    [IO.File]::WriteAllText((Join-Path $script:app 'fixture.exe'),'modified survivor');[IO.File]::Delete((Join-Path $script:app 'dependency.dll'));Remove-Registration
    Assert ([IO.File]::ReadAllText((Join-Path $snapshot.path 'files\0\fixture.exe')) -ceq 'original fixture.exe') 'ROLLBACK_SNAPSHOT_NOT_INDEPENDENT'
    Complete-FactoryRollbackSnapshot $snapshot 5
    Assert ([IO.File]::ReadAllText((Join-Path $script:app 'fixture.exe')) -ceq 'modified survivor') 'ROLLBACK_EXISTING_OVERWRITTEN'

    Reset-Fixture;[IO.File]::WriteAllText((Join-Path $script:app 'SetupManager.exe'),'main executable');$snapshot=Take-Snapshot
    [IO.File]::Delete((Join-Path $script:app 'SetupManager.exe'));Complete-FactoryRollbackSnapshot $snapshot 5
    Assert ([IO.File]::Exists((Join-Path $script:app 'SetupManager.exe'))) 'ROLLBACK_MAIN_EXECUTABLE_MISSED'

    Reset-Fixture;$snapshot=Take-Snapshot
    Remove-Registration
    $base=Open-FactoryRunningRegistrationBase ([Microsoft.Win32.RegistryView]::Registry64);$key=$base.CreateSubKey($script:testRegistry+'\fixture');$key.SetValue('Version',99,[Microsoft.Win32.RegistryValueKind]::DWord);$key.Dispose();$base.Dispose()
    [IO.File]::Delete((Join-Path $script:app 'fixture.exe'));Complete-FactoryRollbackSnapshot $snapshot 5
    $base=Open-FactoryRunningRegistrationBase ([Microsoft.Win32.RegistryView]::Registry64);$key=$base.OpenSubKey($script:testRegistry+'\fixture');try{Assert ($key.GetValue('Version') -eq 99) 'ROLLBACK_EXISTING_REGISTRATION_OVERWRITTEN'}finally{$key.Dispose();$base.Dispose()}


    Reset-Fixture;$snapshot=Take-Snapshot;Remove-Registration;$script:failRegistryWrite=$true
    Complete-FactoryRollbackSnapshot $snapshot 5;$script:failRegistryWrite=$false
    Assert ([IO.Directory]::Exists($snapshot.path) -and @($script:messages | Where-Object {$_ -like '*"failed":2*'}).Count) 'ROLLBACK_PARTIAL_REGISTRATION_REPORTED_SUCCESS'
    $retry=Take-Snapshot
    Assert (-not $retry.path -and [IO.Directory]::Exists($snapshot.path) -and @($script:messages | Where-Object {$_ -like '*snapshot-registration-mismatch*'}).Count) 'ROLLBACK_PARTIAL_REGISTRATION_BACKUP_LOST'
    Complete-FactoryRollbackSnapshot $retry 5
    Assert ([IO.Directory]::Exists($snapshot.path)) 'ROLLBACK_PARTIAL_REGISTRATION_BACKUP_LOST'

    Reset-Fixture;$snapshot=Take-Snapshot
    [IO.File]::Delete((Join-Path $script:app 'fixture.exe'));[void][IO.Directory]::CreateDirectory((Join-Path $script:app 'fixture.exe'))
    Complete-FactoryRollbackSnapshot $snapshot 5
    Assert ([IO.Directory]::Exists($snapshot.path) -and @($script:messages | Where-Object {$_ -like '*"verified":false*'}).Count) 'ROLLBACK_DIRECTORY_CONFLICT_MASKED'

    Reset-Fixture;$snapshot=Take-Snapshot
    $corruptPath=Join-Path $snapshot.path 'files\0\fixture.exe';$bytes=[IO.File]::ReadAllBytes($corruptPath);$bytes[0]=$bytes[0] -bxor 1;[IO.File]::WriteAllBytes($corruptPath,$bytes);[IO.File]::Delete((Join-Path $script:app 'fixture.exe'))
    Complete-FactoryRollbackSnapshot $snapshot 5
    Assert (-not [IO.File]::Exists((Join-Path $script:app 'fixture.exe')) -and @($script:messages | Where-Object {$_ -like '*"failed":1*'}).Count) 'ROLLBACK_HASH_CHECK_SKIPPED'
    Assert ([IO.Directory]::Exists($snapshot.path)) 'ROLLBACK_HASH_BACKUP_DISCARDED'
    Reset-Fixture;$snapshot=Take-Snapshot;[IO.File]::Delete((Join-Path $script:app 'fixture.exe'));$script:expireOnStage=$true
    Complete-FactoryRollbackSnapshot $snapshot 5
    Assert (-not [IO.File]::Exists((Join-Path $script:app 'fixture.exe')) -and -not @([IO.Directory]::GetFiles($script:app,'.factory-restore-*',[IO.SearchOption]::AllDirectories)).Count -and [IO.Directory]::Exists($snapshot.path)) 'ROLLBACK_RESTORE_LEFT_PARTIAL_TARGET'


    Reset-Fixture;$snapshot=Take-Snapshot;Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded;Check-SnapshotRemoved $snapshot 'ROLLBACK_SUCCESS_NOT_CLEANED'
    Reset-Fixture;$snapshot=Take-Snapshot;Complete-FactoryRollbackSnapshot $snapshot 5;Check-SnapshotRemoved $snapshot 'ROLLBACK_NO_DAMAGE_NOT_CLEANED'
    Reset-Fixture;$snapshot=Take-Snapshot;[IO.File]::Delete((Join-Path $script:app 'dependency.dll'));Complete-FactoryRollbackSnapshot $snapshot 5;Assert ([IO.File]::Exists((Join-Path $script:app 'dependency.dll'))) 'ROLLBACK_QUARTER_THRESHOLD_MISSED'
    Reset-Fixture;[IO.File]::WriteAllText((Join-Path $script:app 'extra.bin'),'additional');$snapshot=Take-Snapshot;[IO.File]::Delete((Join-Path $script:app 'dependency.dll'));Complete-FactoryRollbackSnapshot $snapshot 5;Assert (-not [IO.File]::Exists((Join-Path $script:app 'dependency.dll'))) 'ROLLBACK_SMALL_LOSS_THRESHOLD_CHANGED';Check-SnapshotRemoved $snapshot 'ROLLBACK_SMALL_LOSS_NOT_CLEANED'

    foreach($cap in @(@{field='Bytes';value=1;reason='byte-cap';assert='ROLLBACK_BYTE_CAP_IGNORED'},@{field='Files';value=1;reason='file-count-cap';assert='ROLLBACK_FILE_CAP_IGNORED'},@{field='Depth';value=0;reason='depth-cap';assert='ROLLBACK_DEPTH_CAP_IGNORED'},@{field='FileBytes';value=1;reason='file-size-cap';assert='ROLLBACK_SINGLE_FILE_CAP_IGNORED'})){
        Reset-Fixture;$script:limits[$cap.field]=$cap.value;Check-Skip $cap.reason $cap.assert
        $code=Run-DeletionInstaller
        Assert ($code -eq 5 -and -not [IO.File]::Exists((Join-Path $script:app 'fixture.exe')) -and -not (Has-Registration)) 'ROLLBACK_CAP_RESTORED_WITHOUT_BACKUP'
    }
    Reset-Fixture;$script:FactoryInstallerFailurePolicy.context='user';Check-Skip 'per-user' 'ROLLBACK_PER_USER_SNAPSHOTTED'
    Reset-Fixture;$snapshot=Start-FactoryRollbackSnapshot 'msi';if($snapshot){Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded};Assert (-not $snapshot -and @($script:messages | Where-Object {$_ -like '*snapshot-skipped-engine-excluded*'}).Count) 'ROLLBACK_MSI_SNAPSHOTTED'
    foreach($engine in @('burn','nullsoft')){Reset-Fixture;$snapshot=Start-FactoryRollbackSnapshot $engine;Assert ([bool]$snapshot) ('ROLLBACK_ENGINE_EXCLUDED_'+$engine);Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded}
    Reset-Fixture;$script:freeSpace=1;Check-Skip 'free-space' 'ROLLBACK_FREE_SPACE_IGNORED'
    Reset-Fixture;$script:clockExpired=$true;Check-Skip 'time-budget' 'ROLLBACK_TIME_BUDGET_IGNORED'
    Reset-Fixture;$script:expireAfterCopy=$true;Check-Skip 'time-budget' 'ROLLBACK_PARTIAL_TIME_BUDGET_IGNORED'
    Reset-Fixture;$script:rootTrusted=$false;Check-Skip 'unguarded-root' 'ROLLBACK_WRITABLE_ROOT_ACCEPTED';$script:rootTrusted=$true
    Reset-Fixture;$script:growSource=$true;Check-Skip 'source-changed' 'ROLLBACK_GROWING_SOURCE_COPIED'
    Reset-Fixture;$base=Open-FactoryRunningRegistrationBase ([Microsoft.Win32.RegistryView]::Registry64);$key=$base.OpenSubKey($script:testRegistry+'\fixture',$true);$key.SetValue('InstallLocation',$script:app+'\');$key.Dispose();$base.Dispose();$snapshot=Take-Snapshot;Assert ([bool]$snapshot) 'ROLLBACK_LIVE_ROOT_NOT_NORMALIZED';Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded
    Reset-Fixture;$script:limits.ManifestBytes=16;Check-Skip 'manifest-cap' 'ROLLBACK_MANIFEST_CAP_IGNORED'
    Reset-Fixture;$script:limits.Values=1;Check-Skip 'registration-cap' 'ROLLBACK_REGISTRATION_VALUE_CAP_IGNORED'
    Reset-Fixture;$script:limits.Keys=1;Check-Skip 'registration-cap' 'ROLLBACK_REGISTRATION_KEY_CAP_IGNORED'
    Reset-Fixture;$base=Open-FactoryRunningRegistrationBase ([Microsoft.Win32.RegistryView]::Registry64);$key=$base.OpenSubKey($script:testRegistry+'\fixture',$true);$key.SetValue('Oversized',(New-Object byte[] (1MB)),[Microsoft.Win32.RegistryValueKind]::Binary);$key.Dispose();$base.Dispose();Check-Skip 'registration-cap' 'ROLLBACK_REGISTRATION_SIZE_CAP_IGNORED'
    Reset-Fixture;$base=Open-FactoryRunningRegistrationBase ([Microsoft.Win32.RegistryView]::Registry64);$key=$base.OpenSubKey($script:testRegistry+'\fixture',$true);$key.SetValue('InstallLocation',$env:ProgramFiles);$key.Dispose();$base.Dispose();Check-Skip 'unguarded-root' 'ROLLBACK_BROAD_ROOT_SNAPSHOTTED'

    Reset-Fixture;$snapshot=Take-Snapshot
    [IO.File]::Delete((Join-Path $script:app 'fixture.exe'))
    $script:FactoryRunningRootGuard=$null
    $env:CommonProgramFiles=$script:app
    Complete-FactoryRollbackSnapshot $snapshot 5
    Assert (-not [IO.File]::Exists((Join-Path $script:app 'fixture.exe'))) 'ROLLBACK_UNGUARDED_ROOT_RESTORED'
    $env:CommonProgramFiles=$null

    Reset-Fixture;$outside=Join-Path $script:fixtureRoot 'outside';[void][IO.Directory]::CreateDirectory($outside);[IO.File]::WriteAllText((Join-Path $outside 'outside.exe'),'never copy')
    $junction=Join-Path $script:app 'redirect';[void](New-Item -ItemType Junction -Path $junction -Target $outside)
    try{$snapshot=Take-Snapshot;Assert ([bool]$snapshot) 'ROLLBACK_REPARSE_ABORTED';$manifest=Get-Content (Join-Path $snapshot.path 'manifest.json') -Raw | ConvertFrom-Json;Assert ($manifest.skippedReparse -eq 1 -and -not @($manifest.files | Where-Object {$_.path -like 'redirect*'}).Count) 'ROLLBACK_FOLLOWED_REPARSE';Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded}finally{[IO.Directory]::Delete($junction,$false)}

    Reset-Fixture;$snapshot=Take-Snapshot;$snapshot.mutex.Dispose();$snapshot.mutex=$null;$snapshot.areaPins.Dispose();$snapshot.areaPins=$null
    [IO.File]::Delete((Join-Path $script:app 'fixture.exe'));$fresh=Take-Snapshot
    Assert ([bool]$fresh -and [IO.File]::Exists((Join-Path $script:app 'fixture.exe'))) 'ROLLBACK_RECENT_LEFTOVER_NOT_VERIFIED'
    Complete-FactoryRollbackSnapshot $fresh 0 -Succeeded
    Reset-Fixture;$snapshot=Take-Snapshot;$snapshot.mutex.Dispose();$snapshot.mutex=$null;$snapshot.areaPins.Dispose();$snapshot.areaPins=$null
    [IO.Directory]::Delete($script:app,$true);Remove-Registration
    $fresh=Take-Snapshot
    Assert ([bool]$fresh -and [IO.File]::Exists((Join-Path $script:app 'fixture.exe')) -and (Has-Registration)) 'ROLLBACK_CRASH_ROOT_NOT_RECOVERED'
    Complete-FactoryRollbackSnapshot $fresh 0 -Succeeded
    Reset-Fixture;$snapshot=Take-Snapshot;$snapshot.mutex.Dispose();$snapshot.mutex=$null;$snapshot.areaPins.Dispose();$snapshot.areaPins=$null
    $manifestPath=Join-Path $snapshot.path 'manifest.json';$manifest=Get-Content $manifestPath -Raw | ConvertFrom-Json;$manifest.createdUtc='2026-10-13T12:00:00.0000000Z';[IO.File]::WriteAllText($manifestPath,($manifest | ConvertTo-Json -Depth 8 -Compress))
    $fresh=Take-Snapshot;Assert ([bool]$fresh -and @($script:messages | Where-Object {$_ -like '*snapshot-no-material-damage*'}).Count -eq 0) 'ROLLBACK_OLD_LEFTOVER_REUSED';Complete-FactoryRollbackSnapshot $fresh 0 -Succeeded

    Reset-Fixture;$first=Take-Snapshot
    try{Check-Skip 'area-lock-contended' 'ROLLBACK_OPTIONAL_RUNS_NOT_SERIALIZED'}finally{Complete-FactoryRollbackSnapshot $first 0 -Succeeded}
    Reset-Fixture;$child=Start-LockChild 'optional' (Join-Path $script:area '.optional.lock')
    try{Check-Skip 'area-lock-contended' 'ROLLBACK_CHILD_LOCK_NOT_SERIALIZED';$child.process.Kill();Assert ($child.process.WaitForExit(30000)) 'ROLLBACK_CRASH_HOLDER_NOT_EXITED'}finally{$child.process.Dispose()}
    $afterCrash=Take-Snapshot;Assert ([bool]$afterCrash.path) 'ROLLBACK_CRASH_HOLDER_LEFT_FOREVER_LOCK';Complete-FactoryRollbackSnapshot $afterCrash 0 -Succeeded

    Reset-Fixture;$stray=Join-Path $script:area '.recovery.lock';[IO.File]::WriteAllText($stray,'unknown entry')
    try{
        Check-Skip 'area-unknown-entry' 'ROLLBACK_UNKNOWN_AREA_FILE_ACCEPTED'
        $before=$script:starts;$script:closed=0
        try{Start-FactoryLoggedProcess -FilePath (Join-Path $script:fixtureRoot 'inert.exe') -Engine inno}catch{Assert ($_.Exception.Message -eq 'FIXTURE_CLOSED') 'ROLLBACK_UNKNOWN_AREA_NATIVE_FAILURE_NOT_PRESERVED'}
        Assert ($script:starts -eq ($before+1) -and $script:closed -eq 5 -and -not $script:FactoryRunningWaiting) 'ROLLBACK_UNKNOWN_AREA_GATED_INSTALLER'
        Assert ([IO.File]::ReadAllText($stray) -ceq 'unknown entry') 'ROLLBACK_UNKNOWN_AREA_FILE_REMOVED'
    }finally{[IO.File]::Delete($stray)}

    Reset-Fixture;$child=Start-LockChild 'foreign' (Get-FactoryRollbackMutexName $script:FactoryInstallerFailurePolicy.markerId)
    try{
        $snapshot=Take-Snapshot;Assert ([bool]$snapshot.path) 'ROLLBACK_FOREIGN_MUTEX_BLOCKED_SNAPSHOT';Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded
        $before=$script:starts;$script:closed=0
        try{Start-FactoryLoggedProcess -FilePath (Join-Path $script:fixtureRoot 'inert.exe') -Engine inno}catch{Assert ($_.Exception.Message -eq 'FIXTURE_CLOSED') 'ROLLBACK_CONCURRENT_WAIT_NOT_PRESERVED'}
        Assert ($script:starts -eq ($before+1) -and $script:closed -eq 5) 'ROLLBACK_FOREIGN_MUTEX_CHANGED_INSTALLER'
    }finally{Release-Child $child}
    Reset-Fixture;$script:area=Join-Path $script:fixtureRoot 'blocked';[IO.File]::WriteAllText($script:area,'not a directory')
    $snapshot=Take-Snapshot;if($snapshot){Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded};Assert (-not $snapshot.path -and @($script:messages | Where-Object {$_ -like '*snapshot-skipped-io-unavailable*'}).Count) 'ROLLBACK_UNWRITABLE_AREA_IGNORED'
    $script:area=Join-Path $script:fixtureRoot 'protected'

    foreach($field in @('Entries','AreaBytes')){
        Reset-Fixture;$snapshot=Take-Snapshot;$snapshot.mutex.Dispose();$snapshot.mutex=$null;$snapshot.areaPins.Dispose();$snapshot.areaPins=$null
        $otherId='b577bf75-47d3-5c1e-9625-95e5433eac54';$other=Join-Path $script:area $otherId;[IO.Directory]::Move($snapshot.path,$other)
        $manifestPath=Join-Path $other 'manifest.json';$manifest=Get-Content $manifestPath -Raw | ConvertFrom-Json;$manifest.markerId=$otherId;[IO.File]::WriteAllText($manifestPath,($manifest | ConvertTo-Json -Depth 8 -Compress))
        if($field -eq 'Entries'){$script:limits.Entries=1}else{$script:limits.AreaBytes=$script:limits.ManifestBytes+200}
        $fresh=Take-Snapshot;Assert ([bool]$fresh -and -not [IO.Directory]::Exists($other)) ('ROLLBACK_AREA_'+$field.ToUpperInvariant()+'_IGNORED');Complete-FactoryRollbackSnapshot $fresh 0 -Succeeded
    }

    Reset-Fixture;$script:storageTrusted=$false
    Check-Skip 'area-untrusted' 'ROLLBACK_UNTRUSTED_AREA_ACCEPTED'
    $script:storageTrusted=$true

    Reset-Fixture;$outside=Join-Path $script:fixtureRoot 'cleanup-outside';[void][IO.Directory]::CreateDirectory($outside);[IO.File]::WriteAllText((Join-Path $outside 'keep.bin'),'untouched')
    $junction=Join-Path $script:area $script:FactoryInstallerFailurePolicy.markerId;[void](New-Item -ItemType Junction -Path $junction -Target $outside)
    try{$snapshot=Take-Snapshot;Assert ([IO.File]::Exists((Join-Path $outside 'keep.bin'))) 'ROLLBACK_CLEANUP_FOLLOWED_REPARSE';if($snapshot){Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded}}
    finally{if([IO.Directory]::Exists($junction) -and ([IO.File]::GetAttributes($junction) -band [IO.FileAttributes]::ReparsePoint)){[IO.Directory]::Delete($junction,$false)}}

    if($CrossArea){Reset-Fixture;$script:area=$CrossArea;Assert ([IO.Path]::GetPathRoot($script:area) -ine [IO.Path]::GetPathRoot($script:app)) 'ROLLBACK_CROSS_VOLUME_FIXTURE_INVALID';$snapshot=Take-Snapshot;Assert ([bool]$snapshot) 'ROLLBACK_CROSS_VOLUME_REFUSED';[IO.File]::Delete((Join-Path $script:app 'fixture.exe'));Complete-FactoryRollbackSnapshot $snapshot 5;Assert ([IO.File]::ReadAllText((Join-Path $script:app 'fixture.exe')) -ceq 'original fixture.exe') 'ROLLBACK_CROSS_VOLUME_RESTORE_FAILED'}
    'ROLLBACK_CHECKS_PASSED'
}catch{[Console]::Error.WriteLine(($script:messages -join "`n"));throw}
finally{foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){$base=Open-FactoryRunningRegistrationBase $view;try{$base.DeleteSubKeyTree($script:testRegistry,$false)}finally{$base.Dispose()}}}
