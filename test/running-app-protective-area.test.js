import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { tempDir } from './temp.js';
import { requireRollbackPremises } from './running-app-rollback-premises.js';

test(
  'snapshots create trusted storage, refuse unsafe storage, and the real lock recovers after stale files and killed holders',
  { timeout: 90000 },
  (t) => {
    if (!requireRollbackPremises(t)) return;
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/running-app-protective-area-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        tempDir('protective-area-'),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 45000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /PROTECTIVE_AREA_CHECKS_PASSED/);
    t.diagnostic(result.stdout.trim());
  },
);
