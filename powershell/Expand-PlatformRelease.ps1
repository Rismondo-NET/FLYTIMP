param([Parameter(Mandatory=$true)][string]$Archive,[Parameter(Mandatory=$true)][string]$Destination)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$root=[IO.Path]::GetFullPath($Destination).TrimEnd('\')+'\'
if(Test-Path -LiteralPath $Destination){throw 'Release staging directory already exists'}
$zip=[IO.Compression.ZipFile]::OpenRead($Archive)
try{
    $seen=@{};$total=0L
    if($zip.Entries.Count -gt 20000){throw 'Too many release archive entries'}
    foreach($entry in $zip.Entries){
        $name=$entry.FullName.TrimEnd('/')
        if(-not $name -or $name.Length -ge 240 -or $name -match '[\\:\x00-\x1f<>"|?*]' -or $name.StartsWith('/')){throw 'Unsafe release archive path'}
        foreach($part in $name.Split('/')){if(-not $part -or $part -in @('.','..') -or $part -match '[. ]$' -or $part -match '^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)'){throw 'Unsafe release archive component'}}
        if($seen.ContainsKey($name)){throw 'Duplicate release archive path'};$seen[$name]=$true
        if((($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000){throw 'Release symlinks are prohibited'}
        $target=[IO.Path]::GetFullPath((Join-Path $Destination $name))
        if(-not $target.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)){throw 'Release path escaped staging'}
        $total+=$entry.Length;if($total -gt 2GB -or $entry.Length -gt 256MB){throw 'Release archive exceeds extraction limits'}
        if($name -notmatch '^(server(?:/|$)|public(?:/|$)|powershell(?:/|$)|catalog(?:/|$)|docs(?:/|$)|test(?:/|$)|tools(?:/|$)|node_modules(?:/|$)|package\.json$|package-lock\.json$|README\.md$|CONTRIBUTING\.md$|SECURITY\.md$|\.gitignore$|release-manifest\.json$)'){throw 'Unexpected release archive content'}
    }
}finally{$zip.Dispose()}
[IO.Compression.ZipFile]::ExtractToDirectory($Archive,$Destination)
