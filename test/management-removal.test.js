import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { consoleBadgeSource } from './browser-source.js';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { Graph } from '../server/graph.js';
import {
  profileRemovalPreview,
  removeProfile,
  protectLastAdministrator,
} from '../server/management-removal.js';
import { reportingAppId, deviceReportingFixture } from './device-reporting-fixture.js';
import { tempDir } from './temp.js';

async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-02T12:00:00Z') });
  const dir = tempDir('management-removal-'),
    fake = deviceReportingFixture();
  const c = createApplication({
    dataDir: dir,
    password: 'Fixture admin password 2026',
    graph: fake.graph,
    deviceReportingOptions: fake.options,
    managementRemovalOptions: { now: () => Date.now() },
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body, token = csrf) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api` + path, {
      method,
      headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  const login = async (id = 'admin') => {
    const r = await api('/login', 'POST', {
      username: id,
      password: 'Fixture admin password 2026',
    });
    assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  await login();
  return { ...c, api, login, fake };
}
test('application removal stops profile automation and retains package, Intune and audit evidence', async (t) => {
  const c = await fixture(t),
    tenant = c.store.get('tenant', 'local'),
    r = c.store.all('recipe', 'local')[0];
  c.store.put('build', {
    id: 'build',
    tenantId: 'local',
    recipeId: r.id,
    release: { version: '1' },
  });
  c.store.put('publication', {
    id: 'pub',
    tenantId: 'local',
    recipeId: r.id,
    buildId: 'build',
    appId: reportingAppId,
  });
  for (const kind of [
    'subscription',
    'transitionPolicy',
    'profileRetention',
    'retentionAutomation',
  ])
    c.store.put(kind, {
      id: kind,
      tenantId: 'local',
      recipeId: r.id,
      enabled: true,
      autoBuild: true,
      autoPublish: true,
    });
  const preview = profileRemovalPreview(c.store, tenant, r.id);
  assert.deepEqual(preview.reasons, []);
  const result = await c.api('/tenants/local/recipes/' + r.id, 'DELETE', {
    revision: preview.revision,
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(c.store.get('recipe', r.id), null);
  assert.equal(c.store.get('removedRecipe', r.id).removedBy, 'admin');
  for (const kind of [
    'subscription',
    'transitionPolicy',
    'profileRetention',
    'retentionAutomation',
  ])
    assert.equal(c.store.get(kind, kind).enabled, false);
  assert.ok(c.store.get('build', 'build'));
  assert.equal(c.store.get('publication', 'pub').deletedAt, undefined);
  assert.ok(c.store.events('local').some((e) => e.action === 'application.removed'));
});
test('the resolution API preserves existing operator access, denies viewers and foreign scopes, and makes no Graph calls', async (t) => {
  const c = await fixture(t),
    tenant = c.store.get('tenant', 'local'),
    recipe = c.store.all('recipe', 'local')[0];
  c.store.put('recipe', {
    ...recipe,
    id: 'dependent',
    profileName: 'Dependent',
    isDefaultProfile: false,
  });
  c.store.put('publication', {
    id: 'source-publication',
    tenantId: 'local',
    recipeId: recipe.id,
    appId: reportingAppId,
  });
  c.store.put('subscription', {
    id: 'local:dependent',
    tenantId: 'local',
    recipeId: 'dependent',
    assignmentMode: 'inherit',
    inheritFromPublicationId: 'source-publication',
    enabled: true,
    autoBuild: true,
    autoPublish: true,
  });
  for (const [id, role, tenantIds] of [
    ['viewer', 'viewer', ['local']],
    ['operator', 'operator', ['local']],
    ['foreign', 'operator', ['other']],
  ])
    c.store.put('user', {
      id,
      name: id,
      role,
      tenantIds,
      passwordHash: passwordHash('Fixture admin password 2026'),
    });
  const path = '/tenants/local/recipes/' + recipe.id,
    preview = (await c.api(path + '/deletion')).data,
    body = { revision: preview.revision, stopAutomaticInheritance: true },
    calls = c.fake.calls.slice();
  assert.equal(preview.inheritanceDependents[0].name, 'Dependent');
  assert.equal((await c.api(path, 'DELETE', { revision: body.revision })).status, 409);
  assert.equal((await c.api(path, 'DELETE', body, 'invalid-csrf')).status, 403);
  await c.login('viewer');
  assert.equal((await c.api(path, 'DELETE', body)).status, 403);
  await c.login('foreign');
  assert.equal((await c.api(path, 'DELETE', body)).status, 404);
  await c.login('operator');
  assert.equal((await c.api(path, 'DELETE', { ...body, revision: 'stale' })).status, 409);
  assert.equal((await c.api(path, 'DELETE', body)).status, 200);
  assert.equal((await c.api(path, 'DELETE', body)).status, 200);
  assert.equal(c.store.get('subscription', 'local:dependent').assignmentMode, 'none');
  assert.deepEqual(c.fake.calls, calls);
  const audit = c.store
    .events(tenant.id)
    .filter((e) => e.action === 'automation.inheritance.stopped');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor, 'operator');
});
test('removal rechecks stale previews, active work, unresolved uploads and customer scope', async (t) => {
  const c = await fixture(t),
    tenant = c.store.get('tenant', 'local'),
    r = c.store.all('recipe', 'local')[0],
    preview = profileRemovalPreview(c.store, tenant, r.id),
    input = { revision: preview.revision, confirmName: preview.name };
  c.store.put('recipe', { ...r, profileName: 'Changed' });
  assert.throws(() => removeProfile(c.store, tenant, r.id, input, 'admin'), /changed/);
  c.store.put('job', {
    id: 'busy',
    tenantId: 'local',
    kind: 'build',
    status: 'running',
    payload: { recipeId: r.id },
  });
  assert.match(
    profileRemovalPreview(c.store, tenant, r.id).reasons.join(' '),
    /job for this application is queued or running/,
  );
  c.store.put('job', {
    id: 'busy',
    tenantId: 'local',
    kind: 'publish',
    status: 'interrupted',
    uploadAttempted: true,
    payload: { recipeId: r.id },
  });
  assert.match(profileRemovalPreview(c.store, tenant, r.id).reasons.join(' '), /unresolved/);
  assert.throws(() => profileRemovalPreview(c.store, { id: 'different' }, r.id), /not found/);
});
test('operator deletion revokes sessions and preserves audit without allowing self or recovery deletion', async (t) => {
  const c = await fixture(t),
    u = c.store.put('user', {
      id: 'technician',
      name: 'Technician',
      role: 'operator',
      tenantIds: ['local'],
      passwordHash: passwordHash('Fixture admin password 2026'),
    });
  c.store.put('session', { id: 'old-session', userId: u.id });
  assert.equal(
    (await c.api('/users/' + u.id, 'DELETE', { confirmUsername: u.id, expectedUpdatedAt: 'stale' }))
      .status,
    409,
  );
  assert.equal(
    (
      await c.api('/users/' + u.id, 'DELETE', {
        confirmUsername: u.id,
        expectedUpdatedAt: u.updatedAt,
      })
    ).status,
    200,
  );
  assert.equal(c.store.get('user', u.id), null);
  assert.equal(c.store.get('session', 'old-session'), null);
  assert.ok(c.store.events('').some((e) => e.action === 'operator.deleted'));
  const admin = c.store.get('user', 'admin');
  assert.equal(
    (
      await c.api('/users/admin', 'DELETE', {
        confirmUsername: 'admin',
        expectedUpdatedAt: admin.updatedAt,
      })
    ).status,
    409,
  );
});
test('last full administrator protection covers disabled admins, missing sign-in methods, demotion and disabling', async (t) => {
  const c = await fixture(t),
    s = c.store,
    old = s.get('user', 'admin');
  s.put('user', { id: 'disabled-admin', role: 'admin', disabled: true, passwordHash: 'fixture' });
  s.put('user', { id: 'no-login', role: 'admin' });
  s.put('user', { id: 'federated', role: 'admin', providerId: 'off' });
  for (const replacement of [null, { ...old, role: 'operator' }, { ...old, disabled: true }])
    assert.throws(
      () => protectLastAdministrator(s, old, replacement),
      /last enabled full administrator/,
    );
  s.put('user', { id: 'second-admin', role: 'admin', passwordHash: 'fixture' });
  assert.doesNotThrow(() => protectLastAdministrator(s, old, null));
  s.put('authPolicy', { id: 'console', mode: 'single', providerId: 'off' });
  s.put('authProvider', { id: 'off', enabled: true });
  assert.throws(
    () => protectLastAdministrator(s, s.get('user', 'federated'), null),
    /last enabled full administrator/,
  );
});
test('operator update endpoint prevents demoting the final reachable full administrator', async (t) => {
  const c = await fixture(t),
    s = c.store;
  const admin = s.put('user', {
    id: 'second-admin',
    name: 'Second',
    role: 'admin',
    tenantIds: ['*'],
    passwordHash: passwordHash('Fixture admin password 2026'),
  });
  await c.login(admin.id);
  s.put('user', { ...s.get('user', 'admin'), disabled: true });
  const r = await c.api('/users/' + admin.id, 'PUT', {
    username: admin.id,
    name: admin.name,
    role: 'operator',
    tenantIds: ['local'],
    disabled: false,
  });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /last enabled full administrator/);
  assert.equal(s.get('user', admin.id).role, 'admin');
});
test('saved report deletion removes current directory observations and schedule without Graph writes', async (t) => {
  const c = await fixture(t),
    tenant = c.store.put('tenant', { id: 'reports', name: 'Reports', directoryId: 'directory-a' }),
    r = c.deviceReporting;
  const kinds = [
    'deploymentTelemetry',
    'deploymentTelemetryHistory',
    'deploymentReportRun',
    'deploymentReportSchedule',
  ];
  for (const kind of kinds) {
    c.store.put(kind, {
      id: kind,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId: reportingAppId,
      enabled: true,
      status: 'completed',
    });
    c.store.put(kind, {
      id: kind + '-other',
      tenantId: 'other',
      directoryId: tenant.directoryId,
      appId: reportingAppId,
    });
    c.store.put(kind, {
      id: kind + '-old',
      tenantId: tenant.id,
      directoryId: 'old-directory',
      appId: reportingAppId,
    });
  }
  const p = r.deletionPreview(tenant, reportingAppId);
  const result = r.remove(
    tenant,
    reportingAppId,
    { revision: p.revision, expectedDirectoryId: tenant.directoryId, confirmAppId: reportingAppId },
    'admin',
  );
  assert.equal(result.records, 4);
  for (const kind of kinds) {
    assert.equal(c.store.get(kind, kind), null);
    assert.ok(c.store.get(kind, kind + '-other'));
    assert.ok(c.store.get(kind, kind + '-old'));
  }
});
test('saved report deletion protects active collectors and rollout evidence and rejects stale previews', async (t) => {
  const c = await fixture(t),
    tenant = c.store.put('tenant', { id: 'reports', directoryId: 'directory-a' }),
    r = c.deviceReporting,
    p = r.deletionPreview(tenant, reportingAppId);
  c.store.put('deploymentReportSchedule', {
    id: 'schedule',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: reportingAppId,
    enabled: true,
  });
  assert.throws(
    () =>
      r.remove(
        tenant,
        reportingAppId,
        {
          revision: p.revision,
          expectedDirectoryId: tenant.directoryId,
          confirmAppId: reportingAppId,
        },
        'admin',
      ),
    /changed/,
  );
  r.collecting.set(
    JSON.stringify([tenant.id, tenant.directoryId, reportingAppId]),
    Promise.resolve(),
  );
  assert.match(r.deletionPreview(tenant, reportingAppId).reasons.join(' '), /collection/);
  r.collecting.clear();
  c.store.put('rollout', {
    id: 'rollout',
    tenantId: tenant.id,
    appId: reportingAppId,
    status: 'paused',
  });
  assert.match(r.deletionPreview(tenant, reportingAppId).reasons.join(' '), /rollout/);
});
test('management deletion and activity routes enforce roles, CSRF and customer boundaries', async (t) => {
  const c = await fixture(t),
    r = c.store.all('recipe', 'local')[0];
  assert.equal((await c.api('/tenants/local/recipes/' + r.id, 'DELETE', {}, 'wrong')).status, 403);
  for (const [id, role] of [
    ['viewer', 'viewer'],
    ['operator', 'operator'],
  ])
    c.store.put('user', {
      id,
      name: id,
      role,
      tenantIds: ['local'],
      passwordHash: passwordHash('Fixture admin password 2026'),
    });
  await c.login('viewer');
  for (const path of [
    '/users/operator',
    '/tenants/local/recipes/' + r.id,
    '/tenants/local/deployments/' + reportingAppId + '/reporting',
  ])
    assert.equal((await c.api(path, 'DELETE', {})).status, 403);
  await c.login('operator');
  assert.equal((await c.api('/users/viewer', 'DELETE', {})).status, 403);
  assert.equal((await c.api('/tenants/other/jobs/activity')).status, 404);
  assert.equal((await c.api('/tenants/local/jobs/activity')).status, 200);
});
test('jobs dock prioritizes active and failed work and excludes recovered failures from attention', () => {
  const context = createContext({
    setInterval() {},
    window: { addEventListener() {} },
    localStorage: {},
    document: {},
  });
  runInContext(
    readFileSync(new URL('../public/removal-confirmation.js', import.meta.url), 'utf8') +
      '\n' +
      consoleBadgeSource +
      '\n' +
      readFileSync(new URL('../public/management-ui.js', import.meta.url), 'utf8'),
    context,
  );
  const rows = runInContext(
    "activitySelection([{id:'recovered',status:'recovered',createdAt:'4'},{id:'success',status:'succeeded',createdAt:'3'},{id:'failure',status:'failed',needsAttention:true,createdAt:'2'},{id:'active',status:'running',createdAt:'1'}])",
    context,
  );
  assert.deepEqual(
    Array.from(rows, (r) => r.id),
    ['active', 'failure', 'recovered', 'success'],
  );
});
test('Intune deletion preview identifies the missing enrollment permission and keeps unknown references blocked', async (t) => {
  const c = await fixture(t),
    tenant = c.store.get('tenant', 'local');
  c.retentionRecovery.graph = {
    request: async () => ({ id: reportingAppId }),
    list: async (_t, path) => {
      if (path.includes('deviceEnrollmentConfigurations'))
        throw Object.assign(Error('Forbidden'), { status: 403 });
      return [];
    },
  };
  const result = await c.retentionRecovery.liveReferences(tenant, reportingAppId);
  assert.match(result.reasons.join(' '), /DeviceManagementServiceConfig.Read.All/);
  assert.match(result.reasons.join(' '), /administrator consent/);
});
test('Graph permission failures invalidate the cached token for a fresh consent check on retry', async (t) => {
  const graph = new Graph('.', Buffer.alloc(32));
  graph.tokens.set('tenant', { token: 'old-token', expires: Date.now() + 3600000, revision: '1' });
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(JSON.stringify({ error: { code: 'Forbidden', message: 'Missing role' } }), {
        status: 403,
      }),
  );
  await assert.rejects(
    () =>
      graph.request(
        { id: 'tenant', directoryId: 'directory', updatedAt: '1' },
        '/deviceManagement/deviceEnrollmentConfigurations',
      ),
    (e) => e.status === 403,
  );
  assert.equal(graph.tokens.has('tenant'), false);
});
test('removal blockers use operator wording and identify the work that must be finished or cancelled', async (t) => {
  const c = await fixture(t),
    tenant = c.store.get('tenant', 'local'),
    r = c.store.all('recipe', 'local')[0];
  const work = {
    deploymentFlow: 'attention',
    job: 'running',
    rollout: 'paused',
    versionTransition: 'failed',
    campaignTarget: 'failed',
    mspBulkTarget: 'running',
    automationJob: 'queued',
    desiredPlan: 'queued',
    intuneConfigurationOperation: 'failed',
  };
  for (const [kind, status] of Object.entries(work))
    c.store.put(kind, {
      id: kind + '-1',
      tenantId: 'local',
      recipeId: r.id,
      status,
      payload: { recipeId: r.id },
    });
  const preview = profileRemovalPreview(c.store, tenant, r.id),
    text = preview.reasons.join(' ');
  assert.deepEqual(preview.blockers.map((b) => b.kind).sort(), Object.keys(work).sort());
  assert.ok(preview.blockers.every((b) => b.id === b.kind + '-1' && b.status === work[b.kind]));
  for (const kind of Object.keys(work).filter((k) => /[A-Z]/.test(k)))
    assert.ok(!text.includes(kind), 'internal name shown: ' + kind);
  assert.match(text, /guided deployment of this application is still running or needs attention/);
  assert.match(text, /Update rings/);
  assert.match(text, /Intune configuration/);
});
test('removal dialog opens the blocking guided deployment, job or management page directly', async () => {
  let html = '',
    opened = null;
  const elements = {},
    click = [];
  const preview = {
    name: 'Mozilla Thunderbird',
    reasons: ['A guided deployment of this application is still running or needs attention.'],
    builds: 0,
    publications: 0,
    revision: 'r',
    blockers: [
      { kind: 'deploymentFlow', id: 'flow-1', status: 'attention' },
      { kind: 'job', id: 'job-1', status: 'running' },
      { kind: 'rollout', id: 'a', status: 'paused' },
      { kind: 'rollout', id: 'b', status: 'active' },
      { kind: 'automationJob', id: 'c', status: 'queued' },
    ],
  };
  const button = (attribute, value) => ({ dataset: { [attribute]: value } });
  const context = createContext({
    setInterval() {},
    window: { addEventListener() {} },
    localStorage: {},
    location: { hash: '' },
    tenantId: 'local',
    state: { tenant: { directoryId: 'd' } },
    esc: (v) => String(v),
    api: async () => preview,
    refresh: async () => {},
    modal: (value) => {
      html = value;
    },
    closeModal: () => {
      opened = opened || 'closed';
    },
    showDeploymentProgress: (id) => {
      opened = 'flow:' + id;
    },
    showJobDetails: (id) => {
      opened = 'job:' + id;
    },
    $: (selector) =>
      elements[selector] ||
      (elements[selector] = {
        isConnected: true,
        open: true,
        focus() {},
        querySelector: () => ({ disabled: false }),
      }),
    document: {
      querySelectorAll: (selector) => {
        const attribute = {
            '[data-removal-flow]': 'removalFlow',
            '[data-removal-job]': 'removalJob',
            '[data-removal-page]': 'removalPage',
          }[selector],
          name = selector.slice(1, -1);
        return [...html.matchAll(new RegExp(name + '="([^"]+)"', 'g'))].map((m) => {
          const b = button(attribute, m[1]);
          click.push(b);
          return b;
        });
      },
    },
  });
  runInContext(
    readFileSync(new URL('../public/removal-confirmation.js', import.meta.url), 'utf8') +
      '\n' +
      consoleBadgeSource +
      '\n' +
      readFileSync(new URL('../public/management-ui.js', import.meta.url), 'utf8'),
    context,
  );
  await runInContext("managementRemovalForm('application','recipe')", context);
  assert.match(html, /data-removal-flow="flow-1">Open guided deployment/);
  assert.match(html, /data-removal-job="job-1">Open job/);
  assert.equal(html.match(/data-removal-page="rings"/g).length, 1);
  assert.doesNotMatch(html, /automationJob|deploymentFlow/);
  assert.match(html, /<button type="submit" class="danger" disabled>Remove application/);
  click.find((b) => b.dataset.removalFlow).onclick();
  assert.equal(opened, 'flow:flow-1');
  opened = null;
  await click.find((b) => b.dataset.removalJob).onclick();
  assert.equal(opened, 'job:job-1');
  opened = null;
  click.find((b) => b.dataset.removalPage).onclick();
  assert.equal(context.location.hash, 'rings');
  assert.equal(opened, 'closed');
});
