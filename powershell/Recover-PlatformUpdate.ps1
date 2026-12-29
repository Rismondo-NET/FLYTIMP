#requires -Version 5.1
#requires -RunAsAdministrator
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$OperationId)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Platform-Identity.ps1')
. (Join-Path $PSScriptRoot 'Platform-UpdateSupport.ps1')
$Root=(Resolve-Path -LiteralPath $Root).Path.TrimEnd('\')
if($OperationId -notmatch '^[a-fA-F0-9-]{36}$'){throw 'Use the operation ID in data/private/platform-updates.'}
$directory=Join-Path $Root ('data\private\platform-updates\'+$OperationId);$statePath=Join-Path $directory 'state.json'
$state=Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
if($state.operationId -ne $OperationId -or $state.phase -notin @('installing','failed')){throw 'This operation does not need installation recovery.'}
$updateTask=Get-ScheduledTask -TaskName 'FLYTIMP-PlatformUpdate' -ErrorAction SilentlyContinue
if($updateTask -and $updateTask.State -eq 'Running'){throw 'The updater is still running; let it finish before recovery.'}
$taskName=Get-FlytimpTaskName -Root $Root;$task=Get-ScheduledTask -TaskName $taskName;$node=$task.Actions.Execute
if((Split-Path $node -Leaf) -ne 'node.exe' -or -not(Test-Path -LiteralPath $node) -or [IO.Path]::GetFullPath($task.Actions.WorkingDirectory).TrimEnd('\') -ne $Root){throw 'Startup task does not belong to this installation.'}
$receiptPath=Join-Path $Root 'data\update-in-progress.json';$receipt=$null
if(Test-Path -LiteralPath $receiptPath){$receipt=Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json}
if(-not $receipt -or $receipt.operationId -ne $OperationId){
    $request=Get-Content -LiteralPath (Join-Path $directory 'request.json') -Raw | ConvertFrom-Json
    if($request.operationId -ne $OperationId -or -not(Test-FlytimpInstalledManifest $Root) -or (Get-Content -LiteralPath (Join-Path $Root 'release-manifest.json') -Raw | ConvertFrom-Json).version -ne $request.version){throw 'Missing receipt requires an intact installation at this operation''s previous version.'}
    $receipt=[pscustomobject]@{operationId=$OperationId;previousVersion=$request.version;version=$null;backup=$null}
}
$backup=if($receipt.backup){[IO.Path]::GetFullPath($receipt.backup)}else{$null}
if($receipt.operationId -ne $OperationId){throw 'Matching update evidence is missing.'}
if($backup){if(-not $backup.StartsWith($Root+'\data\backups\',[StringComparison]::OrdinalIgnoreCase) -or -not(Test-Path -LiteralPath (Join-Path $backup 'factory.sqlite'))){throw 'Matching update backup evidence is missing.'}}
elseif(-not(Test-FlytimpInstalledManifest $Root) -or (Get-Content -LiteralPath (Join-Path $Root 'release-manifest.json') -Raw | ConvertFrom-Json).version -ne $receipt.previousVersion){throw 'Interrupted backup requires an intact original installation.'}
Disable-ScheduledTask -TaskName $taskName | Out-Null;Stop-ScheduledTask -TaskName $taskName
$config=Get-Content -LiteralPath (Join-Path $Root 'data\private\server.json') -Raw | ConvertFrom-Json
Stop-FlytimpUpdateMonitor -Root $Root -Node $node -OperationId $OperationId
for($attempt=0;$attempt -lt 30;$attempt++){if(-not(Get-NetTCPConnection -LocalPort $config.port -State Listen -ErrorAction SilentlyContinue)){break};Start-Sleep -Seconds 1}
if(Get-NetTCPConnection -LocalPort $config.port -State Listen -ErrorAction SilentlyContinue){throw 'Listener did not stop; task remains disabled.'}
Start-FlytimpUpdateMonitor -Root $Root -Node $node -OperationId $OperationId
$rolledBack=$false;$runtimeError=$null
$snapshot=[bool]$backup -and (Test-Path -LiteralPath (Join-Path $backup 'runtime-snapshot.json'))
function Restore-RecoveryBackup {
    Restore-FlytimpBackup $Root $backup (Get-Content -LiteralPath (Join-Path $receipt.stage 'release-manifest.json') -Raw | ConvertFrom-Json)
    if(-not(Test-FlytimpInstalledManifest $Root)){throw 'Recovery integrity check failed; task remains disabled.'}
}
if(-not(Test-FlytimpInstalledManifest $Root)){
    if(-not $backup -or -not(Test-FlytimpInstalledManifest $backup)){throw 'Neither installed files nor the backup match a manifest. Task remains disabled; retain the backup for manual recovery.'}
    Restore-RecoveryBackup;$rolledBack=$true
}
if(-not(Test-FlytimpInstalledManifest $Root)){throw 'Recovery integrity check failed; task remains disabled.'}
$version=(Get-Content -LiteralPath (Join-Path $Root 'release-manifest.json') -Raw | ConvertFrom-Json).version
# The updater initializes the packaging runtime after it replaces the files, so an interruption can leave the runtime partial.
# Start again from the runtime the previous release used and initialize it for the new release; if that fails, return to the backup.
if(-not $rolledBack -and $snapshot){Copy-FlytimpRuntime $Root $backup -Restore}
if(-not $rolledBack -and $version -eq $receipt.version){
    try{& (Join-Path $Root 'powershell\Initialize-Runtime.ps1') -Root $Root | Out-Null}catch{
        $runtimeError=$_.Exception.Message
        if(-not $snapshot -or -not(Test-FlytimpInstalledManifest $backup)){throw ('The packaging runtime could not be initialized and no runtime backup can replace it. Task remains disabled. '+$runtimeError)}
        Restore-RecoveryBackup;$rolledBack=$true
        $version=(Get-Content -LiteralPath (Join-Path $Root 'release-manifest.json') -Raw | ConvertFrom-Json).version
    }
}
# The restored release may predate private-port validation; use this recovery runner's verifier.
Invoke-FlytimpPrivateValidation -Root $Root -Node $node -Version $version -Verifier (Join-Path (Split-Path $PSScriptRoot -Parent) 'tools\verify-release-assets.mjs')
$state | Add-Member -Force NoteProperty recovery @{at=[DateTime]::UtcNow.ToString('o');version=$version;rolledBack=$rolledBack;backup=$backup}
function Write-RecoveryState {
    $state | Add-Member -Force NoteProperty updatedAt ([DateTime]::UtcNow.ToString('o'))
    $temporary=$statePath+'.recovery';[IO.File]::WriteAllText($temporary,($state | ConvertTo-Json -Depth 10),(New-Object Text.UTF8Encoding($false)));[IO.File]::Replace($temporary,$statePath,[NullString]::Value)
}
$state | Add-Member -Force NoteProperty phase 'installing'
$state | Add-Member -Force NoteProperty step 'restart'
$state | Add-Member -Force NoteProperty message ('Restarting verified version '+$version+'.')
Write-RecoveryState
try{Start-FlytimpUpdatedService -Root $Root -Node $node -OperationId $OperationId -TaskName $taskName}catch{
    $state | Add-Member -Force NoteProperty phase 'failed'
    $state | Add-Member -Force NoteProperty message 'Recovery verified the application but could not confirm service startup. Inspect the startup task on the server.'
    Write-RecoveryState
    throw
}
$state | Add-Member -Force NoteProperty phase $(if(-not $rolledBack -and $version -eq $receipt.version){'completed'}else{'failed'})
$state | Add-Member -Force NoteProperty message $(if($runtimeError){'Host recovery restored version '+$version+' because the packaging runtime for '+$receipt.version+' could not be initialized: '+$runtimeError}else{'Host recovery verified version '+$version+' and restored the startup task.'})
Write-RecoveryState
if(Test-Path -LiteralPath $receiptPath){Remove-Item -LiteralPath $receiptPath -Force}
Write-Output $state.message
