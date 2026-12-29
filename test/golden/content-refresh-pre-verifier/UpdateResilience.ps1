# Package generator and endpoint runtime. ASCII only; no installer or network access.
function Set-FactoryUpdateResilience([string]$Script,$Recipe,[string]$MarkerId,[string]$Context,[string]$Source){
    if($Recipe.updateResilience -eq 'off' -or [string]::IsNullOrWhiteSpace($MarkerId)){return $Script}
    $id=([guid]$MarkerId).ToString('D').ToLowerInvariant()
    $marker='## MARK: Invocation'
    if([regex]::Matches($Script,[regex]::Escape($marker)).Count -ne 1 -or $Script.Contains('Complete-FactoryUpdateResilience')){throw 'PSADT update-resilience invocation placeholder missing or duplicated'}
    $folder=Join-Path $Source 'SupportFiles\FactoryScripts';New-Item -ItemType Directory -Path $folder -Force | Out-Null
    Copy-Item -LiteralPath $PSCommandPath -Destination (Join-Path $folder 'UpdateResilience.ps1') -Force
    $configuration=[ordered]@{markerId=$id;context=$Context;returnCodes=$(if($Recipe.installerPolicy){@($Recipe.installerPolicy.returnCodes)}else{@(@{returnCode=0;type='success'},@{returnCode=1707;type='success'},@{returnCode=3010;type='softReboot'},@{returnCode=1641;type='hardReboot'},@{returnCode=1618;type='retry'})})}
    $encoded=ConvertTo-FactoryJsonExpression $configuration
    $load=". (Join-Path `$adtSession.DirSupportFiles 'FactoryScripts\UpdateResilience.ps1')`r`n`$script:FactoryUpdateResilience = $encoded`r`nAdd-ADTModuleCallback -Hookpoint PreClose -Callback (Get-Command Complete-FactoryUpdateResilience)`r`n"
    $Script.Replace($marker,$marker+"`r`n"+$load)
}
function Write-FactoryResilienceWarning([string]$Message){
    try{[void](Write-ADTLogEntry -Message ('FACTORY_UPDATE '+$Message) -Severity 2)}catch{}
}
function New-FactoryFailedUpdateRequirementClause([string]$MarkerId,[ValidateSet('machine','user')][string]$Context='machine'){
    if([string]::IsNullOrWhiteSpace($MarkerId)){return ''}
    $id=([guid]$MarkerId).ToString('D').ToLowerInvariant()
    $hive=if($Context -eq 'user'){'CurrentUser'}else{'LocalMachine'}
    $view=if($Context -eq 'user'){'Default'}else{'Registry64'}
    @"
`$factoryFailedUpdate = `$false
`$factoryMarkerBase = `$null; `$factoryMarker = `$null
try {
    `$factoryMarkerBase = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::$hive,[Microsoft.Win32.RegistryView]::$view)
    `$factoryMarker = `$factoryMarkerBase.OpenSubKey('SOFTWARE\FLYTIMP\UpdateHealth\$id',`$false)
    if (`$factoryMarker -and `$factoryMarker.GetValueKind('State') -eq [Microsoft.Win32.RegistryValueKind]::String -and `$factoryMarker.GetValueKind('RecipeId') -eq [Microsoft.Win32.RegistryValueKind]::String) {
        `$factoryFailedUpdate = `$factoryMarker.GetValue('State') -ceq 'failed' -and `$factoryMarker.GetValue('RecipeId') -ieq '$id'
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
function Get-FactoryUpdateMarker([string]$MarkerId,[string]$Context='system',[string]$RegistryRoot='SOFTWARE\FLYTIMP\UpdateHealth'){
    $base=$null;$key=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant();$base=Open-FactoryUpdateMarkerBase $Context;$key=$base.OpenSubKey($RegistryRoot+'\'+$id,$false)
        if(-not $key){return}
        $values=@{};foreach($name in $key.GetValueNames()){$values[$name]=$key.GetValue($name,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}
        $values
    }catch{Write-FactoryResilienceWarning ('marker-read-failed: '+$_.Exception.Message)}
    finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}
}
function Set-FactoryUpdateMarker([string]$MarkerId,[string]$Context='system',[string]$AppName,[string]$TargetVersion,[ValidateSet('ok','failed')][string]$State,[ValidateSet('install','verify')][string]$Phase,[int]$ExitCode,[string]$RegistryRoot='SOFTWARE\FLYTIMP\UpdateHealth'){
    $base=$null;$key=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant();$base=Open-FactoryUpdateMarkerBase $Context
        # Inherit the registry's default ACLs; never broaden device permissions.
        $key=$base.CreateSubKey($RegistryRoot+'\'+$id)
        $attempts=0L
        if($State -eq 'failed'){$old=$key.GetValue('Attempts',0);$attempts=[Math]::Min([int]::MaxValue,([Math]::Max(0,[long]$old)+1))}
        $name=[regex]::Replace($AppName,'[\p{Cc}]','');if($name.Length -gt 64){$name=$name.Substring(0,64)}
        $version=[regex]::Replace($TargetVersion,'[^A-Za-z0-9._+-]','_');if(-not $version){$version='_'};if($version.Length -gt 32){$version=$version.Substring(0,32)}
        $now=[DateTime]::UtcNow.ToString('o')
        foreach($entry in @{SchemaVersion=1;Attempts=[int]$attempts;LastExitCode=$ExitCode;Resilience=1}.GetEnumerator()){$key.SetValue($entry.Key,[int]$entry.Value,[Microsoft.Win32.RegistryValueKind]::DWord)}
        # RecipeId is the C2 registry value name; its value is the application marker ID.
        foreach($entry in @{RecipeId=$id;AppName=$name;State=$State;Phase=$Phase;TargetVersion=$version;LastAttemptUtc=$now}.GetEnumerator()){$key.SetValue($entry.Key,[string]$entry.Value,[Microsoft.Win32.RegistryValueKind]::String)}
        if($State -eq 'ok'){$key.SetValue('LastSuccessUtc',$now,[Microsoft.Win32.RegistryValueKind]::String)}
        @{state=$State;phase=$Phase;attempts=[int]$attempts}
    }catch{Write-FactoryResilienceWarning ('marker-write-failed: '+$_.Exception.Message)}
    finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}
}
function Remove-FactoryUpdateMarker([string]$MarkerId,[string]$Context='system',[string]$RegistryRoot='SOFTWARE\FLYTIMP\UpdateHealth'){
    $base=$null
    try{$id=([guid]$MarkerId).ToString('D').ToLowerInvariant();$base=Open-FactoryUpdateMarkerBase $Context;$base.DeleteSubKeyTree($RegistryRoot+'\'+$id,$false)}
    catch{Write-FactoryResilienceWarning ('marker-remove-failed: '+$_.Exception.Message)}
    finally{if($base){$base.Dispose()}}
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
        public ResilienceChild(int outputLimit) { limit = Math.Max(0, Math.Min(4096, outputLimit)); }
        void Drain(Stream stream) {
            byte[] buffer = new byte[512]; int count;
            try { while ((count = stream.Read(buffer, 0, buffer.Length)) > 0) {
                lock (output) { int keep = Math.Min(count, limit - (int)output.Length); if (keep > 0) output.Write(buffer, 0, keep); }
            } } catch (IOException) {} catch (ObjectDisposedException) {}
        }
        public void Start(string executable, string script) {
            job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new InvalidOperationException("Cannot create verification job");
            ExtendedLimits limits = new ExtendedLimits(); limits.Basic.Flags = 0x2000;
            int size = Marshal.SizeOf(limits); IntPtr data = Marshal.AllocHGlobal(size);
            try { Marshal.StructureToPtr(limits, data, false); if (!SetInformationJobObject(job, 9, data, (uint)size)) throw new InvalidOperationException("Cannot bound verification job"); }
            finally { Marshal.FreeHGlobal(data); }
            process.StartInfo = new ProcessStartInfo(executable, "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + script + "\" -Explain") {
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
            stdout = Task.Run(() => Drain(process.StandardOutput.BaseStream));
            stderr = Task.Run(() => Drain(process.StandardError.BaseStream));
        }
        public bool Wait(int milliseconds) { return process.WaitForExit(Math.Max(0, milliseconds)); }
        public int ExitCode { get { return process.ExitCode; } }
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
    $clock=[Diagnostics.Stopwatch]::StartNew();$captured=New-Object IO.MemoryStream;$status='skipped';$reason='verification-skipped'
    try{
        if(-not $PowerShellPath){$PowerShellPath=Get-FactoryVerificationPowerShell}
        if(-not (Test-Path -LiteralPath $Path -PathType Leaf)){throw 'Detection script unavailable'}
        Initialize-FactoryVerificationProcess
        foreach($offset in @($RetrySeconds | Select-Object -First 4)){
            $remaining=$BudgetSeconds*1000-[int]$clock.ElapsedMilliseconds
            $delay=[Math]::Max(0,$offset*1000-[int]$clock.ElapsedMilliseconds)
            if($remaining -le 0 -or $delay -ge $remaining){throw 'Verification budget exceeded'}
            if($delay){Start-Sleep -Milliseconds $delay}
            $child=New-Object Factory.ResilienceChild (4096-[int]$captured.Length)
            try{
                $child.Start($PowerShellPath,$Path)
                $remaining=$BudgetSeconds*1000-[int]$clock.ElapsedMilliseconds
                if($remaining -le 0 -or -not $child.Wait($remaining)){throw 'Verification child timed out'}
                $code=$child.ExitCode
                $child.FinishOutput([Math]::Max(0,[Math]::Min(100,$BudgetSeconds*1000-[int]$clock.ElapsedMilliseconds)))
                if($code -eq 0){$status='detected';$reason='detected';break}
                $status='negative';$reason='target-not-detected'
            }finally{$bytes=$child.Output;$captured.Write($bytes,0,$bytes.Length);$child.Dispose()}
        }
        if($clock.ElapsedMilliseconds -ge $BudgetSeconds*1000){throw 'Verification budget exceeded'}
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
    $mapping=@($configuration.returnCodes | Where-Object {$_.returnCode -eq $code} | Select-Object -First 1)
    $ui=Get-ADTConfig
    if($code -in @(1618,1602,$ui.UI.DefaultExitCode,$ui.UI.DeferExitCode) -or ($mapping.Count -and $mapping[0].type -eq 'retry')){
        $record=[ordered]@{schema='factory.update-resilience.v1';action=$action;state='unchanged';phase='install';exitCode=$code;attempts=$null}
        [void](Write-ADTLogEntry -Message ('FACTORY_OUTCOME '+($record | ConvertTo-Json -Compress)));return
    }
    $successful=$mapping.Count -and $mapping[0].type -in @('success','softReboot','hardReboot')
    $root='SOFTWARE\FLYTIMP\UpdateHealth'
    # Test seam: production generation never sets this variable.
    $testRoot=Get-Variable -Name FactoryUpdateRegistryRootForTests -Scope Script -ErrorAction SilentlyContinue
    if($testRoot -and $testRoot.Value){$root=[string]$testRoot.Value}
    $parameters=@{MarkerId=$configuration.markerId;Context=$configuration.context;RegistryRoot=$root}
    if($action -eq 'uninstall'){
        if(-not $successful){return}
        [void](Remove-FactoryUpdateMarker @parameters)
        $state='removed';$phase='install';$attempts=0
    }else{
        $state='failed';$phase='install'
        if($successful){
            $state='ok';$phase='verify'
            if($mapping[0].type -in @('softReboot','hardReboot')){[void](Write-ADTLogEntry -Message 'FACTORY_VERIFY detection deferred until restart')}
            else{
                $verification=Invoke-FactoryInstallVerification -Path (Join-Path $session.DirSupportFiles 'FactoryScripts\FactoryDetect.ps1')
                if($verification -eq 'negative'){$code=69050;[void]$session.SetExitCode($code);$state='failed'}
            }
        }
        $written=Set-FactoryUpdateMarker @parameters -AppName ([string]$session.AppName) -TargetVersion ([string]$session.AppVersion) -State $state -Phase $phase -ExitCode $code
        $attempts=if($written){$written.attempts}else{$null}
    }
    $record=[ordered]@{schema='factory.update-resilience.v1';action=$action;state=$state;phase=$phase;exitCode=$code;attempts=$attempts}
    [void](Write-ADTLogEntry -Message ('FACTORY_OUTCOME '+($record | ConvertTo-Json -Compress)))
    }catch{[void](Write-FactoryResilienceWarning ('callback-failed: '+$_.Exception.Message))}
}
