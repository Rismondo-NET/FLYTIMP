import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './temp.js';

test('a names-only hard-link snapshot cannot preserve bytes changed in place by a failed upgrade', () => {
  const root = tempDir('hardlink-safety-');
  mkdirSync(join(root, 'installed'));
  mkdirSync(join(root, 'snapshot'));
  const live = join(root, 'installed', 'dependency.dll');
  const saved = join(root, 'snapshot', 'dependency.dll');
  writeFileSync(live, 'original working dependency');
  linkSync(live, saved);
  assert.equal(statSync(live).ino, statSync(saved).ino);
  // Inert file operations only: an engine may truncate/patch first, then remove the name on rollback.
  writeFileSync(live, 'partial replacement');
  unlinkSync(live);
  linkSync(saved, live);
  assert.equal(readFileSync(live, 'utf8'), 'partial replacement');
  assert.notEqual(readFileSync(live, 'utf8'), 'original working dependency');
});
