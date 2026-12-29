# Build-time only. The Node reuse calculator uses the same selector module.
$FactoryBuildSelections=$null
function Invoke-FactoryBuildCatalogue([string]$File,$Entries,$Context){
    $node=$env:FACTORY_NODE_EXECUTABLE
    if(-not $node -or -not [IO.Path]::IsPathRooted($node) -or -not [IO.File]::Exists($node)){throw 'FACTORY_NODE_EXECUTABLE must point to an existing Node executable by absolute path.'}
    $json=ConvertTo-Json -InputObject @{file=$File;entries=$Entries;context=$Context} -Depth 30 -Compress
    # ASCII transport works under Windows PowerShell even with a legacy console code page.
    $base64=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
    $response=$base64 | & $node (Join-Path $PSScriptRoot 'BuildCatalogue.mjs')
    if($LASTEXITCODE -ne 0 -or -not $response){throw "Could not select build inputs from $File"}
    $decoded=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($response))
    (ConvertFrom-Json -InputObject $decoded)
}
