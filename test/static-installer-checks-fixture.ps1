param([string]$Workspace,[string]$Scratch,[string]$Mode='compile',[string]$PayloadPath)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
if($Mode -eq 'advanced'){
    $installer=New-Object -ComObject WindowsInstaller.Installer
    function Query($Database,[string]$Sql){
        $view=$null
        try{$view=Invoke-FactoryStaticMsiCom $Database 'OpenView' @($Sql);[void](Invoke-FactoryStaticMsiCom $view 'Execute')}
        finally{if($view){try{[void](Invoke-FactoryStaticMsiCom $view 'Close')}finally{Release-FactoryStaticMsiCom $view}}}
    }
    $files=[string](Join-Path $Scratch 'Files');New-Item -ItemType Directory -Path $files -Force | Out-Null
    $base=[string](Join-Path $files 'base.msi');$database=$null;$reference=$null;$modified=$null
    try{
        try{
            $database=Invoke-FactoryStaticMsiCom $installer 'OpenDatabase' @([string]$base,3)
            Query $database 'CREATE TABLE `Property` (`Property` CHAR(72) NOT NULL, `Value` CHAR(0) PRIMARY KEY `Property`)'
            Query $database "INSERT INTO Property (Property, Value) VALUES ('ProductCode', '{CA711C9E-1FCA-4EF4-964A-989C9080E309}')"
            Query $database "INSERT INTO Property (Property, Value) VALUES ('ProductVersion', '1.0')"
            Query $database "INSERT INTO Property (Property, Value) VALUES ('ALLUSERS', '2')"
            Query $database "INSERT INTO Property (Property, Value) VALUES ('MSIINSTALLPERUSER', '0')"
            Query $database "INSERT INTO Property (Property, Value) VALUES ('CUSTOMDEFINED', 'yes')"
            Query $database 'CREATE TABLE `Directory` (`Directory` CHAR(72) NOT NULL, `Directory_Parent` CHAR(72) PRIMARY KEY `Directory`)'
            Query $database "INSERT INTO Directory (Directory, Directory_Parent) VALUES ('INSTALLDIR', 'TARGETDIR')"
            Query $database 'CREATE TABLE `VendorText` (`Id` CHAR(72) NOT NULL, `Text` CHAR(0), `Verdict` CHAR(0) PRIMARY KEY `Id`)'
            Query $database 'INSERT INTO VendorText (Id, Text, Verdict) VALUES (''row'', ''[FORMATTED] [PREFIXLONG]'', ''CONDITIONFLAG = 1 AND PREFIXLONG = 1 AND "QUOTED" = "QUOTED"'')'
            Query $database 'CREATE TABLE `_Validation` (`Table` CHAR(72) NOT NULL, `Column` CHAR(72) NOT NULL, `Category` CHAR(72) PRIMARY KEY `Table`, `Column`)'
            Query $database 'INSERT INTO `_Validation` (`Table`, `Column`, `Category`) VALUES (''VendorText'', ''Verdict'', ''Condition'')'
            Query $database 'CREATE TABLE `ZTail` (`Id` CHAR(72) NOT NULL, `Text` CHAR(0) PRIMARY KEY `Id`)'
            Query $database 'INSERT INTO `ZTail` (`Id`, `Text`) VALUES (''tail'', ''No requested properties here'')'
            [void](Invoke-FactoryStaticMsiCom $database 'Commit')
        }finally{Release-FactoryStaticMsiCom $database;$database=$null}
        $before=(Get-FileHash -LiteralPath $base).Hash
        foreach($kind in @('machine','user','blocker')){
            $copy=[string](Join-Path $Scratch ($kind+'.msi'));Copy-Item -LiteralPath $base -Destination $copy
            $mst=[string](Join-Path $files ('scope-'+$kind+'.mst'))
            try{
                $reference=Invoke-FactoryStaticMsiCom $installer 'OpenDatabase' @([string]$base,0)
                $modified=Invoke-FactoryStaticMsiCom $installer 'OpenDatabase' @([string]$copy,1)
                if($kind -eq 'machine'){Query $modified "UPDATE Property SET Value = '1' WHERE Property = 'ALLUSERS'"}
                else{Query $modified "UPDATE Property SET Value = '1' WHERE Property = 'MSIINSTALLPERUSER'"}
                Query $modified "INSERT INTO Property (Property, Value) VALUES ('TRANSFORMDEFINED', 'yes')"
                if($kind -eq 'blocker'){
                    Query $modified 'CREATE TABLE `ServiceInstall` (`ServiceInstall` CHAR(72) NOT NULL PRIMARY KEY `ServiceInstall`)'
                    Query $modified "INSERT INTO ServiceInstall (ServiceInstall) VALUES ('TransformedService')"
                }
                [void](Invoke-FactoryStaticMsiCom $modified 'Commit')
                [void](Invoke-FactoryStaticMsiCom $modified 'GenerateTransform' @($reference,[string]$mst))
                [void](Invoke-FactoryStaticMsiCom $modified 'CreateTransformSummaryInfo' @($reference,[string]$mst,0,0))
            }finally{Release-FactoryStaticMsiCom $modified;$modified=$null;Release-FactoryStaticMsiCom $reference;$reference=$null}
            Remove-Item -LiteralPath $copy -Force
        }
        $invalid=[string](Join-Path $files 'invalid.mst');[IO.File]::WriteAllText($invalid,'Invalid transform')
        $outside=[string](Join-Path $Scratch 'outside.mst');Copy-Item -LiteralPath (Join-Path $files 'scope-user.mst') -Destination $outside
        $machine=Get-FactoryMsiEffectiveScopeProperties ([string]$base) @([string](Join-Path $files 'scope-machine.mst'))
        $user=Get-FactoryMsiEffectiveScopeProperties ([string]$base) @([string](Join-Path $files 'scope-user.mst'))
        $bad=Get-FactoryMsiEffectiveScopeProperties ([string]$base) @($invalid)
        $authored=@{ALLUSERS='2';MSIINSTALLPERUSER='0';InspectedProperties=@('ALLUSERS','MSIINSTALLPERUSER')}
        $arguments='ADDLOCAL=ALL ALLUSERS=2 CUSTOMDEFINED=1 INSTALLDIR=x FORMATTED=1 CONDITIONFLAG=1 UNUSED=1 PREFIX=1 QUOTED=1 lowerName=1 ARPSYSTEMCOMPONENT=1 ARPUNKNOWN=1 TRANSFORMDEFINED=1'
        $assignments=Get-FactoryMsiAssignments $arguments $true
        $usage=Get-FactoryMsiPropertyUsage ([string]$base) $assignments @([string](Join-Path $files 'scope-user.mst'))
        $truncated=Get-FactoryMsiPropertyUsage ([string]$base) $assignments @() -MaxRows 2
        $text=[string](Join-Path $Scratch 'text.msi');[IO.File]::WriteAllText($text,'Not an MSI')
        $unknown=Get-FactoryMsiPropertyUsage ([string]$text) $assignments
        $script:originalPropertyRows=(Get-Command Read-FactoryStaticMsiRows).ScriptBlock
        $script:propertyQueries=New-Object 'Collections.Generic.List[string]'
        function Read-FactoryStaticMsiRows($Database,[string]$Sql,[int]$FieldCount,$State,[scriptblock]$Visit){
            $script:propertyQueries.Add($Sql)
            & $script:originalPropertyRows $Database $Sql $FieldCount $State $Visit
        }
        $knownAssignments=Get-FactoryMsiAssignments 'ALLUSERS=1 lowerName=1' $true
        $knownUsage=Get-FactoryMsiPropertyUsage ([string]$base) $knownAssignments @([string](Join-Path $files 'scope-user.mst')) -MaxRows 1
        $knownQueries=$script:propertyQueries.ToArray();$script:propertyQueries.Clear()
        $definedUsage=Get-FactoryMsiPropertyUsage ([string]$base) (Get-FactoryMsiAssignments 'CUSTOMDEFINED=1 INSTALLDIR=x TRANSFORMDEFINED=1' $true) @([string](Join-Path $files 'scope-user.mst'))
        $definedQueries=$script:propertyQueries.ToArray();$script:propertyQueries.Clear()
        $negativeUsage=Get-FactoryMsiPropertyUsage ([string]$base) (Get-FactoryMsiAssignments 'UNUSED=1' $true)
        $negativeQueries=$script:propertyQueries.ToArray()
        $script:propertyQueries.Clear()
        $referencedUsage=Get-FactoryMsiPropertyUsage ([string]$base) (Get-FactoryMsiAssignments 'FORMATTED=1 CONDITIONFLAG=1' $true)
        $referencedQueries=$script:propertyQueries.ToArray()
        $knownInvalid=Get-FactoryMsiPropertyUsage ([string]$base) $knownAssignments @($invalid)
        $knownUnresolved=Get-FactoryMsiPropertyUsage ([string]$base) $knownAssignments -TransformsResolved $false
        $knownUnreadable=Get-FactoryMsiPropertyUsage ([string]$text) $knownAssignments
        $output=@{
            machine=$machine;user=$user;invalid=$bad;usage=$usage;truncated=$truncated;unknown=$unknown
            machineScope=(Resolve-FactoryMsiScope $authored 'TRANSFORMS=scope-machine.mst' $true $false $machine)
            userScope=(Resolve-FactoryMsiScope $authored 'TRANSFORMS=scope-user.mst' $true $false $user)
            overrideScope=(Resolve-FactoryMsiScope $authored 'ALLUSERS=1 TRANSFORMS=scope-user.mst' $true $false $user)
            privateOverrideScope=(Resolve-FactoryMsiScope $authored 'allusers=1 TRANSFORMS=scope-user.mst' $true $false $user)
            invalidScope=(Resolve-FactoryMsiScope $authored 'TRANSFORMS=invalid.mst' $true $false $bad)
            accepted=(Resolve-FactoryMsiTransformPaths $files @('scope-machine.mst') 'TRANSFORMS=scope-user.mst')
            absoluteInside=(Resolve-FactoryMsiTransformPaths $files @([string](Join-Path $files 'scope-user.mst')) '')
            privateTransform=(Resolve-FactoryMsiTransformPaths $files @() 'transforms=scope-user.mst')
            refused=(Resolve-FactoryMsiTransformPaths $files @('../outside.mst') '')
            refusedAbsolute=(Resolve-FactoryMsiTransformPaths $files @($outside) '')
            missing=(Resolve-FactoryMsiTransformPaths $files @('missing.mst') '')
            tooMany=(Resolve-FactoryMsiTransformPaths $files @() ('TRANSFORMS='+((1..65 | ForEach-Object {'scope-user.mst'}) -join ';')))
            blocker=(Get-FactoryMsiPerUserEligibility ([string]$base) @([string](Join-Path $files 'scope-blocker.mst')))
            baseUnchanged=((Get-FileHash -LiteralPath $base).Hash -ceq $before)
            caseAssignments=$assignments
            knownUsage=$knownUsage;knownQueries=@($knownQueries);definedUsage=$definedUsage;definedQueries=@($definedQueries)
            negativeUsage=$negativeUsage;negativeQueries=@($negativeQueries)
            referencedUsage=$referencedUsage;referencedQueries=@($referencedQueries)
            knownInvalid=$knownInvalid;knownUnresolved=$knownUnresolved;knownUnreadable=$knownUnreadable
        }
        ConvertTo-Json -InputObject $output -Depth 15 -Compress
    }finally{Release-FactoryStaticMsiCom $database;Release-FactoryStaticMsiCom $reference;Release-FactoryStaticMsiCom $modified;Release-FactoryStaticMsiCom $installer}
    exit
}
if($Mode -eq 'msi'){
    $installer=New-Object -ComObject WindowsInstaller.Installer
    function Query($Database,[string]$Sql){
        $view=$null
        try{$view=Invoke-FactoryStaticMsiCom $Database 'OpenView' @($Sql);[void](Invoke-FactoryStaticMsiCom $view 'Execute')}
        finally{if($view){try{[void](Invoke-FactoryStaticMsiCom $view 'Close')}finally{Release-FactoryStaticMsiCom $view}}}
    }
    $definitions=@{
        'elevated-custom-action'=@{table='CustomAction';create='CREATE TABLE `CustomAction` (`Action` CHAR(72) NOT NULL, `Type` SHORT PRIMARY KEY `Action`)';insert="INSERT INTO CustomAction (Action, Type) VALUES ('Elevated', 2048)"}
        'system-folder'=@{table='Directory';create='CREATE TABLE `Directory` (`Directory` CHAR(72) NOT NULL, `Directory_Parent` CHAR(72) PRIMARY KEY `Directory`)';insert="INSERT INTO Directory (Directory, Directory_Parent) VALUES ('INSTALLDIR', 'WindowsFolder')"}
        'gac-assembly'=@{table='MsiAssembly';create='CREATE TABLE `MsiAssembly` (`Component_` CHAR(72) NOT NULL, `File_Application` CHAR(72) PRIMARY KEY `Component_`)';insert="INSERT INTO MsiAssembly (Component_) VALUES ('Assembly')"}
        'odbc-data-source'=@{table='ODBCDataSource';create='CREATE TABLE `ODBCDataSource` (`DataSource` CHAR(72) NOT NULL PRIMARY KEY `DataSource`)';insert="INSERT INTO ODBCDataSource (DataSource) VALUES ('DataSource')"}
        'service'=@{table='ServiceInstall';create='CREATE TABLE `ServiceInstall` (`ServiceInstall` CHAR(72) NOT NULL PRIMARY KEY `ServiceInstall`)';insert="INSERT INTO ServiceInstall (ServiceInstall) VALUES ('Service')"}
        'hklm-registry'=@{table='Registry';create='CREATE TABLE `Registry` (`Registry` CHAR(72) NOT NULL, `Root` SHORT PRIMARY KEY `Registry`)';insert="INSERT INTO Registry (Registry, Root) VALUES ('Machine', 2)"}
    }
    $results=@()
    try{
        foreach($kind in @('clean','missing')+@($definitions.Keys | Sort-Object)+@('multiple')){
            $path=[string](Join-Path $Scratch ($kind+'.msi'));$database=$null
            try{
                $database=Invoke-FactoryStaticMsiCom $installer 'OpenDatabase' @([string]$path,3)
                Query $database 'CREATE TABLE `Property` (`Property` CHAR(72) NOT NULL, `Value` CHAR(0) PRIMARY KEY `Property`)'
                if($kind -eq 'clean'){foreach($definition in $definitions.Values){Query $database $definition.create}}
                elseif($kind -eq 'multiple'){
                    Query $database $definitions.service.create
                    for($i=0;$i -lt 5;$i++){Query $database ("INSERT INTO ServiceInstall (ServiceInstall) VALUES ('Service$i')")}
                }elseif($definitions.ContainsKey($kind)){Query $database $definitions[$kind].create;Query $database $definitions[$kind].insert}
                [void](Invoke-FactoryStaticMsiCom $database 'Commit')
            }finally{Release-FactoryStaticMsiCom $database}
            $hash=(Get-FileHash -LiteralPath $path).Hash
            $result=Get-FactoryMsiPerUserEligibility ([string]$path)
            if((Get-FileHash -LiteralPath $path).Hash -cne $hash){throw 'Read-only MSI inspection changed its input'}
            Remove-Item -LiteralPath $path -Force
            $results+=@{name=$kind;result=$result;deleted=(-not (Test-Path -LiteralPath $path))}
        }
        $path=[string](Join-Path $Scratch 'text.msi');[IO.File]::WriteAllText($path,'Not an MSI')
        $results+=@{name='text';result=(Get-FactoryMsiPerUserEligibility ([string]$path))}
        Remove-Item -LiteralPath $path -Force
        ConvertTo-Json -InputObject $results -Depth 12 -Compress
    }finally{Release-FactoryStaticMsiCom $installer}
    exit
}
if($Mode -eq 'inspect'){
    $paths=Get-Content -LiteralPath $PayloadPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $results=@(foreach($path in $paths){Get-FactoryPeExecutionLevel ([string]$path)})
    ConvertTo-Json -InputObject $results -Depth 12 -Compress
    exit
}
$compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if(-not (Test-Path -LiteralPath $compiler)){throw 'Windows .NET Framework C# compiler is required'}
$source=[string](Join-Path $Scratch 'tiny.cs')
[IO.File]::WriteAllText($source,'class Tiny { static void Main() {} }',[Text.Encoding]::ASCII)
foreach($name in @('asInvoker','highestAvailable','requireAdministrator','none','utf16le','utf16be','utf8bom','x86')){
    $exe=[string](Join-Path $Scratch ($name+'.exe'))
    $arguments=@('/nologo','/target:exe',('/out:'+$exe),('/platform:'+$(if($name -eq 'x86'){'x86'}else{'x64'})))
    if($name -eq 'none'){$arguments+='/nowin32manifest'}else{
        $level=if($name -in @('utf16le','utf16be','utf8bom','x86')){'asInvoker'}else{$name}
        $manifest=[string](Join-Path $Scratch ($name+'.manifest'))
        $encoding=if($name -eq 'utf16le'){[Text.Encoding]::Unicode}elseif($name -eq 'utf16be'){[Text.Encoding]::BigEndianUnicode}elseif($name -eq 'utf8bom'){New-Object Text.UTF8Encoding($true)}else{New-Object Text.UTF8Encoding($false)}
        $xml='<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security><requestedPrivileges><requestedExecutionLevel level="'+$level+'" uiAccess="false" /></requestedPrivileges></security></trustInfo></assembly>'
        [IO.File]::WriteAllText($manifest,$xml,$encoding)
        $arguments+=('/win32manifest:'+$manifest)
    }
    $arguments+=$source
    $compilerOutput=& $compiler @arguments 2>&1
    if($LASTEXITCODE -ne 0){throw ($compilerOutput -join "`n")}
}
'PE_FIXTURES_COMPILED'
