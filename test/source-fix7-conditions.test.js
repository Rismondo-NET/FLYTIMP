import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recordSourceIssue,
  dismissSourceIssue,
  sourceIssueVisible,
} from '../server/source-issues.js';
import { SourceFailureError } from '../server/source-failures.js';
import { discoveryKey } from '../server/domain.js';
import { fixture0451 } from './source-fix4-fixture.js';
import { day, lifecycleFixture, drain } from './source-fix6-fixture.js';

for (const pattern of ['msg', 'code'])
  for (const success of [false, true])
    test(`FIX7 x2 ${pattern} six nights ${success ? 'after success' : 'without success'} keep one outage`, async (t) => {
      const f = lifecycleFixture(t);
      f.add('outage');
      const start = f.now();
      if (success) {
        f.setTime(start - day);
        f.worker.queueDiscovery('customer', 'outage', { scheduled: true }, 'automatic');
        await drain(f);
      }
      let first;
      for (let night = 0; night < 6; night++) {
        f.setTime(start + night * day);
        f.upstream.origins.clear();
        f.setMode('outage', pattern === 'msg' ? 'network' : 'limited');
        const deferred = night % 2 === 1;
        const hold = () =>
          f.upstream.hold('raw.githubusercontent.com', 6 * 3600000, {
            code: 'UPSTREAM_HTTP',
            httpStatus: 429,
          });
        if (pattern === 'code' && deferred) hold();
        f.worker.queueDiscovery('customer', 'outage', { scheduled: true }, 'automatic');
        let ran = false;
        await drain(f, () => {
          if (deferred && (pattern === 'code' || ran)) hold();
          ran = true;
        });
        const issue = f.store.get('sourceIssue', 'customer:outage');
        first ||= issue;
        assert.equal(issue.occurrences, night + 1);
        assert.equal(issue.scheduledOccurrences, night + 1);
        assert.equal(issue.firstSeenAt, first.firstSeenAt);
        assert.equal(issue.cause, first.cause);
        assert.equal(issue.fingerprint, first.fingerprint);
        assert.equal(sourceIssueVisible(issue, start + night * day + 20 * 3600000), night >= 1);
        assert.ok(
          f.store.all('job').every((j) => !j.recoveryReason),
          'no superseded outage jobs',
        );
      }
    });

test('FIX7 x7 rotating tick selection gives all four profiles the same accumulating condition', async (t) => {
  const f = lifecycleFixture(t);
  const ids = ['a', 'b', 'c', 'd'];
  const start = f.now();
  f.worker.random = () => 0.37;
  for (const id of ids) f.add(id);
  f.setTime(start - day);
  for (const id of ids) f.worker.queueDiscovery('customer', id, { scheduled: true }, 'automatic');
  await drain(f);
  for (const id of ids) f.setMode(id, 'network');
  const first = new Map();
  for (let night = 0; night < 5; night++) {
    f.setTime(start + night * day);
    f.upstream.origins.clear();
    const order = ids.slice(night % 4).concat(ids.slice(0, night % 4));
    for (const id of order) {
      f.worker.queueDiscovery('customer', id, { scheduled: true }, 'automatic');
      f.advance(30000);
    }
    await drain(f);
    for (const id of ids) {
      const issue = f.store.get('sourceIssue', 'customer:' + id);
      if (!first.has(id)) first.set(id, issue);
      assert.equal(issue.occurrences, night + 1, id);
      assert.equal(issue.scheduledOccurrences, night + 1, id);
      assert.equal(issue.firstSeenAt, first.get(id).firstSeenAt, id);
      assert.equal(issue.fingerprint, first.get(id).fingerprint, id);
      assert.equal(sourceIssueVisible(issue, start + night * day + 20 * 3600000), night >= 1, id);
    }
  }
});

test('FIX7 retryable wording and codes accumulate by class and host, preserving dismissal', (t) => {
  const f = lifecycleFixture(t),
    recipe = f.add('condition');
  let sequence = 0;
  const record = (facts, message) => {
    f.advance(day);
    const error = Object.assign(
      new SourceFailureError(message, facts),
      facts.heldBy ? { heldBy: facts.heldBy } : {},
    );
    const job = f.store.put('job', {
      id: 'check-' + sequence++,
      tenantId: 'customer',
      kind: 'discover',
      status: 'failed',
      code: error.code,
      sourceFailure: { ...error },
      sourceReadFailed: true,
      createdAt: new Date(f.now()).toISOString(),
      finishedAt: new Date(f.now()).toISOString(),
      payload: { recipeId: recipe.id, discoveryKey: discoveryKey(recipe), scheduled: true },
      retry: { state: 'exhausted' },
    });
    return recordSourceIssue(f.store, 'customer', recipe.id, error, { job, exhausted: true });
  };
  const first = record({ code: 'ECONNRESET', host: 'metadata.example.test' }, 'socket reset').issue;
  dismissSourceIssue(
    f.store,
    'customer',
    recipe.id,
    { fingerprint: first.fingerprint },
    'operator',
  );
  const dismissal = f.store.get('sourceIssue', first.id).dismissedAt;
  for (const [facts, message] of [
    [{ code: 'UPSTREAM_TIMEOUT', host: 'metadata.example.test' }, 'request timed out'],
    [
      { code: 'UPSTREAM_HTTP', httpStatus: 503, host: 'metadata.example.test' },
      'service unavailable',
    ],
    [
      {
        code: 'UPSTREAM_CIRCUIT_OPEN',
        host: 'metadata.example.test',
        heldBy: { code: 'ECONNRESET' },
      },
      'paused',
    ],
  ]) {
    const result = record(facts, message);
    assert.equal(result.unchanged, true);
    assert.equal(result.issue.fingerprint, first.fingerprint);
    assert.equal(result.issue.cause, first.cause);
    assert.equal(result.issue.firstSeenAt, first.firstSeenAt);
    assert.equal(result.issue.dismissedAt, dismissal);
    assert.equal(result.issue.message, message);
    assert.equal(result.issue.code, facts.code);
  }
  assert.equal(f.store.get('sourceIssue', first.id).occurrences, 4);
  assert.ok(f.store.all('job').every((j) => j.status === 'failed'));
  const otherHost = record(
    { code: 'ECONNRESET', host: 'other.example.test' },
    'socket reset',
  ).issue;
  assert.notEqual(otherHost.cause, first.cause);
  assert.equal(otherHost.occurrences, 1);
  assert.equal(otherHost.dismissedAt, undefined);
  const rate = record(
    { code: 'UPSTREAM_HTTP', httpStatus: 429, host: 'other.example.test' },
    'limited',
  ).issue;
  assert.notEqual(rate.cause, otherHost.cause);
  assert.equal(rate.occurrences, 1);
  const held = record(
    {
      code: 'UPSTREAM_ON_HOLD',
      host: 'other.example.test',
      heldBy: { code: 'UPSTREAM_HTTP', httpStatus: 429 },
    },
    'still paused',
  ).issue;
  assert.equal(held.fingerprint, rate.fingerprint);
  assert.equal(held.occurrences, 2);
});

test('FIX7 unclassified condition compares known hosts and retains identity without a host', (t) => {
  const f = lifecycleFixture(t),
    recipe = f.add('unknown');
  const record = (code, host) =>
    recordSourceIssue(
      f.store,
      'customer',
      recipe.id,
      { code, host, message: 'Observation ' + f.now() },
      { exhausted: true },
    ).issue;
  const a = record('SOURCE_UNKNOWN_A', 'metadata.example.test');
  f.advance(day);
  const b = record('SOURCE_UNKNOWN_B', 'metadata.example.test');
  assert.equal(b.fingerprint, a.fingerprint);
  assert.equal(b.occurrences, 2);
  const c = record('SOURCE_UNKNOWN_A');
  f.advance(day);
  const d = record('SOURCE_UNKNOWN_B');
  assert.equal(d.fingerprint, c.fingerprint, 'WinGet has a known metadata source host');
  f.store.put('recipe', { ...recipe, source: 'evergreen', evergreenName: 'Fixture' });
  const e = record('SOURCE_UNKNOWN_A');
  f.advance(day);
  const g = record('SOURCE_UNKNOWN_A');
  assert.equal(g.fingerprint, e.fingerprint);
  const h = record('SOURCE_UNKNOWN_B');
  assert.equal(h.fingerprint, g.fingerprint, 'missing hosts join by class even across codes');
});

test('FIX7 w1 x4 frozen 0.45.1 decision retains fingerprint, dismissal and class-only migration', async (t) => {
  const f = fixture0451(t, 'decisionDismissed');
  const before = f.store.get('sourceIssue', 'customer:greenshot');
  await f.heal();
  const after = f.store.get('sourceIssue', before.id);
  assert.deepEqual(after, { ...before, class: 'decision' });
  f.fail(() => f.failure());
  await f.run();
  assert.equal(f.store.get('sourceIssue', before.id).fingerprint, before.fingerprint);
  assert.equal(f.store.get('sourceIssue', before.id).dismissedAt, before.dismissedAt);
});

test('FIX7 no-host real and held observations keep their underlying code identity', (t) => {
  const f = lifecycleFixture(t),
    recipe = f.add('no-host');
  f.store.put('recipe', { ...recipe, source: 'evergreen', evergreenName: 'Fixture' });
  const record = (code, heldBy) => {
    f.advance(day);
    return recordSourceIssue(
      f.store,
      'customer',
      recipe.id,
      { code, heldBy, message: 'Source observation ' + f.now() },
      { exhausted: true },
    ).issue;
  };
  const first = record('ECONNRESET');
  dismissSourceIssue(
    f.store,
    'customer',
    recipe.id,
    { fingerprint: first.fingerprint },
    'operator',
  );
  const dismissedAt = f.store.get('sourceIssue', first.id).dismissedAt;
  let count = 1;
  for (const [code, heldBy] of [
    ['UPSTREAM_CIRCUIT_OPEN', { code: 'ECONNRESET' }],
    ['UPSTREAM_CIRCUIT_OPEN', { code: 'ECONNRESET' }],
    ['ECONNRESET', undefined],
  ]) {
    const issue = record(code, heldBy);
    assert.equal(issue.cause, first.cause);
    assert.equal(issue.fingerprint, first.fingerprint);
    assert.equal(issue.occurrences, ++count);
    assert.equal(issue.dismissedAt, dismissedAt);
    assert.equal(issue.firstSeenAt, first.firstSeenAt);
    assert.equal(issue.code, code);
  }
  assert.notEqual(
    record('UPSTREAM_ON_HOLD', { code: 'UPSTREAM_HTTP', httpStatus: 429 }).cause,
    first.cause,
  );
});

test('FIX7 matching condition replaces details with the latest observation', (t) => {
  const f = lifecycleFixture(t),
    recipe = f.add('details');
  const facts = { code: 'ECONNRESET', host: 'metadata.example.test', message: 'Connection reset' };
  const first = recordSourceIssue(
    f.store,
    'customer',
    recipe.id,
    { ...facts, details: { attempt: 'earlier read' } },
    { exhausted: true },
  ).issue;
  f.advance(day);
  const latest = recordSourceIssue(f.store, 'customer', recipe.id, facts, {
    exhausted: true,
  }).issue;
  assert.equal(latest.cause, first.cause);
  assert.equal(latest.fingerprint, first.fingerprint);
  assert.equal(
    latest.details,
    undefined,
    'old observation details must not describe the latest read',
  );
});
