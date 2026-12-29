# Dot-sourced by the isolated rollback fixture. The only trust opt-in is its own SID.
Set-Item -Path Function:Test-FactoryRollbackStorageSecurity -Value $script:storageValidator
Set-Item -Path Function:Test-FactoryRollbackRootSecurity -Value $script:rootValidator
$self=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if($Case -eq 'trust-boundary'){
    $valid=$script:FactoryRollbackTestTrustBoundary
    $parentAcl=[IO.Directory]::GetAccessControl($Scratch)
    $parentAcl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-1-0')),'Modify','ContainerInherit,ObjectInherit','None','Allow')))
    [IO.Directory]::SetAccessControl($Scratch,$parentAcl)
    $target=Join-Path $script:fixtureRoot 'boundary-child\probe'
    Assert ((Get-FactoryRollbackTrustBoundary $target) -ceq $script:fixtureRoot) 'TRUST_BOUNDARY_VALID_REJECTED'
    Assert (Test-FactoryRollbackRootSecurity $script:fixtureRoot) 'TRUST_BOUNDARY_REAL_ACL_REJECTED'
    $pins=New-FactoryRollbackPins $target $true
    try{Assert ($pins.Items.Count -eq 2 -and (Test-FactoryRollbackPins $pins)) 'TRUST_BOUNDARY_NATIVE_ANCESTORS_NOT_SCOPED'}finally{$pins.Dispose()}
    $outside=Join-Path $Scratch 'outside-boundary';[void][IO.Directory]::CreateDirectory($outside)
    Assert (-not (Get-FactoryRollbackTrustBoundary (Join-Path $outside 'probe'))) 'TRUST_BOUNDARY_TARGET_OUTSIDE_ACCEPTED'
    foreach($bad in @(
        @{tempRoot=$Scratch;boundary=[IO.Path]::GetPathRoot($Scratch)},
        @{tempRoot=$Scratch;boundary=[Environment]::GetFolderPath('Windows')},
        @{tempRoot=$Scratch;boundary=[Environment]::GetFolderPath('ProgramFiles')},
        @{tempRoot=$Scratch;boundary=[Environment]::GetFolderPath('UserProfile')},
        @{tempRoot=$outside;boundary=(Join-Path $outside 'trusted')},
        @{tempRoot=$Scratch;boundary=(Join-Path ([IO.Path]::GetDirectoryName($Scratch)) 'outside')},
        @{tempRoot=$Scratch;boundary=(Join-Path $Scratch 'trusted\..\trusted')}
    )){
        $script:FactoryRollbackTestTrustBoundary=$bad;$script:messages=@()
        Assert (-not (Get-FactoryRollbackTrustBoundary $target)) 'TRUST_BOUNDARY_UNSAFE_VALUE_ACCEPTED'
        Assert ([bool]@($script:messages | Where-Object {$_ -eq 'FACTORY_ROLLBACK_TEST_BOUNDARY_SEAM_REJECTED'}).Count) 'TRUST_BOUNDARY_REJECTION_NOT_LOGGED'
    }
    Remove-Variable -Scope Script -Name FactoryRollbackTestTrustBoundary
    Assert (-not (Test-FactoryRollbackRootSecurity $script:fixtureRoot)) 'TRUST_BOUNDARY_ABSENT_PRODUCTION_GUARD_CHANGED'
    $refused=$false
    try{$pins=New-FactoryRollbackPins $target $false;$pins.Dispose()}catch{$refused=$true}
    Assert $refused 'TRUST_BOUNDARY_ABSENT_PRODUCTION_PINS_CHANGED'
    $env:FactoryRollbackTestTrustBoundary=$script:fixtureRoot
    $script:FactoryInstallerFailurePolicy.FactoryRollbackTestTrustBoundary=$valid
    Assert (-not (Get-FactoryRollbackTrustBoundary $target)) 'TRUST_BOUNDARY_EXTERNAL_INPUT_ACCEPTED'
    $script:FactoryRollbackTestTrustBoundary=$valid
    $junction=Join-Path $Scratch 'boundary-junction';[void](New-Item -ItemType Junction -Path $junction -Target $script:fixtureRoot)
    try{
        $script:FactoryRollbackTestTrustBoundary=@{tempRoot=$Scratch;boundary=$junction}
        Assert (-not (Get-FactoryRollbackTrustBoundary (Join-Path $junction 'probe'))) 'TRUST_BOUNDARY_JUNCTION_ACCEPTED'
    }finally{[IO.Directory]::Delete($junction,$false);$script:FactoryRollbackTestTrustBoundary=$valid}
    $unsafe=New-TestRollbackSecurity
    $unsafe.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')),'Write','Allow')))
    [IO.Directory]::SetAccessControl($script:fixtureRoot,$unsafe)
    try{Assert (-not (Get-FactoryRollbackTrustBoundary $target)) 'TRUST_BOUNDARY_UNSAFE_ACL_ACCEPTED'}finally{[IO.Directory]::SetAccessControl($script:fixtureRoot,(New-TestRollbackSecurity))}
    'ROLLBACK_TRUST_BOUNDARY_PASSED';return
}
if($Case -eq 'trust-seam'){
    $acl=New-TestRollbackSecurity
    Remove-Variable -Scope Script -Name FactoryRollbackTestTrustedOwnerSids
    $env:FactoryRollbackTestTrustedOwnerSids=$self
    $script:FactoryInstallerFailurePolicy.FactoryRollbackTestTrustedOwnerSids=@($self)
    Assert (-not (Test-FactoryRollbackStorageAcl $acl)) 'TRUST_SEAM_EXTERNAL_INPUT_ACCEPTED'
    foreach($bad in @('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464','S-1-1-0','S-1-5-32-545','S-1-5-11','S-1-5-7','S-1-5-21-1-2-3-513','S-1-5-21-1-2-3-519','invalid')){
        $script:FactoryRollbackTestTrustedOwnerSids=@($self,$bad);$script:messages=@()
        Assert (-not (Test-FactoryRollbackStorageAcl $acl)) 'TRUST_SEAM_BAD_SID_ACCEPTED'
        Assert ([bool]@($script:messages | Where-Object {$_ -eq 'FACTORY_ROLLBACK_TEST_OWNER_SEAM_REJECTED'}).Count) 'TRUST_SEAM_REJECTION_NOT_LOGGED'
    }
    $script:FactoryRollbackTestTrustedOwnerSids=@($self,$self)
    Assert (-not (Test-FactoryRollbackStorageAcl $acl)) 'TRUST_SEAM_DUPLICATE_ACCEPTED'
    $script:FactoryRollbackTestTrustedOwnerSids=@()
    Assert (-not (Test-FactoryRollbackStorageAcl $acl)) 'TRUST_SEAM_EMPTY_ACCEPTED'
    $script:FactoryRollbackTestTrustedOwnerSids=@($self)*9
    Assert (-not (Test-FactoryRollbackStorageAcl $acl)) 'TRUST_SEAM_CAP_IGNORED'
    $script:FactoryRollbackTestTrustedOwnerSids=@($self)
    Assert (Test-FactoryRollbackStorageAcl $acl) 'TRUST_SEAM_VALID_OWNER_REJECTED'
    'ROLLBACK_TRUST_SEAM_PASSED';return
}
if($Case -eq 'trust-full'){
    Reset-Fixture;$script:trustTrace.Clear();$snapshot=Take-Snapshot
    Assert (-not @($script:trustTrace | Where-Object {$_.kind -eq 'new' -and -not $_.valid}).Count) 'TRUST_PIN_HANDLE_NOT_RETURNED'
    Assert (-not @($script:trustTrace | Where-Object {$_.kind -eq 'callback' -and -not $_.valid}).Count) 'TRUST_CALLBACK_NOT_DELEGATE'
    Assert ([bool]@($script:trustTrace | Where-Object {$_.kind -eq 'callback'}).Count) 'TRUST_CALLBACK_DROPPED'
    Assert ([bool]@($script:trustTrace | Where-Object {$_.kind -eq 'acl' -and $_.target -and $_.result}).Count) 'TRUST_CALLBACK_ACL_NOT_CHECKED'
    Assert ([bool]$snapshot.path) 'TRUST_REAL_SNAPSHOT_REFUSED'
    $areaPins=@($script:trustTrace | Where-Object {$_.kind -eq 'new' -and $_.target.StartsWith($script:area+'\',[StringComparison]::OrdinalIgnoreCase)})
    Assert ($areaPins.Count -gt 0) 'TRUST_SNAPSHOT_AREA_NOT_PINNED'
    foreach($pin in $areaPins){Assert (@($script:trustTrace | Where-Object {$_.kind -eq 'acl' -and $_.target -ieq $pin.target -and $_.result}).Count -ge $pin.ancestors) 'TRUST_SNAPSHOT_ANCESTOR_NOT_CHECKED'}
    $manifest=Read-FactoryRollbackManifest $snapshot.path $snapshot.id (Get-FactoryRollbackLimits)
    $child=Start-LockChild 'read' (Join-Path $script:app 'fixture.exe')
    try{
        $exit=Run-DeletionInstaller
        Assert ($exit -eq 5 -and [IO.Directory]::GetFiles($script:app,'*','AllDirectories').Count -eq 1 -and -not (Has-Registration)) 'TRUST_DELETION_STANDIN_INVALID'
        $script:trustTrace.Clear();Complete-FactoryRollbackSnapshot $snapshot $exit
        Assert ($exit -eq 5 -and $snapshot.restoreVerified -and (Has-Registration)) 'TRUST_REAL_RESTORE_FAILED'
        Assert-RegistrationOriginal
        foreach($entry in $manifest.files){
            $hash=[Security.Cryptography.SHA256]::Create()
            try{$actual=[BitConverter]::ToString($hash.ComputeHash([IO.File]::ReadAllBytes((Join-Path $script:app $entry.path)))).Replace('-','').ToLowerInvariant()}finally{$hash.Dispose()}
            Assert ($actual -ceq $entry.hash) 'TRUST_RESTORED_HASH_CHANGED'
        }
        foreach($kind in @('callback','new','check','cached')){
            Assert ([bool]@($script:trustTrace | Where-Object {$_.kind -eq $kind -and $_.target -and $_.target.StartsWith($script:area+'\',[StringComparison]::OrdinalIgnoreCase)}).Count) ('TRUST_RESTORE_'+$kind.ToUpperInvariant()+'_AREA_NOT_CHECKED')
        }
        Assert (@($script:trustTrace | Where-Object {$_.kind -eq 'acl' -and $_.target -and $_.target.StartsWith($script:area+'\',[StringComparison]::OrdinalIgnoreCase) -and $_.result}).Count -ge 3) 'TRUST_RESTORE_ANCESTORS_NOT_CHECKED'
    }finally{Release-Child $child;if($snapshot.mutex){Complete-FactoryRollbackSnapshot $snapshot 0 -Succeeded}}
    'ROLLBACK_TRUST_FULL_PASSED';return
}
if($Case -eq 'trust-cached'){
    $target=Join-Path $script:app 'cache-probe';$cache=@{};$script:trustTrace.Clear()
    try{
        Get-FactoryRollbackCachedPins $target $false $cache;Get-FactoryRollbackCachedPins $target $false $cache
        Assert ([bool]@($script:trustTrace | Where-Object {$_.kind -eq 'check' -and $_.target -ieq $target}).Count) 'TRUST_CACHED_PIN_CHECK_DROPPED'
        Assert ($cache.Count -eq 1 -and @($script:trustTrace | Where-Object {$_.kind -eq 'new'}).Count -eq 1) 'TRUST_CACHED_HANDLE_NOT_REUSED'
    }finally{foreach($pins in $cache.Values){$pins.Dispose()}}
    $cache=@{};$script:changeAclAfterPin=$target;$refused=$false
    try{Get-FactoryRollbackCachedPins $target $false $cache}catch{$refused=$_.Exception.Message -eq 'root-changed'}
    finally{$script:changeAclAfterPin='';[IO.Directory]::SetAccessControl($script:app,(New-TestRollbackSecurity));foreach($pins in $cache.Values){$pins.Dispose()}}
    Assert ($refused -and $cache.Count -eq 0) 'TRUST_CACHED_PIN_RESULT_IGNORED'
    'ROLLBACK_TRUST_CACHED_PASSED';return
}
if($Case -eq 'trust-negative'){
    $originalArea=$script:area
    foreach($scenario in @('ancestor-write','area-write','owner','area-junction','ancestor-junction')){
        Reset-Fixture;$script:FactoryRollbackTestTrustedOwnerSids=@($self)
        $parent=Join-Path $script:fixtureRoot ('adversary-'+$scenario);[void][IO.Directory]::CreateDirectory($parent,(New-TestRollbackSecurity))
        $script:area=Join-Path $parent 'area';[void][IO.Directory]::CreateDirectory($script:area,(New-TestRollbackSecurity))
        $link=$null;$snapshot=$null
        try{
            if($scenario -in @('ancestor-write','area-write')){
                $path=if($scenario -eq 'ancestor-write'){$parent}else{$script:area};$acl=New-TestRollbackSecurity
                $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')),'Write','Allow')));[IO.Directory]::SetAccessControl($path,$acl)
            }
            if($scenario -eq 'owner'){$script:FactoryRollbackTestTrustedOwnerSids=@('S-1-5-21-1-2-3-1001')}
            if($scenario -like '*junction'){
                $link=if($scenario -eq 'area-junction'){$script:area}else{$parent}
                if($scenario -eq 'ancestor-junction'){[IO.Directory]::Delete($script:area,$false)}
                [IO.Directory]::Delete($link,$false)
                $outside=Join-Path $script:fixtureRoot ('outside-'+$scenario);[void][IO.Directory]::CreateDirectory($outside,(New-TestRollbackSecurity))
                [IO.File]::WriteAllText((Join-Path $outside 'keep.bin'),'untouched')
                [void](New-Item -ItemType Junction -Path $link -Target $outside)
            }
            $script:messages=@();$snapshot=Take-Snapshot
            $reason=if($link){'area-reparse'}else{'area-untrusted'}
            Assert (-not $snapshot.path -and [bool]@($script:messages | Where-Object {$_ -like ('*snapshot-skipped-'+$reason+'*')}).Count) ('TRUST_NEGATIVE_'+$scenario.ToUpperInvariant()+'_ACCEPTED')
            $exit=Run-DeletionInstaller;Complete-FactoryRollbackSnapshot $snapshot $exit;$snapshot=$null
            Assert ($exit -eq 5 -and -not (Has-Registration)) 'TRUST_NEGATIVE_INSTALLER_NOT_RUN'
            if($link){Assert ([IO.File]::ReadAllText((Join-Path $outside 'keep.bin')) -ceq 'untouched') 'TRUST_NEGATIVE_JUNCTION_FOLLOWED'}
        }finally{
            if($snapshot){Complete-FactoryRollbackSnapshot $snapshot 5}
            if($link -and [IO.Directory]::Exists($link)){[IO.Directory]::Delete($link,$false)}
            $script:area=$originalArea;$script:FactoryRollbackTestTrustedOwnerSids=@($self)
        }
    }
    'ROLLBACK_TRUST_NEGATIVE_PASSED';return
}
throw 'Unknown trust fixture case'
