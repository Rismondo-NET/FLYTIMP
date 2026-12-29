# Static inspection only. Never load a vendor PE into a process.
function Read-FactoryPeBytes($State,[long]$Offset,[int]$Count){
    if($Offset -lt 0 -or $Count -lt 0 -or $Offset -gt $State.stream.Length - $Count){throw 'PE read outside file bounds'}
    if($State.read + [long]$Count -gt 4MB){throw 'PE read budget exceeded'}
    $State.read += [long]$Count
    [void]$State.stream.Seek($Offset,[IO.SeekOrigin]::Begin)
    $bytes=New-Object byte[] $Count;$done=0
    while($done -lt $Count){$n=$State.stream.Read($bytes,$done,$Count-$done);if($n -le 0){throw 'Truncated PE read'};$done+=$n}
    return ,$bytes
}
function Convert-FactoryPeRva($State,[long]$Rva,[long]$Size){
    if($Rva -lt 0 -or $Size -lt 0 -or $Rva+$Size -gt 4294967296L){throw 'PE RVA overflow'}
    if($Rva -lt $State.headers -and $Rva+$Size -le $State.headers){return $Rva}
    $matches=@($State.sections | Where-Object {$Rva -ge $_.rva -and $Rva -lt $_.rva+[Math]::Max($_.virtual,$_.size)})
    if($matches.Count -ne 1){throw 'Unmapped or ambiguous PE RVA'}
    $section=$matches[0];$delta=$Rva-$section.rva
    if($delta+$Size -gt $section.size){throw 'PE RVA exceeds section raw data'}
    $offset=$section.offset+$delta
    if($offset -gt $State.stream.Length-$Size){throw 'PE RVA exceeds file'}
    $offset
}
function Read-FactoryPeResource($State,[long]$Relative,[int]$Count){
    if($Relative -lt 0 -or $Relative -gt $State.resourceSize-$Count){throw 'PE resource offset outside directory'}
    $offset=Convert-FactoryPeRva $State ($State.resourceRva+$Relative) $Count
    Read-FactoryPeBytes $State $offset $Count
}
function Get-FactoryPeResourceEntries($State,[long]$Relative,[int]$Depth){
    if($Depth -gt 3 -or -not $State.visited.Add($Relative)){throw 'Cyclic or excessive PE resource tree'}
    $header=Read-FactoryPeResource $State $Relative 16
    $count=[int][BitConverter]::ToUInt16($header,12)+[int][BitConverter]::ToUInt16($header,14)
    if($count -gt 4096){throw 'PE resource directory entry limit exceeded'}
    $bytes=Read-FactoryPeResource $State ($Relative+16) ($count*8)
    $entries=New-Object Collections.ArrayList
    for($i=0;$i -lt $count;$i++){
        $id=[long][BitConverter]::ToUInt32($bytes,$i*8);$target=[long][BitConverter]::ToUInt32($bytes,$i*8+4)
        [void]$entries.Add(@{id=$id;named=($id -ge 2147483648L);directory=($target -ge 2147483648L);offset=($target -band 2147483647L)})
    }
    return ,$entries
}
function Get-FactoryPeExecutionLevel([string]$Path){
    $stream=$null
    $none=[ordered]@{level='none';uiAccess=$false;source='none';reason='No manifest: Windows installer-detection heuristics can still elevate.'}
    try{
        $stream=[IO.File]::Open($Path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        $state=@{stream=$stream;read=0L;sections=@();visited=(New-Object 'Collections.Generic.HashSet[long]')}
        $dos=Read-FactoryPeBytes $state 0 64
        if($dos[0] -ne 0x4D -or $dos[1] -ne 0x5A){throw 'Missing DOS MZ header'}
        $pe=[long][BitConverter]::ToUInt32($dos,60)
        if($pe -lt 64){throw 'Invalid e_lfanew'}
        $coff=Read-FactoryPeBytes $state $pe 24
        if([BitConverter]::ToUInt32($coff,0) -ne 0x4550){throw 'Missing PE signature'}
        $sections=[int][BitConverter]::ToUInt16($coff,6);$optionalSize=[int][BitConverter]::ToUInt16($coff,20)
        if($sections -lt 1 -or $sections -gt 96){throw 'Invalid PE section count'}
        $optional=Read-FactoryPeBytes $state ($pe+24) $optionalSize
        if($optionalSize -lt 2){throw 'Missing PE optional header'}
        $magic=[BitConverter]::ToUInt16($optional,0)
        $directory=if($magic -eq 0x10B){96}elseif($magic -eq 0x20B){112}else{throw 'Unsupported PE optional header magic'}
        if($optionalSize -lt $directory){throw 'Truncated PE optional header'}
        $state.headers=[long][BitConverter]::ToUInt32($optional,60)
        $table=$pe+24+$optionalSize;$tableEnd=$table+[long]$sections*40
        if($state.headers -lt $tableEnd -or $state.headers -gt $stream.Length){throw 'Invalid PE header size'}
        $sectionBytes=Read-FactoryPeBytes $state $table ($sections*40)
        for($i=0;$i -lt $sections;$i++){
            $start=$i*40
            $s=@{virtual=[long][BitConverter]::ToUInt32($sectionBytes,$start+8);rva=[long][BitConverter]::ToUInt32($sectionBytes,$start+12);size=[long][BitConverter]::ToUInt32($sectionBytes,$start+16);offset=[long][BitConverter]::ToUInt32($sectionBytes,$start+20)}
            if($s.rva+[Math]::Max($s.virtual,$s.size) -gt 4294967296L -or $s.offset+$s.size -gt $stream.Length -or ($s.size -gt 0 -and $s.offset -lt $state.headers)){throw 'Invalid PE section bounds'}
            $state.sections+=,$s
        }
        $directories=[long][BitConverter]::ToUInt32($optional,$directory-4)
        if($directories -gt [Math]::Floor(($optionalSize-$directory)/8)){throw 'Invalid PE data-directory count'}
        if($directories -lt 3){return $none}
        $state.resourceRva=[long][BitConverter]::ToUInt32($optional,$directory+16)
        $state.resourceSize=[long][BitConverter]::ToUInt32($optional,$directory+20)
        if($state.resourceRva -eq 0 -and $state.resourceSize -eq 0){return $none}
        if($state.resourceRva -eq 0 -or $state.resourceSize -lt 16){throw 'Invalid PE resource directory'}
        [void](Convert-FactoryPeRva $state $state.resourceRva $state.resourceSize)
        $types=Get-FactoryPeResourceEntries $state 0 1
        $manifest=@($types | Where-Object {-not $_.named -and $_.id -eq 24})
        if($manifest.Count -eq 0){return $none}
        if($manifest.Count -ne 1 -or -not $manifest[0].directory){throw 'Invalid manifest resource type'}
        $names=Get-FactoryPeResourceEntries $state $manifest[0].offset 2
        $name=@($names | Sort-Object @{Expression={if(-not $_.named -and $_.id -eq 1){0}else{1}}},id | Select-Object -First 1)
        if($name.Count -ne 1 -or -not $name[0].directory){throw 'Invalid manifest resource ID directory'}
        $languages=Get-FactoryPeResourceEntries $state $name[0].offset 3
        $language=@($languages | Sort-Object id | Select-Object -First 1)
        if($language.Count -ne 1 -or $language[0].directory){throw 'Invalid manifest language resource'}
        $data=Read-FactoryPeResource $state $language[0].offset 16
        $rva=[long][BitConverter]::ToUInt32($data,0);$size=[long][BitConverter]::ToUInt32($data,4)
        if($size -le 0 -or $size -gt 1MB){throw 'Manifest size limit exceeded'}
        $bytes=Read-FactoryPeBytes $state (Convert-FactoryPeRva $state $rva $size) ([int]$size)
        $skip=0;$encoding=New-Object Text.UTF8Encoding($false,$true)
        if($size -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF){$skip=3}
        elseif($size -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE){$encoding=New-Object Text.UnicodeEncoding($false,$true,$true);$skip=2}
        elseif($size -ge 2 -and $bytes[0] -eq 0xFE -and $bytes[1] -eq 0xFF){$encoding=New-Object Text.UnicodeEncoding($true,$true,$true);$skip=2}
        $xml=$encoding.GetString($bytes,$skip,$bytes.Length-$skip)
        $settings=New-Object Xml.XmlReaderSettings
        $settings.DtdProcessing=[Xml.DtdProcessing]::Prohibit;$settings.XmlResolver=$null;$settings.MaxCharactersInDocument=1MB
        $reader=$null;$textReader=New-Object IO.StringReader($xml);$result=$null
        try{
            $reader=[Xml.XmlReader]::Create($textReader,$settings)
            while($reader.Read()){
                if($reader.NodeType -eq [Xml.XmlNodeType]::Element -and $reader.LocalName -eq 'requestedExecutionLevel'){
                    if($result){throw 'Multiple requested execution levels'}
                    $value=$reader.GetAttribute('level');$level=@('asInvoker','highestAvailable','requireAdministrator') | Where-Object {$_ -ieq $value} | Select-Object -First 1
                    if(-not $level){throw 'Unknown requested execution level'}
                    $ui=$reader.GetAttribute('uiAccess')
                    if($ui -and $ui -notin @('true','false','1','0')){throw 'Invalid manifest uiAccess'}
                    $result=[ordered]@{level=$level;uiAccess=($ui -in @('true','1'));source='manifest';reason='Requested execution level from PE manifest'}
                }
            }
        }finally{if($reader){$reader.Dispose()};$textReader.Dispose()}
        if($result){return $result}
        return [ordered]@{level='none';uiAccess=$false;source='manifest';reason='Manifest has no requestedExecutionLevel; installer-detection heuristics can still elevate.'}
    }catch{return [ordered]@{level='unknown';uiAccess=$false;source='unreadable';reason=$_.Exception.Message}}
    finally{if($stream){$stream.Dispose()}}
}

function Invoke-FactoryStaticMsiCom($Object,[string]$Name,[object[]]$Arguments=@()){
    $Object.GetType().InvokeMember($Name,'InvokeMethod',$null,$Object,$Arguments)
}
function Release-FactoryStaticMsiCom($Object){
    if($Object -and [Runtime.InteropServices.Marshal]::IsComObject($Object)){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($Object)}
}
function Close-FactoryStaticMsiDatabase($Session){
    if($Session){Release-FactoryStaticMsiCom $Session.database;Release-FactoryStaticMsiCom $Session.installer}
}
function Open-FactoryStaticMsiDatabase([string]$Path,[string[]]$Transforms=@()){
    $session=@{installer=$null;database=$null}
    try{
        if($Transforms.Count -gt 64){throw 'MSI transform count limit exceeded'}
        $session.installer=New-Object -ComObject WindowsInstaller.Installer
        $session.database=Invoke-FactoryStaticMsiCom $session.installer 'OpenDatabase' @([string]$Path,0)
        $transformBytes=0L
        foreach($transform in $Transforms){
            $file=Get-Item -LiteralPath $transform -ErrorAction Stop
            $transformBytes+=$file.Length
            if($file.PSIsContainer -or $transformBytes -gt 128MB){throw 'MSI transform size limit exceeded'}
            [void](Invoke-FactoryStaticMsiCom $session.database 'ApplyTransform' @([string]$transform,0))
        }
        $session
    }catch{Close-FactoryStaticMsiDatabase $session;throw}
}
# Stream rows instead of keeping vendor tables in memory. Every view and record is released,
# including the extra record that establishes truncation. String reads share a byte budget.
function Read-FactoryStaticMsiRows($Database,[string]$Sql,[int]$FieldCount,$State,[scriptblock]$Visit){
    $view=$null;$record=$null
    try{
        $view=Invoke-FactoryStaticMsiCom $Database 'OpenView' @($Sql)
        [void](Invoke-FactoryStaticMsiCom $view 'Execute')
        while($record=Invoke-FactoryStaticMsiCom $view 'Fetch'){
            try{
                if($State.rows -ge $State.limit){$State.truncated=$true;break}
                $State.rows++;$row=New-Object string[] $FieldCount
                for($i=1;$i -le $FieldCount;$i++){
                    $row[$i-1]=[string]$record.StringData($i)
                    $State.bytes+=[long]$row[$i-1].Length*2
                    if($row[$i-1].Length -gt 1MB -or $State.bytes -gt 64MB){$State.truncated=$true;break}
                }
                if($State.truncated){break}
                [void](& $Visit $row)
            }finally{Release-FactoryStaticMsiCom $record;$record=$null}
        }
    }finally{
        Release-FactoryStaticMsiCom $record
        if($view){try{[void](Invoke-FactoryStaticMsiCom $view 'Close')}finally{Release-FactoryStaticMsiCom $view}}
    }
}
function Get-FactoryStaticMsiTables($Database){
    $tables=@{};$state=@{rows=0;limit=4096;bytes=0L;truncated=$false}
    Read-FactoryStaticMsiRows $Database 'SELECT `Name` FROM `_Tables`' 1 $state {param($row) $tables[$row[0]]=$true}
    if($state.truncated){throw 'MSI table count limit exceeded'}
    $tables
}
function Get-FactoryMsiPerUserEligibility([string]$Path,[string[]]$Transforms=@()){
    $session=$null;$checked=@();$blockers=@()
    try{
        $session=Open-FactoryStaticMsiDatabase ([string]$Path) $Transforms
        $tables=Get-FactoryStaticMsiTables $session.database
        $state=@{rows=0;limit=200000;bytes=0L;truncated=$false}
        # https://learn.microsoft.com/windows/win32/msi/ice-105
        $systemFolders=@('AdminToolsFolder','CommonAppDataFolder','FontsFolder','System16Folder','System64Folder','SystemFolder','TempFolder','WindowsFolder','WindowsVolume')
        $rules=@(
            @{rule='elevated-custom-action';table='CustomAction';sql='SELECT `Action`, `Type` FROM `CustomAction`';columns=2;test={param($row) ([int]$row[1] -band 0x800) -ne 0}},
            @{rule='system-folder';table='Directory';sql='SELECT `Directory`, `Directory_Parent` FROM `Directory`';columns=2;test={param($row) $row[0] -cin $systemFolders -or $row[1] -cin $systemFolders}},
            @{rule='gac-assembly';table='MsiAssembly';sql='SELECT `Component_`, `File_Application` FROM `MsiAssembly`';columns=2;test={param($row) [string]::IsNullOrEmpty($row[1])}},
            @{rule='odbc-data-source';table='ODBCDataSource';sql='SELECT `DataSource` FROM `ODBCDataSource`';columns=1;test={param($row) $true}},
            @{rule='service';table='ServiceInstall';sql='SELECT `ServiceInstall` FROM `ServiceInstall`';columns=1;test={param($row) $true}},
            @{rule='hklm-registry';table='Registry';sql='SELECT `Registry`, `Root` FROM `Registry`';columns=2;test={param($row) $row[1] -ceq '2'}}
        )
        foreach($rule in $rules){
            $found=@{rule=$rule.rule;count=0;sample=@()}
            if($tables.ContainsKey($rule.table)){
                Read-FactoryStaticMsiRows $session.database $rule.sql $rule.columns $state {
                    param($row)
                    if(& $rule.test $row){
                        $found.count++
                        if($found.sample.Count -lt 3){$found.sample+=([string]$row[0]).Substring(0,[Math]::Min(200,$row[0].Length))}
                    }
                }
            }
            if($state.truncated){throw 'MSI structural scan limit exceeded'}
            $checked+=$rule.rule
            if($found.count){$blockers+=$found}
        }
        [ordered]@{eligible=$(if($blockers.Count){'blocked'}else{'plausible'});blockers=@($blockers);rulesChecked=@($checked)}
    }catch{[ordered]@{eligible='unknown';blockers=@();rulesChecked=@($checked)}}
    finally{Close-FactoryStaticMsiDatabase $session}
}

# Paths are relative to the package Files directory, never the MSI's directory or the
# workstation's current directory. Reject reparse points as well as lexical traversal.
function Resolve-FactoryMsiTransformPaths([string]$Files,[string[]]$Transforms,[string]$Arguments){
    try{
        $root=[IO.Path]::GetFullPath($Files).TrimEnd('\');$names=New-Object Collections.ArrayList
        if($Arguments.Length -gt 65536){throw 'Static MSI argument length limit exceeded'}
        foreach($name in $Transforms){if($name){[void]$names.Add([string]$name)};if($names.Count -gt 64){throw 'Transform count limit exceeded'}}
        $assignments=Get-FactoryMsiAssignments $Arguments $true
        if($assignments.ContainsKey('TRANSFORMS') -and $assignments['TRANSFORMS']){
            foreach($name in ([string]$assignments['TRANSFORMS']).Split(';')){if($name){[void]$names.Add($name)};if($names.Count -gt 64){throw 'Transform count limit exceeded'}}
        }
        $paths=@();$relativeNames=@()
        foreach($name in $names){
            if($name.Length -gt 32767){throw 'Transform path length limit exceeded'}
            $path=if([IO.Path]::IsPathRooted($name)){[IO.Path]::GetFullPath($name)}else{[IO.Path]::GetFullPath((Join-Path $root $name))}
            if($path.Substring(2) -match ':'){throw 'Transform alternate data streams are not accepted'}
            if(-not $path.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $path -PathType Leaf)){throw 'Transform is missing or outside package Files'}
            $ancestor=$path
            for($depth=0;$depth -lt 256;$depth++){
                if((Get-Item -LiteralPath $ancestor -Force -ErrorAction Stop).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Transform path contains a reparse point'}
                if($ancestor -eq $root){break}
                $ancestor=[IO.Path]::GetDirectoryName($ancestor)
            }
            if($ancestor -ne $root){throw 'Transform path depth limit exceeded'}
            $paths+=,[string]$path;$relativeNames+=,[string]$path.Substring($root.Length+1)
        }
        [ordered]@{status='accepted';paths=@($paths);names=@($relativeNames);reason=''}
    }catch{[ordered]@{status='unresolved';paths=@();names=@();reason=$_.Exception.Message}}
}
function Get-FactoryMsiEffectiveScopeProperties([string]$Path,[string[]]$Transforms){
    $session=$null
    try{
        $session=Open-FactoryStaticMsiDatabase ([string]$Path) $Transforms
        $tables=Get-FactoryStaticMsiTables $session.database
        $properties=@{ALLUSERS=$null;MSIINSTALLPERUSER=$null};$state=@{rows=0;limit=200000;bytes=0L;truncated=$false}
        if($tables.ContainsKey('Property')){
            Read-FactoryStaticMsiRows $session.database 'SELECT `Property`, `Value` FROM `Property`' 2 $state {
                param($row) if($row[0] -cin @('ALLUSERS','MSIINSTALLPERUSER')){$properties[$row[0]]=$row[1]}
            }
        }
        if($state.truncated){throw 'Effective MSI property scan limit exceeded'}
        [ordered]@{status='applied';properties=$properties;reason=''}
    }catch{[ordered]@{status='unresolved';properties=@{};reason='MSI transforms could not be inspected or applied in memory'}}
    finally{Close-FactoryStaticMsiDatabase $session}
}
function Get-FactoryStaticMsiColumns($Database,[string]$Table){
    $view=$null;$names=$null;$types=$null;$columns=New-Object Collections.ArrayList
    try{
        $view=Invoke-FactoryStaticMsiCom $Database 'OpenView' @('SELECT * FROM `'+$Table+'`')
        $names=$view.GetType().InvokeMember('ColumnInfo','GetProperty',$null,$view,@(0))
        $types=$view.GetType().InvokeMember('ColumnInfo','GetProperty',$null,$view,@(1))
        $count=[int]$names.GetType().InvokeMember('FieldCount','GetProperty',$null,$names,$null)
        if($count -gt 256){throw 'MSI column count limit exceeded'}
        for($i=1;$i -le $count;$i++){
            $name=[string]$names.StringData($i);$type=[string]$types.StringData($i)
            if($type -match '^[slg]'){
                if($name -cnotmatch '^[A-Za-z_][A-Za-z0-9_.]{0,71}$'){throw 'MSI column name cannot be inspected safely'}
                [void]$columns.Add(@{name=$name;condition=($name -match 'Condition$')})
            }
        }
        return ,$columns
    }finally{
        Release-FactoryStaticMsiCom $names;Release-FactoryStaticMsiCom $types
        if($view){try{[void](Invoke-FactoryStaticMsiCom $view 'Close')}finally{Release-FactoryStaticMsiCom $view}}
    }
}
function Get-FactoryMsiPropertyUsage([string]$Path,$Assignments,[string[]]$Transforms=@(),[ValidateRange(1,200000)][int]$MaxRows=200000,[bool]$TransformsResolved=$true){
    # Reviewed configurable public properties, not a prefix match and not read-only engine
    # status properties. https://learn.microsoft.com/windows/win32/msi/property-reference
    $engine=@('ADDLOCAL','ADDSOURCE','ADDDEFAULT','ADVERTISE','ALLUSERS','INSTALLLEVEL','MSIINSTALLPERUSER','REBOOT','REBOOTPROMPT','REINSTALL','REINSTALLMODE','REMOVE','TARGETDIR','TRANSFORMS','PATCH','MSINODISABLEMEDIA','MSIRESTARTMANAGERCONTROL','MSIDISABLERMRESTART','MSIFASTINSTALL','MSIRMSHUTDOWN','ACTION','ARPAUTHORIZEDCDFPREFIX','ARPCOMMENTS','ARPCONTACT','ARPINSTALLLOCATION','ARPNOMODIFY','ARPNOREMOVE','ARPNOREPAIR','ARPPRODUCTICON','ARPREADME','ARPSIZE','ARPSYSTEMCOMPONENT','ARPURLINFOABOUT','ARPURLUPDATEINFO','DISABLEADVTSHORTCUTS','DISABLEMEDIA','DISABLEROLLBACK','LIMITUI','ROOTDRIVE','SHORTFILENAMES','TRANSFORMSATSOURCE','TRANSFORMSSECURE','MSIARPSETTINGSIDENTIFIER','MSIDISABLEEEUI','MSIENFORCEUPGRADECOMPONENTRULES','MSIUNINSTALLSUPERSEDEDCOMPONENTS','PRIMARYFOLDER','PROMPTROLLBACKCOST','MSIUSEREALADMINDETECTION','COMPADDDEFAULT','COMPADDLOCAL','COMPADDSOURCE','FILEADDDEFAULT','FILEADDLOCAL','FILEADDSOURCE','MSIDISABLELUAPATCHING','MSIPATCHREMOVE','MSICHECKCRCS','NOCOMPANYNAME','NOUSERNAME','COMPANYNAME','USERNAME','PIDKEY')
    $usage=New-Object Collections.Hashtable([StringComparer]::Ordinal);$session=$null
    $pending=New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    $state=@{rows=0;limit=$MaxRows;bytes=0L;truncated=$false};$readable=$false
    try{
        if($Assignments.Count -gt 1024){throw 'MSI assignment count limit exceeded'}
        foreach($name in ($Assignments.Keys | Sort-Object)){
            $private=$name -cmatch '[a-z]'
            $kind=if($private){'private'}elseif($name -cin $engine){'engine'}else{'unknown'}
            $usage[$name]=@{name=$name;kind=$kind;private=$private;evidence=@($(if($kind -eq 'engine'){'Windows Installer documented configurable public property'}elseif($private){'Property name contains a lowercase letter'}))}
            if($kind -eq 'unknown'){[void]$pending.Add($name)}
        }
        if(-not $usage.Count){return [ordered]@{properties=@();scanTruncated=$false;readable=$false}}
        if(-not $TransformsResolved){throw 'MSI transforms are unresolved'}
        $session=Open-FactoryStaticMsiDatabase ([string]$Path) $Transforms
        $tables=Get-FactoryStaticMsiTables $session.database;$conditions=@{}
        # Known classifications are terminal. Validate the database/transforms first,
        # then traverse vendor tables only while an assignment still needs classification.
        foreach($definition in @(@{table='Property';column='Property'},@{table='Directory';column='Directory'})){
            if(-not $pending.Count -or $state.truncated){break}
            if($tables.ContainsKey($definition.table)){
                Read-FactoryStaticMsiRows $session.database ('SELECT `'+$definition.column+'` FROM `'+$definition.table+'`') 1 $state {
                    param($row)
                    if($pending.Contains($row[0])){$usage[$row[0]].kind='defined';$usage[$row[0]].evidence=@($definition.table+'.'+$definition.column);[void]$pending.Remove($row[0])}
                }
            }
        }
        if($pending.Count -and $tables.ContainsKey('_Validation') -and -not $state.truncated){
            Read-FactoryStaticMsiRows $session.database 'SELECT `Table`, `Column`, `Category` FROM `_Validation`' 3 $state {
                param($row) if($row[2] -ceq 'Condition'){$conditions[$row[0]+'.'+$row[1]]=$true}
            }
        }
        foreach($table in ($tables.Keys | Sort-Object)){
            if($state.truncated -or -not $pending.Count){break}
            if($table -cnotmatch '^[A-Za-z_][A-Za-z0-9_.]{0,71}$'){$state.truncated=$true;break}
            $columns=Get-FactoryStaticMsiColumns $session.database $table
            if(-not $columns.Count){continue}
            $sql='SELECT '+(@($columns | ForEach-Object {'`'+$_.name+'`'}) -join ', ')+' FROM `'+$table+'`'
            Read-FactoryStaticMsiRows $session.database $sql $columns.Count $state {
                param($row)
                for($i=0;$i -lt $columns.Count;$i++){
                    $condition=$columns[$i].condition -or $conditions.ContainsKey($table+'.'+$columns[$i].name)
                    # A linear token scan avoids a separate regex pass for every assignment.
                    $pattern=if($condition){'\[([A-Za-z_][A-Za-z0-9_.]*)\]|"(?:""|[^"])*"|(?<![A-Za-z0-9_.$?!&])([A-Za-z_][A-Za-z0-9_.]*)(?![A-Za-z0-9_.])'}else{'\[([A-Za-z_][A-Za-z0-9_.]*)\]'}
                    $matchCount=0
                    foreach($match in [regex]::Matches($row[$i],$pattern)){
                        if(++$matchCount -gt 4096){$state.truncated=$true;break}
                        $name=if($match.Groups[1].Success){$match.Groups[1].Value}else{$match.Groups[2].Value}
                        if($pending.Contains($name)){$usage[$name].kind='referenced';$usage[$name].evidence=@($table+'.'+$columns[$i].name);[void]$pending.Remove($name)}
                    }
                }
            }
        }
        $readable=$true
        foreach($item in $usage.Values){if($item.kind -eq 'unknown'){$item.kind='unrecognized';$item.evidence=@($(if($state.truncated){'Not found in the inspected portion of the MSI tables'}else{'Not found in MSI tables; a custom action may still read it'}))}}
    }catch{
        # A failed or transformed database is never presented as a complete negative scan.
        $state.truncated=$true
    }finally{Close-FactoryStaticMsiDatabase $session}
    [ordered]@{properties=@($usage.Keys | Sort-Object | ForEach-Object {$usage[$_]});scanTruncated=[bool]$state.truncated;readable=$readable}
}
