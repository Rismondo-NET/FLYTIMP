import test from 'node:test';
import { requireRollbackPremises } from './running-app-rollback-premises.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { rollbackTempDir as tempDir } from './running-app-rollback-temp.js';

for (const scenario of [
  'none',
  'repaired',
  'skipped',
  'failed',
  'without-snapshot',
  'unknown',
  'count-only',
  'registration-only',
  'executable-only',
  'skipped-retry',
])
  test('in-use damage visibility: ' + scenario, (t) => {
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
        tempDir('running-damage-'),
        '-Case',
        'review-damage-' + scenario,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 45000 },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /ROLLBACK_REVIEW_DAMAGE_PASSED/);
  });
