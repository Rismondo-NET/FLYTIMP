import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { desiredFixture } from './desired-configuration-fixture.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { MspManagement } from '../server/msp-management.js';
import { UpdatePolicies } from '../server/update-policy.js';
import { retentionStatus } from '../server/retention-status.js';

const assignment = (type = 'groupAssignmentTarget') => ({
    intent: 'required',
    target: {
      '@odata.type': '#microsoft.graph.' + type,
      ...(!type.startsWith('all') ? { groupId: randomUUID() } : {}),
    },
    settings: { notifications: 'showAll' },
  }),
  key = (row) =>
    'assignment:' +
    encodeURIComponent(row.target['@odata.type']) +
    ':' +
    (row.target.groupId || '*') +
    (row.target['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget'
      ? ':' + row.intent
      : '');
test('inherited and transitioned assignments are desired state; empty assignment jobs are ignored', async (t) => {
  const f = desiredFixture();
  t.after(() => f.store.close());
  const inherited = assignment(),
    transitioned = assignment();
  f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'assign',
    status: 'succeeded',
    finishedAt: new Date().toISOString(),
    payload: {
      assignmentAt: new Date().toISOString(),
      inheritancePlan: { assignments: [inherited] },
    },
    result: { appId: f.appId },
  });
  f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'assign',
    status: 'succeeded',
    payload: { assignmentAt: new Date().toISOString() },
    result: { appId: f.appId },
  });
  f.store.put('versionTransition', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    status: 'completed',
    steps: [
      {
        kind: 'assignment-add',
        appId: f.appId,
        status: 'completed',
        completedAt: new Date().toISOString(),
        body: transitioned,
      },
    ],
  });
  const desired = f.service.desired(f.tenant, f.appId);
  assert.deepEqual(desired.fields[key(inherited)].value, inherited);
  assert.deepEqual(desired.fields[key(transitioned)].value, transitioned);
  assert.ok(f.service.view(f.tenant, f.appId));
  const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator');
  assert.equal(snapshot.diff.filter((d) => d.key.startsWith('assignment:')).length, 2);
  assert.equal(f.service.exportPortable(f.tenant, f.appId).resources.length, 2);
});
for (const remove of [false, true])
  test(
    'desired assignment ' +
      (remove ? 'removal' : 'addition') +
      ' orders exclusions safely before a partial failure',
    async (t) => {
      const f = desiredFixture();
      t.after(() => f.store.close());
      const include = assignment('allDevicesAssignmentTarget'),
        exclude = assignment('exclusionGroupAssignmentTarget');
      f.store.put('desiredConfiguration', {
        id: f.tenant.id + ':' + f.appId,
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        revision: 1,
        fields: Object.fromEntries(
          [include, exclude].map((row) => [
            key(row),
            { value: remove ? null : row, owner: 'customer' },
          ]),
        ),
      });
      if (remove)
        f.graph.assignments.set(
          f.tenant.id + ':' + f.appId,
          [include, exclude].map((row) => ({ id: randomUUID(), ...row })),
        );
      const choices = (remove ? [exclude, include] : [include, exclude]).map((row) => ({
          key: key(row),
          action: 'restore-desired',
        })),
        plan = await f.plan(choices);
      f.graph.failAfterWrite = 1;
      const result = await f.run(plan);
      assert.equal(result.status, 'partial');
      const rows = f.graph.assignments.get(f.tenant.id + ':' + f.appId);
      assert.equal(
        rows.some((r) => r.target['@odata.type'].includes('allDevices')),
        false,
      );
      assert.equal(
        rows.some((r) => r.target['@odata.type'].includes('exclusion')),
        true,
      );
    },
  );
test('a started desired plan outlives review expiry but still has an execution timeout', async (t) => {
  const f = desiredFixture();
  t.after(() => f.store.close());
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.app.installExperience.deviceRestartBehavior = 'force';
  f.app.allowAvailableUninstall = true;
  const plan = await f.plan(
    ['app.restartBehavior', 'app.allowAvailableUninstall'].map((key) => ({
      key,
      action: 'restore-desired',
    })),
  );
  f.graph.beforeMutation = () => {
    now += 16 * 60000;
  };
  const result = await f.run(plan);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(f.graph.writes.length, 2);
  assert.ok(Date.parse(result.executionExpiresAt) > now);
});
test('campaign rollout waits for an existing active or paused profile rollout', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  for (const status of ['active', 'paused']) {
    const tenant = { id: 't', directoryId: 'd' },
      target = store.put('campaignTarget', {
        id: 'target',
        tenantId: 't',
        recipeId: 'recipe',
        input: { stage: 'rollout' },
        checkpoints: Object.fromEntries(
          ['discover', 'build', 'publish', 'dependencies'].map((k) => [k, { status: 'completed' }]),
        ),
        rings: [],
      });
    store.put('rollout', { id: 'existing', tenantId: 't', recipeId: 'recipe', status });
    const service = Object.assign(Object.create(MspManagement.prototype), {
      store,
      assertTarget: () => tenant,
      publication: () => ({ id: 'pub', appId: 'app', version: '2' }),
      find: (kind, id) => store.get(kind, id),
    });
    await service.advance(target);
    assert.equal(store.all('rollout').length, 1);
    assert.match(store.get('campaignTarget', 'target').error, /active|paused|existing/i);
    assert.ok(['waiting', 'blocked'].includes(store.get('campaignTarget', 'target').status));
  }
});
test('update policy exposes effective customer Intune retention and app overrides', (t) => {
  const f = desiredFixture();
  t.after(() => f.store.close());
  const service = new UpdatePolicies(f.store, {});
  f.store.put('customerIntuneRetention', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    enabled: true,
    keepVersions: 7,
    minAgeDays: 10,
    revision: 1,
  });
  let view = service.view(f.tenant, f.recipe.id);
  assert.deepEqual(
    view.retention.intune,
    retentionStatus(f.store, f.tenant, f.recipe, { intune: true }),
  );
  assert.equal(view.retention.intune.source, 'customer');
  f.store.put('intuneRetention', {
    id: f.tenant.id + ':' + f.recipe.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    enabled: false,
    keepVersions: 4,
    minAgeDays: 20,
    revision: 1,
  });
  view = service.view(f.tenant, f.recipe.id);
  assert.deepEqual(
    view.retention.intune,
    retentionStatus(f.store, f.tenant, f.recipe, { intune: true }),
  );
  assert.equal(view.retention.intune.keepVersions, 4);
});
test('switching historical automatic publications to rings schedules only the newest version', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const worker = new Worker(store, {}, '.', '.'),
    ring = {
      name: 'Pilot',
      groupIds: [randomUUID()],
      excludeGroupIds: [],
      intent: 'required',
      delayHours: 0,
      deadlineDays: 0,
      requireApproval: false,
    };
  store.put('tenant', { id: 't' });
  store.put('subscription', {
    id: 't:r',
    tenantId: 't',
    recipeId: 'r',
    enabled: true,
    autoPublish: true,
    assignmentMode: 'rings',
    lastCheckedAt: new Date().toISOString(),
    rings: [ring],
  });
  for (let i = 0; i < 6; i++)
    store.put('publication', {
      id: 'p' + i,
      tenantId: 't',
      recipeId: 'r',
      appId: 'a' + i,
      version: '1.' + i,
      automatic: true,
      createdAt: '2026-01-0' + (i + 1),
    });
  worker.schedule();
  assert.deepEqual(
    store.all('rollout').map((r) => r.version),
    ['1.5'],
  );
  assert.ok(
    store
      .all('publication')
      .filter((p) => p.version !== '1.5')
      .every((p) => p.rolloutSupersededBy === 'p5'),
  );
  store.put('rollout', { ...store.all('rollout')[0], status: 'completed' });
  worker.schedule();
  assert.equal(store.all('rollout').length, 1);
});
test('pausing rollout A mid-ring records its accepted assignment and still advances B', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-27T12:00:00Z') });
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.put('tenant', { id: 't', directoryId: randomUUID() });
  const assignments = new Map();
  const graph = {
      request: async () => ({ publishingState: 'published' }),
      list: async (_t, path) => assignments.get(path.split('/').at(-2)) || [],
      validateGroups: async () => {},
      ensureAssignment: async (_t, app, body, before, _check, onDispatch, onAcknowledged) => {
        await before();
        const existing = assignments.get(app) || [];
        onDispatch(existing);
        const receipt = { ...body, id: body.target.groupId };
        assignments.set(app, [...existing, receipt]);
        if (app === 'a') store.put('rollout', { ...store.get('rollout', 'a'), status: 'paused' });
        onAcknowledged(receipt);
        return receipt;
      },
    },
    worker = new Worker(store, graph, '.', '.');
  for (const id of ['a', 'b'])
    store.put('rollout', {
      id,
      tenantId: 't',
      recipeId: id,
      appId: id,
      status: 'active',
      createdAt: '2020-01-01',
      rings: [
        {
          name: 'Pilot',
          status: 'pending',
          groupIds: id === 'a' ? ['one', 'two'] : ['other'],
          excludeGroupIds: [],
          intent: 'required',
          delayHours: 0,
          deadlineDays: 0,
          requireApproval: false,
        },
      ],
    });
  await worker.rings();
  assert.equal(store.get('rollout', 'b').status, 'completed');
  assert.equal(store.get('rollout', 'a').status, 'paused');
  assert.deepEqual(store.get('rollout', 'a').rings[0].assignmentIds, ['one']);
  assert.equal(store.get('rollout', 'a').rings[0].status, 'partial');
});
