import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { discoveryKey } from '../server/domain.js';
import { SourceFailureError } from '../server/source-failures.js';
import {
  discoveryEvidence,
  dismissSourceIssue,
  healSourceFailures,
  sourceIssueVisible,
  recordSourceIssue,
} from '../server/source-issues.js';
import { jobNeedsAttention } from '../server/attention.js';
import { BulkApplications } from '../server/bulk-applications.js';
import { tempDir } from './temp.js';

const day = 86400000;
const epoch =
  Date.parse('2026-10-10T12:00:00Z') + Number(process.env.SOURCE_CLOCK_SHIFT_DAYS || 0) * day;
function fixture(t) {
  let time = epoch,
    failure;
  const now = () => time,
    dir = tempDir('worker-source-review-'),
    store = new Store(join(dir, 'db.sqlite'), { now });
  t.after(() => store.close());
  const worker = new Worker(store, {}, resolve('.'), dir, async () => ({}), {
    now,
    random: () => 0,
  });
  store.put('tenant', { id: 'customer' });
  const recipe = store.put('recipe', {
    id: 'profile',
    tenantId: 'customer',
    source: 'winget',
    name: 'Fixture',
    wingetId: 'Fixture.Source',
    architecture: 'x64',
    filters: {},
  });
  worker.catalogue = {
    discover: async () => {
      if (failure) throw failure;
      return {
        version: '2.0',
        type: 'msi',
        architecture: 'x64',
        uri: 'https://example.test/setup.msi',
      };
    },
    sync: async () => {},
    sources: { winget: { updatedAt: new Date(time).toISOString() } },
  };
  return {
    store,
    worker,
    recipe,
    now,
    fail: (e) => {
      failure = e;
    },
    advance: (ms) => {
      time += ms;
    },
    queued: (payload = {}) => worker.queueDiscovery('customer', 'profile', payload, 'operator'),
    get: (id) => store.get('job', id),
    decision: () =>
      new SourceFailureError(
        'No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path.',
        {
          code: 'NO_COMPATIBLE_VARIANT',
          sourceEvidence: discoveryEvidence(recipe, '2.0', [
            { type: 'msi', scope: 'user', architecture: 'x64' },
            { type: 'exe', scope: 'machine', architecture: 'x64' },
          ]),
        },
      ),
  };
}

test('F1 successful worker read recovers a production interruption without finishedAt', async (t) => {
  const f = fixture(t);
  f.store.put('job', {
    id: 'interrupted',
    tenantId: 'customer',
    kind: 'discover',
    status: 'interrupted',
    payload: { recipeId: 'profile', discoveryKey: discoveryKey(f.recipe) },
    createdAt: new Date(epoch - 9 * day).toISOString(),
    startedAt: new Date(epoch - 9 * day).toISOString(),
    error: 'Service stopped during this job. Inspect artifacts/Intune and explicitly retry.',
  });
  const success = f.queued();
  await f.worker.run(success);
  assert.equal(f.get('interrupted').status, 'recovered');
  assert.equal(f.get('interrupted').recoveryReason, 'laterSuccess');
});

test('F2 dismissed decision survives an exhausted unrelated transient episode and identical evidence stays dismissed', async (t) => {
  const f = fixture(t);
  f.fail(f.decision());
  const d1 = f.queued();
  await f.worker.run(d1);
  const first = f.store.get('sourceIssue', 'customer:profile');
  dismissSourceIssue(
    f.store,
    'customer',
    'profile',
    { fingerprint: first.fingerprint },
    'operator',
  );
  const dismissed = f.store.get('sourceIssue', first.id);
  f.advance(day);
  f.fail(
    new SourceFailureError(
      'The underlying connection was closed: An unexpected error occurred on a send.',
      { code: 'ECONNRESET' },
    ),
  );
  const n2 = f.queued();
  for (let i = 0; i < 4; i++) {
    await f.worker.run(f.get(n2.id));
    f.advance(45 * 60000);
  }
  assert.equal(f.get(d1.id).status, 'failed');
  assert.equal(f.get(d1.id).recoveryReason, undefined);
  assert.deepEqual(f.store.get('sourceIssue', first.id), dismissed);
  assert.equal(f.get(n2.id).status, 'failed');
  assert.equal(f.get(n2.id).sourceIssueId, undefined);
  assert.equal(jobNeedsAttention(f.get(n2.id)), true);
  f.advance(day);
  f.fail(f.decision());
  const d3 = f.queued();
  await f.worker.run(d3);
  assert.equal(f.store.get('sourceIssue', first.id).fingerprint, first.fingerprint);
  assert.equal(f.store.get('sourceIssue', first.id).dismissedAt, dismissed.dismissedAt);
  assert.equal(f.get(n2.id).status, 'recovered');
  assert.equal(f.get(n2.id).recoveryReason, 'laterRead');
  f.advance(1000);
  f.fail(null);
  await f.worker.run(f.queued());
  assert.equal(f.get(n2.id).recoveryReason, 'laterRead');
});

test('F3 stale rebuildRevision discovery failure is ordinary attention without retries or source ownership', async (t) => {
  const f = fixture(t),
    job = f.queued({ rebuildRevision: 'stale-reviewed-revision' });
  await f.worker.run(job);
  const failed = f.get(job.id);
  assert.match(failed.error, /Settings changed during discovery/);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.sourceIssueId, undefined);
  assert.equal(failed.sourceFailure, undefined);
  assert.equal(failed.retry, undefined);
  assert.equal(jobNeedsAttention(failed), true);
  assert.equal(f.store.all('sourceIssue').length, 0);
  f.advance(1000);
  await f.worker.run(f.queued());
  assert.equal(f.get(job.id).status, 'failed');
});

test('F3 missing recipe discovery failure remains ordinary job attention', async (t) => {
  const f = fixture(t),
    job = f.queued();
  f.store.remove('recipe', f.recipe.id);
  await f.worker.run(job);
  assert.match(f.get(job.id).error, /Recipe no longer exists/);
  assert.equal(f.get(job.id).sourceIssueId, undefined);
  assert.equal(f.get(job.id).sourceFailure, undefined);
  assert.equal(f.get(job.id).retry, undefined);
  assert.equal(jobNeedsAttention(f.get(job.id)), true);
  assert.equal(f.store.all('sourceIssue').length, 0);
});

test('F3 an unkeyed legacy queued source read still records its actual live-configuration failure', async (t) => {
  const f = fixture(t);
  f.fail(f.decision());
  const job = f.worker.enqueue('discover', 'customer', { recipeId: 'profile' }, 'operator');
  await f.worker.run(job);
  assert.equal(f.get(job.id).status, 'failed');
  assert.equal(f.get(job.id).sourceIssueId, 'customer:profile');
});

test('F3 a workflow guard during a queued source retry restores ordinary attention and remains untouched by heal', async (t) => {
  const f = fixture(t);
  f.fail(new SourceFailureError('Connection reset', { code: 'ECONNRESET' }));
  const job = f.queued();
  await f.worker.run(job);
  f.worker.mspManagement = {
    jobGuard: () => {
      throw new SourceFailureError('Workflow permission refused', {
        code: 'UPSTREAM_HTTP',
        httpStatus: 403,
      });
    },
  };
  await f.worker.run(f.get(job.id));
  const failed = f.get(job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retry, undefined);
  assert.equal(failed.sourceFailure, undefined);
  assert.equal(jobNeedsAttention(failed), true);
  await healSourceFailures(f.store, { state: {} });
  assert.deepEqual(f.get(job.id), failed);
  assert.equal(f.store.all('sourceIssue').length, 0);
});

test('F3 error after verified read has no source failure classification or retry', async (t) => {
  const f = fixture(t);
  f.store.put('subscription', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    enabled: true,
    autoBuild: true,
  });
  f.store.put('tenant', { id: 'customer', directoryId: 'directory' });
  f.worker.automaticTargets = async () => {
    throw new SourceFailureError('Workflow permission refused', {
      code: 'UPSTREAM_HTTP',
      httpStatus: 403,
    });
  };
  const job = f.queued();
  await f.worker.run(job);
  assert.equal(f.get(job.id).status, 'failed');
  assert.ok(f.get(job.id).sourceVerifiedAt);
  assert.equal(f.get(job.id).sourceFailure, undefined);
  assert.equal(f.get(job.id).sourceIssueId, undefined);
  assert.equal(f.get(job.id).retry, undefined);
  assert.equal(jobNeedsAttention(f.get(job.id)), true);
});

test('F8 Check now preserves the catalogue refresh guard and explains its next try', async (t) => {
  const f = fixture(t);
  f.worker.lastSyncAttempt = f.now();
  f.fail(
    new SourceFailureError('No candidates', {
      code: 'NO_COMPATIBLE_VARIANT',
      sourceEvidence: { variants: [] },
    }),
  );
  const job = f.queued();
  await f.worker.run(job);
  const manual = f.queued();
  assert.equal(manual.id, job.id);
  assert.equal(manual.notBefore, new Date(epoch + 3600000).toISOString());
  assert.match(manual.message, /catalogue refresh guard/i);
  assert.equal(manual.waitReason, 'catalogue-refresh');
});

test('F8 bulk Check honestly returns a source hold with structured next try', async (t) => {
  const f = fixture(t);
  const host = 'example.test';
  const issue = recordSourceIssue(
    f.store,
    'customer',
    'profile',
    new SourceFailureError('Rate limited', { code: 'UPSTREAM_HTTP', httpStatus: 429, host }),
    { exhausted: true },
  ).issue;
  f.worker.upstream.hold(host, 3600000);
  const bulk = new BulkApplications(f.store, { worker: f.worker });
  const result = await bulk.apply(
    f.store.get('tenant', 'customer'),
    f.recipe,
    { action: 'check' },
    'operator',
  );
  assert.match(result.message, /paused/i);
  assert.doesNotMatch(result.message, /Checking for a new version/);
  assert.equal(result.notBefore, new Date(epoch + 3600000).toISOString());
  assert.equal(result.waitReason, 'source-hold');
  assert.equal(f.store.get('sourceIssue', issue.id).fingerprint, issue.fingerprint);
});

test('F11 campaign read of a snapshot configuration cannot resolve live-profile failures', async (t) => {
  const f = fixture(t),
    error = f.decision();
  const failed = f.store.put('job', {
    id: 'live-failure',
    tenantId: 'customer',
    kind: 'discover',
    status: 'failed',
    payload: { recipeId: 'profile', discoveryKey: discoveryKey(f.recipe) },
    code: error.code,
    sourceEvidence: error.sourceEvidence,
    finishedAt: new Date(epoch - day).toISOString(),
  });
  const issue = recordSourceIssue(f.store, 'customer', 'profile', error, { job: failed }).issue;
  const snapshot = { ...f.recipe, filters: { installerType: 'exe' } };
  const campaign = f.worker.enqueue(
    'discover',
    'customer',
    {
      recipeId: 'profile',
      recipe: snapshot,
      discoveryKey: discoveryKey(snapshot),
      campaignId: 'campaign',
      retryOf: failed.id,
    },
    'operator',
  );
  await f.worker.run(campaign);
  assert.equal(f.get(campaign.id).status, 'succeeded');
  assert.equal(f.get(failed.id).status, 'failed');
  assert.equal(f.get(failed.id).recoveryReason, undefined);
  assert.equal(f.store.get('sourceIssue', issue.id).fingerprint, issue.fingerprint);
  f.advance(1000);
  await f.worker.run(f.queued());
  assert.equal(f.get(failed.id).recoveryReason, 'laterSuccess');
  assert.equal(f.store.get('sourceIssue', issue.id), null);
});

test('F13 restart requeues count against a budget and the fourth restart exhausts normally', (t) => {
  const f = fixture(t),
    queued = f.queued();
  for (let n = 1; n <= 4; n++) {
    f.store.put('job', {
      ...f.get(queued.id),
      status: 'running',
      startedAt: new Date(f.now()).toISOString(),
    });
    f.worker.recover();
    const job = f.get(queued.id);
    assert.ok(job.retry);
    assert.equal(job.retry.restartRequeues, Math.min(n, 3));
    assert.equal(job.status, n <= 3 ? 'queued' : 'failed');
    if (n <= 3) f.advance(1000);
  }
  const failed = f.get(queued.id);
  assert.equal(failed.retry.state, 'exhausted');
  assert.equal(failed.code, 'SERVICE_RESTARTED');
  assert.equal(failed.sourceIssueId, 'customer:profile');
  assert.equal(f.store.get('sourceIssue', 'customer:profile').class, 'transient');
});

test('F3 later source success leaves an opaque legacy workflow failure without source facts failed', async (t) => {
  const f = fixture(t);
  const legacy = f.store.put('job', {
    id: 'legacy-workflow',
    tenantId: 'customer',
    kind: 'discover',
    status: 'failed',
    error: 'Settings changed during discovery. Review the rebuild again.',
    payload: {
      recipeId: 'profile',
      discoveryKey: discoveryKey(f.recipe),
      rebuildRevision: 'reviewed-revision',
    },
    createdAt: new Date(epoch - day).toISOString(),
    startedAt: new Date(epoch - day).toISOString(),
    finishedAt: new Date(epoch - day).toISOString(),
  });
  await f.worker.run(f.queued());
  assert.deepEqual(f.get(legacy.id), legacy);
  assert.equal(jobNeedsAttention(f.get(legacy.id)), true);
});

test('F11 failed campaign snapshot keeps its workflow outcome and does not alter the live issue or queue a check', async (t) => {
  const f = fixture(t),
    error = f.decision();
  const liveFailure = f.store.put('job', {
    id: 'live-failure',
    tenantId: 'customer',
    kind: 'discover',
    status: 'failed',
    payload: { recipeId: 'profile', discoveryKey: discoveryKey(f.recipe) },
    code: error.code,
    sourceEvidence: error.sourceEvidence,
    finishedAt: new Date(epoch - day).toISOString(),
  });
  const issue = recordSourceIssue(f.store, 'customer', 'profile', error, {
    job: liveFailure,
  }).issue;
  const snapshot = { ...f.recipe, filters: { installerType: 'exe' } };
  f.fail(
    new SourceFailureError('Source setup differs in the campaign snapshot', {
      code: 'SOURCE_CONFIGURATION',
    }),
  );
  const campaign = f.worker.enqueue(
    'discover',
    'customer',
    {
      recipeId: 'profile',
      recipe: snapshot,
      discoveryKey: discoveryKey(snapshot),
      campaignId: 'campaign',
    },
    'operator',
  );
  await f.worker.run(campaign);
  assert.equal(f.get(campaign.id).status, 'failed');
  assert.equal(f.get(campaign.id).sourceIssueId, undefined);
  assert.equal(f.get(liveFailure.id).status, 'failed');
  assert.equal(f.store.get('sourceIssue', issue.id).fingerprint, issue.fingerprint);
  assert.equal(
    f.store.all('job').some((j) => j.status === 'queued'),
    false,
  );
});

test('F11 snapshot success preserves the live release and cannot hide its transient issue on heal', async (t) => {
  const f = fixture(t);
  f.store.put('release', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    discoveryKey: discoveryKey(f.recipe),
    checkedAt: new Date(epoch - 15 * day).toISOString(),
    checkedBy: 'live-success',
    version: '1.0',
  });
  const liveRelease = f.store.get('release', 'customer:profile');
  const error = new SourceFailureError('Connection closed', { code: 'ECONNRESET' });
  const failed = f.store.put('job', {
    id: 'live-failure',
    tenantId: 'customer',
    kind: 'discover',
    status: 'failed',
    payload: { recipeId: 'profile', discoveryKey: discoveryKey(f.recipe) },
    code: error.code,
    sourceFailure: { code: error.code, class: 'transient', retryable: true },
    finishedAt: new Date(epoch - 9 * day).toISOString(),
  });
  const issue = recordSourceIssue(f.store, 'customer', 'profile', error, {
    job: failed,
    exhausted: true,
  }).issue;
  assert.equal(sourceIssueVisible(issue, f.now()), true);
  const snapshot = { ...f.recipe, filters: { installerType: 'exe' } };
  const campaign = f.worker.enqueue(
    'discover',
    'customer',
    {
      recipeId: 'profile',
      recipe: snapshot,
      discoveryKey: discoveryKey(snapshot),
      campaignId: 'campaign',
    },
    'operator',
  );
  await f.worker.run(campaign);
  assert.equal(f.get(campaign.id).status, 'succeeded');
  assert.equal(f.get(campaign.id).result.version, '2.0');
  assert.deepEqual(f.store.get('release', liveRelease.id), liveRelease);
  await healSourceFailures(f.store, { state: {} });
  assert.equal(sourceIssueVisible(f.store.get('sourceIssue', issue.id), f.now()), true);
  assert.equal(f.get(failed.id).status, 'failed');
});
