# These spies record inputs/results, never replace trust or pin decisions.
$script:rollbackReal=@{}
foreach($name in @('Get-FactoryRollbackTrustCallback','New-FactoryRollbackPins','Test-FactoryRollbackPins','Get-FactoryRollbackCachedPins','Test-FactoryRollbackDirectoryAcl')){$script:rollbackReal[$name]=(Get-Command $name).ScriptBlock}
$script:trustTrace=New-Object Collections.Generic.List[object]
$script:pinTargets=@{};$script:activePinTarget='';$script:changeAclAfterPin=''
function Get-FactoryRollbackTrustCallback {
    $result=& $script:rollbackReal['Get-FactoryRollbackTrustCallback']
    $script:trustTrace.Add(@{kind='callback';target=$script:activePinTarget;valid=($result -is [Func[Security.AccessControl.DirectorySecurity,bool]])})
    $result
}
function Test-FactoryRollbackDirectoryAcl($Acl){
    $result=& $script:rollbackReal['Test-FactoryRollbackDirectoryAcl'] $Acl
    $script:trustTrace.Add(@{kind='acl';target=$script:activePinTarget;owner=$Acl.GetOwner([Security.Principal.SecurityIdentifier]).Value;result=$result})
    $result
}
function New-FactoryRollbackPins([string]$Target,[bool]$Create,[switch]$Protect){
    $previous=$script:activePinTarget;$script:activePinTarget=$Target
    try{
        $result=& $script:rollbackReal['New-FactoryRollbackPins'] $Target $Create -Protect:$Protect
        $valid=$result -and $result.GetType().FullName -ceq 'Factory.RollbackIo+Pins'
        $script:trustTrace.Add(@{kind='new';target=$Target;valid=$valid;ancestors=$(if($valid){$result.Items.Count}else{0})})
        if($valid){
            $script:pinTargets[$result]=$Target
            if($script:changeAclAfterPin -ieq $Target){
                $directory=[IO.Path]::GetDirectoryName($Target);$acl=[IO.Directory]::GetAccessControl($directory)
                $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')),'Write','Allow')))
                [IO.Directory]::SetAccessControl($directory,$acl)
            }
        }
        $result
    }finally{$script:activePinTarget=$previous}
}
function Test-FactoryRollbackPins($Pins){
    $result=& $script:rollbackReal['Test-FactoryRollbackPins'] $Pins
    $script:trustTrace.Add(@{kind='check';target=$script:pinTargets[$Pins];result=$result})
    $result
}
function Get-FactoryRollbackCachedPins([string]$Target,[bool]$Create,$Cache){
    $script:trustTrace.Add(@{kind='cached';target=$Target})
    & $script:rollbackReal['Get-FactoryRollbackCachedPins'] $Target $Create $Cache
}
