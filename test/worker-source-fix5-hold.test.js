import test from 'node:test';
import assert from 'node:assert/strict';
import { jobNeedsAttention } from '../server/attention.js';
import { SourceFailureError } from '../server/source-failures.js';
import { UpstreamClient } from '../server/upstream.js';
import { fixture0451 } from './source-fix4-fixture.js';

for (const payload of [
  { buildAfterDiscovery: true },
  { guidedId: 'guided-1' },
  { campaignId: 'camp-1' },
  { managedCampaign: true },
  { mspBulkTargetId: 'bulk-target' },
])
  test(`FIX5 F4 ${Object.keys(payload)[0]} host deferral is ordinary work and never an occurrence`, async (t) => {
    const f = fixture0451(t, 'uncoded', { jobs: false });
    f.fail(
      () =>
        new SourceFailureError('Manifest source returned HTTP 429.', {
          code: 'UPSTREAM_HTTP',
          httpStatus: 429,
          upstreamHost: 'cdn.example.test',
          retryAfterMs: 3600000,
        }),
    );
    await f.run();
    const issue = f.store.get('sourceIssue', 'customer:greenshot');
    assert.equal(issue.occurrences, 1);
    const until = f.worker.upstream.holdUntil('cdn.example.test');
    assert.ok(until > f.now());
    if (payload.guidedId) {
      f.store.put('deploymentFlow', {
        id: payload.guidedId,
        tenantId: 'customer',
        status: 'active',
      });
      f.worker.guidedDeployment = { guard() {} };
    }
    let reads = 0;
    f.worker.catalogue.discover = async () => {
      reads++;
      throw Error('Paused request');
    };
    const job = f.worker.enqueue(
      'discover',
      'customer',
      {
        recipeId: f.recipe.id,
        discoveryKey: f.key,
        ...payload,
      },
      'operator',
    );
    await f.worker.run(job);
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.code, 'UPSTREAM_ON_HOLD');
    assert.equal(reads, 0);
    assert.equal(jobNeedsAttention(failed), true);
    assert.doesNotMatch(failed.error, /Waiting to retry|\d{4}-\d{2}-\d{2}T/);
    assert.match(
      failed.error,
      payload.guidedId
        ? /Run that step again from its deployment workflow/
        : payload.managedCampaign || payload.mspBulkTargetId
          ? /Run that step again from Application sets/
          : /Retry from Jobs when it has passed/,
    );
    assert.deepEqual(failed.sourceHold, {
      host: 'cdn.example.test',
      until: new Date(until).toISOString(),
    });
    assert.deepEqual(f.store.get('sourceIssue', issue.id), issue);
    f.advance(6 * 60000);
    await f.heal();
    assert.deepEqual(f.store.get('sourceIssue', issue.id), issue);
  });

test('FIX6 a waiting client hold is not an occurrence; its exhausted plain check is owned once', async (t) => {
  const f = fixture0451(t, 'uncoded', { jobs: false });
  let calls = 0;
  const upstream = new UpstreamClient({
    now: f.now,
    fetch: async () => {
      calls++;
      return new Response('{}');
    },
  });
  f.worker.upstream = upstream;
  upstream.hold('metadata.example.test', 3600000);
  f.worker.catalogue.discover = () => upstream.read('https://metadata.example.test/manifest');
  const job = f.worker.queueDiscovery('customer', f.recipe.id, {}, 'operator');
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  assert.equal(waiting.retry.state, 'waiting');
  assert.equal(f.store.all('sourceIssue').length, 0);
  // Exhaustion requires a continuing hold, not pickup latency after an expired hold.
  f.advance(6 * 3600000 + 1);
  upstream.hold('metadata.example.test', 3600000);
  await f.worker.run(waiting);
  assert.equal(calls, 0);
  const failed = f.store.get('job', job.id);
  assert.equal(failed.sourceReadFailed, false);
  assert.equal(failed.sourceIssueId, 'customer:greenshot');
  assert.equal(jobNeedsAttention(failed), false);
  assert.equal(f.store.get('sourceIssue', failed.sourceIssueId).occurrences, 1);
  await f.heal();
  assert.equal(f.store.get('sourceIssue', failed.sourceIssueId).occurrences, 1);
  f.worker.catalogue.discover = async () => ({
    version: '1.3.324',
    type: 'exe',
    architecture: 'x64',
    uri: 'https://example.test/g.exe',
  });
  f.advance(86400000);
  await f.run();
  assert.equal(f.store.get('job', job.id).recoveryReason, 'laterSuccess');
});

test('FIX5 F4 a workflow deferred inside the client uses structured time and sends no request', async (t) => {
  const f = fixture0451(t, 'uncoded', { jobs: false });
  let calls = 0;
  const upstream = new UpstreamClient({
    now: f.now,
    fetch: async () => {
      calls++;
      return new Response('{}');
    },
  });
  upstream.hold('metadata.example.test', 3600000);
  f.worker.upstream = upstream;
  f.worker.catalogue.discover = () => upstream.read('https://metadata.example.test/manifest');
  const job = f.worker.enqueue(
    'discover',
    'customer',
    {
      recipeId: f.recipe.id,
      managedCampaign: true,
    },
    'operator',
  );
  await f.worker.run(job);
  const failed = f.store.get('job', job.id);
  assert.equal(calls, 0);
  assert.equal(failed.status, 'failed');
  assert.doesNotMatch(failed.error, /\d{4}-\d{2}-\d{2}T|Waiting to retry/);
  assert.deepEqual(failed.sourceHold, {
    host: 'metadata.example.test',
    until: new Date(f.now() + 3600000).toISOString(),
  });
  assert.equal(jobNeedsAttention(failed), true);
  assert.equal(f.store.all('sourceIssue').length, 0);
});

for (const path of ['preflight queue', 'execution hold'])
  test(`FIX6 ${path} records one exhausted check from the held condition at its deadline`, async (t) => {
    const f = fixture0451(t, 'uncoded', { jobs: false });
    f.fail(
      () =>
        new SourceFailureError('Real source HTTP 429.', {
          code: 'UPSTREAM_HTTP',
          httpStatus: 429,
          upstreamHost: 'cdn.example.test',
          retryAfterMs: 6 * 3600000,
        }),
    );
    await f.run();
    const issue = f.store.get('sourceIssue', 'customer:greenshot');
    assert.equal(issue.occurrences, 1);
    // The first check reads its deadline slot at due + 1 ms. The next hold outlasts its window.
    f.worker.upstream.hold('cdn.example.test', 6 * 3600000, {
      code: 'UPSTREAM_HTTP',
      httpStatus: 429,
    });
    let reads = 0;
    f.worker.catalogue.discover = async () => {
      reads++;
      throw Error('No deferred request');
    };
    let job =
      path === 'preflight queue'
        ? f.worker.queueDiscovery('customer', f.recipe.id, {}, 'operator')
        : f.worker.enqueue(
            'discover',
            'customer',
            { recipeId: f.recipe.id, discoveryKey: f.key },
            'operator',
          );
    if (path === 'execution hold') {
      await f.worker.run(job);
      job = f.store.get('job', job.id);
    }
    assert.equal(job.retry.state, 'waiting');
    f.advance(6 * 3600000 + 1);
    f.worker.upstream.hold('cdn.example.test', 3600000, {
      code: 'UPSTREAM_HTTP',
      httpStatus: 429,
    });
    await f.worker.run(job);
    const failed = f.store.get('job', job.id);
    assert.equal(reads, 0);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.sourceReadFailed, false);
    assert.equal(failed.sourceIssueId, issue.id);
    assert.equal(jobNeedsAttention(failed), false);
    assert.equal(f.store.get('sourceIssue', issue.id).occurrences, 2);
    await f.heal();
    assert.equal(f.store.get('sourceIssue', issue.id).occurrences, 2);
  });

test('FIX5 F4 a later real failure replaces an automatic client hold deferral', async (t) => {
  const f = fixture0451(t, 'uncoded', { jobs: false });
  let calls = 0;
  const upstream = new UpstreamClient({
    now: f.now,
    fetch: async () => {
      calls++;
      return new Response('{}', { status: 401 });
    },
  });
  f.worker.upstream = upstream;
  upstream.hold('metadata.example.test', 3600000);
  f.worker.catalogue.discover = () => upstream.read('https://metadata.example.test/manifest');
  const job = f.worker.queueDiscovery('customer', f.recipe.id, {}, 'operator');
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  assert.equal(waiting.retry.state, 'waiting');
  assert.doesNotMatch(waiting.error, /\d{4}-\d{2}-\d{2}T/);
  assert.equal(waiting.sourceHold.host, 'metadata.example.test');
  f.advance(Date.parse(waiting.notBefore) - f.now() + 1);
  const legacyWaiting = f.store.put('job', {
    ...waiting,
    sourceHold: { host: 'metadata.example.test', until: waiting.retry.retryAfterUntil },
  });
  await f.worker.run(legacyWaiting);
  const failed = f.store.get('job', job.id);
  assert.equal(calls, 1);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'UPSTREAM_HTTP');
  assert.match(failed.error, /401/);
  assert.equal(failed.sourceHold, undefined);
  assert.equal(failed.sourceReadFailed, true);
});
