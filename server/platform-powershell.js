import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';

// Bundled updater scripts use the same process-only policy as the packaging worker.
// Machine/User Group Policy still takes precedence; no persistent policy is changed.
export function runPlatformPowerShell(file, args = [], options = {}) {
  return promisify(execFile)(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args],
    { windowsHide: true, timeout: 30 * 60 * 1000, maxBuffer: 4 * 1024 ** 2, ...options },
  );
}
export async function maintenanceTaskStatus(root, operationId, mode) {
  const result = await runPlatformPowerShell(
    join(root, 'powershell/Get-PlatformTaskStatus.ps1'),
    ['-Root', root, '-OperationId', operationId, '-Mode', mode],
    { timeout: 15000 },
  );
  return JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim());
}

export function platformScriptFailure(error) {
  const detail = String(error.stderr || error.message || '');
  if (/PSSecurityException|(?:SecurityError[\s\S]*UnauthorizedAccess)/i.test(detail))
    return 'PowerShell blocked an updater script before it could run. An enforced organization policy may prohibit it; review the console failure details and the platform update recovery guide.';
  return null;
}
