#requires -Version 5.1
[CmdletBinding()]
param([string]$Root,[switch]$RemoveData,[string]$ConfirmRoot,[switch]$WhatIf)

function Stop-FlytimpRemoval([string]$Reason) {
    Write-Host $Reason
    throw 'Removal stopped.'
}

function Assert-FlytimpPlainPath([string]$Path) {
    $parent=[IO.Path]::GetDirectoryName($Path)
    if($parent){Assert-FlytimpPlainPath $parent}
    if([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint){
        Stop-FlytimpRemoval "Keep link: $Path. Junctions and symbolic links block removal."
    }
}

# Task arguments and the removal receipt use the directory spelling on disk.
function Get-FlytimpDiskRoot([string]$Path) {
    $drive=[IO.Path]::GetPathRoot($Path)
    $directory=[IO.DirectoryInfo]::new($drive.ToUpperInvariant())
    foreach($part in $Path.Substring($drive.Length).Split([IO.Path]::DirectorySeparatorChar)){
        $found=@($directory.GetDirectories($part) | Where-Object Name -eq $part)
        if(!$found.Count -and [IO.Path]::DirectorySeparatorChar -eq '/'){
            $found=@($directory.GetDirectories() | Where-Object Name -eq $part)
        }
        if($found.Count -ne 1 -or $found[0].Attributes -band [IO.FileAttributes]::ReparsePoint){
            Stop-FlytimpRemoval "Check the installation folder $Path. Use the full name of a local directory without links."
        }
        $directory=$found[0]
    }
    return $directory.FullName
}

function Show-FlytimpRemovalError($Path,$ErrorRecord) {
    $cause=$ErrorRecord.Exception.GetBaseException()
    if($cause.Message -eq 'Removal stopped.'){return}
    if($cause.Message -cin @(
        'Cannot read the setup receipt. Check the installation folder.',
        'Invalid setup receipt. Check the destination or choose a new folder.'
    )){
        Write-Host "Cannot read $Path\data\private\install-state.json. Restore it from a protected backup and retry. Without a backup, move this file out of the folder if release-manifest.json is still there, and remove a FLYTIMP lab certificate by hand afterwards."
        return
    }
    if($cause.Message -cin @(
        'Choose an absolute local installation folder, not a drive root or network share.',
        'Choose a dedicated installation folder.',
        'Install into a local folder without junctions or symbolic links.',
        'A FLYTIMP task already belongs to another installation directory.',
        'Multiple platform tasks use this installation. Resolve the duplicate before continuing.',
        'Update status task belongs to another operation or installation.',
        'Update status listener could not be stopped safely.',
        'Update status task did not finish after its listener stopped.'
    )){
        Write-Host "Removal stopped at $Path. $($cause.Message)"
        return
    }
    $reason=switch($cause.GetType().Name){
        UnauthorizedAccessException {'Access denied. Check folder permissions.'}
        FileNotFoundException {'A required file is missing. Check the release copy.'}
        DirectoryNotFoundException {'A required directory is missing. Check the installation path.'}
        PathTooLongException {'Windows could not open this long path.'}
        IOException {'Windows could not read or change the file. Close open handles and retry.'}
        default {"The operation failed ($($cause.GetType().Name)). Review the release files and retry."}
    }
    Write-Host "Removal stopped at $Path. $reason"
}

function Get-FlytimpRemovalHash($Path) {
    $sha=[Security.Cryptography.SHA256]::Create()
    $stream=[IO.File]::OpenRead($Path)
    try{return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','')}
    finally{$stream.Dispose();$sha.Dispose()}
}

function Remove-FlytimpFile($Path) {
    Assert-FlytimpPlainPath $Path
    $attributes=[IO.File]::GetAttributes($Path)
    if($attributes -band [IO.FileAttributes]::ReadOnly){
        [IO.File]::SetAttributes($Path,($attributes -band (-bnot [IO.FileAttributes]::ReadOnly)))
    }
    try{[IO.File]::Delete($Path)}catch{Show-FlytimpRemovalError $Path $_;throw 'Removal stopped.'}
}

function Get-FlytimpRemovalFiles($Root,$DeleteData,$Release,$State) {
    $expected=$null
    $manifestPath=Join-Path $Root 'release-manifest.json'
    if(![IO.File]::Exists($manifestPath)){
        $receipt=Read-FlytimpInstallState $Root
        $expected=if($State){$State.version}else{$receipt.version}
        $manifestPath=Join-Path $Release 'release-manifest.json'
        if(!$expected -or ![IO.File]::Exists($manifestPath)){
            Stop-FlytimpRemoval "Missing $Root\release-manifest.json. Use -Root from a verified copy of the release named in the setup receipt."
        }
    }
    Assert-FlytimpPlainPath $manifestPath
    $manifest=Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if($expected -and $manifest.version -ne $expected){Stop-FlytimpRemoval 'Use the release version named in the setup receipt.'}
    if($manifest.dirty -isnot [bool] -or $manifest.dirty -or !$manifest.version){Stop-FlytimpRemoval 'Invalid release manifest.'}
    $entries=@{}
    $folders=@{}
    foreach($entry in $manifest.files){
        $name=$entry.path
        if($name -isnot [string] -or $name -notmatch '^(server/|public/|powershell/|catalog/|docs/|test/|tools/|node_modules/|package\.json$|package-lock\.json$|README\.md$|CONTRIBUTING\.md$|SECURITY\.md$|\.gitignore$|Setup\.cmd$)' -or
            $name -match '[\\:\x00-\x1f<>"|?*]|(^|/)(/|$)|[. ](/|$)' -or $entries.ContainsKey($name) -or $entry.sha256 -notmatch '^[a-f0-9]{64}$'){
            Stop-FlytimpRemoval 'Invalid release file list.'
        }
        $entries[$name]=$entry.sha256
        # The files may already be gone when retrying a partially removed tree.
        while($name.Contains('/')){
            $name=$name.Substring(0,$name.LastIndexOf('/'))
            if($folders.ContainsKey($name)){break}
            $folders[$name]=$true
        }
    }
    foreach($required in 'package.json','package-lock.json','server/index.js','powershell/Initialize-Runtime.ps1','tools/verify-installation.mjs'){
        if(!$entries.ContainsKey($required)){Stop-FlytimpRemoval 'Incomplete release manifest.'}
    }
    $digest=(Get-FileHash -LiteralPath $manifestPath).Hash
    $plan=@{
        Files=[Collections.Generic.List[string]]::new()
        Last=[Collections.Generic.List[string]]::new()
        Dirs=[Collections.Generic.List[string]]::new()
        Unknown=[Collections.Generic.List[string]]::new()
        Digest=$digest
        Version=$manifest.version
        Marker=(Join-Path $Root '.flytimp-removing.json')
        Present=@{}
        HasFiles=@{}
        Partial=@{}
        Verified=$false
        Programs=0
    }
    if($State -and $State.digest -ne $digest){Stop-FlytimpRemoval 'The removal manifest changed.'}
    $all=[Collections.Generic.List[string]]::new()
    # Enumerate one level at a time and never descend through reparse points.
    function InspectDirectory([IO.DirectoryInfo]$Directory,$Prefix) {
        foreach($item in $Directory.EnumerateFileSystemInfos()){
            $path=$item.FullName
            if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){
                Stop-FlytimpRemoval "Keep link: $path. Junctions and symbolic links block removal."
            }
            $name=$Prefix+$item.Name
            $tree=$name.Split('/')[0]
            # Comparisons ignore some invisible characters. Our own names are plain ASCII.
            if($tree -match '[^\x20-\x7e]'){$tree='?'}
            $owned=$tree -in 'node_modules','runtime' -or ($tree -eq 'data' -and $DeleteData)
            if($item -is [IO.DirectoryInfo]){
                if(!$Prefix){$plan.Present[$tree]=$true}
                if($tree -eq 'data' -and !$DeleteData){continue}
                $before=$plan.Unknown.Count
                InspectDirectory $item ($name+'/')
                $all.Add($path)
                if($owned -or $folders.ContainsKey($name)){
                    if($plan.Unknown.Count -eq $before){$plan.Dirs.Add($path)}
                    else{$plan.Unknown.Add($path)}
                }
                elseif(!$item.GetFileSystemInfos().Length){$plan.Unknown.Add($path)}
            }elseif(!$Prefix -and $tree -in 'runtime','node_modules','data'){
                Stop-FlytimpRemoval "Expected a directory at $path."
            }elseif($owned){
                $plan.HasFiles[$tree]=$true
                $plan.Files.Add($path)
            }elseif(!$Prefix -and $name -cmatch '^\.flytimp-removing\.json\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\z'){
                $plan.Files.Add($path)
            }elseif($tree -eq 'data' -or (!$Prefix -and $tree -in '.flytimp-removing.json','release-manifest.json')){
                continue
            }elseif($entries.ContainsKey($name) -and (Get-FlytimpRemovalHash $path) -eq $entries[$name]){
                $plan.Programs++
                if($name -eq 'tools/verify-installation.mjs'){$plan.Verified=$true}
                if($name -in 'powershell/Remove.cmd','powershell/Remove-Platform.ps1','powershell/Platform-Identity.ps1','powershell/Platform-InstallSupport.ps1','powershell/Platform-UpdateSupport.ps1'){
                    $plan.Last.Add($path)
                }else{$plan.Files.Add($path)}
            }else{
                if($expected -and $entries.ContainsKey($name)){$plan.Partial[$path]=$true}
                $plan.Unknown.Add($path)
            }
        }
    }
    if($PSVersionTable.PSEdition -eq 'Desktop'){
        [AppContext]::SetSwitch('Switch.System.IO.UseLegacyPathHandling',$false)
        [AppContext]::SetSwitch('Switch.System.IO.BlockLongPaths',$false)
    }
    $base=if($PSVersionTable.PSEdition -eq 'Desktop'){'\\?\'+$Root}else{$Root}
    InspectDirectory ([IO.DirectoryInfo]::new($base)) ''
    # Older updates left empty folders of former releases behind. A complete removal takes them
    # along when nothing else is left, so that Setup accepts the folder again.
    if($DeleteData -and $plan.Unknown.Count){
        $foreign=@($plan.Unknown|Where-Object {
            [IO.File]::Exists($_) -or $_.Substring($base.TrimEnd('\','/').Length+1) -notmatch '^(server|public|powershell|catalog|docs|test|tools)([\\/]|\z)'
        })
        if(!$foreign.Count){$plan.Dirs=$all;$plan.Unknown.Clear()}
    }
    return $plan
}

function Test-FlytimpTaskAction($Task,$Root,$Node) {
    if($Task.TaskPath -ne '\' -or @($Task.Actions).Count -ne 1){return $false}
    $action=$Task.Actions[0]
    return $action.Execute -eq $Node -and $action.WorkingDirectory -eq $Root -and
        $action.Arguments -eq ('"'+(Join-Path $Root 'server\index.js')+'"')
}

function Get-FlytimpMaintenanceId($Job,$Root,$Node) {
    if($Job.TaskPath -ne '\' -or @($Job.Actions).Count -ne 1 -or
        $Job.Principal.UserId -notin 'SYSTEM','S-1-5-18','NT AUTHORITY\SYSTEM'){return}
    $action=$Job.Actions[0]
    if($action.WorkingDirectory -ne $Root){return}
    # Setup may have registered this folder in another letter case. The arguments must match that spelling exactly.
    $Root=$action.WorkingDirectory
    if($Job.TaskName -match '^FLYTIMP-UpdateMonitor-([a-f0-9-]{36})$'){$id=$Matches[1]}
    elseif($Job.TaskName -eq 'FLYTIMP-PlatformRecovery' -and $action.Arguments -match ' -OperationId ([a-f0-9-]{36})$'){$id=$Matches[1]}
    elseif($Job.TaskName -eq 'FLYTIMP-PlatformUpdate' -and $action.Arguments -match '[\\/]([a-f0-9-]{36})[\\/]request\.json"$'){$id=$Matches[1]}
    else{return}
    $op=Join-Path $Root "data\private\platform-updates\$id"
    $request=Join-Path $op 'request.json'
    $exe=$Node
    switch($Job.TaskName){
        'FLYTIMP-PlatformUpdate' {$arguments='"'+(Join-Path $Root 'tools\platform-update-worker.mjs')+'" install "'+$request+'"'}
        'FLYTIMP-PlatformRecovery' {
            $exe=Join-Path $PSHOME 'powershell.exe'
            $arguments='-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+(Join-Path $op 'runner\powershell\Invoke-ConsoleRecovery.ps1')+'" -Root "'+$Root+'" -OperationId '+$id
        }
        default {$arguments='"'+(Join-Path $op 'runner\tools\platform-update-monitor.mjs')+'" serve "'+$request+'"'}
    }
    if($action.Execute -eq $exe -and $action.Arguments -ceq $arguments){return $id}
}

function Get-FlytimpRemovalServices($Root,$Node) {
    $result=@{Blocked=$false;Task='';Rule='';Running=$false;MonitorRunning=$false}
    $result.Maintenance=@{}
    $all=@(Get-ScheduledTask -ErrorAction Stop)
    foreach($job in $all){
        if($job.TaskName -notmatch '^FLYTIMP-(PlatformUpdate|PlatformRecovery|UpdateMonitor-.+)$'){continue}
        $id=Get-FlytimpMaintenanceId $job $Root $Node
        if(!$id){Write-Host "Keep unmatched task: $($job.TaskPath)$($job.TaskName)";continue}
        if($job.State -notin 'Ready','Disabled' -and $job.TaskName -notlike 'FLYTIMP-UpdateMonitor-*'){
            Write-Host "Wait for $($job.TaskName) to finish before removal."
            $result.Blocked=$true
        }
        if($job.State -eq 'Running' -and $job.TaskName -like 'FLYTIMP-UpdateMonitor-*'){$result.MonitorRunning=$true}
        $result.Maintenance[$job.TaskName]=$id
    }
    $tasks=@($all | Where-Object {$_.TaskName -in 'FLYTIMP','PackageFactoryConsole'})
    foreach($task in $tasks){
        if($tasks.Count -ne 1 -or !(Test-FlytimpTaskAction $task $Root $Node) -or
            (Get-FlytimpTaskName $Root) -ne $task.TaskName -or $task.State -notin 'Ready','Running','Disabled'){
            Write-Host "Keep unmatched startup task: $($task.TaskPath)$($task.TaskName)"
            $result.Blocked=$true
        }else{
            $result.Task=$task.TaskName
            $result.Running=$task.State -eq 'Running'
        }
    }
    $rules=@(Get-NetFirewallRule -ErrorAction Stop | Where-Object {$_.Name -in 'FLYTIMP-HTTPS','PackageFactoryConsole-HTTPS'})
    foreach($rule in $rules){
        $filters=@($rule | Get-NetFirewallApplicationFilter -ErrorAction Stop)
        if($rules.Count -ne 1 -or $filters.Count -ne 1 -or $filters[0].Program -ne $Node -or
            ($result.Task -and $rule.Name -ne ($result.Task+'-HTTPS'))){
            Write-Host "Keep unmatched firewall rule: $($rule.Name)"
            $result.Blocked=$true
        }else{$result.Rule=$rule.Name}
    }
    return $result
}

function Test-FlytimpLabCertificate($Mode,$Thumbprint,$Certificate) {
    return $Mode -eq 'Lab' -and $Thumbprint -and $Certificate.Thumbprint -eq $Thumbprint -and
        $Certificate.FriendlyName -ceq 'FLYTIMP lab HTTPS'
}

function Get-FlytimpLabCertificate($Root) {
    $receipt=Read-FlytimpInstallState $Root
    $path=Join-Path $Root 'data\private\https-public.cer'
    if($receipt.certificateMode -ne 'Lab'){return}
    $labs=@(Get-ChildItem -LiteralPath 'Cert:\LocalMachine\My' | Where-Object FriendlyName -ceq 'FLYTIMP lab HTTPS')
    if(![IO.File]::Exists($path)){
        foreach($other in $labs){Write-Host "Keep unmatched lab certificate: $($other.Thumbprint)"}
        return
    }
    $public=[Security.Cryptography.X509Certificates.X509Certificate2]::new($path)
    try{
        foreach($other in $labs){
            if($other.Thumbprint -ne $public.Thumbprint){Write-Host "Keep unmatched lab certificate: $($other.Thumbprint)"}
        }
        $storePath='Cert:\LocalMachine\My\'+$public.Thumbprint
        if(Test-Path -LiteralPath $storePath){
            $cert=Get-Item -LiteralPath $storePath
            if(Test-FlytimpLabCertificate $receipt.certificateMode $public.Thumbprint $cert){return $storePath}
            Write-Host "Keep unmatched certificate: $($public.Thumbprint)"
        }
    }finally{$public.Dispose()}
}

function Test-FlytimpNodeRunning($Node) {
    $folder=[IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($Node)))+'\'
    return @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
        $_.ExecutablePath -and $_.ExecutablePath.StartsWith($folder,[StringComparison]::OrdinalIgnoreCase)
    }).Count -gt 0
}

function Get-FlytimpWorkReasons($Node,$Root) {
    # The verifier intentionally returns only an exit code. For diagnostics use
    # the same read-only store and print only the updater's fixed action texts.
    $query=@'
import {DatabaseSync} from 'node:sqlite';
import {ImageStorage} from './server/image-storage.js';
import {systemNow} from './server/clock.js';
import {updateBlockers} from './server/platform-updates.js';
const db=new DatabaseSync('data/factory.sqlite',{readOnly:true});
try {
  const images=new ImageStorage(db);
  const all=kind=>db.prepare('SELECT body,tenant FROM records WHERE kind=?').all(kind).map(row=>images.decode(kind,row));
  for (const reason of updateBlockers({now:systemNow,all},{},{})) console.log(reason);
} finally {db.close()}
'@
    Push-Location -LiteralPath $Root
    try{
        $reasons=$query | & $Node --no-warnings --input-type=module - 2>$null
        if($LASTEXITCODE -eq 0){return $reasons}
    }catch{}finally{Pop-Location}
}

function Assert-FlytimpServicesUnchanged($Before,$After) {
    if($After.Blocked -or $Before.Task -ne $After.Task -or $Before.Rule -ne $After.Rule -or
        $Before.Maintenance.Count -ne $After.Maintenance.Count){Stop-FlytimpRemoval 'Installation changed. Review the tasks and retry.'}
    foreach($name in $Before.Maintenance.Keys){
        if($After.Maintenance[$name] -ne $Before.Maintenance[$name]){Stop-FlytimpRemoval "Task $name changed. Review it and retry."}
    }
}

function Save-FlytimpRemovalState($Marker,$State) {
    # Publish only complete JSON. Both files inherit the protected root ACL.
    $temp=$Marker+'.'+[guid]::NewGuid().ToString()
    $stream=[IO.File]::Open($temp,[IO.FileMode]::CreateNew)
    try{
        $bytes=[Text.Encoding]::UTF8.GetBytes(($State|ConvertTo-Json -Compress))
        $stream.Write($bytes,0,$bytes.Length)
        $stream.Flush($true)
    }finally{$stream.Dispose()}
    if([IO.File]::Exists($Marker)){
        Assert-FlytimpPlainPath $Marker
        [IO.File]::Replace($temp,$Marker,[NullString]::Value)
    }else{[IO.File]::Move($temp,$Marker)}
}

function Remove-FlytimpEmptyFolder($Path) {
    Assert-FlytimpPlainPath $Path
    try{
        if(![IO.Directory]::GetFileSystemEntries($Path).Length){[IO.Directory]::Delete($Path)}
    }catch{Write-Host "Cannot delete folder $Path. Check permissions and close open handles."}
}

function Invoke-FlytimpRemoval($Root,$DeleteData,$Confirmation,$Preview,$Release=(Split-Path $PSScriptRoot -Parent)) {
    foreach($location in (Get-Location).ProviderPath,[Environment]::CurrentDirectory){
        if($location -eq $Root -or $location.StartsWith($Root+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)){
            Stop-FlytimpRemoval "Change to a directory outside $Root before removal."
        }
    }
    $node=Join-Path $Root 'runtime\node-v24.14.0-win-x64\node.exe'
    Write-Host "FLYTIMP removal from $Root"
    Write-Host 'Intune apps, assignments and devices are unchanged.'
    $marker=Join-Path $Root '.flytimp-removing.json'
    $state=$null
    foreach($relative in '.flytimp-removing.json','data','data\private','data\private\install-state.json','data\private\https-public.cer','data\factory.sqlite','data\factory.sqlite-wal','data\factory.sqlite-shm','data\private\platform-updates'){
        $item=Join-Path $Root $relative
        if(Test-Path -LiteralPath $item){Assert-FlytimpPlainPath $item}
    }
    if([IO.File]::Exists($marker)){
        $state=Get-Content -LiteralPath $marker -Raw -Encoding UTF8|ConvertFrom-Json
        if($state.root -cne $Root -or $state.deleteData -isnot [bool] -or $state.stopped -isnot [bool] -or
            $state.digest -notmatch '^[a-f0-9]{64}$' -or !$state.version){Stop-FlytimpRemoval "Invalid removal state at $marker."}
        # Before shutdown no files have been removed. Recheck the current release
        # and write a fresh marker for the newly requested mode.
        if(!$state.stopped){$state=$null}
        if($state.deleteData -and !$DeleteData){Stop-FlytimpRemoval 'Data may be incomplete. Retry with -RemoveData and confirm the exact folder again.'}
    }
    if(![IO.Directory]::GetFileSystemEntries($Root).Length){
        Stop-FlytimpRemoval "The folder $Root is empty. Delete it by hand after closing open handles."
    }
    $onlyMarker=$state -and $state.stopped -and $state.deleteData -and [IO.Directory]::GetFileSystemEntries($Root).Length -eq 1
    if(!$onlyMarker){$plan=Get-FlytimpRemovalFiles $Root $DeleteData $Release $state}
    $services=Get-FlytimpRemovalServices $Root $node
    if($onlyMarker){
        if($services.Blocked -or $services.Task -or $services.Rule -or $services.Maintenance.Count -or (Test-FlytimpNodeRunning $node)){
            Stop-FlytimpRemoval 'Review remaining tasks, firewall rules and processes.'
        }
        Write-Host "Only the removal marker remains. Remove $Root."
        if($Preview){return}
        if(!$Confirmation){$Confirmation=Read-Host "Type the exact installation path $Root"}
        if(![string]::Equals($Root,$Confirmation,[StringComparison]::Ordinal)){Stop-FlytimpRemoval 'The installation path did not match.'}
        Remove-FlytimpFile $marker
        Remove-FlytimpEmptyFolder $Root
        if([IO.Directory]::Exists($Root)){Stop-FlytimpRemoval "Folder remains: $Root. Close open handles and remove the empty folder."}
        Write-Host 'FLYTIMP removal complete.'
        return
    }
    foreach($name in $services.Maintenance.Keys){Write-Host "Remove maintenance task: $name"}
    $lab=Get-FlytimpLabCertificate $Root
    if($services.Task){Write-Host "Startup task: stop if running and unregister $($services.Task) after the idle check."}
    else{Write-Host 'Startup task: no matching task.'}
    if($services.Rule){Write-Host "Firewall rule: remove $($services.Rule)."}else{Write-Host 'Firewall rule: no matching rule.'}
    Write-Host "Program files: remove $($plan.Programs) matching release files under $Root."
    foreach($tree in 'runtime','node_modules'){
        if($plan.Present[$tree]){Write-Host "Remove $Root\$tree"}else{Write-Host "$tree is absent."}
    }
    if(!$plan.Present.data){Write-Host 'Data is absent.'}
    elseif($DeleteData){Write-Host "Permanently delete $Root\data including the master key, connections and packages."}
    else{Write-Host "Keep $Root\data. Setup cannot adopt this folder. Retain a protected backup."}
    if($lab){Write-Host "Remove lab certificate $lab"}else{Write-Host 'No matching lab certificate. Keep all other certificates.'}
    foreach($path in $plan.Unknown){
        if($plan.Partial[$path]){Write-Host "Keep possibly half-copied installation file: $path"}
        elseif([IO.Directory]::Exists($path)){Write-Host "Keep folder: $path"}
        else{Write-Host "Keep file: $path"}
    }
    if($DeleteData -and !$plan.Unknown.Count){Write-Host 'Remove the installed manifest and the installation folder if empty.'}
    elseif([IO.File]::Exists((Join-Path $Root 'release-manifest.json'))){Write-Host "Keep $Root\release-manifest.json"}
    if($services.Blocked){Stop-FlytimpRemoval 'Resolve the task or firewall conflict above before retrying.'}
    if($Preview){Write-Host 'Preview only. Nothing changed.';return}
    if(!$services.Maintenance.Count -and !$services.Task -and !$services.Rule -and !$lab -and !$plan.Files.Count -and !$plan.Last.Count -and
        !$plan.Dirs.Count -and !$DeleteData -and ![IO.File]::Exists($plan.Marker)){
        Write-Host 'Nothing remains to remove.'
        return
    }
    if($DeleteData){
        if(!$Confirmation){$Confirmation=Read-Host "Type the exact installation path $Root to delete data"}
        if(![string]::Equals($Root,$Confirmation,[StringComparison]::Ordinal)){Stop-FlytimpRemoval 'The installation path did not match.'}
    }
    $database=Join-Path $Root 'data\factory.sqlite'
    $running=Test-FlytimpNodeRunning $node
    $removed=!$services.Task -and !$services.Maintenance.Count -and !$running -and !$plan.Programs -and !$plan.HasFiles.runtime -and !$plan.HasFiles.node_modules
    $resume=$state -and $state.stopped
    if($resume -and ($services.Task -or $services.Rule -or $services.Maintenance.Count -or $running)){
        Stop-FlytimpRemoval 'The installation restarted during removal. Check the tasks and running processes.'
    }
    if($running -and !$services.Running -and !$services.MonitorRunning){
        Stop-FlytimpRemoval "A process is still running from $Root without a running startup task. Close it and retry."
    }
    if(!$resume -and !$removed -and ([IO.File]::Exists($database) -or $running -or $services.Running)){
        $canCheck=$plan.Verified -and [IO.File]::Exists($node)
        # The idle verifier can read an operation's state. Check those paths
        # without walking retained packages, backups or customer directories.
        $updates=Join-Path $Root 'data\private\platform-updates'
        if([IO.Directory]::Exists($updates)){
            foreach($operation in [IO.Directory]::EnumerateDirectories($updates)){
                Assert-FlytimpPlainPath $operation
                $file=Join-Path $operation 'state.json'
                if(Test-Path -LiteralPath $file){Assert-FlytimpPlainPath $file}
            }
        }
        if(!$canCheck -or !(Test-FlytimpIdle $node $Root)){
            if($canCheck){
                $reasons=@(Get-FlytimpWorkReasons $node $Root)
                if($reasons.Count){Stop-FlytimpRemoval ($reasons -join ' ')}
            }
            Stop-FlytimpRemoval "Cannot verify idle work at $Root. Wait for updates, repair or recover first, or stop here and remove manually after a backup."
        }
    }
    $latest=Get-FlytimpRemovalServices $Root $node
    Assert-FlytimpServicesUnchanged $services $latest
    if(!$latest.Running -and !$latest.MonitorRunning -and (Test-FlytimpNodeRunning $node)){
        Stop-FlytimpRemoval "The application is still running from $Root. Close it and retry."
    }
    if(!$state -or $state.deleteData -ne $DeleteData){
        $state=[pscustomobject]@{root=$Root;deleteData=[bool]$DeleteData;digest=$plan.Digest;version=$plan.Version;stopped=[bool]$resume}
        Save-FlytimpRemovalState $marker $state
    }
    if(!$resume){
        foreach($name in @($latest.Maintenance.Keys)){
            if($name -like 'FLYTIMP-UpdateMonitor-*'){
                $id=$latest.Maintenance[$name]
                $op=Join-Path $Root "data\private\platform-updates\$id"
                foreach($relative in 'request.json','runner\tools\platform-update-monitor.mjs'){
                    $file=Join-Path $op $relative
                    if(Test-Path -LiteralPath $file){Assert-FlytimpPlainPath $file}
                }
                # The monitor helper compares exactly, so it gets the spelling of its own task.
                $registered=@(Get-ScheduledTask -ErrorAction Stop | Where-Object {$_.TaskName -eq $name -and $_.TaskPath -eq '\'})
                $spelling=if($registered.Count){$registered[0].Actions[0].WorkingDirectory}else{$Root}
                Stop-FlytimpUpdateMonitor -Root $spelling -Node $node -OperationId $id
                $remaining=Get-FlytimpRemovalServices $Root $node
                if($remaining.Maintenance[$name]){
                    if($remaining.Blocked -or $remaining.Maintenance[$name] -ne $id -or
                        (Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction Stop).State -notin 'Ready','Disabled'){
                        Stop-FlytimpRemoval "Cannot stop $name. Recover the update first."
                    }
                    Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false
                }
                $latest.Maintenance.Remove($name)
            }
        }
        $beforeStop=Get-FlytimpRemovalServices $Root $node
        Assert-FlytimpServicesUnchanged $latest $beforeStop
        if($beforeStop.Running){
            Stop-ScheduledTask -TaskName $latest.Task -TaskPath '\' -ErrorAction Stop
            for($i=0;$i -lt 40 -and (Test-FlytimpNodeRunning $node);$i++){Start-Sleep -Milliseconds 250}
        }
        if(Test-FlytimpNodeRunning $node){Stop-FlytimpRemoval 'The application is still running.'}
        $stopped=Get-FlytimpRemovalServices $Root $node
        Assert-FlytimpServicesUnchanged $latest $stopped
        if($stopped.Running){Stop-FlytimpRemoval 'The startup task is still running.'}
        foreach($name in $stopped.Maintenance.Keys){Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false}
        if($latest.Task){Unregister-ScheduledTask -TaskName $latest.Task -TaskPath '\' -Confirm:$false -ErrorAction Stop}
        if($latest.Rule){Remove-NetFirewallRule -Name $latest.Rule -Confirm:$false -ErrorAction Stop}
        $state.stopped=$true
        Save-FlytimpRemovalState $marker $state
    }
    if(Test-FlytimpNodeRunning $node){Stop-FlytimpRemoval 'The application is still running.'}
    if($lab -and (Get-FlytimpLabCertificate $Root) -eq $lab){Remove-Item -LiteralPath $lab -DeleteKey -Confirm:$false}
    # Refresh the inventory after shutdown (SQLite side files may have changed).
    $current=Get-FlytimpRemovalFiles $Root $DeleteData $Release $state
    # PowerShell already loaded this script and both helpers. No second process
    # or writable temporary script is used, even to delete the launcher.
    foreach($path in ($current.Files+$current.Last)){
        Remove-FlytimpFile $path
    }
    $remainingFolders=0
    foreach($path in $current.Dirs){
        Remove-FlytimpEmptyFolder $path
        if([IO.Directory]::Exists($path)){
            Write-Host "Folder remains: $path"
            $remainingFolders++
        }
    }
    if($remainingFolders){Stop-FlytimpRemoval "$remainingFolders installation folders remain. Close open handles, check permissions and retry from a release copy."}
    $manifest=Join-Path $Root 'release-manifest.json'
    if($DeleteData -and !$current.Unknown.Count -and [IO.File]::Exists($manifest)){Remove-FlytimpFile $manifest}
    Remove-FlytimpFile $marker
    if($DeleteData -and !$current.Unknown.Count){
        Remove-FlytimpEmptyFolder $Root
        if([IO.Directory]::Exists($Root)){Stop-FlytimpRemoval "Folder remains: $Root. Check its contents and delete it by hand if empty."}
    }
    if($current.Partial.Count){Write-Host 'You can delete the half-copied installation files by hand.'}
    if($current.Unknown.Count){Write-Host "FLYTIMP removal complete. The listed files or folders remain under $Root."}
    else{Write-Host 'FLYTIMP removal complete.'}
}

if($MyInvocation.InvocationName -eq '.'){return}
$ErrorActionPreference='Stop'
$held=$false
$mutex=$null
$failure='Run in elevated 64-bit Windows PowerShell 5.1.'
try{
    $principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if(!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
        ![Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -ne 'Desktop'){throw $failure}
    $failure='Check the installation folder and release files. Use a dedicated local directory without links.'
    if(!$Root){$Root=Split-Path $PSScriptRoot -Parent}
    foreach($helper in 'Platform-InstallSupport.ps1','Platform-Identity.ps1','Platform-UpdateSupport.ps1'){
        $path=Join-Path $PSScriptRoot $helper
        Assert-FlytimpPlainPath $path
        . $path
    }
    $failure=$null
    $Root=Test-FlytimpInstallInput -Root $Root -DnsName localhost -Port 8443 -SkipScope
    $Root=Get-FlytimpDiskRoot $Root
    Assert-FlytimpPlainPath $Root
    $hash=[Security.Cryptography.SHA256]::Create()
    try{$id=[BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($Root.ToLowerInvariant()))).Replace('-','')}
    finally{$hash.Dispose()}
    $mutex=[Threading.Mutex]::new($false,('Global\FLYTIMP-Install-'+$id))
    try{$held=$mutex.WaitOne(0)}catch [Threading.AbandonedMutexException]{$held=$true}
    if(!$held){Write-Host 'Setup or removal is already running.';exit 1}
    Invoke-FlytimpRemoval $Root $RemoveData.IsPresent $ConfirmRoot $WhatIf.IsPresent
    exit 0
}catch{
    if($failure){Write-Host $failure}else{Show-FlytimpRemovalError $Root $_}
    exit 1
}finally{
    if($held){$mutex.ReleaseMutex()}
    if($mutex){$mutex.Dispose()}
}
