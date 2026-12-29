import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { tempDir } from './temp.js';

test('learned names expire independently of root refresh and fresh evidence for other names', () => {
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
      tempDir('learned-expiry-'),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /LEARNED_EXPIRY_PASSED/);
});
