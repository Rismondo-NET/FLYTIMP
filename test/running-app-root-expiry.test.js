import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { tempDir } from './temp.js';

test('guarded roots expire independently and refresh only from matching independent evidence', () => {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      resolve('test/running-app-root-expiry-fixture.ps1'),
      '-Workspace',
      resolve('.'),
      '-Scratch',
      tempDir('root-expiry-'),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ROOT_EXPIRY_PASSED/);
});
