import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Graph } from '../server/graph.js';
import { HealthGates, healthPolicySchema } from '../server/health-gates.js';
import { ringsSchema, assignmentBody } from '../server/domain.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { profileFixture } from './profile-fixture.js';
import { captureUpdatePolicy } from '../server/write-gate.js';
import { rolloutAssignmentBodies } from '../server/rollout-assignments.js';
import { Attention } from '../server/attention.js';
import { retireCompletedRollout } from '../server/ring-retirement.js';
import { ApplicationLocks } from '../server/lifecycle-conflicts.js';

const ring = (over = {}) => ({
  name: 'Pilot',
  target: 'groups',
  groupIds: [randomUUID()],
  excludeGroupIds: [],
  intent: 'required',
  delayHours: 0,
  requireApproval: false,
  deadlineDays: 0,
  ...over,
});
const live = (body) => ({ ...body, id: randomUUID() });
const allDevices = () =>
  live(assignmentBody(null, { target: 'allDevices', intent: 'required', deadlineDays: 0 }));

// Round 4 acceptance
for (const legacy of [false, true])
  test(`R4.2 a ${legacy ? 'legacy pending' : 'pre-dispatch token failure'} lookup cannot acknowledge another writer's assignment`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const f = fixture(t, [ring()]);
    const [body] = rolloutAssignmentBodies(f.rollout, 0);
    const external = live(body);
    const request = f.graph.request.bind(f.graph);
    if (legacy) {
      const { revisionHash } = await import('../server/package-revisions.js');
      f.store.put('rollout', {
        ...f.rollout,
        rings: [
          {
            ...f.rollout.rings[0],
            assignmentPending: {
              at: new Date().toISOString(),
              target: revisionHash([body.intent, body.target]),
              includes: true,
              body,
            },
          },
        ],
      });
      f.graph.assignments.set(f.key, [external]);
      f.graph.request = (tenant, path, method, data, options) => {
        assert.notEqual(
          f.store.get('rollout', f.rollout.id).rings[0].assignmentPending?.acceptedId,
          external.id,
          'A lookup must never be journalled as a transport acknowledgement.',
        );
        return request(tenant, path, method, data, options);
      };
    } else {
      f.graph.request = (tenant, path, method, data, options) => {
        if (method === 'POST' && path.endsWith('/assignments')) {
          f.graph.assignments.set(f.key, [external]);
          throw Object.assign(Error('Token acquisition failed before dispatch'), {
            code: 'GRAPH_TIMEOUT',
          });
        }
        return request(tenant, path, method, data, options);
      };
    }
    await f.worker.rings();
    const rollout = f.store.get('rollout', f.rollout.id);
    assert.equal(f.graph.writes.length, 0);
    assert.ok(!rollout.rings[0].assignmentIds?.includes(external.id));
    assert.equal(rollout.rings[0].assignmentPending?.acceptedId, undefined);
  });

test('R4.3 re-enabling a rollout retains its pilot scope and catches missing coverage', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const rings = [ring(), ring({ name: 'Broad', delayHours: 1 })];
  const f = fixture(t, rings);
  f.store.remove('rollout', f.rollout.id);
  const recipe = f.store.put('recipe', { tenantId: f.tenant.id });
  const sub = f.store.put('subscription', {
    id: `${f.tenant.id}:${recipe.id}`,
    tenantId: f.tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoPublish: true,
    assignmentMode: 'rings',
    rings,
  });
  f.store.put('publication', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: recipe.id,
    appId: f.app.id,
    version: '2',
    automatic: true,
    configurationStatus: 'completed',
  });
  f.worker.schedule();
  await f.worker.rings();
  const [pilot] = f.store.all('rollout', f.tenant.id);
  assert.equal(pilot.rings[0].status, 'assigned');
  t.mock.timers.setTime(Date.now() + 3600001);
  f.store.put('subscription', { ...sub, enabled: false });
  await f.worker.rings();
  assert.equal(f.store.get('rollout', pilot.id).status, 'cancelled');
  f.graph.assignments.set(f.key, []);
  f.store.put('subscription', sub);
  f.worker.schedule();
  const restarted = f.store.all('rollout', f.tenant.id).find((row) => row.id !== pilot.id);
  assert.ok(restarted);
  // The new journal must survive reconstruction. 0.54.1 had no such journal.
  if (pilot.assignmentScope) assert.deepEqual(restarted.assignmentScope, pilot.assignmentScope);
  await f.worker.rings();
  assert.equal(f.graph.writes.length, 1);
});

test('R4.7 cancelling during post-write verification still records critical review', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring()]);
  const request = f.graph.request.bind(f.graph);
  let verifying = false;
  f.graph.request = async (tenant, path, method, body, options) => {
    if ((!method || method === 'GET') && f.graph.writes.length && path.endsWith('/assignments')) {
      verifying = true;
      f.graph.assignments.set(f.key, []);
      f.store.put('rollout', { ...f.store.get('rollout', f.rollout.id), status: 'cancelled' });
    }
    return request(tenant, path, method, body, options);
  };
  await f.worker.rings();
  assert.equal(f.graph.writes.length, 1);
  assert.ok(verifying, 'The rollout must reach post-write verification');
  const rollout = f.store.get('rollout', f.rollout.id);
  assert.equal(rollout.status, 'cancelled');
  assert.equal(rollout.reviewSeverity, 'critical');
  assert.ok(rollout.reviewRequiredAt);
  const attention = new Attention(f.store, { now: () => Date.now() });
  assert.ok(
    attention
      .forTenant(f.tenant.id)
      .some((item) => item.id === `rollout:${rollout.id}` && item.severity === 'critical'),
  );
});

test('R4.7 an acknowledged ring assignment missing at expiry requires critical review', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring()]);
  const request = f.graph.request.bind(f.graph);
  let missedConfirmation = false;
  f.graph.request = (tenant, path, method, body, options) => {
    if (
      (!method || method === 'GET') &&
      f.graph.writes.length &&
      path.endsWith('/assignments') &&
      !missedConfirmation
    ) {
      missedConfirmation = true;
      f.graph.assignments.set(f.key, []);
      throw Object.assign(Error('Confirmation read failed'), { code: 'GRAPH_TIMEOUT' });
    }
    return request(tenant, path, method, body, options);
  };
  await f.worker.rings();
  assert.ok(missedConfirmation, 'The rollout must reach the failed confirmation read');
  assert.ok(f.store.get('rollout', f.rollout.id).rings[0].assignmentPending?.acceptedId);
  t.mock.timers.setTime(Date.now() + 3 * 3600000);
  await f.worker.rings();
  const result = f.store.get('rollout', f.rollout.id);
  assert.equal(result.reviewSeverity, 'critical');
  assert.ok(result.reviewRequiredAt);
  assert.match(result.pauseReason, new RegExp(f.rollout.rings[0].groupIds[0]));
  assert.equal(f.graph.writes.length, 1);
});

for (const change of [
  'legacy missing definition',
  'missing definition after review',
  'available intent',
])
  test(`R4.8 a started automatic stage pauses after ${change}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const stage = ring({ name: 'Broad' });
    const f = fixture(t, [stage]);
    const recipeId = randomUUID();
    const policy = f.store.put('subscription', {
      id: `${f.tenant.id}:${recipeId}`,
      tenantId: f.tenant.id,
      recipeId,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'rings',
      rings: [stage],
    });
    f.store.put('rollout', {
      ...f.rollout,
      recipeId,
      directoryId: f.tenant.directoryId,
      writePolicy: captureUpdatePolicy(policy),
      rings: [{ ...f.rollout.rings[0], assignmentStartedAt: new Date().toISOString() }],
    });
    if (change === 'missing definition after review')
      f.worker.refreshPendingRings(f.store.get('rollout', f.rollout.id));
    f.store.put('subscription', {
      ...policy,
      rings: change === 'available intent' ? [{ ...stage, intent: 'available' }] : undefined,
    });
    await f.worker.rings();
    const result = f.store.get('rollout', f.rollout.id);
    assert.equal(result.status, 'paused', JSON.stringify(result.deliveryRetry));
    assert.deepEqual(f.graph.writes, []);
  });

// End Round 4 acceptance

// Round 5 acceptance
test('R5.4 an acknowledged assignment with Graph filter defaults still promotes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring(), ring({ name: 'Broad' })]);
  const request = f.graph.request.bind(f.graph);
  let graphDefaults = 0;
  f.graph.request = async (tenant, path, method, body, options) => {
    const result = await request(tenant, path, method, body, options);
    if (method === 'POST' && path.endsWith('/assignments')) {
      assert.equal(body.target.deviceAndAppManagementAssignmentFilterType, undefined);
      const liveRow = f.graph.assignments.get(f.key).find((row) => row.id === result.id);
      liveRow.target.deviceAndAppManagementAssignmentFilterType = 'none';
      graphDefaults++;
      return {
        ...result,
        target: { ...result.target, deviceAndAppManagementAssignmentFilterType: 'none' },
      };
    }
    if ((!method || method === 'GET') && path.endsWith('/assignments') && graphDefaults === 2) {
      for (const row of result.value) delete row.target.deviceAndAppManagementAssignmentFilterType;
    }
    return result;
  };
  await f.worker.rings();
  await f.worker.rings();
  assert.equal(graphDefaults, 2);
  assert.equal(f.store.get('rollout', f.rollout.id).status, 'completed');
});

test('R5.5 a failed confirmation read after rollout cancellation leaves critical review', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring()]);
  const request = f.graph.request.bind(f.graph);
  let interceptedRead = false;
  f.graph.request = (tenant, path, method, body, options) => {
    if (
      !interceptedRead &&
      (!method || method === 'GET') &&
      f.graph.writes.length &&
      path.endsWith('/assignments')
    ) {
      interceptedRead = true;
      f.graph.assignments.set(f.key, []);
      f.store.put('rollout', { ...f.store.get('rollout', f.rollout.id), status: 'cancelled' });
      throw Object.assign(Error('Confirmation read failed at cancellation'), {
        code: 'GRAPH_TIMEOUT',
      });
    }
    return request(tenant, path, method, body, options);
  };
  await f.worker.rings();
  assert.ok(interceptedRead, 'The confirmation read must reach the injected cancellation');
  const result = f.store.get('rollout', f.rollout.id);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.reviewSeverity, 'critical');
  assert.match(result.pauseReason, new RegExp(f.app.id));
  assert.match(result.pauseReason, new RegExp(result.rings[0].groupIds[0]));
  assert.equal(f.graph.writes.length, 1);
});

test('R5.8 a verified and completed rollout resolves its critical attention item', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring()]);
  const body = rolloutAssignmentBodies(f.rollout, 0)[0];
  const { revisionHash } = await import('../server/package-revisions.js');
  const row = live(body),
    at = new Date().toISOString();
  f.graph.assignments.set(f.key, [row]);
  f.store.put('rollout', {
    ...f.rollout,
    status: 'paused',
    reviewSeverity: 'critical',
    reviewRequiredAt: at,
    code: 'RING_ASSIGNMENT_SCOPE_CHANGED',
    pauseReason: 'Missing coverage',
    assignmentScope: { appId: f.app.id, rows: [] },
    rings: [
      {
        ...f.rollout.rings[0],
        assignmentStartedAt: at,
        assignmentPending: {
          at,
          target: revisionHash([body.intent, body.target]),
          body,
          includes: true,
          acceptedId: row.id,
          destinationIds: [],
        },
      },
    ],
  });
  const attention = new Attention(f.store, { now: () => Date.now() });
  const visible = () =>
    attention.forTenant(f.tenant.id).some((item) => item.id === `rollout:${f.rollout.id}`);
  assert.ok(visible());
  f.store.put('rollout', { ...f.store.get('rollout', f.rollout.id), status: 'active' });
  await f.worker.rings();
  assert.equal(f.store.get('rollout', f.rollout.id).status, 'completed');
  assert.ok(!visible());
  assert.equal(f.graph.writes.length, 0);
});

test('R5 legacy rollout journal verifies Pilot before promoting Broad', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring(), ring({ name: 'Broad' })]);
  const first = f.rollout.rings[0];
  const row = live(rolloutAssignmentBodies(f.rollout, 0)[0]);
  f.store.put('rollout', {
    ...f.rollout,
    rings: [
      {
        ...first,
        status: 'assigned',
        assignmentIds: [row.id],
        assignmentSnapshots: [row],
        assignedAt: new Date().toISOString(),
      },
      f.rollout.rings[1],
    ],
  });
  await f.worker.rings();
  assert.equal(f.graph.writes.length, 0);
});

test('a legacy stage without assignment receipts must still cover its pilot before promotion', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring(), ring({ name: 'Broad' })]);
  f.store.put('rollout', {
    ...f.rollout,
    rings: [
      { ...f.rollout.rings[0], status: 'assigned', assignedAt: new Date().toISOString() },
      f.rollout.rings[1],
    ],
  });
  await f.worker.rings();
  assert.equal(f.store.get('rollout', f.rollout.id).reviewSeverity, 'critical');
  assert.equal(f.graph.writes.length, 0);
});

test('receipts for only one of two pilot groups cannot promote the broad stage', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring({ groupIds: [randomUUID(), randomUUID()] }), ring({ name: 'Broad' })]);
  const receipt = live(rolloutAssignmentBodies(f.rollout, 0)[0]);
  f.graph.assignments.set(f.key, [receipt]);
  f.store.put('rollout', {
    ...f.rollout,
    rings: [
      {
        ...f.rollout.rings[0],
        status: 'assigned',
        assignmentSnapshots: [receipt],
        assignedAt: new Date().toISOString(),
      },
      f.rollout.rings[1],
    ],
  });
  await f.worker.rings();
  assert.equal(f.store.get('rollout', f.rollout.id).reviewSeverity, 'critical');
  assert.equal(f.graph.writes.length, 0);
});

// End Round 5 acceptance
const applicability = {
  minimumSupportedWindowsRelease: 'Windows11_23H2',
  minimumFreeDiskSpaceInMB: null,
  minimumMemoryInMB: null,
  minimumNumberOfProcessors: null,
  minimumCpuSpeedInMHz: null,
  applicableArchitectures: 'x64',
  requirementRules: [],
};

function installerPublication(f, { recipeId, version, ...fields }) {
  Object.assign(f.graph.appsByTenant.get(f.tenant.id + ':' + fields.appId), applicability);
  const build = f.store.put('build', {
    tenantId: f.tenant.id,
    recipeId,
    recipe: { architecture: 'x64' },
    release: { type: 'msi', version },
  });
  return f.store.put('publication', {
    tenantId: f.tenant.id,
    recipeId,
    buildId: build.id,
    version,
    ...fields,
  });
}

function fixture(t, rings) {
  const store = new Store(':memory:'),
    tenant = store.put('tenant', {
      id: 't',
      directoryId: randomUUID(),
    }),
    graph = new FakeDeploymentGraph(),
    app = graph.add(tenant.id),
    worker = new Worker(store, graph, '', ''),
    rollout = store.put('rollout', {
      id: 'r',
      tenantId: tenant.id,
      appId: app.id,
      version: '2',
      status: 'active',
      createdAt: new Date().toISOString(),
      rings: ringsSchema.parse(rings).map((r) => ({ ...r, status: 'pending' })),
    }),
    key = tenant.id + ':' + app.id;
  t.after(() => store.close());
  return { store, tenant, graph, app, worker, rollout, key };
}

async function retirementSweep(f) {
  for (const original of f.store.all('rollout', f.tenant.id)) {
    if (
      original.status === 'completed' &&
      original.writePolicy &&
      !['completed', 'review', 'cancelled'].includes(original.retirement?.state) &&
      !(Date.parse(original.retirement?.notBefore) > f.worker.now())
    )
      await retireCompletedRollout(f.worker, original);
  }
}

test('automatic ring promotion holds on pause, resumes once, and cancels when turned off', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring(), ring({ name: 'Broad', requireApproval: true })]);
  const recipeId = randomUUID();
  const sub = f.store.put('subscription', {
    id: `${f.tenant.id}:${recipeId}`,
    tenantId: f.tenant.id,
    recipeId,
    enabled: true,
    autoPublish: true,
    assignmentMode: 'rings',
  });
  const r = f.store.put('rollout', {
    ...f.rollout,
    recipeId,
    directoryId: f.tenant.directoryId,
    writePolicy: captureUpdatePolicy(sub),
  });
  f.store.put('subscription', { ...sub, paused: true });
  await f.worker.rings();
  assert.equal(f.graph.writes.length, 0);
  assert.equal(f.store.get('rollout', r.id).deliveryRetry.code, 'WRITE_POLICY_PAUSED');
  f.store.put('subscription', sub);
  t.mock.timers.tick(60_000);
  await f.worker.rings();
  await f.worker.rings();
  assert.equal(f.graph.writes.length, 1);
  const latest = f.store.get('rollout', r.id);
  latest.rings[1].approvedAt = new Date().toISOString();
  f.store.put('rollout', latest);
  f.store.put('subscription', { ...sub, enabled: false });
  await f.worker.rings();
  assert.equal(f.store.get('rollout', r.id).status, 'cancelled');
  assert.equal(f.graph.writes.length, 1);
});

for (const edit of ['subscription', 'ringTemplate', 'transport guard'])
  test(`automatic dispatch drops the former All Devices target after an in-flight ${edit} edit`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const broad = ring({ target: 'allDevices', groupIds: [] });
    const narrowed = ring();
    const policyKind = edit === 'ringTemplate' ? 'ringTemplate' : 'subscription';
    const f = fixture(t, [broad]);
    const recipeId = randomUUID();
    const sub = f.store.put('subscription', {
      id: `${f.tenant.id}:${recipeId}`,
      tenantId: f.tenant.id,
      recipeId,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'rings',
      ...(policyKind === 'subscription' ? { rings: [broad] } : {}),
    });
    const config =
      policyKind === 'subscription'
        ? sub
        : f.store.put('ringTemplate', { id: f.tenant.id, tenantId: f.tenant.id, rings: [broad] });
    f.store.put('rollout', {
      ...f.rollout,
      recipeId,
      directoryId: f.tenant.directoryId,
      writePolicy: captureUpdatePolicy(sub),
    });
    const request = f.graph.request.bind(f.graph);
    let reads = 0;
    let edited = false;
    const changeTarget = () => {
      f.store.put(policyKind, { ...config, rings: [narrowed] });
      edited = true;
    };
    if (edit === 'transport guard')
      f.graph.assignmentWriteGuard = async () => {
        await Promise.resolve();
        if (!edited) changeTarget();
      };
    f.graph.request = async (...args) => {
      const read = await request(...args);
      if (
        edit !== 'transport guard' &&
        args[1].endsWith('/assignments') &&
        (!args[2] || args[2] === 'GET') &&
        ++reads === 2
      )
        changeTarget();
      return read;
    };

    await f.worker.rings();
    assert.ok(edited);
    assert.deepEqual(f.graph.writes, []);
    t.mock.timers.tick(60_000);
    await f.worker.rings();
    assert.deepEqual(f.graph.writes, []);
    const paused = f.store.get('rollout', f.rollout.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.rings[0].target, 'allDevices');
  });

test('adding a gated pilot before an already-started All Devices ring pauses delivery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const broad = ring({ name: 'Broad', target: 'allDevices', groupIds: [] });
  const pilot = ring({ requireApproval: true });
  const f = fixture(t, [broad]);
  const recipeId = randomUUID();
  const sub = f.store.put('subscription', {
    id: `${f.tenant.id}:${recipeId}`,
    tenantId: f.tenant.id,
    recipeId,
    enabled: true,
    autoPublish: true,
    assignmentMode: 'rings',
    rings: [broad],
  });
  f.store.put('rollout', {
    ...f.rollout,
    recipeId,
    directoryId: f.tenant.directoryId,
    writePolicy: captureUpdatePolicy(sub),
    rings: [{ ...f.rollout.rings[0], assignmentStartedAt: new Date().toISOString() }],
  });
  f.store.put('subscription', { ...sub, rings: [pilot, broad] });

  await f.worker.rings();
  const held = f.store.get('rollout', f.rollout.id);
  assert.equal(held.status, 'paused');
  assert.match(held.pauseReason || held.rings[0].error, /review/i);
  assert.deepEqual(f.graph.writes, []);
  assert.deepEqual(
    held.rings.map((row) => row.name),
    ['Broad'],
  );
});

for (const assignmentMode of ['none', 'direct'])
  test(`legacy automatic ring pauses when effective assignment mode changes to ${assignmentMode}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const f = fixture(t, [ring()]);
    const recipeId = randomUUID();
    f.store.put('subscription', {
      id: `${f.tenant.id}:${recipeId}`,
      tenantId: f.tenant.id,
      recipeId,
      enabled: true,
      autoPublish: true,
      assignmentMode,
    });
    f.store.put('rollout', {
      ...f.rollout,
      recipeId,
      updatesOnly: false,
      directoryId: f.tenant.directoryId,
    });

    await f.worker.rings();
    const held = f.store.get('rollout', f.rollout.id);
    assert.equal(held.status, 'paused');
    assert.match(held.pauseReason || held.rings[0].error, /assignment mode/i);
    assert.deepEqual(f.graph.writes, []);
  });

test('a legacy automatic rollout uses the publication assignment mode when the subscription has none recorded', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring()]);
  const recipeId = randomUUID();
  const publication = f.store.put('publication', {
    tenantId: f.tenant.id,
    recipeId,
    appId: f.app.id,
    assignmentMode: 'direct',
  });
  f.store.put('subscription', {
    id: `${f.tenant.id}:${recipeId}`,
    tenantId: f.tenant.id,
    recipeId,
    enabled: true,
    autoPublish: true,
  });
  f.store.put('rollout', {
    ...f.rollout,
    recipeId,
    publicationId: publication.id,
    updatesOnly: false,
  });

  await f.worker.rings();
  assert.equal(f.store.get('rollout', f.rollout.id).status, 'paused');
  assert.deepEqual(f.graph.writes, []);
});

for (const refusal of ['directory', 'installer'])
  test(`automatic rings stop before writing when the ${refusal} verdict changes`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const f = fixture(t, [ring()]);
    const recipeId = randomUUID();
    const build = f.store.put('build', { tenantId: f.tenant.id, recipeId });
    const publication = f.store.put('publication', {
      tenantId: f.tenant.id,
      recipeId,
      appId: f.app.id,
      buildId: build.id,
      version: f.rollout.version,
      automatic: true,
      directoryId: f.tenant.directoryId,
    });
    const sub = f.store.put('subscription', {
      id: `${f.tenant.id}:${recipeId}`,
      tenantId: f.tenant.id,
      recipeId,
      enabled: true,
      autoPublish: true,
    });
    const rollout = f.store.put('rollout', {
      ...f.rollout,
      recipeId,
      publicationId: publication.id,
      directoryId: f.tenant.directoryId,
      writePolicy: captureUpdatePolicy(sub),
    });
    if (refusal === 'directory')
      f.store.put('tenant', { ...f.tenant, directoryId: 'wrong-directory' });
    if (refusal === 'installer')
      f.store.put('build', { ...build, installerVersionEvidence: { verdict: 'mismatch' } });
    await f.worker.rings();
    const held = f.store.get('rollout', rollout.id);
    assert.equal(
      held.code || held.deliveryRetry?.code || held.rings[0].code,
      {
        directory: 'WRITE_DIRECTORY_REVIEW',
        installer: 'INSTALLER_VERSION_MISMATCH',
      }[refusal],
    );
    assert.equal(f.graph.writes.length, 0);
  });

test('an edited delay takes effect after pause and the next upload waits for Broad', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const pilot = ring(),
    broad = ring({ name: 'Broad', delayHours: 1 });
  const f = fixture(t, [pilot, broad]);
  f.store.remove('rollout', f.rollout.id);
  const recipe = f.store.put('recipe', { tenantId: f.tenant.id });
  const sub = f.store.put('subscription', {
    id: `${f.tenant.id}:${recipe.id}`,
    tenantId: f.tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoPublish: true,
    assignmentMode: 'rings',
    rings: [pilot, broad],
  });
  Object.assign(f.app, { committedContentVersion: '1', displayVersion: '1' });
  const publication = f.store.put('publication', {
    tenantId: f.tenant.id,
    recipeId: recipe.id,
    appId: f.app.id,
    version: '1',
    directoryId: f.tenant.directoryId,
    automatic: true,
    configurationStatus: 'completed',
    writePolicy: captureUpdatePolicy(sub),
  });
  f.worker.schedule();
  await f.worker.rings();
  const first = f.store.all('rollout')[0];
  assert.equal(first.rings[0].status, 'assigned');
  f.store.put('subscription', {
    ...sub,
    paused: true,
    rings: [pilot, { ...broad, delayHours: 2 }],
  });
  const successor = f.graph.add(f.tenant.id);
  Object.assign(successor, { committedContentVersion: '1', displayVersion: '2' });
  f.store.put('publication', {
    ...publication,
    id: randomUUID(),
    appId: successor.id,
    version: '2',
  });
  t.mock.timers.tick(3600_000);
  await f.worker.rings();
  assert.equal(f.graph.writes.length, 1);
  f.store.put('subscription', { ...f.store.get('subscription', sub.id), paused: false });
  assert.equal(f.store.get('rollout', first.id).deliveryRetry.code, 'WRITE_POLICY_PAUSED');
  await f.worker.rings();
  assert.equal(f.graph.writes.length, 1);
  assert.equal(f.store.get('rollout', first.id).deliveryRetry, undefined);
  t.mock.timers.tick(3600_000);
  await f.worker.rings();
  assert.equal(f.store.get('rollout', first.id).status, 'completed');
  f.worker.schedule();
  await f.worker.rings();
  t.mock.timers.tick(7200_000);
  await f.worker.rings();
  assert.deepEqual(
    f.graph.writes.filter((w) => w.body?.target?.groupId === broad.groupIds[0]).map((w) => w.id),
    [f.app.id, successor.id],
  );
});

test('a newer assigned holder cancels an older automatic ring before Broad', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring(), ring({ name: 'Broad', delayHours: 1 })]);
  const recipeId = randomUUID();
  const sub = f.store.put('subscription', {
    id: `${f.tenant.id}:${recipeId}`,
    tenantId: f.tenant.id,
    recipeId,
    enabled: true,
    autoPublish: true,
  });
  f.store.put('rollout', {
    ...f.rollout,
    recipeId,
    directoryId: f.tenant.directoryId,
    writePolicy: captureUpdatePolicy(sub),
  });
  await f.worker.rings();
  assert.equal(f.graph.writes.length, 1);
  f.store.put('publication', {
    tenantId: f.tenant.id,
    recipeId,
    directoryId: f.tenant.directoryId,
    version: '3',
    appId: 'new-holder',
    assignmentsInheritedAt: new Date().toISOString(),
  });
  t.mock.timers.tick(3600_000);
  await f.worker.rings();
  assert.equal(f.store.get('rollout', f.rollout.id).code, 'WRITE_VERSION_OBSOLETE');
  assert.equal(f.graph.writes.length, 1);
});

test('a legacy operator rollout continues under a paused automatic subscription', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring()]);
  const recipeId = randomUUID();
  const publication = f.store.put('publication', {
    tenantId: f.tenant.id,
    recipeId,
    directoryId: f.tenant.directoryId,
    version: '2',
    appId: f.app.id,
    automatic: true,
  });
  f.store.put('subscription', {
    id: `${f.tenant.id}:${recipeId}`,
    tenantId: f.tenant.id,
    recipeId,
    enabled: true,
    autoPublish: true,
    paused: true,
  });
  f.store.put('rollout', { ...f.rollout, recipeId, publicationId: publication.id });
  f.store.audit('operator', f.tenant.id, 'rollout.started', { rolloutId: f.rollout.id });
  f.store.audit('scheduler', f.tenant.id, 'rollout.started.automatically', {
    publicationId: publication.id,
  });
  await f.worker.rings();
  assert.equal(f.store.get('rollout', f.rollout.id).status, 'completed');
  assert.equal(f.graph.writes.length, 1);
});

for (const evidence of ['scheduler shape', 'audit'])
  test(`legacy automatic ring promotions enforce pause and Off by ${evidence}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const f = fixture(t, [ring(), ring({ name: 'Broad', delayHours: 1 })]);
    const recipeId = randomUUID();
    const publication = f.store.put('publication', {
      tenantId: f.tenant.id,
      recipeId,
      appId: f.app.id,
      version: '2',
    });
    const sub = f.store.put('subscription', {
      id: `${f.tenant.id}:${recipeId}`,
      tenantId: f.tenant.id,
      recipeId,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'rings',
      paused: true,
    });
    f.store.put('rollout', {
      ...f.rollout,
      recipeId,
      publicationId: publication.id,
      ...(evidence === 'scheduler shape' ? { updatesOnly: false } : {}),
    });
    if (evidence === 'audit')
      f.store.audit('scheduler', f.tenant.id, 'rollout.started.automatically', {
        publicationId: publication.id,
      });
    await f.worker.rings();
    assert.equal(f.graph.writes.length, 0);
    assert.equal(f.store.get('rollout', f.rollout.id).deliveryRetry?.code, 'WRITE_POLICY_PAUSED');
    f.store.put('subscription', { ...sub, paused: false });
    t.mock.timers.tick(60_000);
    await f.worker.rings();
    assert.equal(f.graph.writes.length, 1);
    f.store.put('subscription', { ...sub, enabled: false, paused: false });
    t.mock.timers.tick(3600_000);
    await f.worker.rings();
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.store.get('rollout', f.rollout.id).code, 'WRITE_POLICY_CANCELLED');
  });

for (const addTarget of [false, true])
  test(`restarting a shortened rollout ${addTarget ? 'pauses when policy moves the assigned stage' : 'completes an already assigned stage'}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const pilot = ring(),
      next = ring({ name: 'Replacement' });
    const rings = [pilot, ring({ name: 'Intermediate', delayHours: 2 }), ring({ name: 'Broad' })];
    const f = fixture(t, rings);
    f.store.remove('rollout', f.rollout.id);
    const recipe = f.store.put('recipe', { tenantId: f.tenant.id });
    const sub = f.store.put('subscription', {
      id: `${f.tenant.id}:${recipe.id}`,
      tenantId: f.tenant.id,
      recipeId: recipe.id,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'rings',
      rings,
    });
    f.store.put('publication', {
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      recipeId: recipe.id,
      version: '2',
      appId: f.app.id,
      automatic: true,
      configurationStatus: 'completed',
    });
    f.worker.schedule();
    await f.worker.rings();
    assert.equal(f.graph.writes.length, 1);
    f.store.put('subscription', { ...sub, enabled: false });
    await f.worker.rings();
    assert.equal(f.store.all('rollout')[0].status, 'cancelled');
    f.store.put('subscription', { ...sub, rings: addTarget ? [next, pilot] : [pilot] });
    f.worker.schedule();
    await f.worker.rings();
    const restarted = f.store.all('rollout').find((row) => row.status !== 'cancelled');
    assert.equal(restarted?.status, addTarget ? 'paused' : 'completed');
    if (addTarget) assert.equal(restarted.code, 'RING_SEQUENCE_REVIEW');
    else
      assert.deepEqual(
        restarted.rings.map((row) => row.name),
        [pilot.name],
      );
    assert.deepEqual(
      f.graph.writes.map((write) => write.body.target.groupId),
      pilot.groupIds,
    );
  });

for (const policyEdited of [false, true])
  test(`automatic ring refresh ${policyEdited ? 'requires a new approval after a definition edit' : 'keeps the console approval'}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const pilot = ring(),
      broad = ring({ name: 'Broad', requireApproval: true });
    const f = fixture(t, [pilot, broad]);
    const recipeId = randomUUID();
    const policy = f.store.put('subscription', {
      tenantId: f.tenant.id,
      id: `${f.tenant.id}:${recipeId}`,
      recipeId,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'rings',
      rings: [pilot, broad],
    });
    f.store.put('rollout', {
      ...f.rollout,
      recipeId,
      directoryId: f.tenant.directoryId,
      writePolicy: captureUpdatePolicy(policy),
    });
    await f.worker.rings();
    assert.equal(f.graph.writes.length, 1);
    const approve = () => {
      const current = f.store.get('rollout', f.rollout.id);
      // The operator route records both fields when approving the next ring.
      const approval = { approvedAt: new Date().toISOString(), approvedBy: 'operator-user-id' };
      Object.assign(current.rings[1], approval);
      f.store.put('rollout', current);
      return approval;
    };
    let expected = approve();
    if (policyEdited) {
      f.store.put('subscription', { ...policy, rings: [pilot, { ...broad, deadlineDays: 1 }] });
      await f.worker.rings();
      const refreshed = f.store.get('rollout', f.rollout.id);
      assert.equal(refreshed.rings[1].approvedAt, undefined);
      assert.equal(refreshed.rings[1].approvedBy, undefined);
      assert.equal(f.graph.writes.length, 1);
      expected = approve();
    }
    await f.worker.rings();
    const done = f.store.get('rollout', f.rollout.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.rings[1].status, 'assigned');
    assert.equal(done.rings[1].approvedAt, expected.approvedAt);
    assert.equal(done.rings[1].approvedBy, expected.approvedBy);
    assert.equal(f.graph.writes.length, 2);
  });

for (const edit of ['insert', 'reorder'])
  test(`automatic ring refresh requires a new approval after a policy ${edit}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const pilot = ring(),
      broad = ring({ name: 'Broad', requireApproval: true, delayHours: 48 }),
      intermediate = ring({ name: 'Intermediate' }),
      rings = edit === 'insert' ? [pilot, broad] : [pilot, broad, intermediate];
    const f = fixture(t, rings);
    const recipeId = randomUUID();
    const policy = f.store.put('subscription', {
      id: `${f.tenant.id}:${recipeId}`,
      tenantId: f.tenant.id,
      recipeId,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'rings',
      rings,
    });
    f.store.put('rollout', {
      ...f.rollout,
      recipeId,
      directoryId: f.tenant.directoryId,
      writePolicy: captureUpdatePolicy(policy),
    });
    const approve = (index) => {
      const current = f.store.get('rollout', f.rollout.id);
      assert.equal(current.rings[index - 1].status, 'assigned');
      Object.assign(current.rings[index], {
        approvedAt: new Date().toISOString(),
        approvedBy: 'operator-user-id',
      });
      f.store.put('rollout', current);
    };
    await f.worker.rings();
    approve(1);
    f.store.put('subscription', { ...policy, rings: [pilot, intermediate, broad] });
    await f.worker.rings();
    t.mock.timers.tick(49 * 3600000);
    await f.worker.rings();
    const current = f.store.get('rollout', f.rollout.id);
    assert.deepEqual(
      current.rings.map((row) => row.status),
      ['assigned', 'assigned', 'pending'],
    );
    assert.equal(current.rings[2].approvedAt, undefined);
    assert.equal(current.rings[2].approvedBy, undefined);
    assert.deepEqual(
      f.graph.writes.map((write) => write.body.target.groupId),
      [pilot.groupIds[0], intermediate.groupIds[0]],
    );
    approve(2);
    await f.worker.rings();
    assert.equal(f.store.get('rollout', f.rollout.id).status, 'completed');
    assert.equal(f.graph.writes.at(-1).body.target.groupId, broad.groupIds[0]);
    assert.equal(f.graph.writes.length, 3);
  });

test('editing a partly assigned ring pauses without rewriting its evidence or targeting', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const [written, unfinished, replacement] = [randomUUID(), randomUUID(), randomUUID()];
  const pilot = ring({ groupIds: [written, unfinished] });
  const f = fixture(t, [pilot]);
  const recipeId = randomUUID();
  const scope = { tenantId: f.tenant.id, recipeId, directoryId: f.tenant.directoryId };
  const policy = f.store.put('subscription', {
    ...scope,
    id: `${f.tenant.id}:${recipeId}`,
    enabled: true,
    autoPublish: true,
    assignmentMode: 'rings',
    rings: [pilot],
  });
  const writePolicy = captureUpdatePolicy(policy);
  const publication = installerPublication(f, { ...scope, appId: f.app.id, version: '2' });
  Object.assign(f.app, { committedContentVersion: '1', displayVersion: '2' });
  f.store.put('rollout', { ...f.rollout, ...scope, publicationId: publication.id, writePolicy });
  const ensureAssignment = f.graph.ensureAssignment.bind(f.graph);
  f.graph.ensureAssignment = async (tenant, appId, body, ...args) => {
    if (body.target.groupId === unfinished)
      throw Object.assign(Error('Group write unavailable'), { status: 503 });
    return ensureAssignment(tenant, appId, body, ...args);
  };
  await f.worker.rings();
  const partial = f.store.get('rollout', f.rollout.id);
  assert.equal(partial.rings[0].status, 'partial');
  assert.equal(partial.rings[0].assignmentSnapshots.length, 1);
  const recorded = partial.rings[0].assignmentSnapshots[0];
  const edited = { ...pilot, groupIds: [replacement] };
  f.store.put('subscription', { ...policy, rings: [edited] });
  t.mock.timers.setTime(Date.parse(partial.deliveryRetry.notBefore));
  await f.worker.rings();
  const done = f.store.get('rollout', partial.id);
  assert.equal(done.status, 'paused', done.rings[0].error);
  assert.deepEqual(done.rings[0].groupIds, [written, unfinished]);
  assert.deepEqual(done.rings[0].assignmentSnapshots, [recorded]);
  assert.deepEqual(
    f.graph.writes.map((write) => write.body.target.groupId),
    [written],
  );
});

test('a cancelled automatic rollout is scheduled once after the policy is enabled again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const pilot = ring(),
    broad = ring({ name: 'Broad', delayHours: 48, requireApproval: true }),
    f = fixture(t, [pilot, broad]);
  const recipe = f.store.put('recipe', { tenantId: f.tenant.id });
  const sub = f.store.put('subscription', {
    id: `${f.tenant.id}:${recipe.id}`,
    tenantId: f.tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoPublish: true,
    assignmentMode: 'rings',
    rings: [pilot, broad],
  });
  const pub = f.store.put('publication', {
    tenantId: f.tenant.id,
    recipeId: recipe.id,
    automatic: true,
    version: '2',
    appId: f.app.id,
    configurationStatus: 'completed',
  });
  f.store.put('rollout', {
    ...f.rollout,
    recipeId: recipe.id,
    publicationId: pub.id,
    directoryId: f.tenant.directoryId,
    writePolicy: captureUpdatePolicy(sub),
    failureBreaker: true,
    reportTimes: 'utc',
  });
  await f.worker.rings();
  const assigned = f.store.get('rollout', f.rollout.id);
  assert.equal(assigned.rings[0].status, 'assigned');
  Object.assign(assigned.rings[1], {
    approvedAt: new Date().toISOString(),
    approvedBy: 'operator-user-id',
  });
  f.store.put('rollout', {
    ...assigned,
    breakerAcknowledgedThrough: 0,
    breakerAcknowledgedDeviceIds: ['pilot-device'],
    breakerEvidence: {
      state: 'acknowledged',
      index: 0,
      firstSeenByDevice: { 'pilot-device': Date.now() },
    },
  });
  f.store.put('subscription', { ...sub, enabled: false });
  await f.worker.rings();
  const cancelled = f.store.get('rollout', f.rollout.id);
  assert.equal(cancelled.code, 'WRITE_POLICY_CANCELLED');
  assert.equal(Object.hasOwn(cancelled, 'breakerAcknowledgedDeviceIds'), false);
  assert.deepEqual(cancelled.breakerEvidence, { state: 'acknowledged', index: 0 });
  f.store.put('publication', { ...pub, id: 'obsolete-copy', version: '99', obsoleteCopy: true });
  f.store.put('subscription', sub);
  f.worker.schedule();
  f.worker.schedule();
  const active = f.store.all('rollout').filter((row) => row.status === 'active');
  assert.equal(active.length, 1);
  assert.equal(active[0].publicationId, pub.id);
  assert.equal(active[0].breakerAcknowledgedThrough, 0);
  assert.equal(Object.hasOwn(active[0], 'breakerAcknowledgedDeviceIds'), false);
  // The restart continues the stages of the cancelled rollout, so it keeps their reading.
  assert.equal(cancelled.reportTimes, 'utc');
  assert.equal(active[0].reportTimes, 'utc');
  assert.deepEqual(active[0].breakerEvidence, cancelled.breakerEvidence);
  assert.deepEqual(active[0].rings[0], cancelled.rings[0]);
  t.mock.timers.tick(48 * 3600000);
  await f.worker.rings();
  const restarted = f.store.get('rollout', active[0].id);
  assert.equal(restarted.rings[1].status, 'pending');
  assert.equal(restarted.rings[1].approvedAt, undefined);
  assert.equal(restarted.rings[1].approvedBy, undefined);
  assert.equal(f.graph.writes.length, 1);
  Object.assign(restarted.rings[1], {
    approvedAt: new Date().toISOString(),
    approvedBy: 'operator-user-id',
  });
  f.store.put('rollout', restarted);
  await f.worker.rings();
  assert.equal(f.store.get('rollout', restarted.id).status, 'completed');
  assert.equal(f.graph.writes.length, 2);
});

test('a purpose change cancels the Pilot rollout without recreating its excluded line', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const rings = [ring(), ring({ name: 'Broad', delayHours: 24 })];
  const f = fixture(t, rings);
  f.store.remove('rollout', f.rollout.id);
  const recipe = f.store.put('recipe', { tenantId: f.tenant.id });
  const sub = f.store.put('subscription', {
    id: `${f.tenant.id}:${recipe.id}`,
    tenantId: f.tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoPublish: true,
    assignmentMode: 'rings',
    rings,
  });
  f.store.put('publication', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: recipe.id,
    appId: f.app.id,
    version: '2',
    automatic: true,
    updatesOnly: false,
    configurationStatus: 'completed',
  });
  f.worker.schedule();
  await f.worker.rings();
  const first = f.store.all('rollout')[0];
  assert.equal(first.rings[0].status, 'assigned');
  assert.equal(f.graph.writes.length, 1);
  f.store.put('subscription', { ...sub, updatePurpose: 'update' });
  await f.worker.rings();
  assert.equal(f.store.get('rollout', first.id).status, 'cancelled');
  t.mock.timers.tick(24 * 3600_000);
  f.worker.schedule();
  await f.worker.rings();
  assert.equal(f.store.all('rollout').length, 1);
  assert.equal(f.graph.writes.length, 1);
});

for (const [drift, description] of [
  [false, 'retires exactly the previous ring assignments'],
  [true, 'preserves the previous app after successor drift'],
  ['stale read', 'waits for Intune to reflect retirement before finishing'],
])
  test(`a confirmed final ring ${description}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const pilot = ring(),
      f = fixture(t, [pilot]);
    f.app.committedContentVersion = '1';
    const old = f.graph.add(f.tenant.id),
      recipeId = randomUUID();
    const oldAssignment = live(assignmentBody(pilot.groupIds[0], pilot, false, new Date()));
    const oldKey = `${f.tenant.id}:${old.id}`;
    f.graph.assignments.set(oldKey, [oldAssignment]);
    const sub = f.store.put('subscription', {
      id: `${f.tenant.id}:${recipeId}`,
      tenantId: f.tenant.id,
      recipeId,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'rings',
    });
    const scope = {
      recipeId,
      directoryId: f.tenant.directoryId,
      writePolicy: captureUpdatePolicy(sub),
    };
    const previous = installerPublication(f, { ...scope, appId: old.id, version: '1' });
    const replacement = installerPublication(f, {
      ...scope,
      appId: f.app.id,
      version: f.rollout.version,
    });
    f.app.displayVersion = replacement.version;
    f.store.put('rollout', { ...f.rollout, ...scope, publicationId: replacement.id });
    f.store.put('rollout', {
      ...f.rollout,
      ...scope,
      id: 'old',
      appId: old.id,
      publicationId: previous.id,
      version: '1',
      status: 'completed',
      rings: [{ ...pilot, status: 'assigned', assignmentSnapshots: [oldAssignment] }],
    });
    await f.worker.rings();
    assert.equal(f.store.get('rollout', f.rollout.id).status, 'completed');
    assert.equal(f.graph.assignments.get(oldKey).length, 1);
    if (drift === true) {
      f.graph.assignments.set(f.key, []);
      await retirementSweep(f);
      assert.equal(f.store.get('rollout', f.rollout.id).retirement.state, 'waiting');
      assert.equal(f.graph.assignments.get(oldKey).length, 1);
      t.mock.timers.tick(15 * 60_000);
    }
    if (drift === 'stale read') {
      const list = f.graph.list.bind(f.graph);
      let stale = true;
      f.graph.list = (tenant, path) =>
        stale && path.endsWith(`/${old.id}/assignments`)
          ? Promise.resolve([oldAssignment])
          : list(tenant, path);
      await retirementSweep(f);
      const { retirement } = f.store.get('rollout', f.rollout.id);
      assert.equal(retirement.state, 'waiting');
      assert.ok(Date.parse(retirement.notBefore) > Date.now());
      await retirementSweep(f);
      assert.equal(f.graph.writes.filter((write) => write.method === 'DELETE').length, 1);
      stale = false;
      t.mock.timers.setTime(Date.parse(retirement.notBefore));
    }
    await retirementSweep(f);
    await retirementSweep(f);
    assert.equal(f.graph.assignments.get(oldKey).length, Number(drift === true));
    assert.equal(
      f.graph.writes.filter((write) => write.method === 'DELETE').length,
      Number(drift !== true),
    );
    assert.equal(
      f.store.get('rollout', f.rollout.id).retirement.state,
      drift === true ? 'review' : 'completed',
    );
  });

for (const cause of [
  'new exclusion',
  'broader filter',
  'future availability',
  'ambiguous filter',
  'unprefixed exclusion',
  'missing snapshot',
  'lost assignment response',
  'lost assignment response from an earlier cancelled attempt',
  'changed installer family',
  'changed live hardware requirements',
  'unreadable live architecture',
  'changed live requirement script',
  'unreadable live requirement script',
  'zero filter ID',
  'filter type without an ID',
  'missing predecessor at the DELETE boundary',
  'missing predecessor type',
  'missing replacement type',
  'changed architecture',
  'different custom requirement',
  'full installer followed by incremental patch',
  'full installer followed by patch covering every earlier version',
  'incremental patch',
  'cumulative patch',
  'full installer',
])
  test(`ring retirement checks replacement coverage with ${cause}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const pilot = ring();
    const f = fixture(t, [pilot]);
    f.store.remove('rollout', f.rollout.id);
    const recipeId = randomUUID();
    const scope = { tenantId: f.tenant.id, recipeId, directoryId: f.tenant.directoryId };
    const sub = f.store.put('subscription', {
      ...scope,
      id: `${scope.tenantId}:${recipeId}`,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'rings',
    });
    const patchLine = cause.includes('patch') || cause === 'full installer';
    const target = (targetVersion, updatedVersion) => ({
      productCode: '{22222222-2222-2222-2222-222222222222}',
      targetVersion,
      updatedVersion,
      comparison: 'Equal',
      filter: 'MajorMinorUpdate',
      validate: true,
    });
    const complete = (version, targets, replace = false) => {
      const app = f.graph.add(scope.tenantId);
      const lost = cause.startsWith('lost assignment response') && !replace;
      Object.assign(app, applicability, { committedContentVersion: '1', displayVersion: version });
      if (replace && cause === 'changed live hardware requirements') app.minimumMemoryInMB = 2048;
      if (replace && cause === 'unreadable live architecture') delete app.applicableArchitectures;
      if (
        ['changed live requirement script', 'unreadable live requirement script'].includes(cause) ||
        (cause === 'different custom requirement' && replace)
      )
        app.requirementRules = [
          {
            '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptRequirement',
            operator: 'equal',
            detectionType: 'boolean',
            detectionValue: 'true',
            enforceSignatureCheck: false,
            runAs32Bit: false,
            runAsAccount: 'system',
            scriptContent:
              cause === 'unreadable live requirement script'
                ? '<unavailable>'
                : Buffer.from(replace ? 'new logic' : 'old logic').toString('base64'),
          },
        ];
      const build = f.store.put('build', {
        ...scope,
        recipe: {
          architecture: cause === 'changed architecture' && replace ? 'arm64' : 'x64',
          ...(cause === 'different custom requirement' && replace
            ? { requirementScript: "Write-Output 'False'" }
            : {}),
        },
        release: {
          version,
          type:
            (cause === 'missing predecessor type' && !replace) ||
            (cause === 'missing replacement type' && replace)
              ? undefined
              : targets
                ? 'msp'
                : cause === 'changed installer family' && replace
                  ? 'exe'
                  : 'msi',
        },
        ...(!targets && { msi: { ProductCode: target('', '').productCode } }),
        ...(targets && { patchOnly: true, patch: { targets } }),
      });
      const publication = f.store.put('publication', {
        ...scope,
        appId: app.id,
        buildId: build.id,
        version,
        updatesOnly: patchLine,
      });
      const row = live(assignmentBody(pilot.groupIds[0], pilot));
      if (cause === 'broader filter' && !replace)
        Object.assign(row.target, {
          deviceAndAppManagementAssignmentFilterType: 'include',
          deviceAndAppManagementAssignmentFilterId: randomUUID(),
        });
      if (cause === 'ambiguous filter' && replace)
        row.target.deviceAndAppManagementAssignmentFilterId = randomUUID();
      if (cause === 'zero filter ID' || cause === 'filter type without an ID') {
        row.target.deviceAndAppManagementAssignmentFilterType = 'include';
        if (cause === 'zero filter ID')
          row.target.deviceAndAppManagementAssignmentFilterId =
            '00000000-0000-0000-0000-000000000000';
      }
      if (cause === 'future availability' && replace)
        row.settings.installTimeSettings = {
          startDateTime: new Date(Date.now() + 3600000).toISOString(),
        };
      const key = `${scope.tenantId}:${app.id}`;
      f.graph.assignments.set(key, [row]);
      const rollout = f.store.put('rollout', {
        ...scope,
        publicationId: publication.id,
        appId: app.id,
        version,
        updatesOnly: patchLine,
        status: lost ? 'cancelled' : 'completed',
        rings: [
          {
            ...pilot,
            status: lost ? 'partial' : 'assigned',
            assignmentStartedAt: new Date().toISOString(),
            assignmentIds: lost ? [] : [row.id],
            assignmentSnapshots: lost || (cause === 'missing snapshot' && !replace) ? [] : [row],
          },
        ],
        ...(replace && { writePolicy: captureUpdatePolicy(sub) }),
      });
      return { publication, rollout, key };
    };
    const previous = complete(
      '2.0.0',
      patchLine && !cause.startsWith('full installer followed') ? [target('1.0.0', '2.0.0')] : null,
    );
    const replaceTargets = [
      'incremental patch',
      'full installer followed by incremental patch',
    ].includes(cause)
      ? [target('2.0.0', '3.0.0')]
      : cause === 'full installer followed by patch covering every earlier version'
        ? [{ ...target('2.0.0', '3.0.0'), comparison: 'LessThanOrEqual' }]
        : cause === 'cumulative patch'
          ? [target('1.0.0', '3.0.0'), target('2.0.0', '3.0.0')]
          : null;
    const successor = complete('3.0.0', replaceTargets, true);
    if (cause === 'lost assignment response from an earlier cancelled attempt')
      f.store.put('rollout', {
        ...previous.rollout,
        id: 'later-cancelled-attempt',
        createdAt: new Date().toISOString(),
        rings: [{ ...pilot, status: 'pending' }],
      });
    if (cause === 'new exclusion' || cause === 'unprefixed exclusion') {
      const exclusion = live({
        intent: 'required',
        target: {
          '@odata.type':
            (cause === 'unprefixed exclusion' ? '' : '#') +
            'microsoft.graph.exclusionGroupAssignmentTarget',
          groupId: pilot.groupIds[0],
        },
      });
      f.graph.assignments.get(successor.key).push(exclusion);
    }
    if (cause === 'missing predecessor at the DELETE boundary') {
      const request = f.graph.request.bind(f.graph);
      let insideDelete = false;
      const list = f.graph.list.bind(f.graph);
      f.graph.list = (tenant, path) =>
        insideDelete && path.includes(previous.rollout.appId)
          ? Promise.resolve([])
          : list(tenant, path);
      f.graph.request = async (tenant, path, method, body, options) => {
        if (method !== 'DELETE') return request(tenant, path, method, body, options);
        insideDelete = true;
        try {
          await options.beforeWrite();
          return await request(tenant, path, method, body, {});
        } finally {
          insideDelete = false;
        }
      };
    }
    await retirementSweep(f);
    const kept = !['broader filter'].includes(cause);
    assert.equal(f.graph.assignments.get(previous.key).length, Number(kept));
    assert.equal(
      f.store.get('rollout', successor.rollout.id).retirement.state,
      ['future availability', 'missing predecessor at the DELETE boundary'].includes(cause)
        ? 'waiting'
        : kept
          ? 'review'
          : 'completed',
    );
    if (
      kept &&
      !['future availability', 'missing predecessor at the DELETE boundary'].includes(cause)
    )
      assert.ok(
        new Attention(f.store, { now: f.store.now })
          .forTenant(scope.tenantId)
          .some((item) => item.title === 'Previous ring assignments need attention'),
      );
    if (cause === 'future availability') {
      t.mock.timers.tick(3600000);
      await retirementSweep(f);
      assert.deepEqual(f.graph.assignments.get(previous.key), []);
      assert.equal(f.store.get('rollout', successor.rollout.id).retirement.state, 'completed');
    }
  });

test('a completed 0.53 rollout keeps all predecessor assignments without a retirement DELETE', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const pilot = ring();
  const f = fixture(t, [pilot]);
  const recipeId = randomUUID();
  const scope = { tenantId: f.tenant.id, recipeId, directoryId: f.tenant.directoryId };
  const sub = f.store.put('subscription', {
    ...scope,
    id: `${scope.tenantId}:${recipeId}`,
    enabled: true,
    autoPublish: true,
  });
  const priorApp = f.graph.add(f.tenant.id);
  const prior = installerPublication(f, { ...scope, appId: priorApp.id, version: '1' });
  const replacement = installerPublication(f, { ...scope, appId: f.app.id, version: '2' });
  Object.assign(f.app, { committedContentVersion: '1', displayVersion: '2' });
  const oldRow = live(assignmentBody(pilot.groupIds[0], pilot));
  const priorKey = `${f.tenant.id}:${priorApp.id}`;
  f.graph.assignments.set(priorKey, [oldRow]);
  f.store.put('rollout', {
    ...scope,
    id: 'previous-rollout',
    appId: priorApp.id,
    publicationId: prior.id,
    version: '1',
    status: 'completed',
    rings: [{ ...pilot, status: 'assigned', assignmentSnapshots: [oldRow] }],
  });
  f.store.put('rollout', {
    ...f.rollout,
    ...scope,
    publicationId: replacement.id,
    writePolicy: captureUpdatePolicy(sub),
  });
  await f.worker.rings();
  await f.worker.rings();
  assert.equal(f.store.get('rollout', f.rollout.id).status, 'completed');
  assert.ok(!f.graph.writes.some((write) => write.method === 'DELETE'));
  assert.deepEqual(f.graph.assignments.get(priorKey), [oldRow]);
  assert.equal(f.store.get('publication', prior.id).assignmentsRetiredAt, undefined);
  assert.equal(f.store.get('rollout', f.rollout.id).retirement, undefined);
  f.store.put('rollout', {
    ...f.store.get('rollout', f.rollout.id),
    retirement: {
      state: 'waiting',
      previousRolloutId: 'previous-rollout',
      error: 'Old pending cleanup',
    },
  });
  await f.worker.rings();
  assert.equal(f.store.get('rollout', f.rollout.id).retirement, undefined);
  assert.ok(!f.graph.writes.some((write) => write.method === 'DELETE'));
  assert.ok(
    !new Attention(f.store, { now: f.store.now })
      .forTenant(f.tenant.id)
      .some((item) => item.title === 'Previous ring assignments need attention'),
  );
});

test('ring retirement clears every recorded older holder on the same line', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const pilot = ring();
  const f = fixture(t, [pilot]);
  const recipeId = randomUUID();
  const sub = f.store.put('subscription', {
    id: `${f.tenant.id}:${recipeId}`,
    tenantId: f.tenant.id,
    recipeId,
    enabled: true,
    autoPublish: true,
  });
  const scope = { tenantId: f.tenant.id, recipeId, directoryId: f.tenant.directoryId };
  const holder = installerPublication(f, { ...scope, appId: f.app.id, version: '4' });
  Object.assign(f.app, { committedContentVersion: '1', displayVersion: holder.version });
  f.store.put('rollout', {
    ...f.rollout,
    ...scope,
    publicationId: holder.id,
    version: holder.version,
    writePolicy: captureUpdatePolicy(sub),
  });
  const older = [];
  for (const version of ['1', '2', '3']) {
    const app = f.graph.add(f.tenant.id);
    const pub = installerPublication(f, {
      ...scope,
      appId: app.id,
      version,
      updatesOnly: version === '3',
    });
    const row = live(assignmentBody(pilot.groupIds[0], pilot));
    f.graph.assignments.set(`${f.tenant.id}:${app.id}`, [row]);
    f.store.put('rollout', {
      ...scope,
      publicationId: pub.id,
      appId: app.id,
      version,
      status: 'completed',
      rings: [{ ...pilot, status: 'assigned', assignmentSnapshots: [row] }],
    });
    older.push(pub);
  }
  await f.worker.rings();
  await retirementSweep(f);
  assert.equal(f.store.get('rollout', f.rollout.id).retirement.state, 'completed');
  for (const pub of older.slice(0, 2)) {
    assert.deepEqual(f.graph.assignments.get(`${f.tenant.id}:${pub.appId}`), []);
    const retired = f.store.get('publication', pub.id);
    assert.ok(retired.assignmentsRetiredAt);
    assert.equal(retired.retiredByPublicationId, holder.id);
  }
  assert.equal(f.graph.assignments.get(`${f.tenant.id}:${older[2].appId}`).length, 1);
  assert.equal(f.store.get('publication', older[2].id).assignmentsRetiredAt, undefined);
});

for (const previousRows of ['empty', 'covered', 'uncovered'])
  test(`later rollouts check only live previous targets (${previousRows})`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const pilot = ring(),
      oldBroad = ring({ name: 'Old Broad' });
    const f = fixture(t, [pilot]);
    f.store.remove('rollout', f.rollout.id);
    const recipeId = randomUUID();
    const scope = { tenantId: f.tenant.id, recipeId, directoryId: f.tenant.directoryId };
    const sub = f.store.put('subscription', {
      ...scope,
      id: `${scope.tenantId}:${recipeId}`,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'rings',
    });
    const complete = (version, rings, fields = {}) => {
      const app = f.graph.add(scope.tenantId);
      Object.assign(app, { committedContentVersion: '1', displayVersion: version });
      const publication = installerPublication(f, { ...scope, appId: app.id, version });
      const rows = rings.map((ring) => live(assignmentBody(ring.groupIds[0], ring)));
      const key = `${scope.tenantId}:${app.id}`;
      f.graph.assignments.set(key, rows);
      const rollout = f.store.put('rollout', {
        ...scope,
        publicationId: publication.id,
        appId: app.id,
        version,
        status: 'completed',
        rings: rings.map((ring, index) => ({
          ...ring,
          status: 'assigned',
          assignmentSnapshots: [rows[index]],
        })),
        ...fields,
      });
      return { publication, rollout, rows, key };
    };
    const previous = complete('1', [pilot, oldBroad]);
    if (previousRows === 'covered') {
      f.store.put('rollout', { ...previous.rollout, status: 'cancelled' });
      f.store.put('rollout', {
        ...previous.rollout,
        id: randomUUID(),
        rings: previous.rollout.rings.slice(0, 1),
      });
    }
    const liveRows =
      previousRows === 'empty'
        ? []
        : previousRows === 'covered'
          ? previous.rows.slice(0, 1)
          : previous.rows;
    f.graph.assignments.set(previous.key, liveRows);
    const attention = new Attention(f.store, { now: f.store.now });
    const reviews = () =>
      attention
        .forTenant(scope.tenantId)
        .filter((item) => item.title === 'Previous ring assignments need attention');
    for (const version of ['2', '3']) {
      const { rollout } = complete(version, [pilot], { writePolicy: captureUpdatePolicy(sub) });
      await retirementSweep(f);
      const retirement = f.store.get('rollout', rollout.id).retirement;
      assert.equal(retirement.state, previousRows === 'uncovered' ? 'review' : 'completed');
      if (previousRows === 'covered')
        assert.ok(!retirement.retiredRolloutIds.includes(previous.rollout.id));
    }
    assert.equal(
      f.graph.assignments.get(previous.key).length,
      previousRows === 'uncovered' ? 2 : 0,
    );
    assert.equal(reviews().length, Number(previousRows === 'uncovered'));
    if (previousRows === 'uncovered') {
      f.graph.assignments.set(previous.key, []);
      complete('4', [pilot], { writePolicy: captureUpdatePolicy(sub) });
      await retirementSweep(f);
      assert.equal(reviews().length, 0);
    }
    assert.ok(f.store.get('publication', previous.publication.id).assignmentsRetiredAt);
  });

test('future-stage exclusions are established before the pilot with health gates disabled', async (t) => {
  const excluded = randomUUID(),
    f = fixture(t, [
      ring(),
      ring({ name: 'Broad', excludeGroupIds: [excluded], requireApproval: true }),
    ]);
  await f.worker.rings();
  assert.equal(f.graph.writes.length, 2);
  assert.equal(f.graph.writes[0].body.target.groupId, excluded);
  assert.equal(
    f.graph.writes[0].body.target['@odata.type'],
    '#microsoft.graph.exclusionGroupAssignmentTarget',
  );
  assert.equal(f.graph.writes[1].body.target.groupId, f.rollout.rings[0].groupIds[0]);
  assert.equal(f.store.get('rollout', 'r').rings[1].status, 'pending');
});

test('shared exclusions survive different stage availability, deadlines and delivery settings', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-04T10:00:00Z') });
  const excluded = randomUUID(),
    f = fixture(t, [
      ring({
        excludeGroupIds: [excluded],
        availabilityDays: 1,
        deadlineDays: 1,
        notifications: 'hideAll',
      }),
      ring({
        name: 'Broad',
        excludeGroupIds: [excluded],
        availabilityDays: 2,
        deadlineDays: 3,
        notifications: 'showReboot',
      }),
    ]);
  await f.worker.rings();
  t.mock.timers.tick(3600000);
  await f.worker.rings();
  assert.equal(f.store.get('rollout', 'r').status, 'completed');
  assert.equal(f.graph.writes.length, 3);
  const bodies = f.graph.writes.map((w) => w.body);
  assert.equal(bodies[0].settings.installTimeSettings, undefined);
  assert.equal(bodies[1].settings.notifications, 'hideAll');
  assert.equal(bodies[2].settings.notifications, 'showReboot');
  assert.notEqual(
    bodies[1].settings.installTimeSettings.deadlineDateTime,
    bodies[2].settings.installTimeSettings.deadlineDateTime,
  );
});

test('mixed Required and Available stages establish exclusions for both intents before any inclusion', async (t) => {
  const excluded = randomUUID(),
    f = fixture(t, [
      ring(),
      ring({ name: 'Portal', intent: 'available', excludeGroupIds: [excluded] }),
    ]);
  await f.worker.rings();
  await f.worker.rings();
  assert.equal(f.store.get('rollout', 'r').status, 'completed');
  assert.deepEqual(
    f.graph.writes.slice(0, 2).map((w) => [w.body.intent, w.body.target.groupId]),
    [
      ['required', excluded],
      ['available', excluded],
    ],
  );
  assert.equal(f.graph.writes.length, 4);
});

test('exclusion drift after setup blocks inclusion writes and reconciliation', async (t) => {
  for (const existingInclusion of [false, true])
    for (const drift of ['missing', 'filtered', 'filterModeOnly', 'wrongIntent'])
      await t.test(`${drift}; inclusion ${existingInclusion ? 'exists' : 'is new'}`, async (t) => {
        const excluded = randomUUID(),
          pilot = ring({ excludeGroupIds: [excluded] }),
          f = fixture(t, [pilot]),
          list = f.graph.list.bind(f.graph);
        if (existingInclusion)
          f.graph.assignments.set(f.key, [live(assignmentBody(pilot.groupIds[0], pilot))]);
        let changedAssignments;
        f.graph.list = async (tenant, path) => {
          if (path.endsWith('/assignments') && f.graph.writes.length === 1 && !changedAssignments) {
            const rows = f.graph.assignments.get(f.key),
              exclusion = rows.find((a) => a.target.groupId === excluded);
            if (drift === 'missing')
              f.graph.assignments.set(
                f.key,
                rows.filter((a) => a.id !== exclusion.id),
              );
            else if (drift === 'wrongIntent') exclusion.intent = 'available';
            else {
              exclusion.target.deviceAndAppManagementAssignmentFilterType = 'include';
              if (drift === 'filtered')
                exclusion.target.deviceAndAppManagementAssignmentFilterId = randomUUID();
            }
            changedAssignments = structuredClone(f.graph.assignments.get(f.key));
          }
          return list(tenant, path);
        };
        await f.worker.rings();
        assert.equal(f.store.get('rollout', 'r').status, 'paused');
        const stopped = f.store.get('rollout', 'r');
        assert.match(stopped.pauseReason || stopped.rings[0].error, new RegExp(f.app.id));
        assert.match(stopped.pauseReason || stopped.rings[0].error, new RegExp(excluded));
        assert.equal(stopped.reviewSeverity, 'critical');
        assert.equal(f.graph.writes.length, 1, 'no inclusion is written after exclusion drift');
        assert.deepEqual(f.graph.assignments.get(f.key), changedAssignments);
      });
});

test('R8.2 a 429 with an unreadable body keeps the pending rollout assignment', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-27T12:00:00Z') });
  const f = fixture(t, [ring()]);
  const request = f.graph.request.bind(f.graph);
  f.graph.accessToken = async () => 'fixture-token';
  f.graph.request = (tenant, path, method = 'GET', body, options = {}) =>
    method === 'POST'
      ? Graph.prototype.request.call(f.graph, tenant, path, method, body, options)
      : request(tenant, path, method, body, options);
  const dispatch = t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          start(stream) {
            stream.error(Error('Body unavailable'));
          },
        }),
        {
          status: 429,
          headers: { 'retry-after': '0' },
        },
      ),
  );
  await f.worker.rings();
  const rollout = f.store.get('rollout', 'r');
  const pending = rollout.rings[0].assignmentPending;
  t.mock.timers.setTime(Date.parse(rollout.deliveryRetry.notBefore));
  await f.worker.rings();
  assert.equal(dispatch.mock.callCount(), 1);
  assert.ok(pending);
  assert.deepEqual(f.store.get('rollout', 'r').rings[0].assignmentPending.body, pending.body);
});

for (const moment of ['token acquisition', 'throttling'])
  test(`exclusion deletion during inclusion ${moment} keeps the inclusion from being accepted`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-27T12:00:00Z') });
    const excluded = randomUUID(),
      pilot = ring({ excludeGroupIds: [excluded] }),
      f = fixture(t, [pilot]),
      request = f.graph.request.bind(f.graph),
      removeExclusion = () =>
        f.graph.assignments.set(
          f.key,
          f.graph.assignments.get(f.key).filter((a) => a.target.groupId !== excluded),
        );
    let throttled = false;
    f.graph.accessToken = async () => {
      if (moment === 'token acquisition') removeExclusion();
      return 'fixture-token';
    };
    // Keep the real ensureAssignment and request guard. Only the
    // external token provider and Graph HTTP responses use fixture data.
    f.graph.request = (tenant, path, method = 'GET', body, options = {}) =>
      method === 'POST' && body.target.groupId === pilot.groupIds[0]
        ? Graph.prototype.request.call(f.graph, tenant, path, method, body, options)
        : request(tenant, path, method, body, options);
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (moment === 'throttling' && !throttled) {
        throttled = true;
        removeExclusion();
        return Response.json({}, { status: 429, headers: { 'retry-after': '0' } });
      }
      return Response.json(
        await request(f.tenant, url.toString(), options.method, JSON.parse(options.body), {
          beforeWrite() {},
        }),
      );
    });
    await f.worker.rings();
    assert.equal(f.store.get('rollout', 'r').status, moment === 'throttling' ? 'active' : 'paused');
    if (moment === 'token acquisition') {
      const saved = f.store.get('rollout', 'r');
      assert.match(saved.pauseReason, /exclusions.*missing or changed/i);
      assert.equal(saved.reviewSeverity, 'critical');
    }
    assert.equal(f.graph.writes.length, 1);
    assert.equal(
      f.graph.writes[0].body.target['@odata.type'],
      '#microsoft.graph.exclusionGroupAssignmentTarget',
    );
    assert.equal(f.graph.assignments.get(f.key).length, 0);
    if (moment === 'throttling') {
      t.mock.timers.setTime(Date.parse(f.store.get('rollout', 'r').deliveryRetry.notBefore));
      await f.worker.rings();
      assert.equal(f.store.get('rollout', 'r').status, 'paused');
      assert.equal(f.graph.writes.length, 1);
    }
  });

for (const policyChange of ['pause', 'edit'])
  for (const action of ['approve', 'pause', 'cancel'])
    test(`ring sweep preserves an operator ${action} during another rollout's Graph read (${policyChange})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
      const f = fixture(t, [ring()]);
      const pilot = ring(),
        broad = ring({ name: 'Broad', requireApproval: true, delayHours: 48 });
      const app = f.graph.add(f.tenant.id),
        recipeId = randomUUID(),
        at = new Date().toISOString();
      const policy = f.store.put('subscription', {
        id: `${f.tenant.id}:${recipeId}`,
        tenantId: f.tenant.id,
        recipeId,
        enabled: true,
        autoPublish: true,
        assignmentMode: 'rings',
        rings: [pilot, broad],
      });
      const [first, second] = ringsSchema.parse([pilot, broad]);
      const other = f.store.put('rollout', {
        ...f.rollout,
        id: 'other',
        appId: app.id,
        recipeId,
        directoryId: f.tenant.directoryId,
        writePolicy: captureUpdatePolicy(policy),
        rings: [
          { ...first, status: 'assigned', assignmentStartedAt: at, assignedAt: at },
          { ...second, status: 'pending' },
        ],
      });
      f.store.put(
        'subscription',
        policyChange === 'pause'
          ? { ...policy, paused: true }
          : { ...policy, rings: [pilot, broad, ring({ name: 'Last' })] },
      );
      const status = { approve: 'active', pause: 'paused', cancel: 'cancelled' }[action];
      const request = f.graph.request.bind(f.graph);
      let acted = false;
      f.graph.request = async (tenant, path, ...args) => {
        const result = await request(tenant, path, ...args);
        if (!acted && path.includes(f.app.id)) {
          acted = true;
          const latest = f.store.get('rollout', other.id);
          latest.status = status;
          if (action === 'approve')
            Object.assign(latest.rings[1], { approvedAt: at, approvedBy: 'operator-user-id' });
          f.store.put('rollout', latest);
        }
        return result;
      };
      await f.worker.rings();
      assert.equal(acted, true);
      assert.equal(f.store.get('rollout', f.rollout.id).status, 'completed');
      const current = f.store.get('rollout', other.id);
      assert.equal(current.status, status);
      if (action === 'approve') {
        assert.equal(current.rings[1].approvedAt, at);
        assert.equal(current.rings[1].approvedBy, 'operator-user-id');
        if (policyChange === 'pause')
          assert.equal(current.deliveryRetry.code, 'WRITE_POLICY_PAUSED');
        else assert.equal(current.rings[2].name, 'Last');
      }
      assert.equal(f.graph.writes.length, 1);
    });

test('ring sweep journals accepted assignments without overwriting an in-flight cancellation', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring({ groupIds: [randomUUID(), randomUUID()] })]);
  const ensureAssignment = f.graph.ensureAssignment.bind(f.graph);
  f.graph.ensureAssignment = async (...args) => {
    const accepted = await ensureAssignment(...args);
    const latest = f.store.get('rollout', f.rollout.id);
    f.store.put('rollout', { ...latest, status: 'cancelled' });
    return accepted;
  };
  await f.worker.rings();
  const current = f.store.get('rollout', f.rollout.id);
  assert.equal(current.status, 'cancelled');
  assert.equal(current.rings[0].status, 'partial');
  assert.equal(f.graph.writes.length, 1);
  assert.deepEqual(current.rings[0].assignmentIds, [current.rings[0].assignmentSnapshots[0].id]);
  assert.equal(
    current.rings[0].assignmentSnapshots[0].target.groupId,
    f.graph.writes[0].body.target.groupId,
  );
});

test('a removed rollout and a transient error do not stop other customers on the same tick', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-27T12:00:00Z') });
  const f = fixture(t, [ring()]);
  const add = (id) => {
    const customer = f.store.put('tenant', {
      id,
      directoryId: randomUUID(),
    });
    return f.store.put('rollout', {
      ...f.rollout,
      id,
      appId: f.graph.add(customer.id).id,
      tenantId: customer.id,
    });
  };
  const retry = add('retry'),
    independent = add('independent');
  let fault = true;
  f.graph.validateGroups = async (tenant) => {
    if (tenant.id === f.tenant.id) {
      f.store.remove('rollout', f.rollout.id);
      throw Error('Application was removed during group validation');
    }
    if (tenant.id === retry.tenantId && fault) {
      fault = false;
      throw Object.assign(Error('Graph 502'), { status: 502 });
    }
  };
  await f.worker.rings();
  assert.equal(f.store.get('rollout', independent.id).status, 'completed');
  assert.equal(f.store.get('rollout', retry.id).status, 'active');
  t.mock.timers.setTime(Date.parse(f.store.get('rollout', retry.id).deliveryRetry.notBefore));
  await f.worker.rings();
  assert.equal(f.store.get('rollout', retry.id).status, 'completed');
});

for (const [status, limit] of [
  [502, 6],
  [401, 2],
])
  test(`ring failures with HTTP ${status} use timed retries and pause after ${limit} attempts`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-27T12:00:00Z') });
    const f = fixture(t, [ring()]);
    let calls = 0;
    f.graph.validateGroups = async () => {
      calls++;
      throw Object.assign(Error('Graph returned ' + status), { status });
    };
    for (let attempt = 1; attempt <= limit; attempt++) {
      await f.worker.rings();
      assert.equal(calls, attempt);
      const row = f.store.get('rollout', 'r');
      if (attempt === limit) {
        assert.equal(row.status, 'paused');
        assert.match(row.rings[0].error, status === 401 ? /credentials/ : /retries were exhausted/);
        break;
      }
      assert.equal(row.status, 'active');
      const due = Date.parse(row.deliveryRetry.notBefore);
      assert.ok(due > Date.now());
      await f.worker.rings();
      assert.equal(calls, attempt);
      t.mock.timers.setTime(due);
    }
  });

test('a missing shared exclusion stays paused until targeting is reviewed', async (t) => {
  const excluded = randomUUID(),
    f = fixture(t, [
      ring(),
      ring({ name: 'Broad', excludeGroupIds: [excluded], requireApproval: true }),
    ]),
    list = f.graph.list.bind(f.graph);
  let removed = false;
  f.graph.list = async (tenant, path) => {
    if (path.endsWith('/assignments') && f.graph.writes.length === 1 && !removed) {
      removed = true;
      f.graph.assignments.set(f.key, []);
    }
    return list(tenant, path);
  };
  await f.worker.rings();
  assert.equal(f.store.get('rollout', 'r').status, 'paused');
  const paused = f.store.get('rollout', 'r');
  f.store.put('rollout', {
    ...paused,
    status: 'active',
    rings: paused.rings.map((r) => ({ ...r, status: 'pending', error: undefined })),
  });
  await f.worker.rings();
  assert.equal(f.store.get('rollout', 'r').status, 'paused');
  assert.equal(f.store.get('rollout', 'r').rings[1].status, 'pending');
  assert.equal(f.graph.writes.length, 1);
  assert.deepEqual(f.graph.assignments.get(f.key), []);
});

test('a missing future Available exclusion blocks the Required pilot inclusion', async (t) => {
  const excluded = randomUUID(),
    f = fixture(t, [
      ring(),
      ring({
        name: 'Portal',
        intent: 'available',
        excludeGroupIds: [excluded],
        requireApproval: true,
      }),
    ]),
    list = f.graph.list.bind(f.graph);
  let removed = false;
  f.graph.list = async (tenant, path) => {
    if (path.endsWith('/assignments') && f.graph.writes.length === 2 && !removed) {
      removed = true;
      f.graph.assignments.set(
        f.key,
        f.graph.assignments.get(f.key).filter((a) => a.intent !== 'available'),
      );
    }
    return list(tenant, path);
  };
  await f.worker.rings();
  assert.equal(f.store.get('rollout', 'r').status, 'paused');
  assert.equal(f.graph.writes.length, 2);
  assert.equal(f.graph.assignments.get(f.key).length, 1);
  assert.equal(f.graph.assignments.get(f.key)[0].intent, 'required');
});

test('live broad or future-stage assignments pause ordinary rollouts before any write', async (t) => {
  for (const target of ['allDevices', 'futureGroup', 'allUsers', 'changedFilter'])
    await t.test(target, async (t) => {
      const pilot = ring({ filter: { id: randomUUID(), mode: 'include' } }),
        broad = ring({ name: 'Broad' }),
        f = fixture(t, [pilot, broad]);
      const assignment =
        target === 'allDevices'
          ? allDevices()
          : target === 'allUsers'
            ? live(assignmentBody(null, { ...pilot, target: 'allUsers', filter: null }))
            : live(
                assignmentBody(
                  (target === 'futureGroup' ? broad : pilot).groupIds[0],
                  target === 'futureGroup' ? broad : { ...pilot, filter: null },
                ),
              );
      f.graph.assignments.set(f.key, [assignment]);
      await f.worker.rings();
      assert.equal(f.store.get('rollout', 'r').status, 'paused');
      assert.match(f.store.get('rollout', 'r').rings[0].error, /outside the current rollout stage/);
      assert.equal(f.graph.writes.length, 0);
      assert.deepEqual(f.graph.assignments.get(f.key), [assignment]);
    });
});

test('assignment drift introduced between stages pauses promotion without changing the external assignment', async (t) => {
  const f = fixture(t, [ring(), ring({ name: 'Broad' })]);
  await f.worker.rings();
  const external = allDevices();
  f.graph.assignments.get(f.key).push(external);
  await f.worker.rings();
  assert.equal(f.store.get('rollout', 'r').status, 'paused');
  assert.equal(f.graph.writes.length, 1);
  assert.ok(f.graph.assignments.get(f.key).includes(external));
});

test('lost assignment responses reconcile without duplicate writes under the targeting guard', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t, [ring()]),
    request = f.graph.request.bind(f.graph);
  let fail = true;
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (args[2] === 'POST' && fail) {
      fail = false;
      throw Error('Lost response after accepted write');
    }
    return result;
  };
  await f.worker.rings();
  assert.equal(f.store.get('rollout', 'r').status, 'paused');
  const paused = f.store.get('rollout', 'r');
  f.store.put('rollout', {
    ...paused,
    status: 'active',
    rings: paused.rings.map((r) => ({ ...r, status: 'pending' })),
  });
  await f.worker.rings();
  assert.equal(f.store.get('rollout', 'r').status, 'completed');
  assert.equal(f.graph.writes.length, 1);
});

for (const edit of ['delivery settings', 'pause', 'disable'])
  test(`automatic dispatch stops after ${edit} changes for a started ring`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const stage = ring();
    const f = fixture(t, [stage]);
    const recipeId = randomUUID();
    const policy = f.store.put('subscription', {
      id: `${f.tenant.id}:${recipeId}`,
      tenantId: f.tenant.id,
      recipeId,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'rings',
      rings: [stage],
    });
    f.store.put('rollout', {
      ...f.rollout,
      recipeId,
      directoryId: f.tenant.directoryId,
      writePolicy: captureUpdatePolicy(policy),
      rings: [{ ...f.rollout.rings[0], assignmentStartedAt: new Date().toISOString() }],
    });
    if (edit === 'delivery settings')
      f.store.put('subscription', {
        ...policy,
        rings: [{ ...stage, availabilityDays: 7, deadlineDays: 10 }],
      });
    else
      f.graph.assignmentWriteGuard = async () => {
        await Promise.resolve();
        f.store.put('subscription', {
          ...policy,
          ...(edit === 'pause' ? { paused: true } : { enabled: false }),
        });
      };

    await f.worker.rings();
    const rollout = f.store.get('rollout', f.rollout.id);
    assert.deepEqual(f.graph.writes, []);
    if (edit === 'delivery settings') assert.equal(rollout.status, 'paused');
    else
      assert.equal(
        rollout.deliveryRetry?.code || rollout.code,
        edit === 'pause' ? 'WRITE_POLICY_PAUSED' : 'WRITE_POLICY_CANCELLED',
      );
  });

test('manual rollout preflight rejects pre-existing broad and future targets, and fails closed on unreadable assignments', async (t) => {
  const f = await profileFixture();
  t.after(() => f.close());
  const recipe = f.store.all('recipe', 'local')[0],
    app = f.graph.add('local'),
    pub = f.store.put('publication', {
      tenantId: 'local',
      recipeId: recipe.id,
      appId: app.id,
      version: '2',
    }),
    pilot = ring({ requireApproval: true }),
    broad = ring({ name: 'Broad' }),
    key = 'local:' + app.id,
    path = `/tenants/local/publications/${pub.id}/rollouts`;
  for (const assignment of [allDevices(), live(assignmentBody(broad.groupIds[0], broad))]) {
    f.graph.assignments.set(key, [assignment]);
    const result = await f.api(path, 'POST', { rings: [pilot, broad] });
    assert.equal(result.status, 409);
    assert.match(result.data.error, /outside the current rollout stage/);
    assert.equal(f.store.all('rollout', 'local').length, 0);
    assert.deepEqual(f.graph.assignments.get(key), [assignment]);
  }
  const list = f.graph.list.bind(f.graph);
  f.graph.list = async () => {
    throw Object.assign(Error('Assignment reads unavailable'), { status: 503 });
  };
  assert.equal((await f.api(path, 'POST', { rings: [pilot, broad] })).status, 503);
  assert.equal(f.store.all('rollout', 'local').length, 0);
  f.graph.list = list;
  f.graph.assignments.set(key, [live(assignmentBody(pilot.groupIds[0], pilot))]);
  const missing = await f.api(path, 'POST', {
    rings: [pilot, { ...broad, target: '', groupIds: [] }],
  });
  assert.equal(missing.status, 400);
  assert.match(JSON.stringify(missing.data), /Choose an assignment target/);
  const unsupported = await f.api(path, 'POST', {
    rings: [pilot, { ...broad, target: 'allUsers', groupIds: [] }],
  });
  assert.equal(unsupported.status, 400);
  assert.equal(f.store.all('rollout', 'local').length, 0);
  const started = await f.api(path, 'POST', {
    rings: [pilot, { ...broad, target: 'allDevices', groupIds: [] }],
  });
  assert.equal(started.status, 201);
  assert.equal(started.data.rings[1].target, 'allDevices');
  assert.equal(
    rolloutAssignmentBodies(started.data, 1).at(-1).target['@odata.type'],
    '#microsoft.graph.allDevicesAssignmentTarget',
  );
  assert.equal(started.data.failureBreaker, true);
  assert.equal(f.store.get('rollout', started.data.id, 'local').failureBreaker, true);
  assert.equal(Object.hasOwn(started.data, 'reportTimes'), false);
  assert.equal(f.store.get('rollout', started.data.id, 'local').reportTimes, 'utc');
  assert.equal(f.graph.writes.length, 0);
});

test('a directory change during the live assignment preflight cannot create a rollout', async (t) => {
  const f = await profileFixture();
  t.after(() => f.close());
  const recipe = f.store.all('recipe', 'local')[0],
    app = f.graph.add('local'),
    pub = f.store.put('publication', {
      tenantId: 'local',
      recipeId: recipe.id,
      appId: app.id,
      version: '2',
    });
  f.graph.list = async () => {
    f.store.put('tenant', { ...f.store.get('tenant', 'local'), directoryId: randomUUID() });
    return [];
  };
  const result = await f.api(`/tenants/local/publications/${pub.id}/rollouts`, 'POST', {
    rings: [ring()],
  });
  assert.equal(result.status, 409);
  assert.match(result.data.error, /directory changed/);
  assert.equal(f.store.all('rollout', 'local').length, 0);
  assert.equal(f.graph.writes.length, 0);
});

for (const restart of [false, true])
  for (const changeMembership of [false, true])
    test(`health-gated retry ${changeMembership ? 'pauses changed' : 'reconciles unchanged'} membership ${restart ? 'after restart' : 'in the same process'}`, async (t) => {
      const pilot = ring(),
        f = fixture(t, [pilot]),
        managed = ['one', 'two', 'three'].map((id) => ({
          id,
          azureADDeviceId: id,
          operatingSystem: 'Windows',
        })),
        request = f.graph.request.bind(f.graph),
        list = f.graph.list.bind(f.graph);
      let members = ['one', 'two'];
      f.graph.request = async (tenant, path, ...args) =>
        path.startsWith('/groups/')
          ? { securityEnabled: true, groupTypes: [] }
          : request(tenant, path, ...args);
      f.graph.list = async (tenant, path) =>
        path.includes('managedDevices')
          ? structuredClone(managed)
          : path.startsWith('/groups/')
            ? members.map((id) => ({ id, deviceId: id, '@odata.type': '#microsoft.graph.device' }))
            : list(tenant, path);
      f.worker.healthGates = new HealthGates(f.store, f.graph);
      f.worker.healthGates.configure(
        f.tenant,
        {
          expectedDirectoryId: f.tenant.directoryId,
          policy: healthPolicySchema.parse({
            enabled: true,
            minimumDevices: 2,
            observationHours: 0,
          }),
        },
        'admin',
      );
      f.graph.failGroup = pilot.groupIds[0];
      await f.worker.rings();
      assert.equal(f.store.get('rollout', 'r').status, 'paused');
      assert.equal(f.graph.writes.length, 0);
      const population = f.store.all('healthPopulation')[0];
      if (changeMembership) members.push('three');
      f.graph.failGroup = null;
      if (restart) f.worker.healthGates = new HealthGates(f.store, f.graph);
      const paused = f.store.get('rollout', 'r');
      f.store.put('rollout', {
        ...paused,
        status: 'active',
        rings: paused.rings.map((r) => ({ ...r, status: 'pending', error: undefined })),
      });
      await f.worker.rings();
      assert.deepEqual(f.store.all('healthPopulation')[0], population);
      assert.equal(f.graph.writes.length, changeMembership ? 0 : 1);
      if (changeMembership) {
        assert.equal(f.store.get('rollout', 'r').status, 'paused');
        assert.match(f.store.get('rollout', 'r').healthPause.reason, /membership changed/);
        assert.throws(() => f.worker.healthGates.beforeWrite('rollout', 'r', 0), /paused/);
      } else {
        assert.equal(f.store.get('rollout', 'r').rings[0].status, 'assigned');
      }
    });

test('item 12: ring dispatch holds the per-app lock only around the write, not during group validation', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T08:00:00Z') });
  const f = fixture(t, [ring()]);
  const locks = new ApplicationLocks();
  f.worker.deployment = { locks };
  const heldDuring = [];
  f.graph.validateGroups = async () => heldDuring.push(locks.has(f.key));
  await f.worker.rings();
  assert.deepEqual(heldDuring, [false]);
  assert.equal(f.store.get('rollout', 'r').rings[0].status, 'assigned');
  assert.equal(locks.has(f.key), false);
});

test('item 12: a holder that takes the per-app lock during validation makes the ring retry without writing', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T08:00:00Z') });
  const f = fixture(t, [ring()]);
  const locks = new ApplicationLocks();
  f.worker.deployment = { locks };
  f.graph.validateGroups = async () => locks.add(f.key);
  await f.worker.rings();
  assert.equal(f.store.get('rollout', 'r').rings[0].status, 'pending');
  assert.equal(f.graph.writes.length, 0);
  // The other holder's lock is never released by the ring.
  assert.equal(locks.has(f.key), true);
  locks.delete(f.key);
  f.graph.validateGroups = async () => {};
  await f.worker.rings();
  assert.equal(f.store.get('rollout', 'r').rings[0].status, 'assigned');
});

test('item 12: only group validation runs before the ring lock, so a skipped pass keeps the wait clock', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T08:00:00Z') });
  const f = fixture(t, [ring()]);
  const locks = new ApplicationLocks();
  f.worker.deployment = { locks, assertLifecycleAvailable: () => {} };
  const wait = { key: 'earlier-blocker', startedAt: Date.now() - 3600000 };
  f.store.put('rollout', { ...f.store.get('rollout', 'r'), lifecycleWait: wait });
  const gates = [];
  f.worker.healthGates = {
    before: async () => gates.push('before') && true,
    beforeWrite: () => {},
  };
  f.graph.validateGroups = async () => locks.add(f.key);
  await f.worker.rings();
  // Another holder took the lock during validation: nothing else ran and the wait is kept.
  assert.deepEqual(gates, []);
  assert.deepEqual(f.store.get('rollout', 'r').lifecycleWait, wait);
  assert.equal(f.graph.writes.length, 0);
  locks.delete(f.key);
  f.graph.validateGroups = async () => {};
  await f.worker.rings();
  assert.deepEqual(gates, ['before']);
  const done = f.store.get('rollout', 'r');
  assert.equal(done.rings[0].status, 'assigned', done.rings[0].error);
});

test('item 12: a gated ring reads group and filter validation at most once per 15 minutes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T08:00:00Z') });
  const f = fixture(t, [ring()]);
  f.worker.deployment = { locks: new ApplicationLocks(), assertLifecycleAvailable: () => {} };
  let reads = 0,
    filterReads = 0;
  f.graph.validateGroups = async () => reads++;
  f.worker.assignmentControls = { validate: async () => filterReads++ };
  // The ring waits for its health gate (a maintenance window or an evaluation) on every pass.
  f.worker.healthGates = { before: async () => false, beforeWrite: () => {} };
  for (let pass = 0; pass < 89; pass++) {
    await f.worker.rings();
    t.mock.timers.tick(10_000);
  }
  // 89 passes 10 seconds apart span 14 minutes 50 seconds.
  assert.deepEqual([reads, filterReads], [1, 1]);
  t.mock.timers.tick(10_000);
  await f.worker.rings();
  assert.deepEqual([reads, filterReads], [2, 2]);
  // Changed targets are validated again at once.
  const current = f.store.get('rollout', 'r');
  f.store.put('rollout', {
    ...current,
    rings: current.rings.map((r) => ({ ...r, groupIds: [...r.groupIds, randomUUID()] })),
  });
  await f.worker.rings();
  assert.equal(reads, 3);
  assert.equal(f.graph.writes.length, 0);
});

test('item 12: six consecutive transient validation failures pause the ring; failures with successes between never do', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T08:00:00Z') });
  const unavailable = () => Object.assign(Error('Graph 503 service unavailable'), { status: 503 });
  // Spread over a long gated wait: five failures, then a success, again and again.
  const gated = fixture(t, [ring()]);
  gated.worker.deployment = { locks: new ApplicationLocks(), assertLifecycleAvailable: () => {} };
  gated.worker.healthGates = { before: async () => false, beforeWrite: () => {} };
  const wait = { key: 'earlier-blocker', startedAt: Date.now() - 3600000 };
  gated.store.put('rollout', { ...gated.store.get('rollout', 'r'), lifecycleWait: wait });
  let failing = true,
    reads = 0;
  gated.graph.validateGroups = async () => {
    reads++;
    if (failing) throw unavailable();
  };
  for (let cycle = 0; cycle < 4; cycle++) {
    failing = true;
    for (let failure = 1; failure <= 5; failure++) {
      await gated.worker.rings();
      const rollout = gated.store.get('rollout', 'r');
      assert.equal(rollout.status, 'active');
      assert.equal(rollout.deliveryRetry.validationFailures, failure);
      assert.equal(rollout.deliveryRetry.attempts, 0);
      assert.deepEqual(rollout.lifecycleWait, wait);
      t.mock.timers.setTime(Date.parse(rollout.deliveryRetry.notBefore));
    }
    failing = false;
    await gated.worker.rings();
    const rollout = gated.store.get('rollout', 'r');
    assert.equal(rollout.status, 'active');
    assert.equal(rollout.deliveryRetry.validationFailures, undefined);
    assert.deepEqual(rollout.lifecycleWait, wait);
    // The successful validation is reused until it expires.
    t.mock.timers.tick(15 * 60_000);
  }
  assert.equal(reads, 24);
  assert.equal(gated.store.get('rollout', 'r').rings[0].status, 'pending');
  assert.equal(gated.graph.writes.length, 0);
  // Six in a row pause the ring with the delivery-retry message, as before.
  const failed = fixture(t, [ring()]);
  failed.worker.deployment = { locks: new ApplicationLocks(), assertLifecycleAvailable: () => {} };
  failed.graph.validateGroups = async () => {
    throw unavailable();
  };
  for (let failure = 1; failure <= 6; failure++) {
    await failed.worker.rings();
    const rollout = failed.store.get('rollout', 'r');
    if (failure === 6) {
      assert.equal(rollout.status, 'paused');
      assert.match(rollout.rings[0].error, /retries were exhausted/);
      break;
    }
    assert.equal(rollout.status, 'active');
    assert.equal(rollout.deliveryRetry.attempts, 0);
    t.mock.timers.setTime(Date.parse(rollout.deliveryRetry.notBefore));
  }
});

test('item 12: closed write-gate passes between validation failures keep the count; the sixth failure pauses the ring', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T08:00:00Z') });
  const f = fixture(t, [ring()]);
  f.worker.deployment = { locks: new ApplicationLocks(), assertLifecycleAvailable: () => {} };
  let reads = 0;
  f.graph.validateGroups = async () => {
    reads++;
    throw Object.assign(Error('Graph 503 service unavailable'), { status: 503 });
  };
  const connection = (connectionStatus) =>
    f.store.put('tenant', { ...f.store.get('tenant', f.tenant.id), connectionStatus });
  const advance = () =>
    t.mock.timers.setTime(Date.parse(f.store.get('rollout', 'r').deliveryRetry.notBefore));
  for (let failure = 1; failure <= 6; failure++) {
    await f.worker.rings();
    const rollout = f.store.get('rollout', 'r');
    assert.equal(reads, failure);
    if (failure === 6) {
      assert.equal(rollout.status, 'paused');
      assert.match(rollout.rings[0].error, /retries were exhausted/);
      break;
    }
    assert.equal(rollout.status, 'active');
    assert.equal(rollout.deliveryRetry.validationFailures, failure);
    // A pass with the write gate closed reads nothing and keeps the count of validation failures.
    advance();
    connection('disconnected');
    await f.worker.rings();
    const gated = f.store.get('rollout', 'r');
    assert.equal(reads, failure);
    assert.equal(gated.status, 'active');
    assert.equal(gated.deliveryRetry.code, 'WRITE_CONNECTION_WAIT');
    assert.equal(gated.deliveryRetry.validationFailures, failure);
    connection(undefined);
    advance();
  }
  assert.equal(f.graph.writes.length, 0);
});

test('item 12: a ring with an unconfirmed write skips validation and never pauses on validation failures', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T08:00:00Z') });
  const { revisionHash } = await import('../server/package-revisions.js');
  const unavailable = () => Object.assign(Error('Graph 503 service unavailable'), { status: 503 });
  const pendingFixture = () => {
    const f = fixture(t, [ring()]);
    f.worker.deployment = { locks: new ApplicationLocks(), assertLifecycleAvailable: () => {} };
    const [body] = rolloutAssignmentBodies(f.rollout, 0);
    f.store.put('rollout', {
      ...f.rollout,
      rings: [
        {
          ...f.rollout.rings[0],
          assignmentPending: {
            at: new Date().toISOString(),
            target: revisionHash([body.intent, body.target]),
            includes: true,
            body,
          },
        },
      ],
    });
    return f;
  };
  const f = pendingFixture();
  let reads = 0;
  f.graph.validateGroups = async () => {
    reads++;
    throw unavailable();
  };
  for (let pass = 0; pass < 8; pass++) {
    await f.worker.rings();
    t.mock.timers.tick(16 * 60_000);
  }
  // Its targets were validated before the write: validation is not read again, and the locked
  // path settles the unconfirmed write instead of pausing the ring.
  assert.equal(reads, 0);
  const settled = f.store.get('rollout', 'r');
  assert.notEqual(settled.status, 'paused');
  assert.notEqual(settled.rings[0].status, 'error');
  assert.equal(settled.rings[0].assignmentPending, undefined);
  // Backstop: a validation failure while the write is unconfirmed defers without counting.
  const backstop = pendingFixture();
  for (let failure = 0; failure < 8; failure++)
    backstop.worker.validationRetry('r', 0, unavailable());
  const rollout = backstop.store.get('rollout', 'r');
  assert.equal(rollout.status, 'active');
  assert.equal(rollout.deliveryRetry.validationFailures, undefined);
  assert.equal(rollout.deliveryRetry.attempts, 0);
  assert.equal(rollout.deliveryRetry.notBefore, new Date(Date.now() + 60_000).toISOString());
});

for (const [scenario, code] of [
  ['disconnected', 'WRITE_CONNECTION_WAIT'],
  ['directory changed', 'WRITE_DIRECTORY_REVIEW'],
])
  test(`item 12: a ring due while the write gate is closed (${scenario}) reads nothing from Graph and waits`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T08:00:00Z') });
    const store = new Store(':memory:', { now: () => Date.now() });
    t.after(() => store.close());
    const reviewed = randomUUID();
    const tenant = store.put('tenant', {
      id: 'gate',
      name: 'Gate',
      directoryId: reviewed,
      ...(scenario === 'disconnected' ? { connectionStatus: 'disconnected' } : {}),
    });
    const graph = new FakeDeploymentGraph();
    const app = graph.add(tenant.id);
    const worker = new Worker(store, graph, '', '');
    store.put('rollout', {
      id: 'r',
      tenantId: tenant.id,
      appId: app.id,
      version: '2',
      status: 'active',
      directoryId: reviewed,
      createdAt: new Date().toISOString(),
      rings: ringsSchema.parse([ring()]).map((r) => ({ ...r, status: 'pending' })),
    });
    if (scenario === 'directory changed')
      store.put('tenant', {
        ...tenant,
        directoryId: randomUUID(),
        directoryChangedAt: new Date().toISOString(),
      });
    let reads = 0;
    graph.validateGroups = async () => {
      reads++;
      throw Object.assign(Error('Graph 404: group not found'), { status: 404 });
    };
    await worker.rings();
    const rollout = store.get('rollout', 'r');
    assert.equal(reads, 0);
    assert.equal(rollout.status, 'active');
    assert.equal(rollout.rings[0].status, 'pending');
    assert.equal(rollout.deliveryRetry?.code, code);
    assert.equal(graph.writes.length, 0);
  });
