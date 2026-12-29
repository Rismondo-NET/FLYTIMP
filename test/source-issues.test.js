import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Attention } from '../server/attention.js';
import { Catalogue } from '../server/catalogue.js';
import {
  dismissSourceIssue,
  discoveryEvidence,
  healSourceFailures,
  deterministicSourceCodes,
  recordSourceIssue,
} from '../server/source-issues.js';
import { tempDir } from './temp.js';

function fixture() {
  let seed = 0x452;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const now = () =>
    Date.parse('2026-10-10T12:00:00Z') +
    Number(process.env.SOURCE_CLOCK_SHIFT_DAYS || 0) * 86400000;
  const dir = tempDir('source-issues-'),
    store = new Store(join(dir, 'db.sqlite'), { now });
  const recipe = store.put('recipe', {
    id: 'recipe',
    tenantId: 'customer',
    name: 'Fixture',
    source: 'winget',
    wingetId: 'Fixture.Source',
    architecture: 'x64',
    filters: { installerType: 'msi' },
  });
  store.put('tenant', { id: 'customer', directoryId: '' });
  store.put('subscription', {
    id: 'customer:recipe',
    tenantId: 'customer',
    recipeId: 'recipe',
    enabled: true,
    paused: true,
  });
  const worker = new Worker(store, {}, resolve('.'), dir, undefined, { now, random });
  const c = new Catalogue(resolve('.'), seedWinget(dir, now), undefined, {
    now,
    upstream: worker.upstream,
  });
  c.entries.push({ provider: 'winget', id: recipe.wingetId, name: 'Fixture', version: '1.2.3' });
  let scope = 'user',
    sha256 = 'A'.repeat(64);
  c.yaml = async () => ({
    PackageIdentifier: recipe.wingetId,
    PackageVersion: c.get('winget', recipe.wingetId).version,
    Installers: [
      {
        Architecture: 'x64',
        InstallerType: 'msi',
        Scope: scope,
        InstallerUrl: 'https://example.test/setup.msi',
        InstallerSha256: sha256,
      },
    ],
  });
  worker.catalogue = c;
  worker.lastSyncAttempt = now();
  const attention = new Attention(store, { now });
  const due = () =>
    store.put('subscription', {
      ...store.get('subscription', 'customer:recipe'),
      lastCheckedAt: '2000-01-01',
    });
  const check = async () => {
    due();
    c.cache.clear();
    worker.schedule();
    await worker.tick();
  };
  return {
    now,
    random,
    store,
    worker,
    c,
    attention,
    recipe,
    check,
    change: (s, h = sha256) => {
      scope = s;
      sha256 = h;
      c.cache.clear();
    },
  };
}

test('source issue fixture passes its clock and seeded random to the worker and upstream', (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  assert.equal(typeof f.worker.runner, 'function');
  assert.equal(f.worker.now, f.now);
  assert.equal(f.worker.random, f.random);
  assert.equal(f.worker.upstream.now, f.now);
  assert.equal(f.worker.upstream.random, f.random);
  assert.equal(f.c.now, f.now);
  assert.equal(f.c.upstream, f.worker.upstream);
});

test('a restart before probe admission leaves the subscription due until durable pickup', async (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  await f.check();
  const sub = f.store.get('subscription', 'customer:recipe');
  f.store.put('subscription', { ...sub, lastCheckedAt: '2000-01-01' });
  f.worker.schedule();
  assert.equal(f.worker.sourceChecks.length, 1);
  const restarted = new Worker(f.store, {}, resolve('.'), f.worker.dataDir, undefined, {
    now: f.now,
    random: f.random,
  });
  restarted.catalogue = f.c;
  restarted.lastSyncAttempt = f.now();
  restarted.schedule();
  const issue = f.store.get('sourceIssue', 'customer:recipe');
  f.store.remove('sourceIssue', issue.id);
  restarted.schedule();
  assert.equal(f.store.all('job').filter((job) => job.status === 'queued').length, 0);
  f.store.put('sourceIssue', issue);
  assert.equal(restarted.sourceChecks.length, 1);
  assert.equal(f.store.get('subscription', sub.id).lastCheckedAt, '2000-01-01');
  await restarted.tick();
  await restarted.waitForBackground();
  assert.equal(f.store.get('subscription', sub.id).lastCheckedAt, new Date(f.now()).toISOString());
  assert.equal(restarted.sourceChecks.length, 0);
  assert.equal(f.store.all('job').length, 1);
});

test('existing daily failures retain history while one dismissible source issue owns attention', async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 3; i++)
      f.store.put('job', {
        id: `legacy-${i}`,
        tenantId: 'customer',
        kind: 'discover',
        status: 'failed',
        payload: { recipeId: 'recipe' },
        code: 'NO_COMPATIBLE_VARIANT',
        error: 'Legacy failure',
        createdAt: new Date(f.store.now() - 86400000).toISOString(),
      });
    await f.check();
    assert.equal(f.store.all('job').length, 4);
    assert.equal(f.attention.forTenant('customer').filter((i) => i.kind === 'job').length, 0);
    assert.equal(
      f.attention.forTenant('customer').filter((i) => i.kind === 'source-issue').length,
      1,
    );
    const issue = f.store.get('sourceIssue', 'customer:recipe');
    dismissSourceIssue(
      f.store,
      'customer',
      'recipe',
      { fingerprint: issue.fingerprint },
      'operator',
    );
    await f.check();
    assert.equal(f.store.all('job').length, 4);
    assert.equal(f.store.get('job', 'legacy-0').error, 'Legacy failure');
    assert.equal(
      f.attention.forTenant('customer').filter((i) => ['job', 'source-issue'].includes(i.kind))
        .length,
      0,
    );
  } finally {
    f.store.close();
  }
});

test('scheduled unchanged failures have one durable issue, one failed job, and keep checking while paused', async () => {
  const f = fixture();
  try {
    await f.check();
    const first = f.store.get('sourceIssue', 'customer:recipe');
    assert.equal(first.code, 'NO_COMPATIBLE_VARIANT');
    for (let i = 0; i < 3; i++) await f.check();
    assert.equal(f.store.all('job').length, 1);
    assert.equal(f.store.all('sourceIssue').length, 1);
    assert.equal(f.store.get('sourceIssue', first.id).firstSeenAt, first.firstSeenAt);
    assert.equal(
      f.attention.forTenant('customer').filter((i) => i.kind === 'source-issue').length,
      1,
    );
    assert.equal(f.attention.forTenant('customer').filter((i) => i.kind === 'job').length, 0);
    assert.equal(
      f.store.events('customer').filter((a) => a.action === 'source.issue.raised').length,
      1,
    );
    // A manual check keeps a reportable job even for unchanged, dismissed evidence.
    dismissSourceIssue(
      f.store,
      'customer',
      'recipe',
      { fingerprint: first.fingerprint },
      'operator',
    );
    f.worker.queueDiscovery('customer', 'recipe', {}, 'operator');
    await f.worker.tick();
    assert.equal(f.store.all('job').length, 2);
    assert.equal(f.store.all('job').at(-1).status, 'failed');
  } finally {
    f.store.close();
  }
});

test('dismissal survives unchanged checks and restart; changed manifest/hash/recipe raises it again and corrected scope clears it', async () => {
  const f = fixture();
  try {
    await f.check();
    let issue = f.store.get('sourceIssue', 'customer:recipe');
    dismissSourceIssue(
      f.store,
      'customer',
      'recipe',
      { fingerprint: issue.fingerprint },
      'operator',
    );
    f.worker.sourceChecks = [];
    await f.check();
    assert.equal(
      f.attention.forTenant('customer').filter((i) => i.kind === 'source-issue').length,
      0,
    );
    for (const change of [
      () => {
        f.c.get('winget', f.recipe.wingetId).version = '1.2.4';
      },
      () => f.change('user', 'B'.repeat(64)),
      () =>
        f.store.put('recipe', { ...f.store.get('recipe', 'recipe'), installArgs: 'REVIEWED=1' }),
    ]) {
      change();
      await f.check();
      const next = f.store.get('sourceIssue', issue.id);
      assert.notEqual(next.fingerprint, issue.fingerprint);
      assert.equal(next.dismissedAt, undefined);
      assert.equal(
        f.attention.forTenant('customer').filter((i) => i.kind === 'source-issue').length,
        1,
      );
      assert.throws(
        () =>
          dismissSourceIssue(
            f.store,
            'customer',
            'recipe',
            { fingerprint: issue.fingerprint },
            'operator',
          ),
        { status: 409 },
      );
      dismissSourceIssue(
        f.store,
        'customer',
        'recipe',
        { fingerprint: next.fingerprint },
        'operator',
      );
      issue = next;
    }
    f.change('machine');
    await f.check();
    assert.equal(f.store.get('sourceIssue', issue.id), null);
    assert.equal(f.store.get('release', 'customer:recipe').version, '1.2.4');
  } finally {
    f.store.close();
  }
});

test('the issue mechanism accepts other deterministic codes and fingerprints stable variant sets', () => {
  const f = fixture();
  deterministicSourceCodes.add('SOURCE_VERSION_CONFLICT');
  try {
    const variants = [
      { type: 'msi', sha256: 'a'.repeat(64) },
      { type: 'exe', scope: 'machine' },
    ];
    const error = {
      code: 'SOURCE_VERSION_CONFLICT',
      message: 'Rejected version',
      sourceEvidence: discoveryEvidence(f.recipe, '1.2.3', variants),
    };
    assert.equal(recordSourceIssue(f.store, 'customer', 'recipe', error).unchanged, false);
    error.sourceEvidence = discoveryEvidence(
      { ...f.recipe, updatedAt: 'changed clock' },
      '1.2.3',
      variants.reverse(),
    );
    assert.equal(recordSourceIssue(f.store, 'customer', 'recipe', error).unchanged, true);
    assert.equal(
      recordSourceIssue(f.store, 'customer', 'recipe', { code: 'NETWORK_TIMEOUT' }).issue.class,
      'unclassified',
    );
  } finally {
    deterministicSourceCodes.delete('SOURCE_VERSION_CONFLICT');
    f.store.close();
  }
});

test('successful source read retains a manual promotion made during discovery', async (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  const queued = f.worker.queueDiscovery('customer', 'recipe', { scheduled: true }, 'automatic');
  f.c.discover = async () => {
    const manual = f.worker.queueDiscovery('customer', 'recipe', {}, 'operator');
    assert.equal(manual.id, queued.id);
    return { version: '1.2.3' };
  };
  await f.worker.run(queued);
  const completed = f.store.get('job', queued.id);
  assert.equal(completed.status, 'succeeded');
  assert.equal(completed.payload.scheduled, false);
});

test('manual check promotes an already queued scheduled check to a reportable job', async () => {
  const f = fixture();
  try {
    const queued = f.worker.queueDiscovery('customer', 'recipe', { scheduled: true }, 'automatic');
    const manual = f.worker.queueDiscovery('customer', 'recipe', {}, 'operator');
    assert.equal(manual.id, queued.id);
    assert.equal(manual.payload.scheduled, false);
    await f.worker.tick();
    assert.equal(f.store.get('job', queued.id).status, 'failed');
  } finally {
    f.store.close();
  }
});

test('repeat source checks remain visible while running without accumulating unchanged failures', async () => {
  const f = fixture();
  let finish;
  try {
    await f.check();
    const history = f.store.all('job').length,
      discover = f.c.discover.bind(f.c);
    f.c.discover = async (...args) => {
      await new Promise((resolve) => (finish = resolve));
      return discover(...args);
    };
    const check = f.worker.queueDiscovery('customer', 'recipe', { scheduled: true }, 'automatic'),
      running = f.worker.tick();
    // Wait until the source read has started, without a timing-dependent sleep.
    while (!finish) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.store.get('job', check.id, 'customer').status, 'running');
    assert.equal(f.store.all('job', 'other-customer').length, 0);
    finish();
    await running;
    assert.equal(f.store.get('job', check.id, 'customer'), null);
    assert.equal(f.store.all('job').length, history);
  } finally {
    finish?.();
    f.store.close();
  }
});

test('a manual request during a repeat source read retains its reportable outcome', async () => {
  const f = fixture(),
    started = Promise.withResolvers(),
    paused = Promise.withResolvers();
  let running;
  try {
    await f.check();
    const history = f.store.all('job').length,
      discover = f.c.discover.bind(f.c);
    f.c.discover = async (...args) => {
      started.resolve();
      await paused.promise;
      return discover(...args);
    };
    const scheduled = f.worker.queueDiscovery(
      'customer',
      'recipe',
      { scheduled: true },
      'automatic',
    );
    running = f.worker.tick();
    await started.promise;
    const manual = f.worker.queueDiscovery('customer', 'recipe', {}, 'operator');
    assert.equal(manual.id, scheduled.id);
    paused.resolve();
    await running;
    assert.equal(f.store.get('job', manual.id).status, 'failed');
    assert.equal(f.store.get('job', manual.id).payload.scheduled, false);
    assert.equal(f.store.all('job').length, history + 1);
  } finally {
    paused.resolve();
    await running;
    f.store.close();
  }
});

test('issue evidence and dismissal persist when the store is reopened and are customer-scoped', () => {
  const path = join(tempDir('source-issue-restart-'), 'db.sqlite');
  const now = () =>
    Date.parse('2026-10-10T12:00:00Z') +
    Number(process.env.SOURCE_CLOCK_SHIFT_DAYS || 0) * 86400000;
  let store = new Store(path, { now });
  const error = {
    code: 'NO_COMPATIBLE_VARIANT',
    message: 'No installer',
    sourceEvidence: discoveryEvidence(
      { source: 'winget', wingetId: 'Fixture.Restart' },
      '1.2.3',
      [],
    ),
  };
  try {
    const recorded = recordSourceIssue(store, 'customer', 'profile', error, { exhausted: true });
    dismissSourceIssue(
      store,
      'customer',
      'profile',
      { fingerprint: recorded.issue.fingerprint },
      'operator',
    );
    store.close();
    store = new Store(path, { now });
    assert.equal(
      recordSourceIssue(store, 'customer', 'profile', error, { exhausted: true }).unchanged,
      true,
    );
    assert.ok(store.get('sourceIssue', 'customer:profile').dismissedAt);
    assert.throws(
      () =>
        dismissSourceIssue(
          store,
          'other',
          'profile',
          { fingerprint: recorded.issue.fingerprint },
          'operator',
        ),
      { status: 404 },
    );
  } finally {
    store.close();
  }
});

test('a release queues one durable plain check per eligible issue across store and worker restarts', async (t) => {
  const now = () => Date.parse('2026-12-22T12:00:00Z');
  const dir = tempDir('release-source-recheck-');
  const db = join(dir, 'db.sqlite');
  let store = new Store(db, { now });
  t.after(() => store.close());
  const newWorker = () =>
    new Worker(store, {}, resolve('.'), dir, async () => assert.fail('Unexpected packaging call'), {
      now,
    });
  let worker = newWorker();
  store.put('tenant', { id: 'customer', directoryId: '' });
  for (const [id, settings] of Object.entries({
    decision: {},
    configuration: {},
    dismissed: {},
    paused: { paused: true },
    disabled: { enabled: false },
    transient: {},
  })) {
    store.put('recipe', {
      id,
      tenantId: 'customer',
      name: id,
      source: 'winget',
      wingetId: 'Fixture.' + id,
      architecture: 'x64',
    });
    store.put('subscription', {
      id: 'customer:' + id,
      tenantId: 'customer',
      recipeId: id,
      enabled: true,
      ...settings,
    });
    store.put('sourceIssue', {
      id: 'customer:' + id,
      tenantId: 'customer',
      recipeId: id,
      class:
        id === 'transient' ? 'transient' : id === 'configuration' ? 'configuration' : 'decision',
      code: id === 'configuration' ? 'SOURCE_CONFIGURATION' : 'NO_COMPATIBLE_VARIANT',
      firstSeenAt: '2026-12-17T00:00:00Z',
      fingerprint: id.padEnd(64, '0'),
      recheckVersion: '0.56.0',
      ...(id === 'dismissed' ? { dismissedAt: '2026-12-18T00:00:00Z' } : {}),
    });
  }
  const heal = (version, locked = false) =>
    healSourceFailures(store, {
      now,
      state: worker.sourceHealState,
      version,
      locked,
      queueVersionCheck: (...args) => worker.queueSourceVersionCheck(...args),
    });
  const queued = () => store.all('job').filter((job) => job.status === 'queued');
  await heal('0.56.1', true);
  assert.equal(queued().length, 0);
  await heal('0.56.1');
  assert.deepEqual(
    queued()
      .map((job) => job.payload.recipeId)
      .sort(),
    ['configuration', 'decision'],
  );
  assert.equal(worker.sourceChecks.length, 0, 'admission is durable before stamping the issue');
  for (const job of queued()) {
    assert.equal(job.origin, 'automatic');
    assert.equal(job.payload.scheduled, true);
    assert.equal(job.payload.buildAfterDiscovery, undefined);
    assert.equal(
      store.get('sourceIssue', 'customer:' + job.payload.recipeId).recheckVersion,
      '0.56.1',
    );
  }
  for (const id of ['dismissed', 'paused', 'disabled', 'transient'])
    assert.equal(store.get('sourceIssue', 'customer:' + id).recheckVersion, '0.56.0');
  worker.catalogue = {
    discover: async () => {
      throw Object.assign(Error('Still unavailable'), { code: 'SOURCE_CONFIGURATION' });
    },
  };
  const expected = store.get('sourceIssue', 'customer:decision');
  await worker.run(queued().find((job) => job.payload.recipeId === 'decision'));
  assert.deepEqual(
    store.get('sourceIssue', expected.id),
    expected,
    'a failed release check preserves the issue',
  );
  worker.catalogue.discover = async () => ({ version: '2.0', type: 'msi', architecture: 'x64' });
  await worker.run(queued().find((job) => job.payload.recipeId === 'configuration'));
  assert.equal(store.get('sourceIssue', 'customer:configuration'), null);
  store.close();
  store = new Store(db, { now });
  worker = newWorker();
  await heal('0.56.1');
  assert.equal(queued().length, 0);
  worker = newWorker();
  await heal('0.57.0');
  assert.deepEqual(
    queued().map((job) => job.payload.recipeId),
    ['decision'],
  );
});

function recheckFixture(t, count = 1) {
  let time = Date.parse('2026-12-22T12:00:00Z');
  const now = () => time;
  const dir = tempDir('release-source-recheck-');
  const store = new Store(join(dir, 'db.sqlite'), { now });
  t.after(() => store.close());
  const worker = new Worker(
    store,
    {},
    resolve('.'),
    dir,
    async () => assert.fail('Unexpected packaging call'),
    { now },
  );
  store.put('tenant', { id: 'customer', directoryId: '' });
  for (let i = 0; i < count; i++) {
    const id = 'profile-' + i;
    store.put('recipe', {
      id,
      tenantId: 'customer',
      name: id,
      source: 'winget',
      wingetId: 'Fixture.' + id,
      architecture: 'x64',
    });
    store.put('subscription', {
      id: 'customer:' + id,
      tenantId: 'customer',
      recipeId: id,
      enabled: true,
    });
    store.put('sourceIssue', {
      id: 'customer:' + id,
      tenantId: 'customer',
      recipeId: id,
      class: 'decision',
      code: 'NO_COMPATIBLE_VARIANT',
      firstSeenAt: '2026-12-17T00:00:00Z',
      fingerprint: String(i).padEnd(64, '0'),
    });
  }
  return {
    store,
    worker,
    now,
    advance: (ms) => {
      time += ms;
    },
    heal: () =>
      healSourceFailures(store, {
        now,
        state: worker.sourceHealState,
        version: '0.57.0',
        queueVersionCheck: (...args) => worker.queueSourceVersionCheck(...args),
      }),
    jobs: () => store.all('job'),
  };
}

test('an operator check that joins a running release recheck completes as an ordinary check', async (t) => {
  const f = recheckFixture(t);
  await f.heal();
  const [job] = f.jobs();
  f.worker.catalogue = {
    discover: async () => {
      const joined = f.worker.queueDiscovery('customer', 'profile-0', {}, 'operator');
      assert.equal(joined.id, job.id);
      return { version: '2.0', type: 'msi', architecture: 'x64' };
    },
  };
  await f.worker.run(job);
  const done = f.store.get('job', job.id, 'customer');
  assert.equal(done.status, 'succeeded');
  assert.equal(done.payload.platformSourceRecheck, undefined);
  assert.equal(done.payload.scheduled, false);
  assert.equal(f.store.get('release', 'customer:profile-0').version, '2.0');
  assert.equal(f.store.get('sourceIssue', 'customer:profile-0'), null);
});

test('an operator check keeps its own failure when it joins a running release recheck', async (t) => {
  const f = recheckFixture(t);
  await f.heal();
  const [job] = f.jobs();
  f.worker.catalogue = {
    discover: async () => {
      f.worker.queueDiscovery('customer', 'profile-0', {}, 'operator');
      throw Object.assign(Error('No installer fits'), { code: 'NO_COMPATIBLE_VARIANT' });
    },
  };
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id, 'customer').status, 'failed');
});

test('a failed release recheck never retries, alerts or revives a dismissed issue', async (t) => {
  for (const [name, error, during] of [
    ['the same finding', { code: 'NO_COMPATIBLE_VARIANT', details: { rejectedVariants: [] } }],
    ['an interruption', { code: 'UPSTREAM_TIMEOUT', requestSent: true }],
    [
      'a dismissal during the read',
      { code: 'NO_COMPATIBLE_VARIANT', details: { rejectedVariants: [] } },
      (f) =>
        dismissSourceIssue(
          f.store,
          'customer',
          'profile-0',
          { fingerprint: f.store.get('sourceIssue', 'customer:profile-0').fingerprint },
          'operator',
        ),
    ],
  ]) {
    const f = recheckFixture(t);
    await f.heal();
    const [job] = f.jobs();
    let before;
    f.worker.catalogue = {
      discover: async () => {
        during?.(f);
        before = f.store.get('sourceIssue', 'customer:profile-0');
        throw Object.assign(Error('Check failed'), error);
      },
    };
    await f.worker.run(job);
    const done = f.store.get('job', job.id, 'customer');
    assert.equal(done.status, 'cancelled', name);
    assert.equal(done.retry, undefined, name);
    assert.equal(done.notBefore, undefined, name);
    const { details, updatedAt, ...after } = f.store.get('sourceIssue', 'customer:profile-0');
    const { updatedAt: _, ...unchanged } = before;
    assert.deepEqual(after, unchanged, name);
    // The same finding explains itself with what this version recorded.
    assert.deepEqual(details, name === 'the same finding' ? error.details : undefined, name);
    assert.equal(f.jobs().length, 1, name);
  }
});

test('a release recheck shows details, evidence and fingerprint of one observation', async (t) => {
  const f = recheckFixture(t);
  const id = 'customer:profile-0';
  const recipe = f.store.get('recipe', 'profile-0');
  const finding = (type) => ({
    code: 'NO_COMPATIBLE_VARIANT',
    details: { rejectedVariants: [{ type, mismatches: [] }] },
    sourceEvidence: discoveryEvidence(recipe, '1.2.3', [{ version: '1.2.3', type }]),
  });
  const discover = (error) => async () => {
    throw Object.assign(Error('No installer fits'), error);
  };
  const before = f.store.put('sourceIssue', {
    ...f.store.get('sourceIssue', id),
    evidence: finding('msi').sourceEvidence,
    details: finding('msi').details,
  });
  await f.heal();
  // Details alone would describe installers that the saved evidence does not contain.
  const { sourceEvidence, ...detailsOnly } = finding('exe');
  f.worker.catalogue = { discover: discover(detailsOnly) };
  const [job] = f.jobs();
  await f.worker.run(job);
  assert.deepEqual(f.store.get('sourceIssue', id).details, before.details);

  f.store.put('job', { ...job, status: 'queued' });
  f.worker.catalogue = { discover: discover(finding('exe')) };
  await f.worker.run(f.store.get('job', job.id));
  const shown = f.store.get('sourceIssue', id);
  assert.deepEqual(shown.details, finding('exe').details);
  assert.deepEqual(shown.evidence, JSON.parse(JSON.stringify(sourceEvidence)));
  assert.notEqual(shown.fingerprint, before.fingerprint);
  assert.equal(shown.occurrences, before.occurrences);

  dismissSourceIssue(
    f.store,
    'customer',
    'profile-0',
    { fingerprint: shown.fingerprint },
    'operator',
  );
  await f.worker.run(f.worker.queueDiscovery('customer', 'profile-0', {}, 'operator'));
  const checked = f.store.get('sourceIssue', id);
  assert.equal(checked.occurrences, 1, 'the ordinary check was recorded');
  assert.equal(checked.fingerprint, shown.fingerprint);
  assert.ok(checked.dismissedAt, 'an identical check keeps the dismissal');
});

test('repeated service stops end a release recheck without an alert', async (t) => {
  const f = recheckFixture(t);
  await f.heal();
  const issue = f.store.get('sourceIssue', 'customer:profile-0');
  for (let stop = 1; stop <= 4; stop++) {
    const [job] = f.jobs();
    assert.equal(job.status, 'queued');
    f.store.put('job', { ...job, status: 'running' });
    f.worker.recover();
  }
  assert.equal(f.jobs()[0].status, 'cancelled');
  assert.deepEqual(f.store.get('sourceIssue', issue.id), issue);
});

test('release rechecks read the job history once and spread over several passes', async (t) => {
  const f = recheckFixture(t, 45);
  let reads = 0;
  const all = f.store.all;
  f.store.all = function (kind, ...args) {
    if (kind === 'job') reads++;
    return all.call(this, kind, ...args);
  };
  await f.heal();
  assert.ok(reads <= 2, 'one read for recovery and one for the rechecks, not one per issue');
  assert.equal(f.jobs().length, 20);
  for (const total of [40, 45, 45]) {
    f.advance(5 * 60000);
    await f.heal();
    assert.equal(f.jobs().length, total);
  }
});
