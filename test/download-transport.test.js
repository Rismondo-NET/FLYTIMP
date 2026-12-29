import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';

test('shared downloader upgrades HTTP source metadata on the same approved host while enforcing transport and redirect restrictions', () => {
  const scratch = tempDir('factory-download-transport-');
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      resolve('test/download-transport-fixture.ps1'),
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /DOWNLOAD_TRANSPORT_CHECKS_PASSED/);
});
