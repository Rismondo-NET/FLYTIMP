import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { desiredFixture } from './desired-configuration-fixture.js';
import { configurationHash } from '../server/msp-management.js';
import { assignmentBody, directAssignmentSchema } from '../server/domain.js';
import { Worker } from '../server/worker.js';

const exclusionPrefix = 'assignment:%23microsoft.graph.exclusionGroupAssignmentTarget:';

async function mixedIntentRollout(t) {
  const f = desiredFixture();
  t.after(() => f.store.close());
  const excluded = randomUUID(),
    worker = new Worker(f.store, f.graph, '', '');
  f.store.put('rollout', {
    tenantId: f.tenant.id,
    appId: f.appId,
    recipeId: f.recipe.id,
    status: 'active',
    createdAt: new Date().toISOString(),
    rings: ['required', 'available'].map((intent) => ({
      name: intent,
      status: 'pending',
      intent,
      target: 'groups',
      groupIds: [randomUUID()],
      excludeGroupIds: [excluded],
      delayHours: 0,
      requireApproval: false,
      availabilityDays: 0,
      deadlineDays: 0,
    })),
  });
  await worker.rings();
  await worker.rings();
  assert.equal(f.store.all('rollout')[0].status, 'completed');
  const rows = f.graph.assignments.get(f.tenant.id + ':' + f.appId),
    required = rows.find((r) => r.target.groupId === excluded && r.intent === 'required'),
    available = rows.find((r) => r.target.groupId === excluded && r.intent === 'available');
  assert.ok(required);
  assert.ok(available);
  return { ...f, excluded, required, available, legacyKey: exclusionPrefix + excluded };
}

test('mixed-intent rollout exclusions remain independently managed and in sync', async (t) => {
  const f = await mixedIntentRollout(t),
    snapshot = await f.service.inspect(f.tenant, f.appId, 'operator'),
    exclusions = snapshot.diff.filter((d) => d.key.startsWith(exclusionPrefix));
  assert.equal(exclusions.length, 2);
  assert.deepEqual(
    exclusions.map((d) => [d.desired.intent, d.managed, d.status]),
    [
      ['available', true, 'in sync'],
      ['required', true, 'in sync'],
    ],
  );
  assert.equal(snapshot.live.unavailable.assignments, undefined);
  for (const row of f.store.all('rollout')[0].rings)
    assert.ok(
      snapshot.desired.fields[
        'assignment:%23microsoft.graph.groupAssignmentTarget:' + row.groupIds[0]
      ],
    );
});

test('restoring a Required exclusion preserves the Available protection for the same group', async (t) => {
  const f = await mixedIntentRollout(t),
    availableBefore = structuredClone(f.available),
    writesBefore = f.graph.writes.length;
  f.required.settings.notifications = 'hideAll';
  const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator');
  assert.equal(snapshot.diff.find((d) => d.key === f.legacyKey + ':required')?.status, 'changed');
  assert.equal(snapshot.diff.find((d) => d.key === f.legacyKey + ':available')?.status, 'in sync');
  const plan = await f.plan([{ key: f.legacyKey + ':required', action: 'restore-desired' }]),
    result = await f.run(plan);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(f.required.settings.notifications, 'showAll');
  assert.deepEqual(f.available, availableBefore);
  assert.equal(f.graph.writes.length, writesBefore + 1);
  assert.ok(f.graph.writes.at(-1).path.endsWith('/assignments/' + f.required.id));
});

test('completed removal provenance removes only its exclusion intent', async (t) => {
  const f = await mixedIntentRollout(t),
    availableBefore = structuredClone(f.available);
  f.store.put('versionTransition', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    steps: [
      {
        appId: f.appId,
        status: 'completed',
        kind: 'assignment-remove',
        completedAt: '2099-01-01T00:00:00Z',
        body: structuredClone(f.required),
      },
    ],
  });
  const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator');
  assert.equal(snapshot.desired.fields[f.legacyKey + ':required']?.value, null);
  assert.equal(snapshot.diff.find((d) => d.key === f.legacyKey + ':available')?.status, 'in sync');
  const plan = await f.plan([{ key: f.legacyKey + ':required', action: 'restore-desired' }]),
    result = await f.run(plan);
  assert.equal(result.status, 'completed', result.error);
  const rows = f.graph.assignments.get(f.tenant.id + ':' + f.appId);
  assert.equal(
    rows.some((r) => r.id === f.required.id),
    false,
  );
  assert.deepEqual(
    rows.find((r) => r.id === f.available.id),
    availableBefore,
  );
});

test('portable desired roundtrip retains both exclusion intents with explicit group mappings', async (t) => {
  const f = await mixedIntentRollout(t),
    document = f.service.exportPortable(f.tenant, f.appId),
    exclusions = document.resources.filter(
      (r) =>
        r.kind === 'assignment' &&
        r.value.target['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget',
    );
  assert.deepEqual(exclusions.map((r) => r.value.intent).sort(), ['available', 'required']);
  const mappings = {};
  for (const resource of document.resources) {
    if (resource.kind !== 'assignment') continue;
    const group =
      resource.value.target['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget'
        ? f.excluded
        : f.store.all('rollout')[0].rings.find((r) => r.intent === resource.value.intent)
            .groupIds[0];
    mappings[resource.value.target.groupId] = group;
  }
  const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator'),
    plan = await f.service.previewPortable(
      f.tenant,
      f.appId,
      {
        document,
        mappings,
        snapshotId: snapshot.id,
        expectedDesiredRevision: snapshot.desired.revision,
        reason: 'Preserve independently reviewed exclusion protections',
      },
      'operator',
    ),
    writesBefore = f.graph.writes.length,
    result = await f.run(plan);
  assert.equal(result.status, 'completed', result.error);
  const desired = f.service.desired(f.tenant, f.appId);
  assert.equal(desired.fields[f.legacyKey + ':required'].owner, 'customer');
  assert.equal(desired.fields[f.legacyKey + ':available'].owner, 'customer');
  assert.equal(f.graph.writes.length, writesBefore);
});

test('legacy customer exclusion overrides apply only to their recorded intent', async (t) => {
  const f = await mixedIntentRollout(t),
    value = {
      intent: 'required',
      target: structuredClone(f.required.target),
      settings: { notifications: 'hideAll' },
    },
    old = f.store.put('desiredConfiguration', {
      id: f.tenant.id + ':' + f.appId,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: f.appId,
      revision: 1,
      fields: { [f.legacyKey]: { value, owner: 'customer', source: 'reviewed customer choice' } },
    });
  const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator');
  assert.equal(snapshot.desired.fields[f.legacyKey + ':required']?.owner, 'customer');
  assert.equal(
    snapshot.desired.fields[f.legacyKey + ':required']?.value.settings.notifications,
    'hideAll',
  );
  assert.equal(snapshot.desired.fields[f.legacyKey + ':available']?.owner, 'platform');
  assert.equal(snapshot.diff.find((d) => d.key === f.legacyKey + ':available')?.status, 'in sync');
  assert.deepEqual(f.store.get('desiredConfiguration', old.id), old);
  f.service.validateValue(f.tenant, f.appId, f.legacyKey, value);
  assert.throws(
    () => f.service.validateValue(f.tenant, f.appId, f.legacyKey + ':available', value),
    /reviewed target/,
  );
  const plan = await f.plan([{ key: f.legacyKey + ':required', action: 'restore-desired' }]),
    result = await f.run(plan);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(f.required.settings.notifications, 'hideAll');
  assert.equal(f.available.settings.notifications, 'showAll');
  assert.deepEqual(f.store.get('desiredConfiguration', old.id), old);
});

test('legacy exclusion tombstones use the decision snapshot intent rather than the newest rollout', async (t) => {
  const f = await mixedIntentRollout(t),
    snapshot = await f.service.inspect(f.tenant, f.appId, 'operator');
  f.store.put('desiredSnapshot', {
    ...snapshot,
    desired: {
      ...snapshot.desired,
      fields: {
        [f.legacyKey]: {
          value: { intent: 'required', target: f.required.target, settings: {} },
          owner: 'platform',
        },
      },
    },
    live: { ...snapshot.live, fields: {} },
  });
  f.store.put('desiredConfiguration', {
    id: f.tenant.id + ':' + f.appId,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: f.appId,
    revision: 1,
    fields: {
      [f.legacyKey]: {
        value: null,
        owner: 'customer',
        source: 'reviewed customer choice',
        snapshotId: snapshot.id,
      },
    },
  });
  const desired = f.service.desired(f.tenant, f.appId);
  assert.equal(desired.fields[f.legacyKey + ':required']?.value, null);
  assert.equal(desired.fields[f.legacyKey + ':available']?.value.intent, 'available');
  const plan = await f.plan([{ key: f.legacyKey + ':required', action: 'restore-desired' }]),
    result = await f.run(plan);
  assert.equal(result.status, 'completed', result.error);
  const rows = f.graph.assignments.get(f.tenant.id + ':' + f.appId);
  assert.equal(
    rows.some((r) => r.id === f.required.id),
    false,
  );
  assert.ok(rows.some((r) => r.id === f.available.id));
});

test('legacy exclusion tombstones without intent evidence cannot remove either protection', async (t) => {
  const f = await mixedIntentRollout(t);
  f.store.put('desiredConfiguration', {
    id: f.tenant.id + ':' + f.appId,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: f.appId,
    revision: 1,
    fields: {
      [f.legacyKey]: { value: null, owner: 'customer', source: 'reviewed customer choice' },
    },
  });
  const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator'),
    unresolved = snapshot.diff.find((d) => d.key === f.legacyKey),
    writesBefore = f.graph.writes.length;
  assert.equal(unresolved.status, 'unavailable');
  assert.equal(snapshot.diff.find((d) => d.key === f.legacyKey + ':required')?.status, 'in sync');
  assert.equal(snapshot.diff.find((d) => d.key === f.legacyKey + ':available')?.status, 'in sync');
  await assert.rejects(
    f.plan([{ key: f.legacyKey, action: 'restore-desired' }]),
    /available field/,
  );
  assert.equal(f.graph.writes.length, writesBefore);
});

test('a missing legacy decision snapshot cannot infer intent from the sole retained provenance', async (t) => {
  for (const evidence of [{ value: null }, { value: null, snapshotId: randomUUID() }, {}])
    await t.test(JSON.stringify(evidence), async (t) => {
      const f = await mixedIntentRollout(t),
        rowsBefore = structuredClone(f.graph.assignments.get(f.tenant.id + ':' + f.appId)),
        writesBefore = f.graph.writes.length;
      for (const rollout of f.store.all('rollout', f.tenant.id))
        f.store.remove('rollout', rollout.id, f.tenant.id);
      f.store.put('job', {
        tenantId: f.tenant.id,
        kind: 'assign',
        status: 'succeeded',
        payload: { inheritancePlan: { assignments: [structuredClone(f.available)] } },
        result: { appId: f.appId },
        finishedAt: new Date().toISOString(),
      });
      f.store.put('desiredConfiguration', {
        id: f.tenant.id + ':' + f.appId,
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        appId: f.appId,
        revision: 1,
        fields: {
          [f.legacyKey]: { ...evidence, owner: 'customer', source: 'reviewed customer choice' },
        },
      });
      const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator');
      assert.equal(snapshot.diff.find((d) => d.key === f.legacyKey)?.status, 'unavailable');
      assert.equal(
        snapshot.diff.find((d) => d.key === f.legacyKey + ':available')?.status,
        'in sync',
      );
      assert.equal(
        snapshot.diff.find((d) => d.key === f.legacyKey + ':required')?.status,
        'unmanaged',
      );
      await assert.rejects(
        f.plan([{ key: f.legacyKey, action: 'restore-desired' }]),
        /available field/,
      );
      assert.deepEqual(f.graph.assignments.get(f.tenant.id + ':' + f.appId), rowsBefore);
      assert.equal(f.graph.writes.length, writesBefore);
    });
});

test('restoring a missing Required exclusion creates it without repurposing the Available assignment', async (t) => {
  const f = await mixedIntentRollout(t),
    availableBefore = structuredClone(f.available),
    appKey = f.tenant.id + ':' + f.appId;
  f.graph.assignments.set(
    appKey,
    f.graph.assignments.get(appKey).filter((r) => r.id !== f.required.id),
  );
  const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator');
  assert.equal(snapshot.diff.find((d) => d.key === f.legacyKey + ':required')?.status, 'removed');
  const plan = await f.plan([{ key: f.legacyKey + ':required', action: 'restore-desired' }]),
    result = await f.run(plan);
  assert.equal(result.status, 'completed', result.error);
  const rows = f.graph.assignments.get(appKey);
  assert.deepEqual(
    rows.find((r) => r.id === f.available.id),
    availableBefore,
  );
  assert.equal(rows.filter((r) => r.target.groupId === f.excluded).length, 2);
});

test('a new intent-specific customer choice supersedes its legacy exclusion alias', async (t) => {
  const f = await mixedIntentRollout(t),
    value = {
      intent: 'required',
      target: f.required.target,
      settings: { notifications: 'hideAll' },
    };
  f.store.put('desiredConfiguration', {
    id: f.tenant.id + ':' + f.appId,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: f.appId,
    revision: 1,
    fields: { [f.legacyKey]: { value, owner: 'customer', source: 'reviewed customer choice' } },
  });
  const plan = await f.plan([{ key: f.legacyKey + ':required', action: 'adopt-live' }]),
    result = await f.run(plan);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(
    f.service.desired(f.tenant, f.appId).fields[f.legacyKey + ':required']?.value.settings
      .notifications,
    'showAll',
  );
  assert.equal(
    f.service.desired(f.tenant, f.appId).fields[f.legacyKey + ':available']?.value.intent,
    'available',
  );
  assert.equal(
    f.store.get('desiredConfiguration', f.tenant.id + ':' + f.appId).fields[f.legacyKey].value
      .settings.notifications,
    'hideAll',
  );
});

test('ring provenance captures actual app-wide exclusions without false timing drift', async (t) => {
  const f = desiredFixture();
  t.after(() => f.store.close());
  const excluded = randomUUID(),
    worker = new Worker(f.store, f.graph, '', '');
  f.store.put('rollout', {
    tenantId: f.tenant.id,
    appId: f.appId,
    recipeId: f.recipe.id,
    status: 'active',
    createdAt: new Date().toISOString(),
    rings: [
      {
        name: 'Pilot',
        status: 'pending',
        intent: 'required',
        target: 'groups',
        groupIds: [randomUUID()],
        excludeGroupIds: [],
        delayHours: 0,
        requireApproval: false,
        availabilityDays: 1,
        deadlineDays: 1,
      },
      {
        name: 'Broad',
        status: 'pending',
        intent: 'required',
        target: 'groups',
        groupIds: [randomUUID()],
        excludeGroupIds: [excluded],
        delayHours: 0,
        requireApproval: false,
        availabilityDays: 2,
        deadlineDays: 3,
      },
    ],
  });
  await worker.rings();
  let snapshot = await f.service.inspect(f.tenant, f.appId, 'operator');
  const exclusionKey =
    'assignment:' +
    encodeURIComponent('#microsoft.graph.exclusionGroupAssignmentTarget') +
    ':' +
    excluded +
    ':required';
  assert.ok(snapshot.desired.fields[exclusionKey]);
  assert.equal(snapshot.desired.fields[exclusionKey].value.settings.installTimeSettings, undefined);
  assert.deepEqual(
    snapshot.diff.filter((d) => d.key.startsWith('assignment:')).map((d) => d.status),
    ['in sync', 'in sync'],
  );
  await worker.rings();
  assert.equal(f.store.all('rollout')[0].status, 'completed');
  snapshot = await f.service.inspect(f.tenant, f.appId, 'operator');
  assert.deepEqual(
    snapshot.diff.filter((d) => d.key.startsWith('assignment:')).map((d) => d.status),
    ['in sync', 'in sync', 'in sync'],
  );
});

test('superseded ring provenance owns only its recorded assignments', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = desiredFixture();
  t.after(() => f.store.close());
  const at = new Date().toISOString();
  const groupId = randomUUID(),
    unwritten = randomUUID();
  const stage = {
    name: 'Pilot',
    status: 'superseded',
    target: 'groups',
    intent: 'required',
    groupIds: [groupId, unwritten],
    assignmentStartedAt: at,
  };
  const captured = { ...assignmentBody(groupId, stage), id: randomUUID() };
  f.graph.assignments.set(`${f.tenant.id}:${f.appId}`, [structuredClone(captured)]);
  f.store.put('rollout', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: f.appId,
    recipeId: f.recipe.id,
    status: 'completed',
    createdAt: at,
    rings: [],
    supersededRings: [
      { ...stage, assignmentSnapshots: [captured] },
      { ...stage, groupIds: [unwritten] },
    ],
  });
  const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator');
  const key = (id) => 'assignment:' + encodeURIComponent(captured.target['@odata.type']) + ':' + id;
  const row = snapshot.diff.find((entry) => entry.key === key(groupId));
  assert.equal(row?.managed, true);
  assert.equal(row?.status, 'in sync');
  assert.equal(snapshot.desired.fields[key(groupId)].source, 'superseded ring');
  assert.equal(snapshot.desired.fields[key(unwritten)], undefined);
});

test('All Users is captured as a distinct desired target and can be validated without a group ID', () => {
  const f = desiredFixture();
  try {
    const policy = directAssignmentSchema.parse({ target: 'allUsers', intent: 'available' }),
      at = new Date().toISOString(),
      row = assignmentBody(null, policy, false, new Date(at)),
      key = 'assignment:' + encodeURIComponent(row.target['@odata.type']) + ':*';
    f.service.validateValue(f.tenant, f.appId, key, {
      intent: row.intent,
      target: row.target,
      settings: { notifications: row.settings.notifications },
    });
    f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'assign',
      status: 'succeeded',
      payload: { assignment: policy, assignmentAt: at },
      result: { appId: f.appId },
      finishedAt: at,
    });
    assert.equal(
      f.service.desired(f.tenant, f.appId).fields[key].value.target['@odata.type'],
      '#microsoft.graph.allLicensedUsersAssignmentTarget',
    );
    assert.throws(
      () =>
        f.service.validateValue(f.tenant, f.appId, key, {
          intent: row.intent,
          target: { ...row.target, groupId: randomUUID() },
          settings: { notifications: row.settings.notifications },
        }),
      /cannot specify/,
    );
  } finally {
    f.store.close();
  }
});

test('expired unstarted plans release lifecycle ownership while uncertain writes remain protected', async () => {
  const f = desiredFixture();
  try {
    f.app.installExperience.deviceRestartBehavior = 'force';
    const plan = await f.plan([{ key: 'app.restartBehavior', action: 'restore-desired' }]);
    f.store.put('desiredPlan', { ...plan, expiresAt: '2000-01-01T00:00:00Z' });
    assert.equal(f.service.activeReferences(f.tenant.id).length, 0);
    assert.equal(f.service.view(f.tenant, f.appId).plans[0].status, 'expired');
    f.service.assertAvailable(f.tenant.id, f.appId, f.recipe.id);
    f.store.put('desiredPlan', { ...plan, status: 'partial', expiresAt: '2000-01-01T00:00:00Z' });
    assert.throws(() => f.service.assertAvailable(f.tenant.id, f.appId, f.recipe.id), /owns/);
  } finally {
    f.store.close();
  }
});

test('profile restore honors the shared known-EXE preflight before local mutation', async () => {
  const f = desiredFixture();
  try {
    f.store.put('enrollment', {
      id: 'preflight',
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      desiredRecipe: { ...f.recipe, installArgs: '' },
      overrides: [],
      fieldOwnership: { installArgs: { owner: 'shared' } },
    });
    f.store.put('recipe', { ...f.recipe, installArgs: '/S' });
    f.store.put('release', {
      id: f.tenant.id + ':' + f.recipe.id,
      tenantId: f.tenant.id,
      type: 'exe',
    });
    const plan = await f.plan([{ key: 'profile:installArgs', action: 'restore-desired' }]),
      result = await f.run(plan);
    assert.equal(result.status, 'partial');
    assert.match(result.error, /Recipe needs configuration/);
    assert.equal(f.store.get('recipe', f.recipe.id).installArgs, '/S');
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('assignment jobs persist their original execution date for provenance and retries', () => {
  const f = desiredFixture();
  try {
    const worker = new Worker(f.store, f.graph, '.', '.'),
      date = '2026-09-12T10:00:00Z',
      job = worker.enqueue(
        'assign',
        f.tenant.id,
        { recipeId: f.recipe.id, assignment: {} },
        'operator',
      ),
      retry = worker.enqueue(
        'assign',
        f.tenant.id,
        { ...job.payload, assignmentAt: date },
        'operator',
      );
    assert.ok(Number.isFinite(Date.parse(job.payload.assignmentAt)));
    assert.equal(retry.payload.assignmentAt, date);
  } finally {
    f.store.close();
  }
});

test('latest saved snapshot uses collection order rather than random record IDs', async () => {
  const f = desiredFixture();
  try {
    const snapshot = await f.service.inspect(f.tenant, f.appId, 'viewer');
    f.store.put('desiredSnapshot', {
      ...snapshot,
      id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      createdAt: '2020-01-01T00:00:00Z',
    });
    f.store.put('desiredSnapshot', {
      ...snapshot,
      id: '00000000-0000-4000-8000-000000000000',
      createdAt: '2030-01-01T00:00:00Z',
    });
    assert.equal(
      f.service.view(f.tenant, f.appId).snapshot.id,
      '00000000-0000-4000-8000-000000000000',
    );
  } finally {
    f.store.close();
  }
});

test('portable imports reject target mismatch, unpaired filters and arbitrary Graph properties', async () => {
  const f = desiredFixture();
  try {
    const group = randomUUID(),
      value = {
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: group },
        settings: { notifications: 'showAll' },
      },
      key = 'assignment:' + encodeURIComponent(value.target['@odata.type']) + ':' + group;
    f.service.validateValue(f.tenant, f.appId, key, value);
    assert.throws(
      () =>
        f.service.validateValue(f.tenant, f.appId, key, {
          ...value,
          target: { ...value.target, groupId: randomUUID() },
        }),
      /reviewed target/,
    );
    assert.throws(
      () =>
        f.service.validateValue(f.tenant, f.appId, key, {
          ...value,
          target: { ...value.target, deviceAndAppManagementAssignmentFilterId: randomUUID() },
        }),
      /filter/,
    );
    assert.throws(() =>
      f.service.validateValue(f.tenant, f.appId, key, { ...value, '@odata.bind': 'unreviewed' }),
    );
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('drift collection is read-only and equivalent ordered Graph data produces the same revision', async () => {
  const f = desiredFixture();
  try {
    f.app.installExperience.deviceRestartBehavior = 'force';
    const a = await f.service.inspect(f.tenant, f.appId, 'viewer');
    assert.equal(a.diff.find((d) => d.key === 'app.restartBehavior').status, 'changed');
    assert.equal(a.live.raw, undefined);
    const desired = a.desired.revision;
    f.app.returnCodes.reverse();
    f.app.roleScopeTagIds.reverse();
    const b = await f.service.inspect(f.tenant, f.appId, 'viewer');
    assert.equal(a.live.remoteRevision, b.live.remoteRevision);
    assert.equal(b.desired.revision, desired);
    assert.equal(f.store.all('desiredConfiguration').length, 0);
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('restore writes the reviewed property and preserves unowned properties; replay creates no additional writes', async () => {
  const f = desiredFixture();
  try {
    f.app.installExperience.deviceRestartBehavior = 'force';
    const plan = await f.plan([{ key: 'app.restartBehavior', action: 'restore-desired' }]),
      result = await f.run(plan);
    assert.equal(result.status, 'completed', result.error);
    assert.equal(f.app.installExperience.deviceRestartBehavior, 'basedOnReturnCode');
    assert.equal(f.app.installExperience.runAsAccount, 'system');
    assert.equal(f.app.privateUnownedProperty, 'retain');
    await f.run(plan);
    assert.equal(f.graph.writes.length, 1);
  } finally {
    f.store.close();
  }
});

test('external edits after review reject stale plans and missing permissions stay unknown', async () => {
  const f = desiredFixture();
  try {
    f.app.installExperience.deviceRestartBehavior = 'force';
    const plan = await f.plan([{ key: 'app.restartBehavior', action: 'restore-desired' }]);
    f.app.allowAvailableUninstall = true;
    assert.equal((await f.run(plan)).status, 'partial');
    assert.equal(f.graph.writes.length, 0);
    f.service.cancel(f.tenant, plan.id, 'operator');
    f.graph.permissions.add('categories');
    const snapshot = await f.service.inspect(f.tenant, f.appId, 'viewer');
    assert.equal(snapshot.live.unavailable.categories.status, 403);
    assert.equal(f.store.all('desiredConfiguration').length, 0);
  } finally {
    f.store.close();
  }
});

test('uncertain accepted writes reconcile after service restart without a second write', async () => {
  const f = desiredFixture();
  try {
    f.app.installExperience.deviceRestartBehavior = 'force';
    const plan = await f.plan([{ key: 'app.restartBehavior', action: 'restore-desired' }]);
    f.graph.failAfterWrite = 1;
    let result = await f.run(plan);
    assert.equal(result.status, 'partial');
    assert.equal(f.graph.writes.length, 1);
    f.graph.failAfterWrite = 0;
    result = await f.run(plan);
    assert.equal(result.status, 'completed', result.error);
    assert.equal(f.graph.writes.length, 1);
  } finally {
    f.store.close();
  }
});

test('cancellation or revocation during token preparation stops every remote write', async () => {
  for (const mode of ['cancel', 'directory', 'identity']) {
    const f = desiredFixture();
    try {
      f.app.installExperience.deviceRestartBehavior = 'force';
      const plan = await f.plan([{ key: 'app.restartBehavior', action: 'restore-desired' }]);
      let revoked = false;
      f.service.options.beforeWrite = () => {
        if (revoked) throw Error('Automation identity revoked');
      };
      f.graph.beforeMutation = () => {
        if (mode === 'cancel') f.service.cancel(f.tenant, plan.id, 'operator');
        if (mode === 'directory') f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
        if (mode === 'identity') revoked = true;
      };
      const result = await f.run(plan);
      assert.equal(result.status, mode === 'cancel' ? 'cancelled' : 'partial');
      assert.equal(f.graph.writes.length, 0);
      assert.equal(f.app.installExperience.deviceRestartBehavior, 'force');
    } finally {
      f.store.close();
    }
  }
});

test('adopt-live records an explicit customer choice and leave-unmanaged stops drift without changing Intune', async () => {
  const f = desiredFixture();
  try {
    f.app.installExperience.deviceRestartBehavior = 'force';
    let plan = await f.plan([{ key: 'app.restartBehavior', action: 'adopt-live' }]);
    assert.equal((await f.run(plan)).status, 'completed');
    let snapshot = await f.service.inspect(f.tenant, f.appId, 'viewer');
    assert.equal(snapshot.diff.find((d) => d.key === 'app.restartBehavior').status, 'in sync');
    assert.equal(snapshot.desired.fields['app.restartBehavior'].owner, 'customer');
    plan = await f.plan([{ key: 'app.restartBehavior', action: 'leave-unmanaged' }]);
    assert.equal((await f.run(plan)).status, 'completed');
    f.app.installExperience.deviceRestartBehavior = 'suppress';
    snapshot = await f.service.inspect(f.tenant, f.appId, 'viewer');
    assert.equal(snapshot.diff.find((d) => d.key === 'app.restartBehavior').status, 'unmanaged');
    assert.equal(f.graph.writes.length, 0);
    assert.ok(f.store.events(f.tenant.id).some((e) => e.action === 'desired.field.chosen'));
  } finally {
    f.store.close();
  }
});

test('category, scope tag and ESP restore preserve unrelated customer membership', async () => {
  const f = desiredFixture();
  try {
    await f.worker.intuneConfiguration.save(
      f.tenant,
      f.recipe.id,
      { categoryIds: ['category-one'], scopeTagIds: ['7'], espProfileIds: ['esp-one'] },
      'operator',
    );
    f.graph.appCategories.set(f.tenant.id + ':' + f.appId, ['category-other']);
    f.app.roleScopeTagIds.push('8');
    const plan = await f.plan(
        ['category:category-one', 'scopeTag:7', 'esp:esp-one'].map((key) => ({
          key,
          action: 'restore-desired',
        })),
      ),
      result = await f.run(plan);
    assert.equal(result.status, 'completed', result.error);
    assert.deepEqual(f.graph.appCategories.get(f.tenant.id + ':' + f.appId).sort(), [
      'category-one',
      'category-other',
    ]);
    assert.deepEqual(f.app.roleScopeTagIds.sort(), ['0', '7', '8']);
    assert.ok(f.graph.profiles.get('esp-one').selectedMobileAppIds.includes('unrelated-app'));
    assert.ok(f.graph.profiles.get('esp-one').selectedMobileAppIds.includes(f.appId));
  } finally {
    f.store.close();
  }
});

test('customer override detection and adoption preserve the immutable shared baseline and delivery status', async () => {
  const f = desiredFixture();
  try {
    const desiredRecipe = { ...f.recipe, installArgs: 'SHARED=1' };
    f.store.put('enrollment', {
      id: 'enrollment-one',
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      desiredRecipe,
      desiredLibraryRevision: 4,
      overrides: [],
      fieldOwnership: { installArgs: { owner: 'shared', sourceRevision: 4 } },
      status: 'completed',
      deliveryStage: 'rollout',
      appliedConfigurationRevision: 4,
    });
    f.store.put('recipe', { ...f.recipe, installArgs: 'CUSTOMER=1' });
    const baseline = configurationHash(desiredRecipe),
      plan = await f.plan([{ key: 'profile:installArgs', action: 'adopt-live' }]);
    assert.equal((await f.run(plan)).status, 'completed');
    const enrollment = f.store.get('enrollment', 'enrollment-one');
    assert.equal(configurationHash(enrollment.desiredRecipe), baseline);
    assert.equal(enrollment.overrides[0].after, 'CUSTOMER=1');
    assert.equal(enrollment.deliveryStage, 'rollout');
    assert.equal(enrollment.appliedConfigurationRevision, 4);
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('portable desired export redacts private arguments and import requires explicit customer bindings', async () => {
  const f = desiredFixture();
  try {
    f.store.put('enrollment', {
      id: 'enrollment-one',
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      desiredRecipe: { ...f.recipe, installArgs: 'SECRET=fixture-only' },
      desiredLibraryRevision: 1,
      overrides: [],
      fieldOwnership: { installArgs: { owner: 'shared' } },
    });
    await f.worker.intuneConfiguration.save(
      f.tenant,
      f.recipe.id,
      { categoryIds: ['category-one'] },
      'operator',
    );
    const document = f.service.exportPortable(f.tenant, f.appId),
      text = JSON.stringify(document);
    assert.equal(text.includes('SECRET='), false);
    assert.equal(text.includes('category-one'), false);
    assert.equal(text.includes(f.tenant.id + ':'), false);
    const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator'),
      input = {
        document,
        mappings: {},
        snapshotId: snapshot.id,
        expectedDesiredRevision: snapshot.desired.revision,
        reason: 'Reviewed portable import',
      };
    await assert.rejects(
      f.service.previewPortable(f.tenant, f.appId, input, 'operator'),
      /mapping/,
    );
    for (const ref of document.references)
      input.mappings[ref.reference] =
        ref.kind === 'profileValue' ? f.recipe[ref.field.slice('profile:'.length)] : 'category-one';
    const plan = await f.service.previewPortable(f.tenant, f.appId, input, 'operator');
    assert.equal(plan.portableImport, true);
    const result = await f.run(plan);
    assert.equal(result.status, 'completed', result.error);
    assert.equal(f.graph.writes.length, 0);
    assert.ok(f.store.all('desiredConfiguration').length);
  } finally {
    f.store.close();
  }
});

test('owned dependencies restore their mode while preserving supersedence and unrelated dependencies', async () => {
  const f = desiredFixture();
  try {
    const dep = randomUUID(),
      other = randomUUID(),
      sup = randomUUID();
    for (const id of [dep, other, sup]) f.graph.apps.set(f.tenant.id + ':' + id, { ...f.app, id });
    const rows = [
      {
        '@odata.type': '#microsoft.graph.mobileAppDependency',
        targetId: dep,
        sourceId: f.appId,
        targetType: 'child',
        dependencyType: 'autoInstall',
      },
      {
        '@odata.type': '#microsoft.graph.mobileAppDependency',
        targetId: other,
        sourceId: f.appId,
        targetType: 'child',
        dependencyType: 'detect',
      },
      {
        '@odata.type': '#microsoft.graph.mobileAppSupersedence',
        targetId: sup,
        sourceId: f.appId,
        targetType: 'child',
        supersedenceType: 'update',
      },
    ];
    f.graph.relationships.set(f.tenant.id + ':' + f.appId, rows);
    let plan = await f.plan([{ key: 'dependency:' + dep, action: 'adopt-live' }]);
    assert.equal((await f.run(plan)).status, 'completed');
    rows[0].dependencyType = 'detect';
    plan = await f.plan([{ key: 'dependency:' + dep, action: 'restore-desired' }]);
    const result = await f.run(plan);
    assert.equal(result.status, 'completed', result.error);
    const after = f.graph.relationships.get(f.tenant.id + ':' + f.appId);
    assert.equal(after.find((r) => r.targetId === dep).dependencyType, 'autoInstall');
    assert.equal(after.find((r) => r.targetId === other).dependencyType, 'detect');
    assert.equal(after.find((r) => r.targetId === sup).supersedenceType, 'update');
  } finally {
    f.store.close();
  }
});

test('completed assignment provenance detects filter changes and restores only the selected target', async () => {
  const f = desiredFixture();
  try {
    const groupId = randomUUID(),
      filterId = randomUUID(),
      assignment = directAssignmentSchema.parse({
        target: 'groups',
        groupIds: [groupId],
        intent: 'required',
        filter: { id: filterId, mode: 'include' },
        deadlineDays: 2,
      }),
      at = new Date().toISOString(),
      row = { id: randomUUID(), ...assignmentBody(groupId, assignment, false, new Date(at)) },
      external = {
        id: randomUUID(),
        ...assignmentBody(randomUUID(), assignment, false, new Date(at)),
      };
    row.settings.unownedVendorSetting = 'retain';
    f.graph.assignments.set(f.tenant.id + ':' + f.appId, [row, external]);
    f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'assign',
      status: 'succeeded',
      payload: { recipeId: f.recipe.id, assignment, assignmentAt: at },
      result: { appId: f.appId },
    });
    row.target.deviceAndAppManagementAssignmentFilterId = randomUUID();
    const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator'),
      changed = snapshot.diff.find((d) => d.key.startsWith('assignment:') && d.managed);
    assert.equal(changed.status, 'changed');
    const plan = await f.plan([{ key: changed.key, action: 'restore-desired' }]),
      result = await f.run(plan);
    assert.equal(result.status, 'completed', result.error);
    assert.equal(row.target.deviceAndAppManagementAssignmentFilterId, filterId);
    assert.equal(row.settings.unownedVendorSetting, 'retain');
    assert.equal(f.graph.assignments.get(f.tenant.id + ':' + f.appId).length, 2);
  } finally {
    f.store.close();
  }
});

test('missing app detection never recreates the deployment and can release field ownership', async () => {
  const f = desiredFixture();
  try {
    f.graph.apps.delete(f.tenant.id + ':' + f.appId);
    const snapshot = await f.service.inspect(f.tenant, f.appId, 'viewer');
    assert.equal(snapshot.live.unavailable.app.status, 404);
    const key = 'app.restartBehavior';
    await assert.rejects(f.plan([{ key, action: 'restore-desired' }]), /available field/);
    const plan = await f.plan([{ key, action: 'leave-unmanaged' }]),
      result = await f.run(plan);
    assert.equal(result.status, 'completed', result.error);
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('partial multi-field plans retain completed steps and local restores checkpoint atomically', async () => {
  const f = desiredFixture();
  try {
    f.store.put('enrollment', {
      id: 'enrollment-one',
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      desiredRecipe: { ...f.recipe, installArgs: 'SHARED' },
      desiredLibraryRevision: 1,
      overrides: [],
      fieldOwnership: { installArgs: { owner: 'shared' } },
    });
    f.app.installExperience.deviceRestartBehavior = 'force';
    const plan = await f.plan([
      { key: 'profile:installArgs', action: 'restore-desired' },
      { key: 'app.restartBehavior', action: 'restore-desired' },
    ]);
    f.graph.failAfterWrite = 1;
    let result = await f.run(plan);
    assert.equal(result.status, 'partial');
    assert.equal(result.steps[0].status, 'completed');
    assert.equal(f.store.get('recipe', f.recipe.id).installArgs, 'SHARED');
    f.graph.failAfterWrite = 0;
    result = await f.run(plan);
    assert.equal(result.status, 'completed', result.error);
    assert.equal(f.graph.writes.length, 1);
  } finally {
    f.store.close();
  }
});

test('a competing edit during the first write is never adopted as the baseline for the next step', async () => {
  const f = desiredFixture();
  try {
    f.app.installExperience.deviceRestartBehavior = 'force';
    f.app.returnCodes = f.app.returnCodes.map((r) =>
      r.returnCode === 3010 ? { ...r, type: 'success' } : r,
    );
    const plan = await f.plan([
      { key: 'app.restartBehavior', action: 'restore-desired' },
      { key: 'app.returnCodes', action: 'restore-desired' },
    ]);
    f.graph.beforeMutation = () => {
      f.app.returnCodes = f.app.returnCodes.map((r) =>
        r.returnCode === 3010 ? { ...r, type: 'hardReboot' } : r,
      );
    };
    let result = await f.run(plan);
    assert.equal(result.status, 'partial');
    assert.match(result.error, /Unrelated live configuration/);
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.app.returnCodes.find((r) => r.returnCode === 3010).type, 'hardReboot');
    f.graph.beforeMutation = null;
    result = await f.run(plan);
    assert.equal(result.status, 'partial');
    assert.equal(f.graph.writes.length, 1);
    assert.equal(result.steps[1].status, 'pending');
  } finally {
    f.store.close();
  }
});

test('execution lease expiry during token acquisition blocks a write and requires a new reviewed plan', async () => {
  const f = desiredFixture();
  try {
    f.app.installExperience.deviceRestartBehavior = 'force';
    const plan = await f.plan([{ key: 'app.restartBehavior', action: 'restore-desired' }]);
    f.graph.beforeMutation = () =>
      f.store.put('desiredPlan', {
        ...f.store.get('desiredPlan', plan.id),
        executionExpiresAt: '2000-01-01T00:00:00Z',
      });
    const result = await f.run(plan);
    assert.equal(result.status, 'partial');
    assert.match(result.error, /expired/);
    assert.equal(f.graph.writes.length, 0);
    assert.throws(
      () => f.service.start(f.tenant, plan.id, { revision: plan.revision }, 'operator'),
      /expired/,
    );
  } finally {
    f.store.close();
  }
});

test('desired ESP changes refuse All mode and preserve the last selected app', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = desiredFixture();
  t.after(() => f.store.close());
  const key = 'esp:esp-one',
    choices = [{ key, action: 'restore-desired' }];
  const profile = f.graph.profiles.get('esp-one');
  await f.worker.intuneConfiguration.save(
    f.tenant,
    f.recipe.id,
    { espProfileIds: ['esp-one'] },
    'operator',
  );
  profile.selectedMobileAppIds = [];
  await assert.rejects(f.plan(choices), /blocks on all apps/i);
  profile.selectedMobileAppIds = [f.appId];
  f.store.put('desiredConfiguration', {
    id: f.tenant.id + ':' + f.appId,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    fields: { [key]: { value: false, owner: 'customer' } },
  });
  await assert.rejects(f.plan(choices), /last selected app.*Intune/i);
  assert.deepEqual(profile.selectedMobileAppIds, [f.appId]);
  profile.selectedMobileAppIds = [f.appId, f.appId];
  await assert.rejects(f.plan(choices), /last selected app.*Intune/i);
  assert.deepEqual(profile.selectedMobileAppIds, [f.appId, f.appId]);
  assert.equal(f.graph.writes.length, 0);
});

test('Graph default assignment settings and filter placeholders compare in sync', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = desiredFixture();
  t.after(() => f.store.close());
  const groupId = randomUUID(),
    key = 'assignment:%23microsoft.graph.groupAssignmentTarget:' + groupId,
    desired = {
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId },
      settings: { notifications: 'showAll' },
    };
  f.store.put('desiredConfiguration', {
    id: f.tenant.id + ':' + f.appId,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    fields: { [key]: { value: desired, owner: 'customer' } },
  });
  const row = { ...structuredClone(desired), id: randomUUID() };
  row.target.deviceAndAppManagementAssignmentFilterId = '00000000-0000-0000-0000-000000000000';
  row.target.deviceAndAppManagementAssignmentFilterType = 'none';
  Object.assign(row.settings, {
    deliveryOptimizationPriority: 'notConfigured',
    installTimeSettings: { useLocalTime: false, deadlineDateTime: null },
    restartSettings: null,
  });
  f.graph.assignments.get(f.tenant.id + ':' + f.appId).push(row);
  const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator');
  assert.equal(snapshot.diff.find((d) => d.key === key).status, 'in sync');
  row.settings.notifications = 'hideAll';
  assert.equal(
    (await f.service.inspect(f.tenant, f.appId, 'operator')).diff.find((d) => d.key === key).status,
    'changed',
  );
});

test('restoring an explicitly configured Graph default sends the reviewed value', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = desiredFixture();
  t.after(() => f.store.close());
  const groupId = randomUUID(),
    key = 'assignment:%23microsoft.graph.groupAssignmentTarget:' + groupId;
  const value = {
    intent: 'required',
    target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId },
    settings: { notifications: 'showAll', deliveryOptimizationPriority: 'notConfigured' },
  };
  f.store.put('desiredConfiguration', {
    id: f.tenant.id + ':' + f.appId,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    fields: { [key]: { value, owner: 'customer' } },
  });
  const row = { ...structuredClone(value), id: randomUUID() };
  row.settings.deliveryOptimizationPriority = 'foreground';
  f.graph.assignments.get(f.tenant.id + ':' + f.appId).push(row);
  const plan = await f.plan([{ key, action: 'restore-desired' }]);
  const result = await f.run(plan);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(row.settings.deliveryOptimizationPriority, 'notConfigured');
});
