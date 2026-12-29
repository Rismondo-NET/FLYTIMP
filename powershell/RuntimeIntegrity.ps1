function Get-FactoryRuntimeLock {Get-Content -LiteralPath (Join-Path $PSScriptRoot 'runtime-lock.json') -Raw -Encoding UTF8 | ConvertFrom-Json}
function Assert-FactoryModulePackage([string]$ModulePath,[string]$Package,[string]$Sha256){
    if((Get-FileHash -LiteralPath $Package -Algorithm SHA256).Hash -ne $Sha256){throw 'PowerShell Gallery package checksum mismatch.'}
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip=[IO.Compression.ZipFile]::OpenRead($Package);$expected=@{};$boundary=[IO.Path]::GetFullPath($ModulePath).TrimEnd('\')+'\'
    try{foreach($entry in $zip.Entries){
        $name=$entry.FullName.Replace('/','\')
        if($name -match '^(\[Content_Types\]\.xml|_rels\\|package\\)' -or $name -match '^[^\\]+\.nuspec$' -or $name.EndsWith('\')){continue}
        $file=[IO.Path]::GetFullPath((Join-Path $ModulePath $name));if(-not $file.StartsWith($boundary,[StringComparison]::OrdinalIgnoreCase)){throw 'Module package contains an unsafe path.'}
        $expected[$file]=$true;$stream=$entry.Open();$sha=[Security.Cryptography.SHA256]::Create()
        try{$hash=[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','')}finally{$stream.Dispose();$sha.Dispose()}
        if(-not(Test-Path -LiteralPath $file -PathType Leaf) -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $hash){throw ('Saved module differs from its reviewed package: '+$name)}
    }
    foreach($file in Get-ChildItem -LiteralPath $ModulePath -Recurse -Force){if($file.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Saved module contains a reparse point.'};if(-not $file.PSIsContainer -and -not $expected.ContainsKey($file.FullName) -and $file.Name -ne 'PSGetModuleInfo.xml'){throw ('Saved module contains an extra file: '+$file.Name)}}
    }finally{$zip.Dispose()}
}
function Get-FactoryPinnedArchive([string]$Path,[string]$Uri,[string]$Sha256){
    if($Sha256 -notmatch '^[a-fA-F0-9]{64}$' -or $Uri -notmatch '^https://'){throw 'Download requires a reviewed HTTPS URL and SHA256 pin.'}
    $Path=[IO.Path]::GetFullPath($Path)
    if((Test-Path -LiteralPath $Path) -and (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq $Sha256){return}
    $temporary=$Path+'.download-'+[guid]::NewGuid()
    try{
        Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $temporary
        if((Get-FileHash -LiteralPath $temporary -Algorithm SHA256).Hash -ne $Sha256){throw 'Downloaded archive checksum differs from the reviewed runtime lock'}
        if(Test-Path -LiteralPath $Path){[IO.File]::Replace($temporary,$Path,[NullString]::Value)}else{[IO.File]::Move($temporary,$Path)}
    }finally{if(Test-Path -LiteralPath $temporary){Remove-Item -LiteralPath $temporary -Force}}
}
function Test-FactoryEvergreenApps([string]$Path){
    # Usable definitions carry their release version and hash list, and every listed Apps and Manifests file matches it. Evergreen reads no other folder.
    try{
        if(-not(Test-Path -LiteralPath (Join-Path $Path '.evergreen_version') -PathType Leaf)){return $false}
        $entries=@(Import-Csv -LiteralPath (Join-Path $Path 'sha256_hashes.csv'))
        if(-not @($entries | Where-Object {$_.file_path -like 'Manifests/*'}).Count){return $false}
        foreach($entry in $entries){
            if($entry.file_path -notmatch '^(Apps|Manifests)/'){continue}
            if($entry.file_path -match '(^|/)\.\.(/|$)|[\\:]' -or $entry.sha256 -notmatch '^[A-Fa-f0-9]{64}$'){return $false}
            $file=Join-Path $Path $entry.file_path
            if(-not(Test-Path -LiteralPath $file -PathType Leaf) -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $entry.sha256){return $false}
        }
        return $true
    }catch{return $false}
}
function Update-FactoryEvergreenApps([string]$Path){
    # Update-Evergreen deletes the installed definitions before it moves the new ones in, so update a copy and swap in only a verified result.
    $Path=[IO.Path]::GetFullPath($Path).TrimEnd('\');$id=[guid]::NewGuid().ToString('n');$stage=$Path+'-stage-'+$id;$previous=$Path+'-previous-'+$id;$saved=$env:EVERGREEN_APPS_PATH
    try{
        $installed=Test-FactoryEvergreenApps $Path
        New-Item -ItemType Directory -Path $stage | Out-Null
        # Apps and Manifests folders make Update-Evergreen fetch the release hash list and check every extracted file against it.
        if($installed){foreach($name in @('Apps','Manifests','.evergreen_version')){Copy-Item -LiteralPath (Join-Path $Path $name) -Destination $stage -Recurse}}
        else{New-Item -ItemType Directory -Path (Join-Path $stage 'Apps'),(Join-Path $stage 'Manifests') | Out-Null}
        $env:EVERGREEN_APPS_PATH=$stage
        Update-Evergreen -ErrorAction Stop | Out-Null
        if(-not(Test-FactoryEvergreenApps $stage)){throw 'Downloaded Evergreen definitions do not match their release hash list.'}
        if($installed -and (Get-Content -LiteralPath (Join-Path $stage '.evergreen_version') -Raw).Trim() -eq (Get-Content -LiteralPath (Join-Path $Path '.evergreen_version') -Raw).Trim()){return}
        if(Test-Path -LiteralPath $Path){Move-Item -LiteralPath $Path -Destination $previous}
        try{Move-Item -LiteralPath $stage -Destination $Path}catch{if(Test-Path -LiteralPath $previous){Move-Item -LiteralPath $previous -Destination $Path};throw}
    }finally{
        $env:EVERGREEN_APPS_PATH=$saved
        # Cleanup must not hide the update result; Initialize-Runtime removes anything left behind.
        if(Test-Path -LiteralPath $stage){Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue}
        if((Test-Path -LiteralPath $previous) -and (Test-Path -LiteralPath $Path)){Remove-Item -LiteralPath $previous -Recurse -Force -ErrorAction SilentlyContinue}
    }
}
