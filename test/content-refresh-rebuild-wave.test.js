import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../server/store.js';
import {
  ContentRefresh,
  automaticContentSafe,
  compareContent,
  contentBuildKeyInputs,
} from '../server/content-refresh.js';
import { contentArtifacts } from '../server/content-artifacts.js';
import {
  buildKey,
  buildKeyInputs,
  buildKeySourceFiles,
  fileHash,
  scopedBuildKeyVersion,
} from '../server/reuse.js';
import { defaults, recipeSchema, settingsSchema } from '../server/domain.js';
import { Attention } from '../server/attention.js';
import { tempDir } from './temp.js';

const now = () => Date.parse('2026-10-02T12:00:00Z');
async function generated() {
  const scratch = tempDir('content-wave-');
  const fixture = spawnSync(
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
      scratch,
      '-MarkerId',
      randomUUID(),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(fixture.status, 0, fixture.stdout + fixture.stderr);
  const { root, build } = JSON.parse(
    readFileSync(join(scratch, 'preview.json'), 'utf8').replace(/^\uFEFF/, ''),
  );
  const measure = async (build) => contentArtifacts(root, { mode: 'measure', build });
  return { scratch, root, build, measure };
}

test('asynchronous assessment inputs exactly preserve the existing build-key contract', async () => {
  assert.deepEqual(await contentBuildKeyInputs(resolve('.')), buildKeyInputs(resolve('.')));
  const empty = tempDir('content-input-contract-');
  assert.deepEqual(await contentBuildKeyInputs(empty), buildKeyInputs(empty));
  mkdirSync(join(empty, 'runtime'));
  const lock = join(empty, 'runtime/runtime-lock.json');
  writeFileSync(lock, '\uFEFF' + JSON.stringify({ initializedAt: 'earlier', version: 'fixture' }));
  assert.deepEqual(await contentBuildKeyInputs(empty), buildKeyInputs(empty));
  writeFileSync(lock, '');
  assert.throws(() => buildKeyInputs(empty));
  await assert.rejects(contentBuildKeyInputs(empty));
});

test(
  'the released verifier support-script difference is payload only, never published automatically, and waits for a review once rebuilt',
  { skip: process.platform !== 'win32' },
  async () => {
    const f = await generated();
    // Frozen 0.41.0 verifier support script; shallow checkouts need no historical objects.
    const previous = readFileSync('test/golden/content-refresh-pre-verifier/UpdateResilience.ps1');
    const helper = f.build.sourceManifest.find((entry) =>
      entry.path.endsWith('/UpdateResilience.ps1'),
    );
    assert.ok(helper, 'Resilience must be enabled in the generated catalogue fixture');
    const oldSource = join(f.scratch, 'published-source');
    await cp(f.build.sourcePath, oldSource, { recursive: true });
    writeFileSync(join(oldSource, helper.path), previous);
    const oldBuild = {
      ...f.build,
      sourcePath: oldSource,
      sourceManifest: await Promise.all(
        f.build.sourceManifest.map(async (entry) => ({
          ...entry,
          sha256: await fileHash(join(oldSource, entry.path)),
        })),
      ),
    };
    const actual = await f.measure(oldBuild);
    const expected = await f.measure(f.build);
    for (const updatesOnly of [false, true]) {
      const result = compareContent(actual, expected, updatesOnly);
      assert.equal(result.state, 'behind');
      assert.deepEqual(result.reasons, ['payload']);
      assert.deepEqual(result.unknown, []);
      assert.equal(automaticContentSafe(result, actual, expected), false);
    }
    const store = new Store(':memory:', { now });
    try {
      const settings = settingsSchema.parse({
        ...defaults,
        ...f.build.settings,
        codeSigning: { ...defaults.codeSigning, ...f.build.settings.codeSigning },
      });
      const tenant = store.put('tenant', { id: randomUUID(), directoryId: randomUUID(), settings });
      const recipe = store.put('recipe', {
        ...recipeSchema.parse({
          ...f.build.recipe,
          runningAppDefault: 'off',
          manualType: f.build.release.type,
          manualUrl: f.build.release.uri,
          manualVersion: f.build.release.version,
          manualSha256: f.build.release.sha256,
        }),
        id: randomUUID(),
        tenantId: tenant.id,
      });
      const payload = { recipe, release: f.build.release, settings };
      const inputs = buildKeyInputs(f.root);
      const oldInputs = { ...inputs, sources: [...inputs.sources] };
      oldInputs.sources[buildKeySourceFiles.indexOf('powershell/UpdateResilience.ps1')] = previous;
      const old = store.put('build', {
        ...oldBuild,
        ...payload,
        id: randomUUID(),
        tenantId: tenant.id,
        recipeId: recipe.id,
        buildKey: buildKey(f.root, payload, oldInputs),
        buildKeyVersion: scopedBuildKeyVersion,
        installerFacts: { modules: ['powershell/Retired.ps1'] },
        contentFingerprints: actual,
      });
      const current = store.put('build', {
        ...f.build,
        ...payload,
        id: randomUUID(),
        tenantId: tenant.id,
        recipeId: recipe.id,
        createdAt: new Date(now()).toISOString(),
        buildKey: buildKey(f.root, payload, inputs),
        contentFingerprints: expected,
      });
      assert.notEqual(old.buildKey, current.buildKey);
      for (const updatesOnly of [false, true])
        store.put('publication', {
          id: randomUUID(),
          tenantId: tenant.id,
          recipeId: recipe.id,
          appId: randomUUID(),
          buildId: old.id,
          version: f.build.release.version,
          updatesOnly,
        });
      const service = new ContentRefresh(
        store,
        { root: f.root, dataDir: f.scratch, now },
        {
          now,
          measure: () => {
            throw Error('Retained fingerprints need no replay or external requests');
          },
        },
      );
      await service.tick();
      assert.deepEqual(
        service.rows(tenant).map((row) => row.reasons),
        [['payload'], ['payload']],
      );
      assert.equal(service.view(tenant).counts.attention, 0);
      assert.ok(service.rows(tenant).every((row) => row.automaticSafe === false));
      const attention = new Attention(store, { contentRefresh: service, now });
      const items = () =>
        attention
          .forTenant(tenant.id)
          .filter((row) => row.kind === 'contentRefresh')
          .map(({ title, action }) => [title, action.dialog]);
      assert.deepEqual(items(), [['1 rebuilt package is ready for review', 'publish-rebuilt']]);
    } finally {
      store.close();
    }
  },
);

test(
  'pure comment and whitespace differences in actual generated detection stay cosmetic',
  { skip: process.platform !== 'win32' },
  async () => {
    const f = await generated();
    const expected = await f.measure(f.build);
    const original = readFileSync(f.build.detectionPath, 'utf8').replace(/^\uFEFF/, '');
    assert.match(original, /\$FactoryRegisteredProducts\s*=/);
    for (const kind of ['comment', 'whitespace']) {
      const source = join(f.scratch, kind);
      await cp(f.build.sourcePath, source, { recursive: true });
      const detectionPath = join(f.scratch, kind + '-detection.ps1');
      const script =
        kind === 'comment'
          ? '# Catalogue review annotation\r\n' + original
          : original.replace(/\$FactoryRegisteredProducts\s*=/, '$FactoryRegisteredProducts   =') +
            '\r\n\r\n';
      writeFileSync(detectionPath, script);
      const embedded = f.build.sourceManifest.find((entry) =>
        entry.path.endsWith('/FactoryDetect.ps1'),
      );
      assert.ok(embedded);
      writeFileSync(join(source, embedded.path), script);
      const measured = await f.measure({
        ...f.build,
        sourcePath: source,
        detectionPath,
        detectionSha256: await fileHash(detectionPath),
        sourceManifest: await Promise.all(
          f.build.sourceManifest.map(async (entry) => ({
            ...entry,
            sha256: await fileHash(join(source, entry.path)),
          })),
        ),
      });
      const comparison = compareContent(measured, expected, true);
      assert.equal(measured.detection, expected.detection, kind);
      assert.equal(measured.payload, expected.payload, kind);
      assert.deepEqual(comparison.reasons, ['cosmetic'], kind);
      assert.equal(automaticContentSafe(comparison, measured, expected), false);
    }
  },
);
