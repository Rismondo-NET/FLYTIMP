import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { Store } from '../server/store.js';
import { profileRemovalPreview } from '../server/management-removal.js';
import { RetentionRecovery } from '../server/retention-recovery.js';
import { Removal } from '../server/removal.js';
import { protectionIndex } from '../server/protection-index.js';
test('F8 sharing a preview index never hides protection added during Graph reads', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 't' }),
    appId = '11111111-1111-4111-8111-111111111111';
  store.put('publication', { id: 'p', tenantId: 't', recipeId: 'r', appId });
  const index = protectionIndex(store),
    removal = new Removal(store, {
      request: async () => {
        store.put('lifecycleJob', { id: 'new', tenantId: 't', recipeId: 'r', status: 'approved' });
        return { '@odata.type': '#microsoft.graph.win32LobApp', displayName: 'Fixture' };
      },
      list: async () => [],
    });
  removal.retentionRecovery = Object.assign(Object.create(RetentionRecovery.prototype), {
    store,
    liveReferences: async () => ({ reasons: [] }),
  });
  assert.ok(
    (await removal.preview(tenant, appId, { protection: index })).reasons.includes(
      'Active cleanup or recovery plan',
    ),
  );
});
test('F8 sixty-build profile removal constructs one protection index per preview', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 't' });
  store.put('recipe', { id: 'r', tenantId: 't', name: 'Fixture' });
  for (let i = 0; i < 60; i++) {
    store.put('build', {
      id: 'b' + i,
      tenantId: 't',
      recipeId: 'r',
      release: { version: String(i) },
    });
    store.put('publication', {
      id: 'p' + i,
      tenantId: 't',
      recipeId: 'r',
      buildId: 'b' + i,
      appId: 'a' + i,
      version: String(i),
    });
  }
  for (let i = 0; i < 1500; i++)
    store.put('publication', {
      id: 'background-' + i,
      tenantId: 'other',
      recipeId: 'background',
      appId: 'background-' + i,
    });
  let scans = 0;
  const all = store.all.bind(store);
  store.all = (kind, tenant) => {
    if (kind === 'publication' && tenant === undefined) scans++;
    return all(kind, tenant);
  };
  const durations = [];
  for (let i = 0; i < 11; i++) {
    scans = 0;
    const start = performance.now(),
      preview = profileRemovalPreview(store, tenant, 'r');
    durations.push(performance.now() - start);
    assert.equal(preview.builds, 60);
  }
  t.diagnostic(
    JSON.stringify({
      builds: 60,
      backgroundPublications: 1500,
      globalPublicationScans: scans,
      medianMs: durations.sort((a, b) => a - b)[5],
    }),
  );
  assert.equal(scans, 1);
  store.put('recoveryCapability', { id: 'protected', tenantId: 't', buildId: 'b0', enabled: true });
  assert.ok(
    profileRemovalPreview(store, tenant, 'r').reasons.includes('Tested recovery procedure package'),
  );
});
test('F8 retention reasons reuse a supplied index and removal shares it across profiles', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const appId = '11111111-1111-4111-8111-111111111111',
    tenant = store.put('tenant', { id: 't' });
  for (let i = 0; i < 60; i++)
    store.put('publication', { id: 'p' + i, tenantId: 't', appId, recipeId: 'r' + i });
  const retention = Object.assign(Object.create(RetentionRecovery.prototype), {
      store,
      liveReferences: async () => ({ reasons: [] }),
    }),
    index = protectionIndex(store);
  let scans = 0;
  const all = store.all.bind(store);
  store.all = (kind, tenant) => {
    if (kind === 'publication' && tenant === undefined) scans++;
    return all(kind, tenant);
  };
  for (let i = 0; i < 60; i++) retention.reasons('t', { recipeId: 'r' + i }, index);
  assert.equal(scans, 0);
  const removal = new Removal(store, {
    request: async () => ({
      '@odata.type': '#microsoft.graph.win32LobApp',
      displayName: 'Fixture',
    }),
    list: async () => [],
  });
  removal.retentionRecovery = retention;
  await removal.preview(tenant, appId);
  assert.equal(scans, 1);
});

test('G3 a refreshed protection index remains shared for the rest of the preview', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 't' }),
    appId = '11111111-1111-4111-8111-111111111111';
  store.put('publication', { id: 'p', tenantId: 't', recipeId: 'r', appId });
  const index = protectionIndex(store),
    removal = new Removal(store, {
      request: async () => ({
        '@odata.type': '#microsoft.graph.win32LobApp',
        displayName: 'Fixture',
      }),
      list: async () => [],
    });
  removal.retentionRecovery = Object.assign(Object.create(RetentionRecovery.prototype), {
    store,
    liveReferences: async () => ({ reasons: [] }),
  });
  store.put('job', { id: 'unrelated', tenantId: 'other', status: 'succeeded', payload: {} });
  let scans = 0;
  const all = store.all.bind(store);
  store.all = (kind, tenant) => {
    if (kind === 'publication' && tenant === undefined) scans++;
    return all(kind, tenant);
  };
  for (let i = 0; i < 60; i++) await removal.preview(tenant, appId, { protection: index });
  assert.equal(scans, 1);
  assert.equal(index.current(), true);
});
