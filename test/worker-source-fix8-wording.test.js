import test from 'node:test';
import assert from 'node:assert/strict';
import { lifecycleFixture } from './source-fix6-fixture.js';

for (const [real, display] of [
  ['Upstream could not be reached', 'Upstream could not be reached.'],
  ['Source returned HTTP 503.', 'Source returned HTTP 503.'],
  ['Connection reset!', 'Connection reset!'],
  ['Source unavailable?', 'Source unavailable?'],
])
  test(`FIX8 hold-ended display separates the real error sentence: ${real}`, (t) => {
    const f = lifecycleFixture(t);
    const job = {
      sourceReadFailed: true,
      retry: { lastError: real },
      sourceFailure: { code: 'ECONNRESET', summary: real },
    };
    const before = structuredClone(job);
    assert.equal(
      f.worker.discoveryHoldEndedMessage({}, job),
      `${display} The host was then paused until the retry window ended.`,
    );
    assert.deepEqual(
      job,
      before,
      'display composition must leave stored failure text and facts alone',
    );
  });
