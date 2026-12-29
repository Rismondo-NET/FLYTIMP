import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { tempDir } from './temp.js';

for (const engine of ['inno', 'msi', 'burn', 'nullsoft'])
  test('installer causality requires this run to fail: ' + engine, () => {
    const r = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/installer-failure-causality-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        tempDir('installer-cause-'),
        '-Engine',
        engine,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /INSTALLER_CAUSALITY_PASSED/);
  });
