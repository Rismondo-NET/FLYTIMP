# Resolve an existing installation before choosing the name for a fresh install.
function Get-FlytimpTaskName {
    param([Parameter(Mandatory=$true)][string]$Root)
    $expected=[IO.Path]::GetFullPath($Root).TrimEnd('\')
    $matches=@()
    foreach($name in @('FLYTIMP','PackageFactoryConsole')){
        $task=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        if(-not $task){continue}
        $sameRoot=@($task.Actions | Where-Object { $_.WorkingDirectory -and [IO.Path]::GetFullPath($_.WorkingDirectory).TrimEnd('\') -eq $expected })
        if($sameRoot.Count){$matches+=@($name)}
        elseif($name -eq 'FLYTIMP'){throw 'A FLYTIMP task already belongs to another installation directory.'}
    }
    if($matches.Count -gt 1){throw 'Multiple platform tasks use this installation. Resolve the duplicate before continuing.'}
    if($matches.Count){return $matches[0]}
    return 'FLYTIMP'
}
