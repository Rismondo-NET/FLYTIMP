import { readFileSync, readdirSync, lstatSync, realpathSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';

export function safeReleasePath(path) {
  return (
    typeof path === 'string' &&
    path.length < 240 &&
    !/[\\:\x00-\x1f<>"|?*]/.test(path) &&
    !path.startsWith('/') &&
    path
      .split('/')
      .every(
        (p) =>
          p &&
          p !== '.' &&
          p !== '..' &&
          !/[. ]$/.test(p) &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      )
  );
}
export const allowedReleasePath = (path) =>
  safeReleasePath(path) &&
  /^(?:server\/|public\/|powershell\/|catalog\/|docs\/|test\/|tools\/|node_modules\/|package\.json$|package-lock\.json$|README\.md$|CONTRIBUTING\.md$|SECURITY\.md$|\.gitignore$)/.test(
    path,
  );
export function verifyPlatformStage(stage, version, commit) {
  const manifest = JSON.parse(readFileSync(join(stage, 'release-manifest.json'), 'utf8'));
  if (
    manifest.version !== version ||
    manifest.dirty !== false ||
    !/^([a-f0-9]{40}|[a-f0-9]{64})$/i.test(manifest.commit) ||
    (commit && manifest.commit !== commit)
  )
    throw Error('Release manifest identity does not match its GitHub tag.');
  if (!Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > 20000)
    throw Error('Release manifest file count is invalid.');
  const paths = new Set(),
    root = realpathSync(stage);
  let size = 0;
  for (const entry of manifest.files) {
    if (
      !allowedReleasePath(entry.path) ||
      !/^[a-f0-9]{64}$/i.test(entry.sha256) ||
      paths.has(entry.path.toLowerCase())
    )
      throw Error('Release manifest contains an unsafe or duplicate path.');
    paths.add(entry.path.toLowerCase());
    const file = resolve(stage, entry.path),
      rel = relative(root, realpathSync(file)),
      stat = lstatSync(file);
    if (
      isAbsolute(rel) ||
      rel.startsWith('..') ||
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      (size += stat.size) > 2 * 1024 ** 3 ||
      stat.size > 256 * 1024 ** 2
    )
      throw Error('Release file escaped its staging directory or exceeded a limit.');
    if (
      createHash('sha256').update(readFileSync(file)).digest('hex') !== entry.sha256.toLowerCase()
    )
      throw Error('Release file checksum mismatch: ' + entry.path);
  }
  const walk = (dir) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, item.name),
        rel = relative(stage, file).replaceAll('\\', '/');
      if (item.isSymbolicLink()) throw Error('Release symlinks are not supported.');
      if (item.isDirectory()) walk(file);
      else if (rel !== 'release-manifest.json' && !paths.has(rel.toLowerCase()))
        throw Error('Release contains a file outside its manifest.');
    }
  };
  walk(stage);
  for (const required of [
    'server/index.js',
    'public/index.html',
    'package.json',
    'package-lock.json',
    'tools/Deploy-Release.ps1',
    'node_modules/express/package.json',
  ])
    if (!paths.has(required.toLowerCase()))
      throw Error('Release archive is incomplete: ' + required);
  const pkg = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8'));
  if (pkg.version !== version) throw Error('Package version differs from the release.');
  const minimum = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(pkg.engines?.node || '');
  const running = process.versions.node.split('.').map(Number),
    required = minimum?.slice(1).map(Number),
    difference = required?.findIndex((n, i) => n !== running[i]);
  if (!minimum || (difference >= 0 && required[difference] > running[difference]))
    throw Error('This release requires a host-managed Node runtime upgrade.');
  return manifest;
}

export function releaseExtraFiles(root, manifest) {
  const allowed = new Set(manifest.files.map((e) => e.path.toLowerCase())),
    extras = [];
  function walk(folder) {
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, item.name),
        name = relative(root, path).replaceAll('\\', '/');
      if (item.isSymbolicLink()) extras.push(name);
      else if (item.isDirectory()) walk(path);
      else if (!allowed.has(name.toLowerCase())) extras.push(name);
    }
  }
  for (const name of [
    'server',
    'public',
    'powershell',
    'catalog',
    'docs',
    'test',
    'tools',
    'node_modules',
  ]) {
    const path = join(root, name);
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) extras.push(name);
      else if (stat.isDirectory()) walk(path);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  for (const name of [
    'package.json',
    'package-lock.json',
    'README.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    '.gitignore',
  ]) {
    if (!allowed.has(name.toLowerCase()))
      try {
        lstatSync(join(root, name));
        extras.push(name);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
  }
  return extras.sort();
}
