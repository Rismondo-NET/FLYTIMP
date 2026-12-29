import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolve, join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { recipeSchema, defaults } from '../server/domain.js';
import { buildKey } from '../server/reuse.js';
import { runningAppBuildPayload } from '../server/running-app-settings.js';
import { tempDir } from './temp.js';

test('scheduler indexes each tenant once and checks due dates before work scans', (t) => {
  const store = new Store(':memory:');
  try {
    for (let customer = 0; customer < 100; customer++) {
      const tenantId = 't' + customer;
      store.put('tenant', { id: tenantId });
      for (let app = 0; app < 50; app++) {
        const recipeId = tenantId + ':r' + app;
        store.put('subscription', {
          id: recipeId,
          tenantId,
          recipeId,
          enabled: true,
          autoPublish: true,
          lastCheckedAt: new Date().toISOString(),
          assignmentMode: 'rings',
        });
        store.put('deploymentFlow', { tenantId, recipeId, status: 'completed' });
        store.put('campaignTarget', { tenantId, recipeId, status: 'completed' });
        store.put('job', { tenantId, kind: 'discover', status: 'queued', payload: { recipeId } });
        store.put('publication', {
          id: recipeId,
          tenantId,
          recipeId,
          appId: recipeId,
          automatic: true,
          version: '1.0',
        });
        store.put('rollout', {
          tenantId,
          recipeId,
          publicationId: recipeId,
          version: '1.0',
          status: 'completed',
        });
      }
    }
    const calls = {},
      all = store.all.bind(store);
    store.all = (kind, ...args) => {
      calls[kind] = (calls[kind] || 0) + 1;
      return all(kind, ...args);
    };
    const worker = new Worker(store, {}, '.', '.');
    let start = performance.now();
    worker.schedule();
    const freshMs = performance.now() - start,
      freshCalls = { ...calls };
    for (const sub of all('subscription'))
      store.put('subscription', { ...sub, lastCheckedAt: '2000-01-01' });
    for (const kind of Object.keys(calls)) delete calls[kind];
    start = performance.now();
    worker.schedule();
    const dueMs = performance.now() - start;
    t.diagnostic(
      JSON.stringify({
        customers: 100,
        appsEach: 50,
        freshMs: Math.round(freshMs),
        dueMs: Math.round(dueMs),
        freshCalls,
        dueCalls: calls,
      }),
    );
    assert.equal(freshCalls.deploymentFlow || 0, 0);
    assert.equal(freshCalls.campaignTarget || 0, 0);
    for (const kind of [
      'subscription',
      'deploymentFlow',
      'campaignTarget',
      'job',
      'publication',
      'rollout',
      'transitionPolicy',
    ])
      assert.ok((calls[kind] || 0) <= 100, kind + ': ' + calls[kind]);
    assert.equal(all('job').length, 5000);
  } finally {
    store.close();
  }
});

test('discovery reads build-key source inputs once for all candidate builds', async (t) => {
  const root = resolve('.'),
    store = new Store(':memory:'),
    tenant = store.put('tenant', { id: 't', settings: defaults }),
    recipe = store.put('recipe', {
      id: 'r',
      tenantId: 't',
      ...recipeSchema.parse({
        name: 'Fixture',
        publisher: 'Fixture',
        evergreenName: 'Fixture',
        architecture: 'x64',
        allowedHosts: ['example.com'],
        signerPattern: 'CN=Fixture',
        iconSource: 'installer',
      }),
    }),
    release = {
      version: '1.0',
      architecture: 'x64',
      type: 'msi',
      uri: 'https://example.com/app.msi',
      sha256: 'A'.repeat(64),
    },
    key = buildKey(
      root,
      runningAppBuildPayload(store, tenant, { recipe, release, settings: defaults }),
    );
  for (let i = 0; i < 25; i++)
    store.put('build', { tenantId: 't', recipeId: 'r', buildKey: 'old' + i });
  const matching = store.put('build', { tenantId: 't', recipeId: 'r', buildKey: key });
  store.put('subscription', { tenantId: 't', recipeId: 'r', enabled: true, autoBuild: true });
  const worker = new Worker(store, {}, root, tempDir('review-key-'), async () => ({ ...release })),
    read = fs.readFileSync,
    counts = new Map();
  fs.readFileSync = (path, ...args) => {
    const name = String(path);
    if (name.startsWith(root) && /powershell|catalog|runtime/.test(name))
      counts.set(name, (counts.get(name) || 0) + 1);
    return read(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    const start = performance.now(),
      job = worker.enqueue('discover', tenant.id, { recipeId: recipe.id }, 'operator');
    await worker.run(job);
    assert.equal(store.get('job', job.id).status, 'succeeded', store.get('job', job.id).error);
    t.diagnostic(
      JSON.stringify({
        candidates: 26,
        ms: Math.round(performance.now() - start),
        sourceFiles: counts.size,
        totalReads: [...counts.values()].reduce((a, b) => a + b, 0),
        maxReads: Math.max(...counts.values()),
      }),
    );
    assert.equal(Math.max(...counts.values()), 1);
    assert.equal(store.all('job').filter((j) => j.kind === 'build').length, 0);
    counts.clear();
    const again = worker.enqueue('discover', 't', { recipeId: 'r' }, 'operator');
    await worker.run(again);
    assert.equal(
      counts.get(join(root, 'powershell/Factory.Core.ps1')),
      1,
      'each discovery obtains fresh inputs',
    );
    store.remove('build', matching.id);
    counts.clear();
    const changed = worker.enqueue('discover', 't', { recipeId: 'r' }, 'operator');
    await worker.run(changed);
    assert.equal(store.get('job', changed.id).status, 'succeeded');
    assert.equal(store.all('job').filter((j) => j.kind === 'build').length, 1);
    assert.equal(Math.max(...counts.values()), 1, 'the queued build uses the same assessed inputs');
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
    store.close();
  }
});
