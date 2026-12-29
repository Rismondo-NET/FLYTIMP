import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runPlatformPowerShell, platformScriptFailure } from '../server/platform-powershell.js';
import { PlatformUpdates } from '../server/platform-updates.js';
import { tempDir } from './temp.js';

test(
  'updater runs unsigned Internet-marked scripts under inherited AllSigned without persisting a policy change',
  { skip: process.platform !== 'win32' },
  async () => {
    const directory = tempDir('flytimp policy '),
      file = join(directory, 'unsigned script.ps1');
    const imports =
      "$ErrorActionPreference='Stop';Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security') -Force;Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility') -Force;";
    writeFileSync(
      file,
      'param($Value)\n' +
        imports +
        '@{value=$Value;processPolicy=(Get-ExecutionPolicy -Scope Process).ToString();userPolicy=(Get-ExecutionPolicy -Scope CurrentUser).ToString();machinePolicy=(Get-ExecutionPolicy -Scope LocalMachine).ToString()} | ConvertTo-Json -Compress',
    );
    writeFileSync(file + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n');
    const env = { ...process.env, PSExecutionPolicyPreference: 'AllSigned' };
    const policies = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        imports +
          '@{userPolicy=(Get-ExecutionPolicy -Scope CurrentUser).ToString();machinePolicy=(Get-ExecutionPolicy -Scope LocalMachine).ToString()} | ConvertTo-Json -Compress',
      ],
      { encoding: 'utf8', env, windowsHide: true },
    );
    assert.equal(policies.status, 0, policies.stderr);
    const blocked = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-File', file, 'value with spaces'],
      { encoding: 'utf8', env, windowsHide: true },
    );
    assert.notEqual(blocked.status, 0, 'Control must reproduce the unsigned-script refusal');
    assert.match(platformScriptFailure(blocked), /PowerShell blocked/);
    const result = JSON.parse(
      (await runPlatformPowerShell(file, ['value with spaces'], { env })).stdout,
    );
    assert.equal(result.value, 'value with spaces');
    assert.equal(result.processPolicy, 'Bypass');
    const { processPolicy, value, ...persistent } = result;
    assert.deepEqual(persistent, JSON.parse(policies.stdout));
    assert.equal(env.PSExecutionPolicyPreference, 'AllSigned');
  },
);

test(
  'independent update task launcher uses the same process policy',
  { skip: process.platform !== 'win32' },
  async () => {
    const root = tempDir('flytimp launch ');
    mkdirSync(join(root, 'powershell'));
    const script = join(root, 'powershell', 'Start-PlatformUpdate.ps1'),
      request = join(root, 'request with spaces.json');
    writeFileSync(
      script,
      'param($Root,$RequestFile)\n$ErrorActionPreference="Stop";Import-Module (Join-Path $PSHOME "Modules/Microsoft.PowerShell.Utility") -Force;@{root=$Root;request=$RequestFile;policy=$env:PSExecutionPolicyPreference} | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $Root "called.json")',
    );
    writeFileSync(script + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n');
    const old = process.env.PSExecutionPolicyPreference;
    process.env.PSExecutionPolicyPreference = 'AllSigned';
    try {
      await new PlatformUpdates(null, null, null, root, join(root, 'data'), '0.31.5').launch(
        'install',
        request,
      );
    } finally {
      if (old === undefined) delete process.env.PSExecutionPolicyPreference;
      else process.env.PSExecutionPolicyPreference = old;
    }
    assert.deepEqual(
      JSON.parse(readFileSync(join(root, 'called.json'), 'utf8').replace(/^\uFEFF/, '')),
      { root, request, policy: 'Bypass' },
    );
  },
);

test('execution-policy failures are distinct from invalid archives', () => {
  assert.match(
    platformScriptFailure({
      stderr:
        'SecurityError: (:) [], ParentContainsErrorRecordException\nFullyQualifiedErrorId : UnauthorizedAccess',
    }),
    /before it could run/,
  );
  assert.equal(
    platformScriptFailure({
      message: 'Command failed: powershell.exe',
      stderr: 'Unsafe archive path',
    }),
    null,
  );
});
