import { windowsTest as test } from './powershell.js';
import { selectMutations } from './mutation-selection.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';

const cases = [
  [
    'ignore learned age',
    'RunningAppDiscovery.ps1',
    '$age.TotalDays -gt 180){continue}',
    '$false){continue}',
    'LEARNED_NAME_REFRESHED_BY_SUCCESS',
  ],
  [
    'refresh names on success',
    'RunningAppDiscovery.ps1',
    '$FreshExecutables=@()',
    '$FreshExecutables=@($Executables)',
    'LEARNED_NAME_REFRESHED_BY_SUCCESS',
  ],
  [
    'refresh every name on a new log',
    'InstallerLogging.ps1',
    '$names @($safe | ForEach-Object {$_.name})',
    '$names $names',
    'LEARNED_NAME_REFRESHED_BY_SUCCESS',
  ],
  [
    'reset legacy learned age',
    'RunningAppDiscovery.ps1',
    "learnedUtc=$Observed.ToString('o')",
    "learnedUtc=(Get-FactoryRunningNow).ToString('o')",
    'LEARNED_LEGACY_AGE_RESET',
  ],
  [
    'gate expired name in active root',
    'InstallerLogging.ps1',
    'if(@($record.executables) -inotcontains [IO.Path]::GetFileName($path)){continue}',
    '',
    'LEARNED_EXPIRED_NAME_STILL_GATES',
  ],
];
test('learned expiry mutations fail at the named expiry or gate assertion', async (t) => {
  for (const [name, file, from, to, expected] of selectMutations(
    cases,
    'running-app-learned-expiry-mutations.test',
  ))
    await t.test(name, () => {
      const scratch = tempDir('learned-expiry-mutation-');
      const source = readFileSync('powershell/' + file, 'utf8');
      assert.ok(source.includes(from));
      const helper = join(scratch, file);
      writeFileSync(
        helper,
        source.replace(from, () => to),
      );
      const r = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          resolve('test/running-app-learned-expiry-fixture.ps1'),
          '-Workspace',
          resolve('.'),
          '-Scratch',
          scratch,
          '-Helper',
          helper,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000 },
      );
      assert.equal(r.status, 1, name + ': survived');
      assert.ok((r.stdout + r.stderr).includes(expected), name + ': ' + r.stdout + r.stderr);
      t.diagnostic(name + ': KILLED — ' + expected);
    });
});
