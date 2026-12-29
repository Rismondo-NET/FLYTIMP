# Test-only setup. The shipped helpers have readers, never these setters.
function New-TestRollbackSecurity {
    $security=& $script:rollbackBoundarySecurityFactory
    $self=[Security.Principal.WindowsIdentity]::GetCurrent().User
    $security.SetOwner($self)
    $security.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($self,'FullControl','ContainerInherit,ObjectInherit','None','Allow')))
    $security
}
function Initialize-TestRollbackTrustBoundary([string]$TempRoot){
    $script:rollbackBoundarySecurityFactory=(Get-Command New-FactoryRollbackSecurity).ScriptBlock
    $boundary=Join-Path $TempRoot 'trusted'
    [void][IO.Directory]::CreateDirectory($boundary,(New-TestRollbackSecurity))
    $script:FactoryRollbackTestTrustedOwnerSids=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
    $script:FactoryRollbackTestTrustBoundary=@{tempRoot=$TempRoot;boundary=$boundary}
    $boundary
}
