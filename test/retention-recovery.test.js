import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import { Graph } from '../server/graph.js';
import assert from 'node:assert/strict';
import { existsSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Storage } from '../server/storage.js';
import { Removal } from '../server/removal.js';
import { RetentionRecovery, protectionReasons } from '../server/retention-recovery.js';
import { RetentionRecoveryGraph, seedRetentionRecovery } from './retention-recovery-fixture.js';
import { tempDir } from './temp.js';
function setup({ now = Date.now } = {}) {
  const dataDir = tempDir('factory-recovery-'),
    store = new Store(join(dataDir, 'db.sqlite'), { now }),
    graph = new RetentionRecoveryGraph(),
    worker = { busy: false, deployment: { locks: new Set() } },
    storage = new Storage(store, worker, dataDir, {
      disk: () => ({ bavail: 500 * 1024 ** 3, bsize: 1 }),
    }),
    removal = new Removal(store, graph, worker, storage),
    retentionRecovery = new RetentionRecovery(store, graph, worker, storage, removal),
    ctx = { dataDir, store, graph, worker, storage, removal, retentionRecovery };
  return {
    ...ctx,
    ...seedRetentionRecovery(ctx),
    close() {
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
function enable(c, extra = {}) {
  const r = c.retentionRecovery,
    policy = r.policy(c.tenant, c.recipe.id);
  return r.savePolicy(
    c.tenant,
    c.recipe.id,
    {
      enabled: true,
      keepVersions: 1,
      minAgeDays: 30,
      localArtifacts: true,
      intuneApps: true,
      protectedVersions: [],
      revision: policy.revision,
      ...extra,
    },
    'operator',
  );
}

test('non-JSON 404 on app deletion leaves an uncertain outcome and no deletion bookkeeping', async (t) => {
  const c = setup({ now: () => Date.parse('2026-11-11T12:00:00Z') });
  t.after(() => c.close());
  const publication = c.pubs[0];
  const preview = await c.removal.preview(c.tenant, publication.appId);
  const transport = new Graph('', '');
  transport.accessToken = async () => 'fixture-token';
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('<html>Not found</html>', { status: 404 }),
  );
  const request = c.graph.request.bind(c.graph);
  c.graph.request = (tenant, path, method = 'GET', ...args) =>
    method === 'DELETE'
      ? transport.request(tenant, path, method, ...args)
      : request(tenant, path, method, ...args);
  await assert.rejects(
    c.removal.remove(
      c.tenant,
      publication.appId,
      {
        revision: preview.revision,
        confirmAppId: publication.appId,
        disableAutoPublish: true,
        removeAssignments: true,
      },
      'operator',
    ),
    { code: 'GRAPH_NON_JSON' },
  );
  assert.equal(
    c.store.get('appRemoval', c.tenant.id + ':' + publication.appId).status,
    'uncertain',
  );
  assert.equal(c.store.get('publication', publication.id).deletedAt, undefined);
  assert.ok(!c.store.events(c.tenant.id).some((event) => event.action === 'intune.app.deleted'));
});

test('a retention review scans each Graph reference once, while later reviews read fresh protections', async () => {
  const c = setup();
  try {
    enable(c);
    for (let i = 0; i < 20; i++) c.graph.add(c.tenant.id);
    const calls = new Map(),
      request = c.graph.request.bind(c.graph);
    c.graph.request = async (tenant, path, ...args) => {
      calls.set(path, (calls.get(path) || 0) + 1);
      return request(tenant, path, ...args);
    };
    const first = await c.retentionRecovery.preview(c.tenant, c.recipe.id);
    assert.equal(first.entries.filter((e) => e.eligible).length, 2);
    assert.ok([...calls.keys()].some((path) => path.endsWith('?$select=id')));
    assert.ok([...calls.keys()].some((path) => path.endsWith('/deviceEnrollmentConfigurations')));
    assert.ok(
      [...calls.values()].every((count) => count === 1),
      JSON.stringify([...calls]),
    );
    c.graph.esp = [
      {
        id: randomUUID(),
        '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
        selectedMobileAppIds: [c.pubs[0].appId],
      },
    ];
    calls.clear();
    const second = await c.retentionRecovery.preview(c.tenant, c.recipe.id);
    assert.notEqual(second.revision, first.revision);
    assert.ok(
      second.entries
        .filter((e) => e.version === '1.0')
        .every((e) => e.reasons.includes('Enrollment Status Page reference') && !e.eligible),
    );
    assert.ok([...calls.values()].every((count) => count === 1));
    assert.equal(c.graph.writes.length, 0);
  } finally {
    c.close();
  }
});

test('failed assignment retirement protects cleanup candidates until recovery completes', async () => {
  const c = setup();
  try {
    enable(c);
    const job = c.store.put('job', {
      tenantId: c.tenant.id,
      kind: 'retire',
      status: 'failed',
      payload: {
        recipeId: c.recipe.id,
        publicationId: c.pubs[0].id,
        successorPublicationId: c.pubs[1].id,
      },
    });
    const preview = await c.retentionRecovery.preview(c.tenant, c.recipe.id);
    for (const entry of preview.entries.filter((e) => e.version === '1.0')) {
      assert.equal(entry.eligible, false);
      assert.match(entry.reasons.join(), /Unresolved assignment/);
    }
    assert.ok(existsSync(c.builds[0].packagePath));
    assert.equal(c.graph.writes.length, 0);
    c.store.put('job', { ...job, status: 'recovered' });
    assert.equal(
      (await c.retentionRecovery.preview(c.tenant, c.recipe.id)).entries.filter((e) => e.eligible)
        .length,
      2,
    );
  } finally {
    c.close();
  }
});

test('queued retirement blocks assignment recovery approval', async () => {
  const c = setup();
  try {
    c.store.put('job', {
      tenantId: c.tenant.id,
      kind: 'retire',
      status: 'queued',
      payload: {
        recipeId: c.recipe.id,
        publicationId: c.pubs[0].id,
        successorPublicationId: c.pubs[1].id,
      },
    });
    const request = { recipeId: c.recipe.id, mode: 'pause' },
      plan = await c.retentionRecovery.recoveryPreview(c.tenant, request);
    assert.ok(plan.reasons.some((r) => /jobs must/.test(r)));
    await assert.rejects(
      c.retentionRecovery.approveRecovery(
        c.tenant,
        { ...request, revision: plan.revision, confirm: true },
        'operator',
      ),
      /jobs must/,
    );
    assert.equal(c.graph.writes.length, 0);
  } finally {
    c.close();
  }
});
test('VM comparison artifacts remain protected through cleanup and failed terminal runs release holds', async () => {
  const c = setup();
  try {
    const build = c.builds[0],
      validation = c.store.put('validationRun', {
        tenantId: c.tenant.id,
        buildId: build.id,
        status: 'failed',
      });
    assert.ok(!(await c.storage.previewBuild(build)).reasons.some((s) => /Validation run/.test(s)));
    const run = c.store.put('vmValidationRun', {
      tenantId: c.tenant.id,
      buildId: 'other',
      previousBuildId: build.id,
      newerBuildId: c.builds[1].id,
      status: 'cleanup-blocked',
    });
    for (const b of c.builds)
      assert.ok(
        (await c.storage.previewBuild(b)).reasons.includes(
          'Disposable VM validation needs this package',
        ),
      );
    c.store.put('vmValidationRun', { ...run, status: 'failed' });
    for (const b of c.builds)
      assert.ok(!(await c.storage.previewBuild(b)).reasons.some((s) => /VM validation/.test(s)));
    assert.equal(c.store.get('validationRun', validation.id).status, 'failed');
  } finally {
    c.close();
  }
});
test('orphaned and rebound lifecycle jobs are paused without starving another customer', async () => {
  const c = setup();
  try {
    const orphan = c.store.put('lifecycleJob', {
      tenantId: 'deleted-customer',
      directoryId: 'old',
      status: 'approved',
    });
    const rebound = c.store.put('lifecycleJob', {
      tenantId: c.tenant.id,
      directoryId: 'old-directory',
      status: 'running',
    });
    const valid = c.store.put('lifecycleJob', {
      tenantId: c.tenant.id,
      directoryId: c.tenant.directoryId || '',
      status: 'approved',
    });
    const ran = [];
    c.retentionRecovery.run = async (_tenant, id) => {
      ran.push(id);
      c.store.put('lifecycleJob', { ...valid, status: 'completed' });
    };
    let automaticTicks = 0;
    c.retentionRecovery.automatic.tick = async () => automaticTicks++;
    await c.retentionRecovery.schedule();
    assert.equal(c.store.get('lifecycleJob', orphan.id).status, 'paused');
    assert.equal(c.store.get('lifecycleJob', rebound.id).status, 'paused');
    assert.deepEqual(ran, [valid.id]);
    await c.retentionRecovery.schedule();
    assert.equal(automaticTicks, 2);
    assert.equal(c.graph.writes.length, 0);
  } finally {
    c.close();
  }
});
const assignment = (id = 'baseline') => ({
  id,
  '@odata.type': '#microsoft.graph.mobileAppAssignment',
  intent: 'required',
  target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
  settings: {
    '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
    notifications: 'showAll',
  },
});
test('retention defaults manual; policy chooses old versions and keeps shared physical artifacts', async () => {
  const c = setup();
  try {
    const r = c.retentionRecovery;
    assert.equal(
      (await r.preview(c.tenant, c.recipe.id)).entries.filter((e) => e.eligible).length,
      0,
    );
    enable(c);
    const shared = c.store.put('build', { ...c.builds[0], id: randomUUID(), tenantId: 'another' }),
      p = await r.preview(c.tenant, c.recipe.id);
    assert.equal(p.entries.filter((e) => e.eligible).length, 2);
    assert.equal(p.entries.find((e) => e.kind === 'local' && e.id === c.builds[0].id).shared, true);
    const job = await r.approveCleanup(
      c.tenant,
      { recipeId: c.recipe.id, revision: p.revision, confirm: true },
      'operator',
    );
    await r.run(c.tenant, job.id);
    assert.equal(c.store.get('lifecycleJob', job.id).status, 'completed');
    assert.ok(existsSync(shared.packagePath));
    assert.ok(c.store.get('build', c.builds[0].id).artifactsDeletedAt);
    assert.ok(c.store.get('publication', c.pubs[0].id).deletedAt);
    assert.ok(c.store.events(c.tenant.id).some((e) => e.action === 'lifecycle.completed'));
  } finally {
    c.close();
  }
});
test('protected versions, unresolved transitions, validation runs and unrelated profiles', async () => {
  const c = setup();
  try {
    enable(c, { protectedVersions: ['1.0'] });
    assert.ok(
      (await c.retentionRecovery.preview(c.tenant, c.recipe.id)).entries
        .filter((e) => e.version === '1.0')
        .every((e) => e.reasons.includes('Explicitly protected version')),
    );
    const t = c.store.put('versionTransition', {
      tenantId: c.tenant.id,
      recipeId: c.recipe.id,
      sourceAppId: c.pubs[0].appId,
      status: 'failed',
    });
    assert.match((await c.storage.previewBuild(c.builds[0])).reasons.join(), /transition/);
    c.store.remove('versionTransition', t.id);
    const v = c.store.put('validationRun', {
      tenantId: c.tenant.id,
      buildId: c.builds[0].id,
      status: 'awaiting-results',
    });
    assert.match((await c.storage.previewBuild(c.builds[0])).reasons.join(), /Validation/);
    c.store.remove('validationRun', v.id);
    c.store.put('lifecycleJob', {
      tenantId: c.tenant.id,
      recipeId: c.recipe.id,
      kind: 'cleanup',
      status: 'approved',
      entries: [{ appId: c.pubs[0].appId }],
    });
    assert.doesNotThrow(() =>
      c.retentionRecovery.assertAvailable(c.tenant.id, undefined, 'unrelated-profile'),
    );
    assert.deepEqual(
      protectionReasons(c.store, c.tenant.id, { recipeId: 'unrelated-profile' }),
      [],
    );
  } finally {
    c.close();
  }
});
test('incoming relationships, ESP references and unreadable ESP block all deletion candidates', async () => {
  const c = setup();
  try {
    enable(c);
    const incoming = c.graph.add(c.tenant.id);
    c.graph.relations.set(c.tenant.id + ':' + incoming.id, [
      { sourceId: incoming.id, targetId: c.pubs[0].appId },
    ]);
    let p = await c.retentionRecovery.preview(c.tenant, c.recipe.id);
    assert.ok(p.entries.filter((e) => e.version === '1.0').every((e) => !e.eligible));
    c.graph.relations.clear();
    c.graph.esp = [
      {
        id: randomUUID(),
        '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
        selectedMobileAppIds: [c.pubs[0].appId],
      },
    ];
    p = await c.retentionRecovery.preview(c.tenant, c.recipe.id);
    assert.match(p.entries[0].reasons.join(), /Enrollment/);
    c.graph.esp = [];
    c.graph.referenceError = Object.assign(Error('Forbidden'), { status: 403 });
    p = await c.retentionRecovery.preview(c.tenant, c.recipe.id);
    assert.match(p.entries[0].reasons.join(), /unknown/);
    assert.equal(c.graph.writes.length, 0);
  } finally {
    c.close();
  }
});
test('approved cleanup rechecks new assignments and pauses without deleting content', async () => {
  const c = setup();
  try {
    enable(c);
    const r = c.retentionRecovery,
      p = await r.preview(c.tenant, c.recipe.id),
      j = await r.approveCleanup(
        c.tenant,
        { recipeId: c.recipe.id, revision: p.revision, confirm: true },
        'operator',
      );
    c.graph.assignments.set(c.tenant.id + ':' + c.pubs[0].appId, [assignment()]);
    await assert.rejects(() => r.run(c.tenant, j.id), /assignments/);
    assert.equal(c.store.get('lifecycleJob', j.id).status, 'paused');
    assert.ok(existsSync(c.builds[0].packagePath));
    assert.equal(c.graph.writes.length, 0);
  } finally {
    c.close();
  }
});
test('failed Intune deletion retains progress and resume reconciles approved work', async () => {
  const c = setup();
  try {
    enable(c);
    const r = c.retentionRecovery,
      p = await r.preview(c.tenant, c.recipe.id),
      j = await r.approveCleanup(
        c.tenant,
        { recipeId: c.recipe.id, revision: p.revision, confirm: true },
        'operator',
      );
    c.graph.deleteError = Error('Temporary deletion error');
    await assert.rejects(() => r.run(c.tenant, j.id), /Temporary/);
    assert.equal(c.store.get('lifecycleJob', j.id).entries[0].status, 'completed');
    c.graph.deleteError = null;
    await r.run(c.tenant, j.id);
    assert.equal(c.store.get('lifecycleJob', j.id).status, 'completed');
    assert.equal(c.graph.writes.filter((w) => w.method === 'DELETE').length, 1);
  } finally {
    c.close();
  }
});
test('missing local package content is reconciled without touching unrelated paths', async () => {
  const c = setup();
  try {
    enable(c, { intuneApps: false });
    rmSync(c.builds[0].packagePath);
    const r = c.retentionRecovery,
      p = await r.preview(c.tenant, c.recipe.id),
      j = await r.approveCleanup(
        c.tenant,
        { recipeId: c.recipe.id, revision: p.revision, confirm: true },
        'operator',
      );
    await r.run(c.tenant, j.id);
    assert.ok(c.store.get('build', c.builds[0].id).artifactsDeletedAt);
    c.store.put('build', { ...c.builds[1], packagePath: join(tmpdir(), 'outside.intunewin') });
    const after = await r.preview(c.tenant, c.recipe.id);
    assert.match(after.entries.find((e) => e.kind === 'local').reasons.join(), /outside/);
  } finally {
    c.close();
  }
});
test('assignment restore survives uncertain accepted response without duplicate writes', async () => {
  const c = setup();
  try {
    const r = c.retentionRecovery,
      app = c.pubs[1].appId;
    c.graph.assignments.set(c.tenant.id + ':' + app, [assignment()]);
    const s = await r.snapshot(c.tenant, c.recipe.id, app, 'operator');
    c.graph.assignments.set(c.tenant.id + ':' + app, []);
    const request = {
        recipeId: c.recipe.id,
        mode: 'restore',
        snapshotId: s.id,
        pauseFutureRings: true,
      },
      p = await r.recoveryPreview(c.tenant, request),
      j = await r.approveRecovery(
        c.tenant,
        { ...request, revision: p.revision, confirm: true },
        'operator',
      );
    c.graph.restoreUncertain = true;
    await assert.rejects(() => r.run(c.tenant, j.id), /Connection lost/);
    await r.run(c.tenant, j.id);
    assert.equal(c.store.get('lifecycleJob', j.id).status, 'completed');
    assert.equal(c.graph.writes.length, 1);
    assert.equal(
      c.graph.assignments.get(c.tenant.id + ':' + app)[0].settings.notifications,
      'showAll',
    );
  } finally {
    c.close();
  }
});

test('assignment restore confirms legacy snapshot despite Graph null drift and keeps its write bytes', async (t) => {
  const now = () => Date.parse('2026-10-08T12:00:00Z');
  t.mock.method(Date, 'now', now);
  const c = setup({ now });
  t.after(() => c.close());
  const r = c.retentionRecovery,
    app = c.pubs[1].appId,
    key = c.tenant.id + ':' + app;
  c.graph.assignments.set(key, [assignment()]);
  const snapshot = await r.snapshot(c.tenant, c.recipe.id, app, 'operator'),
    writeBytes = JSON.stringify({ mobileAppAssignments: snapshot.assignments });
  c.graph.assignments.set(key, []);
  const input = {
      recipeId: c.recipe.id,
      mode: 'restore',
      snapshotId: snapshot.id,
      pauseFutureRings: true,
    },
    preview = await r.recoveryPreview(c.tenant, input),
    job = await r.approveRecovery(
      c.tenant,
      { ...input, revision: preview.revision, confirm: true },
      'operator',
    );
  const request = c.graph.request.bind(c.graph);
  c.graph.request = async (tenant, path, method = 'GET', body, ...rest) => {
    const result = await request(tenant, path, method, body, ...rest);
    if (method === 'POST' && path.endsWith('/assign')) {
      assert.equal(JSON.stringify(body), writeBytes);
      c.graph.assignments.get(key)[0].settings.inUseSettings = null;
    }
    return result;
  };
  await r.run(c.tenant, job.id);
  assert.equal(c.store.get('lifecycleJob', job.id).status, 'completed');
  assert.equal(c.graph.writes.length, 1);
  // An old accepted-write checkpoint also reconciles without replaying the POST.
  c.store.put('lifecycleJob', {
    ...c.store.get('lifecycleJob', job.id),
    status: 'approved',
    step: 'execute',
  });
  await r.run(c.tenant, job.id);
  assert.equal(c.store.get('lifecycleJob', job.id).status, 'completed');
  assert.equal(c.graph.writes.length, 1);
});
test('restore rejects external assignment drift, tenant changes, locks and foreign snapshots', async () => {
  const c = setup();
  try {
    const r = c.retentionRecovery,
      app = c.pubs[1].appId,
      s = await r.snapshot(c.tenant, c.recipe.id, app, 'operator');
    c.graph.assignments.set(c.tenant.id + ':' + app, [assignment()]);
    const request = { recipeId: c.recipe.id, mode: 'restore', snapshotId: s.id },
      p = await r.recoveryPreview(c.tenant, request),
      j = await r.approveRecovery(
        c.tenant,
        { ...request, revision: p.revision, confirm: true },
        'operator',
      );
    c.worker.deployment.locks.add(c.tenant.id + ':' + app);
    await assert.rejects(() => r.run(c.tenant, j.id), /updated/);
    c.worker.deployment.locks.clear();
    c.graph.assignments.set(c.tenant.id + ':' + app, [{ ...assignment(), intent: 'available' }]);
    await assert.rejects(() => r.run(c.tenant, j.id), /changed outside/);
    await assert.rejects(
      () => r.run({ ...c.tenant, directoryId: randomUUID() }, j.id),
      /directory changed/,
    );
    await assert.rejects(
      () => r.recoveryPreview({ ...c.tenant, id: 'other' }, request),
      (e) => e.status === 404,
    );
    assert.equal(c.graph.writes.length, 0);
  } finally {
    c.close();
  }
});
test('pause recovery persists through restart and stops rings, transitions and publishing', async () => {
  const c = setup();
  try {
    const r = c.retentionRecovery,
      roll = c.store.put('rollout', {
        tenantId: c.tenant.id,
        recipeId: c.recipe.id,
        status: 'active',
      }),
      transition = c.store.put('versionTransition', {
        tenantId: c.tenant.id,
        recipeId: c.recipe.id,
        status: 'active',
      }),
      sub = c.store.put('subscription', {
        tenantId: c.tenant.id,
        recipeId: c.recipe.id,
        autoPublish: true,
      }),
      request = { recipeId: c.recipe.id, mode: 'pause' },
      p = await r.recoveryPreview(c.tenant, request),
      j = await r.approveRecovery(
        c.tenant,
        { ...request, revision: p.revision, confirm: true },
        'operator',
      );
    const restarted = new RetentionRecovery(c.store, c.graph, c.worker, c.storage, c.removal);
    await restarted.schedule();
    assert.equal(c.store.get('lifecycleJob', j.id).status, 'completed');
    assert.equal(c.store.get('rollout', roll.id).status, 'paused');
    assert.equal(c.store.get('versionTransition', transition.id).status, 'paused');
    const saved = c.store.get('subscription', sub.id);
    assert.equal(saved.paused, true);
    assert.equal(saved.autoPublish, true);
  } finally {
    c.close();
  }
});
test('repair needs current endpoint evidence; downgrade cannot use newer-version detection', async () => {
  const c = setup();
  try {
    const r = c.retentionRecovery,
      p = await r.recoveryPreview(c.tenant, { recipeId: c.recipe.id, mode: 'downgrade' });
    assert.ok(p.reasons.length);
    const e = c.store.put('validationEvidence', {
        tenantId: c.tenant.id,
        buildId: c.builds[0].id,
        scenario: 'repair',
        level: 'endpoint',
        result: 'passed',
        testedAt: '2026-01-01T00:00:00Z',
      }),
      config = {
        enabled: true,
        mode: 'repair',
        buildId: c.builds[0].id,
        evidenceId: e.id,
        procedure:
          'Run the tested vendor repair command, then independently verify exact file version.',
        dataEffects: 'User settings are retained according to the tested vendor procedure.',
        uninstallReinstall: false,
        exactVersionVerification: true,
        expectedVersion: '1.0',
      };
    assert.throws(
      () => r.saveCapability(c.tenant, c.recipe.id, config, 'operator'),
      /current passing/,
    );
    c.worker.readiness = {
      status: () => ({
        invalidation: [],
        evidence: c.store
          .all('validationEvidence', c.tenant.id)
          .map((e) => ({ ...e, stale: false })),
      }),
    };
    r.saveCapability(c.tenant, c.recipe.id, config, 'operator');
    assert.throws(
      () => r.saveCapability(c.tenant, c.recipe.id, { ...config, mode: 'downgrade' }, 'operator'),
      /Downgrade/,
    );
    const request = { recipeId: c.recipe.id, mode: 'repair' },
      preview = await r.recoveryPreview(c.tenant, request),
      j = await r.approveRecovery(
        c.tenant,
        { ...request, revision: preview.revision, confirm: true },
        'operator',
      );
    await r.run(c.tenant, j.id);
    assert.equal(c.store.get('lifecycleJob', j.id).status, 'awaiting-endpoint-evidence');
    assert.throws(
      () =>
        r.completeRepair(
          c.tenant,
          j.id,
          { evidenceId: e.id, endpoint: 'test endpoint', observedVersion: '2.0', confirm: true },
          'operator',
        ),
      /new passing/,
    );
    const fresh = c.store.put('validationEvidence', {
      ...e,
      id: randomUUID(),
      testedAt: new Date(Date.now() + 1000).toISOString(),
    });
    assert.throws(
      () =>
        r.completeRepair(
          c.tenant,
          j.id,
          {
            evidenceId: fresh.id,
            endpoint: 'test endpoint',
            observedVersion: '2.0',
            confirm: true,
          },
          'operator',
        ),
      /does not equal/,
    );
    r.completeRepair(
      c.tenant,
      j.id,
      { evidenceId: fresh.id, endpoint: 'test endpoint', observedVersion: '1.0', confirm: true },
      'operator',
    );
    assert.equal(c.store.get('lifecycleJob', j.id).status, 'completed');
    assert.equal(c.graph.writes.length, 0);
  } finally {
    c.close();
  }
});
test('retention UI escapes names, identifiers, plans and errors', async () => {
  const ui =
    consoleFormatSource +
    readFileSync(new URL('../public/retention-recovery-ui.js', import.meta.url), 'utf8');
  for (const required of [
    'esc(p.name)',
    'failureMarkup(j.error)',
    'esc(plan.capability.procedure',
    'esc(JSON.stringify',
    'retentionDialogId(entry.id)',
    'title="${esc(value)}">${esc(value)}',
  ])
    assert.ok(ui.includes(required), required);
});
test('a new unpublished build cannot make the newest published Intune version eligible', async () => {
  const c = setup();
  try {
    enable(c);
    c.store.put('build', {
      ...c.builds[1],
      id: randomUUID(),
      release: { version: '3.0' },
      createdAt: '2022-01-01T00:00:00Z',
    });
    const p = await c.retentionRecovery.preview(c.tenant, c.recipe.id);
    assert.equal(p.entries.find((e) => e.kind === 'intune' && e.version === '2.0').eligible, false);
  } finally {
    c.close();
  }
});
test('changed published content and directory drift invalidate recovery approvals and hide historic raw data', async () => {
  const c = setup();
  try {
    const r = c.retentionRecovery,
      app = c.pubs[1].appId,
      s = await r.snapshot(c.tenant, c.recipe.id, app, 'operator'),
      request = { recipeId: c.recipe.id, mode: 'restore', snapshotId: s.id };
    c.graph.appsByTenant.get(c.tenant.id + ':' + app).committedContentVersion = '2';
    await assert.rejects(() => r.recoveryPreview(c.tenant, request), /content changed/);
    const pause = { recipeId: c.recipe.id, mode: 'pause' },
      p = await r.recoveryPreview(c.tenant, pause),
      j = await r.approveRecovery(
        c.tenant,
        { ...pause, revision: p.revision, confirm: true },
        'operator',
      );
    const changed = c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() });
    await assert.rejects(() => r.run(c.tenant, j.id), /directory changed/);
    const state = r.state(changed);
    assert.equal(state.snapshots.length, 0);
    assert.equal(state.jobs[0].status, 'different-directory');
    assert.equal(state.jobs[0].plan, undefined);
    assert.equal(c.graph.writes.length, 0);
  } finally {
    c.close();
  }
});
test('directory changes during the final restore read prevent remote writes', async () => {
  const c = setup();
  try {
    const r = c.retentionRecovery,
      app = c.pubs[1].appId,
      s = await r.snapshot(c.tenant, c.recipe.id, app, 'operator');
    c.graph.assignments.set(c.tenant.id + ':' + app, [assignment()]);
    const request = { recipeId: c.recipe.id, mode: 'restore', snapshotId: s.id },
      p = await r.recoveryPreview(c.tenant, request),
      j = await r.approveRecovery(
        c.tenant,
        { ...request, revision: p.revision, confirm: true },
        'operator',
      ),
      original = c.graph.list.bind(c.graph);
    c.graph.list = async (tenant, path) => {
      const rows = await original(tenant, path);
      if (path.endsWith('/assignments'))
        c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() });
      return rows;
    };
    await assert.rejects(() => r.run(c.tenant, j.id), /directory changed/);
    assert.equal(c.graph.writes.length, 0);
  } finally {
    c.close();
  }
});
test('cleanup approval is bound to exact artifact bytes and resolved package path', async () => {
  for (const change of ['bytes', 'path']) {
    const c = setup();
    try {
      enable(c, { intuneApps: false });
      const r = c.retentionRecovery,
        p = await r.preview(c.tenant, c.recipe.id),
        j = await r.approveCleanup(
          c.tenant,
          { recipeId: c.recipe.id, revision: p.revision, confirm: true },
          'operator',
        );
      let path = c.builds[0].packagePath;
      if (change === 'bytes') writeFileSync(path, 'changed installer content');
      else {
        const dir = join(c.dataDir, 'artifacts', randomUUID());
        mkdirSync(dir);
        path = join(dir, 'app.intunewin');
        writeFileSync(path, 'fixture package');
        c.store.put('build', { ...c.builds[0], packagePath: path });
      }
      await assert.rejects(() => r.run(c.tenant, j.id), /artifact content or path changed/);
      assert.ok(existsSync(path));
      assert.equal(c.graph.writes.length, 0);
    } finally {
      c.close();
    }
  }
});
test('cleanup approval rejects changed app content even when version remains eligible', async () => {
  const c = setup();
  try {
    enable(c, { localArtifacts: false });
    const r = c.retentionRecovery,
      p = await r.preview(c.tenant, c.recipe.id),
      j = await r.approveCleanup(
        c.tenant,
        { recipeId: c.recipe.id, revision: p.revision, confirm: true },
        'operator',
      );
    c.graph.appsByTenant.get(c.tenant.id + ':' + c.pubs[0].appId).committedContentVersion =
      'replacement';
    await assert.rejects(() => r.run(c.tenant, j.id), /Intune app or reference state changed/);
    assert.equal(c.graph.writes.length, 0);
  } finally {
    c.close();
  }
});
test('overlapping asynchronous cleanup and recovery approvals admit one plan only', async () => {
  for (const kind of ['cleanup', 'recovery']) {
    const c = setup();
    try {
      const r = c.retentionRecovery;
      let approve;
      if (kind === 'cleanup') {
        enable(c);
        const p = await r.preview(c.tenant, c.recipe.id);
        r.preview = async () => p;
        approve = () =>
          r.approveCleanup(
            c.tenant,
            { recipeId: c.recipe.id, revision: p.revision, confirm: true },
            'operator',
          );
      } else {
        const request = { recipeId: c.recipe.id, mode: 'pause' },
          p = await r.recoveryPreview(c.tenant, request);
        r.recoveryPreview = async () => p;
        approve = () =>
          r.approveRecovery(
            c.tenant,
            { ...request, revision: p.revision, confirm: true },
            'operator',
          );
      }
      const results = await Promise.allSettled([approve(), approve()]);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      assert.equal(c.store.all('lifecycleJob', c.tenant.id).length, 1);
    } finally {
      c.close();
    }
  }
});
test('recovery explicitly blocks queued publish and assignment work without silently cancelling it', async () => {
  const c = setup();
  try {
    const r = c.retentionRecovery,
      request = { recipeId: c.recipe.id, mode: 'pause' },
      queued = c.store.put('job', {
        tenantId: c.tenant.id,
        kind: 'publish',
        status: 'queued',
        payload: { recipeId: c.recipe.id, automatic: true },
      });
    let p = await r.recoveryPreview(c.tenant, request);
    assert.match(p.reasons.join(), /Queued or running/);
    await assert.rejects(
      () =>
        r.approveRecovery(
          c.tenant,
          { ...request, revision: p.revision, confirm: true },
          'operator',
        ),
      /Queued or running/,
    );
    assert.equal(c.store.get('job', queued.id).status, 'queued');
    c.store.put('job', { ...queued, status: 'succeeded' });
    p = await r.recoveryPreview(c.tenant, request);
    const j = await r.approveRecovery(
        c.tenant,
        { ...request, revision: p.revision, confirm: true },
        'operator',
      ),
      assign = c.store.put('job', {
        tenantId: c.tenant.id,
        kind: 'assign',
        status: 'queued',
        payload: { recipeId: c.recipe.id },
      });
    await assert.rejects(() => r.run(c.tenant, j.id), /Queued or running/);
    assert.equal(c.store.get('job', assign.id).status, 'queued');
    assert.equal(c.graph.writes.length, 0);
  } finally {
    c.close();
  }
});
test('one retention setting applies everywhere: applications inherit the storage default until they override it', async () => {
  const c = setup();
  try {
    const r = c.retentionRecovery;
    const off = r.policy(c.tenant, c.recipe.id);
    assert.deepEqual(
      [off.enabled, off.source, off.intuneApps],
      [false, 'default', false],
      'nothing is retained until a default is configured',
    );
    c.storage.save(
      {
        enabled: true,
        keepVersions: 2,
        maxAgeDays: 7,
        failedDays: 1,
        minFreeGiB: 16,
        maxArtifactGiB: 100,
      },
      'admin',
    );
    const inherited = r.policy(c.tenant, c.recipe.id);
    assert.deepEqual(
      [inherited.enabled, inherited.keepVersions, inherited.minAgeDays, inherited.source],
      [true, 2, 7, 'default'],
      'the application reports the default it follows',
    );
    assert.equal(
      inherited.intuneApps,
      false,
      'the default never deletes Intune apps until that is chosen',
    );
    assert.deepEqual(
      [r.state(c.tenant).defaults.keepVersions, r.state(c.tenant).policies[0].keepVersions],
      [2, 2],
    );
    const preview = await r.preview(c.tenant, c.recipe.id);
    assert.ok(
      preview.entries.some(
        (e) => e.kind === 'intune' && e.reasons.includes('Intune retention disabled'),
      ),
      'Intune apps stay until retention includes them',
    );
    assert.ok(
      !preview.entries.some((e) => e.reasons.includes('Manual retention: policy disabled')),
      'the default counts as a retention policy',
    );
    await assert.rejects(
      c.retentionRecovery.automatic.enable(
        c.tenant,
        c.recipe.id,
        { revision: preview.revision, confirm: true },
        'operator',
      ),
      /own retention policy/,
    );
    c.storage.save(
      {
        enabled: true,
        keepVersions: 2,
        maxAgeDays: 7,
        failedDays: 1,
        minFreeGiB: 16,
        maxArtifactGiB: 100,
        intuneApps: true,
      },
      'admin',
    );
    assert.equal(r.policy(c.tenant, c.recipe.id).intuneApps, true);
    const own = enable(c, { keepVersions: 5 });
    assert.deepEqual(
      [own.keepVersions, r.policy(c.tenant, c.recipe.id).source],
      [5, 'application'],
      'an application keeps its own policy',
    );
  } finally {
    c.close();
  }
});

test('cleanup validates only its current entry: two hashes per local tree and one reference scan per Intune entry', async () => {
  const c = setup();
  try {
    enable(c, { localArtifacts: false });
    for (let i = 0; i < 3; i++) {
      const app = c.graph.add(c.tenant.id);
      app.displayVersion = '0.' + i;
      c.store.put('publication', {
        tenantId: c.tenant.id,
        recipeId: c.recipe.id,
        appId: app.id,
        version: app.displayVersion,
        createdAt: '2019-01-01',
      });
    }
    const r = c.retentionRecovery,
      plan = await r.preview(c.tenant, c.recipe.id),
      job = await r.approveCleanup(
        c.tenant,
        { recipeId: c.recipe.id, revision: plan.revision, confirm: true },
        'operator',
      ),
      scans = new Map(),
      live = r.liveReferences.bind(r);
    r.liveReferences = async (t, id, ...args) => {
      scans.set(id, (scans.get(id) || 0) + 1);
      return live(t, id, ...args);
    };
    await r.run(c.tenant, job.id);
    assert.equal(scans.size, 4);
    assert.ok([...scans.values()].every((n) => n === 1));
    enable(c, { localArtifacts: true, intuneApps: false });
    for (let i = 0; i < 3; i++) {
      const id = randomUUID(),
        dir = join(c.dataDir, 'artifacts', id);
      mkdirSync(dir);
      writeFileSync(join(dir, 'app.intunewin'), 'fixture');
      c.store.put('build', {
        ...c.builds[0],
        id,
        release: { version: '0.' + i },
        packagePath: join(dir, 'app.intunewin'),
      });
    }
    const localPlan = await r.preview(c.tenant, c.recipe.id),
      localJob = await r.approveCleanup(
        c.tenant,
        { recipeId: c.recipe.id, revision: localPlan.revision, confirm: true },
        'operator',
      ),
      hashes = new Map(),
      bind = r.artifactBinding.bind(r);
    r.artifactBinding = async (b) => {
      hashes.set(b.id, (hashes.get(b.id) || 0) + 1);
      return bind(b);
    };
    await r.run(c.tenant, localJob.id);
    assert.equal(hashes.size, 4);
    assert.ok([...hashes.values()].every((n) => n === 2));
  } finally {
    c.close();
  }
});
test('a deployment lock skips one lifecycle job without starving another job or automatic ticks', async () => {
  const c = setup();
  try {
    const r = c.retentionRecovery,
      blocked = c.store.put('lifecycleJob', {
        tenantId: c.tenant.id,
        directoryId: c.tenant.directoryId,
        appId: c.pubs[0].appId,
        recipeId: c.recipe.id,
        status: 'approved',
      }),
      other = c.store.put('lifecycleJob', {
        tenantId: c.tenant.id,
        directoryId: c.tenant.directoryId,
        kind: 'recovery',
        mode: 'pause',
        recipeId: 'other',
        actor: 'operator',
        status: 'approved',
        plan: {},
        step: 'pause',
      });
    c.worker.deployment.locks.add(c.tenant.id + ':' + blocked.appId);
    let sync = 0,
      combined = 0,
      intune = 0;
    r.customerIntune.sync = () => sync++;
    r.automatic.tick = async () => combined++;
    r.intuneAutomatic.tick = async () => intune++;
    await r.schedule();
    assert.equal(c.store.get('lifecycleJob', blocked.id).status, 'approved');
    assert.equal(c.store.get('lifecycleJob', other.id).status, 'completed');
    assert.equal(sync, 1);
    assert.equal(combined, 1);
    assert.equal(intune, 1);
  } finally {
    c.close();
  }
});

test('a throttled restore preserves cancellation and does not retry after the directory changes', async (t) => {
  for (const change of ['cancel', 'directory']) {
    const c = setup({ now: () => Date.UTC(2026, 10, 25, 12) });
    try {
      const r = c.retentionRecovery,
        app = c.pubs[1].appId;
      c.graph.assignments.set(c.tenant.id + ':' + app, [assignment()]);
      const snapshot = await r.snapshot(c.tenant, c.recipe.id, app, 'operator');
      c.graph.assignments.set(c.tenant.id + ':' + app, []);
      const input = { recipeId: c.recipe.id, mode: 'restore', snapshotId: snapshot.id },
        plan = await r.recoveryPreview(c.tenant, input),
        job = await r.approveRecovery(
          c.tenant,
          { ...input, revision: plan.revision, confirm: true },
          'operator',
        );
      const transport = new Graph('', '', { now: c.store.now });
      transport.accessToken = async () => 'fixture';
      const request = c.graph.request.bind(c.graph);
      c.graph.request = (tenant, path, method = 'GET', body, options) =>
        method === 'POST'
          ? transport.request(tenant, path, method, body, options)
          : request(tenant, path, method, body, options);
      let attempts = 0;
      const mock = t.mock.method(globalThis, 'fetch', async () => {
        attempts++;
        if (change === 'directory')
          c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() });
        else
          c.store.put('lifecycleJob', {
            ...c.store.get('lifecycleJob', job.id),
            status: 'cancelled',
          });
        return Response.json({}, { status: 429, headers: { 'retry-after': '0.001' } });
      });
      await assert.rejects(r.run(c.tenant, job.id), /directory|running/);
      assert.equal(attempts, 1);
      assert.equal(
        c.store.get('lifecycleJob', job.id).status,
        change === 'cancel' ? 'cancelled' : 'paused',
      );
      assert.deepEqual(c.graph.assignments.get(c.tenant.id + ':' + app), []);
      mock.mock.restore();
    } finally {
      c.close();
    }
  }
});

test('retention Graph scans run unlocked and recheck local policy changes before deletion', async (t) => {
  const f = setup({ now: () => Date.parse('2026-11-25T12:00:00Z') });
  t.after(() => f.close());
  enable(f, { localArtifacts: false });
  const r = f.retentionRecovery;
  const preview = await r.preview(f.tenant, f.recipe.id);
  const job = await r.approveCleanup(
    f.tenant,
    { recipeId: f.recipe.id, revision: preview.revision, confirm: true },
    'operator',
  );
  const request = f.graph.request.bind(f.graph);
  let edited = false;
  f.graph.request = (tenant, path, method = 'GET', ...args) => {
    assert.equal(f.storage.locked, false);
    if (!edited && method === 'GET') {
      edited = true;
      enable(f, { localArtifacts: false, protectedVersions: [f.pubs[0].version] });
    }
    return request(tenant, path, method, ...args);
  };
  await assert.rejects(r.run(f.tenant, job.id), /changed|protected/i);
  assert.ok(edited);
  assert.ok(!f.graph.writes.some((write) => write.method === 'DELETE'));
});
