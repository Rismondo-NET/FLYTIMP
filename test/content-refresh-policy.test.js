import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ContentRefresh, automaticContentSafe, compareContent } from '../server/content-refresh.js';
import { ContentRefreshRevisions } from '../server/content-refresh-revisions.js';
import { ContentRefreshPolicy } from '../server/content-refresh-policy.js';
import {
  saveUpdateHealthSettings,
  effectiveUpdateHealthSettings,
  updateHealthPlatformSettings,
} from '../server/update-health-settings.js';
import { defaultHealthPolicy } from '../server/health-gates.js';
import { assignmentBody } from '../server/domain.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { UpdateHealth } from '../server/update-health.js';
import { UpdateHealthFixes } from '../server/update-health-fixes.js';

const baseline = {
  schema: 1,
  detection: 'current',
  requirement: 'same',
  requirementProperties: 'same',
  commands: 'same',
  updateCommands: 'same',
  payload: 'same',
  payloadExceptDetection: 'same',
  cosmetic: 'same',
};
async function fixture(testOnlyAutomaticContentRefresh = true) {
  let clock = Date.parse('2026-10-02T12:00:00Z');
  const now = () => clock;
  const f = await packageRevisionFixture({ now });
  const events = new Map();
  f.worker.notifications = {
    emit: (tenantId, type, id, options) =>
      events.set(type + ':' + id, { tenantId, type, ...options }),
  };
  const model = new ContentRefresh(f.store, f.worker, {
    now,
    measure: async (_root, input) => ({
      ...baseline,
      detection: input.mode === 'measure' && input.build.id === f.old.id ? 'old' : 'current',
    }),
  });
  const refresh = new ContentRefreshRevisions(f.store, f.worker, model, f.service);
  const policy = new ContentRefreshPolicy(f.store, f.worker, model, refresh, {
    testOnlyAutomaticContentRefresh,
  });
  Object.assign(f.worker, {
    contentRefresh: model,
    contentRefreshRevisions: refresh,
    contentRefreshPolicy: policy,
  });
  const setMode = (mode) => {
    if (mode === 'automatic')
      return f.store.put('updateHealthPolicy', {
        id: f.tenant.id,
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        revision: effectiveUpdateHealthSettings(f.store, f.tenant).revision + 1,
        contentRefresh: mode,
      });
    return saveUpdateHealthSettings(
      f.store,
      f.tenant,
      {
        revision: effectiveUpdateHealthSettings(f.store, f.tenant).revision,
        expectedDirectoryId: f.tenant.directoryId,
        contentRefresh: mode,
      },
      'admin',
    );
  };
  const sub = (extra) =>
    f.store.put('subscription', {
      id: f.tenant.id + ':' + f.recipe.id,
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'inherit',
      inheritFromPublicationId: f.publication.id,
      ...extra,
    });
  sub();
  await model.tick();
  const decision = async () => {
    const preview = await refresh.preview(f.tenant, f.build.id);
    return {
      fingerprint: preview.fingerprint,
      publicationIds: preview.publications.map((row) => row.publicationId),
      requestId: randomUUID(),
    };
  };
  const next = async () => {
    clock += 300001;
    await model.tick();
    await policy.tick();
  };
  return { ...f, now, model, refresh, policy, events, setMode, sub, decision, next };
}

test('content refresh defaults to approval, inherits independently and preserves omitted legacy fields', async () => {
  const f = await fixture();
  try {
    assert.equal(effectiveUpdateHealthSettings(f.store, f.tenant).contentRefresh, 'approve-first');
    f.store.put('updateHealthDefaults', {
      id: 'platform',
      revision: 1,
      contentRefresh: 'automatic',
    });
    assert.equal(effectiveUpdateHealthSettings(f.store, f.tenant).contentRefresh, 'approve-first');
    f.setMode('off');
    const saved = effectiveUpdateHealthSettings(f.store, f.tenant);
    saveUpdateHealthSettings(
      f.store,
      f.tenant,
      { revision: saved.revision, expectedDirectoryId: f.tenant.directoryId, fixWorkflow: 'off' },
      'legacy-client',
    );
    assert.equal(effectiveUpdateHealthSettings(f.store, f.tenant).contentRefresh, 'off');
    f.setMode(null);
    assert.equal(
      effectiveUpdateHealthSettings(f.store, f.tenant).source.contentRefresh,
      'platform',
    );
    assert.equal(updateHealthPlatformSettings(f.store).contentRefresh, 'approve-first');
    assert.throws(() => f.setMode('auto-apply'), /Invalid enum/);
  } finally {
    f.store.close();
  }
});

test('automatic reasons require full evidence and allow only embedded detection payload changes', () => {
  for (const [patch, safe] of [
    [{ detection: 'old' }, true],
    [{ requirement: 'old' }, true],
    [{ detection: 'old', payload: 'old' }, true],
    [{ detection: 'old', payload: 'old', payloadExceptDetection: 'old' }, false],
    [{ detection: 'old', payload: null }, false],
    [{ detection: 'old', commands: 'old' }, false],
    [{ cosmetic: 'old' }, false],
    [{ payload: 'old' }, false],
    [{ detection: 'old', payload: 'old', payloadExceptDetection: null }, false],
  ]) {
    const old = { ...baseline, ...patch };
    assert.equal(
      automaticContentSafe(compareContent(old, baseline, true), old, baseline),
      safe,
      JSON.stringify(patch),
    );
  }
});

test('off remains visible without proposals or writes; approval mode emits one pending decision', async () => {
  const f = await fixture();
  try {
    f.setMode('off');
    await f.policy.tick();
    assert.equal(f.model.view(f.tenant).counts.behind, 1);
    assert.equal(f.policy.plans(f.tenant).length, 0);
    await assert.rejects(
      f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator'),
      /refresh is off/,
    );
    f.setMode('approve-first');
    await f.next();
    await f.next();
    assert.equal(f.policy.plans(f.tenant).length, 1);
    assert.equal(f.policy.plans(f.tenant)[0].status, 'review');
    assert.equal(f.events.size, 1);
    assert.equal(f.store.all('job').length, 0);
    assert.equal(f.graph.writes.length, 0);
    f.store.put('publication', { ...f.publication, buildId: f.build.id });
    await f.next();
    assert.equal(f.policy.plans(f.tenant).length, 0);
  } finally {
    f.store.close();
  }
});

test('automatic refresh uses the coordinated revision and cannot repeat after partial failure', async () => {
  const f = await fixture();
  try {
    f.setMode('automatic');
    await f.policy.tick();
    let operation = f.refresh.active(f.tenant)[0];
    assert.equal(operation.automatic, true);
    operation = await f.refresh.advance(f.tenant, operation);
    f.worker.runner = async () => {
      throw Error('Fixture upload failure');
    };
    await f.worker.run(f.store.get('job', operation.publications[0].jobId));
    operation = await f.refresh.advance(f.tenant, operation);
    assert.equal(operation.status, 'partial');
    await f.next();
    await f.next();
    assert.equal(f.store.all('job').length, 1);
    assert.equal(f.store.all('contentRefreshOperation').length, 1);
    assert.ok([...f.events.values()].some((event) => event.type === 'content-refresh.failed'));
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('automatic refresh completes once with preserved assignments and an applied notification', async () => {
  const f = await fixture();
  try {
    const assignments = structuredClone(f.graph.assignments);
    const dependencies = structuredClone(f.graph.relations);
    f.setMode('automatic');
    await f.policy.tick();
    let operation = f.refresh.active(f.tenant)[0];
    for (let step = 0; step < 5 && operation.status !== 'completed'; step++) {
      operation = await f.refresh.advance(f.tenant, operation);
      const row = operation.publications[0];
      if (row.jobId && f.store.get('job', row.jobId).status === 'queued')
        await f.worker.run(f.store.get('job', row.jobId));
    }
    assert.equal(operation.status, 'completed');
    assert.deepEqual(f.graph.assignments, assignments);
    assert.deepEqual(f.graph.relations, dependencies);
    await f.next();
    assert.equal(f.store.all('contentRefreshOperation').length, 1);
    assert.equal(f.model.rows(f.tenant)[0].state, 'current');
    assert.equal(f.policy.plans(f.tenant)[0].status, 'completed');
    assert.equal(
      [...f.events.values()].filter((event) => event.type === 'content-refresh.applied').length,
      1,
    );
  } finally {
    f.store.close();
  }
});

test('automatic refresh builds through the reviewed rebuild service without publishing another app', async () => {
  const f = await fixture();
  try {
    f.store.remove('build', f.build.id);
    f.model.nextScan = 0;
    await f.model.tick();
    assert.equal(f.model.rows(f.tenant)[0].expectedBuildId, null);
    assert.equal(f.model.rows(f.tenant)[0].automaticSafe, true);
    f.setMode('automatic');
    await f.policy.tick();
    const plan = f.policy.plans(f.tenant)[0];
    assert.equal(plan.status, 'building');
    const job = f.store.get('job', plan.buildJobId);
    assert.equal(job.kind, 'build');
    assert.equal(
      job.payload.automatic,
      undefined,
      'normal new-version auto-publishing is not triggered',
    );
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    await f.next();
    assert.equal(f.refresh.active(f.tenant).length, 1);
    assert.equal(f.store.all('job').filter((row) => row.kind === 'publish').length, 0);
    assert.equal(f.graph.appsByTenant.size, 1);
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('automatic mode refreshes only the policy-authorized publication purpose and source', async () => {
  const f = await fixture();
  try {
    const app = f.graph.add(f.tenant.id, randomUUID(), f.recipe.name);
    Object.assign(app, { ...structuredClone(f.app), id: app.id });
    f.graph.assignments.set(f.tenant.id + ':' + app.id, []);
    const install = f.store.put('publication', {
      ...f.publication,
      id: randomUUID(),
      appId: app.id,
      updatesOnly: false,
    });
    f.sub({
      updatePurpose: 'update',
      inheritanceSources: { update: f.publication.id, install: install.id },
    });
    f.setMode('automatic');
    await f.next();
    const operation = f.refresh.active(f.tenant)[0];
    assert.deepEqual(
      operation.publications.map((row) => row.publicationId),
      [f.publication.id],
    );
    f.sub({ paused: true });
    const stopped = await f.refresh.advance(f.tenant, operation);
    assert.equal(stopped.status, 'partial');
    assert.match(stopped.publications[0].error, /publishing policy/);
    assert.equal(f.store.all('job').length, 0);
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('revoking automatic mode or publication scope during staging prevents activation', async () => {
  for (const [change, code] of [
    [(f) => f.setMode('approve-first'), undefined],
    [(f) => f.sub({ updatePurpose: 'install' }), undefined],
    [
      (f) => f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() }),
      'WRITE_DIRECTORY_REVIEW',
    ],
  ]) {
    const f = await fixture();
    try {
      f.setMode('automatic');
      await f.policy.tick();
      let operation = await f.refresh.advance(f.tenant, f.refresh.active(f.tenant)[0]);
      const runner = f.worker.runner;
      f.worker.runner = async (...args) => {
        const result = await runner(...args);
        change(f);
        return result;
      };
      await f.worker.run(f.store.get('job', operation.publications[0].jobId));
      const job = f.store.get('job', operation.publications[0].jobId);
      assert.equal(job.status, 'failed');
      if (code) assert.equal(job.code, code);
      assert.equal(f.graph.writes.length, 0);
    } finally {
      f.store.close();
    }
  }
});

test('an accepted activation with a lost response can reconcile after content refresh is switched off', async () => {
  const f = await fixture();
  try {
    f.setMode('automatic');
    await f.policy.tick();
    let operation = await f.refresh.advance(f.tenant, f.refresh.active(f.tenant)[0]);
    const request = f.graph.request;
    let lost = false;
    f.graph.request = async (...args) => {
      const value = await request(...args);
      if (args[2] === 'PATCH' && !lost) {
        lost = true;
        throw Error('Accepted activation response lost');
      }
      return value;
    };
    await f.worker.run(f.store.get('job', operation.publications[0].jobId));
    assert.equal(f.store.get('job', operation.publications[0].jobId).status, 'failed');
    assert.equal(f.app.committedContentVersion, '2');
    f.setMode('off');
    operation = await f.refresh.advance(f.tenant, operation);
    assert.equal(f.store.get('job', operation.publications[0].jobId).status, 'recovered');
    operation = await f.refresh.advance(f.tenant, operation);
    assert.equal(operation.status, 'completed');
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.calls.filter((call) => call.action === 'StageUpdate').length, 1);
  } finally {
    f.store.close();
  }
});

test('completed authorized rings retain targets and require fresh passing health, approvals and maintenance', async () => {
  const f = await fixture();
  try {
    const ring = {
      target: 'groups',
      groupIds: [randomUUID()],
      excludeGroupIds: [],
      intent: 'required',
      delayHours: 0,
      requireApproval: true,
    };
    f.sub({ assignmentMode: 'rings', rings: [ring], updatePurpose: 'update' });
    const health = {
      ...defaultHealthPolicy(),
      enabled: true,
      minimumDevices: 1,
      observationHours: 0,
      coveragePercent: 100,
      freshnessHours: 1,
    };
    f.worker.healthGates = { config: () => health };
    const rollout = f.store.put('rollout', {
      id: randomUUID(),
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      publicationId: f.publication.id,
      appId: f.app.id,
      version: f.release.version,
      status: 'completed',
      healthDirectoryId: f.tenant.directoryId,
      healthPolicy: health,
      rings: [
        {
          ...ring,
          status: 'assigned',
          assignedAt: new Date(f.now() - 60000).toISOString(),
          approvedAt: new Date(f.now() - 120000).toISOString(),
        },
      ],
    });
    const assignments = [assignmentBody(ring.groupIds[0], ring)];
    f.graph.assignments.set(f.tenant.id + ':' + f.app.id, assignments);
    const id = JSON.stringify(['rollout', rollout.id, 0]);
    f.store.put('healthPopulation', {
      id,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      deviceIds: ['device'],
      revision: 'frozen',
    });
    const telemetry = f.store.put('deploymentTelemetry', {
      id: JSON.stringify([f.tenant.id, f.app.id]),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: f.app.id,
      version: f.release.version,
      collectedAt: new Date(f.now()).toISOString(),
      appStatus: 'available',
      devices: {
        complete: true,
        rows: [
          {
            deviceId: 'device',
            state: 'installed',
            installedVersion: f.release.version,
            reportedAt: new Date(f.now()).toISOString(),
          },
        ],
      },
    });
    f.setMode('automatic');
    const preview = await f.refresh.preview(f.tenant, f.build.id);
    const row = preview.publications[0];
    assert.doesNotThrow(() => f.policy.assertAutomatic(f.tenant, f.recipe.id, [row], f.build.id));
    f.store.put('deploymentTelemetry', {
      ...telemetry,
      collectedAt: new Date(f.now() - 7200000).toISOString(),
    });
    assert.throws(
      () => f.policy.assertAutomatic(f.tenant, f.recipe.id, [row], f.build.id),
      /passing ring health/,
    );
    f.store.put('deploymentTelemetry', telemetry);
    assert.throws(
      () =>
        f.policy.ringScope(
          { rings: [ring] },
          { rings: [{ ...ring, groupIds: [randomUUID()] }] },
          assignments,
        ),
      /assigned rings differ/,
    );
    assert.throws(
      () =>
        f.policy.ringScope({ rings: [ring] }, rollout, [
          ...assignments,
          assignmentBody(randomUUID(), ring),
        ]),
      /Live assignments/,
    );
    f.store.put('rollout', { ...rollout, rings: [{ ...rollout.rings[0], approvedAt: null }] });
    assert.throws(
      () => f.policy.assertAutomatic(f.tenant, f.recipe.id, [row], f.build.id),
      /required approval/,
    );
    f.store.put('rollout', rollout);
    health.blackouts = [new Date(f.now()).toISOString().slice(0, 10)];
    assert.throws(
      () => f.policy.assertAutomatic(f.tenant, f.recipe.id, [row], f.build.id),
      /maintenance window/,
    );
    health.blackouts = [];
    f.worker.healthGates.population = async () => ({ revision: 'changed' });
    const operation = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'scheduler', {
      automatic: true,
    });
    const queued = await f.refresh.advance(f.tenant, operation);
    await f.worker.run(f.store.get('job', queued.publications[0].jobId));
    assert.match(f.store.get('job', queued.publications[0].jobId).error, /Ring membership changed/);
    assert.equal(telemetry.directoryId, f.tenant.directoryId);
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('detection issues explain the published catalogue lag and delegate away from individual fixes', async () => {
  const f = await fixture();
  try {
    const issue = {
      id: randomUUID(),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      recipeId: f.recipe.id,
      publicationId: f.publication.id,
      appId: f.app.id,
      class: 'detection',
      status: 'open',
      deviceCount: 1,
      lastSeenAt: new Date(f.now()).toISOString(),
      evidenceAt: new Date(f.now()).toISOString(),
    };
    f.store.put('updateHealthIssue', issue);
    const health = new UpdateHealth(f.store, {
      deviceReporting: { detail: () => null },
      now: f.now,
    });
    health.contentRefresh = f.model;
    assert.equal(health.issues(f.tenant)[0].contentRefresh.publicationId, f.publication.id);
    const fixes = new UpdateHealthFixes(f.store, {
      updateHealth: health,
      packageRevisions: f.service,
      worker: f.worker,
      now: f.now,
    });
    assert.equal(fixes.eligibility(f.tenant, issue).reason, 'published-detection-behind');
    assert.equal(f.policy.issueNeedsRefresh(f.tenant, { ...issue, class: 'installer' }), false);
    assert.equal(
      f.policy.issueNeedsRefresh({ ...f.tenant, directoryId: randomUUID() }, issue),
      false,
    );
  } finally {
    f.store.close();
  }
});

test('withheld automatic policy tick does no sweep or build reads and cannot authorize automatic work', async () => {
  const f = await fixture(false);
  try {
    f.setMode('automatic');
    const get = f.store.get.bind(f.store);
    let buildReads = 0;
    f.store.get = (kind, ...args) => {
      if (kind === 'build') buildReads++;
      return get(kind, ...args);
    };
    const rows = f.model.rows;
    f.model.rows = () => {
      throw Error('Policy must not sweep assessments');
    };
    const all = f.store.all;
    f.store.all = () => {
      throw Error('Policy must not sweep customers');
    };
    await f.policy.tick();
    assert.equal(buildReads, 0);
    assert.equal(f.policy.nextScan, 0);
    f.model.rows = rows;
    f.store.all = all;
    assert.equal(f.policy.mode(f.tenant), 'approve-first');
    assert.equal(f.refresh.active(f.tenant).length, 0);
    const decision = await f.decision();
    await assert.rejects(
      f.refresh.queue(f.tenant, f.build.id, decision, 'scheduler', { automatic: true }),
      /not available in this release/,
    );
    const op = await f.refresh.queue(f.tenant, f.build.id, decision, 'operator');
    f.store.put('contentRefreshOperation', { ...op, automatic: true });
    const stopped = await f.refresh.advance(f.tenant, { ...op, automatic: true });
    assert.equal(stopped.status, 'partial');
    assert.match(stopped.publications[0].error, /not available in this release/);
    assert.equal(f.store.all('job').length, 0);
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('operator refreshes retain pending, applied and failed notifications with the policy tick disabled', async () => {
  for (const fails of [false, true]) {
    const f = await fixture(false);
    try {
      assert.ok([...f.events.values()].some((event) => event.type === 'content-refresh.pending'));
      let op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
      if (fails)
        f.worker.runner = async () => {
          throw Error('Fixture upload failure');
        };
      for (let step = 0; step < 5 && !['completed', 'partial'].includes(op.status); step++) {
        op = await f.refresh.advance(f.tenant, op);
        const row = op.publications[0];
        if (row.jobId && f.store.get('job', row.jobId).status === 'queued')
          await f.worker.run(f.store.get('job', row.jobId));
      }
      assert.equal(op.automatic, false);
      assert.equal(op.status, fails ? 'partial' : 'completed');
      assert.ok(
        [...f.events.values()].some(
          (event) => event.type === (fails ? 'content-refresh.failed' : 'content-refresh.applied'),
        ),
      );
    } finally {
      f.store.close();
    }
  }
});
