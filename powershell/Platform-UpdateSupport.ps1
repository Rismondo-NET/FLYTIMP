# Shared update checks; never traverse reparse points in a trusted stage or managed tree.
function Get-FlytimpUpdateMonitor {
    param([string]$Root,[string]$OperationId)
    # Legacy and manually deployed releases have no preserved monitor to manage.
    if($OperationId -notmatch '^[a-f0-9-]{36}$'){return $null}
    $directory=Join-Path $Root ('data\private\platform-updates\'+$OperationId)
    $request=Join-Path $directory 'request.json';$script=Join-Path $directory 'runner\tools\platform-update-monitor.mjs'
    if(-not(Test-Path -LiteralPath $request) -or -not(Test-Path -LiteralPath $script)){return $null}
    return @{Request=$request;Script=$script;TaskName=('FLYTIMP-UpdateMonitor-'+$OperationId)}
}
function Assert-FlytimpUpdateMonitorTask {
    param($Task,$Monitor,[string]$Root,[string]$Node)
    if(-not $Task){return}
    $actions=@($Task.Actions)
    $arguments='"'+$Monitor.Script+'" serve "'+$Monitor.Request+'"'
    if($actions.Count -ne 1 -or $Task.Principal.UserId -notin @('SYSTEM','S-1-5-18','NT AUTHORITY\SYSTEM') -or $Task.TaskPath -ne '\'){
        throw 'Update status task belongs to another operation or installation.'
    }
    $action=$actions[0]
    if(-not $action.Execute -or -not $action.WorkingDirectory -or
        [IO.Path]::GetFullPath($action.Execute) -ne [IO.Path]::GetFullPath($Node) -or
        [IO.Path]::GetFullPath($action.WorkingDirectory).TrimEnd('\') -ne [IO.Path]::GetFullPath($Root).TrimEnd('\') -or
        $action.Arguments -cne $arguments){
        throw 'Update status task belongs to another operation or installation.'
    }
}
function Start-FlytimpUpdateMonitor {
    param([string]$Root,[string]$Node,[string]$OperationId)
    $monitor=Get-FlytimpUpdateMonitor $Root $OperationId
    if(-not $monitor){return}
    $task=Get-ScheduledTask -TaskName $monitor.TaskName -TaskPath '\' -ErrorAction SilentlyContinue
    Assert-FlytimpUpdateMonitorTask $task $monitor $Root $Node
    $status=& $Node $monitor.Script check $monitor.Request
    if($LASTEXITCODE -ne 0){throw 'Update status listener ownership could not be verified.'}
    if(($status|ConvertFrom-Json).running){
        if($task -and $task.State -in @('Running','Queued')){return}
        # A matching listener without an active dedicated task must be restarted under the independent scheduler.
        & $Node $monitor.Script stop $monitor.Request | Out-Null
        if($LASTEXITCODE -ne 0){throw 'Update status listener could not be handed to its independent task safely.'}
    }
    if(-not $task){
        $action=New-ScheduledTaskAction -Execute $Node -Argument ('"'+$monitor.Script+'" serve "'+$monitor.Request+'"') -WorkingDirectory $Root
        $principal=New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
        $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -Hidden
        # No -Force: a concurrently registered foreign task must never be replaced.
        Register-ScheduledTask -TaskName $monitor.TaskName -TaskPath '\' -Action $action -Principal $principal -Settings $settings -Description 'FLYTIMP independent read-only update status' | Out-Null
    }
    $task=Get-ScheduledTask -TaskName $monitor.TaskName -TaskPath '\' -ErrorAction SilentlyContinue
    if(-not $task){throw 'Update status task registration could not be confirmed.'}
    Assert-FlytimpUpdateMonitorTask $task $monitor $Root $Node
    if($task.State -notin @('Running','Queued')){
        Enable-ScheduledTask -TaskName $monitor.TaskName -TaskPath '\' | Out-Null
        Start-ScheduledTask -TaskName $monitor.TaskName -TaskPath '\'
    }
    for($attempt=0;$attempt -lt 30;$attempt++){
        $task=Get-ScheduledTask -TaskName $monitor.TaskName -TaskPath '\' -ErrorAction SilentlyContinue
        if(-not $task){throw 'Update status task disappeared before readiness.'}
        Assert-FlytimpUpdateMonitorTask $task $monitor $Root $Node
        $status=& $Node $monitor.Script check $monitor.Request
        if($LASTEXITCODE -ne 0){throw 'Update status listener ownership could not be verified.'}
        if(($status|ConvertFrom-Json).running){return}
        Start-Sleep -Milliseconds 500
    }
    throw 'Update status listener did not become ready.'
}
function Stop-FlytimpUpdateMonitor {
    param([string]$Root,[string]$Node,[string]$OperationId)
    $monitor=Get-FlytimpUpdateMonitor $Root $OperationId
    if(-not $monitor){return}
    $task=Get-ScheduledTask -TaskName $monitor.TaskName -TaskPath '\' -ErrorAction SilentlyContinue
    Assert-FlytimpUpdateMonitorTask $task $monitor $Root $Node
    # The monitor authenticates its own receipt and private control endpoint. Never stop a listener by PID or port.
    & $Node $monitor.Script stop $monitor.Request | Out-Null
    if($LASTEXITCODE -ne 0){throw 'Update status listener could not be stopped safely.'}
    if(-not $task){return}
    for($attempt=0;$attempt -lt 30;$attempt++){
        $task=Get-ScheduledTask -TaskName $monitor.TaskName -TaskPath '\' -ErrorAction SilentlyContinue
        if(-not $task){return}
        Assert-FlytimpUpdateMonitorTask $task $monitor $Root $Node
        if($task.State -notin @('Running','Queued')){
            Unregister-ScheduledTask -TaskName $monitor.TaskName -TaskPath '\' -Confirm:$false
            return
        }
        Start-Sleep -Milliseconds 500
    }
    throw 'Update status task did not finish after its listener stopped.'
}
function Start-FlytimpUpdatedService {
    param([string]$Root,[string]$Node,[string]$OperationId,[string]$TaskName)
    $config=Get-Content -LiteralPath (Join-Path $Root 'data\private\server.json') -Raw | ConvertFrom-Json
    Stop-FlytimpUpdateMonitor -Root $Root -Node $Node -OperationId $OperationId
    try{
        Enable-ScheduledTask -TaskName $TaskName | Out-Null;Start-ScheduledTask -TaskName $TaskName
        for($attempt=0;$attempt -lt 30;$attempt++){
            if(Get-NetTCPConnection -LocalPort $config.port -State Listen -ErrorAction SilentlyContinue){return}
            Start-Sleep -Seconds 1
        }
        throw 'Platform listener did not become ready after startup.'
    }catch{
        $startupError=$_
        # A verified installation can still fail to start. Preserve its recovery receipt and resume status reporting.
        Disable-ScheduledTask -TaskName $TaskName | Out-Null;Stop-ScheduledTask -TaskName $TaskName
        for($attempt=0;$attempt -lt 30;$attempt++){if(-not(Get-NetTCPConnection -LocalPort $config.port -State Listen -ErrorAction SilentlyContinue)){break};Start-Sleep -Seconds 1}
        if(-not(Get-NetTCPConnection -LocalPort $config.port -State Listen -ErrorAction SilentlyContinue)){
            Start-FlytimpUpdateMonitor -Root $Root -Node $Node -OperationId $OperationId
        }
        throw $startupError
    }
}
function Invoke-FlytimpPrivateValidation {
    param([string]$Root,[string]$Node,[string]$Version,[string]$Verifier)
    $reservation=New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback,0)
    try{$reservation.Start();$port=$reservation.LocalEndpoint.Port}finally{$reservation.Stop()}
    $previousHost=$env:HOST;$previousPort=$env:PORT;$previousDisableWorker=$env:FACTORY_DISABLE_WORKER;$validation=$null
    try{
        try{
            $env:HOST='127.0.0.1';$env:PORT=[string]$port;$env:FACTORY_DISABLE_WORKER='1'
            $validation=Start-Process -FilePath $Node -ArgumentList ('"'+(Join-Path $Root 'server\index.js')+'"') -WorkingDirectory $Root -WindowStyle Hidden -PassThru
        }finally{$env:HOST=$previousHost;$env:PORT=$previousPort;$env:FACTORY_DISABLE_WORKER=$previousDisableWorker}
        $ready=$false
        for($attempt=0;$attempt -lt 30;$attempt++){
            if(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue){$ready=$true;break}
            if($validation.HasExited){throw 'Private validation process exited before becoming ready.'}
            Start-Sleep -Seconds 1
        }
        if(-not $ready){throw 'Private validation listener did not become ready.'}
        & $Node $Verifier $Root $Version $port | Out-Null
        if($LASTEXITCODE -ne 0){throw 'Private HTTPS assets failed verification.'}
    }finally{
        $env:HOST=$previousHost;$env:PORT=$previousPort;$env:FACTORY_DISABLE_WORKER=$previousDisableWorker
        if($validation -and -not $validation.HasExited){Stop-Process -InputObject $validation -Force -ErrorAction SilentlyContinue}
        for($attempt=0;$attempt -lt 30;$attempt++){if(-not(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)){break};Start-Sleep -Seconds 1}
        if(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue){throw 'Private validation listener did not stop.'}
    }
}
function Assert-FlytimpStageAcl {
    param([string]$Path)
    $acl=Get-Acl -LiteralPath $Path
    $allowed=@('S-1-5-18','S-1-5-32-544')
    $owner=try{([Security.Principal.NTAccount]$acl.Owner).Translate([Security.Principal.SecurityIdentifier]).Value}catch{$acl.Owner}
    if($owner -notin $allowed){throw 'Stage owner must be Administrators or SYSTEM.'}
    $writes=[Security.AccessControl.FileSystemRights]'Write, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'
    foreach($rule in $acl.Access){if($rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band $writes) -ne 0 -and $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -notin $allowed){throw 'Stage is writable by a non-administrator. Use a protected staging directory.'}}
    if((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Stage cannot be a reparse point.'}
}
function Protect-FlytimpDirectory {
    param([string]$Path)
    $acl=New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true,$false)
    $acl.SetOwner([Security.Principal.SecurityIdentifier]'S-1-5-32-544')
    foreach($sid in @('S-1-5-18','S-1-5-32-544')){$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule(([Security.Principal.SecurityIdentifier]$sid),'FullControl','ContainerInherit,ObjectInherit','None','Allow')))}
    Set-Acl -LiteralPath $Path -AclObject $acl
}
function Assert-FlytimpUpgrade {
    param([string]$Root,[string]$Version,[switch]$AllowDowngrade)
    $installed=(Get-Content -LiteralPath (Join-Path $Root 'release-manifest.json') -Raw | ConvertFrom-Json).version
    if($installed -notmatch '^\d+\.\d+\.\d+$' -or $Version -notmatch '^\d+\.\d+\.\d+$'){throw 'Installed and prepared releases must have stable versions.'}
    if(-not $AllowDowngrade -and [version]$Version -le [version]$installed){throw 'Prepared release must be newer than the installed release; a manual downgrade requires -AllowDowngrade.'}
}
function Remove-FlytimpOrphanFiles {
    param([string]$Root,$Manifest)
    $boundary=[IO.Path]::GetFullPath($Root).TrimEnd('\')+'\';$owned=@{}
    foreach($entry in $Manifest.files){$owned[$entry.path.Replace('/','\').ToLowerInvariant()]=$true}
    # The installed file list is still the one of the former release. Other folders are not ours.
    $former=New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase);$listed=try{(Get-Content -LiteralPath (Join-Path $Root 'release-manifest.json') -Raw | ConvertFrom-Json).files}catch{@()}
    foreach($entry in $listed){
        $name=$entry.path
        if($name -isnot [string] -or $name -match '[\\:\x00-\x1f<>"|?*]|(^|/)(/|$)|[. ](/|$)'){continue}
        while(($cut=$name.LastIndexOf('/')) -gt 0){$name=$name.Substring(0,$cut);if(-not $former.Add($name.Replace('/','\'))){break}}
    }
    foreach($name in @('server','public','powershell','catalog','docs','test','tools','node_modules')){
        $folder=Join-Path $Root $name;if(-not(Test-Path -LiteralPath $folder)){continue}
        if((Get-Item -LiteralPath $folder -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Managed release tree contains a reparse point.'}
        $pending=New-Object 'Collections.Generic.Queue[string]';$pending.Enqueue($folder);$folders=New-Object 'Collections.Generic.List[string]'
        while($pending.Count){foreach($item in Get-ChildItem -LiteralPath $pending.Dequeue() -Force){$path=[IO.Path]::GetFullPath($item.FullName);if(-not $path.StartsWith($boundary,[StringComparison]::OrdinalIgnoreCase) -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Managed release tree contains an unsafe path.'};if($item.PSIsContainer){$pending.Enqueue($path);if($former.Contains($path.Substring($boundary.Length))){$folders.Add($path)}}elseif(-not $owned.ContainsKey($path.Substring($boundary.Length).ToLowerInvariant())){Remove-Item -LiteralPath $path -Force}}}
        # Children come after their parents. A folder in use may stay, it does no harm.
        for($i=$folders.Count-1;$i -ge 0;$i--){try{if(-not [IO.Directory]::GetFileSystemEntries($folders[$i]).Length){[IO.Directory]::Delete($folders[$i])}}catch{Write-Warning "Empty folder remains: $($folders[$i])"}}
    }
    foreach($name in @('package.json','package-lock.json','README.md','CONTRIBUTING.md','SECURITY.md','.gitignore')){if(-not $owned.ContainsKey($name.ToLowerInvariant()) -and (Test-Path -LiteralPath (Join-Path $Root $name))){Remove-Item -LiteralPath (Join-Path $Root $name) -Force}}
}
function Copy-FlytimpPrivate {
    param([string]$Source,[string]$Destination,[switch]$Restore)
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    if($Restore){$boundary=[IO.Path]::GetFullPath($Destination).TrimEnd('\')+'\';foreach($entry in Get-ChildItem -LiteralPath $Destination -Force){if($entry.Name -eq 'platform-updates'){continue};$path=[IO.Path]::GetFullPath($entry.FullName);if(-not $path.StartsWith($boundary,[StringComparison]::OrdinalIgnoreCase)){throw 'Private restore path escaped destination.'};Remove-Item -LiteralPath $path -Recurse -Force}}
    # Operation evidence belongs to the updater, not the restored application. Retired TLS keys are never backed up.
    $configPath=Join-Path $Source 'server.json';$active=if(Test-Path -LiteralPath $configPath){(Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json).pfx}else{$null}
    foreach($entry in Get-ChildItem -LiteralPath $Source -Force){if($entry.Name -eq 'platform-updates' -or $entry.Name -like 'https-renewal-*' -or $entry.Name -like 'https-retired-*' -or ($entry.Name -like 'https*.pfx' -and -not $Restore -and $entry.FullName -ne $active)){continue};if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Private backup contains a reparse point.'};Copy-Item -LiteralPath $entry.FullName -Destination $Destination -Recurse -Force}
    if($active -and -not $Restore -and $active.StartsWith([IO.Path]::GetFullPath($Source).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)){$relative=$active.Substring([IO.Path]::GetFullPath($Source).TrimEnd('\').Length+1);$target=Join-Path $Destination $relative;New-Item -ItemType Directory -Path (Split-Path $target -Parent) -Force|Out-Null;Copy-Item -LiteralPath $active -Destination $target -Force}
    if($Restore){foreach($entry in Get-ChildItem -LiteralPath $Source -Directory -Filter 'https-renewal-*'){Copy-Item -LiteralPath $entry.FullName -Destination $Destination -Recurse -Force}}
    if($Restore){foreach($entry in Get-ChildItem -LiteralPath $Destination -Force){if($entry.Name -eq 'platform-updates'){continue};if(-not(Test-Path -LiteralPath (Join-Path $Source $entry.Name))){$path=[IO.Path]::GetFullPath($entry.FullName);if(-not $path.StartsWith([IO.Path]::GetFullPath($Destination).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Private restore path escaped destination.'};Remove-Item -LiteralPath $path -Recurse -Force}}}
}
function Remove-FlytimpRetiredHttps {
    param([string]$Private,[string]$ActivePfx)
    $boundary=[IO.Path]::GetFullPath($Private).TrimEnd('\')+'\'
    foreach($entry in Get-ChildItem -LiteralPath $Private -Force){if($entry.Name -notlike 'https-renewal-*' -and $entry.Name -notlike 'https-retired-*' -and $entry.Name -notlike 'https*.pfx'){continue};$path=[IO.Path]::GetFullPath($entry.FullName);if($path -eq $ActivePfx -or $ActivePfx.StartsWith($path+'\',[StringComparison]::OrdinalIgnoreCase)){continue};if(-not $path.StartsWith($boundary,[StringComparison]::OrdinalIgnoreCase) -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Retired HTTPS material has an unsafe path.'};Remove-Item -LiteralPath $path -Recurse -Force}
}
function Test-FlytimpInstalledManifest {
    param([string]$Root)
    try{$manifest=Get-Content -LiteralPath (Join-Path $Root 'release-manifest.json') -Raw | ConvertFrom-Json;if(-not $manifest.files.Count){return $false};foreach($entry in $manifest.files){if($entry.path -match '(^[/\\]|(^|[/\\])\.\.([/\\]|$)|:)' -or $entry.path -notmatch '^(server/|public/|powershell/|catalog/|docs/|test/|tools/|node_modules/|package\.json$|package-lock\.json$|README\.md$|CONTRIBUTING\.md$|SECURITY\.md$|\.gitignore$)'){return $false};if((Get-FileHash -LiteralPath (Join-Path $Root $entry.path) -Algorithm SHA256).Hash -ne $entry.sha256){return $false}};return $true}catch{return $false}
}

function Copy-FlytimpRuntime {
    param([string]$Root,[string]$Backup,[switch]$Restore)
    $Root=[IO.Path]::GetFullPath($Root).TrimEnd('\');$Backup=[IO.Path]::GetFullPath($Backup).TrimEnd('\')
    if(-not $Backup.StartsWith($Root+'\data\backups\',[StringComparison]::OrdinalIgnoreCase)){throw 'Runtime backup escaped installation backups.'}
    $runtime=Join-Path $Root 'runtime';$saved=Join-Path $Backup 'runtime';$marker=Join-Path $Backup 'runtime-snapshot.json'
    # Initialize-Runtime owns every runtime entry except the installed Node distribution.
    # Node also runs the updater, so leave that unchanged distribution in place.
    $source=if($Restore){$saved}else{$runtime};$destination=if($Restore){$runtime}else{$saved}
    foreach($tree in @($source,$destination)){if(Test-Path -LiteralPath $tree){foreach($entry in @(Get-Item -LiteralPath $tree -Force)+@(Get-ChildItem -LiteralPath $tree -Recurse -Force)){if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Runtime snapshot cannot traverse reparse points.'}}}}
    if($Restore){foreach($entry in Get-ChildItem -LiteralPath $runtime -Force -ErrorAction SilentlyContinue){if($entry.Name -like 'node-v*'){continue};$path=[IO.Path]::GetFullPath($entry.FullName);if(-not $path.StartsWith($Root+'\runtime\',[StringComparison]::OrdinalIgnoreCase)){throw 'Runtime restore escaped root.'};Remove-Item -LiteralPath $path -Recurse -Force}}
    New-Item -ItemType Directory -Path $destination -Force|Out-Null
    foreach($entry in Get-ChildItem -LiteralPath $source -Force -ErrorAction SilentlyContinue){if($entry.Name -notlike 'node-v*'){Copy-Item -LiteralPath $entry.FullName -Destination $destination -Recurse -Force}}
    if(-not $Restore){[IO.File]::WriteAllText($marker,'{"complete":true}')}
}
function Restore-FlytimpBackup {
    param([string]$Root,[string]$Backup,$Manifest)
    $Root=[IO.Path]::GetFullPath($Root).TrimEnd('\');$Backup=[IO.Path]::GetFullPath($Backup)
    if(-not $Backup.StartsWith($Root+'\data\backups\',[StringComparison]::OrdinalIgnoreCase)){throw 'Backup is outside the installation backup directory.'}
        foreach ($entry in $Manifest.files) {
            $oldFile = Join-Path $Backup $entry.path
            $newFile = [IO.Path]::GetFullPath((Join-Path $Root $entry.path))
            if (-not $newFile.StartsWith($Root + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Rollback target escaped installation root.' }
            if (-not (Test-Path -LiteralPath $oldFile) -and (Test-Path -LiteralPath $newFile -PathType Leaf)) { Remove-Item -LiteralPath $newFile -Force }
        }
        foreach ($name in @('server','public','powershell','catalog','docs','test','tools','node_modules')) {
            $source = Join-Path $Backup $name
            if (Test-Path -LiteralPath $source) { Get-ChildItem -LiteralPath $source -Force | Copy-Item -Destination (Join-Path $Root $name) -Recurse -Force }
        }
        foreach ($name in @('package.json','package-lock.json','README.md','CONTRIBUTING.md','SECURITY.md','.gitignore','release-manifest.json')) {
            $source = Join-Path $Backup $name
            if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination (Join-Path $Root $name) -Force }
        }
        foreach ($name in @('factory.sqlite','factory.sqlite-wal','factory.sqlite-shm')) {
            $source = Join-Path $Backup $name
            $destination = Join-Path $Root ('data\' + $name)
            if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination $destination -Force }
            elseif ($name -ne 'factory.sqlite' -and (Test-Path -LiteralPath $destination)) { Remove-Item -LiteralPath $destination -Force }
        }
        Copy-FlytimpPrivate (Join-Path $Backup 'private') (Join-Path $Root 'data\private') -Restore
        $previousApps=Join-Path $Backup 'runtime\EvergreenApps';$installedApps=Join-Path $Root 'runtime\EvergreenApps'
        if(Test-Path -LiteralPath (Join-Path $Backup 'runtime-snapshot.json')){Copy-FlytimpRuntime $Root $Backup -Restore}
        elseif(Test-Path -LiteralPath $previousApps){
            if(-not [IO.Path]::GetFullPath($installedApps).StartsWith($Root.TrimEnd('\')+'\runtime\',[StringComparison]::OrdinalIgnoreCase)){throw 'Runtime rollback path escaped root'}
            if(Test-Path -LiteralPath $installedApps){Remove-Item -LiteralPath $installedApps -Recurse -Force};Copy-Item -LiteralPath $previousApps -Destination $installedApps -Recurse
            if(Test-Path -LiteralPath ($installedApps+'.verification.json')){Remove-Item -LiteralPath ($installedApps+'.verification.json') -Force}
        }

}
