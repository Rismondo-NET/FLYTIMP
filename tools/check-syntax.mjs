import { readdirSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { availableParallelism } from 'node:os';

// Resolve from this tool so direct invocation also works outside the repository.
const root = fileURLToPath(new URL('../', import.meta.url));
const extensions = new Set(['.js', '.mjs', '.cjs']);
// Dependencies, local runtime data and generated output are never maintained source.
const excludedDirectories = new Set([
  'node_modules',
  'vendor',
  'runtime',
  'data',
  'artifacts',
  'dist',
  'build',
  'coverage',
  'golden',
  '.cache',
  '.git',
]);

function discover(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && !excludedDirectories.has(entry.name.toLowerCase())) {
      files.push(...discover(path));
    } else if (entry.isFile() && extensions.has(extname(entry.name).toLowerCase())) {
      files.push(path);
    }
    // Do not follow symlinks into dependencies, generated output or another tree.
  }
  return files;
}

// One Node process per file keeps `node --check` semantics exactly; a bounded pool runs them
// side by side, and results are reported in sorted file order whatever order they finish in.
function checkFile(file) {
  return new Promise((done) => {
    execFile(
      process.execPath,
      ['--check', file],
      { cwd: root, shell: false, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => done({ file, error, stdout, stderr }),
    );
  });
}

async function checkAll(files) {
  const results = new Array(files.length);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const index = next++;
      results[index] = await checkFile(files[index]);
    }
  };
  const workers = Math.max(1, Math.min(8, availableParallelism(), files.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

try {
  const files = ['server', 'public', 'tools', 'test']
    .flatMap((directory) => discover(join(root, directory)))
    .sort();
  let failures = 0;
  for (const { file, error, stdout, stderr } of await checkAll(files)) {
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    if (error) {
      failures++;
      console.error(`Syntax check failed: ${relative(root, file).replaceAll('\\', '/')}`);
      // A numeric code is Node's own exit status; anything else is a failure to run it.
      if (typeof error.code !== 'number') console.error(error.message);
      if (error.signal) console.error(`Node terminated with ${error.signal}`);
    }
  }
  if (failures) {
    console.error(`Syntax checks failed for ${failures} of ${files.length} files.`);
    process.exitCode = 1;
  } else {
    console.log(`Syntax checked ${files.length} JavaScript files.`);
  }
} catch (error) {
  console.error(`Syntax check discovery failed: ${error.message}`);
  process.exitCode = 1;
}
