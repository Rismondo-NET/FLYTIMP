import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowedReleasePath, verifyPlatformStage } from '../server/platform-release.js';
import { npmScript, verifyReleaseDependencies } from './release-dependencies.mjs';
import { verifyLicenses, verifyReleaseContents } from './release-licenses.mjs';

/** @param {string} path */
const privateSourcePath = (path) =>
  /(?:^|\/)(?:data|runtime|artifacts|\.research|\.cache|\.evidence|coverage)(?:\/|$)/i.test(path) ||
  /(?:^|\/)\.env(?:\.|$)|\.(?:pfx|p12|pem|key|sqlite(?:-.*)?|log)$/i.test(path);

/** @param {string} root */
export function trackedReleaseFiles(root) {
  return execFileSync('git', ['ls-files', '--cached', '-z'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  })
    .split('\0')
    .filter((path) => path && allowedReleasePath(path) && !path.startsWith('node_modules/'))
    .map((path) => {
      if (privateSourcePath(path)) throw Error('Private file in release source: ' + path);
      return path;
    });
}

/** @param {string} root @param {string} tag @param {string} expectedCommit */
export function verifyReleaseSource(root, tag, expectedCommit) {
  if (!/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag || ''))
    throw Error('Release tag must be vX.Y.Z without leading zeros or a prerelease suffix.');
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(expectedCommit || ''))
    throw Error('Supply the full expected source commit.');
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  const commit = git('rev-parse', 'HEAD');
  if (commit !== expectedCommit || git('rev-parse', 'refs/tags/' + tag + '^{commit}') !== commit)
    throw Error('HEAD and the release tag must match the triggering source commit.');
  try {
    git('rev-parse', '--verify', 'refs/remotes/origin/main^{commit}');
  } catch {
    throw Error(
      'Release source requires refs/remotes/origin/main; fetch origin main before verification.',
    );
  }
  try {
    git('merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main');
  } catch {
    throw Error('The tagged source commit must be contained in refs/remotes/origin/main.');
  }
  if (git('status', '--porcelain', '--untracked-files=all'))
    throw Error('Release source checkout must be clean.');
  const version = tag.slice(1);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  if (
    pkg.version !== version ||
    lock.version !== version ||
    lock.packages?.['']?.version !== version
  )
    throw Error('Release tag version must match package.json and package-lock.json.');
  if (!existsSync(join(root, 'docs', 'RELEASE-' + version + '.md')))
    throw Error('Release notes for the tag version are required.');
  return { version, commit };
}

/** @param {Record<string, string>} scripts */
export function releaseQualityScripts(scripts) {
  const gates = ['format:check', 'check:syntax', 'typecheck'];
  for (const name of gates)
    if (!scripts[name]) throw Error('Missing release quality gate: ' + name);
  return gates;
}

/** @param {string} root */
export function runReleaseQuality(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const npm = npmScript();
  const scripts = releaseQualityScripts(pkg.scripts);
  for (const script of scripts)
    execFileSync(process.execPath, [npm, 'run', script], {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
    });
}

/** @param {string} stage @param {string} version @param {string} commit */
export function verifyReleaseStage(stage, version, commit) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit || ''))
    throw Error('Supply the full expected source commit.');
  const manifest = verifyPlatformStage(stage, version, commit);
  const lock = JSON.parse(readFileSync(join(stage, 'package-lock.json'), 'utf8'));
  if (lock.version !== version || lock.packages?.['']?.version !== version)
    throw Error('Release lockfile version mismatch.');
  for (const entry of manifest.files)
    if (!entry.path.startsWith('node_modules/') && privateSourcePath(entry.path))
      throw Error('Private file in release stage: ' + entry.path);
  for (const [path, entry] of Object.entries(lock.packages))
    if (entry.dev && manifest.files.some((file) => file.path.startsWith(path + '/')))
      throw Error('Development dependency in release stage: ' + path);
  const dependencies = verifyReleaseDependencies(stage);
  verifyLicenses(stage, commit);
  verifyReleaseContents(
    stage,
    manifest.files.map((entry) => entry.path),
  );
  return { version, commit: manifest.commit, files: manifest.files.length, dependencies };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, first, second, third] = process.argv.slice(2);
  if (mode === 'source')
    console.log(JSON.stringify(verifyReleaseSource(resolve('.'), first, second)));
  else if (mode === 'quality') runReleaseQuality(resolve('.'));
  else if (mode === 'stage')
    console.log(JSON.stringify(verifyReleaseStage(resolve(first), second, third)));
  else
    throw Error(
      'Usage: release-build.mjs source <tag> <commit> | quality | stage <root> <version> <commit>',
    );
}
