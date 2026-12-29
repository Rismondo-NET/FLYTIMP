import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication } from '../server/index.js';
import { Store } from '../server/store.js';
import { digest } from '../server/security.js';
import { tempDir } from './temp.js';
import { customFingerprint } from '../server/custom-sources.js';
import { fileHash } from '../server/reuse.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { assignmentBody } from '../server/domain.js';
import { registrationPermissionGuide, deviceActionPermissions } from '../server/permissions.js';

const timestamp = Date.parse('2026-11-10T12:00:00Z');

async function fixture(t, graph = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: timestamp });
  const store = new Store(':memory:', { now: () => timestamp });
  const directoryId = randomUUID();
  for (const id of ['alpha', 'bravo'])
    store.put('tenant', {
      id,
      name: id,
      directoryId: id === 'alpha' ? directoryId : randomUUID(),
      clientId: randomUUID(),
      connectionStatus: 'connected',
    });
  const c = createApplication({
    store,
    graph,
    dataDir: tempDir('phase3b-'),
    password: 'Fixture password long enough',
  });
  const server = c.app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  await new Promise((resolve) => server.once('listening', resolve));
  for (const [id, role, tenantIds] of [
    ['admin', 'admin', ['*']],
    ['admin2', 'admin', ['*']],
    ['operator', 'operator', ['alpha']],
    ['viewer', 'viewer', ['alpha']],
  ]) {
    store.put('user', { id, role, tenantIds });
    store.put('session', { id: digest(id), userId: id, csrf: id, expires: timestamp + 3600000 });
  }
  async function api(path, { user = 'admin', method = 'GET', body, csrf = user } = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: {
        cookie: `factory_session=${user}`,
        'x-csrf-token': csrf,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = response.headers.get('content-type')?.includes('application/json')
      ? await response.json()
      : null;
    return { status: response.status, data };
  }
  return { ...c, api, directoryId };
}

test('device lookup and actions stay in the reviewed customer directory', async (t) => {
  const deviceId = randomUUID(),
    writes = [];
  let onWrite = () => {};
  let roles = ['DeviceManagementManagedDevices.ReadWrite.All'];
  const graph = {
    accessToken: async () =>
      ['e30', Buffer.from(JSON.stringify({ roles })).toString('base64url'), 'fixture'].join('.'),
    request: async (tenant, path, method, body, options) => {
      assert.equal(tenant.id, 'alpha');
      if (!method) return { id: deviceId, deviceName: 'Fixture PC' };
      onWrite();
      options.beforeWrite();
      writes.push({ path, body });
      return method === 'POST' && body ? { value: { id: 'request-id' } } : {};
    },
    list: async (tenant, path) => {
      assert.equal(tenant.id, 'alpha');
      return path.endsWith('/detectedApps')
        ? [{ id: 'detected', displayName: 'Fixture Software', version: '2.0' }]
        : [
            {
              id: deviceId,
              deviceName: 'Fixture PC',
              userPrincipalName: 'fixture@example.invalid',
            },
          ];
    },
  };
  const { api, store, directoryId } = await fixture(t, graph);
  const base = '/tenants/alpha/device-lookup';
  store.put('deploymentTelemetry', {
    id: 'alpha:fixture-app',
    tenantId: 'alpha',
    directoryId,
    appId: 'fixture-app',
    name: 'Fixture app',
    requiredVersion: '2.0',
    collectedAt: new Date(timestamp).toISOString(),
    devices: { rows: [{ deviceId, state: 'failed', errorCode: 1602 }], complete: true },
    users: {},
  });
  store.put('deploymentTelemetry', {
    id: 'alpha:old-app',
    tenantId: 'alpha',
    directoryId: randomUUID(),
    appId: 'old-app',
    collectedAt: new Date(timestamp).toISOString(),
    devices: { rows: [{ deviceId, state: 'installed' }], complete: true },
    users: {},
  });
  store.put('updateHealthWaiting', {
    id: 'waiting',
    tenantId: 'alpha',
    directoryId,
    appId: 'fixture-app',
    version: '2.0',
    evidenceAt: new Date(timestamp).toISOString(),
    devices: [{ deviceId, since: new Date(timestamp - 3600000).toISOString() }],
  });
  store.put('remediationEvidence', {
    id: 'alpha:' + deviceId,
    tenantId: 'alpha',
    directoryId,
    managedDeviceId: deviceId,
    markers: [],
    collectedAt: new Date(timestamp).toISOString(),
  });
  const found = await api(base + '?name=Fixture%20PC', { user: 'viewer' });
  assert.equal(found.status, 200, JSON.stringify(found.data));
  assert.equal(found.data.device.id, deviceId);
  assert.equal(found.data.appOutcomes[0].appId, 'fixture-app');
  assert.equal(found.data.appOutcomes.length, 1);
  assert.equal(found.data.appOutcomes[0].waiting.durationMs, 3600000);
  assert.match(found.data.appOutcomes[0].waiting.reason, /cancel/i);
  assert.equal(found.data.remediationEvidence.managedDeviceId, deviceId);
  assert.equal(found.data.software.items[0].name, 'Fixture Software');
  const prefix = await api(base + '?name=Fix', { user: 'viewer' });
  assert.equal(prefix.status, 200);
  assert.equal(prefix.data.device.name, 'Fixture PC');
  const upn = await api(base + '?upn=fixture%40example.invalid', { user: 'viewer' });
  assert.equal(upn.status, 200);
  assert.equal(upn.data.device.id, deviceId);
  assert.equal(
    (await api(base.replace('alpha', 'bravo') + '?deviceId=' + deviceId, { user: 'operator' }))
      .status,
    404,
  );
  const path = base + '/' + deviceId + '/actions';
  const body = {
    action: 'syncDevice',
    directoryRevision: found.data.directoryRevision,
    confirmDeviceId: deviceId,
  };
  for (const options of [{ user: 'viewer' }, { user: 'operator', csrf: 'bad' }])
    assert.equal((await api(path, { method: 'POST', body, ...options })).status, 403);
  assert.equal(
    (await api(path.replace('alpha', 'bravo'), { method: 'POST', body, user: 'operator' })).status,
    404,
  );
  assert.equal(
    (
      await api(path, {
        method: 'POST',
        body: { ...body, confirmDeviceId: randomUUID() },
        user: 'operator',
      })
    ).status,
    409,
  );
  assert.equal(writes.length, 0);
  const denied = await api(path, { method: 'POST', body, user: 'operator' });
  assert.equal(denied.status, 403);
  assert.match(denied.data.error, /DeviceManagementManagedDevices\.PrivilegedOperations\.All/);
  assert.equal(writes.length, 0);
  roles = [...roles, 'DeviceManagementManagedDevices.PrivilegedOperations.All'];
  assert.equal((await api(path, { method: 'POST', body, user: 'operator' })).status, 202);
  assert.equal(
    (
      await api(path, {
        method: 'POST',
        body: { ...body, action: 'createDeviceLogCollectionRequest' },
        user: 'operator',
      })
    ).status,
    202,
  );
  assert.equal(writes.length, 2);
  onWrite = () =>
    store.put('tenant', { ...store.get('tenant', 'alpha'), directoryId: randomUUID() });
  assert.equal((await api(path, { method: 'POST', body, user: 'operator' })).status, 409);
  assert.equal(writes.length, 2);
});

test('onboarding previews are administrator-only, actor-bound and directory-bound', async (t) => {
  const groupId = randomUUID();
  const { store, api, directoryId, notifications } = await fixture(t, {
    validateGroups: async (tenant, ids) => {
      assert.equal(tenant.id, 'alpha');
      assert.deepEqual(ids, [groupId]);
    },
  });
  const base = '/onboarding-blueprints';
  const appSetId = store.all('appSet')[0].id;
  const body = {
    name: 'New customer',
    appSetId,
    rings: [
      {
        name: 'Pilot',
        delayHours: 0,
        requireApproval: true,
        target: 'groups',
        groupKeys: ['pilot'],
        intent: 'required',
        deadlineDays: 1,
      },
    ],
    notificationDefaults: {
      events: ['publication.failed'],
      timezone: 'UTC',
      digest: { enabled: false, time: '08:00' },
      quietHours: { enabled: false, start: '20:00', end: '06:00' },
      criticalOverride: true,
    },
    policyDefaults: { fixWorkflow: 'off' },
  };
  assert.equal((await api(base, { user: 'operator' })).status, 403);
  assert.equal((await api(base, { user: 'operator', method: 'POST', body })).status, 403);
  const saved = await api(base, { method: 'POST', body });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal(
    (await api(base + '/' + saved.data.id, { method: 'PUT', user: 'operator', body })).status,
    403,
  );
  const path = '/tenants/alpha/onboarding';
  const previewBody = { blueprintId: saved.data.id, groups: { pilot: [groupId] } };
  assert.equal(
    (await api(path + '/preview', { user: 'operator', method: 'POST', body: previewBody })).status,
    403,
  );
  assert.equal(
    (
      await api(path.replace('alpha', 'bravo') + '/preview', {
        user: 'operator',
        method: 'POST',
        body: previewBody,
      })
    ).status,
    404,
  );
  const preview = await api(path + '/preview', { method: 'POST', body: previewBody });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.directoryId, directoryId);
  const commit = { planId: preview.data.id, revision: preview.data.revision };
  assert.equal(
    (await api(path + '/commit', { method: 'POST', body: commit, user: 'admin2' })).status,
    409,
  );
  assert.equal(
    (await api(path + '/commit', { method: 'POST', body: commit, user: 'operator' })).status,
    403,
  );
  assert.equal(
    (await api(path.replace('alpha', 'bravo') + '/commit', { method: 'POST', body: commit }))
      .status,
    404,
  );
  const existingRings = store.put('ringTemplate', {
    id: 'alpha',
    tenantId: 'alpha',
    rings: [{ ...preview.data.rings[0], name: 'Existing pilot' }],
  });
  for (const [step, body] of [
    ['preview', previewBody],
    ['commit', commit],
  ]) {
    const blocked = await api(path + '/' + step, { method: 'POST', body });
    assert.equal(blocked.status, 409);
    assert.match(blocked.data.error, /already has an update ring template/i);
    assert.deepEqual(store.get('ringTemplate', 'alpha', 'alpha'), existingRings);
  }
  store.remove('ringTemplate', 'alpha');
  const committed = await api(path + '/commit', { method: 'POST', body: commit });
  assert.equal(committed.status, 200, JSON.stringify(committed.data));
  assert.equal(store.get('updateHealthPolicy', 'alpha', 'alpha').fixWorkflow, 'off');
  assert.equal(store.get('tenant', 'alpha').defaultAppSetId, appSetId);
  assert.deepEqual(store.get('ringTemplate', 'alpha').rings[0].groupIds, [groupId]);
  assert.deepEqual(notifications.config('alpha').events, ['publication.failed']);
  const script = '/entra-registration-script';
  assert.equal(
    (await api(script, { method: 'POST', body: { displayName: 'Test' }, user: 'operator' })).status,
    403,
  );
  const generated = await api(script, {
    method: 'POST',
    body: { displayName: "Customer's $(Unsafe)" },
  });
  assert.equal(generated.status, 200, JSON.stringify(generated.data));
  assert.ok(generated.data.script.includes("Customer''s $(Unsafe)"));
  assert.ok(generated.data.permissions.includes('DeviceManagementApps.ReadWrite.All'));
});

test('onboarding accepts notification defaults after the customer changes directory', async (t) => {
  const { api, store, notifications, directoryId } = await fixture(t);
  const notificationDefaults = {
    events: ['publication.failed'],
    timezone: 'UTC',
    criticalOverride: true,
    digest: { enabled: false, time: '08:00' },
    quietHours: { enabled: false, start: '20:00', end: '06:00' },
  };
  notifications.save(
    'alpha',
    {
      ...notificationDefaults,
      timezone: 'Europe/Berlin',
      enabled: false,
      destinations: [],
    },
    'admin',
  );
  const saved = await api('/onboarding-blueprints', {
    method: 'POST',
    body: { name: 'Notify', appSetId: store.all('appSet')[0].id, notificationDefaults },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  const path = '/tenants/alpha/onboarding';
  const preview = () =>
    api(path + '/preview', { method: 'POST', body: { blueprintId: saved.data.id } });
  assert.equal((await preview()).status, 409);
  const newDirectoryId = randomUUID();
  store.put('tenant', { ...store.get('tenant', 'alpha'), directoryId: newDirectoryId });
  assert.equal(store.get('notificationConfig', 'alpha', 'alpha').directoryId, directoryId);
  const review = await preview();
  assert.equal(review.status, 200, JSON.stringify(review.data));
  assert.equal(review.data.directoryId, newDirectoryId);
  const result = await api(path + '/commit', {
    method: 'POST',
    body: { planId: review.data.id, revision: review.data.revision },
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(store.get('notificationConfig', 'alpha', 'alpha').directoryId, newDirectoryId);
  assert.equal(notifications.config('alpha').timezone, 'UTC');
});

test('cross-customer binding readiness checks operator scope and suggests local names', async (t) => {
  const { store, worker, api, directoryId } = await fixture(t);
  const seed = store.all('library')[0];
  const lib = worker.mspManagement.saveLibrary(
    {
      recipe: { ...seed.recipe, profileName: 'Fixture' },
      mappingIntent: { groupKeys: ['pilot-devices'] },
    },
    'admin',
  );
  const set = worker.mspManagement.saveSet(
    { name: 'Readiness fixture', libraryIds: [lib.id] },
    'admin',
  );
  const groupId = randomUUID();
  store.put('group', {
    id: 'alpha:' + groupId,
    groupId,
    displayName: 'Example Pilot Devices',
    directoryId,
    tenantId: 'alpha',
  });
  const path = '/app-sets/' + set.id + '/binding-readiness';
  const own = await api(path + '?tenantIds=alpha', { user: 'operator' });
  assert.equal(own.status, 200, JSON.stringify(own.data));
  assert.deepEqual(own.data.customers[0].entries[0].groups[0].suggestions, [
    { id: groupId, name: 'Example Pilot Devices' },
  ]);
  assert.equal((await api(path + '?tenantIds=bravo', { user: 'operator' })).status, 403);
});

test('campaign retry-all reviews all failed targets together and refuses stale plans', async (t) => {
  const { api, store, worker } = await fixture(t);
  const preview = await worker.mspManagement.preview(
    {
      appSetId: store.all('appSet')[0].id,
      tenantIds: ['alpha', 'bravo'],
      stage: 'configure',
    },
    'admin',
  );
  const campaign = await worker.mspManagement.commit(
    {
      planId: preview.id,
      revision: preview.revision,
      operationKey: randomUUID(),
      targetIds: preview.targets.map((target) => target.id),
    },
    'admin',
  );
  const targets = store.all('campaignTarget');
  for (const target of targets)
    store.put('campaignTarget', { ...target, status: 'failed', error: 'Fixture failure' });
  worker.mspManagement.aggregate(campaign.id);
  const path = '/campaigns/' + campaign.id;
  const options = { method: 'POST' };
  assert.equal((await api(path + '/retry-preview', { ...options, user: 'operator' })).status, 403);
  assert.equal((await api(path + '/retry-preview', { ...options, user: 'viewer' })).status, 403);
  const plan = await api(path + '/retry-preview', options);
  assert.equal(plan.status, 200, JSON.stringify(plan.data));
  assert.deepEqual(
    plan.data.targets.map((x) => x.targetId).sort(),
    targets.map((x) => x.id).sort(),
  );
  const body = { planId: plan.data.id, revision: plan.data.revision };
  assert.equal((await api(path + '/resume', { ...options, body, user: 'operator' })).status, 403);
  assert.equal((await api(path + '/resume', { ...options, body, csrf: 'wrong' })).status, 403);
  assert.equal(
    (await api(path + '/resume', { ...options, body: { ...body, revision: '0'.repeat(64) } }))
      .status,
    409,
  );
  assert.ok(store.all('campaignTarget').every((target) => target.status === 'failed'));
  assert.equal((await api(path + '/resume', { ...options, body })).status, 200);
  assert.ok(store.all('campaignTarget').every((target) => target.status === 'pending'));
  assert.equal((await api(path + '/resume', { ...options, body })).status, 200);
});

test('campaign retry-all requires upload reconciliation and serializes a single-target resume', async (t) => {
  const { api, store, worker } = await fixture(t);
  const tenantIds = ['alpha', 'bravo'];
  for (const tenantId of tenantIds)
    store.put('tenant', { ...store.get('tenant', tenantId), secretEncrypted: 'fixture-only' });
  const service = worker.mspManagement;
  const set = service.saveSet(
    { name: 'Publish fixture', libraryIds: [store.all('library')[0].id] },
    'admin',
  );
  const preview = await service.preview({ appSetId: set.id, tenantIds, stage: 'publish' }, 'admin');
  assert.equal(preview.ready, 2);
  const campaign = await service.commit(
    {
      planId: preview.id,
      revision: preview.revision,
      operationKey: randomUUID(),
      targetIds: preview.targets.map((target) => target.id),
    },
    'admin',
  );
  const [alpha, bravo] = tenantIds.map((tenantId) => store.all('campaignTarget', tenantId)[0]);
  const job = store.put('job', {
    tenantId: 'alpha',
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
  });
  store.put('campaignTarget', {
    ...alpha,
    status: 'failed',
    step: 'publish',
    checkpoints: { ...alpha.checkpoints, publish: { status: 'running', jobId: job.id } },
  });
  store.put('campaignTarget', { ...bravo, status: 'failed' });
  service.aggregate(campaign.id);
  const path = '/campaigns/' + campaign.id;
  const sibling = path + '/targets/' + encodeURIComponent(bravo.id);
  const post = (url, body) => api(url, { method: 'POST', body });
  const confirm = (plan) => ({ planId: plan.id, revision: plan.revision });
  const uncertain = await post(path + '/retry-preview');
  assert.equal(uncertain.status, 200);
  assert.equal(uncertain.data.ready, false);
  assert.match(
    uncertain.data.targets.find((row) => row.targetId === alpha.id).errors[0],
    /upload outcome is uncertain/i,
  );
  assert.deepEqual(uncertain.data.targets.find((row) => row.targetId === bravo.id).errors, []);
  assert.equal((await post(path + '/resume', confirm(uncertain.data))).status, 409);
  assert.equal(store.get('campaignTarget', bravo.id, 'bravo').status, 'failed');

  const build = store.put('build', { tenantId: 'alpha', recipeId: alpha.recipeId });
  const publication = store.put('publication', {
    id: alpha.publicationKey,
    tenantId: 'alpha',
    recipeId: alpha.recipeId,
    buildId: build.id,
    appId: randomUUID(),
  });
  const allReview = await post(path + '/retry-preview');
  assert.equal(allReview.data.ready, true, JSON.stringify(allReview.data));
  const oneReview = await post(sibling + '/retry-preview');
  assert.equal(oneReview.status, 200);
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  worker.configurePublication = async (tenant, pub, artifact, guard) => {
    assert.equal(tenant.id, 'alpha');
    assert.equal(pub.id, publication.id);
    assert.equal(artifact.id, build.id);
    guard();
    entered.resolve('reconciling');
    await proceed.promise;
    guard();
  };
  const resume = post(path + '/resume', confirm(allReview.data));
  try {
    assert.equal(await Promise.race([entered.promise, resume]), 'reconciling');
    const parallel = await post(sibling + '/resume', confirm(oneReview.data));
    assert.equal(parallel.status, 409);
    assert.match(parallel.data.error, /retry validation is already running/i);
    assert.equal(store.get('campaignTarget', bravo.id, 'bravo').status, 'failed');
    assert.equal(store.get('job', job.id, 'alpha').status, 'failed');
  } finally {
    proceed.resolve();
    await resume;
  }
  assert.equal((await resume).status, 200);
  const saved = store.get('job', job.id, 'alpha');
  assert.equal(saved.status, 'succeeded');
  assert.deepEqual(saved.result, { appId: publication.appId, reconciled: true });
  assert.equal(store.all('job').length, 1);
  const resumed = store.get('campaignTarget', alpha.id, 'alpha');
  assert.equal(resumed.checkpoints.publish.jobId, job.id);
  assert.equal(resumed.status, 'pending');
  assert.equal(store.get('campaignTarget', bravo.id, 'bravo').status, 'pending');
});

test('campaign preview refuses Keep up to date with an immediate rollout', async (t) => {
  const { api, store } = await fixture(t);
  const rejected = await api('/campaigns/preview', {
    method: 'POST',
    body: {
      appSetId: store.all('appSet')[0].id,
      tenantIds: ['alpha'],
      stage: 'rollout',
      automation: 'publish',
      assignmentMode: 'inherit',
    },
  });
  assert.equal(rejected.status, 400);
  assert.match(rejected.data.error, /Keep up to date.*rollout/i);
  assert.equal(store.all('campaignPlan').length, 0);
});

test('campaign inheritance checks the reviewed policy and allows an engine-advanced source', async (t) => {
  const { api, store, worker } = await fixture(t);
  store.put('tenant', { ...store.get('tenant', 'alpha'), secretEncrypted: 'fixture-only' });
  const set = worker.mspManagement.saveSet(
    { name: 'One app fixture', libraryIds: [store.all('library')[0].id] },
    'admin',
  );
  const path = '/campaigns';
  const input = { appSetId: set.id, tenantIds: ['alpha'], stage: 'configure' };
  const commit = (plan) =>
    api(path, {
      method: 'POST',
      body: {
        planId: plan.id,
        revision: plan.revision,
        operationKey: randomUUID(),
        targetIds: plan.targets.map((target) => target.id),
      },
    });
  const initial = await api(path + '/preview', { method: 'POST', body: input });
  assert.equal((await commit(initial.data)).status, 201);
  let revision = 'reviewed';
  const sourceId = randomUUID();
  worker.assignmentInheritance.snapshots = async () => ({
    revision,
    sources: [
      { publicationId: sourceId, updatesOnly: false, assignments: [{ intent: 'required' }] },
    ],
  });
  const next = { ...input, stage: 'build', automation: 'publish', assignmentMode: 'inherit' };
  assert.equal(
    (await api(path + '/preview', { method: 'POST', body: next, user: 'operator' })).status,
    403,
  );
  const preview = await api(path + '/preview', { method: 'POST', body: next });
  assert.equal(preview.data.ready, 1, JSON.stringify(preview.data));
  assert.equal(preview.data.targets[0].inheritance.sources[0].publicationId, sourceId);
  revision = 'changed';
  assert.equal((await commit(preview.data)).status, 409);
  assert.equal(store.all('subscription', 'alpha').length, 0);
  const refreshed = await api(path + '/preview', { method: 'POST', body: next });
  const started = await commit(refreshed.data);
  assert.equal(started.status, 201);
  const subscription = store.all('subscription', 'alpha')[0];
  assert.deepEqual(subscription.inheritanceSources, { install: sourceId });
  const target = store
    .all('campaignTarget', 'alpha')
    .find((row) => row.campaignId === started.data.id);
  const retry = '/campaigns/' + started.data.id;
  const single = retry + '/targets/' + encodeURIComponent(target.id);
  const post = (url, body) => api(url, { method: 'POST', body });
  const failTarget = () =>
    store.put('campaignTarget', { ...target, status: 'failed', error: 'Fixture failure' });
  const advanceSource = () =>
    store.put('subscription', {
      ...subscription,
      inheritanceSources: { install: randomUUID() },
    });
  advanceSource();
  assert.doesNotThrow(() =>
    worker.mspManagement.jobGuard({
      tenantId: 'alpha',
      payload: { managedCampaign: true, campaignTargetId: target.id },
    }),
  );
  failTarget();
  advanceSource();
  const allReview = await post(retry + '/retry-preview');
  assert.equal(allReview.data.ready, true, JSON.stringify(allReview.data));
  advanceSource();
  assert.equal(
    (
      await post(retry + '/resume', {
        planId: allReview.data.id,
        revision: allReview.data.revision,
      })
    ).status,
    200,
  );
  failTarget();
  const oneReview = await post(single + '/retry-preview');
  assert.equal(oneReview.status, 200, JSON.stringify(oneReview.data));
  advanceSource();
  assert.equal(
    (
      await post(single + '/resume', {
        planId: oneReview.data.id,
        revision: oneReview.data.revision,
      })
    ).status,
    200,
  );
  failTarget();
  const policyReview = await post(single + '/retry-preview');
  assert.equal(policyReview.status, 200);
  const resumeInput = { planId: policyReview.data.id, revision: policyReview.data.revision };
  const current = store.get('subscription', subscription.id, 'alpha');
  for (const change of [
    {
      inheritancePolicyId: randomUUID(),
      inheritanceSources: { install: randomUUID() },
    },
    { inheritanceBehavior: 'updateOnly' },
  ]) {
    const all = await post(retry + '/retry-preview');
    assert.equal(all.data.ready, true);
    store.put('subscription', { ...current, ...change });
    assert.equal((await post(single + '/resume', resumeInput)).status, 409);
    assert.equal(
      (await post(retry + '/resume', { planId: all.data.id, revision: all.data.revision })).status,
      409,
    );
    assert.equal((await post(retry + '/retry-preview')).data.ready, false);
    assert.equal(store.get('campaignTarget', target.id, 'alpha').status, 'failed');
    store.put('subscription', current);
  }
  store.put('subscription', { ...current, supersedePrevious: true });
  assert.equal((await post(single + '/resume', resumeInput)).status, 409);
  store.put('subscription', current);
  const pause = await post(
    '/tenants/alpha/recipes/' + encodeURIComponent(target.recipeId) + '/update-policy/pause',
    {
      paused: true,
      expectedUpdatedAt: current.updatedAt,
    },
  );
  assert.equal(pause.status, 200, JSON.stringify(pause.data));
  const refused = await post(single + '/resume', resumeInput);
  assert.equal(refused.status, 409);
  assert.equal((await post(retry + '/retry-preview')).data.ready, false);
  assert.equal(store.get('campaignTarget', target.id, 'alpha').status, 'failed');
});

test('campaign shared content requires redistribution rights and creates customer-owned copies', async (t) => {
  const { api, store, worker } = await fixture(t);
  const seed = store.all('library')[0];
  const sourceId = randomUUID();
  const versionId = randomUUID();
  const source = store.put('customSource', {
    id: sourceId,
    tenantId: '',
    name: 'Shared fixture',
    mode: 'installer',
    sharingRights: 'tenant-only',
    rightsStatement: '',
  });
  const version = {
    id: versionId,
    tenantId: '',
    sourceId,
    status: 'ready',
    version: '2.0',
    mode: 'installer',
    primaryPath: 'setup.exe',
    files: [{ path: 'setup.exe', size: 7 }],
  };
  mkdirSync(join(worker.customSources.base, versionId), { recursive: true });
  const path = worker.customSources.path(version, 0);
  writeFileSync(path, 'fixture');
  version.files[0].sha256 = await fileHash(path);
  store.put('customSourceVersion', { ...version, fingerprint: customFingerprint(version) });
  const head = store.put('library', {
    ...seed,
    name: 'Shared fixture',
    revision: 2,
    recipe: { ...seed.recipe, source: 'custom', name: 'Shared fixture' },
    sourcePolicy: { kind: 'customer-content', mode: 'installer', enabled: true },
    sharedSource: { sourceId, versionId },
  });
  worker.mspManagement.snapshot('library', head);
  const set = worker.mspManagement.saveSet(
    { name: 'Shared content fixture', libraryIds: [head.id] },
    'admin',
  );
  const input = {
    appSetId: set.id,
    tenantIds: ['alpha', 'bravo'],
    stage: 'configure',
    useSharedContent: true,
  };
  const preview = (user = 'admin') =>
    api('/campaigns/preview', { method: 'POST', body: input, user });
  assert.equal((await preview('operator')).status, 403);
  assert.match((await preview()).data.targets[0].errors[0], /redistributable/i);
  store.put('customSource', {
    ...source,
    sharingRights: 'redistributable',
    rightsStatement: 'Fixture redistribution',
  });
  const p = (await preview()).data;
  assert.equal(p.ready, 2, JSON.stringify(p.targets.map((target) => target.errors)));
  assert.equal(store.all('customSource', 'alpha').length, 0);
  const commit = () =>
    api('/campaigns', {
      method: 'POST',
      body: {
        planId: p.id,
        revision: p.revision,
        operationKey: randomUUID(),
        targetIds: p.targets.map((target) => target.id),
      },
    });
  store.put('customSource', {
    ...source,
    mode: 'licensed',
    sharingRights: 'redistributable',
    rightsStatement: 'Fixture',
  });
  assert.equal((await commit()).status, 409);
  assert.match((await preview()).data.targets[0].errors[0], /licensed/i);
  store.put('customSource', {
    ...source,
    sharingRights: 'redistributable',
    rightsStatement: 'Fixture redistribution',
  });
  const result = await commit();
  assert.equal(result.status, 201, JSON.stringify(result.data));
  const copies = [];
  for (const tenantId of input.tenantIds) {
    const inherited = store.all('recipe', tenantId)[0];
    assert.notEqual(inherited.customSourceId, sourceId);
    const release = worker.customSources.discover(tenantId, inherited);
    await worker.customSources.resolveBuild(tenantId, inherited, release);
    copies.push(inherited.customSourceId);
  }
  assert.equal(new Set(copies).size, 2);
  assert.equal((await preview()).data.ready, 0);
});

test('one bulk retry review preserves partial All Users assignments and guards every target', async (t) => {
  const graph = new FakeDeploymentGraph();
  const { api, store } = await fixture(t, graph);
  const input = {
    targets: ['alpha', 'bravo'].map((tenantId) => {
      const tenant = store.get('tenant', tenantId);
      const app = graph.add(tenantId);
      const pub = store.put('publication', {
        tenantId,
        appId: app.id,
        recipeId: tenantId + '-recipe',
      });
      return {
        tenantId,
        bindingKind: 'publication',
        bindingId: pub.id,
        expectedDirectoryId: tenant.directoryId,
        assignment: {
          target: 'allUsers',
          intent: 'available',
          notifications: 'hideAll',
          useLocalTime: true,
          availabilityDays: 1,
        },
      };
    }),
  };
  const post = (path, body, user = 'admin') => api(path, { method: 'POST', body, user });
  const preview = await post('/msp/bulk/preview', input);
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.ok(preview.data.targets.every((target) => !target.errors.length));
  const commit = await post('/msp/bulk', {
    planId: preview.data.id,
    revision: preview.data.revision,
    operationKey: randomUUID(),
    targetIds: preview.data.targets.map((target) => target.id),
  });
  assert.equal(commit.status, 201, JSON.stringify(commit.data));
  const path = '/msp/bulk/' + commit.data.id;
  const targets = store.all('mspBulkTarget');
  for (const target of targets)
    store.put('mspBulkTarget', { ...target, status: 'failed', error: 'Fixture failure' });
  const partial = targets[0];
  const key = partial.tenantId + ':' + partial.appId;
  const expected = assignmentBody(null, partial.assignment, false, new Date(partial.assignmentAt));
  graph.assignments.set(key, [{ ...expected, id: randomUUID() }]);
  assert.equal((await post(path + '/retry-preview', {}, 'operator')).status, 403);
  const plan = await post(path + '/retry-preview', {});
  assert.equal(plan.status, 200, JSON.stringify(plan.data));
  assert.equal(plan.data.ready, true, JSON.stringify(plan.data.targets));
  assert.equal(plan.data.targets.length, 2);
  const body = { planId: plan.data.id, revision: plan.data.revision };
  assert.equal((await post(path + '/resume', body, 'operator')).status, 403);
  graph.assignments.set(key, [
    {
      ...expected,
      id: randomUUID(),
      target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
    },
  ]);
  assert.equal((await post(path + '/resume', body)).status, 409);
  assert.ok(store.all('mspBulkTarget').every((target) => target.status === 'failed'));
  graph.assignments.set(
    key,
    plan.data.targets.find((target) => target.targetId === partial.id).currentAssignments,
  );
  assert.equal((await post(path + '/resume', body)).status, 200);
  assert.ok(
    store
      .all('mspBulkTarget')
      .every(
        (target) => target.status === 'pending' && target.assignmentAt === partial.assignmentAt,
      ),
  );
  assert.equal((await post(path + '/resume', body)).status, 200);
  assert.equal(graph.writes.length, 0);
});

test('registration scripts expand only the requested product permissions', async (t) => {
  const { api } = await fixture(t);
  const path = '/entra-registration-script';
  const post = (body) => api(path, { method: 'POST', body });
  const guide = registrationPermissionGuide();
  const base = await post({ displayName: 'Fixture app' });
  assert.equal(base.status, 200);
  assert.deepEqual(
    base.data.permissions,
    guide.delivery.map(({ permission }) => permission),
  );
  const expanded = await post({
    displayName: 'Fixture app',
    includeEmail: true,
    deviceActions: ['syncDevice', 'createDeviceLogCollectionRequest'],
  });
  assert.equal(expanded.status, 200);
  assert.deepEqual(expanded.data.permissions, [
    ...base.data.permissions.filter(
      (permission) => permission !== 'DeviceManagementManagedDevices.Read.All',
    ),
    ...guide.email.map(({ permission }) => permission),
    ...Object.values(deviceActionPermissions),
  ]);
  assert.equal((await post({ displayName: 'Fixture’ ; Write-Output foo' })).status, 400);
});
