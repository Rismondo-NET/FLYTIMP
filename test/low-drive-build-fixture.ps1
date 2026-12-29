param([Parameter(Mandatory=$true)][string]$PayloadPath)
$ErrorActionPreference='Stop'
# Simulate a physical volume that cannot satisfy the real packaging reserve.
function Get-PSDrive {param([string]$Name) [pscustomobject]@{Name=$Name;Free=1}}
. (Join-Path $PSScriptRoot 'custom-sources-build-fixture.ps1') -PayloadPath $PayloadPath
