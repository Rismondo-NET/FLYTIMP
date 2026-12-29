import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { AssignmentInheritance } from '../server/assignment-inheritance.js';
import { AssignmentSweep } from '../server/assignment-sweep.js';
import { uncoveredAssignments } from '../server/assignment-sweep-selection.js';
import { UpdatePolicies } from '../server/update-policy.js';
import { IntuneConfiguration } from '../server/intune-configuration.js';
import { CleanupHistory } from '../server/cleanup-history.js';
import { protectionIndex } from '../server/protection-index.js';
import { Attention } from '../server/attention.js';
import { profileRemovalPreview } from '../server/management-removal.js';
import { GuidedDeployment } from '../server/guided-deployment.js';
import { RetentionRecovery } from '../server/retention-recovery.js';
import { createApplication } from '../server/index.js';
import { updateBlockers } from '../server/platform-updates.js';

const fiveMinutes = 5 * 60000,
  sixHours = 6 * 3600000;
const allUsers = { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' };
async function fixture({ both = false, retired = [2] } = {}) {
  let time = Date.parse('2026-10-03T12:00:00Z');
  const now = () => time,
    f = await packageRevisionFixture({ now });
  const rows = [
    {
      id: randomUUID(),
      intent: 'required',
      target: allUsers,
      settings: { notifications: 'showAll' },
    },
  ];
  const make = (
    version,
    { updatesOnly = false, recipeId = f.recipe.id, assigned = true, ...fields } = {},
  ) => {
    const app = f.graph.add(f.tenant.id);
    app.committedContentVersion = '1';
    const publication = f.store.put('publication', {
      ...f.publication,
      id: randomUUID(),
      appId: app.id,
      recipeId,
      version: String(version),
      updatesOnly,
      automatic: true,
      createdAt: new Date(time - (10 - version) * 86400000).toISOString(),
      ...fields,
    });
    f.graph.assignments.set(
      f.tenant.id + ':' + app.id,
      assigned ? rows.map((r) => ({ ...structuredClone(r), id: randomUUID() })) : [],
    );
    return publication;
  };
  f.store.remove('publication', f.publication.id);
  const install = [1, 2, 3].map((v) =>
      make(
        v,
        retired.includes(v)
          ? { assignmentsRetiredAt: new Date(time).toISOString(), assigned: false }
          : {},
      ),
    ),
    update = both
      ? [1, 2, 3].map((v) =>
          make(v, {
            updatesOnly: true,
            ...(retired.includes(v)
              ? { assignmentsRetiredAt: new Date(time).toISOString(), assigned: false }
              : {}),
          }),
        )
      : [];
  for (const line of [install, update]) {
    if (!line.length) continue;
    f.store.put('publication', {
      ...line[2],
      assignmentsInheritedAt: new Date(time).toISOString(),
      handedOverAt: new Date(time).toISOString(),
      handedOverFromAppId: line[1].appId,
    });
  }
  const sub = f.store.put('subscription', {
    id: f.tenant.id + ':' + f.recipe.id,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    assignmentMode: 'inherit',
    inheritanceBehavior: 'preserve',
    retirePreviousAssignments: true,
    inheritancePolicyId: randomUUID(),
    inheritanceDirectoryId: f.tenant.directoryId,
    ...(both
      ? { inheritanceSources: { install: install[2].id, update: update[2].id } }
      : { inheritFromPublicationId: install[2].id }),
  });
  const inheritance = new AssignmentInheritance(f.store, f.worker),
    sweep = new AssignmentSweep(f.store, f.worker);
  f.worker.assignmentInheritance = inheritance;
  f.worker.assignmentSweep = sweep;
  const originalRequest = f.graph.request.bind(f.graph);
  const categories = new Map(),
    profiles = [],
    lists = [];
  f.graph.request = async (tenant, path, method = 'GET', body, options = {}) => {
    if (method === 'GET' && path.endsWith('/categories'))
      return { value: categories.get(path.split('/').at(-2)) || [] };
    if (method === 'GET' && path.endsWith('/deviceEnrollmentConfigurations'))
      return { value: profiles };
    if (method === 'POST' && path.endsWith('/assign')) {
      await options.beforeWrite?.();
      const appId = path.split('/').at(-2);
      f.graph.writes.push({ id: appId, method, body });
      f.graph.assignments.set(
        tenant.id + ':' + appId,
        body.mobileAppAssignments.map((r) => ({ ...structuredClone(r), id: randomUUID() })),
      );
      return {};
    }
    return originalRequest(tenant, path, method, body, options);
  };
  const list = f.graph.list.bind(f.graph);
  f.graph.list = async (tenant, path) => {
    lists.push(path);
    return list(tenant, path);
  };
  return {
    ...f,
    inheritance,
    sweep,
    install,
    update,
    sub,
    now,
    make,
    categories,
    profiles,
    lists,
    advance: (ms = fiveMinutes) => {
      time += ms;
    },
    jobs: () =>
      f.store.all('job', f.tenant.id).filter((j) => j.kind === 'retire' && j.payload.sweep),
    publication: (p) => f.store.get('publication', p.id, f.tenant.id),
    rows: (p) => f.graph.assignments.get(f.tenant.id + ':' + p.appId),
    changeSub: (patch) =>
      f.store.put('subscription', { ...f.store.get('subscription', sub.id), ...patch }),
    policies: new UpdatePolicies(f.store, { worker: f.worker, assignmentInheritance: inheritance }),
    integration: () => {
      f.worker.intuneConfiguration = new IntuneConfiguration(f.store, f.graph);
    },
    run: async (job) => {
      await f.worker.run(job);
      return f.store.get('job', job.id);
    },
  };
}

test('sweep checkpoint tolerates null schema drift on candidates and holder after queuing', async (t) => {
  const f = await fixture();
  t.mock.method(Date, 'now', f.now);
  t.after(() => f.store.close());
  await f.sweep.tick();
  const job = f.jobs()[0];
  assert.ok(job.payload.expectedSuccessorComparisonDigest);
  assert.ok(job.payload.expectedAssignments.length);
  for (const pub of [f.install[0], f.install[2]]) f.rows(pub)[0].settings.inUseSettings = null;
  const result = await f.run(job);
  assert.equal(result.status, 'succeeded', result.error);
  assert.equal(result.result.removed, 1);
  assert.equal(f.rows(f.install[2]).length, 1);
});

test('legacy hash-only sweep stops safely on null drift then automatically captures a fresh proof', async (t) => {
  const f = await fixture();
  t.mock.method(Date, 'now', f.now);
  t.after(() => f.store.close());
  await f.sweep.tick();
  const queued = f.jobs()[0],
    payload = { ...queued.payload };
  delete payload.expectedAssignments;
  delete payload.expectedSuccessorComparisonDigest;
  for (const pub of [f.install[0], f.install[2]]) f.rows(pub)[0].settings.inUseSettings = null;
  const failed = await f.run(f.store.put('job', { ...queued, payload }));
  assert.equal(failed.status, 'failed');
  assert.equal(
    failed.error,
    'Replacement assignments changed. The previous version keeps its assignments.',
  );
  assert.equal(f.rows(f.install[0]).length, 1);
  assert.equal(f.graph.writes.length, 0);
  f.advance(sixHours);
  await f.sweep.tick();
  assert.equal(f.store.get('job', failed.id).status, 'recovered');
  const fresh = f.jobs().find((job) => job.status === 'queued');
  assert.ok(fresh.payload.expectedSuccessorComparisonDigest);
  assert.equal((await f.run(fresh)).status, 'succeeded');
  assert.equal(f.rows(f.install[0]).length, 0);
});

for (const { retired, both } of [
  { retired: [2], both: false },
  { retired: [], both: false },
  { retired: [], both: true },
])
  test(`chains sweep oldest first, once per line (retired=${retired}, both=${both})`, async () => {
    const f = await fixture({ retired, both });
    try {
      const holder = structuredClone(f.publication(f.install[2]));
      await f.sweep.tick();
      assert.equal(f.jobs().length, both ? 2 : 1);
      for (const job of f.jobs()) {
        assert.equal(
          job.payload.publicationId,
          (job.payload.line === 'update' ? f.update : f.install)[0].id,
        );
        assert.equal(job.payload.supersede, false);
        const finished = await f.run(job);
        assert.equal(finished.status, 'succeeded', finished.error);
        assert.equal(finished.result.removed, 1);
      }
      f.advance();
      await f.sweep.tick();
      assert.equal(f.jobs().length, (both ? 2 : 1) * (retired.length ? 1 : 2));
      for (const job of f.jobs().filter((j) => j.status === 'queued')) {
        assert.equal(
          job.payload.publicationId,
          (job.payload.line === 'update' ? f.update : f.install)[1].id,
        );
        assert.equal((await f.run(job)).status, 'succeeded');
      }
      f.advance();
      const revision = f.store.revision;
      await f.sweep.tick();
      assert.equal(f.store.revision, revision);
      assert.deepEqual(
        f.publication(f.install[2]),
        holder,
        'holder hand-over bookkeeping is preserved',
      );
      assert.ok(f.graph.writes.every((w) => w.method === 'DELETE' && w.id !== f.install[2].appId));
    } finally {
      f.store.close();
    }
  });

for (const change of [
  ['option off', { retirePreviousAssignments: false }],
  ['paused', { paused: true }],
  ['disabled', { enabled: false }],
  ['mode', { assignmentMode: 'none' }],
  ['autoPublish', { autoPublish: false }],
  ['no policy id', { inheritancePolicyId: null }],
  ['wrong directory', { inheritanceDirectoryId: randomUUID() }],
])
  test(`planning preconditions: ${change[0]}`, async () => {
    const f = await fixture();
    try {
      f.changeSub(change[1]);
      const revision = f.store.revision;
      await f.sweep.tick();
      assert.equal(f.jobs().length, 0);
      assert.equal(f.lists.length, 0);
      assert.equal(f.store.revision, revision);
      assert.equal(f.graph.writes.length, 0);
    } finally {
      f.store.close();
    }
  });

for (const change of [
  'option',
  'paused',
  'disabled',
  'mode',
  'autoPublish',
  'policy',
  'directory',
  'binding',
  'disconnected',
  'source',
  'lock',
  'job',
])
  test(`runtime yields as a succeeded no-op: ${change}`, async () => {
    const f = await fixture();
    try {
      await f.sweep.tick();
      const job = f.jobs()[0];
      if (change === 'option') f.changeSub({ retirePreviousAssignments: false });
      if (change === 'paused') f.changeSub({ paused: true });
      if (change === 'disabled') f.changeSub({ enabled: false });
      if (change === 'mode') f.changeSub({ assignmentMode: 'none' });
      if (change === 'autoPublish') f.changeSub({ autoPublish: false });
      if (change === 'policy') f.changeSub({ inheritancePolicyId: randomUUID() });
      if (change === 'binding') f.changeSub({ inheritanceDirectoryId: randomUUID() });
      if (change === 'directory') f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
      if (change === 'disconnected')
        f.store.put('tenant', { ...f.tenant, connectionStatus: 'disconnected' });
      if (change === 'source') f.changeSub({ inheritFromPublicationId: f.install[1].id });
      if (change === 'lock') f.worker.deployment.locks.add(f.tenant.id + ':' + f.install[2].appId);
      if (change === 'job')
        f.worker.enqueue(
          'handover',
          f.tenant.id,
          {
            recipeId: f.recipe.id,
            publicationId: f.install[2].id,
            policyId: f.sub.inheritancePolicyId,
            line: 'install',
          },
          'automatic',
        );
      const result = await f.run(job);
      assert.equal(result.status, 'succeeded', result.error);
      assert.ok(result.result.sweepSkipped);
      assert.equal(f.graph.writes.length, 0);
    } finally {
      f.store.close();
    }
  });

for (const change of [
  'deleted',
  'removed',
  'retired',
  'incomplete',
  'source in another subscription',
  'shared publication',
  'shared link',
  'newer timestamp',
  'newer version',
])
  test(`candidate is never touched: ${change}`, async () => {
    const f = await fixture();
    try {
      const p = f.install[0];
      if (change === 'deleted')
        f.store.put('publication', { ...p, deletedAt: new Date(f.now()).toISOString() });
      if (change === 'removed')
        f.store.put('appRemoval', { id: f.tenant.id + ':' + p.appId, tenantId: f.tenant.id });
      if (change === 'retired')
        f.store.put('publication', { ...p, assignmentsRetiredAt: new Date(f.now()).toISOString() });
      if (change === 'incomplete')
        f.store.put('publication', { ...p, configurationStatus: 'pending' });
      if (change === 'source in another subscription')
        f.store.put('subscription', {
          id: randomUUID(),
          tenantId: f.tenant.id,
          inheritFromPublicationId: p.id,
          enabled: false,
        });
      if (change.startsWith('shared'))
        f.store.put(change === 'shared link' ? 'deploymentLink' : 'publication', {
          ...p,
          id: randomUUID(),
          recipeId: randomUUID(),
        });
      if (change === 'newer timestamp')
        f.store.put('publication', { ...p, createdAt: new Date(f.now()).toISOString() });
      if (change === 'newer version') f.store.put('publication', { ...p, version: '4' });
      const before = f.store.revision;
      await f.sweep.tick();
      assert.equal(f.jobs().length, 0);
      assert.equal(f.lists.length, 0);
      assert.equal(f.store.revision, before);
      assert.equal(f.graph.writes.length, 0);
    } finally {
      f.store.close();
    }
  });

for (const change of ['deleted', 'removed', 'retired', 'incomplete', 'not inherited'])
  test(`invalid holder skips its entire line: ${change}`, async () => {
    const f = await fixture();
    try {
      const p = f.publication(f.install[2]);
      if (change === 'removed')
        f.store.put('appRemoval', { id: f.tenant.id + ':' + p.appId, tenantId: f.tenant.id });
      else
        f.store.put('publication', {
          ...p,
          ...(change === 'deleted'
            ? { deletedAt: new Date(f.now()).toISOString() }
            : change === 'retired'
              ? { assignmentsRetiredAt: new Date(f.now()).toISOString() }
              : change === 'incomplete'
                ? { configurationStatus: 'pending' }
                : { assignmentsInheritedAt: null }),
        });
      await f.sweep.tick();
      assert.equal(f.jobs().length, 0);
      assert.equal(f.lists.length, 0);
    } finally {
      f.store.close();
    }
  });

test('a single-source policy leaves unmanaged lines and an Installation source feeding Update-only untouched', async () => {
  const f = await fixture({ both: true, retired: [] });
  try {
    f.changeSub({ inheritanceSources: null, inheritFromPublicationId: f.install[2].id });
    await f.sweep.tick();
    assert.equal(f.jobs().length, 1);
    assert.equal(f.jobs()[0].payload.line, 'install');
    assert.ok(f.lists.every((path) => !f.update.some((p) => path.includes(p.appId))));
    f.store.put('job', { ...f.jobs()[0], status: 'cancelled' });
    f.changeSub({ inheritanceBehavior: 'updateOnly' });
    f.advance();
    const before = f.lists.length;
    await f.sweep.tick();
    assert.equal(f.lists.length, before);
    assert.equal(f.jobs().length, 1);
    assert.equal(f.rows(f.install[2]).length, 1);
  } finally {
    f.store.close();
  }
});

for (const field of ['intent', 'type', 'group', 'filterId', 'filterType'])
  test(`coverage requires the same ${field} but ignores timing and settings`, async () => {
    const f = await fixture();
    try {
      const target = {
        '@odata.type': '#microsoft.graph.groupAssignmentTarget',
        groupId: randomUUID(),
        deviceAndAppManagementAssignmentFilterId: randomUUID(),
        deviceAndAppManagementAssignmentFilterType: 'include',
      };
      Object.assign(f.rows(f.install[0])[0], {
        target: structuredClone(target),
        settings: {
          notifications: 'hideAll',
          installTimeSettings: { deadlineDateTime: '2026-10-01T00:00:00Z' },
        },
      });
      Object.assign(f.rows(f.install[2])[0], {
        target: structuredClone(target),
        settings: {
          notifications: 'showAll',
          installTimeSettings: { deadlineDateTime: '2026-10-04T00:00:00Z' },
        },
      });
      assert.equal(uncoveredAssignments(f.rows(f.install[0]), f.rows(f.install[2])).length, 0);
      const row = f.rows(f.install[2])[0];
      if (field === 'intent') row.intent = 'available';
      if (field === 'type')
        row.target['@odata.type'] = '#microsoft.graph.exclusionGroupAssignmentTarget';
      if (field === 'group') row.target.groupId = randomUUID();
      if (field === 'filterId') row.target.deviceAndAppManagementAssignmentFilterId = randomUUID();
      if (field === 'filterType') row.target.deviceAndAppManagementAssignmentFilterType = 'exclude';
      await f.sweep.tick();
      assert.equal(f.jobs().length, 0);
      assert.equal(f.graph.writes.length, 0);
      assert.equal(f.publication(f.install[0]).assignmentSweep.outcome, 'differs');
      assert.equal(f.publication(f.install[0]).assignmentSweep.uncovered, 1);
    } finally {
      f.store.close();
    }
  });

for (const change of [
  'candidate added',
  'candidate settings',
  'candidate removed',
  'holder target',
  'holder settings',
  'content',
])
  test(`live changes between plan and run stop deletion: ${change}`, async () => {
    const f = await fixture();
    try {
      await f.sweep.tick();
      const job = f.jobs()[0];
      if (change === 'candidate added')
        f.rows(f.install[0]).push({
          id: randomUUID(),
          intent: 'available',
          target: allUsers,
          settings: null,
        });
      if (change === 'candidate settings')
        f.rows(f.install[0])[0].settings.notifications = 'hideAll';
      if (change === 'candidate removed')
        f.graph.assignments.set(f.tenant.id + ':' + f.install[0].appId, []);
      if (change === 'holder target')
        f.rows(f.install[2])[0].target = {
          '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget',
        };
      if (change === 'holder settings') f.rows(f.install[2])[0].settings.notifications = 'hideAll';
      if (change === 'content')
        f.graph.appsByTenant.get(f.tenant.id + ':' + f.install[2].appId).committedContentVersion =
          '';
      const result = await f.run(job);
      assert.equal(result.status, 'failed');
      assert.equal(f.graph.writes.length, 0);
      assert.equal(
        f.inheritance.unresolved(f.tenant.id, f.recipe.id, f.sub.inheritancePolicyId),
        undefined,
      );
    } finally {
      f.store.close();
    }
  });

test('deletion removes inclusions before exclusions, and keeps cleanup history and audit', async () => {
  const f = await fixture();
  try {
    const history = new CleanupHistory(f.store);
    await history.ready;
    const exclusion = {
      id: randomUUID(),
      intent: 'required',
      target: {
        '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
        groupId: randomUUID(),
      },
      settings: null,
    };
    for (const p of [f.install[0], f.install[2]])
      f.rows(p).unshift({ ...structuredClone(exclusion), id: randomUUID() });
    const [excluded, included] = f.rows(f.install[0]);
    f.rows(f.install[0])[1].settings.notifications = 'hideAll';
    await f.sweep.tick();
    const done = await f.run(f.jobs()[0]);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.result.removed, 2);
    assert.equal(f.graph.writes[0].assignmentId, included.id);
    const entries = f.store.all('cleanupHistory', f.tenant.id);
    assert.equal(entries.length, 2);
    assert.ok(
      entries.every(
        (r) =>
          r.rule ===
          `Previous-version assignment retirement (catch-up); inheritance policy ${f.sub.inheritancePolicyId}`,
      ),
    );
    assert.ok(
      f.store
        .events(f.tenant.id)
        .some(
          (r) => r.action === 'assignments.retired' && r.detail.sweep && r.detail.removed === 2,
        ),
    );
    assert.equal(f.graph.writes[1].assignmentId, excluded.id);
  } finally {
    f.store.close();
  }
});

for (const missing of [false, true])
  test(`empty candidate is recorded retired without a job (404=${missing})`, async () => {
    const f = await fixture();
    try {
      if (missing) f.graph.appsByTenant.delete(f.tenant.id + ':' + f.install[0].appId);
      else f.graph.assignments.set(f.tenant.id + ':' + f.install[0].appId, []);
      await f.sweep.tick();
      assert.equal(f.jobs().length, 0);
      assert.equal(f.graph.writes.length, 0);
      assert.ok(f.publication(f.install[0]).assignmentsRetiredAt);
      assert.equal(f.publication(f.install[0]).retiredByPublicationId, f.install[2].id);
      assert.ok(
        f.store
          .events(f.tenant.id)
          .some(
            (r) => r.action === 'assignments.retired' && r.detail.removed === 0 && r.detail.sweep,
          ),
      );
    } finally {
      f.store.close();
    }
  });

for (const reason of ['tags', 'categories', 'ESP'])
  test(`read-only hand-over detection keeps referenced candidates: ${reason}`, async () => {
    const f = await fixture();
    try {
      f.integration();
      if (reason === 'tags')
        f.graph.appsByTenant.get(f.tenant.id + ':' + f.install[0].appId).roleScopeTagIds = ['tag'];
      if (reason === 'categories') f.categories.set(f.install[0].appId, [{ id: 'category' }]);
      if (reason === 'ESP')
        f.profiles.push({
          id: 'esp',
          '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
          selectedMobileAppIds: [f.install[0].appId],
        });
      const holder = structuredClone(f.publication(f.install[2]));
      await f.sweep.tick();
      assert.equal(f.jobs().length, 0);
      assert.equal(f.publication(f.install[0]).assignmentSweep.outcome, 'referenced');
      assert.equal(f.graph.writes.length, 0);
      assert.deepEqual(f.publication(f.install[2]), holder);
      assert.ok(f.lists.length <= 8);
    } finally {
      f.store.close();
    }
  });

test('references added after planning are kept at run time without configuration writes', async () => {
  const f = await fixture();
  try {
    f.integration();
    await f.sweep.tick();
    assert.equal(f.jobs().length, 1);
    f.profiles.push({
      id: 'esp',
      '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
      selectedMobileAppIds: [f.install[0].appId],
    });
    const done = await f.run(f.jobs()[0]);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.result.sweepSkipped, 'referenced');
    assert.equal(f.publication(f.install[0]).assignmentSweep.outcome, 'referenced');
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('a sweep never creates supersedence or repeats an already satisfied hand-over', async () => {
  const f = await fixture();
  try {
    f.integration();
    f.changeSub({ supersedePrevious: true });
    for (const p of [f.install[0], f.install[2]]) {
      f.categories.set(p.appId, [{ id: 'category' }]);
      f.graph.appsByTenant.get(f.tenant.id + ':' + p.appId).roleScopeTagIds = ['tag'];
    }
    const holder = structuredClone(f.publication(f.install[2]));
    await f.sweep.tick();
    const done = await f.run(f.jobs()[0]);
    assert.equal(done.status, 'succeeded', done.error);
    assert.deepEqual(f.publication(f.install[2]), holder);
    assert.ok(f.graph.writes.every((r) => r.method === 'DELETE' && r.id === f.install[0].appId));
  } finally {
    f.store.close();
  }
});

test('a changed policy at transport beforeWrite stops the first delete, then reuses the no-op job', async () => {
  const f = await fixture();
  try {
    await f.sweep.tick();
    const job = f.jobs()[0],
      request = f.graph.request.bind(f.graph);
    let changed = false;
    f.graph.request = async (tenant, path, method, body, options) => {
      if (method === 'DELETE' && !changed) {
        changed = true;
        f.changeSub({ paused: true });
      }
      return request(tenant, path, method, body, options);
    };
    const done = await f.run(job);
    assert.equal(done.status, 'succeeded');
    assert.ok(done.result.sweepSkipped);
    assert.equal(f.graph.writes.length, 0);
    f.changeSub({ paused: false });
    f.advance();
    await f.sweep.tick();
    assert.equal(f.jobs().length, 1);
    assert.equal(f.jobs()[0].id, job.id);
    assert.equal(f.jobs()[0].status, 'queued');
    assert.ok(Date.parse(f.jobs()[0].createdAt) > Date.parse(job.createdAt));
    assert.equal((await f.run(f.jobs()[0])).status, 'succeeded');
    assert.equal(f.rows(f.install[0]).length, 0);
  } finally {
    f.store.close();
  }
});

test('coverage is rechecked inside every deletion and protects the remaining rows', async () => {
  const f = await fixture();
  try {
    for (const p of [f.install[0], f.install[2]])
      f.rows(p).push({ id: randomUUID(), intent: 'available', target: allUsers, settings: null });
    await f.sweep.tick();
    const request = f.graph.request.bind(f.graph);
    f.graph.request = async (...args) => {
      const result = await request(...args);
      if (args[2] === 'DELETE') f.rows(f.install[2]).pop();
      return result;
    };
    const done = await f.run(f.jobs()[0]);
    assert.equal(done.status, 'failed');
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.rows(f.install[0]).length, 1);
  } finally {
    f.store.close();
  }
});

test('five-minute scheduling, six-hour cooldown and unchanged outcomes write no records', async () => {
  const f = await fixture();
  try {
    f.rows(f.install[0])[0].intent = 'available';
    await f.sweep.tick();
    const calls = f.lists.length,
      revision = f.store.revision;
    await f.sweep.tick();
    assert.equal(f.lists.length, calls);
    f.advance();
    await f.sweep.tick();
    assert.equal(f.lists.length, calls);
    assert.equal(f.store.revision, revision);
    f.advance(sixHours - fiveMinutes);
    await f.sweep.tick();
    assert.equal(f.lists.length, calls + 2);
    assert.equal(f.store.revision, revision);
    f.advance();
    await f.sweep.tick();
    assert.equal(f.lists.length, calls + 2);
    const restarted = new AssignmentSweep(f.store, f.worker);
    // A restart still observes the persisted first cooldown; unchanged outcomes use an in-memory
    // renewed cooldown, so the durable record's modification time remains stable.
    f.advance(sixHours);
    await restarted.tick();
    assert.equal(f.store.revision, revision);
  } finally {
    f.store.close();
  }
});

test('busy planning retries on the next pass without rereading Graph or rewriting an unchanged outcome', async () => {
  const f = await fixture();
  try {
    const key = f.tenant.id + ':' + f.install[2].appId;
    f.worker.deployment.locks.add(key);
    await f.sweep.tick();
    assert.equal(f.publication(f.install[0]).assignmentSweep.outcome, 'busy');
    const revision = f.store.revision;
    f.advance();
    await f.sweep.tick();
    assert.equal(f.lists.length, 0);
    assert.equal(f.store.revision, revision);
    f.worker.deployment.locks.delete(key);
    f.advance();
    await f.sweep.tick();
    assert.equal(f.jobs().length, 1);
  } finally {
    f.store.close();
  }
});

test('50 recipes stay within the three-job/eight-list bounds and the cursor reaches every recipe', async () => {
  const f = await fixture();
  try {
    for (let i = 1; i < 50; i++) {
      const recipeId = randomUUID();
      f.store.put('recipe', {
        ...f.recipe,
        id: recipeId,
        profileName: 'Sweep profile ' + i,
        isDefaultProfile: false,
      });
      f.make(1, { recipeId });
      const holder = f.make(3, {
        recipeId,
        assignmentsInheritedAt: new Date(f.now()).toISOString(),
      });
      f.store.put('subscription', {
        ...f.sub,
        id: f.tenant.id + ':' + recipeId,
        recipeId,
        inheritFromPublicationId: holder.id,
      });
    }
    const readAll = f.store.all.bind(f.store);
    let scans = 0;
    f.store.all = (kind, tenant) => {
      if (kind === 'publication') scans++;
      return readAll(kind, tenant);
    };
    for (let pass = 0; pass < 25; pass++) {
      const jobs = f.jobs().length,
        calls = f.lists.length;
      scans = 0;
      await f.sweep.tick();
      assert.ok(f.jobs().length - jobs <= 3);
      assert.ok(f.lists.length - calls <= 8);
      assert.equal(scans, 1, 'one publication scan groups all recipes');
      f.advance();
    }
    assert.equal(new Set(f.jobs().map((j) => j.payload.recipeId)).size, 50);
    const revision = f.store.revision,
      calls = f.lists.length;
    await f.sweep.tick();
    assert.equal(f.store.revision, revision);
    assert.equal(f.lists.length, calls);
  } finally {
    f.store.close();
  }
});

test('one pass evaluates at most 25 recipes even when no Graph reads are needed', async () => {
  const f = await fixture();
  try {
    f.changeSub({ inheritFromPublicationId: randomUUID() });
    for (let i = 1; i < 50; i++) {
      const recipeId = randomUUID();
      f.store.put('recipe', {
        ...f.recipe,
        id: recipeId,
        profileName: 'Sweep profile ' + i,
        isDefaultProfile: false,
      });
      f.store.put('subscription', {
        ...f.sub,
        id: f.tenant.id + ':' + recipeId,
        recipeId,
        inheritFromPublicationId: randomUUID(),
      });
    }
    const sorted = f.store
      .all('subscription')
      .map((s) => s.id)
      .sort();
    await f.sweep.tick();
    assert.equal(f.sweep.cursor, sorted[24]);
    assert.equal(f.lists.length, 0);
    f.advance();
    await f.sweep.tick();
    assert.equal(f.sweep.cursor, sorted[49]);
  } finally {
    f.store.close();
  }
});

for (const advanceSource of [false, true])
  test(`failed sweep is invisible to inheritance and recovered before another attempt (new holder=${advanceSource})`, async () => {
    const f = await fixture();
    try {
      await f.sweep.tick();
      const first = f.jobs()[0],
        request = f.graph.request.bind(f.graph);
      f.graph.request = async (...args) => {
        if (args[2] === 'DELETE') throw Error('Transient fixture failure');
        return request(...args);
      };
      assert.equal((await f.run(first)).status, 'failed');
      f.graph.request = request;
      assert.equal(
        f.inheritance.unresolved(f.tenant.id, f.recipe.id, f.sub.inheritancePolicyId),
        undefined,
      );
      f.advance();
      await f.sweep.tick();
      assert.equal(f.jobs().length, 1);
      if (advanceSource) {
        const next = f.make(4, { assigned: false });
        const inheritJob = f.inheritance.catchUp(f.tenant, f.recipe.id, next, 'automatic');
        assert.ok(inheritJob);
        const inherited = await f.run(inheritJob);
        assert.equal(inherited.status, 'succeeded', inherited.error);
        assert.equal(f.rows(next).length, 1);
        assert.equal(
          (await f.run(f.store.get('job', inherited.result.retireJobId))).status,
          'succeeded',
        );
      } else {
        f.store.put('build', { ...f.build, release: { ...f.build.release, version: '4.0' } });
        const publish = f.worker.enqueue(
          'publish',
          f.tenant.id,
          {
            recipeId: f.recipe.id,
            buildId: f.build.id,
            automatic: true,
            updatesOnly: false,
          },
          'automatic',
        );
        await f.inheritance.prepare(publish, f.tenant);
        f.store.put('job', { ...f.store.get('job', publish.id), status: 'cancelled' });
      }
      f.advance(sixHours - fiveMinutes);
      await f.sweep.tick();
      assert.equal(f.store.get('job', first.id).status, 'recovered');
      assert.ok(f.store.get('job', first.id).recoveredAt);
      assert.ok(f.store.get('job', first.id).recoveredBy);
      const open = f.jobs().filter((j) => j.status === 'queued');
      assert.equal(open.length, 1);
      f.advance();
      await f.sweep.tick();
      assert.equal(
        f.jobs().filter((j) => !['recovered', 'succeeded', 'cancelled'].includes(j.status)).length,
        1,
      );
      assert.equal((await f.run(open[0])).status, 'succeeded');
      f.advance();
      await f.sweep.tick();
      assert.equal(f.jobs().filter((j) => j.status === 'queued').length, 0);
    } finally {
      f.store.close();
    }
  });

test('optional sweep jobs do not become attention, protection, removal, recovery or guided-deployment blockers', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-03T12:00:00Z') });
  const f = await fixture();
  try {
    await f.sweep.tick();
    const job = f.jobs()[0],
      attention = new Attention(f.store, { now: f.now });
    const recovery = new RetentionRecovery(
      f.store,
      f.graph,
      f.worker,
      f.worker.storage,
      {},
      { now: f.now },
    );
    for (const status of ['queued', 'running', 'failed', 'interrupted']) {
      f.store.put('job', { ...job, status, error: 'Fixture sweep failure' });
      assert.equal(
        f.inheritance.unresolved(f.tenant.id, f.recipe.id, f.sub.inheritancePolicyId),
        undefined,
      );
      assert.deepEqual(
        protectionIndex(f.store).reasons(f.tenant.id, { appId: f.install[0].appId }),
        [],
      );
      assert.ok(!attention.forTenant(f.tenant.id).some((item) => item.id === 'job:' + job.id));
      assert.ok(
        !profileRemovalPreview(f.store, f.tenant, f.recipe.id).blockers.some(
          (b) => b.kind === 'job',
        ),
      );
      assert.deepEqual(recovery.pendingRecoveryWork(f.tenant, f.recipe.id), []);
    }
    f.store.put('job', { ...job, status: 'queued' });
    const guided = new GuidedDeployment(f.store, f.worker),
      preview = await guided.preview(f.tenant.id, f.recipe.id);
    const started = await guided.start(
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        revision: preview.revision,
        requestId: randomUUID(),
        purpose: 'upload',
      },
      'operator',
    );
    assert.ok(started.id);
  } finally {
    f.store.close();
  }
});

test('optional sweep reservations do not block platform maintenance, with active worker protection intact', async () => {
  const f = await fixture();
  try {
    await f.sweep.tick();
    const job = f.jobs()[0],
      worker = { busy: false, controlBusy: false },
      storage = { locked: false, mutations: 1 };
    for (const status of ['queued', 'running', 'failed', 'interrupted']) {
      f.store.put('job', { ...job, status });
      assert.deepEqual(updateBlockers(f.store, worker, storage), []);
    }
    worker.busy = true;
    assert.match(
      updateBlockers(f.store, worker, storage).join(),
      /In progress · Package and delivery work/,
    );
    worker.busy = false;
    f.store.put('job', { ...job, payload: { ...job.payload, sweep: false }, status: 'queued' });
    assert.match(updateBlockers(f.store, worker, storage).join(), /Wait for package/);
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('policy views share local selection and expose pending, kept and differs without Graph', async () => {
  const f = await fixture();
  try {
    let view = f.policies.view(f.tenant, f.recipe.id);
    assert.deepEqual(
      view.olderAssigned.map((r) => [r.version, r.kind, r.state]),
      [['1', 'Install', 'pending']],
    );
    assert.equal(f.lists.length, 0);
    f.changeSub({ retirePreviousAssignments: false });
    view = f.policies.view(f.tenant, f.recipe.id);
    assert.equal(view.olderAssigned[0].state, 'kept');
    assert.equal(f.lists.length, 0);
    f.changeSub({ retirePreviousAssignments: true });
    f.rows(f.install[0])[0].intent = 'available';
    await f.sweep.tick();
    const calls = f.lists.length;
    view = f.policies.view(f.tenant, f.recipe.id);
    assert.equal(view.olderAssigned[0].state, 'differs');
    assert.match(view.olderAssigned[0].reason, /does not cover/);
    assert.equal(f.lists.length, calls);
  } finally {
    f.store.close();
  }
});

for (const both of [false, true])
  for (const phase of ['plan', 'run'])
    test(`non-sweep inheritance yields the sweep on the same policy line (both=${both}, phase=${phase})`, async () => {
      const f = await fixture({ both });
      try {
        if (phase === 'run') await f.sweep.tick();
        const open = f.worker.enqueue(
          'assign',
          f.tenant.id,
          {
            recipeId: f.recipe.id,
            publicationId: randomUUID(),
            automatic: true,
            inheritance: {
              policyId: f.sub.inheritancePolicyId,
              sourcePublicationId: f.install[2].id,
              directoryId: f.tenant.directoryId,
              updatesOnly: false,
              behavior: 'preserve',
              ...(both ? { line: 'install' } : {}),
            },
          },
          'automatic',
        );
        f.store.put('job', {
          ...open,
          status: 'failed',
          payload: { ...open.payload, inheritancePlan: { writeAttempted: true } },
        });
        if (phase === 'plan') {
          await f.sweep.tick();
          assert.ok(!f.jobs().some((j) => j.payload.line === 'install'));
          assert.equal(f.publication(f.install[0]).assignmentSweep.outcome, 'busy');
        } else {
          const done = await f.run(f.jobs().find((j) => j.payload.line === 'install'));
          assert.equal(done.status, 'succeeded');
          assert.ok(done.result.sweepSkipped);
          assert.equal(f.graph.writes.length, 0);
        }
        if (both) assert.ok(f.jobs().some((j) => j.payload.line === 'update'));
      } finally {
        f.store.close();
      }
    });

test('disconnected tenants and platform/storage maintenance never start a sweep pass', async () => {
  for (const condition of ['disconnected', 'no directory', 'platform', 'storage']) {
    const f = await fixture();
    try {
      if (condition === 'disconnected')
        f.store.put('tenant', { ...f.tenant, connectionStatus: 'disconnected' });
      if (condition === 'no directory') f.store.put('tenant', { ...f.tenant, directoryId: null });
      if (condition === 'platform') f.worker.platformUpdates = { locked: true };
      if (condition === 'storage') f.worker.storage.locked = true;
      const revision = f.store.revision;
      await f.sweep.tick();
      assert.equal(f.store.revision, revision);
      assert.equal(f.lists.length, 0);
      assert.equal(f.jobs().length, 0);
    } finally {
      f.store.close();
    }
  }
});

test('slow sweep Graph reads never hold up the other control ticks', async () => {
  const f = await fixture();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  try {
    const list = f.graph.list.bind(f.graph),
      tick = f.sweep.tick.bind(f.sweep);
    let sweepPass,
      continued = false;
    f.graph.list = async (...args) => {
      await gate;
      return list(...args);
    };
    f.sweep.tick = () => {
      sweepPass = tick();
      return sweepPass;
    };
    f.worker.contentRefreshRevisions = {
      tick: async () => {
        continued = true;
      },
    };
    await f.worker.controlTick();
    assert.equal(continued, true);
    assert.equal(f.sweep.busy, true);
    assert.equal(f.jobs().length, 0);
    release();
    await sweepPass;
    assert.equal(f.jobs().length, 1);
  } finally {
    release();
    f.store.close();
  }
});

test('a failed candidate becoming another policy source does not strand its deployment line', async () => {
  const f = await fixture({ retired: [] });
  try {
    await f.sweep.tick();
    const first = f.jobs()[0];
    f.store.put('job', {
      ...first,
      status: 'failed',
      finishedAt: new Date(f.now()).toISOString(),
      error: 'Fixture failure',
    });
    f.store.put('subscription', {
      id: randomUUID(),
      tenantId: f.tenant.id,
      inheritanceSources: { install: f.install[0].id },
    });
    f.advance(sixHours);
    await f.sweep.tick();
    assert.equal(f.store.get('job', first.id).status, 'recovered');
    assert.equal(
      f.jobs().find((j) => j.status === 'queued').payload.publicationId,
      f.install[1].id,
    );
    assert.equal(f.rows(f.install[0]).length, 1);
  } finally {
    f.store.close();
  }
});

test('the background tick absorbs maintenance getter reads after store shutdown', async () => {
  const f = await fixture();
  f.worker.platformUpdates = {
    get locked() {
      return !!f.store.get('tenant', f.tenant.id);
    },
  };
  f.store.close();
  await assert.doesNotReject(f.sweep.tick());
  assert.equal(f.sweep.busy, false);
});

test('API retries leave sweeps to automatic replanning and never block normal retirement retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-03T12:00:00Z') });
  const f = await fixture();
  await f.sweep.tick();
  const sweepJob = f.jobs()[0],
    c = createApplication({
      store: f.store,
      graph: f.graph,
      dataDir: f.data,
      now: f.now,
      password: 'Fixture password 2026!',
      runner: f.runner,
    });
  await c.cleanupHistory.ready;
  assert.ok(c.worker.assignmentSweep instanceof AssignmentSweep);
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  let cookie = '',
    csrf = '';
  const api = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  try {
    const login = await api('/login', { password: 'Fixture password 2026!' });
    cookie = login.headers.get('set-cookie').split(';')[0];
    csrf = login.data.csrf;
    f.store.put('job', { ...sweepJob, status: 'failed', error: 'Fixture failure' });
    const before = f.jobs().length,
      denied = await api(`/tenants/${f.tenant.id}/jobs/${sweepJob.id}/retry`, {});
    assert.equal(denied.status, 400);
    assert.match(denied.data.error, /retries automatically/);
    assert.equal(f.jobs().length, before);
    f.store.put('job', sweepJob);
    const normal = f.worker.enqueue(
      'retire',
      f.tenant.id,
      { ...sweepJob.payload, sweep: false },
      'automatic',
    );
    f.store.put('job', { ...normal, status: 'failed', error: 'Fixture normal failure' });
    const retried = await api(`/tenants/${f.tenant.id}/jobs/${normal.id}/retry`, {});
    assert.equal(retried.status, 202, retried.data.error);
    assert.equal(retried.data.payload.retryOf, normal.id);
    assert.equal(retried.data.payload.sweep, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    f.store.close();
  }
});
