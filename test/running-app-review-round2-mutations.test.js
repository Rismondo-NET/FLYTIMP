import test from 'node:test';
import { requireRollbackPremises } from './running-app-rollback-premises.js';
import { selectMutations } from './mutation-selection.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { rollbackTempDir as tempDir } from './running-app-rollback-temp.js';

const cases = [
  [
    'ignore new matching registration keys',
    'RunningAppRollback.ps1',
    'round2-leftover',
    'if(-not @($manifest.registration | Where-Object {$_.view -ceq $registration.view -and $_.key -ieq $registration.key}).Count)',
    'if($false)',
    'ROUND2_NEW_KEY_INJECTED_FILES',
  ],
  [
    'turn per-user uncertainty into a quiet wait',
    'InstallerLogging.ps1',
    'review-damage-user',
    ' -or -not $Damage.complete',
    '',
    'DAMAGE_EXIT_user',
  ],
  [
    'turn over-cap uncertainty into a quiet wait',
    'InstallerLogging.ps1',
    'review-damage-overcap',
    ' -or -not $Damage.complete',
    '',
    'DAMAGE_EXIT_overcap',
  ],
  [
    'abort a snapshot for a growing log',
    'RunningAppRollback.ps1',
    'round2-changing',
    "if($_.Exception.Message -eq 'time-budget' -or",
    "if($_.Exception.Message -in @('time-budget','source-changed') -or",
    'ROUND2_GROWING_LOG_ABORTED_SNAPSHOT',
  ],
  [
    'allow a growing executable to be skipped',
    'RunningAppRollback.ps1',
    'round2-changing',
    " -or $entry.path -match '(?i)\\.exe$' -or $knownExecutables -icontains [IO.Path]::GetFileName($entry.path)",
    '',
    'ROUND2_GROWING_EXECUTABLE_ACCEPTED',
  ],
  [
    'omit the skipped changing-file record',
    'RunningAppRollback.ps1',
    'round2-changing',
    "$skippedFiles.Add(@{root=$entry.root;path=$entry.path;reason=$(if($_.Exception.Message -eq 'source-changed'){'source-changed'}else{'unreadable'})})",
    '$null',
    'ROUND2_GROWING_LOG_NOT_RECORDED',
  ],
];
test('review round 2 mutations fail at the specified safety assertion', async (t) => {
  for (const [name, file, scenario, from, to, expected] of selectMutations(
    cases,
    'running-app-review-round2-mutations.test',
  ))
    await t.test(name, (t) => {
      if (!requireRollbackPremises(t)) return;
      const scratch = tempDir('round2-mutation-'),
        source = readFileSync('powershell/' + file, 'utf8');
      assert.ok(source.includes(from), name + ': missing target');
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
          resolve('test/running-app-rollback-fixture.ps1'),
          '-Workspace',
          resolve('.'),
          '-Scratch',
          scratch,
          '-Case',
          scenario,
          file === 'InstallerLogging.ps1' ? '-Logger' : '-Helper',
          helper,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 45000 },
      );
      assert.equal(r.status, 1, name + ': survived');
      assert.ok(
        (r.stdout + r.stderr).includes(expected),
        name + ': expected ' + expected + '\n' + r.stdout + r.stderr,
      );
      t.diagnostic(name + ': KILLED — ' + expected);
    });
});
