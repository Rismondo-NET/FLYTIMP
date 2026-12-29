#requires -Version 5.1
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$OperationId,[ValidateSet('recover')][string]$Mode)
$ErrorActionPreference='Stop'
if($OperationId -notmatch '^[a-f0-9-]{36}$'){throw 'Invalid operation.'}
$rootPath=[IO.Path]::GetFullPath($Root).TrimEnd('\')
# Recovery cannot release its barrier while the installation task is still active.
$names=@('FLYTIMP-PlatformRecovery','FLYTIMP-PlatformUpdate')
$running=$false
foreach($name in $names){
    $task=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if(-not $task){continue}
    if(@($task.Actions | Where-Object {[IO.Path]::GetFullPath($_.WorkingDirectory).TrimEnd('\') -eq $rootPath}).Count -ne 1){throw 'Maintenance task belongs to another installation.'}
    if($task.State -in @('Running','Queued')){$running=$true}
}
@{running=$running}|ConvertTo-Json -Compress
