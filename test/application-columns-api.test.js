import assert from 'node:assert/strict';
import test from 'node:test';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { tempDir } from './temp.js';

const statePath = '/tenants/a/state?applicationFacts=1';

function deviceReport(appId, collectedAt, failureCount, complete = true) {
  return {
    id: 'a:' + appId,
    appId,
    directoryId: 'directory-a',
    name: appId,
    collectedAt,
    users: { rows: [] },
    devices: {
      complete,
      rows: Array.from({ length: failureCount }, (_, index) => ({
        deviceId: 'device-' + index,
        state: 'failed',
        reportedAt: collectedAt,
      })),
    },
  };
}

async function fixture(t, role = 'viewer') {
  const now = Date.parse('2026-11-01T12:00:00Z'),
    at = (hours = 0) => new Date(now - hours * 3600000).toISOString(),
    password = 'testing password 123';
  t.mock.timers.enable({ apis: ['Date'], now });
  const { app, store } = createApplication({
    dataDir: tempDir('application-columns-'),
    password,
    now: () => now,
    graph: { request: async () => assert.fail('The workspace read contacted Graph') },
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`,
    user = {
      id: 'tester',
      name: 'Tester',
      role,
      tenantIds: ['a'],
      passwordHash: passwordHash(password),
    };
  store.put('user', user);
  for (const id of ['a', 'b'])
    store.put('tenant', { id, name: id, directoryId: 'directory-' + id, settings: {} });
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: user.id, password }),
  });
  assert.equal(login.status, 200);
  const headers = {
    cookie: login.headers.get('set-cookie').split(';')[0],
    'x-csrf-token': (await login.json()).csrf,
    'content-type': 'application/json',
  };
  return {
    at,
    add(kind, value, customer = 'a') {
      return store.put(kind, kind === 'tenant' ? value : { tenantId: customer, ...value });
    },
    async request(path, method = 'GET', body) {
      const result = await fetch(base + path, { headers, method, body: JSON.stringify(body) });
      return { status: result.status, body: await result.json() };
    },
  };
}

test('the workspace returns stored application evidence within the viewer’s customer', async (t) => {
  const { at, add, request } = await fixture(t);
  add('recipe', { id: 'app', name: 'Example', architecture: 'x64' });
  add('recipe', { id: 'other', name: 'Other workspace' }, 'b');
  add('release', { id: 'a:app', recipeId: 'app', version: '3.0', checkedAt: at(1) });
  add('publication', {
    id: 'old',
    recipeId: 'app',
    appId: 'intune-old',
    version: '1.0',
    createdAt: at(8),
  });
  add('publication', {
    id: 'new',
    recipeId: 'app',
    appId: 'intune-new',
    version: '2.0',
    createdAt: at(4),
  });
  add('publication', {
    id: 'other-directory',
    directoryId: 'previous-directory',
    recipeId: 'app',
    appId: 'previous',
    version: '4.0',
    createdAt: at(1),
  });
  add('inventory', {
    id: 'a',
    directoryId: 'directory-a',
    complete: true,
    startedAt: at(1),
    checkedAt: at(1),
    apps: [
      { id: 'intune-old', assignmentKnown: true, assigned: true },
      { id: 'intune-new', assignmentKnown: true, assigned: false },
    ],
  });
  const targets = ['one', 'two'].map((groupId) => ({
    intent: 'required',
    target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId },
  }));
  const report = {
    ...deviceReport('intune-old', at(1), 0),
    assignments: { complete: true, rows: targets },
  };
  add('deploymentTelemetry', report);
  add('deploymentTelemetry', deviceReport('intune-new', at(), 5));
  add('rollout', {
    id: 'rollout',
    recipeId: 'app',
    publicationId: 'new',
    appId: 'intune-new',
    status: 'active',
    createdAt: at(3),
    rings: [
      { status: 'assigned', assignedAt: at(2) },
      { status: 'pending' },
      { status: 'pending' },
    ],
  });
  add('job', { id: 'job', kind: 'build', status: 'queued', payload: { recipeId: 'app' } });
  add(
    'job',
    { id: 'other-job', kind: 'publish', status: 'failed', payload: { recipeId: 'app' } },
    'b',
  );

  assert.equal((await request('/tenants/a/state')).body.applicationFacts, undefined);
  const result = await request(statePath);
  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.body.applicationFacts), ['app']);
  const facts = result.body.applicationFacts.app;
  assert.deepEqual(facts.intune, [
    { purpose: 'install', assignedVersion: '1.0', uploadedVersion: '2.0' },
  ]);
  assert.equal(facts.lastUploadAt, at(4));
  assert.deepEqual(facts.assignments, { status: 'assigned', targets: { required: { groups: 2 } } });
  assert.deepEqual(facts.rollout, { status: 'active', ring: 2, rings: 3 });
  assert.deepEqual(facts.jobs, [{ kind: 'build', status: 'queued', count: 1 }]);
  assert.equal(result.body.release[0].version, '3.0');
  assert.equal((await request('/tenants/b/state?applicationFacts=1')).status, 404);
  assert.equal((await request('/tenants/a/applications/bulk', 'POST', {})).status, 403);
});

test('missing, stale or ambiguous assignment evidence remains unknown', async (t) => {
  const { at, add, request } = await fixture(t);
  for (const id of ['unknown', 'unassigned', 'unpublished'])
    add('recipe', { id, name: id, source: 'evergreen', evergreenName: id });
  for (const id of ['unknown', 'unassigned'])
    add('publication', { id, recipeId: id, appId: id, version: '1.0', createdAt: at(30) });
  add('inventory', {
    id: 'a',
    directoryId: 'directory-a',
    complete: true,
    checkedAt: at(1),
    apps: [
      { id: 'unknown', assignmentKnown: false, assigned: false },
      { id: 'unassigned', assignmentKnown: true, assigned: false },
    ],
  });
  add('deploymentTelemetry', {
    id: 'a:unknown',
    appId: 'unknown',
    directoryId: 'directory-a',
    name: 'Example',
    collectedAt: at(26),
    devices: { rows: [] },
    users: { rows: [] },
    assignments: { complete: true, rows: [] },
  });
  const { body } = await request(statePath);
  assert.equal(body.applicationFacts.unknown.assignments.status, 'unknown');
  assert.equal(body.applicationFacts.unassigned.assignments.status, 'unassigned');
  assert.equal(body.applicationFacts.unpublished.assignments, undefined);
  add('tenant', { id: 'a', name: 'Disconnected', settings: {} });
  assert.equal((await request(statePath)).body.applicationFacts.unknown.assignments, undefined);
});

test('current publications exclude inventory deletions and disclose unfinished configuration', async (t) => {
  const { at, add, request } = await fixture(t);
  add('recipe', { id: 'app', name: 'Example' });
  for (const [appId, version, hours] of [
    ['old', '1', 9],
    ['latest', '2', 6],
    ['missing', '3', 4],
  ])
    add('publication', { id: appId, recipeId: 'app', appId, version, createdAt: at(hours) });
  add('inventory', {
    id: 'a',
    directoryId: 'directory-a',
    complete: true,
    checkedAt: at(1),
    apps: [
      { id: 'old', assignmentKnown: true, assigned: true },
      { id: 'latest', assignmentKnown: true, assigned: false },
      { id: 'configuring', assignmentKnown: true, assigned: false },
    ],
  });
  const read = async () => (await request(statePath)).body.applicationFacts.app;
  const ready = await read();
  assert.deepEqual(ready.intune, [
    { purpose: 'install', assignedVersion: '1', uploadedVersion: '2' },
  ]);
  assert.equal(ready.lastUploadAt, at(6));
  for (const configurationStatus of ['pending', 'failed']) {
    add('publication', {
      id: 'configuring',
      recipeId: 'app',
      appId: 'configuring',
      version: '4',
      createdAt: at(2),
      configurationStatus,
    });
    const facts = await read();
    assert.deepEqual(facts.intune, [
      {
        purpose: 'install',
        assignedVersion: '1',
        uploadedVersion: '2',
        configurationStatus,
        configurationVersion: '4',
      },
    ]);
    assert.equal(facts.lastUploadAt, at(6));
  }
});

test('upload jobs with no directory payload stop showing after the customer changes directories', async (t) => {
  const { at, add, request } = await fixture(t, 'admin');
  const next = '22222222-2222-4222-8222-222222222222';
  add('recipe', { id: 'app', name: 'Example' });
  add('job', {
    id: 'old-upload',
    kind: 'publish',
    status: 'failed',
    createdAt: at(4),
    payload: { recipeId: 'app', publicationKey: 'never-created' },
  });
  add('job', {
    id: 'local-build',
    kind: 'build',
    status: 'queued',
    createdAt: at(4),
    payload: { recipeId: 'app' },
  });
  const read = async () => (await request(statePath)).body.applicationFacts.app.jobs;
  assert.ok((await read()).some((job) => job.kind === 'publish' && job.status === 'failed'));
  const connection = {
    name: 'A',
    directoryId: next,
    clientId: '33333333-3333-4333-8333-333333333333',
    authType: 'certificate',
    certificateThumbprint: 'A'.repeat(40),
  };
  assert.equal(
    (
      await request('/tenants/a', 'PUT', {
        ...connection,
        expectedDirectoryId: 'directory-a',
        confirmDirectoryId: next,
      })
    ).status,
    200,
  );
  assert.equal((await request('/tenants/a/state')).body.tenant.directoryChangedAt, undefined);
  assert.deepEqual(await read(), [{ kind: 'build', status: 'queued', count: 1 }]);
  add('job', {
    id: 'new-upload',
    kind: 'publish',
    status: 'queued',
    createdAt: at(),
    payload: { recipeId: 'app', publicationKey: 'new-publication' },
  });
  assert.equal((await request('/tenants/a', 'PUT', connection)).status, 200);
  assert.ok((await read()).some((job) => job.kind === 'publish' && job.status === 'queued'));
});

test('upload scope uses referenced publications and builds before legacy run timestamps', async (t) => {
  const { at, add, request } = await fixture(t);
  add('recipe', { id: 'app', name: 'Example' });
  add('publication', {
    id: 'old-publication',
    recipeId: 'app',
    appId: 'old',
    directoryId: 'previous-directory',
    createdAt: at(10),
  });
  add('publication', {
    id: 'current-publication',
    recipeId: 'app',
    appId: 'current',
    directoryId: 'directory-a',
    createdAt: at(1),
  });
  add('build', { id: 'old-build', recipeId: 'app', directoryId: 'previous-directory' });
  add('build', { id: 'current-build', recipeId: 'app', directoryId: 'directory-a' });
  const publish = (id, payload, fields = {}) =>
    add('job', {
      id,
      kind: 'publish',
      status: 'queued',
      createdAt: at(8),
      ...fields,
      payload: { recipeId: 'app', ...payload },
    });
  const read = async () => (await request(statePath)).body.applicationFacts.app.jobs;
  publish('prev-pub', { publicationId: 'old-publication' });
  publish('prev-build', { buildId: 'old-build' });
  assert.deepEqual(await read(), []);

  add('tenant', { id: 'a', directoryId: 'directory-a', directoryChangedAt: at(4), settings: {} });
  publish('new-build', { buildId: 'current-build' });
  publish('reused-build', { publicationId: 'current-publication', buildId: 'old-build' });
  publish('unbound-started', {}, { status: 'running', startedAt: at(1) });
  publish('unbound-old', {}, { status: 'running', startedAt: at(6) });
  assert.deepEqual(await read(), [
    { kind: 'publish', status: 'queued', count: 2 },
    { kind: 'publish', status: 'running', count: 1 },
  ]);
});

test('completed rollouts describe the current delivery only while unfinished work stays visible', async (t) => {
  const { at, add, request } = await fixture(t);
  add('recipe', { id: 'app', name: 'Example' });
  for (const [id, hours] of [
    ['old', 10],
    ['new', 5],
  ])
    add('publication', { id, recipeId: 'app', appId: id, version: id, createdAt: at(hours) });
  const inventory = { id: 'a', directoryId: 'directory-a', complete: true, checkedAt: at(1) };
  add('inventory', {
    ...inventory,
    apps: [
      { id: 'old', assignmentKnown: true, assigned: false },
      { id: 'new', assignmentKnown: true, assigned: true },
    ],
  });
  const old = { id: 'old-rollout', recipeId: 'app', appId: 'old', createdAt: at(8), rings: [] };
  add('rollout', { ...old, status: 'completed' });
  const read = async () => (await request(statePath)).body.applicationFacts.app.rollout;
  assert.equal(await read(), undefined);
  add('versionTransition', {
    id: 'new-transition',
    directoryId: 'directory-a',
    recipeId: 'app',
    targetAppId: 'new',
    createdAt: at(3),
    status: 'completed',
    rings: [],
  });
  assert.equal((await read()).status, 'completed');
  for (const status of ['active', 'paused', 'failed']) {
    add('rollout', { ...old, status });
    assert.equal((await read()).status, status);
  }
});

test('unstamped rollouts follow the directory of their referenced publication', async (t) => {
  const { at, add, request } = await fixture(t);
  add('recipe', { id: 'app', name: 'Example' });
  add('tenant', { id: 'a', directoryId: 'directory-a', directoryChangedAt: at(4), settings: {} });
  const publication = (id, directoryId, hours) =>
    add('publication', {
      id,
      recipeId: 'app',
      appId: 'remote-' + id,
      directoryId,
      createdAt: at(hours),
    });
  const rollout = (id, publicationId, status) =>
    add('rollout', {
      id,
      recipeId: 'app',
      publicationId,
      status,
      createdAt: at(1),
      rings: [{ status: 'pending' }],
    });
  publication('old', 'previous-directory', 7);
  publication('legacy', undefined, 8);
  publication('current', 'directory-a', 2);
  rollout('old-rollout', 'old', 'paused');
  rollout('legacy-rollout', 'legacy', 'active');
  const read = async () => (await request(statePath)).body.applicationFacts.app.rollout;
  assert.equal(await read(), undefined);
  rollout('current-rollout', 'current', 'active');
  assert.deepEqual(await read(), { status: 'active', ring: 1, rings: 1 });
});

test('named Applications views round-trip column choices and remain compatible with older views', async (t) => {
  const { request } = await fixture(t, 'operator');
  const columns = ['name', 'intune', 'last-upload', 'actions'];
  const save = (name, view) => request('/tenants/a/applications/views', 'PUT', { name, view });
  assert.equal((await save('Deployment', { sort: 'last-upload-desc', columns })).status, 200);
  assert.equal((await save('Legacy', {})).status, 200);
  const { body } = await request('/tenants/a/applications/views');
  assert.deepEqual(body.views[0].view.columns, columns);
  assert.equal(body.views[0].view.sort, 'last-upload-desc');
  assert.equal(body.views[1].view.columns, undefined);
});
