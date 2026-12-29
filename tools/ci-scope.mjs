import { makePlan, outputPlan } from './ci-partition.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FULL_SUITE = ['test/*.test.js'];
const DOCUMENT = /^(?:docs\/.+|[^/]+)\.md$/;

/**
 * True only when every changed file is documentation.
 * @param {string[]} changed
 */
export const documentationOnly = (changed) =>
  changed.length > 0 && changed.every((path) => DOCUMENT.test(path));

// A test that builds a document name from pieces is not recognised.
export const documentationTests = (root) =>
  readdirSync(join(root, 'test'))
    .filter((name) => name.endsWith('.test.js'))
    .filter((name) => /docs|\.md\b|README/.test(readFileSync(join(root, 'test', name), 'utf8')))
    .sort()
    .map((name) => 'test/' + name);

function indirectReader(root, changed) {
  const names = changed.map((file) => basename(file).toLowerCase());
  for (const dir of ['server', 'public', 'powershell', 'test']) {
    const folder = join(root, dir);
    for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
      if (
        !entry.isFile() ||
        (dir === 'test' && entry.parentPath === folder && entry.name.endsWith('.test.js'))
      )
        continue;
      const source = readFileSync(join(entry.parentPath, entry.name), 'utf8').toLowerCase();
      if (names.some((name) => source.includes(name))) return true;
      if (dir === 'test' && /\bdocs\b|(?:readfile|get-content|readall)[^;]*\.md\b/.test(source))
        return true;
    }
  }
  return false;
}

/** @param {string} root @param {string[]} changed */
export function testFiles(root, changed) {
  if (!documentationOnly(changed)) return FULL_SUITE;
  try {
    if (indirectReader(root, changed)) return FULL_SUITE;
    const tests = documentationTests(root);
    return tests.length && tests.every((file) => /^test\/[\w.-]+\.test\.js$/.test(file))
      ? tests
      : FULL_SUITE;
  } catch {
    return FULL_SUITE;
  }
}

/**
 * Reads `git diff --name-status --no-renames -z`. Returns the changed files, or nothing when the
 * change is not a plain edit, so that the complete suite runs.
 * @param {string} output
 * @returns {string[]}
 */
export function editedFiles(output) {
  const fields = output.split('\0');
  if (fields.pop() !== '' || fields.length % 2) return [];
  const edited = fields.filter((_, index) => index % 2);
  return fields.every((field, index) => index % 2 || field === 'M') ? edited : [];
}

function main() {
  const root = resolve('.');
  let changed = [];
  // A pull request is checked out as its merge commit, whose first parent is the base branch.
  // --no-renames lists a rename as a removal and an addition.
  try {
    if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
      const diff = execFileSync(
        'git',
        ['diff', '--name-status', '--no-renames', '-z', 'HEAD^1', 'HEAD'],
        {
          cwd: root,
          encoding: 'utf8',
          windowsHide: true,
        },
      );
      changed = editedFiles(diff);
    }
  } catch {
    console.log('Cannot identify changed files. Running the complete suite.');
  }
  const files = testFiles(root, changed);
  const complete = files === FULL_SUITE;
  outputPlan(makePlan(files));
  console.log(
    complete
      ? 'Running the complete suite.'
      : `Documentation only: running the ${files.length} tests mentioning documentation.`,
  );
  appendFileSync(process.env.GITHUB_OUTPUT, `complete=${complete}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
