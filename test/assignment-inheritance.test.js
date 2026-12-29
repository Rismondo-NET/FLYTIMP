import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { revisionHash } from '../server/package-revisions.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { fixturePublicationScripts } from './fake-deployment-graph.js';
import {
  AssignmentInheritance,
  inheritedAssignments,
  comparisonAssignments,
  inheritanceTargets,
  fixedCompanionTargets,
} from '../server/assignment-inheritance.js';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { protectionReasons } from '../server/retention-recovery.js';
import { Graph } from '../server/graph.js';
import { Store } from '../server/store.js';
import { Worker, selectQueuedJob } from '../server/worker.js';
import { Deployment } from '../server/deployment.js';
import { join } from 'node:path';
import { Attention, jobAttentionResolutions, jobAttentionState } from '../server/attention.js';
import { Notifications } from '../server/notifications.js';
import { notificationFixture, notificationConfigFixture } from './notifications-fixture.js';

const allUsers = { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' };
test('a saved fixed companion without excludeGroupIds still generates only its included assignment', () => {
  const groupId = randomUUID();
  const choice = JSON.parse(JSON.stringify({ mode: 'groups', groupIds: [groupId] }));
  assert.deepEqual(
    fixedCompanionTargets(choice).map(({ intent, target }) => ({ intent, target })),
    [
      {
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId },
      },
    ],
  );
});

test('fixed companion exclusions use the same Required assignment rows as excluded Available groups', () => {
  const groupId = randomUUID();
  const rows = fixedCompanionTargets({
    mode: 'allUsers',
    excludeGroupIds: [groupId],
  });
  const exclusion = {
    '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
    groupId,
  };
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.intent === 'required'));
  assert.deepEqual(rows.find((row) => !row.target.groupId).target, allUsers);
  assert.deepEqual(rows.find((row) => row.target.groupId === groupId).target, exclusion);
});
const graphNullSettings = {
  '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
  notifications: 'showAll',
  restartSettings: null,
  installTimeSettings: null,
  deliveryOptimizationPriority: 'notConfigured',
  autoUpdateSettings: null,
};
async function fixture(behavior = 'preserve', options = {}) {
  let clock = Date.parse('2026-10-08T12:00:00Z');
  const now = () => clock;
  const f = await packageRevisionFixture({ now });
  f.publication = f.store.put('publication', {
    ...f.publication,
    version: '1.0',
    updatesOnly: false,
  });
  const app = f.graph.add(f.tenant.id, randomUUID(), 'Next version');
  app.committedContentVersion = '1';
  const destination = f.store.put('publication', {
    ...f.publication,
    id: randomUUID(),
    appId: app.id,
    version: '2.0',
    updatesOnly: behavior === 'updateOnly',
  });
  const service = new AssignmentInheritance(f.store, f.worker, {
    now,
    sleep: async (ms) => {
      clock += ms;
    },
    ...options,
  });
  f.worker.assignmentInheritance = service;
  const settings = {
    ...(await service.configure(f.tenant, f.recipe.id, {
      inheritFromPublicationId: f.publication.id,
      inheritanceRevision: (await service.snapshot(f.tenant, f.recipe.id, f.publication.id))
        .revision,
      inheritanceBehavior: behavior,
    })),
  };
  f.store.put('subscription', {
    id: f.tenant.id + ':' + f.recipe.id,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    assignmentMode: 'inherit',
    ...settings,
  });
  const original = f.graph.request;
  f.graph.request = async (t, path, method = 'GET', body, options = {}) => {
    if (path.endsWith('/assign') && method === 'POST') {
      await options.beforeWrite?.();
      await options.afterAssignmentGuard?.();
      options.finalGuard?.();
      options.onDispatch?.();
      const id = path.split('/').at(-2);
      f.graph.writes.push({ id, body });
      f.graph.assignments.set(
        t.id + ':' + id,
        body.mobileAppAssignments.map((a) => ({ ...structuredClone(a), id: randomUUID() })),
      );
      return {};
    }
    return original(t, path, method, body, options);
  };
  const payload = {
    recipeId: f.recipe.id,
    publicationId: destination.id,
    automatic: true,
    inheritance: {
      sourcePublicationId: f.publication.id,
      policyId: settings.inheritancePolicyId,
      directoryId: f.tenant.directoryId,
      updatesOnly: behavior === 'updateOnly',
      behavior,
    },
  };
  return {
    ...f,
    service,
    destination,
    payload,
    now,
    advance: (ms) => {
      clock += ms;
    },
    queue: () => f.worker.enqueue('assign', f.tenant.id, payload, 'automatic'),
    sourceRows: () => f.graph.assignments.get(f.tenant.id + ':' + f.app.id),
    destRows: () => f.graph.assignments.get(f.tenant.id + ':' + app.id) || [],
  };
}
for (const behavior of ['preserve', 'updateOnly'])
  test(`inheritance keeps installation requirements and version-specific detection for ${behavior}`, async (t) => {
    const f = await fixture(behavior);
    t.after(() => f.store.close());
    const sourceRule = {
      '@odata.type': '#microsoft.graph.win32LobAppRegistryRequirement',
      keyPath: 'HKEY_LOCAL_MACHINE\\Software\\Fixture',
      detectionType: 'exists',
    };
    const targetRule = {
      '@odata.type': '#microsoft.graph.win32LobAppFileSystemRequirement',
      path: 'C:/Fixture',
      fileOrFolderName: 'service.exe',
      detectionType: 'exists',
    };
    f.app.requirementRules = [sourceRule];
    const target = f.graph.appsByTenant.get(f.tenant.id + ':' + f.destination.appId);
    target.requirementRules = [targetRule];
    target.detectionRules = [{ displayName: 'New detection' }];
    const job = f.queue();
    await f.worker.run(job);
    const saved = f.store.get('job', job.id);
    assert.equal(saved.status, 'succeeded', saved.error);
    assert.deepEqual(
      target.requirementRules,
      behavior === 'preserve' ? [targetRule, sourceRule] : [targetRule],
    );
    assert.deepEqual(target.detectionRules, [{ displayName: 'New detection' }]);
    assert.deepEqual(
      f.graph.writes.map((w) => Object.keys(w.body).includes('requirementRules')),
      behavior === 'preserve' ? [true, false] : [false],
    );
  });

for (const change of [
  'destination identity',
  'new source requirement',
  'unreadable target requirements',
])
  test(`inheritance stops before assignment after a late change to ${change}`, async (t) => {
    const f = await fixture();
    t.after(() => f.store.close());
    const job = f.queue();
    if (change === 'destination identity') {
      f.graph.validateGroups = async () => {
        f.store.put('publication', { ...f.destination, appId: randomUUID() });
      };
    } else {
      const request = f.graph.request.bind(f.graph);
      f.graph.request = (tenant, path, method, body, options) => {
        if (method === 'POST' && path.endsWith('/assign')) {
          const prior = options.afterAssignmentGuard;
          options = {
            ...options,
            afterAssignmentGuard: async () => {
              if (change === 'new source requirement')
                f.app.requirementRules = [
                  {
                    '@odata.type': '#microsoft.graph.win32LobAppRegistryRequirement',
                    keyPath: 'HKEY_LOCAL_MACHINE\\Software\\Fixture',
                    detectionType: 'exists',
                  },
                ];
              else
                delete f.graph.appsByTenant.get(f.tenant.id + ':' + f.destination.appId)
                  .requirementRules;
              await prior();
            },
          };
        }
        return request(tenant, path, method, body, options);
      };
    }
    await assert.rejects(
      f.service.runAssign(f.tenant, job),
      /identity changed|requirements changed|full installation requirement/i,
    );
    assert.deepEqual(f.graph.writes, []);
    assert.deepEqual(f.destRows(), []);
  });

test('a stale read after a lost requirements PATCH cannot reissue it or assign the destination', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  f.app.requirementRules = [
    {
      '@odata.type': '#microsoft.graph.win32LobAppRegistryRequirement',
      keyPath: 'HKEY_LOCAL_MACHINE\\Software\\Fixture',
      detectionType: 'exists',
    },
  ];
  const request = f.graph.request.bind(f.graph);
  let lost = false,
    stale = true;
  f.graph.request = async (tenant, path, method = 'GET', body, options) => {
    const value = await request(tenant, path, method, body, options);
    if (method === 'PATCH' && body.requirementRules && !lost) {
      lost = true;
      throw Object.assign(Error('Lost response'), { code: 'ECONNRESET' });
    }
    if (lost && stale && method === 'GET' && path.endsWith('/' + f.destination.appId))
      return { ...value, requirementRules: [] };
    return value;
  };
  const job = f.queue();
  await assert.rejects(f.service.runAssign(f.tenant, job), /Lost response/);
  const retry = () => f.service.runAssign(f.tenant, f.store.get('job', job.id));
  await assert.rejects(retry(), /Waiting for Intune/);
  assert.equal(f.graph.writes.length, 1);
  assert.deepEqual(f.destRows(), []);
  stale = false;
  await retry();
  assert.equal(f.graph.writes.filter((w) => w.body.requirementRules).length, 1);
  assert.ok(f.destRows().length);
});

test('inheritance reads live assignments, preserving intents, exclusions, filters, dates and settings, then follows the new app', async () => {
  const f = await fixture();
  try {
    const rows = f.sourceRows();
    rows[0].intent = 'available';
    rows[0].settings = {
      notifications: 'hideAll',
      installTimeSettings: { deadlineDateTime: '2026-01-01T00:00:00Z', useLocalTime: true },
      restartSettings: { gracePeriodInMinutes: 120 },
    };
    rows.push({
      id: randomUUID(),
      intent: 'required',
      target: {
        '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
        groupId: randomUUID(),
        deviceAndAppManagementAssignmentFilterId: randomUUID(),
        deviceAndAppManagementAssignmentFilterType: 'exclude',
      },
      settings: null,
    });
    rows.push({
      id: randomUUID(),
      intent: 'uninstall',
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: randomUUID() },
      settings: null,
    });
    const before = structuredClone(rows),
      job = f.queue();
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.deepEqual(inheritedAssignments(f.destRows()), inheritedAssignments(before));
    assert.deepEqual(f.sourceRows(), before);
    assert.equal(
      f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId,
      f.destination.id,
    );
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.graph.writes[0].id, f.destination.appId);
    f.destRows().find((a) => a.intent === 'available').settings.notifications = 'showAll';
    assert.equal(
      (await f.service.snapshot(f.tenant, f.recipe.id, f.destination.id)).assignments.find(
        (a) => a.intent === 'available',
      ).settings.notifications,
      'showAll',
    );
  } finally {
    f.store.close();
  }
});
test('a new app of another architecture gets the groups, filters and intents of its source', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const edition = (publication, architecture) => {
    const build = f.store.put('build', {
      ...f.old,
      id: randomUUID(),
      recipe: { ...f.recipe, architecture },
      release: { ...f.release, version: publication.version, architecture },
    });
    f.store.put('publication', { ...publication, buildId: build.id });
  };
  edition(f.publication, 'x86');
  edition(f.destination, 'x64');
  f.store.put('recipe', { ...f.recipe, architecture: 'x64' });
  const group = (intent, type, filter) => ({
    id: randomUUID(),
    intent,
    target: {
      '@odata.type': '#microsoft.graph.' + type,
      groupId: randomUUID(),
      deviceAndAppManagementAssignmentFilterId: filter ? randomUUID() : null,
      deviceAndAppManagementAssignmentFilterType: filter || 'none',
    },
    settings: null,
  });
  const rows = f.sourceRows();
  rows.splice(
    0,
    rows.length,
    group('required', 'groupAssignmentTarget', 'include'),
    group('required', 'exclusionGroupAssignmentTarget'),
    group('available', 'groupAssignmentTarget', 'exclude'),
    group('uninstall', 'groupAssignmentTarget'),
  );
  const before = structuredClone(rows),
    job = f.queue();
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).status, 'succeeded');
  const targets = (assignments) =>
    assignments
      .map(({ intent, target }) => JSON.stringify([intent, Object.entries(target).sort()]))
      .sort();
  assert.deepEqual(targets(f.destRows()), targets(before));
  assert.deepEqual(f.sourceRows(), before);
  assert.equal(
    f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId,
    f.destination.id,
  );
});
test('update-only behavior converts Available, retains targeting, and rejects conflicting conversions or uninstall', async () => {
  const f = await fixture('updateOnly');
  try {
    f.sourceRows()[0].intent = 'available';
    const job = f.queue();
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.equal(f.destRows()[0].intent, 'required');
    assert.deepEqual(f.destRows()[0].target, allUsers);
    assert.throws(
      () => inheritanceTargets([{ intent: 'uninstall', target: allUsers }], 'updateOnly'),
      /Uninstall/,
    );
    assert.throws(
      () =>
        inheritanceTargets(
          [
            { intent: 'available', target: allUsers, settings: { notifications: 'hideAll' } },
            { intent: 'required', target: allUsers, settings: { notifications: 'showAll' } },
          ],
          'updateOnly',
        ),
      /conflicting/,
    );
  } finally {
    f.store.close();
  }
});
test('a lost assignment response is reconciled without another write and advances the source exactly once', async () => {
  const f = await fixture();
  try {
    const original = f.graph.request;
    let lost = true;
    f.graph.request = async (...args) => {
      const result = await original(...args);
      if (args[1].endsWith('/assign') && lost) {
        lost = false;
        throw Error('Lost response');
      }
      return result;
    };
    const job = f.queue();
    await f.worker.run(job);
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'failed');
    assert.ok(failed.payload.inheritancePlan);
    const next = f.worker.enqueue(
      'assign',
      f.tenant.id,
      {
        ...(await f.service.retry(f.tenant, failed)),
        retryOf: job.id,
      },
      'automatic',
    );
    await f.worker.run(next);
    assert.equal(f.store.get('job', next.id).status, 'succeeded');
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.store.get('job', job.id).status, 'recovered');
  } finally {
    f.store.close();
  }
});
test('source changes during validation stop writes; explicit retry refreshes only an empty destination', async () => {
  const f = await fixture();
  try {
    let once = true;
    f.graph.validateGroups = async () => {
      if (once) {
        once = false;
        f.sourceRows()[0].settings.notifications = 'hideAll';
      }
    };
    const job = f.queue();
    await f.worker.run(job);
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'failed');
    assert.equal(f.graph.writes.length, 0);
    const next = f.worker.enqueue(
      'assign',
      f.tenant.id,
      {
        ...(await f.service.retry(f.tenant, failed)),
        retryOf: job.id,
      },
      'automatic',
    );
    await f.worker.run(next);
    assert.equal(f.store.get('job', next.id).status, 'succeeded');
    assert.equal(f.destRows()[0].settings.notifications, 'hideAll');
  } finally {
    f.store.close();
  }
});
test('unrelated destination assignments are not overwritten; disabled policy and changed directory block writes', async () => {
  for (const change of ['destination', 'disabled', 'directory']) {
    const f = await fixture();
    try {
      const job = f.queue();
      if (change === 'destination')
        f.graph.assignments.set(f.tenant.id + ':' + f.destination.appId, [
          { intent: 'required', target: allUsers, settings: null },
        ]);
      if (change === 'disabled')
        f.store.put('subscription', {
          ...f.service.subscription(f.tenant, f.recipe.id),
          autoPublish: false,
        });
      if (change === 'directory') f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
      await f.worker.run(job);
      assert.equal(
        f.store.get('job', job.id).status,
        { destination: 'failed', disabled: 'cancelled', directory: 'queued' }[change],
        change,
      );
      assert.equal(f.graph.writes.length, 0, change);
    } finally {
      f.store.close();
    }
  }
});
test('empty source remains unassigned and becomes the next source without a Graph write', async () => {
  const f = await fixture();
  try {
    f.graph.assignments.set(f.tenant.id + ':' + f.app.id, []);
    const job = f.queue();
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).result.assignmentCount, 0);
    assert.equal(f.graph.writes.length, 0);
    assert.equal(
      f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId,
      f.destination.id,
    );
  } finally {
    f.store.close();
  }
});
test('source review rejects cross-customer/profile IDs and stale assignments; publish preparation blocks unresolved inheritance', async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      f.service.snapshot({ ...f.tenant, id: randomUUID() }, f.recipe.id, f.publication.id),
      /unavailable/,
    );
    await assert.rejects(
      f.service.snapshot(f.tenant, randomUUID(), f.publication.id),
      /unavailable/,
    );
    const review = await f.service.snapshot(f.tenant, f.recipe.id, f.publication.id);
    f.sourceRows()[0].intent = 'available';
    await assert.rejects(
      f.service.configure(f.tenant, f.recipe.id, {
        inheritFromPublicationId: f.publication.id,
        inheritanceRevision: review.revision,
      }),
      /changed/,
    );
    const assign = f.queue();
    f.store.put('job', { ...assign, status: 'running' });
    const job = f.worker.enqueue(
      'publish',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        automatic: true,
        updatesOnly: true,
      },
      'automatic',
    );
    await assert.rejects(f.service.prepare(job, f.tenant), /earlier inherited assignments/);
  } finally {
    f.store.close();
  }
});
test('automatic publishing uses the source purpose and queues inheritance; the source is protected from cleanup', async () => {
  const f = await fixture();
  try {
    const release = f.store.put('release', { ...f.release, version: '3.0' });
    f.store.put('build', { ...f.build, release });
    assert.equal(f.service.purpose(f.tenant, f.recipe.id), false);
    assert.ok(
      protectionReasons(f.store, f.tenant.id, { appId: f.app.id, recipeId: f.recipe.id }).includes(
        'Selected source for automatic assignment inheritance',
      ),
    );
    const next = f.graph.add(f.tenant.id, randomUUID(), 'Version 3');
    next.committedContentVersion = '1';
    f.worker.runner = async () => ({ appId: next.id });
    f.worker.readiness = {
      claimOverride: () => ({ enabled: false }),
      assertPublish: () => ({ enabled: false }),
    };
    const job = f.worker.enqueue(
      'publish',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        buildId: f.build.id,
        updatesOnly: true,
        automatic: true,
        publicationKey: randomUUID(),
      },
      'automatic',
    );
    await f.worker.run(job);
    const done = f.store.get('job', job.id);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.payload.updatesOnly, false);
    assert.ok(done.result.assignmentJobId);
    await f.worker.run(f.store.get('job', done.result.assignmentJobId));
    assert.equal(f.store.get('job', done.result.assignmentJobId).status, 'succeeded');
    assert.equal(
      f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId,
      done.result.publicationId,
    );
  } finally {
    f.store.close();
  }
});
const readiness = {
  claimOverride: () => ({ enabled: false }),
  assertPublish: () => ({ enabled: false }),
};
const publishJob = (f, extra = {}) =>
  f.worker.enqueue(
    'publish',
    f.tenant.id,
    {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      updatesOnly: true,
      automatic: true,
      publicationKey: randomUUID(),
      ...extra,
    },
    'automatic',
  );
test('an upload that never started does not block later versions and can be retried under the current policy', async () => {
  const f = await fixture();
  try {
    f.worker.readiness = readiness;
    const release = { ...f.store.get('release', f.release.id), version: '2.5' };
    f.store.put('release', release);
    f.store.put('build', { ...f.build, release });
    const list = f.graph.list.bind(f.graph);
    let unavailable = true;
    f.graph.list = async (t, path) => {
      if (unavailable && path.endsWith(`/${f.app.id}/assignments`)) {
        unavailable = false;
        throw Object.assign(Error('Graph 503: serviceUnavailable'), { status: 503 });
      }
      return list(t, path);
    };
    const first = publishJob(f);
    await f.worker.run(first);
    const waiting = f.store.get('job', first.id);
    assert.equal(waiting.status, 'queued');
    assert.equal(waiting.uploadAttempted, false);
    assert.ok(waiting.payload.inheritance);
    assert.ok(Date.parse(waiting.notBefore) > f.now());
    // Exercise the explicit retry of a historical or exhausted before-write failure.
    const failed = f.store.put('job', { ...waiting, status: 'failed' });
    const later = publishJob(f);
    await f.service.prepare(later, f.tenant);
    f.store.put('job', { ...f.store.get('job', later.id), status: 'cancelled' });
    assert.throws(
      () =>
        f.worker.automaticPublishRetry(f.tenant, { ...failed, uploadAttempted: true }, 'operator'),
      /did not start/,
    );
    for (const [change, pattern] of [
      ['release', /Another version/],
      ['disabled', /Automatic publishing is off/],
    ]) {
      const sub = f.service.subscription(f.tenant, f.recipe.id);
      if (change === 'release') f.store.put('release', { ...release, version: '3.0' });
      else f.store.put('subscription', { ...sub, autoPublish: false });
      assert.throws(
        () => f.worker.automaticPublishRetry(f.tenant, failed, 'operator'),
        pattern,
        change,
      );
      f.store.put('release', release);
      f.store.put('subscription', sub);
    }
    const next = f.graph.add(f.tenant.id, randomUUID(), 'Retried upload');
    next.committedContentVersion = '1';
    f.worker.runner = async () => ({ appId: next.id });
    const retry = f.worker.automaticPublishRetry(f.tenant, failed, 'operator');
    assert.equal(retry.payload.retryOf, first.id);
    assert.equal(retry.payload.inheritance, undefined);
    assert.equal(retry.payload.automatic, true);
    assert.throws(
      () => f.worker.automaticPublishRetry(f.tenant, failed, 'operator'),
      /already queued/,
    );
    await f.worker.run(retry);
    const done = f.store.get('job', retry.id);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(f.store.get('job', first.id).status, 'recovered');
    const assignment = f.store.get('job', done.result.assignmentJobId);
    await f.worker.run(assignment);
    assert.equal(f.store.get('job', assignment.id).status, 'succeeded');
    assert.equal(
      f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId,
      done.result.publicationId,
    );
    assert.deepEqual(
      inheritedAssignments(f.graph.assignments.get(f.tenant.id + ':' + next.id)),
      inheritedAssignments(f.sourceRows()),
    );
  } finally {
    f.store.close();
  }
});
test('an inheritance upload reported as not started keeps that outcome instead of becoming uncertain', async () => {
  const f = await fixture();
  try {
    const release = f.store.put('release', { ...f.release, version: '3.0' });
    f.store.put('build', { ...f.build, release });
    f.worker.readiness = readiness;
    f.worker.runner = async () => {
      throw Object.assign(Error('Graph timed out during upload preparation'), {
        uploadAttempted: false,
        code: 'GRAPH_TIMEOUT',
      });
    };
    const job = publishJob(f);
    await f.worker.run(job);
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'queued');
    assert.ok(Date.parse(failed.notBefore) > f.now());
    assert.equal(failed.uploadAttempted, false);
    assert.ok(failed.payload.inheritance);
    assert.equal(
      f.service.unresolved(f.tenant.id, f.recipe.id, failed.payload.inheritance.policyId),
      undefined,
    );
  } finally {
    f.store.close();
  }
});
test('inheritance enqueue ignores failed and cancelled jobs and jobs from older policies', async () => {
  const f = await fixture();
  try {
    for (const status of ['failed', 'cancelled']) f.store.put('job', { ...f.queue(), status });
    const stale = f.queue();
    f.store.put('job', {
      ...stale,
      payload: {
        ...stale.payload,
        inheritance: { ...stale.payload.inheritance, policyId: 'older' },
      },
    });
    const publication = f.destination;
    const next = f.service.enqueue(
      { tenantId: f.tenant.id, payload: f.payload },
      publication,
      'automatic',
    );
    assert.notEqual(next.id, stale.id);
    assert.equal(next.status, 'queued');
    assert.equal(next.payload.inheritance.policyId, f.payload.inheritance.policyId);
    assert.equal(
      f.service.enqueue({ tenantId: f.tenant.id, payload: f.payload }, publication, 'automatic').id,
      next.id,
    );
  } finally {
    f.store.close();
  }
});
test('obsolete automatic uploads skip before dispatch without a failure event or another queue entry', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  f.worker.readiness = readiness;
  f.store.put('publication', { ...f.publication, version: f.build.release.version });
  const done = await runJob(f, publishJob(f, { updatesOnly: false }));
  assert.equal(done.status, 'cancelled', done.error);
  assert.equal(done.uploadAttempted, false);
  assert.equal(f.graph.writes.length, 0);
  assert.deepEqual(f.calls, []);
  assert.ok(!f.store.events(f.tenant.id).some((e) => e.action === 'publish.failed'));
  assert.equal(jobAttentionResolutions([done], f.store).get(done.id)?.reason, 'obsoleteCopy');
  const queue = () =>
    f.worker.queueAutomaticUploads(
      f.tenant,
      f.recipe,
      f.build,
      [{ updatesOnly: false }],
      'automatic',
    );
  f.store.remove('publication', f.destination.id);
  assert.deepEqual(queue(), []);
  f.store.put('publication', f.publication);
  assert.equal(queue().length, 1);
});

test('obsolete historical uploads resolve from the scoped build and original refusal only', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  f.store.put('publication', { ...f.publication, version: '3.0' });
  const job = publishJob(f);
  await assert.rejects(f.service.prepare(job, f.tenant), (e) => {
    f.store.put('job', {
      ...f.store.get('job', job.id),
      status: 'failed',
      code: e.code,
      error: e.message,
      finishedAt: new Date(f.now()).toISOString(),
    });
    return e.code === 'INHERITANCE_VERSION_NOT_NEWER';
  });
  for (const signal of f.store.all('deliveryVersionSignal', f.tenant.id))
    f.store.remove('deliveryVersionSignal', signal.id);
  f.store.put('publication', f.publication);
  const row = f.store.overviews('job', f.tenant.id).find((j) => j.id === job.id);
  const state = (j) => jobAttentionState(j, jobAttentionResolutions([j], f.store));
  assert.equal(state(row).needsAttention, false);
  assert.equal(state(row).resolution.reason, 'obsoleteCopy');
  assert.ok(
    !new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .some((i) => i.id === 'job:' + job.id),
  );
  assert.equal(f.store.get('job', job.id).status, 'failed');
  for (const patch of [
    { uploadAttempted: true },
    { uploadAttempted: undefined },
    { result: { publicationId: 'linked' } },
    { kind: 'assign' },
    { code: 'OTHER' },
    { error: row.error.replace('3.0', 'unknown') },
    { error: row.error.replace('3.0', '1.0') },
    ...[
      { automatic: false },
      { guidedId: 'flow' },
      { replacement: true },
      { campaignId: 'campaign' },
      { buildId: 'missing' },
      { recipeId: 'other' },
    ].map((p) => ({ payload: { ...row.payload, ...p } })),
  ])
    assert.equal(state({ ...row, ...patch }).needsAttention, true, JSON.stringify(patch));
  f.store.put('build', { ...f.build, release: { ...f.build.release, version: '1.2.4+1' } });
  assert.equal(state({ ...row, error: row.error.replace('3.0', 'v1.2.3+1') }).needsAttention, true);
  f.store.put('build', { ...f.build, release: { ...f.build.release, version: 'unknown' } });
  assert.equal(state(row).needsAttention, true);
});

test('automatic assignment refusal skips before planning but not with a pending write', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const queued = f.queue();
  f.store.put('publication', { ...f.publication, version: f.destination.version });
  const done = await runJob(f, queued);
  assert.equal(done.status, 'cancelled', done.error);
  assert.equal(f.graph.writes.length, 0);
  const legacy = f.store.put('job', {
    ...done,
    status: 'failed',
    versionBlock: undefined,
    error:
      'Assignment inheritance requires a version newer than the current source (2.0). This copy needs no assignments.',
  });
  const home = () =>
    new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .filter((i) => i.id === 'job:' + legacy.id);
  assert.equal(home().length, 0);
  f.store.put('job', {
    ...legacy,
    payload: { ...legacy.payload, inheritancePlan: { writeAttempted: true } },
  });
  assert.equal(home()[0]?.severity, 'critical');
});

for (const version of ['11.25H2', '1.2.3+4', 'unknown'])
  test('inheritance preflight classifies ' + version, async (t) => {
    const f = await fixture();
    t.after(() => f.store.close());
    f.worker.readiness = readiness;
    f.store.put('publication', { ...f.publication, version });
    f.store.put('release', { ...f.store.get('release', f.tenant.id + ':' + f.recipe.id), version });
    f.store.put('build', { ...f.build, release: { ...f.build.release, version } });
    const done = await runJob(f, publishJob(f));
    assert.equal(done.status, version === 'unknown' ? 'failed' : 'cancelled', done.error);
    const notices = new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .filter((i) => i.kind === 'inheritance-version' || i.id === 'job:' + done.id);
    assert.equal(notices.length, version === 'unknown' ? 1 : 0);
  });

test('inheritance prepare and enqueue refuse a version below the assignment holder', async () => {
  const f = await fixture();
  try {
    f.store.put('publication', { ...f.publication, version: '3.0' });
    await assert.rejects(f.service.prepare(publishJob(f), f.tenant), {
      code: 'INHERITANCE_VERSION_NOT_NEWER',
    });
    assert.equal(
      f.service.enqueue({ tenantId: f.tenant.id, payload: f.payload }, f.destination, 'automatic'),
      null,
    );
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});
test('a confirmed assignment keeps the reviewed source when its version changes during the write', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (args[2] === 'POST' && args[1].endsWith('/assign'))
      f.store.put('publication', { ...f.publication, version: '3.0' });
    return result;
  };
  const job = await runJob(f, f.queue());
  assert.equal(job.result.sourceRetained, true);
  assert.equal(
    f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId,
    f.publication.id,
  );
  assert.equal(
    f.store.all('job', f.tenant.id).some((j) => ['retire', 'handover'].includes(j.kind)),
    false,
  );
});
test('retries of retries and parallel retries resolve together, so the next version is not blocked', async () => {
  const f = await fixture();
  try {
    f.sourceRows().push({
      id: randomUUID(),
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: randomUUID() },
      settings: null,
    });
    let failures = 3;
    f.graph.validateGroups = async () => {
      if (failures-- > 0) throw Error('Group configuration needs review');
    };
    const run = async (job) => {
        await f.worker.run(job);
        return f.store.get('job', job.id);
      },
      retry = async (old) =>
        run(
          f.worker.enqueue(
            'assign',
            f.tenant.id,
            {
              ...(await f.service.retry(f.tenant, old)),
              retryOf: old.id,
            },
            'automatic',
          ),
        );
    const first = await run(f.queue()),
      second = await retry(first),
      parallel = await retry(first),
      third = await retry(second);
    assert.deepEqual(
      [first, second, parallel].map((j) => j.status),
      ['failed', 'failed', 'failed'],
    );
    assert.equal(third.status, 'succeeded', third.error);
    assert.equal(f.graph.writes.length, 1);
    assert.deepEqual(
      [first, second, parallel].map((j) => f.store.get('job', j.id).status),
      ['recovered', 'recovered', 'recovered'],
    );
    // The queued hand-over can finish independently of the next release.
    const handovers = f.store.all('job', f.tenant.id).filter((j) => j.kind === 'handover');
    assert.equal(handovers.length, 1);
    const held = f.worker.enqueue(
      'publish',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        automatic: true,
        updatesOnly: true,
      },
      'automatic',
    );
    assert.equal(
      (await f.service.prepare(held, f.tenant)).payload.inheritance.sourcePublicationId,
      f.destination.id,
    );
    f.store.put('job', { ...f.store.get('job', held.id), status: 'cancelled' });
    assert.equal((await run(handovers[0])).status, 'succeeded');
    await f.service.prepare(
      f.worker.enqueue(
        'publish',
        f.tenant.id,
        {
          recipeId: f.recipe.id,
          automatic: true,
          updatesOnly: true,
        },
        'automatic',
      ),
      f.tenant,
    );
  } finally {
    f.store.close();
  }
});
test('a successful retry resolves its retry chain but never marks an uncertain upload recovered', async () => {
  const f = await fixture();
  try {
    const put = (kind, extra) =>
      f.store.put('job', {
        tenantId: f.tenant.id,
        kind,
        status: 'failed',
        payload: { recipeId: f.recipe.id },
        ...extra,
      });
    const a = put('build'),
      b = put('build', { payload: { recipeId: f.recipe.id, retryOf: a.id } }),
      c = put('build', { status: 'succeeded', payload: { recipeId: f.recipe.id, retryOf: b.id } });
    f.worker.recoverRetries(c);
    assert.deepEqual(
      [a, b].map((j) => f.store.get('job', j.id).status),
      ['recovered', 'recovered'],
    );
    const uncertain = put('publish', { uploadAttempted: true }),
      notStarted = put('publish', {
        uploadAttempted: false,
        payload: { recipeId: f.recipe.id, retryOf: uncertain.id },
      }),
      done = put('publish', {
        status: 'succeeded',
        payload: { recipeId: f.recipe.id, retryOf: notStarted.id },
      });
    f.worker.recoverRetries(done);
    assert.equal(f.store.get('job', notStarted.id).status, 'recovered');
    assert.equal(f.store.get('job', uncertain.id).status, 'failed');
  } finally {
    f.store.close();
  }
});
test('reused uploads never queue inheritance onto the source or an app that already inherited; a removed destination is named', async () => {
  const f = await fixture();
  try {
    const job = { payload: f.payload, tenantId: f.tenant.id };
    assert.equal(f.service.enqueue(job, f.publication, 'automatic'), null);
    assert.equal(
      f.service.enqueue(
        job,
        {
          ...f.destination,
          assignmentsInheritedAt: new Date(f.now()).toISOString(),
        },
        'automatic',
      ),
      null,
    );
    assert.ok(f.service.enqueue(job, f.destination, 'automatic'));
    const queued = f.queue();
    f.store.put('publication', { ...f.destination, deletedAt: new Date(f.now()).toISOString() });
    await f.worker.run(queued);
    assert.match(f.store.get('job', queued.id).error, /new app’s publication is unavailable/);
  } finally {
    f.store.close();
  }
});
test('recovery routes keep automatic publication facts, queue inheritance and retry only uploads that never started', async () => {
  const f = await fixture(),
    c = createApplication({
      store: f.store,
      dataDir: f.data,
      graph: f.graph,
      runner: f.runner,
      password: 'Fixture password 2026!',
    }),
    server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}/api`,
      response = await fetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'Fixture password 2026!' }),
      }),
      cookie = response.headers.get('set-cookie').split(';')[0];
    const headers = {
      cookie,
      'X-CSRF-Token': (await (await fetch(base + '/session', { headers: { cookie } })).json()).csrf,
      'Content-Type': 'application/json',
    };
    const post = async (path, body = {}) => {
      const r = await fetch(`${base}/tenants/${f.tenant.id}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    };
    const failedUpload = (extra = {}) =>
      f.store.put('job', {
        tenantId: f.tenant.id,
        kind: 'publish',
        status: 'failed',
        error: 'Lost response',
        uploadAttempted: true,
        validationDecision: { enabled: false, reviewed: 'kept' },
        origin: 'automatic',
        createdAt: new Date(f.now()).toISOString(),
        payload: {
          recipeId: f.recipe.id,
          buildId: f.build.id,
          updatesOnly: false,
          automatic: true,
          publicationKey: randomUUID(),
          inheritance: f.payload.inheritance,
        },
        ...extra,
      });
    // Reconciling a lost upload response records the same automation facts and queues inheritance.
    const release = f.store.put('release', { ...f.release, version: '3.0' });
    f.store.put('build', { ...f.build, release });
    const lost = failedUpload(),
      remote = f.graph.add(f.tenant.id, randomUUID(), 'Recovered upload');
    Object.assign(remote, {
      ...fixturePublicationScripts(f.build).rules,
      committedContentVersion: '1',
      notes: 'PackageFactoryConsole publication=' + lost.payload.publicationKey,
    });
    const reconciled = await post(`/jobs/${lost.id}/reconcile`, { appId: remote.id });
    assert.equal(reconciled.status, 200, reconciled.data.error);
    const publication = f.store.get('publication', lost.payload.publicationKey);
    assert.equal(publication.automatic, true);
    assert.equal(publication.assignmentMode, 'inherit');
    assert.equal(publication.validationDecision.reviewed, 'kept');
    const reconciledJob = f.store.get('job', lost.id);
    assert.equal(reconciledJob.status, 'succeeded');
    const assignment = f.store.get('job', reconciledJob.result.assignmentJobId);
    assert.equal(assignment.payload.inheritance.policyId, f.payload.inheritance.policyId);
    assert.equal(assignment.origin, 'operator');
    await c.worker.run(assignment);
    assert.equal(
      f.store.get('job', assignment.id).status,
      'succeeded',
      f.store.get('job', assignment.id).error,
    );
    assert.equal(
      f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId,
      publication.id,
    );
    // Retrying publication configuration also finishes the upload job that stopped at configuration.
    const stopped = failedUpload({
      error: 'Upload is committed, but publication configuration needs recovery: Graph 503',
      payload: {
        recipeId: f.recipe.id,
        buildId: f.build.id,
        updatesOnly: false,
        automatic: true,
        publicationKey: randomUUID(),
        inheritance: { ...f.payload.inheritance, sourcePublicationId: publication.id },
      },
    });
    const configApp = f.graph.add(f.tenant.id, randomUUID(), 'Configured upload');
    configApp.committedContentVersion = '1';
    f.store.put('publication', {
      id: stopped.payload.publicationKey,
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      buildId: f.build.id,
      version: '3.1',
      updatesOnly: false,
      automatic: true,
      assignmentMode: 'inherit',
      appId: configApp.id,
      configurationStatus: 'failed',
      createdAt: new Date(f.now()).toISOString(),
    });
    const configured = await post(
      `/publications/${stopped.payload.publicationKey}/configuration/retry`,
    );
    assert.equal(configured.status, 200, configured.data.error);
    assert.equal(configured.data.configurationStatus, 'completed');
    const stoppedJob = f.store.get('job', stopped.id);
    assert.equal(stoppedJob.status, 'succeeded');
    assert.equal(f.store.get('job', stoppedJob.result.assignmentJobId).origin, 'operator');
    // Only automatic uploads that never started are retried; automatic build retries remain automatic.
    const retryRelease = f.store.put('release', { ...f.release, version: '4.0' });
    const retryBuild = f.store.put('build', {
      ...f.build,
      id: randomUUID(),
      release: retryRelease,
    });
    const nextPayload = { ...lost.payload, buildId: retryBuild.id };
    const uncertain = failedUpload({ payload: { ...nextPayload, publicationKey: randomUUID() } });
    assert.match((await post(`/jobs/${uncertain.id}/retry`)).data.error, /reconciled/);
    const notStarted = failedUpload({
      uploadAttempted: false,
      payload: { ...nextPayload, publicationKey: randomUUID() },
    });
    assert.match(
      (await post(`/jobs/${notStarted.id}/retry`)).data.error,
      /earlier upload of this package is unresolved/,
    );
    f.store.put('job', { ...f.store.get('job', uncertain.id), status: 'recovered' });
    f.store.put('job', {
      ...f.store.get('job', stoppedJob.result.assignmentJobId),
      status: 'cancelled',
    });
    const retried = await post(`/jobs/${notStarted.id}/retry`);
    assert.equal(retried.status, 202, retried.data.error);
    assert.equal(retried.data.origin, 'operator');
    assert.equal(retried.data.payload.retryOf, notStarted.id);
    assert.equal(retried.data.payload.inheritance, undefined);
    const build = f.store.put('job', {
        tenantId: f.tenant.id,
        kind: 'build',
        status: 'failed',
        error: 'Download timed out',
        payload: { recipeId: f.recipe.id, automatic: true },
      }),
      rebuilt = await post(`/jobs/${build.id}/retry`);
    assert.equal(rebuilt.status, 202);
    assert.equal(rebuilt.data.kind, 'discover');
    assert.equal(rebuilt.data.origin, 'operator');
    assert.deepEqual(
      [
        rebuilt.data.payload.automatic,
        rebuilt.data.payload.buildAfterDiscovery,
        rebuilt.data.payload.retryOf,
      ],
      [true, true, build.id],
    );
  } finally {
    await new Promise((r) => server.close(r));
    f.store.close();
  }
});
test('inheritance API requires authentication, CSRF, operator role and a fresh source review', async () => {
  const f = await fixture(),
    c = createApplication({
      store: f.store,
      dataDir: f.data,
      graph: f.graph,
      runner: f.runner,
      password: 'Fixture password 2026!',
    }),
    server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}/api`,
      path = `/tenants/${f.tenant.id}/recipes/${f.recipe.id}`,
      previewPath = path + '/inheritance-preview/' + f.publication.id;
    assert.equal((await fetch(base + previewPath)).status, 401);
    f.store.put('user', {
      id: 'reader',
      name: 'Reader',
      role: 'viewer',
      tenantIds: [f.tenant.id],
      passwordHash: passwordHash('Fixture password 2026!'),
    });
    const login = async (username) => {
      const response = await fetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'Fixture password 2026!' }),
      });
      assert.equal(response.status, 200);
      const cookie = response.headers.get('set-cookie').split(';')[0],
        session = await (await fetch(base + '/session', { headers: { cookie } })).json();
      return { cookie, 'X-CSRF-Token': session.csrf, 'Content-Type': 'application/json' };
    };
    const reader = await login('reader'),
      admin = await login('admin');
    const preview = await (await fetch(base + previewPath, { headers: admin })).json();
    const body = JSON.stringify({
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'inherit',
      inheritFromPublicationId: f.publication.id,
      inheritanceRevision: preview.revision,
      inheritanceBehavior: 'updateOnly',
    });
    assert.equal(
      (await fetch(base + path + '/subscription', { method: 'PUT', headers: reader, body })).status,
      403,
    );
    assert.equal(
      (
        await fetch(base + path + '/subscription', {
          method: 'PUT',
          headers: { cookie: admin.cookie, 'Content-Type': 'application/json' },
          body,
        })
      ).status,
      403,
    );
    assert.equal(
      (await fetch(base + path + '/subscription', { method: 'PUT', headers: admin, body })).status,
      200,
    );
    f.sourceRows()[0].intent = 'available';
    assert.equal(
      (await fetch(base + path + '/subscription', { method: 'PUT', headers: admin, body })).status,
      409,
    );
  } finally {
    await new Promise((r) => server.close(r));
    f.store.close();
  }
});
test('an automatic build retry stays automatic, recovers the failed build and continues to automatic upload', async () => {
  const f = await packageRevisionFixture();
  try {
    f.store.put('subscription', {
      id: f.tenant.id + ':' + f.recipe.id,
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'none',
    });
    const failed = f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'build',
      status: 'failed',
      payload: { recipeId: f.recipe.id, automatic: true },
    });
    const discover = f.worker.queueDiscovery(
      f.tenant.id,
      f.recipe.id,
      {
        buildAfterDiscovery: true,
        retryOf: failed.id,
        automatic: true,
      },
      'automatic',
    );
    await f.worker.run(discover);
    const build = f.store.get('job', f.store.get('job', discover.id).result.buildJobId);
    assert.deepEqual([build.payload.automatic, build.payload.retryOf], [true, failed.id]);
    await f.worker.run(build);
    const built = f.store.get('job', build.id);
    assert.equal(built.status, 'succeeded', built.error);
    assert.equal(f.store.get('job', failed.id).status, 'recovered');
    assert.equal(
      f.store
        .all('job', f.tenant.id)
        .find((j) => j.kind === 'publish' && j.payload.buildId === built.result.buildId)?.payload
        .automatic,
      true,
    );
  } finally {
    f.store.close();
  }
});
const moving = async () => {
  const f = await fixture();
  f.store.put('subscription', {
    ...f.service.subscription(f.tenant, f.recipe.id),
    retirePreviousAssignments: true,
  });
  f.sourceRows().push({
    id: randomUUID(),
    intent: 'available',
    target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: randomUUID() },
    settings: null,
  });
  return f;
};

test('retirement removes inclusions before exclusions even when Graph lists exclusions first', async () => {
  const f = await moving();
  try {
    const exclusion = {
      id: randomUUID(),
      intent: 'required',
      target: {
        '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
        groupId: randomUUID(),
      },
      settings: null,
    };
    f.sourceRows().unshift(exclusion);
    const assigned = await runJob(f, f.queue()),
      request = f.graph.request;
    let deletes = 0;
    f.graph.request = async (...args) => {
      if (args[2] === 'DELETE' && ++deletes === 2) throw Error('Disconnected');
      return request(...args);
    };
    const retired = await runJob(f, f.store.get('job', assigned.result.retireJobId));
    assert.equal(retired.status, 'failed');
    assert.ok(
      f.sourceRows().some((a) => a.id === exclusion.id),
      'exclusions must survive partial inclusion removal',
    );
    assert.notEqual(f.graph.writes.find((w) => w.method === 'DELETE').assignmentId, exclusion.id);
  } finally {
    f.store.close();
  }
});

test('retirement retries lagging inclusion reads before deleting the exclusion', async (t) => {
  const f = await moving();
  t.after(() => f.store.close());
  const exclusion = {
    id: randomUUID(),
    intent: 'required',
    target: {
      '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
      groupId: randomUUID(),
    },
    settings: null,
  };
  const inclusion = f.sourceRows()[0];
  f.sourceRows().unshift(exclusion);
  const assigned = await runJob(f, f.queue());
  const list = f.graph.list.bind(f.graph);
  let stale = true;
  f.graph.list = async (tenant, path) => {
    const rows = await list(tenant, path);
    if (
      stale &&
      path.endsWith(`/${f.app.id}/assignments`) &&
      !rows.some((row) => row.id === inclusion.id)
    )
      return [...rows, inclusion];
    return rows;
  };
  const waiting = await runJob(f, f.store.get('job', assigned.result.retireJobId));
  assert.equal(waiting.status, 'queued');
  assert.ok(waiting.notBefore);
  assert.deepEqual(f.sourceRows(), [exclusion]);
  assert.ok(!f.graph.writes.some((write) => write.assignmentId === exclusion.id));
  stale = false;
  f.advance(Date.parse(waiting.notBefore) - f.now());
  const retired = await runJob(f, waiting);
  assert.equal(retired.status, 'succeeded', retired.error);
  assert.deepEqual(f.sourceRows(), []);
});

test('retirement rechecks source rows after every remote deletion and preserves edits', async () => {
  const f = await moving();
  try {
    const assigned = await runJob(f, f.queue()),
      request = f.graph.request;
    let changed = false;
    f.graph.request = async (...args) => {
      const result = await request(...args);
      if (args[2] === 'DELETE' && !changed) {
        changed = true;
        f.sourceRows()[0].settings = { notifications: 'hideAll' };
      }
      return result;
    };
    const retired = await runJob(f, f.store.get('job', assigned.result.retireJobId));
    assert.equal(retired.status, 'failed');
    assert.equal(f.graph.writes.filter((w) => w.method === 'DELETE').length, 1);
    assert.equal(f.sourceRows()[0].settings.notifications, 'hideAll');
  } finally {
    f.store.close();
  }
});

test('retirement checks live source assignments again inside the transport after throttling', async (t) => {
  t.mock.method(globalThis, 'setTimeout', (resolve) => {
    resolve();
    return 0;
  });
  const f = await moving();
  try {
    const assigned = await runJob(f, f.queue()),
      request = f.graph.request;
    let writes = 0;
    f.graph.accessToken = async () => 'fixture-token';
    f.graph.request = (tenant, path, method = 'GET', body, options) =>
      method === 'DELETE'
        ? Graph.prototype.request.call(f.graph, tenant, path, method, body, options)
        : request(tenant, path, method, body, options);
    t.mock.method(globalThis, 'fetch', async () => {
      writes++;
      f.sourceRows()[0].settings = { notifications: 'hideAll' };
      return Response.json({}, { status: 429, headers: { 'retry-after': '0.001' } });
    });
    const waiting = await runJob(f, f.store.get('job', assigned.result.retireJobId));
    assert.equal(waiting.status, 'queued');
    assert.equal(writes, 1, 'Graph does not replay the delete');
    f.advance(Date.parse(waiting.notBefore) - f.now());
    const retired = await runJob(f, f.store.get('job', waiting.id));
    assert.equal(retired.status, 'failed');
    assert.match(retired.error, /not copied/);
    assert.equal(writes, 1);
    assert.equal(f.sourceRows().length, 2);
  } finally {
    f.store.close();
  }
});

test('inheritance rechecks destination assignments after token acquisition', async (t) => {
  const f = await fixture();
  try {
    const request = f.graph.request;
    let writes = 0;
    f.graph.accessToken = async () => {
      f.graph.assignments.set(f.tenant.id + ':' + f.destination.appId, [
        { id: randomUUID(), intent: 'available', target: allUsers, settings: null },
      ]);
      return 'fixture-token';
    };
    f.graph.request = (tenant, path, method = 'GET', body, options) =>
      path.endsWith('/assign')
        ? Graph.prototype.request.call(f.graph, tenant, path, method, body, options)
        : request(tenant, path, method, body, options);
    t.mock.method(globalThis, 'fetch', async () => {
      writes++;
      return Response.json({});
    });
    const result = await runJob(f, f.queue());
    assert.equal(result.status, 'failed');
    assert.match(result.error, /Destination assignments changed/);
    assert.equal(writes, 0);
    assert.equal(f.destRows()[0].intent, 'available');
    assert.equal(result.payload.inheritancePlan.writeAttempted, false);
  } finally {
    f.store.close();
  }
});

test('a lost retirement response resumes after restart and verifies all assignments are gone', async () => {
  const f = await moving();
  try {
    const assigned = await runJob(f, f.queue()),
      request = f.graph.request;
    let lost = true;
    f.graph.request = async (...args) => {
      const result = await request(...args);
      if (args[2] === 'DELETE' && lost) {
        lost = false;
        throw Error('Lost response');
      }
      return result;
    };
    const failed = await runJob(f, f.store.get('job', assigned.result.retireJobId));
    assert.equal(failed.status, 'failed');
    assert.equal(f.sourceRows().length, 1);
    f.worker.assignmentInheritance = new AssignmentInheritance(f.store, f.worker);
    f.worker.recover();
    const result = await runJob(
      f,
      f.worker.enqueue(
        'retire',
        f.tenant.id,
        { ...failed.payload, retryOf: failed.id },
        'automatic',
      ),
    );
    assert.equal(result.status, 'succeeded', result.error);
    assert.equal(f.store.get('job', failed.id).status, 'recovered');
    assert.deepEqual(f.sourceRows(), []);
    assert.equal(f.graph.writes.filter((w) => w.method === 'DELETE').length, 2);
  } finally {
    f.store.close();
  }
});

test('retirement locks the replacement and rechecks its publication and live content', async () => {
  for (const change of ['lock', 'configuration', 'content', 'shared']) {
    const f = await moving();
    try {
      const assigned = await runJob(f, f.queue()),
        before = structuredClone(f.sourceRows());
      if (change === 'lock') f.worker.deployment.locks.add(f.tenant.id + ':' + f.destination.appId);
      if (change === 'configuration')
        f.store.put('publication', {
          ...f.store.get('publication', f.destination.id),
          configurationStatus: 'failed',
        });
      if (change === 'content')
        f.graph.appsByTenant.get(f.tenant.id + ':' + f.destination.appId).committedContentVersion =
          '';
      if (change === 'shared')
        f.store.put('deploymentLink', {
          tenantId: f.tenant.id,
          recipeId: randomUUID(),
          appId: f.publication.appId,
        });
      const retired = await runJob(f, f.store.get('job', assigned.result.retireJobId));
      assert.equal(
        retired.status,
        ['lock', 'configuration'].includes(change) ? 'queued' : 'failed',
        change,
      );
      assert.deepEqual(f.sourceRows(), before, change);
    } finally {
      f.store.close();
    }
  }
});

test('only running retirement defers the next inherited upload, and a failed cleanup can retry', async () => {
  const f = await moving();
  try {
    const assigned = await runJob(f, f.queue()),
      retire = f.store.get('job', assigned.result.retireJobId);
    f.store.put('job', { ...retire, status: 'running' });
    const release = f.store.put('release', { ...f.release, version: '3.0' });
    f.store.put('build', { ...f.build, release });
    const next = publishJob(f);
    const waiting = await runJob(f, next);
    assert.equal(waiting.status, 'queued');
    assert.match(waiting.message, /earlier inherited assignments/);
    assert.ok(Date.parse(waiting.notBefore) > f.now());
    f.store.put('job', { ...retire, status: 'failed', error: 'Disconnected' });
    await f.service.prepare(waiting, f.tenant);
    assert.equal(
      (
        await runJob(
          f,
          f.worker.enqueue(
            'retire',
            f.tenant.id,
            { ...retire.payload, retryOf: retire.id },
            'automatic',
          ),
        )
      ).status,
      'succeeded',
    );
    await f.service.prepare(f.store.get('job', next.id), f.tenant);
  } finally {
    f.store.close();
  }
});

test('dispatch finishes automatic retirement before an operator rebuild and its inherited upload', async (t) => {
  const f = await moving();
  t.after(() => f.store.close());
  const assigned = await runJob(f, f.queue());
  assert.equal(assigned.status, 'succeeded', assigned.error);
  const retire = f.store.get('job', assigned.result.retireJobId);
  assert.equal(retire.origin, 'automatic');
  f.advance(1);
  const release = f.store.put('release', { ...f.release, version: '3.0' });
  const build = f.worker.enqueue(
    'build',
    f.tenant.id,
    {
      recipeId: f.recipe.id,
      recipe: f.recipe,
      release,
      settings: f.tenant.settings,
      automatic: true,
      forceBuild: true,
    },
    'operator',
  );
  const next = () => selectQueuedJob(f.store.all('job'), f.now());
  assert.equal(next().id, retire.id);
  const retired = await runJob(f, next());
  assert.equal(retired.status, 'succeeded', retired.error);
  assert.equal(next().id, build.id);
  const built = await runJob(f, next());
  assert.equal(built.status, 'succeeded', built.error);
  const upload = next();
  assert.equal(upload.kind, 'publish');
  assert.equal(upload.origin, 'operator');
  f.worker.readiness = readiness;
  const app = f.graph.add(f.tenant.id, randomUUID(), 'Rebuilt app');
  app.committedContentVersion = '1';
  f.worker.runner = async () => ({ appId: app.id });
  const published = await runJob(f, upload);
  assert.equal(published.status, 'succeeded', published.error);
  assert.equal(published.payload.inheritance.sourcePublicationId, f.destination.id);
});

test('failed inheritance and retirement keep both app and artifact references protected after policy changes', async () => {
  for (const kind of ['assign', 'retire']) {
    const f = await moving();
    try {
      const job =
        kind === 'assign'
          ? f.queue()
          : f.store.get('job', (await runJob(f, f.queue())).result.retireJobId);
      f.store.put('job', {
        ...job,
        status: 'failed',
        dismissedAt: new Date(f.now()).toISOString(),
      });
      f.store.put('subscription', {
        ...f.service.subscription(f.tenant, f.recipe.id),
        assignmentMode: 'none',
      });
      for (const pub of [f.publication, f.destination]) {
        assert.match(
          protectionReasons(f.store, f.tenant.id, {
            appId: pub.appId,
            recipeId: f.recipe.id,
          }).join(),
          /Unresolved assignment/,
          kind,
        );
        assert.match(
          protectionReasons(f.store, f.tenant.id, {
            buildId: pub.buildId,
            recipeId: f.recipe.id,
          }).join(),
          /Unresolved assignment/,
          kind,
        );
      }
      assert.deepEqual(protectionReasons(f.store, randomUUID(), { appId: f.app.id }), []);
      f.store.put('job', { ...f.store.get('job', job.id), status: 'recovered' });
      assert.ok(
        !protectionReasons(f.store, f.tenant.id, { appId: f.app.id }).some((r) =>
          r.startsWith('Unresolved assignment'),
        ),
      );
    } finally {
      f.store.close();
    }
  }
});

test('a changed direct policy cannot add another assignment path to an inherited upload', async () => {
  const f = await fixture();
  try {
    f.store.put('subscription', {
      ...f.service.subscription(f.tenant, f.recipe.id),
      assignmentMode: 'direct',
      directAssignment: { target: 'allDevices', intent: 'required' },
    });
    f.worker.publicationFollowUps(
      f.tenant,
      { tenantId: f.tenant.id, payload: f.payload },
      f.destination,
      'automatic',
    );
    const jobs = f.store.all('job', f.tenant.id);
    assert.equal(jobs.length, 1);
    assert.ok(jobs[0].payload.inheritance);
    assert.equal((await runJob(f, jobs[0])).status, 'failed');
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('an inheritance policy revoked during publish validation prevents the upload', async () => {
  const f = await fixture();
  try {
    f.worker.readiness = readiness;
    f.worker.inventory = {
      publication: async () => {
        f.store.put('subscription', {
          ...f.service.subscription(f.tenant, f.recipe.id),
          autoPublish: false,
        });
        return null;
      },
      duplicates: async () => [],
    };
    let uploads = 0;
    f.worker.runner = async () => {
      uploads++;
      throw Error('Must not upload');
    };
    const result = await runJob(f, publishJob(f));
    assert.equal(result.status, 'cancelled');
    assert.equal(result.code, 'WRITE_POLICY_CANCELLED');
    assert.equal(uploads, 0);
    assert.equal(result.uploadAttempted, false);
  } finally {
    f.store.close();
  }
});

test('reusing a publication preserves its age for source ordering and retention', async () => {
  const f = await fixture();
  try {
    const release = f.store.put('release', { ...f.release, version: f.destination.version });
    f.store.put('build', { ...f.build, release });
    f.worker.readiness = readiness;
    f.worker.inventory = { publication: async () => f.destination };
    const result = await runJob(f, publishJob(f));
    assert.equal(result.status, 'succeeded', result.error);
    assert.equal(f.store.get('publication', f.destination.id).createdAt, f.destination.createdAt);
  } finally {
    f.store.close();
  }
});

test('an uncertain assignment write retains its original plan when a retry reads an empty destination', async () => {
  const f = await fixture();
  try {
    const request = f.graph.request;
    f.graph.request = async (...args) => {
      if (args[1].endsWith('/assign')) {
        await args[4]?.beforeWrite?.();
        throw Error('Connection lost after send');
      }
      return request(...args);
    };
    const failed = await runJob(f, f.queue());
    assert.equal(failed.status, 'failed');
    assert.ok(failed.payload.inheritancePlan);
    f.sourceRows()[0].settings.notifications = 'hideAll';
    const retry = await f.service.retry(f.tenant, failed);
    assert.deepEqual(retry.inheritancePlan, failed.payload.inheritancePlan);
    const result = await runJob(
      f,
      f.worker.enqueue('assign', f.tenant.id, { ...retry, retryOf: failed.id }, 'automatic'),
    );
    assert.equal(result.status, 'failed');
    assert.match(result.error, /Source assignments changed/);
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});
const runJob = async (f, job) => {
  await f.worker.run(job);
  return f.store.get('job', job.id);
};
test('moving assignments removes exactly the copied rows from the previous version after the new version holds them', async () => {
  const f = await moving();
  try {
    const copied = structuredClone(f.sourceRows()),
      assigned = await runJob(f, f.queue());
    assert.equal(assigned.status, 'succeeded', assigned.error);
    assert.ok(assigned.result.retireJobId);
    assert.deepEqual(inheritedAssignments(f.destRows()), inheritedAssignments(copied));
    const retired = await runJob(f, f.store.get('job', assigned.result.retireJobId));
    assert.equal(retired.status, 'succeeded', retired.error);
    assert.equal(retired.result.removed, 2);
    assert.deepEqual(f.sourceRows(), []);
    assert.equal(f.destRows().length, 2);
    assert.ok(f.store.get('publication', f.publication.id).assignmentsRetiredAt);
    assert.ok(
      f.store
        .events(f.tenant.id)
        .some((e) => e.action === 'assignments.retired' && e.detail.removed === 2),
    );
  } finally {
    f.store.close();
  }
});
test('Install and Update assignment sources advance independently without mixing their targets', async () => {
  const f = await fixture();
  try {
    f.store.put('publication', { ...f.destination, deletedAt: new Date(f.now()).toISOString() });
    const updateApp = f.graph.add(f.tenant.id);
    updateApp.committedContentVersion = '1';
    const updateRows = [
      {
        id: randomUUID(),
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
        settings: { notifications: 'hideAll' },
      },
    ];
    f.graph.assignments.set(f.tenant.id + ':' + updateApp.id, updateRows);
    const update = f.store.put('publication', {
      ...f.publication,
      id: randomUUID(),
      appId: updateApp.id,
      updatesOnly: true,
    });
    const review = await f.service.snapshots(f.tenant, f.recipe.id),
      config = await f.service.configureAll(f.tenant, f.recipe.id, review.revision);
    f.store.put('subscription', {
      ...f.service.subscription(f.tenant, f.recipe.id),
      ...config,
      retirePreviousAssignments: true,
    });
    f.store.put('publication', { ...f.destination, createdAt: new Date(f.now()).toISOString() });
    const nextUpdateApp = f.graph.add(f.tenant.id);
    nextUpdateApp.committedContentVersion = '1';
    const nextUpdate = f.store.put('publication', {
      ...f.destination,
      id: randomUUID(),
      appId: nextUpdateApp.id,
      updatesOnly: true,
    });
    for (const [line, source, destination] of [
      ['install', f.publication, f.destination],
      ['update', update, nextUpdate],
    ]) {
      const job = f.worker.enqueue(
        'assign',
        f.tenant.id,
        {
          recipeId: f.recipe.id,
          publicationId: destination.id,
          automatic: true,
          inheritance: {
            line,
            sourcePublicationId: source.id,
            policyId: config.inheritancePolicyId,
            directoryId: f.tenant.directoryId,
            updatesOnly: line === 'update',
            behavior: 'preserve',
          },
        },
        'automatic',
      );
      const result = await runJob(f, job);
      assert.equal(result.status, 'succeeded', result.error);
      assert.deepEqual(
        inheritedAssignments(f.graph.assignments.get(f.tenant.id + ':' + destination.appId)),
        inheritedAssignments(line === 'update' ? updateRows : f.sourceRows()),
      );
      assert.equal(
        f.service.subscription(f.tenant, f.recipe.id).inheritanceSources[line],
        destination.id,
      );
    }
    assert.deepEqual(f.service.subscription(f.tenant, f.recipe.id).inheritanceSources, {
      install: f.destination.id,
      update: nextUpdate.id,
    });
    for (const job of f.store.all('job').filter((j) => j.kind === 'retire'))
      assert.equal((await runJob(f, job)).status, 'succeeded');
    assert.equal(f.sourceRows().length, 0);
    assert.equal(f.graph.assignments.get(f.tenant.id + ':' + updateApp.id).length, 0);
  } finally {
    f.store.close();
  }
});
test('the previous version keeps its assignments when something was added since, the policy changed or the new app is empty', async () => {
  for (const change of [
    'added',
    'changed-setting',
    'policy',
    'empty',
    'replacement-target',
    'paused',
  ]) {
    const f = await moving();
    try {
      const assigned = await runJob(f, f.queue()),
        retire = f.store.get('job', assigned.result.retireJobId),
        before = structuredClone(f.sourceRows());
      if (change === 'added')
        f.sourceRows().push({
          id: randomUUID(),
          intent: 'required',
          target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
          settings: null,
        });
      if (change === 'changed-setting') f.sourceRows()[0].settings = { notifications: 'hideAll' };
      if (change === 'policy')
        f.store.put('subscription', {
          ...f.service.subscription(f.tenant, f.recipe.id),
          retirePreviousAssignments: false,
        });
      if (change === 'empty') f.graph.assignments.set(f.tenant.id + ':' + f.destination.appId, []);
      if (change === 'replacement-target')
        f.destRows()[0].target = { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' };
      if (change === 'paused')
        f.store.put('subscription', {
          ...f.service.subscription(f.tenant, f.recipe.id),
          paused: true,
        });
      const deletesBefore = f.graph.writes.filter((w) => w.method === 'DELETE').length,
        result = await runJob(f, retire);
      assert.equal(
        result.status,
        change === 'paused' ? 'queued' : change === 'policy' ? 'succeeded' : 'failed',
        change,
      );
      assert.equal(
        f.graph.writes.filter((w) => w.method === 'DELETE').length,
        deletesBefore,
        change,
      );
      if (change !== 'added' && change !== 'changed-setting')
        assert.deepEqual(f.sourceRows(), before, change);
    } finally {
      f.store.close();
    }
  }
});
test('an interrupted removal continues with the copied rows that remain and resolves the failed attempt', async () => {
  const f = await moving();
  try {
    const assigned = await runJob(f, f.queue()),
      request = f.graph.request;
    let deletes = 0;
    f.graph.request = async (t, path, method = 'GET', body, options = {}) => {
      if (method === 'DELETE' && ++deletes === 2) throw Error('Graph 503: serviceUnavailable');
      return request(t, path, method, body, options);
    };
    const waiting = await runJob(f, f.store.get('job', assigned.result.retireJobId));
    assert.equal(waiting.status, 'queued');
    assert.equal(f.sourceRows().length, 1);
    f.graph.request = request;
    f.advance(Date.parse(waiting.notBefore) - f.now());
    await f.worker.tick();
    const retry = f.store.get('job', waiting.id);
    assert.equal(retry.status, 'succeeded', retry.error);
    assert.equal(retry.result.removed, 1);
    assert.deepEqual(f.sourceRows(), []);
  } finally {
    f.store.close();
  }
});
test('without the move option the previous version keeps its assignments and no removal is queued', async () => {
  const f = await fixture();
  try {
    const assigned = await runJob(f, f.queue());
    assert.equal(assigned.status, 'succeeded');
    assert.equal(assigned.result.retireJobId, undefined);
    assert.equal(f.store.all('job', f.tenant.id).filter((j) => j.kind === 'retire').length, 0);
    assert.equal(f.sourceRows().length, 1);
  } finally {
    f.store.close();
  }
});
test('an installation app that feeds update-only versions keeps its assignments even when moving is on', async () => {
  const f = await fixture('updateOnly');
  try {
    f.store.put('subscription', {
      ...f.service.subscription(f.tenant, f.recipe.id),
      retirePreviousAssignments: true,
    });
    const assigned = await runJob(f, f.queue());
    assert.equal(assigned.status, 'succeeded', assigned.error);
    assert.equal(assigned.result.retireJobId, undefined);
    assert.equal(f.sourceRows().length, 1);
  } finally {
    f.store.close();
  }
});
const supersedence = '#microsoft.graph.mobileAppSupersedence',
  dependency = '#microsoft.graph.mobileAppDependency';
// A deployment with three versions: an older one an ESP profile still waits for, the previous one and the new one.
// The Intune configuration records what the hand-over asked it to move and how many assignments the previous version still had.
const handoverFixture = async (behavior) => {
  const f = await (behavior === 'moving' ? moving() : fixture(behavior)),
    own = f.tenant.id + ':' + f.app.id;
  // Graph names every relationship's type; the shared fixture leaves it out.
  f.graph.relations.set(
    own,
    (f.graph.relations.get(own) || []).map((r) => ({
      '@odata.type': dependency,
      sourceId: f.app.id,
      targetType: 'child',
      ...r,
    })),
  );
  f.store.put('publication', {
    ...f.store.get('publication', f.publication.id),
    createdAt: '2026-02-01T00:00:00.000Z',
  });
  f.store.put('publication', {
    ...f.store.get('publication', f.destination.id),
    createdAt: '2026-03-01T00:00:00.000Z',
  });
  const oldest = f.store.put('publication', {
    ...f.store.get('publication', f.publication.id),
    id: randomUUID(),
    appId: randomUUID(),
    version: '0.9',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const calls = [];
  f.worker.intuneConfiguration = {
    previewTransition: async (t, source, target, context) => {
      calls.push({
        source,
        target,
        older: [...context.replaceAppIds].sort(),
        assigned: f.sourceRows().length,
      });
      return { steps: [{ kind: 'esp' }, { kind: 'tags' }, { kind: 'category' }] };
    },
    applyTransition: async () => {
      calls.push({ applied: true, assigned: f.sourceRows().length });
    },
  };
  f.store.put('subscription', {
    ...f.service.subscription(f.tenant, f.recipe.id),
    supersedePrevious: true,
  });
  return {
    ...f,
    oldest,
    calls,
    relations: (id) =>
      (f.graph.relations.get(f.tenant.id + ':' + id) || []).map((r) => [
        r['@odata.type'],
        r.targetId,
        r.dependencyType || r.supersedenceType,
      ]),
  };
};
test('moving assignments hands over first: ESP profiles and supersedence follow the new version before the previous one loses its assignments', async () => {
  const f = await handoverFixture('moving');
  try {
    const assigned = await runJob(f, f.queue());
    assert.equal(assigned.status, 'succeeded', assigned.error);
    assert.equal(
      f.store.all('job', f.tenant.id).filter((j) => j.kind === 'handover').length,
      0,
      'the removal hands over, so no separate hand-over is queued',
    );
    const retired = await runJob(f, f.store.get('job', assigned.result.retireJobId));
    assert.equal(retired.status, 'succeeded', retired.error);
    assert.deepEqual(f.calls, [
      {
        source: f.app.id,
        target: f.destination.appId,
        older: [f.app.id, f.oldest.appId].sort(),
        assigned: 2,
      },
      { applied: true, assigned: 2 },
    ]);
    assert.deepEqual(retired.result.handover, {
      espProfiles: 1,
      scopeTags: true,
      categories: 1,
      supersedes: f.app.id,
      warnings: [],
    });
    assert.deepEqual(f.relations(f.destination.appId), [[supersedence, f.app.id, 'update']]);
    assert.deepEqual(f.sourceRows(), []);
    const pub = f.store.get('publication', f.destination.id);
    assert.equal(pub.handedOverFromAppId, f.app.id);
    assert.ok(pub.handedOverAt);
    assert.equal(
      f.service.catchUpHandover(f.tenant, f.recipe.id, pub, 'automatic'),
      null,
      'a version is handed over once',
    );
    assert.ok(
      f.store
        .events(f.tenant.id)
        .some((e) => e.action === 'version.handedOver' && e.detail.supersedes === f.app.id),
    );
  } finally {
    f.store.close();
  }
});
for (const order of ['failed-last', 'succeeded-last', 'failed-only'])
  test(`legacy handover uses succeeded retry proof in arbitrary job order: ${order}`, async (t) => {
    const f = await handoverFixture();
    t.mock.method(Date, 'now', f.now);
    t.after(() => f.store.close());
    const assigned = await runJob(f, f.queue());
    assert.equal(assigned.status, 'succeeded', assigned.error);
    const successor = { ...f.store.get('publication', f.destination.id) };
    delete successor.inheritedAssignmentDigest;
    delete successor.inheritedAssignmentComparisonDigest;
    f.store.put('publication', successor);
    const failedAssignments = inheritedAssignments([
        { ...assigned.payload.inheritancePlan.assignments[0], intent: 'uninstall' },
      ]),
      failed = {
        ...assigned,
        id: 'failed-attempt',
        status: 'failed',
        createdAt: '2026-10-07T10:00:00Z',
        payload: {
          ...assigned.payload,
          inheritancePlan: {
            assignments: failedAssignments,
            digest: revisionHash(failedAssignments),
          },
        },
      },
      all = f.store.all.bind(f.store);
    f.store.put('job', failed);
    t.mock.method(f.store, 'all', (kind, ...args) => {
      const rows = all(kind, ...args);
      if (kind !== 'job') return rows;
      const others = rows.filter((j) => ![assigned.id, failed.id].includes(j.id));
      return [
        ...others,
        ...(order === 'failed-only'
          ? [failed]
          : order === 'failed-last'
            ? [assigned, failed]
            : [failed, assigned]),
      ];
    });
    const handover = all('job', f.tenant.id).find((j) => j.kind === 'handover'),
      done = await runJob(f, handover);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.result.supersedes, f.app.id);
    assert.equal(f.store.get('publication', successor.id).handedOverFromAppId, f.app.id);
    assert.equal(f.calls.filter((c) => c.applied).length, 1);
    assert.equal(f.sourceRows().length, 1);
  });

test('proof plan selection is stable by success, creation time and id', async (t) => {
  const f = await fixture();
  t.mock.method(Date, 'now', f.now);
  t.after(() => f.store.close());
  const base = { kind: 'assign', payload: f.payload },
    attempt = (id, createdAt, status = 'succeeded') => ({
      ...base,
      id,
      createdAt,
      status,
      payload: { ...base.payload, inheritancePlan: { digest: id, assignments: [] } },
    }),
    attempts = [
      attempt('success-z', '2026-10-08T11:00:00Z'),
      attempt('success-a', '2026-10-08T11:00:00Z'),
      attempt('success-old', '2026-10-07T11:00:00Z'),
      attempt('failed-new', '2026-10-08T12:00:00Z', 'failed'),
    ];
  let rows = attempts;
  t.mock.method(f.store, 'all', () => rows);
  for (const order of [attempts, [...attempts].reverse()]) {
    rows = order;
    assert.equal(f.service.proofPlan(f.tenant, f.publication, f.destination).digest, 'success-z');
    assert.equal(
      f.service.proofPlan(f.tenant, f.publication, f.destination, 'failed-new').digest,
      'failed-new',
    );
  }
  rows = [attempts[3]];
  assert.equal(f.service.proofPlan(f.tenant, f.publication, f.destination), undefined);
  assert.equal(
    f.service.proofPlan(f.tenant, f.publication, f.destination, undefined, true).digest,
    'failed-new',
  );
});

function putLegacyHandoverReceipt(f, warnings = []) {
  return f.store.put('publication', {
    ...f.store.get('publication', f.publication.id, f.tenant.id),
    handedOverAt: new Date(f.now()).toISOString(),
    handedOverFromAppId: f.oldest.appId,
    handover: {
      espProfiles: 1,
      scopeTags: true,
      categories: 1,
      supersedes: f.oldest.appId,
      warnings,
    },
  });
}

test('supersedence backfill skips receipts with attribution warnings and records completion', async (t) => {
  const f = await handoverFixture();
  t.after(() => f.store.close());
  putLegacyHandoverReceipt(f, [
    'A supersedence on the new version could not be attributed to FLYTIMP. Review it in Intune.',
  ]);
  f.service.backfillManagedSupersedence();
  assert.deepEqual(f.store.all('managedSupersedence'), []);
  assert.ok(f.store.get('migration', 'managed-supersedence-v1'));
});

test('without moving, the new version is handed over by its own job; a missing permission is reported and the chain stays one step', async () => {
  const f = await handoverFixture();
  try {
    const other = randomUUID(),
      key = (id) => f.tenant.id + ':' + id;
    const managedId = randomUUID(),
      adminTarget = randomUUID();
    putLegacyHandoverReceipt(f);
    f.service.backfillManagedSupersedence();
    const owned = f.store.all('managedSupersedence');
    assert.equal(owned.length, 1);
    assert.equal(owned[0].targetId, f.oldest.appId);
    assert.ok(f.store.get('migration', 'managed-supersedence-v1'));
    f.service.backfillManagedSupersedence();
    assert.deepEqual(f.store.all('managedSupersedence'), owned);
    f.graph.relations.set(key(f.app.id), [
      {
        id: managedId,
        '@odata.type': supersedence,
        targetId: f.oldest.appId,
        supersedenceType: 'update',
        sourceId: f.app.id,
        targetType: 'child',
      },
      {
        id: randomUUID(),
        '@odata.type': supersedence,
        targetId: adminTarget,
        supersedenceType: 'replace',
        sourceId: f.app.id,
        targetType: 'child',
      },
      {
        '@odata.type': dependency,
        targetId: other,
        dependencyType: 'detect',
        sourceId: f.app.id,
        targetType: 'child',
      },
    ]);
    f.graph.relations.set(key(f.destination.appId), [
      {
        '@odata.type': dependency,
        targetId: other,
        dependencyType: 'autoInstall',
        sourceId: f.destination.appId,
        targetType: 'child',
      },
      {
        '@odata.type': supersedence,
        targetId: f.destination.appId,
        supersedenceType: 'update',
        sourceId: randomUUID(),
        targetType: 'parent',
      },
    ]);
    f.worker.intuneConfiguration.previewTransition = async () => {
      throw Object.assign(Error('Graph 403: Forbidden'), { status: 403 });
    };
    const assigned = await runJob(f, f.queue());
    assert.equal(assigned.status, 'succeeded', assigned.error);
    assert.equal(assigned.result.retireJobId, undefined);
    const handover = f.store.all('job', f.tenant.id).find((j) => j.kind === 'handover');
    assert.ok(handover, 'a hand-over is queued when no removal will run');
    const done = await runJob(f, handover);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.result.supersedes, f.app.id);
    assert.equal(done.result.espProfiles, 0);
    assert.match(done.result.warnings.join(), /DeviceManagementServiceConfig\.ReadWrite\.All/);
    assert.match(done.result.warnings.join(), /could not be attributed/);
    assert.deepEqual(
      f.relations(f.destination.appId),
      [
        [dependency, other, 'autoInstall'],
        [supersedence, f.app.id, 'update'],
      ],
      'its own dependencies are kept and a relationship pointing at it is not copied',
    );
    assert.deepEqual(
      f.relations(f.app.id).sort(),
      [
        [supersedence, adminTarget, 'replace'],
        [dependency, other, 'detect'],
      ].sort(),
      'only the managed predecessor was removed',
    );
    assert.equal(f.sourceRows().length, 1, 'the previous version keeps its assignments');
    const writes = f.graph.writes.length,
      again = await runJob(
        f,
        f.worker.enqueue(
          'handover',
          f.tenant.id,
          { ...handover.payload, retryOf: handover.id },
          'automatic',
        ),
      );
    assert.equal(again.status, 'succeeded', again.error);
    assert.equal(f.graph.writes.length, writes, 'a repeated hand-over writes nothing');
  } finally {
    f.store.close();
  }
});

test('a partial supersedence write is retried without touching administrator relationships', async (t) => {
  const f = await handoverFixture();
  t.after(() => f.store.close());
  const appKey = (pub) => `${f.tenant.id}:${pub.appId}`;
  const managed = {
    id: randomUUID(),
    '@odata.type': supersedence,
    targetId: f.oldest.appId,
    supersedenceType: 'update',
  };
  const admin = {
    id: randomUUID(),
    '@odata.type': supersedence,
    targetId: randomUUID(),
    supersedenceType: 'replace',
  };
  const required = {
    id: randomUUID(),
    '@odata.type': dependency,
    targetId: randomUUID(),
    dependencyType: 'detect',
  };
  f.graph.relations.set(appKey(f.publication), [managed, admin, required]);
  f.store.put('managedSupersedence', {
    id: `${f.tenant.id}:${f.tenant.directoryId}:${f.publication.appId}:${managed.targetId}`,
    tenantId: f.tenant.id,
    supersedenceType: 'update',
    relationshipId: managed.id,
  });
  const request = f.graph.request.bind(f.graph);
  let failPrune = true;
  f.graph.request = async (tenant, path, method, body, options) => {
    if (method !== 'POST' || !path.endsWith('/updateRelationships'))
      return request(tenant, path, method, body, options);
    if (path.includes(f.publication.appId) && failPrune) {
      failPrune = false;
      throw Object.assign(Error('Temporary prune failure'), { status: 502 });
    }
    const result = await request(tenant, path, method, body, options);
    const id = path.split('/').at(-2);
    for (const row of f.graph.relations.get(`${tenant.id}:${id}`)) row.id = randomUUID();
    return result;
  };
  const warnings = [];
  const handover = () =>
    f.service.supersede(f.tenant, f.publication, f.destination, undefined, {
      onUnattributed: (message) => warnings.push(message),
    });
  await assert.rejects(handover(), /prune failure/);
  assert.deepEqual(f.graph.relations.get(appKey(f.publication)), [managed, admin, required]);
  const [next] = f.graph.relations.get(appKey(f.destination));
  await handover();
  assert.deepEqual(f.graph.relations.get(appKey(f.destination)), [next]);
  assert.deepEqual(
    f.graph.relations.get(appKey(f.publication)).map((row) => row.targetId),
    [admin.targetId, required.targetId],
  );
  assert.match(warnings.join(), /could not be attributed/);
});
test('an update-only version never supersedes the installation app, and a version that depends on the previous one is not made to supersede it', async () => {
  const f = await handoverFixture('updateOnly');
  try {
    assert.equal((await runJob(f, f.queue())).status, 'succeeded');
    const done = await runJob(
      f,
      f.store.all('job', f.tenant.id).find((j) => j.kind === 'handover'),
    );
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.result.supersedes, null);
    assert.equal(f.graph.writes.filter((w) => w.body?.relationships).length, 0);
  } finally {
    f.store.close();
  }
  const g = await handoverFixture();
  try {
    g.graph.relations.set(g.tenant.id + ':' + g.destination.appId, [
      {
        '@odata.type': dependency,
        targetId: g.app.id,
        dependencyType: 'detect',
        sourceId: g.destination.appId,
        targetType: 'child',
      },
    ]);
    assert.equal((await runJob(g, g.queue())).status, 'succeeded');
    const failed = await runJob(
      g,
      g.store.all('job', g.tenant.id).find((j) => j.kind === 'handover'),
    );
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /depends on the previous version/);
    assert.equal(g.graph.writes.filter((w) => w.body?.relationships).length, 0);
    assert.ok(!g.store.get('publication', g.destination.id).handedOverAt);
  } finally {
    g.store.close();
  }
});
test('a version that received its assignments before hand-over existed is handed over at the next check, once', async () => {
  const f = await handoverFixture();
  try {
    f.graph.assignments.set(
      f.tenant.id + ':' + f.destination.appId,
      structuredClone(f.sourceRows()),
    );
    const pub = f.store.put('publication', {
      ...f.store.get('publication', f.destination.id),
      automatic: true,
      assignmentsInheritedAt: new Date(f.now()).toISOString(),
      inheritedFromAppId: f.app.id,
    });
    const ids = f.worker.catchUpAssignments(f.tenant, f.recipe, [{ published: pub }], 'automatic');
    assert.equal(ids.length, 1);
    const queued = f.store.get('job', ids[0]);
    assert.equal(queued.kind, 'handover');
    assert.equal(queued.payload.previousPublicationId, f.publication.id);
    assert.deepEqual(
      f.worker.catchUpAssignments(f.tenant, f.recipe, [{ published: pub }], 'automatic'),
      [],
    );
    assert.equal(f.store.all('job', f.tenant.id).filter((j) => j.kind === 'handover').length, 1);
    assert.match(
      protectionReasons(f.store, f.tenant.id, { appId: f.app.id, recipeId: f.recipe.id }).join(),
      /Unresolved assignment/,
      'retention keeps the previous version until the hand-over is done',
    );
    const done = await runJob(f, queued);
    assert.equal(done.status, 'succeeded', done.error);
    assert.deepEqual(
      f.calls.map((c) => c.source || 'applied'),
      [f.app.id, 'applied'],
    );
    assert.equal(done.result.supersedes, f.app.id);
    assert.deepEqual(
      f.worker.catchUpAssignments(
        f.tenant,
        f.recipe,
        [{ published: f.store.get('publication', pub.id) }],
        'automatic',
      ),
      [],
    );
  } finally {
    f.store.close();
  }
});

// Use the application wiring, including its lifecycle guard, and the real configuration journal.
// Only Graph's remote resources and transport are simulated.
async function liveHandoverFixture({ retire = true, supersedePrevious = true } = {}) {
  const f = await fixture();
  const c = createApplication({
    store: f.store,
    dataDir: f.data,
    graph: f.graph,
    runner: f.runner,
    password: 'Fixture password 2026!',
  });
  f.worker = c.worker;
  f.service = c.worker.assignmentInheritance;
  f.integration = c.intuneConfiguration;
  f.store.put('subscription', {
    ...f.service.subscription(f.tenant, f.recipe.id),
    retirePreviousAssignments: retire,
    supersedePrevious,
  });
  const predecessor = {
    id: randomUUID(),
    '@odata.type': supersedence,
    targetId: randomUUID(),
    supersedenceType: 'update',
  };
  f.graph.relations.set(f.tenant.id + ':' + f.app.id, [predecessor]);
  f.store.put('managedSupersedence', {
    id: `${f.tenant.id}:${f.tenant.directoryId}:${f.app.id}:${predecessor.targetId}`,
    tenantId: f.tenant.id,
    appId: f.app.id,
    targetId: predecessor.targetId,
    supersedenceType: 'update',
    relationshipId: predecessor.id,
  });
  f.app.roleScopeTagIds = ['7'];
  const profile = {
    id: 'esp-a',
    '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
    showInstallationProgress: true,
    version: 1,
    selectedMobileAppIds: [f.app.id, 'unrelated'],
  };
  const categories = new Map([
      [f.app.id, ['cat-a']],
      [f.destination.appId, []],
    ]),
    writes = [];
  const request = f.graph.request;
  f.graph.request = async (t, path, method = 'GET', body, options = {}) => {
    const url = new URL(
        path.startsWith('https:') ? path : 'https://graph.microsoft.com/v1.0' + path,
      ),
      parts = url.pathname.split('/'),
      appId = parts[parts.indexOf('mobileApps') + 1];
    if (method !== 'GET') {
      await f.beforeMutation?.({ path, method, body, options });
      await options.beforeWrite?.();
    }
    let result;
    if (path.includes('/deviceEnrollmentConfigurations')) {
      if (method === 'GET')
        return structuredClone(path.endsWith('/esp-a') ? profile : { value: [profile] });
      Object.assign(profile, body, { version: profile.version + 1 });
      result = {};
    } else if (path.includes('/roleScopeTags/')) return { id: '7' };
    else if (path.includes('/mobileAppCategories/')) return { id: 'cat-a' };
    else if (parts.includes('categories')) {
      if (method === 'GET') return { value: (categories.get(appId) || []).map((id) => ({ id })) };
      categories.get(appId).push(body['@odata.id'].split('/').at(-1));
      result = {};
    } else result = await request(t, path, method, body, options);
    if (method !== 'GET') {
      writes.push({ path, method, body });
      await f.afterMutation?.({ path, method, body });
    }
    return structuredClone(result);
  };
  const assigned = await runJob(f, f.worker.enqueue('assign', f.tenant.id, f.payload, 'automatic'));
  assert.equal(assigned.status, 'succeeded', assigned.error);
  f.job = retire
    ? f.store.get('job', assigned.result.retireJobId)
    : f.store.all('job', f.tenant.id).find((j) => j.kind === 'handover');
  writes.length = 0;
  return Object.assign(f, { profile, writes, categories });
}

test('retirement retries reconcile their partial handover through the production lifecycle guard', async () => {
  for (const accepted of [false, true]) {
    const f = await liveHandoverFixture();
    try {
      const stop = ({ path }) => {
        if (path.endsWith('/esp-a')) throw Error('ESP response unavailable');
      };
      if (accepted) f.afterMutation = stop;
      else f.beforeMutation = stop;
      const failed = await runJob(f, f.job);
      assert.equal(failed.status, 'failed');
      assert.match(failed.error, /ESP response unavailable/);
      const [operation] = f.integration.activeReferences(f.tenant.id);
      assert.equal(operation.status, 'partial');
      f.beforeMutation = null;
      f.afterMutation = null;
      const retry = await runJob(
        f,
        f.worker.enqueue(
          'retire',
          f.tenant.id,
          { ...failed.payload, retryOf: failed.id },
          'automatic',
        ),
      );
      assert.equal(retry.status, 'succeeded', retry.error);
      assert.equal(f.store.get('job', failed.id).status, 'recovered');
      assert.equal(f.store.get('intuneConfigurationOperation', operation.id).status, 'cancelled');
      assert.equal(f.integration.activeReferences(f.tenant.id).length, 0);
      assert.deepEqual(f.sourceRows(), []);
      assert.deepEqual(f.profile.selectedMobileAppIds, ['unrelated', f.destination.appId]);
      assert.equal(
        f.writes.filter((w) => w.path.endsWith('/esp-a')).length,
        1,
        'an accepted ESP write is not repeated',
      );
    } finally {
      f.store.close();
    }
  }
});

test('an ESP write denied with 403 finishes handover with a warning and closes only its own operation', async () => {
  for (const retire of [false, true])
    for (const supersedePrevious of [false, true]) {
      const f = await liveHandoverFixture({ retire, supersedePrevious });
      try {
        const unrelated = f.store.put('intuneConfigurationOperation', {
          id: randomUUID(),
          tenantId: f.tenant.id,
          directoryId: f.tenant.directoryId,
          recipeId: randomUUID(),
          sourceAppId: randomUUID(),
          targetAppId: randomUUID(),
          origin: 'handover',
          status: 'partial',
          steps: [],
        });
        f.beforeMutation = ({ path }) => {
          if (path.endsWith('/esp-a'))
            throw Object.assign(Error('Graph 403: ESP write denied'), { status: 403 });
        };
        const result = await runJob(f, f.job);
        assert.equal(result.status, 'succeeded', result.error);
        const handover = retire ? result.result.handover : result.result;
        assert.match(handover.warnings.join(), /DeviceManagementServiceConfig/);
        assert.equal(handover.supersedes, supersedePrevious ? f.app.id : null);
        assert.ok(f.store.get('publication', f.destination.id).handedOverAt);
        const operation = f.store
          .all('intuneConfigurationOperation', f.tenant.id)
          .find((o) => o.targetAppId === f.destination.appId);
        assert.equal(operation.status, 'cancelled');
        assert.match(operation.error, /403/);
        assert.ok(
          operation.steps.some((s) => s.status === 'completed'),
          'completed scope tags and categories remain recorded',
        );
        assert.equal(f.store.get('intuneConfigurationOperation', unrelated.id).status, 'partial');
        assert.deepEqual(
          f.profile.selectedMobileAppIds,
          [f.app.id, 'unrelated'],
          'denied ESP membership is unchanged',
        );
        assert.equal(f.sourceRows().length, retire ? 0 : 1);
        const writes = f.writes.length;
        const retry = await runJob(
          f,
          f.worker.enqueue(
            f.job.kind,
            f.tenant.id,
            { ...f.job.payload, retryOf: f.job.id },
            'automatic',
          ),
        );
        assert.equal(retry.status, 'succeeded', retry.error);
        assert.equal(f.writes.length, writes, 'retry does not duplicate accepted changes');
      } finally {
        f.store.close();
      }
    }
});

test('paused or changed policies defer or reject retries before cancelling a partial handover', async () => {
  for (const retire of [false, true])
    for (const change of ['paused', 'policy']) {
      const f = await liveHandoverFixture({ retire });
      try {
        f.afterMutation = ({ path }) => {
          if (path.endsWith('/esp-a')) throw Error('Lost ESP response');
        };
        const failed = await runJob(f, f.job);
        assert.equal(failed.status, 'failed');
        const [operation] = f.integration.activeReferences(f.tenant.id);
        assert.equal(operation.status, 'partial');
        assert.ok(
          f.profile.selectedMobileAppIds.includes(f.destination.appId),
          'the remote write was accepted',
        );
        f.store.put('subscription', {
          ...f.service.subscription(f.tenant, f.recipe.id),
          ...(change === 'paused' ? { paused: true } : { inheritancePolicyId: randomUUID() }),
        });
        f.afterMutation = null;
        const writes = f.writes.length;
        const retry = await runJob(
          f,
          f.worker.enqueue(
            f.job.kind,
            f.tenant.id,
            { ...failed.payload, retryOf: failed.id },
            'automatic',
          ),
        );
        assert.equal(retry.status, change === 'paused' ? 'queued' : 'failed');
        assert.match(retry.error || retry.message, /policy .*changed|paused/i);
        assert.deepEqual(f.store.get('intuneConfigurationOperation', operation.id), operation);
        assert.equal(f.writes.length, writes);
        for (const appId of [f.app.id, f.destination.appId])
          assert.throws(
            () => f.worker.deployment.assertLifecycleAvailable(f.tenant.id, appId, f.recipe.id),
            /pending Intune configuration/,
          );
        assert.match(
          protectionReasons(f.store, f.tenant.id, {
            appId: f.app.id,
            recipeId: f.recipe.id,
          }).join(),
          /Unresolved Intune configuration/,
        );
      } finally {
        f.store.close();
      }
    }
});

test('a pause during a denied ESP write keeps the partial operation instead of treating it as an optional skip', async () => {
  for (const retire of [false, true]) {
    const f = await liveHandoverFixture({ retire });
    try {
      f.beforeMutation = ({ path }) => {
        if (!path.endsWith('/esp-a')) return;
        f.store.put('subscription', {
          ...f.service.subscription(f.tenant, f.recipe.id),
          paused: true,
        });
        throw Object.assign(Error('Graph 403: ESP write denied'), { status: 403 });
      };
      const result = await runJob(f, f.job);
      assert.equal(result.status, 'queued');
      assert.match(result.message, /paused/i);
      assert.equal(f.integration.activeReferences(f.tenant.id).length, 1);
      assert.ok(!f.store.get('publication', f.destination.id).handedOverAt);
      assert.ok(!f.writes.some((w) => w.path.endsWith('/updateRelationships')));
      assert.equal(f.sourceRows().length, 1);
    } finally {
      f.store.close();
    }
  }
});

test('handover checks live replacement assignments and content before changing any Intune configuration', async () => {
  for (const retire of [false, true])
    for (const change of ['empty', 'different', 'content']) {
      const f = await liveHandoverFixture({ retire });
      try {
        if (change === 'empty')
          f.graph.assignments.set(f.tenant.id + ':' + f.destination.appId, []);
        if (change === 'different')
          f.destRows()[0].target = { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' };
        if (change === 'content')
          f.graph.appsByTenant.get(
            f.tenant.id + ':' + f.destination.appId,
          ).committedContentVersion = '';
        const result = await runJob(f, f.job);
        assert.equal(result.status, 'failed', `${retire}/${change}`);
        assert.match(result.error, /Replacement assignments changed|content is not confirmed/);
        assert.equal(f.writes.length, 0);
        assert.deepEqual(f.profile.selectedMobileAppIds, [f.app.id, 'unrelated']);
        assert.ok(!f.store.get('publication', f.destination.id).handedOverAt);
      } finally {
        f.store.close();
      }
    }
});

test('pausing during preparation or a retry stops every kind of handover write', async () => {
  for (const retire of [false, true])
    for (const stage of ['tags', 'category', 'esp', 'supersede-new', 'supersede-old']) {
      const f = await liveHandoverFixture({ retire });
      try {
        const matches = ({ path, body }) =>
          stage === 'tags'
            ? !!body?.roleScopeTagIds
            : stage === 'category'
              ? path.endsWith('/categories/$ref')
              : stage === 'esp'
                ? path.endsWith('/esp-a')
                : path.endsWith(
                    `/${stage === 'supersede-new' ? f.destination.appId : f.app.id}/updateRelationships`,
                  );
        let reached = false;
        f.beforeMutation = async (write) => {
          if (!matches(write)) return;
          reached = true;
          assert.equal(typeof write.options.beforeWrite, 'function');
          // One authorized transport attempt, followed by a pause during throttling/token preparation.
          await write.options.beforeWrite();
          await Promise.resolve();
          f.store.put('subscription', {
            ...f.service.subscription(f.tenant, f.recipe.id),
            paused: true,
          });
        };
        const result = await runJob(f, f.job);
        assert.ok(reached, stage);
        assert.equal(result.status, 'queued');
        assert.match(result.message, /paused/i);
        assert.ok(!f.writes.some(matches), stage);
        assert.ok(!f.store.get('publication', f.destination.id).handedOverAt);
        assert.ok(f.sourceRows().length, 'previous assignments remain');
      } finally {
        f.store.close();
      }
    }
});

test('handover cannot bypass an unrelated publication configuration operation', async () => {
  const f = await liveHandoverFixture();
  try {
    const operation = f.store.put('intuneConfigurationOperation', {
      id: randomUUID(),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      recipeId: f.recipe.id,
      sourceAppId: f.app.id,
      targetAppId: f.destination.appId,
      publicationId: f.destination.id,
      status: 'partial',
      steps: [],
    });
    const result = await runJob(f, f.job);
    assert.equal(result.status, 'queued');
    assert.match(result.message, /pending Intune configuration/);
    assert.equal(f.store.get('intuneConfigurationOperation', operation.id).status, 'partial');
    assert.equal(f.writes.length, 0);
  } finally {
    f.store.close();
  }
});
test('a hand-over that stopped part-way starts again from the current state and closes only its own unfinished operation', async () => {
  const f = await handoverFixture();
  try {
    // The production shape: Remote Desktop Manager's first hand-over stopped at its ESP step and left its operation open.
    const op = (id, extra) =>
      f.store.put('intuneConfigurationOperation', {
        id,
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        recipeId: f.recipe.id,
        sourceAppId: f.app.id,
        targetAppId: f.destination.appId,
        status: 'partial',
        steps: [{ id: '0', kind: 'esp', status: 'running', sourceAppId: f.app.id }],
        ...extra,
      });
    op('stale');
    op('publication', { publicationId: f.destination.id });
    op('transition');
    f.store.put('versionTransition', {
      id: 'transition-plan',
      tenantId: f.tenant.id,
      steps: [{ kind: 'integration', snapshot: { id: 'transition' } }],
    });
    assert.equal((await runJob(f, f.queue())).status, 'succeeded');
    const done = await runJob(
      f,
      f.store.all('job', f.tenant.id).find((j) => j.kind === 'handover'),
    );
    assert.equal(done.status, 'succeeded', done.error);
    assert.deepEqual(
      ['stale', 'publication', 'transition'].map(
        (id) => f.store.get('intuneConfigurationOperation', id).status,
      ),
      ['cancelled', 'partial', 'partial'],
      'operations a publication or a version transition owns are left to them',
    );
    assert.equal(
      f.calls.filter((c) => c.applied).length,
      1,
      'the current state is previewed and applied once',
    );
  } finally {
    f.store.close();
  }
});

// Visibility is independent of the accepted POST, like Intune's eventually consistent list.
function visibility(f, sequence) {
  const list = f.graph.list.bind(f.graph);
  let reads = 0;
  f.graph.list = async (tenant, path) => {
    if (path.endsWith('/' + f.destination.appId + '/assignments') && f.graph.writes.length) {
      const value = sequence[Math.min(reads++, sequence.length - 1)];
      return value === 'planned' ? structuredClone(f.destRows()) : structuredClone(value);
    }
    return list(tenant, path);
  };
  return () => reads;
}
function retirePolicy(f) {
  f.store.put('subscription', {
    ...f.service.subscription(f.tenant, f.recipe.id),
    retirePreviousAssignments: true,
  });
}
const legacyConfirmationError =
  'Intune has not confirmed the inherited assignments. Retry to verify this same job.';

function savedNullPlan(f, withNull = false, ageDays = 7) {
  const assignments = inheritedAssignments([
      {
        intent: 'available',
        target: allUsers,
        settings: {
          ...graphNullSettings,
          ...(withNull ? { inUseSettings: null } : {}),
        },
      },
    ]),
    createdAt = new Date(f.now() - ageDays * 86400000).toISOString(),
    plan = {
      assignments,
      digest: revisionHash(assignments),
      sourceAppId: f.publication.appId,
      sourceRows: assignments.map(revisionHash),
      capturedAt: createdAt,
      writeAttempted: true,
      writeAttemptedAt: createdAt,
      verificationDeadline: new Date(Date.parse(createdAt) + 90 * 60000).toISOString(),
    };
  return f.store.put('job', {
    ...f.queue(),
    createdAt,
    status: 'failed',
    error: legacyConfirmationError,
    code: 'INTUNE_ASSIGNMENT_CONFIRMATION_TIMEOUT',
    dismissedAt: createdAt,
    payload: { ...f.payload, inheritancePlan: plan },
    verification: { state: 'expired', attempts: 49, deadline: plan.verificationDeadline },
  });
}

for (const withNull of [false, true])
  for (const ageDays of [7, 20, 30])
    test(`expired null-drift job heals through worker without Graph writes (plan null: ${withNull}, age: ${ageDays})`, async (t) => {
      const f = await fixture();
      t.mock.method(Date, 'now', f.now);
      t.after(() => f.store.close());
      const job = savedNullPlan(f, withNull, ageDays),
        read = inheritedAssignments([
          {
            intent: 'available',
            target: allUsers,
            settings: {
              ...graphNullSettings,
              ...(!withNull ? { inUseSettings: null } : {}),
            },
          },
        ]);
      assert.notEqual(revisionHash(read), job.payload.inheritancePlan.digest);
      assert.equal(job.payload.inheritancePlan.comparisonDigest, undefined, 'legacy plan');
      f.graph.assignments.set(f.tenant.id + ':' + f.destination.appId, read);
      const request = f.graph.request.bind(f.graph),
        writes = [];
      f.graph.request = async (tenant, path, method = 'GET', ...rest) => {
        if (method !== 'GET') writes.push({ path, method });
        return request(tenant, path, method, ...rest);
      };
      assert.equal(
        f.service.unresolved(f.tenant.id, f.recipe.id, f.payload.inheritance.policyId).id,
        job.id,
      );
      await f.worker.tick();
      const saved = f.store.get('job', job.id);
      assert.equal(saved.status, 'succeeded');
      assert.equal(saved.verification.state, 'confirmed');
      assert.deepEqual(saved.verification.differences, []);
      assert.equal(saved.dismissedAt, job.dismissedAt);
      assert.equal(saved.verification.attempts, 50);
      assert.ok(f.store.get('publication', f.destination.id).assignmentsInheritedAt);
      assert.equal(
        f.service.unresolved(f.tenant.id, f.recipe.id, f.payload.inheritance.policyId),
        undefined,
      );
      assert.deepEqual(writes, []);
      assert.equal(f.graph.writes.length, 0);
    });

test('legacy plan retry and alreadyApplied accept null drift without a write', async (t) => {
  const f = await fixture();
  t.mock.method(Date, 'now', f.now);
  t.after(() => f.store.close());
  const failed = savedNullPlan(f),
    plan = { ...failed.payload.inheritancePlan };
  delete plan.verificationDeadline;
  const job = f.store.put('job', {
    ...failed,
    status: 'queued',
    payload: { ...failed.payload, inheritancePlan: plan },
  });
  f.graph.assignments.set(
    f.tenant.id + ':' + f.destination.appId,
    plan.assignments.map((a) => ({ ...a, settings: { ...a.settings, inUseSettings: null } })),
  );
  await f.service.retry(f.tenant, job);
  await f.worker.run(job);
  const saved = f.store.get('job', job.id);
  assert.equal(saved.status, 'succeeded');
  assert.equal(saved.result.inherited, true);
  assert.ok(f.store.get('publication', f.destination.id).assignmentsInheritedAt);
  assert.equal(f.graph.writes.length, 0);
});

for (const action of ['dismiss', 'restore'])
  test(`healing preserves dismissal pair after final relationship app read: ${action}`, async (t) => {
    const f = await fixture();
    t.mock.method(Date, 'now', f.now);
    t.after(() => f.store.close());
    const job = savedNullPlan(f),
      dismissedAt = action === 'dismiss' ? new Date(f.now()).toISOString() : undefined,
      dismissedBy = action === 'dismiss' ? 'operator-final-read' : undefined,
      request = f.graph.request.bind(f.graph);
    f.store.put('job', {
      ...job,
      dismissedAt: action === 'restore' ? job.dismissedAt : undefined,
      dismissedBy: action === 'restore' ? 'operator-original' : undefined,
    });
    f.graph.assignments.set(
      f.tenant.id + ':' + f.destination.appId,
      job.payload.inheritancePlan.assignments,
    );
    let changed = false;
    f.graph.request = async (tenant, path, method = 'GET', ...rest) => {
      if (!changed && method === 'GET' && path.endsWith('/' + f.publication.appId)) {
        changed = true;
        f.store.put('job', { ...f.store.get('job', job.id), dismissedAt, dismissedBy });
      }
      return request(tenant, path, method, ...rest);
    };
    await f.service.heal();
    assert.equal(changed, true);
    const saved = f.store.get('job', job.id);
    assert.equal(saved.status, 'succeeded');
    assert.equal(saved.verification.state, 'confirmed');
    assert.equal(saved.dismissedAt, dismissedAt);
    assert.equal(saved.dismissedBy, dismissedBy);
    assert.ok(f.store.get('publication', f.destination.id).assignmentsInheritedAt);
    assert.equal(f.graph.writes.length, 0);
  });

test('verification recomputes comparison from legacy assignments and records only bounded differing paths', async (t) => {
  const f = await fixture();
  t.mock.method(Date, 'now', f.now);
  t.after(() => f.store.close());
  const job = savedNullPlan(f),
    read = structuredClone(job.payload.inheritancePlan.assignments);
  read[0].settings.inUseSettings = null;
  assert.equal(f.service.recordVerification(job, read).verification.state, 'confirmed');
  read[0].settings.inUseSettings = { enabled: true };
  read[0].settings.notifications = 'hideAll';
  const differs = f.service.recordVerification(job, read).verification;
  assert.equal(differs.state, 'checking');
  assert.deepEqual(differs.differences, ['settings.inUseSettings', 'settings.notifications']);
  const wrongCache = {
    ...job,
    payload: {
      ...job.payload,
      inheritancePlan: {
        ...job.payload.inheritancePlan,
        comparisonDigest: revisionHash(comparisonAssignments(read)),
      },
    },
  };
  assert.equal(
    f.service.recordVerification(wrongCache, read).verification.state,
    'checking',
    'expected comparison is recomputed, not taken from the stored cache',
  );
  for (let i = 0; i < 25; i++)
    read[0].settings['field' + String(i).padStart(2, '0') + 'x'.repeat(150)] = 'secret-value';
  const bounded = f.service.recordVerification(job, read).verification;
  assert.equal(bounded.differences.length, 20);
  assert.ok(bounded.differences.every((path) => path.length <= 120));
  assert.doesNotMatch(JSON.stringify(bounded), /secret-value|hideAll|enabled.*true/);
  assert.deepEqual(
    f.service.recordVerification(job, read).verification.differences,
    bounded.differences,
  );
});

test('legacy retirement proofs accept null drift on source and successor but reject non-null changes', async (t) => {
  for (const change of ['null', 'notifications', 'installTimeSettings', 'filter']) {
    const f = await fixture();
    t.mock.method(Date, 'now', f.now);
    try {
      retirePolicy(f);
      Object.assign(f.sourceRows()[0], { intent: 'available', settings: { ...graphNullSettings } });
      const job = f.queue();
      await f.worker.run(job);
      const assigned = f.store.get('job', job.id),
        plan = { ...assigned.payload.inheritancePlan };
      assert.equal(plan.digest, revisionHash(inheritedAssignments(plan.assignments)));
      assert.equal(plan.comparisonDigest, revisionHash(comparisonAssignments(plan.assignments)));
      delete plan.comparisonDigest;
      delete plan.sourceAssignments;
      f.store.put('job', { ...assigned, payload: { ...assigned.payload, inheritancePlan: plan } });
      const publication = { ...f.store.get('publication', f.destination.id) };
      delete publication.inheritedAssignmentComparisonDigest;
      f.store.put('publication', publication);
      const retire = f.store.get('job', assigned.result.retireJobId),
        payload = { ...retire.payload };
      delete payload.expectedAssignments;
      delete payload.expectedSuccessorComparisonDigest;
      f.sourceRows()[0].settings.inUseSettings = null;
      f.destRows()[0].settings.inUseSettings = null;
      if (change === 'notifications') f.destRows()[0].settings.notifications = 'hideAll';
      if (change === 'installTimeSettings')
        f.destRows()[0].settings.installTimeSettings = { deadlineDateTime: '2026-10-09T12:00:00Z' };
      if (change === 'filter')
        f.destRows()[0].target.deviceAndAppManagementAssignmentFilterId = randomUUID();
      await f.worker.run(f.store.put('job', { ...retire, payload }));
      const retired = f.store.get('job', retire.id);
      assert.equal(retired.status, change === 'null' ? 'succeeded' : 'failed', retired.error);
      if (change !== 'null')
        assert.equal(
          retired.error,
          'Replacement assignments changed. The previous version keeps its assignments.',
        );
      assert.equal(f.sourceRows().length, change === 'null' ? 0 : 1);
      assert.equal(f.graph.writes.filter((w) => w.body?.mobileAppAssignments).length, 1);
    } finally {
      f.store.close();
    }
  }
});

for (const lockApp of ['source', 'destination'])
  test(`waiting confirmation tolerates a ${lockApp} edit lock without another POST`, async (t) => {
    const f = await fixture();
    t.mock.method(Date, 'now', f.now);
    t.after(() => f.store.close());
    visibility(f, [[]]);
    const job = f.queue();
    await f.worker.run(job);
    const saved = f.store.get('job', job.id),
      key = f.tenant.id + ':' + (lockApp === 'source' ? f.publication.appId : f.destination.appId);
    f.advance(60000);
    f.worker.deployment.locks.add(key);
    await f.worker.run(f.store.get('job', job.id));
    const waiting = f.store.get('job', job.id);
    assert.equal(waiting.status, 'queued');
    assert.equal(waiting.verification.state, 'waiting');
    assert.equal(waiting.verification.deadline, saved.verification.deadline);
    assert.equal(Date.parse(waiting.notBefore), f.now() + 60000);
    assert.equal(f.worker.deployment.locks.has(key), true, 'the operator keeps its lock');
    assert.equal(f.graph.writes.length, 1);
    f.worker.deployment.locks.delete(key);
    visibility(f, ['planned']);
    f.advance(60000);
    await f.worker.run(f.store.get('job', job.id));
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.equal(f.graph.writes.length, 1);
  });

for (const [label, properties, message] of [
  ['502', { status: 502 }, 'Graph 502: Bad gateway'],
  ['408', { status: 408 }, 'Graph 408: Request timeout'],
  ['timeout', { name: 'TimeoutError' }, 'The operation was aborted due to timeout'],
  ['reset', { cause: { code: 'ECONNRESET' } }, 'fetch failed'],
  ['closed', { cause: { code: 'UND_ERR_SOCKET' } }, 'fetch failed'],
])
  for (const read of ['source app', 'destination app', 'deployment app', 'assignments'])
    test(`waiting confirmation tolerates ${label} during ${read} read and later finalizes`, async (t) => {
      const f = await fixture();
      t.mock.method(Date, 'now', f.now);
      t.after(() => f.store.close());
      visibility(f, [[]]);
      const job = f.queue();
      await f.worker.run(job);
      const saved = f.store.get('job', job.id),
        request = f.graph.request.bind(f.graph);
      let destinationReads = 0,
        failures = 0;
      f.graph.request = async (tenant, path, method = 'GET', ...args) => {
        if (method === 'GET' && path.endsWith('/' + f.destination.appId)) destinationReads++;
        const matches =
          (read === 'source app' && path.endsWith('/' + f.publication.appId)) ||
          (read === 'destination app' &&
            destinationReads === 1 &&
            path.endsWith('/' + f.destination.appId)) ||
          (read === 'deployment app' &&
            destinationReads === 2 &&
            path.endsWith('/' + f.destination.appId));
        if (method === 'GET' && matches && failures++ === 0)
          throw Object.assign(Error(message), properties);
        return request(tenant, path, method, ...args);
      };
      if (read === 'assignments') {
        const list = f.graph.list.bind(f.graph);
        f.graph.list = async (tenant, path) => {
          if (path.endsWith('/' + f.destination.appId + '/assignments') && failures++ === 0)
            throw Object.assign(Error(message), properties);
          return list(tenant, path);
        };
      }
      f.advance(60000);
      await f.worker.run(f.store.get('job', job.id));
      const waiting = f.store.get('job', job.id);
      assert.equal(waiting.status, 'queued', waiting.error);
      assert.equal(waiting.verification.state, 'waiting');
      assert.equal(waiting.verification.deadline, saved.verification.deadline);
      assert.equal(Date.parse(waiting.notBefore), f.now() + 60000);
      assert.equal(f.worker.deployment.locks.size, 0);
      assert.equal(f.graph.writes.length, 1);
      f.graph.request = request;
      visibility(f, ['planned']);
      f.advance(60000);
      await f.worker.run(f.store.get('job', job.id));
      assert.equal(f.store.get('job', job.id).status, 'succeeded');
      assert.equal(f.graph.writes.length, 1);
    });

for (const failure of ['reset', 'timeout'])
  for (const stage of ['first read', 'waiting poll'])
    test(`real Graph ${failure} during confirmation ${stage} waits and later finalizes`, async (t) => {
      const f = await fixture();
      t.mock.method(Date, 'now', f.now);
      t.after(() => f.store.close());
      if (stage === 'waiting poll') visibility(f, [[]]);
      const graph = new Graph('', '');
      graph.accessToken = async () => 'fixture-token';
      t.mock.method(globalThis, 'fetch', async () => {
        if (failure === 'timeout')
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        throw new TypeError('fetch failed', {
          cause: Object.assign(Error('reset'), { code: 'ECONNRESET' }),
        });
      });
      const job = f.queue();
      if (stage === 'waiting poll') {
        await f.worker.run(job);
        f.advance(60000);
      }
      const request = f.graph.request.bind(f.graph);
      let failed = false;
      f.graph.request = async (tenant, path, method = 'GET', ...args) => {
        if (
          !failed &&
          method === 'GET' &&
          f.graph.writes.length &&
          path.endsWith('/' + f.destination.appId)
        ) {
          failed = true;
          return graph.request(tenant, path, method, ...args);
        }
        return request(tenant, path, method, ...args);
      };
      await f.worker.run(f.store.get('job', job.id));
      const waiting = f.store.get('job', job.id);
      assert.equal(failed, true);
      assert.equal(waiting.status, 'queued', waiting.error);
      assert.equal(waiting.verification.state, 'waiting');
      assert.equal(
        waiting.verification.deadline,
        waiting.payload.inheritancePlan.verificationDeadline,
      );
      assert.equal(Date.parse(waiting.notBefore), f.now() + 60000);
      assert.equal(f.graph.writes.length, 1);
      assert.equal(f.worker.deployment.locks.size, 0);
      f.graph.request = request;
      visibility(f, ['planned']);
      f.advance(60000);
      await f.worker.run(f.store.get('job', job.id));
      assert.equal(f.store.get('job', job.id).status, 'succeeded');
      assert.equal(f.graph.writes.length, 1);
    });

for (const [label, properties, message] of [
  ['502', { status: 502 }, 'Graph 502: Bad gateway'],
  ['timeout', { name: 'TimeoutError' }, 'The operation was aborted due to timeout'],
  ['reset', { cause: { code: 'ECONNRESET' } }, 'fetch failed'],
]) {
  test(`accepted POST survives ${label} on its first confirmation read and later finalizes`, async (t) => {
    const f = await fixture();
    t.mock.method(Date, 'now', f.now);
    t.after(() => f.store.close());
    const list = f.graph.list.bind(f.graph);
    let failures = 0;
    f.graph.list = async (tenant, path) => {
      if (
        path.endsWith('/' + f.destination.appId + '/assignments') &&
        f.graph.writes.length &&
        failures++ === 0
      )
        throw Object.assign(Error(message), properties);
      return list(tenant, path);
    };
    const job = f.queue();
    await f.worker.run(job);
    const waiting = f.store.get('job', job.id),
      plan = waiting.payload.inheritancePlan;
    assert.equal(waiting.status, 'queued', waiting.error);
    assert.equal(waiting.verification.state, 'waiting');
    assert.equal(waiting.verification.deadline, plan.verificationDeadline);
    assert.equal(waiting.verification.observedCount, undefined, 'no read succeeded yet');
    assert.equal(waiting.verification.checkedAt, undefined);
    assert.equal(waiting.verification.attempts, undefined);
    assert.equal(plan.verificationJobId, job.id);
    assert.equal(Date.parse(waiting.notBefore), f.now() + 60000);
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.worker.deployment.locks.size, 0);
    f.advance(60000);
    await f.worker.run(f.store.get('job', job.id));
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.equal(f.store.get('job', job.id).verification.observedCount, 1);
    assert.equal(f.graph.writes.length, 1, 'later confirmation must remain read-only');
  });

  test(`a ${label} from the POST itself leaves a read-only verification checkpoint`, async (t) => {
    const f = await fixture();
    t.mock.method(Date, 'now', f.now);
    t.after(() => f.store.close());
    const request = f.graph.request.bind(f.graph);
    let posts = 0;
    f.graph.request = async (tenant, path, method = 'GET', body, options = {}) => {
      if (method === 'POST' && path.endsWith('/' + f.destination.appId + '/assign')) {
        await options.beforeWrite?.();
        posts++;
        throw Object.assign(Error(message), properties);
      }
      return request(tenant, path, method, body, options);
    };
    const job = f.queue();
    await f.worker.run(job);
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'queued');
    assert.equal(failed.error, undefined);
    assert.equal(failed.payload.inheritancePlan.verificationJobId, job.id);
    assert.ok(failed.payload.inheritancePlan.verificationDeadline);
    assert.equal(failed.verification?.state, 'waiting');
    assert.equal(posts, 1);
    assert.equal(f.graph.writes.length, 0);
    assert.equal(f.worker.deployment.locks.size, 0);
  });
}

test('accepted POST first-read failures stay bounded by its deadline across restart', async (t) => {
  const f = await fixture();
  t.mock.method(Date, 'now', f.now);
  t.after(() => f.store.close());
  const list = f.graph.list.bind(f.graph);
  f.graph.list = async (tenant, path) => {
    if (path.endsWith('/' + f.destination.appId + '/assignments') && f.graph.writes.length)
      throw Object.assign(Error('Graph 502: Bad gateway'), { status: 502 });
    return list(tenant, path);
  };
  const job = f.queue();
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  assert.equal(waiting.status, 'queued', waiting.error);
  const deadline = Date.parse(waiting.payload.inheritancePlan.verificationDeadline);
  // Recover a write checkpoint that never got as far as saving a successful read.
  f.store.put('job', { ...waiting, status: 'running', verification: undefined });
  f.worker.recover();
  f.advance(deadline - f.now() - 1000);
  await f.worker.run(f.store.get('job', job.id));
  assert.equal(f.store.get('job', job.id).status, 'queued');
  assert.equal(Date.parse(f.store.get('job', job.id).notBefore), deadline);
  f.advance(1000);
  await f.worker.run(f.store.get('job', job.id));
  const failed = f.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'INTUNE_ASSIGNMENT_CONFIRMATION_TIMEOUT');
  assert.equal(failed.verification.state, 'expired');
  assert.match(failed.error, /no confirmation read succeeded/);
  assert.doesNotMatch(failed.error, /none found/);
  assert.equal(f.graph.writes.length, 1);
});

test('waiting transient retries remain bounded by the deadline and guard failures still stop immediately', async (t) => {
  for (const obstacle of ['lock', '502', 'non-JSON 502', 'non-JSON 403', 'timeout', 'guard']) {
    const f = await fixture();
    t.mock.method(Date, 'now', f.now);
    try {
      visibility(f, [[]]);
      const job = f.queue();
      await f.worker.run(job);
      const deadline = Date.parse(f.store.get('job', job.id).verification.deadline);
      f.advance(deadline - f.now() - 1000);
      if (obstacle === 'lock')
        f.worker.deployment.locks.add(f.tenant.id + ':' + f.destination.appId);
      if (obstacle === 'guard')
        f.store.put('subscription', {
          ...f.service.subscription(f.tenant, f.recipe.id),
          paused: true,
        });
      if (['502', 'non-JSON 502', 'non-JSON 403', 'timeout'].includes(obstacle)) {
        const list = f.graph.list.bind(f.graph);
        f.graph.list = async (tenant, path) => {
          if (path.endsWith('/' + f.destination.appId + '/assignments'))
            throw Object.assign(
              Error(obstacle === '502' ? 'Graph 502: Bad gateway' : 'Read timed out'),
              obstacle.startsWith('non-JSON')
                ? { code: 'GRAPH_NON_JSON', httpStatus: Number(obstacle.slice(-3)) }
                : obstacle === '502'
                  ? { status: 502 }
                  : { code: 'ETIMEDOUT' },
            );
          return list(tenant, path);
        };
      }
      await f.worker.run(f.store.get('job', job.id));
      const waiting = f.store.get('job', job.id);
      if (obstacle === 'guard') {
        assert.equal(waiting.status, 'queued');
        assert.match(waiting.message, /paused/i);
      } else if (obstacle === 'non-JSON 403') {
        assert.equal(waiting.status, 'failed');
        assert.equal(waiting.code, 'GRAPH_NON_JSON');
      } else {
        assert.equal(waiting.status, 'queued', waiting.error);
        assert.equal(Date.parse(waiting.notBefore), deadline);
        f.advance(1000);
        await f.worker.run(f.store.get('job', job.id));
        const failed = f.store.get('job', job.id);
        assert.equal(failed.status, 'failed');
        assert.equal(failed.code, 'INTUNE_ASSIGNMENT_CONFIRMATION_TIMEOUT');
        assert.equal(failed.verification.state, 'expired');
      }
      assert.equal(f.graph.writes.length, 1);
    } finally {
      f.store.close();
    }
  }
});

test('a paused inheritance job can read and settle an earlier write before finalizing', async () => {
  const f = await fixture();
  try {
    visibility(f, [[]]);
    const job = f.queue();
    await f.worker.run(job);
    const subscription = f.service.subscription(f.tenant, f.recipe.id);
    f.store.put('subscription', { ...subscription, paused: true });
    visibility(f, ['planned']);
    f.advance(60_000);
    await f.worker.run(f.store.get('job', job.id));
    const settled = f.store.get('job', job.id);
    assert.equal(settled.verification.state, 'confirmed');
    assert.equal(settled.status, 'queued');
    assert.equal(
      f.service.unresolved(f.tenant.id, f.recipe.id, subscription.inheritancePolicyId),
      undefined,
    );
    assert.equal(f.graph.writes.length, 1);
    assert.equal(
      f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId,
      f.publication.id,
    );
    f.store.put('subscription', subscription);
    f.advance(60_000);
    await f.worker.run(f.store.get('job', job.id));
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.equal(f.graph.writes.length, 1);
  } finally {
    f.store.close();
  }
});

test('waiting retries recover earlier failed attempts only after the retry chain confirms', async (t) => {
  const f = await fixture();
  t.mock.method(Date, 'now', f.now);
  t.after(() => f.store.close());
  visibility(f, [[]]);
  const first = f.worker.enqueue(
    'assign',
    f.tenant.id,
    { ...f.payload, automatic: false },
    'operator',
  );
  await f.worker.run(first);
  const expire = async (job) => {
    f.advance(Date.parse(f.store.get('job', job.id).verification.deadline) - f.now());
    await f.worker.run(f.store.get('job', job.id));
    return f.store.get('job', job.id);
  };
  const failedA = await expire(first);
  assert.equal(failedA.status, 'failed');
  // Intune still lists nothing, so an explicit retry sends the saved plan again.
  f.graph.assignments.set(f.tenant.id + ':' + f.destination.appId, []);
  const retry = async (old) =>
    f.worker.enqueue(
      'assign',
      f.tenant.id,
      {
        ...(await f.service.retry(f.tenant, old)),
        retryOf: old.id,
      },
      'operator',
    );
  const second = await retry(failedA);
  await f.worker.run(second);
  assert.equal(f.store.get('job', second.id).verification.state, 'waiting');
  assert.equal(f.store.get('job', first.id).status, 'failed');
  assert.equal(f.store.get('job', first.id).recoveredBy, undefined);
  const failedB = await expire(second);
  assert.equal(failedB.status, 'failed');
  assert.equal(f.store.get('job', first.id).status, 'failed');
  f.graph.assignments.set(f.tenant.id + ':' + f.destination.appId, []);
  const third = await retry(failedB);
  await f.worker.run(third);
  assert.equal(f.store.get('job', first.id).status, 'failed');
  assert.equal(f.store.get('job', second.id).status, 'failed');
  visibility(f, ['planned']);
  f.advance(60000);
  await f.worker.run(f.store.get('job', third.id));
  assert.equal(f.store.get('job', third.id).status, 'succeeded');
  for (const old of [first, second]) {
    assert.equal(f.store.get('job', old.id).status, 'recovered');
    assert.equal(f.store.get('job', old.id).recoveredBy, third.id);
  }
  assert.equal(f.graph.writes.length, 3);
});

for (const action of ['dismiss confirmed', 'dismiss unconfirmed', 'delete', 'cancel', 'supersede'])
  test(`self-heal preserves a job ${action} while its Graph read is pending`, async (t) => {
    const f = await fixture();
    t.mock.method(Date, 'now', f.now);
    t.after(() => f.store.close());
    retirePolicy(f);
    const failed = await legacyFailure(f);
    visibility(f, action === 'dismiss unconfirmed' ? [[]] : ['planned']);
    const list = f.graph.list.bind(f.graph);
    let entered, release;
    const reading = new Promise((resolve) => {
        entered = resolve;
      }),
      resume = new Promise((resolve) => {
        release = resolve;
      });
    f.graph.list = async (tenant, path) => {
      if (path.endsWith('/' + f.destination.appId + '/assignments')) {
        entered();
        await resume;
      }
      return list(tenant, path);
    };
    const heal = f.service.heal();
    await reading;
    if (action.startsWith('dismiss'))
      f.store.put('job', { ...failed, dismissedAt: new Date(f.now()).toISOString() });
    if (action === 'delete') f.store.remove('job', failed.id);
    if (action === 'cancel') f.store.put('job', { ...failed, status: 'cancelled' });
    if (action === 'supersede')
      f.store.put('job', {
        ...failed,
        id: randomUUID(),
        payload: { ...failed.payload, retryOf: failed.id },
      });
    release();
    await heal;
    const saved = f.store.get('job', failed.id);
    if (action === 'dismiss confirmed') {
      assert.equal(saved.status, 'succeeded');
      assert.equal(saved.dismissedAt, new Date(f.now()).toISOString());
      assert.equal(saved.verification.state, 'confirmed');
      assert.ok(f.store.get('publication', f.destination.id).assignmentsInheritedAt);
      assert.equal(f.store.all('job').filter((j) => j.kind === 'retire').length, 1);
    } else if (action === 'delete') assert.equal(saved, null);
    else {
      assert.equal(saved.status, action === 'cancel' ? 'cancelled' : 'failed');
      if (action === 'dismiss unconfirmed') {
        assert.equal(saved.dismissedAt, new Date(f.now()).toISOString());
        assert.equal(saved.verification.state, 'expired');
        assert.equal(saved.verification.observedCount, 0);
        assert.equal(saved.error, failed.error);
      } else {
        assert.deepEqual(saved.verification, failed.verification);
        assert.deepEqual(saved.payload.inheritancePlan, failed.payload.inheritancePlan);
      }
    }
    if (action !== 'dismiss confirmed') {
      assert.equal(f.store.get('publication', f.destination.id).assignmentsInheritedAt, undefined);
      assert.equal(f.store.all('job').filter((j) => j.kind === 'retire').length, 0);
    }
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.worker.deployment.locks.size, 0);
  });

test('confirmation polls accepted assignments inside the window without another POST', async () => {
  const f = await fixture();
  try {
    const reads = visibility(f, [[], [], 'planned']),
      job = f.queue();
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.equal(reads(), 3);
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.store.get('publication', f.destination.id).inheritedAssignmentCount, 1);
  } finally {
    f.store.close();
  }
});

test('waiting confirmation releases locks, blocks the next version and finalizes once after back-off', async () => {
  const f = await fixture();
  try {
    retirePolicy(f);
    visibility(f, [[]]);
    const job = f.queue();
    await f.worker.run(job);
    const waiting = f.store.get('job', job.id);
    assert.equal(waiting.status, 'queued');
    assert.equal(waiting.verification.state, 'waiting');
    assert.equal(waiting.verification.observedCount, 0);
    assert.equal(waiting.verification.expectedCount, 1);
    assert.equal(Date.parse(waiting.verification.deadline), Date.parse('2026-10-08T13:30:00Z'));
    assert.equal(Date.parse(waiting.notBefore), f.now() + 60000);
    assert.equal(f.worker.deployment.locks.size, 0);
    assert.equal(
      f.service.unresolved(f.tenant.id, f.recipe.id, f.payload.inheritance.policyId).id,
      job.id,
    );
    const earlier = f.store.put('job', {
      ...waiting,
      id: randomUUID(),
      status: 'failed',
      createdAt: new Date(Date.parse(waiting.createdAt) - 1).toISOString(),
      error: legacyConfirmationError,
    });
    visibility(f, ['planned']);
    await f.worker.tick();
    assert.equal(f.store.get('job', job.id).status, 'queued', 'queue honors notBefore');
    f.advance(60000);
    await f.worker.tick();
    const done = f.store.get('job', job.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.verification.state, 'confirmed');
    assert.equal(f.store.get('job', earlier.id).status, 'recovered');
    assert.equal(
      f.store.get('publication', f.destination.id).inheritedAssignmentDigest,
      done.payload.inheritancePlan.digest,
    );
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.store.all('job').filter((j) => j.kind === 'retire').length, 1);
    await f.service.heal();
    assert.equal(f.store.all('job').filter((j) => j.kind === 'retire').length, 1);
  } finally {
    f.store.close();
  }
});

test('differing read-backs are recorded with bounded redacted targets and can later confirm', async () => {
  const f = await fixture();
  try {
    const groupId = randomUUID();
    const rows = Array.from({ length: 25 }, () => ({
      intent: 'required',
      target: {
        '@odata.type': '#microsoft.graph.groupAssignmentTarget',
        groupId,
        deviceAndAppManagementAssignmentFilterType: 'exclude',
        secret: 'secret-value',
      },
      settings: { token: 'secret-value' },
      secret: 'secret-value',
    }));
    visibility(f, [rows]);
    const job = f.queue();
    await f.worker.run(job);
    const waiting = f.store.get('job', job.id);
    assert.equal(waiting.status, 'queued');
    assert.equal(waiting.verification.observedCount, 25);
    assert.equal(waiting.verification.observed.length, 20);
    assert.deepEqual(waiting.verification.observed[0], {
      intent: 'required',
      targetType: 'microsoft.graph.groupAssignmentTarget',
      groupId,
      filterType: 'exclude',
    });
    assert.doesNotMatch(JSON.stringify(waiting.verification), /secret-value/);
    visibility(f, ['planned']);
    f.advance(60000);
    await f.worker.tick();
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.equal(f.graph.writes.length, 1);
  } finally {
    f.store.close();
  }
});

test('the confirmation deadline permits a retry only after an empty read', async () => {
  for (const rows of [[], [{ intent: 'available', target: allUsers, settings: null }]]) {
    const f = await fixture();
    try {
      visibility(f, [rows]);
      const job = f.queue();
      await f.worker.run(job);
      const waiting = f.store.get('job', job.id);
      assert.equal(waiting.status, 'queued');
      f.advance(Date.parse(waiting.verification.deadline) - f.now());
      await f.worker.tick();
      const failed = f.store.get('job', job.id);
      assert.equal(failed.status, rows.length ? 'failed' : 'queued');
      assert.equal(failed.code, 'INTUNE_ASSIGNMENT_CONFIRMATION_TIMEOUT');
      assert.equal(failed.verification.state, 'expired');
      assert.equal(failed.verification.settled, true);
      assert.match(failed.error || failed.message, /90 minutes/);
      assert.match(
        failed.error || failed.message,
        rows.length ? /1 assignment\(s\) found that differ from the plan/ : /none found/,
      );
      assert.equal(f.graph.writes.length, 1);
      assert.equal(f.store.get('publication', f.destination.id).assignmentsInheritedAt, undefined);
    } finally {
      f.store.close();
    }
  }
});

test('restart preserves waiting checkpoints and recovers an in-flight verification read-only', async () => {
  const f = await fixture();
  try {
    visibility(f, [[]]);
    const job = f.queue();
    await f.worker.run(job);
    const waiting = f.store.get('job', job.id);
    f.worker.recover();
    assert.equal(f.store.get('job', job.id).status, 'queued');
    f.store.put('job', { ...waiting, status: 'running' });
    f.worker.recover();
    const recovered = f.store.get('job', job.id);
    assert.equal(recovered.status, 'queued');
    assert.equal(recovered.verification.deadline, waiting.verification.deadline);
    f.worker.assignmentInheritance = new AssignmentInheritance(f.store, f.worker, {
      now: f.now,
      sleep: async (ms) => f.advance(ms),
    });
    visibility(f, ['planned']);
    f.advance(60000);
    await f.worker.tick();
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.equal(f.graph.writes.length, 1);
  } finally {
    f.store.close();
  }
});

async function legacyFailure(f) {
  visibility(f, [[]]);
  const job = f.queue();
  await f.worker.run(job);
  const saved = f.store.get('job', job.id),
    plan = { ...saved.payload.inheritancePlan };
  delete plan.targetAppId;
  delete plan.sourceUpdatesOnly;
  delete plan.installRequirements;
  delete plan.verificationDeadline;
  delete plan.writeAttemptedAt;
  delete plan.verificationJobId;
  return f.store.put('job', {
    ...saved,
    status: 'failed',
    error: legacyConfirmationError,
    code: undefined,
    verification: {},
    verificationPasses: undefined,
    notBefore: undefined,
    startedAt: plan.capturedAt,
    finishedAt: new Date(Date.parse(plan.capturedAt) + 7000).toISOString(),
    payload: { ...saved.payload, inheritancePlan: plan },
  });
}

for (const confirmed of [true, false])
  test(`self-heal includes previously dismissed legacy failures when ${confirmed ? 'confirmed' : 'unconfirmed'}`, async (t) => {
    const f = await fixture();
    t.mock.method(Date, 'now', f.now);
    t.after(() => f.store.close());
    const failed = await legacyFailure(f),
      dismissedAt = new Date(f.now()).toISOString();
    f.store.put('job', { ...failed, dismissedAt });
    assert.equal(
      f.service.unresolved(f.tenant.id, f.recipe.id, f.payload.inheritance.policyId).id,
      failed.id,
    );
    visibility(f, confirmed ? ['planned'] : [[]]);
    await f.worker.tick();
    const saved = f.store.get('job', failed.id);
    assert.equal(saved.status, confirmed ? 'succeeded' : 'failed');
    assert.equal(saved.dismissedAt, dismissedAt);
    assert.equal(saved.verification.state, confirmed ? 'confirmed' : 'expired');
    assert.equal(saved.verification.observedCount, confirmed ? 1 : 0);
    if (confirmed) {
      assert.equal(
        f.service.unresolved(f.tenant.id, f.recipe.id, f.payload.inheritance.policyId),
        undefined,
      );
      assert.equal(
        f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId,
        f.destination.id,
      );
    } else {
      assert.equal(saved.error, failed.error);
      assert.equal(
        f.service.unresolved(f.tenant.id, f.recipe.id, f.payload.inheritance.policyId).id,
        failed.id,
      );
    }
    assert.equal(f.graph.writes.length, 1, 'healing never sends assignments');
  });

test('worker self-heals legacy and timeout failures read-only and enqueues retirement once', async () => {
  for (const timeout of [false, true]) {
    const f = await fixture();
    try {
      retirePolicy(f);
      let failed = await legacyFailure(f);
      if (timeout)
        failed = f.store.put('job', {
          ...failed,
          error: 'Confirmation timed out.',
          code: 'INTUNE_ASSIGNMENT_CONFIRMATION_TIMEOUT',
        });
      visibility(f, ['planned']);
      await f.worker.tick();
      assert.equal(f.store.get('job', failed.id).status, 'succeeded');
      assert.equal(f.graph.writes.filter((w) => w.body?.mobileAppAssignments).length, 1);
      assert.equal(f.store.all('job').filter((j) => j.kind === 'retire').length, 1);
      f.advance(300000);
      await f.worker.tick();
      assert.equal(f.store.all('job').filter((j) => j.kind === 'retire').length, 1);
    } finally {
      f.store.close();
    }
  }
});

test('self-heal accepts matching unknown writes and keeps conflicting or unwritten plans visible', async () => {
  for (const reason of [
    'differs',
    'inherited',
    'old',
    'superseded',
    'not written',
    'other error',
  ]) {
    const f = await fixture();
    try {
      const failed = await legacyFailure(f);
      if (reason === 'not written')
        f.store.put('job', {
          ...failed,
          payload: {
            ...failed.payload,
            inheritancePlan: { ...failed.payload.inheritancePlan, writeAttempted: false },
          },
        });
      if (reason === 'other error')
        f.store.put('job', { ...failed, error: 'An unrelated assignment failure.' });
      visibility(
        f,
        reason === 'differs'
          ? [[{ intent: 'available', target: allUsers, settings: null }]]
          : ['planned'],
      );
      if (reason === 'inherited')
        f.store.put('publication', {
          ...f.destination,
          assignmentsInheritedAt: new Date(f.now()).toISOString(),
        });
      if (reason === 'old')
        f.store.put('job', {
          ...failed,
          createdAt: new Date(f.now() - 30 * 86400000 - 1).toISOString(),
        });
      if (reason === 'superseded') {
        f.advance(1);
        f.store.put('job', {
          ...failed,
          id: randomUUID(),
          status: 'cancelled',
          createdAt: new Date(f.now()).toISOString(),
        });
      }
      await f.worker.tick();
      assert.equal(
        f.store.get('job', failed.id).status,
        ['old', 'other error', 'superseded'].includes(reason) ? 'succeeded' : 'failed',
        reason,
      );
      assert.equal(f.graph.writes.length, 1);
    } finally {
      f.store.close();
    }
  }
});

test('waiting deadlines and read-only checkpoints survive closing and reopening SQLite', async () => {
  const f = await fixture();
  let store = f.store;
  try {
    visibility(f, [[]]);
    const job = f.queue();
    await f.worker.run(job);
    const saved = store.get('job', job.id);
    store.close();
    store = new Store(join(f.data, 'db.sqlite'), { now: f.now });
    const worker = new Worker(store, f.graph, f.worker.root, f.data, f.runner, { now: f.now });
    worker.deployment = new Deployment(store, f.graph);
    worker.assignmentInheritance = new AssignmentInheritance(store, worker, {
      now: f.now,
      sleep: async (ms) => f.advance(ms),
    });
    worker.recover();
    assert.deepEqual(store.get('job', job.id).verification, saved.verification);
    assert.equal(store.get('job', job.id).notBefore, saved.notBefore);
    assert.equal(store.get('job', job.id).status, 'queued');
    visibility(f, ['planned']);
    f.advance(60000);
    await worker.tick();
    assert.equal(store.get('job', job.id).status, 'succeeded');
    assert.equal(
      store.get('job', job.id).payload.inheritancePlan.verificationDeadline,
      saved.verification.deadline,
    );
    assert.equal(f.graph.writes.length, 1);
  } finally {
    store.close();
  }
});

test('every automatic back-off is bounded by the original write deadline and never repeats the POST', async () => {
  const f = await fixture();
  try {
    visibility(f, [[]]);
    const job = f.queue();
    await f.worker.run(job);
    const deadline = f.store.get('job', job.id).verification.deadline;
    for (const minutes of [1, 2, 5, 10, 10, 10]) {
      const waiting = f.store.get('job', job.id);
      assert.equal(waiting.status, 'queued');
      assert.equal(Date.parse(waiting.notBefore) - f.now(), minutes * 60000);
      f.advance(minutes * 60000);
      await f.worker.tick();
      assert.equal(f.store.get('job', job.id).verification.deadline, deadline);
      assert.equal(f.graph.writes.length, 1);
    }
    f.advance(Date.parse(deadline) - f.now());
    await f.worker.tick();
    const settled = f.store.get('job', job.id);
    assert.equal(settled.status, 'queued');
    assert.equal(settled.payload.inheritancePlan.writeAttempted, false);
    assert.ok(Date.parse(settled.notBefore) > f.now());
    assert.equal(f.graph.writes.length, 1);
  } finally {
    f.store.close();
  }
});

test('legacy repair is rate limited to three jobs every five minutes and rotates candidates', async () => {
  const f = await fixture();
  try {
    const first = await legacyFailure(f),
      ids = [first.id];
    for (let n = 0; n < 4; n++) {
      const app = f.graph.add(f.tenant.id);
      app.committedContentVersion = '1';
      const pub = f.store.put('publication', { ...f.destination, id: randomUUID(), appId: app.id });
      const job = f.store.put('job', {
        ...first,
        id: randomUUID(),
        payload: { ...first.payload, publicationId: pub.id },
      });
      ids.push(job.id);
    }
    const list = f.graph.list.bind(f.graph);
    let calls = 0;
    const destinations = new Set(
      ids.map(
        (id) => f.store.get('publication', f.store.get('job', id).payload.publicationId).appId,
      ),
    );
    f.graph.list = async (...args) => {
      if ([...destinations].some((id) => args[1].includes(id + '/assignments'))) calls++;
      return list(...args);
    };
    await f.worker.tick();
    assert.equal(calls, 3);
    assert.equal(ids.filter((id) => f.store.get('job', id).verification.checkedAt).length, 3);
    f.advance(299999);
    await f.worker.tick();
    assert.equal(calls, 3);
    f.advance(1);
    await f.worker.tick();
    assert.equal(calls, 6);
    assert.equal(ids.filter((id) => f.store.get('job', id).verification.checkedAt).length, 5);
    assert.equal(f.graph.writes.length, 1);
  } finally {
    f.store.close();
  }
});

test('waiting and legacy confirmations recheck policy, directory, connection and availability after Graph awaits', async () => {
  for (const legacy of [false, true]) {
    for (const reason of ['policy', 'directory', 'connection', 'configuration', 'context']) {
      const f = await fixture();
      try {
        let saved;
        if (legacy) saved = await legacyFailure(f);
        else {
          visibility(f, [[]]);
          const job = f.queue();
          await f.worker.run(job);
          saved = f.store.get('job', job.id);
          f.advance(60000);
        }
        visibility(f, ['planned']);
        const list = f.graph.list.bind(f.graph);
        f.graph.list = async (...args) => {
          const rows = await list(...args);
          if (args[1].includes(f.destination.appId)) {
            if (reason === 'policy')
              f.store.put('subscription', {
                ...f.service.subscription(f.tenant, f.recipe.id),
                paused: true,
              });
            if (reason === 'directory')
              f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
            if (reason === 'connection')
              f.store.put('tenant', { ...f.tenant, connectionStatus: 'disconnected' });
            if (reason === 'configuration')
              f.store.put('publication', { ...f.destination, configurationStatus: 'failed' });
            if (reason === 'context')
              f.graph.appsByTenant.get(
                f.tenant.id + ':' + f.destination.appId,
              ).installExperience.runAsAccount = 'user';
          }
          return rows;
        };
        await f.worker.tick();
        const deferred = !legacy && ['policy', 'configuration'].includes(reason);
        assert.equal(f.store.get('job', saved.id).status, deferred ? 'queued' : 'failed', reason);
        assert.equal(
          f.store.get('publication', f.destination.id).assignmentsInheritedAt,
          undefined,
        );
        assert.equal(
          f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId,
          f.publication.id,
        );
        assert.equal(f.graph.writes.length, 1);
        assert.equal(f.worker.deployment.locks.size, 0);
      } finally {
        f.store.close();
      }
    }
  }
});

test('waiting confirmation produces neither attention entries nor failure notifications', async () => {
  const f = await fixture();
  try {
    const notifications = notificationFixture();
    const service = new Notifications(f.store, notifications.graph, Buffer.alloc(32, 7), {
      ...notifications.options,
      now: f.now,
    });
    service.save(f.tenant.id, notificationConfigFixture(), 'admin');
    visibility(f, [[]]);
    const job = f.queue();
    await f.worker.run(job);
    const attention = new Attention(f.store, { now: f.now });
    assert.equal(
      attention
        .forTenant(f.tenant.id)
        .some((item) => item.action?.jobId === job.id || item.id.includes(job.id)),
      false,
    );
    await service.tick();
    assert.equal(notifications.sends.length, 0);
    assert.equal(f.store.get('job', job.id).status, 'queued');
  } finally {
    f.store.close();
  }
});

test('a superseded inheritance attempt cannot advance the source during final reads', async (t) => {
  const f = await fixture();
  t.mock.method(Date, 'now', f.now);
  t.after(() => f.store.close());
  const job = f.queue();
  const finalize = f.service.finalize.bind(f.service);
  const original = f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId;
  f.service.finalize = async (tenant, attempt) => {
    const read = f.service.inheritedRequirements.bind(f.service);
    f.service.inheritedRequirements = async (...args) => {
      const result = await read(...args);
      f.store.put('job', { ...f.store.get('job', job.id), attemptId: 'next' });
      return result;
    };
    return finalize(tenant, attempt);
  };
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).attemptId, 'next');
  assert.equal(f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId, original);
  assert.equal(f.store.get('publication', f.destination.id).assignmentsInheritedAt, undefined);
});

test('inheritance plan saves keep payload checkpoints from pending reads', async (t) => {
  const f = await fixture();
  t.mock.method(Date, 'now', f.now);
  t.after(() => f.store.close());
  const job = f.queue();
  const list = f.graph.list.bind(f.graph);
  let saved = false;
  f.graph.list = async (...args) => {
    const rows = await list(...args);
    const latest = f.store.get('job', job.id);
    if (!saved && latest.status === 'running' && !latest.payload.inheritancePlan) {
      saved = true;
      f.store.put('job', {
        ...latest,
        lifecycleWaitStartedAt: f.now(),
        lifecycleAttentionStartedAt: f.now(),
        lifecycleWaitKey: 'previous',
        payload: { ...latest.payload, checkpoint: 'kept' },
      });
    }
    return rows;
  };
  await f.worker.run(job);
  const completed = f.store.get('job', job.id);
  assert.equal(completed.status, 'succeeded', completed.error);
  assert.equal(completed.payload.checkpoint, 'kept');
  assert.equal(completed.lifecycleWaitStartedAt, undefined);
  assert.equal(completed.lifecycleAttentionStartedAt, undefined);
  assert.equal(completed.lifecycleWaitKey, undefined);
});
