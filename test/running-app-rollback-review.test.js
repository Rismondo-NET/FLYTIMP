import test from 'node:test';
import { requireRollbackPremises } from './running-app-rollback-premises.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { rollbackTempDir as tempDir } from './running-app-rollback-temp.js';

for (const kind of ['leftover', 'capacity', 'nested', 'writer'])
  test('rollback review: ' + kind, (t) => {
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
        tempDir('rollback-review-'),
        '-Case',
        'review-' + kind,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 90000 },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp('ROLLBACK_REVIEW_' + kind.toUpperCase() + '_PASSED'));
    if (kind === 'capacity') t.diagnostic(r.stdout.match(/ROLLBACK_CAPACITY[^\r\n]+/)[0]);
  });
