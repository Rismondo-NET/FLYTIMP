#requires -Version 5.1
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$OperationId)
$ErrorActionPreference='Stop'
if($OperationId -notmatch '^[a-f0-9-]{36}$'){throw 'Invalid recovery operation.'}
$Root=[IO.Path]::GetFullPath($Root).TrimEnd('\')
$directory=Join-Path $Root ('data\private\platform-updates\'+$OperationId)
if([IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\') -ne (Join-Path $directory 'runner\powershell')){throw 'Recovery must run from its preserved operation runner.'}
$statePath=Join-Path $directory 'state.json'
$requestPath=Join-Path $directory 'request.json'
function Write-RecoveryJson($Path,$Value){
    $temporary=$Path+'.new'
    [IO.File]::WriteAllText($temporary,($Value|ConvertTo-Json -Depth 30),(New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $temporary -Destination $Path -Force
}
function Protect-RecoveryText($Value){
    $text=[string]$Value
    if($env:FLYTIMP_GITHUB_TOKEN){$text=$text.Replace($env:FLYTIMP_GITHUB_TOKEN,'[redacted]')}
    $text=$text -replace '(github_pat_|gh[pousr]_)[A-Za-z0-9_]+','[redacted]'
    $text=$text -replace '(?i)((?:authorization|token|password|passphrase|clientSecret)\s*["'']?\s*[:=]\s*["'']?)(?:Bearer\s+)?[^\s"'',;]+','$1[redacted]'
    $text=$text -replace '(?i)Bearer\s+[A-Za-z0-9_.-]+','Bearer [redacted]'
    $text=$text.Replace($Root,'[installation]') -replace '\x1b\[[0-9;]*m','' -replace '[\x00-\x08\x0b-\x1f\x7f]',''
    if($text.Length -gt 6000){$text=$text.Substring($text.Length-6000)}
    return $text
}
$state=Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
$request=Get-Content -LiteralPath $requestPath -Raw | ConvertFrom-Json
if($state.operationId -ne $OperationId -or $request.operationId -ne $OperationId -or [IO.Path]::GetFullPath($request.root).TrimEnd('\') -ne $Root -or [IO.Path]::GetFullPath($request.directory).TrimEnd('\') -ne $directory){throw 'Recovery request does not match its operation.'}
if($state.phase -ne 'installing' -or -not $state.recoveryRequestedAt){throw 'Recovery was not authorized.'}
try{
    $expected='"'+(Join-Path $Root 'tools\platform-update-worker.mjs')+'" install "'+$requestPath+'"'
    for($attempt=0;$attempt -lt 60;$attempt++){
        $task=Get-ScheduledTask -TaskName 'FLYTIMP-PlatformUpdate' -ErrorAction SilentlyContinue
        if(-not $task -or $task.State -notin @('Running','Queued')){break}
        if(@($task.Actions | Where-Object {$_.Arguments -eq $expected -and $_.WorkingDirectory -eq $Root}).Count -ne 1){throw 'Another operation owns the active updater.'}
        Start-Sleep -Seconds 1
    }
    if($task -and $task.State -in @('Running','Queued')){throw 'The updater is still running; recovery has not changed any files.'}
    # Both this entry point and the recovery script/support files survive replacement of the installation.
    & (Join-Path $PSScriptRoot 'Recover-PlatformUpdate.ps1') -Root $Root -OperationId $OperationId | Out-Null
    $state=Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
    if($state.operationId -ne $OperationId -or $state.phase -notin @('completed','failed') -or -not $state.recovery){throw 'Recovery did not record a verified outcome.'}
    $state.message=Protect-RecoveryText $state.message
}catch{
    $errorRecord=$_
    try{$latest=Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json;if($latest.operationId -eq $OperationId){$state=$latest}}catch{}
    $rollback='No verified rollback outcome recorded.'
    if($state.recovery){$rollback=$(if($state.recovery.rolledBack){'Restored previous version '}else{'Verified installed version '})+$state.recovery.version}
    $now=[DateTime]::UtcNow.ToString('o')
    Write-RecoveryJson (Join-Path $directory 'failure.json') @{at=$now;phase='recovery';message=(Protect-RecoveryText $errorRecord.Exception.Message);rollback=(Protect-RecoveryText $rollback);logExcerpt=(Protect-RecoveryText ($errorRecord.Exception.Message+"`n"+$errorRecord.ScriptStackTrace))}
    $state | Add-Member -Force NoteProperty phase 'failed'
    $state | Add-Member -Force NoteProperty message 'Verified recovery stopped. Review the failure details and retry Recover operation.'
    $failed=$true
}finally{
    $now=[DateTime]::UtcNow.ToString('o')
    $state | Add-Member -Force NoteProperty recoveryRequestedAt $null
    $state | Add-Member -Force NoteProperty updatedAt $now
    $state | Add-Member -Force NoteProperty finishedAt $now
    Write-RecoveryJson $statePath $state
}
if($failed){throw 'Verified recovery stopped. Review the failure details in the console.'}
