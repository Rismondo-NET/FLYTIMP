import { writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';

// The product runs on Windows, so its tests start powershell.exe. Elsewhere the same scripts run in PowerShell 7
// (pwsh must be installed). Windows CI stays the reference: only it proves Windows PowerShell 5.1.
const windows = process.platform === 'win32';
const LAUNCHER = `#!/bin/sh
command -v pwsh >/dev/null || { echo 'Install PowerShell 7 (pwsh) to run this test.' >&2; exit 127; }
exec pwsh "$@"
`;
if (!windows) {
  const { tempDir } = await import('./temp.js');
  const folder = tempDir('powershell-');
  writeFileSync(join(folder, 'powershell.exe'), LAUNCHER, { mode: 0o755 });
  process.env.PATH = folder + delimiter + process.env.PATH;
}

/**
 * A test that needs Windows itself: the registry, CIM, file locks, Windows accounts or a package build with
 * Windows paths. It is reported as skipped elsewhere, never left out silently.
 * @param {string} name
 * @param {any} options
 * @param {any} [run]
 */
export function windowsTest(name, options, run) {
  const settings = run ? options : {},
    body = run || options;
  return test(name, windows ? settings : { ...settings, skip: 'needs Windows' }, body);
}
