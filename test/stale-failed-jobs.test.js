import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import * as attention from '../server/attention.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { createApplication } from '../server/index.js';
import { dismissJobs, restoreJob } from '../server/job-dismissal.js';
import { tempDir } from './temp.js';

const now = () => Date.parse('2026-10-08T12:00:00Z');
const at = (hours) => new Date(now() - hours * 3600000).toISOString();
const build = (id, status, version, hours, extra = {}) => ({
  id,
  tenantId: 'local',
  kind: 'build',
  status,
  payload: { recipeId: 'profile', release: { version } },
  createdAt: at(hours + 1),
  startedAt: at(hours + 1),
  finishedAt: at(hours),
  ...(status === 'failed'
    ? { error: 'Client network socket disconnected', code: 'ECONNRESET' }
    : {}),
  ...extra,
});
const resolutions = (jobs) => attention.jobAttentionResolutions(jobs);

test('later same/newer build success resolves every earlier failed attempt without changing history', () => {
  for (const status of ['succeeded', 'recovered']) {
    const jobs = [
      build('first', 'failed', '2.0', 168),
      build('success', status, '2.0', 144),
      build('second', 'failed', '1.9', 167),
    ];
    const before = structuredClone(jobs),
      index = resolutions(jobs);
    for (const job of [jobs[0], jobs[2]]) {
      assert.equal(attention.jobNeedsAttention(job, index), false);
      assert.deepEqual(index.get(job.id), {
        jobId: 'success',
        version: '2.0',
        finishedAt: at(144),
      });
    }
    assert.deepEqual(jobs, before);
  }
});

test('build resolution requires matching customer/profile, version and strictly later finish evidence', () => {
  const failed = build('failed', 'failed', '2.0', 168);
  const success = build('success', 'succeeded', '2.1', 144);
  for (const candidate of [
    undefined,
    { ...success, status: 'failed' },
    build('older', 'succeeded', '1.9', 144),
    { ...success, tenantId: 'other' },
    { ...success, payload: { ...success.payload, recipeId: 'other' } },
    { ...success, kind: 'publish' },
    { ...success, finishedAt: failed.finishedAt },
    { ...success, finishedAt: at(169) },
    { ...success, finishedAt: undefined, updatedAt: at(1) },
    { ...success, finishedAt: 'invalid' },
    { ...success, payload: { recipeId: 'profile' } },
  ]) {
    const jobs = [failed, ...(candidate ? [candidate] : [])];
    assert.equal(
      attention.jobNeedsAttention(failed, resolutions(jobs)),
      true,
      JSON.stringify(candidate),
    );
  }
  for (const fields of [
    { tenantId: undefined },
    { finishedAt: undefined },
    { payload: { release: { version: '2.0' } } },
    { payload: { recipeId: 'profile' } },
  ]) {
    const incomplete = { ...failed, ...fields };
    assert.equal(attention.jobNeedsAttention(incomplete, resolutions([incomplete, success])), true);
  }
});

test('unsorted successes resolve by later version evidence without hiding newer failures', () => {
  const jobs = [
    build('highest', 'succeeded', '10', 170),
    build('newer-failure', 'failed', '3', 168),
    build('later-lower', 'succeeded', '2', 144),
    build('older-failure', 'failed', '2', 167),
    build('latest-failure', 'failed', '2', 143),
  ];
  for (const order of [jobs, [...jobs].reverse()]) {
    const index = resolutions(order);
    assert.equal(attention.jobNeedsAttention(jobs[1], index), true);
    assert.equal(attention.jobNeedsAttention(jobs[3], index), false);
    assert.equal(attention.jobNeedsAttention(jobs[4], index), true);
  }
});

test('resolution handles equivalent timestamp zones and the signed Date range', () => {
  for (const [failedAt, successAt] of [
    ['-271821-04-20T00:00:00.000Z', '+275760-09-13T00:00:00.000Z'],
    ['1969-12-31T23:59:59.000Z', '1970-01-01T00:00:00.000Z'],
  ]) {
    const failed = build('failed', 'failed', '2', 168, { finishedAt: failedAt });
    const success = build('success', 'succeeded', '2', 144, { finishedAt: successAt });
    assert.equal(attention.jobNeedsAttention(failed, resolutions([success, failed])), false);
    assert.equal(
      attention.jobNeedsAttention(
        failed,
        resolutions([{ ...success, finishedAt: failedAt }, failed]),
      ),
      true,
    );
  }
  const failed = build('failed', 'failed', '2', 168, { finishedAt: '2026-10-01T12:00:00Z' });
  const success = build('success', 'succeeded', '2', 144, {
    finishedAt: '2026-10-01T14:00:00+02:00',
  });
  assert.equal(attention.jobNeedsAttention(failed, resolutions([failed, success])), true);
});

test('restart-interrupted builds lack finish evidence even after dismissal and restore', (t) => {
  let time = now();
  const clock = () => time,
    dir = tempDir('stale-interrupted-'),
    store = new Store(join(dir, 'factory.sqlite'), { now: clock });
  t.after(() => store.close());
  const worker = new Worker(store, {}, '.', dir, undefined, { now: clock });
  store.put('job', build('interrupted', 'running', '2', 168, { finishedAt: undefined }));
  worker.recover();
  const interrupted = store.get('job', 'interrupted');
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.finishedAt, undefined);
  assert.equal(interrupted.updatedAt, new Date(time).toISOString());
  time += 3600000;
  const success = store.put(
    'job',
    build('success', 'succeeded', '2', 0, { finishedAt: new Date(time).toISOString() }),
  );
  assert.equal(attention.jobNeedsAttention(interrupted, resolutions([interrupted, success])), true);
  time += 3600000;
  const dismissed = dismissJobs(
    store,
    'local',
    { jobs: [{ id: interrupted.id, expectedUpdatedAt: interrupted.updatedAt }] },
    'operator',
  );
  assert.equal(dismissed.dismissed, 1);
  assert.ok(Date.parse(dismissed.jobs[0].updatedAt) > Date.parse(success.finishedAt));
  time += 3600000;
  const restored = restoreJob(
    store,
    'local',
    interrupted.id,
    { expectedUpdatedAt: dismissed.jobs[0].updatedAt },
    'operator',
  );
  assert.equal(restored.restored, true);
  assert.equal(restored.job.needsAttention, true);
  assert.equal(restored.job.updatedAt, new Date(time).toISOString());
  assert.equal(store.get('job', interrupted.id).finishedAt, undefined);
});

test('a large build history is classified with a bounded number of record reads', () => {
  let reads = 0;
  const jobs = Array.from({ length: 1024 }, (_, i) => {
    const job = build('failed-' + i, 'failed', String(i + 1), i + 1);
    const payload = job.payload;
    Object.defineProperty(job, 'payload', {
      get() {
        reads++;
        return payload;
      },
    });
    return job;
  });
  jobs.splice(500, 0, build('success', 'succeeded', '1024', 0));
  const index = resolutions(jobs);
  assert.equal(index.size, 1024);
  assert.ok(reads < 10 * jobs.length, `${reads} reads for ${jobs.length} jobs`);
});

test('seeded job histories agree with the pairwise resolution definition', () => {
  let seed = 0x5a1e2;
  const pick = (values) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return values[(seed >>> 16) % values.length];
  };
  const finishTimes = [
    '2026-10-01T00:00:00Z',
    '2026-10-01T01:00:00+01:00',
    '2026-10-01T00:00:01Z',
    '2026-10-01T00:00:02Z',
    undefined,
    'invalid',
  ];
  const qualifyingSuccess = (failed, success) =>
    failed.kind === 'build' &&
    ['failed', 'interrupted'].includes(failed.status) &&
    !!failed.tenantId &&
    !!failed.payload?.recipeId &&
    typeof failed.payload?.release?.version === 'string' &&
    !!failed.payload.release.version.trim() &&
    Number.isFinite(Date.parse(failed.finishedAt)) &&
    success.kind === 'build' &&
    ['succeeded', 'recovered'].includes(success.status) &&
    success.tenantId === failed.tenantId &&
    success.payload?.recipeId === failed.payload.recipeId &&
    typeof success.payload?.release?.version === 'string' &&
    !!success.payload.release.version.trim() &&
    Date.parse(success.finishedAt) > Date.parse(failed.finishedAt) &&
    attention.compareVersions(success.payload.release.version, failed.payload.release.version) >= 0;
  for (let history = 0; history < 500; history++) {
    const jobs = Array.from({ length: 64 }, (_, i) => {
      const tenantId = pick(['local', 'second', 'third', undefined]),
        recipeId = pick(['profile', 'second', 'third', undefined]),
        kind = pick(['build', 'build', 'build', 'publish', 'discover', 'assign']),
        status = pick(['failed', 'interrupted', 'succeeded', 'recovered', 'queued', 'running']),
        version = pick([
          '1',
          '1.0',
          '01.0.0',
          '2',
          '2.0',
          '2.0-beta',
          '2.0-beta.1',
          '2.0-BETA.01',
          '10',
          undefined,
          '',
          '  ',
        ]),
        finishedAt = pick(finishTimes);
      return {
        id: `${history}:${i}`,
        tenantId,
        kind,
        status,
        payload: { recipeId, release: { version } },
        // The restart path never records a finish time for interrupted builds.
        finishedAt: status === 'interrupted' ? undefined : finishedAt,
        updatedAt: pick(finishTimes),
      };
    });
    const expected = new Map();
    for (const job of jobs) {
      const targets = jobs.filter((candidate) => qualifyingSuccess(job, candidate));
      if (targets.length) expected.set(job.id, new Set(targets.map((target) => target.id)));
    }
    const actual = resolutions(jobs);
    assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort(), `history ${history}`);
    for (const [id, resolution] of actual)
      assert.ok(expected.get(id).has(resolution.jobId), `${id}: qualifying resolution target`);
  }
});

test('a later success cannot hide an unresolved upload and legacy dismissal leaves it visible', () => {
  for (const kind of ['discover', 'publish', 'assign', 'retire', 'handover', 'platform-update']) {
    const failed = build('failed', 'failed', '2', 168, { kind, uploadAttempted: true });
    const success = build('success', 'succeeded', '2', 144, { kind });
    const index = resolutions([failed, success]);
    assert.equal(attention.jobNeedsAttention(failed, index), true, kind);
    assert.equal(
      attention.jobNeedsAttention({ ...failed, dismissedAt: at(1) }, index),
      kind === 'publish',
    );
  }
});

test('Home groups only unresolved build attempts and keeps uncertain uploads critical', (t) => {
  const store = new Store(join(tempDir('stale-home-'), 'factory.sqlite'), { now });
  t.after(() => store.close());
  store.put('tenant', { id: 'local', name: 'Customer', directoryId: '' });
  store.put('recipe', { id: 'profile', tenantId: 'local', name: 'Fixture' });
  for (const job of [
    build('resolved-one', 'failed', '1', 168),
    build('resolved-two', 'failed', '1', 167),
    build('success', 'succeeded', '1', 144),
    build('unresolved-one', 'failed', '2', 143),
    build('unresolved-two', 'failed', '2', 142),
    build('upload', 'failed', '1', 166, { kind: 'publish', uploadAttempted: true }),
    build('upload-success', 'succeeded', '1', 140, { kind: 'publish' }),
  ])
    store.put('job', job);
  const items = new attention.Attention(store, { now })
    .forTenant('local')
    .filter((j) => j.kind === 'job');
  const row = items.find((j) => j.title === 'Package build failed');
  assert.match(row.detail, /^2 failed attempts\./);
  assert.equal(row.since, at(143));
  assert.equal(items.find((j) => j.title === 'Upload needs verification').severity, 'critical');
});

test('legacy stored jobs resolve on read across state, activity, details, Home and MSP without dismissal', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: now() });
  const dir = tempDir('stale-api-'),
    file = join(dir, 'factory.sqlite');
  // The released format: no derived attention, resolution or dismissal fields.
  const legacy = new Store(file, { now });
  const failed = legacy.put('job', build('old-build', 'failed', '2.0', 168));
  legacy.put('build', {
    id: 'old-package',
    tenantId: 'local',
    recipeId: 'profile',
    release: { version: '2.0' },
  });
  const skipped = legacy.put(
    'job',
    build('old-upload', 'failed', '2.0', 12, {
      kind: 'publish',
      uploadAttempted: false,
      payload: {
        recipeId: 'profile',
        buildId: 'old-package',
        automatic: true,
        inheritance: { sourcePublicationId: 'original-source', policyId: 'original-policy' },
      },
      code: 'INHERITANCE_VERSION_NOT_NEWER',
      error:
        'Assignment inheritance requires a version newer than the current source (2.0.0). This copy needs no assignments.',
    }),
  );
  legacy.put('job', build('later-build', 'succeeded', '2.0', 144));
  for (const [id, kind, hours] of [
    ['discover', 'discover', 145],
    ['publish-one', 'publish', 143],
    ['publish-two', 'publish', 142],
    ['assign-one', 'assign', 141],
    ['assign-two', 'assign', 140],
  ])
    legacy.put('job', build(id, 'succeeded', '2.0', hours, { kind }));
  legacy.close();
  const c = createApplication({ dataDir: dir, password: 'Fixture password 2026', now });
  const server = c.app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    c.store.close();
  });
  await new Promise((resolve) => server.once('listening', resolve));
  c.store.put('recipe', { id: 'profile', tenantId: 'local', name: 'Fixture' });
  c.store.put('tenant', { id: 'other', name: 'Other customer', directoryId: '' });
  c.store.put('job', build('other-failure', 'failed', '2.0', 168, { tenantId: 'other' }));
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, 200, path);
    const data = await response.json();
    if (path === '/login') {
      cookie = response.headers.get('set-cookie').split(';')[0];
      csrf = data.csrf;
    }
    return data;
  };
  await api('/login', 'POST', { username: 'admin', password: 'Fixture password 2026' });
  const jobRevision = c.store.revisions(['job']);
  const state = await api('/tenants/local/state');
  const activity = await api('/tenants/local/jobs/activity');
  const detail = await api('/tenants/local/jobs/old-build');
  const msp = await api('/msp');
  for (const row of [
    state.job.find((j) => j.id === skipped.id),
    activity.jobs.find((j) => j.id === skipped.id),
    await api('/tenants/local/jobs/old-upload'),
    msp.jobs.find((j) => j.id === skipped.id),
  ]) {
    assert.equal(row.needsAttention, false);
    assert.equal(row.status, 'failed');
    assert.deepEqual(row.resolution, {
      reason: 'obsoleteCopy',
      version: '2.0',
      sourceVersion: '2.0.0',
    });
  }
  assert.deepEqual(c.store.get('job', skipped.id), skipped);
  for (const job of [
    state.job.find((j) => j.id === failed.id),
    activity.jobs.find((j) => j.id === failed.id),
    detail,
    msp.jobs.find((j) => j.id === failed.id),
  ]) {
    assert.equal(job.needsAttention, false);
    assert.equal(job.status, 'failed');
    assert.equal(job.error, failed.error);
    assert.equal(job.finishedAt, failed.finishedAt);
    assert.equal(job.dismissedAt, undefined);
    assert.deepEqual(job.resolution, { jobId: 'later-build', version: '2.0', finishedAt: at(144) });
  }
  assert.equal(msp.customers.find((j) => j.id === 'local').failed, 0);
  assert.equal(msp.customers.find((j) => j.id === 'other').failed, 1);
  assert.equal(msp.counts.failed, 1);
  assert.equal(
    (await api('/tenants/local/attention')).items.filter((j) => j.kind === 'job').length,
    0,
  );
  assert.equal(c.store.revisions(['job']), jobRevision);
  assert.equal(
    new attention.Attention(c.store, { now }).forTenant('local').filter((j) => j.kind === 'job')
      .length,
    0,
  );
  assert.deepEqual(c.store.get('job', failed.id), failed);
  // A confirmation opened before the later success must not dismiss a now-resolved row.
  const cleared = await api('/tenants/local/jobs/dismiss', 'POST', {
    attentionOnly: true,
    jobs: [{ id: failed.id, expectedUpdatedAt: failed.updatedAt }],
  });
  assert.equal(cleared.dismissed, 0);
  assert.equal(c.store.revisions(['job']), jobRevision);
  assert.equal(cleared.alreadyDismissed, 0);
  assert.equal(cleared.unchangedJobs[0].needsAttention, false);
  assert.deepEqual(c.store.get('job', failed.id), failed);
  // An explicit single dismissal remains available with the same visibility-only contract.
  const single = dismissJobs(
    c.store,
    'local',
    { jobs: [{ id: failed.id, expectedUpdatedAt: failed.updatedAt }] },
    'operator',
  );
  assert.equal(single.dismissed, 1);
  const restoredResolved = restoreJob(
    c.store,
    'local',
    failed.id,
    { expectedUpdatedAt: single.jobs[0].updatedAt },
    'operator',
  );
  assert.equal(restoredResolved.job.needsAttention, false);
  assert.deepEqual(restoredResolved.job.resolution, {
    jobId: 'later-build',
    version: '2.0',
    finishedAt: at(144),
  });
  const human = c.store.put(
    'job',
    build('human', 'failed', '3', 166, { dismissedAt: at(165), dismissedBy: 'operator' }),
  );
  const restored = restoreJob(
    c.store,
    'local',
    human.id,
    { expectedUpdatedAt: human.updatedAt },
    'operator',
  );
  assert.equal(restored.job.needsAttention, true);
  assert.equal(
    dismissJobs(
      c.store,
      'local',
      { jobs: [{ id: human.id, expectedUpdatedAt: human.updatedAt }] },
      'operator',
    ).dismissed,
    1,
  );
  for (const [name, kind, version, successStatus, scope, needsAttention] of [
    ['no later success', 'build', undefined, undefined, 'same', true],
    ['older successful version', 'build', '1', 'succeeded', 'same', true],
    ['later failure', 'build', '2', 'failed', 'same', true],
    ['another profile', 'build', '2', 'succeeded', 'profile', true],
    ['another customer', 'build', '2', 'succeeded', 'customer', true],
    ['uncertain upload', 'publish', '2', 'succeeded', 'same', true],
    ['later recovered build', 'build', '2', 'recovered', 'same', false],
  ])
    await t.test(`API classifies ${name}`, async () => {
      const recipeId = name.replaceAll(' ', '-');
      c.store.put('recipe', {
        id: recipeId,
        tenantId: 'local',
        name: 'Fixture',
        evergreenName: recipeId,
      });
      const row = c.store.put(
        'job',
        build(recipeId, 'failed', '2', 168, {
          kind,
          uploadAttempted: kind === 'publish',
          payload: { recipeId, release: { version: '2' } },
        }),
      );
      if (successStatus)
        c.store.put(
          'job',
          build(recipeId + '-later', successStatus, version, 144, {
            kind,
            tenantId: scope === 'customer' ? 'other' : 'local',
            payload: {
              recipeId: scope === 'profile' ? 'other-profile' : recipeId,
              release: { version },
            },
          }),
        );
      const detail = await api('/tenants/local/jobs/' + row.id);
      const state = await api('/tenants/local/state');
      const msp = await api('/msp');
      for (const job of [
        detail,
        state.job.find((j) => j.id === row.id),
        msp.jobs.find((j) => j.id === row.id),
      ]) {
        assert.equal(job.needsAttention, needsAttention);
        assert.equal(job.dismissedAt, undefined);
        assert.equal(job.status, 'failed');
      }
      const items = (await api('/tenants/local/attention')).items.filter(
        (j) => j.kind === 'job' && j.recipeId === recipeId,
      );
      assert.equal(items.length, needsAttention ? 1 : 0);
      if (kind === 'publish') assert.equal(items[0].severity, 'critical');
    });
});
