param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
New-Item -ItemType Directory -Path $Scratch -Force | Out-Null
function Query($Database,[string]$Sql){
    $view=$null
    try{$view=Invoke-FactoryStaticMsiCom $Database 'OpenView' @($Sql);[void](Invoke-FactoryStaticMsiCom $view 'Execute')}
    finally{if($view){try{[void](Invoke-FactoryStaticMsiCom $view 'Close')}finally{Release-FactoryStaticMsiCom $view}}}
}
$base=Join-Path $Scratch 'base.msi';$installer=New-Object -ComObject WindowsInstaller.Installer;$db=$null
try{
    try{
        $db=Invoke-FactoryStaticMsiCom $installer 'OpenDatabase' @([string]$base,3)
        Query $db 'CREATE TABLE `Property` (`Property` CHAR(72) NOT NULL, `Value` CHAR(0) PRIMARY KEY `Property`)'
        Query $db "INSERT INTO Property (Property, Value) VALUES ('ProductCode', '{CA711C9E-1FCA-4EF4-964A-989C9080E309}')"
        Query $db "INSERT INTO Property (Property, Value) VALUES ('ProductVersion', '1.0')"
        Query $db "INSERT INTO Property (Property, Value) VALUES ('ALLUSERS', '2')"
        Query $db "INSERT INTO Property (Property, Value) VALUES ('MSIINSTALLPERUSER', '')"
        [void](Invoke-FactoryStaticMsiCom $db 'Commit')
    }finally{Release-FactoryStaticMsiCom $db;$db=$null}
    foreach($kind in @('recipe','argument')){
        $copy=Join-Path $Scratch ($kind+'.msi');Copy-Item -LiteralPath $base -Destination $copy
        $reference=$null;$modified=$null
        try{
            $reference=Invoke-FactoryStaticMsiCom $installer 'OpenDatabase' @([string]$base,0)
            $modified=Invoke-FactoryStaticMsiCom $installer 'OpenDatabase' @([string]$copy,1)
            if($kind -eq 'recipe'){Query $modified "UPDATE Property SET Value = '1' WHERE Property = 'MSIINSTALLPERUSER'"}
            else{Query $modified "UPDATE Property SET Value = '1' WHERE Property = 'ALLUSERS'"}
            [void](Invoke-FactoryStaticMsiCom $modified 'Commit')
            $mst=Join-Path $Scratch ($kind+'.mst')
            [void](Invoke-FactoryStaticMsiCom $modified 'GenerateTransform' @($reference,[string]$mst))
            [void](Invoke-FactoryStaticMsiCom $modified 'CreateTransformSummaryInfo' @($reference,[string]$mst,0,0))
        }finally{Release-FactoryStaticMsiCom $modified;Release-FactoryStaticMsiCom $reference}
    }
}finally{Release-FactoryStaticMsiCom $db;Release-FactoryStaticMsiCom $installer}
$plan=Resolve-FactoryMsiTransformPaths $Scratch @('recipe.mst') 'ALLUSERS=2 TRANSFORMS=argument.mst'
$both=Get-FactoryMsiEffectiveScopeProperties $base @($plan.paths)
$last=Get-FactoryMsiEffectiveScopeProperties $base @((Join-Path $Scratch 'argument.mst'))
$authored=@{ALLUSERS='2';MSIINSTALLPERUSER='';InspectedProperties=@('ALLUSERS','MSIINSTALLPERUSER')}
@{combined=(Resolve-FactoryMsiScope $authored 'ALLUSERS=2 TRANSFORMS=argument.mst' $true $false $both);argumentOnly=(Resolve-FactoryMsiScope $authored 'ALLUSERS=2 TRANSFORMS=argument.mst' $true $false $last);plan=$plan} | ConvertTo-Json -Depth 10 -Compress
