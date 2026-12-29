import test from 'node:test';
import assert from 'node:assert/strict';
import { SourceFailureError } from '../server/source-failures.js';
import { discoveryKey } from '../server/domain.js';
import { jobNeedsAttention } from '../server/attention.js';
import { fixture0451, day } from './source-fix4-fixture.js';

test('FIX4 F5 repro5 real retry success retains earlier error only in retry history', async (t) => {
  const f = fixture0451(t, 'uncoded', { jobs: false });
  f.fail(
    () =>
      new SourceFailureError('Manifest source returned HTTP 429.', {
        code: 'UPSTREAM_HTTP',
        httpStatus: 429,
        upstreamHost: 'cdn.example.test',
      }),
  );
  const job = f.worker.queueDiscovery('customer', 'greenshot', { scheduled: true }, 'automatic');
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  assert.equal(waiting.retry.state, 'waiting');
  f.advance(Date.parse(waiting.notBefore) - f.now() + 1);
  f.fail(null);
  await f.worker.run(waiting);
  const succeeded = f.store.get('job', job.id);
  assert.equal(succeeded.status, 'succeeded');
  assert.equal(succeeded.error, undefined);
  assert.equal(succeeded.retry.lastError, waiting.retry.lastError);
  assert.equal(succeeded.retry.state, 'recovered');
  assert.equal(succeeded.retry.attempts, waiting.retry.attempts);
});
