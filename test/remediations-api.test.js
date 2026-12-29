import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { connectionFingerprint } from '../server/connection-identity.js';
import { remediationPermission } from '../server/remediations.js';
import { saveUpdateHealthSettings } from '../server/update-health-settings.js';
import { FakeRemediationsGraph } from './fake-remediations-graph.js';
import { fixture } from './remediations-fixture.js';
import { tempDir } from './temp.js';

test('scoped routes enforce roles, access and fixed source; reconcile requests are audited', async (t) => {
  const graph = new FakeRemediationsGraph();
  const password = 'Remediations test password 2026';
  const now = () => Date.parse('2026-10-01T12:00:00Z');
  t.mock.method(Date, 'now', now);
  const c = createApplication({
    now,
    dataDir: tempDir('remediations-api-'),
    password,
    graph,
    permissionOptions: { now },
    remediationOptions: { now },
    updateHealthOptions: { now },
    deviceReportingOptions: { now },
    statusAutomationOptions: { now },
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    c.remediations.stop();
    await new Promise((r) => server.close(r));
    c.store.close();
  });
  const tenant = c.store.put('tenant', {
    id: 'customer',
    name: 'Example customer',
    directoryId: '11111111-1111-4111-8111-111111111111',
    connectionStatus: 'connected',
  });
  c.store.put('tenant', { ...tenant, id: 'other' });
  c.store.put('permissionCheck', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    connectionFingerprint: connectionFingerprint(tenant),
    roles: [remediationPermission],
    checkedAt: new Date(now()).toISOString(),
  });
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (username) => {
    const r = await api('/login', 'POST', { username, password });
    assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  await login('admin');
  for (const role of ['viewer', 'operator'])
    assert.equal(
      (
        await api('/users', 'POST', {
          username: role,
          name: role,
          role,
          password,
          tenantIds: [tenant.id],
        })
      ).status,
      200,
    );
  for (const role of ['viewer', 'operator', 'admin']) {
    await login(role);
    assert.equal((await api('/tenants/customer/remediations/status')).status, 200);
    const scripts = await api('/tenants/customer/remediations/scripts');
    assert.equal(scripts.status, role === 'viewer' ? 403 : 200);
    if (scripts.status === 200) {
      assert.equal(scripts.data.scripts.length, 2);
      assert.deepEqual(scripts.data, { scripts: c.remediations.scripts() });
    }
    if (role !== 'admin') {
      assert.equal((await api('/tenants/customer/remediations/reconcile', 'POST', {})).status, 403);
      assert.equal(
        (await api('/tenants/customer/remediations/remove', 'POST', { customerName: tenant.name }))
          .status,
        403,
      );
      assert.equal((await api('/tenants/other/remediations/status')).status, 404);
    }
  }
  const result = await api('/tenants/customer/remediations/reconcile', 'POST', {
    detectionScriptContent: 'evil request body',
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.state, 'active');
  assert.equal(
    graph.writes[0].body.detectionScriptContent,
    c.remediations.package.scripts[0].content,
  );
  assert.deepEqual(
    (await api('/tenants/customer/update-health')).data.remediation,
    c.remediations.status(tenant),
  );
  saveUpdateHealthSettings(
    c.store,
    tenant,
    {
      revision: 0,
      expectedDirectoryId: tenant.directoryId,
      remediation: {
        mode: 'report',
        scope: 'all',
        groupIds: [],
        schedule: { kind: 'daily', interval: 1 },
      },
    },
    'admin',
  );
  const report = await api('/tenants/customer/remediations/reconcile', 'POST', {});
  assert.equal(report.data.state, 'active');
  const published = graph.scripts.get(tenant.id + ':' + report.data.script.id);
  const scriptView = (await api('/tenants/customer/remediations/scripts')).data.scripts;
  assert.equal(
    scriptView[1].text,
    Buffer.from(published.remediationScriptContent, 'base64').toString('utf8'),
  );
  assert.match(scriptView[1].text, /report-only/);
  assert.equal(
    (await api('/tenants/other/remediations/scripts')).data.scripts[1].text,
    c.remediations.package.scripts[1].text,
  );
  c.store.put('remediationState', {
    ...c.store.get('remediationState', tenant.id),
    state: 'error',
    detail:
      'Graph rejected <unexpected target> Bearer secret-bearer access_token="secret token with spaces" client_secret:secret-client refresh_token=secret-refresh',
  });
  const failed = (await api('/tenants/customer/remediations/status')).data;
  assert.match(failed.detail, /Graph rejected <unexpected target>/);
  assert.match(failed.detail, /\[redacted\]/);
  assert.doesNotMatch(
    failed.detail,
    /secret-bearer|token with spaces|secret-client|secret-refresh/,
  );
  assert.doesNotMatch(
    JSON.stringify((await api('/tenants/customer/update-health')).data.remediation),
    /secret/,
  );
  assert.ok(c.store.events(tenant.id).some((e) => e.action === 'remediation.reconcile.requested'));
  assert.equal(
    (await api('/tenants/customer/remediations/remove', 'POST', { customerName: tenant.name }))
      .status,
    409,
  );
  saveUpdateHealthSettings(
    c.store,
    tenant,
    {
      revision: 1,
      expectedDirectoryId: tenant.directoryId,
      remediation: {
        mode: 'off',
        scope: 'all',
        groupIds: [],
        schedule: { kind: 'daily', interval: 1 },
      },
    },
    'admin',
  );
  assert.deepEqual((await api('/tenants/customer/remediations/scripts')).data.scripts, scriptView);
  assert.equal(
    (await api('/tenants/customer/remediations/remove', 'POST', { customerName: 'wrong' })).status,
    400,
  );
  const removed = await api('/tenants/customer/remediations/remove', 'POST', {
    customerName: tenant.name,
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.state, 'inactive');
  assert.equal(graph.scripts.size, 0);
  assert.ok(c.store.events(tenant.id).some((e) => e.action === 'remediation.removed'));
});
test('removal unassigns then deletes only the recorded platform package and clears console evidence', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  const owned = f.service.status(f.tenant).script.id;
  const unrelated = f.graph.add(f.tenant, { displayName: 'Other script' });
  f.store.put('remediationEvidence', {
    id: 'customer:device',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
  });
  f.settings('off');
  const result = await f.service.remove(f.tenant, f.tenant.name, { actor: 'admin' });
  assert.equal(result.script, null);
  assert.equal(result.state, 'inactive');
  assert.equal(f.store.all('remediationEvidence').length, 0);
  assert.equal(f.graph.scripts.has(f.tenant.id + ':' + unrelated.id), true);
  assert.deepEqual(
    f.graph.writes.slice(-2).map((w) => w.method),
    ['POST', 'DELETE'],
  );
  assert.ok(f.graph.writes.at(-1).path.endsWith('/' + owned));
});
test('removal refuses missing consent, adopted packages, changed identity and a concurrent policy change', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  f.settings('off');
  f.grant([]);
  await f.service.remove(f.tenant, f.tenant.name);
  assert.equal(f.graph.writes.length, 2);
  f.grant();
  const row = f.store.get('remediationState', f.tenant.id);
  f.store.put('remediationState', { ...row, platformCreated: false });
  await assert.rejects(f.service.remove(f.tenant, f.tenant.name), /created by this platform/);
  f.store.put('remediationState', { ...row, platformCreated: true });
  const script = f.graph.scripts.get(f.tenant.id + ':' + row.scriptId);
  script.publisher = 'Someone else';
  await assert.rejects(f.service.remove(f.tenant, f.tenant.name), /identity no longer matches/);
  script.publisher = 'FLYTIMP';
  f.graph.hook = async ({ method }) => {
    if (method === 'DELETE') f.settings('repair');
  };
  await assert.rejects(f.service.remove(f.tenant, f.tenant.name), /settings changed/);
  assert.equal(f.graph.scripts.has(f.tenant.id + ':' + row.scriptId), true);
});
test('removal checks identity again immediately before deletion and refuses global scripts', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  f.settings('off');
  const id = f.service.status(f.tenant).script.id;
  f.graph.hook = async ({ method }) => {
    if (method === 'DELETE') f.graph.scripts.get('customer:' + id).isGlobalScript = true;
  };
  await assert.rejects(f.service.remove(f.tenant, f.tenant.name), /identity no longer matches/);
  assert.equal(f.graph.writes.filter((w) => w.method === 'DELETE').length, 0);
});
test('an uncertain assignment follows superseding Off settings under the same lease', async (t) => {
  const f = fixture(t);
  const request = f.graph.request.bind(f.graph);
  let changed = false;
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (!changed && args[2] === 'POST' && args[1].endsWith('/assign')) {
      changed = true;
      f.settings('off');
      await args[4].beforeWrite();
    }
    return result;
  };
  const status = await f.service.reconcile(f.tenant);
  assert.equal(status.state, 'inactive');
  assert.equal(f.graph.assignments.values().next().value.length, 0);
  await f.service.reconcile(f.tenant);
  assert.equal(f.service.status(f.tenant).state, 'inactive');
  assert.equal(f.graph.assignments.values().next().value.length, 0);
});
test('script discovery reads all pages and a create retry guard finds the accepted first POST', async (t) => {
  const f = fixture(t),
    request = f.graph.request.bind(f.graph);
  let retried = false;
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (!retried && args[2] === 'POST' && args[1].endsWith('deviceHealthScripts')) {
      retried = true;
      await args[4].beforeWrite();
    }
    return result;
  };
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  assert.equal(f.graph.scripts.size, 1);
  f.graph.request = async (...args) => {
    if ((args[2] || 'GET') === 'GET' && args[1].endsWith('deviceHealthScripts'))
      return { value: [], '@odata.nextLink': args[1] + '?page=2' };
    if (args[1].endsWith('?page=2')) return { value: [...f.graph.scripts.values()] };
    return request(...args);
  };
  const count = f.graph.writes.length;
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  assert.equal(f.graph.writes.length, count);
});
test('explicit removal handles a lost delete response without deleting another package', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  f.settings('off');
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (args[2] === 'DELETE') throw Error('Response lost after delete');
    return result;
  };
  assert.equal((await f.service.remove(f.tenant, f.tenant.name)).state, 'inactive');
  assert.equal(f.service.status(f.tenant).script, null);
  assert.equal(f.graph.writes.filter((w) => w.method === 'DELETE').length, 1);
});
test('a failed explicit delete surfaces the error state and persisted backoff without automatic deletion', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  f.settings('off');
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    if (args[2] === 'DELETE') throw Object.assign(Error('Graph unavailable'), { status: 503 });
    return request(...args);
  };
  const result = await f.service.remove(f.tenant, f.tenant.name);
  assert.equal(result.state, 'error');
  assert.equal(Date.parse(result.backoffUntil) - f.now(), 300000);
  assert.equal(f.graph.scripts.size, 1);
  f.advance(300000);
  await f.service.tick();
  assert.equal(f.graph.scripts.size, 1);
});
test('the standalone package helper cannot publish while effective mode is off', async (t) => {
  const f = fixture(t, 'off');
  assert.equal(await f.service.ensureScript(f.tenant), null);
  assert.equal(f.graph.writes.length, 0);
});
