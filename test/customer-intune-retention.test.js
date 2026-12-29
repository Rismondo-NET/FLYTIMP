import test from 'node:test';
import { Graph } from '../server/graph.js';
import assert from 'node:assert/strict';
import { rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Storage } from '../server/storage.js';
import { Removal } from '../server/removal.js';
import { RetentionRecovery } from '../server/retention-recovery.js';
import { retentionStatus } from '../server/retention-status.js';
import { RetentionRecoveryGraph, seedRetentionRecovery } from './retention-recovery-fixture.js';
import { profileFixture } from './profile-fixture.js';
import {
  intunePolicyKey,
  retentionAuthorizationMatches,
} from '../server/intune-retention-policy.js';
import { profileRemovalPreview, removeProfile } from '../server/management-removal.js';
import { Attention } from '../server/attention.js';
import { tempDir } from './temp.js';

function fixture(t) {
  let now = Date.parse('2026-11-23T12:00:00Z');
  const clock = () => now;
  const dataDir = tempDir('customer-retention-'),
    store = new Store(join(dataDir, 'db.sqlite'), { now: clock }),
    graph = new RetentionRecoveryGraph(),
    worker = { busy: false, deployment: { locks: new Set() } },
    storage = new Storage(store, worker, dataDir, {
      disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
    }),
    removal = new Removal(store, graph, worker, storage);
  const r = new RetentionRecovery(store, graph, worker, storage, removal);
  const c = {
    dataDir,
    store,
    graph,
    worker,
    storage,
    removal,
    r,
    advance: (hours = 1) => {
      now += hours * 3600000 + 1;
    },
  };
  c.seed = (tenantId = 'a') => {
    const seedStore = Object.create(store);
    seedStore.put = (kind, value) =>
      store.put(
        kind,
        kind === 'recipe' ? { ...value, evergreenName: 'Fixture' + randomUUID() } : value,
      );
    const data = seedRetentionRecovery({ ...c, store: seedStore }, tenantId);
    for (const p of data.pubs)
      Object.assign(graph.appsByTenant.get(tenantId + ':' + p.appId), {
        publishingState: 'published',
        committedContentVersion: '1',
      });
    return data;
  };
  Object.assign(c, c.seed());
  t.after(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return c;
}
function proposal(c, extra = {}) {
  return {
    enabled: true,
    keepVersions: 1,
    minAgeDays: 0,
    intervalHours: 1,
    maxDeletionsPerRun: 20,
    revision: c.r.customerIntune.policy(c.tenant).revision,
    ...extra,
  };
}
async function enable(c, extra = {}) {
  const policy = proposal(c, extra),
    plan = await c.r.customerIntune.preview(c.tenant, policy);
  await c.r.customerIntune.save(
    c.tenant,
    { policy, revision: plan.revision, confirm: true },
    'operator',
  );
  return plan;
}
function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

test('new inheriting apps display a pending first check without granting schedule or deletion authority', async (t) => {
  const c = fixture(t);
  await enable(c);
  await c.r.schedule();
  const added = c.seed(),
    automatic = c.r.intuneAutomatic,
    policy = c.r.intunePolicy(c.tenant, added.recipe.id);
  const status = retentionStatus(c.store, c.tenant, added.recipe, { intune: true }),
    display = automatic.status(c.tenant, added.recipe.id);
  for (const view of [status, display]) {
    assert.equal(view.status, 'scheduled');
    assert.equal(view.attention, false);
    assert.equal(view.enabled, true);
    assert.equal(view.detail, 'Follows the customer default; first check pending');
  }
  assert.equal(display.nextRunAt, c.r.customerIntune.authorization(c.tenant).nextRunAt);
  assert.equal(status.nextRunAt, new Date(display.nextRunAt).toISOString());
  assert.ok(
    !new Attention(c.store)
      .forTenant(c.tenant.id)
      .some((i) => i.recipeId === added.recipe.id && i.kind === 'retention'),
  );
  assert.equal(automatic.record(c.tenant, added.recipe.id), null);
  assert.equal(
    retentionAuthorizationMatches(c.store, c.tenant, policy, null, { intune: true }),
    false,
  );
  assert.throws(() => automatic.assert(c.tenant, added.recipe.id), /authorization changed/);
  await assert.rejects(
    automatic.checkEntry(
      c.tenant,
      { recipeId: added.recipe.id, automationGeneration: 1 },
      { kind: 'intune', replacements: [] },
    ),
    /authorization changed/,
  );
  c.advance();
  await automatic.tick();
  assert.ok(c.store.all('lifecycleJob').every((j) => j.recipeId !== added.recipe.id));
  assert.equal(automatic.record(c.tenant, added.recipe.id), null);
  c.r.customerIntune.sync(c.tenant);
  assert.equal(
    automatic.matches(c.tenant, added.recipe.id, automatic.record(c.tenant, added.recipe.id)),
    true,
  );
  assert.equal(automatic.status(c.tenant, added.recipe.id).detail, undefined);
  assert.doesNotMatch(
    retentionStatus(c.store, c.tenant, added.recipe, { intune: true }).detail,
    /first check pending/,
  );
  c.advance();
  await automatic.tick();
  assert.ok(c.store.all('lifecycleJob').some((j) => j.recipeId === added.recipe.id));
  assert.equal(c.graph.writes.length, 0);
});

test('a rejected batch read is cached within one app but retried by the next app', async (t) => {
  const c = fixture(t),
    second = c.seed();
  await enable(c, { intervalHours: 24, maxDeletionsPerRun: 1 });
  const request = c.graph.request.bind(c.graph);
  let scans = 0;
  c.graph.request = (...args) => {
    if (args[1].endsWith('?$select=id') && ++scans === 1)
      throw Object.assign(Error('Transient reference failure'), { status: 503 });
    return request(...args);
  };
  c.advance(24);
  await c.r.intuneAutomatic.tick();
  const first = c.r.intuneAutomatic.record(c.tenant, c.recipe.id),
    next = c.r.intuneAutomatic.record(c.tenant, second.recipe.id);
  assert.equal(
    scans,
    2,
    'the failed read is reused within the first preview, then retried by the second',
  );
  assert.equal(first.status, 'blocked');
  assert.match(first.lastError, /Live reference state unknown: Transient reference failure/);
  assert.equal(next.status, 'queued');
  assert.equal(first.nextRunAt - c.r.intuneAutomatic.now(), 3600000);
  assert.equal(next.nextRunAt - c.r.intuneAutomatic.now(), 24 * 3600000);
  const jobs = c.store.all('lifecycleJob');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].recipeId, second.recipe.id);
  assert.equal(jobs[0].entries.length, 1);
  assert.equal(c.graph.writes.length, 0);
});

test('unknown ESP state is blocked with the permission detail and an earlier authorized retry', async (t) => {
  const c = fixture(t);
  await enable(c, { intervalHours: 24, maxDeletionsPerRun: 1 });
  c.graph.referenceError = Object.assign(Error('Forbidden'), { status: 403 });
  c.advance(24);
  await c.r.intuneAutomatic.tick();
  const row = c.r.intuneAutomatic.record(c.tenant, c.recipe.id),
    status = retentionStatus(c.store, c.tenant, c.recipe, { intune: true });
  assert.equal(row.status, 'blocked');
  assert.match(row.lastError, /DeviceManagementServiceConfig.Read.All/);
  assert.equal(status.status, 'blocked');
  assert.match(status.detail, /DeviceManagementServiceConfig.Read.All/);
  assert.doesNotMatch(status.detail, /no eligible versions/);
  assert.equal(status.attention, true);
  assert.equal(row.nextRunAt - c.r.intuneAutomatic.now(), 3600000);
  assert.equal(c.store.all('lifecycleJob').length, 0);
  c.graph.referenceError = null;
  c.advance();
  await c.r.intuneAutomatic.tick();
  const job = c.store.all('lifecycleJob')[0];
  assert.equal(job.entries.length, 1);
  assert.equal(c.r.intuneAutomatic.record(c.tenant, c.recipe.id).lastError, undefined);
  assert.equal(c.graph.writes.length, 0);
  c.r.customerIntune.disable(c.tenant, 'operator');
  await assert.rejects(c.r.run(c.tenant, job.id), /authorization/);
  assert.equal(c.graph.writes.length, 0);
});

test('an unreadable app is a blocked preview and its failed read is not repeated inside the preview', async (t) => {
  const c = fixture(t);
  await enable(c, { intervalHours: 24 });
  const request = c.graph.request.bind(c.graph);
  let reads = 0;
  c.graph.request = (...args) => {
    if (args[1].endsWith('/' + c.pubs[0].appId)) {
      reads++;
      throw Error('Transient app failure');
    }
    return request(...args);
  };
  c.advance(24);
  await c.r.intuneAutomatic.tick();
  const row = c.r.intuneAutomatic.record(c.tenant, c.recipe.id);
  assert.equal(reads, 1);
  assert.equal(row.status, 'blocked');
  assert.equal(row.lastError, 'App state unknown: Transient app failure');
  assert.equal(row.nextRunAt - c.r.intuneAutomatic.now(), 3600000);
  assert.equal(c.store.all('lifecycleJob').length, 0);
});

test('known protections with an unknown reference do not trigger the unknown-only early retry', async (t) => {
  const c = fixture(t);
  await enable(c, { intervalHours: 24 });
  c.graph.referenceError = Error('Unavailable');
  c.graph.assignments.set(c.tenant.id + ':' + c.pubs[0].appId, [
    {
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
    },
  ]);
  c.advance(24);
  await c.r.intuneAutomatic.tick();
  const row = c.r.intuneAutomatic.record(c.tenant, c.recipe.id);
  assert.equal(row.status, 'no-eligible-targets');
  assert.equal(row.nextRunAt - c.r.intuneAutomatic.now(), 24 * 3600000);
  assert.equal(c.store.all('lifecycleJob').length, 0);
});

test('repeated opt-out and inheritance increase revisions, reject stale forms and queue cleanup', async (t) => {
  const c = fixture(t);
  await enable(c);
  let revision = 0,
    stale;
  for (let cycle = 0; cycle < 2; cycle++) {
    c.r.intuneAutomatic.disable(c.tenant, c.recipe.id, 'operator');
    const row = c.store.get('intuneRetention', c.tenant.id + ':' + c.recipe.id);
    assert.ok(row.revision > revision);
    revision = row.revision;
    const plan = await c.r.customerIntune.inheritPreview(c.tenant, c.recipe.id);
    await c.r.customerIntune.inherit(
      c.tenant,
      c.recipe.id,
      { revision: plan.revision, confirm: true },
      'operator',
    );
    assert.ok(plan.marker.revision > revision);
    revision = plan.marker.revision;
    const policy = c.r.intunePolicy(c.tenant, c.recipe.id);
    const form = {
      enabled: true,
      keepVersions: 2,
      minAgeDays: 0,
      revision: policy.revision,
      policyKey: intunePolicyKey(policy),
    };
    if (stale)
      assert.throws(
        () => c.r.saveIntunePolicy(c.tenant, c.recipe.id, stale, 'operator'),
        /changed/,
      );
    stale = form;
    assert.equal(c.r.intuneAutomatic.status(c.tenant, c.recipe.id).enabled, true);
    assert.equal(retentionStatus(c.store, c.tenant, c.recipe, { intune: true }).enabled, true);
  }
  c.advance();
  await c.r.schedule();
  assert.equal(c.store.all('lifecycleJob').length, 1);
});

test('customer schedules are revoked on removal, combined policy and an override left off', async (t) => {
  for (const change of ['removed', 'missing', 'combined', 'override', 'directory']) {
    const c = fixture(t);
    await enable(c);
    const before = c.r.intuneAutomatic.record(c.tenant, c.recipe.id);
    if (change === 'removed') {
      const plan = profileRemovalPreview(c.store, c.tenant, c.recipe.id);
      assert.equal(plan.automaticPolicies, 1);
      removeProfile(
        c.store,
        c.tenant,
        c.recipe.id,
        { revision: plan.revision, confirmName: plan.name },
        'operator',
      );
    }
    if (change === 'missing') c.store.remove('recipe', c.recipe.id);
    if (change === 'combined')
      c.r.savePolicy(
        c.tenant,
        c.recipe.id,
        {
          revision: 0,
          enabled: true,
          intuneApps: true,
          localArtifacts: false,
          keepVersions: 1,
          minAgeDays: 0,
        },
        'operator',
      );
    if (change === 'override') {
      const p = c.r.intunePolicy(c.tenant, c.recipe.id);
      c.r.saveIntunePolicy(
        c.tenant,
        c.recipe.id,
        {
          enabled: true,
          keepVersions: 1,
          minAgeDays: 0,
          revision: p.revision,
          policyKey: intunePolicyKey(p),
        },
        'operator',
      );
    }
    const tenant =
      change === 'directory'
        ? c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() })
        : c.tenant;
    c.r.customerIntune.sync(tenant);
    const after = c.r.intuneAutomatic.record(tenant, c.recipe.id);
    assert.equal(after.enabled, false, change);
    assert.ok(after.generation > before.generation, change);
    c.advance();
    await c.r.schedule();
    c.advance();
    await c.r.schedule();
    assert.equal(c.store.all('lifecycleJob').length, 0, change);
    assert.ok(
      !c.store.events(tenant.id).some((e) => e.action === 'retention.automation.blocked'),
      change,
    );
    if (change === 'override')
      assert.equal(
        retentionStatus(c.store, tenant, c.recipe, { intune: true }).status,
        'automation-off',
      );
  }
});

test('deliberate customer disable is quiet and both status views reject mismatched schedules', async (t) => {
  const c = fixture(t);
  await enable(c);
  const record = c.r.intuneAutomatic.record(c.tenant, c.recipe.id);
  for (const change of [
    { policyKey: 'wrong' },
    { customerGeneration: record.customerGeneration + 1 },
    { directoryId: 'wrong' },
    { policyRevision: record.policyRevision + 1 },
    { enabled: false },
  ]) {
    c.store.put('intuneRetentionAutomation', { ...record, ...change });
    assert.equal(c.r.intuneAutomatic.status(c.tenant, c.recipe.id).enabled, false);
    assert.equal(retentionStatus(c.store, c.tenant, c.recipe, { intune: true }).enabled, false);
  }
  c.r.customerIntune.sync(c.tenant);
  c.r.customerIntune.disable(c.tenant, 'operator');
  const status = retentionStatus(c.store, c.tenant, c.recipe, { intune: true });
  assert.equal(status.status, 'off');
  assert.equal(status.attention, false);
  assert.equal(c.r.intuneAutomatic.status(c.tenant, c.recipe.id).enabled, false);
});

test('automatic previews skip locally ineligible apps and scheduled apps share one fresh scan per batch', async (t) => {
  for (const reason of ['retained', 'young', 'protected', 'shared']) {
    const c = fixture(t);
    if (reason === 'protected')
      c.r.savePolicy(
        c.tenant,
        c.recipe.id,
        {
          revision: 0,
          enabled: true,
          localArtifacts: false,
          intuneApps: false,
          protectedVersions: ['1.0'],
        },
        'operator',
      );
    if (reason === 'shared')
      c.store.put('deploymentLink', {
        tenantId: c.tenant.id,
        recipeId: 'other',
        appId: c.pubs[0].appId,
      });
    if (reason === 'young')
      c.store.put('publication', { ...c.pubs[0], createdAt: new Date(c.r.now()).toISOString() });
    let calls = 0;
    const request = c.graph.request.bind(c.graph);
    c.graph.request = (...args) => {
      calls++;
      return request(...args);
    };
    const plan = await c.r.customerIntune.preview(
      c.tenant,
      proposal(c, {
        keepVersions: reason === 'retained' ? 2 : 1,
        minAgeDays: reason === 'young' ? 3650 : 0,
      }),
    );
    assert.equal(calls, 0, reason);
    assert.ok(plan.applications[0].entries.every((e) => !e.eligible));
    await enable(c, {
      keepVersions: reason === 'retained' ? 2 : 1,
      minAgeDays: reason === 'young' ? 3650 : 0,
    });
    c.advance();
    await c.r.intuneAutomatic.tick();
    assert.equal(calls, 0, 'scheduled ' + reason);
    assert.equal(c.store.all('lifecycleJob').length, 0);
  }
  const c = fixture(t);
  c.seed();
  await enable(c);
  let scans = 0;
  const list = c.graph.list.bind(c.graph);
  c.graph.list = (...args) => {
    if (args[1].endsWith('?$select=id')) scans++;
    return list(...args);
  };
  c.advance();
  await c.r.schedule();
  assert.equal(c.store.all('lifecycleJob').length, 2);
  assert.equal(scans, 1);
  for (const job of c.store.all('lifecycleJob')) c.r.cancel(c.tenant, job.id, 'operator');
  c.advance();
  await c.r.schedule();
  assert.equal(scans, 2, 'a later scheduling batch must refresh remote state');
});

test('scheduler throttles full reconciliation but policy saves revoke immediately', async (t) => {
  const c = fixture(t);
  await enable(c);
  let scans = 0;
  const sync = c.r.customerIntune.sync.bind(c.r.customerIntune);
  c.r.customerIntune.sync = (...args) => {
    scans++;
    return sync(...args);
  };
  await c.r.schedule();
  await c.r.schedule();
  await c.r.schedule();
  assert.equal(scans, 1);
  c.r.customerIntune.disable(c.tenant, 'operator');
  assert.equal(scans, 2);
  c.advance();
  await c.r.schedule();
  assert.equal(scans, 3);
});

test('revoking a later app during a batch never overwrites its newer schedule generation', async (t) => {
  const c = fixture(t),
    second = c.seed();
  await enable(c);
  c.advance();
  const entered = deferred(),
    resume = deferred(),
    request = c.graph.request.bind(c.graph);
  c.graph.request = async (...args) => {
    if (args[1].endsWith('/' + c.pubs[0].appId)) {
      entered.resolve();
      await resume.promise;
    }
    return request(...args);
  };
  const pending = c.r.intuneAutomatic.tick();
  await entered.promise;
  c.r.intuneAutomatic.disable(c.tenant, second.recipe.id, 'operator');
  const revoked = c.r.intuneAutomatic.disable(c.tenant, second.recipe.id, 'operator');
  resume.resolve();
  await pending;
  const after = c.r.intuneAutomatic.record(c.tenant, second.recipe.id);
  assert.equal(after.enabled, false);
  assert.equal(after.generation, revoked.generation);
  assert.ok(c.store.all('lifecycleJob').every((j) => j.recipeId !== second.recipe.id));
});

test('a reviewed customer default schedules Intune-only retirement, preserves current versions and local files', async (t) => {
  const c = fixture(t),
    policy = proposal(c),
    plan = await c.r.customerIntune.preview(c.tenant, policy);
  assert.equal(c.store.all('customerIntuneRetention').length, 0);
  assert.equal(c.graph.writes.length, 0);
  assert.deepEqual(
    plan.applications[0].entries.filter((e) => e.eligible).map((e) => e.appId),
    [c.pubs[0].appId],
  );
  await c.r.schedule();
  assert.equal(c.store.all('lifecycleJob').length, 0);
  await c.r.customerIntune.save(
    c.tenant,
    { policy, revision: plan.revision, confirm: true },
    'operator',
  );
  assert.equal(retentionStatus(c.store, c.tenant, c.recipe, { intune: true }).source, 'customer');
  assert.equal(retentionStatus(c.store, c.tenant, c.recipe, { intune: true }).enabled, true);
  await c.r.schedule();
  assert.equal(c.store.all('lifecycleJob').length, 0);
  c.advance();
  await c.r.schedule();
  const job = c.store.all('lifecycleJob')[0];
  assert.equal(job.intuneOnly, true);
  assert.equal(job.entries.length, 1);
  const restarted = new RetentionRecovery(c.store, c.graph, c.worker, c.storage, c.removal);
  await restarted.schedule();
  assert.equal(c.store.get('lifecycleJob', job.id).status, 'completed');
  assert.ok(c.store.get('publication', c.pubs[0].id).deletedAt);
  assert.equal(c.store.get('publication', c.pubs[1].id).deletedAt, undefined);
  assert.ok(c.builds.every((b) => existsSync(b.packagePath)));
  assert.ok(
    c.store.events(c.tenant.id).some((e) => e.action === 'intune.retention.customer.saved'),
  );
});

test('new applications inherit while other customers, disabled overrides and combined Intune policies stay independent', async (t) => {
  const c = fixture(t),
    disabled = c.seed(),
    combined = c.seed(),
    other = c.seed('b');
  c.r.saveIntunePolicy(
    c.tenant,
    disabled.recipe.id,
    { revision: 0, enabled: false, keepVersions: 5, minAgeDays: 30 },
    'operator',
  );
  c.r.savePolicy(
    c.tenant,
    combined.recipe.id,
    {
      revision: 0,
      enabled: true,
      intuneApps: true,
      localArtifacts: true,
      keepVersions: 4,
      minAgeDays: 30,
      protectedVersions: [],
    },
    'operator',
  );
  const plan = await enable(c);
  assert.equal(plan.applications.filter((a) => a.source === 'customer').length, 1);
  const added = c.seed();
  assert.equal(c.r.intunePolicy(c.tenant, added.recipe.id).source, 'customer');
  await c.r.schedule();
  assert.equal(c.r.intuneAutomatic.status(c.tenant, added.recipe.id).enabled, true);
  assert.equal(c.r.intuneAutomatic.record(c.tenant, disabled.recipe.id), null);
  assert.equal(c.r.intuneAutomatic.record(c.tenant, combined.recipe.id), null);
  assert.equal(c.r.intunePolicy(c.tenant, disabled.recipe.id).enabled, false);
  assert.equal(
    retentionStatus(c.store, c.tenant, combined.recipe, { intune: true }).source,
    'combined',
  );
  assert.equal(c.r.intuneAutomatic.status(other.tenant, other.recipe.id).enabled, false);
  await enable(c, { keepVersions: 2 });
  assert.equal(c.r.intunePolicy(c.tenant, added.recipe.id).keepVersions, 2);
  assert.equal(c.r.intunePolicy(c.tenant, disabled.recipe.id).keepVersions, 5);
});

test('reviewed inheritance replaces only Intune control and preserves local settings and protected versions', async (t) => {
  const c = fixture(t);
  await enable(c);
  const local = c.r.savePolicy(
    c.tenant,
    c.recipe.id,
    {
      revision: 0,
      enabled: true,
      localArtifacts: true,
      intuneApps: true,
      keepVersions: 3,
      minAgeDays: 10,
      protectedVersions: ['1.0'],
    },
    'operator',
  );
  const plan = await c.r.customerIntune.inheritPreview(c.tenant, c.recipe.id);
  assert.ok(
    plan.entries.find((e) => e.version === '1.0').reasons.includes('Explicitly protected version'),
  );
  await c.r.customerIntune.inherit(
    c.tenant,
    c.recipe.id,
    { revision: plan.revision, confirm: true },
    'operator',
  );
  assert.deepEqual(c.store.get('profileRetention', local.id), local);
  assert.equal(c.r.intunePolicy(c.tenant, c.recipe.id).source, 'customer');
  assert.equal(c.r.intuneAutomatic.status(c.tenant, c.recipe.id).enabled, true);
  const combined = await c.r.preview(c.tenant, c.recipe.id, { automatic: true });
  assert.ok(
    combined.entries
      .filter((e) => e.kind === 'intune')
      .every((e) => e.reasons.includes('Managed by the separate Intune retention policy')),
  );
  c.r.intuneAutomatic.disable(c.tenant, c.recipe.id, 'operator');
  await c.r.schedule();
  assert.equal(c.r.intunePolicy(c.tenant, c.recipe.id).source, 'intune');
  assert.equal(c.r.intuneAutomatic.status(c.tenant, c.recipe.id).enabled, false);
});

test('stale customer previews cannot authorize changed references, application scope or policy', async (t) => {
  for (const change of ['reference', 'new-app', 'override', 'disable']) {
    const c = fixture(t),
      policy = proposal(c),
      plan = await c.r.customerIntune.preview(c.tenant, policy);
    if (change === 'reference')
      c.graph.assignments.set(c.tenant.id + ':' + c.pubs[0].appId, [
        {
          intent: 'required',
          target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
        },
      ]);
    if (change === 'new-app') c.seed();
    if (change === 'override')
      c.r.saveIntunePolicy(
        c.tenant,
        c.recipe.id,
        { enabled: false, keepVersions: 2, minAgeDays: 7, revision: 0 },
        'operator',
      );
    if (change === 'disable') c.r.customerIntune.disable(c.tenant, 'operator');
    await assert.rejects(
      c.r.customerIntune.save(
        c.tenant,
        { policy, revision: plan.revision, confirm: true },
        'operator',
      ),
      /changed/i,
      change,
    );
    assert.equal(c.r.customerIntune.authorization(c.tenant).enabled, false);
    assert.equal(c.graph.writes.length, 0);
  }
});

test('revocation during customer review cannot be overwritten by an in-flight enable', async (t) => {
  const c = fixture(t),
    policy = proposal(c),
    plan = await c.r.customerIntune.preview(c.tenant, policy),
    entered = deferred(),
    resume = deferred(),
    request = c.graph.request.bind(c.graph);
  c.graph.request = async (...args) => {
    if (args[1].endsWith('/' + c.pubs[1].appId)) {
      entered.resolve();
      await resume.promise;
    }
    return request(...args);
  };
  const saving = c.r.customerIntune.save(
    c.tenant,
    { policy, revision: plan.revision, confirm: true },
    'operator',
  );
  await entered.promise;
  c.r.customerIntune.disable(c.tenant, 'operator');
  resume.resolve();
  await assert.rejects(saving, /changed during review/);
  assert.equal(c.r.customerIntune.authorization(c.tenant).enabled, false);
});

test('queued customer cleanup is revoked by policy edits, customer disable, application override and directory changes', async (t) => {
  for (const change of ['policy', 'disable', 'override', 'directory']) {
    const c = fixture(t);
    await enable(c);
    c.advance();
    await c.r.schedule();
    const job = c.store.all('lifecycleJob')[0];
    if (change === 'policy') await enable(c, { keepVersions: 2 });
    if (change === 'disable') c.r.customerIntune.disable(c.tenant, 'operator');
    if (change === 'override') c.r.intuneAutomatic.disable(c.tenant, c.recipe.id, 'operator');
    if (change === 'directory') c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() });
    await assert.rejects(c.r.run(c.tenant, job.id), /policy|authorization|directory/i, change);
    assert.equal(c.graph.writes.length, 0);
  }
});

test('customer defaults keep each purpose and block assignments, unknown references and unfinished replacements', async (t) => {
  for (const protection of ['purpose', 'assignments', 'unknown', 'configuration']) {
    const c = fixture(t);
    if (protection === 'purpose') c.store.put('publication', { ...c.pubs[1], updatesOnly: true });
    if (protection === 'assignments')
      c.graph.assignments.set(c.tenant.id + ':' + c.pubs[0].appId, [
        {
          intent: 'required',
          target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
        },
      ]);
    if (protection === 'unknown') c.graph.referenceError = Error('Permission missing');
    if (protection === 'configuration')
      c.store.put('publication', { ...c.pubs[1], configurationStatus: 'pending' });
    const plan = await enable(c);
    assert.ok(
      plan.applications[0].entries.every((e) => !e.eligible),
      protection,
    );
    c.advance();
    await c.r.schedule();
    assert.equal(c.store.all('lifecycleJob').length, 0, protection);
    assert.equal(c.graph.writes.length, 0);
  }
});

test('customer revocation during replacement verification stops the running deletion before any Graph write', async (t) => {
  const c = fixture(t);
  await enable(c);
  c.advance();
  await c.r.schedule();
  const job = c.store.all('lifecycleJob')[0];
  const entered = deferred(),
    resume = deferred(),
    request = c.graph.request.bind(c.graph);
  c.graph.request = async (...args) => {
    if (c.r.running && args[1].endsWith('/' + c.pubs[1].appId)) {
      entered.resolve();
      await resume.promise;
    }
    return request(...args);
  };
  const running = c.r.run(c.tenant, job.id);
  await entered.promise;
  c.r.customerIntune.disable(c.tenant, 'operator');
  resume.resolve();
  await assert.rejects(running, /authorization changed/);
  assert.equal(c.store.get('lifecycleJob', job.id).status, 'cancelled');
  assert.equal(c.graph.writes.length, 0);
});

test('an old queued job cannot regain authority after a customer default is disabled and enabled again', async (t) => {
  const c = fixture(t);
  await enable(c);
  c.advance();
  await c.r.schedule();
  const job = c.store.all('lifecycleJob')[0];
  c.r.customerIntune.disable(c.tenant, 'operator');
  await enable(c);
  await assert.rejects(c.r.run(c.tenant, job.id), /policy|authorization/);
  assert.equal(c.graph.writes.length, 0);
});

test('customer retention HTTP routes enforce sign-in, CSRF, role, directory and customer scope; revocation works during cleanup', async (t) => {
  const c = await profileFixture();
  t.after(() => c.close());
  const tenant = c.store.put('tenant', {
      id: 'customer',
      name: 'Test customer',
      directoryId: randomUUID(),
    }),
    base = '/tenants/customer/intune-retention';
  const input = {
    enabled: true,
    keepVersions: 2,
    minAgeDays: 7,
    intervalHours: 24,
    maxDeletionsPerRun: 20,
    revision: 0,
    expectedDirectoryId: tenant.directoryId,
  };
  assert.equal((await fetch(c.base + '/api' + base)).status, 401);
  const login = await fetch(c.base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Isolated profiles fixture 2026' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal(
    (
      await fetch(c.base + '/api' + base + '/preview', {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
    ).status,
    403,
  );
  const admin = c.store.get('user', 'admin');
  c.store.put('user', { ...admin, role: 'viewer' });
  assert.equal((await c.api(base + '/preview', 'POST', input)).status, 403);
  c.store.put('user', { ...admin, role: 'operator', tenantIds: ['local'] });
  assert.equal((await c.api(base)).status, 404);
  c.store.put('user', admin);
  assert.equal(
    (await c.api(base + '/preview', 'POST', { ...input, expectedDirectoryId: 'wrong' })).status,
    409,
  );
  const preview = await c.api(base + '/preview', 'POST', input);
  assert.equal(preview.status, 200);
  const { expectedDirectoryId, ...policy } = input,
    body = { policy, revision: preview.data.revision, confirm: true, expectedDirectoryId };
  assert.equal((await c.api(base, 'PUT', { ...body, confirm: false })).status, 400);
  assert.equal((await c.api(base, 'PUT', body)).status, 200);
  c.storage.locked = true;
  assert.equal((await c.api(base, 'PUT', body)).status, 409);
  assert.equal(
    (await c.api(base + '/automation', 'DELETE', { expectedDirectoryId: 'wrong' })).status,
    409,
  );
  const disabled = await c.api(base + '/automation', 'DELETE', { expectedDirectoryId });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.automation.enabled, false);
  c.storage.locked = false;
});

test('Intune DELETE retries recheck revocation and directory after a 429 response', async (t) => {
  for (const change of ['revoke', 'directory']) {
    const c = fixture(t);
    await enable(c);
    c.advance();
    await c.r.intuneAutomatic.tick();
    const job = c.store.all('lifecycleJob')[0];
    assert.ok(job);
    const transport = new Graph('', '');
    transport.accessToken = async () => 'fixture-token';
    const request = c.graph.request.bind(c.graph);
    c.graph.request = (tenant, path, method = 'GET', body, options) =>
      method === 'DELETE'
        ? transport.request(tenant, path, method, body, options)
        : request(tenant, path, method, body, options);
    let attempts = 0;
    const mock = t.mock.method(globalThis, 'fetch', async () => {
      attempts++;
      if (change === 'directory') c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() });
      else c.r.customerIntune.disable(c.tenant, 'operator');
      return Response.json({}, { status: 429, headers: { 'retry-after': '0.001' } });
    });
    await assert.rejects(c.r.run(c.tenant, job.id), /authorization|directory|running/i);
    assert.equal(attempts, 1);
    assert.equal(c.store.get('lifecycleJob', job.id).status, 'cancelled');
    assert.ok(c.graph.appsByTenant.has(c.tenant.id + ':' + c.pubs[0].appId));
    mock.mock.restore();
  }
});
