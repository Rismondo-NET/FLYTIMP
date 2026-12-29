# Inert synthetic PE images with real version resources. These files are never executed.
function New-FixtureVersionNode($Key,[byte[]]$Value,$Children=@(),[int]$Type=1,[int]$ValueLength=-1){
    $bytes=New-Object 'Collections.Generic.List[byte]'
    $bytes.AddRange([byte[]](0,0));if($ValueLength -lt 0){$ValueLength=$Value.Length/2}
    $bytes.AddRange([BitConverter]::GetBytes([uint16]$ValueLength));$bytes.AddRange([BitConverter]::GetBytes([uint16]$Type))
    $bytes.AddRange([Text.Encoding]::Unicode.GetBytes($Key+[char]0))
    while($bytes.Count % 4){$bytes.Add(0)}
    $bytes.AddRange($Value)
    foreach($child in $Children){while($bytes.Count % 4){$bytes.Add(0)};$bytes.AddRange([byte[]]$child)}
    $result=$bytes.ToArray();[BitConverter]::GetBytes([uint16]$result.Length).CopyTo($result,0)
    return ,$result
}
function New-FixturePE([string]$Path,[string]$Product,[string]$Company='Fixture Publisher',[string]$Architecture='neutral',[uint32]$Flags=1,[string]$Version='2.0.0.0'){
    $parts=@($Version.Split('.') | ForEach-Object {[uint32]$_});while($parts.Count -lt 4){$parts+=0}
    $fixed=New-Object 'Collections.Generic.List[byte]'
    foreach($value in @([uint32]4277077181,0x10000,($parts[0]*65536+$parts[1]),($parts[2]*65536+$parts[3]),($parts[0]*65536+$parts[1]),($parts[2]*65536+$parts[3]),0x3F,0,0x40004,1,0,0,0)){$fixed.AddRange([BitConverter]::GetBytes([uint32]$value))}
    $strings=@(foreach($pair in @(@('ProductName',$Product),@('CompanyName',$Company),@('FileVersion',$Version),@('ProductVersion',$Version))){New-FixtureVersionNode $pair[0] ([Text.Encoding]::Unicode.GetBytes($pair[1]+[char]0))})
    $table=New-FixtureVersionNode '040904B0' @() $strings
    $stringInfo=New-FixtureVersionNode 'StringFileInfo' @() @(,$table)
    $translation=New-FixtureVersionNode 'Translation' ([byte[]](9,4,176,4)) @() 0 4
    $varInfo=New-FixtureVersionNode 'VarFileInfo' @() @(,$translation)
    $versionInfo=New-FixtureVersionNode 'VS_VERSION_INFO' $fixed.ToArray() @($stringInfo,$varInfo) 0 52
    $resourceSize=[int]([Math]::Ceiling((96+$versionInfo.Length)/512.0)*512)
    $bytes=New-Object byte[] (1024+$resourceSize)
    function U16($Offset,$Value){[BitConverter]::GetBytes([uint16]$Value).CopyTo($bytes,$Offset)}
    function U32($Offset,$Value){[BitConverter]::GetBytes([uint32]$Value).CopyTo($bytes,$Offset)}
    $machine=switch($Architecture){'x86'{0x14C};'x64'{0x8664};'arm64'{0xAA64};'arm64ec'{0xA641};'arm64x'{0xA64E};default{0x14C}}
    $plus=$Architecture -in @('x64','arm64','arm64ec','arm64x');$optionalSize=if($plus){240}else{224};$optional=152
    U16 0 0x5A4D;U32 60 128;U32 128 0x4550;U16 132 $machine;U16 134 2;U16 148 $optionalSize;U16 150 0x102
    U16 $optional $(if($plus){0x20B}else{0x10B});U32 ($optional+32) 4096;U32 ($optional+36) 512
    U32 ($optional+56) 12288;U32 ($optional+60) 512;U16 ($optional+68) 3
    $directories=$optional+$(if($plus){112}else{96});U32 ($directories-4) 16
    U32 ($directories+16) 8192;U32 ($directories+20) (96+$versionInfo.Length)
    if($Architecture -eq 'neutral'){U32 ($directories+112) 4096;U32 ($directories+116) 72;U32 512 72;U16 516 2;U16 518 5;U32 528 $Flags}
    $section=$optional+$optionalSize
    [Text.Encoding]::ASCII.GetBytes('.text').CopyTo($bytes,$section);U32 ($section+8) 512;U32 ($section+12) 4096;U32 ($section+16) 512;U32 ($section+20) 512
    $section+=40
    [Text.Encoding]::ASCII.GetBytes('.rsrc').CopyTo($bytes,$section);U32 ($section+8) $resourceSize;U32 ($section+12) 8192;U32 ($section+16) $resourceSize;U32 ($section+20) 1024
    U16 1038 1;U32 1040 16;U32 1044 2147483672
    U16 1062 1;U32 1064 1;U32 1068 2147483696
    U16 1086 1;U32 1088 1033;U32 1092 72
    U32 1096 (8192+96);U32 1100 $versionInfo.Length;U32 1104 1200
    $versionInfo.CopyTo($bytes,1120)
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path));[IO.File]::WriteAllBytes($Path,$bytes)
    $Path
}
