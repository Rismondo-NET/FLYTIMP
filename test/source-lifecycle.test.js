import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { discoveryKey } from '../server/domain.js';
import { hash } from '../server/reuse.js';
import * as lifecycle from '../server/source-issues.js';
import { tempDir } from './temp.js';

const day = 86400000;
const anchor =
  Date.parse('2026-10-10T12:00:00Z') + Number(process.env.SOURCE_CLOCK_SHIFT_DAYS || 0) * day;
function fixture(t) {
  let time = anchor;
  const store = new Store(join(tempDir('source-lifecycle-'), 'db.sqlite'), { now: () => time });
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
      error: 'Connection closed',
      createdAt: new Date(time).toISOString(),
      finishedAt: new Date(time).toISOString(),
      payload: { recipeId: recipe.id, discoveryKey: discoveryKey(recipe), scheduled: true },
      ...extra,
    });
  return { store, recipe, job, advance: (ms) => (time += ms), now: () => time };
}

test('visibility uses exact 24h / two scheduled checks and 72h / any count boundaries', () => {
  assert.equal(typeof lifecycle.sourceIssueVisible, 'function');
  for (const cls of ['transient', 'rate-limited', 'upstream-content', 'unclassified']) {
    const issue = {
      class: cls,
      firstSeenAt: new Date(anchor).toISOString(),
      occurrences: 99,
      scheduledOccurrences: 2,
    };
    assert.equal(lifecycle.sourceIssueVisible(issue, anchor + day - 1), false);
    assert.equal(lifecycle.sourceIssueVisible(issue, anchor + day), true);
    assert.equal(
      lifecycle.sourceIssueVisible({ ...issue, scheduledOccurrences: 1 }, anchor + 3 * day - 1),
      false,
    );
    assert.equal(
      lifecycle.sourceIssueVisible({ ...issue, scheduledOccurrences: 1 }, anchor + 3 * day),
      true,
    );
    assert.equal(
      lifecycle.sourceIssueVisible(
        { ...issue, lastSuccessAt: new Date(anchor + day).toISOString() },
        anchor + day,
      ),
      false,
    );
  }
  for (const cls of ['decision', 'configuration']) {
    assert.equal(lifecycle.sourceIssueVisible({ class: cls }, anchor), true);
    assert.equal(lifecycle.sourceIssueVisible({ class: cls, dismissedAt: 'yes' }, anchor), false);
  }
});

test('terminal checks count once per job, use store clock, and retain last verified version', (t) => {
  const f = fixture(t);
  f.store.put('release', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    checkedAt: new Date(anchor - day).toISOString(),
    version: '1.0',
  });
  const error = { code: 'ECONNRESET', message: 'Connection closed' };
  assert.equal(lifecycle.recordSourceIssue(f.store, 'customer', 'profile', error), null);
  const first = f.job('first', { retry: { attempts: 4, state: 'exhausted' } });
  for (let i = 0; i < 4; i++)
    lifecycle.recordSourceIssue(f.store, 'customer', 'profile', error, {
      job: first,
      exhausted: true,
    });
  let issue = f.store.get('sourceIssue', 'customer:profile');
  assert.equal(issue.occurrences, 1);
  assert.equal(issue.scheduledOccurrences, 1);
  assert.equal(issue.firstSeenAt, new Date(anchor).toISOString());
  assert.equal(issue.lastSuccessAt, new Date(anchor - day).toISOString());
  assert.equal(issue.lastGoodVersion, '1.0');
  f.advance(day);
  lifecycle.recordSourceIssue(f.store, 'customer', 'profile', error, {
    job: f.job('manual', { payload: { recipeId: 'profile', scheduled: false } }),
    exhausted: true,
  });
  issue = f.store.get('sourceIssue', 'customer:profile');
  assert.equal(issue.occurrences, 2);
  assert.equal(issue.scheduledOccurrences, 1);
  lifecycle.dismissSourceIssue(
    f.store,
    'customer',
    'profile',
    { fingerprint: issue.fingerprint },
    'operator',
  );
  assert.equal(f.store.get('sourceIssue', issue.id).dismissedAt, new Date(f.now()).toISOString());
  lifecycle.resolveSourceIssue(f.store, 'customer', 'profile');
  assert.equal(f.store.get('sourceIssue', issue.id), null);
  assert.equal(
    f.store.events('customer').filter((e) => e.action === 'source.issue.resolved').length,
    1,
  );
});

test('source issues without job timestamps use the injected store clock for every observation', (t) => {
  const f = fixture(t);
  const error = { code: 'RECIPE_INCOMPLETE', message: 'Missing installer hash' };
  const first = lifecycle.recordSourceIssue(f.store, 'customer', 'profile', error).issue;
  assert.equal(first.firstSeenAt, new Date(anchor).toISOString());
  assert.equal(first.lastSeenAt, new Date(anchor).toISOString());
  f.advance(day);
  const next = lifecycle.recordSourceIssue(f.store, 'customer', 'profile', error).issue;
  assert.equal(next.firstSeenAt, first.firstSeenAt);
  assert.equal(next.lastSeenAt, new Date(f.now()).toISOString());
  assert.equal(next.lastCheckedAt, new Date(f.now()).toISOString());
});

test('draw.io shaped evidence changes reopen one condition, preserve cause age and prior evidence', (t) => {
  const f = fixture(t);
  const error = {
    code: 'NO_COMPATIBLE_VARIANT',
    message: 'No machine installer',
    sourceEvidence: lifecycle.discoveryEvidence(f.recipe, '1.0', [{ scope: 'user', type: 'msi' }]),
  };
  const firstJob = f.job('first', { code: error.code, sourceEvidence: error.sourceEvidence });
  const first = lifecycle.recordSourceIssue(f.store, 'customer', 'profile', error, {
    job: firstJob,
  }).issue;
  assert.equal(first.class, 'decision');
  lifecycle.dismissSourceIssue(
    f.store,
    'customer',
    'profile',
    { fingerprint: first.fingerprint },
    'operator',
  );
  f.advance(day);
  const secondJob = f.job('second', { code: error.code });
  const next = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    {
      ...error,
      sourceEvidence: lifecycle.discoveryEvidence(f.recipe, '2.0', [
        { scope: 'user', type: 'msi' },
      ]),
    },
    { job: secondJob },
  ).issue;
  assert.equal(f.store.all('sourceIssue').length, 1);
  assert.notEqual(next.fingerprint, first.fingerprint);
  assert.equal(next.firstSeenAt, first.firstSeenAt);
  assert.equal(next.occurrences, 2);
  assert.equal(next.dismissedAt, undefined);
  assert.equal(f.store.get('job', 'first').status, 'recovered');
  assert.equal(f.store.get('job', 'first').recoveryReason, 'evidenceChanged');
  assert.equal(f.store.get('job', 'first').sourceEvidence.manifestVersion, '1.0');
  assert.deepEqual(f.store.get('job', 'first').sourceEvidence.variants, [
    { scope: 'user', type: 'msi' },
  ]);
  assert.equal(f.store.get('job', 'second').sourceIssueId, next.id);
  const fallback = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    { code: error.code, message: error.message },
    { job: f.job('third', { code: error.code }) },
  ).issue;
  assert.equal(fallback.firstSeenAt, first.firstSeenAt);
  assert.equal(fallback.occurrences, 3);
});

test('fallback fingerprints retain unclassified condition identity across wording and timestamps', (t) => {
  const f = fixture(t);
  const first = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    {
      code: 'RECIPE_INCOMPLETE',
      message:
        'Missing source at 2026-10-10T10:00:00Z requestId=123e4567-e89b-12d3-a456-426614174000',
    },
    { job: f.job('a') },
  ).issue;
  lifecycle.dismissSourceIssue(
    f.store,
    'customer',
    'profile',
    { fingerprint: first.fingerprint },
    'operator',
  );
  const same = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    {
      code: 'RECIPE_INCOMPLETE',
      message:
        'Missing source at 2026-11-10T11:00:00Z requestId=123e4567-e89b-12d3-a456-426614174999',
    },
    { job: f.job('b') },
  ).issue;
  assert.equal(same.fingerprint, first.fingerprint);
  assert.ok(same.dismissedAt);
  const changed = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    { code: 'RECIPE_INCOMPLETE', message: 'Missing installer hash' },
    { job: f.job('c') },
  ).issue;
  assert.equal(changed.fingerprint, same.fingerprint);
  assert.equal(changed.occurrences, 3);
  assert.equal(changed.dismissedAt, same.dismissedAt);
});

test('0.45.2-shape heal recovers Greenshot shaped source-fact failures only before verified later same-config success', async (t) => {
  const f = fixture(t);
  f.job('before');
  f.job('dismissed', { dismissedAt: new Date(anchor).toISOString() });
  f.advance(1000);
  f.store.put('release', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    discoveryKey: discoveryKey(f.recipe),
    checkedAt: new Date(f.now()).toISOString(),
    checkJobId: 'success',
    version: '1.1',
  });
  f.advance(1000);
  f.job('after');
  f.job('legacy', { payload: { recipeId: 'profile' } });
  f.job('obsolete', { payload: { recipeId: 'profile', discoveryKey: 'different' } });
  await lifecycle.healSourceFailures(f.store);
  for (const id of ['before', 'dismissed']) {
    assert.equal(f.store.get('job', id).status, 'recovered');
    assert.equal(f.store.get('job', id).recoveryReason, 'laterSuccess');
    assert.equal(f.store.get('job', id).recoveredBy, 'success');
  }
  assert.equal(f.store.get('job', 'after').status, 'failed');
  assert.equal(f.store.get('job', 'legacy').status, 'failed');
  assert.equal(f.store.get('job', 'obsolete').recoveryReason, 'configurationChanged');
  assert.equal(f.store.get('job', 'after').error, 'Connection closed');
});

test('heal migrates fingerprint ownership and interrupted classification without inflating checks', async (t) => {
  const f = fixture(t);
  f.store.put('sourceIssue', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    code: 'NO_COMPATIBLE_VARIANT',
    evidence: { variants: [{ scope: 'user' }] },
    fingerprint: 'a'.repeat(64),
    firstSeenAt: new Date(anchor - day).toISOString(),
  });
  f.job('old', { code: 'NO_COMPATIBLE_VARIANT', sourceIssueFingerprint: 'a'.repeat(64) });
  const state = {};
  await lifecycle.healSourceFailures(f.store, { state });
  assert.equal(f.store.get('job', 'old').sourceIssueId, 'customer:profile');
  assert.equal(f.store.get('sourceIssue', 'customer:profile').class, 'decision');
  const count = f.store.get('sourceIssue', 'customer:profile').occurrences;
  f.advance(5 * 60000);
  await lifecycle.healSourceFailures(f.store, { state });
  assert.equal(f.store.get('sourceIssue', 'customer:profile').occurrences, count);
  f.job('restart', { status: 'interrupted', code: undefined });
  f.advance(5 * 60000);
  await lifecycle.healSourceFailures(f.store, { state });
  assert.equal(f.store.get('sourceIssue', 'customer:profile').class, 'decision');
  assert.equal(f.store.get('sourceIssue', 'customer:profile').code, 'NO_COMPATIBLE_VARIANT');
  assert.equal(f.store.get('job', 'restart').sourceIssueId, undefined);
});

test('heal cursor visits at most 100 each five minutes and obeys locks and excluded workflow markers', async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 105; i++) f.job(`job-${String(i).padStart(3, '0')}`);
  for (const marker of [
    'guidedId',
    'campaignId',
    'managedCampaign',
    'mspBulkTargetId',
    'bulkId',
    'bulkTargetId',
  ])
    f.job(`excluded-${marker}`, { payload: { recipeId: 'profile', [marker]: true } });
  const state = {};
  await lifecycle.healSourceFailures(f.store, { state, locked: true });
  assert.equal(f.store.all('sourceIssue').length, 0);
  await lifecycle.healSourceFailures(f.store, { state });
  assert.equal(f.store.all('job').filter((j) => j.sourceIssueId).length, 100);
  await lifecycle.healSourceFailures(f.store, { state });
  assert.equal(f.store.all('job').filter((j) => j.sourceIssueId).length, 100);
  f.advance(5 * 60000);
  await lifecycle.healSourceFailures(f.store, { state });
  assert.equal(f.store.all('job').filter((j) => j.sourceIssueId).length, 105);
  assert.equal(f.store.get('sourceIssue', 'customer:profile').occurrences, 105);
});

test('heal re-reads job and issue after await, respecting deletion, dismissal, changes and new lock', async (t) => {
  for (const mutation of [
    'job-delete',
    'job-dismiss',
    'issue-delete',
    'issue-dismiss',
    'issue-change',
    'lock',
  ]) {
    const f = fixture(t);
    const job = f.job('race');
    const issue = lifecycle.recordSourceIssue(
      f.store,
      'customer',
      'profile',
      { code: 'ECONNRESET', message: 'Connection closed' },
      { exhausted: true },
    ).issue;
    let locked = false;
    await lifecycle.healSourceFailures(f.store, {
      locked: () => locked,
      beforeWrite: async () => {
        if (mutation === 'job-delete') f.store.remove('job', job.id);
        if (mutation === 'job-dismiss')
          f.store.put('job', { ...f.store.get('job', job.id), dismissedAt: 'dismissed' });
        if (mutation === 'issue-delete') f.store.remove('sourceIssue', issue.id);
        if (mutation === 'issue-dismiss')
          lifecycle.dismissSourceIssue(
            f.store,
            'customer',
            'profile',
            { fingerprint: issue.fingerprint },
            'operator',
          );
        if (mutation === 'issue-change')
          f.store.put('sourceIssue', { ...issue, fingerprint: 'b'.repeat(64) });
        if (mutation === 'lock') locked = true;
      },
    });
    assert.equal(f.store.get('sourceIssue', issue.id)?.occurrences ?? 1, 1, mutation);
    if (mutation === 'issue-delete') assert.equal(f.store.get('sourceIssue', issue.id), null);
    if (mutation === 'issue-change')
      assert.equal(f.store.get('sourceIssue', issue.id).fingerprint, 'b'.repeat(64));
    assert.equal(f.store.get('job', job.id)?.sourceIssueId, undefined, mutation);
  }
});

test('zero compatible candidates are upstream content while rejected candidates need a decision', (t) => {
  const f = fixture(t);
  for (const [variants, expected] of [
    [[], 'upstream-content'],
    [[{ scope: 'user' }], 'decision'],
  ]) {
    const issue = lifecycle.recordSourceIssue(
      f.store,
      'customer',
      'profile',
      { code: 'NO_COMPATIBLE_VARIANT', message: 'No installer', sourceEvidence: { variants } },
      { exhausted: true },
    ).issue;
    assert.equal(issue.class, expected);
  }
});

test('originally scheduled manual promotion counts as a scheduled check and terminal nonretryable workflows record issues', (t) => {
  const f = fixture(t);
  const job = f.job('promoted', {
    scheduledCheck: true,
    payload: { recipeId: 'profile', scheduled: false },
  });
  const issue = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    { code: 'ECONNRESET', message: 'Connection closed' },
    { job, exhausted: true },
  ).issue;
  assert.equal(issue.scheduledOccurrences, 1);
  const guided = f.job('guided', { payload: { recipeId: 'profile', guidedId: 'workflow' } });
  assert.ok(
    lifecycle.recordSourceIssue(
      f.store,
      'customer',
      'profile',
      { code: 'ECONNRESET', message: 'Connection closed' },
      { job: guided, exhausted: true },
    ),
  );
});

test('heal verified success resolves an older condition but preserves newer failure evidence', async (t) => {
  const f = fixture(t);
  const job = f.job('old');
  const issue = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    { code: 'ECONNRESET', message: 'Connection closed' },
    { job, exhausted: true },
  ).issue;
  f.advance(1000);
  f.store.put('release', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    discoveryKey: discoveryKey(f.recipe),
    checkedAt: new Date(f.now()).toISOString(),
    checkJobId: 'success',
    version: '2.0',
  });
  await lifecycle.healSourceFailures(f.store);
  assert.equal(f.store.get('sourceIssue', issue.id), null);
  assert.equal(f.store.get('job', job.id).status, 'recovered');
  f.advance(1000);
  const nextJob = f.job('new');
  const next = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    { code: 'ECONNRESET', message: 'Connection closed' },
    { job: nextJob, exhausted: true },
  ).issue;
  await lifecycle.healSourceFailures(f.store, { state: {} });
  assert.equal(f.store.get('sourceIssue', next.id).fingerprint, next.fingerprint);
  assert.equal(f.store.get('job', nextJob.id).status, 'failed');
});

test('heal requires later timestamps and explicit configuration proof for legacy jobs', async (t) => {
  const f = fixture(t);
  const evidence = lifecycle.discoveryEvidence(f.recipe, '1.0', [{ scope: 'user' }]);
  f.job('known', { payload: { recipeId: 'profile' }, sourceEvidence: evidence });
  f.job('missing', { payload: { recipeId: 'profile' } });
  f.job('equal');
  f.job('no-finished', { finishedAt: undefined });
  f.store.put('release', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    discoveryKey: discoveryKey(f.recipe),
    checkedAt: new Date(anchor).toISOString(),
    version: '1.0',
  });
  await lifecycle.healSourceFailures(f.store);
  for (const id of ['known', 'missing', 'equal', 'no-finished'])
    assert.equal(f.store.get('job', id).status, 'failed');
  f.advance(1000);
  f.store.put('release', {
    ...f.store.get('release', 'customer:profile'),
    checkedAt: new Date(f.now()).toISOString(),
  });
  await lifecycle.healSourceFailures(f.store, { state: {} });
  assert.equal(f.store.get('job', 'known').status, 'recovered');
  assert.equal(f.store.get('job', 'missing').status, 'failed');
  assert.equal(f.store.get('job', 'no-finished').status, 'recovered');
});

test('same-code typed evidence preserves cause counts even when wording includes a new manifest version', (t) => {
  const f = fixture(t);
  const first = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    {
      code: 'NO_COMPATIBLE_VARIANT',
      message: 'No compatible installer in 1.0',
      sourceEvidence: { variants: [{ type: 'msi' }], manifestVersion: '1.0' },
    },
    { job: f.job('one') },
  ).issue;
  f.advance(day);
  const next = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    {
      code: 'NO_COMPATIBLE_VARIANT',
      message: 'No compatible installer in 2.0',
      sourceEvidence: { variants: [{ type: 'msi' }], manifestVersion: '2.0' },
    },
    { job: f.job('two') },
  ).issue;
  assert.equal(next.firstSeenAt, first.firstSeenAt);
  assert.equal(next.cause, first.cause);
  assert.equal(next.occurrences, 2);
});

test('heal does not replay an older owned cause over the current condition on its next pass', async (t) => {
  const f = fixture(t);
  f.job('a', { code: 'SOURCE_UNCLASSIFIED', error: 'Missing source' });
  f.advance(1000);
  f.job('b', { code: 'SOURCE_UNCLASSIFIED', error: 'Missing hash' });
  const state = {};
  await lifecycle.healSourceFailures(f.store, { state });
  const issue = f.store.get('sourceIssue', 'customer:profile');
  const raised = f.store
    .events('customer')
    .filter((row) => row.action === 'source.issue.raised').length;
  f.advance(5 * 60000);
  await lifecycle.healSourceFailures(f.store, { state });
  assert.equal(f.store.get('sourceIssue', issue.id).fingerprint, issue.fingerprint);
  assert.equal(
    f.store.events('customer').filter((row) => row.action === 'source.issue.raised').length,
    raised,
  );
  assert.equal(f.store.get('job', 'a').status, 'failed');
  assert.equal(f.store.get('job', 'a').recoveryReason, undefined);
  assert.equal(f.store.get('job', 'a').error, 'Missing source');
});

test('heal chooses the newest failure cause when random job ids sort opposite to check time', async (t) => {
  const f = fixture(t);
  f.job('z-old', { code: 'SOURCE_UNCLASSIFIED', error: 'Missing source' });
  f.advance(1000);
  f.job('a-new', { code: 'SOURCE_UNCLASSIFIED', error: 'Missing hash' });
  await lifecycle.healSourceFailures(f.store);
  assert.equal(f.store.get('sourceIssue', 'customer:profile').message, 'Missing hash');
});

test('missing typed evidence retains reviewed fingerprint and retry failure age uses first attempt time', (t) => {
  const f = fixture(t);
  const first = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    {
      code: 'NO_COMPATIBLE_VARIANT',
      message: 'No installer',
      sourceEvidence: { manifestVersion: '2.0', variants: [{ scope: 'user' }] },
    },
    { job: f.job('typed') },
  ).issue;
  lifecycle.dismissSourceIssue(
    f.store,
    'customer',
    'profile',
    { fingerprint: first.fingerprint },
    'operator',
  );
  const fallback = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    { code: 'NO_COMPATIBLE_VARIANT', message: 'No compatible installer' },
    { job: f.job('fallback') },
  ).issue;
  assert.equal(fallback.fingerprint, first.fingerprint);
  assert.deepEqual(fallback.evidence, first.evidence);
  assert.ok(fallback.dismissedAt);
  lifecycle.resolveSourceIssue(f.store, 'customer', 'profile');
  const started = new Date(anchor - 6 * 3600000).toISOString();
  const retry = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    { code: 'ECONNRESET', message: 'Connection closed' },
    {
      job: f.job('retry', {
        finishedAt: undefined,
        startedAt: new Date(anchor).toISOString(),
        retry: { firstFailedAt: started, state: 'exhausted' },
      }),
      exhausted: true,
    },
  ).issue;
  assert.equal(retry.firstSeenAt, started);
  assert.equal(retry.lastSeenAt, new Date(anchor).toISOString());
  assert.equal(
    lifecycle.recordSourceIssue(f.store, 'customer', 'profile', { code: 'UNRECOGNIZED' }).issue
      .class,
    'unclassified',
  );
});

test('heal retains stored HTTP classification and recognizes the checkedBy success job', async (t) => {
  const f = fixture(t);
  f.job('http', {
    code: 'UPSTREAM_HTTP',
    error: 'Rate limited',
    sourceFailure: { code: 'UPSTREAM_HTTP', httpStatus: 429, host: 'example.test' },
  });
  await lifecycle.healSourceFailures(f.store);
  assert.equal(f.store.get('sourceIssue', 'customer:profile').class, 'rate-limited');
  assert.equal(f.store.get('sourceIssue', 'customer:profile').host, 'example.test');
  f.advance(1000);
  f.store.put('release', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    discoveryKey: discoveryKey(f.recipe),
    checkedAt: new Date(f.now()).toISOString(),
    checkedBy: 'verified',
  });
  await lifecycle.healSourceFailures(f.store, { state: {} });
  assert.equal(f.store.get('job', 'http').recoveredBy, 'verified');
});

test('heal cannot replace newer source evidence with an older unowned failure', async (t) => {
  const f = fixture(t);
  f.job('old', {
    code: 'NO_COMPATIBLE_VARIANT',
    error: 'No installer',
    sourceEvidence: lifecycle.discoveryEvidence(f.recipe, '1.0', [{ scope: 'user' }]),
  });
  f.advance(day);
  const current = lifecycle.recordSourceIssue(
    f.store,
    'customer',
    'profile',
    {
      code: 'NO_COMPATIBLE_VARIANT',
      message: 'No installer',
      sourceEvidence: lifecycle.discoveryEvidence(f.recipe, '2.0', [{ scope: 'user' }]),
    },
    { job: f.job('current') },
  ).issue;
  await lifecycle.healSourceFailures(f.store);
  assert.equal(f.store.get('sourceIssue', current.id).evidence.manifestVersion, '2.0');
  assert.equal(f.store.get('job', 'old').sourceEvidence.manifestVersion, '1.0');
});

test('S1 id-only history uses legacy candidates for classification without borrowing configuration proof', async (t) => {
  const f = fixture(t);
  const evidence = lifecycle.discoveryEvidence(f.recipe, '1.0', [{ scope: 'user', type: 'msi' }]);
  const code = 'NO_COMPATIBLE_VARIANT';
  const fingerprint = hash({ code, evidence });
  const issue = f.store.put('sourceIssue', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    code,
    fingerprint,
    evidence,
    message: 'No compatible installer',
    firstSeenAt: new Date(anchor).toISOString(),
    lastCheckedAt: new Date(anchor).toISOString(),
  });
  f.job('older-id-only', {
    code,
    error: 'Older daily failure',
    sourceIssueId: issue.id,
    payload: { recipeId: 'profile', scheduled: true },
  });
  f.advance(1000);
  f.job('later-fingerprint-only', {
    code,
    error: 'No compatible installer',
    sourceIssueFingerprint: fingerprint,
    payload: { recipeId: 'profile', scheduled: true },
  });
  const state = {};
  await lifecycle.healSourceFailures(f.store, { state });
  const migrated = f.store.get('sourceIssue', issue.id);
  assert.equal(migrated.class, 'decision');
  assert.equal(migrated.fingerprint, fingerprint);
  assert.equal(migrated.occurrences, 2);
  assert.equal(lifecycle.sourceIssueVisible(migrated, f.now()), true);
  assert.equal(f.store.get('job', 'older-id-only').sourceEvidence, undefined);
  assert.equal(f.store.get('job', 'older-id-only').sourceIssueFingerprint, fingerprint);
  assert.equal(f.store.get('job', 'later-fingerprint-only').sourceIssueId, issue.id);
  assert.deepEqual(
    f.store.get('job', 'later-fingerprint-only').sourceEvidence,
    f.store.get('sourceIssue', issue.id).evidence,
  );
  f.advance(5 * 60000);
  f.store.put('release', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    discoveryKey: discoveryKey(f.recipe),
    checkedAt: new Date(f.now()).toISOString(),
    checkedBy: 'success',
  });
  await lifecycle.healSourceFailures(f.store, { state });
  assert.equal(f.store.get('job', 'older-id-only').status, 'failed');
  assert.equal(f.store.get('job', 'later-fingerprint-only').status, 'recovered');
  assert.equal(f.store.get('job', 'later-fingerprint-only').recoveredBy, 'success');
});

test('heal leaves a verified source follow-up failure unowned and unchanged', async (t) => {
  const f = fixture(t);
  const job = f.job('follow-up', {
    error: 'Graph target inventory failed',
    sourceVerifiedAt: new Date(anchor - 1000).toISOString(),
  });
  const before = f.store.get('job', job.id);
  f.advance(1000);
  f.store.put('release', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    discoveryKey: discoveryKey(f.recipe),
    checkedAt: new Date(f.now()).toISOString(),
    checkedBy: 'later-source-check',
  });
  const summary = await lifecycle.healSourceFailures(f.store);
  assert.deepEqual(f.store.get('job', job.id), before);
  // Keyed failures share the bounded cursor so obsolete configurations can be superseded.
  assert.equal(summary.scanned, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(f.store.all('sourceIssue').length, 0);
});

test('continuing checks are derived from an enabled subscription or current discovery work', (t) => {
  const f = fixture(t);
  assert.equal(typeof lifecycle.sourceChecksContinue, 'function');
  assert.equal(lifecycle.sourceChecksContinue(f.store, 'customer', 'profile'), false);
  f.job('terminal', { retry: { state: 'exhausted' } });
  assert.equal(lifecycle.sourceChecksContinue(f.store, 'customer', 'profile'), false);
  const subscription = f.store.put('subscription', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    enabled: false,
  });
  assert.equal(lifecycle.sourceChecksContinue(f.store, 'customer', 'profile'), false);
  f.store.put('subscription', { ...subscription, enabled: true, paused: true });
  assert.equal(lifecycle.sourceChecksContinue(f.store, 'customer', 'profile'), true);
  assert.equal(lifecycle.sourceChecksContinue(f.store, 'other', 'profile'), false);
  assert.equal(lifecycle.sourceChecksContinue(f.store, 'customer', 'other'), false);
  f.store.put('subscription', { ...subscription, enabled: false });
  f.job('queued', { status: 'queued', payload: { recipeId: 'profile', scheduled: false } });
  assert.equal(lifecycle.sourceChecksContinue(f.store, 'customer', 'profile'), true);
  f.store.put('job', { ...f.store.get('job', 'queued'), status: 'running' });
  assert.equal(lifecycle.sourceChecksContinue(f.store, 'customer', 'profile'), true);
  f.store.put('job', { ...f.store.get('job', 'queued'), status: 'failed' });
  assert.equal(lifecycle.sourceChecksContinue(f.store, 'customer', 'profile'), false);
});

test('source issue GET derives continuing-check wording without persisting the DTO field', (t) => {
  const f = fixture(t);
  const issue = lifecycle.recordSourceIssue(f.store, 'customer', 'profile', {
    code: 'RECIPE_INCOMPLETE',
    message: 'Missing source',
  }).issue;
  let getIssue, response;
  lifecycle.registerSourceIssues(
    {
      get: (_path, handler) => {
        getIssue = handler;
      },
      post: () => {},
    },
    { store: f.store },
  );
  const request = { tenant: { id: 'customer' }, params: { id: 'profile' } };
  const res = {
    json: (body) => {
      response = body;
    },
  };
  getIssue(request, res);
  assert.equal(response.checksContinue, false);
  f.store.put('subscription', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    enabled: true,
  });
  getIssue(request, res);
  assert.equal(response.checksContinue, true);
  assert.equal(f.store.get('sourceIssue', issue.id).checksContinue, undefined);
  getIssue({ tenant: { id: 'other' }, params: { id: 'profile' } }, res);
  assert.equal(response, null);
});

test('legacy heal ownership preserves newest condition host, wording and rejected variant reasons', async (t) => {
  const f = fixture(t);
  const evidence = lifecycle.discoveryEvidence(f.recipe, '2.0', [{ scope: 'user', type: 'msi' }]);
  const details = {
    rejectedVariants: [{ scope: 'user', type: 'msi', reasons: ['Machine installation required'] }],
  };
  const issue = lifecycle.recordSourceIssue(f.store, 'customer', 'profile', {
    code: 'NO_COMPATIBLE_VARIANT',
    message: 'Installer choice needs review',
    sourceEvidence: evidence,
    details,
    host: 'source.example.test',
  }).issue;
  f.job('legacy-no-facts', {
    code: issue.code,
    error: undefined,
    sourceIssueId: issue.id,
    payload: { recipeId: 'profile', scheduled: true },
  });
  await lifecycle.healSourceFailures(f.store);
  const migrated = f.store.get('sourceIssue', issue.id);
  assert.equal(migrated.host, 'source.example.test');
  assert.equal(migrated.message, 'Installer choice needs review');
  assert.deepEqual(migrated.details, details);
  assert.equal(migrated.evidence.manifestVersion, '2.0');
  assert.equal(migrated.fingerprint, issue.fingerprint);
  assert.equal(f.store.get('job', 'legacy-no-facts').sourceIssueId, issue.id);
  assert.equal(f.store.get('job', 'legacy-no-facts').sourceIssueFingerprint, issue.fingerprint);
});
