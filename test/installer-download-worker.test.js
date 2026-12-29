import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tempDir } from './temp.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { recipeSchema, defaults } from '../server/domain.js';

const seed = JSON.parse(
  readFileSync(new URL('../catalog/recipes.json', import.meta.url), 'utf8'),
)[0];
for (const failure of [false, true])
  test(`WinGet worker stages verified media and cleans it after ${failure ? 'a failed' : 'a successful'} build`, async (t) => {
    const store = new Store(':memory:');
    t.after(() => store.close());
    store.put('tenant', { id: 'customer', settings: defaults });
    const recipe = store.put('recipe', {
      ...recipeSchema.parse({ ...seed, source: 'winget', wingetId: 'Vendor.App' }),
      id: 'profile',
      tenantId: 'customer',
    });
    const release = {
      source: 'winget',
      version: '1.2.3',
      architecture: recipe.architecture,
      type: 'msi',
      uri: 'https://cdn.example/setup.msi',
      sha256: 'A'.repeat(64),
    };
    const staged = { root: 'private-staging', mode: 'installer' },
      evidence = { sha256: release.sha256, redirects: ['https://cdn.example/setup.msi'] };
    const events = [];
    const worker = new Worker(store, {}, '.', '.', async (_root, action, input) => {
      events.push('build');
      assert.equal(action, 'Build');
      assert.deepEqual(input.verifiedInstaller, staged);
      assert.equal(input.customSource, undefined);
      if (failure) throw Error('Packaging failed');
      return {};
    });
    worker.installerDownloads = {
      download: async (tenantId, r, selected, jobId) => {
        events.push('download');
        assert.equal(tenantId, 'customer');
        assert.equal(r.wingetId, recipe.wingetId);
        assert.deepEqual(selected, release);
        assert.ok(jobId);
        return { plan: staged, evidence, cleanup: async () => events.push('cleanup') };
      },
    };
    const job = worker.enqueue(
      'build',
      'customer',
      {
        recipeId: recipe.id,
        recipe,
        release,
        settings: defaults,
      },
      'operator',
    );
    await worker.run(job);
    const completed = store.get('job', job.id);
    assert.equal(completed.status, failure ? 'failed' : 'succeeded', completed.error);
    assert.deepEqual(events, ['download', 'build', 'cleanup']);
    if (!failure) assert.deepEqual(store.get('build', job.id).downloadEvidence, evidence);
  });

test('WinGet policy is preserved by recipe validation and rejects unknown controls', () => {
  const verified = { ...seed, source: 'winget', wingetId: 'Vendor.App', allowedHosts: [] };
  assert.equal(recipeSchema.parse(verified).source, 'winget');
  assert.throws(() => recipeSchema.parse({ ...verified, downloadPolicy: 'approved-hosts' }));
  assert.throws(() => recipeSchema.parse({ ...seed, allowedHosts: [] }));
  assert.equal(
    recipeSchema.parse({
      ...seed,
      source: 'winget',
      wingetId: 'Vendor.App',
      downloadPolicy: 'approved-hosts',
    }).downloadPolicy,
    'approved-hosts',
  );
  assert.throws(() => recipeSchema.parse({ ...seed, downloadPolicy: 'unrestricted' }));
});

for (const folder of ['installer-downloads', 'github-downloads'])
  test(`restart recovery in ${folder} removes interrupted and orphan installer media while protecting queued jobs and unrelated files`, (t) => {
    const store = new Store(':memory:');
    t.after(() => store.close());
    const dir = tempDir('installer-recovery-'),
      parent = join(dir, 'private', folder);
    const interrupted = randomUUID(),
      queued = randomUUID(),
      orphan = randomUUID(),
      unrelated = randomUUID();
    store.put('job', { id: interrupted, status: 'running', kind: 'build', payload: {} });
    store.put('job', { id: queued, status: 'queued', kind: 'build', payload: {} });
    for (const id of [interrupted, queued, orphan, unrelated]) {
      mkdirSync(join(parent, id), { recursive: true });
      writeFileSync(join(parent, id, id === unrelated ? 'unrelated.txt' : '0.exe'), 'staged bytes');
    }
    const worker = new Worker(store, {}, '.', dir);
    worker.recover();
    assert.equal(store.get('job', interrupted).status, 'interrupted');
    assert.equal(existsSync(join(parent, interrupted)), false);
    assert.equal(existsSync(join(parent, orphan)), false);
    assert.equal(existsSync(join(parent, queued, '0.exe')), true);
    assert.equal(existsSync(join(parent, unrelated, 'unrelated.txt')), true);
  });

test(
  'recovery cannot traverse a private-directory junction to delete installer-shaped files',
  { skip: process.platform !== 'win32' },
  (t) => {
    const store = new Store(':memory:');
    t.after(() => store.close());
    const dir = tempDir('installer-junction-'),
      outside = tempDir('installer-outside-'),
      id = randomUUID();
    const files = ['installer-downloads', 'github-downloads'].map((folder) => {
      mkdirSync(join(outside, folder, id), { recursive: true });
      return join(outside, folder, id, '0.exe');
    });
    for (const file of files) writeFileSync(file, 'unrelated installer-shaped content');
    symlinkSync(outside, join(dir, 'private'), 'junction');
    const worker = new Worker(store, {}, '.', dir);
    assert.doesNotThrow(() => worker.recover());
    for (const file of files)
      assert.equal(readFileSync(file, 'utf8'), 'unrelated installer-shaped content');
  },
);

test('malformed staging roots are audited without preventing worker startup', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const dir = tempDir('installer-invalid-root-');
  mkdirSync(join(dir, 'private'));
  writeFileSync(join(dir, 'private', 'installer-downloads'), 'unrelated file');
  const worker = new Worker(store, {}, '.', dir),
    audit = [];
  store.audit = (...args) => audit.push(args);
  assert.doesNotThrow(() => worker.recover());
  assert.equal(audit[0][2], 'installerDownload.cleanup.failed');
  assert.equal(audit[0][3].code, 'UNSAFE_INSTALLER_STAGING');
});
