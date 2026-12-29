import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { Attention } from '../server/attention.js';
import {
  HealthGates,
  healthPolicySchema,
  evaluateHealth,
  maintenanceDecision,
} from '../server/health-gates.js';
import { Worker } from '../server/worker.js';
import { profileFixture } from './profile-fixture.js';
import { passwordHash } from '../server/security.js';

const start = Date.parse('2026-09-01T10:00:00Z'),
  hour = 3600000,
  iso = (n) => new Date(n).toISOString();
const policy = (over) =>
  healthPolicySchema.parse({
    enabled: true,
    minimumDevices: 2,
    successPercent: 100,
    coveragePercent: 100,
    observationHours: 1,
    freshnessHours: 24,
    ...over,
  });
const rows = (time = start, states = ['installed', 'installed']) =>
  states.map((state, i) => ({
    deviceId: 'd' + i,
    state,
    installedVersion: '2.0',
    reportedAt: iso(time),
  }));
const report = (time = start, states) => ({
  directoryId: 'dir',
  appStatus: 'available',
  collectedAt: iso(time),
  devices: { complete: true, rows: rows(time, states) },
});
const input = (over) => ({
  policy: policy(),
  population: { deviceIds: ['d0', 'd1'], revision: 'frozen' },
  telemetry: report(),
  assignedAt: iso(start),
  version: '2.0',
  now: start,
  ...over,
});
function fixture(t) {
  let now = start;
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.put('tenant', { id: 't', directoryId: 'dir' });
  const members = [
      { id: 'e0', deviceId: 'a0', '@odata.type': '#microsoft.graph.device' },
      { id: 'e1', deviceId: 'a1', '@odata.type': '#microsoft.graph.device' },
    ],
    managed = members.map((m, i) => ({
      id: 'd' + i,
      azureADDeviceId: m.deviceId,
      operatingSystem: 'Windows',
    })),
    assignments = [],
    graph = {
      list: async (_t, p) =>
        structuredClone(
          p.endsWith('/assignments')
            ? assignments
            : p.includes('managedDevices')
              ? managed
              : members,
        ),
      request: async () => ({ securityEnabled: true, groupTypes: [] }),
    },
    events = [];
  const health = new HealthGates(store, graph, {
      now: () => now,
      notifications: { emit: (...a) => events.push(a) },
    }),
    tenant = store.get('tenant', 't'),
    ring = {
      name: 'Pilot',
      status: 'pending',
      intent: 'required',
      target: 'groups',
      groupIds: ['group'],
      excludeGroupIds: [],
      requireApproval: false,
      delayHours: 0,
    };
  store.put('rollout', {
    id: 'r',
    tenantId: 't',
    appId: 'app',
    version: '2.0',
    status: 'active',
    createdAt: iso(start),
    rings: [ring, { ...ring, name: 'Broad', groupIds: ['broad'] }],
  });
  health.configure(
    tenant,
    { expectedDirectoryId: 'dir', policy: policy({ observationHours: 0 }) },
    'admin',
  );
  const collect = (states) =>
      store.put('deploymentTelemetry', {
        id: JSON.stringify(['t', 'app']),
        tenantId: 't',
        ...report(now, states),
      }),
    assign = () => {
      const r = store.get('rollout', 'r');
      store.put('rollout', {
        ...r,
        rings: r.rings.map((v, i) =>
          i === 0 ? { ...v, status: 'assigned', assignedAt: iso(now) } : v,
        ),
      });
    };
  return {
    store,
    graph,
    health,
    tenant,
    members,
    managed,
    events,
    collect,
    assign,
    acceptAssignment: async (id, body, before, _check, onDispatch, onAcknowledged) => {
      await before();
      onDispatch(structuredClone(assignments));
      const row = { ...structuredClone(body), id };
      assignments.push(row);
      onAcknowledged(row);
      return row;
    },
    now: () => now,
    time: (n) => (now = n),
  };
}

test('sixty observation ticks do not repeatedly enumerate managed devices or group members', async (t) => {
  const f = fixture(t);
  f.health.configure(
    f.tenant,
    { expectedDirectoryId: 'dir', policy: policy({ observationHours: 24 }) },
    'admin',
  );
  await f.health.before('rollout', 'r', 0);
  f.assign();
  f.collect();
  let calls = 0;
  const list = f.graph.list;
  f.graph.list = async (...args) => {
    calls++;
    return list(...args);
  };
  for (let tick = 0; tick < 60; tick++) {
    f.time(start + tick * 10000);
    assert.equal(await f.health.before('rollout', 'r', 1), false);
  }
  assert.equal(calls, 0);
});
test('F4 sixty ticks outside maintenance and missing validation avoid population listings', async (t) => {
  for (const gate of ['maintenance', 'validation']) {
    const f = fixture(t);
    await f.health.before('rollout', 'r', 0);
    f.assign();
    f.collect();
    const row = f.store.get('rollout', 'r');
    row.publicationId = 'missing';
    row.healthPolicy = {
      ...row.healthPolicy,
      ...(gate === 'maintenance'
        ? { windows: [{ days: [2], start: '23:00', end: '23:30' }] }
        : { requireValidation: true }),
    };
    f.store.put('rollout', row);
    let listings = 0;
    const population = f.health.population.bind(f.health);
    f.health.population = async (...args) => {
      listings++;
      return population(...args);
    };
    for (let tick = 0; tick < 60; tick++) {
      f.time(start + tick * 10000);
      if (gate === 'validation')
        f.store.put('rollout', { ...f.store.get('rollout', 'r'), status: 'active' });
      assert.equal(await f.health.before('rollout', 'r', 1), false);
    }
    assert.ok(listings <= 1, gate + ': ' + listings);
  }
});
test('F4 a verified prior population is cached for five minutes and drift is checked on expiry', async (t) => {
  const f = fixture(t);
  await f.health.before('rollout', 'r', 0);
  f.assign();
  f.collect();
  await f.health.before('rollout', 'r', 1);
  let listings = 0;
  const population = f.health.population.bind(f.health);
  f.health.population = async (...args) => {
    listings++;
    return population(...args);
  };
  for (let tick = 1; tick < 30; tick++) {
    f.time(start + tick * 10000);
    assert.equal(await f.health.before('rollout', 'r', 1), true);
  }
  assert.equal(listings, 0);
  f.members.pop();
  f.time(start + 300000);
  assert.equal(await f.health.before('rollout', 'r', 1), false);
  assert.equal(listings, 1);
  assert.equal(f.store.get('rollout', 'r').status, 'paused');
});
test('renewable health permits retain a two-hour absolute execution bound', async (t) => {
  const f = fixture(t);
  await f.health.before('rollout', 'r', 0);
  f.time(start + 2 * hour);
  assert.throws(() => f.health.beforeWrite('rollout', 'r', 0), /expired/);
});
test('twenty-five slow group assignments renew health permission after current evidence checks', async (t) => {
  const f = fixture(t),
    r = f.store.get('rollout', 'r');
  r.rings = [{ ...r.rings[0], groupIds: Array.from({ length: 25 }, (_, i) => 'group-' + i) }];
  f.store.put('rollout', r);
  let now = start,
    writes = 0;
  f.graph.validateGroups = async () => {
    now += 100000;
    f.time(now);
  };
  f.graph.ensureAssignment = async (_t, _app, body, ...guards) => {
    now += 4000;
    f.time(now);
    writes++;
    return f.acceptAssignment('assignment-' + writes, body, ...guards);
  };
  const request = f.graph.request;
  f.graph.request = async (t, path) =>
    path.includes('mobileApps') ? { publishingState: 'published' } : request(t, path);
  const worker = new Worker(f.store, f.graph, '.', '.', undefined, { now: f.now });
  worker.healthGates = f.health;
  await worker.rings();
  assert.equal(writes, 25);
  assert.equal(f.store.get('rollout', 'r').rings[0].status, 'assigned');
  assert.notEqual(f.store.get('rollout', 'r').status, 'paused');
});

test('health gates require sustained observed health and current-version device outcomes', () => {
  let d = evaluateHealth(input());
  assert.equal(d.status, 'wait');
  assert.match(d.reason, /observing/);
  d = evaluateHealth(input({ now: start + hour, telemetry: report(start + hour), previous: d }));
  assert.equal(d.status, 'pass');
  assert.equal(
    evaluateHealth(
      input({
        policy: policy({ observationHours: 0 }),
        telemetry: {
          ...report(),
          devices: { complete: true, rows: rows().map((r) => ({ ...r, installedVersion: '1.0' })) },
        },
      }),
    ).status,
    'wait',
  );
});
test('empty, insufficient, partial, stale and missing telemetry never pass', () => {
  for (const change of [
    { population: { deviceIds: [], revision: 'x' } },
    { population: { deviceIds: ['d0'], revision: 'x' } },
    { telemetry: null },
    { telemetry: { ...report(), devices: { complete: false, rows: rows() } } },
    { now: start + 25 * hour },
    { telemetry: report(start - 1) },
  ])
    assert.notEqual(
      evaluateHealth(input({ policy: policy({ observationHours: 0 }), ...change })).status,
      'pass',
    );
});
test('offline, not-applicable, pending, deferred and unknown devices stay in denominator', () => {
  for (const state of ['notApplicable', 'pendingInstall', 'unknown', 'deferred']) {
    const d = evaluateHealth(
      input({
        telemetry: report(start, ['installed', state]),
        policy: policy({ observationHours: 0 }),
      }),
    );
    assert.equal(d.denominator, 2);
    assert.equal(d.successPercent, 50);
    assert.equal(d.status, 'wait');
  }
});
test('late failures pause immediately and stale evaluation breaks observation continuity', () => {
  const previous = evaluateHealth(input());
  const d = evaluateHealth(
    input({
      now: start + hour,
      telemetry: report(start + hour, ['installed', 'failed']),
      previous,
    }),
  );
  assert.equal(d.status, 'pause');
  assert.equal(d.counts.failed, 1);
  const resumed = evaluateHealth(
    input({ now: start + 30 * hour, telemetry: report(start + 30 * hour), previous }),
  );
  assert.equal(resumed.status, 'wait');
  assert.equal(resumed.healthySince, iso(start + 30 * hour));
});
test('timeout pauses or keeps waiting explicitly, never promotes', () => {
  for (const timeoutAction of ['pause', 'wait']) {
    const d = evaluateHealth(
      input({ now: start + 200 * hour, policy: policy({ timeoutAction }), telemetry: null }),
    );
    assert.equal(d.status, timeoutAction);
  }
});
test('DST, overnight maintenance windows and blackout precedence use customer wall time', () => {
  const p = policy({
    timezone: 'Europe/Berlin',
    windows: [{ days: [0], start: '02:00', end: '03:00' }],
  });
  for (const time of ['2026-10-25T00:30:00Z', '2026-10-25T01:30:00Z'])
    assert.equal(maintenanceDecision(p, Date.parse(time)).allowed, true);
  assert.equal(maintenanceDecision(p, Date.parse('2026-03-29T01:30:00Z')).allowed, false);
  assert.equal(
    maintenanceDecision({ ...p, blackouts: ['2026-10-25'] }, Date.parse('2026-10-25T00:30:00Z'))
      .allowed,
    false,
  );
  const overnight = policy({ windows: [{ days: [1], start: '23:00', end: '02:00' }] });
  assert.equal(maintenanceDecision(overnight, Date.parse('2026-09-01T01:00:00Z')).allowed, true);
  assert.equal(maintenanceDecision(overnight, Date.parse('2026-09-01T02:00:00Z')).allowed, false);
});
test('frozen membership, restart reconciliation and late membership drift', async (t) => {
  const f = fixture(t);
  assert.equal(await f.health.before('rollout', 'r', 0), true);
  assert.equal(f.store.all('healthPopulation').length, 1);
  f.assign();
  f.collect();
  let now = start;
  const restarted = new HealthGates(f.store, f.graph, { now: () => now });
  assert.equal(await restarted.before('rollout', 'r', 1), true);
  assert.equal(f.store.all('healthPopulation').length, 2);
  f.members.pop();
  now += 300000;
  assert.equal(await restarted.before('rollout', 'r', 1), false);
  assert.equal(f.store.get('rollout', 'r').status, 'paused');
  assert.match(f.store.all('healthDecision')[0].reason, /membership changed/);
});
test('filter, dynamic, mixed, nested, unreadable and duplicate registration populations fail closed', async (t) => {
  const f = fixture(t),
    ring = f.store.get('rollout', 'r').rings[0];
  await assert.rejects(
    f.health.population(f.tenant, { ...ring, filter: { id: 'filter', mode: 'include' } }, [
      { ...ring, filter: { id: 'filter', mode: 'include' } },
    ]),
    /filters/,
  );
  for (const type of ['user', 'group']) {
    f.members[0]['@odata.type'] = '#microsoft.graph.' + type;
    await assert.rejects(f.health.population(f.tenant, ring, [ring]), /membership/);
  }
  f.members[0]['@odata.type'] = '#microsoft.graph.device';
  f.graph.request = async () => ({ securityEnabled: true, groupTypes: ['DynamicMembership'] });
  await assert.rejects(f.health.population(f.tenant, ring, [ring]), /static/);
  f.graph.request = async () => ({ securityEnabled: true, groupTypes: [] });
  f.managed.push({ ...f.managed[0], id: 'duplicate' });
  await assert.rejects(f.health.population(f.tenant, ring, [ring]), /Duplicate/);
});
test('cancellation during membership read cannot write a population or restore active state', async (t) => {
  const f = fixture(t),
    read = f.graph.list;
  f.graph.list = async (...args) => {
    const r = f.store.get('rollout', 'r');
    f.store.put('rollout', { ...r, status: 'cancelled' });
    return read(...args);
  };
  await assert.rejects(f.health.before('rollout', 'r', 0), /cancelled/);
  assert.equal(f.store.all('healthPopulation').length, 0);
  assert.equal(f.store.get('rollout', 'r').status, 'cancelled');
});
test('manual approval remains independent and refreshed failure invalidates an in-flight permit', async (t) => {
  const f = fixture(t);
  await f.health.before('rollout', 'r', 0);
  f.assign();
  f.collect();
  const r = f.store.get('rollout', 'r');
  r.rings[1].requireApproval = true;
  f.store.put('rollout', r);
  await assert.rejects(f.health.before('rollout', 'r', 1), /approval/);
  r.rings[1].approvedAt = iso(start);
  f.store.put('rollout', r);
  assert.equal(await f.health.before('rollout', 'r', 1), true);
  f.collect(['failed', 'installed']);
  assert.throws(() => f.health.beforeWrite('rollout', 'r', 1), /evidence changed/);
});
test('a gate reads device times like the breaker of its rollout and does not publish the reading', async (t) => {
  for (const reportTimes of ['utc', undefined]) {
    const f = fixture(t);
    f.store.put('rollout', { ...f.store.get('rollout', 'r'), reportTimes });
    await f.health.before('rollout', 'r', 0);
    f.assign();
    // Read as local time of a server in Vienna, an outcome of 10:20 UTC precedes the stage that started at 10:00.
    f.time(start + hour / 2);
    f.store.put('deploymentTelemetry', {
      id: JSON.stringify(['t', 'app']),
      tenantId: 't',
      ...report(f.now()),
      reportTimes: 'utc',
      devices: { complete: true, rows: rows(start + hour / 3) },
      earlierDeviceRows: rows(start + hour / 3 - 2 * hour),
    });
    const allowed = await f.health.before('rollout', 'r', 1);
    assert.equal(allowed, reportTimes === 'utc');
    if (allowed) f.health.beforeWrite('rollout', 'r', 1);
    const [answer] = f.health.view(f.tenant).rollouts;
    assert.equal(answer.id, 'r');
    assert.equal(Object.hasOwn(answer, 'reportTimes'), false);
  }
});

test('override is scoped, time limited, audited, cannot resume or approve, and never crosses customers', async (t) => {
  const f = fixture(t);
  await f.health.before('rollout', 'r', 0);
  f.assign();
  f.collect(['failed', 'installed']);
  assert.equal(await f.health.before('rollout', 'r', 1), false);
  assert.equal(f.events.length, 1);
  const input = {
    expectedDirectoryId: 'dir',
    index: 1,
    scope: 'health',
    reason: 'Incident requires reviewed exception',
    minutes: 1,
  };
  f.health.override(f.tenant, 'rollout', 'r', input, 'admin');
  assert.equal(f.store.get('rollout', 'r').status, 'paused');
  assert.throws(
    () => f.health.override({ ...f.tenant, id: 'other' }, 'rollout', 'r', input, 'admin'),
    /not found/,
  );
  const r = f.store.get('rollout', 'r');
  f.store.put('rollout', { ...r, status: 'active' });
  assert.equal(await f.health.before('rollout', 'r', 1), true);
  f.time(start + 60001);
  assert.equal(await f.health.before('rollout', 'r', 1), false);
});
test(
  'control scheduler can evaluate while packaging is busy, without duplicate control ticks',
  { timeout: 60000 },
  async (t) => {
    const f = fixture(t),
      worker = new Worker(f.store, f.graph, '', '');
    worker.busy = true;
    let release,
      ringsStarted,
      started = 0;
    const running = new Promise((r) => (ringsStarted = r));
    worker.rings = () => {
      started++;
      ringsStarted();
      return new Promise((r) => (release = r));
    };
    const p = worker.controlTick();
    await running;
    await worker.controlTick();
    assert.equal(started, 1);
    release();
    await p;
    assert.equal(worker.controlBusy, false);
  },
);
test('health API enforces admin, customer scope and directory revision without writes to Graph', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const tenant = f.store.get('tenant', 'local');
  f.store.put('tenant', { ...tenant, id: 'lab', directoryId: 'dir' });
  const body = { expectedDirectoryId: 'wrong', policy: policy() };
  assert.equal((await f.api('/tenants/lab/health-gates/policy', 'PUT', body)).status, 409);
  body.expectedDirectoryId = 'dir';
  assert.equal((await f.api('/tenants/lab/health-gates/policy', 'PUT', body)).status, 200);
  assert.equal((await f.api('/tenants/lab/health-gates')).data.policy.enabled, true);
  f.store.put('user', {
    id: 'viewer',
    name: 'Viewer',
    role: 'viewer',
    tenantIds: ['lab'],
    passwordHash: passwordHash('Viewer fixture only'),
  });
  await f.login('viewer', 'Viewer fixture only');
  assert.equal((await f.api('/tenants/lab/health-gates')).status, 200);
  assert.equal((await f.api('/tenants/lab/health-gates/policy', 'PUT', body)).status, 403);
  assert.equal((await f.api('/tenants/local/health-gates')).status, 404);
});
test('report collection polling is durable and does not await long report exports', async (t) => {
  const f = fixture(t);
  await f.health.before('rollout', 'r', 0);
  let calls = 0;
  f.health.reporting = {
    collect: () => {
      calls++;
      return new Promise(() => {});
    },
  };
  f.health.scheduleReports();
  f.health.scheduleReports();
  assert.equal(calls, 1);
  const restarted = new HealthGates(f.store, f.graph, {
    now: () => start,
    reporting: f.health.reporting,
  });
  restarted.scheduleReports();
  assert.equal(calls, 1);
  f.time(start + 300001);
  f.health.scheduleReports();
  assert.equal(calls, 2);
});
test('report polling audits each app error once until collection recovers or the reason changes', async (t) => {
  const f = fixture(t);
  await f.health.before('rollout', 'r', 0);
  let error = 'This app has been removed from Intune.';
  f.health.reporting = {
    collect: async () => {
      if (error) throw Object.assign(Error(error), { status: 409 });
    },
  };
  let now = start;
  const errors = () =>
    f.store.events(f.tenant.id).filter((e) => e.action === 'health.reporting.failed');
  const poll = async (health = f.health) => {
    health.scheduleReports();
    await new Promise(setImmediate);
    now += 300001;
    f.time(now);
  };
  await poll();
  await poll();
  const restarted = new HealthGates(f.store, f.graph, {
    now: () => now,
    reporting: f.health.reporting,
  });
  await poll(restarted);
  assert.equal(errors().length, 1);
  error = 'Collection capacity is full.';
  await poll();
  await poll();
  assert.equal(errors().length, 2);
  error = '';
  await poll();
  error = 'This app has been removed from Intune.';
  await poll();
  await poll();
  assert.equal(errors().length, 3);
});
test('repeated permission failures on a live app preserve the gate decision and Overview warning', async (t) => {
  const f = fixture(t);
  f.health.configure(
    f.tenant,
    { expectedDirectoryId: 'dir', policy: policy({ observationHours: 0, timeoutHours: 1 }) },
    'admin',
  );
  f.store.put('inventory', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: 'dir',
    complete: true,
    checkedAt: iso(start),
    apps: [{ id: 'app' }],
  });
  await f.health.before('rollout', 'r', 0);
  f.assign();
  let polls = 0;
  f.health.reporting = {
    collect: async () => {
      polls++;
      throw Object.assign(Error('Access to device reports denied'), { status: 403 });
    },
  };
  const decision = () =>
    f.health.view(f.tenant).decisions.find((entry) => entry.rolloutId === 'r' && entry.index === 0);
  const attention = new Attention(f.store, { now: f.health.now });
  const warning = () => attention.forTenant(f.tenant.id).find((item) => item.id === 'rollout:r');
  const reason = 'Missing, partial, stale or pre-assignment report';
  for (const elapsed of [0, 300000, hour]) {
    f.time(start + elapsed);
    f.health.scheduleReports();
    await new Promise(setImmediate);
    assert.equal(await f.health.before('rollout', 'r', 1), false);
    assert.equal(decision()?.status, elapsed === hour ? 'pause' : 'wait');
    assert.equal(decision()?.reason, reason);
    if (elapsed !== hour) assert.equal(warning(), undefined);
  }
  assert.deepEqual(warning(), {
    id: 'rollout:r',
    customerId: f.tenant.id,
    customerName: undefined,
    kind: 'rollout',
    severity: 'warning',
    title: 'Update rings paused',
    application: null,
    recipeId: undefined,
    detail: reason,
    since: iso(start + hour),
    action: { type: 'page', page: 'rings', label: 'Open update rings' },
  });
  assert.equal(polls, 3);
  assert.equal(
    f.store.events(f.tenant.id).filter((entry) => entry.action === 'health.reporting.failed')
      .length,
    1,
  );
});
test('worker protects app assignment serialization and keeps the final ring under observation', async (t) => {
  const f = fixture(t),
    worker = new Worker(f.store, f.graph, '', '', undefined, { now: f.now });
  worker.healthGates = f.health;
  worker.deployment = { locks: new Set() };
  const reads = f.graph.request;
  f.graph.request = async (t, p) =>
    p.includes('/mobileApps/') ? { publishingState: 'published' } : reads(t, p);
  f.graph.validateGroups = async () => {};
  let writes = 0;
  f.graph.ensureAssignment = async (_t, _app, body, ...guards) => {
    writes++;
    return f.acceptAssignment('assignment' + writes, body, ...guards);
  };
  worker.deployment.locks.add('t:app');
  await worker.rings();
  assert.equal(writes, 0);
  worker.deployment.locks.clear();
  await worker.rings();
  assert.equal(writes, 1);
  assert.equal(worker.deployment.locks.size, 0);
  assert.equal(f.store.get('rollout', 'r').rings[0].status, 'assigned');
  const assignedAt = Date.parse(f.store.get('rollout', 'r').rings[0].assignedAt);
  f.time(assignedAt);
  f.collect();
  await worker.rings();
  assert.equal(writes, 2);
  assert.equal(f.store.get('rollout', 'r').status, 'active');
  const latestAt = Date.parse(f.store.get('rollout', 'r').rings[1].assignedAt);
  f.time(latestAt);
  f.collect();
  await worker.rings();
  assert.equal(f.store.get('rollout', 'r').status, 'completed');
});
test('known non-applicable reports cannot fill the minimum installation outcome sample', () => {
  const d = evaluateHealth(
    input({
      telemetry: report(start, ['installed', 'notApplicable']),
      policy: policy({ successPercent: 50, observationHours: 0 }),
    }),
  );
  assert.equal(d.status, 'wait');
  assert.equal(d.observedSample, 1);
});

test('health-gated first inclusion establishes future-stage app exclusions matching its frozen population', async (t) => {
  const f = fixture(t),
    worker = new Worker(f.store, f.graph, '', '', undefined, { now: f.now }),
    writes = [],
    validated = [];
  worker.healthGates = f.health;
  worker.deployment = { locks: new Set() };
  const r = f.store.get('rollout', 'r');
  r.rings[1].excludeGroupIds = ['future-exclusion'];
  f.store.put('rollout', r);
  const list = f.graph.list,
    request = f.graph.request;
  f.graph.list = async (tenant, path) =>
    path.includes('/groups/future-exclusion/') ? [] : list(tenant, path);
  f.graph.request = async (tenant, path) =>
    path.includes('/mobileApps/') ? { publishingState: 'published' } : request(tenant, path);
  f.graph.validateGroups = async (_t, ids) => validated.push(...ids);
  f.graph.ensureAssignment = async (_t, _app, body, ...guards) => {
    writes.push(body);
    return f.acceptAssignment('a' + writes.length, body, ...guards);
  };
  await worker.rings();
  assert.ok(validated.includes('future-exclusion'));
  assert.equal(writes[0].target.groupId, 'future-exclusion');
  assert.equal(writes[0].target['@odata.type'], '#microsoft.graph.exclusionGroupAssignmentTarget');
  assert.equal(writes[1].target.groupId, 'group');
  assert.equal(f.store.get('rollout', 'r').rings[0].status, 'assigned');
});

test('transition populations follow actual assignment steps, including final All Devices and inherited exclusions', async (t) => {
  const f = fixture(t),
    base = f.store.get('rollout', 'r'),
    groupId = 'pilot',
    body = (target) => ({ intent: 'required', target }),
    group = { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId },
    row = {
      ...base,
      id: 'transition',
      targetAppId: 'app',
      steps: [
        { kind: 'assignment-add', appId: 'app', phase: 0, body: body(group) },
        {
          kind: 'assignment-add',
          appId: 'app',
          phase: 1,
          body: body({ '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' }),
        },
        {
          kind: 'assignment-add',
          appId: 'app',
          phase: -1,
          body: body({
            '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
            groupId: 'excluded',
          }),
        },
      ],
    };
  const rings = f.health.populationRings(row);
  assert.equal(rings[1].target, 'allDevices');
  assert.deepEqual(rings[0].excludeGroupIds, ['excluded']);
  const read = f.graph.list;
  f.graph.list = async (t, p) => (p.includes('/excluded/') ? [] : read(t, p));
  f.managed.push({ id: 'outside-pilot', azureADDeviceId: 'outside', operatingSystem: 'Windows' });
  f.store.put('versionTransition', row);
  await f.health.before('versionTransition', row.id, 0);
  const assigned = f.store.get('versionTransition', row.id);
  assigned.rings[0] = { ...assigned.rings[0], status: 'assigned', assignedAt: iso(start) };
  f.store.put('versionTransition', assigned);
  f.collect();
  await f.health.before('versionTransition', row.id, 1);
  assert.deepEqual(
    f.store.get('healthPopulation', f.health.key('versionTransition', row.id, 1)).deviceIds,
    ['d0', 'd1', 'outside-pilot'],
  );
  for (const change of [
    { intent: 'available' },
    {
      target: {
        ...group,
        deviceAndAppManagementAssignmentFilterType: 'include',
        deviceAndAppManagementAssignmentFilterId: 'filter',
      },
    },
  ])
    assert.throws(
      () =>
        f.health.populationRings({
          ...row,
          steps: [{ ...row.steps[0], body: { ...row.steps[0].body, ...change } }],
        }),
      /Required|filters/,
    );
});
