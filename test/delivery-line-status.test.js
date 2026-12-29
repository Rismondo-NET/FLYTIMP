import assert from 'node:assert/strict';
import test from 'node:test';
import { assignmentBody, discoveryKey } from '../server/domain.js';
import { revisionHash } from '../server/package-revisions.js';
import { readLineStatuses, recordLineObservations } from '../server/line-status.js';
import { Store } from '../server/store.js';
import { updateStalls } from '../server/update-stalls.js';
import {
  assertIntuneWrite,
  assertNewerRingAssignments,
  highestPublishedVersion,
} from '../server/write-gate.js';
import { storedAssignmentStatus } from '../server/assignment-evidence.js';
import { Worker } from '../server/worker.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { Inventory } from '../server/inventory.js';
import { NOW, ago, fixture } from './update-stalls-fixture.js';

for (const fresh of [true, false])
  test(
    fresh
      ? 'a fresh assignment read overrides a cancelled rollout when checking version order'
      : 'an empty report collected 30 minutes ago cannot override a pilot written one minute ago',
    (t) => {
      const { store, tenant, recipe, sub } = fixture(t);
      const old = store.get('publication', 'a:profile:old');
      store.put('subscription', { ...sub, assignmentMode: 'direct' });
      const publications = [
        store.put('publication', { ...old, version: '2.0' }),
        store.put('publication', { ...old, id: 'newest', appId: 'newest', version: '4.0' }),
      ];
      store.put('rollout', {
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        recipeId: recipe.id,
        appId: 'newest',
        version: '4.0',
        status: fresh ? 'cancelled' : 'active',
        rings: [{ status: 'assigned', assignedAt: fresh ? ago(2) : ago(1 / 60) }],
      });
      for (const [index, publication] of publications.entries())
        store.put('deploymentTelemetry', {
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          id: JSON.stringify([tenant.id, publication.appId]),
          appId: publication.appId,
          startedAt: fresh ? ago(0) : ago(0.5),
          collectedAt: fresh ? ago(0) : ago(0.5),
          assignments: {
            complete: true,
            rows:
              index === 0
                ? [{ target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' } }]
                : [],
          },
        });
      const worker = new Worker(store, new FakeDeploymentGraph(), '', '', undefined, {
        now: () => NOW,
      });
      assert.equal(
        highestPublishedVersion(store, tenant, recipe.id, false).version,
        fresh ? '2.0' : '4.0',
      );
      assert.equal(worker.sourceVersionRegressed(tenant, recipe.id, '3.0').size, fresh ? 0 : 1);
    },
  );

test('legacy ring writes with no timestamp stop postponing fresh negative evidence after 48 hours', (t) => {
  const { store, tenant, recipe } = fixture(t);
  const old = store.get('publication', 'a:profile:old');
  store.put('publication', { ...old, version: '2.0', assignmentsInheritedAt: ago(168) });
  const newest = store.put('publication', {
    ...old,
    id: 'legacy-newest',
    appId: 'legacy-newest',
    version: '4.0',
  });
  store.put('rollout', {
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: recipe.id,
    appId: newest.appId,
    version: newest.version,
    createdAt: ago(120),
    status: 'cancelled',
    rings: [{ status: 'assigned' }],
  });
  store.put('deploymentTelemetry', {
    id: JSON.stringify([tenant.id, newest.appId]),
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: newest.appId,
    startedAt: ago(1),
    collectedAt: ago(0.5),
    assignments: { complete: true, rows: [] },
  });
  assert.equal(highestPublishedVersion(store, tenant, recipe.id, false).version, '2.0');
});

test('a late-finishing inventory scan cannot overrule a settled ring write until a fresh scan starts', async (t) => {
  const { store, tenant, recipe } = fixture(t);
  const previous = store.get('publication', 'a:profile:old');
  store.put('publication', { ...previous, version: '2.0', assignmentsInheritedAt: ago(24) });
  const newest = store.put('publication', {
    ...previous,
    id: 'inventory-newest',
    appId: 'inventory-newest',
    version: '4.0',
  });
  let time = NOW - 3600000;
  store.now = () => time;
  store.put('rollout', {
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: recipe.id,
    appId: newest.appId,
    version: newest.version,
    status: 'cancelled',
    rings: [{ status: 'assigned', assignedAt: ago(0.75) }],
  });
  const graph = new FakeDeploymentGraph();
  graph.add(tenant.id, newest.appId).isAssigned = false;
  graph.add(tenant.id, previous.appId).isAssigned = true;
  const list = graph.list.bind(graph);
  graph.list = (customer, path) => {
    time = NOW;
    return list(customer, path);
  };
  const inventory = new Inventory(store, graph, { locks: new Set() });
  await inventory.sync(tenant);
  assert.equal(store.get('inventory', tenant.id).startedAt, ago(1));
  assert.equal(highestPublishedVersion(store, tenant, recipe.id, false).version, '4.0');
  await inventory.sync(tenant);
  assert.equal(highestPublishedVersion(store, tenant, recipe.id, false).version, '2.0');
});

test('a scan started 15 minutes before the v4 direct assignment cannot permit v3', (t) => {
  const { store, tenant, recipe } = fixture(t);
  const older = store.get('publication', 'a:profile:old');
  store.put('publication', { ...older, version: '2.0', assignmentsInheritedAt: ago(24) });
  const newest = store.put('publication', {
    ...older,
    id: 'direct-v4-publication',
    appId: 'direct-v4',
    version: '4.0',
  });
  const assignedAt = ago(73 / 60);
  store.put('job', {
    tenantId: tenant.id,
    kind: 'assign',
    status: 'succeeded',
    finishedAt: assignedAt,
    payload: { recipeId: recipe.id, publicationId: newest.id },
    result: { appId: newest.appId, assignmentIds: ['v4-pilot'] },
  });
  const recordScan = (startedAt) =>
    store.put('inventory', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      checkedAt: ago(0),
      startedAt,
      complete: true,
      apps: [
        { id: older.appId, assignmentKnown: true, assigned: true },
        { id: newest.appId, assignmentKnown: true, assigned: false },
      ],
    });
  recordScan(ago(88 / 60));
  const worker = new Worker(store, new FakeDeploymentGraph(), '', '', undefined, {
    now: () => NOW,
  });
  assert.equal(highestPublishedVersion(store, tenant, recipe.id, false).version, '4.0');
  assert.equal(worker.sourceVersionRegressed(tenant, recipe.id, '3.0').size, 1);
  recordScan(ago(15 / 60));
  assert.equal(highestPublishedVersion(store, tenant, recipe.id, false).version, '2.0');
});

test('a lower assignment waits for an unresolved v4 inclusion and resumes after settled absence', async (t) => {
  const { store, tenant, recipe } = fixture(t);
  const graph = new FakeDeploymentGraph();
  graph.list = async () => {
    throw Error('Graph targets unavailable');
  };
  const lowerApp = store.put('publication', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    appId: 'v3',
    directoryId: tenant.directoryId,
    version: '3.0',
  });
  const draft = store.put('publication', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    appId: 'v4',
    version: '4.0',
    directoryId: tenant.directoryId,
    createdAt: ago(5),
  });
  const ring = {
    target: 'groups',
    intent: 'required',
    groupIds: ['pilot'],
    status: 'pending',
    assignmentStartedAt: ago(1.5),
  };
  const body = assignmentBody('pilot', ring, false, new Date(ring.assignmentStartedAt));
  const pending = store.put('rollout', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    appId: draft.appId,
    publicationId: draft.id,
    version: draft.version,
    directoryId: tenant.directoryId,
    createdAt: ago(3),
    status: 'active',
    rings: [
      {
        ...ring,
        assignmentIntendedAt: ago(1.5),
        assignmentPending: {
          at: ago(1.5),
          target: revisionHash([body.intent, body.target]),
          includes: true,
        },
        assignmentIds: [],
      },
    ],
  });
  const check = () => assertNewerRingAssignments(store, graph, tenant, lowerApp.appId);
  const checkConfirmed = () =>
    assertIntuneWrite(store, tenant, {
      directoryId: tenant.directoryId,
      recipeId: recipe.id,
      version: '3.0',
      updatesOnly: false,
    });
  await assert.rejects(check, { code: 'DELIVERY_DEFERRED' });
  const report = (start, rows) =>
    store.put('deploymentTelemetry', {
      id: JSON.stringify([tenant.id, draft.appId]),
      tenantId: tenant.id,
      appId: draft.appId,
      directoryId: tenant.directoryId,
      startedAt: ago(start),
      collectedAt: ago(0),
      assignments: { complete: true, rows },
    });
  report(2.5, []);
  await assert.rejects(check, { code: 'DELIVERY_DEFERRED' });
  report(1, []);
  await assert.rejects(
    check,
    { code: 'DELIVERY_DEFERRED' },
    'a report is not a target reconciliation',
  );
  store.put('rollout', {
    ...pending,
    rings: [
      { ...pending.rings[0], assignmentPending: undefined, assignmentConfirmedAbsentAt: ago(0) },
    ],
  });
  await assert.doesNotReject(check);
  const lower = store.put('job', {
    tenantId: tenant.id,
    kind: 'assign',
    status: 'succeeded',
    payload: { recipeId: recipe.id },
    finishedAt: ago(0),
  });
  await assert.doesNotReject(check, 'a lower write must not reopen settled absence');
  store.remove('job', lower.id);
  store.put('rollout', pending);
  report(1, [
    {
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget' },
    },
  ]);
  await assert.rejects(check, { code: 'DELIVERY_DEFERRED' });
  store.put('rollout', {
    ...pending,
    rings: [{ status: 'assigned', assignmentIds: ['pilot'], assignedAt: ago(0) }],
  });
  assert.throws(checkConfirmed, { code: 'WRITE_VERSION_OBSOLETE' });
});

for (const missing of [true, false])
  test(`a later-finishing ${missing ? 'roster omission' : 'negative inventory row'} cannot defeat an overlapping positive report`, (t) => {
    const { store, tenant, recipe } = fixture(t);
    const seen = store.get('publication', 'a:profile:old');
    store.put('deploymentTelemetry', {
      id: JSON.stringify([tenant.id, seen.appId]),
      tenantId: tenant.id,
      appId: seen.appId,
      directoryId: tenant.directoryId,
      startedAt: ago(2),
      collectedAt: ago(1),
      assignments: {
        complete: true,
        rows: [
          {
            intent: 'required',
            target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
          },
        ],
      },
    });
    if (missing)
      store.put('publication', {
        tenantId: tenant.id,
        recipeId: recipe.id,
        appId: 'other',
        createdAt: ago(5),
      });
    const inventory = (start) =>
      store.put('inventory', {
        id: tenant.id,
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        complete: true,
        startedAt: ago(start),
        checkedAt: ago(0),
        apps: missing
          ? [{ id: 'other', assigned: true, assignmentKnown: true }]
          : [{ id: seen.appId, assigned: false, assignmentKnown: true }],
      });
    inventory(1.5);
    assert.equal(storedAssignmentStatus(store, tenant, NOW)(seen), true);
    inventory(0.5);
    assert.equal(storedAssignmentStatus(store, tenant, NOW)(seen), false);
  });

test('a companion-protected Available installation stays current in Company Portal', (t) => {
  const f = fixture(t);
  const available = f.store.get('publication', 'a:profile:old');
  f.store.put('publication', { ...available, assignmentsInheritedAt: ago(180) });
  f.store.put('publication', {
    ...available,
    id: 'update-companion',
    appId: 'update-companion-app',
    updatesOnly: true,
    companionSourcePublicationId: available.id,
    version: f.release.version,
    assignmentsInheritedAt: ago(1),
  });
  f.store.put('subscription', {
    ...f.sub,
    assignmentMode: 'inherit',
    inheritanceSources: { update: 'update-companion' },
    updateCompanion: { sourcePublicationId: available.id },
  });
  const lines = readLineStatuses(f.store, f.tenant).profile;
  const install = lines.find((line) => line.purpose === 'install');
  assert.equal(install.state, 'current');
  assert.equal(install.behindSince, null);
  assert.match(
    install.reason,
    /Available in Company Portal; installed copies are updated by the companion/,
  );
  assert.equal(lines.find((line) => line.purpose === 'update').assignedVersion, f.release.version);
});

test('the console and watchdog use the assigned version even when Intune has a later upload', (t) => {
  const f = fixture(t);
  const previous = f.store.get('publication', 'a:profile:old');
  f.store.put('publication', { ...previous, assignmentsInheritedAt: ago(180) });
  f.store.put('publication', {
    ...previous,
    id: 'new-upload',
    appId: 'new-app',
    createdAt: ago(1),
    version: '2.0',
    assignmentsInheritedAt: undefined,
  });
  f.store.put('subscription', { ...f.sub, assignmentMode: 'direct' });
  f.store.put('rollout', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    appId: 'new-app',
    status: 'active',
    rings: [{ status: 'pending' }],
  });
  f.store.put('rollout', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: 'another-profile',
    appId: 'new-app',
    status: 'completed',
    rings: [{ status: 'assigned' }],
  });
  const fact = readLineStatuses(f.store, f.tenant).profile[0];
  assert.equal(fact.intuneVersion, '2.0');
  assert.equal(
    fact.assignedVersion,
    highestPublishedVersion(f.store, f.tenant, 'profile', false).version,
  );
  assert.equal(fact.assignedVersion, '1.0');
  assert.equal(fact.behindSince, ago(72));
  assert.deepEqual(updateStalls(f.store, f.tenant).stalls[0].lines, [
    { updatesOnly: false, label: 'Installation app', version: fact.assignedVersion },
  ]);
});

test('a saved observation preserves uninterrupted lag across releases and history pruning', (t) => {
  const f = fixture(t);
  const old = f.store.get('publication', 'a:profile:old');
  f.store.put('publication', { ...old, assignmentsInheritedAt: ago(180) });
  f.store.put('subscription', { ...f.sub, assignmentMode: 'direct' });
  const observe = (version) =>
    f.store.transaction(() => {
      const release = {
        ...f.release,
        version,
        checkedAt: ago(0),
        discoveryKey: discoveryKey(f.recipe),
      };
      recordLineObservations(f.store, f.tenant, release);
      return f.store.put('release', release);
    });
  observe('3.0');
  f.store.remove('job', f.job.id);
  const reopened = new Store(f.store.file, { now: f.store.now });
  try {
    assert.equal(readLineStatuses(reopened, f.tenant).profile[0].behindSince, ago(72));
  } finally {
    reopened.close();
  }
  f.store.put('publication', { ...old, version: '3.0', assignmentsInheritedAt: ago(0) });
  assert.equal(readLineStatuses(f.store, f.tenant).profile[0].behindSince, null);
  observe('4.0');
  assert.equal(readLineStatuses(f.store, f.tenant).profile[0].behindSince, ago(0));
});

test('a recently caught-up upload gets its own grace period while older assignments stay behind', (t) => {
  const f = fixture(t);
  const old = f.store.get('publication', 'a:profile:old');
  f.store.put('publication', { ...old, assignmentsInheritedAt: ago(190) });
  f.store.put('publication', {
    ...old,
    id: 'latest-configured',
    appId: 'latest-configured',
    version: '1.9',
    createdAt: ago(30),
    configurationStatus: 'completed',
    assignmentsInheritedAt: undefined,
  });
  f.store.put('job', { ...f.job, result: { version: '1.1' } });
  const [fact] = readLineStatuses(f.store, f.tenant).profile;
  assert.equal(fact.assignedVersion, '1.0');
  assert.equal(fact.intuneVersion, '1.9');
  assert.equal(fact.behindSince, ago(72));
  assert.deepEqual(updateStalls(f.store, f.tenant).stalls, []);
  assert.equal(updateStalls(f.store, f.tenant, { now: Date.parse(ago(-47)) }).stalls.length, 0);
  assert.equal(
    updateStalls(f.store, f.tenant, { now: Date.parse(ago(-48)) }).stalls[0].since,
    ago(1),
  );
});

test('a stale write refusal and a refusal for a delivered version leave a current line current', (t) => {
  const f = fixture(t);
  f.store.put('subscription', { ...f.sub, assignmentMode: 'rings' });
  const old = f.store.get('publication', 'a:profile:old');
  f.store.put('publication', { ...old, version: '2.0', assignmentsInheritedAt: ago(5) });
  const refusal = f.jobRow({
    kind: 'assign',
    code: 'WRITE_POLICY_CANCELLED',
    error: 'Automatic update policy changed.',
    payload: { recipeId: f.recipe.id, publicationId: 'older-publication' },
    finishedAt: ago(400),
  });
  assert.equal(readLineStatuses(f.store, f.tenant).profile[0].state, 'current');
  f.store.put('job', {
    ...refusal,
    payload: { ...refusal.payload, publicationId: old.id },
    finishedAt: ago(0),
  });
  assert.equal(readLineStatuses(f.store, f.tenant).profile[0].state, 'current');
});

test('manual and non-numeric vendor releases do not imply a delivery hold', (t) => {
  const f = fixture(t);
  const old = f.store.get('publication', 'a:profile:old');
  f.store.put('subscription', { ...f.sub, enabled: false });
  f.store.put('publication', { ...old, assignmentsInheritedAt: ago(199) });
  f.store.put('recipe', { ...f.recipe, source: 'manual' });
  f.store.remove('release', f.release.id);
  assert.equal(readLineStatuses(f.store, f.tenant).profile[0].state, 'current');
  f.store.put('recipe', f.recipe);
  f.store.put('release', { ...f.release, version: '2026 Preview' });
  const [line] = readLineStatuses(f.store, f.tenant).profile;
  assert.equal(line.state, 'current');
  assert.match(line.reason, /vendor version not tracked/i);
});

test('approval and assignment errors hold the addressed line and name the stage', (t) => {
  const f = fixture(t);
  const current = f.store.put('rollout', {
    id: 'rollout',
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    directoryId: f.tenant.directoryId,
    createdAt: ago(8),
    version: '2.0',
    status: 'active',
    updatesOnly: false,
    rings: [{ name: 'Pilot', status: 'pending', delayHours: 0, requireApproval: true }],
  });
  let line = readLineStatuses(f.store, f.tenant).profile[0];
  assert.equal(line.state, 'held');
  assert.match(line.reason, /Pilot.*approval/);
  f.store.put('rollout', {
    ...current,
    status: 'paused',
    rings: [{ ...current.rings[0], status: 'error', error: 'Assignment denied.' }],
  });
  line = readLineStatuses(f.store, f.tenant).profile[0];
  assert.equal(line.state, 'held');
  assert.match(line.reason, /Pilot.*Assignment denied/);
});
