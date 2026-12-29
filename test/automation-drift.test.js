import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../server/store.js';
import { AutomationIdentities } from '../server/automation-identities.js';
import { AutomationApi } from '../server/automation-api.js';
import { DesiredConfiguration, parsePortableDesired } from '../server/desired-configuration.js';
import { installerPolicySchema } from '../server/assignment-controls.js';
const appId = '12345678-1234-4234-8234-123456789012';
function fixture(t, actions = ['drift:read', 'drift:plan', 'drift:apply', 'jobs:read']) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const tenant = store.put('tenant', {
      id: 'lab',
      name: 'Fixture',
      directoryId: '12345678-1234-4234-8234-123456789013',
      connectionStatus: 'connected',
    }),
    recipe = store.put('recipe', {
      ...JSON.parse(readFileSync('catalog/recipes.json'))[0],
      tenantId: 'lab',
      installerPolicy: installerPolicySchema.parse({
        restartBehavior: 'suppress',
        allowAvailableUninstall: false,
      }),
    });
  store.put('publication', {
    id: 'publication',
    tenantId: 'lab',
    recipeId: recipe.id,
    appId,
    version: '1.0',
    updatesOnly: false,
  });
  const app = {
      id: appId,
      '@odata.type': '#microsoft.graph.win32LobApp',
      publishingState: 'published',
      committedContentVersion: '1',
      installExperience: { runAsAccount: 'system', deviceRestartBehavior: 'basedOnReturnCode' },
      allowAvailableUninstall: true,
      returnCodes: recipe.installerPolicy.returnCodes,
      roleScopeTagIds: [],
    },
    writes = [],
    graph = {
      list: async () => [],
      request: async (_tenant, path, method = 'GET', body, options = {}) => {
        if (method !== 'GET') {
          await graph.beforeTransport?.();
          await options.beforeWrite?.();
          writes.push({ path, method, body });
          Object.assign(app, body);
        }
        return structuredClone(app);
      },
    };
  const worker = { intuneConfiguration: { binding: () => ({}) }, deployment: { locks: new Set() } },
    identities = new AutomationIdentities(store),
    { identity, token } = identities.create(
      {
        name: 'Drift CI',
        tenantIds: ['lab'],
        actions,
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
      },
      'admin',
    ),
    context = {
      identityId: identity.id,
      generation: identity.generation,
      actor: 'automation:' + identity.id,
    },
    api = new AutomationApi(store, identities, { key: Buffer.alloc(32, 2), worker }),
    desired = new DesiredConfiguration(store, graph, worker, {
      beforeWrite: (plan) => api.drift.assertWrite(plan),
    });
  worker.desiredConfiguration = desired;
  return {
    store,
    tenant,
    recipe,
    graph,
    app,
    writes,
    worker,
    identities,
    identity,
    context,
    api,
    desired,
    token,
  };
}
async function plan(f, key = 'drift-plan') {
  const snapshot = await f.api.drift.inspect(f.context, 'lab', appId);
  return f.api.drift.preview(
    f.context,
    'lab',
    appId,
    {
      snapshotId: snapshot.id,
      expectedDesiredRevision: snapshot.desired.revision,
      reason: 'Restore reviewed restart policy',
      choices: [{ key: 'app.restartBehavior', action: 'restore-desired' }],
    },
    key,
  );
}
const execute = (p) => ({
  revision: p.revision,
  reviewDigest: p.automation.reviewDigest,
  expectedDirectoryId: p.automation.expectedDirectoryId,
});
test('automation drift wraps the actual desired service through review, durable status and idempotency', async (t) => {
  const f = fixture(t),
    p = await plan(f);
  assert.equal(f.writes.length, 0);
  const start = f.api.drift.start(f.context, 'lab', p.id, execute(p), 'start');
  assert.equal(start.status, 'queued');
  assert.equal(f.api.drift.start(f.context, 'lab', p.id, execute(p), 'start').id, start.id);
  await f.desired.tick();
  assert.equal(f.api.drift.job(f.context, 'lab', p.id).status, 'completed');
  assert.equal(f.app.installExperience.deviceRestartBehavior, 'suppress');
  assert.equal(f.writes.length, 1);
  assert.throws(
    () =>
      f.api.drift.start(f.context, 'lab', p.id, { ...execute(p), reviewDigest: 'bad' }, 'other'),
    /changed/,
  );
});
test('revoking credentials during the simulated token wait blocks the real desired mutation guard', async (t) => {
  const f = fixture(t),
    p = await plan(f);
  f.api.drift.start(f.context, 'lab', p.id, execute(p), 'start');
  f.graph.beforeTransport = () => f.identities.revoke(f.identity.id, 'admin');
  await f.desired.tick();
  assert.equal(f.writes.length, 0);
  assert.equal(f.store.get('desiredPlan', p.id).status, 'partial');
  assert.match(f.store.get('desiredPlan', p.id).error, /revoked/);
});
test('read-only drift credentials inspect and export but cannot plan or execute', async (t) => {
  const f = fixture(t, ['drift:read']);
  assert.ok((await f.api.drift.inspect(f.context, 'lab', appId)).id);
  assert.equal(f.api.drift.export(f.context, 'lab', appId).schemaVersion, 1);
  await assert.rejects(() => plan(f), /allow this action/);
  assert.equal(f.writes.length, 0);
});
test('portable desired import registers reviewed intent without mutating the remote app', async (t) => {
  const f = fixture(t),
    snapshot = await f.api.drift.inspect(f.context, 'lab', appId),
    document = parsePortableDesired(f.api.drift.export(f.context, 'lab', appId));
  document.fields['app.restartBehavior'].value = 'force';
  const p = await f.api.drift.preview(
    f.context,
    'lab',
    appId,
    {
      document,
      mappings: {},
      snapshotId: snapshot.id,
      expectedDesiredRevision: snapshot.desired.revision,
      reason: 'Register reviewed restart intent',
    },
    'portable',
    true,
  );
  f.api.drift.start(f.context, 'lab', p.id, execute(p), 'start');
  await f.desired.tick();
  assert.equal(f.api.drift.job(f.context, 'lab', p.id).status, 'completed');
  assert.equal(f.desired.desired(f.tenant, appId).fields['app.restartBehavior'].value, 'force');
  assert.equal(f.writes.length, 0);
  assert.equal(f.app.installExperience.deviceRestartBehavior, 'basedOnReturnCode');
});
test('expired drift review and another identity cannot execute or read an owned plan', async (t) => {
  const f = fixture(t),
    p = await plan(f);
  f.api.now = () => Date.now() + 3600000;
  assert.throws(() => f.api.drift.start(f.context, 'lab', p.id, execute(p), 'start'), /expired/);
  const identity = f.identities.create(
    {
      name: 'Second',
      tenantIds: ['lab'],
      actions: ['drift:read'],
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    },
    'admin',
  ).identity;
  assert.throws(
    () =>
      f.api.drift.plan({ identityId: identity.id, generation: identity.generation }, 'lab', p.id),
    /not found/,
  );
});

test('actual desired snapshots and plan responses redact opaque live and desired profile arguments', async (t) => {
  const f = fixture(t),
    base = { ...f.recipe, installArgs: 'shared-private-value' };
  f.store.put('enrollment', {
    id: 'enrolled',
    tenantId: 'lab',
    recipeId: f.recipe.id,
    desiredRecipe: base,
    desiredLibraryRevision: 1,
    fieldOwnership: { installArgs: { owner: 'shared' } },
  });
  f.store.put('recipe', { ...f.recipe, installArgs: 'live-private-value' });
  const snapshot = await f.api.drift.inspect(f.context, 'lab', appId),
    raw = JSON.stringify(snapshot);
  assert.ok(!raw.includes('live-private-value'));
  assert.ok(!raw.includes('shared-private-value'));
  const diff = snapshot.diff.find((row) => row.key === 'profile:installArgs');
  assert.equal(diff.live.redacted, true);
  assert.equal(diff.desired.redacted, true);
  const p = await f.api.drift.preview(
    f.context,
    'lab',
    appId,
    {
      snapshotId: snapshot.id,
      expectedDesiredRevision: snapshot.desired.revision,
      reason: 'Review private argument drift',
      choices: [{ key: 'profile:installArgs', action: 'adopt-live' }],
    },
    'opaque',
  );
  assert.ok(!JSON.stringify(p).includes('live-private-value'));
  assert.ok(
    !JSON.stringify(f.api.drift.view(f.context, 'lab', appId)).includes('shared-private-value'),
  );
});
