import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { profileFixture } from './profile-fixture.js';
import { notificationConfigFixture } from './notifications-fixture.js';
import { tempDir } from './temp.js';
import { Attention } from '../server/attention.js';
import { nextRing } from '../server/domain.js';
import { readLineStatuses } from '../server/line-status.js';
import { defaultHealthPolicy } from '../server/health-gates.js';
import {
  judgeStage,
  resultsOfStatus,
  stagesReadDevices,
  stageToCheck,
} from '../server/stage-check.js';
import {
  failureLimit,
  resumeRingBreaker,
  ringBreakerEvidence,
} from '../server/ring-failure-breaker.js';
import { passwordHash } from '../server/security.js';
import { notificationPayload } from '../server/notifications.js';
import { renderNotificationEmail } from '../server/notification-email.js';

const hour = 3600000,
  start = Date.parse('2026-10-01T10:00:00Z'),
  iso = (at) => new Date(at).toISOString(),
  states = { i: 'installed', f: 'failed', n: 'notApplicable', p: 'pending' };
// One letter per device: installed, failed, not applicable, pending; a dot does not appear at all.
const deviceRows = (text, at, prefix = 'd') =>
  [...text].flatMap((letter, i) =>
    letter === '.'
      ? []
      : [
          {
            deviceId: prefix + i,
            deviceName: 'Laptop ' + i,
            userPrincipalName: 'user' + i + '@example.invalid',
            state: states[letter],
            reportedAt: iso(at),
            installedVersion: letter === 'i' ? '2.0' : null,
            errorCode: letter === 'f' ? 1603 : null,
          },
        ],
  );
const report = (rows, collectedAt, overrides = {}) => ({
  appId: 'app',
  directoryId: 'dir',
  requiredVersion: '2.0',
  collectedAt: iso(collectedAt),
  complete: true,
  devices: { complete: true, rows },
  users: { complete: true, rows: [] },
  ...overrides,
});

test('one check decides from the stage, the latest report and the time', () => {
  const members = Array.from({ length: 10 }, (_, i) => 'd' + i),
    at = (hours) => start + hours * hour;
  const judge = (value, hours, devices = members) =>
    judgeStage(
      {
        stageCheck: true,
        appId: 'app',
        healthDirectoryId: 'dir',
        version: '2.0',
        rings: [{ assignmentFirstWrittenAt: iso(start), members: devices }, {}],
      },
      1,
      value,
      at(hours),
    ).result;
  // [devices, expected after 2 days, expected after 7 days]
  for (const [rows, early, late] of [
    ['', 'waiting', 'silent'],
    ['iiiiiii', 'waiting', 'silent'],
    ['iiiiiiipp', 'waiting', 'silent'],
    ['iiiiiiii', 'passed', 'passed'],
    ['nnnnnnnn', 'passed', 'passed'],
    ['fiiiiiii', 'passed', 'passed'],
    ['f', 'waiting', 'silent'],
    ['ff', 'failed', 'failed'],
    ['ffiiiiiiii', 'failed', 'failed'],
    ['..........ffff', 'waiting', 'silent'],
    ['iiiiiiii..ffff', 'passed', 'passed'],
  ])
    for (const [hours, expected] of [
      [48, early],
      [7 * 24, late],
    ])
      assert.equal(
        judge(report(deviceRows(rows, at(1)), at(hours - 1)), hours),
        expected,
        `${rows} after ${hours} hours`,
      );
  // A stage counted as empty never passes on the devices of others.
  const others = report(deviceRows('iiiiiiiiii', at(1)), at(47));
  assert.equal(judge(others, 48, []), 'waiting');
  assert.equal(judge(others, 7 * 24, []), 'silent');

  const good = deviceRows('iiiiiiiiii', at(1)),
    bad = deviceRows('ffiiiiiiii', at(1));
  // [report, result with good devices, result with failed devices]
  for (const [name, change, passing, failing] of [
    ['complete', {}, 'passed', 'failed'],
    ['collected 49 hours ago', { collectedAt: iso(at(1.5)) }, 'waiting', 'failed'],
    ['assignment export incomplete', { complete: false }, 'waiting', 'failed'],
    [
      'user export failed',
      { complete: false, users: { complete: false, rows: [] } },
      'waiting',
      'failed',
    ],
    ['another version', { requiredVersion: '1.0' }, 'waiting', 'waiting'],
    ['another directory', { directoryId: 'other' }, 'waiting', 'waiting'],
    ['another app', { appId: 'other' }, 'waiting', 'waiting'],
    ['collected in the future', { collectedAt: iso(at(60)) }, 'waiting', 'waiting'],
  ]) {
    assert.equal(judge(report(good, at(50), change), 51), passing, name);
    assert.equal(judge(report(bad, at(50), change), 51), failing, name);
    const incomplete = { ...change, devices: { complete: false, rows: bad } };
    assert.equal(judge(report(bad, at(50), incomplete), 51), 'waiting', name);
  }
  // The limit of the failure breaker applies to all results, however late: three failures, and ten
  // percent of the devices that reported. Fewer do not stop the stage.
  const fifty = Array.from({ length: 50 }, (_, i) => 'd' + i);
  for (const [failed, installed, size, expected] of [
    [3, 27, 30, 'failed'],
    [2, 28, 30, 'passed'],
    [3, 0, 50, 'failed'],
    [2, 0, 50, 'waiting'],
    [4, 36, 50, 'failed'],
    [3, 37, 50, 'passed'],
    [3, 47, 50, 'passed'],
  ]) {
    const rows = deviceRows('f'.repeat(failed) + 'i'.repeat(installed), at(90));
    assert.equal(
      judge(report(rows, at(99)), 100, fifty.slice(0, size)),
      expected,
      `${failed} failed and ${installed} installed of ${size}`,
    );
  }
  assert.equal(judge(undefined, 48), 'waiting');
  assert.equal(judge(undefined, 7 * 24 - 1), 'waiting');
  assert.equal(judge(undefined, 7 * 24), 'silent');
  // Results from before the stage began prove nothing.
  assert.equal(judge(report(deviceRows('ffffiiiiii', at(-1)), at(40)), 48), 'waiting');
  // Rows are not devices, and contradictory rows of one device are no result yet.
  const twice = [...deviceRows('iiii', at(1)), ...deviceRows('iiii', at(2))];
  assert.equal(judge(report(twice, at(40)), 48), 'waiting');
  const contradictory = [...deviceRows('ffiiiiiiii', at(1)), ...deviceRows('ii', at(2))];
  assert.equal(judge(report(contradictory, at(40)), 48), 'passed');
});

async function fixture(
  t,
  {
    size = 5,
    group = {},
    saved = undefined,
    scheduled = false,
    checked = true,
    change = (rings) => rings,
  } = {},
) {
  let time = start;
  const now = () => time;
  const f = await profileFixture(tempDir('stage-check-'), 0, '127.0.0.1', now);
  t.after(f.close);
  const { store, graph, worker, healthGates, notifications } = f;
  const tenant = store.put('tenant', {
    ...store.get('tenant', 'local'),
    id: 'lab',
    name: 'Contoso',
    directoryId: 'dir',
  });
  const scope = { tenantId: 'lab', directoryId: 'dir', recipeId: 'recipe', version: '2.0' };
  store.put('recipe', { id: 'recipe', tenantId: 'lab', name: 'Example' });
  const publication = store.put('publication', {
    ...scope,
    id: 'pub',
    appId: 'app',
    assignmentMode: 'rings',
    configurationStatus: 'completed',
    automatic: scheduled,
    createdAt: iso(start - hour),
  });
  if (saved) healthGates.configure(tenant, { expectedDirectoryId: 'dir', policy: saved }, 'admin');
  const pilot = {
    name: 'Pilot',
    target: 'groups',
    intent: 'required',
    groupIds: [randomUUID()],
    excludeGroupIds: group.excluded ? [randomUUID()] : [],
    delayHours: 0,
    requireApproval: false,
    deadlineDays: 0,
  };
  const rings = change([
    pilot,
    { ...pilot, name: 'Second', groupIds: [randomUUID()], delayHours: 48 },
    { ...pilot, name: 'Everyone else', target: 'allDevices', groupIds: [], delayHours: 48 },
  ]);
  graph.now = now;
  graph.sleep = async () => {};
  graph.add('lab', /** @type {any} */ ('app')).displayVersion = '2.0';
  const read = graph.request.bind(graph),
    list = graph.list.bind(graph);
  graph.request = async (scopeTenant, path, ...args) =>
    path.startsWith('/groups/')
      ? { securityEnabled: true, groupTypes: [] }
      : read(scopeTenant, path, ...args);
  const device = (i) => ({ deviceId: 'a' + i, '@odata.type': '#microsoft.graph.device' });
  graph.list = async (scopeTenant, path, ...args) => {
    if (path.includes('managedDevices'))
      return Array.from({ length: 2 * size }, (_, i) => ({
        id: 'd' + i,
        azureADDeviceId: 'a' + i,
        operatingSystem: 'Windows',
      }));
    if (!path.endsWith('/members')) return list(scopeTenant, path, ...args);
    if (path.includes(pilot.excludeGroupIds[0]))
      return Array.from({ length: group.excluded === 'all' ? size : 1 }, (_, i) => device(i));
    if (group.empty && path.includes(pilot.groupIds[0])) return [];
    // The pilot has the first devices, the second stage the others.
    const first = path.includes(pilot.groupIds[0]) ? 0 : size,
      users = !!group.second === first > 0 && group.users;
    return [
      ...(users === 'only' ? [] : Array.from({ length: size }, (_, i) => device(first + i))),
      ...(users ? [{ id: 'user', '@odata.type': '#microsoft.graph.user' }] : []),
    ];
  };
  if (scheduled)
    store.put('subscription', {
      id: 'lab:recipe',
      tenantId: 'lab',
      recipeId: 'recipe',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'rings',
      rings,
      lastCheckedAt: iso(start),
    });
  else
    store.put('rollout', {
      ...scope,
      id: 'roll',
      publicationId: 'pub',
      appId: 'app',
      writePolicy: null,
      createdAt: iso(start),
      status: 'active',
      failureBreaker: true,
      ...(checked ? healthGates.newStageCheck(tenant) : {}),
      rings: rings.map((ring) => ({ ...ring, status: 'pending' })),
    });
  notifications.save(
    'lab',
    notificationConfigFixture({ events: ['rollout.paused', 'rollout.recovered'] }),
    'admin',
  );
  const collect = (text, change = {}) =>
    store.put('deploymentTelemetry', {
      tenantId: 'lab',
      id: JSON.stringify(['lab', 'app']),
      appStatus: 'available',
      ...report(deviceRows(text, time), time, change),
    });
  const path = '/tenants/lab/stopped-updates/roll';
  // The clock of a test outlives a session.
  let account = [];
  const login = (...args) => f.login(...(account = args)),
    api = async (...args) => {
      const answer = await f.api(...args);
      if (answer.status !== 401) return answer;
      await login(...account);
      return f.api(...args);
    };
  return {
    ...f,
    api,
    login,
    tenant,
    publication,
    collect,
    rings,
    path,
    load: () => store.get('rollout', 'roll', 'lab'),
    advance: (hours) => (time += hours * hour),
    tick: () => worker.rings(),
    schedule: () => {
      worker.catalogue.sources.winget.updatedAt = iso(time);
      store.put('subscription', {
        ...store.get('subscription', 'lab:recipe'),
        lastCheckedAt: iso(time),
      });
      worker.schedule();
      return store.all('rollout', 'lab');
    },
    items: () =>
      new Attention(store, { now })
        .forTenant('lab')
        .filter((item) => ['updateHealth', 'rollout', 'failures', 'approval'].includes(item.kind)),
    events: () => {
      notifications.observe(store.get('tenant', 'lab'));
      return store
        .all('notificationEvent', 'lab')
        .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || (a.type > b.type ? 1 : -1));
    },
    review: async () => {
      const { status, data } = await api(path);
      assert.equal(status, 200, JSON.stringify(data));
      return {
        ...data,
        choose: (action) => api(path, 'POST', { action, revision: data.revision }),
      };
    },
  };
}
const stages = (rollout) => rollout.rings.map((ring) => ring.status);
// The pilot is assigned and fails on two of its five devices when the next stage is due.
async function stop(f) {
  await f.tick();
  assert.deepEqual(stages(f.load()), ['assigned', 'pending', 'pending']);
  f.advance(47);
  f.collect('ffiii');
  await f.tick();
  assert.equal(f.load().status, 'active', 'nothing is judged before the next stage is due');
  f.advance(1);
  await f.tick();
  assert.equal(f.load().status, 'paused');
  assert.equal(f.graph.writes.length, 1);
}

test('a failing pilot stops once, with the reason, one button and one notification', async (t) => {
  const f = await fixture(t);
  f.store.put('updateHealthIssue', {
    id: 'issue',
    tenantId: 'lab',
    directoryId: 'dir',
    recipeId: 'recipe',
    appId: 'app',
    version: '2.0',
    class: 'installer',
    status: 'open',
    deviceCount: 2,
    reportingDeviceCount: 5,
    evidenceAt: iso(start + 47 * hour),
    fingerprint: 'issue',
  });
  await stop(f);
  await f.tick();
  const [item, ...others] = f.items();
  assert.deepEqual(
    others.map((other) => other.kind),
    ['updateHealth'],
    'the failure keeps its own row and action',
  );
  assert.equal(item.title, 'Example 2.0 fails on 2 of 5 devices');
  assert.match(
    item.detail,
    /^Reason: .+ Assignments already sent stay in effect\. FLYTIMP sends no others until you decide\.$/,
  );
  assert.deepEqual(item.action, {
    type: 'stopped-update',
    id: 'roll',
    label: 'Review update',
  });
  const [event, ...more] = f.events();
  assert.deepEqual(more, []);
  assert.equal(event.type, 'rollout.paused');
  assert.equal(event.message, `Contoso: ${item.title}. ${item.detail}`);
  for (const type of ['slack', 'teams', 'webhook'])
    assert.ok(JSON.stringify(notificationPayload(type, event)).includes(item.title), type);

  const data = await f.review();
  assert.equal(data.last, false);
  assert.deepEqual(
    data.rows.map((row) => row.device),
    ['Laptop 0', 'Laptop 1'],
  );
  assert.match(data.rows[0].code, /0x0*643/i);
  // The list responses carry no device lists.
  const { data: workspace } = await f.api('/tenants/lab/state');
  assert.ok(workspace.rollout, JSON.stringify(workspace));
  const [shown] = workspace.rollout;
  assert.equal(shown.stageStop.title, item.title);
  assert.equal(shown.stageStop.devices, undefined);
  assert.ok(shown.rings.every((ring) => !ring.members));
  // A stop is a state: a better report does not lift it, but the dialog says who recovered.
  f.advance(2);
  f.collect('iiiii');
  await f.tick();
  assert.equal(f.load().status, 'paused');
  assert.equal((await f.review()).rows[0].title, 'Installed since');
});

test('continue starts the next stage now and judges it by its own devices only', async (t) => {
  const f = await fixture(t);
  await stop(f);
  const first = await f.review(),
    second = await f.review();
  assert.equal((await f.api(f.path, 'POST', { action: 'other', revision: '' })).status, 400);
  assert.equal((await first.choose('continue')).status, 200);
  assert.equal((await second.choose('stop')).status, 409, 'the first of two people decides');
  assert.equal(f.load().status, 'active');
  await f.tick();
  assert.deepEqual(stages(f.load()), ['assigned', 'assigned', 'pending']);
  assert.equal(f.load().rings[0].members, undefined, 'decided stages keep no device list');
  assert.deepEqual(f.items(), []);
  // The reports of the pilot, good or bad, do not count for the second stage.
  f.advance(48);
  f.collect('ffiii');
  await f.tick();
  assert.equal(f.load().status, 'active');
  assert.equal(f.graph.writes.length, 2);
  f.advance(1);
  f.collect('ffiiiffiii');
  await f.tick();
  assert.equal(f.load().stageStop.title, 'Example 2.0 fails on 2 of 5 devices');
  const events = f.events();
  assert.deepEqual(
    events.map((event) => event.type),
    ['rollout.paused', 'rollout.recovered', 'rollout.paused'],
  );
  assert.equal(new Set(events.map((event) => event.correlationId)).size, 1);
  assert.equal(events[1].message, 'Contoso: The update to Example 2.0 continues with “Second”.');
  const audit = f.store.db.prepare("SELECT actor FROM audit WHERE action='rollout.resume'").all();
  assert.equal(audit.length, 1);
});

test('keep it stopped ends the rollout and leaves the assignments', async (t) => {
  const f = await fixture(t);
  await stop(f);
  assert.equal((await (await f.review()).choose('stop')).status, 200);
  f.advance(24);
  await f.tick();
  assert.equal(f.load().status, 'cancelled');
  assert.equal(f.load().stageStop, undefined);
  assert.equal(f.graph.writes.length, 1);
  assert.equal(f.graph.assignments.get('lab:app').length, 1);
  assert.deepEqual(f.items(), []);
  assert.equal(f.events().at(-1).type, 'rollout.recovered');
  const mail = renderNotificationEmail(f.events().at(-1), {
    brand: 'FLYTIMP',
    customer: 'Contoso',
    logo: Buffer.alloc(32, 1).toString('base64'),
    accent: '#000',
    facts: [],
    publicUrl: 'https://console.example.invalid/',
  });
  assert.doesNotMatch(mail.text, /resumed/);
  assert.equal((await f.api(f.path)).status, 409);
});

test('operators may decide, viewers and other customers may not', async (t) => {
  const f = await fixture(t);
  await stop(f);
  for (const role of ['viewer', 'operator'])
    f.store.put('user', {
      id: role,
      name: role,
      role,
      tenantIds: ['lab'],
      passwordHash: passwordHash('Local test account'),
    });
  await f.login('viewer', 'Local test account');
  assert.equal((await f.api(f.path)).status, 403);
  assert.equal((await f.api(f.path, 'POST', { action: 'stop', revision: '' })).status, 403);
  await f.login('operator', 'Local test account');
  assert.notEqual((await f.api('/tenants/local/stopped-updates/roll')).status, 200);
  assert.equal((await (await f.review()).choose('continue')).status, 200);
  assert.equal(f.load().rings[1].continuedBy, 'operator');
});

test('a stage that needs approval still needs it after the decision', async (t) => {
  const f = await fixture(t);
  const rollout = f.load();
  rollout.rings[1].requireApproval = true;
  f.store.put('rollout', rollout);
  await stop(f);
  await (await f.review()).choose('continue');
  await f.tick();
  assert.deepEqual(stages(f.load()), ['assigned', 'pending', 'pending']);
  assert.equal(
    (await f.api('/tenants/lab/rollouts/roll/approve', 'POST', { index: 1 })).status,
    200,
  );
  await f.tick();
  assert.equal(stages(f.load())[1], 'assigned');
});

test('seven silent days ask once, and a good complete report passes without anyone', async (t) => {
  const f = await fixture(t);
  await f.tick();
  f.advance(48);
  await f.tick();
  assert.equal(f.load().status, 'active');
  f.advance(5 * 24 - 1);
  f.collect('iii');
  await f.tick();
  assert.equal(f.load().status, 'active');
  f.advance(1);
  await f.tick();
  await f.tick();
  assert.equal(f.load().stageStop.title, 'Only 3 of 5 devices reported Example 2.0 in 7 days');
  assert.equal(f.items()[0].severity, 'warning');
  assert.equal(f.events().length, 1);

  const passing = await fixture(t);
  await passing.tick();
  passing.advance(48);
  passing.collect('iiii', { complete: false });
  await passing.tick();
  assert.equal(passing.graph.writes.length, 1, 'a partial collection never passes');
  passing.collect('iiii');
  await passing.tick();
  assert.deepEqual(stages(passing.load()), ['assigned', 'assigned', 'pending']);
});

test('a stage is judged by the devices of its groups, less the excluded ones', async (t) => {
  for (const [group, members] of [
    [{}, ['d0', 'd1', 'd2', 'd3', 'd4']],
    [{ excluded: true }, ['d1', 'd2', 'd3', 'd4']],
  ]) {
    const f = await fixture(t, { group });
    await f.tick();
    assert.deepEqual([...f.load().rings[0].members].sort(), members);
    f.advance(48);
    f.collect('iif.f');
    await f.tick();
    assert.equal(f.load().stageStop.title, `Example 2.0 fails on 2 of ${members.length} devices`);
  }
});

// The same reports for a checked rollout and for one of the earlier version, which has no marker.
async function compare(t, group, steps) {
  const [checked, earlier] = await Promise.all(
    [true, false].map((marked) => fixture(t, { group, checked: marked })),
  );
  const seen = async (f, step) => {
    await step(f);
    await f.tick();
    const { status, pauseReason, breakerEvidence, stageStop, stageWait } = f.load();
    const { state, index, failed, reported, threshold } = breakerEvidence;
    return {
      rollout: { status, pauseReason, stageStop, stageWait, stages: stages(f.load()) },
      breaker: { state, index, failed, reported, threshold },
      writes: f.graph.writes.length,
      overview: f.items(),
      events: f.events().map(({ type, message }) => ({ type, message })),
    };
  };
  let last;
  for (const [i, step] of steps.entries()) {
    last = await seen(checked, step);
    assert.deepEqual(last, await seen(earlier, step), `${JSON.stringify(group)}, step ${i}`);
  }
  assert.equal(checked.load().stageCheck, undefined);
  return last;
}
for (const users of ['only', 'mixed'])
  test(`a stage with ${users} user members runs as before this check existed`, async (t) => {
    const wait = (hours, rows) => (f) => {
      f.advance(hours);
      if (rows !== undefined) f.collect(rows);
    };
    // First stage: silence and few failures continue after the delay, several failures stop.
    const group = { users };
    assert.equal((await compare(t, group, [wait(0), wait(47), wait(1)])).writes, 2);
    assert.equal((await compare(t, group, [wait(0), wait(1, 'ff'), wait(47, 'ff')])).writes, 2);
    const stopped = await compare(t, group, [wait(0), wait(1, 'fffii'), wait(47)]);
    assert.equal(stopped.rollout.pauseReason, 'failure breaker');
    assert.equal(stopped.writes, 1);
    assert.equal(stopped.overview[0].title, 'Example 2.0 fails on 3 of 5 devices that reported');
    assert.equal(stopped.overview[0].action.type, 'stopped-update');
    assert.deepEqual(
      stopped.events.map((event) => event.type),
      ['rollout.paused'],
    );
    // Devices that failed before the stage began do not count again.
    const known = await compare(t, group, [wait(0, 'fff'), wait(2, 'fff'), wait(46, 'fff')]);
    assert.equal(known.writes, 2);
    // Second stage: the counted first one passes, then the same rules follow.
    const second = { users, second: true };
    const begin = [wait(0), wait(48, 'iiiii')];
    assert.equal((await compare(t, second, [...begin, wait(47), wait(1)])).writes, 3);
    const later = await compare(t, second, [...begin, wait(1, 'iiiiifff'), wait(47)]);
    assert.equal(later.rollout.pauseReason, 'failure breaker');
    assert.equal(later.breaker.index, 1);
    assert.equal(later.writes, 2);
  });

test('the check ends with the first intent of a stage it cannot count, not before', async (t) => {
  const f = await fixture(t, { size: 30, group: { users: 'only', second: true } });
  await f.tick();
  f.advance(48);
  f.collect('ff' + 'i'.repeat(28));
  const { request } = f.graph,
    answers = [429, undefined];
  let sent = 0;
  f.graph.request = async (tenant, path, method, body, options) => {
    if (path.includes('publishingState')) assert.equal(f.load().stageCheck, true);
    if (method !== 'POST' || !path.endsWith('/assignments'))
      return request(tenant, path, method, body, options);
    const undo = options.onDispatch(),
      status = answers[sent++];
    assert.equal(f.load().stageCheck, undefined, 'stored before anything is written');
    // A refused write takes its intent back; an unanswered one may have arrived.
    if (status) undo(status);
    throw Object.assign(Error('refused'), status ? { status } : { code: 'ECONNRESET' });
  };
  await f.tick();
  assert.equal(sent, 1);
  assert.equal(f.load().stageCheck, true, 'the stage has not begun');
  f.advance(1);
  await f.tick();
  f.graph.request = request;
  assert.equal(sent, 2);
  assert.equal(f.load().stageCheck, undefined);
  // The stage that has begun is not held back by the results of the one before it.
  f.advance(0.1);
  await f.tick();
  assert.equal(f.load().status, 'active');
  assert.equal(f.load().pauseReason, undefined);
});

test('a stage added behind the last one leaves the rollout to the failure breaker', async (t) => {
  const f = await fixture(t, {
    scheduled: true,
    change: ([pilot, second]) => [pilot, second],
  });
  const [{ id }] = f.schedule(),
    load = () => f.store.get('rollout', id, 'lab');
  await f.tick();
  f.advance(48);
  f.collect('iiiii');
  const { list } = f.graph;
  // The answer to the last write is lost, and the customer adds a stage meanwhile.
  f.graph.list = async (tenant, path, ...rest) => {
    if (load().rings[1].assignmentPending) throw Object.assign(Error('later'), { status: 503 });
    return list(tenant, path, ...rest);
  };
  await f.tick();
  f.graph.list = list;
  assert.equal(load().stageCheck, true);
  const added = { ...f.rings[1], name: 'Third', groupIds: [randomUUID()] };
  f.store.put('subscription', {
    ...f.store.get('subscription', 'lab:recipe'),
    rings: [...f.rings, added],
  });
  f.advance(1);
  await f.tick();
  assert.equal(load().stageCheck, undefined);
  assert.deepEqual(stages(load()), ['assigned', 'assigned', 'pending']);
  f.advance(1);
  f.collect('iiiiifff');
  await f.tick();
  assert.equal(load().pauseReason, 'failure breaker');
});

test('a temporary Graph failure delays the stage instead of starting it uncounted', async (t) => {
  const f = await fixture(t);
  const { list } = f.graph;
  f.graph.list = async (tenant, path, ...args) => {
    if (path.endsWith('/members')) throw Object.assign(Error('Unavailable'), { status: 503 });
    return list(tenant, path, ...args);
  };
  await f.tick();
  assert.equal(f.graph.writes.length, 0);
  f.graph.list = list;
  f.advance(1);
  await f.tick();
  assert.equal(f.load().rings[0].members.length, 5);
  assert.equal(f.graph.writes.length, 1);
});

// Every way in which reading the devices of a stage can fail. None of them says that the stage
// cannot be counted.
const unreadable = {
  'no collection': { members: {} },
  'repeated page': { members: (path) => ({ value: [], '@odata.nextLink': path }) },
  'foreign next link': {
    members: { value: [], '@odata.nextLink': 'https://example.invalid/members' },
  },
  'not JSON': { error: { code: 'GRAPH_NON_JSON', httpStatus: 200 } },
  'member without a type': { members: { value: [{ id: 'x', deviceId: 'a0' }] } },
  'device without its ID': {
    members: { value: [{ id: 'x', '@odata.type': '#microsoft.graph.device' }] },
  },
  'empty member': { members: { value: [null] } },
  'group without its type': { group: { securityEnabled: true } },
  'group without its kind': { group: { groupTypes: [] } },
  'empty group': { group: null },
  'managed device without an ID': { managed: { value: [{ azureADDeviceId: 'a0' }] } },
  'managed device without its device ID': {
    managed: { value: [{ id: 'd0', operatingSystem: 'Windows' }] },
  },
  'managed devices without a collection': { managed: {} },
  'managed device without its system': {
    managed: {
      value: Array.from({ length: 10 }, (_, i) => ({ id: 'd' + i, azureADDeviceId: 'a' + i })),
    },
  },
  ...Object.fromEntries(
    [null, 42].flatMap((value) => [
      ['member type ' + value, { members: { value: [{ id: 'x', '@odata.type': value }] } }],
      [
        'system ' + value,
        {
          managed: {
            value: Array.from({ length: 10 }, (_, i) => ({
              id: 'd' + i,
              azureADDeviceId: 'a' + i,
              operatingSystem: i ? 'Windows' : value,
            })),
          },
        },
      ],
    ]),
  ),
  'device ID of another kind': {
    managed: { value: [{ id: 'd0', azureADDeviceId: {}, operatingSystem: 'Windows' }] },
  },
  ...Object.fromEntries(
    [400, 403, 404, 429, 500, 503].map((status) => ['HTTP ' + status, { error: { status } }]),
  ),
  timeout: { error: { code: 'GRAPH_TIMEOUT' } },
  'no connection': { error: { code: 'GRAPH_NETWORK' } },
};
// Answers the pages of the real paging instead of the finished lists of the fixture.
function failRead(f, { members, group, managed, error }) {
  const { request, list } = f.graph;
  const answer = (value, path) => {
    if (error) throw Object.assign(Error('Graph failed'), error);
    return typeof value === 'function' ? value(path) : value;
  };
  f.graph.request = async (tenant, path, ...rest) => {
    if (path.startsWith('https://example.invalid')) throw Error('Unexpected Graph address');
    if (path.endsWith('/members') && (members || error)) return answer(members, path);
    if (path.includes('managedDevices') && managed) return answer(managed, path);
    if (/^\/groups\/[^/]+\?\$select=id,securityEnabled/.test(path) && group !== undefined)
      return answer(group, path);
    return request(tenant, path, ...rest);
  };
  f.graph.list = async (tenant, path, ...rest) =>
    (path.endsWith('/members') && (members || error)) ||
    (path.includes('managedDevices') && managed)
      ? f.graph.listPages(tenant, path).then(({ items }) => items)
      : list(tenant, path, ...rest);
  return () => Object.assign(f.graph, { request, list });
}

test('no failed read of its devices starts a stage uncounted', async (t) => {
  for (const [name, answer] of Object.entries(unreadable)) {
    const f = await fixture(t);
    const restore = failRead(f, answer);
    await f.tick();
    assert.equal(f.graph.writes.length, 0, name);
    assert.equal(f.load().status, 'active', name);
    assert.equal(f.load().deliveryRetry.attempts, 1, name);
    assert.equal(f.load().stageCheck, true, name);
    restore();
    f.advance(1);
    await f.tick();
    assert.equal(f.load().rings[0].members?.length, 5, name);
    assert.equal(f.graph.writes.length, 1, name);
  }
});

test('a failed read of the pilot never opens the way to all devices', async (t) => {
  for (const name of ['no collection', 'repeated page', 'not JSON']) {
    const f = await fixture(t, { change: ([pilot, , last]) => [pilot, last] });
    const restore = failRead(f, unreadable[name]);
    await f.tick();
    restore();
    f.advance(1);
    await f.tick();
    f.advance(48);
    f.collect('ffiii');
    await f.tick();
    assert.equal(f.load().stageStop?.title, 'Example 2.0 fails on 2 of 5 devices', name);
    assert.equal(f.load().rings[1].code, 'STAGE_STOPPED', name);
    assert.equal(f.graph.writes.length, 1, name);
  }
});

test('a read that keeps failing pauses the update and says so, and resuming reads again', async (t) => {
  const f = await fixture(t);
  const restore = failRead(f, unreadable['no collection']);
  for (let i = 0; i < 8; i++) {
    await f.tick();
    f.advance(1);
  }
  assert.equal(f.graph.writes.length, 0);
  assert.equal(f.load().status, 'paused');
  assert.equal(f.load().stageCheck, true);
  const [item] = f.items();
  assert.equal(
    item.detail,
    'Delivery retries were exhausted. Intune did not list the devices of “Pilot”. Check that this customer granted Group.Read.All, Device.Read.All and DeviceManagementManagedDevices.Read.All, then choose “Resume rollout”.',
  );
  restore();
  assert.equal((await f.api('/tenants/lab/rollouts/roll/resume', 'POST', {})).status, 200);
  await f.tick();
  assert.equal(f.load().rings[0].members.length, 5);
  assert.equal(f.graph.writes.length, 1);
});

test('the cause of a failed device read stays in the server log', async (t) => {
  const f = await fixture(t);
  const log = t.mock.method(console, 'error', () => {});
  failRead(f, { error: { status: 503, message: 'secret-group of the directory' } });
  for (let i = 0; i < 8; i++) {
    await f.tick();
    assert.doesNotMatch(
      JSON.stringify([f.load(), f.store.events('lab'), f.store.events('')]),
      /secret/,
    );
    f.advance(1);
  }
  assert.equal(f.load().status, 'paused');
  assert.match(JSON.stringify(log.mock.calls.map((call) => call.arguments)), /secret-group/);
});

test('a failed device read is not shown to the next directory', async (t) => {
  for (const passes of [1, 8]) {
    const f = await fixture(t);
    failRead(f, unreadable['no collection']);
    for (let i = 0; i < passes; i++) {
      await f.tick();
      f.advance(1);
    }
    assert.equal(f.load().status, passes === 1 ? 'active' : 'paused');
    const seen = async () =>
      JSON.stringify([
        f.items(),
        ...(await Promise.all(
          ['/tenants/lab/state', '/msp'].map(async (url) => (await f.api(url)).data),
        )),
      ]);
    assert.match(await seen(), /did not list the devices/);
    f.store.put('tenant', { ...f.store.get('tenant', 'lab'), directoryId: 'other' });
    assert.doesNotMatch(await seen(), /did not list the devices/);
    await f.tick();
    assert.doesNotMatch(await seen(), /did not list the devices/);
    assert.equal(f.graph.writes.length, 0);
  }
});

test('only what a valid answer says makes a stage uncountable', async (t) => {
  const member = (type) => ({ members: { value: [{ id: 'x', '@odata.type': type }] } }),
    device = { '@odata.type': '#microsoft.graph.device' },
    row = (i, change) => ({
      id: 'd' + i,
      azureADDeviceId: 'a' + i,
      operatingSystem: 'Windows',
      ...change,
    }),
    windows = Array.from({ length: 10 }, (_, i) => row(i));
  for (const [name, answer, change] of [
    ['user', member('#microsoft.graph.user')],
    ['nested group', member('#microsoft.graph.group')],
    ['dynamic', { group: { securityEnabled: true, groupTypes: ['DynamicMembership'] } }],
    ['not a security group', { group: { securityEnabled: false, groupTypes: ['Unified'] } }],
    [
      'hidden members',
      { group: { securityEnabled: true, groupTypes: [], visibility: 'HiddenMembership' } },
    ],
    // A retry changes nothing about these devices, and an update must not wait for them forever.
    ['not in Intune', { members: { value: [{ ...device, deviceId: 'unknown' }] } }],
    ['not Windows', { managed: { value: windows.map((d) => ({ ...d, operatingSystem: 'iOS' })) } }],
    ['registered twice', { managed: { value: [...windows, row(10, { azureADDeviceId: 'a0' })] } }],
    ['filtered', {}, { filter: { id: randomUUID(), mode: 'include' } }],
  ]) {
    const f = await fixture(t, {
      change: ([pilot, ...others]) => [{ ...pilot, ...change }, ...others],
    });
    failRead(f, answer);
    f.worker.assignmentControls.validate = async () => {};
    await f.tick();
    assert.equal(f.graph.writes.length, 1, name);
    assert.equal(f.load().stageCheck, undefined, name);
  }
});

test('a group that cannot be counted is no reason to read the devices of the customer', async (t) => {
  for (const users of ['only', 'mixed']) {
    const f = await fixture(t, { group: { users } });
    const { list } = f.graph;
    f.graph.list = async (tenant, path, ...rest) => {
      if (path.includes('managedDevices'))
        throw Object.assign(Error('Graph 403: Forbidden'), { status: 403 });
      return list(tenant, path, ...rest);
    };
    await f.tick();
    assert.equal(f.graph.writes.length, 1, users);
    assert.equal(f.load().stageCheck, undefined, users);
  }
});

test('only the devices of the stage decide whether it can be counted', async (t) => {
  const windows = Array.from({ length: 10 }, (_, i) => ({
    id: 'd' + i,
    azureADDeviceId: 'a' + i,
    operatingSystem: 'Windows',
  }));
  for (const [name, others] of [
    ['registered twice', [{ ...windows[9], id: 'again' }]],
    ['not Windows', [{ id: 'phone', azureADDeviceId: 'phone', operatingSystem: 'iOS' }]],
    ['no system', [{ id: 'x', azureADDeviceId: 'x', operatingSystem: null }]],
    ['no device ID', [{ id: 'x', azureADDeviceId: null, operatingSystem: 'Windows' }]],
    [
      'many',
      Array.from({ length: 100000 }, (_, i) => ({
        id: 'm' + i,
        azureADDeviceId: 'm' + i,
        operatingSystem: 'Windows',
      })),
    ],
  ]) {
    const f = await fixture(t);
    failRead(f, { managed: { value: [...windows, ...others] } });
    await f.tick();
    assert.deepEqual(f.load().rings[0].members, ['d0', 'd1', 'd2', 'd3', 'd4'], name);
  }
  // An excluded device is not one of the stage either.
  const f = await fixture(t, { group: { excluded: true } });
  failRead(f, { managed: { value: windows.slice(1) } });
  await f.tick();
  assert.deepEqual(f.load().rings[0].members, ['d1', 'd2', 'd3', 'd4']);
});

test('a report that changes while the stage is prepared stops it before the first write', async (t) => {
  const f = await fixture(t);
  await f.tick();
  f.advance(48);
  f.collect('iiiii');
  const { request } = f.graph;
  f.graph.request = async (tenant, path, ...args) => {
    if (path.includes('publishingState')) f.collect('ffiii');
    return request(tenant, path, ...args);
  };
  await f.tick();
  f.graph.request = request;
  assert.equal(f.graph.writes.length, 1);
  assert.equal(f.load().status, 'paused');
  assert.equal(f.load().rings[1].assignmentIntendedAt, undefined);
  assert.equal((await (await f.review()).choose('continue')).status, 200);
  await f.tick();
  assert.equal(f.graph.writes.length, 2);
});

test('a restart between the check and the first write checks again', async (t) => {
  const f = await fixture(t);
  await f.tick();
  f.advance(48);
  f.collect('iiiii');
  const { request } = f.graph;
  f.graph.request = async (tenant, path, ...args) => {
    if (path.includes('publishingState')) throw Object.assign(Error('stopped'), { status: 503 });
    return request(tenant, path, ...args);
  };
  await f.tick();
  f.graph.request = request;
  f.worker.recover();
  assert.notEqual(stageToCheck(f.load(), start + 60 * hour), null);
  f.advance(1);
  f.collect('ffiii');
  await f.tick();
  assert.equal(f.load().status, 'paused');
  assert.equal(f.graph.writes.length, 1);
});

for (const answered of [true, false])
  test(`a stage that has begun is finished whatever the reports say, first write ${answered ? 'accepted' : 'unanswered'}`, async (t) => {
    const f = await fixture(t);
    await f.tick();
    f.advance(48);
    f.collect('iiiii');
    const { request } = f.graph;
    let sent = false;
    const lost = () => Object.assign(Error('no response'), { code: 'ECONNRESET' });
    f.graph.request = async (...args) => {
      if (sent && args[1].endsWith('/assignments')) throw lost();
      const answer = await request(...args);
      if (args[2] === 'POST' && args[1].endsWith('/assignments')) {
        sent = true;
        if (!answered) throw lost();
      }
      return answer;
    };
    await f.tick();
    f.graph.request = request;
    assert.equal(f.graph.writes.length, 2);
    assert.equal(f.load().rings[1].status, 'pending');
    f.worker.recover();
    f.collect('ffiii');
    for (let i = 0; i < 3; i++) {
      f.advance(1);
      await f.tick();
    }
    assert.equal(f.load().status, 'active');
    assert.equal(f.load().stageStop, undefined);
    assert.equal(f.load().rings[1].status, 'assigned');
    assert.equal(f.graph.writes.length, 2, 'the stage is not written twice');
    assert.equal((await f.api(f.path)).status, 409, 'there is nothing to decide');
  });

test('decision, rollout and audit entry are one step', async (t) => {
  const f = await fixture(t);
  const audit = f.store.audit.bind(f.store);
  const failing = (action) => {
    f.store.audit = (actor, tenant, name, ...rest) => {
      if (name === action) throw Error('disk full');
      return audit(actor, tenant, name, ...rest);
    };
  };
  await f.tick();
  f.advance(48);
  f.collect('ffiii');
  failing('rollout.stopped');
  await f.tick();
  assert.equal(f.load().status, 'active');
  assert.equal(f.graph.writes.length, 1, 'the next stage does not start unchecked');
  f.store.audit = audit;
  await f.tick();
  assert.equal(f.load().status, 'paused');
  const review = await f.review();
  for (const [choice, action] of [
    ['continue', 'rollout.resume'],
    ['stop', 'rollout.cancel'],
  ]) {
    failing(action);
    assert.notEqual((await review.choose(choice)).status, 200);
    assert.equal(f.load().status, 'paused');
    assert.ok(f.load().stageStop);
    assert.equal(f.load().rings[1].continuedAt, undefined);
  }
  f.store.audit = audit;
  assert.equal((await review.choose('continue')).status, 200);
});

test('a newer version waits until the stopped one is decided', async (t) => {
  const f = await fixture(t, { scheduled: true });
  const [{ id }] = f.schedule();
  await f.tick();
  f.advance(48);
  f.collect('ffiii');
  await f.tick();
  f.graph.add('lab', /** @type {any} */ ('next'));
  f.store.put('publication', {
    ...f.publication,
    id: 'next',
    appId: 'next',
    version: '3.0',
    createdAt: iso(start + 48 * hour),
  });
  assert.equal(f.schedule().length, 1);
  assert.ok(f.store.get('rollout', id).stageStop);
  assert.deepEqual(
    f.items().map((item) => item.action.type),
    ['stopped-update'],
  );
  const url = '/tenants/lab/stopped-updates/' + id,
    { revision } = (await f.api(url)).data;
  assert.equal((await f.api(url, 'POST', { action: 'stop', revision })).status, 200);
  assert.deepEqual(
    f
      .schedule()
      .map((row) => [row.version, row.status])
      .sort(),
    [
      ['2.0', 'cancelled'],
      ['3.0', 'active'],
    ],
  );
});

test('switching updates off and on again keeps the check', async (t) => {
  const f = await fixture(t, { scheduled: true });
  f.schedule();
  await f.tick();
  const sub = f.store.get('subscription', 'lab:recipe');
  f.advance(48);
  f.collect('ffiii');
  f.store.put('subscription', { ...sub, enabled: false });
  await f.tick();
  assert.equal(f.store.all('rollout', 'lab')[0].status, 'cancelled');
  f.store.put('subscription', sub);
  f.schedule();
  await f.tick();
  assert.equal(f.graph.writes.length, 1);
  assert.equal(f.store.all('rollout', 'lab').filter((r) => r.stageStop).length, 1);
});

test('a policy saved before the first stage begins applies instead of the check', async (t) => {
  const enabled = { ...defaultHealthPolicy(), enabled: true, minimumDevices: 2 };
  for (const policy of [enabled, { ...enabled, enabled: false }])
    for (const later of [false, true]) {
      const f = await fixture(t, later ? {} : { saved: policy });
      assert.equal(f.load().stageCheck, later || undefined);
      if (later) f.healthGates.configure(f.tenant, { expectedDirectoryId: 'dir', policy }, 'admin');
      await f.tick();
      assert.equal(f.load().stageCheck, undefined);
      assert.equal(f.load().healthPolicy.enabled, policy.enabled);
      f.advance(1);
      f.collect('fffii');
      await f.tick();
      assert.equal(f.load().pauseReason, 'failure breaker');
    }
  // One saved after that changes nothing.
  const f = await fixture(t);
  await f.tick();
  f.healthGates.configure(f.tenant, { expectedDirectoryId: 'dir', policy: enabled }, 'admin');
  f.advance(48);
  f.collect('ffiii');
  await f.tick();
  assert.ok(f.load().stageStop);
});

test('the default is kept by an unchanged save and restored by an administrator', async (t) => {
  const f = await fixture(t);
  const url = '/tenants/lab/health-gates',
    save = (input) => f.api(url + '/policy', 'PUT', { expectedDirectoryId: 'dir', ...input });
  const { data } = await f.api(url);
  assert.equal(data.saved, false);
  await save({ policy: data.policy });
  assert.equal((await f.api(url)).data.saved, false);
  await save({ policy: { ...data.policy, enabled: true } });
  assert.equal((await f.api(url)).data.saved, true);
  assert.equal((await save({ useDefault: true, expectedDirectoryId: 'other' })).status, 409);
  f.store.put('user', {
    id: 'operator',
    name: 'operator',
    role: 'operator',
    tenantIds: ['lab'],
    passwordHash: passwordHash('Local test account'),
  });
  await f.login('operator', 'Local test account');
  assert.equal((await save({ useDefault: true })).status, 403);
  await f.login();
  assert.equal((await save({ useDefault: true })).status, 200);
  assert.equal((await f.api(url)).data.saved, false);
  assert.equal(
    f.store.db.prepare("SELECT COUNT(*) n FROM audit WHERE action='health.policy.default'").get().n,
    1,
  );
});

test('reports are collected every four hours while a stage waits for them', async (t) => {
  const f = await fixture(t);
  const asked = [];
  f.healthGates.reporting = /** @type {any} */ ({
    collect: async (tenant, appId) => asked.push(appId),
  });
  await f.tick();
  f.healthGates.scheduleReports();
  assert.deepEqual(asked, [], 'nothing is needed before the next stage is due');
  f.advance(48);
  for (const [hours, count] of [
    [0, 1],
    [3, 1],
    [1, 2],
  ]) {
    f.advance(hours);
    f.healthGates.scheduleReports();
    assert.equal(asked.length, count);
  }
});

test('a stop of another directory is neither shown, sent nor decided', async (t) => {
  const f = await fixture(t);
  f.notifications.save(
    '*',
    notificationConfigFixture({ events: ['rollout.paused', 'rollout.recovered'] }),
    'admin',
  );
  await stop(f);
  const review = await f.review();
  f.store.put('tenant', {
    ...f.store.get('tenant', 'lab'),
    name: 'Fabrikam',
    directoryId: 'other',
    directoryChangedAt: iso(start + 48 * hour),
  });
  assert.equal((await f.api(f.path)).status, 409);
  assert.equal((await review.choose('continue')).status, 409);
  assert.deepEqual(
    f.items().map((item) => [item.title, item.detail]),
    [['Update rings paused', 'Version 2.0 is paused.']],
  );
  assert.deepEqual(f.events(), []);
  // Nobody accepts results here that the page does not show.
  const held = await f.api('/tenants/lab/rollouts/roll/resume', 'POST', {});
  assert.equal(held.status, 409);
  assert.match(held.data.error, /belongs to another Intune directory/);
  assert.equal((await f.api('/tenants/lab/state')).data.rollout[0].stoppedElsewhere, true);
  const elsewhere = f.store.get('tenant', 'lab');
  f.store.put('tenant', { ...elsewhere, directoryId: 'dir' });
  assert.equal((await f.review()).title, review.title, 'the review is back with its directory');
  f.store.put('tenant', elsewhere);
  f.collect('iiiii');
  await f.tick();
  assert.equal(f.load().status, 'paused');
  assert.equal((await f.api('/tenants/lab/rollouts/roll/cancel', 'POST', {})).status, 200);
  const { rollout, audit } = (await f.api('/tenants/lab/state')).data;
  assert.doesNotMatch(JSON.stringify([f.events(), rollout, audit]), /fails on|Laptop|user\d/);
  assert.equal(f.graph.writes.length, 1);
});

test('a filter of a later stage does not decide which devices count', async (t) => {
  const f = await fixture(t, {
    change: ([pilot, second, last]) => [
      pilot,
      second,
      { ...last, filter: { id: randomUUID(), mode: 'include' } },
    ],
  });
  await f.tick();
  f.advance(48);
  f.collect('iii');
  await f.tick();
  assert.equal(f.graph.writes.length, 1, '3 of 5 devices are too few');
  // One of the five failed, whatever devices of nobody's group report.
  f.collect('f....iii');
  await f.tick();
  assert.equal(f.load().stageStop.title, 'Example 2.0 fails on 1 of 5 devices');
});

test('an empty stage never passes on other devices and asks after seven days', async (t) => {
  for (const group of [{ empty: true }, { excluded: 'all' }]) {
    const f = await fixture(t, { group });
    // There is nothing to look up, so this needs no permission.
    failRead(f, { managed: {} });
    await f.tick();
    const written = f.graph.writes.length;
    f.advance(48);
    f.collect('.....iiiii');
    await f.tick();
    assert.equal(f.graph.writes.length, written);
    assert.deepEqual(stages(f.load()), ['assigned', 'pending', 'pending']);
    f.advance(5 * 24);
    f.collect('.....iiiii');
    await f.tick();
    assert.equal(f.load().stageStop.title, '“Pilot” has no devices that can report Example 2.0');
  }
});

test('a stop is decided in its dialog only', async (t) => {
  const f = await fixture(t);
  await stop(f);
  for (const action of ['pause', 'resume', 'cancel']) {
    const { status, data } = await f.api('/tenants/lab/rollouts/roll/' + action, 'POST', {});
    assert.equal(status, 409, action);
    assert.match(data.error, /^Example 2\.0 stopped .*Review update/);
  }
  assert.ok(f.load().stageStop);
  assert.equal(f.events().length, 1);
  assert.equal((await (await f.review()).choose('continue')).status, 200);
  // Any other pause keeps its buttons.
  for (const action of ['pause', 'resume', 'cancel'])
    assert.equal(
      (await f.api('/tenants/lab/rollouts/roll/' + action, 'POST', {})).status,
      200,
      action,
    );
});

test('the dialog shows the stored failures and what the newest report says about them', async (t) => {
  const f = await fixture(t);
  await stop(f);
  const read = async () => (await f.review()).rows.map((row) => row.title),
    [reason] = await read(),
    first = await f.review();
  f.advance(1);
  f.collect('ifiii');
  f.store.put('deploymentTelemetryHistory', {
    ...f.store.get('deploymentTelemetry', JSON.stringify(['lab', 'app'])),
    id: 'earlier',
  });
  assert.deepEqual(await read(), ['Installed since', reason]);
  // The newest report is the only later evidence: without the device, the stored reason stays.
  f.advance(1);
  f.collect('.n...');
  assert.deepEqual(await read(), [reason, 'Not applicable since']);
  f.collect('ii', { devices: { complete: false, rows: deviceRows('ii', start + 50 * hour) } });
  assert.deepEqual(await read(), [reason, reason]);
  // Rows from before the stored failure are not newer, and pending is not a result.
  f.collect('', { devices: { complete: true, rows: deviceRows('ip', start + hour) } });
  assert.deepEqual(await read(), [reason, reason]);
  f.advance(1);
  const at = start + 51 * hour,
    rows = [...deviceRows('fi', at - 1000), ...deviceRows('i', at)];
  f.collect('', { devices: { complete: true, rows } });
  assert.deepEqual(await read(), ['No clear result yet', 'Installed since']);
  // Newer results do not make a decision outdated.
  assert.equal((await first.choose('continue')).status, 200);
});

test('a decision is about the next stage it was shown with', async (t) => {
  const f = await fixture(t, { scheduled: true });
  const [{ id }] = f.schedule(),
    load = () => f.store.get('rollout', id, 'lab'),
    url = '/tenants/lab/stopped-updates/' + id;
  await f.tick();
  f.advance(48);
  f.collect('ffiii');
  await f.tick();
  const read = async () => (await f.api(url)).data,
    decide = (data, action = 'continue') => f.api(url, 'POST', { action, revision: data.revision });
  const before = await read();
  assert.equal(before.next.name, 'Second');
  const [pilot, , last] = f.rings;
  f.store.put('subscription', {
    ...f.store.get('subscription', 'lab:recipe'),
    rings: [pilot, last],
  });
  assert.equal((await decide(before)).status, 409);
  assert.ok(load().stageStop);
  assert.equal(load().rings[1].name, 'Second', 'a refused decision saves nothing');
  const changed = await read();
  assert.equal(changed.next.name, 'Everyone else');
  assert.equal(changed.last, true);
  assert.equal((await decide(changed)).status, 200);
  await f.tick();
  assert.deepEqual(
    load().rings.map((ring) => [ring.name, ring.status]),
    [
      ['Pilot', 'assigned'],
      ['Everyone else', 'assigned'],
    ],
  );
  assert.equal(f.events().length, 2, 'one stop, one resolution');
});

test('stages that cannot continue as reviewed can only be kept stopped', async (t) => {
  for (const [name, change] of [
    ['definition', { rings: ([pilot, ...others]) => [{ ...pilot, deadlineDays: 3 }, ...others] }],
    ['exclusions', { rings: (r) => r.map((x) => ({ ...x, excludeGroupIds: [randomUUID()] })) }],
    ['order', { rings: ([pilot, ...others]) => [...others, pilot] }],
    ['no stages', { rings: () => [] }],
    ['delivery', { assignmentMode: 'inherit' }],
  ]) {
    const f = await fixture(t, { scheduled: true });
    const [{ id }] = f.schedule(),
      load = () => f.store.get('rollout', id, 'lab'),
      url = '/tenants/lab/stopped-updates/' + id;
    await f.tick();
    f.advance(48);
    f.collect('ffiii');
    await f.tick();
    assert.equal((await f.api(url)).data.canContinue, true, name);
    const sub = f.store.get('subscription', 'lab:recipe');
    f.store.put('subscription', {
      ...sub,
      ...change,
      ...(change.rings ? { rings: change.rings(sub.rings) } : {}),
    });
    const { data } = await f.api(url),
      stored = load(),
      decide = (action) => f.api(url, 'POST', { action, revision: data.revision });
    assert.equal(data.canContinue, false, name);
    const refused = await decide('continue');
    assert.equal(refused.status, 409, name);
    assert.match(refused.data.error, /cannot continue/);
    assert.deepEqual(load(), stored, 'nothing is stored');
    assert.equal((await decide('stop')).status, 200, name);
    assert.equal(load().status, 'cancelled');
  }
});

test('of two failures of one device the newest is the reason, whatever the row order', async (t) => {
  for (const reverse of [false, true]) {
    const f = await fixture(t);
    await f.tick();
    f.advance(48);
    const older = deviceRows('ff', start + hour),
      newer = deviceRows('f', start + 2 * hour).map((row) => ({ ...row, errorCode: 1618 })),
      rows = [...older, ...newer];
    f.collect('', { devices: { complete: true, rows: reverse ? rows.reverse() : rows } });
    await f.tick();
    assert.match((await f.review()).rows[0].code, /0x0*652/i);
  }
});

test('a known error names its meaning, also when it does not tell who can solve it', async (t) => {
  const f = await fixture(t);
  await f.tick();
  f.advance(48);
  const rows = deviceRows('ff', start + hour).map((row) => ({ ...row, errorCode: 112 }));
  f.collect('', { devices: { complete: true, rows } });
  await f.tick();
  const [row] = (await f.review()).rows;
  assert.match(JSON.stringify(row), /Not enough disk space/);
  assert.doesNotMatch(JSON.stringify(row), /does not know this error/);
});

test('a stop whose last further stage was removed can still be finished', async (t) => {
  const f = await fixture(t, { scheduled: true });
  const [{ id }] = f.schedule(),
    url = '/tenants/lab/stopped-updates/' + id;
  await f.tick();
  f.advance(48);
  f.collect('ffiii');
  await f.tick();
  f.store.put('subscription', {
    ...f.store.get('subscription', 'lab:recipe'),
    rings: [f.rings[0]],
  });
  const { data } = await f.api(url);
  assert.equal(data.next, null);
  assert.equal(
    (await f.api(url, 'POST', { action: 'continue', revision: data.revision })).status,
    200,
  );
  await f.tick();
  assert.equal(f.store.get('rollout', id, 'lab').status, 'completed');
  assert.equal(f.graph.writes.length, 1);
});

test('a stop has its own alert and resolution beside the usual health alerts', async (t) => {
  const f = await fixture(t);
  f.notifications.save(
    'lab',
    notificationConfigFixture({
      events: [
        'rollout.paused',
        'rollout.recovered',
        'update-health.issue',
        'update-health.resolved',
      ],
    }),
    'admin',
  );
  const issue = (deviceCount, change = {}) =>
    f.store.put('updateHealthIssue', {
      id: 'installer',
      tenantId: 'lab',
      directoryId: 'dir',
      recipeId: 'recipe',
      appId: 'app',
      version: '2.0',
      class: 'installer',
      status: 'open',
      deviceCount,
      reportingDeviceCount: 5,
      evidenceAt: iso(start + 48 * hour),
      lastSeenAt: iso(start + 48 * hour),
      fingerprint: 'installer',
      ...change,
    });
  const types = () =>
      f
        .events()
        .map((event) => event.type)
        .sort(),
    kinds = () => f.items().map((item) => item.kind);
  await stop(f);
  issue(2);
  assert.deepEqual(types(), ['rollout.paused', 'update-health.issue']);
  assert.deepEqual(kinds().sort(), ['rollout', 'updateHealth']);
  issue(2, { status: 'resolved' });
  assert.deepEqual(types(), ['rollout.paused', 'update-health.issue', 'update-health.resolved']);
  await (await f.review()).choose('continue');
  assert.deepEqual(types(), [
    'rollout.paused',
    'rollout.recovered',
    'update-health.issue',
    'update-health.resolved',
  ]);
  issue(2);
  assert.deepEqual(kinds(), ['updateHealth']);
});

test('an update the worker would end is neither offered nor continued', async (t) => {
  const policy = (change) => (f) =>
    f.store.put('subscription', { ...f.store.get('subscription', 'lab:recipe'), ...change });
  for (const [name, change, reason] of [
    ['updates off', policy({ enabled: false }), /policy was turned off or changed/],
    ['build only', policy({ autoPublish: false }), /policy was turned off or changed/],
    ['purpose', policy({ updatePurpose: 'install' }), /policy was turned off or changed/],
    [
      'newer version',
      (f) =>
        f.store.put('publication', {
          ...f.publication,
          id: 'new',
          appId: 'b',
          version: '3.0',
          assignmentsInheritedAt: iso(start),
        }),
      /superseded .* by 3\.0\. Keep this update stopped and review the newer version\.$/,
    ],
    [
      'campaign target',
      (f, id) =>
        f.store.put('rollout', { ...f.store.get('rollout', id, 'lab'), campaignTargetId: 'gone' }),
      /./,
    ],
  ]) {
    const f = await fixture(t, { scheduled: true });
    const [{ id }] = f.schedule(),
      load = () => f.store.get('rollout', id, 'lab'),
      url = '/tenants/lab/stopped-updates/' + id,
      read = async () => (await f.api(url)).data,
      decide = (data, action) => f.api(url, 'POST', { action, revision: data.revision });
    await f.tick();
    f.advance(48);
    f.collect('ffiii');
    await f.tick();
    const before = await read();
    assert.equal(before.canContinue, true, name);
    change(f, id);
    const stored = load(),
      data = await read();
    assert.equal(data.canContinue, false, name);
    assert.match(data.note, reason, name);
    // Neither the dialog opened before the change nor the current one.
    assert.equal((await decide(before, 'continue')).status, 409, name);
    const refused = await decide(data, 'continue');
    assert.equal(refused.status, 409, name);
    assert.ok(refused.data.error.endsWith(data.note), name);
    assert.deepEqual(load(), stored, 'nothing is stored');
    assert.equal(f.events().length, 1, 'nothing is announced');
    assert.equal((await decide(data, 'stop')).status, 200, name);
    assert.equal(load().status, 'cancelled');
  }
});

test('whatever stands in the way must be solved before a stopped update continues', async (t) => {
  const tenant = (f, change) =>
      f.store.put('tenant', { ...f.store.get('tenant', 'lab'), ...change }),
    policy = (f, change) =>
      f.store.put('subscription', { ...f.store.get('subscription', 'lab:recipe'), ...change });
  for (const [name, block, solve, reason] of [
    [
      'paused updates',
      (f) => policy(f, { paused: true }),
      (f) => policy(f, { paused: false }),
      /^Automatic updates are paused\. To continue, resolve this first/,
    ],
    [
      'lost connection',
      (f) => tenant(f, { connectionStatus: 'disconnected' }),
      (f) => tenant(f, { connectionStatus: 'connected' }),
      /Intune connection needs attention/,
    ],
    [
      'failed connection',
      (f) => tenant(f, { connectionStatus: 'error' }),
      (f) => tenant(f, { connectionStatus: 'connected' }),
      /^The last connection to Intune failed/,
    ],
    [
      'an edit of the app',
      (f) => f.worker.deployment.locks.add('lab:app'),
      (f) => f.worker.deployment.locks.delete('lab:app'),
      /^Another operation is working .* Wait until it has finished/,
    ],
    [
      'storage maintenance',
      (f) => (f.worker.storage = { locked: true }),
      (f) => (f.worker.storage = undefined),
      /^Another operation is working/,
    ],
    [
      'another operation',
      (f) => {
        f.allowed = f.worker.deployment.assertLifecycleAvailable;
        f.worker.deployment.assertLifecycleAvailable = () => {
          throw Object.assign(Error('Another operation is running for this app.'), { status: 409 });
        };
      },
      (f) => (f.worker.deployment.assertLifecycleAvailable = f.allowed),
      /Another operation/,
    ],
  ]) {
    const f = await fixture(t, { scheduled: true });
    const [{ id }] = f.schedule(),
      load = () => f.store.get('rollout', id, 'lab'),
      url = '/tenants/lab/stopped-updates/' + id,
      read = async () => (await f.api(url)).data,
      decide = (data) => f.api(url, 'POST', { action: 'continue', revision: data.revision });
    await f.tick();
    f.advance(48);
    f.collect('ffiii');
    await f.tick();
    const before = await read();
    block(f);
    const data = await read();
    assert.equal(data.canContinue, false, name);
    assert.match(data.note, reason, name);
    for (const view of [before, data]) assert.equal((await decide(view)).status, 409, name);
    assert.ok(load().stageStop, name);
    solve(f);
    assert.equal((await decide(await read())).status, 200, name);
    await f.tick();
    assert.equal(f.graph.writes.length, 2, name);
  }
});

test('a pause does not hide that a newer version replaced the stopped one', async (t) => {
  const f = await fixture(t, { scheduled: true });
  const [{ id }] = f.schedule(),
    url = '/tenants/lab/stopped-updates/' + id,
    pause = (paused) =>
      f.store.put('subscription', { ...f.store.get('subscription', 'lab:recipe'), paused });
  await f.tick();
  f.advance(48);
  f.collect('ffiii');
  await f.tick();
  pause(true);
  f.store.put('publication', {
    ...f.publication,
    id: 'new',
    appId: 'b',
    version: '3.0',
    assignmentsInheritedAt: iso(start),
  });
  for (const reason of [/paused/, /superseded .* by 3\.0/]) {
    const { data } = await f.api(url);
    assert.equal(data.canContinue, false);
    assert.match(data.note, reason);
    const { revision } = data;
    assert.equal((await f.api(url, 'POST', { action: 'continue', revision })).status, 409);
    pause(false);
  }
});

test('a decision releases the results, not the delay or the approval of the next stage', async (t) => {
  for (const [name, change, approval] of [
    ['longer delay', ([pilot, second, last]) => [pilot, { ...second, delayHours: 144 }, last]],
    ['next stage removed', ([pilot, , last]) => [pilot, { ...last, delayHours: 144 }]],
    [
      'approval',
      ([pilot, second, last]) => [
        pilot,
        { ...second, delayHours: 144, requireApproval: true },
        last,
      ],
      true,
    ],
  ]) {
    const f = await fixture(t, { scheduled: true });
    const [{ id }] = f.schedule(),
      load = () => f.store.get('rollout', id, 'lab'),
      url = '/tenants/lab/stopped-updates/' + id;
    await f.tick();
    f.advance(48);
    f.collect('ffiii');
    await f.tick();
    f.store.put('subscription', {
      ...f.store.get('subscription', 'lab:recipe'),
      rings: change(f.rings),
    });
    const { data } = await f.api(url);
    assert.equal(data.next.approval, !!approval, name);
    assert.equal(data.next.due, iso(start + 144 * hour), name);
    const { revision } = data;
    assert.equal((await f.api(url, 'POST', { action: 'continue', revision })).status, 200, name);
    await f.tick();
    assert.equal(f.graph.writes.length, 1, name);
    f.advance(96);
    if (approval) {
      await f.tick();
      assert.equal(f.graph.writes.length, 1);
      assert.equal(f.items()[0].kind, 'approval');
      await f.api(`/tenants/lab/rollouts/${id}/approve`, 'POST', { index: 1 });
    }
    await f.tick();
    assert.equal(f.graph.writes.length, 2, name);
    assert.equal(load().rings[1].status, 'assigned', name);
  }
});

test('a stage changed after the decision follows the normal rules again', async (t) => {
  const f = await fixture(t, {
    scheduled: true,
    change: ([pilot, second, last]) => [pilot, { ...second, requireApproval: true }, last],
  });
  const [{ id }] = f.schedule(),
    load = () => f.store.get('rollout', id, 'lab'),
    url = '/tenants/lab/stopped-updates/' + id;
  await f.tick();
  f.advance(48);
  f.collect('ffiii');
  await f.tick();
  const { revision } = (await f.api(url)).data;
  assert.equal((await f.api(url, 'POST', { action: 'continue', revision })).status, 200);
  const sub = f.store.get('subscription', 'lab:recipe'),
    [pilot, second, last] = sub.rings;
  f.store.put('subscription', { ...sub, rings: [pilot, { ...second, delayHours: 72 }, last] });
  await f.tick();
  assert.equal(load().rings[1].continuedAt, undefined);
  assert.deepEqual(f.items(), [], 'not due yet');
  f.advance(24);
  f.collect('ffiii');
  await f.tick();
  assert.ok(load().stageStop, 'the results count again');
  assert.equal(f.graph.writes.length, 1);
});

test('no list shows a stop or a wait of a previous directory', async (t) => {
  for (const kind of ['stop', 'wait']) {
    const f = await fixture(t);
    if (kind === 'stop') await stop(f);
    else {
      await f.tick();
      f.advance(48);
      await f.tick();
    }
    const { title, detail } = f.load().stageStop || f.load().stageWait,
      breaker = async () => {
        const [{ data: workspace }, { data: msp }] = await Promise.all(
          ['/tenants/lab/state', '/msp'].map((url) => f.api(url)),
        );
        return [...workspace.rollout, ...msp.rollouts].map((row) => row.breakerEvidence);
      },
      lists = async () => {
        const answers = await Promise.all(['/tenants/lab/state', '/msp'].map((url) => f.api(url)));
        return answers.map(({ status, data }) => {
          assert.equal(status, 200);
          return JSON.stringify(data);
        });
      };
    for (const text of await lists()) assert.ok(text.includes(title), kind);
    for (const evidence of await breaker()) assert.ok(evidence.state, kind);
    f.store.put('tenant', { ...f.store.get('tenant', 'lab'), directoryId: 'other' });
    // The worker has not run yet.
    assert.deepEqual(await breaker(), [undefined, undefined]);
    for (const text of await lists())
      for (const part of [title, detail]) assert.ok(!text.includes(part), `${kind}: ${part}`);
    await f.tick();
    for (const text of await lists())
      for (const part of [title, detail]) assert.ok(!text.includes(part), `${kind}: ${part}`);
    assert.deepEqual(await breaker(), [undefined, undefined]);
  }
});

test('a breaker pause of a previous directory shows no counts anywhere', async (t) => {
  for (const checked of [true, false]) {
    const f = await fixture(t, { checked, group: { users: 'only' } });
    await f.tick();
    f.advance(1);
    f.collect('fffii');
    await f.tick();
    assert.equal(f.load().pauseReason, 'failure breaker');
    const seen = async () =>
      JSON.stringify([
        f.items(),
        ...(await Promise.all(
          ['/tenants/lab/state', '/msp'].map(async (url) => (await f.api(url)).data),
        )),
      ]);
    const counts = /failure breaker|3 of 5|"(?:failed|reported)":[35]\b/i;
    assert.match(await seen(), counts);
    f.store.put('tenant', { ...f.store.get('tenant', 'lab'), directoryId: 'other' });
    assert.doesNotMatch(await seen(), counts);
    assert.equal(f.items()[0].title, 'Update rings paused', 'the pause itself stays visible');
    // A version without the review paused it: nobody can accept the hidden failures either.
    store0571(f, ({ stageStop, ...rollout }) => ({
      ...rollout,
      breakerEvidence: { ...rollout.breakerEvidence, stoppedAt: undefined },
    }));
    assert.equal((await f.api('/tenants/lab/state')).data.rollout[0].stoppedElsewhere, true);
    for (const [action, body, status] of [
      ['resume', {}, 409],
      ['approve', { index: 1 }, 409],
      ['cancel', {}, 200],
    ])
      assert.equal(
        (await f.api(`/tenants/lab/rollouts/roll/${action}`, 'POST', body)).status,
        status,
        action,
      );
  }
});

test('cancelling a campaign target is one step, and a retry completes it', async (t) => {
  for (const failing of ['rollout.cancel', 'campaign.target.cancelled']) {
    const f = await fixture(t);
    f.store.put('campaign', {
      id: 'campaign',
      managed: true,
      status: 'running',
      targets: [{ id: 'target', tenantId: 'lab' }],
    });
    f.store.put('campaignTarget', {
      id: 'target',
      campaignId: 'campaign',
      tenantId: 'lab',
      directoryId: 'dir',
      recipeId: 'recipe',
      status: 'running',
      checkpoints: {},
    });
    f.store.put('job', {
      id: 'job',
      kind: 'assign',
      tenantId: 'lab',
      status: 'queued',
      payload: { campaignTargetId: 'target', recipeId: 'recipe' },
    });
    await stop(f);
    f.store.put('rollout', { ...f.load(), campaignId: 'campaign', campaignTargetId: 'target' });
    const audit = f.store.audit.bind(f.store),
      cancel = () => f.worker.mspManagement.cancel('campaign', undefined, 'admin'),
      status = () =>
        ['campaignTarget', 'job', 'rollout'].map(
          (kind) =>
            f.store.get(kind, { campaignTarget: 'target', job: 'job' }[kind] || 'roll').status,
        );
    f.store.audit = (actor, tenant, name, ...rest) => {
      if (name === failing) throw Error('disk full');
      return audit(actor, tenant, name, ...rest);
    };
    assert.throws(cancel, /disk full/);
    f.store.audit = audit;
    assert.deepEqual(status(), ['running', 'queued', 'paused'], failing);
    cancel();
    assert.deepEqual(status(), ['cancelled', 'cancelled', 'cancelled']);
    assert.deepEqual(
      f.events().map((event) => event.type),
      ['rollout.paused', 'rollout.recovered'],
    );
  }
});

test('an approval is announced after the results are there, as Overview shows it', async (t) => {
  const f = await fixture(t, {
    change: ([pilot, second, last]) => [pilot, { ...second, requireApproval: true }, last],
  });
  f.notifications.save(
    'lab',
    notificationConfigFixture({ events: ['approval.needed', 'approval.resolved'] }),
    'admin',
  );
  await f.tick();
  f.advance(48);
  f.collect('iii');
  await f.tick();
  assert.equal(f.items()[0].title, 'Example 2.0 waits for device reports');
  assert.deepEqual(f.events(), []);
  f.collect('iiii');
  await f.tick();
  assert.equal(f.items()[0].kind, 'approval');
  assert.deepEqual(
    f.events().map((event) => event.type),
    ['approval.needed'],
  );
  // A report that is missing again neither repeats nor resolves it.
  f.collect('iii');
  await f.tick();
  assert.equal(f.events().length, 1);
});

// Throws once at the read with this number, counted from the moment `armed` says so.
function failStoreRead(f, number, armed = () => true) {
  const { get, all } = f.store;
  let reads = 0;
  for (const [name, read] of Object.entries({ get, all }))
    f.store[name] = function (...args) {
      if (armed() && ++reads === number) throw Error('database is locked');
      return read.apply(this, args);
    };
  return () => {
    Object.assign(f.store, { get, all });
    return reads;
  };
}

test('no failed store read starts a stage, in the due check or right before the write', async (t) => {
  for (const scheduled of [false, true]) {
    const f = await fixture(t, { scheduled, change: ([pilot, , last]) => [pilot, last] });
    const id = scheduled ? f.schedule()[0].id : 'roll',
      load = () => f.store.get('rollout', id, 'lab');
    await f.tick();
    f.advance(48);
    const due = load(),
      at = f.store.now(),
      { request } = f.graph;
    // Read 0 never fails, so the first round counts them.
    for (let number = 0, reads = 0; number <= reads; number++) {
      f.advance((at - f.store.now()) / hour);
      f.store.put('rollout', due);
      f.worker.ringValidations = undefined;
      f.collect('iiiii');
      f.graph.request = async (tenant, path, ...args) => {
        if (path.includes('publishingState')) {
          f.advance(1 / 3600);
          f.collect('fffii');
        }
        return request(tenant, path, ...args);
      };
      const restore = failStoreRead(f, number);
      await f.tick().catch((error) => assert.match(error.message, /database is locked/));
      reads = Math.max(reads, restore());
      const name = `${scheduled ? 'automatic' : 'manual'}, read ${number} of ${reads}`;
      assert.equal(load().rings[1].assignmentIntendedAt, undefined, name);
      assert.equal(f.graph.writes.length, 1, name);
      f.graph.request = request;
      f.collect('fffii');
      for (let i = 0; i < 2; i++) {
        f.advance(1);
        await f.tick();
      }
      assert.equal(f.graph.writes.length, 1, name);
      assert.equal(load().status, 'paused', name);
      if (!number) assert.ok(reads > 40, `${reads} reads`);
    }
  }
});

test('a check that keeps failing retries, then pauses and says so', async (t) => {
  const f = await fixture(t);
  await f.tick();
  f.advance(48);
  f.collect('iiiii');
  const { get } = f.store,
    log = t.mock.method(console, 'error', () => {});
  // The first read of the report is the breaker's, the next one the check's.
  let reads = 0;
  f.store.get = function (kind, ...rest) {
    if (kind === 'deploymentTelemetry' && ++reads % 2 === 0) throw Error('secret cause');
    return get.call(this, kind, ...rest);
  };
  await f.tick();
  assert.equal(f.load().status, 'active');
  assert.equal(f.load().deliveryRetry.attempts, 1);
  for (let i = 0; i < 6; i++) {
    f.advance(1);
    await f.tick();
  }
  f.store.get = get;
  assert.equal(f.load().status, 'paused');
  assert.match(f.items()[0].detail, /^Delivery retries were exhausted\. The device results/);
  assert.doesNotMatch(JSON.stringify([f.load(), f.store.events('lab')]), /secret cause/);
  assert.match(JSON.stringify(log.mock.calls.map((call) => call.arguments)), /secret cause/);
  assert.equal(f.graph.writes.length, 1);
  assert.equal((await f.api('/tenants/lab/rollouts/roll/resume', 'POST', {})).status, 200);
  await f.tick();
  assert.equal(f.graph.writes.length, 2);
});

test('the breaker stops a checked update as before and asks the same question', async (t) => {
  const f = await fixture(t, { size: 30 });
  await f.tick();
  f.advance(1);
  // 3 of 30 devices are not too many for the check, and the next stage is not due yet.
  f.collect('fff' + 'i'.repeat(20));
  await f.tick();
  assert.equal(f.load().pauseReason, 'failure breaker');
  const [item, ...others] = f.items();
  assert.deepEqual(others, []);
  assert.equal(item.title, 'Example 2.0 fails on 3 of 23 devices that reported');
  assert.equal(item.action.type, 'stopped-update');
  assert.deepEqual(
    f.events().map((event) => event.message),
    [`Contoso: ${item.title}. ${item.detail}`],
  );
  const review = await f.review();
  assert.deepEqual(
    review.rows.map((row) => row.device),
    ['Laptop 0', 'Laptop 1', 'Laptop 2'],
  );
  assert.deepEqual(review.next, { name: 'Second', approval: false, due: iso(start + 48 * hour) });
  assert.equal((await review.choose('continue')).status, 200);
  assert.deepEqual(f.load().breakerAcknowledgedDeviceIds, ['d0', 'd1', 'd2']);
  assert.match(f.events().at(-1).message, /continues with “Second” after its delay\.$/);
  await f.tick();
  assert.equal(f.graph.writes.length, 1, 'the delay still applies');
  f.advance(47);
  await f.tick();
  assert.equal(f.graph.writes.length, 2, 'the same failures are not asked about again');
});

// The rows of a report whose devices reported at different times: [rows by letter, hours after start].
const collectParts = (f, ...parts) => {
  f.collect('');
  const saved = f.store.get('deploymentTelemetry', JSON.stringify(['lab', 'app']), 'lab');
  f.store.put('deploymentTelemetry', {
    ...saved,
    devices: {
      complete: true,
      rows: parts.flatMap(([text, hours]) => deviceRows(text, start + hours * hour)),
    },
  });
};

test('the check, the breaker and the dialog read device times as the rollout does', async (t) => {
  // The collection stored both readings. The earlier one places every report an hour later.
  const both = (f, text, hours) => {
    collectParts(f, [text, hours]);
    const saved = f.store.get('deploymentTelemetry', JSON.stringify(['lab', 'app']), 'lab');
    f.store.put('deploymentTelemetry', {
      ...saved,
      reportTimes: 'utc',
      earlierDeviceRows: deviceRows(text, start + (hours + 1) * hour),
    });
  };
  for (const reportTimes of ['utc', undefined]) {
    const reading = reportTimes || 'earlier';
    const begin = async (size) => {
      const f = await fixture(t, { size });
      f.store.put('rollout', { ...f.load(), reportTimes });
      await f.tick();
      return f;
    };
    // Half an hour before the stage began in one reading, half an hour after it in the other.
    const checked = await begin(5);
    checked.advance(48);
    both(checked, 'ffiii', -0.5);
    await checked.tick();
    assert.equal(!!checked.load().stageStop, !reportTimes, reading);
    assert.equal(!!checked.load().stageWait, !!reportTimes, reading);
    if (!reportTimes) assert.equal((await checked.review()).rows.length, 2);

    const broken = await begin(30);
    broken.advance(3);
    both(broken, 'fff' + 'i'.repeat(20), 1);
    await broken.tick();
    assert.equal(broken.load().pauseReason, 'failure breaker', reading);
    const at = iso(start + (reportTimes ? 1 : 2) * hour);
    assert.deepEqual(
      broken.load().stageStop.devices.map((device) => [device.deviceName, device.reportedAt]),
      [0, 1, 2].map((i) => ['Laptop ' + i, at]),
      reading,
    );
  }
});

test('failures that arrive after the window of the breaker still count for the stage before', async (t) => {
  for (const [size, rows, title] of [
    [30, 'fff' + 'i'.repeat(27), 'Example 2.0 fails on 3 of 30 devices that reported'],
    [50, 'ffff' + 'i'.repeat(36), 'Example 2.0 fails on 4 of 40 devices that reported'],
  ]) {
    const f = await fixture(t, { size });
    await f.tick();
    // Nobody reports while the breaker counts, so the next stage waits.
    f.advance(100);
    f.collect('');
    await f.tick();
    assert.ok(f.load().stageWait);
    f.advance(1);
    f.collect(rows);
    await f.tick();
    assert.equal(f.load().breakerEvidence.state, 'no-data', 'its own window has ended');
    assert.equal(f.load().stageStop?.title, title);
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.events().length, 1);
  }
});

test('an update goes on with few failures of all devices, even if the breaker alone saw only the last reports', async (t) => {
  const f = await fixture(t, {
    size: 50,
    change: ([pilot, second, last]) => [pilot, { ...second, delayHours: 24 }, last],
  });
  await f.tick();
  const early = ['i'.repeat(30), 22],
    late = ['.'.repeat(30) + 'fff' + 'i'.repeat(17), 48.5];
  // With the breaker alone the second stage begins after 24 hours. Of the reports after that, 3 of
  // 20 are failures, and it stops.
  const rings = f
    .load()
    .rings.map((ring, i) =>
      i === 1
        ? { ...ring, status: 'assigned', assignmentFirstWrittenAt: iso(start + 24 * hour) }
        : ring,
    );
  let alone = {};
  const breaker = () =>
    (alone = {
      breakerEvidence: ringBreakerEvidence(
        { ...f.load(), rings, breakerEvidence: undefined, ...alone },
        f.tenant,
        f.store.get('deploymentTelemetry', JSON.stringify(['lab', 'app']), 'lab'),
        f.store.now(),
      ),
    }).breakerEvidence;
  f.advance(24);
  collectParts(f, early);
  breaker();
  await f.tick();
  assert.match(f.load().stageWait.detail, /^Only 30 of 50 devices reported/);
  f.advance(25);
  collectParts(f, early, late);
  assert.deepEqual([breaker().state, breaker().failed, breaker().reported], ['tripped', 3, 20]);
  // Here it is 3 of 50 of the pilot.
  await f.tick();
  assert.equal(f.graph.writes.length, 2);
  for (const hours of [24, 24]) {
    f.advance(hours);
    collectParts(f, early, late, ['.'.repeat(50) + 'i'.repeat(50), 70]);
    await f.tick();
  }
  assert.equal(f.graph.writes.length, 3);
  assert.equal(f.load().status, 'completed');
});

test('a stop is final, whatever read fails after it', async (t) => {
  // [reports when the stage is due, reports while it is prepared]
  for (const [due, late] of [
    ['ffiii', undefined],
    ['fffii', undefined],
    ['iiiii', 'ffiii'],
    ['iiiii', 'fffii'],
  ])
    for (let number = 0, reads = 0; number <= reads; number++) {
      const f = await fixture(t),
        { request } = f.graph,
        name = `${due} ${late}, read ${number} of ${reads}`;
      await f.tick();
      f.advance(48);
      f.collect(due);
      f.graph.request = async (tenant, path, ...args) => {
        if (late && path.includes('publishingState')) {
          f.advance(1 / 3600);
          f.collect(late);
        }
        return request(tenant, path, ...args);
      };
      // Reads fail from the moment the stop is stored.
      let stopped = false;
      const { transaction } = f.store;
      f.store.transaction = function (...args) {
        const result = transaction.apply(this, args);
        stopped ||= args[0].toString().includes('stopped(');
        return result;
      };
      const restore = failStoreRead(f, number, () => stopped);
      await f.tick().catch((error) => assert.match(error.message, /database is locked/));
      reads = Math.max(reads, restore());
      f.graph.request = request;
      f.advance(1);
      await f.tick();
      assert.ok(stopped && f.load().stageStop, name);
      assert.equal(f.load().status, 'paused', name);
      assert.deepEqual(
        f.items().map((item) => item.action.type),
        ['stopped-update'],
        name,
      );
      assert.deepEqual(
        f.events().map((event) => event.type),
        ['rollout.paused'],
        name,
      );
      assert.equal((await f.api(f.path)).status, 200, name);
      const resume = await f.api('/tenants/lab/rollouts/roll/resume', 'POST', {});
      assert.equal(resume.status, 409, name);
      assert.equal(f.graph.writes.length, 1, name);
    }
});

test('a stop hides no other row of Overview', async (t) => {
  const f = await fixture(t);
  await stop(f);
  const stopped = f.load();
  const issue = {
    id: 'issue',
    tenantId: 'lab',
    directoryId: 'dir',
    recipeId: 'recipe',
    appId: 'app',
    version: '2.0',
    class: 'installer',
    status: 'open',
    deviceCount: 2,
    reportingDeviceCount: 5,
    evidenceAt: iso(start + 48 * hour),
    lastSeenAt: iso(start + 48 * hour),
    fingerprint: 'issue',
  };
  for (const [name, change] of [
    ['the same failure', {}],
    ['another version', { version: '1.0' }],
    ['another deployment line', { appId: 'update-only' }],
    ['old evidence', { evidenceAt: iso(start - 72 * hour) }],
    ['a fix that did not help', { fixIneffective: true }],
    ['reaches no device', { class: 'reaches-no-device' }],
    ['no signed-in user', { class: 'no-signed-in-user' }],
  ]) {
    f.store.put('updateHealthIssue', { ...issue, ...change });
    const shown = f.items().filter((item) => item.kind !== 'rollout');
    assert.ok(shown.length, name);
    f.store.put('rollout', { ...f.load(), status: 'active' });
    const alone = f.items().filter((item) => item.kind !== 'rollout');
    f.store.put('rollout', { ...stopped, updatedAt: undefined });
    assert.deepEqual(shown, alone, name);
    assert.equal(f.items().filter((item) => item.kind === 'rollout').length, 1, name);
  }
});

test('a policy saved at any time before the first intent decides about the first stage', async (t) => {
  const base = { ...defaultHealthPolicy(), minimumDevices: 2 };
  for (const enabled of [true, false])
    for (const when of ['while the devices cannot be read', 'while the stage is prepared']) {
      const f = await fixture(t),
        name = `${enabled} ${when}`,
        save = () =>
          f.healthGates.configure(
            f.tenant,
            {
              expectedDirectoryId: 'dir',
              policy: { ...base, enabled, requireValidation: enabled },
            },
            'admin',
          );
      // The required validation of this build has no passing result.
      f.store.put('publication', { ...f.publication, buildId: 'build' });
      f.store.put('build', { id: 'build', tenantId: 'lab', recipeId: 'recipe', version: '2.0' });
      const { request, list } = f.graph;
      if (when.includes('read')) {
        f.graph.list = async (tenant, path, ...args) => {
          if (path.endsWith('/members')) throw Object.assign(Error('forbidden'), { status: 403 });
          return list(tenant, path, ...args);
        };
        await f.tick();
        assert.equal(f.load().deliveryRetry.code, 'STAGE_DEVICES_UNREAD', name);
        save();
        f.graph.list = list;
      } else {
        f.graph.request = async (tenant, path, ...args) => {
          if (path.includes('publishingState')) save();
          return request(tenant, path, ...args);
        };
        await f.tick();
        assert.equal(f.graph.writes.length, 0, name);
        f.graph.request = request;
      }
      f.advance(1);
      await f.tick();
      const rollout = f.load();
      assert.equal(rollout.stageCheck, undefined, name);
      assert.equal(rollout.healthPolicy.enabled, enabled, name);
      assert.equal(rollout.deliveryRetry, undefined, name);
      assert.equal(f.graph.writes.length, enabled ? 0 : 1, name);
      if (enabled) assert.match(rollout.healthPause.reason, /build-validation/, name);
    }
});

test('an update that begins again keeps its check, or that the check had ended', async (t) => {
  const policy = { ...defaultHealthPolicy(), minimumDevices: 2 };
  for (const saved of [undefined, true, false])
    for (const users of [undefined, 'only']) {
      const f = await fixture(t, { scheduled: true, group: { users } }),
        name = `${saved} ${users}`;
      f.schedule();
      await f.tick();
      f.advance(48);
      f.collect('ffiii');
      const sub = f.store.get('subscription', 'lab:recipe');
      f.store.put('subscription', { ...sub, enabled: false });
      await f.tick();
      if (saved !== undefined)
        f.healthGates.configure(
          f.tenant,
          { expectedDirectoryId: 'dir', policy: { ...policy, enabled: saved } },
          'admin',
        );
      f.store.put('subscription', sub);
      const again = f.schedule().find((rollout) => rollout.status === 'active');
      assert.equal(again.stageCheck, users ? undefined : true, name);
      assert.equal(again.healthDirectoryId, 'dir', name);
      await f.tick();
      const rollout = f.store.get('rollout', again.id);
      // Without the check the second stage follows its delay, as it did before.
      assert.equal(!!rollout.stageStop, !users, name);
      assert.equal(f.graph.writes.length, users ? 2 : 1, name);
      assert.equal(rollout.healthDirectoryId, 'dir', name);
    }
});

// FLYTIMP 0.57.1 stores a stop and a wait as it finds them, and its Resume clears errors and the trip.
const store0571 = (f, change) => {
  f.store.db
    .prepare("UPDATE records SET body=? WHERE kind='rollout' AND id='roll'")
    .run(JSON.stringify(change(f.load())));
  f.store.images.clear();
};
const resume0571 = (rollout) => ({
  ...resumeRingBreaker(rollout),
  status: 'active',
  rings: rollout.rings.map((ring) =>
    ring.status === 'error' ? { ...ring, status: 'pending', error: undefined } : ring,
  ),
});

test('a stop or a wait that another version left behind is not shown', async (t) => {
  for (const waiting of [true, false])
    for (const status of ['active', 'completed', 'cancelled', 'paused']) {
      if (status === (waiting ? 'active' : 'paused')) continue;
      const f = await fixture(t),
        name = `${waiting ? 'wait' : 'stop'} ${status}`;
      if (waiting) {
        await f.tick();
        f.advance(48);
        f.collect('i');
        await f.tick();
        assert.ok(f.load().stageWait);
      } else await stop(f);
      store0571(f, (rollout) => ({
        ...(status === 'cancelled' ? rollout : resume0571(rollout)),
        status,
      }));
      assert.ok(f.load().stageWait || f.load().stageStop, name);
      const { rollout } = (await f.api('/tenants/lab/state')).data;
      assert.deepEqual(stages(rollout[0]), ['assigned', 'pending', 'pending'], name);
      assert.doesNotMatch(
        JSON.stringify([rollout, f.items(), (await f.api('/msp')).data]),
        /"stage(Stop|Wait)":|fails on|waits for device reports/,
        name,
      );
      assert.doesNotMatch(
        JSON.stringify(readLineStatuses(f.store, f.tenant)),
        /Decide whether|devices reported/,
        name,
      );
      assert.equal((await f.api(f.path)).status, 409, name);
      if (status === 'active') {
        for (const action of ['pause', 'cancel']) {
          const done = await f.api(`/tenants/lab/rollouts/roll/${action}`, 'POST', {});
          assert.equal(done.status, 200, name);
          assert.equal((await f.api(f.path)).status, 409, `${name} ${action}`);
        }
      }
    }
});

const stops = {
  check: { hours: 48, rows: 'ffiii' },
  silence: { hours: 7 * 24, rows: '' },
  'empty stage': { hours: 7 * 24, rows: '', group: { empty: true } },
  'breaker without the check': { hours: 1, rows: 'fffii', group: { users: 'only' } },
  breaker: { hours: 1, rows: 'fffii' },
};
async function stopBy(t, { hours, rows, group }) {
  const f = await fixture(t, { group });
  await f.tick();
  f.advance(hours);
  if (rows) f.collect(rows);
  await f.tick();
  assert.ok(f.load().stageStop);
  assert.equal((await f.api(f.path)).status, 200);
  return f;
}

test('a stop belongs to the pause it made, whatever another version pauses for later', async (t) => {
  const paused = { status: 'paused' },
    failed = (rollout, index, code) => ({
      ...rollout,
      ...paused,
      rings: rollout.rings.map((ring, i) =>
        i === index ? { ...ring, status: 'error', error: 'Intune refused it.', code } : ring,
      ),
    }),
    tripped = (rollout, index) => ({
      ...rollout,
      ...paused,
      pauseReason: 'failure breaker',
      breakerEvidence: {
        state: 'tripped',
        index,
        failed: 4,
        reported: 5,
        threshold: 3,
        failedDeviceIds: ['d1', 'd2', 'd3', 'd4'],
      },
    }),
    assigned = (rollout) => ({
      ...rollout,
      rings: rollout.rings.map((ring, index) =>
        index === 1 ? { ...ring, status: 'assigned', assignedAt: iso(start) } : ring,
      ),
    });
  for (const [kind, by] of Object.entries(stops))
    for (const [name, later, reason] of [
      ['a pause', (rollout) => ({ ...rollout, ...paused }), /Version 2\.0 is paused/],
      ['an error of the same stage', (rollout) => failed(rollout, 1, 'X'), /Intune refused it/],
      ['an error without a code', (rollout) => failed(rollout, 1), /Intune refused it/],
      ['an error of a later stage', (rollout) => failed(assigned(rollout), 2), /refused it/],
      ['a trip of the breaker', (rollout) => tripped(rollout, 0), /4 of 5 reporting devices/],
      ['a trip after a later stage', (rollout) => tripped(assigned(rollout), 1), /4 of 5 rep/],
    ]) {
      const f = await stopBy(t, by),
        label = `${kind}, then ${name}`,
        stale = await f.review();
      store0571(f, (rollout) => later(resume0571(rollout)));
      assert.ok(f.load().stageStop, label);
      assert.equal((await f.api(f.path)).status, 409, label);
      assert.equal((await stale.choose('continue')).status, 409, label);
      const [row, ...others] = f.items().filter((item) => item.kind === 'rollout');
      assert.deepEqual(others, [], label);
      assert.equal(row.action.type, 'page', label);
      assert.match(row.detail, reason, label);
      assert.equal((await f.api('/tenants/lab/state')).data.rollout[0].stageStop, undefined, label);
      assert.equal(
        (await f.api('/tenants/lab/rollouts/roll/resume', 'POST', {})).status,
        200,
        label,
      );
      assert.equal(f.load().stageStop, undefined, label);
      if (name.includes('later stage') || kind === 'breaker without the check') continue;
      // The check asks this stage again and nothing is sent without its answer.
      const { length } = f.graph.writes;
      f.advance(Math.max(0, 49 - by.hours));
      f.collect('fffff');
      await f.tick();
      assert.equal(f.graph.writes.length, length, label);
      if (!by.group) assert.match(f.load().stageStop.title, /fails on 5 of 5/, label);
      else assert.ok(f.load().stageStop, label);
    }
});

test('the check ends with a stage that a version without the check sent', async (t) => {
  const f = await fixture(t, {
    change: ([pilot, second, last]) => [pilot, second, { ...last, delayHours: 7 * 24 }],
  });
  await stop(f);
  // That version sends the second stage, keeps no list of its devices and stores its reports.
  const sent = iso(start + 48 * hour);
  store0571(f, (rollout) => ({
    ...resume0571(rollout),
    failureBreaker: true,
    rings: rollout.rings.map((ring, index) =>
      index === 1
        ? {
            ...ring,
            status: 'assigned',
            error: undefined,
            assignedAt: sent,
            assignmentIntendedAt: sent,
            assignmentFirstWrittenAt: sent,
            assignmentWrittenAt: sent,
            assignmentIds: ['second'],
          }
        : ring,
    ),
  }));
  f.advance(7 * 24 - 1);
  f.collect('iiiiiiiiii');
  assert.equal(f.load().stageCheck, true);
  assert.equal(
    stageToCheck(f.load(), start + 9 * 24 * hour),
    null,
    'a missing list is not an empty stage',
  );
  assert.equal((await f.api('/tenants/lab/state')).data.rollout[0].stageCheck, undefined);
  assert.equal(stagesReadDevices(f.store, 'lab', 'dir'), false);
  const wait = { index: 1, title: 'waits', detail: 'waits' };
  assert.equal(resultsOfStatus({ ...f.load(), stageWait: wait }).stageWait, undefined);
  // The breaker finds nothing new, so nothing else writes the rollout before the last stage is due.
  const { length } = f.graph.writes;
  await f.tick();
  f.advance(1);
  await f.tick();
  assert.equal(f.load().stageStop, undefined);
  assert.equal(f.graph.writes.length, length + 1);
  assert.equal(f.load().status, 'completed');
});

test('a stop in the middle of a stage says that a part of it has the update', async (t) => {
  for (const [ring, part, note] of [
    [{ assignmentIds: ['one'] }, 'sent', 'Part of “Second” already has the update.'],
    [
      { assignmentPending: { target: 'x', at: iso(start), includes: true } },
      'unconfirmed',
      'Part of “Second” may already have the update.',
    ],
    [
      {
        assignmentIds: ['one'],
        assignmentPending: { target: 'x', at: iso(start), includes: true },
      },
      'unconfirmed',
      'Part of “Second” already has the update.',
    ],
  ]) {
    const f = await fixture(t);
    await stop(f);
    f.store.put('rollout', {
      ...f.load(),
      rings: f.load().rings.map((row, index) => (index === 1 ? { ...row, ...ring } : row)),
    });
    const review = await f.review();
    assert.ok(review.detail.endsWith(note), review.detail);
    assert.equal(review.next.part, part);
  }
});

test('a stop stays while nothing resumes the update', async (t) => {
  for (const [kind, by] of Object.entries(stops)) {
    const f = await stopBy(t, by),
      { title } = f.load().stageStop,
      { length } = f.graph.writes;
    // Pause of 0.57.1 changes nothing else, and new results do not change what was found.
    store0571(f, (rollout) => ({ ...rollout, status: 'paused', lifecycleWait: undefined }));
    f.advance(24);
    f.collect('iiiii');
    await f.tick();
    assert.equal((await f.review()).title, title, kind);
    assert.equal((await f.api('/tenants/lab/rollouts/roll/resume', 'POST', {})).status, 409, kind);
    assert.equal(f.graph.writes.length, length, kind);
    // Kept stopped, no stage is left behind as failed.
    assert.equal((await (await f.review()).choose('stop')).status, 200, kind);
    assert.ok(!stages(f.load()).includes('error'), kind);
  }
});

test('a stop replaces the advice to resume and nothing else on Overview', async (t) => {
  const review = {
      reviewRequiredAt: iso(start),
      reviewSeverity: 'critical',
      code: 'RING_ASSIGNMENT_SCOPE_CHANGED',
      pauseReason: 'An assignment is missing. Review coverage.',
    },
    deliveryRetry = {
      index: 1,
      code: 'WRITE_CONNECTION_WAIT',
      error: 'The Intune connection needs attention.',
      notBefore: iso(start),
    };
  for (const rows of ['ffiii', 'fffii', 'i']) {
    const f = await fixture(t);
    await f.tick();
    f.store.put('rollout', { ...f.load(), ...review, deliveryRetry });
    f.advance(48);
    f.collect(rows);
    await f.tick();
    const items = f.items(),
      wait = rows === 'i';
    assert.deepEqual(
      items.map((item) => item.id).sort(),
      ['rollout-delivery:roll', 'rollout:roll', 'stage-check:roll'],
      rows,
    );
    const detail = (id) => items.find((item) => item.id === id).detail;
    assert.equal(detail('rollout:roll'), review.pauseReason, rows);
    assert.equal(detail('rollout-delivery:roll'), deliveryRetry.error, rows);
    assert.equal(
      items.find((item) => item.id === 'stage-check:roll').action.type,
      wait ? 'device-report' : 'stopped-update',
      rows,
    );
  }
});

test('the health gates answer names no devices of a rollout', async (t) => {
  const f = await fixture(t, {
    saved: { ...defaultHealthPolicy(), enabled: true, minimumDevices: 2 },
  });
  await f.tick();
  f.advance(1);
  f.collect('fffii');
  await f.tick();
  const { rollouts } = (await f.api('/tenants/lab/health-gates')).data;
  assert.equal(rollouts[0].stageStop.failed, 3);
  assert.doesNotMatch(JSON.stringify(rollouts), /Laptop|user\d@|"d\d+"/);
});

test('no stage starts against the breaker, its limit for all results or the check, whatever happens', async (t) => {
  let seed = 20261227,
    held = 0;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n,
    pick = (list) => list[random(list.length)],
    sends = [];
  for (let run = 0; run < 12; run++) {
    const size = pick([5, 30, 30]),
      quiet = pick([0, 4, 6]),
      group = pick([{}, {}, {}, { users: 'only' }, { users: 'mixed', second: true }]);
    const f = await fixture(t, {
      scheduled: true,
      size,
      group,
      // Shorter than the window in which the breaker counts.
      change: ([pilot, ...others]) => [pilot, ...others.map((r) => ({ ...r, delayHours: 24 }))],
    });
    const [{ id }] = f.schedule(),
      load = () => f.store.get('rollout', id, 'lab'),
      url = '/tenants/lab/stopped-updates/' + id,
      report = () => f.store.get('deploymentTelemetry', JSON.stringify(['lab', 'app']), 'lab');
    // Two histories that take nothing from the stored rollout: what Intune received from this one,
    // and the same update with the delays and the failure breaker alone. Each has its own times.
    const history = () => ({
      appId: 'app',
      version: '2.0',
      failureBreaker: true,
      createdAt: iso(start),
      rings: f.rings.map((ring) => ({ ...ring, status: 'pending' })),
    });
    let here = history(),
      alone = history(),
      decided = -1;
    const tripped = (rollout) => rollout.breakerEvidence?.state === 'tripped',
      // A tripped breaker pauses its rollout until the decision.
      observe = (rollout) =>
        tripped(rollout)
          ? rollout
          : {
              ...rollout,
              breakerEvidence: ringBreakerEvidence(rollout, f.tenant, report(), f.store.now()),
            },
      send = (rollout, index) => {
        const at = iso(f.store.now());
        rollout.rings[index] = {
          ...rollout.rings[index],
          status: 'assigned',
          assignedAt: at,
          assignmentFirstWrittenAt: at,
        };
      },
      passAlone = () => {
        alone = observe(alone);
        const due = nextRing({ ...alone, status: 'active' }, f.store.now());
        if (!tripped(alone) && due !== null) send(alone, due);
      };
    const { request } = f.graph;
    let late;
    f.graph.request = async (tenant, path, method, ...rest) => {
      if (late && path.includes('publishingState')) {
        f.advance(1 / 3600);
        f.collect(late);
        late = undefined;
      }
      if (method !== 'POST' || !path.endsWith('/assignments'))
        return request(tenant, path, method, ...rest);
      // The last check is part of this request, so only an answer is a write.
      const answer = await request(tenant, path, method, ...rest);
      const index = here.rings.findIndex((ring) => ring.status !== 'assigned'),
        before = here.rings[index - 1],
        first = index === 1 ? 0 : size,
        rows = (report()?.devices.rows ?? []).filter(
          (row) =>
            Date.parse(row.reportedAt) > Date.parse(before?.assignedAt) &&
            Number(row.deviceId.slice(1)) >= first &&
            Number(row.deviceId.slice(1)) < first + size,
        ),
        count = (state) => rows.filter((row) => row.state === state).length;
      here = observe(here);
      passAlone();
      // An assertion in here would only be one more failed delivery to the worker.
      sends.push({
        run,
        index,
        tripped: tripped(here),
        size,
        failed: count('failed'),
        reported: count('failed') + count('installed'),
        checked: index > decided && index > 0 && !(group.users && index > +!!group.second),
        alone: alone.rings[index].assignedAt,
        aloneStopped: tripped(alone),
        delayed: Date.parse(before?.assignedAt) > Date.parse(alone.rings[index - 1]?.assignedAt),
      });
      send(here, index);
      return answer;
    };
    for (let step = 0; step < 14 && load().status !== 'completed'; step++) {
      f.advance(pick([1, 12, 24, 24, 24]));
      // Few reports at first in some runs, so a stage waits longer than the breaker counts.
      const some = step < quiet ? 'ip..' : pick(['i', 'i', 'iiiiiiiii.']),
        rows = () => {
          const text = Array.from({ length: 2 * size }, () => pick(some)),
            stage = pick([0, size]);
          for (let failures = step < quiet ? 0 : pick([0, 0, 2, 3, 4]); failures; failures--)
            text[stage + random(size)] = 'f';
          return text.join('');
        };
      if (random(4)) f.collect(rows());
      late = random(4) ? undefined : rows();
      // Half of the failed reads are after a late report, the others anywhere.
      const restore = random(3)
        ? undefined
        : failStoreRead(f, 1 + random(late ? 16 : 60), late ? () => !late : undefined);
      await f.tick().catch((error) => assert.match(error.message, /database is locked/));
      if (restore) restore();
      // A pass that failed to read may not have seen this report, unless it stopped.
      if (!restore || load().stageStop) here = observe(here);
      passAlone();
      if (load().status !== 'active') held++;
      if (random(6) === 0) f.worker.recover();
      if (load().status !== 'paused' || random(2)) continue;
      here = observe(here);
      const { stageStop } = load();
      if (stageStop) {
        const { revision } = (await f.api(url)).data;
        await f.api(url, 'POST', { action: 'continue', revision });
      } else await f.api(`/tenants/lab/rollouts/${id}/resume`, 'POST', {});
      if (load().status !== 'active') continue;
      if (stageStop) decided = stageStop.index;
      here = resumeRingBreaker(here);
      alone = resumeRingBreaker(alone);
    }
  }
  const later = sends.filter((send) => send.index > 0);
  // The breaker of this rollout allows the stage at this moment.
  assert.deepEqual(
    sends.filter((send) => send.tripped),
    [],
  );
  // All results since the stage before began are under its limit and under those of the check.
  assert.deepEqual(
    later.filter(
      ({ checked, failed, reported, size }) =>
        checked &&
        (failed >= failureLimit(reported) || failed * 10 > size || reported * 10 < size * 8),
    ),
    [],
  );
  // With the breaker alone the stage starts no later, unless that one has stopped.
  assert.deepEqual(
    later.filter((send) => !send.alone && !send.aloneStopped),
    [],
  );
  const afterDelay = later.filter((send) => send.index === 2 && send.delayed).length;
  assert.ok(
    held > 10 && later.length > 10 && afterDelay > 2,
    `${held} held, ${later.length} later stages, ${afterDelay} after a delayed one`,
  );
});

// One control cycle with nothing but its notifications and rollouts. Returns what was sent.
function controlCycle(f) {
  const { worker } = f,
    sent = [];
  for (const name of [
    'statusAutomation',
    'riskInsight',
    'credentialExpiry',
    'maintenance',
    'desiredConfiguration',
    'transitions',
    'automationApi',
    'customerReports',
    'remediations',
    'updateHealth',
    'updateHealthFixes',
    'assignmentSweep',
    'contentRefresh',
    'contentRefreshPolicy',
    'contentRefreshRevisions',
  ])
    worker[name] = undefined;
  worker.deviceReporting.schedule = async () => {};
  f.healthGates.scheduleReports = async () => {};
  f.notifications.post = async (_url, _payload, id) => {
    sent.push(f.store.get('notificationEvent', id).type);
    return { accepted: true };
  };
  return async () => {
    sent.length = 0;
    await worker.controlTick();
    await Promise.all([...worker.backgroundWork]);
    return [...sent];
  };
}
const approved = ([pilot, second, last]) => [pilot, { ...second, requireApproval: true }, last];

test('an approval is announced once, after the ring pass stored that the check passed', async (t) => {
  for (const [rows, later, shown] of [
    ['iii', [], 'Example 2.0 waits for device reports'],
    ['ffiii', ['rollout.paused'], 'Example 2.0 fails on 2 of 5 devices'],
    ['iiiii', ['approval.needed'], 'Ring waiting for approval: Second'],
    ['directory', [], undefined],
  ]) {
    const f = await fixture(t, { change: approved });
    f.notifications.save(
      'lab',
      notificationConfigFixture({ events: ['approval.needed', 'rollout.paused'] }),
      'admin',
    );
    await f.tick();
    f.advance(48);
    if (rows === 'directory')
      f.store.put('tenant', { ...f.store.get('tenant', 'lab'), directoryId: 'other' });
    else f.collect(rows);
    const cycle = controlCycle(f),
      page = async () => (await f.api('/tenants/lab/state')).data.rollout[0].approvalDue;
    // Due by its delay, but nobody has judged the stage before it yet.
    assert.deepEqual(f.items(), [], rows);
    assert.equal(await page(), undefined, rows);
    assert.doesNotMatch(
      JSON.stringify((await f.api('/tenants/lab/state')).data.lineStatuses),
      /waiting for operator approval/,
      rows,
    );
    assert.deepEqual(await cycle(), [], rows);
    assert.equal(f.items()[0]?.title, shown, rows);
    assert.equal(await page(), rows === 'iiiii' ? 1 : undefined, rows);
    f.worker.recover();
    assert.deepEqual(await cycle(), later, rows);
    assert.deepEqual(await cycle(), [], rows);
    assert.equal(f.items()[0]?.title, shown, rows);
  }
});

test('an approval of another directory is not due anywhere', async (t) => {
  const f = await fixture(t, { change: approved });
  await f.tick();
  f.advance(48);
  f.collect('iiiii');
  await f.tick();
  const page = async () => (await f.api('/tenants/lab/state')).data.rollout[0].approvalDue;
  assert.equal(await page(), 1);
  f.store.put('tenant', { ...f.store.get('tenant', 'lab'), directoryId: 'other' });
  assert.equal(await page(), undefined);
  assert.deepEqual(f.items(), []);
});

test('an approval of a stage without a check is due after its delay alone', async (t) => {
  const f = await fixture(t, { checked: false, change: approved });
  await f.tick();
  f.advance(47);
  assert.deepEqual(f.items(), []);
  f.advance(1);
  assert.equal(f.items()[0].kind, 'approval');
});

test('a failed read of all rollouts does not stop the next control cycle', async (t) => {
  const f = await fixture(t);
  const cycle = controlCycle(f),
    { all } = f.store;
  let failed = 0;
  f.store.all = function (kind, ...rest) {
    if (kind === 'rollout' && !rest.length && !failed++) throw Error('database is locked');
    return all.call(this, kind, ...rest);
  };
  await cycle();
  assert.equal(failed, 1);
  assert.equal(f.worker.controlBusy, false);
  assert.equal(f.graph.writes.length, 0);
  await cycle();
  assert.equal(f.graph.writes.length, 1);
});

test('cancelling a campaign resolves the stop of its rollout once', async (t) => {
  for (const managed of [true, false]) {
    const f = await fixture(t);
    f.store.put('campaign', {
      id: 'campaign',
      managed,
      status: 'running',
      targets: [{ id: 'target', tenantId: 'lab' }],
    });
    if (managed)
      f.store.put('campaignTarget', {
        id: 'target',
        campaignId: 'campaign',
        tenantId: 'lab',
        directoryId: 'dir',
        recipeId: 'recipe',
        status: 'running',
        checkpoints: {},
      });
    await stop(f);
    f.store.put('rollout', { ...f.load(), campaignId: 'campaign', campaignTargetId: 'target' });
    if (managed) f.worker.mspManagement.cancel('campaign', undefined, 'admin');
    else assert.equal((await f.api('/campaigns/campaign/cancel', 'POST', {})).status, 200);
    assert.equal(f.load().status, 'cancelled');
    const events = f.events();
    assert.deepEqual(
      events.map((event) => event.type),
      ['rollout.paused', 'rollout.recovered'],
    );
    assert.equal(events[0].correlationId, events[1].correlationId);
  }
});

test('the default keeps the policy of rollouts that wait for their first stage', async (t) => {
  const policy = { ...defaultHealthPolicy(), enabled: true, minimumDevices: 2 };
  const f = await fixture(t, {
    saved: policy,
    change: ([pilot, ...others]) => [{ ...pilot, requireApproval: true }, ...others],
  });
  await f.tick();
  assert.equal(f.load().healthPolicy, undefined);
  f.healthGates.configure(f.tenant, { expectedDirectoryId: 'dir', useDefault: true }, 'admin');
  await f.api('/tenants/lab/rollouts/roll/approve', 'POST', { index: 0 });
  await f.tick();
  assert.equal(stages(f.load())[0], 'assigned');
  assert.equal(f.load().healthPolicy.enabled, true);
  assert.equal(f.load().stageCheck, undefined);
  f.advance(48);
  await f.tick();
  assert.equal(f.graph.writes.length, 1, 'no report, no next stage');
});

test('waiting for reports is visible with what is missing, a date and a button', async (t) => {
  const f = await fixture(t, {
    change: ([pilot, second, last]) => [pilot, { ...second, requireApproval: true }, last],
  });
  await f.tick();
  f.advance(48);
  f.collect('iii');
  await f.tick();
  const [item, ...others] = f.items();
  assert.deepEqual(others, [], 'one row, and the approval is asked after the results');
  assert.equal(item.severity, 'info');
  assert.equal(item.title, 'Example 2.0 waits for device reports');
  assert.equal(
    item.detail,
    'Only 3 of 5 devices reported Example 2.0 so far. “Second” waits until at least 4 report. If they do not, FLYTIMP asks you on 2026-10-08.',
  );
  assert.deepEqual(item.action, {
    type: 'device-report',
    id: 'app',
    label: 'Refresh report',
    collect: true,
  });
  const { data } = await f.api('/tenants/lab/state');
  assert.equal(data.rollout[0].stageWait.detail, item.detail);
  const line = data.lineStatuses.recipe.find((row) => row.purpose === 'install');
  assert.equal(line.reason, item.detail);
  assert.equal(line.action.collect, true);

  f.collect('iiii', { complete: false });
  await f.tick();
  assert.match(f.items()[0].detail, /^Intune sent no current, complete report for Example 2\.0 so/);
  f.collect('iiii');
  await f.tick();
  assert.equal(f.load().stageWait, undefined);
  assert.equal(f.items()[0].kind, 'approval');
});

test('texts name the next stage and its approval and promise no more than that', async (t) => {
  const f = await fixture(t, {
    change: ([pilot, , last]) => [
      pilot,
      { ...last, target: 'groups', groupIds: [randomUUID()], requireApproval: true },
    ],
  });
  await f.tick();
  f.advance(48);
  f.collect('ffiii');
  await f.tick();
  const review = await f.review();
  assert.deepEqual(review.next, { name: 'Everyone else', approval: true });
  assert.equal(review.note, undefined);
  assert.match(review.detail, /Assignments already sent stay in effect/);
  assert.doesNotMatch(review.detail, /Part of/);
  await review.choose('continue');
  const event = f.events().at(-1);
  assert.equal(
    event.message,
    'Contoso: The update to Example 2.0 continues with “Everyone else” after its approval.',
  );
  // A digest counts this decision together with ordinary resumes and with cancellations.
  const digest = { type: 'digest', count: 1, counts: { [event.type]: 1 } };
  assert.match(JSON.stringify(notificationPayload('teams', digest)), /Paused rollouts resolved: 1/);
  // One ordinary resume names what happened.
  assert.match(
    notificationPayload('slack', { ...event, message: undefined }).text,
    /^Rollout resumed /,
  );
  const text = renderNotificationEmail(event, {
    brand: 'FLYTIMP',
    customer: 'Contoso',
    logo: Buffer.alloc(32, 1).toString('base64'),
    accent: '#000',
    facts: [],
    publicUrl: 'https://console.example.invalid/',
  }).text;
  assert.doesNotMatch(text, /No further action|all devices/i);
  for (const type of ['slack', 'teams', 'webhook'])
    assert.doesNotMatch(JSON.stringify(notificationPayload(type, event)), /review the update/i);
});

test('the last stage never gets a device list', async (t) => {
  const f = await fixture(t);
  const put = f.store.put.bind(f.store),
    listed = new Set();
  f.store.put = (kind, value) => {
    if (kind === 'rollout')
      value.rings.forEach((ring, i) => ring.members !== undefined && listed.add(i));
    return put(kind, value);
  };
  await f.tick();
  for (const rows of ['iiiii', 'iiiiiiiiii']) {
    f.advance(48);
    f.collect(rows);
    await f.tick();
  }
  assert.equal(f.load().status, 'completed');
  assert.deepEqual([...listed], [0, 1]);
  assert.doesNotMatch(JSON.stringify(f.load()), /"d\d"/);
});

test('the dialog escapes reports, preselects nothing and says what follows', () => {
  const context = vm.createContext({
    state: { tenant: { name: 'Contoso' } },
    esc: (value) => String(value).replaceAll('<', '&lt;'),
  });
  vm.runInContext(
    readFileSync(new URL('../public/stopped-update-ui.js', import.meta.url), 'utf8'),
    context,
  );
  const data = {
    title: 'Example 2.0',
    detail: 'Reason.',
    update: 'Example 2.0',
    next: { name: 'Second', approval: false },
    last: false,
    canContinue: true,
    rows: [{ device: '<img>', user: 'x', title: 'Known', explanation: 'Why.', code: '0x1' }],
  };
  const markup = context.stoppedUpdateMarkup(data);
  assert.doesNotMatch(markup, /<img>|\brings?\b|\bchecked\b/i);
  assert.match(
    markup,
    /“Second” gets Example 2\.0 now\. FLYTIMP checks[\s\S]*Keep it stopped[\s\S]*can still install/,
  );
  assert.match(markup, /class="primary" disabled>Choose an option/);
  const text = (change) => context.stoppedUpdateMarkup({ ...data, rows: [], ...change });
  assert.doesNotMatch(text({ last: true }), /FLYTIMP checks|<table|remaining devices/);
  assert.match(
    text({ last: true, next: { name: 'Everyone else', approval: true } }),
    /“Everyone else” gets Example 2\.0 after its approval\. It is the last stage\./,
  );
  const partly = (part) => text({ next: { name: 'Second', part, approval: false } });
  assert.match(partly('sent'), /The rest of “Second” gets Example 2\.0 now\./);
  assert.match(
    partly('unconfirmed'),
    /FLYTIMP checks which part of “Second” already has Example 2\.0 and sends only what is missing, now\./,
  );
  assert.match(partly('sent'), /Those already sent stay in effect/);
  context.date = (value) => value.slice(0, 10);
  const due = '2026-10-07T10:00:00.000Z';
  assert.match(
    text({ next: { name: 'Second', approval: false, due } }),
    /gets Example 2\.0 after its delay, not before 2026-10-07\./,
  );
  assert.match(
    text({ next: { name: 'Second', approval: true, due } }),
    /after its approval, not before 2026-10-07\./,
  );
  assert.match(text({ next: null }), /No further stage follows/);
  // Without a choice there is one explained button.
  const only = text({ canContinue: false, note: 'The policy changed. Resolve this.' });
  assert.doesNotMatch(only, /Continue the update|type="radio"|disabled/);
  assert.match(
    only,
    /cannot continue\. The policy changed\. Resolve this\.<[\s\S]*class="primary">Keep it stopped/,
  );
});

test('the health gates page names the rule in force, and stages only to customers who use them', () => {
  const state = { ringTemplate: [], subscription: [], rollout: [], tenant: {} };
  const context = vm.createContext({ state });
  vm.runInContext(
    readFileSync(new URL('../public/health-gates-ui.js', import.meta.url), 'utf8'),
    context,
  );
  const rule = (data) => context.healthRule({ policy: { enabled: false }, ...data });
  assert.match(rule({ saved: false }), /does not deliver updates in stages/);
  for (const [status, shown] of [
    ['cancelled', false],
    ['completed', false],
    ['active', true],
    ['paused', true],
  ]) {
    state.rollout = [{ status, stageCheck: true, rings: [{}, {}] }];
    assert.equal(/^Updates in stages/.test(rule({ saved: false })), shown, status);
  }
  state.rollout = [];
  state.ringTemplate = [{ name: 'Pilot' }];
  assert.match(rule({ saved: false }), /^Updates in stages stop by themselves/);
  assert.match(rule({ saved: false }), /cannot count.* continues after its delay/);
  assert.doesNotMatch(rule({ saved: false }), /off|\brings?\b/);
  assert.match(rule({ saved: true }), /Health gates are off/);
  // The page itself, while loading and with the default rule.
  state.ringTemplate = [];
  state.tenant = { directoryId: 'dir' };
  Object.assign(context, {
    tenantId: 'lab',
    currentUser: { role: 'viewer' },
    title: (...parts) => parts.join(' '),
    adminChecked: () => '',
    empty: (...parts) => parts.join(' '),
  });
  assert.doesNotMatch(context.healthGatesView(), /\brings?\b/);
  vm.runInContext(
    "healthData = { saved: false, policy: {}, rollouts: [] }; healthScope = 'lab:dir'",
    context,
  );
  const page = context.healthGatesView();
  assert.match(page, /does not deliver updates in stages/);
  assert.doesNotMatch(page, /\brings?\b|Health gates are off/);
});
