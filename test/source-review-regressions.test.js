import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { discoveryKey } from '../server/domain.js';
import { jobNeedsAttention } from '../server/attention.js';
import { hash } from '../server/reuse.js';
import {
  discoveryEvidence,
  healSourceFailures,
  recordSourceIssue,
  sourceIssueVisible,
} from '../server/source-issues.js';
import { tempDir } from './temp.js';

const day = 86400000;
const anchor =
  Date.parse('2026-10-10T12:00:00Z') + Number(process.env.SOURCE_CLOCK_SHIFT_DAYS || 0) * day;
const at = (days) => new Date(anchor + days * day).toISOString();
function fixture(t) {
  let time = anchor;
  const store = new Store(join(tempDir('source-review-'), 'db.sqlite'), { now: () => time });
  t.after(() => store.close());
  const recipe = store.put('recipe', {
    id: 'profile',
    tenantId: 'customer',
    source: 'winget',
    wingetId: 'Fixture.Source',
    architecture: 'x64',
  });
  const job = (id, extra = {}) =>
    store.put('job', {
      id,
      tenantId: 'customer',
      kind: 'discover',
      status: 'failed',
      code: 'ECONNRESET',
      error: 'The underlying connection was closed: An unexpected error occurred on a send.',
      createdAt: at(-9),
      startedAt: at(-9),
      finishedAt: at(-9),
      payload: { recipeId: 'profile', discoveryKey: discoveryKey(recipe), scheduled: true },
      ...extra,
    });
  const decision = () => ({
    code: 'NO_COMPATIBLE_VARIANT',
    message:
      'No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path.',
    sourceEvidence: discoveryEvidence(recipe, '2.0', [
      { type: 'msi', scope: 'user', architecture: 'x64' },
      { type: 'exe', scope: 'machine', architecture: 'x64' },
    ]),
  });
  const success = (days = -4) => {
    job('success', {
      status: 'succeeded',
      code: undefined,
      error: undefined,
      startedAt: new Date(Date.parse(at(days)) - 1000).toISOString(),
      finishedAt: new Date(Date.parse(at(days)) + 21).toISOString(),
      result: { version: '2.0', type: 'msi' },
    });
    return store.put('release', {
      id: 'customer:profile',
      tenantId: 'customer',
      recipeId: 'profile',
      discoveryKey: discoveryKey(recipe),
      checkedAt: at(days),
      version: '2.0',
    });
  };
  const heal = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      await healSourceFailures(store, { state: {} });
      time += 5 * 60000;
    }
  };
  return { store, recipe, job, decision, success, heal };
}

test('F1 historical interrupted production row without finishedAt recovers after verified success and converges without churn', async (t) => {
  const f = fixture(t);
  f.job('interrupted', {
    status: 'interrupted',
    code: undefined,
    finishedAt: undefined,
    error: 'Service stopped during this job. Inspect artifacts/Intune and explicitly retry.',
  });
  f.success();
  await f.heal();
  assert.equal(f.store.get('job', 'interrupted').status, 'recovered');
  assert.equal(f.store.get('job', 'interrupted').recoveryReason, 'laterSuccess');
  assert.equal(f.store.get('job', 'interrupted').recoveredBy, 'success');
  assert.equal(f.store.all('sourceIssue').length, 0);
  const events = f.store.events('customer');
  await f.heal(8);
  assert.deepEqual(f.store.events('customer'), events);
  assert.equal(f.store.all('sourceIssue').length, 0);
});

test('F1 historical interrupted row never replaces the visible legacy draw.io decision or recovers its job', async (t) => {
  const f = fixture(t),
    error = f.decision(),
    fingerprint = hash(error.sourceEvidence);
  f.store.put('sourceIssue', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    code: error.code,
    fingerprint,
    evidence: error.sourceEvidence,
    message: error.message,
    firstSeenAt: at(-1),
    lastCheckedAt: at(-1),
  });
  f.job('f1', {
    code: error.code,
    error: error.message,
    createdAt: at(-1),
    startedAt: at(-1),
    finishedAt: at(-1),
    sourceIssueFingerprint: fingerprint,
  });
  f.job('interrupted', { status: 'interrupted', code: undefined, finishedAt: undefined });
  await f.heal(5);
  const issue = f.store.get('sourceIssue', 'customer:profile');
  assert.equal(issue.code, 'NO_COMPATIBLE_VARIANT');
  assert.equal(issue.class, 'decision');
  assert.equal(issue.fingerprint, fingerprint);
  assert.equal(f.store.get('job', 'f1').status, 'failed');
  assert.equal(f.store.get('job', 'interrupted').status, 'interrupted');
  assert.equal(jobNeedsAttention(f.store.get('job', 'interrupted')), true);
});

test('0.45.2-shape F1 issue timestamps for source-fact interruptions use startedAt then createdAt, never heal clock', async (t) => {
  for (const startedAt of [at(-9), undefined]) {
    const f = fixture(t);
    f.job('interrupted', {
      status: 'interrupted',
      code: 'SERVICE_RESTARTED',
      finishedAt: undefined,
      startedAt,
    });
    await f.heal();
    const issue = f.store.get('sourceIssue', 'customer:profile');
    assert.equal(issue.firstSeenAt, at(-9));
    assert.equal(issue.lastSeenAt, at(-9));
  }
});

test('F2 heal preserves an older connection-closed failure owned by the standing decision issue', async (t) => {
  const f = fixture(t),
    error = f.decision();
  f.success(-15);
  f.job('closed', { sourceIssueId: 'customer:profile', sourceIssueFingerprint: 'a'.repeat(64) });
  const decisionJob = f.job('decision', {
    code: error.code,
    error: error.message,
    sourceEvidence: error.sourceEvidence,
    createdAt: at(-1),
    startedAt: at(-1),
    finishedAt: at(-1),
  });
  const issue = recordSourceIssue(f.store, 'customer', 'profile', error, {
    job: decisionJob,
  }).issue;
  await f.heal(4);
  const closed = f.store.get('job', 'closed');
  assert.equal(closed.status, 'failed');
  assert.equal(closed.recoveryReason, undefined);
  assert.equal(closed.sourceIssueFingerprint, 'a'.repeat(64));
  assert.equal(f.store.get('sourceIssue', issue.id).fingerprint, issue.fingerprint);
});

test('F3 heal leaves legacy discovery rows without source codes or facts exactly unchanged', async (t) => {
  const f = fixture(t);
  f.job('workflow', {
    code: undefined,
    error: 'Settings changed during discovery. Review the rebuild again.',
    payload: {
      recipeId: 'profile',
      discoveryKey: discoveryKey(f.recipe),
      rebuildRevision: 'reviewed-revision',
    },
  });
  const legacy = f.store.get('job', 'workflow');
  f.success();
  const revision = f.store.revision;
  await f.heal(4);
  assert.deepEqual(f.store.get('job', 'workflow'), legacy);
  assert.equal(f.store.revision, revision);
  assert.equal(f.store.all('sourceIssue').length, 0);
  assert.equal(jobNeedsAttention(legacy), true);
});

test('F5 converged heal writes nothing and checkIds retain newest 50 without recounting history', async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 65; i++)
    f.job(`check-${String(i).padStart(3, '0')}`, {
      createdAt: at(-9 + i / 100),
      startedAt: at(-9 + i / 100),
      finishedAt: at(-9 + i / 100),
    });
  await f.heal();
  const issue = f.store.get('sourceIssue', 'customer:profile');
  assert.equal(issue.checkIds.length, 50);
  assert.deepEqual(
    issue.checkIds,
    Array.from({ length: 50 }, (_, i) => `check-${String(i + 15).padStart(3, '0')}`),
  );
  assert.equal(issue.occurrences, 65);
  assert.ok(issue.scheduledCheckIds.length <= 50);
  const jobs = f.store.all('job'),
    revision = f.store.revision;
  await f.heal(7);
  assert.deepEqual(f.store.get('sourceIssue', issue.id), issue);
  assert.deepEqual(f.store.all('job'), jobs);
  assert.equal(f.store.revision, revision);
});

test('F2 heal never replays an older unowned decision of a different code over a newer decision', async (t) => {
  const f = fixture(t),
    error = f.decision();
  const currentJob = f.job('current', {
    code: error.code,
    sourceEvidence: error.sourceEvidence,
    error: error.message,
    createdAt: at(-1),
    startedAt: at(-1),
    finishedAt: at(-1),
  });
  const issue = recordSourceIssue(f.store, 'customer', 'profile', error, { job: currentJob }).issue;
  const legacy = f.job('older-other-decision', {
    code: 'INSTALL_CONTEXT_CONTRADICTION',
    error: 'Installer scope contradicts the configured installation context.',
  });
  await f.heal(4);
  assert.equal(f.store.get('sourceIssue', issue.id).fingerprint, issue.fingerprint);
  assert.equal(f.store.get('job', legacy.id).status, 'failed');
  assert.equal(f.store.get('job', legacy.id).sourceIssueId, undefined);
  assert.equal(f.store.get('job', currentJob.id).status, 'failed');
});

for (const path of ['heal', 'record'])
  test(`F11 ${path} ignores a persisted campaign release for a different configuration`, async (t) => {
    const f = fixture(t),
      job = f.job('current-failure');
    f.success(-15);
    const issue = recordSourceIssue(
      f.store,
      'customer',
      'profile',
      { code: job.code, message: job.error },
      { job, exhausted: true },
    ).issue;
    assert.equal(sourceIssueVisible(issue, anchor), true);
    const originalRelease = f.store.get('release', issue.id);
    f.store.put('release', {
      ...originalRelease,
      discoveryKey: discoveryKey({ ...f.recipe, architecture: 'arm64' }),
      checkedAt: at(0),
      checkedBy: 'old-campaign-snapshot',
      version: '3.0',
    });
    if (path === 'heal') await f.heal();
    else {
      const next = f.job('next-failure', {
        createdAt: at(0),
        startedAt: at(0),
        finishedAt: at(0),
      });
      recordSourceIssue(
        f.store,
        'customer',
        'profile',
        { code: next.code, message: next.error },
        { job: next, exhausted: true },
      );
    }
    const current = f.store.get('sourceIssue', issue.id);
    assert.equal(current.lastSuccessAt, originalRelease.checkedAt);
    assert.equal(current.lastGoodVersion, originalRelease.version);
    assert.equal(sourceIssueVisible(current, anchor), true);
    assert.equal(f.store.get('job', job.id).status, 'failed');
  });
