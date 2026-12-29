import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { tempDir } from './temp.js';

test('Auto conflict policy suppresses template UI using supported PSADT config and preserves Silent bytes', () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  env.PSModulePath = process.env.WINDIR + '/System32/WindowsPowerShell/v1.0/Modules';
  const r = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      resolve('test/running-app-ui-hygiene-fixture.ps1'),
      '-Workspace',
      resolve('.'),
      '-Scratch',
      tempDir('running-ui-hygiene-'),
    ],
    { env, encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /UI_HYGIENE_CHECKS_PASSED/);
});
