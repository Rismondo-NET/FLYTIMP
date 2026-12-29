import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';
import { fixtureDiskPreload } from './storage-fixture.js';
test(
  'failed independent installer automatically requests the separate recovery task',
  { skip: process.platform !== 'win32' },
  () => {
    const root = tempDir('flytimp-auto-recovery-'),
      operationId = '11111111-1111-4111-8111-111111111111',
      directory = join(root, 'data/private/platform-updates', operationId);
    mkdirSync(directory, { recursive: true });
    mkdirSync(join(directory, 'runner/powershell'), { recursive: true });
    writeFileSync(join(root, 'release-manifest.json'), JSON.stringify({ version: '3.0.0' }));
    writeFileSync(join(root, 'data/update-in-progress.json'), JSON.stringify({ operationId }));
    writeFileSync(
      join(directory, 'state.json'),
      JSON.stringify({ operationId, phase: 'installing' }),
    );
    const request = join(directory, 'request.json');
    writeFileSync(
      request,
      JSON.stringify({
        root,
        directory,
        operationId,
        version: '1.0.0',
        release: { version: '2.0.0' },
      }),
    );
    writeFileSync(
      join(directory, 'runner/powershell/Start-PlatformUpdate.ps1'),
      'param($Root,$RequestFile,$Mode,[switch]$AfterUpdateTask)\nif($Mode -ne "recover" -or -not $AfterUpdateTask){throw "Expected independent recovery"}\n[IO.File]::WriteAllText((Join-Path $Root "called.json"),(@{mode=$Mode;request=$RequestFile}|ConvertTo-Json -Compress))',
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
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(JSON.parse(readFileSync(join(root, 'called.json'), 'utf8')).mode, 'recover');
    const state = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
    assert.equal(state.phase, 'installing');
    assert.ok(state.recoveryRequestedAt);
    assert.match(
      JSON.parse(readFileSync(join(directory, 'failure.json'), 'utf8')).message,
      /newer/,
    );
  },
);
test(
  'independent PowerShell recovery worker reports verified completion from a fake recovery runner',
  { skip: process.platform !== 'win32' },
  () => {
    const root = tempDir('flytimp-recovery-worker-'),
      operationId = '11111111-1111-4111-8111-111111111111',
      directory = join(root, 'data/private/platform-updates', operationId);
    mkdirSync(directory, { recursive: true });
    mkdirSync(join(directory, 'runner/powershell'), { recursive: true });
    writeFileSync(
      join(directory, 'runner/powershell/Invoke-ConsoleRecovery.ps1'),
      readFileSync(resolve('powershell/Invoke-ConsoleRecovery.ps1')),
    );
    writeFileSync(
      join(directory, 'state.json'),
      JSON.stringify({
        operationId,
        phase: 'installing',
        recoveryRequestedAt: new Date().toISOString(),
      }),
    );
    const request = join(directory, 'request.json');
    writeFileSync(
      request,
      JSON.stringify({
        root,
        directory,
        operationId,
        version: '1.0.0',
        release: { version: '2.0.0' },
      }),
    );
    writeFileSync(
      join(directory, 'runner/powershell/Recover-PlatformUpdate.ps1'),
      'param($Root,$OperationId)\n$file=Join-Path $Root ("data/private/platform-updates/"+$OperationId+"/state.json")\n[IO.File]::WriteAllText($file,(@{operationId=$OperationId;phase="failed";message="Restored previous version";recovery=@{version="1.0.0";rolledBack=$true}}|ConvertTo-Json -Depth 5 -Compress))',
    );
    const harness = join(root, 'recover-fixture.ps1');
    writeFileSync(
      harness,
      'param($Root,$OperationId,$Launcher)\nfunction Get-ScheduledTask {param($TaskName,$ErrorAction)}\n& $Launcher -Root $Root -OperationId $OperationId',
    );
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        harness,
        root,
        operationId,
        join(directory, 'runner/powershell/Invoke-ConsoleRecovery.ps1'),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const state = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
    assert.equal(state.phase, 'failed');
    assert.equal(state.recoveryRequestedAt, null);
    assert.equal(state.recovery.rolledBack, true);
    assert.equal(state.recovery.version, '1.0.0');
  },
);
