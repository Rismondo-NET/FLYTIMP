#requires -Version 5.1
#requires -RunAsAdministrator
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root)
$ErrorActionPreference='Stop'
$Root=[IO.Path]::GetFullPath($Root).TrimEnd('\')
$manifest=Get-Content -LiteralPath (Join-Path $Root 'release-manifest.json') -Raw | ConvertFrom-Json
if($manifest.version -notmatch '^0\.31\.[0-4]$'){throw 'This repair is only for installed FLYTIMP 0.31.0 through 0.31.4.'}
foreach($stateFile in @(Get-ChildItem -LiteralPath (Join-Path $Root 'data\private\platform-updates') -Filter state.json -Recurse -File -ErrorAction SilentlyContinue)){
    $state=Get-Content -LiteralPath $stateFile.FullName -Raw | ConvertFrom-Json
    if($state.phase -in @('preparing','installing')){throw 'An update is running or uncertain. Inspect its state before repairing; do not remove its evidence.'}
}
foreach($scope in @('MachinePolicy','UserPolicy')){
    $policy=Get-ExecutionPolicy -Scope $scope
    if($policy -in @('AllSigned','Restricted')){throw "Group Policy $scope enforces $policy. Obtain signed scripts or an approved policy change from your administrator; this repair cannot override Group Policy."}
}
$before="'-NoProfile','-NonInteractive','-File'"
$after="'-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File'"
$encoding=New-Object Text.UTF8Encoding($false)
$changes=@()
foreach($relative in @('server/platform-updates.js','tools/platform-update-worker.mjs')){
    $path=Join-Path $Root $relative
    $source=[IO.File]::ReadAllText($path)
    $already=$source.Contains($after)
    $original=if($already){$source.Replace($after,$before)}else{$source}
    if(([regex]::Matches($original,[regex]::Escape($before))).Count -ne 1){throw "Unexpected updater launch command in $relative. No files changed."}
    $entry=@($manifest.files | Where-Object { $_.path -eq $relative })
    $sha=[Security.Cryptography.SHA256]::Create()
    try{$hash=([BitConverter]::ToString($sha.ComputeHash($encoding.GetBytes($original)))).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()}
    if($entry.Count -ne 1 -or $hash -ne $entry[0].sha256){throw "Installed $relative differs from its release manifest. No files changed."}
    if(-not $already){$changes+=@{Path=$path;Relative=$relative;Source=$source;Patched=$source.Replace($before,$after)}}
}
if(-not $changes.Count){Write-Output 'The updater launch commands are already repaired. Restart the server when platform work is idle, then check GitHub and prepare a new update.';return}
$backup=Join-Path $Root ('data\private\updater-policy-repair-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $backup | Out-Null
# Back up both originals before replacing either file. The release manifest stays immutable.
foreach($change in $changes){$saved=Join-Path $backup $change.Relative;New-Item -ItemType Directory -Path (Split-Path -Parent $saved) -Force | Out-Null;Copy-Item -LiteralPath $change.Path -Destination $saved}
try{
    foreach($change in $changes){[IO.File]::WriteAllText($change.Path,$change.Patched,$encoding)}
}catch{
    foreach($change in $changes){Copy-Item -LiteralPath (Join-Path $backup $change.Relative) -Destination $change.Path -Force}
    throw
}
Write-Output "Updater launch commands repaired. Original files: $backup"
Write-Output 'When platform work is idle, restart the server to reload the updater. Then Check GitHub and Download & verify again. Keep the failed operation evidence; a new preparation creates a new operation.'
Write-Output 'No permanent execution policy, token, application data or release manifest was changed.'
