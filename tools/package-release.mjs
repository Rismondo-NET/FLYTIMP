// Package tracked source and freshly staged production dependencies.
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { stageReleaseDependencies } from './release-dependencies.mjs';
import { trackedReleaseFiles } from './release-build.mjs';
const root = resolve('.'),
  version = JSON.parse(readFileSync(join(root, 'package.json')).toString('utf8')).version;
const args = process.argv.slice(2),
  allowDirty = args.includes('--allow-dirty'),
  stageArg = args.find((a) => a !== '--allow-dirty');
// Releases are traceable to the exact commit they were built from; uncommitted source is refused.
const git = (...command) => execFileSync('git', command, { cwd: root, encoding: 'utf8' }).trim();
const commit = git('rev-parse', 'HEAD'),
  dirty = git('status', '--porcelain').length > 0;
if (dirty && !allowDirty)
  throw Error(
    'Commit source changes before packaging a release. Use --allow-dirty only for a local test stage.',
  );

const stage = resolve(stageArg || join('.research', `release-${version}-${Date.now()}`));
if (existsSync(stage)) throw Error('Choose a new staging directory');
mkdirSync(stage, { recursive: true });
// Deployment hosts enforce Assert-FlytimpStageAcl after importing this build artifact.
// Copy only tracked allow-listed files: ignored evidence and secrets can exist
// inside source directories even while git status reports a clean checkout.
for (const name of trackedReleaseFiles(root)) {
  const source = join(root, name);
  if (!lstatSync(source).isFile()) throw Error('Unsupported tracked release entry: ' + name);
  const target = join(stage, name);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}
stageReleaseDependencies(root, stage);
const files = [];
function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) walk(path);
    else if (e.isFile())
      files.push({
        path: relative(stage, path).replaceAll('\\', '/'),
        sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
      });
    else throw Error('Unsupported release entry');
  }
}
walk(stage);
files.sort((a, b) => a.path.localeCompare(b.path));
writeFileSync(
  join(stage, 'release-manifest.json'),
  JSON.stringify({ version, commit, dirty, createdAt: new Date().toISOString(), files }, null, 2) +
    '\n',
);
console.log(JSON.stringify({ stage, version, commit, dirty, files: files.length }));
