import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';

test('package discovery and the Welcome guard scope discovered process names', () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  env.PSModulePath = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      resolve('test/running-app-flow-fixture.ps1'),
      '-Root',
      resolve('.'),
      '-Output',
      tempDir('running-package-scope-'),
      '-PackageScope',
    ],
    { env, windowsHide: true, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout.trim()).valid, true);
});

test('discovered conflicts gate the installer and preserve explicit proceed choices', () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  env.PSModulePath = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      resolve('test/running-app-flow-fixture.ps1'),
      '-Root',
      resolve('.'),
      '-Output',
      tempDir('running-flow-'),
    ],
    { env, windowsHide: true, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout.trim()).valid, true);
});

test('cadence respects interval exhaustion, durable window resets, busy users and explicit deadline boundaries', () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  env.PSModulePath = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      resolve('test/running-app-flow-fixture.ps1'),
      '-Root',
      resolve('.'),
      '-Output',
      tempDir('running-cadence-'),
      '-Cadence',
    ],
    { env, windowsHide: true, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout.trim()).valid, true);
});
