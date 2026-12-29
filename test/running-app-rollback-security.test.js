import test from 'node:test';
import {
  requireRollbackPremises,
  requireRollbackStockPremises,
} from './running-app-rollback-premises.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { tempDir } from './temp.js';

for (const [kind, name] of [
  ['stock', 'real stock storage ancestors and pinned trust retain their read-only checks'],
  ['core', 'hermetic real ACL ownership and pinned trust reject adversarial areas'],
])
  test(name, (t) => {
    if (!requireRollbackPremises(t)) return;
    if (kind === 'stock' && !requireRollbackStockPremises(t)) return;
    const r = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/running-app-rollback-security-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        tempDir('rollback-security-'),
        '-Case',
        kind,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    if (kind === 'stock') assert.match(r.stdout, /ROLLBACK_STOCK_SECURITY_PASSED/);
    else assert.match(r.stdout, /ROLLBACK_REAL_SECURITY_PASSED/);
  });
