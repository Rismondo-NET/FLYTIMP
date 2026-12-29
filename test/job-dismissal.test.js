import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { consoleBadgeSource } from './browser-source.js';
import { Store } from '../server/store.js';
import { dismissJobs, restoreJob } from '../server/job-dismissal.js';
import { profileRemovalPreview } from '../server/management-removal.js';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { tempDir } from './temp.js';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-08T12:00:00Z') });
  const dir = tempDir('job-dismiss-'),
    store = new Store(join(dir, 'data.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}
const seed = (s, id, extra = {}) =>
  s.put('job', {
    id,
    tenantId: 'a',
    status: 'failed',
    kind: 'build',
    payload: { recipeId: 'profile' },
    error: 'Original failure',
    createdAt: new Date().toISOString(),
    ...extra,
  });
const input = (...jobs) => ({
  jobs: jobs.map((j) => ({ id: j.id, expectedUpdatedAt: j.updatedAt })),
});

test('finished dismissal preserves every terminal outcome, audit and restoration', (t) => {
  const s = fixture(t);
  const rows = ['succeeded', 'failed', 'interrupted', 'recovered', 'cancelled'].map((status) =>
    seed(s, status, {
      status,
      ...(['failed', 'interrupted'].includes(status) ? { sourceIssueId: 'a:profile' } : {}),
    }),
  );
  const result = dismissJobs(s, 'a', { ...input(...rows), finished: true }, 'operator');
  assert.equal(result.dismissed, 5);
  assert.deepEqual(s.events('a').find((e) => e.action === 'jobs.dismissed').detail.jobIds, [
    'succeeded',
    'failed',
    'interrupted',
    'recovered',
    'cancelled',
  ]);
  for (const old of rows) {
    const saved = s.get('job', old.id, 'a');
    assert.equal(saved.status, old.status);
    assert.equal(saved.error, old.error);
    assert.deepEqual(saved.payload, old.payload);
    assert.ok(saved.dismissedAt);
    assert.equal(
      restoreJob(s, 'a', old.id, { expectedUpdatedAt: saved.updatedAt }, 'operator').restored,
      true,
    );
    assert.equal(s.get('job', old.id, 'a').dismissedAt, undefined);
  }
});

test('finished dismissal rechecks attention when a later success disappears', (t) => {
  const store = fixture(t),
    failed = seed(store, 'failed', {
      finishedAt: '2026-10-08T11:00:00Z',
      payload: { recipeId: 'profile', release: { version: '1' } },
    }),
    interrupted = seed(store, 'interrupted', { status: 'interrupted' }),
    success = seed(store, 'success', {
      status: 'succeeded',
      finishedAt: '2026-10-08T11:30:00Z',
      payload: failed.payload,
    }),
    done = seed(store, 'done', { status: 'cancelled' });
  assert.equal(
    dismissJobs(store, 'a', { ...input(failed), attentionOnly: true }, 'operator').unchangedJobs[0]
      .needsAttention,
    false,
  );
  store.remove('job', success.id);
  const result = dismissJobs(
    store,
    'a',
    { ...input(failed, interrupted, done), finished: true },
    'operator',
  );
  assert.deepEqual(
    result.jobs.map((job) => job.id),
    [done.id],
  );
  assert.deepEqual(
    result.unchangedJobs.map((job) => [job.id, job.needsAttention]),
    [
      [failed.id, true],
      [interrupted.id, true],
    ],
  );
  assert.deepEqual(store.get('job', failed.id, 'a'), failed);
  assert.equal(
    dismissJobs(store, 'a', { ...input(failed, interrupted), attentionOnly: true }, 'operator')
      .dismissed,
    2,
  );
});

test('finished dismissal returns a fresh attention state even when the job revision changed', (t) => {
  const store = fixture(t),
    listed = seed(store, 'failed', { sourceIssueId: 'a:profile' });
  t.mock.timers.setTime(Date.parse('2026-10-08T12:00:01Z'));
  const { sourceIssueId, ...unresolved } = listed;
  const actionable = store.put('job', unresolved);
  const result = dismissJobs(store, 'a', { ...input(listed), finished: true }, 'operator');
  assert.equal(result.dismissed, 0);
  assert.equal(result.unchangedJobs[0].needsAttention, true);
  assert.equal(result.unchangedJobs[0].updatedAt, actionable.updatedAt);
  assert.deepEqual(store.get('job', actionable.id, 'a'), actionable);
});

test('finished dismissal rejects active work, stale rows and cross-customer IDs atomically', (t) => {
  const s = fixture(t),
    done = seed(s, 'done', { status: 'succeeded' });
  for (const status of ['queued', 'running', 'waiting']) {
    const active = seed(s, status, { status });
    assert.throws(
      () => dismissJobs(s, 'a', { ...input(done, active), finished: true }, 'operator'),
      /must finish first/,
    );
    assert.equal(s.get('job', active.id).dismissedAt, undefined);
  }
  const other = seed(s, 'other-finished', { tenantId: 'b', status: 'succeeded' });
  assert.throws(
    () => dismissJobs(s, 'a', { ...input(done, other), finished: true }, 'operator'),
    /not found/,
  );
  assert.throws(
    () =>
      dismissJobs(
        s,
        'a',
        { jobs: [{ id: done.id, expectedUpdatedAt: 'stale' }], finished: true },
        'operator',
      ),
    /changed/,
  );
  assert.throws(() => dismissJobs(s, 'a', input(done), 'operator'), /Only failed or interrupted/);
  assert.equal(s.get('job', done.id).dismissedAt, undefined);
});

test('visibility responses supply the saved actor and server attention/source ownership on every path', (t) => {
  const store = fixture(t);
  store.put('sourceIssue', {
    id: 'a:profile',
    tenantId: 'a',
    recipeId: 'profile',
    fingerprint: 'owned',
  });
  for (const [id, extra, needsAttention, sourceIssueExists] of [
    ['failed', {}, true, false],
    ['owned', { kind: 'discover', sourceIssueId: 'a:profile' }, false, true],
    ['orphan', { kind: 'discover', sourceIssueFingerprint: 'missing' }, false, false],
    ['sweep', { kind: 'retire', payload: { recipeId: 'profile', sweep: true } }, false, false],
    ['stale-retry', { retry: { state: 'waiting' } }, true, false],
  ]) {
    const row = seed(store, id, extra),
      dismissed = dismissJobs(store, 'a', input(row), 'audit-operator');
    assert.equal(dismissed.jobs[0].dismissedBy, 'audit-operator');
    assert.equal(dismissed.jobs[0].needsAttention, false);
    assert.equal(dismissed.jobs[0].sourceIssueExists, sourceIssueExists);
    const repeated = dismissJobs(store, 'a', input(row), 'different-operator');
    assert.equal(repeated.alreadyDismissedJobs[0].dismissedBy, 'audit-operator');
    assert.equal(repeated.alreadyDismissedJobs[0].needsAttention, false);
    assert.equal(repeated.alreadyDismissedJobs[0].sourceIssueExists, sourceIssueExists);
    for (let i = 0; i < 2; i++) {
      const restored = restoreJob(
        store,
        'a',
        id,
        { expectedUpdatedAt: row.updatedAt },
        'audit-operator',
      );
      assert.equal(restored.restored, i === 0);
      assert.equal(restored.job.needsAttention, needsAttention);
      assert.equal(restored.job.sourceIssueExists, sourceIssueExists);
    }
  }
});

test('bulk dismissal preserves original failures and recovery identities and is repeatable', (t) => {
  const s = fixture(t),
    a = seed(s, 'a'),
    b = seed(s, 'b', {
      status: 'interrupted',
      kind: 'publish',
      uploadAttempted: true,
      payload: { recipeId: 'profile', publicationKey: 'publication' },
    });
  const first = dismissJobs(s, 'a', input(a, b), 'operator');
  assert.equal(first.dismissed, 1);
  assert.equal(first.jobs[0].id, a.id);
  assert.equal(first.jobs[0].dismissedBy, 'operator');
  assert.equal(first.jobs[0].needsAttention, false);
  assert.equal(first.unchangedJobs[0].id, b.id);
  assert.equal(first.unchangedJobs[0].needsAttention, true);
  for (const old of [a, b]) {
    const current = s.get('job', old.id);
    for (const field of ['status', 'kind', 'error', 'payload', 'uploadAttempted'])
      assert.deepEqual(current[field], old[field]);
  }
  assert.equal(s.get('job', b.id).dismissedAt, undefined);
  const repeated = dismissJobs(s, 'a', input(a, b), 'operator');
  assert.equal(repeated.dismissed, 0);
  assert.equal(repeated.alreadyDismissed, 1);
  assert.equal(repeated.unchangedJobs[0].needsAttention, true);
  assert.equal(s.events('a').filter((e) => e.action === 'jobs.dismissed').length, 1);
});

test('clear selection is atomic and rejects active work, stale rows, duplicate IDs and another customer', (t) => {
  const s = fixture(t),
    a = seed(s, 'a'),
    active = seed(s, 'active', { status: 'running' }),
    other = seed(s, 'other', { tenantId: 'b' });
  for (const request of [
    input(a, active),
    input(a, other),
    input(a, a),
    { jobs: [{ id: a.id, expectedUpdatedAt: 'stale' }] },
  ])
    assert.throws(() => dismissJobs(s, 'a', request, 'operator'));
  assert.equal(s.get('job', a.id).dismissedAt, undefined);
  assert.equal(s.get('job', active.id).dismissedAt, undefined);
  assert.equal(s.get('job', other.id).dismissedAt, undefined);
});

test('visibility responses contain only changed rows and their saved revisions support the next action', (t) => {
  const store = fixture(t),
    a = seed(store, 'a'),
    b = seed(store, 'b');
  t.mock.timers.setTime(Date.parse('2026-10-08T12:00:01Z'));
  dismissJobs(store, 'a', input(a), 'operator');
  t.mock.timers.setTime(Date.parse('2026-10-08T12:00:02Z'));
  const result = dismissJobs(store, 'a', input(a, b), 'operator');
  assert.deepEqual(result, {
    dismissed: 1,
    alreadyDismissed: 1,
    jobs: [
      {
        id: 'b',
        updatedAt: '2026-10-08T12:00:02.000Z',
        dismissedAt: '2026-10-08T12:00:02.000Z',
        dismissedBy: 'operator',
        needsAttention: false,
        sourceIssueExists: false,
      },
    ],
    alreadyDismissedJobs: [
      {
        id: 'a',
        updatedAt: '2026-10-08T12:00:01.000Z',
        dismissedAt: '2026-10-08T12:00:01.000Z',
        dismissedBy: 'operator',
        needsAttention: false,
        sourceIssueExists: false,
      },
    ],
  });
  assert.equal(store.get('job', 'b').updatedAt, result.jobs[0].updatedAt);
  t.mock.timers.setTime(Date.parse('2026-10-08T12:00:03Z'));
  const restored = restoreJob(
    store,
    'a',
    'b',
    { expectedUpdatedAt: result.jobs[0].updatedAt },
    'operator',
  );
  assert.deepEqual(restored, {
    restored: true,
    job: {
      id: 'b',
      updatedAt: '2026-10-08T12:00:03.000Z',
      needsAttention: true,
      sourceIssueExists: false,
    },
  });
  assert.equal(store.get('job', 'b').updatedAt, restored.job.updatedAt);
  t.mock.timers.setTime(Date.parse('2026-10-08T12:00:04Z'));
  assert.equal(
    dismissJobs(
      store,
      'a',
      { jobs: [{ id: 'b', expectedUpdatedAt: restored.job.updatedAt }] },
      'operator',
    ).dismissed,
    1,
  );
});
test('an uncertain upload cannot be dismissed and continues to protect recovery', (t) => {
  const s = fixture(t);
  s.put('recipe', {
    id: 'profile',
    tenantId: 'a',
    name: 'Example',
    source: 'evergreen',
    evergreenName: 'Example',
    architecture: 'x64',
  });
  const upload = seed(s, 'upload', { kind: 'publish', uploadAttempted: true });
  assert.equal(dismissJobs(s, 'a', input(upload), 'operator').dismissed, 0);
  assert.match(
    profileRemovalPreview(s, { id: 'a' }, 'profile').reasons.join(' '),
    /unresolved Intune upload/,
  );
  assert.equal(
    s
      .all('job', 'a')
      .filter((j) => j.kind === 'publish' && j.status === 'failed' && j.uploadAttempted !== false)
      .length,
    1,
  );
});
test('restore checks customer/revision, clears only dismissal and leaves new failures visible', (t) => {
  const s = fixture(t),
    old = seed(s, 'old');
  dismissJobs(s, 'a', input(old), 'operator');
  const dismissed = s.get('job', 'old');
  assert.throws(
    () => restoreJob(s, 'b', 'old', { expectedUpdatedAt: dismissed.updatedAt }, 'operator'),
    /not found/,
  );
  assert.throws(
    () => restoreJob(s, 'a', 'old', { expectedUpdatedAt: 'stale' }, 'operator'),
    /changed/,
  );
  const next = seed(s, 'retry');
  assert.equal(next.dismissedAt, undefined);
  assert.deepEqual(
    restoreJob(s, 'a', 'old', { expectedUpdatedAt: dismissed.updatedAt }, 'operator'),
    {
      restored: true,
      job: {
        id: 'old',
        updatedAt: '2026-10-08T12:00:00.000Z',
        needsAttention: true,
        sourceIssueExists: false,
      },
    },
  );
  assert.deepEqual(
    restoreJob(s, 'a', 'old', { expectedUpdatedAt: s.get('job', 'old').updatedAt }, 'operator'),
    {
      restored: false,
      job: {
        id: 'old',
        updatedAt: '2026-10-08T12:00:00.000Z',
        needsAttention: true,
        sourceIssueExists: false,
      },
    },
  );
  assert.equal(s.get('job', 'old').dismissedAt, undefined);
  assert.equal(s.get('job', 'old').error, old.error);
});

test('idempotent restore returns the current outcome when a dismissed job healed after details loaded', (t) => {
  const store = fixture(t),
    original = seed(store, 'healed');
  t.mock.timers.setTime(Date.parse('2026-10-08T12:00:01Z'));
  dismissJobs(store, 'a', input(original), 'operator');
  const dismissed = store.get('job', original.id);
  t.mock.timers.setTime(Date.parse('2026-10-08T12:00:02Z'));
  const { dismissedAt, dismissedBy, ...rest } = dismissed;
  const healed = store.put('job', { ...rest, status: 'succeeded', result: { inherited: true } });
  const result = restoreJob(
    store,
    'a',
    original.id,
    { expectedUpdatedAt: dismissed.updatedAt },
    'operator',
  );
  assert.deepEqual(result, {
    restored: false,
    job: {
      id: healed.id,
      updatedAt: healed.updatedAt,
      needsAttention: false,
      sourceIssueExists: false,
    },
    currentJob: healed,
  });
  assert.deepEqual(store.get('job', original.id), healed);
});
test('dismissed history is explicit and excluded from normal history, attention and jobs dock', () => {
  const jobs = [
    {
      id: 'old',
      status: 'failed',
      kind: 'build',
      dismissedAt: 'now',
      payload: { recipeId: 'r' },
      createdAt: '1',
    },
    {
      id: 'new',
      status: 'failed',
      needsAttention: true,
      kind: 'build',
      payload: { recipeId: 'r' },
      createdAt: '2',
    },
  ];
  const c = {
    recipeName: () => '',
    state: { job: jobs },
    setInterval() {},
    window: { addEventListener() {} },
    localStorage: {},
    document: {},
  };
  runInNewContext(
    readFileSync(new URL('../public/installation-context-ui.js', import.meta.url), 'utf8') +
      '\n' +
      consoleBadgeSource +
      '\n' +
      readFileSync(new URL('../public/job-ui.js', import.meta.url), 'utf8') +
      '\n' +
      readFileSync(new URL('../public/management-ui.js', import.meta.url), 'utf8'),
    c,
  );
  for (const status of ['all', 'attention'])
    assert.deepEqual(
      Array.from(c.jobsMatching(jobs, { query: '', status }), (j) => j.id),
      ['new'],
    );
  assert.deepEqual(
    Array.from(c.jobsMatching(jobs, { query: '', status: 'dismissed' }), (j) => j.id),
    ['old'],
  );
  assert.deepEqual(
    Array.from(c.activitySelection(jobs), (j) => j.id),
    ['new'],
  );
});
test('API enforces CSRF and roles and dashboard counts exclude cleared jobs without losing history', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-08T12:00:00Z') });
  const dir = tempDir('job-dismiss-api-'),
    c = createApplication({ dataDir: dir, password: 'Fixture password 2026' }),
    s = c.store;
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body, token = csrf) => {
    const r = await fetch('http://127.0.0.1:' + server.address().port + '/api' + path, {
      method,
      headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  const login = async (username) => {
    const r = await api('/login', 'POST', { username, password: 'Fixture password 2026' });
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  s.put('user', {
    id: 'viewer',
    role: 'viewer',
    tenantIds: ['local'],
    passwordHash: passwordHash('Fixture password 2026'),
  });
  s.put('user', {
    id: 'operator',
    role: 'operator',
    tenantIds: ['local'],
    passwordHash: passwordHash('Fixture password 2026'),
  });
  const job = seed(s, 'failed', { tenantId: 'local' }),
    other = seed(s, 'other', { tenantId: 'other' }),
    path = '/tenants/local/jobs/dismiss';
  await login('viewer');
  assert.equal((await api(path, 'POST', input(job))).status, 403);
  await login('operator');
  assert.equal((await api(path, 'POST', input(job), 'invalid')).status, 403);
  assert.equal((await api(path, 'POST', input(other))).status, 404);
  assert.equal((await api('/msp')).data.counts.failed, 1);
  const dismissed = await api(path, 'POST', input(job));
  assert.equal(dismissed.status, 200);
  assert.deepEqual(dismissed.data, {
    dismissed: 1,
    alreadyDismissed: 0,
    jobs: [
      {
        id: job.id,
        updatedAt: '2026-10-08T12:00:00.000Z',
        dismissedAt: '2026-10-08T12:00:00.000Z',
        dismissedBy: 'operator',
        needsAttention: false,
        sourceIssueExists: false,
      },
    ],
  });
  assert.equal((await api('/msp')).data.counts.failed, 0);
  const state = (await api('/tenants/local/state')).data;
  assert.equal(state.job[0].status, 'failed');
  assert.ok(state.job[0].dismissedAt);
  const restored = await api('/tenants/local/jobs/failed/restore', 'POST', {
    expectedUpdatedAt: dismissed.data.jobs[0].updatedAt,
  });
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.data, {
    restored: true,
    job: {
      id: job.id,
      updatedAt: '2026-10-08T12:00:00.000Z',
      needsAttention: true,
      sourceIssueExists: false,
    },
  });
  assert.equal((await api('/msp')).data.counts.failed, 1);
});
