import { connectionFingerprint } from '../server/connection-identity.js';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import {
  Remediations,
  remediationPermission,
  registerRemediations,
} from '../server/remediations.js';
import { PermissionCheck } from '../server/permissions.js';
import { saveUpdateHealthSettings } from '../server/update-health-settings.js';
import { remediationSettingsSchema } from '../server/update-health-settings.js';
import { FakeRemediationsGraph } from './fake-remediations-graph.js';
import { Attention } from '../server/attention.js';
import { adminOnly, canAccess } from '../server/msp.js';
import { registerUpdateHealth } from '../server/update-health.js';
import {
  parseRemediationOutput,
  remediationObservation,
  remediationEffectiveness,
} from '../server/remediation-evidence.js';

const groupId = '00000000-0000-4000-8000-000000000001';
function fixture(t) {
  let time = Date.parse('2026-10-01T12:00:00Z');
  const now = () => time;
  t.mock.method(Date, 'now', now);
  const store = new Store(':memory:', { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    name: 'Synthetic fixture',
    directoryId: '11111111-1111-4111-8111-111111111111',
    clientId: '22222222-2222-4222-8222-222222222222',
    connectionStatus: 'connected',
  });
  const graph = new FakeRemediationsGraph();
  graph.accessToken = async () => {
    throw Error('Synthetic token acquisition disabled');
  };
  const permissions = new PermissionCheck(store, graph, { now });
  const grant = (roles = [remediationPermission]) =>
    store.put('permissionCheck', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      connectionFingerprint: connectionFingerprint(store.get('tenant', tenant.id)),
      checkedAt: new Date(time).toISOString(),
      roles,
    });
  grant();
  const settings = (mode, scope = 'all') =>
    saveUpdateHealthSettings(
      store,
      tenant,
      {
        revision: store.get('updateHealthPolicy', tenant.id)?.revision || 0,
        expectedDirectoryId: tenant.directoryId,
        remediation: {
          mode,
          scope,
          groupIds: scope === 'groups' ? [groupId] : [],
          schedule: { kind: 'daily', interval: 1 },
        },
      },
      'fixture-admin',
    );
  settings('repair');
  const service = new Remediations(store, graph, { permissions, now });
  return {
    store,
    tenant,
    graph,
    permissions,
    service,
    now,
    grant,
    settings,
    advance: (ms) => (time += ms),
  };
}

test('R1-06: an uncertain create without its identifier never owns or deletes an external package', async (t) => {
  const f = fixture(t);
  const request = f.graph.request.bind(f.graph);
  let externalId, durableIntent;
  f.graph.request = async (tenant, path, method = 'GET', body, options = {}) => {
    if (method === 'POST' && path.endsWith('deviceHealthScripts')) {
      await options.beforeWrite();
      durableIntent = f.store.get('remediationState', tenant.id)?.creationIntent;
      // The platform POST is rejected/lost before acceptance; another publisher creates the match.
      externalId = f.graph.add(tenant, {
        ...body,
        description: 'Administrator package',
        id: '44444444-4444-4444-8444-444444444444',
      }).id;
      throw Object.assign(Error('Synthetic create failure'), { status: 503 });
    }
    return request(tenant, path, method, body, options);
  };
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  assert.equal(f.store.get('remediationState', f.tenant.id).platformCreated, false);
  assert.ok(durableIntent.id);
  assert.equal(durableIntent.directoryId, f.tenant.directoryId);
  f.settings('off');
  await assert.rejects(
    f.service.remove(f.tenant, f.tenant.name),
    /Only a package created by this platform/,
  );
  assert.equal(f.graph.scripts.has(f.tenant.id + ':' + externalId), true);
});

test('R1-07: restart recovers creation ownership from the persisted identifier', async (t) => {
  const f = fixture(t);
  const request = f.graph.request.bind(f.graph);
  let stopped = false;
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (!stopped && args[2] === 'POST' && args[1].endsWith('deviceHealthScripts')) {
      stopped = true;
      f.service.stop();
    }
    return result;
  };
  await f.service.reconcile(f.tenant);
  assert.equal(f.graph.scripts.size, 1);
  assert.ok(f.store.get('remediationState', f.tenant.id).creationIntent);
  assert.equal(f.store.get('remediationState', f.tenant.id).scriptId, undefined);
  const restarted = new Remediations(f.store, f.graph, { permissions: f.permissions, now: f.now });
  assert.equal((await restarted.reconcile(f.tenant)).state, 'active');
  assert.equal(f.store.get('remediationState', f.tenant.id).platformCreated, true);
  f.settings('off');
  await restarted.remove(f.tenant, f.tenant.name);
  assert.equal(f.graph.scripts.size, 0);
});

test('R1-06: an uncertain accepted POST retains ownership only with the intent identifier', async (t) => {
  const f = fixture(t);
  f.graph.lostCreate = true;
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'active');
  const row = f.store.get('remediationState', f.tenant.id);
  assert.equal(row.platformCreated, true);
  assert.equal(row.creationResponse, null);
  assert.ok(
    f.graph.scripts
      .get(f.tenant.id + ':' + result.script.id)
      .description.includes(row.creationIntent.id),
  );
  f.settings('off');
  await f.service.remove(f.tenant, f.tenant.name);
  assert.equal(f.graph.scripts.size, 0);
});

test('R1-06: legacy ownership flags do not invent creation proof', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  const row = f.store.get('remediationState', f.tenant.id);
  delete row.creationIntent;
  delete row.creationResponse;
  f.store.put('remediationState', row);
  f.settings('off');
  await assert.rejects(
    f.service.remove(f.tenant, f.tenant.name),
    /Only a package created by this platform/,
  );
  assert.equal(f.graph.scripts.has(f.tenant.id + ':' + initial.script.id), true);
});

test('R1-06: durable successful creation response survives metadata edits', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  f.graph.scripts.get(f.tenant.id + ':' + initial.script.id).description = 'Edited description';
  f.settings('off');
  await f.service.remove(f.tenant, f.tenant.name);
  assert.equal(f.graph.scripts.size, 0);
});

test('R1-07: recording the successful create response atomically retains removal ownership', async (t) => {
  const f = fixture(t);
  const put = f.store.put.bind(f.store);
  f.store.put = (kind, fields) => {
    const result = put(kind, fields);
    if (kind === 'remediationState' && fields.creationResponse) f.service.stop();
    return result;
  };
  await f.service.reconcile(f.tenant);
  f.store.put = put;
  assert.equal(f.store.get('remediationState', f.tenant.id).platformCreated, true);
  f.settings('off');
  const restarted = new Remediations(f.store, f.graph, { permissions: f.permissions, now: f.now });
  await restarted.remove(f.tenant, f.tenant.name);
  assert.equal(f.graph.scripts.size, 0);
});

test('R1-06: a creation intent from a different directory cannot establish ownership', async (t) => {
  const f = fixture(t);
  f.graph.lostCreate = true;
  await f.service.reconcile(f.tenant);
  const row = f.store.get('remediationState', f.tenant.id);
  row.creationIntent.directoryId = groupId;
  f.store.put('remediationState', row);
  f.settings('off');
  await assert.rejects(
    f.service.remove(f.tenant, f.tenant.name),
    /Only a package created by this platform/,
  );
  assert.equal(f.graph.scripts.size, 1);
});
test('R1-07: explicit Off removal recovers an accepted create after restart without re-enabling repair', async (t) => {
  const f = fixture(t);
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (args[2] === 'POST' && args[1].endsWith('deviceHealthScripts')) f.service.stop();
    return result;
  };
  await f.service.reconcile(f.tenant);
  f.settings('off');
  const restarted = new Remediations(f.store, f.graph, { permissions: f.permissions, now: f.now });
  await restarted.remove(f.tenant, f.tenant.name);
  assert.equal(f.graph.scripts.size, 0);
  assert.equal(
    f.graph.writes.some((w) => w.path.endsWith('/assign')),
    false,
  );
});

for (const proof of ['missing-identifier', 'malformed-identifier', 'incomplete-response'])
  test('R1-06: ' + proof + ' cannot manufacture ownership of an adopted package', async (t) => {
    const f = fixture(t);
    const script = f.graph.add(f.tenant);
    f.store.put('remediationState', {
      id: f.tenant.id,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      scriptId: script.id,
      platformCreated: true,
      creationIntent: {
        directoryId: f.tenant.directoryId,
        ...(proof === 'malformed-identifier' ? { id: 'invalid' } : {}),
      },
      ...(proof === 'incomplete-response'
        ? { creationResponse: { directoryId: f.tenant.directoryId, scriptId: script.id } }
        : {}),
    });
    f.settings('off');
    await assert.rejects(
      f.service.remove(f.tenant, f.tenant.name),
      /Only a package created by this platform/,
    );
    assert.equal(f.graph.scripts.size, 1);
  });

test('R1-06: a legacy record with a durable successful response can still remove its exact package', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  const row = f.store.get('remediationState', f.tenant.id);
  delete row.creationIntent;
  f.store.put('remediationState', row);
  f.settings('off');
  await f.service.remove(f.tenant, f.tenant.name);
  assert.equal(f.graph.scripts.size, 0);
});

test('R1-01: a renamed recorded package blocks replacement and Off unassigns its recorded id', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  const oldKey = f.tenant.id + ':' + initial.script.id;
  f.graph.scripts.get(oldKey).displayName = 'Renamed fixture health package';
  f.settings('repair', 'groups');
  const narrowed = await f.service.reconcile(f.tenant);
  assert.equal(narrowed.state, 'blocked');
  assert.equal(narrowed.script.id, initial.script.id);
  assert.equal(narrowed.blockedReason, 'package-identity-changed');
  assert.equal(f.graph.scripts.size, 1);
  assert.equal(narrowed.assignments.count, 1);
  assert.equal(
    f.graph.assignments.get(oldKey)[0].target['@odata.type'],
    '#microsoft.graph.allDevicesAssignmentTarget',
  );
  f.settings('off');
  const off = await f.service.reconcile(f.tenant);
  assert.equal(off.state, 'inactive');
  assert.deepEqual(f.graph.assignments.get(oldKey), []);
  assert.equal(off.script.id, initial.script.id);
});

test('R1-01: Off also clears a renamed legacy recorded package without inventing removal rights', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  const key = f.tenant.id + ':' + initial.script.id;
  const row = f.store.get('remediationState', f.tenant.id);
  delete row.creationIntent;
  delete row.creationResponse;
  f.store.put('remediationState', row);
  f.graph.scripts.get(key).displayName = 'Renamed legacy package';
  f.settings('repair', 'groups');
  assert.equal((await f.service.reconcile(f.tenant)).blockedReason, 'package-identity-changed');
  f.settings('off');
  const off = await f.service.reconcile(f.tenant);
  assert.equal(off.state, 'inactive');
  assert.equal(off.script.id, initial.script.id);
  assert.deepEqual(f.graph.assignments.get(key), []);
  assert.equal(f.graph.scripts.size, 1);
  await assert.rejects(f.service.remove(f.tenant, f.tenant.name), /created by this platform/);
});

test('R1-01: a failed recorded-id read retains its identity and assignments', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  const before = f.graph.writes.length;
  f.graph.failure = Object.assign(Error('Read unavailable'), { status: 503 });
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'error');
  assert.equal(result.script.id, initial.script.id);
  assert.equal(result.assignments.count, 1);
  assert.equal(f.graph.writes.length, before);
});

test('R1-01: replacement is created only after the recorded object returns 404', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  f.graph.scripts.delete(f.tenant.id + ':' + initial.script.id);
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'active');
  assert.notEqual(result.script.id, initial.script.id);
  assert.equal(f.graph.scripts.size, 1);
});

test('R1-01: changed global identity blocks replacement and retains exposure facts', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  f.graph.scripts.get(f.tenant.id + ':' + initial.script.id).isGlobalScript = true;
  f.settings('repair', 'groups');
  assert.equal((await f.service.reconcile(f.tenant)).blockedReason, 'package-identity-changed');
  f.settings('off');
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'blocked');
  assert.equal(result.script.id, initial.script.id);
  assert.equal(result.assignments.count, 1);
  assert.equal(f.graph.scripts.size, 1);
});

test('R1-02: connection replacement invalidates cached permission and the in-flight assignment', async (t) => {
  const f = fixture(t);
  f.graph.hook = async ({ method, path }) => {
    if (method === 'POST' && path.endsWith('/assign'))
      f.store.put('tenant', {
        ...f.tenant,
        connectionStatus: 'untested',
        clientId: '33333333-3333-4333-8333-333333333333',
      });
  };
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'needs-permission');
  assert.equal(f.graph.writes.length, 1);
  assert.equal(f.service.granted(f.store.get('tenant', f.tenant.id)), false);
});

for (const [field, value] of [
  ['clientId', groupId],
  ['authType', 'certificate'],
  ['certificateThumbprint', 'new-certificate'],
  ['secretEncrypted', 'new-encrypted-credential'],
])
  test(
    'R1-02: ' + field + ' replacement revokes permissions even in the same directory',
    async (t) => {
      const f = fixture(t);
      f.store.put('tenant', { ...f.tenant, [field]: value });
      assert.equal(f.permissions.latest(f.tenant.id), null);
      assert.equal(f.service.granted(f.store.get('tenant', f.tenant.id)), false);
      assert.equal(f.permissions.view(f.tenant.id).checkedAt, null);
    },
  );

for (const operation of ['create', 'patch', 'assign', 'delete'])
  test('R1-02: connection status is rechecked immediately before ' + operation, async (t) => {
    const f = fixture(t);
    let id;
    if (operation !== 'create') {
      const initial = await f.service.reconcile(f.tenant);
      id = initial.script.id;
    }
    if (operation === 'patch') f.graph.scripts.get(f.tenant.id + ':' + id).runAs32Bit = true;
    if (operation === 'assign') f.settings('report');
    if (operation === 'delete') f.settings('off');
    const before = f.graph.writes.length;
    f.graph.hook = async ({ method }) => {
      if (method !== 'GET') f.store.put('tenant', { ...f.tenant, connectionStatus: 'untested' });
    };
    if (operation === 'delete')
      await assert.rejects(f.service.remove(f.tenant, f.tenant.name), /not connected/);
    else await f.service.reconcile(f.tenant);
    assert.equal(f.graph.writes.length, before);
    assert.equal(f.service.granted(f.tenant), false);
  });

test('R1-02: editing a connection through the real save route invalidates permission and tokens', (t) => {
  const f = fixture(t);
  const c = createApplication({
    now: f.now,
    dataDir: tempDir('remediations-connection-route-'),
    password: 'Synthetic fixture password',
    graph: f.graph,
    permissionOptions: { now: f.now },
    remediationOptions: { now: f.now },
    updateHealthOptions: { now: f.now },
  });
  t.after(() => {
    c.remediations.stop();
    c.store.close();
  });
  c.store.put('tenant', f.tenant);
  c.store.put('permissionCheck', f.store.get('permissionCheck', f.tenant.id));
  f.graph.tokens.set(f.tenant.id, { synthetic: true });
  const route = c.app.router.stack.find(
    (layer) => layer.route?.path === '/api/tenants/:tenantId' && layer.route.methods.put,
  ).route;
  const req = {
    user: { id: 'fixture-admin', role: 'admin' },
    params: { tenantId: f.tenant.id },
    body: {
      name: f.tenant.name,
      directoryId: f.tenant.directoryId,
      clientId: groupId,
      authType: 'secret',
      clientSecret: 'synthetic-replacement-secret',
    },
  };
  const res = { json: (value) => value, status: () => res };
  route.stack[0].handle(req, res, () => route.stack[1].handle(req, res));
  assert.equal(c.store.get('permissionCheck', f.tenant.id), null);
  assert.equal(f.graph.tokens.has(f.tenant.id), false);
  assert.equal(c.store.get('tenant', f.tenant.id).connectionStatus, 'untested');
});

test('R1-02: legacy unbound permission records are refreshed before authorizing writes', async (t) => {
  const f = fixture(t);
  const row = f.store.get('permissionCheck', f.tenant.id);
  delete row.connectionFingerprint;
  f.store.put('permissionCheck', row);
  assert.equal(f.permissions.latest(f.tenant.id), null);
  let checks = 0;
  f.graph.accessToken = async () => {
    checks++;
    return (
      'e30.' +
      Buffer.from(
        JSON.stringify({ roles: [remediationPermission], tid: f.tenant.directoryId }),
      ).toString('base64url') +
      '.fixture'
    );
  };
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  assert.equal(checks, 1);
  assert.equal(
    f.permissions.latest(f.tenant.id).connectionFingerprint,
    connectionFingerprint(f.tenant),
  );
});

test('R1-04: failed target polling persists its attempt and enters error backoff', async (t) => {
  const f = fixture(t);
  f.settings('repair', 'targeted');
  f.store.put('publication', {
    id: 'pub',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: 'app',
  });
  f.graph.appAssignments.set('app', [
    {
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId },
    },
  ]);
  await f.service.tick();
  f.advance(1800000);
  f.graph.failure = Object.assign(Error('Synthetic throttled response'), { status: 429 });
  const before = f.graph.reads.length;
  await f.service.tick();
  await f.service.tick();
  await f.service.tick();
  const row = f.store.get('remediationState', f.tenant.id);
  assert.equal(f.graph.reads.length - before, 1);
  assert.equal(row.state, 'error');
  assert.equal(Date.parse(row.backoffUntil) - f.now(), 300000);
  assert.equal(Date.parse(row.lastTargetCheckAttemptAt), f.now());
  assert.equal(
    f.store.events(f.tenant.id).filter((e) => e.action === 'remediation.tick.failed').length,
    1,
  );
  const restarted = new Remediations(f.store, f.graph, { permissions: f.permissions, now: f.now });
  await restarted.tick();
  assert.equal(f.graph.reads.length - before, 1);
});

test('R1-04: a target polling failure does not prevent servicing the next customer', async (t) => {
  const f = fixture(t);
  f.settings('repair', 'targeted');
  f.store.put('publication', { id: 'pub', tenantId: f.tenant.id, appId: 'app' });
  await f.service.tick();
  f.advance(1800000);
  const second = f.store.put('tenant', { ...f.tenant, id: 'second-customer' });
  f.store.put('permissionCheck', {
    ...f.store.get('permissionCheck', f.tenant.id),
    id: second.id,
    tenantId: second.id,
  });
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (tenant, path, ...args) => {
    if (tenant.id === f.tenant.id && path.includes('/mobileApps/')) {
      assert.equal(
        Date.parse(f.store.get('remediationState', tenant.id).lastTargetCheckAttemptAt),
        f.now(),
      );
      throw Object.assign(Error('Throttled target polling'), { status: 429 });
    }
    return request(tenant, path, ...args);
  };
  await f.service.tick();
  assert.equal(f.service.status(f.tenant).state, 'error');
  assert.equal(f.service.status(second).state, 'active');
});

test('R1-05: post-PATCH drift fails read-back verification and prevents assignments', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  const key = f.tenant.id + ':' + initial.script.id;
  const edited = Buffer.from('# Synthetic administrator edit').toString('base64');
  f.graph.scripts.get(key).remediationScriptContent = edited;
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (tenant, path, method = 'GET', body, options = {}) => {
    if (method === 'PATCH') {
      // The normal PATCH succeeds. A portal administrator changes the body again
      // before the console verifies its final package/assignment state.
      const result = await request(tenant, path, method, body, options);
      assert.equal(
        f.graph.scripts.get(key).remediationScriptContent,
        body.remediationScriptContent,
      );
      f.graph.scripts.get(key).remediationScriptContent = edited;
      return result;
    }
    return request(tenant, path, method, body, options);
  };
  const before = f.graph.reads.length;
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'error');
  assert.equal(result.contentVerified, false);
  assert.equal(f.graph.scripts.get(key).remediationScriptContent, edited);
  assert.equal(
    f.graph.reads.slice(before).some((p) => p.endsWith('/' + initial.script.id)),
    true,
  );
});

for (const field of ['runAsAccount', 'runAs32Bit', 'enforceSignatureCheck', 'roleScopeTagIds'])
  test('R1-05: post-PATCH ' + field + ' drift prevents verification', async (t) => {
    const f = fixture(t);
    const initial = await f.service.reconcile(f.tenant);
    const key = f.tenant.id + ':' + initial.script.id;
    f.graph.scripts.get(key).detectionScriptContent = '';
    const request = f.graph.request.bind(f.graph);
    f.graph.request = async (...args) => {
      const result = await request(...args);
      if (args[2] === 'PATCH')
        f.graph.scripts.get(key)[field] = {
          runAsAccount: 'user',
          runAs32Bit: true,
          enforceSignatureCheck: true,
          roleScopeTagIds: ['other'],
        }[field];
      return result;
    };
    const before = f.graph.writes.filter((w) => w.path.endsWith('/assign')).length;
    const result = await f.service.reconcile(f.tenant);
    assert.equal(result.state, 'error');
    assert.equal(result.contentVerified, false);
    assert.equal(f.graph.writes.filter((w) => w.path.endsWith('/assign')).length, before);
  });

test('R1-05: unreadable post-PATCH content remains unverified without blocking valid configuration', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  f.graph.scripts.get(f.tenant.id + ':' + initial.script.id).detectionScriptContent = '';
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (args[2] === 'PATCH') f.graph.omitItemContent = true;
    return result;
  };
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'active');
  assert.equal(result.contentVerified, false);
});

test('R1-05: created package content is read back before the first assignment', async (t) => {
  const f = fixture(t);
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (args[2] === 'POST' && args[1].endsWith('deviceHealthScripts')) {
      // Simulate another editor after Graph applies the creation.
      f.graph.scripts.get(f.tenant.id + ':' + result.id).remediationScriptContent = '';
      return { ...result, remediationScriptContent: args[3].remediationScriptContent };
    }
    return result;
  };
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'error');
  assert.equal(result.contentVerified, false);
  assert.equal(
    f.graph.writes.some((w) => w.path.endsWith('/assign')),
    false,
  );
});

test('R1-09: Off with no package preserves successful basic permissions and produces no warning', async (t) => {
  const f = fixture(t);
  f.grant(['DeviceManagementApps.ReadWrite.All', 'Group.Read.All']);
  f.settings('off');
  const attention = new Attention(f.store, { permissions: f.permissions, now: f.now });
  assert.equal(f.service.status(f.tenant).state, 'inactive');
  assert.equal(attention.forTenant(f.tenant.id).filter((i) => i.kind === 'permissions').length, 0);
  const permissionRecord = f.permissions.latest(f.tenant.id);
  await f.service.tick();
  assert.deepEqual(f.permissions.latest(f.tenant.id), permissionRecord);
  assert.equal(f.graph.reads.length, 0);
  const warnings = attention.forTenant(f.tenant.id).filter((i) => i.kind === 'permissions');
  assert.equal(f.service.status(f.tenant).state, 'inactive');
  assert.equal(
    warnings.some((i) => i.title === 'Permission check failed'),
    false,
  );
  assert.equal(f.graph.writes.length, 0);
  assert.equal(
    f.permissions.view(f.tenant.id).results.find((r) => r.permission === remediationPermission)
      .inUse,
    false,
  );
});

test('R1-09: absent optional scripts permission cannot fabricate a failed successful check', async (t) => {
  const f = fixture(t);
  f.grant(['DeviceManagementApps.ReadWrite.All', 'Group.Read.All']);
  const row = f.permissions.latest(f.tenant.id);
  assert.equal((await f.service.reconcile(f.tenant)).state, 'needs-permission');
  assert.deepEqual(f.permissions.latest(f.tenant.id), row);
  assert.equal(f.graph.writes.length, 0);
});

test('R1-09: Off still requires scripts consent when a package has live assignments', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  f.grant(['DeviceManagementApps.ReadWrite.All', 'Group.Read.All']);
  f.settings('off');
  assert.equal((await f.service.reconcile(f.tenant)).state, 'needs-permission');
  assert.equal(f.graph.assignments.get(f.tenant.id + ':' + initial.script.id).length, 1);
  assert.equal(f.permissions.latest(f.tenant.id).error, undefined);
});

test('R1-08: recoveries use the same in-window attempt cohort and never exceed 100 percent', () => {
  const start = Date.parse('2026-08-31T12:00:00Z');
  const iso = (n) => new Date(n).toISOString();
  const report = (state, at, reevaluation) =>
    parseRemediationOutput(
      JSON.stringify({
        v: 1,
        t: iso(at),
        m: [
          {
            r: groupId,
            s: state,
            p: 'i',
            v: '2.0',
            a: state === 'f' ? 2 : 0,
            c: 1603,
            u: '',
            k: '',
          },
        ],
        re: { n: 1, l: iso(reevaluation) },
      }),
    );
  const failure = remediationObservation(null, report('f', start, start - 3600000), iso(start));
  const recoveryTime = start + 2 * 3600000;
  const recovered = remediationObservation(
    failure,
    report('o', recoveryTime, start + 3600000),
    iso(recoveryTime),
  );
  // The anonymous ledger retains a pair while its recoveredAt is inside the window,
  // even after attemptedAt falls out. Healthy device observations can continue normally.
  const windowEdge = start + 30 * 86400000 + 3600000;
  const fiveRecent = Object.fromEntries(
    Array.from({ length: 5 }, (_, i) => [
      'synthetic-pair-' + i,
      { attemptedAt: iso(windowEdge), recoveredAt: iso(windowEdge) },
    ]),
  );
  const result = remediationEffectiveness(
    [{ outcomes: { earlierPair: recovered.outcomes[groupId], ...fiveRecent } }],
    windowEdge + 1000,
  );
  assert.equal(result.attempted, 5);
  assert.equal(result.recovered, 5);
  assert.equal(result.rate, 1);
});

test('R1-08: missing, future and earlier recovery dates cannot inflate the bounded cohort', () => {
  const now = Date.parse('2026-10-01T12:00:00Z');
  const iso = (n) => new Date(n).toISOString();
  const result = remediationEffectiveness(
    [
      {
        outcomes: {
          noAttempt: { recoveredAt: iso(now) },
          futureAttempt: { attemptedAt: iso(now + 1), recoveredAt: iso(now) },
          futureRecovery: { attemptedAt: iso(now), recoveredAt: iso(now + 1) },
          earlierRecovery: { attemptedAt: iso(now), recoveredAt: iso(now - 1) },
          boundary: { attemptedAt: iso(now - 30 * 86400000), recoveredAt: iso(now) },
        },
      },
    ],
    now,
  );
  assert.equal(result.attempted, 3);
  assert.equal(result.recovered, 1);
  assert.equal(result.rate, null);
});

test('R1-03: Off immediately unassigns despite a persisted six-hour backoff', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  for (let i = 0; i < 8; i++) {
    f.graph.failure = Object.assign(Error('Synthetic unavailable response'), { status: 503 });
    const failed = await f.service.reconcile(f.tenant);
    if (i < 7) {
      f.advance(Date.parse(failed.backoffUntil) - f.now());
      f.grant();
    }
  }
  const delay = Date.parse(f.service.status(f.tenant).backoffUntil) - f.now();
  assert.equal(delay, 21600000);
  f.graph.failure = null;
  const writesBefore = f.graph.writes.length;
  f.settings('off');
  const result = await f.service.reconcile(f.tenant, { actor: 'fixture-admin' });
  assert.equal(f.graph.writes.length, writesBefore + 1);
  assert.equal(result.state, 'inactive');
  assert.deepEqual(f.graph.assignments.get(f.tenant.id + ':' + initial.script.id), []);
});

for (const operation of ['off-tick', 'remove', 'report', 'empty-targets', 'increase'])
  test('R1-03: ' + operation + ' respects exposure reduction during restart backoff', async (t) => {
    const f = fixture(t);
    const initial = await f.service.reconcile(f.tenant);
    const key = f.tenant.id + ':' + initial.script.id;
    f.graph.failure = Object.assign(Error('Server failed'), { status: 503 });
    const failed = await f.service.reconcile(f.tenant);
    f.graph.failure = null;
    const writes = f.graph.writes.length;
    const restarted = new Remediations(f.store, f.graph, {
      permissions: f.permissions,
      now: f.now,
    });
    if (operation === 'off-tick' || operation === 'remove') f.settings('off');
    if (operation === 'report') {
      f.settings('report');
      f.graph.scripts.get(key).remediationScriptContent = '';
    }
    if (operation === 'empty-targets') f.settings('repair', 'targeted');
    if (operation === 'increase') f.settings('repair', 'groups');
    if (operation === 'remove') await restarted.remove(f.tenant, f.tenant.name);
    else if (operation === 'off-tick') await restarted.tick();
    else await restarted.reconcile(f.tenant, { actor: 'fixture-admin' });
    const newWrites = f.graph.writes.slice(writes);
    assert.equal(
      newWrites.some((w) => w.method === 'PATCH' || w.path.endsWith('deviceHealthScripts')),
      operation === 'report',
    );
    if (operation === 'increase') {
      assert.equal(newWrites.length, 0);
      assert.equal(f.graph.assignments.get(key)[0].runRemediationScript, true);
    } else if (operation === 'report') {
      assert.equal(f.graph.assignments.get(key)[0].runRemediationScript, false);
      assert.equal(
        Buffer.from(f.graph.scripts.get(key).remediationScriptContent, 'base64').toString('utf8'),
        `Write-Output '{"v":1,"a":"reeval","r":"skipped","why":"report-only"}'\r\nexit 0\r\n`,
      );
      assert.equal(restarted.status(f.tenant).backoffUntil, failed.backoffUntil);
    } else {
      assert.deepEqual(f.graph.assignments.get(key), []);
      if (operation === 'remove') assert.equal(f.graph.scripts.has(key), false);
    }
  });

test('R1-03: a strict subset of groups can unassign immediately while increases wait', async (t) => {
  const f = fixture(t);
  const second = '00000000-0000-4000-8000-000000000002';
  const saveGroups = (ids) =>
    saveUpdateHealthSettings(
      f.store,
      f.tenant,
      {
        revision: f.store.get('updateHealthPolicy', f.tenant.id).revision,
        expectedDirectoryId: f.tenant.directoryId,
        remediation: {
          mode: 'repair',
          scope: 'groups',
          groupIds: ids,
          schedule: { kind: 'daily', interval: 1 },
        },
      },
      'fixture-admin',
    );
  saveGroups([groupId, second]);
  const initial = await f.service.reconcile(f.tenant);
  const key = f.tenant.id + ':' + initial.script.id;
  f.graph.failure = Object.assign(Error('Server failed'), { status: 503 });
  await f.service.reconcile(f.tenant);
  f.graph.failure = null;
  saveGroups([groupId]);
  await f.service.tick();
  assert.equal(f.graph.assignments.get(key).length, 1);
  assert.equal(f.graph.assignments.get(key)[0].target.groupId, groupId);
  const writes = f.graph.writes.length;
  saveGroups([groupId, second]);
  await f.service.tick();
  assert.equal(f.graph.writes.length, writes);
  assert.equal(f.graph.assignments.get(key).length, 1);
});

test('Safety control: empty groups and unexpected derived group shapes never fall back to All devices', async (t) => {
  assert.equal(
    remediationSettingsSchema.safeParse({
      mode: 'repair',
      scope: 'groups',
      groupIds: [],
      schedule: { kind: 'daily', interval: 1 },
    }).success,
    false,
  );
  for (const invalidId of [
    null,
    42,
    {},
    '',
    'allDevices',
    '00000000-0000-4000-8000-000000000001/assign',
  ]) {
    const f = fixture(t);
    f.settings('repair', 'targeted');
    f.store.put('publication', { id: 'pub', tenantId: f.tenant.id, appId: 'app' });
    f.graph.appAssignments.set('app', [
      {
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: invalidId },
      },
    ]);
    assert.equal((await f.service.reconcile(f.tenant)).state, 'error');
    assert.equal(
      f.graph.writes.some((w) => w.path.endsWith('/assign')),
      false,
    );
  }
});

test('Safety control: a deleted selected group blocks assignment without broadening targets', async (t) => {
  const f = fixture(t);
  f.settings('repair', 'groups');
  f.graph.validateGroups = async () => {
    throw Object.assign(Error('Synthetic missing group'), { status: 404 });
  };
  assert.equal((await f.service.reconcile(f.tenant)).state, 'blocked');
  assert.equal(
    f.graph.writes.some((w) => w.path.endsWith('/assign')),
    false,
  );
});

test('Safety control: hostile endpoint keys are stripped and cannot pollute evidence objects', () => {
  const raw =
    '{"v":1,"m":[{"r":"__proto__","s":"f","p":"i","v":"2.0","a":1,"c":1603,"u":"","k":""}],"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}';
  const parsed = parseRemediationOutput(raw);
  assert.equal(parsed.rejectedMarkers, 1);
  assert.equal(parsed.markers.length, 0);
  assert.equal(Object.hasOwn(parsed, '__proto__'), false);
  assert.equal({}.polluted, undefined);
  assert.equal(parseRemediationOutput(JSON.stringify({ v: 1, m: Array(101).fill(null) })), null);
  assert.equal(parseRemediationOutput(' '.repeat(2049)), null);
});

test('Safety control: real route middleware enforces roles and scoped access without opening a console', async (t) => {
  const f = fixture(t),
    routes = new Map();
  const router = Object.fromEntries(
    ['get', 'post', 'put'].map((method) => [
      method,
      (path, ...handlers) => routes.set(method + ':' + path, handlers),
    ]),
  );
  registerRemediations(router, { remediations: f.service, adminOnly });
  registerUpdateHealth(router, router, {
    updateHealth: { store: f.store },
    adminOnly,
    remediations: f.service,
  });
  const invoke = async (method, path, role, body = {}) => {
    const req = {
      tenant: f.tenant,
      user: { id: 'fixture-' + role, role, tenantIds: [f.tenant.id] },
      body,
    };
    const res = {
      statusCode: 200,
      data: null,
      status(n) {
        this.statusCode = n;
        return this;
      },
      json(value) {
        this.data = value;
        return this;
      },
    };
    const handlers = routes.get(method + ':' + path);
    let index = 0;
    const next = () => (index < handlers.length ? handlers[index++](req, res, next) : undefined);
    await next();
    return res;
  };
  for (const role of ['viewer', 'operator']) {
    assert.equal((await invoke('post', '/remediations/reconcile', role)).statusCode, 403);
    assert.equal(
      (await invoke('post', '/remediations/remove', role, { customerName: f.tenant.name }))
        .statusCode,
      403,
    );
    assert.equal((await invoke('put', '/update-health/settings', role)).statusCode, 403);
    assert.equal(
      canAccess({ role, tenantIds: [f.tenant.id] }, 'different-fixture-customer'),
      false,
    );
  }
  assert.equal(f.graph.writes.length, 0);
  assert.equal((await invoke('get', '/remediations/scripts', 'viewer')).statusCode, 403);
  assert.equal((await invoke('get', '/remediations/scripts', 'operator')).data.scripts.length, 2);
  assert.equal(
    (
      await invoke('post', '/remediations/reconcile', 'admin', {
        detectionScriptContent: 'untrusted fixture body',
      })
    ).statusCode,
    200,
  );
  assert.equal(f.graph.writes[0].body.detectionScriptContent, f.service.package.scripts[0].content);
});
