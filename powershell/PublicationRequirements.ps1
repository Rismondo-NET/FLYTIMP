function Get-FactoryPublicationRequirementArchitecture([string]$ApplicationArchitecture,[string[]]$TargetArchitectures){
    if($ApplicationArchitecture -ne 'x86' -or ($TargetArchitectures -join ',') -eq 'x86'){return $ApplicationArchitecture}
    'x64x86'
}
