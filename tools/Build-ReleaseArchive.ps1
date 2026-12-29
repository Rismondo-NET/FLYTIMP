#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Stage,
    [Parameter(Mandatory=$true)][string]$Version,
    [Parameter(Mandatory=$true)][string]$Commit,
    [Parameter(Mandatory=$true)][string]$Output
)
$ErrorActionPreference='Stop'
if($Version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$'){throw 'Supply a stable X.Y.Z version'}
if($Commit -notmatch '^([a-f0-9]{40}|[a-f0-9]{64})$'){throw 'Supply the full source commit'}
$Stage=[IO.Path]::GetFullPath($Stage)
$Output=[IO.Path]::GetFullPath($Output)
if(Test-Path -LiteralPath $Output){throw 'Choose a new archive output directory'}
$stageBoundary=$Stage.TrimEnd('\','/')+[IO.Path]::DirectorySeparatorChar
if($Output.StartsWith($stageBoundary,[StringComparison]::OrdinalIgnoreCase)){throw 'Archive output must be outside the stage'}
& node (Join-Path $PSScriptRoot 'release-build.mjs') stage $Stage $Version $Commit
if($LASTEXITCODE -ne 0){throw 'Offline stage verification failed'}
New-Item -ItemType Directory -Path $Output | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
function Get-ReleaseHash([string]$Path){
    $stream=[IO.File]::OpenRead($Path)
    $algorithm=[Security.Cryptography.SHA256]::Create()
    try{return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-','').ToLowerInvariant()}
    finally{$algorithm.Dispose();$stream.Dispose()}
}
$archive=Join-Path $Output ("FLYTIMP-$Version.zip")
$extracted=Join-Path $Output '.verified'
try{
    # Include hidden files (especially .gitignore); application files stay at the ZIP root.
    # Explicit manifest names also preserve forward slashes on Windows PowerShell 5.1.
    $manifest=Get-Content -LiteralPath (Join-Path $Stage 'release-manifest.json') -Raw | ConvertFrom-Json
    $zip=[IO.Compression.ZipFile]::Open($archive,[IO.Compression.ZipArchiveMode]::Create)
    try{
        foreach($name in (@('release-manifest.json')+@($manifest.files | ForEach-Object {$_.path}))){
            [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,(Join-Path $Stage $name),$name,[IO.Compression.CompressionLevel]::Optimal)
        }
    }finally{$zip.Dispose()}
    & (Join-Path $PSScriptRoot '../powershell/Expand-PlatformRelease.ps1') -Archive $archive -Destination $extracted
    & node (Join-Path $PSScriptRoot 'release-build.mjs') stage $extracted $Version $Commit
    if($LASTEXITCODE -ne 0){throw 'Offline archive verification failed'}
    $originalManifest=Get-ReleaseHash (Join-Path $Stage 'release-manifest.json')
    $archivedManifest=Get-ReleaseHash (Join-Path $extracted 'release-manifest.json')
    if($originalManifest -ne $archivedManifest){throw 'Archived manifest differs from the verified stage'}
    $checksum=$archive+'.sha256'
    $hash=Get-ReleaseHash $archive
    [IO.File]::WriteAllText($checksum,$hash+'  '+[IO.Path]::GetFileName($archive)+[char]10,[Text.Encoding]::ASCII)
    $bootstrap=Join-Path $Output 'Get-FLYTIMP.ps1'
    $source=Join-Path $PSScriptRoot '../powershell/Get-FLYTIMP.ps1'
    [IO.File]::Copy($source,$bootstrap)
    $bootstrapHash=Get-ReleaseHash $bootstrap
    if($bootstrapHash -ne (Get-ReleaseHash (Join-Path $Stage 'powershell/Get-FLYTIMP.ps1'))){
        throw 'Bootstrap differs from verified release source'
    }
    [IO.File]::WriteAllText($bootstrap+'.sha256',$bootstrapHash+'  Get-FLYTIMP.ps1'+[char]10,[Text.Encoding]::ASCII)
    Write-Output ("Verified archive: "+[IO.Path]::GetFileName($archive)+"; SHA256: "+$hash)
}finally{
    if(Test-Path -LiteralPath $extracted){
        $outputBoundary=$Output.TrimEnd('\','/')+[IO.Path]::DirectorySeparatorChar
        $resolvedExtraction=(Resolve-Path -LiteralPath $extracted).Path
        if(-not $resolvedExtraction.StartsWith($outputBoundary,[StringComparison]::OrdinalIgnoreCase)){throw 'Extraction cleanup escaped archive output'}
        Remove-Item -LiteralPath $resolvedExtraction -Recurse -Force
    }
}
