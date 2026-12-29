import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createApplication } from '../server/index.js';
import { approvedReleaseDownload } from '../server/download-source.js';
import { discoveryKey, recipeSchema } from '../server/domain.js';
import { dismissJobs } from '../server/job-dismissal.js';
import { JobHistory } from '../server/job-history.js';
import { profileWarnings } from '../server/profiles.js';
import { passwordHash } from '../server/security.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';

const now = Date.parse('2026-11-23T12:00:00Z'),
  daysAgo = (days) => new Date(now - days * 86400000).toISOString(),
  password = 'testing password 123';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now });
  const application = createApplication({
    dataDir: tempDir('job-history-'),
    password,
    now: () => Date.now(),
  });
  t.after(() => application.store.close());
  return application;
}

async function requests(t, app) {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  return async (username = 'admin') => {
    const login = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(login.status, 200);
    const headers = {
      cookie: login.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': (await login.json()).csrf,
      'content-type': 'application/json',
    };
    return async (path, method = 'GET', value) => {
      const response = await fetch(base + path, { method, headers, body: JSON.stringify(value) });
      return { status: response.status, body: await response.json() };
    };
  };
}

const seed = (store, id, extra = {}) =>
  store.put('job', {
    id,
    tenantId: 'local',
    kind: 'discover',
    status: 'succeeded',
    payload: { recipeId: 'profile' },
    finishedAt: daysAgo(31),
    result: { version: '1.2.3' },
    ...extra,
  });

const list = '/tenants/local/jobs/activity',
  history = '/tenants/local/state',
  policy = '/job-history/policy';

async function bothLists(request, check) {
  for (const path of [list, history]) {
    const response = await request(path);
    assert.equal(response.status, 200);
    check(response.body.jobs || response.body.job, response.body.jobHistoryDays);
  }
}

test('the first list read filters each finished status and keeps job and audit evidence byte-identical', async (t) => {
  const { app, store } = fixture(t);
  const request = await (await requests(t, app))();
  const clearable = [
    { status: 'succeeded' },
    { status: 'recovered', recoveredAt: daysAgo(31) },
    { status: 'cancelled' },
    { status: 'failed', sourceIssueId: 'local:profile' },
    { status: 'interrupted', sourceIssueFingerprint: 'source' },
  ];
  for (const extra of clearable) seed(store, extra.status + '-old', extra);
  const visible = [
    ...clearable.map((extra) =>
      seed(store, extra.status + '-young', {
        ...extra,
        finishedAt: daysAgo(29),
      }),
    ),
    seed(store, 'unresolved', { status: 'failed', finishedAt: daysAgo(400) }),
    seed(store, 'interrupted', { status: 'interrupted', finishedAt: daysAgo(400) }),
    seed(store, 'queued', { status: 'queued' }),
    seed(store, 'running', { status: 'running' }),
    seed(store, 'deferred', { status: 'queued', notBefore: new Date(now + 60000).toISOString() }),
    seed(store, 'missing-finish', { finishedAt: undefined }),
    seed(store, 'malformed-finish', { finishedAt: 'unknown' }),
    seed(store, 'boundary', { finishedAt: daysAgo(30) }),
    seed(store, 'young', { finishedAt: daysAgo(29) }),
  ];
  store.audit('operator', 'local', 'existing.audit', { jobId: 'succeeded-old' });
  const jobRows = store.db.prepare("SELECT body FROM records WHERE kind='job' ORDER BY id"),
    auditRows = store.db.prepare('SELECT * FROM audit ORDER BY seq'),
    before = jobRows.all(),
    audit = auditRows.all();
  for (let i = 0; i < 3; i++)
    await bothLists(request, (jobs, days) => {
      assert.equal(days, 30);
      assert.deepEqual(jobs.map((job) => job.id).sort(), visible.map((job) => job.id).sort());
    });
  assert.deepEqual(jobRows.all(), before);
  assert.deepEqual(auditRows.all(), audit);
  assert.equal((await request('/tenants/local/jobs/succeeded-old')).status, 200);
});

test('only an administrator can change the integer retention period and changes are audited', async (t) => {
  const { app, store } = fixture(t);
  store.put('user', {
    id: 'operator',
    role: 'operator',
    tenantIds: ['local'],
    passwordHash: passwordHash(password),
  });
  const login = await requests(t, app),
    admin = await login(),
    operator = await login('operator');
  assert.equal((await admin(policy)).body.days, 30);
  assert.equal((await operator(policy)).status, 403);
  assert.equal((await operator(policy, 'PUT', { days: 7 })).status, 403);
  for (const days of [6, 366, 7.5, '7', null]) {
    assert.equal((await admin(policy, 'PUT', { days })).status, 400);
  }
  seed(store, 'outside-default');
  seed(store, 'expired-at-seven', { finishedAt: daysAgo(8) });
  seed(store, 'inside-seven', { finishedAt: daysAgo(6) });
  await bothLists(operator, (jobs) =>
    assert.deepEqual(
      jobs.map((job) => job.id),
      ['expired-at-seven', 'inside-seven'],
    ),
  );
  assert.equal((await admin(policy, 'PUT', { days: 365 })).body.days, 365);
  await bothLists(operator, (jobs, days) => {
    assert.equal(days, 365);
    assert.deepEqual(
      jobs.map((job) => job.id),
      ['outside-default', 'expired-at-seven', 'inside-seven'],
    );
  });
  assert.equal((await admin(policy, 'PUT', { days: 7 })).body.days, 7);
  assert.equal((await admin(policy, 'PUT', { days: 7 })).body.days, 7);
  await bothLists(operator, (jobs, days) => {
    assert.equal(days, 7);
    assert.deepEqual(
      jobs.map((job) => job.id),
      ['inside-seven'],
    );
  });
  assert.deepEqual(
    store
      .events('')
      .filter((entry) => entry.action === 'jobs.history.policy.updated')
      .map((entry) => entry.detail),
    [
      { previousDays: 365, days: 7 },
      { previousDays: 30, days: 365 },
    ],
  );
});

test('platform updates follow the same rule in both lists and viewers still see customer jobs', async (t) => {
  const { app, store } = fixture(t);
  store.put('user', {
    id: 'viewer',
    role: 'viewer',
    tenantIds: ['local'],
    passwordHash: passwordHash(password),
  });
  const login = await requests(t, app),
    administrator = await login(),
    viewer = await login('viewer');
  for (const [id, phase, age] of [
    ['old', 'completed', 40],
    ['recent', 'completed', 2],
    ['needs-attention', 'failed', 400],
  ])
    store.put('platformUpdateHistory', {
      id,
      operationId: id,
      phase,
      release: { version: '1.2.3' },
      finishedAt: daysAgo(age),
    });
  seed(store, 'old-customer-job');
  seed(store, 'customer-job', { finishedAt: daysAgo(1) });
  await bothLists(administrator, (jobs) =>
    assert.deepEqual(jobs.map((job) => job.id).sort(), [
      'customer-job',
      'platform-update:needs-attention',
      'platform-update:recent',
    ]),
  );
  await bothLists(viewer, (jobs) =>
    assert.deepEqual(
      jobs.map((job) => job.id),
      ['customer-job'],
    ),
  );
  const status = await administrator('/platform-updates');
  assert.equal(status.status, 200);
  assert.deepEqual(status.body.jobs.map((job) => job.id).sort(), [
    'platform-update:needs-attention',
    'platform-update:recent',
  ]);
});

test('acknowledging a 40-day-old failure gives the operator a full restore window', async (t) => {
  const { app, store } = fixture(t);
  store.put('user', {
    id: 'operator',
    role: 'operator',
    tenantIds: ['local'],
    passwordHash: passwordHash(password),
  });
  const login = await requests(t, app),
    request = await login('operator'),
    old = seed(store, 'old-failure', { kind: 'build', status: 'failed', finishedAt: daysAgo(40) }),
    detail = `/tenants/local/jobs/${old.id}`;
  const acknowledge = (job) =>
    request('/tenants/local/jobs/dismiss', 'POST', {
      attentionOnly: true,
      jobs: [{ id: job.id, expectedUpdatedAt: job.updatedAt }],
    });
  await bothLists(request, (jobs) => {
    assert.equal(jobs[0].id, old.id);
    assert.equal(jobs[0].needsAttention, true);
  });
  const acknowledged = await acknowledge(old);
  assert.equal(acknowledged.body.dismissed, 1);
  const dismissedAt = new Date(now).toISOString();
  await bothLists(request, (jobs) => {
    assert.deepEqual(
      jobs.map((job) => job.id),
      [old.id],
    );
    assert.equal(jobs[0].dismissedAt, dismissedAt);
  });
  assert.notEqual((await request(detail)).body.restoreExpired, true);
  const restore = await request(detail + '/restore', 'POST', {
    expectedUpdatedAt: acknowledged.body.jobs[0].updatedAt,
  });
  assert.equal(restore.body.restored, true);
  assert.equal(restore.body.job.needsAttention, true);
  assert.equal((await acknowledge(restore.body.job)).body.dismissed, 1);

  t.mock.timers.setTime(now + 30 * 86400000);
  const boundary = await login('operator');
  await bothLists(boundary, (jobs) => assert.equal(jobs[0].dismissedAt, dismissedAt));
  t.mock.timers.setTime(now + 30 * 86400000 + 1);
  await bothLists(boundary, (jobs) => assert.deepEqual(jobs, []));
  const expired = (await boundary(detail)).body;
  assert.equal(expired.restoreExpired, true);
  assert.equal(
    (await boundary(detail + '/restore', 'POST', { expectedUpdatedAt: expired.updatedAt })).status,
    409,
  );
});

test('a recovery keeps an old job visible for a full period after the recovery', async (t) => {
  const { app, store } = fixture(t),
    login = await requests(t, app),
    request = await login(),
    failed = seed(store, 'old-build', { kind: 'build', status: 'failed', finishedAt: daysAgo(40) });
  await bothLists(request, (jobs) => assert.equal(jobs[0].needsAttention, true));
  const recovered = store.put('job', {
    ...failed,
    status: 'recovered',
    recoveredAt: new Date(now).toISOString(),
  });
  await bothLists(request, (jobs) => {
    assert.deepEqual(
      jobs.map(({ id, status }) => ({ id, status })),
      [{ id: failed.id, status: 'recovered' }],
    );
    assert.equal(jobs[0].finishedAt, failed.finishedAt);
  });
  t.mock.timers.setTime(now + 31 * 86400000);
  const after = await login();
  await bothLists(after, (jobs) => assert.deepEqual(jobs, []));
  assert.deepEqual(store.get('job', failed.id, 'local'), recovered);
});

test('history loads only valid saved periods and falls back to 30', (t) => {
  const store = new Store(join(tempDir('job-history-policy-'), 'factory.sqlite'), {
    now: () => now,
  });
  t.after(() => store.close());
  for (const [days, expected] of [
    [0, 30],
    ['45', 30],
    [45, 45],
  ]) {
    store.put('jobHistoryPolicy', { id: 'global', days });
    assert.equal(new JobHistory(store).days(), expected);
  }
});

test('workspace reports whether each profile has stored jobs even after the list filters them out', async (t) => {
  const { app, store } = fixture(t),
    request = await (await requests(t, app))();
  const recipe = profile(store, 'with-history');
  profile(store, 'unused', {
    applicationId: recipe.applicationId,
    profileName: 'Unused profile',
    isDefaultProfile: false,
  });
  seed(store, 'old', { payload: { recipeId: recipe.id } });
  const response = await request(history);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.job, []);
  assert.deepEqual(response.body.hasJobHistoryByRecipe, { [recipe.id]: true });
});

test('a manual clearance within the period remains restorable', async (t) => {
  const { app, store } = fixture(t),
    request = await (await requests(t, app))(),
    young = seed(store, 'manual-young', { finishedAt: daysAgo(2) });
  dismissJobs(
    store,
    'local',
    {
      finished: true,
      jobs: [{ id: young.id, expectedUpdatedAt: young.updatedAt }],
    },
    'operator',
  );
  const jobs = (await request(list)).body.jobs;
  assert.deepEqual(
    jobs.map((job) => job.id),
    [young.id],
  );
  assert.ok(jobs[0].dismissedAt);
  assert.notEqual((await request(`/tenants/local/jobs/${young.id}`)).body.restoreExpired, true);
  assert.deepEqual(
    (await request(history)).body.job.map((job) => job.id),
    [young.id],
  );
  const response = await request(`/tenants/local/jobs/${young.id}/restore`, 'POST', {
    expectedUpdatedAt: jobs[0].updatedAt,
  });
  assert.equal(response.body.restored, true);
  assert.equal((await request(list)).body.jobs[0].dismissedAt, undefined);
  assert.equal((await request(history)).body.job[0].dismissedAt, undefined);
});

test('a hidden success still resolves an old failure and the failure reappears when it needs attention again', async (t) => {
  const { app, store } = fixture(t),
    request = await (await requests(t, app))(),
    payload = { recipeId: 'profile', release: { version: '2' } },
    failed = seed(store, 'resolved', { kind: 'build', status: 'failed', payload }),
    success = seed(store, 'resolution', { kind: 'build', finishedAt: daysAgo(30.5), payload });
  await bothLists(request, (jobs) => assert.deepEqual(jobs, []));
  store.put('job', { ...success, status: 'cancelled' });
  await bothLists(request, (jobs) => {
    assert.deepEqual(
      jobs.map((job) => job.id),
      [failed.id],
    );
    assert.equal(jobs[0].needsAttention, true);
  });
  assert.deepEqual(store.get('job', failed.id), failed);
});

function profile(store, id = 'profile', extra = {}) {
  return store.put('recipe', {
    ...recipeSchema.parse({
      name: 'Example App',
      publisher: 'Example Vendor',
      source: 'evergreen',
      evergreenName: 'ExampleApp',
      architecture: 'x64',
      allowedHosts: ['approved.example'],
      iconSource: 'installer',
      requireSignature: true,
      signerPattern: '*Example Vendor*',
    }),
    id,
    tenantId: 'local',
    ...extra,
  });
}

test('visibility retention preserves an approved download URL kept only in an old discovery', async (t) => {
  const { app, store } = fixture(t),
    request = await (await requests(t, app))(),
    recipe = profile(store),
    current = {
      version: '1.2.3',
      architecture: 'x64',
      type: 'msi',
      uri: 'https://new-mirror.example/releases/1.2.3/setup.msi',
      sha256: null,
    },
    approved = 'https://approved.example/releases/1.2.3/setup.msi',
    payload = { recipeId: recipe.id, discoveryKey: discoveryKey(recipe) },
    old = seed(store, 'old-evidence', {
      finishedAt: daysAgo(400),
      payload,
      result: { ...current, uri: approved },
    });
  seed(store, 'latest', {
    finishedAt: daysAgo(1),
    payload,
    result: { ...current, version: '2.0.0' },
  });
  await bothLists(request, (jobs) =>
    assert.deepEqual(
      jobs.map((job) => job.id),
      ['latest'],
    ),
  );
  const result = approvedReleaseDownload(store, 'local', recipe, current);
  assert.equal(result.uri, approved);
  assert.equal(result.downloadReference, old.id);
  assert.deepEqual(store.get('job', old.id), old);
});

test('visibility retention preserves a profile warning that relies on an old assignment', async (t) => {
  const { app, store } = fixture(t),
    request = await (await requests(t, app))(),
    first = profile(store),
    peer = profile(store, 'peer', {
      applicationId: first.applicationId,
      profileName: 'Peer',
      isDefaultProfile: false,
    }),
    assignment = (group) => ({ target: 'groups', groupIds: [group], excludeGroupIds: [] }),
    old = seed(store, 'old-assignment', {
      kind: 'assign',
      finishedAt: daysAgo(400),
      payload: { recipeId: peer.id, assignment: assignment('target') },
    });
  seed(store, 'latest-assignment', {
    kind: 'assign',
    finishedAt: daysAgo(1),
    payload: { recipeId: peer.id, assignment: assignment('unrelated') },
  });
  await bothLists(request, (jobs) =>
    assert.deepEqual(
      jobs.map((job) => job.id),
      ['latest-assignment'],
    ),
  );
  const warnings = await profileWarnings(store, { id: 'local' }, first.id, [assignment('target')]);
  assert.equal(warnings[0]?.profileId, peer.id);
  assert.deepEqual(store.get('job', old.id), old);
});
