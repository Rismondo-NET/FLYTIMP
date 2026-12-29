import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { discoveryKey } from '../server/domain.js';
import { UpstreamClient } from '../server/upstream.js';
import { SourceFailureError } from '../server/source-failures.js';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';

const epoch =
  Date.parse('2026-10-10T12:00:00Z') + Number(process.env.SOURCE_CLOCK_SHIFT_DAYS || 0) * 86400000;
const minutes = (n) => n * 60000;
function fixture(random = () => 0) {
  let time = epoch;
  const now = () => time,
    dir = tempDir('worker-source-lifecycle-'),
    store = new Store(join(dir, 'db.sqlite'), { now }),
    upstream = new UpstreamClient({ now, random, sleep: async () => {} }),
    worker = new Worker(store, {}, resolve('.'), dir, async () => ({}), { now, random, upstream });
  store.put('tenant', { id: 'customer' });
  const recipe = store.put('recipe', {
    id: 'profile',
    tenantId: 'customer',
    name: 'Fixture',
    source: 'winget',
    wingetId: 'Fixture.Source',
    architecture: 'x64',
    filters: {},
  });
  let failure,
    syncs = 0;
  worker.catalogue = {
    discover: async () => {
      if (failure) throw failure;
      return {
        version: '1.2.3',
        type: 'msi',
        architecture: 'x64',
        uri: 'https://example.test/setup.msi',
      };
    },
    sync: async () => {
      syncs++;
    },
    sources: { winget: { updatedAt: new Date(epoch).toISOString() } },
  };
  return {
    store,
    worker,
    upstream,
    recipe,
    now,
    advance: (ms) => {
      time += ms;
    },
    fail: (error) => {
      failure = error;
    },
    syncs: () => syncs,
    queued: (payload = {}) => worker.queueDiscovery('customer', recipe.id, payload, 'operator'),
    get: (id) => store.get('job', id, 'customer'),
  };
}
const limited = (ms = minutes(40)) =>
  new SourceFailureError('Manifest source returned HTTP 429', {
    code: 'UPSTREAM_HTTP',
    httpStatus: 429,
    retryAfterMs: ms,
    host: 'example.test',
  });
test('a failed catalogue sync is attempted once and cannot repeat on the content retry', async () => {
  const f = fixture();
  let syncs = 0;
  try {
    f.fail(
      new SourceFailureError('No candidates', {
        code: 'NO_COMPATIBLE_VARIANT',
        sourceEvidence: { variants: [] },
      }),
    );
    f.worker.catalogue.sync = async () => {
      syncs++;
      throw new SourceFailureError('Connection reset during sync', { code: 'ECONNRESET' });
    };
    const job = f.queued();
    await f.worker.run(job);
    f.advance(minutes(5));
    await f.worker.run(f.get(job.id));
    f.advance(minutes(61));
    await f.worker.run(f.get(job.id));
    assert.equal(syncs, 1);
    assert.equal(f.get(job.id).status, 'failed');
  } finally {
    f.store.close();
  }
});
test('scheduled bridge discovery honours a known host hold before making a source call', async () => {
  const f = fixture();
  let reads = 0;
  try {
    f.worker.catalogue = undefined;
    f.worker.runner = async () => {
      reads++;
      throw limited();
    };
    const first = f.queued();
    await f.worker.run(first);
    const second = f.worker.enqueue(
      'discover',
      'customer',
      {
        recipeId: f.recipe.id,
        discoveryKey: discoveryKey(f.recipe),
        scheduled: true,
      },
      'automatic',
    );
    await f.worker.run(second);
    assert.equal(reads, 1);
    assert.equal(f.get(second.id).status, 'queued');
    assert.equal(f.get(second.id).retry.attempts, 0);
    assert.ok(Date.parse(f.get(second.id).notBefore) >= epoch + minutes(40));
  } finally {
    f.store.close();
  }
});
test('a verified source followed by failed automatic deployment work remains a job attention item', async () => {
  const f = fixture();
  try {
    f.store.put('tenant', { id: 'customer', directoryId: 'directory' });
    f.store.put('subscription', {
      id: 'customer:profile',
      tenantId: 'customer',
      recipeId: 'profile',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
    });
    f.worker.automaticTargets = async () => {
      throw new SourceFailureError('Graph permission refused', {
        code: 'UPSTREAM_HTTP',
        httpStatus: 403,
      });
    };
    const job = f.queued();
    await f.worker.run(job);
    assert.equal(f.store.get('release', 'customer:profile').version, '1.2.3');
    assert.equal(f.get(job.id).status, 'failed');
    assert.equal(f.get(job.id).sourceIssueId, undefined);
    assert.notEqual(f.get(job.id).retry?.state, 'waiting');
    assert.equal(f.store.all('sourceIssue').length, 0);
    f.advance(1000);
    const retry = f.queued({ retryOf: job.id });
    await f.worker.run(retry);
    assert.equal(f.get(job.id).status, 'failed');
    assert.equal(f.get(retry.id).status, 'failed');
    f.worker.automaticTargets = async () => [
      { published: { id: 'confirmed', appId: 'application' } },
    ];
    f.worker.catchUpAssignments = () => [];
    f.advance(1000);
    const successfulRetry = f.queued({ retryOf: retry.id });
    await f.worker.run(successfulRetry);
    assert.equal(f.get(successfulRetry.id).status, 'succeeded');
    assert.equal(f.get(job.id).status, 'recovered');
    assert.equal(f.get(retry.id).status, 'recovered');
  } finally {
    f.store.close();
  }
});

test('a restarted source read clears its earlier verification marker before a new source failure', async () => {
  const f = fixture();
  try {
    const job = f.queued();
    f.store.put('job', {
      ...job,
      status: 'running',
      sourceVerifiedAt: new Date(epoch).toISOString(),
    });
    f.worker.recover();
    f.fail(
      new SourceFailureError('Installer choice needs review', { code: 'NO_COMPATIBLE_VARIANT' }),
    );
    await f.worker.run(f.get(job.id));
    assert.equal(f.get(job.id).sourceVerifiedAt, undefined);
    assert.equal(f.get(job.id).status, 'failed');
    assert.equal(f.get(job.id).sourceIssueId, 'customer:profile');
  } finally {
    f.store.close();
  }
});

test('Corsair-shaped rate limit waits past hold with jitter, then succeeds without attention evidence', async () => {
  const f = fixture(() => 0.5);
  try {
    f.fail(limited());
    const job = f.queued({ scheduled: true });
    await f.worker.run(job);
    const waiting = f.get(job.id);
    assert.equal(waiting.status, 'queued');
    assert.equal(waiting.retry.state, 'waiting');
    assert.equal(waiting.retry.attempts, 1);
    assert.equal(waiting.retry.class, 'rate-limited');
    assert.equal(Date.parse(waiting.notBefore), epoch + minutes(44));
    assert.equal(f.upstream.holdUntil('example.test'), epoch + minutes(40));
    assert.equal(f.store.all('sourceIssue').length, 0);
    f.advance(minutes(44));
    f.fail(null);
    await f.worker.run(f.get(job.id));
    assert.equal(f.get(job.id).status, 'succeeded');
    assert.equal(f.get(job.id).retry.state, 'recovered');
  } finally {
    f.store.close();
  }
});

test('three discovery backoffs are 5, 15 and 45 minutes; fourth failed check exhausts one budget', async () => {
  const f = fixture();
  try {
    f.fail(new SourceFailureError('Connection reset', { code: 'ECONNRESET' }));
    const job = f.queued({ scheduled: true });
    for (const delay of [5, 15, 45]) {
      await f.worker.run(f.get(job.id));
      const waiting = f.get(job.id);
      assert.equal(waiting.status, 'queued');
      assert.equal(Date.parse(waiting.notBefore), f.now() + minutes(delay));
      f.advance(minutes(delay));
    }
    await f.worker.run(f.get(job.id));
    assert.equal(f.get(job.id).status, 'failed');
    assert.equal(f.get(job.id).retry.state, 'exhausted');
    assert.equal(f.get(job.id).retry.attempts, 4);
    const issue = f.store.get('sourceIssue', 'customer:profile');
    assert.equal(issue.class, 'transient');
    assert.equal(issue.occurrences, 1);
    assert.equal(f.get(job.id).sourceIssueId, issue.id);
  } finally {
    f.store.close();
  }
});

test('retry deadline prevents a six-hour hold from creating an unbounded loop and redacts lastError', async () => {
  const f = fixture();
  try {
    const error = limited(minutes(10));
    error.message = 'Bearer supersecret token=private ' + 'x'.repeat(400);
    f.fail(error);
    const job = f.queued();
    await f.worker.run(job);
    assert.equal(f.get(job.id).retry.deadline, new Date(epoch + minutes(360)).toISOString());
    assert.ok(f.get(job.id).retry.lastError.length <= 300);
    assert.doesNotMatch(f.get(job.id).retry.lastError, /supersecret|private/);
    f.advance(minutes(361));
    await f.worker.run(f.get(job.id));
    assert.equal(f.get(job.id).status, 'failed');
    assert.equal(f.get(job.id).retry.state, 'exhausted');
    assert.equal(f.get(job.id).notBefore, undefined);
    assert.equal(f.get(job.id).retry.attempts, 2, 'the valid stored slot makes one late read');
    assert.equal(f.upstream.holdUntil('example.test'), f.now() + minutes(10));
  } finally {
    f.store.close();
  }
});

test('an extended hold exhausts at its first due pickup without a source request', async () => {
  const f = fixture();
  try {
    f.fail(limited(minutes(10)));
    const first = f.queued();
    await f.worker.run(first);
    f.advance(minutes(5));
    f.upstream.hold('example.test', minutes(400));
    const waiting = f.get(first.id);
    const slot = waiting.retry.slotAt;
    f.advance(minutes(5) + 1);
    f.worker.catalogue.discover = async () => {
      assert.fail('An expired retry must not request the source');
    };
    await f.worker.tick();
    assert.equal(f.get(first.id).status, 'failed');
    assert.equal(f.get(first.id).retry.slotAt, slot);
    assert.equal(f.get(first.id).retry.attempts, waiting.retry.attempts);
    assert.equal(f.get(first.id).retry.state, 'exhausted');
    assert.equal(f.get(first.id).sourceIssueId, 'customer:profile');
  } finally {
    f.store.close();
  }
});

test('a new guided or campaign check during a known hold is never queued as an automatic retry', async () => {
  for (const payload of [
    { guidedId: 'flow' },
    { campaignId: 'campaign' },
    { mspBulkTargetId: 'target' },
  ]) {
    const f = fixture();
    try {
      f.store.put('deploymentFlow', { id: 'flow', tenantId: 'customer', status: 'active' });
      f.fail(limited(minutes(400)));
      const first = f.queued();
      await f.worker.run(first);
      assert.equal(f.get(first.id).status, 'failed');
      const next = f.queued(payload);
      assert.notEqual(next.retry?.state, 'waiting');
      await f.worker.run(next);
      assert.equal(f.get(next.id).status, 'failed');
    } finally {
      f.store.close();
    }
  }
});

test('VS Code-shaped zero candidates get one catalogue sync and retry; candidate decisions are immediate', async () => {
  const f = fixture();
  try {
    f.fail(
      new SourceFailureError('The source returned no candidates', {
        code: 'NO_COMPATIBLE_VARIANT',
        sourceEvidence: { variants: [] },
      }),
    );
    const job = f.queued({ scheduled: true });
    await f.worker.run(job);
    assert.equal(f.get(job.id).retry.class, 'upstream-content');
    assert.equal(f.get(job.id).status, 'queued');
    f.advance(minutes(5));
    await f.worker.run(f.get(job.id));
    assert.equal(f.syncs(), 1);
    assert.equal(f.get(job.id).status, 'failed');
    assert.equal(f.get(job.id).retry.state, 'exhausted');
    f.fail(
      new SourceFailureError('Installer filters reject the available candidates', {
        code: 'NO_COMPATIBLE_VARIANT',
        sourceEvidence: { variants: [{ type: 'msi', scope: 'user' }] },
      }),
    );
    const decision = f.queued();
    await f.worker.run(decision);
    assert.equal(f.get(decision.id).status, 'failed');
    assert.equal(f.store.get('sourceIssue', 'customer:profile').class, 'decision');
  } finally {
    f.store.close();
  }
});

test('catalogue sync obeys the existing one-hour guard before the one content retry', async () => {
  const f = fixture();
  try {
    f.worker.lastSyncAttempt = epoch;
    f.fail(
      new SourceFailureError('No candidates', {
        code: 'NO_COMPATIBLE_VARIANT',
        sourceEvidence: { variants: [] },
      }),
    );
    const job = f.queued();
    await f.worker.run(job);
    assert.equal(Date.parse(f.get(job.id).notBefore), epoch + minutes(60));
    assert.equal(f.syncs(), 0);
    f.advance(minutes(60));
    await f.worker.run(f.get(job.id));
    assert.equal(f.syncs(), 1);
    assert.equal(f.get(job.id).status, 'failed');
  } finally {
    f.store.close();
  }
});

test('guided, campaign and MSP bulk discoveries retain their workflow-owned terminal failures', async () => {
  for (const payload of [
    { guidedId: 'flow' },
    { campaignId: 'campaign' },
    { managedCampaign: true },
    { mspBulkTargetId: 'target' },
  ]) {
    const f = fixture();
    try {
      f.store.put('deploymentFlow', { id: 'flow', tenantId: 'customer', status: 'active' });
      f.store.put('campaign', { id: 'campaign', status: 'active' });
      f.fail(limited());
      const job = f.queued(payload);
      await f.worker.run(job);
      assert.equal(f.get(job.id).status, 'failed');
      assert.notEqual(f.get(job.id).retry?.state, 'waiting');
    } finally {
      f.store.close();
    }
  }
});

test('restart requeues only running discovery and keeps upload recovery behavior', () => {
  const f = fixture();
  try {
    f.store.put('job', { ...f.queued(), id: 'read', status: 'running' });
    f.store.put('job', {
      id: 'upload',
      tenantId: 'customer',
      kind: 'publish',
      payload: {},
      status: 'running',
    });
    f.worker.recover();
    assert.equal(f.get('read').status, 'queued');
    assert.equal(f.get('read').startedAt, undefined);
    assert.equal(f.get('upload').status, 'interrupted');
  } finally {
    f.store.close();
  }
});

test('0.45.2-shape Greenshot-shaped later discovery success recovers unrelated source-fact failures only for matching configuration', async () => {
  const f = fixture();
  try {
    const key = discoveryKey(f.recipe);
    for (const [id, config] of [
      ['closed', key],
      ['interrupted', key],
      ['obsolete', 'different'],
    ])
      f.store.put('job', {
        id,
        tenantId: 'customer',
        kind: 'discover',
        status: id === 'interrupted' ? 'interrupted' : 'failed',
        code: id === 'interrupted' ? undefined : 'ECONNRESET',
        payload: { recipeId: 'profile', discoveryKey: config },
        finishedAt: new Date(epoch - 1000).toISOString(),
        error: 'The underlying connection was closed: An unexpected error occurred on a send.',
      });
    const job = f.queued();
    await f.worker.run(job);
    for (const id of ['closed', 'interrupted']) {
      assert.equal(f.get(id).status, 'recovered');
      assert.equal(f.get(id).recoveryReason, 'laterSuccess');
      assert.equal(f.get(id).recoveredBy, job.id);
      assert.match(f.get(id).error, /connection was closed/);
    }
    assert.equal(f.get('obsolete').recoveryReason, 'configurationChanged');
  } finally {
    f.store.close();
  }
});

test('manual Check now clears a backoff but preserves an active host hold honestly', async () => {
  const f = fixture();
  try {
    f.fail(limited());
    const job = f.queued({ scheduled: true });
    await f.worker.run(job);
    const held = f.queued();
    assert.equal(held.id, job.id);
    assert.equal(held.retry.state, 'waiting');
    assert.ok(Date.parse(held.notBefore) >= epoch + minutes(40));
    assert.match(held.message, /limited|hold|retry/i);
    f.advance(minutes(41));
    const manual = f.queued();
    assert.equal(manual.notBefore, undefined);
  } finally {
    f.store.close();
  }
});

test('API manual retry carries retryOf and Check now response explains a hold', async () => {
  const now = () => epoch,
    application = createApplication({
      dataDir: tempDir('source-retry-api-'),
      password: 'Source retry test password',
      now,
      runner: async () => ({ version: '1.2.3', type: 'msi' }),
    }),
    { app, store, worker } = application,
    server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}/api`,
      login = await fetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'Source retry test password' }),
      }),
      auth = await login.json(),
      headers = {
        'Content-Type': 'application/json',
        cookie: login.headers.get('set-cookie').split(';')[0],
        'x-csrf-token': auth.csrf,
      },
      recipe = store.all('recipe', 'local')[0];
    worker.catalogue.discover = async () => {
      throw limited();
    };
    const failed = store.put('job', {
      id: 'old-discovery',
      tenantId: 'local',
      kind: 'discover',
      status: 'failed',
      payload: { recipeId: recipe.id, discoveryKey: discoveryKey(recipe) },
      code: 'UPSTREAM_HTTP',
    });
    const retry = await fetch(base + `/tenants/local/jobs/${failed.id}/retry`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    const queued = await retry.json();
    assert.equal(queued.payload.retryOf, failed.id);
    await worker.run(queued);
    const check = await fetch(base + `/tenants/local/recipes/${recipe.id}/discover`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    const held = await check.json();
    assert.equal(held.status, 'queued');
    assert.equal(held.retry.state, 'waiting');
    assert.match(held.message, /limited|hold|retry/i);
    for (const path of ['/tenants/local/state', '/tenants/local/jobs/activity', '/msp']) {
      const response = await fetch(base + path, { headers });
      const data = await response.json();
      const row = (data.job || data.jobs).find((j) => j.id === queued.id);
      assert.equal(row.needsAttention, false, path);
    }
    store.put('job', {
      ...store.get('job', queued.id),
      status: 'failed',
      retry: { ...held.retry, state: 'exhausted' },
      sourceIssueId: `local:${recipe.id}`,
    });
    const detail = await fetch(base + `/tenants/local/jobs/${queued.id}`, { headers });
    assert.equal((await detail.json()).needsAttention, false);
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
  }
});
