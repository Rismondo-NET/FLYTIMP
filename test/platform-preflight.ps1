$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '../powershell/Platform-InstallSupport.ps1')
function Assert($condition,$message){if(-not $condition){throw $message}}
$options=@{Root='D:\Console';DnsName='console.example.com';Port=8443;CertificateMode='Lab';Version='1.0'}
$facts=@{Configured=$true;Admin=$false;Desktop64=$false;Build=19045;Server=$false;Free=9GB;Folder='foreign';Task='foreign';Listeners=@(@{Name='other';Id=123;Own=$false});Resolved=$false;Downloads=@(@{Host='required';Required=$true;Reachable=$false},@{Host='cached';Required=$false;Reachable=$false})}
function Check {Get-FlytimpInstallChecks @options -Facts $facts}
$rows=Check
Assert ((($rows | Where-Object state -eq blocked).id -join ',') -eq 'admin,shell,windows,disk,folder,task,port,required') 'Missing combined blockers'
Assert ((($rows | Where-Object state -eq warning).id -join ',') -eq 'dns,cached') 'Warning blocked setup'
Assert (($rows | Where-Object id -eq port).observed -match '8443.*other.*123') 'Listener details missing'
$facts.Admin=$facts.Desktop64=$facts.Server=$true
$facts.Build=20348;$facts.Free=10GB;$facts.Downloads=@();$facts.Folder='interrupted';$facts.Task='own'
$facts.State=@{status='failed';version='1.0';dnsName=$options.DnsName;port=8443;certificateMode='Lab'}
$facts.Listeners=@(@{Name='node';Id=45;Own=$true})
Assert (-not ((Check) | Where-Object state -eq blocked)) 'Legacy receipt blocked'
Assert (Test-FlytimpRetryListener $facts { $true }) 'Idle restart refused'
Assert (-not (Test-FlytimpRetryListener $facts { $false })) 'Busy restart allowed'
foreach($key in 'Task','Folder','Listeners'){
    $copy=$facts.Clone();$copy[$key]='foreign'
    if($key -eq 'Listeners'){$copy.Listeners=$facts.Listeners+$facts.Listeners}
    Assert (-not (Test-FlytimpRetryListener $copy {throw 'Unexpected idle probe'})) 'Unsafe restart'
}
$facts.State.status='completed'
Assert (-not (Test-FlytimpRetryListener $facts {throw 'Unexpected idle probe'})) 'Completed restart'
$facts.State.status='installing';$facts.State.version='0.9'
$row=Check | Where-Object id -eq folder
Assert ($row.state -eq 'blocked' -and $row.observed -match '0.9.*console.example.com.*8443.*Lab') 'Missing recorded settings'
Assert ($row.nextStep -notmatch 'new') 'A new folder is refused because of the startup task'
$facts.Configured=$false
Assert ((Check | Where-Object id -eq folder).state -eq 'warning') 'A setup that stopped early refuses the next release'
$options.Port=9443
Assert ((Check | Where-Object id -eq folder).state -eq 'warning') 'A setup that stopped early refuses another port'
$options.Port=8443;$facts.Configured=$true
$facts.State.version='1.0';$options.CertificateMode='Store'
Assert ((Check | Where-Object id -eq folder).state -eq 'blocked') 'Changed mode accepted'
$facts.Listeners=@(@{Name='other';Id=9;Own=$false})
Assert ((Check | Where-Object id -eq port).nextStep -match 'Free the port') 'Contradictory advice for the recorded port'
$facts.State.version='1.0';$facts.Task='none';$facts.Folder='new';$facts.Listeners=@()
foreach($build in 20348,25398,26100,22631){
    $facts.Build=$build;$facts.Server=$build -ne 22631
    Assert ((Check | Where-Object id -eq windows).state -eq 'passed') "Unsupported build $build"
}
foreach($folder in 'installed','foreign','unknown'){
    $facts.Folder=$folder
    Assert ((Check | Where-Object id -eq folder).state -eq 'blocked') "Unsafe folder $folder"
}
$absent=Join-Path $PSScriptRoot 'absent-fixture'
# The real answer depends on what is installed on the computer.
$providers=@()
function Get-PackageProvider {$providers}
$plan=@(Get-FlytimpDownloadPlan $absent $absent $false)
foreach($expected in 'nodejs.org','github.com','api.github.com','raw.githubusercontent.com','cdn.oneget.org','www.powershellgallery.com'){
    Assert ($expected -in $plan.Host) "Missing download host $expected"
}
$providers=@([pscustomobject]@{Version=[version]'2.8.5.208'})
Assert ('cdn.oneget.org' -notin (Get-FlytimpDownloadPlan $absent $absent $false).Host) 'The installed package provider is downloaded again'
Assert ((Get-FlytimpDownloadPlan $absent $absent $true).Count -eq 2) 'SkipRuntime still requires packaging tools'
Assert (-not (Test-Path -LiteralPath $absent)) 'Preflight changed the destination'

# Exercise the path comparison with simulated Windows observations only.
. (Join-Path $PSScriptRoot '../powershell/Platform-Identity.ps1')
$fixtureNode=Join-Path $absent 'runtime\node-v24.14.0-win-x64\node.exe'
$fixtureAction=[pscustomobject]@{
    Execute=$fixtureNode
    WorkingDirectory=$absent
    Arguments='"'+(Join-Path $absent 'server\index.js')+'"'
}
function Read-FlytimpInstallState {return @{status='failed'}}
function Get-ScheduledTask($TaskName){
    if(-not $TaskName -or $TaskName -eq 'FLYTIMP'){
        [pscustomobject]@{TaskName='FLYTIMP';TaskPath='\';Actions=@($fixtureAction);State='Running'}
    }
}
function Get-NetTCPConnection {[pscustomobject]@{LocalPort=8443;State='Listen';OwningProcess=71}}
function Get-Process($Id){[pscustomobject]@{ProcessName='node';Path=$listenerPath;Id=$Id}}
$listenerPath=$fixtureNode
$localFacts=Get-FlytimpLocalFacts $absent $PSScriptRoot 8443
Assert (Test-FlytimpRetryListener $localFacts {$true}) 'Expected an exact listener and task match'
$listenerPath=Join-Path $PSScriptRoot 'node.exe'
$localFacts=Get-FlytimpLocalFacts $absent $PSScriptRoot 8443
Assert (-not (Test-FlytimpRetryListener $localFacts {throw 'Wrong executable'})) 'Foreign node.exe matched'
$listenerPath=$fixtureNode
$fixtureAction.Arguments='other.js'
$localFacts=Get-FlytimpLocalFacts $absent $PSScriptRoot 8443
Assert (-not (Test-FlytimpRetryListener $localFacts {throw 'Wrong task'})) 'Foreign task matched'
# A setup interrupted in another folder owns the task. The answer names that folder.
$localFacts=Get-FlytimpLocalFacts (Join-Path $PSScriptRoot 'second-fixture') $PSScriptRoot 8443
$copy=$facts.Clone();foreach($key in 'Task','TaskName','TaskOwner','TaskOwnerGone','TaskNote'){$copy[$key]=$localFacts[$key]}
$row=Get-FlytimpInstallChecks @options -Facts $copy | Where-Object id -eq task
Assert ($row.state -eq 'blocked' -and $row.observed -match 'FLYTIMP belongs to .*absent-fixture' -and $row.nextStep -match 'that folder') 'Owner of the startup task is not named'
# Its folder was deleted. Choosing that folder again replaces the old task.
Assert ($row.observed -match 'no longer exists') 'Deleted folder not named'
$fixtureAction.Arguments='"'+(Join-Path $absent 'server\index.js')+'"'
$copy.Folder='new';$copy.Task=(Get-FlytimpLocalFacts $absent $PSScriptRoot 8443).Task
$row=Get-FlytimpInstallChecks @options -Facts $copy | Where-Object id -eq task
Assert ($row.state -eq 'passed' -and $row.observed -match 'replaces it') 'Old task of a deleted folder blocks setup'
$facts.Folder='interrupted';$options.CertificateMode='Lab'
$facts.State.allowedNetworks=@('192.0.2.0/24');$facts.State.ipAddress='192.0.2.10'
$row=Check | Where-Object id -eq folder
# A mistyped network must stay correctable: every run writes the firewall rule again.
Assert ($row.state -eq 'warning' -and $row.observed -match '192.0.2.0/24.*192.0.2.10') 'Recorded scope missing or binding'
foreach($status in 200,302,403,404,405){Assert (Test-FlytimpHostAnswer $status) "Answer $status blocked setup"}
foreach($status in 407,502,503,504){Assert (-not (Test-FlytimpHostAnswer $status)) "Gateway answer $status accepted"}
