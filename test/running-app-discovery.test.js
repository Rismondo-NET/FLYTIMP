import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { tempDir } from './temp.js';

test('runtime identity and root discovery survives missing registration and rejects unrelated processes and untrusted records', () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  env.PSModulePath = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve('test/running-app-discovery-fixture.ps1'),
      '-Root',
      resolve('.'),
      '-Output',
      tempDir('running-discovery-'),
    ],
    { env, windowsHide: true, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout.trim()).valid, true);
});
