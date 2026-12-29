import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';

function fixture() {
  const root = tempDir('flytimp-syntax-');
  for (const directory of ['server', 'public', 'tools', 'test']) {
    mkdirSync(join(root, directory));
  }
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  copyFileSync(
    new URL('../tools/check-syntax.mjs', import.meta.url),
    join(root, 'tools/check-syntax.mjs'),
  );
  return root;
}

function source(root, path, contents) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function check(root) {
  const result = spawnSync(process.execPath, [join(root, 'tools/check-syntax.mjs')], {
    // The checker must find its own repository even when launched from elsewhere.
    cwd: dirname(root),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.ifError(result.error);
  return result;
}

test('syntax checks discover new nested JS, MJS and CJS in every source root without execution', () => {
  const root = fixture();
  assert.match(check(root).stdout, /Syntax checked 1 JavaScript files/);
  for (const directory of ['server', 'public', 'tools', 'test']) {
    for (const extension of ['js', 'mjs', 'cjs']) {
      source(
        root,
        `${directory}/new nested/deeper/source file.${extension}`,
        'throw new Error("Do not execute");',
      );
    }
  }
  // These bodies would fail or create a marker if the checker executed/imported them.
  source(root, 'server/new nested/deeper/source file.js', 'import "./missing.js";');
  source(root, 'tools/new nested/deeper/source file.mjs', 'import "./missing.mjs";');
  source(root, 'public/new nested/deeper/source file.js', 'document.querySelector("body");');
  const marker = join(root, 'executed.txt');
  source(
    root,
    'test/new nested/deeper/source file.cjs',
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');`,
  );
  const result = check(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Syntax checked 13 JavaScript files/);
  assert.equal(existsSync(marker), false);
});

for (const [directory, extension] of [
  ['server', 'js'],
  ['public', 'js'],
  ['tools', 'mjs'],
  ['test', 'cjs'],
]) {
  test(`invalid nested ${extension} syntax in ${directory} fails and identifies the file`, () => {
    const root = fixture();
    const path = `${directory}/new nested/deeper/broken file.${extension}`;
    source(root, path, 'const broken = ;');
    const result = check(root);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(`Syntax check failed: ${path}`), result.stderr);
    assert.match(result.stderr, /SyntaxError/);
  });
}

test('syntax checks ignore dependencies, generated output and files outside the maintained scope', () => {
  const root = fixture();
  for (const directory of ['server', 'public', 'tools', 'test']) {
    for (const excluded of [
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
    ]) {
      source(root, `${directory}/nested/${excluded}/deeper/broken.js`, 'const broken = ;');
    }
    source(root, `${directory}/nested/ignored.txt`, 'const broken = ;');
  }
  for (const path of ['node_modules/broken.js', 'catalog/broken.mjs', 'outside.cjs']) {
    source(root, path, 'const broken = ;');
  }
  const result = check(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Syntax checked 1 JavaScript files/);
});

test('syntax checks report every failing file', () => {
  const root = fixture();
  source(root, 'server/first.js', 'const broken = ;');
  source(root, 'test/second.cjs', 'const broken = ;');
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Syntax check failed: server\/first.js/);
  assert.match(result.stderr, /Syntax check failed: test\/second.cjs/);
  assert.match(result.stderr, /Syntax checks failed for 2 of 3 files/);
});

test('syntax checks fail when a maintained source root cannot be read', () => {
  const root = fixture();
  renameSync(join(root, 'server'), join(root, 'server-moved'));
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Syntax check discovery failed/);
  assert.match(result.stderr, /server/);
});
