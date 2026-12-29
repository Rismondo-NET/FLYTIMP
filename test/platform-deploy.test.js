import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';

test(
  'Windows deployment verifies startup and restores application/database after failed health check',
  { skip: process.platform !== 'win32' },
  () => {
    for (const failHealth of [true, false, 'rollback', 'restart', 'startup-timeout']) {
      const failRollback = failHealth === 'rollback';
      const failRestart = failHealth === 'restart',
        startupTimeout = failHealth === 'startup-timeout',
        healthFails = failHealth === true || failRollback;
      const directory = tempDir('flytimp-deploy-'),
        root = join(directory, 'installed'),
        stage = join(directory, 'stage'),
        runner = join(directory, 'runner'),
        operationId = '11111111-1111-4111-8111-111111111111';
      const put = (base, path, content) => {
        mkdirSync(dirname(join(base, path)), { recursive: true });
        writeFileSync(join(base, path), content);
      };
      put(root, 'package.json', JSON.stringify({ type: 'module', version: '0.31.0' }));
      put(root, 'public/index.html', 'old platform');
      put(root, 'data/private/server.json', JSON.stringify({ port: 54321 }));
      const operationPath = `data/private/platform-updates/${operationId}`;
      put(root, `${operationPath}/request.json`, JSON.stringify({ root, operationId }));
      put(
        root,
        `${operationPath}/runner/tools/platform-update-monitor.mjs`,
        `import {existsSync,appendFileSync,unlinkSync} from 'node:fs';import{join,dirname}from'node:path';const directory=dirname(process.argv[3]),flag=join(directory,'monitor-running');if(process.argv[2]==='check')console.log(JSON.stringify({running:existsSync(flag)}));else if(process.argv[2]==='stop'){if(existsSync(flag)){unlinkSync(flag);appendFileSync(join(directory,'lifecycle.jsonl'),'monitor stopped\\n')}}else throw Error('Unexpected CLI action');`,
      );
      put(
        root,
        `data/private/platform-updates/${operationId}/state.json`,
        JSON.stringify({
          operationId,
          phase: 'installing',
          message: 'Waiting for the independent task.',
        }),
      );
      put(root, 'server/index.js', 'old source');
      const db = new DatabaseSync(join(root, 'data/factory.sqlite'));
      db.exec(
        'CREATE TABLE records(kind TEXT,body TEXT); INSERT INTO records VALUES(\'tenant\',\'{"id":"fixture"}\')',
      );
      db.close();
      const contents = {
        'package.json': JSON.stringify({ type: 'module', version: '0.32.0' }),
        'public/index.html': 'new platform',
        'server/index.js': `import {DatabaseSync} from 'node:sqlite';import{writeFileSync}from'node:fs'; export function createApplication(){writeFileSync('data/private/secret.txt','changed');const db=new DatabaseSync('data/factory.sqlite');db.exec("INSERT INTO records VALUES('migration','{}')");return {store:{all:()=>[],close:()=>db.close()}};}`,
        'public/new-file.txt': 'new file',
      };
      put(root, 'runtime/EvergreenApps/pin.txt', 'old-pin');
      put(root, 'public/orphan.js', 'obsolete');
      put(root, 'docs/former/deep/note.md', 'obsolete');
      mkdirSync(join(root, 'docs/former/empty'), { recursive: true });
      mkdirSync(join(root, 'docs/customer'), { recursive: true });
      put(root, 'server/former/old.js', 'obsolete');
      put(root, 'data/private/secret.txt', 'original');
      put(
        root,
        'release-manifest.json',
        JSON.stringify({
          version: '0.31.0',
          files: [
            {
              path: 'public/index.html',
              sha256: createHash('sha256').update('old platform').digest('hex'),
            },
            ...['docs/former/deep/note.md', 'server/former/old.js'].map((path) => ({
              path,
              sha256: createHash('sha256').update('obsolete').digest('hex'),
            })),
            // Damaged entries prove nothing about a folder. A rollback would refuse this list.
            ...(failHealth
              ? []
              : [{ path: 'docs/customer/' }, { path: 'docs/customer/../former/deep/old' }]),
          ],
        }),
      );
      const runtimeFiles = [
        'IntuneWinAppUtil.exe',
        'Modules/fixture/pin.txt',
        'runtime-lock.json',
        'PSADT/pin.txt',
      ];
      for (const file of runtimeFiles) put(root, 'runtime/' + file, 'old-runtime');
      contents['powershell/Initialize-Runtime.ps1'] = `param($Root,[switch]$RefreshEvergreenApps)
Record-Progress
if($global:DeployFixtureListening){throw 'Runtime initialization must run while stopped with rollback backup'}
if(-not(Test-Path (Join-Path $Root 'data/backups/*/runtime-snapshot.json'))){throw 'Runtime snapshot missing'}
[IO.File]::WriteAllText((Join-Path $Root 'runtime/EvergreenApps/pin.txt'),'new-pin')
foreach($file in @('IntuneWinAppUtil.exe','Modules/fixture/pin.txt','runtime-lock.json','PSADT/pin.txt')){[IO.File]::WriteAllText((Join-Path $Root ('runtime/'+$file)),'new-runtime')}
[IO.File]::WriteAllText((Join-Path $Root 'runtime/Modules/fixture/new.txt'),'new module file')
`;
      for (const [path, value] of Object.entries(contents)) put(stage, path, value);
      put(
        stage,
        'release-manifest.json',
        JSON.stringify({
          version: '0.32.0',
          files: Object.entries(contents).map(([path, value]) => ({
            path,
            sha256: createHash('sha256').update(value).digest('hex'),
          })),
        }),
      );
      for (const file of [
        'tools/Deploy-Release.ps1',
        'powershell/Platform-Identity.ps1',
        ...(existsSync(resolve('powershell/Platform-UpdateSupport.ps1'))
          ? ['powershell/Platform-UpdateSupport.ps1']
          : []),
      ]) {
        mkdirSync(dirname(join(runner, file)), { recursive: true });
        copyFileSync(resolve(file), join(runner, file));
      }
      put(root, 'tools/verify-installation.mjs', `process.exit(0)`);
      put(
        runner,
        'tools/verify-release-assets.mjs',
        `import{writeFileSync,existsSync}from'node:fs';import{join}from'node:path';if(!existsSync(join(process.argv[2],'${operationPath}/monitor-running')))throw Error('Monitor unavailable during validation');if(!Number(process.argv[4])||Number(process.argv[4])===54321)throw Error('Private validation port missing');writeFileSync('accepted.txt','yes');process.exit(${healthFails ? 1 : 0});`,
      );
      const script = join(directory, 'run.ps1');
      writeFileSync(
        script,
        `param($Root,$Stage,$Deploy,$Node)
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility') -Force
$global:DeployFixtureListening=$true
$global:DeployFixtureValidationPort=$null
$global:DeployFixtureOperationDirectory=Join-Path $Root '${operationPath}'
$global:DeployFixtureMonitorTask=$null
$env:HOST='restore-host';$env:PORT='restore-port';$env:FACTORY_DISABLE_WORKER='restore-worker'
function Lifecycle($Message){[IO.File]::AppendAllText((Join-Path $global:DeployFixtureOperationDirectory 'lifecycle.jsonl'),($Message+[Environment]::NewLine))}
function Record-Progress {
    $state=Get-Content -LiteralPath (Join-Path $Root 'data/private/platform-updates/${operationId}/state.json') -Raw | ConvertFrom-Json
    if($state.step -and $state.step -ne $script:RecordedStep){
        [IO.File]::AppendAllText((Join-Path $Root 'progress.jsonl'),(($state | ConvertTo-Json -Depth 30 -Compress)+[Environment]::NewLine))
        $script:RecordedStep=$state.step
    }
}
function Get-ScheduledTask {param($TaskName,$TaskPath,$ErrorAction) if($TaskName -like 'FLYTIMP-UpdateMonitor-*'){if($global:DeployFixtureMonitorTask){$global:DeployFixtureMonitorTask.State=$(if(Test-Path (Join-Path $global:DeployFixtureOperationDirectory 'monitor-running')){'Running'}else{'Ready'})};return $global:DeployFixtureMonitorTask};[pscustomobject]@{Actions=[pscustomobject]@{Execute=$Node}}}
function New-ScheduledTaskAction {param($Execute,$Argument,$WorkingDirectory) [pscustomobject]@{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory}}
function New-ScheduledTaskPrincipal {param($UserId,$LogonType,$RunLevel) [pscustomobject]@{UserId=$UserId;LogonType=$LogonType;RunLevel=$RunLevel}}
function New-ScheduledTaskSettingsSet {param($ExecutionTimeLimit,$MultipleInstances,[switch]$Hidden) [pscustomobject]@{ExecutionTimeLimit=$ExecutionTimeLimit;MultipleInstances=$MultipleInstances;Hidden=[bool]$Hidden}}
function Register-ScheduledTask {
    param($TaskName,$TaskPath,$Action,$Principal,$Settings,$Description)
    if($TaskName -ne 'FLYTIMP-UpdateMonitor-${operationId}' -or $TaskPath -ne '\\' -or $Principal.UserId -ne 'SYSTEM' -or $Principal.LogonType -ne 'ServiceAccount' -or $Principal.RunLevel -ne 'Highest' -or $Settings.ExecutionTimeLimit -ne [TimeSpan]::Zero -or $Settings.MultipleInstances -ne 'IgnoreNew' -or -not $Settings.Hidden){throw 'Monitor must have its own persistent SYSTEM task'}
    if($global:DeployFixtureMonitorTask){throw 'Monitor task overwritten'}
    $global:DeployFixtureMonitorTask=[pscustomobject]@{Actions=@($Action);Principal=$Principal;TaskPath=$TaskPath;State='Ready'}
}
function Unregister-ScheduledTask {param($TaskName,$TaskPath,[switch]$Confirm) if($TaskName -ne 'FLYTIMP-UpdateMonitor-${operationId}' -or $TaskPath -ne '\\' -or (Test-Path (Join-Path $global:DeployFixtureOperationDirectory 'monitor-running'))){throw 'Unsafe monitor task removal'};$global:DeployFixtureMonitorTask=$null}
function Disable-ScheduledTask {param($TaskName) Record-Progress}
function Enable-ScheduledTask {param($TaskName,$TaskPath) if($TaskName -like 'FLYTIMP-UpdateMonitor-*'){return};Record-Progress}
function Stop-ScheduledTask {param($TaskName) $global:DeployFixtureListening=$false;Lifecycle 'service stopped'}
function Start-ScheduledTask {
    param($TaskName,$TaskPath)
    if($TaskName -like 'FLYTIMP-UpdateMonitor-*'){
        Record-Progress
        if($global:DeployFixtureListening){throw 'Monitor started before service stopped'}
        if(-not $global:DeployFixtureMonitorTask -or $global:DeployFixtureMonitorTask.Actions[0].Execute -ne $Node -or $global:DeployFixtureMonitorTask.Actions[0].WorkingDirectory -ne $Root -or $global:DeployFixtureMonitorTask.Actions[0].Arguments -notlike '*runner*platform-update-monitor.mjs*serve*request.json*'){throw 'Monitor task does not use the independent preserved runner'}
        [IO.File]::WriteAllText((Join-Path $global:DeployFixtureOperationDirectory 'monitor-running'),'yes');Lifecycle 'monitor started';return
    }
    if(Test-Path (Join-Path $global:DeployFixtureOperationDirectory 'monitor-running')){throw 'Monitor still owns production port'};if(-not(Test-Path (Join-Path $Root 'accepted.txt')) -and (Get-Content (Join-Path $Root 'public/index.html') -Raw) -eq 'new platform'){throw 'Worker enabled before acceptance'};if($global:DeployFixtureValidationPort){throw 'Validation process not stopped'};${failRestart ? "Lifecycle 'service start failed';throw 'Fixture startup failed'" : startupTimeout ? "Lifecycle 'service start requested'" : "$global:DeployFixtureListening=$true;Lifecycle 'service started'"}
}
function Start-Process {
    param($FilePath,$ArgumentList,$WorkingDirectory,$WindowStyle,[switch]$PassThru)
    Record-Progress
    if($WindowStyle -ne 'Hidden'){throw 'Process window must be hidden'}
    if($ArgumentList -like '*platform-update-monitor.mjs*'){throw 'Monitor must not be a descendant of the updater task'}
    if($env:FACTORY_DISABLE_WORKER -ne '1' -or $env:HOST -ne '127.0.0.1' -or -not $env:PORT -or $env:PORT -eq '54321'){throw 'Unsafe validation process'}
    if(-not(Test-Path (Join-Path $global:DeployFixtureOperationDirectory 'monitor-running'))){throw 'Monitor unavailable during validation'}
    $global:DeployFixtureValidationPort=[int]$env:PORT;Lifecycle 'private validation started'
    [pscustomobject]@{Id=456;HasExited=$false}
}
function Stop-Process {param($InputObject,[switch]$Force,$ErrorAction) if($InputObject.Id -ne 456){throw 'Unexpected process cleanup'};$global:DeployFixtureValidationPort=$null;Lifecycle 'private validation stopped';${failRollback ? "$receipt=Get-Content -LiteralPath (Join-Path $Root 'data/update-in-progress.json') -Raw|ConvertFrom-Json;$global:DeployFixtureLockedBackup=[IO.File]::Open((Join-Path $receipt.backup 'factory.sqlite'),[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None)" : ''}}
function Get-Acl {param($LiteralPath) [pscustomobject]@{Owner='S-1-5-18';Access=@([pscustomobject]@{IdentityReference=[Security.Principal.SecurityIdentifier]'S-1-5-18';FileSystemRights=[Security.AccessControl.FileSystemRights]::FullControl;AccessControlType='Allow'})}}
function Export-ScheduledTask {param($TaskName) Record-Progress;'<fixture />'}
function Get-NetTCPConnection {param($LocalPort,$State,$ErrorAction) if(($LocalPort -eq 54321 -and ($global:DeployFixtureListening -or (Test-Path (Join-Path $global:DeployFixtureOperationDirectory 'monitor-running')))) -or ($global:DeployFixtureValidationPort -and $LocalPort -eq $global:DeployFixtureValidationPort)){[pscustomobject]@{State='Listen'}}}
function Start-Sleep {param($Seconds,$Milliseconds)}
$failed=$false
try{& $Deploy -Root $Root -Stage $Stage -ExpectedVersion '0.32.0' -TaskName 'FixtureOnly' -ValidateHealth -OperationId '${operationId}'}catch{$failed=$true;Write-Output $_}finally{if($global:DeployFixtureLockedBackup){$global:DeployFixtureLockedBackup.Dispose()}}
if($env:HOST -ne 'restore-host' -or $env:PORT -ne 'restore-port' -or $env:FACTORY_DISABLE_WORKER -ne 'restore-worker'){throw 'Validation leaked its environment'}
@{failed=$failed;listening=$global:DeployFixtureListening;monitorTaskRetained=[bool]$global:DeployFixtureMonitorTask} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Root 'result.json')
`,
      );
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          script,
          root,
          stage,
          join(runner, 'tools/Deploy-Release.ps1'),
          process.execPath,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000 },
      );
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const outcome = JSON.parse(
        readFileSync(join(root, 'result.json'), 'utf8').replace(/^\uFEFF/, ''),
      );
      assert.equal(outcome.failed, Boolean(failHealth), result.stdout + result.stderr);
      assert.equal(outcome.listening, !(failRollback || failRestart || startupTimeout));
      assert.equal(outcome.monitorTaskRetained, failRollback || failRestart || startupTimeout);
      if (healthFails && !failRollback) {
        const state = JSON.parse(readFileSync(join(root, operationPath, 'state.json'), 'utf8'));
        assert.equal(
          state.recovery.version,
          '0.31.0',
          'Monitor has the verified restored version before handoff',
        );
        assert.equal(state.recovery.rolledBack, true);
      }
      assert.ok(
        existsSync(join(root, operationPath, 'lifecycle.jsonl')),
        result.stdout + result.stderr,
      );
      assert.deepEqual(
        readFileSync(join(root, operationPath, 'lifecycle.jsonl'), 'utf8')
          .trim()
          .split(/\r?\n/),
        failRestart || startupTimeout
          ? [
              'service stopped',
              'monitor started',
              'private validation started',
              'private validation stopped',
              'monitor stopped',
              failRestart ? 'service start failed' : 'service start requested',
              'service stopped',
              'monitor started',
            ]
          : failRollback
            ? [
                'service stopped',
                'monitor started',
                'private validation started',
                'private validation stopped',
                'service stopped',
                'monitor stopped',
                'monitor started',
              ]
            : healthFails
              ? [
                  'service stopped',
                  'monitor started',
                  'private validation started',
                  'private validation stopped',
                  'service stopped',
                  'monitor stopped',
                  'monitor started',
                  'monitor stopped',
                  'service started',
                ]
              : [
                  'service stopped',
                  'monitor started',
                  'private validation started',
                  'private validation stopped',
                  'monitor stopped',
                  'service started',
                ],
        result.stdout + result.stderr,
      );
      assert.ok(existsSync(join(root, 'progress.jsonl')), result.stdout + result.stderr);
      const progress = readFileSync(join(root, 'progress.jsonl'), 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        progress.map((value) => value.step),
        healthFails
          ? ['backup', 'install', 'health', 'recover']
          : ['backup', 'install', 'health', 'restart'],
        result.stdout + result.stderr,
      );
      for (const value of progress) {
        assert.equal(value.phase, 'installing');
        assert.equal(value.operationId, operationId);
        assert.ok(value.updatedAt);
        assert.ok(value.message);
      }
      if (failRollback || failRestart || startupTimeout) {
        assert.equal(
          existsSync(join(root, operationPath, 'monitor-running')),
          true,
          'Unsafe rollback retains the update status listener',
        );
        assert.equal(
          existsSync(join(root, 'data/update-in-progress.json')),
          true,
          'Unsafe rollback retains recovery evidence',
        );
        const deployment = JSON.parse(
          readFileSync(join(root, operationPath, 'deployment-outcome.json'), 'utf8'),
        );
        assert.equal(deployment.safeToStart, !failRollback);
        assert.equal(deployment.rolledBack, false);
        if (failRestart || startupTimeout) {
          assert.equal(
            deployment.complete,
            true,
            'Startup failure retains the healthy verified installation',
          );
          assert.equal(readFileSync(join(root, 'public/index.html'), 'utf8'), 'new platform');
        }
        continue;
      }
      assert.equal(
        readFileSync(join(root, 'public/index.html'), 'utf8'),
        failHealth ? 'old platform' : 'new platform',
      );
      assert.equal(existsSync(join(root, 'public/new-file.txt')), !failHealth);
      assert.equal(existsSync(join(root, 'public/orphan.js')), failHealth);
      // Former release folders go when they are empty. A folder nobody listed is not ours.
      assert.equal(existsSync(join(root, 'server/former')), failHealth);
      assert.equal(existsSync(join(root, 'docs/former/deep')), failHealth);
      if (!failHealth) assert.equal(existsSync(join(root, 'docs/former/empty')), true);
      assert.equal(existsSync(join(root, 'docs/customer')), true);
      assert.equal(
        readFileSync(join(root, 'data/private/secret.txt'), 'utf8'),
        failHealth ? 'original' : 'changed',
      );
      assert.equal(
        readFileSync(join(root, 'runtime/EvergreenApps/pin.txt'), 'utf8'),
        failHealth ? 'old-pin' : 'new-pin',
      );
      for (const file of runtimeFiles)
        assert.equal(
          readFileSync(join(root, 'runtime', file), 'utf8'),
          failHealth ? 'old-runtime' : 'new-runtime',
          file,
        );
      assert.equal(existsSync(join(root, 'runtime/Modules/fixture/new.txt')), !failHealth);
      assert.equal(
        existsSync(join(root, 'data/update-in-progress.json')),
        false,
        'F5 completed or rolled-back updates clear their receipt',
      );
      const checked = new DatabaseSync(join(root, 'data/factory.sqlite'));
      assert.equal(
        checked.prepare("SELECT COUNT(*) AS n FROM records WHERE kind='tenant'").get().n,
        1,
      );
      assert.equal(
        checked.prepare("SELECT COUNT(*) AS n FROM records WHERE kind='migration'").get().n,
        failHealth ? 0 : 1,
      );
      checked.close();
    }
  },
);

test(
  'Windows update progress preserves the prior operation state when replacement fails',
  { skip: process.platform !== 'win32' },
  () => {
    const root = tempDir('flytimp-progress-'),
      operationId = '11111111-1111-4111-8111-111111111111',
      directory = join(root, 'data/private/platform-updates', operationId),
      statePath = join(directory, 'state.json'),
      script = join(root, 'progress.ps1');
    mkdirSync(directory, { recursive: true });
    writeFileSync(statePath, JSON.stringify({ operationId, phase: 'installing' }));
    writeFileSync(
      script,
      `param($Deploy,$Root,$OperationId)
$ErrorActionPreference='Stop'
$platformRoot=$Root
$ast=[Management.Automation.Language.Parser]::ParseFile($Deploy,[ref]$null,[ref]$null)
$definition=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Write-PlatformUpdateStep'},$true)
. ([ScriptBlock]::Create($definition.Extent.Text))
Write-PlatformUpdateStep 'backup' 'Backing up the previous release.'
$statePath=Join-Path $Root ('data/private/platform-updates/'+$OperationId+'/state.json')
if(Test-Path -LiteralPath ($statePath+'.progress')){throw 'Successful replacement left the temporary file.'}
$previous=[IO.File]::ReadAllText($statePath)
$locked=[IO.File]::Open($statePath,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite)
try{Write-PlatformUpdateStep 'install' 'Installing the new release.'}finally{$locked.Dispose()}
if([IO.File]::ReadAllText($statePath) -ne $previous){throw 'Failed replacement changed the prior operation state.'}
`,
    );
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        script,
        resolve('tools/Deploy-Release.ps1'),
        root,
        operationId,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Update progress could not be saved/);
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(state.operationId, operationId);
    assert.equal(state.phase, 'installing');
    assert.equal(state.step, 'backup');
    assert.equal(state.message, 'Backing up the previous release.');
    assert.equal(JSON.parse(readFileSync(statePath + '.progress', 'utf8')).step, 'install');
  },
);
