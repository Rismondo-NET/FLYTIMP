import test from 'node:test';
import assert from 'node:assert/strict';
import { assertIntuneWrite, captureUpdatePolicy } from '../server/write-gate.js';
import { permanentPreWritePublishError } from '../server/delivery-outcome.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';

test('the write gate keeps the reviewed scope and rejects unsafe writes before dispatch', () => {
  const tenant = { id: 'customer', directoryId: 'reviewed', connectionStatus: 'connected' };
  const recipeId = 'application';
  const original = { id: 'customer:application', recipeId, enabled: true, autoPublish: true };
  let current = tenant;
  let policy = original;
  let publications = [];
  const store = {
    get: (kind) => (kind === 'tenant' ? current : kind === 'subscription' ? policy : undefined),
    all: (kind) => (kind === 'publication' ? publications : []),
  };
  const scope = {
    recipeId,
    directoryId: tenant.directoryId,
    policy: captureUpdatePolicy(original),
    version: '2.0',
    updatesOnly: false,
  };
  let writes = 0;
  const write = (overrides) => {
    assertIntuneWrite(store, tenant, { ...scope, ...overrides });
    writes++;
  };
  policy = { ...original, paused: true };
  assert.throws(() => write(), { code: 'WRITE_POLICY_PAUSED' });
  policy = { ...original, enabled: false };
  assert.throws(() => write(), { code: 'WRITE_POLICY_CANCELLED' });
  policy = { ...original, updatePurpose: 'update' };
  assert.throws(() => write(), { code: 'WRITE_POLICY_CANCELLED' });
  policy = original;
  current = { ...tenant, directoryId: 'replacement' };
  assert.throws(() => write(), { code: 'WRITE_DIRECTORY_REVIEW' });
  current = { ...tenant, connectionStatus: 'disconnected' };
  assert.throws(() => write(), { code: 'WRITE_CONNECTION_WAIT' });
  current = { ...tenant, directoryChangedAt: '2026-11-27T10:00:00Z' };
  assert.throws(() => write({ directoryId: undefined, createdAt: '2026-11-26T10:00:00Z' }), {
    code: 'WRITE_DIRECTORY_REVIEW',
  });
  current = tenant;
  publications = [
    {
      id: 'newer',
      tenantId: tenant.id,
      recipeId,
      appId: 'app',
      version: '3.0',
      updatesOnly: false,
      assignmentsInheritedAt: '2026-11-26T10:00:00Z',
    },
  ];
  assert.throws(() => write(), { code: 'WRITE_VERSION_OBSOLETE' });
  publications[0].updatesOnly = true;
  assert.throws(() => write({ build: { installerVersionEvidence: { verdict: 'mismatch' } } }), {
    code: 'INSTALLER_VERSION_MISMATCH',
  });
  assert.equal(writes, 0);
  write({ directoryId: undefined, createdAt: '2026-11-26T10:00:00Z' });
  assert.equal(writes, 1);
});

for (const connectionStatus of [undefined, 'connected', 'untested', 'error', 'disconnected'])
  test(`directory-bound delivery with connection status ${connectionStatus}`, () => {
    const tenant = { id: 'customer', directoryId: 'directory', connectionStatus };
    const guard = () =>
      assertIntuneWrite({ get: () => tenant }, tenant, { directoryId: tenant.directoryId });
    if (connectionStatus === 'disconnected')
      assert.throws(guard, { code: 'WRITE_CONNECTION_WAIT' });
    else assert.equal(guard(), tenant.directoryId);
  });

test('permanent bridge and rejected review errors do not earn delivery retries', () => {
  for (const status of [400, 401, 403, 404, 409])
    assert.equal(
      permanentPreWritePublishError({ code: 'GRAPH_HTTP_ERROR', httpStatus: status }),
      true,
    );
  for (const status of [408, 429, 503])
    assert.equal(
      permanentPreWritePublishError({ code: 'GRAPH_HTTP_ERROR', httpStatus: status }),
      false,
    );
  for (const message of [
    'The source application purpose changed. Review inheritance again.',
    'The assignment source is unavailable. Review inheritance again.',
    'Campaign target was cancelled or completed',
    'Previously reviewed assignments changed; create a fresh bulk preview',
  ])
    assert.equal(permanentPreWritePublishError({ message }), true);
});

const assignment = { target: 'allUsers', groupIds: [], excludeGroupIds: [], intent: 'required' };
for (const path of ['upload', 'direct', 'inheritance', 'handover', 'retire'])
  test(`${path} dispatch holds or cancels with no writes when reviewed scope changes`, async (t) => {
    let now = Date.UTC(2026, 10, 27);
    const f = await packageRevisionFixture({ now: () => now });
    t.after(() => f.store.close());
    const { worker, store, graph, tenant, recipe, build, publication } = f;
    const sub = store.put('subscription', {
      id: `${tenant.id}:${recipe.id}`,
      tenantId: tenant.id,
      recipeId: recipe.id,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'direct',
      directAssignment: assignment,
    });
    const publish = path === 'upload';
    const kind = publish ? 'publish' : ['direct', 'inheritance'].includes(path) ? 'assign' : path;
    const payload = {
      recipeId: recipe.id,
      automatic: true,
      publicationId: publication.id,
      updatesOnly: true,
      ...(publish ? { buildId: build.id, publicationKey: 'scope-test' } : { assignment }),
      ...(path === 'inheritance' ? { inheritance: { directoryId: tenant.directoryId } } : {}),
    };
    const enqueue = () => worker.enqueue(kind, tenant.id, payload, 'automatic');
    const held = enqueue();
    assert.equal(held.payload.directoryId, tenant.directoryId);
    assert.deepEqual(held.payload.writePolicy, captureUpdatePolicy(sub));
    store.put('subscription', { ...sub, paused: true });
    await worker.run(held);
    assert.equal(store.get('job', held.id).code, 'WRITE_POLICY_PAUSED');
    store.put('subscription', { ...sub, enabled: false });
    await worker.run(enqueue());
    assert.ok(
      store
        .all('job')
        .some((job) => job.code === 'WRITE_POLICY_CANCELLED' && job.status === 'cancelled'),
    );
    store.put('subscription', sub);
    const moved = enqueue();
    store.put('tenant', { ...tenant, directoryId: 'other-directory' });
    await worker.run(moved);
    assert.equal(store.get('job', moved.id).code, 'WRITE_DIRECTORY_REVIEW');
    store.put('tenant', tenant);
    const older = enqueue();
    const newer = store.put('publication', {
      ...publication,
      id: 'newer',
      appId: 'newer',
      version: '99.0',
      assignmentsInheritedAt: new Date(now).toISOString(),
    });
    if (!['handover', 'retire'].includes(path)) {
      await worker.run(older);
      assert.equal(store.get('job', older.id).code, 'WRITE_VERSION_OBSOLETE');
    } else assert.doesNotThrow(() => worker.checkJobWrite(tenant, older));
    store.remove('publication', newer.id);
    const mismatch = enqueue();
    const targetBuild = publish ? build : store.get('build', publication.buildId);
    store.put('build', { ...targetBuild, installerVersionEvidence: { verdict: 'mismatch' } });
    await worker.run(mismatch);
    assert.equal(store.get('job', mismatch.id).code, 'INSTALLER_VERSION_MISMATCH');
    assert.deepEqual(graph.writes, []);
    assert.deepEqual(f.calls, []);
  });
