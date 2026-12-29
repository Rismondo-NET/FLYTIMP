import { runningAppBuildPayload } from '../server/running-app-settings.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Store } from '../server/store.js';
import {
  ContentRefresh,
  compareContent,
  contentBuildKeyInputs,
} from '../server/content-refresh.js';
import {
  contentArtifacts,
  contentFingerprintNormalizationVersion,
} from '../server/content-artifacts.js';
import { buildKey, fileHash, hash } from '../server/reuse.js';
import { defaults, discoveryKey } from '../server/domain.js';
import { Attention } from '../server/attention.js';
// Scratch folders live inside the test's own temp folder (test/temp.js removes it at exit).
const previewScratch = (dir) => {
  const path = join(dir, 'content-preview-' + randomUUID());
  mkdirSync(path);
  return path;
};
import { tempDir } from './temp.js';
import { githubSelectionHash } from '../server/github-releases.js';

const at = Date.parse('2026-10-02T12:00:00Z');
const fingerprints = (patch = {}) => ({
  schema: 1,
  normalizationVersion: contentFingerprintNormalizationVersion,
  detection: 'd',
  requirement: 'r',
  requirementProperties: 'rp',
  commands: 'c',
  updateCommands: 'uc',
  payload: 'p',
  payloadExceptDetection: 'p',
  cosmetic: 'i',
  ...patch,
});
function fixture() {
  const dataDir = tempDir('content-refresh-');
  let clock = at;
  const store = new Store(join(dataDir, 'db.sqlite'), { now: () => clock });
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: randomUUID(),
    name: 'Customer',
    settings: defaults,
  });
  const recipe = store.put('recipe', {
    ...JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0],
    id: randomUUID(),
    tenantId: tenant.id,
  });
  const release = store.put('release', {
    id: tenant.id + ':' + recipe.id,
    tenantId: tenant.id,
    recipeId: recipe.id,
    version: '5.7',
    architecture: recipe.architecture,
    type: 'exe',
    uri: 'https://example.invalid/setup.exe',
    discoveryKey: discoveryKey(recipe),
  });
  const old = store.put('build', {
    id: randomUUID(),
    tenantId: tenant.id,
    recipeId: recipe.id,
    recipe,
    release,
    settings: defaults,
    buildKey: 'older-generator',
    createdAt: new Date(at - 86400000).toISOString(),
  });
  const build = store.put('build', {
    ...old,
    id: randomUUID(),
    ...runningAppBuildPayload(store, tenant, { recipe, settings: defaults }),
    buildKey: buildKey(
      resolve('.'),
      runningAppBuildPayload(store, tenant, { recipe, release, settings: defaults }),
    ),
    createdAt: new Date(at).toISOString(),
  });
  const pubs = [false, true].map((updatesOnly) =>
    store.put('publication', {
      id: randomUUID(),
      tenantId: tenant.id,
      recipeId: recipe.id,
      buildId: old.id,
      buildKey: old.buildKey,
      appId: randomUUID(),
      version: release.version,
      updatesOnly,
    }),
  );
  const measured = [];
  const worker = { root: resolve('.'), dataDir };
  const service = new ContentRefresh(store, worker, {
    now: () => clock,
    measure: async (_root, input) => {
      measured.push(input);
      return fingerprints(
        input.build.id === old.id ? { detection: 'older', requirement: 'older' } : {},
      );
    },
  });
  return {
    store,
    tenant,
    recipe,
    release,
    old,
    build,
    pubs,
    service,
    worker,
    measured,
    advance: (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
}

test('legacy transport flags only affected retained detectors until an exact publication is confirmed', async () => {
  const f = fixture();
  try {
    const path = join(f.worker.dataDir, 'detector.ps1');
    const old = { ...f.old, detectionPath: path };
    for (const [source, signed, affected] of [
      ['Write-Output "healthy"', false, false],
      ['\uFEFFWrite-Output "healthy"', false, false],
      ['\uFEFFWrite-Output "München"', false, true],
      ['\uFEFFWrite-Output "healthy"', true, true],
    ]) {
      writeFileSync(path, source);
      old.detectionSha256 = await fileHash(path);
      old.codeSigning = { enabled: signed };
      const expected = await f.service.fingerprints(old);
      const actual = await f.service.publishedFingerprints(f.pubs[0], old);
      assert.equal(actual.detection !== expected.detection, affected);
      const confirmed = await f.service.publishedFingerprints(
        { ...f.pubs[0], publishedDetectionSha256: old.detectionSha256 },
        old,
      );
      assert.equal(confirmed.detection, expected.detection);
    }
  } finally {
    f.store.close();
  }
});

test('content reasons compare behaviour, publication purpose and missing evidence independently', () => {
  for (const reason of ['detection', 'requirement', 'commands', 'payload', 'cosmetic']) {
    const result = compareContent(fingerprints(), fingerprints({ [reason]: 'changed' }), true);
    assert.equal(result.state, 'behind');
    assert.deepEqual(result.reasons, [reason]);
  }
  assert.equal(
    compareContent(fingerprints(), fingerprints({ requirement: 'changed' }), false).state,
    'current',
  );
  assert.deepEqual(
    compareContent(fingerprints(), fingerprints({ requirementProperties: 'changed' }), false)
      .reasons,
    ['requirement'],
  );
  assert.equal(compareContent(null, fingerprints(), true).state, 'unknown');
  const partial = compareContent(
    fingerprints(),
    fingerprints({ payload: null, detection: 'changed' }),
    true,
  );
  assert.equal(partial.state, 'behind');
  assert.deepEqual(partial.unknown, ['payload']);
  assert.equal(
    compareContent(fingerprints({ payload: null }), fingerprints({ payload: null }), false).state,
    'unknown',
  );
});

test('assessments lazily backfill optional fingerprints once and never call Graph or scan builds in views', async () => {
  const f = fixture();
  try {
    await f.service.tick();
    assert.equal(f.measured.length, 2);
    const rows = f.service.rows(f.tenant);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.find((r) => r.updatesOnly).reasons, ['detection', 'requirement']);
    assert.deepEqual(rows.find((r) => !r.updatesOnly).reasons, ['detection']);
    assert.equal(rows[0].since, new Date(at).toISOString());
    assert.equal(f.store.get('build', f.old.id).buildKey, 'older-generator');
    f.advance(5 * 60000);
    await f.service.tick();
    assert.equal(f.measured.length, 2);
    const all = f.store.all.bind(f.store);
    f.store.all = (kind, tenant) => {
      assert.ok(!['build', 'job', 'publication', 'deploymentTelemetry'].includes(kind), kind);
      return all(kind, tenant);
    };
    assert.equal(f.service.view(f.tenant, f.recipe.id).counts.behind, 2);
    assert.equal(f.service.rows({ ...f.tenant, directoryId: 'other' }).length, 0);
    assert.equal(f.service.rows({ ...f.tenant, id: 'other' }).length, 0);
  } finally {
    f.store.close();
  }
});

test('legacy assessment caches are retried after the replay correction without changing build keys', async () => {
  const f = fixture();
  try {
    await f.service.tick();
    const legacyEpoch = hash([
      await contentBuildKeyInputs(f.worker.root),
      contentFingerprintNormalizationVersion,
    ]);
    const before = f.service.rows(f.tenant);
    for (const row of before) {
      f.store.put('contentAssessment', {
        ...row,
        epoch: legacyEpoch,
        assessmentKey: hash([
          f.tenant.directoryId,
          legacyEpoch,
          row.publishedBuildId,
          row.updatesOnly,
          row.inputs,
          row.expectedBuildKey,
          row.expectedBuildId,
        ]),
        state: 'unknown',
        unknown: ['payload'],
        retryAt: new Date(f.now() + 3600000).toISOString(),
      });
    }
    f.service.epoch = legacyEpoch;
    f.advance(5 * 60000);
    await f.service.tick();
    const after = f.service.rows(f.tenant);
    assert.ok(after.every((row) => row.state !== 'unknown'));
    assert.ok(after.every((row) => row.checkedAt === new Date(f.now()).toISOString()));
    assert.deepEqual(
      after.map((row) => row.expectedBuildKey).sort(),
      before.map((row) => row.expectedBuildKey).sort(),
    );
    assert.equal(f.store.get('build', f.old.id).buildKey, f.old.buildKey);
    assert.equal(
      f.store.get('build', f.old.id).contentFingerprints.normalizationVersion,
      contentFingerprintNormalizationVersion,
    );
  } finally {
    f.store.close();
  }
});

test('pruned builds, changed settings and changed publications never remain current', async () => {
  const f = fixture();
  try {
    await f.service.tick();
    f.store.remove('build', f.old.id);
    assert.equal(f.service.rows(f.tenant)[0].state, 'unknown');
    f.advance(5 * 60000);
    await f.service.tick();
    assert.equal(f.service.rows(f.tenant)[0].state, 'unknown');
    f.store.put('build', { ...f.old, contentFingerprints: fingerprints() });
    f.advance(5 * 60000);
    await f.service.tick();
    f.store.put('recipe', { ...f.recipe, installArgs: 'changed' });
    assert.equal(f.service.rows(f.tenant)[0].state, 'unknown');
    f.store.put('publication', { ...f.pubs[0], deletedAt: new Date(at).toISOString() });
    assert.equal(f.service.rows(f.tenant).length, 1);
  } finally {
    f.store.close();
  }
});

test('Home groups detection and requirement differences into one customer attention item', async () => {
  const f = fixture();
  try {
    await f.service.tick();
    const attention = new Attention(f.store, { contentRefresh: f.service, now: f.now });
    const items = attention.forTenant(f.tenant.id).filter((row) => row.kind === 'contentRefresh');
    assert.equal(items.length, 1);
    // Installation and Update only share the package that is ready.
    assert.equal(items[0].title, '1 rebuilt package is ready for review');
    f.store.put('build', { ...f.old, contentFingerprints: fingerprints({ cosmetic: 'old' }) });
    for (const pub of f.pubs) f.store.remove('contentAssessment', pub.id);
    f.advance(5 * 60000);
    await f.service.tick();
    // A cosmetic difference asks nobody for a rebuild; a package that is ready asks for its review.
    const titles = () =>
      attention
        .forTenant(f.tenant.id)
        .filter((row) => row.kind === 'contentRefresh')
        .map((row) => row.title);
    assert.deepEqual(titles(), ['1 rebuilt package is ready for review']);
    f.store.put('build', { ...f.build, artifactsDeletedAt: f.old.createdAt });
    assert.deepEqual(titles(), []);
  } finally {
    f.store.close();
  }
});

test('a local assessment finishing during shutdown does not reject after the store closes', async () => {
  const f = fixture();
  let finish, started;
  const launched = new Promise((resolve) => {
    started = resolve;
  });
  f.service.measure = async () =>
    new Promise((resolve) => {
      finish = resolve;
      started();
    });
  const pending = f.service.tick();
  await launched;
  f.store.close();
  finish(fingerprints());
  await assert.doesNotReject(pending);
});

test(
  'PowerShell content fingerprints ignore encoding, signing timestamps, whitespace and JSON key ordering',
  { skip: process.platform !== 'win32' },
  async () => {
    const dir = tempDir('content-fingerprints-');
    async function measured(name, script, icon = 'icon') {
      const source = join(dir, name);
      mkdirSync(join(source, 'Assets'), { recursive: true });
      const path = join(source, 'Invoke-AppDeployToolkit.ps1');
      writeFileSync(path, script);
      const detectionPath = join(source, 'Detect.ps1');
      writeFileSync(detectionPath, script);
      const iconPath = join(source, 'Assets/AppIcon.png');
      writeFileSync(iconPath, icon);
      const manifest = await Promise.all(
        ['Invoke-AppDeployToolkit.ps1', 'Assets/AppIcon.png'].map(async (p) => ({
          path: p,
          sha256: await fileHash(join(source, p)),
        })),
      );
      return contentArtifacts(resolve('.'), {
        mode: 'measure',
        build: {
          recipe: { installContext: 'system', detectionMode: 'automatic' },
          detectionPath,
          detectionSha256: await fileHash(detectionPath),
          sourcePath: source,
          sourceManifest: manifest,
          installCommand: 'install',
          uninstallCommand: 'remove',
        },
      });
    }
    const encoded = (value) =>
      `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(value)).toString('base64')}')) | ConvertFrom-Json`;
    const a = await measured(
      'a',
      `\uFEFF# Comment\r\n$FactoryRegisteredProducts = ${encoded({ b: 2, a: 1 })}\r\nWrite-Output $FactoryRegisteredProducts.a\r\n# SIG # Begin signature block\r\n# timestamp A\r\n# SIG # End signature block\r\n`,
    );
    const b = await measured(
      'b',
      `$FactoryRegisteredProducts=${encoded({ a: 1, b: 2 })}; Write-Output $FactoryRegisteredProducts.a\n# SIG # Begin signature block\n# timestamp B\n# SIG # End signature block\n`,
    );
    assert.equal(a.detection, b.detection);
    assert.equal(a.payload, b.payload);
    const c = await measured('c', `Write-Output 'changed'`);
    assert.notEqual(a.detection, c.detection);
    assert.notEqual(a.payload, c.payload);
    const d = await measured(
      'd',
      `$FactoryRegisteredProducts=${encoded({ a: 1, b: 2 })}; Write-Output $FactoryRegisteredProducts.a`,
      'new icon',
    );
    assert.equal(b.payload, d.payload);
    assert.notEqual(b.cosmetic, d.cosmetic);
  },
);

test(
  'embedded detection payload differences can be distinguished from unrelated package files',
  { skip: process.platform !== 'win32' },
  async () => {
    const dir = tempDir('content-payload-');
    mkdirSync(join(dir, 'SupportFiles/FactoryScripts'), { recursive: true });
    const detectionPath = join(dir, 'SupportFiles/FactoryScripts/FactoryDetect.ps1');
    const deploymentPath = join(dir, 'Invoke-AppDeployToolkit.ps1');
    writeFileSync(deploymentPath, "Write-Output 'install'");
    const measure = async (detection) => {
      writeFileSync(detectionPath, detection);
      return contentArtifacts(resolve('.'), {
        mode: 'measure',
        build: {
          detectionPath,
          detectionSha256: await fileHash(detectionPath),
          sourcePath: dir,
          sourceManifest: await Promise.all(
            ['SupportFiles/FactoryScripts/FactoryDetect.ps1', 'Invoke-AppDeployToolkit.ps1'].map(
              async (path) => ({
                path,
                sha256: await fileHash(join(dir, path)),
              }),
            ),
          ),
          installCommand: 'install',
          uninstallCommand: 'remove',
        },
      });
    };
    const old = await measure("Write-Output 'old'");
    const current = await measure("Write-Output 'current'");
    assert.notEqual(old.payload, current.payload);
    assert.notEqual(old.detection, current.detection);
    assert.equal(old.payloadExceptDetection, current.payloadExceptDetection);
    writeFileSync(deploymentPath, "Write-Output 'other install'");
    const other = await measure("Write-Output 'current'");
    assert.notEqual(other.payloadExceptDetection, current.payloadExceptDetection);
  },
);

test(
  'unused catalogue annotations affect cosmetic content only and used metadata stays behavioural',
  { skip: process.platform !== 'win32' },
  async () => {
    const dir = tempDir('content-annotations-');
    const entry = JSON.parse(readFileSync('catalog/registered-products.json', 'utf8'))[0];
    const measured = async (name, profile, usesProvenance = false) => {
      const source = join(dir, name);
      mkdirSync(source);
      const path = join(source, 'FactoryDetect.ps1');
      const encoded = Buffer.from(JSON.stringify(profile === null ? [] : [profile])).toString(
        'base64',
      );
      writeFileSync(
        path,
        `$FactoryRegisteredProducts = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json\n$FactoryRegisteredProducts | ForEach-Object { Write-Output $_.${usesProvenance ? 'provenance' : 'binaryFileName'} }`,
      );
      return contentArtifacts(resolve('.'), {
        mode: 'measure',
        build: {
          detectionPath: path,
          detectionSha256: await fileHash(path),
          sourcePath: source,
          sourceManifest: [{ path: 'FactoryDetect.ps1', sha256: await fileHash(path) }],
          installCommand: 'install',
          uninstallCommand: 'remove',
        },
      });
    };
    const a = await measured('a', entry);
    const b = await measured('b', {
      ...entry,
      provenance: entry.provenance + '#review',
      installer: { reviewed: true },
    });
    assert.equal(a.detection, b.detection);
    assert.equal(a.payload, b.payload);
    const empty = await measured('empty', null);
    assert.equal(typeof empty.detection, 'string');
    assert.notEqual(a.cosmetic, b.cosmetic);
    const c = await measured('c', { ...entry, binaryFileName: 'changed.exe' });
    assert.notEqual(a.detection, c.detection);
    const d = await measured('d', entry, true);
    const e = await measured('e', { ...entry, provenance: entry.provenance + '#used' }, true);
    assert.notEqual(d.detection, e.detection);
  },
);

for (const [source, type] of [
  ['manual', 'exe'],
  ['winget', 'exe'],
  ['winget', 'zip'],
  ['github', 'exe'],
])
  test(
    `local ${source} ${type} replay compares retained content without downloads or executable launches`,
    { skip: process.platform !== 'win32' },
    async () => {
      const dir = tempDir('content-preview-fixture-');
      const setup = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          resolve('test/content-preview-fixture.ps1'),
          '-Workspace',
          resolve('.'),
          '-Scratch',
          dir,
          '-InstallerType',
          type,
          ...(source === 'github' ? ['-GitHubSource'] : []),
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000 },
      );
      assert.equal(setup.status, 0, setup.stdout + setup.stderr);
      const { root, build } = JSON.parse(
        readFileSync(join(dir, 'preview.json'), 'utf8').replace(/^\uFEFF/, ''),
      );
      if (['winget', 'github'].includes(source)) {
        build.recipe.source = source;
        build.recipe.wingetId = 'Fixture.App';
        build.release.source = source;
      }
      if (source === 'github') {
        Object.assign(build.recipe, {
          githubRepository: 'fixture/application',
          githubChannel: 'stable',
          githubTagPattern: '*',
          githubAssetPattern: '*.exe',
          githubInstallerType: 'exe',
        });
        build.release.sourceFingerprint = 'retained-github-asset';
        build.release.github = {
          repository: build.recipe.githubRepository,
          selectionHash: githubSelectionHash(build.recipe),
        };
      }
      const actual = await contentArtifacts(root, { mode: 'measure', build, debug: true });
      const scratch = previewScratch(dir);
      const expected = await contentArtifacts(root, {
        mode: 'preview',
        build,
        recipe: build.recipe,
        release: build.release,
        settings: build.settings,
        dataDir: dir,
        scratch,
        debug: true,
      });
      assert.deepEqual(expected.payloadFiles, actual.payloadFiles);
      assert.deepEqual(compareContent(actual, expected, true).reasons, []);
      assert.equal(compareContent(actual, expected, true).state, 'current');
      assert.equal(existsSync(scratch), false);
      if (source === 'github') {
        const mismatchScratch = previewScratch(dir);
        await assert.rejects(
          contentArtifacts(root, {
            mode: 'preview',
            build,
            recipe: build.recipe,
            release: { ...build.release, sha256: 'A'.repeat(64) },
            settings: build.settings,
            dataDir: dir,
            scratch: mismatchScratch,
          }),
          /Retained GitHub installer does not match/,
        );
        assert.equal(existsSync(mismatchScratch), false);
      }
      const changed = await contentArtifacts(root, {
        mode: 'preview',
        build,
        recipe: { ...build.recipe, installArgs: '/different' },
        release: build.release,
        settings: build.settings,
        dataDir: dir,
        scratch: previewScratch(dir),
      });
      assert.deepEqual(compareContent(actual, changed, true).reasons, ['payload']);
      await assert.rejects(
        contentArtifacts(root, {
          mode: 'preview',
          build: { ...build, sourceManifest: [] },
          recipe: build.recipe,
          release: build.release,
          settings: build.settings,
          dataDir: dir,
          scratch: previewScratch(dir),
        }),
        /Retained installer evidence/,
      );
      if (source === 'winget') {
        const mismatchScratch = previewScratch(dir);
        await assert.rejects(
          contentArtifacts(root, {
            mode: 'preview',
            build,
            recipe: build.recipe,
            release: { ...build.release, sha256: 'A'.repeat(64) },
            settings: build.settings,
            dataDir: dir,
            scratch: mismatchScratch,
          }),
          /does not match the selected WinGet manifest/,
        );
        assert.equal(existsSync(mismatchScratch), false);
        writeFileSync(
          join(build.sourcePath, 'Files', `Installer.${type}`),
          'changed retained media',
        );
        const tamperedScratch = previewScratch(dir);
        await assert.rejects(
          contentArtifacts(root, {
            mode: 'preview',
            build,
            recipe: build.recipe,
            release: build.release,
            settings: build.settings,
            dataDir: dir,
            scratch: tamperedScratch,
          }),
          /Retained installer integrity failed/,
        );
        assert.equal(existsSync(tamperedScratch), false);
      }
    },
  );

test('unsafe legacy normalization fingerprints are remeasured without changing the build key', async () => {
  const f = fixture();
  try {
    const legacy = f.store.put('build', {
      ...f.old,
      contentFingerprints: { ...fingerprints(), normalizationVersion: 2 },
    });
    const refreshed = await f.service.fingerprints(legacy);
    assert.equal(f.measured.length, 1);
    assert.equal(refreshed.normalizationVersion, contentFingerprintNormalizationVersion);
    assert.equal(refreshed.detection, 'older');
    const saved = f.store.get('build', f.old.id);
    assert.equal(saved.buildKey, f.old.buildKey);
    f.advance(2 * 3600000);
    assert.deepEqual(await f.service.fingerprints(saved), refreshed);
    assert.equal(f.measured.length, 1);
  } finally {
    f.store.close();
  }
});

test('assessments retain the helper failure cause without treating a failed preview as current', async () => {
  const f = fixture();
  try {
    f.store.remove('build', f.build.id);
    f.store.put('build', { ...f.old, contentFingerprints: fingerprints() });
    f.service.measure = async () => {
      throw Object.assign(Error('Local content assessment timed out after 60000 ms'), {
        code: 'CONTENT_ASSESSMENT_TIMEOUT',
      });
    };
    await f.service.tick();
    const row = f.service.rows(f.tenant)[0];
    assert.equal(row.state, 'unknown');
    assert.equal(row.errorCode, 'CONTENT_ASSESSMENT_TIMEOUT');
    assert.match(row.error, /timed out after 60000 ms/);
    assert.equal(row.automaticSafe, false);
  } finally {
    f.store.close();
  }
});

test(
  'a local preview reuses verified retained icons when the configured icon URL is unchanged',
  { skip: process.platform !== 'win32' },
  async () => {
    const dir = tempDir('content-retained-icon-');
    const setup = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/content-preview-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        dir,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    const { root, build } = JSON.parse(
      readFileSync(join(dir, 'preview.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    build.iconSha256 = await fileHash(build.iconPath);
    const uploadedIcon = build.recipe.iconBase64;
    delete build.recipe.iconBase64;
    build.recipe.iconSource = 'url';
    build.recipe.iconUrl = 'https://example.invalid/icon.png';
    const actual = await contentArtifacts(root, { mode: 'measure', build });
    const input = () => ({
      mode: 'preview',
      build,
      recipe: structuredClone(build.recipe),
      release: build.release,
      settings: build.settings,
      dataDir: dir,
      scratch: previewScratch(dir),
    });
    const expected = await contentArtifacts(root, input());
    assert.equal(
      compareContent(actual, expected, true).state,
      'current',
      JSON.stringify({
        comparison: compareContent(actual, expected, true),
        actual,
        expected,
      }),
    );
    const removedUpload = await contentArtifacts(root, {
      ...input(),
      build: { ...build, recipe: { ...build.recipe, iconBase64: uploadedIcon } },
    });
    assert.notEqual(
      removedUpload.cosmetic,
      actual.cosmetic,
      'removing an uploaded icon must not replay that upload as evidence for the configured URL',
    );
    // A retained icon must never be reused after its evidence or configured URL changes.
    const changedUrl = await contentArtifacts(root, {
      ...input(),
      recipe: { ...build.recipe, iconUrl: 'https://example.invalid/different.png' },
    });
    assert.notEqual(changedUrl.cosmetic, actual.cosmetic);
    writeFileSync(build.iconPath, 'tampered icon');
    const changedIcon = await contentArtifacts(root, input());
    assert.notEqual(changedIcon.cosmetic, actual.cosmetic);
  },
);
