param([Parameter(Mandatory=$true)][string]$OutputRoot,[long]$FreeBytes=64GB)
# Replace only the fixture output drive's capacity, keeping New-FactoryBuild's real reserve check.
$fixtureCapacityDrive=[IO.Path]::GetPathRoot([IO.Path]::GetFullPath($OutputRoot)).TrimEnd('\').TrimEnd(':')
$fixtureCapacityFreeBytes=$FreeBytes
function Get-PSDrive {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$Name)
    if($Name -eq $fixtureCapacityDrive){[pscustomobject]@{Name=$Name;Free=$fixtureCapacityFreeBytes}}
    else{Microsoft.PowerShell.Management\Get-PSDrive @PSBoundParameters}
}
