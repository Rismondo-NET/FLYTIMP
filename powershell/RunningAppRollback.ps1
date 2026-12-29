# Bounded deletion recovery, not a filesystem transaction. Windows PowerShell 5.1.
# Test-only FactoryRollbackTestTrustedOwnerSids: one script-scope reader adds account SIDs to owner/ACL trust; no external input or shipped setter. Invalid lists are ignored with a warning.
# Test-only FactoryRollbackTestTrustBoundary: one script-scope reader accepts a protected boundary strictly below the fixture Scratch parameter; no external input or shipped setter. Invalid values are ignored with a warning.
$script:FactoryRollbackLimits=@{Bytes=256MB;Files=5000;Depth=12;FileBytes=64MB;Reserve=1GB;Seconds=20;RestoreSeconds=20;CleanupSeconds=20;AreaBytes=1GB;Entries=8;AgeHours=24;ManifestBytes=4MB;Keys=32;Values=256;RegistryBytes=512KB;Roots=32;AreaScan=64;FactsFiles=5000;FactsExecutables=128;FactsKeys=32;FactsSeconds=2}
function Get-FactoryRollbackLimits {$script:FactoryRollbackLimits.Clone()}
function Get-FactoryRollbackNow {[DateTime]::UtcNow}
function Get-FactoryRollbackElapsed($Watch){$Watch.Elapsed.TotalSeconds}
function Get-FactoryRollbackArea {$programs=if($env:ProgramW6432){$env:ProgramW6432}else{$env:ProgramFiles};Join-Path $programs 'FLYTIMP\Rollback'}
function Test-FactoryRollbackMachine {[Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ceq 'S-1-5-18'}
function Get-FactoryRollbackFreeSpace([string]$Path){(New-Object IO.DriveInfo([IO.Path]::GetPathRoot($Path))).AvailableFreeSpace}
function New-FactoryRollbackSecurity {
    $security=New-Object Security.AccessControl.DirectorySecurity;$security.SetAccessRuleProtection($true,$false)
    $security.SetOwner((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')))
    foreach($sid in @('S-1-5-18','S-1-5-32-544')){$security.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)),'FullControl','ContainerInherit,ObjectInherit','None','Allow')))}
    $security
}
function Set-FactoryRollbackDirectorySecurity([string]$Path){[IO.Directory]::SetAccessControl($Path,(New-FactoryRollbackSecurity))}
function Test-FactoryRollbackStorageSecurity([string]$Path){
    try{
        if(-not (Test-FactoryRunningSafePath $Path)){return $false}
        $security=[IO.Directory]::GetAccessControl($Path)
        Test-FactoryRollbackStorageAcl $security
    }catch{$false}
}
function Test-FactoryRollbackStorageAcl($Security){
    $trusted=Get-FactoryRollbackTrustedSids -Storage
    if(-not $Security.AreAccessRulesProtected -or $Security.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted){return $false}
    foreach($rule in $Security.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){if($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted){return $false}}
    $true
}
function Initialize-FactoryRollbackIo {
    if('Factory.RollbackIo' -as [type]){return}
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
namespace Factory { public static class RollbackIo {
 [StructLayout(LayoutKind.Sequential)] struct Info { public uint Attributes; public System.Runtime.InteropServices.ComTypes.FILETIME Created,Accessed,Written; public uint Volume,High,Low,Links,IndexHigh,IndexLow; }
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern SafeFileHandle CreateFileW(string path,uint access,uint share,IntPtr security,uint creation,uint flags,IntPtr template);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle handle,out Info info);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern uint GetFileAttributesW(string path);
 public static int State(string path) {uint value=GetFileAttributesW(path);if(value==0xffffffff){int error=Marshal.GetLastWin32Error();if(error==2||error==3)return 0;throw new System.ComponentModel.Win32Exception(error);}return (value&0x400)!=0?3:((value&0x10)!=0?2:1);}
 [DllImport("advapi32.dll")] static extern uint GetSecurityInfo(SafeFileHandle handle,int kind,int information,out IntPtr owner,out IntPtr group,out IntPtr dacl,out IntPtr sacl,out IntPtr descriptor);
 [DllImport("advapi32.dll")] static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
 [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr value);
 static SafeFileHandle Open(string path,bool directory) {
  var handle=CreateFileW(path,directory?0x20081u:0x80000000u,directory?3u:7u,IntPtr.Zero,3,0x00200000u|(directory?0x02000000u:0x08000000u),IntPtr.Zero);
  if(handle.IsInvalid) {handle.Dispose();throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
  Info info;
  if(!GetFileInformationByHandle(handle,out info) || (info.Attributes&0x400)!=0 || ((info.Attributes&0x10)!=0)!=directory) {handle.Dispose();throw new IOException("Unsafe file object");}
  return handle;
 }
 public static FileStream Read(string path) {return new FileStream(Open(path,false),FileAccess.Read,65536,false);}
 public sealed class CopyResult {public long Size;public string Hash;}
 static string Digest(byte[] value) {return BitConverter.ToString(value).Replace("-","").ToLowerInvariant();}
 static void Budget(System.Diagnostics.Stopwatch watch,double seconds) {if(watch.Elapsed.TotalSeconds>seconds)throw new IOException("time-budget");}
 public static string Hash(string path,System.Diagnostics.Stopwatch watch,double seconds) {
  using(var input=Read(path))using(var hash=System.Security.Cryptography.SHA256.Create()) {
   byte[] buffer=new byte[65536];int count;
   while((count=input.Read(buffer,0,buffer.Length))>0){Budget(watch,seconds);hash.TransformBlock(buffer,0,count,buffer,0);}
   hash.TransformFinalBlock(new byte[0],0,0);return Digest(hash.Hash);
  }
 }
 public static CopyResult Copy(string source,string destination,System.Diagnostics.Stopwatch watch,double seconds,long expected) {
  using(var input=Read(source)) {
   if(expected<0||input.Length!=expected)throw new IOException("source-changed");
   using(var output=new FileStream(destination,FileMode.CreateNew,FileAccess.Write,FileShare.None,65536))using(var hash=System.Security.Cryptography.SHA256.Create()) {
    byte[] buffer=new byte[65536];int count;long length=0;
    while((count=input.Read(buffer,0,buffer.Length))>0){Budget(watch,seconds);if(length+count>expected)throw new IOException("source-changed");output.Write(buffer,0,count);hash.TransformBlock(buffer,0,count,buffer,0);length+=count;}
    if(length!=expected)throw new IOException("source-changed");hash.TransformFinalBlock(new byte[0],0,0);output.Flush(true);
    return new CopyResult{Size=length,Hash=Digest(hash.Hash)};
   }
  }
 }

 public static CopyResult Prepare(string source,string staged,System.Diagnostics.Stopwatch watch,double seconds,long expected,string digest) {
  if(new FileInfo(source).Length!=expected || Hash(source,watch,seconds)!=digest)throw new IOException("hash-mismatch");
  var result=Copy(source,staged,watch,seconds,expected);
  if(result.Hash!=digest || Hash(staged,watch,seconds)!=digest)throw new IOException("hash-mismatch");
  return result;
 }
 static System.Security.AccessControl.DirectorySecurity Security(SafeFileHandle handle) {
  IntPtr owner,group,dacl,sacl,descriptor;uint error=GetSecurityInfo(handle,1,5,out owner,out group,out dacl,out sacl,out descriptor);
  if(error!=0)throw new System.ComponentModel.Win32Exception((int)error);
  try {int size=checked((int)GetSecurityDescriptorLength(descriptor));if(size>65536)throw new IOException("ACL too large");var bytes=new byte[size];Marshal.Copy(descriptor,bytes,0,size);var security=new System.Security.AccessControl.DirectorySecurity();security.SetSecurityDescriptorBinaryForm(bytes);return security;}
  finally{LocalFree(descriptor);}
 }
 public static Pins Pin(string target,bool create) {return Pin(target,create,null,null);}
 public static Pins Pin(string target,bool create,Func<System.Security.AccessControl.DirectorySecurity,bool> trust,System.Security.AccessControl.DirectorySecurity protection) {return Pin(target,create,trust,protection,null);}
 public static Pins Pin(string target,bool create,Func<System.Security.AccessControl.DirectorySecurity,bool> trust,System.Security.AccessControl.DirectorySecurity protection,string boundary) {
  var handles=new Pins();
  try {
   string directory=Path.GetDirectoryName(Path.GetFullPath(target)),current=Path.GetPathRoot(directory);
   if(!String.IsNullOrEmpty(boundary)) {
    boundary=Path.GetFullPath(boundary).TrimEnd('\\');
    if(!String.Equals(directory,boundary,StringComparison.OrdinalIgnoreCase) && !directory.StartsWith(boundary+"\\",StringComparison.OrdinalIgnoreCase))throw new IOException("Target outside test boundary");
    current=boundary;
   }
   handles.Items.Add(Open(current,true));
   if(trust!=null && !trust(Security(handles.Items[handles.Items.Count-1])))throw new IOException("Untrusted directory");
   foreach(string part in directory.Substring(current.Length).Split(new[]{'\\'},StringSplitOptions.RemoveEmptyEntries)) {
    current=Path.Combine(current,part);
    if(create && !Directory.Exists(current)) {if(protection==null)Directory.CreateDirectory(current);else Directory.CreateDirectory(current,protection);}
    handles.Items.Add(Open(current,true));
    // Validate the opened object before creating or reading anything beneath it.
    if(trust!=null && !trust(Security(handles.Items[handles.Items.Count-1])))throw new IOException("Untrusted directory");
   }
   return handles;
  } catch {handles.Dispose();throw;}
 }
 public sealed class Pins:IDisposable {
  public List<SafeFileHandle> Items=new List<SafeFileHandle>();
  public IDisposable LockHandle;
  public System.Security.AccessControl.DirectorySecurity[] Security() {
   var result=new List<System.Security.AccessControl.DirectorySecurity>();
   foreach(var handle in Items)result.Add(RollbackIo.Security(handle));return result.ToArray();
  }
  public void Dispose(){if(LockHandle!=null){LockHandle.Dispose();LockHandle=null;}for(int i=Items.Count-1;i>=0;i--)Items[i].Dispose();}
 }
}}
'@ -ErrorAction Stop
}
function New-FactoryRollbackLock([string]$Area){
    # Caller holds trusted ancestor pins. An unheld file left by power loss is reusable.
    try{New-Object IO.FileStream((Join-Path $Area '.optional.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None,1,[IO.FileOptions]::DeleteOnClose)}
    catch{
        $lockError=$_.Exception;while($lockError.InnerException){$lockError=$lockError.InnerException}
        $code=$lockError.HResult -band 65535
        if($lockError -is [IO.IOException] -and $code -eq 32){throw 'area-lock-contended'}
        if($code -eq 5){throw 'area-lock-denied'}
        throw 'area-lock-unavailable'
    }
}
function New-FactoryRollbackArea {
    # Never repair unsafe existing snapshot storage.
    $areaPins=$null
    try{
        $area=[IO.Path]::GetFullPath((Get-FactoryRollbackArea)).TrimEnd('\')
        if(-not (Test-FactoryRunningSafePath $area)){throw 'area-reparse'}
        if(-not (Test-FactoryRollbackRootSecurity $area)){throw 'area-untrusted'}
        $areaExisted=[IO.Directory]::Exists($area)
        if($areaExisted -and -not (Test-FactoryRollbackStorageSecurity $area)){throw 'area-untrusted'}
        $areaPins=New-FactoryRollbackPins (Join-Path $area '.area-guard') $true -Protect
        if(-not (Test-FactoryRollbackPins $areaPins)){throw 'area-untrusted'}
        Set-FactoryRollbackDirectorySecurity $area
        if(-not (Test-FactoryRollbackStorageSecurity $area)){throw 'area-untrusted'}
        $result=@{area=$area;pins=$areaPins};$areaPins=$null;$result
    }finally{if($areaPins){$areaPins.Dispose()}}
}
function Write-FactoryRollbackOutcome([string]$Reason,$Counts=$null,$ExitCode=$null){
    try{
        $record=[ordered]@{schema='factory.rollback.v1';time=(Get-FactoryRollbackNow).ToString('o');reason=$Reason;exitCode=$ExitCode;updated=$false}
        if($Counts){foreach($key in $Counts.Keys){$record[$key]=$Counts[$key]}}
        [void](Write-ADTLogEntry -Message ('FACTORY_OUTCOME '+($record | ConvertTo-Json -Compress -Depth 5)))
    }catch{}
}
function Test-FactoryRollbackRoot([string]$Path,$Guard=$null){
    if(-not $Guard){$Guard=Get-FactoryRunningRootGuard};$guard=$Guard
    if((ConvertTo-FactoryRunningRoot $Path $guard) -cne $Path){return $false}
    if(@($guard.profiles | Where-Object {$_ -and ($Path -ieq $_ -or $Path.StartsWith(([string]$_).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase))}).Count){return $false}
    (Test-FactoryRunningSafePath $Path) -and (Test-FactoryRollbackRootSecurity $Path)
}
function Test-FactoryRollbackRootSecurity([string]$Path){
    # Creation of subdirectories alone is normal on volume/ProgramData roots.
    # Reject rights that can replace an existing ancestor or set a reparse point.
    $current=$Path;$boundary=Get-FactoryRollbackTrustBoundary ($Path+'\.trust-guard')
    try{
        while($current){
            if([IO.Directory]::Exists($current)){
                if(-not (Test-FactoryRollbackDirectoryAcl ([IO.Directory]::GetAccessControl($current)))){return $false}
            }
            if($boundary -and $current -ieq $boundary){break}
            $current=[IO.Path]::GetDirectoryName($current)
        };$true
    }catch{$false}
}
function Get-FactoryRollbackTrustedSids([switch]$Storage){
    $trusted=@('S-1-5-18','S-1-5-32-544')
    if(-not $Storage){$trusted+=@('S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')}
    $seam=Get-Variable -Scope Script -Name 'FactoryRollbackTestTrustedOwnerSids' -ErrorAction SilentlyContinue
    if($seam){
        try{
            $extra=@($seam.Value);$accepted=@()
            if(-not $extra.Count -or $extra.Count -gt 8){throw 'invalid-test-owners'}
            foreach($value in $extra){
                # Non-reserved account SID form excludes built-in, broad and service SIDs.
                if($value -isnot [string] -or $value -cnotmatch '^S-1-5-21-\d+-\d+-\d+-\d+$'){throw 'invalid-test-owners'}
                $sid=New-Object Security.Principal.SecurityIdentifier($value)
                if(-not $sid.IsAccountSid() -or [uint64]($sid.Value.Split('-')[-1]) -lt 1000 -or $sid.Value -in $accepted){throw 'invalid-test-owners'}
                $accepted+=@($sid.Value)
            }
            $trusted+=$accepted
        }catch{[void](Write-ADTLogEntry -Message 'FACTORY_ROLLBACK_TEST_OWNER_SEAM_REJECTED' -Severity 2)}
    }
    $trusted
}
function Get-FactoryRollbackTrustBoundary([string]$Target){
    $seam=Get-Variable -Scope Script -Name 'FactoryRollbackTestTrustBoundary' -ErrorAction SilentlyContinue
    if(-not $seam){return ''}
    try{
        $value=$seam.Value;$fixture=Get-Variable -Scope Script -Name 'Scratch' -ErrorAction SilentlyContinue
        if($value -isnot [Collections.IDictionary] -or $value.Count -ne 2 -or -not $fixture -or $fixture.Value -isnot [string]){throw 'invalid-test-boundary'}
        if($value.tempRoot -isnot [string] -or $value.boundary -isnot [string]){throw 'invalid-test-boundary'}
        $root=[IO.Path]::GetFullPath($value.tempRoot);$boundary=[IO.Path]::GetFullPath($value.boundary)
        if($root -cne $value.tempRoot -or $boundary -cne $value.boundary -or $root -cne [IO.Path]::GetFullPath($fixture.Value)){throw 'invalid-test-boundary'}
        if($root -notmatch '^[A-Za-z]:\\' -or $root -ieq [IO.Path]::GetPathRoot($root) -or -not $boundary.StartsWith($root.TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'invalid-test-boundary'}
        foreach($folder in @([Environment]::GetFolderPath('Windows'),[Environment]::GetFolderPath('ProgramFiles'),[Environment]::GetFolderPath('ProgramFilesX86'))){
            if($folder -and ($root -ieq $folder -or $root.StartsWith($folder.TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase) -or $boundary -ieq $folder -or $boundary.StartsWith($folder.TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase))){throw 'invalid-test-boundary'}
        }
        $profile=[Environment]::GetFolderPath('UserProfile')
        foreach($folder in @($profile,[IO.Path]::GetDirectoryName($profile))){if($folder -and ($root -ieq $folder -or $boundary -ieq $folder)){throw 'invalid-test-boundary'}}
        $current=$boundary
        while($current -and $current.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)){
            if(-not [IO.Directory]::Exists($current) -or ([IO.File]::GetAttributes($current) -band [IO.FileAttributes]::ReparsePoint)){throw 'invalid-test-boundary'}
            if($current -ieq $root){break};$current=[IO.Path]::GetDirectoryName($current)
        }
        $acl=[IO.Directory]::GetAccessControl($boundary)
        if(-not (Test-FactoryRollbackStorageAcl $acl)){throw 'invalid-test-boundary'}
        $directory=[IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Target))
        if($directory -ine $boundary -and -not $directory.StartsWith($boundary+'\',[StringComparison]::OrdinalIgnoreCase)){return ''}
        $boundary
    }catch{[void](Write-ADTLogEntry -Message 'FACTORY_ROLLBACK_TEST_BOUNDARY_SEAM_REJECTED' -Severity 2);''}
}
function Test-FactoryRollbackDirectoryAcl($Acl){
    $trusted=Get-FactoryRollbackTrustedSids
    if($Acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted){return $false}
    foreach($rule in $Acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
        if($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -in $trusted -or ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)){continue}
        # Concrete write/reparse/delete/ACL rights plus generic write/all rights.
        if(([int]$rule.FileSystemRights -band 0x500D0152) -ne 0){return $false}
    };$true
}
function Test-FactoryRollbackPins($Pins){foreach($acl in $Pins.Security()){if(-not (Test-FactoryRollbackDirectoryAcl $acl)){return $false}};$true}
function Get-FactoryRollbackTrustCallback {[Func[Security.AccessControl.DirectorySecurity,bool]]{param($Acl) Test-FactoryRollbackDirectoryAcl $Acl}}
function New-FactoryRollbackPins([string]$Target,[bool]$Create,[switch]$Protect){
    Initialize-FactoryRollbackIo;$security=$null;if($Protect){$security=New-FactoryRollbackSecurity}
    $boundary=Get-FactoryRollbackTrustBoundary $Target
    if($boundary){return [Factory.RollbackIo]::Pin($Target,$Create,(Get-FactoryRollbackTrustCallback),$security,$boundary)}
    [Factory.RollbackIo]::Pin($Target,$Create,(Get-FactoryRollbackTrustCallback),$security)
}
function Get-FactoryRollbackCachedPins([string]$Target,[bool]$Create,$Cache){
    $directory=[IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Target))
    if(-not $Cache.ContainsKey($directory)){
        $pins=New-FactoryRollbackPins $Target $Create
        if(-not (Test-FactoryRollbackPins $pins)){$pins.Dispose();throw 'root-changed'}
        $Cache[$directory]=$pins
    }
}
function Protect-FactoryRollbackExistingParent([string]$Target,$Cache){
    $parent=[IO.Path]::GetDirectoryName($Target)
    while(-not [IO.Directory]::Exists($parent)){$parent=[IO.Path]::GetDirectoryName($parent);if(-not $parent){throw 'root-changed'}}
    if(-not $Cache.ContainsKey($parent)){Get-FactoryRollbackCachedPins ([IO.Path]::Combine($parent,'.rollback-guard')) $false $Cache}
}
function Get-FactoryRollbackFileFacts($Roots,$Watch,$Limits){
    $result=@{count=0;executables=@();complete=$true};$pending=New-Object Collections.Stack;$pins=@{}
    foreach($root in $Roots){if([IO.Directory]::Exists($root)){$pending.Push(@{path=$root;depth=0})}}
    try{
        while($pending.Count){
            Test-FactoryRollbackBudget $Watch $Limits.FactsSeconds;$item=$pending.Pop()
            Get-FactoryRollbackCachedPins (Join-Path $item.path '.facts-guard') $false $pins
            foreach($entry in (New-Object IO.DirectoryInfo($item.path)).EnumerateFileSystemInfos()){
                Test-FactoryRollbackBudget $Watch $Limits.FactsSeconds
                if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint){continue}
                if($entry -is [IO.DirectoryInfo]){if($item.depth -ge $Limits.Depth){$result.complete=$false}else{$pending.Push(@{path=$entry.FullName;depth=($item.depth+1)})};continue}
                if($result.count -ge $Limits.FactsFiles){$result.complete=$false;return $result};$result.count++
                if($entry.Name -match '(?i)\.exe$'){
                    if($result.executables.Count -ge $Limits.FactsExecutables){$result.complete=$false}else{$result.executables+=@($entry.FullName)}
                }
            }
        }
    }catch{$result.complete=$false}finally{foreach($pin in $pins.Values){$pin.Dispose()}}
    $result
}
function Get-FactoryRollbackPreFacts {
    $facts=@{complete=$false;roots=@();registration=@();executables=@();count=0};$watch=[Diagnostics.Stopwatch]::StartNew()
    try{
        $policy=Get-FactoryInstallerFailurePolicy;if(-not $policy -or $policy.context -ne 'system'){return $facts}
        $limits=Get-FactoryRollbackLimits;$guard=Get-FactoryRunningRootGuard
        $entries=@(Get-FactoryRunningRegistrations $policy.discovery $watch);$record=Get-FactoryRunningRecord $policy.markerId
        if($entries.Count -gt $limits.FactsKeys){return $facts}
        $facts.registration=@($entries | ForEach-Object {@{key=$_.key;view=$_.view}})
        $roots=@(@($entries | ForEach-Object {$_.installLocation})+@($record.roots) | Where-Object {$_} | Sort-Object -Unique)
        if(-not $roots.Count -and $policy.discovery.discovery.identities.Count){
            $found=Get-FactoryRunningDiscovery $policy.discovery
            if($found.signal -match 'identity'){$roots=@($found.roots)}
            if(-not $roots.Count -and $found.complete -and -not $found.names.Count -and -not $entries.Count){$facts.complete=$true}
        }
        if(-not $roots.Count){return $facts}
        if($roots.Count -gt $limits.Roots){return $facts}
        $safe=@();foreach($root in $roots){$canonical=ConvertTo-FactoryRunningRoot $root $guard;if(-not $canonical -or -not (Test-FactoryRollbackRoot $canonical $guard)){return $facts};$safe+=@($canonical)}
        $outer=@();foreach($root in @($safe | Sort-Object Length)){if(-not @($outer | Where-Object {$root -ieq $_ -or $root.StartsWith($_+'\',[StringComparison]::OrdinalIgnoreCase)}).Count){$outer+=@($root)}}
        $facts.roots=$outer;$files=Get-FactoryRollbackFileFacts $outer $watch $limits
        $facts.executables=$files.executables;$facts.count=$files.count;$facts.complete=$files.complete
        $names=@(@($record.executables)+@($policy.discovery.discovery.profiles | ForEach-Object {$_.binaryFileName}) | Where-Object {$_} | Sort-Object -Unique | Select-Object -First $limits.FactsExecutables)
        foreach($root in $safe){foreach($name in $names){
            Test-FactoryRollbackBudget $watch $limits.FactsSeconds;$path=Join-Path $root $name
            if((Test-FactoryRunningSafePath $path) -and [IO.File]::Exists($path) -and $facts.executables -inotcontains $path){
                if($facts.executables.Count -ge $limits.FactsExecutables){$facts.complete=$false}else{$facts.executables+=@($path)}
            }
        }}
    }catch{}finally{$watch.Stop()}
    $facts
}
function Test-FactoryRollbackDamage($Facts){
    $result=@{damaged=$false;complete=$false;missingExecutables=0;missingRegistration=0}
    if(-not $Facts){return $result}
    $watch=[Diagnostics.Stopwatch]::StartNew()
    try{
        $limits=Get-FactoryRollbackLimits;$guard=Get-FactoryRunningRootGuard
        foreach($registration in $Facts.registration){
            Test-FactoryRollbackBudget $watch $limits.FactsSeconds
            $base=Open-FactoryRunningRegistrationBase ([Microsoft.Win32.RegistryView]::$($registration.view));$key=$null
            try{$key=$base.OpenSubKey((Get-FactoryRunningRegistrationRoot)+'\'+$registration.key);if(-not $key){$result.missingRegistration++;$result.damaged=$true}}finally{if($key){$key.Dispose()};$base.Dispose()}
        }
        foreach($root in $Facts.roots){if(-not (Test-FactoryRollbackRoot $root $guard)){return $result}}
        foreach($path in $Facts.executables){
            Test-FactoryRollbackBudget $watch $limits.FactsSeconds
            if(-not (Test-FactoryRunningSafePath $path)){return $result}
            if(-not [IO.File]::Exists($path)){$result.missingExecutables++;$result.damaged=$true}
        }
        $after=Get-FactoryRollbackFileFacts $Facts.roots $watch $limits
        # A complete post-count below 75% of even a capped pre-count proves loss.
        if($Facts.count -gt 0 -and $after.complete -and $after.count*4 -le $Facts.count*3){$result.damaged=$true}
        $result.complete=$Facts.complete -and $after.complete
    }catch{}finally{$watch.Stop()}
    $result
}
function Test-FactoryRollbackBudget($Watch,[double]$Seconds){if((Get-FactoryRollbackElapsed $Watch) -gt $Seconds){throw 'time-budget'}}
function Get-FactoryRollbackHash([string]$Path,$Watch=$null,[double]$Seconds=0){
    if(-not $Watch){$Watch=[Diagnostics.Stopwatch]::StartNew()}
    if($Seconds -le 0){$Seconds=(Get-FactoryRollbackLimits).RestoreSeconds}
    Initialize-FactoryRollbackIo;Test-FactoryRollbackBudget $Watch $Seconds
    try{[Factory.RollbackIo]::Hash($Path,$Watch,$Seconds)}catch{if($_.Exception.GetBaseException().Message -eq 'time-budget'){throw 'time-budget'};throw}
}
function Copy-FactoryRollbackFile([string]$Source,[string]$Destination,$Watch,[double]$Seconds,[long]$ExpectedSize=-1,[bool]$Pinned=$false){
    if(-not $Pinned -and (-not (Test-FactoryRunningSafePath $Source) -or -not (Test-FactoryRunningSafePath $Destination))){throw 'reparse-path'}
    Initialize-FactoryRollbackIo;Test-FactoryRollbackBudget $Watch $Seconds
    try{[Factory.RollbackIo]::Copy($Source,$Destination,$Watch,$Seconds,$ExpectedSize)}catch{
        $reason=$_.Exception.GetBaseException().Message
        if($reason -in @('time-budget','source-changed')){throw $reason};throw
    }
}
function Remove-FactoryRollbackTree([string]$Path,$Watch=$null){
    if(-not $Watch){$Watch=[Diagnostics.Stopwatch]::StartNew()}
    $limits=Get-FactoryRollbackLimits
    $area=[IO.Path]::GetFullPath((Get-FactoryRollbackArea)).TrimEnd('\')
    $full=[IO.Path]::GetFullPath($Path).TrimEnd('\')
    if(-not $full.StartsWith($area+'\',[StringComparison]::OrdinalIgnoreCase) -or -not (Test-FactoryRunningSafePath ([IO.Path]::GetDirectoryName($full)))){throw 'cleanup-path'}
    if(-not [IO.Directory]::Exists($full)){return}
    if(([IO.File]::GetAttributes($full) -band [IO.FileAttributes]::ReparsePoint) -ne 0){[IO.Directory]::Delete($full,$false);return}
    # Delete reparse entries themselves, never recurse through them.
    foreach($entry in (New-Object IO.DirectoryInfo($full)).EnumerateFileSystemInfos()){
        Test-FactoryRollbackBudget $Watch $limits.CleanupSeconds
        if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint){$entry.Delete()}
        elseif($entry -is [IO.DirectoryInfo]){Remove-FactoryRollbackTree $entry.FullName $Watch}
        else{$entry.Delete()}
    }
    [IO.Directory]::Delete($full,$false)
}
function Get-FactoryRollbackInventory($Roots,$Watch,$Limits){
    $files=New-Object Collections.Generic.List[object];$total=0L;$skipped=0;$pending=New-Object Collections.Stack
    for($i=0;$i -lt $Roots.Count;$i++){$pending.Push(@{path=$Roots[$i];root=$i;depth=0})}
    while($pending.Count){
        Test-FactoryRollbackBudget $Watch $Limits.Seconds;$directory=$pending.Pop()
        if(-not (Test-FactoryRunningSafePath $directory.path) -or -not (Test-FactoryRollbackRootSecurity $directory.path)){throw 'root-changed'}
        foreach($entry in (New-Object IO.DirectoryInfo($directory.path)).EnumerateFileSystemInfos()){
            Test-FactoryRollbackBudget $Watch $Limits.Seconds
            if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint){$skipped++;continue}
            if($entry -is [IO.DirectoryInfo]){if($directory.depth+1 -gt $Limits.Depth){throw 'depth-cap'};$pending.Push(@{path=$entry.FullName;root=$directory.root;depth=($directory.depth+1)});continue}
            if($entry.Length -gt $Limits.FileBytes){throw 'file-size-cap'}
            $total+=$entry.Length;if($total -gt $Limits.Bytes){throw 'byte-cap'}
            if($files.Count -ge $Limits.Files){throw 'file-count-cap'}
            $relative=$entry.FullName.Substring($Roots[$directory.root].Length+1)
            $files.Add(@{root=$directory.root;path=$relative;size=$entry.Length;hash=''})
        }
    }
    @{files=$files.ToArray();bytes=$total;skippedReparse=$skipped}
}
function Export-FactoryRollbackRegistration($Registrations,$Watch,$Limits){
    $exports=@();$size=0
    foreach($entry in $Registrations){
        Test-FactoryRollbackBudget $Watch $Limits.Seconds
        if($exports.Count -ge $Limits.Keys){throw 'registration-cap'}
        $base=$null;$key=$null
        try{
            $base=Open-FactoryRunningRegistrationBase ([Microsoft.Win32.RegistryView]::$($entry.view))
            $key=$base.OpenSubKey((Get-FactoryRunningRegistrationRoot)+'\'+$entry.key,$false)
            if(-not $key){throw 'registration-changed'}
            Initialize-FactoryRollbackRegistry
            try{$values=@([Factory.RollbackRegistry]::Export($key,$Limits.Values,$Limits.RegistryBytes))}catch{throw 'registration-cap'}
            Test-FactoryRollbackBudget $Watch $Limits.Seconds
            $export=@{view=$entry.view;key=$entry.key;values=$values};$size+=($export | ConvertTo-Json -Compress -Depth 6).Length*2
            if($size -gt $Limits.RegistryBytes){throw 'registration-cap'};$exports+=@($export)
        }finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}
    }
    $exports
}
function Read-FactoryRollbackManifest([string]$Path,[string]$Id,$Limits,$Guard=$null){
    if(-not $Guard){$Guard=Get-FactoryRunningRootGuard}
    $file=Join-Path $Path 'manifest.json'
    if(-not (Test-FactoryRunningSafePath $file) -or -not [IO.File]::Exists($file) -or (New-Object IO.FileInfo($file)).Length -gt $Limits.ManifestBytes){throw 'invalid-manifest'}
    $manifest=[IO.File]::ReadAllText($file) | ConvertFrom-Json -ErrorAction Stop
    if($manifest.schema -ne 1 -or $manifest.markerId -cne $Id -or $manifest.files -isnot [array] -or $manifest.files.Count -gt $Limits.Files -or $manifest.roots -isnot [array] -or -not $manifest.roots.Count -or $manifest.roots.Count -gt $Limits.Roots){throw 'invalid-manifest'}
    $created=[DateTime]::ParseExact($manifest.createdUtc,'o',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
    if($created -gt (Get-FactoryRollbackNow)){throw 'invalid-manifest'}
    $seen=@{};$total=0L
    foreach($root in $manifest.roots){if(-not (Test-FactoryRollbackRoot $root $Guard)){throw 'unguarded-root'}}
    foreach($entry in $manifest.files){
        if($entry.root -isnot [int] -or $entry.root -lt 0 -or $entry.root -ge $manifest.roots.Count -or $entry.path -isnot [string] -or $entry.path.Length -gt 1024 -or $entry.path -match '(^[\\/]|[:\p{Cc}]|(?:^|\\)\.{1,2}(?:\\|$)|/)' -or $entry.path.Split('\').Count -gt $Limits.Depth+1 -or $entry.size -lt 0 -or $entry.size -gt $Limits.FileBytes -or $entry.hash -cnotmatch '^[a-f0-9]{64}$'){throw 'invalid-manifest'}
        $name=[string]$entry.root+'\'+$entry.path;if($seen.ContainsKey($name)){throw 'invalid-manifest'};$seen[$name]=$true;$total+=$entry.size
    }
    if($total -gt $Limits.Bytes -or @($manifest.registration).Count -gt $Limits.Keys){throw 'invalid-manifest'}
    foreach($key in $manifest.registration){
        if($key.view -notin @('Registry64','Registry32') -or -not $key.key -or $key.key.Length -gt 256 -or $key.key -match '[\\/\p{Cc}]' -or @($key.values).Count -gt $Limits.Values){throw 'invalid-manifest'}
        foreach($value in $key.values){if($value.name.Length -gt 16383 -or $value.kind -notin @(0,1,2,3,4,7,11) -or $value.data -isnot [string] -or $value.data.Length -gt $Limits.RegistryBytes*2){throw 'invalid-manifest'}}
    }
    $manifest
}
function Restore-FactoryRollbackSnapshot($Context,$ExitCode){
    $limits=Get-FactoryRollbackLimits;$guard=Get-FactoryRunningRootGuard;$pinCache=@{};$watch=[Diagnostics.Stopwatch]::StartNew();$restored=0;$failed=0;$registrationRestored=0;$missing=New-Object Collections.Generic.List[object];$gone=@();$verified=$false
    try{
        $manifest=Read-FactoryRollbackManifest $Context.path $Context.id $limits $guard
        if($Context.verifyRegistration){
            $policy=Get-FactoryInstallerFailurePolicy
            if(-not $policy -or $policy.markerId -ine $Context.id -or $policy.context -ne 'system'){throw 'leftover-identity-unavailable'}
            $current=@(Get-FactoryRunningRegistrations $policy.discovery $watch)
            if($current.Count -gt $limits.Keys){throw 'registration-cap'}
            foreach($registration in $current){
                if(-not @($manifest.registration | Where-Object {$_.view -ceq $registration.view -and $_.key -ieq $registration.key}).Count){
                    Write-FactoryRollbackOutcome 'snapshot-registration-new-identity-key' @{restored=0;failed=1;verified=$false} $ExitCode;return $false
                }
            }
        }
        foreach($entry in $manifest.files){
            Test-FactoryRollbackBudget $watch $limits.RestoreSeconds
            $target=[IO.Path]::Combine($manifest.roots[$entry.root],$entry.path)
            Protect-FactoryRollbackExistingParent $target $pinCache
            $state=[Factory.RollbackIo]::State($target);if($state -eq 3){throw 'root-changed'}
            if($state -ne 1){$missing.Add($entry)}
        }
        foreach($registration in $manifest.registration){
            $base=Open-FactoryRunningRegistrationBase ([Microsoft.Win32.RegistryView]::$($registration.view));$key=$null
            try{
                $key=$base.OpenSubKey((Get-FactoryRunningRegistrationRoot)+'\'+$registration.key)
                if(-not $key){$gone+=@($registration)}
                elseif($Context.verifyRegistration){
                    Initialize-FactoryRollbackRegistry;$actual=@([Factory.RollbackRegistry]::Export($key,$limits.Values,$limits.RegistryBytes))
                    if(-not (Test-FactoryRollbackRegistryValues $registration.values $actual)){$failed++}
                }
            }finally{if($key){$key.Dispose()};$base.Dispose()}
        }
        if($Context.verifyRegistration -and $failed){Write-FactoryRollbackOutcome 'snapshot-registration-mismatch' @{restored=0;failed=$failed;verified=$false} $ExitCode;return $false}
        $missingExe=@($missing | Where-Object {$manifest.executables -icontains [IO.Path]::GetFileName($_.path)})
        $damage=$gone.Count -gt 0 -or $missingExe.Count -gt 0 -or ($manifest.files.Count -gt 0 -and $missing.Count*4 -ge $manifest.files.Count)
        $Context.damageDetected=$damage
        if(-not $damage){
            if($failed){Write-FactoryRollbackOutcome 'snapshot-registration-mismatch' @{restored=0;failed=$failed;verified=$false} $ExitCode;return $false}
            Write-FactoryRollbackOutcome 'snapshot-no-material-damage' @{restored=0;failed=0} $ExitCode;return $true
        }
        foreach($entry in $missing){
            $pins=$null;$staged=$null
            try{
                Test-FactoryRollbackBudget $watch $limits.RestoreSeconds
                $root=$manifest.roots[$entry.root]
                $target=[IO.Path]::Combine($root,$entry.path);$source=[IO.Path]::Combine($Context.path,('files\'+$entry.root+'\'+$entry.path))
                if(-not [IO.Path]::GetFullPath($target).StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'unguarded-root'}
                if(-not $pinCache.ContainsKey([IO.Path]::GetDirectoryName($source))){Get-FactoryRollbackCachedPins $source $false $pinCache}
                if([Factory.RollbackIo]::State($target) -eq 3){throw 'root-changed'}
                if([IO.Directory]::Exists($target)){throw 'target-conflict'}
                if([IO.File]::Exists($target)){continue}
                if(-not $pinCache.ContainsKey([IO.Path]::GetDirectoryName($target))){Get-FactoryRollbackCachedPins $target $true $pinCache}
                $staged=[IO.Path]::Combine([IO.Path]::GetDirectoryName($target),('.factory-restore-'+[guid]::NewGuid().ToString('N')+'.tmp'))
                $copy=[Factory.RollbackIo]::Prepare($source,$staged,$watch,$limits.RestoreSeconds,$entry.size,$entry.hash)
                if($copy.hash -cne $entry.hash){throw 'hash-mismatch'}
                Test-FactoryRollbackBudget $watch $limits.RestoreSeconds
                # Same-directory atomic rename refuses any existing target, including a raced one.
                [IO.File]::Move($staged,$target);$staged=$null
                if([Factory.RollbackIo]::Hash($target,$watch,$limits.RestoreSeconds) -cne $entry.hash){throw 'hash-mismatch'}
                $restored++
            }catch{$failed++;if($_.Exception.Message -eq 'time-budget'){throw}}finally{if($staged -and (Test-FactoryRunningSafePath $staged)){try{[IO.File]::Delete($staged)}catch{}};if($pins){$pins.Dispose()}}
        }
        foreach($registration in $gone){
            $base=$null;$key=$null
            try{
                Test-FactoryRollbackBudget $watch $limits.RestoreSeconds
                foreach($root in $manifest.roots){if(-not (Test-FactoryRollbackRoot $root $guard)){throw 'unguarded-root'}}
                $base=Open-FactoryRunningRegistrationBase ([Microsoft.Win32.RegistryView]::$($registration.view));$path=(Get-FactoryRunningRegistrationRoot)+'\'+$registration.key
                $key=$base.OpenSubKey($path,$false);if($key){continue}
                # Native disposition proves the key was newly created; raced existing keys stay untouched.
                $key=New-FactoryRollbackRegistrationKey $base $path
                if(-not $key){continue}
                foreach($value in $registration.values){
                    Test-FactoryRollbackBudget $watch $limits.RestoreSeconds
                    Write-FactoryRollbackRegistryValue $key $value $limits.RegistryBytes
                }
                $key.Flush()
                $actual=@([Factory.RollbackRegistry]::Export($key,$limits.Values,$limits.RegistryBytes))
                if(-not (Test-FactoryRollbackRegistryValues $registration.values $actual)){throw 'registration-verify'}
                $registrationRestored++
            }catch{$failed++}finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}
        }
        $verified=$failed -eq 0
        foreach($entry in $manifest.files){Test-FactoryRollbackBudget $watch $limits.RestoreSeconds;if(-not [IO.File]::Exists(([IO.Path]::Combine($manifest.roots[$entry.root],$entry.path)))){$verified=$false}}
        foreach($registration in $manifest.registration){$base=Open-FactoryRunningRegistrationBase ([Microsoft.Win32.RegistryView]::$($registration.view));$key=$null;try{$key=$base.OpenSubKey((Get-FactoryRunningRegistrationRoot)+'\'+$registration.key);if(-not $key){$verified=$false}}finally{if($key){$key.Dispose()};$base.Dispose()}}
        Write-FactoryRollbackOutcome 'snapshot-deletion-damage' @{restored=$restored;registrationRestored=$registrationRestored;failed=$failed;verified=$verified;skippedReparse=$manifest.skippedReparse} $ExitCode
        $verified -and $failed -eq 0
    }catch{Write-FactoryRollbackOutcome 'snapshot-restore-refused' @{restored=$restored;registrationRestored=$registrationRestored;failed=($failed+1);verified=$false} $ExitCode;$false}
    finally{foreach($pin in $pinCache.Values){$pin.Dispose()};$watch.Stop()}
}
function Initialize-FactoryRollbackRegistry {
    if(-not ('Factory.RollbackRegistry' -as [type])){Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;
namespace Factory { public static class RollbackRegistry {
 [DllImport("advapi32.dll",CharSet=CharSet.Unicode)] static extern int RegCreateKeyEx(SafeRegistryHandle key,string path,int reserved,string cls,int options,int access,IntPtr security,out SafeRegistryHandle result,out int disposition);
 [DllImport("advapi32.dll",CharSet=CharSet.Unicode)] static extern int RegOpenKeyEx(SafeRegistryHandle key,string path,int options,int access,out SafeRegistryHandle result);
 [DllImport("advapi32.dll",CharSet=CharSet.Unicode)] static extern int RegEnumValue(SafeRegistryHandle key,uint index,StringBuilder name,ref uint characters,IntPtr reserved,out uint type,IntPtr data,ref uint bytes);
 [DllImport("advapi32.dll",CharSet=CharSet.Unicode)] static extern int RegQueryValueEx(SafeRegistryHandle key,string name,IntPtr reserved,out uint type,byte[] data,ref uint bytes);
 [DllImport("advapi32.dll",CharSet=CharSet.Unicode)] static extern int RegSetValueEx(SafeRegistryHandle key,string name,int reserved,int type,byte[] data,int bytes);
 public sealed class Value {public string Name;public int Kind;public string Data;}
 static void Check(int error) {if(error!=0) throw new System.ComponentModel.Win32Exception(error);}
 static bool Kind(uint kind) {return kind==0||kind==1||kind==2||kind==3||kind==4||kind==7||kind==11;}
 public static Value[] Export(RegistryKey key,int maximum,int byteLimit) {
  var values=new List<Value>();long total=0;
  for(uint index=0;;index++) {
   uint characters=16384,bytes=0,type;var name=new StringBuilder(16384);
   int error=RegEnumValue(key.Handle,index,name,ref characters,IntPtr.Zero,out type,IntPtr.Zero,ref bytes);
   if(error==259) break;Check(error);
   if(index>=maximum || !Kind(type) || total+bytes+characters*2>byteLimit) throw new System.IO.InvalidDataException("registration-cap");
   total+=bytes+characters*2;var data=new byte[bytes];uint actual=bytes,actualType;
   Check(RegQueryValueEx(key.Handle,name.ToString(),IntPtr.Zero,out actualType,data,ref actual));
   if(actual>bytes || actualType!=type) throw new System.IO.IOException("registration-changed");
   values.Add(new Value{Name=name.ToString(),Kind=(int)type,Data=Convert.ToBase64String(data,0,(int)actual)});
  }return values.ToArray();
 }
 public static void Write(RegistryKey key,string name,int kind,string value,int byteLimit) {
  if(!Kind((uint)kind) || value.Length>(long)byteLimit*2) throw new System.IO.InvalidDataException("registration-cap");
  byte[] data=Convert.FromBase64String(value);if(data.Length>byteLimit) throw new System.IO.InvalidDataException("registration-cap");
  if(name.Length>16383) throw new System.IO.InvalidDataException("registration-cap");
  Check(RegSetValueEx(key.Handle,name,0,kind,data,data.Length));
 }
 public static RegistryKey Create(RegistryKey parent,string path) {
  SafeRegistryHandle handle;int disposition,view=parent.View==RegistryView.Registry64?0x100:0x200;
  Check(RegCreateKeyEx(parent.Handle,path,0,null,0,0x2001f|view,IntPtr.Zero,out handle,out disposition));
  if(disposition!=1){handle.Dispose();return null;}
  SafeRegistryHandle opened;
  // Empty-subkey reopen retains this object, including a 32-bit-view object.
  // KEY_WOW64_64KEY disables WOW64's ProgramFiles string rewriting on writes.
  try{Check(RegOpenKeyEx(handle,"",0,0x2001f|0x100,out opened));}finally{handle.Dispose();}
  return RegistryKey.FromHandle(opened,parent.View);
 }
}}
'@ -ErrorAction Stop}
}
function New-FactoryRollbackRegistrationKey($Base,[string]$Path){
    Initialize-FactoryRollbackRegistry
    [Factory.RollbackRegistry]::Create($Base,$Path)
}
function Write-FactoryRollbackRegistryValue($Key,$Value,[int]$Limit){
    [Factory.RollbackRegistry]::Write($Key,[string]$Value.name,[int]$Value.kind,[string]$Value.data,$Limit)
}
function Test-FactoryRollbackRegistryValues($Expected,$Actual){
    if(@($Actual).Count -ne @($Expected).Count){return $false}
    foreach($value in $Expected){if(@($Actual | Where-Object {$_.Name -ceq $value.name -and $_.Kind -eq $value.kind -and $_.Data -ceq $value.data}).Count -ne 1){return $false}}
    $true
}
function Invoke-FactoryRollbackHousekeeping([string]$Area,[string]$Id,[long]$Required,$Watch,$Limits){
    if(@((New-Object IO.DirectoryInfo($Area)).EnumerateFiles() | Where-Object {$_.Name -cnotin @('.optional.lock')} | Select-Object -First 1).Count){throw 'area-unknown-entry'}
    $items=@((New-Object IO.DirectoryInfo($Area)).EnumerateDirectories() | Select-Object -First ($Limits.AreaScan+1))
    if($items.Count -gt $Limits.AreaScan){throw 'area-entry-cap'}
    $entries=@();$total=0L
    foreach($item in $items){
        Test-FactoryRollbackBudget $Watch $Limits.Seconds
        if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'area-reparse'}
        if($item.Name -notmatch '^(?<id>[a-f0-9-]{36})(?:\.tmp-[a-f0-9]{32})?$'){throw 'area-unknown-entry'}
        $otherId=$Matches.id;try{if(([guid]$otherId).ToString('D') -cne $otherId){throw 'invalid'}}catch{throw 'area-unknown-entry'}
        if($otherId -ceq $Id){continue}
        $storageLimits=$Limits.Clone();$storageLimits.Bytes=$Limits.Bytes+$Limits.ManifestBytes;$storageLimits.Files=$Limits.Files+1;$storageLimits.Depth=$Limits.Depth+2
        $inventory=Get-FactoryRollbackInventory @($item.FullName) $Watch $storageLimits
        if(((Get-FactoryRollbackNow)-$item.LastWriteTimeUtc).TotalHours -gt $Limits.AgeHours){Remove-FactoryRollbackTree $item.FullName;continue}
        $total+=$inventory.bytes;$entries+=@(@{path=$item.FullName;age=$item.LastWriteTimeUtc;bytes=$inventory.bytes;id=$otherId})
    }
    foreach($entry in @($entries | Sort-Object age)){
        if($total+$Required -le $Limits.AreaBytes -and $entries.Count -lt $Limits.Entries){break}
        Remove-FactoryRollbackTree $entry.path;$total-=$entry.bytes;$entries=@($entries | Where-Object {$_.path -cne $entry.path})
    }
    if($total+$Required -gt $Limits.AreaBytes -or $entries.Count -ge $Limits.Entries){throw 'area-cap'}
}
function Start-FactoryRollbackSnapshot([string]$Engine){
    $mutex=$null;$held=$false;$temporary=$null;$context=$null;$areaPins=$null;$cleanupPath=$null;$pinCache=@{};$watch=[Diagnostics.Stopwatch]::StartNew();$reason='unavailable'
    try{
        $limits=Get-FactoryRollbackLimits;$policy=Get-FactoryInstallerFailurePolicy
        if(-not $policy -or -not $policy.markerId){throw 'no-identity'}
        if($policy.context -ne 'system' -or -not (Test-FactoryRollbackMachine)){throw 'per-user'}
        $enginePolicy=@($policy.signatures.engines | Where-Object {$_.engine -ceq $Engine})
        if($enginePolicy.Count -ne 1 -or $enginePolicy[0].rollbackClass -cne 'non-transactional-exe'){throw 'engine-excluded'}
        $guard=Get-FactoryRunningRootGuard
        $id=([guid]$policy.markerId).ToString('D').ToLowerInvariant()
        $storage=New-FactoryRollbackArea;$area=$storage.area;$areaPins=$storage.pins
        $mutex=New-FactoryRollbackLock $area;$held=$true
        $path=Join-Path $area $id
        foreach($old in @((New-Object IO.DirectoryInfo($area)).EnumerateDirectories($id+'.tmp-*'))){Remove-FactoryRollbackTree $old.FullName}
        if([IO.Directory]::Exists($path)){
            $cleanupPath=$path
            try{$old=Read-FactoryRollbackManifest $path $id $limits;if(((Get-FactoryRollbackNow)-[DateTime]::Parse($old.createdUtc).ToUniversalTime()).TotalHours -le $limits.AgeHours){if(-not (Restore-FactoryRollbackSnapshot @{id=$id;path=$path;verifyRegistration=$true} $null)){throw 'leftover-incomplete'}}}
            catch{if($_.Exception.Message -eq 'leftover-incomplete'){throw}}
            Remove-FactoryRollbackTree $path
            $cleanupPath=$null
        }
        $watch.Restart()
        $registrations=@(Get-FactoryRunningRegistrations $policy.discovery $watch)
        $record=Get-FactoryRunningRecord $id
        $roots=@(@($registrations | ForEach-Object {$_.installLocation})+@($record.roots) | Where-Object {$_} | Sort-Object -Unique)
        if(-not $roots.Count){$found=Get-FactoryRunningDiscovery $policy.discovery;if($found.signal -match 'identity'){$roots=@($found.roots)}}
        if(-not $roots.Count){
            if($registrations.Count -or $found.names.Count -or -not $found.complete){throw 'unverified-install-root'}
            throw 'no-previous-install'
        }
        if($roots.Count -gt $limits.Roots){throw 'root-cap'}
        $canonicalRoots=@()
        foreach($root in $roots){Test-FactoryRollbackBudget $watch $limits.Seconds;$canonical=ConvertTo-FactoryRunningRoot ([string]$root) $guard;if(-not $canonical){throw 'unguarded-root'};$canonicalRoots+=@($canonical)}
        $roots=@($canonicalRoots | Sort-Object -Unique)
        foreach($root in $roots){if(-not (Test-FactoryRollbackRoot $root $guard)){throw 'unguarded-root'};if(-not [IO.Directory]::Exists($root)){throw 'missing-root'}}
        $outer=@();foreach($root in @($roots | Sort-Object Length)){if(-not @($outer | Where-Object {$root.StartsWith($_+'\',[StringComparison]::OrdinalIgnoreCase)}).Count){$outer+=@($root)}};$roots=$outer
        $inventory=Get-FactoryRollbackInventory $roots $watch $limits
        if(-not $inventory.files.Count){throw 'empty-root'}
        $knownExecutables=@(@($record.executables)+@($policy.discovery.discovery.profiles | ForEach-Object {$_.binaryFileName}) | Where-Object {$_} | Sort-Object -Unique)
        foreach($name in $knownExecutables){if(-not @($inventory.files | Where-Object {[IO.Path]::GetFileName($_.path) -ieq $name}).Count){throw 'required-executable-missing'}}
        $export=@(Export-FactoryRollbackRegistration $registrations $watch $limits)
        $required=$inventory.bytes+$limits.ManifestBytes
        if((Get-FactoryRollbackFreeSpace $area) -lt (2*$required+$limits.Reserve)){throw 'free-space'}
        Invoke-FactoryRollbackHousekeeping $area $id $required $watch $limits
        $temporary=Join-Path $area ($id+'.tmp-'+[guid]::NewGuid().ToString('N'));[void][IO.Directory]::CreateDirectory($temporary,(New-FactoryRollbackSecurity));Set-FactoryRollbackDirectorySecurity $temporary
        $copied=New-Object Collections.Generic.List[object];$skippedFiles=New-Object Collections.Generic.List[object];$skippedUnreadable=0
        foreach($entry in $inventory.files){
            Test-FactoryRollbackBudget $watch $limits.Seconds
            $destination=[IO.Path]::Combine($temporary,('files\'+$entry.root+'\'+$entry.path));[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
            $source=[IO.Path]::Combine($roots[$entry.root],$entry.path)
            Get-FactoryRollbackCachedPins $source $false $pinCache
            try{
                $copy=Copy-FactoryRollbackFile $source $destination $watch $limits.Seconds $entry.size $true
                if($copy.size -ne $entry.size){throw 'source-changed'};$entry.hash=$copy.hash;$copied.Add($entry)
            }catch{
                if($_.Exception.Message -eq 'time-budget' -or $entry.path -match '(?i)\.exe$' -or $knownExecutables -icontains [IO.Path]::GetFileName($entry.path)){throw}
                $skippedFiles.Add(@{root=$entry.root;path=$entry.path;reason=$(if($_.Exception.Message -eq 'source-changed'){'source-changed'}else{'unreadable'})})
                $skippedUnreadable++;if([IO.File]::Exists($destination)){[IO.File]::Delete($destination)}
            }
        }
        $executables=@(@($record.executables)+@($policy.discovery.discovery.profiles | ForEach-Object {$_.binaryFileName})+@($inventory.files | Where-Object {$_.path -match '(?i)\.exe$'} | ForEach-Object {[IO.Path]::GetFileName($_.path)}) | Where-Object {$_} | Sort-Object -Unique)
        $manifest=@{schema=1;markerId=$id;createdUtc=(Get-FactoryRollbackNow).ToString('o');roots=$roots;files=@($copied.ToArray());registration=$export;executables=$executables;skippedReparse=$inventory.skippedReparse;skippedUnreadable=$skippedUnreadable;skippedFiles=@($skippedFiles.ToArray())}
        $json=$manifest | ConvertTo-Json -Compress -Depth 8;if([Text.Encoding]::UTF8.GetByteCount($json) -gt $limits.ManifestBytes){throw 'manifest-cap'}
        Test-FactoryRollbackBudget $watch $limits.Seconds
        [IO.File]::WriteAllText((Join-Path $temporary 'manifest.json'),$json,(New-Object Text.UTF8Encoding($false)))
        [IO.Directory]::Move($temporary,$path);$temporary=$null
        $context=@{id=$id;path=$path;mutex=$mutex;areaPins=$areaPins};$mutex=$null;$areaPins=$null;$held=$false
        Write-FactoryRollbackOutcome 'snapshot-created' @{files=$copied.Count;bytes=$inventory.bytes;skippedReparse=$inventory.skippedReparse;skippedUnreadable=$skippedUnreadable}
        $context
    }catch{
        $reason=$_.Exception.Message
        if($reason -notmatch '^[a-z]+(?:-[a-z]+)*$'){$reason='io-unavailable'}
        Write-FactoryRollbackOutcome ('snapshot-skipped-'+$reason)
        if($held -and $mutex){$context=@{id=$id;path=$null;cleanupPath=$cleanupPath;mutex=$mutex;areaPins=$areaPins;skipped=$true};$mutex=$null;$areaPins=$null;$held=$false;$context}
    }finally{
        foreach($pin in $pinCache.Values){try{$pin.Dispose()}catch{}}
        if($temporary){try{Remove-FactoryRollbackTree $temporary}catch{Write-FactoryRollbackOutcome 'snapshot-partial-cleanup-failed'}}
        if($areaPins){try{$areaPins.Dispose()}catch{}}
        try{if($mutex){$mutex.Dispose()}}catch{Write-FactoryRollbackOutcome 'snapshot-lock-release-unavailable'};$watch.Stop()
    }
}
function Complete-FactoryRollbackSnapshot($Context,$ExitCode,[switch]$Succeeded){
    if(-not $Context){return}
    try{
        $Context.restoreVerified=$false
        if($Context.path){
            if($Succeeded -or ($Context.restoreVerified=(Restore-FactoryRollbackSnapshot $Context $ExitCode))){Remove-FactoryRollbackTree $Context.path}
            if($Succeeded){Write-FactoryRollbackOutcome 'snapshot-removed-success' @{restored=0;failed=0} $ExitCode}
        }elseif($Succeeded -and $Context.cleanupPath){Remove-FactoryRollbackTree $Context.cleanupPath;Write-FactoryRollbackOutcome 'snapshot-removed-success' @{restored=0;failed=0} $ExitCode}
    }catch{Write-FactoryRollbackOutcome 'snapshot-completion-unavailable' @{failed=1} $ExitCode}
    finally{if($Context.mutex){try{$Context.mutex.Dispose();$Context.mutex=$null;if($Context.areaPins){$Context.areaPins.Dispose();$Context.areaPins=$null}}catch{Write-FactoryRollbackOutcome 'snapshot-lock-release-unavailable'}}}
}
