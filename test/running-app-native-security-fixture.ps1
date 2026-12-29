param(
    [Parameter(Mandatory=$true)][string]$Root,
    [Parameter(Mandatory=$true)][string]$Output,
    [string]$Helper='',
    [ValidateSet('all','owner','acl')][string]$Scope='all'
)
$ErrorActionPreference='Stop'
function Assert($Value,[string]$Message){if(-not $Value){throw $Message}}
if(-not $Helper){$Helper=Join-Path $Root 'powershell/RunningAppDiscovery.ps1'}
. $Helper
$script:now=[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()
function Get-FactoryRunningNow {$script:now}
$outputRoot=[IO.Path]::GetFullPath($Output).TrimEnd('\')
Assert ([IO.Directory]::Exists($outputRoot)) 'NATIVE_FIXTURE_ROOT_MISSING: a test-owned temporary directory is required'
$result=[ordered]@{valid=$true;scope=$Scope}

if($Scope -in @('all','owner')){
    $child=$null
    $folder=Join-Path $outputRoot 'owner-child'
    [void][IO.Directory]::CreateDirectory($folder)
    $binary=Join-Path $folder 'native-owner-child.exe'
    Copy-Item -LiteralPath (Join-Path $PSHOME 'powershell.exe') -Destination $binary
    try{
        # Only this child is queried or stopped. Its finite lifetime also bounds
        # cleanup if the parent test process is terminated outside this finally.
        $child=Start-Process -FilePath $binary -ArgumentList '-NoProfile -NonInteractive -Command Start-Sleep -Seconds 20' -WindowStyle Hidden -PassThru
        Assert (-not $child.HasExited) 'NATIVE_OWNER_CHILD_EXITED: the fixture child must remain alive'
        $escapedPath=$binary.Replace('\','\\').Replace("'","\'")
        $filter="ProcessId = $($child.Id) AND ExecutablePath = '$escapedPath'"
        $candidates=@(Get-CimInstance -ClassName Win32_Process -Filter $filter -Property ExecutablePath,Name,ProcessId,ParentProcessId,SessionId -OperationTimeoutSec 2 -ErrorAction Stop)
        Assert ($candidates.Count -eq 1) 'NATIVE_OWNER_CHILD_NOT_FOUND: CIM must return exactly the fixture child'
        $candidate=$candidates[0]
        Assert ([int]$candidate.ProcessId -eq $child.Id -and [int]$candidate.ParentProcessId -eq $PID -and [string]$candidate.ExecutablePath -ieq $binary -and $binary.StartsWith($outputRoot+'\',[StringComparison]::OrdinalIgnoreCase)) 'NATIVE_OWNER_SCOPE: CIM candidate must belong to the fixture temporary root and parent'
        $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
        try{
            $expectedSid=$identity.User.Value
            $actualSid=Get-FactoryRunningOwnerSid $candidate
            Assert ($actualSid -and $actualSid -ceq $expectedSid) 'NATIVE_OWNER_SID_MISMATCH: owner helper must resolve the fixture child to the current identity'
        }finally{$identity.Dispose()}
        $result.ownerMatchedCurrentIdentity=$true
    }finally{
        if($child){try{if(-not $child.HasExited){$child.Kill()};$child.WaitForExit()}finally{$child.Dispose()}}
        if([IO.File]::Exists($binary)){[IO.File]::Delete($binary)}
        if([IO.Directory]::Exists($folder)){[IO.Directory]::Delete($folder,$false)}
    }
    $result.childCleaned=$true
}

if($Scope -in @('all','acl')){
    $base=$null;$key=$null;$originalBytes=$null;$originalSddl=$null;$created=$false
    $keyName='SOFTWARE\RunningAppNativeSecurityFixture-'+[guid]::NewGuid().ToString('N')
    $sections=[Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Group
    try{
        # Never call the production HKLM opener: pass the actual helper a unique
        # HKCU handle retaining FullControl, including WRITE_DAC, during the test.
        $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64)
        $createdKey=$base.CreateSubKey($keyName)
        $created=$true
        $createdKey.Dispose()
        $key=$base.OpenSubKey($keyName,[Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree,[Security.AccessControl.RegistryRights]::FullControl)
        Assert ($null -ne $key) 'NATIVE_ACL_KEY_MISSING: the isolated HKCU key must be open'
        $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
        try{$userSid=$identity.User}finally{$identity.Dispose()}
        # A known permissive baseline makes removing ACL application fail at a
        # deterministic assertion, even if this host has a protected parent key.
        $baseline=New-Object Security.AccessControl.RegistrySecurity
        $baseline.SetAccessRuleProtection($false,$false)
        $baseline.AddAccessRule((New-Object Security.AccessControl.RegistryAccessRule($userSid,'FullControl','ContainerInherit','None','Allow')))
        $key.SetAccessControl($baseline)
        Assert (-not $key.GetAccessControl().AreAccessRulesProtected) 'NATIVE_ACL_BASELINE: the fixture baseline must allow inheritance'
        # Save the actual persisted baseline, including Windows' normalized
        # auto-inheritance flags, immediately before calling the real helper.
        $original=$key.GetAccessControl($sections)
        $originalBytes=$original.GetSecurityDescriptorBinaryForm()
        $originalSddl=$original.GetSecurityDescriptorSddlForm($sections)
        Set-FactoryRunningRecordAcl $key
        $persisted=$key.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)
        Assert ($persisted.AreAccessRulesProtected) 'NATIVE_ACL_NOT_PROTECTED: persisted fixture DACL must be protected'
        $rules=@($persisted.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
        Assert ($rules.Count -eq 2) 'NATIVE_ACL_UNEXPECTED_GRANTS: persisted fixture DACL must contain exactly two ACEs'
        $allowed=@('S-1-5-18','S-1-5-32-544')
        foreach($principal in $allowed){
            $matching=@($rules | Where-Object {$_.IdentityReference.Value -ceq $principal -and $_.RegistryRights -eq [Security.AccessControl.RegistryRights]::FullControl -and $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and $_.InheritanceFlags -eq [Security.AccessControl.InheritanceFlags]::ContainerInherit -and $_.PropagationFlags -eq [Security.AccessControl.PropagationFlags]::None})
            Assert ($matching.Count -eq 1) 'NATIVE_ACL_UNEXPECTED_GRANTS: persisted fixture DACL must grant only SYSTEM and Administrators FullControl'
        }
        Assert (-not @($rules | Where-Object {$_.IsInherited}).Count) 'NATIVE_ACL_INHERITED_GRANT: persisted fixture DACL must not contain inherited ACEs'
        # A SYSTEM test session still legitimately receives the mandatory SYSTEM
        # grant; there must never be an additional caller-specific grant.
        Assert (-not @($rules | Where-Object {$_.IdentityReference.Value -ceq $userSid.Value -and $allowed -cnotcontains $_.IdentityReference.Value}).Count) 'NATIVE_ACL_USER_GRANT: persisted fixture DACL must not contain a user-specific ACE'
        $result.protectedDacl=$true
        $result.fullControlPrincipalCount=$rules.Count
        $result.noInheritedAce=$true
        $result.noUserSpecificAce=$true
    }finally{
        try{
            if($key -and $originalBytes){
                # SetSecurityDescriptorBinaryForm marks the saved DACL dirty so
                # SetAccessControl actually restores it on the retained handle.
                $restore=New-Object Security.AccessControl.RegistrySecurity
                $restore.SetSecurityDescriptorBinaryForm($originalBytes,[Security.AccessControl.AccessControlSections]::Access)
                $key.SetAccessControl($restore)
                Assert ($key.GetAccessControl($sections).GetSecurityDescriptorSddlForm($sections) -ceq $originalSddl) 'NATIVE_ACL_RESTORE_FAILED: original fixture descriptor must be restored before deletion'
                $result.originalDescriptorRestored=$true
            }
            if($base){
                # Deletion is reached only after the saved descriptor has been
                # restored and verified, including when a test assertion fails.
                if($created){$base.DeleteSubKeyTree($keyName,$false)}
                $remaining=$base.OpenSubKey($keyName)
                try{Assert ($null -eq $remaining) 'NATIVE_ACL_KEY_REMAINED: the isolated HKCU key must be deleted'}finally{if($remaining){$remaining.Dispose()}}
                $result.registryKeyRemoved=$true
            }
        }finally{
            if($key){$key.Dispose()}
            if($base){$base.Dispose()}
        }
    }
}
$result | ConvertTo-Json -Compress
