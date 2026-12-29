import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { verifyReleaseDependencies } from '../tools/release-dependencies.mjs';
import { tempDir } from './temp.js';

test('release lockfile agrees with the installed dependency versions and metadata', () => {
  assert.ok(verifyReleaseDependencies(resolve('.')) > 0);
});

test('release packaging rejects a lockfile that differs from the tested dependency tree', () => {
  const root = tempDir('flytimp-lock-');
  mkdirSync(join(root, 'node_modules/example'), { recursive: true });
  const installed = { version: '0.2.0', dependencies: { child: '1.0.0' } };
  writeFileSync(join(root, 'node_modules/example/package.json'), JSON.stringify(installed));
  const save = (entry) =>
    writeFileSync(
      join(root, 'package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/example': entry } }),
    );
  save({ ...installed, version: '0.4.0' });
  assert.throws(() => verifyReleaseDependencies(root), /version mismatch/);
  save({ ...installed, dependencies: { child: '2.0.0' } });
  assert.throws(() => verifyReleaseDependencies(root), /metadata mismatch/);
  save(installed);
  assert.equal(verifyReleaseDependencies(root), 1);
});
