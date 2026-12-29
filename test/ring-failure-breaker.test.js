import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { Attention } from '../server/attention.js';
import { DeviceReporting, reportTime } from '../server/device-reporting.js';
import { ringsSchema } from '../server/domain.js';
import { Graph } from '../server/graph.js';
import { createApplication } from '../server/index.js';
import {
  newReportReading,
  publicRollout,
  ringBreakerEvidence,
  resumeRingBreaker,
} from '../server/ring-failure-breaker.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { assertIntuneWrite, highestPublishedVersion } from '../server/write-gate.js';
import { deviceReportingFixture, reportingAppId } from './device-reporting-fixture.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { tempDir } from './temp.js';

test('every rollout creation site explicitly sets the breaker default and the reading of device times', () => {
  const server = new URL('../server/', import.meta.url);
  let creations = 0;
  for (const file of readdirSync(server).filter((name) => name.endsWith('.js'))) {
    const source = readFileSync(new URL(file, server), 'utf8');
    for (const [creation] of source.matchAll(
      /\.put\('rollout', \{\s*tenantId:[\s\S]*?\n\s*\}\)/g,
    )) {
      assert.match(creation, /failureBreaker(?:,|:\s*(?:true|restart\s*\?))/, file);
      assert.match(
        creation,
        /reportTimes:\s*(?:restart\s*\? restart\.reportTimes\s*: )?newReport/,
        file,
      );
      creations++;
    }
    if (file === 'index.js')
      assert.match(source, /failureBreaker,\s*reportTimes: newReportReading\(.*\),\s*createdAt:/);
  }
  assert.equal(creations, 4);
});

const assignedAt = '2026-11-24T12:00:00.000Z';
const now = Date.parse('2026-11-26T12:00:00.000Z');
const tenant = { id: 'customer', directoryId: 'directory' };
const rollout = {
  appId: 'app',
  directoryId: tenant.directoryId,
  version: '2.0',
  failureBreaker: true,
  rings: [{ status: 'assigned', assignedAt }, { status: 'pending' }],
};
const evaluate = (failed, total, current = rollout, complete = true) =>
  ringBreakerEvidence(
    current,
    tenant,
    {
      appId: 'app',
      directoryId: tenant.directoryId,
      requiredVersion: rollout.version,
      collectedAt: new Date(now).toISOString(),
      devices: {
        complete,
        rows: Array.from({ length: total }, (_, i) => ({
          deviceId: String(i),
          reportedAt: '2026-11-25T12:00:00.000Z',
          state: i < failed ? 'failed' : 'installed',
        })),
      },
    },
    now,
  );

test('the breaker trips at the greater of three devices and ten percent', () => {
  assert.equal(evaluate(3, 20).state, 'tripped');
  assert.equal(evaluate(4, 41).state, 'complete');
  assert.equal(evaluate(5, 41).state, 'tripped');
});

test('missing and incomplete reports cannot trip the breaker', () => {
  assert.equal(evaluate(0, 0).state, 'no-data');
  assert.equal(evaluate(2, 2).state, 'no-data');
  assert.equal(evaluate(5, 5, rollout, false).state, 'no-data');
});

test('legacy rollouts have the breaker off', () => {
  assert.equal(evaluate(3, 3, { ...rollout, failureBreaker: undefined }), undefined);
});

test('the breaker counts fresh failures for devices that reported success before assignment', () => {
  const report = (reportedAt, state) => ({
    appId: rollout.appId,
    directoryId: tenant.directoryId,
    requiredVersion: rollout.version,
    collectedAt: reportedAt,
    devices: {
      complete: true,
      rows: Array.from({ length: 10 }, (_, index) => ({
        deviceId: String(index),
        requiredVersion: rollout.version,
        reportedAt,
        state: typeof state === 'function' ? state(index) : state,
      })),
    },
  });
  const before = '2026-11-24T11:00:00.000Z';
  const baseline = report(before, (index) => (index === 0 ? 'unknown' : 'installed'));
  baseline.devices.rows[0].rawReportState = 'S2';
  const initial = ringBreakerEvidence(
    { ...rollout, rings: [{ status: 'pending' }, rollout.rings[1]] },
    tenant,
    baseline,
    Date.parse(before),
  );
  const after = '2026-11-25T12:00:00.000Z';
  const latest = report(after, 'failed');
  Object.assign(latest.devices.rows[0], { state: 'unknown', rawReportState: 'S2' });
  latest.devices.rows.push({
    ...latest.devices.rows[9],
    state: 'installed',
    reportedAt: '2026-11-25T11:00:00.000Z',
  });
  const evidence = ringBreakerEvidence(
    { ...rollout, breakerEvidence: initial },
    tenant,
    latest,
    Date.parse(after),
  );
  assert.equal(evidence.state, 'tripped');
  assert.equal(evidence.reported, 9);
  assert.equal(evidence.failed, 9);
  assert.ok(!evidence.failedDeviceIds.includes('0'));
});

test('three rings do not count pre-existing failures again after acknowledgement', () => {
  const start = Date.parse(assignedAt);
  const hour = (hours) => new Date(start + hours * 3600000).toISOString();
  const sample = (rowHour, collectedHour, devices) => ({
    appId: rollout.appId,
    directoryId: tenant.directoryId,
    requiredVersion: rollout.version,
    collectedAt: hour(collectedHour),
    devices: {
      complete: true,
      rows: devices.map(([deviceId, state]) => ({
        deviceId,
        state,
        reportedAt: hour(rowHour),
      })),
    },
  });
  const oldFailures = ['f1', 'f2', 'f3'].map((id) => [id, 'failed']);
  const earlySuccesses = ['s1', 's2', 's3'].map((id) => [id, 'installed']);
  const threeRings = { ...rollout, rings: [...rollout.rings, { status: 'pending' }] };
  const first = sample(8, 10, [...oldFailures, ...earlySuccesses]);
  const tripped = ringBreakerEvidence(threeRings, tenant, first, Date.parse(hour(10)));
  assert.equal(tripped.state, 'tripped');
  const resumed = resumeRingBreaker({ ...threeRings, breakerEvidence: tripped });
  assert.equal(
    ringBreakerEvidence(resumed, tenant, first, Date.parse(hour(10))).state,
    'acknowledged',
  );
  assert.deepEqual(resumed.breakerAcknowledgedDeviceIds, ['f1', 'f2', 'f3']);
  const second = {
    ...resumed,
    rings: [resumed.rings[0], { status: 'assigned', assignedAt: hour(12) }, resumed.rings[2]],
  };
  const old = sample(26, 30, [...oldFailures, ...earlySuccesses]);
  const repeat = ringBreakerEvidence(second, tenant, old, Date.parse(hour(30)));
  assert.equal(repeat.state, 'no-data');
  assert.equal(repeat.reported, 0);
  assert.equal(repeat.failed, 0);
  const newFailures = ['n1', 'n2', 'n3'].map((id) => [id, 'failed']);
  const complete = sample(26, 30, [...oldFailures, ...earlySuccesses, ...newFailures]);
  const next = ringBreakerEvidence(second, tenant, complete, Date.parse(hour(30)));
  assert.equal(next.state, 'tripped');
  assert.equal(next.reported, 3);
  assert.equal(next.failed, 3);
});

test('a later or older smaller collection cannot shrink the breaker sample', () => {
  const first = evaluate(3, 5);
  const smaller = (collectedAt) =>
    ringBreakerEvidence(
      { ...rollout, breakerEvidence: first },
      tenant,
      {
        appId: rollout.appId,
        directoryId: tenant.directoryId,
        requiredVersion: rollout.version,
        collectedAt,
        devices: {
          complete: true,
          rows: [{ deviceId: '4', state: 'installed', reportedAt: '2026-11-25T12:00:00Z' }],
        },
      },
      now + 60_000,
    );
  assert.equal(smaller('2026-11-26T11:00:00Z').reported, 5);
  assert.equal(smaller('2026-11-26T12:01:00Z').state, 'tripped');
});

test('the first successful assignment write anchors the stage baseline', () => {
  const slowStage = {
    ...rollout,
    rings: [
      {
        ...rollout.rings[0],
        assignmentFirstWrittenAt: assignedAt,
        assignedAt: '2026-11-25T13:00:00Z',
      },
      rollout.rings[1],
    ],
  };
  assert.equal(evaluate(3, 3, slowStage).state, 'tripped');
});

test('outcomes reported during a partial stage cannot erase its first-write baseline', () => {
  const collect = (reportedAt) => ({
    appId: rollout.appId,
    directoryId: tenant.directoryId,
    requiredVersion: rollout.version,
    collectedAt: reportedAt,
    devices: {
      complete: true,
      rows: ['a', 'b', 'c'].map((deviceId) => ({ deviceId, state: 'failed', reportedAt })),
    },
  });
  const staged = {
    ...rollout,
    rings: [{ status: 'partial', assignmentFirstWrittenAt: assignedAt }, rollout.rings[1]],
  };
  const before = collect('2026-11-24T11:00:00Z');
  const after = collect('2026-11-24T13:00:00Z');
  const initial = ringBreakerEvidence(staged, tenant, before, Date.parse(assignedAt));
  const during = ringBreakerEvidence(
    { ...staged, breakerEvidence: initial },
    tenant,
    after,
    Date.parse(after.collectedAt),
  );
  const complete = {
    ...staged,
    rings: [
      { ...staged.rings[0], status: 'assigned', assignedAt: after.collectedAt },
      staged.rings[1],
    ],
    breakerEvidence: during,
  };
  assert.equal(ringBreakerEvidence(complete, tenant, after, now).reported, 0);
});

test('older collections and outcomes without a version cannot trip the breaker', () => {
  const telemetry = (requiredVersion, reportedAt, state) => ({
    appId: rollout.appId,
    directoryId: tenant.directoryId,
    requiredVersion,
    collectedAt: new Date(now).toISOString(),
    devices: {
      complete: true,
      rows: ['one', 'two', 'three'].map((deviceId) => ({ deviceId, state, reportedAt })),
    },
  });
  const failureDate = '2026-11-25T10:00:00.000Z';
  const unattributed = telemetry(undefined, failureDate, 'failed');
  assert.equal(ringBreakerEvidence(rollout, tenant, unattributed, now).state, 'no-data');
  const success = telemetry(rollout.version, '2026-11-25T12:00:00.000Z', 'installed');
  const latest = ringBreakerEvidence(rollout, tenant, success, now);
  const older = telemetry(rollout.version, failureDate, 'failed');
  const evidence = ringBreakerEvidence({ ...rollout, breakerEvidence: latest }, tenant, older, now);
  assert.equal(evidence.state, 'complete');
  assert.equal(evidence.failed, 0);
});

test('health gates document stage-specific counting and missing-data behavior', () => {
  const guide = readFileSync(new URL('../docs/HEALTH-GATES.md', import.meta.url), 'utf8');
  assert.match(guide, /first dispatches an inclusion assignment/i);
  assert.match(guide, /retains that dispatch time when it reconciles a lost response/i);
  assert.match(guide, /excludes unchanged outcomes, including failures/i);
  assert.match(guide, /missing data neither trips the breaker nor holds the next stage/i);
});

for (const timing of ['before the tick', 'at the write boundary', 'between assignment writes'])
  test(`the scheduler pauses for failures reported ${timing} and resumes once`, async (t) => {
    const clock = () => now;
    const multiTarget = timing === 'between assignment writes';
    const store = new Store(':memory:', { now: clock });
    t.after(() => store.close());
    const graph = new FakeDeploymentGraph(),
      worker = new Worker(store, graph, '', '', undefined, { now: clock });
    worker.deviceReporting = new DeviceReporting(store, graph, { now: clock });
    store.put('tenant', { ...tenant, name: 'Test customer' });
    const app = graph.add(tenant.id, rollout.appId);
    const active = store.put('rollout', {
      ...rollout,
      id: 'rings',
      status: 'active',
      tenantId: tenant.id,
      recipeId: 'recipe',
      createdAt: assignedAt,
      rings: [
        {
          ...rollout.rings[0],
          name: 'Pilot',
          groupIds: ['pilot'],
          target: 'groups',
          intent: 'required',
          delayHours: 0,
        },
        {
          ...rollout.rings[1],
          name: 'Everyone else',
          groupIds: multiTarget ? ['broad-a', 'broad-b'] : [],
          target: multiTarget ? 'groups' : 'allDevices',
          intent: 'required',
          delayHours: 48,
        },
      ],
    });
    graph.now = clock;
    graph.assignments.set(`${tenant.id}:${app.id}`, [
      {
        id: 'existing-pilot',
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'pilot' },
      },
    ]);
    const recordFailures = () =>
      store.put('deploymentTelemetry', {
        id: JSON.stringify([tenant.id, app.id]),
        tenantId: tenant.id,
        appId: app.id,
        directoryId: tenant.directoryId,
        requiredVersion: rollout.version,
        collectedAt: new Date(now).toISOString(),
        devices: {
          complete: true,
          rows: ['one', 'two', 'three'].map((deviceId) => ({
            deviceId,
            state: 'failed',
            reportedAt: '2026-11-25T12:00:00.000Z',
          })),
        },
      });
    if (timing === 'before the tick') recordFailures();
    else if (!multiTarget) {
      const request = graph.request.bind(graph);
      let guarding = false;
      graph.request = async (customer, path, method = 'GET', body, options) => {
        if (method === 'POST' && path.endsWith('/assignments')) guarding = true;
        const response = await request(customer, path, method, body, options);
        if (guarding && method === 'GET' && path.endsWith('/assignments')) {
          guarding = false;
          recordFailures();
        }
        return response;
      };
    } else {
      const ensureAssignment = graph.ensureAssignment.bind(graph);
      graph.ensureAssignment = (...args) => {
        if (graph.writes.length === 1) recordFailures();
        return ensureAssignment(...args);
      };
    }
    await worker.rings();
    const paused = store.get('rollout', active.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.pauseReason, 'failure breaker');
    assert.equal(graph.writes.length, Number(multiTarget));
    const item = new Attention(store, { now: clock })
      .forTenant(tenant.id)
      .find((row) => row.id === 'stage-check:rings');
    assert.deepEqual(item.action, {
      type: 'stopped-update',
      id: 'rings',
      label: 'Review update',
    });
    assert.match(item.title, /fails on 3 of 3 devices that reported$/);
    store.put('rollout', resumeRingBreaker({ ...paused, status: 'active' }));
    await worker.rings();
    await worker.rings();
    const completed = store.get('rollout', active.id);
    assert.equal(completed.status, 'completed');
    assert.equal(Object.hasOwn(completed, 'breakerAcknowledgedDeviceIds'), false);
    assert.deepEqual(completed.breakerEvidence, {
      state: 'acknowledged',
      index: 0,
      failed: 3,
      reported: 3,
      threshold: 3,
    });
    assert.equal(graph.writes.length, multiTarget ? 2 : 1);
  });

test('reports after the window cannot erase the last qualifying in-window failures', () => {
  const first = evaluate(3, 5);
  const time = now + 3600000;
  const late = new Date(time).toISOString();
  const outcome = ringBreakerEvidence(
    { ...rollout, breakerEvidence: first },
    tenant,
    {
      appId: rollout.appId,
      directoryId: tenant.directoryId,
      requiredVersion: rollout.version,
      collectedAt: late,
      devices: {
        complete: true,
        rows: ['0', '1', '2'].map((deviceId) => ({
          deviceId,
          state: 'installed',
          reportedAt: late,
        })),
      },
    },
    time,
  );
  assert.equal(outcome.failed, 3);
  assert.equal(outcome.state, 'tripped');
});

for (const preDispatchFailure of [false, true])
  test(
    preDispatchFailure
      ? 'a failed pre-dispatch read cannot start the breaker window'
      : 'a pilot POST accepted at 10:00 trips the breaker when its lost response is reconciled at 11:00',
    async (t) => {
      const ten = Date.parse('2026-11-24T10:00:00Z');
      let time = ten;
      const clock = () => time;
      const store = new Store(':memory:', { now: clock });
      t.after(() => store.close());
      const graph = new FakeDeploymentGraph();
      graph.now = clock;
      assert.equal(graph.now(), clock(), 'R4.11 the Graph read timestamp uses the breaker clock');
      const worker = new Worker(store, graph, '', '', undefined, { now: clock, random: () => 0 });
      worker.deviceReporting = new DeviceReporting(store, graph, { now: clock });
      store.put('tenant', tenant);
      graph.add(tenant.id, rollout.appId);
      const active = store.put('rollout', {
        ...rollout,
        id: 'lost-pilot',
        tenantId: tenant.id,
        status: 'active',
        createdAt: new Date(ten).toISOString(),
        rings: [
          {
            name: 'Pilot',
            status: 'pending',
            target: 'groups',
            groupIds: ['pilot'],
            intent: 'required',
            delayHours: 0,
          },
          {
            name: 'Broad',
            status: 'pending',
            target: 'allDevices',
            groupIds: [],
            intent: 'required',
            delayHours: 0,
          },
        ],
      });
      const ensure = graph.ensureAssignment.bind(graph);
      let lost = false;
      if (preDispatchFailure) {
        const request = graph.request.bind(graph);
        graph.request = async (tenant, path, method, body, options) => {
          if (method === 'POST' && !lost) {
            lost = true;
            throw Object.assign(Error('Pre-dispatch token acquisition failed'), { status: 503 });
          }
          return request(tenant, path, method, body, options);
        };
      }
      graph.ensureAssignment = async (...args) => {
        const accepted = await ensure(...args);
        if (!lost) {
          lost = true;
          throw Object.assign(Error('Lost assignment response'), { status: 503 });
        }
        return accepted;
      };
      await worker.rings();
      assert.equal(graph.writes.length, Number(!preDispatchFailure));
      const interrupted = store.get('rollout', active.id);
      assert.ok(!interrupted.rings[0].assignmentIds?.length);
      if (preDispatchFailure) assert.equal(interrupted.rings[0].assignmentIntendedAt, undefined);
      time += 3600000;
      store.put('deploymentTelemetry', {
        id: JSON.stringify([tenant.id, rollout.appId]),
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        appId: rollout.appId,
        requiredVersion: rollout.version,
        collectedAt: new Date(time).toISOString(),
        devices: {
          complete: true,
          rows: ['one', 'two', 'three'].map((deviceId) => ({
            deviceId,
            state: 'failed',
            reportedAt: '2026-11-24T10:30:00Z',
          })),
        },
      });
      await worker.rings();
      await worker.rings();
      const paused = store.get('rollout', active.id);
      if (preDispatchFailure) {
        assert.equal(paused.rings[0].assignmentIntendedAt, new Date(time).toISOString());
        assert.equal(paused.status, 'completed');
        return;
      }
      assert.equal(paused.status, 'paused');
      assert.equal(paused.breakerEvidence.state, 'tripped');
      assert.equal(paused.rings[0].assignmentIntendedAt, new Date(ten).toISOString());
      assert.equal(paused.rings[1].status, 'pending');
      assert.equal(graph.writes.length, 1);
    },
  );

test('a cancelled rollout retains the breaker counts and drops all per-device evidence', (t) => {
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  const trip = evaluate(3, 5);
  const paused = store.put('rollout', {
    ...rollout,
    status: 'paused',
    pauseReason: 'failure breaker',
    breakerEvidence: trip,
    breakerAcknowledgedDeviceIds: ['earlier-device'],
  });
  assert.deepEqual(store.get('rollout', paused.id).breakerEvidence, trip);
  store.put('rollout', { ...paused, status: 'cancelled' });
  const cancelled = store.get('rollout', paused.id);
  assert.equal(Object.hasOwn(cancelled, 'breakerAcknowledgedDeviceIds'), false);
  assert.deepEqual(cancelled.breakerEvidence, {
    state: 'tripped',
    index: 0,
    failed: 3,
    reported: 5,
    threshold: 3,
  });
});

const minute = 60_000;
const hour = 60 * minute;

function stagedAssignment(t, { exclusions = [], delayHours = 0, pilot = 'pilot' } = {}) {
  let time = Date.parse('2026-11-24T09:13:00Z');
  const clock = () => time;
  const store = new Store(':memory:', { now: clock });
  t.after(() => store.close());
  const graph = new FakeDeploymentGraph();
  graph.now = clock;
  graph.sleep = async () => {};
  const worker = new Worker(store, graph, '', '', undefined, { now: clock, random: () => 0 });
  worker.deviceReporting = new DeviceReporting(store, graph, { now: clock });
  store.put('tenant', tenant);
  graph.add(tenant.id, rollout.appId);
  const active = store.put('rollout', {
    ...rollout,
    id: 'target-recovery',
    tenantId: tenant.id,
    recipeId: 'recipe',
    version: '4.0',
    status: 'active',
    createdAt: new Date(clock()).toISOString(),
    rings: [
      {
        name: 'Pilot',
        status: 'pending',
        target: 'groups',
        groupIds: [pilot],
        requireApproval: false,
        deadlineDays: 0,
        excludeGroupIds: exclusions,
        intent: 'required',
        delayHours: 0,
      },
      {
        name: 'Broad',
        status: 'pending',
        target: 'allDevices',
        groupIds: [],
        intent: 'required',
        delayHours,
        requireApproval: false,
        deadlineDays: 0,
        excludeGroupIds: [],
      },
    ],
  });
  const load = () => store.get('rollout', active.id);
  return { store, graph, worker, clock, load, advance: (ms) => (time += ms) };
}

function loseTargetPost(graph, matches, failure) {
  const request = graph.request.bind(graph);
  let sent = false;
  graph.request = async (tenant, path, method, body, options) => {
    if (method === 'POST' && !sent && matches(body)) {
      await options.beforeWrite();
      await options.afterAssignmentGuard?.();
      sent = true;
      options.onDispatch();
      throw Object.assign(Error('POST dispatched but the target was not created'), failure);
    }
    return request(tenant, path, method, body, options);
  };
}

function olderRollout(f) {
  const higher = f.load();
  const pub = f.store.put('publication', {
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: higher.recipeId,
    appId: higher.appId,
    version: higher.version,
    createdAt: higher.createdAt,
  });
  f.store.put('rollout', { ...higher, publicationId: pub.id });
  const app = f.graph.add(tenant.id, 'lower-app');
  const rings = [
    {
      name: 'Lower',
      target: 'groups',
      intent: 'required',
      groupIds: ['22222222-2222-4222-8222-222222222222'],
      excludeGroupIds: [],
      delayHours: 0,
      requireApproval: false,
      deadlineDays: 0,
    },
  ];
  f.store.put('subscription', {
    id: `${tenant.id}:${higher.recipeId}`,
    recipeId: higher.recipeId,
    assignmentMode: 'rings',
    rings,
    tenantId: tenant.id,
    enabled: true,
    autoPublish: true,
  });
  const lower = f.store.put('rollout', {
    ...higher,
    id: 'lower-rollout',
    appId: app.id,
    publicationId: undefined,
    version: '3.0',
    updatesOnly: false,
    status: 'active',
    deliveryRetry: undefined,
    rings: [{ ...rings[0], status: 'pending' }],
  });
  return () => f.store.get('rollout', lower.id);
}

for (const reportAvailable of [true, false])
  test(`cancelled v4 exclusion ${reportAvailable ? 'with an exclusion-only report' : 'with only the inventory flag'} lets v3 write`, async (t) => {
    const f = stagedAssignment(t, { exclusions: ['excluded'] });
    loseTargetPost(f.graph, (body) => body.target.groupId === 'pilot', { status: 502 });
    await f.worker.rings();
    const lower = olderRollout(f);
    f.store.put('rollout', { ...f.load(), status: 'cancelled' });
    f.advance(31 * minute);
    const now = new Date(f.clock()).toISOString();
    const rows = f.graph.assignments.get(`${tenant.id}:${rollout.appId}`);
    assert.equal(rows.length, 1);
    f.store.put('inventory', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      startedAt: now,
      checkedAt: now,
      complete: true,
      apps: [{ id: rollout.appId, assignmentKnown: true, assigned: true }],
    });
    if (reportAvailable)
      f.store.put('deploymentTelemetry', {
        id: JSON.stringify([tenant.id, rollout.appId]),
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        appId: rollout.appId,
        startedAt: now,
        collectedAt: now,
        assignments: { complete: true, rows },
      });
    await f.worker.rings();
    assert.equal(lower().status, 'completed', lower().code);
    assert.deepEqual(
      f.graph.writes.map((row) => row.id),
      [rollout.appId, 'lower-app'],
    );
  });

function loseAcceptedPilotResponse(f, group = 'pilot') {
  const request = f.graph.request.bind(f.graph);
  let unreadable = false;
  let accepted = false;
  f.graph.request = async (tenant, path, method = 'GET', body, options) => {
    if (method === 'GET' && path.includes(`/${rollout.appId}/assignments`) && unreadable)
      throw Object.assign(Error('Assignment list unavailable'), { status: 503 });
    if (method === 'POST' && body.target.groupId === group && !accepted) {
      await request(tenant, path, method, body, options);
      accepted = true;
      unreadable = true;
      throw Object.assign(Error('Accepted Pilot response was lost'), { status: 503 });
    }
    return request(tenant, path, method, body, options);
  };
  return () => {
    unreadable = false;
  };
}

test('a cancelled v4 still protects its lost Pilot until a settled read confirms removal', async (t) => {
  const f = stagedAssignment(t);
  const readable = loseAcceptedPilotResponse(f);
  await f.worker.rings();
  f.advance(123 * minute);
  await f.worker.rings();
  assert.equal(f.load().rings[0].status, 'error');
  f.store.put('rollout', { ...f.load(), status: 'cancelled' });
  const lower = olderRollout(f);
  await f.worker.rings();
  assert.equal(lower().deliveryRetry?.code, 'DELIVERY_DEFERRED');
  readable();
  f.advance(minute);
  await f.worker.rings();
  assert.equal(lower().code, 'WRITE_VERSION_OBSOLETE');
  assert.equal(f.load().rings[0].assignmentPending, undefined);
  assert.ok(f.load().rings[0].assignmentReconciled?.row.id);
  assert.equal(f.graph.writes.length, 1);
  f.graph.assignments.set(`${tenant.id}:${rollout.appId}`, []);
  const next = olderRollout(f);
  await f.worker.rings();
  assert.equal(next().status, 'completed', next().code);
  assert.ok(f.load().rings[0].assignmentConfirmedAbsentAt);
  assert.equal(f.graph.writes.length, 2);
});

function higherInventory(f, assignments) {
  const now = new Date(f.clock()).toISOString();
  f.store.put('inventory', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    startedAt: now,
    checkedAt: now,
    complete: true,
    apps: [{ id: rollout.appId, assignmentKnown: true, assigned: true, assignments }],
  });
}

test('inventory on days 1, 5 and 14 cannot turn a lost v4 exclusion into a holder', async (t) => {
  const f = stagedAssignment(t, { exclusions: ['excluded'] });
  loseAcceptedPilotResponse(f, 'excluded');
  await f.worker.rings();
  assert.equal(f.load().rings[0].assignmentPending?.includes, false);
  f.store.put('rollout', { ...f.load(), status: 'cancelled' });
  const lower = olderRollout(f);
  for (const days of [1, 4, 9]) {
    f.advance(days * 24 * hour);
    higherInventory(f);
    assert.equal(highestPublishedVersion(f.store, tenant, 'recipe', false), undefined);
  }
  await f.worker.rings();
  assert.equal(lower().status, 'completed', lower().code);
});

test('a later Intune inclusion in inventory makes v4 the holder despite its recorded exclusion', async (t) => {
  const f = stagedAssignment(t, { exclusions: ['excluded'] });
  loseTargetPost(f.graph, (body) => body.target.groupId === 'pilot', { status: 502 });
  await f.worker.rings();
  f.store.put('rollout', { ...f.load(), status: 'cancelled' });
  const lower = olderRollout(f);
  f.advance(24 * hour);
  const rows = f.graph.assignments.get(`${tenant.id}:${rollout.appId}`);
  rows.push({
    id: 'later-inclusion',
    intent: 'required',
    target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'external' },
  });
  higherInventory(f, { complete: true, rows });
  await f.worker.rings();
  assert.equal(lower().code, 'WRITE_VERSION_OBSOLETE');
  assert.equal(f.graph.writes.length, 1);
});

for (const present of [true, false])
  test(`v3 waits for an unreadable expired v4 inclusion and ${present ? 'refuses a present target' : 'proceeds after exact absence'}`, async (t) => {
    const f = stagedAssignment(t);
    const readable = loseAcceptedPilotResponse(f);
    await f.worker.rings();
    f.advance(121 * minute);
    await f.worker.rings();
    assert.equal(f.load().rings[0].status, 'error');
    const lower = olderRollout(f);
    await f.worker.rings();
    assert.equal(lower().status, 'active', 'a failed newer read must defer the lower write');
    assert.equal(lower().deliveryRetry?.code, 'DELIVERY_DEFERRED');
    assert.equal(f.graph.writes.length, 1);
    readable();
    if (!present) {
      const rows = f.graph.assignments.get(`${tenant.id}:${rollout.appId}`);
      rows[0].target = {
        ...rows[0].target,
        deviceAndAppManagementAssignmentFilterId: 'other',
        deviceAndAppManagementAssignmentFilterType: 'include',
      };
    }
    f.advance(minute);
    await f.worker.rings();
    assert.equal(lower().status, present ? 'cancelled' : 'completed');
    assert.equal(lower().code, present ? 'WRITE_VERSION_OBSOLETE' : undefined);
    assert.equal(f.load().rings[0].status, 'error', 'retain the newer stage error');
    assert.equal(f.graph.writes.length, present ? 1 : 2);
  });

test('the first scheduler pass after two hours reconciles an accepted Pilot before raising a stage error', async (t) => {
  const f = stagedAssignment(t, { delayHours: 48 });
  const readable = loseAcceptedPilotResponse(f);
  const dispatched = new Date(f.clock()).toISOString();
  await f.worker.rings();
  f.advance(121 * minute);
  readable();
  await f.worker.rings();
  assert.equal(f.load().status, 'active');
  assert.equal(f.load().rings[0].status, 'assigned');
  assert.equal(f.load().rings[0].assignmentFirstWrittenAt, dispatched);
  assert.equal(f.graph.writes.length, 1);
});

test('the Graph transport checks a newly visible higher inclusion before a direct assignment POST', async (t) => {
  const f = stagedAssignment(t);
  const readable = loseAcceptedPilotResponse(f);
  await f.worker.rings();
  f.advance(121 * minute);
  await f.worker.rings();
  const lower = olderRollout(f)();
  readable();
  const expired = f.load();
  f.store.remove('rollout', lower.id);
  f.store.put('publication', {
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: lower.recipeId,
    appId: lower.appId,
    version: lower.version,
    createdAt: lower.createdAt,
  });
  const graph = new Graph('', null, { now: f.clock });
  graph.accessToken = async () => 'fixture-token';
  new Worker(f.store, graph, '', '', undefined, { now: f.clock });
  const live = f.graph.assignments.get(`${tenant.id}:${rollout.appId}`);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([options.method, new URL(url).pathname]);
    assert.equal(options.method, 'GET');
    return Response.json({ value: live });
  });
  // The pending dispatch appears after the direct caller has done its own checks.
  f.store.put('rollout', {
    ...expired,
    rings: expired.rings.map((ring) => ({ ...ring, assignmentPending: undefined })),
  });
  await assert.rejects(
    graph.request(
      tenant,
      `/deviceAppManagement/mobileApps/${lower.appId}/assignments`,
      'POST',
      {
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'lower' },
      },
      {
        beforeWrite: () => {
          f.store.put('rollout', expired);
        },
      },
    ),
    { code: 'WRITE_VERSION_OBSOLETE' },
  );
  assert.deepEqual(requests, [
    ['GET', `/v1.0/deviceAppManagement/mobileApps/${rollout.appId}/assignments`],
  ]);
});

for (const [label, stage, exclusions, failure] of [
  ['stage 0 POST 503 without a publication', 0, [], { status: 503 }],
  ['stage 1 POST 503 alongside Pilot', 1, [], { status: 503 }],
  ['inclusion POST 502 after the exclusion', 0, ['excluded'], { status: 502 }],
  ['network error after inclusion dispatch', 0, ['excluded'], { code: 'GRAPH_NETWORK' }],
  ['timeout after inclusion dispatch', 0, ['excluded'], { code: 'GRAPH_TIMEOUT' }],
])
  test(`two settled target reads retry ${label}`, async (t) => {
    const f = stagedAssignment(t, { exclusions });
    if (stage === 1) await f.worker.rings();
    loseTargetPost(
      f.graph,
      (body) => body.target.groupId === (stage ? undefined : 'pilot'),
      failure,
    );
    const dispatched = new Date(f.clock()).toISOString();
    await f.worker.rings();
    const before = f.graph.writes.length;
    assert.equal(f.load().rings[stage].assignmentPending?.at, dispatched);
    f.advance(29 * minute);
    await f.worker.rings();
    assert.equal(f.graph.writes.length, before, 'a read before settlement must not count');
    f.advance(minute);
    await f.worker.rings();
    assert.equal(f.graph.writes.length, before, 'one complete settled read must not repost');
    f.advance(minute);
    await f.worker.rings();
    assert.ok(f.load().rings[stage].assignmentConfirmedAbsentAt, 'absence must be durable');
    assert.equal(f.load().rings[stage].assignmentPending, undefined);
    assert.equal(f.load().rings[stage].assignmentFirstWrittenAt, dispatched);
    await f.worker.rings();
    assert.equal(f.load().status, 'completed');
    assert.equal(f.graph.writes.length, 2 + exclusions.length);
  });

test('a target that cannot be read raises a visible stage error at two hours', async (t) => {
  const f = stagedAssignment(t, { exclusions: ['excluded'] });
  loseTargetPost(f.graph, (body) => body.target.groupId === 'pilot', { status: 502 });
  await f.worker.rings();
  f.graph.list = async () => {
    throw Object.assign(Error('List unavailable'), { status: 503 });
  };
  f.advance(2 * hour);
  assert.equal(
    assertIntuneWrite(f.store, tenant, {
      directoryId: tenant.directoryId,
      recipeId: 'recipe',
      version: '3.0',
    }),
    tenant.directoryId,
  );
  await f.worker.rings();
  assert.equal(f.load().status, 'paused');
  assert.equal(f.load().rings[0].status, 'error');
  assert.match(f.load().rings[0].error, /could not confirm.*assignment/i);
  assert.ok(
    f.load().rings[0].assignmentPending,
    'the uncertain dispatch must survive the stage error',
  );
  assert.equal(f.graph.writes.length, 1);
});

for (const state of ['unreadable', 'operator pause', 'policy pause', 'breaker pause'])
  test(`expired Pilot absence settles across resumes after ${state}`, async (t) => {
    const pilot = '11111111-1111-4111-8111-111111111111';
    const f = stagedAssignment(t, { delayHours: 48, pilot });
    const password = 'testing password 123';
    const { app } = createApplication({
      dataDir: tempDir('factory-ring-resume-'),
      store: f.store,
      graph: f.graph,
      now: f.clock,
      password,
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}/api`;
      const login = await fetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      assert.equal(login.status, 200);
      const csrf = (await login.json()).csrf;
      const change = async (action) => {
        const response = await fetch(
          base + `/tenants/${tenant.id}/rollouts/${f.load().id}/${action}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              cookie: login.headers.get('set-cookie').split(';')[0],
              'x-csrf-token': csrf,
            },
            body: '{}',
          },
        );
        const result = await response.json();
        assert.equal(response.status, 200, result.error);
      };

      loseTargetPost(f.graph, (body) => body.target.groupId === pilot, { status: 503 });
      const dispatched = new Date(f.clock()).toISOString();
      await f.worker.rings();
      assert.equal(f.load().rings[0].assignmentPending?.at, dispatched);
      const list = f.graph.list.bind(f.graph);
      let policy;
      if (state === 'unreadable') {
        f.graph.list = async () => {
          throw Object.assign(Error('List unavailable'), { status: 503 });
        };
        f.advance(2 * hour);
        for (let i = 0; i < 3; i++) {
          await f.worker.rings();
          assert.equal(f.load().status, 'paused');
          assert.equal(f.load().rings[0].code, 'RING_ASSIGNMENT_UNCONFIRMED');
          await change('resume');
        }
        f.graph.list = list;
      } else {
        if (state === 'operator pause') await change('pause');
        if (state === 'policy pause') {
          policy = f.store.put('subscription', {
            id: `${tenant.id}:recipe`,
            tenantId: tenant.id,
            recipeId: 'recipe',
            enabled: true,
            autoPublish: true,
            paused: true,
            assignmentMode: 'rings',
            rings: ringsSchema.parse(f.load().rings),
          });
          f.store.put('rollout', {
            ...f.load(),
            writePolicy: { id: policy.id, kind: 'subscription' },
          });
        }
        if (state === 'breaker pause')
          f.store.put('rollout', {
            ...f.load(),
            status: 'paused',
            pauseReason: 'failure breaker',
            breakerEvidence: { state: 'tripped', index: 0, failedDeviceIds: ['one'] },
          });
        f.advance(3 * hour);
      }

      await f.worker.rings();
      assert.equal(f.load().rings[0].status, 'pending');
      assert.equal(f.load().rings[0].assignmentPending?.absentReadAt, f.clock());
      assert.equal(f.graph.writes.length, 0);
      if (state === 'operator pause' || state === 'breaker pause')
        assert.equal(f.load().status, 'paused');

      for (let i = 0; i < 2; i++) {
        await change('resume');
        await f.worker.rings();
        assert.equal(f.load().rings[0].status, 'pending');
        assert.equal(f.graph.writes.length, 0, 'same-time reads must not settle the target');
      }
      f.advance(minute);
      if (policy) {
        await f.worker.rings();
        assert.equal(f.load().deliveryRetry?.code, 'WRITE_POLICY_PAUSED');
        assert.equal(f.graph.writes.length, 0);
        f.store.put('subscription', { ...policy, paused: false });
        f.advance(minute);
      }
      await f.worker.rings();
      assert.equal(f.load().rings[0].status, 'assigned');
      assert.equal(f.load().rings[0].assignmentPending, undefined);
      assert.equal(f.load().rings[0].assignmentFirstWrittenAt, dispatched);
      assert.equal(f.graph.writes.length, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

test('superseding a stage preserves the pending target and its confirmed assignments', (t) => {
  const f = stagedAssignment(t);
  const active = f.load();
  const at = new Date(f.clock()).toISOString();
  const superseded = f.store.put('rollout', {
    ...active,
    supersededRings: [
      {
        ...active.rings[0],
        status: 'superseded',
        assignmentIds: ['confirmed-exclusion'],
        assignmentIntendedAt: at,
        assignmentPending: { at, target: 'pilot', includes: true },
      },
    ],
  });
  assert.equal(superseded.supersededRings[0].assignmentPending.target, 'pilot');
  assert.deepEqual(superseded.supersededRings[0].assignmentIds, ['confirmed-exclusion']);
  assert.equal(
    assertIntuneWrite(f.store, tenant, {
      directoryId: tenant.directoryId,
      recipeId: 'recipe',
      version: '3.0',
    }),
    tenant.directoryId,
  );
});

test('cancelling an unresolved v4 rollout waits for a settled absence before v3 writes', async (t) => {
  const f = stagedAssignment(t);
  loseTargetPost(f.graph, (body) => body.target.groupId === 'pilot', { status: 503 });
  await f.worker.rings();
  const higher = f.load();
  const olderApp = f.graph.add(tenant.id, 'lower-app');
  const lower = f.store.put('rollout', {
    ...higher,
    id: 'lower-rollout',
    appId: olderApp.id,
    version: '3.0',
    deliveryRetry: undefined,
    rings: [{ ...higher.rings[0], assignmentPending: undefined, assignmentIntendedAt: undefined }],
  });
  await f.worker.rings();
  assert.equal(f.graph.writes.length, 0);
  assert.equal(f.store.get('rollout', lower.id).deliveryRetry?.code, 'DELIVERY_DEFERRED');
  f.store.put('rollout', { ...higher, status: 'cancelled' });
  f.advance(minute);
  await f.worker.rings();
  assert.ok(f.load().rings[0].assignmentPending);
  assert.equal(f.graph.writes.length, 0);
  f.advance(30 * minute);
  await f.worker.rings();
  assert.equal(f.load().rings[0].assignmentPending, undefined);
  assert.equal(f.store.get('rollout', lower.id).status, 'completed');
  assert.deepEqual(
    f.graph.writes.map((row) => row.id),
    [olderApp.id],
  );
});

function fourFailures(f) {
  const evidenceAt = new Date(f.clock()).toISOString();
  f.store.put('deploymentTelemetry', {
    id: JSON.stringify([tenant.id, rollout.appId]),
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: rollout.appId,
    requiredVersion: '4.0',
    collectedAt: evidenceAt,
    devices: {
      complete: true,
      rows: ['one', 'two', 'three', 'four'].map((deviceId) => ({
        deviceId,
        state: 'failed',
        reportedAt: evidenceAt,
      })),
    },
  });
}

test('an exclusion reused at 09:13 leaves the breaker anchored to the 11:13 inclusion', async (t) => {
  const f = stagedAssignment(t, { exclusions: ['excluded'], delayHours: 48 });
  f.graph.assignments.set(`${tenant.id}:${rollout.appId}`, [
    {
      id: 'existing-exclusion',
      intent: 'required',
      target: {
        '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
        groupId: 'excluded',
      },
    },
  ]);
  const request = f.graph.request.bind(f.graph);
  let failRead = true;
  f.graph.request = async (tenant, path, method, body, options) => {
    if (failRead && method === 'POST')
      throw Object.assign(Error('Token acquisition failed before inclusion dispatch'), {
        status: 503,
      });
    return request(tenant, path, method, body, options);
  };
  await f.worker.rings();
  failRead = false;
  f.advance(2 * hour);
  const actualWrite = new Date(f.clock()).toISOString();
  await f.worker.rings();
  f.advance(47 * hour);
  fourFailures(f);
  f.advance(hour);
  await f.worker.rings();
  assert.equal(f.load().status, 'paused');
  assert.equal(f.load().breakerEvidence.failed, 4);
  assert.equal(f.load().rings[0].assignmentFirstWrittenAt, actualWrite);
  assert.equal(f.load().rings[1].status, 'pending');
  assert.equal(f.graph.writes.length, 1);
});

test('an already present pilot inclusion establishes coverage without starting the breaker clock', async (t) => {
  const f = stagedAssignment(t, { delayHours: 48 });
  f.graph.assignments.set(`${tenant.id}:${rollout.appId}`, [
    {
      id: 'existing-pilot',
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'pilot' },
    },
  ]);
  await f.worker.rings();
  assert.deepEqual(f.load().rings[0].assignmentIds, []);
  assert.deepEqual(
    f.load().assignmentScope.rows.map((row) => row.id),
    ['existing-pilot'],
  );
  const [coverage] = f.load().rings[0].assignmentSnapshots;
  assert.equal(coverage.id, undefined);
  assert.equal(coverage.target.groupId, 'pilot');
  assert.equal(f.load().rings[0].assignmentFirstWrittenAt, null);
  f.advance(47 * hour);
  fourFailures(f);
  f.advance(hour);
  await f.worker.rings();
  assert.equal(f.load().status, 'completed');
  assert.equal(f.graph.writes.length, 1);
});

const zones = ['Europe/Vienna', 'America/New_York', 'UTC'];
function setZone(t, zone) {
  const original = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
}
// Outcomes are [device, state, raw Intune time, user]; the raw time is UTC and names no zone.
const many = (count, state, raw, prefix = 'device') =>
  Array.from({ length: count }, (_, i) => [prefix + i, state, raw]);
const collection = (outcomes, collectedAt, read = 'utc') => {
  const rows = (time) =>
    outcomes.map(([deviceId, state, raw, userId]) => ({
      deviceId,
      state,
      userId,
      reportedAt: time(raw),
    }));
  // Earlier versions read the raw time as server local time.
  const earlier = rows((raw) => new Date(raw).toISOString());
  return {
    appId: rollout.appId,
    directoryId: tenant.directoryId,
    requiredVersion: rollout.version,
    collectedAt,
    ...(read === 'utc' ? { reportTimes: 'utc', earlierDeviceRows: earlier } : {}),
    devices: { complete: true, rows: read === 'utc' ? rows(reportTime) : earlier },
  };
};
const day = '2026-07-16T';
const inProgress = {
  ...rollout,
  rings: [{ status: 'assigned', assignedAt: day + '12:00:00Z' }, { status: 'pending' }],
};
/** Checks a rollout after each [collected at, outcomes, reading] in turn. */
const history = (current, collections) =>
  collections.map(([collectedAt, outcomes, read]) => {
    const report = collection(outcomes, collectedAt, read);
    const breakerEvidence = ringBreakerEvidence(current, tenant, report, Date.parse(collectedAt));
    current = { ...current, breakerEvidence: structuredClone(breakerEvidence) };
    return breakerEvidence;
  });

for (const zone of zones) {
  test(`failures 20 minutes after a stage start stop a new rollout on a server in ${zone}`, async (t) => {
    setZone(t, zone);
    const fake = deviceReportingFixture();
    fake.rows = ['one', 'two', 'three'].map((DeviceId) => ({
      ...fake.rows[1],
      DeviceId,
      LastModifiedDateTime: day + '12:20:00',
    }));
    const clock = () => Date.parse(day + '13:00:00Z');
    const store = new Store(':memory:', { now: clock });
    t.after(() => store.close());
    store.put('tenant', tenant);
    const worker = new Worker(store, {}, '', '', undefined, { now: clock });
    worker.deviceReporting = new DeviceReporting(store, fake.graph, {
      ...fake.options,
      now: clock,
    });
    worker.checkRolloutWrite = () => {};
    await worker.deviceReporting.collect(tenant, reportingAppId);
    const active = store.put('rollout', {
      ...inProgress,
      id: 'new',
      tenantId: tenant.id,
      appId: reportingAppId,
      status: 'active',
      reportTimes: 'utc',
    });
    assert.equal(worker.checkRingBreaker(tenant, active), null);
    assert.equal(store.get('rollout', 'new').status, 'paused');
    assert.equal(store.get('rollout', 'new').breakerEvidence.failed, 3);
  });

  const failures = many(3, 'failed', day + '20:15:00');
  const installed = many(27, 'installed', day + '16:00:00', 'success');
  const next = '2026-07-17T01:00:00Z';
  /** @type {Record<string, [string, any[]][]>} */
  const cases = {
    'an older outcome of another user is still in the report': [
      [
        day + '20:00:00Z',
        [
          ...many(2, 'failed', day + '15:10:00'),
          ['device0', 'pendingInstall', day + '07:30:00', 'b'],
        ],
      ],
      [
        next,
        [
          ['device0', 'pendingInstall', day + '07:30:00', 'b'],
          ['device1', 'failed', day + '15:10:00'],
          ['device2', 'failed', day + '20:15:00'],
        ],
      ],
    ],
    'a device returned to its state before the stage': [
      [day + '20:00:00Z', [['other', 'notInstalled', day + '07:30:00']]],
      [day + '20:10:00Z', [...installed, ['other', 'pendingInstall', day + '16:00:00']]],
      [next, [...installed, ...failures, ['other', 'notInstalled', day + '20:15:00']]],
    ],
    'a device returned to its state after a gap in the reports': [
      [day + '20:00:00Z', [['other', 'notInstalled', day + '07:30:00']]],
      [day + '20:10:00Z', installed],
      [next, [...installed, ...failures, ['other', 'notInstalled', day + '20:15:00']]],
    ],
  };
  for (const [name, steps] of Object.entries(cases))
    test(`${name}: the upgrade does not let the rollout continue in ${zone}`, (t) => {
      setZone(t, zone);
      const local = steps.map((step) => [...step, 'local']);
      const before = history(inProgress, local);
      assert.equal(before.at(-1).state, 'tripped');
      // The upgrade can fall between any two collections. Every decision stays the same.
      for (let first = 0; first < steps.length; first++)
        assert.deepEqual(
          history(inProgress, [...local.slice(0, first), ...steps.slice(first)]),
          before,
        );
      const started = { ...inProgress, reportTimes: 'utc' };
      assert.equal(history(started, steps).at(-1).state, 'tripped');
    });

  test(`a running rollout gets the same decisions before and after the upgrade in ${zone}`, (t) => {
    setZone(t, zone);
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const hour = 3600000;
    const states = ['failed', 'failed', 'installed', 'pendingInstall', 'notInstalled'];
    let trips = 0;
    // Both clock changes of the two zones, and a summer day.
    for (const date of ['2026-03-28', '2026-10-24', '2026-03-07', '2026-10-31', '2026-07-16'])
      for (let run = 0; run < 40; run++) {
        const start = Date.parse(date + 'T12:00:00Z');
        const second = start + random() * 30 * hour;
        const devices = Array.from({ length: 6 }, (_, id) => {
          let at = start - 9 * hour;
          return Array.from({ length: 5 }, () => {
            at += random() * 14 * hour;
            const raw = new Date(at)
              .toISOString()
              .slice(0, 19)
              .replace('T', random() < 0.5 ? ' ' : 'T');
            return ['device' + id, states[Math.floor(random() * states.length)], raw, at];
          });
        });
        const upgrade = Math.floor(random() * 6);
        let collected = start - 6 * hour;
        let main = inProgress;
        let current = inProgress;
        for (let index = 0; index < 6; index++) {
          collected += (1 + random() * 11) * hour;
          const outcomes = devices.flatMap((log) => {
            const latest = log.filter((outcome) => Number(outcome[3]) <= collected).at(-1);
            return latest ? [latest.slice(0, 3)] : [];
          });
          const stage = (at, assigned) => ({
            status: collected < at ? 'pending' : assigned,
            ...(collected < at ? {} : { assignmentFirstWrittenAt: new Date(at).toISOString() }),
          });
          const rings = [
            stage(start, 'assigned'),
            stage(second, collected < second + 5 * hour ? 'partial' : 'assigned'),
            { status: 'pending' },
          ];
          const at = new Date(collected).toISOString();
          const check = (row, read) =>
            ringBreakerEvidence(
              { ...row, rings },
              tenant,
              collection(outcomes, at, read),
              collected,
            );
          const expected = check(main, 'local');
          const actual = check(current, index < upgrade ? 'local' : 'utc');
          assert.deepEqual(actual, expected, `${date} run ${run} collection ${index}`);
          if (expected.state === 'tripped') trips++;
          main = { ...main, breakerEvidence: expected };
          current = { ...current, breakerEvidence: actual };
        }
      }
    assert.ok(trips > 50, String(trips));
  });
}

test('a new rollout reads UTC unless the latest report of its application is from before the upgrade', (t) => {
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  const id = JSON.stringify([tenant.id, 'app']);
  const save = (report) => store.put('deploymentTelemetry', { ...report, id, tenantId: tenant.id });
  assert.equal(newReportReading(store, tenant, 'app'), 'utc');
  assert.equal(newReportReading(store, { id: 'unconnected' }, 'app'), 'utc');
  save(collection([], day + '11:30:00Z', 'local'));
  assert.equal(newReportReading(store, tenant, 'app'), undefined);
  assert.equal(newReportReading(store, tenant, 'other'), 'utc');
  assert.equal(newReportReading(store, { ...tenant, directoryId: 'new' }, 'app'), 'utc');
  save(collection([], day + '12:30:00Z'));
  assert.equal(newReportReading(store, tenant, 'app'), 'utc');
});

for (const [from, to] of [
  ['UTC', 'Europe/Vienna'],
  ['Europe/Vienna', 'UTC'],
  ['America/New_York', 'Europe/Vienna'],
])
  test(`after an old report the server time zone can change from ${from} to ${to} as before the upgrade`, (t) => {
    setZone(t, from);
    const steps = [
      [day + '11:30:00Z', many(25, 'installed', day + '10:30:00')],
      [
        day + '19:45:00Z',
        [
          ...many(25, 'installed', day + '15:10:00'),
          ...many(26, 'installed', day + '15:10:00', 'new'),
          ...many(4, 'failed', day + '15:10:00', 'failing'),
        ],
      ],
    ];
    const run = (last) => {
      let current = inProgress;
      for (const [index, [collectedAt, outcomes]] of steps.entries()) {
        process.env.TZ = index ? to : from;
        const report = collection(outcomes, collectedAt, index ? last : 'local');
        process.env.TZ = index ? from : to;
        const evidence = ringBreakerEvidence(current, tenant, report, Date.parse(collectedAt));
        current = { ...current, breakerEvidence: structuredClone(evidence) };
      }
      return current.breakerEvidence;
    };
    const before = run('local');
    assert.deepEqual(run('utc'), before);
    if (from === 'UTC') assert.deepEqual([before.state, before.failed], ['tripped', 4]);
  });

test('the reading of a rollout is stored for good and never published', (t) => {
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  for (const status of ['active', 'cancelled', 'completed']) {
    const saved = store.put('rollout', { ...rollout, id: status, status, reportTimes: 'utc' });
    assert.equal(store.get('rollout', status).reportTimes, 'utc');
    assert.equal(Object.hasOwn(publicRollout(saved), 'reportTimes'), false);
    const earlier = store.put('rollout', { ...rollout, id: status + '-earlier', status });
    assert.equal(Object.hasOwn(store.put('rollout', earlier), 'reportTimes'), false);
  }
});
