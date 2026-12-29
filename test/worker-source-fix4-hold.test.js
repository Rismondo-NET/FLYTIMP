import test from 'node:test';
import assert from 'node:assert/strict';
import { SourceFailureError } from '../server/source-failures.js';
import { discoveryKey } from '../server/domain.js';
import { jobNeedsAttention } from '../server/attention.js';
import { fixture0451, day } from './source-fix4-fixture.js';

test('FIX4 F6 repro5 build prevented by host hold explains operator retry and stored time', async (t) => {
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
  const job = await f.run();
  assert.equal(job.retry.state, 'exhausted');
  const until = f.worker.upstream.holdUntil('cdn.example.test');
  assert.ok(until > f.now());
  const promoted = f.worker.queueDiscovery(
    'customer',
    'greenshot',
    { buildAfterDiscovery: true },
    'operator',
  );
  assert.notEqual(promoted.id, job.id);
  let reads = 0;
  f.worker.catalogue.discover = async () => {
    reads++;
    throw Error('must not request a paused host');
  };
  await f.worker.run(promoted);
  const failed = f.store.get('job', promoted.id);
  assert.equal(failed.status, 'failed');
  assert.equal(reads, 0);
  assert.match(failed.error, /is paused/);
  assert.equal(failed.sourceHold.until, new Date(until).toISOString());
  assert.match(failed.error, /Retry from Jobs when it has passed/i);
  assert.doesNotMatch(failed.error, /Waiting to retry/i);
  assert.equal(failed.retry, undefined);
  assert.equal(jobNeedsAttention(failed), true);
});
