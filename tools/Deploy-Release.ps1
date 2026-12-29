param(
    [string]$Root = 'C:\FLYTIMP',
    [Parameter(Mandatory=$true)][string]$Stage,
    [Parameter(Mandatory=$true)][string]$ExpectedVersion,
    [string]$TaskName,
    [switch]$ValidateHealth,
    [switch]$AllowDowngrade,
    [string]$OperationId
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$platformRoot = (Resolve-Path -LiteralPath $Root).Path
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'powershell\Platform-Identity.ps1')
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'powershell\Platform-UpdateSupport.ps1')
if(-not $TaskName){$TaskName=Get-FlytimpTaskName -Root $platformRoot}
$stageRoot = (Resolve-Path -LiteralPath $Stage).Path
if ($platformRoot -eq $stageRoot) { throw 'Stage must be separate from the installed application.' }
Assert-FlytimpStageAcl $stageRoot
Assert-FlytimpUpgrade $platformRoot $ExpectedVersion -AllowDowngrade:$AllowDowngrade
$manifest = Get-Content -LiteralPath (Join-Path $stageRoot 'release-manifest.json') -Raw | ConvertFrom-Json
$package = Get-Content -LiteralPath (Join-Path $stageRoot 'package.json') -Raw | ConvertFrom-Json
if ($package.version -ne $ExpectedVersion -or $manifest.version -ne $ExpectedVersion) { throw 'Release version mismatch.' }
$task = Get-ScheduledTask -TaskName $TaskName
$nodePath = $task.Actions.Execute
if (-not (Test-Path -LiteralPath $nodePath) -or (Split-Path $nodePath -Leaf) -ne 'node.exe') { throw 'Scheduled task does not use a known Node runtime.' }
foreach ($entry in $manifest.files) {
    if ($entry.path -match '(^[/\\]|(^|[/\\])\.\.([/\\]|$)|:)' -or $entry.path -notmatch '^(server/|public/|powershell/|catalog/|docs/|test/|tools/|node_modules/|package\.json$|package-lock\.json$|README\.md$|CONTRIBUTING\.md$|SECURITY\.md$|\.gitignore$)') { throw 'Unexpected release manifest path.' }
    $source = Join-Path $stageRoot $entry.path
    if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ne $entry.sha256) { throw ('Stage integrity failed: ' + $entry.path) }
}
$preflight = Join-Path $platformRoot 'tools\verify-installation.mjs'
Push-Location -LiteralPath $platformRoot
$backupPath = $null
$stopped = $false
$changed = $false
$complete = $false
$rolledBack = $false
$safeToStart=$true
function Write-PlatformUpdateStep([string]$Step,[string]$Message) {
    if($OperationId -notmatch '^[a-f0-9-]{36}$'){return}
    $statePath=Join-Path $platformRoot ('data\private\platform-updates\'+$OperationId+'\state.json')
    try {
        $state=Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
        if($state.operationId -ne $OperationId -or $state.phase -ne 'installing' -or $state.recoveryRequestedAt){return}
        $state | Add-Member -Force NoteProperty step $Step
        $state | Add-Member -Force NoteProperty message $Message
        $state | Add-Member -Force NoteProperty updatedAt ([DateTime]::UtcNow.ToString('o'))
        $temporary=$statePath+'.progress'
        [IO.File]::WriteAllText($temporary,($state|ConvertTo-Json -Depth 30),(New-Object Text.UTF8Encoding($false)))
        # Windows PowerShell coerces $null to an empty string for the backup-path argument.
        [IO.File]::Replace($temporary,$statePath,[NullString]::Value)
    } catch { Write-Warning 'Update progress could not be saved.' }
}
function Write-PlatformUpdateRollback([string]$Version) {
    if($OperationId -notmatch '^[a-f0-9-]{36}$'){return}
    $statePath=Join-Path $platformRoot ('data\private\platform-updates\'+$OperationId+'\state.json')
    try{
        $state=Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
        if($state.operationId -ne $OperationId -or $state.phase -ne 'installing' -or $state.recoveryRequestedAt){return}
        $state | Add-Member -Force NoteProperty recovery @{at=[DateTime]::UtcNow.ToString('o');version=$Version;rolledBack=$true;backup=$backupPath}
        $state | Add-Member -Force NoteProperty updatedAt ([DateTime]::UtcNow.ToString('o'))
        $temporary=$statePath+'.progress'
        [IO.File]::WriteAllText($temporary,($state|ConvertTo-Json -Depth 30),(New-Object Text.UTF8Encoding($false)))
        [IO.File]::Replace($temporary,$statePath,[NullString]::Value)
    }catch{Write-Warning 'Verified rollback progress could not be saved.'}
}
try {
    & $nodePath $preflight idle $platformRoot --operation $OperationId
    if ($LASTEXITCODE -ne 0) { throw 'Wait for jobs and notification sends, and pause active rollout/transition work before deployment.' }
    @{backup=$null;version=$ExpectedVersion;previousVersion=(Get-Content -LiteralPath (Join-Path $platformRoot 'release-manifest.json') -Raw | ConvertFrom-Json).version;operationId=$OperationId;stage=$stageRoot} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $platformRoot 'data\update-in-progress.json') -Encoding UTF8
    Disable-ScheduledTask -TaskName $TaskName | Out-Null
    $stopped = $true
    Stop-ScheduledTask -TaskName $TaskName
    Start-Sleep -Seconds 2
    $config = Get-Content -LiteralPath (Join-Path $platformRoot 'data\private\server.json') -Raw | ConvertFrom-Json
    if (Get-NetTCPConnection -LocalPort $config.port -State Listen -ErrorAction SilentlyContinue) { throw 'Console is still listening; no files replaced.' }
    & $nodePath $preflight idle $platformRoot --operation $OperationId
    if ($LASTEXITCODE -ne 0) { throw 'Work appeared during shutdown; no files replaced.' }
    Start-FlytimpUpdateMonitor -Root $platformRoot -Node $nodePath -OperationId $OperationId
    Write-PlatformUpdateStep 'backup' 'Backing up application files, database and server configuration.'
    $backupPath = Join-Path $platformRoot ('data\backups\before-' + $ExpectedVersion + '-' + (Get-Date -Format yyyyMMdd-HHmmss))
    New-Item -ItemType Directory -Path $backupPath | Out-Null
    foreach ($name in @('server','public','powershell','catalog','docs','test','tools','node_modules','package.json','package-lock.json','README.md','CONTRIBUTING.md','SECURITY.md','.gitignore','release-manifest.json')) {
        $source = Join-Path $platformRoot $name
        if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination $backupPath -Recurse }
    }
    foreach ($name in @('factory.sqlite','factory.sqlite-wal','factory.sqlite-shm')) {
        $source = Join-Path $platformRoot ('data\' + $name)
        if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination $backupPath -Recurse }
    }
    Copy-FlytimpPrivate (Join-Path $platformRoot 'data\private') (Join-Path $backupPath 'private')
    Copy-FlytimpRuntime $platformRoot $backupPath
    @{backup=$backupPath;version=$ExpectedVersion;previousVersion=(Get-Content -LiteralPath (Join-Path $platformRoot 'release-manifest.json') -Raw | ConvertFrom-Json).version;operationId=$OperationId;stage=$stageRoot} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $platformRoot 'data\update-in-progress.json') -Encoding UTF8
    Export-ScheduledTask -TaskName $TaskName | Set-Content -LiteralPath (Join-Path $backupPath 'scheduled-task.xml') -Encoding UTF8
    Write-PlatformUpdateStep 'install' 'Installing the verified release and initializing its runtime.'
    $changed = $true;$safeToStart=$false
    foreach ($entry in $manifest.files) {
        $destination = Join-Path $platformRoot $entry.path
        New-Item -ItemType Directory -Path (Split-Path $destination -Parent) -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $stageRoot $entry.path) -Destination $destination -Force
        if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $entry.sha256) { throw ('Installed integrity failed: ' + $entry.path) }
    }
    Remove-FlytimpOrphanFiles $platformRoot $manifest
    Copy-Item -LiteralPath (Join-Path $stageRoot 'release-manifest.json') -Destination $platformRoot -Force
    & (Join-Path $platformRoot 'powershell\Initialize-Runtime.ps1') -Root $platformRoot
    $migrate = "import {createApplication} from './server/index.js'; const c=createApplication(); console.log(JSON.stringify({migration:'passed',tenants:c.store.all('tenant').length,profiles:c.store.all('recipe').length,builds:c.store.all('build').length,publications:c.store.all('publication').length})); c.store.close();"
    & $nodePath --input-type=module -e $migrate
    if ($LASTEXITCODE -ne 0) { throw 'Application migration failed.' }
    if($ValidateHealth){
        Write-PlatformUpdateStep 'health' 'Checking application startup and the installed console assets.'
        Invoke-FlytimpPrivateValidation -Root $platformRoot -Node $nodePath -Version $ExpectedVersion -Verifier (Join-Path $PSScriptRoot 'verify-release-assets.mjs')
    }
    $complete = $true;$safeToStart=$true
    @{version=$ExpectedVersion;backup=$backupPath;installedAt=[DateTime]::UtcNow.ToString('o');manifestFiles=$manifest.files.Count} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $platformRoot 'data\release-deployment.json') -Encoding UTF8
    # Maintenance only accepts folders tied to a successfully verified deployment.
    # Failure to write a receipt must leave the folder protected, not roll back a healthy release.
    if ($ValidateHealth) {
        try {
            $maintenanceAt = [DateTime]::UtcNow.ToString('o')
            @{schema=1;kind='backup';root=$platformRoot;path=$backupPath;version=$ExpectedVersion;completedAt=$maintenanceAt;verified=$true} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $backupPath 'maintenance-receipt.json') -Encoding UTF8
            $stageParent = Split-Path $stageRoot -Parent
            if ((Split-Path $stageParent -Parent) -eq 'C:\temp' -and (Split-Path $stageParent -Leaf) -match '^(PackageFactoryConsole|FLYTIMP)-') {
                @{schema=1;kind='staging';root=$platformRoot;path=$stageParent;version=$ExpectedVersion;completedAt=$maintenanceAt;verified=$true} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $stageParent 'maintenance-receipt.json') -Encoding UTF8
            }
        } catch { Write-Warning 'Maintenance completion evidence could not be saved. Review the operation status in the console.' }
    }
    Write-Output ('Release installed; backup: ' + $backupPath)
} catch {
    $deploymentError = $_
    if ($changed -and $backupPath) {
        Write-PlatformUpdateStep 'recover' 'Restoring the previous application files and database.'
        $safeToStart=$false
        Disable-ScheduledTask -TaskName $TaskName | Out-Null
        Stop-ScheduledTask -TaskName $TaskName
        Stop-FlytimpUpdateMonitor -Root $platformRoot -Node $nodePath -OperationId $OperationId
        for($attempt=0;$attempt -lt 15;$attempt++){
            if(-not(Get-NetTCPConnection -LocalPort $config.port -State Listen -ErrorAction SilentlyContinue)){break}
            Start-Sleep -Seconds 2
        }
        if(Get-NetTCPConnection -LocalPort $config.port -State Listen -ErrorAction SilentlyContinue){throw 'Service did not stop for rollback; verified recovery is required.'}
        Start-FlytimpUpdateMonitor -Root $platformRoot -Node $nodePath -OperationId $OperationId
        Restore-FlytimpBackup $platformRoot $backupPath $manifest
        if(-not(Test-FlytimpInstalledManifest $platformRoot)){throw 'Restored application files failed verification; retain the backup for recovery.'}
        $restoredVersion=(Get-Content -LiteralPath (Join-Path $platformRoot 'release-manifest.json') -Raw|ConvertFrom-Json).version
        Write-PlatformUpdateRollback $restoredVersion
        $rolledBack=$true
        $safeToStart=$true
        Write-Output ('Restored previous application/database from: ' + $backupPath)
    }
    throw $deploymentError
} finally {
    try{
        if ($stopped -and $safeToStart) {
            if($complete){Write-PlatformUpdateStep 'restart' 'Restarting the platform service.'}
            Start-FlytimpUpdatedService -Root $platformRoot -Node $nodePath -OperationId $OperationId -TaskName $TaskName
            $receipt=Join-Path $platformRoot 'data\update-in-progress.json'
            if(Test-Path -LiteralPath $receipt){Remove-Item -LiteralPath $receipt -Force}
        }
    }finally{
        if($OperationId -match '^[a-f0-9-]{36}$'){
            $outcome=Join-Path $platformRoot ('data\private\platform-updates\'+$OperationId+'\deployment-outcome.json')
            if(Test-Path -LiteralPath (Split-Path $outcome -Parent)){[IO.File]::WriteAllText($outcome,(@{complete=$complete;changed=$changed;rolledBack=$rolledBack;safeToStart=$safeToStart}|ConvertTo-Json -Compress),(New-Object Text.UTF8Encoding($false)))}
        }
        Pop-Location
    }
}
if ($complete) { Write-Output 'Service restarted. Review the release status in the console.' }
