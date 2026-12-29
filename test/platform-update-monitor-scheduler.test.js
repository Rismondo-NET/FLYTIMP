import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';

function run(mode) {
  const root = tempDir('flytimp-monitor-scheduler-'),
    operationId = '11111111-1111-4111-8111-111111111111',
    directory = join(root, 'data/private/platform-updates', operationId),
    module = join(directory, 'runner/tools/platform-update-monitor.mjs'),
    harness = join(root, 'scheduler.ps1');
  mkdirSync(dirname(module), { recursive: true });
  writeFileSync(join(directory, 'request.json'), '{}');
  writeFileSync(
    module,
    `import{existsSync,unlinkSync,appendFileSync}from'node:fs';import{dirname,join}from'node:path';const directory=dirname(process.argv[3]),flag=join(directory,'running');appendFileSync(join(directory,'cli.txt'),process.argv[2]+'\\n');if(process.argv[2]==='check')console.log(JSON.stringify({running:existsSync(flag)}));else if(process.argv[2]==='stop'){if(existsSync(join(directory,'refuse-stop')))process.exit(7);if(existsSync(flag))unlinkSync(flag)}else throw Error('Unexpected monitor CLI action');`,
  );
  writeFileSync(
    harness,
    `param($Support,$Root,$Node,$Mode)
$ErrorActionPreference='Stop'
. $Support
$operationId='${operationId}'
$global:MonitorFixtureDirectory=Join-Path $Root 'data/private/platform-updates/${operationId}'
$global:MonitorFixtureFlag=Join-Path $global:MonitorFixtureDirectory 'running'
$global:MonitorFixtureCalls=New-Object 'Collections.Generic.List[string]'
$global:MonitorFixtureTask=$null
function Assert($Condition,$Message){if(-not $Condition){throw $Message}}
function Refuses($Work){$refused=$false;try{& $Work}catch{Assert ($_ -match 'belongs to another') 'Wrong refusal';$refused=$true};Assert $refused 'Foreign monitor task was accepted'}
function Get-ScheduledTask {param($TaskName,$TaskPath,$ErrorAction) if($global:MonitorFixtureTask){$global:MonitorFixtureTask.State=$(if(Test-Path -LiteralPath $global:MonitorFixtureFlag){'Running'}else{'Ready'})};return $global:MonitorFixtureTask}
function New-ScheduledTaskAction {param($Execute,$Argument,$WorkingDirectory) [pscustomobject]@{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory}}
function New-ScheduledTaskPrincipal {param($UserId,$LogonType,$RunLevel) [pscustomobject]@{UserId=$UserId;LogonType=$LogonType;RunLevel=$RunLevel}}
function New-ScheduledTaskSettingsSet {param($ExecutionTimeLimit,$MultipleInstances,[switch]$Hidden) [pscustomobject]@{ExecutionTimeLimit=$ExecutionTimeLimit;MultipleInstances=$MultipleInstances;Hidden=[bool]$Hidden}}
function Register-ScheduledTask {
    param($TaskName,$TaskPath,$Action,$Principal,$Settings,$Description,[switch]$Force)
    Assert (-not $Force -and -not $global:MonitorFixtureTask) 'Foreign task could be overwritten'
    Assert ($TaskName -eq ('FLYTIMP-UpdateMonitor-'+$operationId) -and $TaskPath -eq '\\') 'Monitor task was not operation scoped'
    Assert ($Principal.UserId -eq 'SYSTEM' -and $Principal.LogonType -eq 'ServiceAccount' -and $Principal.RunLevel -eq 'Highest' -and $Settings.Hidden -and $Settings.ExecutionTimeLimit -eq [TimeSpan]::Zero -and $Settings.MultipleInstances -eq 'IgnoreNew') 'Monitor task not independent and persistent'
    $global:MonitorFixtureTask=[pscustomobject]@{Actions=@($Action);Principal=$Principal;TaskPath=$TaskPath;State='Ready'}
    $global:MonitorFixtureCalls.Add('register')
}
function Enable-ScheduledTask {param($TaskName,$TaskPath) $global:MonitorFixtureCalls.Add('enable')}
function Start-ScheduledTask {param($TaskName,$TaskPath) $global:MonitorFixtureCalls.Add('start');[IO.File]::WriteAllText($global:MonitorFixtureFlag,'yes')}
function Unregister-ScheduledTask {param($TaskName,$TaskPath,[switch]$Confirm) Assert (-not(Test-Path -LiteralPath $global:MonitorFixtureFlag)) 'Live monitor task was removed';$global:MonitorFixtureCalls.Add('unregister');$global:MonitorFixtureTask=$null}
function Stop-ScheduledTask {throw 'No scheduled task may be force stopped'}
function Stop-Process {throw 'No process may be killed'}
function Start-Process {throw 'Monitor must not be an updater descendant'}
function Start-Sleep {param($Seconds,$Milliseconds)}
function MatchingTask {
    $monitor=Get-FlytimpUpdateMonitor $Root $operationId
    [pscustomobject]@{Actions=@([pscustomobject]@{Execute=$Node;Arguments=('"'+$monitor.Script+'" serve "'+$monitor.Request+'"');WorkingDirectory=$Root});Principal=[pscustomobject]@{UserId='SYSTEM'};TaskPath='\\';State='Ready'}
}
if($Mode -eq 'foreign'){
    foreach($field in @('root','node','action','principal','path','multiple')){
        $global:MonitorFixtureTask=MatchingTask
        switch($field){
            'root'{$global:MonitorFixtureTask.Actions[0].WorkingDirectory=Split-Path $Root -Parent}
            'node'{$global:MonitorFixtureTask.Actions[0].Execute=Join-Path $Root 'foreign-node.exe'}
            'action'{$global:MonitorFixtureTask.Actions[0].Arguments+=' other-request.json'}
            'principal'{$global:MonitorFixtureTask.Principal.UserId='BUILTIN\\Users'}
            'path'{$global:MonitorFixtureTask.TaskPath='\\foreign\\'}
            'multiple'{$global:MonitorFixtureTask.Actions+=@($global:MonitorFixtureTask.Actions[0])}
        }
        Refuses {Start-FlytimpUpdateMonitor -Root $Root -Node $Node -OperationId $operationId}
        Refuses {Stop-FlytimpUpdateMonitor -Root $Root -Node $Node -OperationId $operationId}
    }
    Assert ($global:MonitorFixtureCalls.Count -eq 0 -and -not(Test-Path -LiteralPath (Join-Path $global:MonitorFixtureDirectory 'cli.txt'))) 'Foreign task was controlled'
}elseif($Mode -eq 'legacy'){
    Start-FlytimpUpdateMonitor -Root $Root -Node 'missing-node.exe' -OperationId ''
    Stop-FlytimpUpdateMonitor -Root $Root -Node 'missing-node.exe' -OperationId ''
    Remove-Item -LiteralPath (Join-Path $global:MonitorFixtureDirectory 'request.json')
    Start-FlytimpUpdateMonitor -Root $Root -Node 'missing-node.exe' -OperationId $operationId
    Stop-FlytimpUpdateMonitor -Root $Root -Node 'missing-node.exe' -OperationId $operationId
    [IO.File]::WriteAllText((Join-Path $global:MonitorFixtureDirectory 'request.json'),'{}')
    Remove-Item -LiteralPath (Join-Path $global:MonitorFixtureDirectory 'runner/tools/platform-update-monitor.mjs')
    Start-FlytimpUpdateMonitor -Root $Root -Node 'missing-node.exe' -OperationId $operationId
    Stop-FlytimpUpdateMonitor -Root $Root -Node 'missing-node.exe' -OperationId $operationId
    Assert ($global:MonitorFixtureCalls.Count -eq 0) 'Legacy operation registered a monitor'
}else{
    if($Mode -ne 'create'){$global:MonitorFixtureTask=MatchingTask}
    if($Mode -in @('running','refuse-stop')){[IO.File]::WriteAllText($global:MonitorFixtureFlag,'yes')}
    Start-FlytimpUpdateMonitor -Root $Root -Node $Node -OperationId $operationId
    Assert (Test-Path -LiteralPath $global:MonitorFixtureFlag) 'Monitor did not become ready'
    if($Mode -eq 'refuse-stop'){
        [IO.File]::WriteAllText((Join-Path $global:MonitorFixtureDirectory 'refuse-stop'),'yes')
        $refused=$false;try{Stop-FlytimpUpdateMonitor -Root $Root -Node $Node -OperationId $operationId}catch{Assert ($_ -match 'could not be stopped safely') 'Wrong CLI refusal';$refused=$true}
        Assert ($refused -and $global:MonitorFixtureTask -and (Test-Path -LiteralPath $global:MonitorFixtureFlag) -and $global:MonitorFixtureCalls.Count -eq 0) 'Unverifiable live monitor was changed'
    }else{
        Stop-FlytimpUpdateMonitor -Root $Root -Node $Node -OperationId $operationId
        Assert (-not $global:MonitorFixtureTask -and -not(Test-Path -LiteralPath $global:MonitorFixtureFlag)) 'Owned task was not cleaned up'
        $expected=switch($Mode){'create'{'register,enable,start,unregister'}'ready'{'enable,start,unregister'}'running'{'unregister'}}
        Assert (($global:MonitorFixtureCalls -join ',') -eq $expected) 'Wrong independent scheduler lifecycle'
    }
}
Write-Output 'INDEPENDENT_MONITOR_TASK_PASSED'
`,
  );
  return spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      harness,
      resolve('powershell/Platform-UpdateSupport.ps1'),
      root,
      process.execPath,
      mode,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
}

for (const mode of ['create', 'ready', 'running', 'foreign', 'legacy', 'refuse-stop'])
  test(`independent monitor scheduler: ${mode}`, { skip: process.platform !== 'win32' }, () => {
    const result = run(mode);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /INDEPENDENT_MONITOR_TASK_PASSED/);
  });
