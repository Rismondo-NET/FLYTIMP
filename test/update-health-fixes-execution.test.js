import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { UpdateHealthFixes } from '../server/update-health-fixes.js';
import { fixFixture } from './update-health-fixes-fixture.js';
import { Worker } from '../server/worker.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { Attention } from '../server/attention.js';

const day = 86400000;
const get = (f, fix) => f.store.get('updateHealthFix', fix.id, f.tenant.id);
const approve = (f) => {
  const fix = f.propose();
  return fix.status === 'approved'
    ? fix
    : f.service.approve(f.tenant, fix.id, 'approver', f.expected);
};
const restart = (f) => {
  f.service = new UpdateHealthFixes(f.store, {
    updateHealth: f.service.updateHealth,
    packageRevisions: f.service.packageRevisions,
    worker: f.service.worker,
    now: f.now,
  });
};
const finishBuild = (f, fix, changes = {}) => {
  const record = get(f, fix);
  f.store.put('job', {
    ...f.store.get('job', record.buildJobId),
    status: 'succeeded',
    result: { buildId: f.latest.id },
    ...changes,
  });
  f.preview.current = true;
};
const finishPublish = (f, fix, changes = {}) => {
  const record = get(f, fix);
  f.store.put('job', {
    ...f.store.get('job', record.publishJobId),
    status: 'succeeded',
    ...changes,
  });
};

for (const steps of ['rebuild', 'publish'])
  test(
    'approved ' + steps + ' plan resumes every stage and applies through revision services only',
    async (t) => {
      const f = fixFixture(t);
      if (steps === 'publish') f.preview.current = true;
      const fix = approve(f),
        requestId = fix.requestId;
      restart(f);
      await f.service.tick();
      if (steps === 'rebuild') {
        assert.equal(get(f, fix).status, 'building');
        restart(f);
        await f.service.tick();
        assert.equal(f.calls.filter((c) => c.method === 'rebuild').length, 1);
        finishBuild(f, fix);
        await f.service.tick();
        assert.equal(get(f, fix).buildId, f.latest.id);
        restart(f);
        await f.service.tick();
      }
      assert.equal(get(f, fix).status, 'publishing');
      restart(f);
      await f.service.tick();
      assert.equal(f.calls.filter((c) => c.method === 'queue').length, 1);
      finishPublish(f, fix);
      restart(f);
      await f.service.tick();
      const applied = get(f, fix),
        issue = f.store.get('updateHealthIssue', f.issue.id);
      assert.equal(applied.status, 'applied');
      assert.ok(applied.appliedAt);
      assert.equal(issue.status, 'open');
      assert.equal(issue.fixId, fix.id);
      assert.equal(issue.fixAppliedAt, applied.appliedAt);
      assert.equal(f.calls.find((c) => c.method === 'queue').input.requestId, requestId);
      assert.equal(
        f.calls.every((c) => c.actor === 'approver'),
        true,
      );
      assert.equal(f.store.events(f.tenant.id)[0].action, 'updateHealth.fix.applied');
      assert.deepEqual(f.store.get('publication', f.publication.id), f.publication);
    },
  );

test('temporary locks wait before rebuilding and before publishing, retaining approval expiry and resuming the same jobs', async (t) => {
  const f = fixFixture(t),
    fix = approve(f);
  for (const reason of [
    'Rollout active',
    'Version transition active',
    'Deployment flow active',
    'Another task running',
    'Retention recovery active',
  ]) {
    f.block(reason);
    await f.service.tick();
    assert.equal(get(f, fix).status, 'waiting');
    assert.equal(get(f, fix).blockedReason, reason);
    await f.service.tick();
    assert.equal(f.calls.length, 0);
  }
  f.block(null);
  await f.service.tick();
  assert.equal(get(f, fix).status, 'building');
  finishBuild(f, fix);
  f.block('Another task running');
  await f.service.tick();
  assert.equal(get(f, fix).resumeStatus, 'building');
  f.block(null);
  await f.service.tick();
  assert.ok(get(f, fix).buildId);
  f.block('Rollout active');
  await f.service.tick();
  assert.equal(get(f, fix).status, 'waiting');
  f.block(null);
  await f.service.tick();
  assert.equal(get(f, fix).status, 'publishing');
  finishPublish(f, fix, { status: 'recovered' });
  await f.service.tick();
  assert.equal(get(f, fix).status, 'applied');
  assert.equal(f.calls.length, 2);
});

test('approve-first proposes eligible fixes without queuing work', async (t) => {
  const f = fixFixture(t);
  await f.service.tick();
  await f.service.tick();
  const [fix] = f.store.all('updateHealthFix');
  assert.equal(f.store.all('updateHealthFix').length, 1);
  assert.equal(fix.status, 'proposed');
  assert.equal(fix.createdBy, 'scheduler');
  assert.equal(fix.autoApproved, false);
  assert.equal(f.store.all('job').length, 0);
});

test('a blocked approved fix does not starve another application in the customer', async (t) => {
  const f = fixFixture(t);
  f.preview.current = true;
  const blocked = approve(f);
  const recipe = f.store.put('recipe', {
    id: 'recipe-b',
    tenantId: f.tenant.id,
    name: 'Second example application',
    source: 'custom',
    customSourceId: 'source-b',
  });
  const build = f.store.put('build', { ...f.latest, id: 'build-b', recipeId: recipe.id });
  const publication = f.store.put('publication', {
    ...f.publication,
    id: 'publication-b',
    appId: 'app-b',
    recipeId: recipe.id,
    buildId: f.store.put('build', { ...f.old, id: 'old-b', recipeId: recipe.id }).id,
  });
  const issue = f.store.put('updateHealthIssue', {
    ...f.issue,
    id: 'issue-b',
    fingerprint: 'fingerprint-b',
    recipeId: recipe.id,
    appId: publication.appId,
    publicationId: publication.id,
  });
  const rebuildPreview = f.revisions.rebuildPreview;
  f.revisions.rebuildPreview = (tenant, recipeId) => ({
    ...rebuildPreview(tenant, recipeId),
    ...(recipeId === recipe.id ? { recipeId, previousBuildId: build.id } : {}),
  });
  f.revisions.guard = (_tenant, pub) => {
    if (pub.id === f.publication.id) throw Object.assign(Error('Rollout active'), { status: 409 });
  };
  await f.service.tick();
  assert.equal(get(f, blocked).status, 'waiting');
  const proposed = f.service.propose(f.tenant, issue.id, 'operator');
  const ready = f.service.approve(f.tenant, proposed.id, 'approver', {
    ...f.expected,
    expectedFingerprint: issue.fingerprint,
  });
  await f.service.tick();
  assert.equal(get(f, blocked).status, 'waiting');
  assert.equal(get(f, ready).status, 'publishing');
  assert.equal(f.calls.length, 1);
});

test('revision service guard semantics cover real rollouts, flows, queued jobs, transitions and locks', async (t) => {
  const f = await packageRevisionFixture();
  t.after(() => f.store.close());
  const issue = {
    directoryId: f.tenant.directoryId,
    appId: f.app.id,
    recipeId: f.recipe.id,
    publicationId: f.publication.id,
  };
  const health = { issues: () => [issue] };
  const service = new UpdateHealthFixes(f.store, {
    updateHealth: health,
    packageRevisions: f.service,
    worker: f.worker,
  });
  for (const [kind, record] of [
    ['rollout', { status: 'active' }],
    ['rollout', { status: 'paused' }],
    ['deploymentFlow', { status: 'active' }],
    ['deploymentFlow', { status: 'attention' }],
    ['job', { kind: 'build', status: 'queued', payload: { recipeId: f.recipe.id } }],
    ['job', { kind: 'build', status: 'running', payload: { recipeId: f.recipe.id } }],
  ]) {
    const value = f.store.put(kind, {
      id: 'blocker',
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      ...record,
    });
    assert.ok(service.blocked(f.tenant, f.publication));
    f.store.remove(kind, value.id);
    assert.equal(service.blocked(f.tenant, f.publication), null);
  }
  f.worker.packageRevisionBaseGuard = () => {
    throw Object.assign(Error('Version transition protects this app'), { status: 409 });
  };
  assert.match(service.blocked(f.tenant, f.publication), /Version transition/);
  f.worker.packageRevisionBaseGuard = () => {};
  f.worker.deployment.locks.add(f.tenant.id + ':' + f.app.id);
  assert.match(service.blocked(f.tenant, f.publication), /being edited/);
});

for (const change of [
  'directory',
  'fingerprint',
  'resolved',
  'dismissed',
  'evidence',
  'current-failures',
  'release',
  'revision',
  'publication',
  'recipe',
])
  test('execution refuses changed ' + change + ' before a mutation', async (t) => {
    const f = fixFixture(t),
      fix = approve(f);
    if (change === 'directory') f.store.put('tenant', { ...f.tenant, directoryId: 'other' });
    if (change === 'fingerprint')
      f.store.put('updateHealthIssue', { ...f.issue, fingerprint: 'other' });
    if (['resolved', 'dismissed'].includes(change))
      f.store.put('updateHealthIssue', { ...f.issue, status: change });
    if (change === 'evidence') f.advance(day);
    if (change === 'current-failures')
      f.store.put('updateHealthIssue', { ...f.issue, deviceCount: 0 });
    if (change === 'release') f.preview.version = '3.0';
    if (change === 'revision') f.preview.revision = 'c'.repeat(64);
    if (change === 'publication') f.store.put('publication', { ...f.publication, appId: 'other' });
    if (change === 'recipe') f.store.remove('recipe', f.recipe.id);
    await f.service.tick();
    assert.equal(
      get(f, fix).status,
      ['fingerprint', 'resolved', 'dismissed'].includes(change) ? 'superseded' : 'failed',
    );
    assert.equal(f.calls.length, 0);
  });

test('automatic workflow downgrade returns pending approval to proposed; off cancels; started work finishes with older evidence', async (t) => {
  const f = fixFixture(t, 'auto-apply'),
    fix = approve(f);
  const policy = f.store.get('updateHealthPolicy', f.tenant.id);
  f.store.put('updateHealthPolicy', { ...policy, revision: 2, fixWorkflow: 'approve-first' });
  await f.service.tick();
  assert.equal(get(f, fix).status, 'proposed');
  assert.equal(get(f, fix).autoApproved, false);
  f.service.approve(f.tenant, fix.id, 'approver', f.expected);
  f.store.put('updateHealthPolicy', { ...policy, revision: 3, fixWorkflow: 'off' });
  await f.service.tick();
  assert.equal(get(f, fix).status, 'cancelled');
  assert.equal(get(f, fix).blockedReason, 'workflow-off');
  f.store.put('updateHealthPolicy', { ...policy, revision: 4, fixWorkflow: 'approve-first' });
  const again = approve(f);
  await f.service.tick();
  finishBuild(f, again);
  f.advance(2 * day);
  f.store.put('updateHealthPolicy', { ...policy, revision: 5, fixWorkflow: 'off' });
  await f.service.tick();
  await f.service.tick();
  assert.equal(get(f, again).status, 'publishing');
  finishPublish(f, again);
  await f.service.tick();
  assert.equal(get(f, again).status, 'applied');
});

test('automatic work pauses with publishing automation and fails closed if its policy stops publishing to devices', async (t) => {
  const f = fixFixture(t, 'auto-apply'),
    fix = approve(f),
    sub = f.store.all('subscription')[0];
  f.store.put('subscription', { ...sub, paused: true });
  await f.service.tick();
  assert.equal(get(f, fix).status, 'waiting');
  assert.equal(get(f, fix).blockedReason, 'updates-paused');
  f.store.put('subscription', { ...sub, paused: false });
  await f.service.tick();
  assert.equal(get(f, fix).status, 'building');
  finishBuild(f, fix);
  await f.service.tick();
  f.store.put('subscription', { ...sub, assignmentMode: 'none' });
  await f.service.tick();
  assert.equal(get(f, fix).status, 'failed');
  assert.equal(get(f, fix).error, 'policy-requires-approval');
  assert.equal(f.calls.filter((c) => c.method === 'queue').length, 0);
});

test('item 13: Cancel works and the effective expiry is shown while a fix waits for a reconnect', async (t) => {
  const f = fixFixture(t),
    fix = approve(f);
  f.store.put('tenant', {
    ...f.store.get('tenant', f.tenant.id),
    connectionStatus: 'disconnected',
  });
  await f.service.tick();
  assert.equal(get(f, fix).status, 'waiting');
  assert.equal(get(f, fix).blockedReason, 'customer-disconnected');
  const expiresAt = Date.parse(get(f, fix).expiresAt);
  f.advance(expiresAt - f.now() + day);
  const view = f.service.review(f.tenant, f.issue).fix;
  assert.ok(Date.parse(view.effectiveExpiresAt) > f.now());
  const cancelled = f.service.cancel(f.tenant, fix.id, 'operator', {
    ...f.expected,
    expectedRevision: get(f, fix).revision,
  });
  assert.equal(cancelled.status, 'cancelled');
});

for (const [stage, status] of [
  ['publish', 'cancelled'],
  ['publish', 'failed'],
  ['build', 'interrupted'],
  ['build', 'recovered'],
])
  test(`item 13: a fix whose ${stage} job ended settles during an operator wait (${status})`, async (t) => {
    const f = fixFixture(t),
      fix = approve(f);
    await f.service.tick();
    if (stage === 'publish') {
      finishBuild(f, fix);
      await f.service.tick();
      await f.service.tick();
      assert.equal(get(f, fix).status, 'publishing');
    } else assert.equal(get(f, fix).status, 'building');
    f.store.put('tenant', {
      ...f.store.get('tenant', f.tenant.id),
      connectionStatus: 'disconnected',
    });
    await f.service.tick();
    assert.equal(get(f, fix).blockedReason, 'customer-disconnected');
    const job = get(f, fix)[stage + 'JobId'];
    f.store.put('job', { ...f.store.get('job', job), status, error: 'Stopped by the operator' });
    // Past the 7-day approval, within the 14-day paused credit.
    f.advance(10 * day);
    await f.service.tick();
    assert.equal(get(f, fix).status, 'failed');
    assert.equal(get(f, fix).error, 'Stopped by the operator');
  });

test('item 13: Cancel on a started fix says where to cancel its package update', async (t) => {
  const f = fixFixture(t),
    fix = approve(f);
  await f.service.tick();
  assert.equal(get(f, fix).status, 'building');
  assert.throws(
    () =>
      f.service.cancel(f.tenant, fix.id, 'operator', {
        ...f.expected,
        expectedRevision: get(f, fix).revision,
      }),
    (error) =>
      /Cancel it from the package update in Job history/.test(error.message) &&
      error.code === 'FIX_JOB_RUNNING',
  );
});

test('item 13: a fix already in an operator wait before the upgrade starts its paused clock', async (t) => {
  const f = fixFixture(t, 'auto-apply'),
    fix = approve(f),
    sub = f.store.all('subscription')[0];
  f.store.put('subscription', { ...sub, paused: true });
  await f.service.tick();
  const { operatorWaitStartedAt: _started, ...legacy } = get(f, fix);
  f.store.put('updateHealthFix', legacy);
  await f.service.tick();
  assert.equal(get(f, fix).operatorWaitStartedAt, new Date(f.now()).toISOString());
});

test('item 13: an approval does not expire while its fix waits for an operator', async (t) => {
  const f = fixFixture(t, 'auto-apply'),
    fix = approve(f),
    sub = f.store.all('subscription')[0];
  await f.service.tick();
  finishBuild(f, fix);
  await f.service.tick();
  await f.service.tick();
  assert.equal(get(f, fix).status, 'publishing');
  f.store.put('subscription', { ...sub, paused: true });
  await f.service.tick();
  assert.equal(get(f, fix).blockedReason, 'updates-paused');
  const expiresAt = Date.parse(get(f, fix).expiresAt);
  f.advance(expiresAt - f.now() + 2 * day);
  await f.service.tick();
  assert.equal(get(f, fix).status, 'waiting');
  f.store.put('subscription', { ...sub, paused: false });
  await f.service.tick();
  assert.equal(get(f, fix).status, 'publishing', get(f, fix).blockedReason);
  // The time spent waiting for the operator is added back to the approval.
  assert.ok(Date.parse(get(f, fix).expiresAt) > f.now());
});

/** An automatic fix that reached publishing, with its approval deadline. */
const publishingFix = async (t) => {
  const f = fixFixture(t, 'auto-apply'),
    fix = approve(f),
    sub = f.store.all('subscription')[0];
  await f.service.tick();
  finishBuild(f, fix);
  await f.service.tick();
  await f.service.tick();
  assert.equal(get(f, fix).status, 'publishing');
  const pause = (paused) => f.store.put('subscription', { ...sub, paused });
  return { f, fix, pause, expiresAt: Date.parse(get(f, fix).expiresAt) };
};

test('M-R3-1: a 3-day operator wait extends the approval by exactly 3 days, once', async (t) => {
  const { f, fix, pause, expiresAt } = await publishingFix(t);
  pause(true);
  await f.service.tick();
  assert.equal(get(f, fix).blockedReason, 'updates-paused');
  f.advance(3 * day);
  pause(false);
  await f.service.tick();
  assert.equal(get(f, fix).status, 'publishing');
  assert.equal(Date.parse(get(f, fix).expiresAt), expiresAt + 3 * day);
  restart(f);
  await f.service.tick();
  assert.equal(Date.parse(get(f, fix).expiresAt), expiresAt + 3 * day);
  // A second wait draws on what is left of the 14 days.
  pause(true);
  await f.service.tick();
  f.advance(12 * day);
  pause(false);
  await f.service.tick();
  assert.equal(Date.parse(get(f, fix).expiresAt), expiresAt + 14 * day);
});

test('M-R3-1: an operator wait longer than 14 days expires the approval', async (t) => {
  const { f, fix, pause, expiresAt } = await publishingFix(t);
  pause(true);
  await f.service.tick();
  f.advance(expiresAt - f.now() + 14 * day - 60000);
  await f.service.tick();
  assert.equal(get(f, fix).status, 'waiting');
  assert.equal(
    f.service.review(f.tenant, f.issue).fix.effectiveExpiresAt,
    new Date(expiresAt + 14 * day).toISOString(),
  );
  f.advance(120000);
  await f.service.tick();
  assert.equal(get(f, fix).status, 'expired');
  assert.equal(get(f, fix).blockedReason, 'approval-expired');
});

for (const exit of ['cancelled', 'expired'])
  test(`M-R3-1: a fix waiting after its rebuild succeeded ends (${exit})`, async (t) => {
    const f = fixFixture(t),
      fix = approve(f);
    await f.service.tick();
    finishBuild(f, fix);
    f.store.put('tenant', {
      ...f.store.get('tenant', f.tenant.id),
      connectionStatus: 'disconnected',
    });
    await f.service.tick();
    assert.equal(get(f, fix).status, 'waiting');
    assert.equal(get(f, fix).blockedReason, 'customer-disconnected');
    assert.ok(get(f, fix).buildJobId && !get(f, fix).publishJobId);
    f.advance(60 * day);
    if (exit === 'cancelled')
      f.service.cancel(f.tenant, fix.id, 'operator', {
        ...f.expected,
        expectedRevision: get(f, fix).revision,
      });
    else await f.service.tick();
    assert.equal(get(f, fix).status, exit);
  });

/** Waits by scenario: A, the customer disconnected; B, another fix of the customer is running. */
const publishedWhileWaiting = async (t, scenario, publishStatus = 'succeeded') => {
  const f = fixFixture(t),
    fix = approve(f);
  await f.service.tick();
  finishBuild(f, fix);
  await f.service.tick();
  await f.service.tick();
  assert.equal(get(f, fix).status, 'publishing');
  if (scenario === 'A')
    f.store.put('tenant', {
      ...f.store.get('tenant', f.tenant.id),
      connectionStatus: 'disconnected',
    });
  else {
    const job = f.store.get('job', get(f, fix).buildJobId);
    f.store.put('job', { ...job, id: 'other-fix-job', status: 'running' });
    f.store.put('updateHealthFix', {
      ...get(f, fix),
      id: 'other-fix',
      requestId: 'other-request',
      status: 'building',
      buildJobId: 'other-fix-job',
      buildId: undefined,
      publishJobId: undefined,
      publishRevision: undefined,
    });
  }
  await f.service.tick();
  assert.equal(get(f, fix).status, 'waiting');
  assert.equal(
    get(f, fix).blockedReason,
    scenario === 'A'
      ? 'customer-disconnected'
      : 'Another fix job for this customer needs to finish first.',
  );
  finishPublish(f, fix, { status: publishStatus });
  return { f, fix };
};
const assertRecordedApplied = (f, fix) => {
  const applied = get(f, fix);
  assert.equal(applied.status, 'applied');
  assert.equal(f.store.get('updateHealthIssue', f.issue.id).fixAppliedAt, applied.appliedAt);
  if (f.store.get('updateHealthFix', 'other-fix')) {
    f.store.remove('updateHealthFix', 'other-fix');
    f.store.remove('job', 'other-fix-job');
  }
  f.store.put('tenant', { ...f.store.get('tenant', f.tenant.id), connectionStatus: 'connected' });
  // With fresh evidence, the 7-day loop protection now sees the applied fix.
  const issue = f.store.put('updateHealthIssue', {
    ...f.store.get('updateHealthIssue', f.issue.id),
    evidenceAt: new Date(f.now()).toISOString(),
    evidenceStale: false,
  });
  assert.equal(f.service.review(f.tenant, issue).eligibility.autoReason, 'recent-fix-applied');
};

for (const [scenario, publishStatus] of [
  ['A', 'succeeded'],
  ['B', 'succeeded'],
  // A verification-only recovery marks the fix's own publish job recovered once Intune confirms it.
  ['A', 'recovered'],
])
  test(`M-R4-1 ${scenario}: Cancel after the fix's own publish ${publishStatus} records it as applied`, async (t) => {
    const { f, fix } = await publishedWhileWaiting(t, scenario, publishStatus);
    const result = f.service.cancel(f.tenant, fix.id, 'operator', {
      ...f.expected,
      expectedRevision: get(f, fix).revision,
    });
    assert.equal(result.status, 'applied');
    assert.match(result.message, /already applied/);
    assertRecordedApplied(f, fix);
  });

test('M-R4-1: a fix whose publish succeeded is applied, not superseded, when its issue resolves', async (t) => {
  const { f, fix } = await publishedWhileWaiting(t, 'A');
  f.store.put('updateHealthIssue', {
    ...f.store.get('updateHealthIssue', f.issue.id),
    status: 'resolved',
    resolvedAt: new Date(f.now()).toISOString(),
  });
  await f.service.tick();
  assert.equal(get(f, fix).status, 'applied');
  assert.ok(get(f, fix).appliedAt);
});

test('M-R4-1 B: a fix whose publish succeeded is applied, not expired, after its approval runs out', async (t) => {
  const { f, fix } = await publishedWhileWaiting(t, 'B');
  f.advance(Date.parse(get(f, fix).expiresAt) - f.now() + day);
  await f.service.tick();
  assertRecordedApplied(f, fix);
});

for (const stage of ['build', 'publish'])
  for (const status of ['failed', 'interrupted', 'cancelled'])
    test(stage + ' job ' + status + ' fails the fix and keeps the issue open', async (t) => {
      const f = fixFixture(t);
      if (stage === 'publish') f.preview.current = true;
      const fix = approve(f);
      await f.service.tick();
      if (stage === 'build') finishBuild(f, fix, { status, error: 'Fixture job error' });
      else finishPublish(f, fix, { status, error: 'Fixture job error' });
      await f.service.tick();
      assert.equal(get(f, fix).status, 'failed');
      assert.equal(get(f, fix).error, 'Fixture job error');
      assert.equal(f.store.get('updateHealthIssue', f.issue.id).status, 'open');
    });

test('a rebuild that returns the published key is a failure', async (t) => {
  const f = fixFixture(t),
    fix = approve(f);
  await f.service.tick();
  f.store.put('build', { ...f.latest, buildKey: f.old.buildKey });
  finishBuild(f, fix);
  await f.service.tick();
  assert.equal(get(f, fix).error, 'rebuild-produced-no-change');
  assert.equal(f.calls.length, 1);
});

test('lost publish response resumes its durable job with the original request and reviewed revision', async (t) => {
  const f = fixFixture(t);
  f.preview.current = true;
  const fix = approve(f),
    queue = f.revisions.queue;
  f.revisions.queue = async (...args) => {
    await queue(...args);
    throw Error('Lost queue response');
  };
  await assert.rejects(f.service.advance(f.tenant, fix), /Lost queue response/);
  assert.equal(f.store.all('job').length, 1);
  assert.ok(get(f, fix).publishRevision);
  assert.equal(get(f, fix).publishJobId, undefined);
  restart(f);
  await f.service.tick();
  assert.equal(get(f, fix).status, 'publishing');
  assert.equal(f.calls.length, 1);
  finishPublish(f, fix);
  await f.service.tick();
  assert.equal(get(f, fix).status, 'applied');
  assert.ok(f.calls.every((c) => c.input.requestId === fix.requestId));
});

test('a crash between synchronous rebuild enqueue and fix persistence rolls both back before restarting', async (t) => {
  const f = fixFixture(t),
    fix = approve(f),
    save = f.service.save;
  f.service.save = function (...args) {
    if (args[3] === 'building') throw Error('Crash before commit');
    return save.apply(this, args);
  };
  await assert.rejects(f.service.advance(f.tenant, fix), /Crash before commit/);
  assert.equal(f.store.all('job').length, 0);
  assert.equal(get(f, fix).status, 'approved');
  restart(f);
  await f.service.tick();
  assert.equal(f.store.all('job').length, 1);
  assert.equal(get(f, fix).status, 'building');
  await f.service.tick();
  assert.equal(f.store.all('job').length, 1);
});

test('a delayed publication review cannot act after cancellation or a directory change', async (t) => {
  for (const change of ['cancel', 'directory']) {
    const f = fixFixture(t);
    f.preview.current = true;
    const fix = approve(f);
    let release;
    f.revisions.preview = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const tick = f.service.tick();
    await Promise.resolve();
    if (change === 'cancel') f.service.cancel(f.tenant, fix.id, 'operator', f.expected);
    else f.store.put('tenant', { ...f.tenant, directoryId: 'other' });
    release({ revision: 'b'.repeat(64) });
    await tick;
    assert.equal(f.calls.length, 0);
    assert.equal(get(f, fix).status, change === 'cancel' ? 'cancelled' : 'failed');
  }
});

test('readiness preview refusal fails closed and is audited without queueing', async (t) => {
  const f = fixFixture(t);
  f.preview.current = true;
  const fix = approve(f);
  f.revisions.preview = async () => {
    throw Error('Readiness evidence required');
  };
  await f.service.tick();
  assert.equal(get(f, fix).error, 'Readiness evidence required');
  assert.equal(f.calls.length, 0);
  assert.ok(f.store.events(f.tenant.id).some((e) => e.action === 'updateHealth.fix.tick.failed'));
});

test('proposal and temporary-wait expiry have fourteen-day and seven-day bounds', async (t) => {
  const f = fixFixture(t),
    proposal = f.propose();
  f.advance(14 * day);
  await f.service.tick();
  assert.equal(get(f, proposal).status, 'expired');
  f.store.put('updateHealthIssue', { ...f.issue, evidenceAt: new Date(f.now()).toISOString() });
  const fix = approve(f);
  f.block('Rollout active');
  await f.service.tick();
  f.advance(7 * day);
  await f.service.tick();
  assert.equal(get(f, fix).status, 'expired');
  assert.equal(f.calls.length, 0);
});

test('at most three automatic proposals per tick and one executing fix per customer; tick is single flight', async (t) => {
  const f = fixFixture(t, 'auto-apply');
  f.preview.current = true;
  for (let n = 1; n <= 4; n++)
    f.store.put('updateHealthIssue', {
      ...f.issue,
      id: 'opaque-' + n,
      fingerprint: 'fingerprint-' + n,
    });
  await f.service.tick();
  assert.equal(f.store.all('updateHealthFix').length, 3);
  assert.equal(f.calls.length, 1);
  assert.equal(
    f.store.all('updateHealthFix').filter((fix) => fix.status === 'publishing').length,
    1,
  );
  await f.service.tick();
  assert.equal(f.store.all('updateHealthFix').length, 5);
  assert.equal(f.calls.length, 1);
  const running = f.store.all('updateHealthFix').find((fix) => fix.status === 'publishing');
  finishPublish(f, running);
  await f.service.tick();
  assert.equal(f.calls.length, 1);
  await f.service.tick();
  assert.equal(f.calls.length, 2);
  let release;
  f.revisions.preview = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const second = f.store.all('updateHealthFix').find((fix) => fix.status === 'publishing');
  finishPublish(f, second);
  await f.service.tick();
  const tick = f.service.tick();
  await Promise.resolve();
  await f.service.tick();
  release({ revision: 'b'.repeat(64) });
  await tick;
  assert.equal(f.calls.length, 3);
});

test('effectiveness is observed after seven days, blocks only automatic fixes, and distinguishes recovery from other resolutions', async (t) => {
  const f = fixFixture(t);
  f.preview.current = true;
  const fix = approve(f);
  await f.service.tick();
  finishPublish(f, fix);
  await f.service.tick();
  f.advance(7 * day - 1);
  await f.service.tick();
  assert.equal(f.store.get('updateHealthIssue', f.issue.id).fixIneffective, false);
  f.advance(1);
  await f.service.tick();
  assert.equal(f.store.get('updateHealthIssue', f.issue.id).fixIneffective, true);
  const attention = new Attention(f.store, { now: f.now }).forTenant(f.tenant.id);
  assert.equal(
    attention.filter((item) => item.title === 'The fix did not resolve the failures').length,
    1,
  );
  f.store.put('updateHealthIssue', {
    ...f.store.get('updateHealthIssue', f.issue.id),
    evidenceAt: new Date(f.now()).toISOString(),
  });
  assert.equal(
    f.service.eligibility(f.tenant, f.service.issue(f.tenant, f.issue.id)).autoReason,
    'fix-ineffective',
  );
  assert.equal(f.propose().status, 'proposed');
  for (const resolutionReason of [
    'unpublished',
    'replaced',
    'not-assigned',
    'expired',
    'recovered',
  ]) {
    f.store.put('updateHealthIssue', {
      ...f.store.get('updateHealthIssue', f.issue.id),
      status: 'resolved',
      resolutionReason,
      resolvedAt: new Date(f.now()).toISOString(),
    });
    await f.service.tick();
    assert.equal(
      f.store.get('updateHealthIssue', f.issue.id).resolvedAfterFix,
      resolutionReason === 'recovered',
    );
  }
});

test('control tick invokes the fix engine and engine store failures never escape', async (t) => {
  const f = fixFixture(t),
    calls = [];
  const worker = new Worker(f.store, {}, '.', '.');
  worker.rings = async () => {};
  worker.updateHealth = { tick: async () => calls.push('health') };
  worker.updateHealthFixes = { tick: async () => calls.push('fixes') };
  await worker.controlTick();
  assert.deepEqual(calls, ['health', 'fixes']);
  const all = f.store.all;
  f.store.all = () => {
    throw Error('Fixture store failure');
  };
  await assert.doesNotReject(f.service.tick());
  f.store.all = all;
  assert.equal(f.store.events('')[0].action, 'updateHealth.fix.tick.failed');
});

test('fix engine has no direct remote, destructive, targeting or generic queue capability', () => {
  const source = readFileSync(new URL('../server/update-health-fixes.js', import.meta.url), 'utf8');
  assert.doesNotMatch(
    source,
    /(?:from|import\s*\()\s*['"][^'"]*graph|\.graph\b|\.request\s*\(|\.runner\s*\(/i,
  );
  assert.doesNotMatch(
    source,
    /(?<!Object)\.(?:delete|remove|uninstall|recreate|downgrade|assign|relationships|supersede|enqueue|queueDiscovery)\s*\(/i,
  );
  const methods = [...source.matchAll(/this\.packageRevisions\.(\w+)\s*\(/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(methods)].sort(), [
    'guard',
    'preview',
    'queue',
    'rebuild',
    'rebuildPreview',
    'retry',
    'stopForReview',
  ]);
  assert.equal(methods.filter((method) => method === 'rebuild').length, 1);
  assert.equal(methods.filter((method) => method === 'queue').length, 1);
});

test('automatic approval rechecks loop protection before executing and continues started work after workflow changes', async (t) => {
  const f = fixFixture(t, 'auto-apply'),
    fix = approve(f);
  f.store.put('updateHealthFix', {
    ...fix,
    id: 'previous-fix',
    status: 'applied',
    appliedAt: new Date(f.now()).toISOString(),
  });
  await f.service.tick();
  assert.equal(get(f, fix).error, 'recent-fix-applied');
  assert.equal(f.calls.length, 0);
  f.store.remove('updateHealthFix', 'previous-fix');
  const again = approve(f);
  await f.service.tick();
  assert.equal(get(f, again).autoApproved, true);
  const settings = f.store.get('updateHealthPolicy', f.tenant.id);
  f.store.put('updateHealthPolicy', { ...settings, revision: 2, fixWorkflow: 'off' });
  finishBuild(f, again);
  f.advance(2 * day);
  await f.service.tick();
  await f.service.tick();
  finishPublish(f, again);
  await f.service.tick();
  assert.equal(get(f, again).status, 'applied');
  assert.ok(f.calls.every((call) => call.actor === 'scheduler'));
});

test('superseding an issue cannot start a second fix while its earlier job still runs', async (t) => {
  const f = fixFixture(t),
    first = approve(f);
  await f.service.tick();
  f.store.put('updateHealthIssue', { ...f.issue, fingerprint: 'changed' });
  await f.service.tick();
  assert.equal(get(f, first).status, 'superseded');
  const proposed = f.service.propose(f.tenant, f.issue.id, 'operator');
  const second = f.service.approve(f.tenant, proposed.id, 'operator', {
    ...f.expected,
    expectedFingerprint: 'changed',
  });
  await f.service.tick();
  assert.equal(get(f, second).status, 'waiting');
  assert.equal(f.calls.length, 1);
  const build = f.store.get('job', get(f, first).buildJobId);
  f.store.put('job', { ...build, status: 'failed' });
  await f.service.tick();
  assert.equal(get(f, second).status, 'building');
  assert.equal(f.calls.length, 2);
});

test('the engine applies through the real revision service and preserves the remote application', async (t) => {
  const f = await packageRevisionFixture();
  t.after(() => f.store.close());
  f.store.put('build', { ...f.old, buildKey: 'published-old-key' });
  const issue = f.store.put('updateHealthIssue', {
    id: 'opaque~issue',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    appId: f.app.id,
    publicationId: f.publication.id,
    version: f.publication.version,
    class: 'detection',
    fingerprint: 'fingerprint',
    status: 'open',
    evidenceAt: new Date().toISOString(),
    deviceCount: 1,
  });
  f.store.put('updateHealthPolicy', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    fixWorkflow: 'approve-first',
    revision: 1,
  });
  const health = { issues: () => f.store.all('updateHealthIssue', f.tenant.id) };
  const service = new UpdateHealthFixes(f.store, {
    updateHealth: health,
    packageRevisions: f.service,
    worker: f.worker,
  });
  const before = {
    assignments: structuredClone(f.graph.assignments),
    relations: structuredClone(f.graph.relations),
  };
  const fix = service.propose(f.tenant, issue.id, 'operator');
  assert.deepEqual(fix.plan.steps, ['publish']);
  service.approve(f.tenant, fix.id, 'operator', {
    expectedFingerprint: issue.fingerprint,
    expectedDirectoryId: f.tenant.directoryId,
  });
  await service.tick();
  const publish = f.store.get('updateHealthFix', fix.id);
  assert.equal(publish.status, 'publishing');
  await f.worker.run(f.store.get('job', publish.publishJobId));
  await service.tick();
  assert.equal(f.store.get('updateHealthFix', fix.id).status, 'applied');
  assert.equal(f.store.get('publication', f.publication.id).appId, f.app.id);
  assert.deepEqual(f.graph.assignments, before.assignments);
  assert.deepEqual(f.graph.relations, before.relations);
});

async function automaticRevisionFix(t, now = () => Date.now()) {
  const f = await packageRevisionFixture({ now });
  t.after(() => f.store.close());
  f.store.put('build', { ...f.old, buildKey: 'published-old-key' });
  const issue = f.store.put('updateHealthIssue', {
    id: 'opaque-fix-issue',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    appId: f.app.id,
    publicationId: f.publication.id,
    version: f.publication.version,
    class: 'detection',
    fingerprint: 'same-failure',
    status: 'open',
    evidenceAt: new Date(now()).toISOString(),
    deviceCount: 1,
  });
  f.store.put('subscription', {
    id: f.tenant.id + ':' + f.recipe.id,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    assignmentMode: 'inherit',
    inheritFromPublicationId: f.publication.id,
  });
  const service = new UpdateHealthFixes(f.store, {
    updateHealth: { issues: () => f.store.all('updateHealthIssue', f.tenant.id) },
    packageRevisions: f.service,
    worker: f.worker,
  });
  f.worker.updateHealthFixes = service;
  f.worker.packageRevisionBaseGuard = (
    tenantId,
    appId,
    recipeId,
    _operation,
    { verificationOnly = false } = {},
  ) => {
    if (!verificationOnly) service.assertPublishingAllowed(tenantId, appId, recipeId);
  };
  const fix = service.propose(f.tenant, issue.id, 'operator');
  assert.equal(fix.autoApproved, true);
  await service.tick();
  const publishing = f.store.get('updateHealthFix', fix.id);
  const job = f.store.get('job', publishing.publishJobId);
  return { ...f, fixes: service, fix, job, issue };
}

test('F5 a stale operator replacement has one closure notice for its linked fix', async (t) => {
  const f = await automaticRevisionFix(t, () => Date.UTC(2026, 11, 7, 21, 20));
  f.store.put('job', {
    ...f.job,
    origin: 'operator',
    status: 'failed',
    error: 'Intune content or assignments changed after review.',
    finishedAt: new Date(f.store.now() - 14 * 24 * 60 * 60_000).toISOString(),
  });
  await f.fixes.tick();
  await f.service.recovery.sweep();
  const closed = f.store.get('job', f.job.id);
  assert.equal(closed.replacementRecovery.outcome, 'recovery-expired');
  const notices = new Attention(f.store, { now: f.store.now })
    .forTenant(f.tenant.id)
    .filter((item) =>
      [`update-health-fix:${f.fix.id}`, `package-update:${f.job.id}`].includes(item.id),
    );
  assert.deepEqual(
    notices.map((item) => item.title),
    ['Package update closed'],
  );
});

test('read-only replacement recovery keeps a linked update-health fix on the same jobs', async (t) => {
  let time = Date.parse('2026-12-07T21:20:00Z');
  const f = await automaticRevisionFix(t, () => time);
  const buildJob = f.store.put('job', {
    kind: 'build',
    tenantId: f.tenant.id,
    status: 'succeeded',
    payload: { recipeId: f.recipe.id },
    result: { buildId: f.build.id },
  });
  const fix = f.store.get('updateHealthFix', f.fix.id);
  f.store.put('updateHealthFix', { ...fix, buildJobId: buildJob.id });
  const stagedUpdate = await f.runner('.', 'StageUpdate', {});
  const failed = f.store.put('job', {
    ...f.job,
    stagedUpdate,
    activationAcceptedAt: new Date(time).toISOString(),
    status: 'failed',
    finishedAt: new Date(time).toISOString(),
    code: 'GRAPH_TIMEOUT',
    error: 'Graph timeout',
  });
  await f.fixes.tick();
  assert.equal(f.store.get('updateHealthFix', fix.id).status, 'failed');
  time += 60_000;
  Object.assign(f.app, stagedUpdate.patch);
  await f.service.recovery.sweep();
  const applied = f.store.get('updateHealthFix', fix.id);
  assert.equal(applied.status, 'applied');
  assert.equal(applied.publishJobId, failed.id);
  assert.equal(applied.buildJobId, buildJob.id);
  assert.equal(f.graph.writes.length, 0);
});

for (const staged of [false, true]) {
  test(`C3 stopping a fix settles its ${staged ? 'staged' : 'unstaged'} queued replacement`, async (t) => {
    const now = () => Date.UTC(2026, 11, 7, 21, 20);
    const f = await automaticRevisionFix(t, now);
    if (staged) {
      const checkpoint = await f.runner('.', 'StageUpdate', {});
      f.store.put('job', {
        ...f.job,
        stagedUpdate: checkpoint,
        uploadAttempted: true,
        stagingCompletedAt: new Date(now()).toISOString(),
      });
    }
    f.fixes.stop(f.store.get('updateHealthFix', f.fix.id), 'expired', 'approval-expired');
    const saved = f.store.get('job', f.job.id);
    if (staged) {
      assert.equal(saved.status, 'interrupted');
      assert.equal(saved.replacementRecovery?.verificationOnly, true);
      await f.service.recovery.sweep();
      assert.equal(f.store.get('job', saved.id).status, 'cancelled');
      assert.equal(f.graph.writes.length, 0);
    } else assert.equal(saved.status, 'cancelled');
  });
}

test('C4 a transient fix preview preserves approval and retries the same reviewed plan', async (t) => {
  const f = fixFixture(t);
  f.preview.current = true;
  const fix = f.propose();
  f.service.approve(f.tenant, fix.id, 'operator', f.expected);
  const preview = t.mock.method(f.revisions, 'preview', async () => {
    throw Object.assign(Error('Graph timeout'), { code: 'GRAPH_TIMEOUT' });
  });
  await f.service.tick();
  const waiting = f.store.get('updateHealthFix', fix.id);
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.approvedBy, 'operator');
  const attempts = preview.mock.callCount();
  await f.service.tick();
  assert.equal(preview.mock.callCount(), attempts);
  preview.mock.restore();
  f.advance(60_000);
  await f.service.tick();
  assert.ok(['building', 'publishing'].includes(f.store.get('updateHealthFix', fix.id).status));
});

test('C9 a changed issue gives a sentence with the next step', async (t) => {
  const f = await automaticRevisionFix(t, () => Date.UTC(2026, 11, 7, 21, 20));
  f.store.put('updateHealthIssue', { ...f.issue, fingerprint: 'changed-by-new-evidence' });
  assert.throws(
    () => f.fixes.assertPublishingAllowed(f.tenant.id, f.app.id, f.recipe.id),
    /evidence changed.*review/i,
  );
});

test('V5 a withdrawn approval remains approvable after the stopped job is safely cancelled', async (t) => {
  let time = Date.UTC(2026, 11, 7, 21, 20);
  const f = await automaticRevisionFix(t, () => time);
  const reason = 'Review the current update scope.';
  f.fixes.withdrawApproval(f.store.get('updateHealthFix', f.fix.id), reason);
  await f.worker.run(f.job);
  assert.equal(f.store.get('job', f.job.id).status, 'failed');
  time += 60_000;
  await f.service.cancel(f.tenant, f.job.id);
  assert.equal(f.store.get('job', f.job.id).status, 'cancelled');
  const proposed = f.store.get('updateHealthFix', f.fix.id);
  assert.equal(proposed.status, 'proposed');
  assert.equal(proposed.autoReason, reason);
  f.fixes.approve(f.tenant, f.fix.id, 'operator', {
    expectedFingerprint: f.issue.fingerprint,
    expectedDirectoryId: f.tenant.directoryId,
  });
  await f.fixes.tick();
  const reviewed = f.store.get('updateHealthFix', f.fix.id);
  assert.equal(reviewed.status, 'publishing');
  assert.notEqual(reviewed.publishJobId, f.job.id);
  assert.equal(f.graph.writes.length, 0);
});

test('V7 repeated prequeue fix timeouts audit one waiting transition', async (t) => {
  const f = fixFixture(t);
  f.preview.current = true;
  f.service.approve(f.tenant, f.propose().id, 'operator', f.expected);
  t.mock.method(f.revisions, 'preview', async () => {
    throw Object.assign(Error('Graph timeout'), { code: 'GRAPH_TIMEOUT' });
  });
  for (let i = 0; i < 3; i++) {
    await f.service.tick();
    f.advance(60_000);
  }
  const events = f.store.events(f.tenant.id).map((entry) => entry.action);
  assert.equal(events.filter((action) => action === 'updateHealth.fix.waiting').length, 1);
  assert.equal(events.filter((action) => action === 'updateHealth.fix.resumed').length, 0);
  assert.equal(events.filter((action) => action === 'updateHealth.fix.tick.failed').length, 0);
});

test('C2 a newer publication supersedes a parked fix and its original replacement', async (t) => {
  const f = await automaticRevisionFix(t, () => Date.UTC(2026, 11, 7, 21, 20));
  f.fixes.withdrawApproval(
    f.store.get('updateHealthFix', f.fix.id),
    'Review the current update scope.',
  );
  assert.equal(f.fixes.publishJobBlocked(f.job), true);
  f.store.put('publication', {
    ...f.publication,
    id: 'later-publication',
    appId: 'later-app',
    directoryId: f.tenant.directoryId,
    version: '2.0.0',
    createdAt: new Date(f.worker.now()).toISOString(),
  });
  await f.service.recovery.sweep();
  assert.equal(f.store.get('job', f.job.id).status, 'cancelled');
  const fix = f.store.get('updateHealthFix', f.fix.id);
  assert.equal(fix.status, 'superseded');
  assert.equal(fix.publishJobId, f.job.id);
});

test('a queued automatic publication waits for policy resume without a duplicate request', async (t) => {
  const f = await automaticRevisionFix(t, () => Date.UTC(2026, 11, 7, 21, 20));
  const sub = f.store.all('subscription')[0];
  f.store.put('subscription', { ...sub, paused: true });
  await f.fixes.tick();
  assert.equal(f.store.get('updateHealthFix', f.fix.id).blockedReason, 'updates-paused');
  // Exercise the scheduler's selection, independently of its control-loop timing.
  f.worker.controlTick = async () => {};
  f.worker.schedule = () => {};
  f.worker.storageRetryAt = Infinity;
  await f.worker.tick();
  assert.equal(f.store.get('job', f.job.id).status, 'queued');
  assert.equal(f.app.committedContentVersion, '1');
  f.store.put('subscription', { ...sub, paused: false });
  await f.worker.tick();
  // A later policy pause must not hide a job that already succeeded.
  f.store.put('subscription', { ...sub, paused: true });
  await f.fixes.tick();
  assert.equal(f.store.get('updateHealthFix', f.fix.id).status, 'applied');
  assert.equal(f.store.get('job', f.job.id).status, 'succeeded');
  assert.equal(f.store.all('job').filter((j) => j.kind === 'publish').length, 1);
  assert.equal(f.job.payload.replacement.requestId, f.fix.requestId);
});

test('R8b an update-health activation pause stops a queued replacement before staging', async (t) => {
  const f = await automaticRevisionFix(t, () => Date.UTC(2026, 11, 7, 21, 20));
  const sub = f.store.all('subscription')[0];
  f.store.put('subscription', { ...sub, paused: true });
  await f.worker.run(f.job);
  const outcome = f.store.get('job', f.job.id);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.code, 'UPDATE_HEALTH_UPDATES_PAUSED');
  assert.equal(f.calls.filter((call) => call.action === 'StageUpdate').length, 0);
  assert.equal(f.graph.writes.length, 0);
});

for (const change of ['paused', 'upload', 'directory', 'fingerprint', 'package-inputs'])
  test('content activation refuses a ' + change + ' change during staging', async (t) => {
    const f = await automaticRevisionFix(t, () => Date.UTC(2026, 11, 7, 21, 20));
    f.worker.runner = async (root, action, input) => {
      const result = await f.runner(root, action, input);
      if (action === 'StageUpdate') {
        const sub = f.store.all('subscription')[0];
        if (change === 'paused') f.store.put('subscription', { ...sub, paused: true });
        if (change === 'upload') f.store.put('subscription', { ...sub, assignmentMode: 'none' });
        if (change === 'directory') f.store.put('tenant', { ...f.tenant, directoryId: 'changed' });
        if (change === 'fingerprint')
          f.store.put('updateHealthIssue', { ...f.issue, fingerprint: 'changed' });
        if (change === 'package-inputs')
          f.store.put('tenant', {
            ...f.tenant,
            settings: { ...f.tenant.settings, companyName: 'Changed' },
          });
      }
      return result;
    };
    await f.worker.run(f.job);
    const outcome = f.store.get('job', f.job.id);
    assert.equal(outcome.status, 'failed');
    if (change === 'paused') {
      assert.equal(outcome.code, 'UPDATE_HEALTH_UPDATES_PAUSED');
      assert.equal(
        outcome.error,
        'Automatic updates are paused. Publication can continue when the update policy resumes.',
      );
    }
    if (change === 'directory') assert.equal(outcome.code, 'WRITE_DIRECTORY_REVIEW');
    assert.equal(f.app.committedContentVersion, '1');
    assert.equal(f.store.get('publication', f.publication.id).buildId, f.old.id);
  });

test('queued fix publication expiry refuses activation; ordinary jobs are unaffected after operator cancellation', async (t) => {
  const now = () => Date.UTC(2026, 11, 7, 21, 20);
  const f = await automaticRevisionFix(t, now);
  f.store.put('updateHealthFix', {
    ...f.store.get('updateHealthFix', f.fix.id),
    status: 'waiting',
    resumeStatus: 'publishing',
    expiresAt: new Date(now() - 1).toISOString(),
  });
  await f.fixes.tick();
  assert.equal(f.store.get('updateHealthFix', f.fix.id).status, 'expired');
  assert.equal(f.fixes.publishJobBlocked(f.store.get('job', f.job.id)), false);
  await f.worker.run(f.job);
  assert.equal(f.store.get('job', f.job.id).status, 'cancelled');
  assert.equal(f.app.committedContentVersion, '1');
  const normal = await f.queue();
  assert.equal(f.fixes.publishJobBlocked(normal), false);
  await f.worker.run(normal);
  assert.equal(f.store.get('job', normal.id).status, 'succeeded');
  assert.equal(f.app.committedContentVersion, '2');
});
