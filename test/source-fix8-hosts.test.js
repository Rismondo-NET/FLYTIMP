import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recordSourceIssue,
  sourceIssueVisible,
  dismissSourceIssue,
} from '../server/source-issues.js';
import { discoveryKey } from '../server/domain.js';
import { lifecycleFixture, day } from './source-fix6-fixture.js';

function record(f, recipe, id, facts, tenantId = 'customer') {
  const at = new Date(f.now()).toISOString();
  const job = f.store.put('job', {
    id,
    tenantId,
    kind: 'discover',
    status: 'failed',
    code: facts.code,
    sourceFailure: facts,
    sourceReadFailed: true,
    createdAt: at,
    finishedAt: at,
    payload: { recipeId: recipe.id, discoveryKey: discoveryKey(recipe), scheduled: true },
    retry: { state: 'exhausted', firstFailedAt: at },
  });
  return recordSourceIssue(f.store, tenantId, recipe.id, facts, { job, exhausted: true });
}
const network = { code: 'UPSTREAM_NETWORK', message: 'Unable to connect to the remote server' };
const http = {
  code: 'UPSTREAM_HTTP',
  httpStatus: 503,
  upstreamHost: 'vendor.example.test',
  message: 'The remote server returned an error: (503) Server Unavailable.',
};

for (const hostFirst of [false, true])
  test(`FIX8 x10 six alternating nights starting ${hostFirst ? 'with' : 'without'} host accumulate one issue`, (t) => {
    const f = lifecycleFixture(t);
    const recipe = f.store.put('recipe', {
      ...f.add('eg'),
      source: 'evergreen',
      evergreenName: 'Fixture',
    });
    const start = f.now();
    let first;
    for (let night = 0; night < 6; night++) {
      f.setTime(start + night * day);
      const facts = Boolean(night % 2) === hostFirst ? network : http;
      const result = record(f, recipe, 'night-' + night, facts);
      const issue = result.issue;
      first ||= issue;
      assert.equal(f.store.all('sourceIssue').length, 1);
      assert.equal(issue.occurrences, night + 1);
      assert.equal(issue.scheduledOccurrences, night + 1);
      assert.equal(issue.firstSeenAt, first.firstSeenAt);
      assert.equal(issue.cause, first.cause);
      assert.equal(issue.fingerprint, first.fingerprint);
      assert.equal(result.unchanged, night > 0);
      assert.equal(issue.host, hostFirst || night > 0 ? 'vendor.example.test' : undefined);
      assert.equal(issue.message, facts.message);
      assert.equal(sourceIssueVisible(issue, f.now() + 20 * 3600000), night >= 1);
      assert.ok(f.store.all('job').every((j) => j.status === 'failed' && !j.recoveryReason));
    }
  });

test('FIX8 missing host joins and adopts additively while known different hosts and classes reset', (t) => {
  const f = lifecycleFixture(t);
  const recipe = f.store.put('recipe', {
    ...f.add('eg'),
    source: 'evergreen',
    evergreenName: 'Fixture',
  });
  const first = record(f, recipe, 'first', network).issue;
  dismissSourceIssue(
    f.store,
    'customer',
    recipe.id,
    { fingerprint: first.fingerprint },
    'operator',
  );
  const dismissedAt = f.store.get('sourceIssue', first.id).dismissedAt;
  f.advance(day);
  const adopted = record(f, recipe, 'known-a', http).issue;
  assert.equal(adopted.host, 'vendor.example.test');
  assert.equal(adopted.fingerprint, first.fingerprint);
  assert.equal(adopted.dismissedAt, dismissedAt);
  f.advance(day);
  const missing = record(f, recipe, 'missing', network).issue;
  assert.equal(
    missing.host,
    'vendor.example.test',
    'a missing observation must not erase the adopted host',
  );
  assert.equal(missing.occurrences, 3);
  const other = record(f, recipe, 'known-b', { ...http, upstreamHost: 'other.example.test' }).issue;
  assert.equal(other.host, 'other.example.test');
  assert.notEqual(other.fingerprint, first.fingerprint);
  assert.equal(other.occurrences, 1);
  assert.equal(other.dismissedAt, undefined);
  const rate = record(f, recipe, 'different-class', { ...http, httpStatus: 429 }).issue;
  assert.equal(rate.class, 'rate-limited');
  assert.notEqual(rate.fingerprint, other.fingerprint);
  assert.equal(rate.occurrences, 1);
});

test('FIX8 hostless conditions remain separate across profiles and customers', (t) => {
  const f = lifecycleFixture(t);
  const a = f.store.put('recipe', {
    ...f.add('a'),
    source: 'evergreen',
    evergreenName: 'FixtureA',
  });
  const b = f.store.put('recipe', {
    ...f.add('b'),
    source: 'evergreen',
    evergreenName: 'FixtureB',
  });
  const c = f.store.put('recipe', {
    ...a,
    id: 'c',
    tenantId: 'other',
    source: 'evergreen',
    evergreenName: 'FixtureA',
  });
  const first = record(f, a, 'a1', http).issue;
  record(f, b, 'b1', network);
  record(f, c, 'c1', network, 'other');
  f.advance(day);
  const next = record(f, a, 'a2', network).issue;
  assert.equal(next.fingerprint, first.fingerprint);
  assert.equal(next.occurrences, 2);
  assert.equal(f.store.all('sourceIssue').length, 3);
  assert.equal(f.store.get('sourceIssue', 'customer:b').occurrences, 1);
  assert.equal(f.store.get('sourceIssue', 'other:c').occurrences, 1);
});
