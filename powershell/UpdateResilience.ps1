# Package generator and endpoint runtime. ASCII only; no installer or network access.
function Set-FactoryUpdateResilience([string]$Script,$Recipe,[string]$MarkerId,[string]$Context,[string]$Source){
    if($Recipe.updateResilience -eq 'off' -or [string]::IsNullOrWhiteSpace($MarkerId)){return $Script}
    $id=([guid]$MarkerId).ToString('D').ToLowerInvariant()
    $marker='## MARK: Invocation'
    if([regex]::Matches($Script,[regex]::Escape($marker)).Count -ne 1 -or $Script.Contains('Complete-FactoryUpdateResilience')){throw 'PSADT update-resilience invocation placeholder missing or duplicated'}
    $folder=Join-Path $Source 'SupportFiles\FactoryScripts';New-Item -ItemType Directory -Path $folder -Force | Out-Null
    Copy-Item -LiteralPath $PSCommandPath -Destination (Join-Path $folder 'UpdateResilience.ps1') -Force
    $days=if($Recipe.failedUpdateDays){[int]$Recipe.failedUpdateDays}else{7}
    $configuration=[ordered]@{markerId=$id;context=$Context;failedUpdateDays=$days;returnCodes=$(if($Recipe.installerPolicy){@($Recipe.installerPolicy.returnCodes)}else{@(@{returnCode=0;type='success'},@{returnCode=1707;type='success'},@{returnCode=3010;type='softReboot'},@{returnCode=1641;type='hardReboot'},@{returnCode=1618;type='retry'})})}
    if($Recipe.id -and $Recipe.requirementScript){
        $configuration.profileId=[string]$Recipe.id
    }
    $encoded=ConvertTo-FactoryJsonExpression $configuration
    $load=". (Join-Path `$adtSession.DirSupportFiles 'FactoryScripts\UpdateResilience.ps1')`r`n`$script:FactoryUpdateResilience = $encoded`r`nAdd-ADTModuleCallback -Hookpoint PreClose -Callback (Get-Command Complete-FactoryUpdateResilience)`r`n"
    $Script.Replace($marker,$marker+"`r`n"+$load)
}
function Get-FactoryUpdateNow {[DateTime]::UtcNow}
function Write-FactoryResilienceWarning([string]$Message){
    try{[void](Write-ADTLogEntry -Message ('FACTORY_UPDATE '+$Message) -Severity 2)}catch{}
}
function New-FactoryFailedUpdateRequirementClause([string]$MarkerId,[ValidateSet('machine','user')][string]$Context='machine',[ValidateRange(1,365)][int]$FailedUpdateDays=7,[switch]$PreviousRemovalOnly,[string]$ProfileId='',[string]$PackageVersion=''){
    if([string]::IsNullOrWhiteSpace($MarkerId)){return ''}
    $id=([guid]$MarkerId).ToString('D').ToLowerInvariant()
    $hive=if($Context -eq 'user'){'CurrentUser'}else{'LocalMachine'}
    $view=if($Context -eq 'user'){'Default'}else{'Registry64'}
    $matchesProfile=if($PreviousRemovalOnly){
        " -and `$factoryNames -contains 'PreviousRemovalProfileId' -and `$factoryMarker.GetValueKind('PreviousRemovalProfileId') -eq [Microsoft.Win32.RegistryValueKind]::String -and `$factoryMarker.GetValue('PreviousRemovalProfileId') -ceq $(Quote-PS $ProfileId)"
    }
    $versionCheck=''
    if($PackageVersion){
        # A pending removal can occur while an older release is still assigned. The floor is
        # the release version, which may differ from the version used by MSI or bundle detection.
        $branch=if($PreviousRemovalOnly){'            if ($factoryFailedUpdate)'}else{" elseif (`$factoryNames -contains 'PreviousRemovalVersion')"}
        $numeric=Convert-FactoryRemovalVersion $PackageVersion
        $matchesVersion=if($numeric){
            "(`$recorded -match '^\s*v?([0-9]+(?:\.[0-9]+){1,3})\s*$' -and [version]::TryParse(`$Matches[1], [ref]`$floor) -and [version]$(Quote-PS $numeric.ToString()) -ge `$floor)"
        }else{"`$recorded -ceq $(Quote-PS $PackageVersion)"}
        $versionCheck=@"
$branch {
                `$recorded = `$factoryMarker.GetValue('PreviousRemovalVersion')
                `$floor = `$null
                `$factoryFailedUpdate = `$factoryMarker.GetValueKind('PreviousRemovalVersion') -eq [Microsoft.Win32.RegistryValueKind]::String -and
                    $matchesVersion
            }
"@
    }
    $failureWindow=if(-not $PreviousRemovalOnly){
        @"
            if (-not `$factoryFailedUpdate) {
                `$factoryAttempt = [DateTimeOffset]::MinValue
                `$factoryStamp = if (`$factoryNames -contains 'FirstFailureUtc') { 'FirstFailureUtc' } else { 'LastAttemptUtc' }
                `$factoryNow = [DateTime]::UtcNow
                `$factoryFailedUpdate = `$factoryMarker.GetValueKind(`$factoryStamp) -eq [Microsoft.Win32.RegistryValueKind]::String -and
                    [DateTimeOffset]::TryParseExact(`$factoryMarker.GetValue(`$factoryStamp), 'o', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal, [ref]`$factoryAttempt) -and
                    `$factoryAttempt.UtcDateTime -le `$factoryNow -and `$factoryAttempt.UtcDateTime -ge `$factoryNow.AddDays(-$FailedUpdateDays)
            }
"@
    }
    @"
`$factoryFailedUpdate = `$false
`$factoryMarkerBase = `$null; `$factoryMarker = `$null
try {
    `$factoryMarkerBase = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::$hive,[Microsoft.Win32.RegistryView]::$view)
    `$factoryMarker = `$factoryMarkerBase.OpenSubKey('SOFTWARE\FLYTIMP\UpdateHealth\$id',`$false)
    if (`$factoryMarker -and `$factoryMarker.GetValueKind('State') -eq [Microsoft.Win32.RegistryValueKind]::String -and `$factoryMarker.GetValueKind('RecipeId') -eq [Microsoft.Win32.RegistryValueKind]::String) {
        if (`$factoryMarker.GetValue('State') -ceq 'failed' -and `$factoryMarker.GetValue('RecipeId') -ieq '$id') {
            `$factoryNames = `$factoryMarker.GetValueNames()
            `$factoryFailedUpdate = `$factoryNames -contains 'PreviousRemovalPending' -and
                `$factoryMarker.GetValueKind('PreviousRemovalPending') -eq [Microsoft.Win32.RegistryValueKind]::DWord -and
                `$factoryMarker.GetValue('PreviousRemovalPending') -eq 1$matchesProfile
$failureWindow$versionCheck
        }
    }
} catch { `$factoryFailedUpdate = `$false } finally {
    try {
        if (`$factoryMarker) { `$factoryMarker.Dispose() }
        if (`$factoryMarkerBase) { `$factoryMarkerBase.Dispose() }
    } catch { `$factoryFailedUpdate = `$false }
}
if (`$Explain -and `$factoryFailedUpdate) { Write-Host 'A failed update marker exists for this application' }

"@
}
function Open-FactoryUpdateMarkerBase([string]$Context){
    $hive=if($Context -eq 'user'){[Microsoft.Win32.RegistryHive]::CurrentUser}else{[Microsoft.Win32.RegistryHive]::LocalMachine}
    $view=if($Context -eq 'user'){[Microsoft.Win32.RegistryView]::Default}else{[Microsoft.Win32.RegistryView]::Registry64}
    [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive,$view)
}
function Enter-FactoryUpdateMarkerMutation([string]$Id,[string]$Context){
    $scope='system'
    if($Context -eq 'user'){
        $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
        try{$scope=$identity.User.Value}finally{$identity.Dispose()}
    }
    $mutex=[Threading.Mutex]::new($false,('Global\FLYTIMP-UpdateHealth-'+$scope+'-'+$Id))
    try{
        if($mutex.WaitOne(2000)){return $mutex}
    }catch [Threading.AbandonedMutexException]{return $mutex}
    catch{$mutex.Dispose();throw}
    $mutex.Dispose()
}
function Exit-FactoryUpdateMarkerMutation($Mutex){
    if($Mutex){try{$Mutex.ReleaseMutex()}finally{$Mutex.Dispose()}}
}
function Test-FactoryUpdateMarkerOwner($Key,[string]$ProfileId){
    if(-not $Key -or $Key.GetValueNames() -notcontains 'PreviousRemovalProfileId'){return $true}
    $ProfileId -and $Key.GetValueKind('PreviousRemovalProfileId') -eq [Microsoft.Win32.RegistryValueKind]::String -and
        $Key.GetValue('PreviousRemovalProfileId') -ceq $ProfileId
}
function Get-FactoryUpdateProfileId($Configuration){
    if($Configuration -is [Collections.IDictionary]){return [string]$Configuration['profileId']}
    $property=$Configuration.PSObject.Properties['profileId']
    if($property){return [string]$property.Value}
    ''
}
function Get-FactoryUpdateMarker([string]$MarkerId,[string]$Context='system',[string]$RegistryRoot='SOFTWARE\FLYTIMP\UpdateHealth',[switch]$IncludeRemovalBoot){
    $base=$null;$key=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant();$base=Open-FactoryUpdateMarkerBase $Context;$key=$base.OpenSubKey($RegistryRoot+'\'+$id,$false)
        if(-not $key){return}
        $values=@{};foreach($name in $key.GetValueNames()){$values[$name]=$key.GetValue($name,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}
        if($IncludeRemovalBoot -and $values.PreviousRemovalPending -eq 1){$values.RemovalBootPresent=$key.GetSubKeyNames() -contains 'RemovalBoot'}
        $values
    }catch{Write-FactoryResilienceWarning ('marker-read-failed: '+$_.Exception.Message)}
    finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}
}
function Set-FactoryUpdateMarker([string]$MarkerId,[string]$Context='system',[string]$AppName,[string]$TargetVersion,[ValidateSet('ok','failed')][string]$State,[ValidateSet('install','verify')][string]$Phase,[int]$ExitCode,[string]$RegistryRoot='SOFTWARE\FLYTIMP\UpdateHealth',[switch]$PreviousRemovalPending,[switch]$AwaitingRestart,[Alias('PreviousRemovalProfileId')][string]$ProfileId=''){
    $base=$null;$key=$null;$mutex=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant()
        $mutex=Enter-FactoryUpdateMarkerMutation $id $Context;if(-not $mutex){return}
        $base=Open-FactoryUpdateMarkerBase $Context
        # Inherit the registry's default ACLs; never broaden device permissions.
        $path=$RegistryRoot+'\'+$id
        if($AwaitingRestart){
            $key=$base.OpenSubKey($path,$true)
            if(-not $key -or $key.GetValue('PreviousRemovalPending',0) -ne 1){return}
        }else{$key=$base.CreateSubKey($path)}
        if(-not (Test-FactoryUpdateMarkerOwner $key $ProfileId)){return}
        if($PreviousRemovalPending -or $AwaitingRestart){
            # Arm before removal as well as at PreClose: a hard reboot may interrupt the callback.
            $boot=$key.CreateSubKey('RemovalBoot',[Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree,[Microsoft.Win32.RegistryOptions]::Volatile)
            $boot.Dispose()
            $key.SetValue('RemovalBootTracked',1,[Microsoft.Win32.RegistryValueKind]::DWord)
        }
        $attempts=0L
        if($State -eq 'failed' -and -not $PreviousRemovalPending){
            $old=$key.GetValue('Attempts',0)
            $attempts=[Math]::Min([int]::MaxValue,([Math]::Max(0,[long]$old)+[int](-not $AwaitingRestart)))
        }
        $name=[regex]::Replace($AppName,'[\p{Cc}]','');if($name.Length -gt 64){$name=$name.Substring(0,64)}
        $version=[regex]::Replace($TargetVersion,'[^A-Za-z0-9._+-]','_');if(-not $version){$version='_'};if($version.Length -gt 32){$version=$version.Substring(0,32)}
        $now=(Get-FactoryUpdateNow).ToString('o')
        foreach($entry in @{SchemaVersion=1;Attempts=[int]$attempts;LastExitCode=$ExitCode;Resilience=1}.GetEnumerator()){$key.SetValue($entry.Key,[int]$entry.Value,[Microsoft.Win32.RegistryValueKind]::DWord)}
        if($State -eq 'failed'){
            $first=$key.GetValue('FirstFailureUtc',$key.GetValue('LastAttemptUtc',$now))
            if($PreviousRemovalPending -or $key.GetValue('State') -cne 'failed'){$first=$now}
            $key.SetValue('FirstFailureUtc',[string]$first,[Microsoft.Win32.RegistryValueKind]::String)
            if($PreviousRemovalPending -or $AwaitingRestart){$key.SetValue('PreviousRemovalVersion',$TargetVersion,[Microsoft.Win32.RegistryValueKind]::String)}
            if($PreviousRemovalPending){
                if($ProfileId){$key.SetValue('PreviousRemovalProfileId',$ProfileId,[Microsoft.Win32.RegistryValueKind]::String)}
                else{$key.DeleteValue('PreviousRemovalProfileId',$false)}
                $key.SetValue('PreviousRemovalPending',1,[Microsoft.Win32.RegistryValueKind]::DWord)
                $key.DeleteValue('PendingRestartUtc',$false)
            }elseif($AwaitingRestart){$key.SetValue('PendingRestartUtc',$now,[Microsoft.Win32.RegistryValueKind]::String)}
        }else{
            $key.DeleteValue('FirstFailureUtc',$false)
            $key.DeleteValue('PreviousRemovalPending',$false)
            $key.DeleteValue('PreviousRemovalProfileId',$false)
            $key.DeleteValue('PendingRestartUtc',$false);$key.DeleteValue('PreviousRemovalVersion',$false)
            $key.DeleteSubKey('RemovalBoot',$false);$key.DeleteValue('RemovalBootTracked',$false)
        }
        # RecipeId is the C2 registry value name; its value is the application marker ID.
        foreach($entry in @{RecipeId=$id;AppName=$name;State=$State;Phase=$Phase;TargetVersion=$version;LastAttemptUtc=$now}.GetEnumerator()){$key.SetValue($entry.Key,[string]$entry.Value,[Microsoft.Win32.RegistryValueKind]::String)}
        if($State -eq 'ok'){$key.SetValue('LastSuccessUtc',$now,[Microsoft.Win32.RegistryValueKind]::String)}
        @{state=$State;phase=$Phase;attempts=[int]$attempts}
    }catch{Write-FactoryResilienceWarning ('marker-write-failed: '+$_.Exception.Message)}
    finally{if($key){$key.Dispose()};if($base){$base.Dispose()};Exit-FactoryUpdateMarkerMutation $mutex}
}
function Get-FactoryUpdateRegistryRoot {
    $testRoot=Get-Variable -Name FactoryUpdateRegistryRootForTests -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    if($testRoot){return [string]$testRoot}
    'SOFTWARE\FLYTIMP\UpdateHealth'
}
function Start-FactoryPreviousVersionRemoval {
    $configuration=Get-Variable -Name FactoryUpdateResilience -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    if(-not $configuration){throw 'Update recovery must be configured before removing the previous version.'}
    $session=Get-ADTSession
    $parameters=@{MarkerId=$configuration.markerId;Context=$configuration.context;RegistryRoot=(Get-FactoryUpdateRegistryRoot)}
    $marker=Set-FactoryUpdateMarker @parameters -AppName ([string]$session.AppName) -TargetVersion ([string]$session.AppVersion) -State failed -Phase install -ExitCode 0 -PreviousRemovalPending -ProfileId (Get-FactoryUpdateProfileId $configuration)
    if(-not $marker){throw 'The previous version was kept because its recovery marker could not be written.'}
    $script:FactoryPreviousRemovalStarted=$true
}
function Get-FactorySystemUptimeMilliseconds {
    if(-not ('Flytimp.RemovalBootClock' -as [type])){
        Add-Type -Namespace 'Flytimp' -Name 'RemovalBootClock' -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", ExactSpelling = true)]
public static extern ulong GetTickCount64();
'@ -ErrorAction Stop
    }
    [Flytimp.RemovalBootClock]::GetTickCount64()
}
function Convert-FactoryRemovalVersion([string]$Value){
    if($Value -notmatch '^\s*v?([0-9]+(?:\.[0-9]+){1,3})\s*$'){return}
    $version=$null
    if([version]::TryParse($Matches[1],[ref]$version)){
        [version]::new($version.Major,$version.Minor,[Math]::Max(0,$version.Build),[Math]::Max(0,$version.Revision))
    }
}
function Confirm-FactoryPreviousRemovalAfterRestart([string]$MarkerId,[string]$Context,[version[]]$InstalledVersions,[string]$RegistryRoot='SOFTWARE\FLYTIMP\UpdateHealth',[string]$ProfileId=''){
    $base=$null;$key=$null;$mutex=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant();$path=$RegistryRoot+'\'+$id
        $mutex=Enter-FactoryUpdateMarkerMutation $id $Context;if(-not $mutex){return}
        $base=Open-FactoryUpdateMarkerBase $Context;$key=$base.OpenSubKey($path,$false)
        if(-not $key -or $key.GetValue('PreviousRemovalPending',0) -ne 1 -or $key.GetValue('RemovalBootTracked',0) -ne 1 -or
            $key.GetSubKeyNames() -contains 'RemovalBoot' -or -not (Test-FactoryUpdateMarkerOwner $key $ProfileId)){return}
        $recordedVersion=$key.GetValue('PreviousRemovalVersion')
        $removalVersion=Convert-FactoryRemovalVersion $recordedVersion
        if(-not $removalVersion -or -not @($InstalledVersions | Where-Object {$_ -ge $removalVersion}).Count){return}
        $started=[DateTimeOffset]::MinValue
        # A hard reboot can interrupt the installer before PreClose records a restart exit.
        $stamp=$key.GetValue('PendingRestartUtc',$key.GetValue('FirstFailureUtc'))
        $key.Dispose();$key=$null
        $now=[DateTime]::UtcNow
        if(-not [DateTimeOffset]::TryParseExact($stamp,'o',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::AssumeUniversal,[ref]$started) -or $started.UtcDateTime -ge $now){return}
        # HKCU may unload at sign-out. Only clear a user marker if the machine also booted after it was written.
        if($Context -eq 'user' -and (Get-FactorySystemUptimeMilliseconds) -ge ($now-$started.UtcDateTime).TotalMilliseconds){return}
        $key=$base.OpenSubKey($path,$true)
        if(-not $key -or $key.GetValue('PreviousRemovalPending',0) -ne 1 -or $key.GetValue('RemovalBootTracked',0) -ne 1 -or
            $key.GetSubKeyNames() -contains 'RemovalBoot' -or $key.GetValue('PendingRestartUtc',$key.GetValue('FirstFailureUtc')) -cne $stamp -or
            $key.GetValue('PreviousRemovalVersion') -cne $recordedVersion -or -not (Test-FactoryUpdateMarkerOwner $key $ProfileId)){return}
        $key.SetValue('LastSuccessUtc',[DateTime]::UtcNow.ToString('o'),[Microsoft.Win32.RegistryValueKind]::String)
        $key.SetValue('Phase','verify',[Microsoft.Win32.RegistryValueKind]::String)
        $key.SetValue('Attempts',0,[Microsoft.Win32.RegistryValueKind]::DWord)
        $key.SetValue('State','ok',[Microsoft.Win32.RegistryValueKind]::String)
        foreach($name in @('PreviousRemovalPending','PreviousRemovalProfileId','FirstFailureUtc','PendingRestartUtc','PreviousRemovalVersion','RemovalBootTracked')){$key.DeleteValue($name,$false)}
    }catch{
        # Missing boot evidence or registry access leaves recovery pending. Detection stays authoritative.
    }finally{if($key){$key.Dispose()};if($base){$base.Dispose()};Exit-FactoryUpdateMarkerMutation $mutex}
}
function New-FactoryRemovalVerificationClause([string]$MarkerId,[string]$Context,[string]$TargetVersion){
    # The detection generator uses the same profile binding as its custom requirement.
    $profileId=Get-Variable -Name factoryRemovalProfileId -ValueOnly -ErrorAction SilentlyContinue
    if(-not $MarkerId -or -not $TargetVersion){return ''}
    $script="`r`n"
    $functions=@('Open-FactoryUpdateMarkerBase','Enter-FactoryUpdateMarkerMutation','Exit-FactoryUpdateMarkerMutation','Test-FactoryUpdateMarkerOwner','Convert-FactoryRemovalVersion','Confirm-FactoryPreviousRemovalAfterRestart')
    if($Context -eq 'user'){$functions+='Get-FactorySystemUptimeMilliseconds'}
    foreach($name in $functions){
        $script+='function '+$name+' {'+(Get-Item ('function:\'+$name)).ScriptBlock.ToString()+"}`r`n"
    }
    $script+'Confirm-FactoryPreviousRemovalAfterRestart '+(Quote-PS $MarkerId)+' '+(Quote-PS $Context)+' $versions -ProfileId '+(Quote-PS $profileId)+"`r`n"
}
function Remove-FactoryUpdateMarker([string]$MarkerId,[string]$Context='system',[string]$RegistryRoot='SOFTWARE\FLYTIMP\UpdateHealth',[string]$ProfileId=''){
    $base=$null;$root=$null;$key=$null;$mutex=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant()
        $mutex=Enter-FactoryUpdateMarkerMutation $id $Context;if(-not $mutex){return}
        $base=Open-FactoryUpdateMarkerBase $Context;$key=$base.OpenSubKey($RegistryRoot+'\'+$id,$false)
        if(-not (Test-FactoryUpdateMarkerOwner $key $ProfileId)){return}
        if($key){$key.Dispose();$key=$null}
        $base.DeleteSubKeyTree($RegistryRoot+'\'+$id,$false)
        $root=$base.OpenSubKey($RegistryRoot,$true)
        if($root){$root.DeleteValue('Wait-'+$id,$false)}
        $true
    }
    catch{Write-FactoryResilienceWarning ('marker-remove-failed: '+$_.Exception.Message)}
    finally{if($key){$key.Dispose()};if($root){$root.Dispose()};if($base){$base.Dispose()};Exit-FactoryUpdateMarkerMutation $mutex}
}
function Set-FactoryUpdateWait([string]$MarkerId,[string]$Context,[string]$RegistryRoot,[string]$TargetVersion='', [string]$Reason='',[string]$ProfileId=''){
    $base=$null;$key=$null;$marker=$null;$mutex=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant();$name='Wait-'+$id
        $mutex=Enter-FactoryUpdateMarkerMutation $id $Context;if(-not $mutex){return}
        $base=Open-FactoryUpdateMarkerBase $Context
        $marker=$base.OpenSubKey($RegistryRoot+'\'+$id,$false)
        if(-not (Test-FactoryUpdateMarkerOwner $marker $ProfileId)){return}
        if($Reason -cmatch '^[a-z0-9-]{1,64}$'){
            # Root values are ignored by older collectors, which enumerate outcome subkeys.
            $version=[regex]::Replace($TargetVersion,'[^A-Za-z0-9._+-]','_');if(-not $version){$version='_'};if($version.Length -gt 32){$version=$version.Substring(0,32)}
            $now=(Get-FactoryUpdateNow).ToString('o')
            $key=$base.CreateSubKey($RegistryRoot)
            $key.SetValue($name,($version+'|'+$now+'|'+$Reason),[Microsoft.Win32.RegistryValueKind]::String)
        }else{
            $key=$base.OpenSubKey($RegistryRoot,$true)
            if($key){$key.DeleteValue($name,$false)}
        }
    }catch{Write-FactoryResilienceWarning ('wait-write-failed: '+$_.Exception.Message)}
    finally{if($marker){$marker.Dispose()};if($key){$key.Dispose()};if($base){$base.Dispose()};Exit-FactoryUpdateMarkerMutation $mutex}
}
function Initialize-FactoryVerificationProcess {
    if('Factory.ResilienceChild' -as [type]){return}
    # Drain both pipes in fixed-size chunks, retaining at most the shared output limit.
    # A Windows job kills descendants when closed, including on timeout.
    Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
namespace Factory {
    public sealed class ResilienceChild : IDisposable {
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, uint size);
        [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
        [StructLayout(LayoutKind.Sequential)] struct BasicLimits { public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinWorking, MaxWorking; public uint ActiveProcesses; public UIntPtr Affinity; public uint Priority, Scheduling; }
        [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
        [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits { public BasicLimits Basic; public IoCounters Io; public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory; }
        readonly Process process = new Process();
        readonly MemoryStream output = new MemoryStream();
        readonly int limit;
        IntPtr job;
        Task stdout, stderr;
        byte[] completion; int completionIndex, completionKept, capturedBytes; volatile bool completed, hasStdout, hasStderr;
        public ResilienceChild(int outputLimit) { limit = Math.Max(0, Math.Min(4096, outputLimit)); }
        void Drain(Stream stream, bool protocol) {
            byte[] buffer = new byte[512]; int count;
            try { while ((count = stream.Read(buffer, 0, buffer.Length)) > 0) {
                if (!protocol) hasStderr = true;
                lock (output) { for (int i = 0; i < count; i++) {
                    // Charge every captured byte, including the private protocol, to the limit.
                    bool keep = capturedBytes < limit; if (keep) capturedBytes++;
                    if (!protocol) { if (keep) output.WriteByte(buffer[i]); continue; }
                    if (buffer[i] != completion[completionIndex]) {
                        if (completionIndex > 0) hasStdout = true;
                        if (completionKept > 0) output.Write(completion, 0, completionKept);
                        completionIndex = completionKept = 0;
                    }
                    if (buffer[i] == completion[completionIndex]) {
                        completionIndex++; if (keep) completionKept++;
                        if (completionIndex == completion.Length) { completed = true; completionIndex = completionKept = 0; }
                    } else {
                        hasStdout = true;
                        if (keep) output.WriteByte(buffer[i]);
                    }
                } }
                // Continue recognizing completion after the capture budget is exhausted.
            } } catch (IOException) {} catch (ObjectDisposedException) {}
        }
        public void Start(string executable, string script, bool explain) {
            job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new InvalidOperationException("Cannot create verification job");
            ExtendedLimits limits = new ExtendedLimits(); limits.Basic.Flags = 0x2000;
            int size = Marshal.SizeOf(limits); IntPtr data = Marshal.AllocHGlobal(size);
            try { Marshal.StructureToPtr(limits, data, false); if (!SetInformationJobObject(job, 9, data, (uint)size)) throw new InvalidOperationException("Cannot bound verification job"); }
            finally { Marshal.FreeHGlobal(data); }
            // Invoke the detector as a script so its exit returns to this wrapper. Only a
            // completed body emits the per-attempt token; load/parse/host failures cannot.
            string token = "FACTORY_DETECTION_COMPLETED_" + Guid.NewGuid().ToString("N");
            completion = Encoding.ASCII.GetBytes(token + Environment.NewLine);
            string path = Convert.ToBase64String(Encoding.UTF8.GetBytes(script));
            string wrapper =
                "$ErrorActionPreference='Stop'; try { " +
                "$file=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + path + "')); " +
                "$detector=$ExecutionContext.InvokeCommand.GetCommand($file,[Management.Automation.CommandTypes]::ExternalScript); " +
                "if (!$detector -or $null -eq $detector.ScriptBlock) { throw 'Detection script could not be loaded or parsed' } " +
                "} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }; " +
                // -File returns zero on normal completion, even when a native probe set LASTEXITCODE.
                // A script that actually ran and failed must give an authoritative negative result.
                "try { $ErrorActionPreference='Continue'; $global:LASTEXITCODE=0; & $detector" + (explain ? " -Explain" : "") +
                "; $factoryCode=if ($?) { 0 } else { $LASTEXITCODE } " +
                "} catch [Management.Automation.ScriptRequiresException],[Management.Automation.PSSecurityException] { [Console]::Error.WriteLine($_.Exception.Message); exit 1 " +
                "} catch { [Console]::Error.WriteLine($_.Exception.Message); $factoryCode=1 }; " +
                "[Console]::Out.Write('" + token + "' + [Environment]::NewLine); exit $factoryCode";
            string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(wrapper));
            // -EncodedCommand serializes warning/progress streams as CLIXML. Decode the
            // same safe Base64 payload under -Command to retain plain-text diagnostics.
            process.StartInfo = new ProcessStartInfo(executable, "-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"& ([scriptblock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" + encoded + "'))))\"") {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true
            };
            if (!process.Start()) throw new InvalidOperationException("Cannot start verification child");
            if (!AssignProcessToJobObject(job, process.Handle)) {
                // Fail safe if job assignment is unavailable. taskkill is local and bounded.
                using (Process kill = Process.Start(new ProcessStartInfo("taskkill.exe", "/PID " + process.Id + " /T /F") { UseShellExecute=false, CreateNoWindow=true })) {
                    if (!kill.WaitForExit(1000)) kill.Kill();
                }
                throw new InvalidOperationException("Cannot attach verification child to job");
            }
            stdout = Task.Run(() => Drain(process.StandardOutput.BaseStream, true));
            stderr = Task.Run(() => Drain(process.StandardError.BaseStream, false));
        }
        public bool Wait(int milliseconds) { return process.WaitForExit(Math.Max(0, milliseconds)); }
        public int ExitCode { get { return process.ExitCode; } }
        public bool Completed { get { return completed; } }
        public bool HasStdout { get { return hasStdout; } }
        public bool HasStderr { get { return hasStderr; } }
        public bool OutputComplete { get { return stdout.IsCompleted && stderr.IsCompleted; } }
        public int CapturedBytes { get { lock(output) { return capturedBytes; } } }
        public byte[] Output { get { lock(output) { return output.ToArray(); } } }
        public void FinishOutput(int milliseconds) { if (stdout != null) Task.WaitAll(new Task[] { stdout, stderr }, Math.Max(0, milliseconds)); }
        public void Dispose() { if (job != IntPtr.Zero) { CloseHandle(job); job=IntPtr.Zero; } process.Dispose(); }
    }
}
'@ -ErrorAction Stop
}
function Get-FactoryVerificationPowerShell([bool]$OperatingSystem64=[Environment]::Is64BitOperatingSystem,[bool]$Process64=[Environment]::Is64BitProcess,[string]$WindowsDirectory=$env:WINDIR){
    if(-not $OperatingSystem64){throw '64-bit Windows PowerShell is unavailable'}
    $system=if($Process64){'System32'}else{'Sysnative'}
    Join-Path $WindowsDirectory ($system+'\WindowsPowerShell\v1.0\powershell.exe')
}
function Invoke-FactoryInstallVerification([string]$Path,[ValidateRange(1,120)][int]$BudgetSeconds=120,[int[]]$RetrySeconds=@(0,5,15,30),[string]$PowerShellPath){
    $clock=[Diagnostics.Stopwatch]::StartNew();$captured=New-Object IO.MemoryStream;$capturedBytes=0;$status='skipped';$reason='verification-skipped'
    try{
        if(-not $PowerShellPath){$PowerShellPath=Get-FactoryVerificationPowerShell}
        if(-not (Test-Path -LiteralPath $Path -PathType Leaf)){throw 'Detection script unavailable'}
        Initialize-FactoryVerificationProcess
        foreach($offset in @($RetrySeconds | Select-Object -First 4)){
            $remaining=$BudgetSeconds*1000-[int]$clock.ElapsedMilliseconds
            $delay=[Math]::Max(0,$offset*1000-[int]$clock.ElapsedMilliseconds)
            if($remaining -le 0 -or $delay -ge $remaining){throw 'Verification budget exceeded'}
            if($delay){Start-Sleep -Milliseconds $delay}
            $child=New-Object Factory.ResilienceChild (4096-$capturedBytes)
            try{
                $child.Start($PowerShellPath,$Path,$false)
                $remaining=$BudgetSeconds*1000-[int]$clock.ElapsedMilliseconds
                if($remaining -le 0 -or -not $child.Wait($remaining)){throw 'Verification child timed out'}
                $code=$child.ExitCode
                $child.FinishOutput([Math]::Max(0,[Math]::Min(100,$BudgetSeconds*1000-[int]$clock.ElapsedMilliseconds)))
                if(-not $child.Completed){throw 'Detection script did not complete'}
                if(-not $child.OutputComplete){throw 'Detection output streams did not finish'}
                if($code -eq 0 -and $child.HasStdout -and -not $child.HasStderr){$status='detected';$reason='detected';break}
                $status='negative';$reason=if($child.HasStderr){'detector-wrote-standard-error'}else{'target-not-detected'}
            }finally{$bytes=$child.Output;$capturedBytes+=$child.CapturedBytes;$captured.Write($bytes,0,$bytes.Length);$child.Dispose()}
        }
        if($clock.ElapsedMilliseconds -ge $BudgetSeconds*1000){throw 'Verification budget exceeded'}
        # Explain is diagnostic only. Its output and exit code cannot change the verdict.
        if($status -eq 'negative' -and $capturedBytes -lt 4096){
            try{
                $file=New-Object IO.FileInfo($Path)
                if($file.Length -le 1MB -and [IO.File]::ReadAllText($Path) -match '(?i)(?:-Explain|\$Explain\b)'){
                    $remaining=[Math]::Min(5000,$BudgetSeconds*1000-[int]$clock.ElapsedMilliseconds)
                    if($remaining -gt 0){
                        $child=New-Object Factory.ResilienceChild (4096-$capturedBytes)
                        try{
                            $child.Start($PowerShellPath,$Path,$true)
                            if($child.Wait($remaining)){$child.FinishOutput([Math]::Max(0,[Math]::Min(100,$BudgetSeconds*1000-[int]$clock.ElapsedMilliseconds)))}
                        }finally{$bytes=$child.Output;$captured.Write($bytes,0,$bytes.Length);$child.Dispose()}
                    }
                }
            }catch{}
        }
    }catch{$status='skipped';$reason='verification-skipped: '+$_.Exception.Message}
    finally{
        $bytes=$captured.ToArray();$captured.Dispose();$clock.Stop()
        if($bytes.Length){try{
            $output=[Text.Encoding]::UTF8.GetString($bytes);$length=$output.Length
            # Replacement characters from invalid UTF-8 can expand in the log encoding.
            while($length -gt 0 -and [Text.Encoding]::UTF8.GetByteCount($output.Substring(0,$length)) -gt 4096){$length--}
            [void](Write-ADTLogEntry -Message ('FACTORY_VERIFY '+$output.Substring(0,$length)))
        }catch{}}
        try{[void](Write-ADTLogEntry -Message ('FACTORY_VERIFY '+$reason))}catch{}
    }
    $status
}
function Complete-FactoryUpdateResilience {
    try{
    $session=Get-ADTSession;$action=$session.DeploymentType.ToString().ToLowerInvariant()
    if($action -notin @('install','uninstall')){return}
    $configuration=$script:FactoryUpdateResilience;$code=[int]$session.GetExitCode()
    $profileId=Get-FactoryUpdateProfileId $configuration
    $mapping=@($configuration.returnCodes | Where-Object {$_.returnCode -eq $code} | Select-Object -First 1)
    $ui=Get-ADTConfig
    $damage=Get-Variable -Name FactoryInstallerDamageFailure -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    $damagedNative=$code -notin @(1602,1618) -and $damage -and $damage.exitCode -eq $code -and $damage.damage -in @('damage-unrepaired','damage-unverified')
    $root=Get-FactoryUpdateRegistryRoot
    $parameters=@{MarkerId=$configuration.markerId;Context=$configuration.context;RegistryRoot=$root}
    $existing=Get-FactoryUpdateMarker @parameters -IncludeRemovalBoot
    $removalPending=$existing -and $existing.PreviousRemovalPending -eq 1
    $waitingExit=$code -in @(1618,1602,$ui.UI.DefaultExitCode,$ui.UI.DeferExitCode) -or ($mapping.Count -and $mapping[0].type -eq 'retry')
    # A wait following removal must preserve the repair lane and count as a failed install.
    if($waitingExit -and -not $damagedNative -and -not $removalPending){
        $waiting=Get-Variable -Name FactoryRunningWaiting -Scope Script -ValueOnly -ErrorAction SilentlyContinue
        $waitReason=Get-Variable -Name FactoryRunningReason -Scope Script -ValueOnly -ErrorAction SilentlyContinue
        if(-not $waiting -or $waitReason -cnotmatch '^[a-z0-9-]{1,64}$'){$waitReason=$null}
        if($action -eq 'install'){Set-FactoryUpdateWait @parameters -TargetVersion ([string]$session.AppVersion) -Reason $waitReason -ProfileId $profileId}
        $record=[ordered]@{schema='factory.update-resilience.v1';action=$action;state='unchanged';phase='install';exitCode=$code;attempts=$null;waitReason=$waitReason}
        [void](Write-ADTLogEntry -Message ('FACTORY_OUTCOME '+($record | ConvertTo-Json -Compress)));return
    }
    $successful=-not $waitingExit -and -not $damagedNative -and $mapping.Count -and $mapping[0].type -in @('success','softReboot','hardReboot')
    if($action -eq 'uninstall'){
        if(-not $successful){return}
        $removed=Remove-FactoryUpdateMarker @parameters -ProfileId $profileId
        $state=if($removed){'removed'}else{'unchanged'};$phase='install';$attempts=0
    }else{
        $state='failed';$phase='install';$awaitingRestart=$false;$retainPending=$false
        if($successful){
            $state='ok';$phase='verify'
            if($removalPending){
                $installedVersion=Convert-FactoryRemovalVersion $session.AppVersion
                $removalVersion=Convert-FactoryRemovalVersion $existing.PreviousRemovalVersion
                $coversRemoval=$installedVersion -and $removalVersion -and $installedVersion -ge $removalVersion
            }
            if($mapping[0].type -in @('softReboot','hardReboot')){
                [void](Write-ADTLogEntry -Message 'FACTORY_VERIFY detection deferred until restart')
                if($removalPending){
                    if($coversRemoval){$state='failed';$awaitingRestart=$true}else{$retainPending=$true}
                }
            }
            else{
                $verification=Invoke-FactoryInstallVerification -Path (Join-Path $session.DirSupportFiles 'FactoryScripts\FactoryDetect.ps1')
                if($verification -eq 'negative'){$code=69050;[void]$session.SetExitCode($code);$state='failed'}
                elseif($removalPending){
                    $sameBootAndVersion=$existing.PendingRestartUtc -and $existing.RemovalBootPresent -and $installedVersion -eq $removalVersion
                    $retainPending=$verification -ne 'detected' -or -not $coversRemoval -or $sameBootAndVersion
                }
            }
        }
        $attempts=$null
        if(-not $retainPending){
            $written=Set-FactoryUpdateMarker @parameters -AppName ([string]$session.AppName) -TargetVersion ([string]$session.AppVersion) -State $state -Phase $phase -ExitCode $code -AwaitingRestart:$awaitingRestart -ProfileId $profileId
            if($written){Set-FactoryUpdateWait @parameters -ProfileId $profileId;$attempts=$written.attempts}else{$state='unchanged'}
        }
        if($awaitingRestart -or $retainPending){$state='unchanged';$attempts=$null}
    }
    $record=[ordered]@{schema='factory.update-resilience.v1';action=$action;state=$state;phase=$phase;exitCode=$code;attempts=$attempts}
    [void](Write-ADTLogEntry -Message ('FACTORY_OUTCOME '+($record | ConvertTo-Json -Compress)))
    }catch{[void](Write-FactoryResilienceWarning ('callback-failed: '+$_.Exception.Message))}
}
