param([Parameter(Mandatory=$true)][string]$Path)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Platform-UpdateSupport.ps1')
Protect-FlytimpDirectory $Path
Assert-FlytimpStageAcl $Path
