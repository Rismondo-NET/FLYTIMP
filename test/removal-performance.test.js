import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Removal } from '../server/removal.js';
import { RetentionRecovery } from '../server/retention-recovery.js';
import { tempDir } from './temp.js';

function fixture(t) {
  const dir = tempDir('removal-parallel-'),
    store = new Store(join(dir, 'data.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const tenant = store.put('tenant', { id: 'customer', directoryId: 'directory' }),
    app = {
      id: randomUUID(),
      '@odata.type': '#microsoft.graph.win32LobApp',
      displayName: 'Test app',
      displayVersion: '1.0',
      lastModifiedDateTime: 'unchanged',
    },
    peers = Array.from({ length: 12 }, () => ({ id: randomUUID() }));
  const calls = [],
    options = {
      references: false,
      deny: false,
      reverseDelay: false,
      targetRelationships: [],
      esp: [],
      denyEsp: false,
      missing: false,
      deleteError: null,
    },
    timing = { active: 0, max: 0 };
  const graph = {
    request: async (_tenant, path, method = 'GET', _body, requestOptions = {}) => {
      calls.push({ path, method });
      if (method === 'DELETE') {
        await requestOptions.beforeWrite?.();
        if (options.deleteError) throw options.deleteError;
      } else if (options.missing) throw Object.assign(Error('App missing'), { status: 404 });
      return app;
    },
    list: async (_tenant, path) => {
      calls.push({ path, method: 'GET' });
      if (path.endsWith('/' + app.id + '/relationships')) return options.targetRelationships;
      if (path.endsWith('/deviceEnrollmentConfigurations')) {
        if (options.denyEsp) throw Object.assign(Error('ESP read denied'), { status: 403 });
        return options.esp;
      }
      if (path.endsWith('?$select=id')) return [app, ...peers];
      const index = peers.findIndex((p) => path.endsWith('/' + p.id + '/relationships'));
      if (index >= 0) {
        timing.active++;
        timing.max = Math.max(timing.max, timing.active);
        try {
          await new Promise((r) => setTimeout(r, options.reverseDelay ? 12 - index : index + 1));
          if (options.deny && index === 4)
            throw Object.assign(Error('Reference request denied'), { status: 403 });
          return options.references && [2, 6].includes(index)
            ? [{ sourceId: peers[index].id, targetId: app.id }]
            : [];
        } finally {
          timing.active--;
        }
      }
      return [];
    },
  };
  const storage = { idle() {}, locked: false },
    removal = new Removal(store, graph, {}, storage),
    retention = new RetentionRecovery(store, graph, {}, storage, removal);
  return { store, tenant, app, peers, calls, options, timing, removal, retention };
}
test('deletion preview checks all apps with at most four parallel scans and reads its target once', async (t) => {
  const c = fixture(t),
    preview = await c.removal.preview(c.tenant, c.app.id);
  assert.deepEqual(preview.reasons, []);
  assert.equal(c.timing.max, 4);
  assert.equal(c.timing.active, 0);
  for (const peer of c.peers)
    assert.equal(
      c.calls.filter((r) => r.path.endsWith('/' + peer.id + '/relationships')).length,
      1,
    );
  for (const suffix of [
    '/' + c.app.id,
    '/' + c.app.id + '/assignments',
    '/' + c.app.id + '/relationships',
  ])
    assert.equal(c.calls.filter((r) => r.path.endsWith(suffix)).length, 1);
  assert.ok(c.calls.some((r) => r.path.endsWith('/deviceEnrollmentConfigurations')));
});
test('parallel completion order does not change reference revisions or skip incoming dependencies', async (t) => {
  const c = fixture(t);
  c.options.references = true;
  const first = await c.retention.liveReferences(c.tenant, c.app.id);
  c.options.reverseDelay = true;
  const second = await c.retention.liveReferences(c.tenant, c.app.id);
  assert.equal(first.revision, second.revision);
  assert.equal(first.incoming.length, 2);
  assert.match(first.reasons.join(' '), /Dependency/);
});
test('failed scans stay blocked and settle outstanding reads before returning', async (t) => {
  const c = fixture(t);
  c.options.deny = true;
  const preview = await c.removal.preview(c.tenant, c.app.id);
  assert.match(preview.reasons.join(' '), /Live reference state unknown/);
  assert.equal(c.timing.active, 0);
  assert.ok(c.timing.max <= 4);
  assert.ok(!c.calls.some((r) => r.method === 'DELETE'));
});
test('confirmation scans fresh references and refuses a dependency added since preview', async (t) => {
  const c = fixture(t),
    preview = await c.removal.preview(c.tenant, c.app.id);
  c.options.references = true;
  await assert.rejects(
    () =>
      c.removal.remove(
        c.tenant,
        c.app.id,
        { revision: preview.revision, confirmAppId: c.app.id },
        'operator',
      ),
    /changed|relationship/,
  );
  assert.ok(!c.calls.some((r) => r.method === 'DELETE'));
  assert.equal(
    c.calls.filter((r) => r.path.endsWith('/' + c.peers[0].id + '/relationships')).length,
    2,
  );
  assert.equal(c.removal.storage.locked, false);
});

test('manual deletion uses four Graph reads regardless of tenant size and still checks incoming relationships and ESP', async (t) => {
  const c = fixture(t);
  c.peers.push(...Array.from({ length: 500 }, () => ({ id: randomUUID() })));
  const preview = await c.removal.preview(c.tenant, c.app.id, { manual: true });
  assert.deepEqual(preview.reasons, []);
  assert.equal(c.calls.length, 4);
  assert.equal(c.calls.filter((r) => r.path.endsWith('?$select=id')).length, 0);
  assert.equal(c.timing.max, 0);
  c.options.targetRelationships = [
    { sourceId: c.peers[0].id, targetId: c.app.id, targetType: 'parent' },
  ];
  await assert.rejects(
    () =>
      c.removal.remove(
        c.tenant,
        c.app.id,
        { revision: preview.revision, confirmAppId: c.app.id },
        'operator',
        { manual: true },
      ),
    /changed|relationship/,
  );
  c.options.targetRelationships = [];
  c.options.esp = [
    {
      id: 'esp',
      '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
      selectedMobileAppIds: [c.app.id],
    },
  ];
  assert.match(
    (await c.removal.preview(c.tenant, c.app.id, { manual: true })).reasons.join(' '),
    /Enrollment Status Page reference/,
  );
  c.options.denyEsp = true;
  assert.match(
    (await c.removal.preview(c.tenant, c.app.id, { manual: true })).reasons.join(' '),
    /Live reference state unknown/,
  );
  assert.equal(c.calls.filter((r) => r.method === 'DELETE').length, 0);
});

test('manual deletion clears legacy and per-line inheritance sources while retention still protects them', async (t) => {
  const c = fixture(t),
    publication = c.store.put('publication', {
      id: 'source',
      tenantId: c.tenant.id,
      recipeId: 'recipe',
      appId: c.app.id,
    }),
    other = c.store.put('publication', {
      id: 'other',
      tenantId: c.tenant.id,
      recipeId: 'recipe',
      appId: c.peers[0].id,
    }),
    legacy = c.store.put('subscription', {
      id: 'legacy',
      tenantId: c.tenant.id,
      recipeId: 'recipe',
      assignmentMode: 'inherit',
      inheritFromPublicationId: publication.id,
      autoPublish: true,
    }),
    lines = c.store.put('subscription', {
      id: 'lines',
      tenantId: c.tenant.id,
      recipeId: 'recipe',
      assignmentMode: 'inherit',
      inheritanceSources: { install: other.id, update: publication.id },
      autoPublish: true,
    }),
    unrelated = c.store.put('subscription', {
      id: 'unrelated',
      tenantId: c.tenant.id,
      recipeId: 'unrelated',
      assignmentMode: 'inherit',
      inheritanceSources: { install: other.id },
      autoPublish: true,
    }),
    otherCustomer = c.store.put('subscription', {
      id: 'other-customer',
      tenantId: 'another',
      assignmentMode: 'inherit',
      inheritFromPublicationId: publication.id,
      autoPublish: true,
    });
  assert.match((await c.removal.preview(c.tenant, c.app.id)).reasons.join(' '), /Selected source/);
  const preview = await c.removal.preview(c.tenant, c.app.id, { manual: true });
  assert.deepEqual(preview.reasons, []);
  assert.equal(preview.assignmentInheritance, true);
  assert.equal(preview.automaticPublishing, true);
  await c.removal.remove(
    c.tenant,
    c.app.id,
    { revision: preview.revision, confirmAppId: c.app.id, disableAutoPublish: true },
    'operator',
    { manual: true },
  );
  assert.ok(c.store.get('publication', publication.id).deletedAt);
  assert.equal(c.store.get('subscription', legacy.id).inheritFromPublicationId, null);
  assert.equal(c.store.get('subscription', legacy.id).assignmentMode, 'none');
  assert.equal(c.store.get('subscription', legacy.id).autoPublish, false);
  assert.deepEqual(c.store.get('subscription', lines.id).inheritanceSources, { install: other.id });
  assert.equal(c.store.get('subscription', lines.id).assignmentMode, 'inherit');
  assert.equal(c.store.get('subscription', lines.id).autoPublish, false);
  assert.deepEqual(c.store.get('subscription', unrelated.id), unrelated);
  assert.deepEqual(c.store.get('subscription', otherCustomer.id), otherCustomer);
  assert.equal(c.calls.filter((r) => r.method === 'DELETE').length, 1);
  assert.ok(
    c.store.events(c.tenant.id).some((e) => e.action === 'intune.deletion.inheritance-cleared'),
  );
});

test('uncertain manual deletion retains its source until a fresh missing-app confirmation', async (t) => {
  const c = fixture(t),
    publication = c.store.put('publication', {
      id: 'source',
      tenantId: c.tenant.id,
      recipeId: 'recipe',
      appId: c.app.id,
    }),
    sub = c.store.put('subscription', {
      id: 'sub',
      tenantId: c.tenant.id,
      recipeId: 'recipe',
      assignmentMode: 'inherit',
      inheritanceSources: { update: publication.id },
      autoPublish: true,
    });
  c.options.deleteError = Error('Connection interrupted');
  let preview = await c.removal.preview(c.tenant, c.app.id, { manual: true });
  const input = (p) => ({
    revision: p.revision,
    confirmAppId: c.app.id,
    disableAutoPublish: p.automaticPublishing,
  });
  await assert.rejects(
    () => c.removal.remove(c.tenant, c.app.id, input(preview), 'operator', { manual: true }),
    /interrupted/,
  );
  assert.equal(c.store.get('publication', publication.id).deletedAt, undefined);
  assert.deepEqual(c.store.get('subscription', sub.id).inheritanceSources, {
    update: publication.id,
  });
  assert.equal(c.store.get('subscription', sub.id).autoPublish, false);
  assert.equal(c.removal.storage.locked, false);
  c.options.missing = true;
  preview = await c.removal.preview(c.tenant, c.app.id, { manual: true });
  assert.equal(preview.missing, true);
  await c.removal.remove(c.tenant, c.app.id, input(preview), 'operator', { manual: true });
  assert.ok(c.store.get('publication', publication.id).deletedAt);
  assert.deepEqual(c.store.get('subscription', sub.id).inheritanceSources, {});
  assert.equal(c.store.get('subscription', sub.id).assignmentMode, 'none');
  assert.equal(c.calls.filter((r) => r.method === 'DELETE').length, 1);
});

test('manual deletion keeps protection for running work and notices source-policy changes', async (t) => {
  const c = fixture(t),
    publication = c.store.put('publication', {
      id: 'source',
      tenantId: c.tenant.id,
      recipeId: 'recipe',
      appId: c.app.id,
    }),
    sub = c.store.put('subscription', {
      id: 'sub',
      tenantId: c.tenant.id,
      recipeId: 'recipe',
      assignmentMode: 'inherit',
      inheritFromPublicationId: publication.id,
    });
  const preview = await c.removal.preview(c.tenant, c.app.id, { manual: true });
  c.store.put('subscription', {
    ...sub,
    inheritanceSources: { update: publication.id },
    inheritFromPublicationId: null,
    updatedAt: 'changed',
  });
  await assert.rejects(
    () =>
      c.removal.remove(
        c.tenant,
        c.app.id,
        { revision: preview.revision, confirmAppId: c.app.id },
        'operator',
        { manual: true },
      ),
    /changed/,
  );
  c.store.put('job', {
    id: 'running',
    tenantId: c.tenant.id,
    kind: 'assign',
    status: 'running',
    payload: { recipeId: 'recipe', publicationId: publication.id },
  });
  const blocked = await c.removal.preview(c.tenant, c.app.id, { manual: true });
  assert.match(blocked.reasons.join(' '), /queued or running/);
  await assert.rejects(
    () =>
      c.removal.remove(
        c.tenant,
        c.app.id,
        { revision: blocked.revision, confirmAppId: c.app.id },
        'operator',
        { manual: true },
      ),
    /queued or running/,
  );
  assert.equal(c.calls.filter((r) => r.method === 'DELETE').length, 0);
});

test('removal scans without the storage lock and validates local edits made during the scan', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = fixture(t),
    graph = f.removal.graph;
  const preview = await f.removal.preview(f.tenant, f.app.id);
  const list = graph.list;
  let edited = false;
  graph.list = async (tenant, path) => {
    assert.equal(f.removal.storage.locked, false);
    if (!edited) {
      edited = true;
      f.store.put('deploymentLink', {
        tenantId: tenant.id,
        appId: f.app.id,
        recipeId: 'new owner',
      });
    }
    return list(tenant, path);
  };
  await assert.rejects(
    f.removal.remove(
      f.tenant,
      f.app.id,
      {
        revision: preview.revision,
        confirmAppId: f.app.id,
      },
      'operator',
    ),
    /changed/i,
  );
  assert.ok(edited);
  assert.equal(f.store.get('appRemoval', f.tenant.id + ':' + f.app.id), null);
  assert.ok(!f.calls.some((call) => call.method === 'DELETE'));
});

test('unrelated activity and same-profile scheduler timestamps leave an in-flight deletion valid', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = fixture(t),
    graph = f.removal.graph;
  const target = f.store.put('publication', {
    tenantId: f.tenant.id,
    appId: f.app.id,
    recipeId: 'target-profile',
  });
  const sub = f.store.put('subscription', {
    id: f.tenant.id + ':target-profile',
    tenantId: f.tenant.id,
    recipeId: 'target-profile',
    autoPublish: true,
  });
  const preview = await f.removal.preview(f.tenant, f.app.id);
  t.mock.timers.tick(1000);
  f.store.put('publication', target);
  f.store.put('subscription', { ...sub, lastCheckedAt: new Date().toISOString() });
  const list = graph.list;
  let edited = false;
  graph.list = async (tenant, path) => {
    if (!edited) {
      edited = true;
      f.store.put('subscription', { ...sub, lastCheckedAt: new Date().toISOString() });
      f.store.put('deploymentLink', {
        tenantId: tenant.id,
        appId: f.peers[0].id,
        recipeId: 'other-profile',
      });
      f.store.put('job', {
        tenantId: tenant.id,
        kind: 'assign',
        status: 'running',
        payload: { recipeId: 'other-profile', externalApp: { appId: f.peers[0].id } },
      });
    }
    return list(tenant, path);
  };
  assert.equal(
    (
      await f.removal.remove(
        f.tenant,
        f.app.id,
        {
          revision: preview.revision,
          confirmAppId: f.app.id,
          disableAutoPublish: true,
        },
        'operator',
      )
    ).deleted,
    true,
  );
  assert.ok(edited);
  assert.equal(f.calls.filter((call) => call.method === 'DELETE').length, 1);
});
