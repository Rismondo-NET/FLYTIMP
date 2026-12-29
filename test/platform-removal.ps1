param($Sandbox)
$ErrorActionPreference='Stop'
$source=Join-Path (Split-Path $PSScriptRoot -Parent) 'powershell'
. (Join-Path $source 'Remove-Platform.ps1')
$Root=Join-Path $Sandbox "installed"
if(!(Test-Path -LiteralPath $Sandbox -PathType Container) -or (Test-Path -LiteralPath $Root) -or [IO.Path]::GetDirectoryName($Root) -cne $Sandbox){throw "Unsafe test folder"}
. (Join-Path $source 'Platform-Identity.ps1')
$node=Join-Path $Root 'runtime\node-v24.14.0-win-x64\node.exe'
$action=@{WorkingDirectory=$Root;Execute=$node;Arguments='"'+(Join-Path $Root 'server\index.js')+'"'}
$task=[pscustomobject]@{TaskPath='\';TaskName='FLYTIMP';Actions=@([pscustomobject]$action);State='Running'}
$rule=[pscustomobject]@{Name='FLYTIMP-HTTPS';Program=$node}
$script:changes=0
$script:idle=$true
function Get-ScheduledTask($TaskName){if(!$TaskName){$script:extras};if($TaskName -eq 'FLYTIMP' -or !$TaskName){$script:task}}
function Get-NetFirewallRule { $script:rule }
function Get-NetFirewallApplicationFilter { process { $_ } }
function Stop-ScheduledTask { $script:changes++;$script:task.State='Ready' }
function Unregister-ScheduledTask($TaskName) {
    if($TaskName -eq 'FLYTIMP'){$script:changes++;$script:task=$null}
    else{$script:removed+=@($TaskName);$script:extras=@($script:extras|Where-Object TaskName -ne $TaskName)}
}
function Stop-FlytimpUpdateMonitor($Root,$Node,$OperationId){if($Root -cne $script:monitorRoot){throw 'Monitor spelling'};$script:monitorStopped=$true;Unregister-ScheduledTask "FLYTIMP-UpdateMonitor-$OperationId"}
function Remove-NetFirewallRule { $script:changes++;$script:rule=$null }
function Test-FlytimpNodeRunning {
    if($script:interrupt -and (Test-Path -LiteralPath (Join-Path $Root '.flytimp-removing.json')) -and (Get-Content -Raw -LiteralPath (Join-Path $Root '.flytimp-removing.json')|ConvertFrom-Json).stopped){throw 'Simulated interruption'}
    return [bool]$script:runningProcess
}
function AddFile($relative){
    $path=Join-Path $Root $relative
    $null=[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
    [IO.File]::WriteAllText($path,'fixture')
    @{path=$relative;sha256=(Get-FileHash -LiteralPath $path).Hash}
}
$files=foreach($name in 'package.json','package-lock.json','server/index.js','tools/verify-installation.mjs','powershell/Initialize-Runtime.ps1','powershell/Remove.cmd','powershell/Remove-Platform.ps1'){AddFile $name}
@{files=$files;dirty=$false;version='1.0.0'}|ConvertTo-Json -Depth 4|Set-Content -LiteralPath (Join-Path $Root 'release-manifest.json')
$null=AddFile 'server/foreign.txt'
$null=AddFile 'runtime/node-v24.14.0-win-x64/node.exe'
$null=AddFile 'node_modules/lib/index.js'
$null=AddFile 'data/factory.sqlite'
$null=AddFile 'data/private/install-state.json'
@{status='completed';dnsName='example.org';port=8443;version='1.0.0';certificateMode='Store'}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $Root 'data/private/install-state.json')
function AssertUntouched {
    if($script:changes -or $script:removed -or (Test-Path -LiteralPath (Join-Path $Root '.flytimp-removing.json'))){throw 'Unexpected change'}
    foreach($name in @($files.path)+@('server/foreign.txt','runtime/node-v24.14.0-win-x64/node.exe','node_modules/lib/index.js','data/factory.sqlite','data/private/install-state.json','release-manifest.json')){
        if(![IO.File]::Exists((Join-Path $Root $name))){throw "Lost $name"}
    }
}
function Blocked($reason){
    $failed=$false
    try{Invoke-FlytimpRemoval $Root $true $Root $false}catch{if($_.Exception.Message -ne 'Removal stopped.'){throw};$failed=$true}
    if(!$failed){throw "Accepted $reason"}
    AssertUntouched
}
. (Join-Path $source 'Platform-InstallSupport.ps1')
function Test-FlytimpIdle {
    if($script:swap){$script:task.Actions[0].Execute='foreign'}
    if($script:noCheck){throw 'Unexpected idle check'}
    $script:idle
}
function Get-FlytimpWorkReasons { $script:diagnosed=$true; 'Pause active rollouts.' }
Invoke-FlytimpRemoval $Root $true '' $true
AssertUntouched
Push-Location -LiteralPath (Join-Path $Root 'server')
try{Blocked 'current directory'}finally{Pop-Location}
$manifest=Join-Path $Root 'release-manifest.json'
$original=[IO.File]::ReadAllBytes($manifest)
foreach($bad in '../outside','server/../outside','data/key','public/a:stream','tools//file','server/a.','server/a\b','package.json',''){
    $copy=$files.Clone()
    if($bad){$copy[-1]=@{path=$bad;sha256=$files[0].sha256}}else{$copy=$files[1..6]}
    @{files=$copy;dirty=$false;version='1.0.0'}|ConvertTo-Json -Depth 4|Set-Content -LiteralPath $manifest
    Blocked "bad manifest $bad"
}
[IO.File]::WriteAllBytes($manifest,$original)
$task.State='Ready'
$script:runningProcess=$true
Blocked 'running process before marker'
$script:runningProcess=$false
$task.State='Running'
$script:swap=$true
Blocked 'changed ownership after idle'
$script:swap=$false
$task.Actions[0].Execute=$node
$task.Actions[0].Arguments+=' extra'
Blocked 'foreign action'
$task.Actions[0].Arguments=$action.Arguments
$rule.Program='elsewhere'
Blocked 'foreign firewall'
$rule.Program=$node
$script:idle=$false
Blocked 'active work'
if(!$script:diagnosed){throw 'Missing work diagnosis'}
$script:idle=$true
$wrong=$false
try{Invoke-FlytimpRemoval $Root $true ($Root.ToUpperInvariant()) $false}catch{$wrong=$true}
if(!$wrong){throw 'Accepted wrong confirmation'}
AssertUntouched
$link=Join-Path $Root 'runtime/link'
$kind=if($env:OS -eq 'Windows_NT'){'Junction'}else{'SymbolicLink'}
$null=New-Item -ItemType $kind -Path $link -Target (Join-Path $Root 'server')
Blocked 'linked directory'
try{Remove-FlytimpFile (Join-Path $link 'foreign.txt');throw 'Late link accepted'}catch{if($_.Exception.Message -ne 'Removal stopped.'){throw}}
[IO.Directory]::Delete($link)
$id='11111111-1111-1111-1111-111111111111'
$op=Join-Path $Root "data\private\platform-updates\$id"
$request=Join-Path $op 'request.json'
function Extra($Name,$Exe,$Arguments){
    [pscustomobject]@{TaskName=$Name;TaskPath='\';Principal=@{UserId='SYSTEM'};State='Ready';Actions=@(@{WorkingDirectory=$Root;Execute=$Exe;Arguments=$Arguments})}
}
$update=Extra 'FLYTIMP-PlatformUpdate' $node ('"'+(Join-Path $Root 'tools\platform-update-worker.mjs')+'" install "'+$request+'"')
$recover=Extra 'FLYTIMP-PlatformRecovery' (Join-Path $PSHOME 'powershell.exe') ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+(Join-Path $op 'runner\powershell\Invoke-ConsoleRecovery.ps1')+'" -Root "'+$Root+'" -OperationId '+$id)
$monitor=Extra "FLYTIMP-UpdateMonitor-$id" $node ('"'+(Join-Path $op 'runner\tools\platform-update-monitor.mjs')+'" serve "'+$request+'"')
$foreign=Extra ('FLYTIMP-UpdateMonitor-'+('2'*36)) 'other' 'foreign'
if((Get-FlytimpDiskRoot ($Root.ToUpperInvariant())) -cne $Root){throw 'Folder spelling lost'}
foreach($job in $update,$recover,$monitor){
    $saved=$job.Actions[0].Arguments
    $job.Actions[0].Arguments=$saved.ToUpperInvariant()
    if(Get-FlytimpMaintenanceId $job $Root $node){throw 'Inexact maintenance arguments'}
    $job.Actions[0].Arguments=$saved
}
# Setup was given the folder in another letter case: still ours, with that exact spelling only.
$other=$Root.Substring(0,1)+$Root.Substring(1).ToUpperInvariant()
$script:monitorRoot=$other
foreach($job in $update,$recover,$monitor){
    $saved=$job.Actions[0].Arguments
    $job.Actions[0].WorkingDirectory=$other
    if(Get-FlytimpMaintenanceId $job $Root $node){throw 'Mixed spelling accepted'}
    $job.Actions[0].Arguments=$saved.Replace($Root,$other)
    if((Get-FlytimpMaintenanceId $job $Root $node) -ne $id){throw 'Own task called foreign'}
}
$script:extras=@($update,$recover,$monitor,$foreign)
foreach($job in $update,$recover){$job.State='Running';Blocked 'active maintenance';$job.State='Ready'}
$task.State='Ready'
$script:runningProcess=$true
Blocked 'idle monitor cannot account for a running process'
$script:runningProcess=$false
$task.State='Running'
# A process that outlives its stopped task keeps the task registered and every file in place.
$held=$script:extras
$script:extras=@()
$script:runningProcess=$true
function Start-Sleep {}
$outlived=$false
try{Invoke-FlytimpRemoval $Root $false '' $false}catch{if($_.Exception.Message -ne 'Removal stopped.'){throw};$outlived=$true}
if(!$outlived -or !$script:task -or !$script:rule -or $script:changes -ne 1){throw 'Running application ignored'}
if((Get-Content -Raw -LiteralPath (Join-Path $Root '.flytimp-removing.json')|ConvertFrom-Json).stopped){throw 'Marker binds too early'}
$script:runningProcess=$false
$script:extras=$held
$script:changes=0
$task.State='Running'
[IO.File]::Delete((Join-Path $Root 'data/private/install-state.json'))
[IO.File]::SetAttributes((Join-Path $Root 'server/index.js'),[IO.FileAttributes]::ReadOnly)
Invoke-FlytimpRemoval $Root $false '' $false
Invoke-FlytimpRemoval $Root $false '' $false
if(($script:removed|Sort-Object) -join ',' -ne ((@($update.TaskName,$recover.TaskName,$monitor.TaskName)|Sort-Object) -join ',')){throw 'Maintenance tasks'}
$script:extras=@()
if(!$script:monitorStopped){throw 'Monitor helper skipped'}
if($script:changes -ne 3){throw 'Expected task stop, unregister and firewall removal'}
foreach($name in 'server/foreign.txt','data/factory.sqlite','release-manifest.json'){
    if(!(Test-Path -LiteralPath (Join-Path $Root $name))){throw "Lost $name"}
}
foreach($name in 'runtime','node_modules','server/index.js','powershell/Remove-Platform.ps1'){
    if(Test-Path -LiteralPath (Join-Path $Root $name)){throw "Left $name"}
}
$cert=@{FriendlyName='FLYTIMP lab HTTPS';Thumbprint='ABC'}
if(!(Test-FlytimpLabCertificate Lab ABC $cert) -or (Test-FlytimpLabCertificate Store ABC $cert) -or
    (Test-FlytimpLabCertificate Pfx ABC $cert) -or (Test-FlytimpLabCertificate Lab DEF $cert)){throw 'Certificate ownership'}
$cert.FriendlyName='Personal'
if(Test-FlytimpLabCertificate Lab ABC $cert){throw 'Foreign certificate'}

$null=[IO.Directory]::CreateDirectory((Join-Path $Root 'runtime/empty'))
$null=[IO.Directory]::CreateDirectory((Join-Path $Root 'node_modules'))
$deep=Join-Path $Root 'data/packages'
[IO.Directory]::Move((Join-Path $Sandbox 'deep'),$deep)
$link=Join-Path $deep 'kept-link'
$null=New-Item -ItemType $kind -Path $link -Target (Join-Path $Root 'server')
Invoke-FlytimpRemoval $Root $false '' $true
[IO.Directory]::Delete($link)
$script:noCheck=$true
Invoke-FlytimpRemoval $Root $true $Root $false
if(Test-Path -LiteralPath (Join-Path $Root 'data')){throw 'Later deletion failed'}
$script:noCheck=$false
$null=AddFile 'data/factory.sqlite'
$null=AddFile 'data/private/install-state.json'
@{status='completed';dnsName='example.org';port=8443;version='1.0.0';certificateMode='Store'}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $Root 'data/private/install-state.json')
# Recreate the release under the same test parent and interrupt after shutdown.
foreach($file in $files){$null=AddFile $file.path}
$null=AddFile 'runtime/node-v24.14.0-win-x64/node.exe'
[IO.File]::WriteAllText((Join-Path $Root 'package-lock.json'),'local change')
$script:interrupt=$true
try{Invoke-FlytimpRemoval $Root $true $Root $false;throw 'Expected interruption'}
catch{if($_.Exception.Message -ne 'Simulated interruption'){throw}}
$script:interrupt=$false
function ExpectStop([scriptblock]$Operation){
    try{& $Operation;throw 'Expected removal to stop'}catch{if($_.Exception.Message -ne 'Removal stopped.'){throw}}
}
$marker=Join-Path $Root '.flytimp-removing.json'
$record=[IO.File]::ReadAllBytes($marker)
$badState=Get-Content -LiteralPath $marker -Raw|ConvertFrom-Json
$badState.root=$Sandbox
Save-FlytimpRemovalState $marker $badState
ExpectStop {Invoke-FlytimpRemoval $Root $true $Root $false}
[IO.File]::WriteAllBytes($marker,$record)
[IO.File]::AppendAllText($manifest,' ')
ExpectStop {Invoke-FlytimpRemoval $Root $true $Root $false}
[IO.File]::WriteAllBytes($manifest,$original)
$script:runningProcess=$true
ExpectStop {Invoke-FlytimpRemoval $Root $true $Root $false}
$script:runningProcess=$false
$script:extras=@($update)
ExpectStop {Invoke-FlytimpRemoval $Root $true $Root $false}
$script:extras=@()
try{Invoke-FlytimpRemoval $Root $false '' $false;throw 'Accepted incomplete data'}catch{if($_.Exception.Message -ne 'Removal stopped.'){throw}}
[IO.File]::Delete((Join-Path $Root 'tools/verify-installation.mjs'))
Invoke-FlytimpRemoval $Root $true $Root $false
if(Test-Path -LiteralPath (Join-Path $Root 'data')){throw 'Confirmed data remained'}
if([IO.File]::ReadAllText((Join-Path $Root 'package-lock.json')) -ne 'local change'){throw 'Changed file removed'}
if(@(Get-ChildItem -LiteralPath $Root -Force -Filter '.flytimp-removing*').Count){throw 'Marker remained'}
# Without foreign files the folder disappears together with the data.
[IO.Directory]::Delete($Root,$true)
foreach($file in $files){$null=AddFile $file.path}
# Empty folders of a former release go with a complete removal, but not beside a foreign file.
foreach($name in 'docs/former/deep','server/former'){$null=[IO.Directory]::CreateDirectory((Join-Path $Root $name))}
@{files=$files;dirty=$false;version='1.0.0'}|ConvertTo-Json -Depth 4|Set-Content -LiteralPath (Join-Path $Root 'release-manifest.json')
$null=AddFile 'runtime/node-v24.14.0-win-x64/node.exe'
$null=AddFile 'data/private/install-state.json'
@{status='completed';dnsName='example.org';port=8443;version='1.0.0';certificateMode='Store'}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $Root 'data/private/install-state.json')
$script:noCheck=$true
$release=Join-Path $Sandbox 'release'
$null=[IO.Directory]::CreateDirectory($release)
[IO.File]::Move($manifest,(Join-Path $release 'release-manifest.json'))
$receipt=Join-Path $Root 'data/private/install-state.json'
$bytes=[IO.File]::ReadAllBytes($receipt)
@{status='failed';dnsName='example.org';port=8443;version='2.0.0';certificateMode='Store'}|ConvertTo-Json|Set-Content -LiteralPath $receipt
try{Invoke-FlytimpRemoval $Root $true $Root $false $release;throw 'Accepted wrong release'}catch{if($_.Exception.Message -ne 'Removal stopped.'){throw}}
foreach($port in 'text',$null,0,70000){
    @{status='failed';dnsName='example.org';port=$port;version='1.0.0';certificateMode='Store'}|ConvertTo-Json|Set-Content -LiteralPath $receipt
    try{$null=Read-FlytimpInstallState $Root;throw 'Accepted port'}catch{if($_.Exception.Message -notlike 'Invalid setup receipt*'){throw}}
}
[IO.File]::WriteAllBytes($receipt,$bytes)
$null=AddFile 'server/foreign.txt'
Invoke-FlytimpRemoval $Root $true $Root $true $release
$kept=Get-FlytimpRemovalFiles $Root $true $release $null
if(!($kept.Unknown -like '*former') -or ($kept.Dirs -like '*former*')){throw 'Folder beside a foreign file not kept'}
[IO.File]::Delete((Join-Path $Root 'server/foreign.txt'))
# A soft hyphen is invisible to a linguistic comparison.
$similar=Join-Path $Root ('do'+[char]0xAD+'cs')
$null=[IO.Directory]::CreateDirectory($similar)
if((Get-FlytimpRemovalFiles $Root $true $release $null).Dirs -like '*former*'){throw 'Similar folder name accepted'}
[IO.Directory]::Delete($similar)
$similar=Join-Path $Root ('release'+[char]0xAD+'-manifest.json')
[IO.File]::WriteAllText($similar,'fixture')
if((Get-FlytimpRemovalFiles $Root $true $release $null).Dirs -like '*former*'){throw 'Similar file name overlooked'}
[IO.File]::Delete($similar)
$similar=Join-Path $Root ('run'+[char]0xAD+'time')
$null=[IO.Directory]::CreateDirectory($similar)
[IO.File]::WriteAllText((Join-Path $similar 'keep.txt'),'fixture')
if((Get-FlytimpRemovalFiles $Root $true $release $null).Files -like '*keep.txt'){throw 'Similar runtime folder accepted'}
[IO.Directory]::Delete($similar,$true)
if((Get-FlytimpRemovalFiles $Root $false $release $null).Dirs -like '*former*'){throw 'Folder removed without the data'}
$partial=Join-Path $Root 'server/index.js'
[IO.File]::WriteAllText($partial,'short')
$preview=Invoke-FlytimpRemoval $Root $true $Root $true $release 6>&1|Out-String -Width 4096
if($preview -notmatch 'half-copied installation file: .*index.js'){throw 'Partial file not identified'}
[IO.File]::WriteAllText($partial,'fixture')
Invoke-FlytimpRemoval $Root $true $Root $false $release
if(Test-Path -LiteralPath $Root){throw 'Empty installation folder remained'}
$null=[IO.Directory]::CreateDirectory($Root)
$marker=Join-Path $Root '.flytimp-removing.json'
@{root=$Root;version='1.0.0';digest=('a'*64);deleteData=$true;stopped=$true}|ConvertTo-Json|Set-Content -LiteralPath $marker -Encoding UTF8
ExpectStop {Invoke-FlytimpRemoval $Root $true $Sandbox $false $release}
Invoke-FlytimpRemoval $Root $true $Root $false $release
if(Test-Path -LiteralPath $Root){throw 'Marker-only folder remained'}
function CaptureError($message){
    try{throw $message}catch{return (Show-FlytimpRemovalError $Root $_ 6>&1|Out-String -Width 4096)}
}
if((CaptureError 'Cannot read the setup receipt. Check the installation folder.') -notmatch 'install-state.json'){throw 'Missing receipt path'}
if((CaptureError 'Update status task belongs to another operation or installation.') -notmatch 'Update status task belongs'){throw 'Missing helper error'}
if((CaptureError 'Update status task belongs to another operation or installation. secret') -match 'secret'){throw 'Unsafe diagnostic'}

# An uncommitted shutdown must not bind the next run to an older release or mode.
$null=[IO.Directory]::CreateDirectory($Root)
[IO.File]::WriteAllBytes($manifest,$original)
$stale=[pscustomobject]@{root=$Root;version='0.1.0';digest=('b'*64);deleteData=$true;stopped=$false}
Save-FlytimpRemovalState $marker $stale
$temp=$marker+'.'+[guid]::NewGuid().ToString()
[IO.File]::WriteAllText($temp,'partial')
[IO.File]::WriteAllText($marker+'.other','foreign')
Invoke-FlytimpRemoval $Root $false '' $false
if([IO.File]::Exists($temp) -or [IO.File]::Exists($marker) -or ![IO.File]::Exists($marker+'.other')){throw 'Wrong marker cleanup'}
[IO.File]::Delete($marker+'.other')
[IO.File]::Delete($manifest)
$empty=ExpectStop {Invoke-FlytimpRemoval $Root $true $Root $false $release} 6>&1|Out-String -Width 4096
if($empty -notmatch 'Delete it by hand'){throw 'Missing empty folder guidance'}
[IO.Directory]::Delete($Root)

# Simulate interruption immediately before each file and directory removal.
$script:realFile=(Get-Command Remove-FlytimpFile).ScriptBlock
$script:realDir=(Get-Command Remove-FlytimpEmptyFolder).ScriptBlock
function BeforeDelete {
    if($script:cut -gt 0){$script:cut--;if(!$script:cut){throw 'cut'}}
}
function Remove-FlytimpFile($Path){BeforeDelete;& $script:realFile $Path}
function Remove-FlytimpEmptyFolder($Path){
    BeforeDelete
    if($script:locked -and $Path.EndsWith('server')){return}
    & $script:realDir $Path
}
foreach($purge in $false,$true){
    for($step=1;$step -le 30;$step++){
        $Root=Join-Path $Sandbox "case-$purge-$step"
        if(Test-Path -LiteralPath $Root){throw 'Unexpected fixture'}
        foreach($file in $files){$null=AddFile $file.path}
        $null=AddFile 'runtime/bin/node.exe'
        $null=AddFile 'node_modules/pkg/lib.js'
        $null=AddFile 'data/private/key'
        [IO.File]::WriteAllBytes((Join-Path $Root 'release-manifest.json'),$original)
        $script:cut=$step
        $interrupted=$false
        try{Invoke-FlytimpRemoval $Root $purge $Root $false $release 6>$null}
        catch{if($_.Exception.Message -ne 'cut'){throw};$interrupted=$true}
        if($interrupted){
            if(![IO.Directory]::GetFileSystemEntries($Root).Length){
                ExpectStop {Invoke-FlytimpRemoval $Root $purge $Root $false $release}
                [IO.Directory]::Delete($Root)
            }else{Invoke-FlytimpRemoval $Root $purge $Root $false $release 6>$null}
        }
        if($purge){
            if([IO.Directory]::Exists($Root)){throw "Retry left files at step $step"}
        }elseif(([IO.Directory]::GetFileSystemEntries($Root).Length -ne 2) -or
            ![IO.File]::Exists((Join-Path $Root 'data/private/key')) -or ![IO.File]::Exists((Join-Path $Root 'release-manifest.json'))){throw "Wrong retention at step $step"}
        if(!$interrupted){break}
    }
    if($step -gt 30){throw 'Did not reach last deletion'}
}
$Root=Join-Path $Sandbox 'locked'
$script:cut=0
$script:locked=$true
$null=AddFile 'server/index.js'
[IO.File]::WriteAllBytes((Join-Path $Root 'release-manifest.json'),$original)
$left=ExpectStop {Invoke-FlytimpRemoval $Root $true $Root $false} 6>&1|Out-String -Width 4096
if($left -notmatch 'Folder remains: .*server' -or $left -match 'removal complete'){throw 'Incorrect final status'}
$script:locked=$false
Invoke-FlytimpRemoval $Root $true $Root $false
if([IO.Directory]::Exists($Root)){throw 'Retry left locked folder'}
Write-Output 'REMOVAL_PASSED'
