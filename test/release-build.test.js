import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  releaseQualityScripts,
  trackedReleaseFiles,
  verifyReleaseSource,
  verifyReleaseStage,
} from '../tools/release-build.mjs';
import { stampSourceOffer } from '../tools/release-dependencies.mjs';
import { NOTICES, thirdPartyNotices } from '../tools/third-party-notices.mjs';
import { tempDir } from './temp.js';

const version = '1.2.3';
const commit = 'a'.repeat(40);
const packageTool = fileURLToPath(new URL('../tools/package-release.mjs', import.meta.url));
const archiveTool = fileURLToPath(new URL('../tools/Build-ReleaseArchive.ps1', import.meta.url));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

function put(root, path, value) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}
function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
}
function sourceFixture() {
  const root = tempDir('flytimp-release-source-');
  put(root, 'package.json', { name: 'release-fixture', version });
  put(root, 'package-lock.json', {
    name: 'release-fixture',
    version,
    lockfileVersion: 3,
    packages: { '': { name: 'release-fixture', version } },
  });
  put(root, '.gitignore', 'node_modules/\ndata/\n*.log\n.env\n*.pfx\n');
  put(root, 'docs/RELEASE-' + version + '.md', 'Synthetic release notes.');
  put(root, 'public/index.html', '<html>fixture</html>');
  put(root, 'server/index.js', 'export const fixture = true;\n');
  git(root, 'init', '--quiet');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'add', '.');
  git(
    root,
    '-c',
    'user.name=Release fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'fixture',
  );
  git(root, 'tag', 'v' + version);
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return { root, commit: git(root, 'rev-parse', 'HEAD') };
}

test('release source requires a stable matching tag, exact commit, clean checkout and release notes', () => {
  const f = sourceFixture();
  assert.deepEqual(verifyReleaseSource(f.root, 'v' + version, f.commit), {
    version,
    commit: f.commit,
  });
  git(
    f.root,
    '-c',
    'user.name=Release fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'tag',
    '-a',
    'v9.9.9',
    '-m',
    'annotated tag',
  );
  assert.throws(() => verifyReleaseSource(f.root, 'v9.9.9', f.commit), /version must match/);
  for (const tag of ['v01.2.3', 'v1.2', 'v1.2.3-beta', '1.2.3', 'v1.2.3.4'])
    assert.throws(() => verifyReleaseSource(f.root, tag, f.commit), /tag must be/);
  assert.throws(
    () => verifyReleaseSource(f.root, 'v' + version, commit),
    /triggering source commit/,
  );
  put(f.root, 'server/index.js', 'changed');
  assert.throws(() => verifyReleaseSource(f.root, 'v' + version, f.commit), /must be clean/);
  git(f.root, 'add', '.');
  git(
    f.root,
    '-c',
    'user.name=Release fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'changed source',
  );
  assert.throws(
    () => verifyReleaseSource(f.root, 'v' + version, git(f.root, 'rev-parse', 'HEAD')),
    /triggering source commit/,
  );
});

test('release source accepts a tagged ancestor of origin/main', () => {
  const f = sourceFixture();
  put(f.root, 'server/index.js', 'later main source');
  git(f.root, 'add', '.');
  git(
    f.root,
    '-c',
    'user.name=Release fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'advance main',
  );
  git(f.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(f.root, 'checkout', '--quiet', '--detach', f.commit);
  assert.deepEqual(verifyReleaseSource(f.root, 'v' + version, f.commit), {
    version,
    commit: f.commit,
  });
});

test('release source rejects a tagged commit not contained in origin/main', () => {
  const f = sourceFixture();
  const other = git(
    f.root,
    '-c',
    'user.name=Release fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit-tree',
    git(f.root, 'rev-parse', 'HEAD^{tree}'),
    '-m',
    'unrelated main',
  );
  git(f.root, 'update-ref', 'refs/remotes/origin/main', other);
  assert.throws(
    () => verifyReleaseSource(f.root, 'v' + version, f.commit),
    /tagged source commit must be contained in refs\/remotes\/origin\/main/,
  );
});

test('release source rejects a missing origin/main ref with fetch guidance', () => {
  const f = sourceFixture();
  git(f.root, 'update-ref', '-d', 'refs/remotes/origin/main');
  assert.throws(
    () => verifyReleaseSource(f.root, 'v' + version, f.commit),
    /requires refs\/remotes\/origin\/main; fetch origin main/,
  );
});

test('packaging copies tracked source and excludes ignored nested credentials, data, evidence and development installs', () => {
  const f = sourceFixture();
  put(f.root, 'public/.env', 'synthetic credential');
  put(f.root, 'server/data/customer.json', 'synthetic customer');
  put(f.root, 'docs/local.log', 'synthetic evidence');
  put(f.root, 'tools/local.pfx', 'synthetic certificate');
  put(f.root, 'node_modules/prettier/package.json', { version: '0.0.0' });
  assert.equal(verifyReleaseSource(f.root, 'v' + version, f.commit).commit, f.commit);
  const stage = join(tempDir('flytimp-release-package-'), 'stage');
  execFileSync(process.execPath, [packageTool, stage], {
    cwd: f.root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
  const manifest = JSON.parse(readFileSync(join(stage, 'release-manifest.json'), 'utf8'));
  assert.equal(manifest.dirty, false);
  assert.equal(manifest.commit, f.commit);
  assert.deepEqual(
    manifest.files.map((file) => file.path).sort(),
    trackedReleaseFiles(f.root).sort(),
  );
  for (const file of manifest.files)
    assert.equal(hash(readFileSync(join(stage, file.path))), file.sha256);
  for (const path of [
    'public/.env',
    'server/data',
    'docs/local.log',
    'tools/local.pfx',
    'node_modules/prettier',
  ])
    assert.equal(existsSync(join(stage, path)), false, path);
});

test('packaging refuses dirty source before installing or creating a stage', () => {
  const f = sourceFixture();
  put(f.root, 'server/index.js', 'dirty');
  const stage = join(tempDir('flytimp-release-dirty-'), 'stage');
  const result = spawnSync(process.execPath, [packageTool, stage], {
    cwd: f.root,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Commit source changes/);
  assert.equal(existsSync(stage), false);
});

test('release quality requires formatting, syntax and aggregate types in that order', () => {
  const scripts = {
    'format:check': 'formatter',
    'check:syntax': 'syntax',
    typecheck: 'both',
    check: 'npm run test:temp',
    'typecheck:node': 'node',
    'typecheck:browser': 'browser',
  };
  assert.deepEqual(releaseQualityScripts(scripts), ['format:check', 'check:syntax', 'typecheck']);
  for (const name of ['format:check', 'check:syntax', 'typecheck']) {
    const incomplete = { ...scripts };
    delete incomplete[name];
    assert.throws(() => releaseQualityScripts(incomplete), {
      message: 'Missing release quality gate: ' + name,
    });
  }
});

const MIT_FIXTURE = readFileSync(
  new URL('../public/legal/notices/packagefactory.txt', import.meta.url),
  'utf8',
);
function stageFixture() {
  const root = tempDir('flytimp-release-stage-');
  put(root, 'server/index.js', 'fixture');
  put(root, 'public/index.html', 'fixture');
  put(root, 'tools/Deploy-Release.ps1', 'fixture');
  put(root, '.gitignore', 'data/\n');
  put(root, 'package.json', {
    version,
    license: 'AGPL-3.0-only',
    repository: 'https://example.invalid/project.git',
    engines: { node: '>=24.0.0' },
    dependencies: { express: '1.0.0' },
  });
  put(root, 'node_modules/express/package.json', { version: '1.0.0', license: 'MIT' });
  put(root, 'node_modules/express/LICENSE', MIT_FIXTURE);
  put(root, 'package-lock.json', {
    version,
    lockfileVersion: 3,
    packages: {
      '': { version, license: 'AGPL-3.0-only' },
      'node_modules/express': { version: '1.0.0' },
      'node_modules/development-only': { version: '2.0.0', dev: true },
    },
  });
  for (const path of [
    'public/legal',
    'public/icons',
    'public/report-fonts',
    'powershell/LICENSE-NOTICE.txt',
    'docs/LICENSING.md',
    'docs/THIRD-PARTY.md',
  ])
    cpSync(new URL('../' + path, import.meta.url), join(root, path), { recursive: true });
  stampSourceOffer(root, commit);
  put(root, NOTICES, thirdPartyNotices(root));
  saveManifest(root);
  return root;
}
function saveManifest(root, dirty = false) {
  const files = [];
  function walk(dir, prefix = '') {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = prefix + item.name;
      if (item.isDirectory()) walk(join(dir, item.name), path + '/');
      else if (path !== 'release-manifest.json')
        files.push({ path, sha256: hash(readFileSync(join(dir, item.name))) });
    }
  }
  walk(root);
  put(root, 'release-manifest.json', { version, commit, dirty, files });
}

test('offline stage validation rejects corrupted files, extra files, wrong identity and development dependencies', () => {
  const root = stageFixture();
  assert.equal(verifyReleaseStage(root, version, commit).dependencies, 1);
  assert.throws(() => verifyReleaseStage(root, version, ''), /full expected source commit/);
  assert.throws(() => verifyReleaseStage(root, version, 'b'.repeat(40)), /identity/);
  put(root, 'public/index.html', 'tampered');
  assert.throws(() => verifyReleaseStage(root, version, commit), /checksum/);
  saveManifest(root);
  put(root, 'public/orphan.js', 'extra');
  assert.throws(() => verifyReleaseStage(root, version, commit), /outside its manifest/);
  saveManifest(root, true);
  assert.throws(() => verifyReleaseStage(root, version, commit), /identity/);
  put(root, 'node_modules/development-only/package.json', { version: '2.0.0' });
  saveManifest(root);
  assert.throws(() => verifyReleaseStage(root, version, commit), /Development dependency/);
});

test('offline stage validation rejects customer data and credentials even when listed with valid hashes', () => {
  for (const path of [
    'server/data/customer.json',
    'public/.env',
    'tools/private.key',
    'docs/local.log',
  ]) {
    const root = stageFixture();
    put(root, path, 'synthetic private content');
    saveManifest(root);
    assert.throws(() => verifyReleaseStage(root, version, commit), /Private file/);
  }
});

test('offline stage validation rejects missing license material and bundled binaries', () => {
  const rejects = (change, message) => {
    const root = stageFixture();
    change(root);
    saveManifest(root);
    assert.throws(() => verifyReleaseStage(root, version, commit), message);
  };
  rejects((root) => rmSync(join(root, 'powershell/LICENSE-NOTICE.txt')), /LICENSE-NOTICE\.txt/);
  rejects((root) => put(root, 'public/legal/index.html', 'missing'), /source offer/);
  rejects((root) => rmSync(join(root, 'public/legal/NOTICE.txt')), /NOTICE\.txt/);
  rejects((root) => put(root, 'public/legal/LICENSE.txt', 'Another license'), /LICENSE\.txt/);
  rejects((root) => put(root, NOTICES, 'Out of date'), /THIRD-PARTY-NOTICES/);
  rejects(
    (root) =>
      put(root, 'node_modules/express/package.json', { version: '1.0.0', license: 'SSPL-1.0' }),
    /SSPL-1\.0/,
  );
  rejects((root) => rmSync(join(root, 'node_modules/express/LICENSE')), /no license file/);
  for (const text of [
    '',
    'NOTICE',
    'Permission is hereby granted, free of charge',
    MIT_FIXTURE + '\nCommons\nClause',
    MIT_FIXTURE.slice(0, -40),
  ])
    rejects((root) => put(root, 'node_modules/express/LICENSE', text), /does not match MIT/);
  rejects((root) => put(root, 'public/bundle.js', 'x'.repeat(200_000)), /public\/bundle\.js/);
  rejects((root) => put(root, 'tools/helper.exe', 'synthetic'), /helper\.exe/);
  rejects((root) => put(root, 'server/helper.js', 'MZ\0\0'), /helper\.js/);
  rejects((root) => put(root, 'node_modules/express/a.js', 'x'.repeat(200_000)), /express\/a\.js/);
});

test(
  'Windows archive round trip preserves the root layout, hidden files, manifest hashes and ZIP checksum',
  { skip: process.platform !== 'win32' },
  () => {
    const stage = stageFixture();
    const bootstrap = readFileSync(new URL('../powershell/Get-FLYTIMP.ps1', import.meta.url));
    put(stage, 'powershell/Get-FLYTIMP.ps1', bootstrap.toString('utf8'));
    saveManifest(stage);
    const output = join(tempDir('flytimp-release-archive-'), 'artifacts');
    execFileSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        archiveTool,
        '-Stage',
        stage,
        '-Version',
        version,
        '-Commit',
        commit,
        '-Output',
        output,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    const zip = join(output, 'FLYTIMP-' + version + '.zip');
    assert.equal(
      readFileSync(zip + '.sha256', 'utf8'),
      hash(readFileSync(zip)) + '  FLYTIMP-' + version + '.zip\n',
    );
    assert.deepEqual(readFileSync(join(output, 'Get-FLYTIMP.ps1')), bootstrap);
    assert.equal(
      readFileSync(join(output, 'Get-FLYTIMP.ps1.sha256'), 'utf8'),
      hash(bootstrap) + '  Get-FLYTIMP.ps1\n',
    );
    assert.deepEqual(readdirSync(output).sort(), [
      'FLYTIMP-' + version + '.zip',
      'FLYTIMP-' + version + '.zip.sha256',
      'Get-FLYTIMP.ps1',
      'Get-FLYTIMP.ps1.sha256',
    ]);
    const entries = execFileSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-Command',
        '$ErrorActionPreference="Stop"; Add-Type -AssemblyName System.IO.Compression.FileSystem; $zip=[IO.Compression.ZipFile]::OpenRead($env:FLYTIMP_TEST_ZIP_PATH); try { $zip.Entries.FullName } finally { $zip.Dispose() }',
      ],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, FLYTIMP_TEST_ZIP_PATH: zip } },
    )
      .trim()
      .split(/\r?\n/);
    assert.ok(entries.includes('.gitignore'));
    assert.ok(entries.includes('release-manifest.json'));
    assert.ok(entries.includes('server/index.js'));
    assert.ok(entries.every((entry) => !entry.startsWith('FLYTIMP-')));
  },
);
