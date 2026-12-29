import test from 'node:test';
import { requireRollbackPremises } from './running-app-rollback-premises.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { rollbackTempDir as tempDir } from './running-app-rollback-temp.js';

test('an unverified partial restore remains failed even below the material-loss threshold', (t) => {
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
      tempDir('partial-restore-'),
      '-Case',
      'review-damage-partial',
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 45000 },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ROLLBACK_REVIEW_DAMAGE_PASSED/);
});
