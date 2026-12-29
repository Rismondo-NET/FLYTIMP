import { mkdtempSync, readdirSync, lstatSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Runs the tests with TEMP/TMP pointed at a fresh empty folder and fails when anything is left behind.
// Usage: node tools/check-test-temp.mjs [--keep] [test files or globs]   (default: test/*.test.js)
const args = process.argv.slice(2),
  keep = args.includes('--keep'),
  files = args.filter((a) => a !== '--keep');
const root = mkdtempSync(join(tmpdir(), 'flytimp-test-temp-'));
const size = (path) => {
  const s = lstatSync(path);
  return s.isDirectory()
    ? readdirSync(path).reduce((n, name) => n + size(join(path, name)), 0)
    : s.size;
};
const run = spawnSync(
  process.execPath,
  ['--test', ...(files.length ? files : ['test/*.test.js'])],
  { stdio: 'inherit', env: { ...process.env, TEMP: root, TMP: root, TMPDIR: root } },
);
const left = readdirSync(root),
  groups = new Map();
for (const name of left) {
  const prefix = name.replace(/[A-Za-z0-9]{6}$/, ''),
    g = groups.get(prefix) || { count: 0, bytes: 0 };
  g.count++;
  g.bytes += size(join(root, name));
  groups.set(prefix, g);
}
if (left.length) {
  console.error(
    `\n${left.length} item(s) left in the test temp folder, ${([...groups.values()].reduce((n, g) => n + g.bytes, 0) / 1048576).toFixed(1)} MB:`,
  );
  for (const [prefix, g] of [...groups].sort((a, b) => b[1].bytes - a[1].bytes))
    console.error(
      `  ${String(g.count).padStart(4)}  ${(g.bytes / 1048576).toFixed(1).padStart(8)} MB  ${prefix}`,
    );
  console.error(
    'Create test folders with tempDir() from test/temp.js, and close stores, servers and child processes before the test process exits.',
  );
}
if (keep) console.error('Kept for inspection: ' + root);
else rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
if (!left.length)
  console.log(
    'Test temp leftovers: 0' + (keep ? ' (kept for inspection)' : ' (isolated folder removed)'),
  );
if (run.error) throw run.error;
// A run ended by a signal has no status; it never counts as a pass.
process.exitCode = run.status === null ? 1 : run.status || (left.length ? 1 : 0);
