import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

// Runs the self-contained unavailable-discovery fixture on Windows PowerShell 5.1.
export function runUnavailableFixture(output, extra = []) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  env.PSModulePath = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
  return spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve('test/running-app-discovery-unavailable-fixture.ps1'),
      '-Root',
      resolve('.'),
      '-Output',
      output,
      ...extra,
    ],
    { env, windowsHide: true, encoding: 'utf8', timeout: 90000 },
  );
}
