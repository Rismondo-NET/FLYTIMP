import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Test folders are removed when the test process exits, after every hook has closed its stores, servers and
// child processes (Windows cannot delete open files). Fixture servers under tools/ share these helpers and keep
// their folders while they run. `npm run test:temp` fails when a test leaves anything behind.
const created = new Set(),
  testRun = /\.test\.js$/i.test(process.argv[1] || '');
// Direct PowerShell fixtures inherit the same Node executable as the server bridge.
if (testRun) process.env.FACTORY_NODE_EXECUTABLE = process.execPath;
export function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (testRun) created.add(dir);
  return dir;
}
if (testRun)
  process.on('exit', () => {
    const kept = [];
    for (const dir of created)
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (error) {
        kept.push(dir + ' (' + error.code + ')');
      }
    if (kept.length)
      console.error(
        'Test folders still in use were not removed. Close stores, servers and child processes in the test:\n' +
          kept.join('\n'),
      );
  });
