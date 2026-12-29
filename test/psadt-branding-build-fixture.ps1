param([Parameter(Mandatory=$true)][string]$PayloadPath)
. (Join-Path $PSScriptRoot 'custom-sources-build-fixture.ps1') -PayloadPath $PayloadPath
[Console]::Out.WriteLine('BRANDING_CONFIG:'+($config|ConvertTo-Json -Depth 10 -Compress))
