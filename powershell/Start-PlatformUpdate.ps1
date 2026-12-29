param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$RequestFile,[ValidateSet('install','recover')][string]$Mode='install',[switch]$AfterUpdateTask)
$ErrorActionPreference='Stop'
$rootPath=[IO.Path]::GetFullPath($Root).TrimEnd('\')
$requestPath=[IO.Path]::GetFullPath($RequestFile)
if(-not $requestPath.StartsWith($rootPath+'\data\private\platform-updates\',[StringComparison]::OrdinalIgnoreCase) -or (Split-Path $requestPath -Leaf) -ne 'request.json'){throw 'Update request is outside the protected update directory'}
$runner=Join-Path (Split-Path $requestPath -Parent) 'runner\powershell'
$identity=if($Mode -eq 'recover'){Join-Path $runner 'Platform-Identity.ps1'}else{Join-Path $PSScriptRoot 'Platform-Identity.ps1'}
. $identity
$service=Get-ScheduledTask -TaskName (Get-FlytimpTaskName -Root $Root)
if($service.Principal.UserId -notin @('SYSTEM','S-1-5-18')){throw 'In-console updates currently require the installed SYSTEM task'}
$node=$service.Actions[0].Execute
if($Mode -ne 'recover' -and ((Split-Path $node -Leaf) -ne 'node.exe' -or -not(Test-Path -LiteralPath $node))){throw 'Installed Node runtime is unavailable'}
$taskName=if($Mode -eq 'recover'){'FLYTIMP-PlatformRecovery'}else{'FLYTIMP-PlatformUpdate'}
$otherName=if($Mode -eq 'recover'){'FLYTIMP-PlatformUpdate'}else{'FLYTIMP-PlatformRecovery'}
$other=Get-ScheduledTask -TaskName $otherName -ErrorAction SilentlyContinue
if($other -and $other.State -in @('Running','Queued')){
    $ownFailedUpdate=$AfterUpdateTask -and $Mode -eq 'recover' -and @($other.Actions | Where-Object {$_.Arguments -eq ('"'+(Join-Path $Root 'tools\platform-update-worker.mjs')+'" install "'+$requestPath+'"') -and $_.WorkingDirectory -eq $Root}).Count -eq 1
    if(-not $ownFailedUpdate){throw 'Another platform maintenance task is still running.'}
}
$existing=Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if($existing -and @($existing.Actions | Where-Object {$_.WorkingDirectory -and [IO.Path]::GetFullPath($_.WorkingDirectory).TrimEnd('\') -eq $rootPath}).Count -ne @($existing.Actions).Count){throw 'The platform update task belongs to another installation'}
if($existing -and $existing.State -in @('Running','Queued')){throw 'A platform update task is already running'}
if($Mode -eq 'recover'){
    # A first upgrade from 0.37.1 has preserved recovery/support scripts but no launcher.
    # The running console can supply that missing entry point; automatic recovery never reads mutable code.
    foreach($name in @('Start-PlatformUpdate.ps1','Invoke-ConsoleRecovery.ps1')){
        $preserved=Join-Path $runner $name
        if(-not(Test-Path -LiteralPath $preserved)){Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $preserved}
    }
    $operationId=Split-Path (Split-Path $requestPath -Parent) -Leaf
    if($operationId -notmatch '^[a-f0-9-]{36}$'){throw 'Invalid recovery operation.'}
    $executable=Join-Path $PSHOME 'powershell.exe'
    $arguments='-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+(Join-Path $runner 'Invoke-ConsoleRecovery.ps1')+'" -Root "'+$Root+'" -OperationId '+$operationId
}else{$executable=$node;$arguments='"'+(Join-Path $Root 'tools\platform-update-worker.mjs')+'" '+$Mode+' "'+$requestPath+'"'}
$action=New-ScheduledTaskAction -Execute $executable -Argument $arguments -WorkingDirectory $Root
$principal=New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Description 'FLYTIMP reviewed platform update' -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
