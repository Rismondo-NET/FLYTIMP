import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';
import { fixtureDiskSource, fixtureDiskPreload } from './storage-fixture.js';
const operationId = '11111111-1111-4111-8111-111111111111';
const put = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
};
function fixture({ legacy = false, corrupt = false, failed = false, rolledBack = false } = {}) {
  const root = tempDir('flytimp-preserved-recovery-'),
    directory = join(root, 'data/private/platform-updates', operationId),
    runner = join(directory, 'runner/powershell'),
    request = join(directory, 'request.json');
  put(
    request,
    JSON.stringify({
      root,
      directory,
      operationId,
      version: '0.37.1',
      release: { version: '0.38.0' },
    }),
  );
  put(
    join(directory, 'state.json'),
    JSON.stringify({
      operationId,
      phase: 'installing',
      recoveryRequestedAt: new Date().toISOString(),
      release: { version: '0.38.0' },
      createdAt: '2026-09-01T00:00:00Z',
    }),
  );
  for (const name of [
    'Start-PlatformUpdate.ps1',
    'Invoke-ConsoleRecovery.ps1',
    'Platform-Identity.ps1',
  ]) {
    put(join(root, 'powershell', name), readFileSync(resolve('powershell', name)));
    if (!legacy || name === 'Platform-Identity.ps1')
      put(join(runner, name), readFileSync(resolve('powershell', name)));
  }
  put(
    join(runner, 'Recover-PlatformUpdate.ps1'),
    failed
      ? "param($Root,$OperationId)\nthrow 'Fixture recovery failed github_pat_secret password=fixture-password'"
      : [
          'param($Root,$OperationId)',
          '$file=Join-Path $Root ("data/private/platform-updates/"+$OperationId+"/state.json")',
          '$state=Get-Content -LiteralPath $file -Raw | ConvertFrom-Json',
          '$state | Add-Member -Force NoteProperty phase ' +
            (rolledBack ? "'failed'" : "'completed'"),
          "$state | Add-Member -Force NoteProperty message 'Verified fixture result'",
          "$state | Add-Member -Force NoteProperty recovery @{version='0.37.1';rolledBack=" +
            (rolledBack ? '$true' : '$false') +
            '}',
          '[IO.File]::WriteAllText($file,($state|ConvertTo-Json -Depth 10))',
        ].join('\n'),
  );
  if (corrupt) {
    for (const name of [
      'server/platform-credential.js',
      'tools/platform-update-worker.mjs',
      'powershell/Start-PlatformUpdate.ps1',
      'powershell/Invoke-ConsoleRecovery.ps1',
      'powershell/Platform-Identity.ps1',
    ])
      put(join(root, name), 'corrupt installed source');
  } else {
    for (const name of ['server', 'tools']) mkdirSync(join(root, name), { recursive: true });
  }
  const harness = join(root, 'schedule-fixture.ps1');
  put(
    harness,
    [
      'param($Root,$Launcher,$RequestFile,$ExpectedRecovery)',
      "$ErrorActionPreference='Stop'",
      "function Get-ScheduledTask {param($TaskName,$ErrorAction) if($TaskName -eq 'FLYTIMP'){[pscustomobject]@{Principal=[pscustomobject]@{UserId='SYSTEM'};Actions=@([pscustomobject]@{Execute=(Join-Path $Root 'missing-node.exe');WorkingDirectory=$Root})}}}",
      'function New-ScheduledTaskAction {param($Execute,$Argument,$WorkingDirectory) [pscustomobject]@{Execute=$Execute;Argument=$Argument;WorkingDirectory=$WorkingDirectory}}',
      'function New-ScheduledTaskPrincipal {param($UserId,$LogonType,$RunLevel) @{UserId=$UserId}}',
      'function New-ScheduledTaskSettingsSet {param($ExecutionTimeLimit,$MultipleInstances) @{}}',
      'function Register-ScheduledTask {param($TaskName,$Action,$Principal,$Settings,$Description,[switch]$Force) $script:Action=$Action;[IO.File]::WriteAllText((Join-Path $Root "scheduled.json"),($Action|ConvertTo-Json -Compress))}',
      'function Start-ScheduledTask {param($TaskName)',
      "if([IO.Path]::GetFileName($script:Action.Execute) -ne 'powershell.exe' -or $script:Action.Argument -match '\\.mjs' -or -not $script:Action.Argument.Contains($ExpectedRecovery)){throw 'Recovery task must execute preserved PowerShell without Node'}",
      '& $ExpectedRecovery -Root $Root -OperationId ' + operationId,
      '}',
      '& $Launcher -Root $Root -RequestFile $RequestFile -Mode recover',
    ].join('\n'),
  );
  return {
    root,
    directory,
    runner,
    request,
    harness,
    launcher: legacy
      ? join(root, 'powershell/Start-PlatformUpdate.ps1')
      : join(runner, 'Start-PlatformUpdate.ps1'),
  };
}
function run(f) {
  return spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      f.harness,
      f.root,
      f.launcher,
      f.request,
      join(f.runner, 'Invoke-ConsoleRecovery.ps1'),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
}
for (const corrupt of [false, true])
  test(
    'preserved recovery starts and reports its result with installed Node modules ' +
      (corrupt ? 'corrupt' : 'missing'),
    { skip: process.platform !== 'win32' },
    () => {
      const f = fixture({ corrupt, rolledBack: corrupt }),
        result = run(f);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const state = JSON.parse(readFileSync(join(f.directory, 'state.json'), 'utf8'));
      assert.equal(state.phase, corrupt ? 'failed' : 'completed');
      assert.equal(state.recovery.rolledBack, corrupt);
      assert.equal(state.recoveryRequestedAt, null);
      assert.ok(state.finishedAt);
      assert.equal(state.createdAt, '2026-09-01T00:00:00Z');
      assert.equal(
        JSON.parse(readFileSync(join(f.root, 'scheduled.json'), 'utf8')).WorkingDirectory,
        f.root,
      );
    },
  );
test(
  'preserved recovery writes sanitized failure details without installed server imports',
  { skip: process.platform !== 'win32' },
  () => {
    const f = fixture({ corrupt: true, failed: true }),
      result = run(f);
    assert.notEqual(result.status, 0);
    const failure = JSON.parse(readFileSync(join(f.directory, 'failure.json'), 'utf8')),
      state = JSON.parse(readFileSync(join(f.directory, 'state.json'), 'utf8'));
    assert.equal(failure.phase, 'recovery');
    assert.match(failure.message, /Fixture recovery failed/);
    assert.ok(failure.rollback);
    assert.doesNotMatch(
      JSON.stringify(failure),
      /github_pat_secret|fixture-password|flytimp-preserved-recovery-/,
    );
    assert.equal(state.phase, 'failed');
    assert.equal(state.recoveryRequestedAt, null);
  },
);
test(
  'console recovery bootstraps a preserved launcher for a 0.37.1 operation',
  { skip: process.platform !== 'win32' },
  () => {
    const f = fixture({ legacy: true });
    assert.equal(existsSync(join(f.runner, 'Invoke-ConsoleRecovery.ps1')), false);
    const result = run(f);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(existsSync(join(f.runner, 'Invoke-ConsoleRecovery.ps1')), true);
    const state = JSON.parse(readFileSync(join(f.directory, 'state.json'), 'utf8'));
    assert.equal(state.phase, 'completed');
    assert.equal(state.recoveryRequestedAt, null);
  },
);
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { PlatformUpdates, releaseCandidate } from '../server/platform-updates.js';
test(
  'console recovery selects the preserved scheduler when installed scheduler code is corrupt',
  { skip: process.platform !== 'win32' },
  async () => {
    const f = fixture({ corrupt: true });
    put(
      join(f.runner, 'Start-PlatformUpdate.ps1'),
      'param($Root,$RequestFile,$Mode)\nif($Mode -ne "recover"){throw "Unexpected action"}\n[IO.File]::WriteAllText((Join-Path $Root "console-called.json"),$RequestFile)',
    );
    await new PlatformUpdates(null, null, null, f.root, join(f.root, 'data'), '0.38.0').launch(
      'recover',
      f.request,
    );
    assert.equal(readFileSync(join(f.root, 'console-called.json'), 'utf8'), f.request);
  },
);
test(
  'install preserves the recovery entry points before deployment and schedules that copy after installed files are lost',
  { skip: process.platform !== 'win32' },
  () => {
    const root = tempDir('flytimp-install-preservation-'),
      directory = join(root, 'data/private/platform-updates', operationId),
      stage = join(directory, 'stage'),
      commit = 'a'.repeat(40),
      version = '0.38.0',
      remote = {
        id: 1,
        tag_name: 'v' + version,
        assets: [
          {
            id: 2,
            name: 'FLYTIMP-' + version + '.zip',
            state: 'uploaded',
            size: 123,
            digest: 'sha256:' + 'b'.repeat(64),
          },
        ],
      },
      release = releaseCandidate(remote, '0.37.1');
    const files = {
      'server/index.js': '// fixture',
      'public/index.html': 'fixture',
      'package.json': JSON.stringify({ version, engines: { node: '>=24.0.0' } }),
      'package-lock.json': '{}',
      'tools/Deploy-Release.ps1': '# fixture',
      'node_modules/express/package.json': '{}',
    };
    for (const [name, value] of Object.entries(files)) put(join(stage, name), value);
    put(
      join(stage, 'release-manifest.json'),
      JSON.stringify({
        version,
        commit,
        dirty: false,
        files: Object.entries(files).map(([path, value]) => ({
          path,
          sha256: createHash('sha256').update(value).digest('hex'),
        })),
      }),
    );
    put(join(root, 'release-manifest.json'), JSON.stringify({ version: '0.37.1' }));
    put(join(root, 'server/platform-credential.js'), '// replaced source');
    put(join(root, 'tools/platform-update-worker.mjs'), '// replaced source');
    put(join(root, 'powershell/Invoke-ConsoleRecovery.ps1'), '# preserved fixture entry point');
    put(
      join(root, 'powershell/Start-PlatformUpdate.ps1'),
      [
        'param($Root,$RequestFile,$Mode,[switch]$AfterUpdateTask)',
        '$expected=Join-Path (Split-Path $RequestFile -Parent) "runner/powershell"',
        'if($PSScriptRoot -ne $expected -or $Mode -ne "recover" -or -not $AfterUpdateTask){throw "Must schedule preserved recovery"}',
        'if((Test-Path -LiteralPath (Join-Path $Root "server/platform-credential.js")) -or (Test-Path -LiteralPath (Join-Path $Root "tools/platform-update-worker.mjs"))){throw "Fixture did not lose installed code"}',
        '[IO.File]::WriteAllText((Join-Path $Root "automatic-called.json"),$RequestFile)',
      ].join('\n'),
    );
    put(
      join(directory, 'runner/tools/Deploy-Release.ps1'),
      [
        'param($Root,$Stage,$ExpectedVersion,[switch]$ValidateHealth,$OperationId)',
        '$directory=Join-Path $Root ("data/private/platform-updates/"+$OperationId)',
        'foreach($name in @("Start-PlatformUpdate.ps1","Invoke-ConsoleRecovery.ps1")){if(-not(Test-Path -LiteralPath (Join-Path $directory ("runner/powershell/"+$name)))){throw "Recovery launcher was not preserved before replacement"}}',
        '[IO.File]::WriteAllText((Join-Path $Root "data/update-in-progress.json"),"{}")',
        'Remove-Item -LiteralPath (Join-Path $Root "server/platform-credential.js"),(Join-Path $Root "tools/platform-update-worker.mjs")',
        '[IO.File]::WriteAllText((Join-Path $Root "powershell/Start-PlatformUpdate.ps1"),"broken source")',
        "throw 'Simulated interrupted file replacement'",
      ].join('\n'),
    );
    const request = join(directory, 'request.json');
    put(request, JSON.stringify({ root, directory, operationId, version: '0.37.1', release }));
    put(join(directory, 'state.json'), JSON.stringify({ operationId, phase: 'installing' }));
    const preload = join(root, 'network-fixture.mjs');
    put(
      preload,
      fixtureDiskSource(root) +
        "globalThis.fetch=async url=>url.endsWith('/releases/1')?Response.json(" +
        JSON.stringify(remote) +
        "):Response.json({sha:'" +
        commit +
        "'});",
    );
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(preload).href,
        resolve('tools/platform-update-worker.mjs'),
        'install',
        request,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 1);
    assert.equal(
      readFileSync(join(root, 'automatic-called.json'), 'utf8'),
      request,
      result.stdout + result.stderr,
    );
    assert.match(
      JSON.parse(readFileSync(join(directory, 'failure.json'), 'utf8')).message,
      /Simulated interrupted file replacement/,
    );
    const state = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
    assert.equal(state.phase, 'installing');
    assert.ok(state.recoveryRequestedAt);
  },
);
test(
  'a legacy failed installation without a preserved launcher retains the console Recover operation path',
  { skip: process.platform !== 'win32' },
  () => {
    const root = tempDir('flytimp-legacy-recovery-'),
      directory = join(root, 'data/private/platform-updates', operationId),
      request = join(directory, 'request.json');
    put(
      request,
      JSON.stringify({
        root,
        directory,
        operationId,
        version: '0.37.1',
        release: { version: '0.38.0' },
      }),
    );
    put(join(root, 'release-manifest.json'), JSON.stringify({ version: '0.39.0' }));
    put(join(root, 'data/update-in-progress.json'), '{}');
    put(
      join(directory, 'state.json'),
      JSON.stringify({
        operationId,
        phase: 'installing',
        installStartedAt: new Date().toISOString(),
      }),
    );
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        fixtureDiskPreload(root),
        resolve('tools/platform-update-worker.mjs'),
        'install',
        request,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 1);
    const state = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
    assert.equal(state.phase, 'failed');
    assert.equal(state.recoveryRequestedAt, null);
    assert.match(state.message, /Recover operation/);
    const service = new PlatformUpdates(
      { get: () => state },
      null,
      null,
      root,
      join(root, 'data'),
      '0.38.0',
      { supported: true },
    );
    assert.equal(service.canRecover(state), true);
  },
);
test(
  'recovery failure retains a rollback outcome written before a later restart error',
  { skip: process.platform !== 'win32' },
  () => {
    const f = fixture({ corrupt: true, rolledBack: true }),
      script = join(f.runner, 'Recover-PlatformUpdate.ps1');
    writeFileSync(script, readFileSync(script, 'utf8') + "\nthrow 'Fixture restart failure'");
    const result = run(f);
    assert.notEqual(result.status, 0);
    const state = JSON.parse(readFileSync(join(f.directory, 'state.json'), 'utf8')),
      failure = JSON.parse(readFileSync(join(f.directory, 'failure.json'), 'utf8'));
    assert.equal(state.recovery.rolledBack, true);
    assert.match(failure.rollback, /Restored previous version 0\.37\.1/);
    assert.match(failure.message, /Fixture restart failure/);
    assert.equal(state.phase, 'failed');
    assert.equal(state.recoveryRequestedAt, null);
  },
);
