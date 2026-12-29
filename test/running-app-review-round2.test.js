import test from 'node:test';
import { requireRollbackPremises } from './running-app-rollback-premises.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { rollbackTempDir as tempDir } from './running-app-rollback-temp.js';

test('leftover refuses a new identity-matched uninstall key in either view and still restores a consistent failure', (t) => {
  if (!requireRollbackPremises(t)) return;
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
      tempDir('round2-leftover-'),
      '-Case',
      'round2-leftover',
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 45000 },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ROUND2_LEFTOVER_PASSED/);
});

for (const scenario of ['user', 'overcap'])
  test(
    'incomplete damage facts stay visible and retain guarded machine-root learning: ' + scenario,
    (t) => {
      if (!requireRollbackPremises(t)) return;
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
          tempDir('round2-facts-'),
          '-Case',
          'review-damage-' + scenario,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 45000 },
      );
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /ROLLBACK_REVIEW_DAMAGE_PASSED/);
    },
  );

test('a real appending child skips changing non-executables but refuses a changing executable', (t) => {
  if (!requireRollbackPremises(t)) return;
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
      tempDir('round2-append-'),
      '-Case',
      'round2-changing',
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 45000 },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ROUND2_CHANGING_PASSED/);
});
