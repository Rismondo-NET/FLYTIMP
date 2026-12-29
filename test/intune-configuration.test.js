import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { IntuneConfiguration } from '../server/intune-configuration.js';
import { VersionTransitions } from '../server/version-transitions.js';
import { IntuneConfigurationGraph } from './intune-configuration-fixture.js';
import { seedVersionTransitions, transitionIds } from './version-transitions-fixture.js';
import { tempDir } from './temp.js';

// Round 4 acceptance
for (const kind of ['tags', 'esp'])
  test(`R4.4 stale read cannot repeat an uncertain ${kind} PATCH during settlement`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 9, 8) });
    const c = fixture();
    t.after(() => c.store.close());
    await c.service.save(
      c.tenant,
      c.recipe.id,
      { scopeTagIds: ['7'], categoryIds: [], espProfileIds: [] },
      'admin',
    );
    const plan = await c.service.previewTransition(
      c.tenant,
      transitionIds.source,
      transitionIds.target,
    );
    plan.steps = plan.steps.filter((step) => step.kind === kind);
    assert.equal(plan.steps.length, 1);
    const path = '/' + (kind === 'tags' ? transitionIds.target : plan.steps[0].profileId);
    const before = structuredClone(
      kind === 'tags'
        ? c.graph.apps.get(transitionIds.target)
        : c.graph.profiles.get(plan.steps[0].profileId),
    );
    const request = c.graph.request.bind(c.graph);
    let patches = 0;
    c.graph.request = async (tenant, url, method, body, options) => {
      if (method === 'PATCH' && url.endsWith(path)) patches++;
      const result = await request(tenant, url, method, body, options);
      if (!url.endsWith(path)) return result;
      if (method === 'PATCH' && patches === 1)
        throw Object.assign(Error('Lost PATCH response'), { code: 'ECONNRESET' });
      if ((!method || method === 'GET') && patches === 1) return structuredClone(before);
      return result;
    };
    await assert.rejects(() => c.service.applyTransition(c.tenant, plan), /Lost PATCH response/);
    await c.service.applyTransition(c.tenant, plan).catch(() => {});
    assert.equal(patches, 1);
  });

test('R4.5 category lookup runs before the transport assignment guard', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 9, 8) });
  const c = fixture();
  t.after(() => c.store.close());
  const plan = await c.service.previewTransition(
    c.tenant,
    transitionIds.source,
    transitionIds.target,
  );
  plan.steps = plan.steps.filter((step) => step.kind === 'category');
  const request = c.graph.request.bind(c.graph);
  let inPost = false;
  let changed = false;
  c.graph.request = async (tenant, url, method, body, options) => {
    if ((!method || method === 'GET') && inPost && url.endsWith('/categories')) changed = true;
    if (method === 'POST' && url.endsWith('/categories/$ref')) {
      inPost = true;
      try {
        return await request(tenant, url, method, body, options);
      } finally {
        inPost = false;
      }
    }
    return request(tenant, url, method, body, options);
  };
  await c.service
    .applyTransition(c.tenant, plan, {
      afterAssignmentGuard: () => {
        if (changed) throw Error('Source filter changed');
      },
    })
    .catch((error) => {
      if (error.message !== 'Source filter changed') throw error;
    });
  assert.ok(changed, 'The final category read must reach the injected scope change');
  assert.equal(c.graph.configurationWrites.length, 0);
});

// End Round 4 acceptance
function fixture() {
  const store = new Store(join(tempDir('factory-intune-config-'), 'db.sqlite')),
    graph = new IntuneConfigurationGraph(),
    seed = seedVersionTransitions(store);
  return { store, graph, ...seed, service: new IntuneConfiguration(store, graph) };
}
test('configuration guards reach each Graph write after asynchronous token preparation', async () => {
  for (const kind of ['tags', 'category', 'esp']) {
    const c = fixture();
    try {
      await c.service.save(
        c.tenant,
        c.recipe.id,
        { scopeTagIds: ['7'], categoryIds: ['cat-b'], espProfileIds: ['esp-b'] },
        'admin',
      );
      const snapshot = await c.service.previewTransition(c.tenant, null, transitionIds.target);
      snapshot.steps = snapshot.steps.filter((s) => s.kind === kind);
      assert.equal(snapshot.steps.length, 1);
      let cancelled = false;
      const request = c.graph.request.bind(c.graph);
      c.graph.request = async (tenant, path, method = 'GET', body, options) => {
        if (method !== 'GET') {
          await Promise.resolve();
          cancelled = true;
          assert.equal(typeof options?.beforeWrite, 'function');
          await options.beforeWrite();
        }
        return request(tenant, path, method, body, options);
      };
      await assert.rejects(
        c.service.applyTransition(c.tenant, snapshot, {
          beforeWrite: () => {
            if (cancelled) throw Error('Cancelled during token acquisition');
          },
        }),
        /Cancelled during token/,
      );
      assert.equal(c.graph.configurationWrites.length, 0);
      assert.equal(c.graph.writes.length, 0);
    } finally {
      c.store.close();
    }
  }
});
test('Intune pickers paginate tenant-local objects and binding validation rejects full ESP and missing tags', async () => {
  const c = fixture();
  try {
    const page = await c.service.lookup(c.tenant, 'espProfiles', { limit: 1 });
    assert.equal(page.items.length, 1);
    assert.equal(page.nextOffset, 1);
    assert.equal(
      (await c.service.lookup(c.tenant, 'espProfiles', { offset: 1, limit: 1 })).nextOffset,
      null,
    );
    await assert.rejects(
      () => c.service.save(c.tenant, c.recipe.id, { scopeTagIds: ['missing'] }, 'admin'),
      /404/,
    );
    c.graph.profiles.get('esp-b').selectedMobileAppIds = Array.from(
      { length: 100 },
      (_, i) => 'app-' + i,
    );
    await assert.rejects(
      () => c.service.save(c.tenant, c.recipe.id, { espProfileIds: ['esp-b'] }, 'admin'),
      /full/,
    );
    await assert.rejects(
      () =>
        c.service.save(
          c.tenant,
          c.recipe.id,
          { purpose: 'update', espProfileIds: ['esp-a'] },
          'admin',
        ),
      /Update-only/,
    );
    assert.equal(c.store.all('intuneConfiguration').length, 0);
  } finally {
    c.store.close();
  }
});
test('binding intent maps names uniquely in destination and does not accept copied GUIDs', async () => {
  const c = fixture();
  try {
    await c.service.save(
      c.tenant,
      c.recipe.id,
      { scopeTagIds: ['7'], categoryIds: ['cat-b'], espProfileIds: ['esp-b'] },
      'admin',
    );
    const intent = c.service.exportIntent(c.tenant, c.recipe.id);
    assert.deepEqual(intent.scopeTags, ['Engineering']);
    assert.ok(!JSON.stringify(intent).includes('cat-b'));
    assert.deepEqual((await c.service.resolveIntent(c.tenant, intent)).categoryIds, ['cat-b']);
    c.graph.categories.set('duplicate', { id: 'duplicate', displayName: 'Engineering' });
    await assert.rejects(() => c.service.resolveIntent(c.tenant, intent), /exactly one/);
    await assert.rejects(
      () => c.service.resolveIntent(c.tenant, { categoryIds: ['cat-b'] }),
      /Unrecognized/,
    );
  } finally {
    c.store.close();
  }
});
test('configuration journals reconcile lost category and ESP responses and preserve unrelated external edits', async () => {
  for (const failAt of [1, 2, 3]) {
    const c = fixture();
    try {
      await c.service.save(
        c.tenant,
        c.recipe.id,
        { scopeTagIds: ['7'], categoryIds: ['cat-b'], espProfileIds: ['esp-b'] },
        'admin',
      );
      const snapshot = await c.service.previewTransition(
        c.tenant,
        transitionIds.source,
        transitionIds.target,
      );
      c.graph.failConfigurationWrite = failAt;
      await assert.rejects(() => c.service.applyTransition(c.tenant, snapshot), /Lost response/);
      assert.equal(c.store.get('intuneConfigurationOperation', snapshot.id).status, 'partial');
      c.graph.profiles.get('esp-a').selectedMobileAppIds.push('external-new');
      c.graph.failConfigurationWrite = 0;
      const resumed = await new IntuneConfiguration(c.store, c.graph).applyTransition(
        c.tenant,
        snapshot,
      );
      assert.equal(resumed.status, 'completed');
      assert.deepEqual(c.graph.appCategories.get(transitionIds.target).sort(), ['cat-a', 'cat-b']);
      assert.ok(c.graph.apps.get(transitionIds.target).roleScopeTagIds.includes('7'));
      assert.ok(c.graph.profiles.get('esp-a').selectedMobileAppIds.includes('external-new'));
      assert.ok(c.graph.profiles.get('esp-a').selectedMobileAppIds.includes('unrelated'));
      assert.ok(!c.graph.profiles.get('esp-a').selectedMobileAppIds.includes(transitionIds.source));
      assert.ok(c.graph.profiles.get('esp-b').selectedMobileAppIds.includes(transitionIds.target));
      assert.equal(c.graph.configurationWrites.filter((w) => w.path.endsWith('/$ref')).length, 2);
    } finally {
      c.store.close();
    }
  }
});
test('ESP concurrent edits abort before overwrite and subsequent resume merges them', async () => {
  const c = fixture();
  try {
    const snapshot = await c.service.previewTransition(
      c.tenant,
      transitionIds.source,
      transitionIds.target,
    );
    let reads = 0;
    c.graph.onRead = (path, row) => {
      if (path.endsWith('/esp-a') && ++reads === 1) {
        row.selectedMobileAppIds.push('late-external');
        row.version++;
      }
    };
    await assert.rejects(() => c.service.applyTransition(c.tenant, snapshot), /ESP changed/);
    c.graph.onRead = null;
    await c.service.applyTransition(c.tenant, snapshot);
    assert.ok(c.graph.profiles.get('esp-a').selectedMobileAppIds.includes('late-external'));
  } finally {
    c.store.close();
  }
});
test('directory rebind and operator pause during reads prevent configuration writes', async () => {
  const c = fixture();
  try {
    const snapshot = await c.service.previewTransition(
      c.tenant,
      transitionIds.source,
      transitionIds.target,
    );
    await assert.rejects(
      () => c.service.applyTransition({ ...c.tenant, id: 'other' }, snapshot),
      /different customer/,
    );
    c.graph.onRead = () => c.store.put('tenant', { ...c.tenant, directoryId: 'changed' });
    await assert.rejects(() => c.service.applyTransition(c.tenant, snapshot), /original customer/);
    assert.equal(c.graph.configurationWrites.length, 0);
    c.store.put('tenant', c.tenant);
    c.graph.onRead = null;
    await assert.rejects(
      () =>
        c.service.applyTransition(c.tenant, snapshot, {
          beforeWrite: () => {
            throw Error('Operator paused');
          },
        }),
      /Operator paused/,
    );
  } finally {
    c.store.close();
  }
});
test('partial operations protect transition planning and audited cancellation releases remaining work', async () => {
  const c = fixture();
  try {
    const snapshot = await c.service.previewTransition(
      c.tenant,
      transitionIds.source,
      transitionIds.target,
    );
    c.graph.failConfigurationWrite = 1;
    await assert.rejects(() => c.service.applyTransition(c.tenant, snapshot), /Lost response/);
    const transitions = new VersionTransitions(
      c.store,
      c.graph,
      { storage: { locked: false } },
      { integration: c.service },
    );
    await assert.rejects(
      () => transitions.preview(c.tenant, c.input),
      /pending Intune configuration/,
    );
    const writes = c.graph.configurationWrites.length;
    const cancelled = c.service.cancel(c.tenant, snapshot.id, 'operator');
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(c.service.activeReferences(c.tenant.id).length, 0);
    assert.equal(c.graph.configurationWrites.length, writes);
    assert.ok(
      c.store.events(c.tenant.id).some((e) => e.action === 'intune.configuration.cancelled'),
    );
    await assert.rejects(() => c.service.applyTransition(c.tenant, snapshot), /cancelled/);
    assert.equal(c.service.activeReferences(c.tenant.id).length, 0);
  } finally {
    c.store.close();
  }
});
test('category creation reconciles accepted response loss and repeated name without duplication', async () => {
  const c = fixture();
  try {
    c.graph.failConfigurationWrite = 1;
    const first = await c.service.createCategory(
      c.tenant,
      { displayName: 'New category' },
      'admin',
    );
    assert.equal(first.reconciled, true);
    const second = await c.service.createCategory(
      c.tenant,
      { displayName: 'New category' },
      'admin',
    );
    assert.equal(first.id, second.id);
    assert.equal(c.graph.configurationWrites.length, 1);
  } finally {
    c.store.close();
  }
});
test('full ESP permits source replacement but external source removals and target content drift stop apply', async () => {
  const c = fixture();
  try {
    c.graph.profiles.get('esp-a').selectedMobileAppIds = [
      transitionIds.source,
      ...Array.from({ length: 99 }, (_, i) => 'other-' + i),
    ];
    const snapshot = await c.service.previewTransition(
      c.tenant,
      transitionIds.source,
      transitionIds.target,
    );
    await c.service.applyTransition(c.tenant, snapshot);
    assert.equal(c.graph.profiles.get('esp-a').selectedMobileAppIds.length, 100);
    assert.ok(c.graph.profiles.get('esp-a').selectedMobileAppIds.includes(transitionIds.target));
  } finally {
    c.store.close();
  }
  for (const kind of ['category', 'esp', 'content']) {
    const f = fixture();
    try {
      const snapshot = await f.service.previewTransition(
        f.tenant,
        transitionIds.source,
        transitionIds.target,
      );
      if (kind === 'category') f.graph.appCategories.set(transitionIds.source, []);
      if (kind === 'esp') f.graph.profiles.get('esp-a').selectedMobileAppIds = ['unrelated'];
      if (kind === 'content') f.graph.apps.get(transitionIds.target).committedContentVersion = '2';
      await assert.rejects(
        () => f.service.applyTransition(f.tenant, snapshot),
        /changed|removed externally/,
      );
      if (kind === 'esp')
        assert.deepEqual(f.graph.profiles.get('esp-a').selectedMobileAppIds, ['unrelated']);
    } finally {
      f.store.close();
    }
  }
});
test('version transition applies tags/categories before pilot and moves ESP only after final assignments', async () => {
  const c = fixture();
  try {
    await c.service.save(c.tenant, c.recipe.id, { scopeTagIds: ['7'] }, 'admin');
    const worker = { deployment: { locks: new Set() }, storage: { locked: false } },
      transitions = new VersionTransitions(c.store, c.graph, worker, { integration: c.service });
    const plan = await transitions.preview(c.tenant, c.input);
    transitions.control(c.tenant, plan.id, 'start', 'admin');
    await transitions.advance(c.tenant, plan.id);
    assert.ok(c.graph.apps.get(transitionIds.target).roleScopeTagIds.includes('7'));
    assert.ok(c.graph.profiles.get('esp-a').selectedMobileAppIds.includes(transitionIds.source));
    const current = c.store.get('versionTransition', plan.id);
    current.rings[1].delayHours = 0;
    c.store.put('versionTransition', current);
    transitions.control(c.tenant, plan.id, 'approve', 'admin', 1);
    await transitions.advance(c.tenant, plan.id);
    assert.equal(c.store.get('versionTransition', plan.id).status, 'completed');
    assert.ok(c.graph.profiles.get('esp-a').selectedMobileAppIds.includes(transitionIds.target));
  } finally {
    c.store.close();
  }
});
test('a hand-over moves every ESP profile that waits for an older version of the deployment to the new one and leaves profiles without progress tracking alone', async () => {
  const c = fixture();
  try {
    const profile = (id, tracking, apps) =>
      c.graph.profiles.set(id, {
        id,
        displayName: id,
        '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
        showInstallationProgress: tracking,
        version: 1,
        selectedMobileAppIds: apps,
      });
    profile('esp-c', true, ['older-version', 'kiosk-app']);
    profile('esp-d', false, [transitionIds.source]);
    const snapshot = await c.service.previewTransition(
      c.tenant,
      transitionIds.source,
      transitionIds.target,
      { replaceAppIds: ['older-version'] },
    );
    assert.deepEqual(
      snapshot.steps
        .filter((s) => s.kind === 'esp')
        .map((s) => s.profileId)
        .sort(),
      ['esp-a', 'esp-c'],
    );
    await c.service.applyTransition(c.tenant, snapshot);
    assert.deepEqual(
      c.graph.profiles.get('esp-a').selectedMobileAppIds.sort(),
      ['unrelated', transitionIds.target].sort(),
    );
    assert.deepEqual(
      c.graph.profiles.get('esp-c').selectedMobileAppIds.sort(),
      ['kiosk-app', transitionIds.target].sort(),
    );
    assert.deepEqual(c.graph.profiles.get('esp-d').selectedMobileAppIds, [transitionIds.source]);
  } finally {
    c.store.close();
  }
});

test('an ESP with an empty selected list blocks all apps and refuses a binding or pending write', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = fixture();
  t.after(() => f.store.close());
  await f.service.save(f.tenant, f.recipe.id, { espProfileIds: ['esp-a'] }, 'operator');
  const snapshot = await f.service.previewTransition(f.tenant, null, transitionIds.target);
  f.graph.profiles.get('esp-a').selectedMobileAppIds = [];
  const page = await f.service.lookup(f.tenant, 'espProfiles', { limit: 10 });
  assert.equal(page.items.find((row) => row.id === 'esp-a').selectedMode, false);
  await assert.rejects(
    f.service.save(f.tenant, f.recipe.id, { espProfileIds: ['esp-a'] }, 'operator'),
    /blocks on all apps/i,
  );
  await assert.rejects(f.service.applyTransition(f.tenant, snapshot), /blocks on all apps/i);
  assert.deepEqual(f.graph.profiles.get('esp-a').selectedMobileAppIds, []);
  assert.equal(f.graph.configurationWrites.length, 0);
});

test('configuration waits for an active customer operation and gives a typed error when the wait expires', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = fixture();
  t.after(() => f.store.close());
  f.service.options.lockWaitMs = 25;
  await f.service.save(f.tenant, f.recipe.id, { espProfileIds: ['esp-a'] }, 'operator');
  const snapshot = await f.service.previewTransition(f.tenant, null, transitionIds.target);
  const entered = Promise.withResolvers(),
    unblock = Promise.withResolvers();
  const first = f.service.applyTransition(f.tenant, snapshot, {
    beforeWrite: () => {
      entered.resolve();
      return unblock.promise;
    },
  });
  await entered.promise;
  try {
    await assert.rejects(
      f.service.applyTransition(f.tenant, { ...snapshot, id: snapshot.id + '-timeout' }),
      {
        code: 'INTUNE_CONFIGURATION_BUSY',
        status: 409,
      },
    );
    assert.equal(f.store.get('intuneConfigurationOperation', snapshot.id + '-timeout'), null);
    const next = f.service.applyTransition(f.tenant, { ...snapshot, id: snapshot.id + '-wait' });
    unblock.resolve();
    assert.equal((await next).status, 'completed');
    assert.equal(f.graph.configurationWrites.length, 1);
  } finally {
    unblock.resolve();
    await first;
  }
});
