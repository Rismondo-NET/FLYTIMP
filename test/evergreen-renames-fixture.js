import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';

export const now = () => Date.parse('2026-11-12T12:00:00Z');
export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
export const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value) + '\n');

export function evergreenFixture() {
  const root = tempDir('evergreen-renames-');
  cpSync(resolve('catalog'), join(root, 'catalog'), { recursive: true });
  const dataDir = join(root, 'data');
  const renames = readJson(join(root, 'catalog/evergreen-renames.json'));
  const rename = renames[0];
  const definitions = readJson(join(root, 'catalog/evergreen.json'));
  const overrides = readJson(join(root, 'catalog/overrides.json'));
  return { root, dataDir, renames, rename, definitions, overrides };
}

export function liveDefinitions(root, ids) {
  const path = join(root, 'runtime/EvergreenApps/Manifests');
  mkdirSync(path, { recursive: true });
  for (const id of ids)
    writeJson(join(path, id + '.json'), {
      Name: 'Live fixture display name',
      Source: 'https://example.test/product',
      Publisher: 'Unreviewed fixture publisher',
    });
}
