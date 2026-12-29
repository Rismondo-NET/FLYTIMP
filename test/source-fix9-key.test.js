import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recordSourceIssue,
  sourceIssueVisible,
  dismissSourceIssue,
} from '../server/source-issues.js';
import { discoveryKey } from '../server/domain.js';
import { lifecycleFixture, day } from './source-fix6-fixture.js';

const hosted = { code: 'ECONNRESET', message: 'socket hang up', host: 'raw.githubusercontent.com' };
const hostless = { code: 'UPSTREAM_NETWORK', message: 'Unable to connect to the remote server' };
function record(f, recipe, id, facts) {
  const at = new Date(f.now()).toISOString();
  const job = f.store.put('job', {
    id,
    tenantId: 'customer',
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
  return recordSourceIssue(f.store, 'customer', recipe.id, facts, { job, exhausted: true }).issue;
}

test('FIX9 hostswitch starts a new hostless condition after changing WinGet to Evergreen', (t) => {
  const f = lifecycleFixture(t);
  let recipe = f.add('sw');
  const start = f.now();
  let old;
  for (let n = 0; n < 3; n++) {
    f.setTime(start + n * day);
    old = record(f, recipe, 'w' + n, hosted);
  }
  assert.equal(old.occurrences, 3);
  assert.equal(sourceIssueVisible(old, f.now()), true);
  dismissSourceIssue(f.store, 'customer', recipe.id, { fingerprint: old.fingerprint }, 'operator');
  recipe = f.store.put('recipe', {
    ...recipe,
    source: 'evergreen',
    evergreenName: 'Fixture',
    wingetId: undefined,
  });
  f.setTime(start + 3 * day + 3600000);
  const next = record(f, recipe, 'e0', hostless);
  assert.equal(next.host, undefined);
  assert.equal(next.occurrences, 1);
  assert.equal(next.scheduledOccurrences, 1);
  assert.equal(next.firstSeenAt, new Date(f.now()).toISOString());
  assert.equal(next.discoveryKey, discoveryKey(recipe));
  assert.notEqual(next.fingerprint, old.fingerprint);
  assert.equal(next.dismissedAt, undefined);
  assert.equal(sourceIssueVisible(next, f.now()), false);
});

test('FIX9 the same class and host reset when filters change the discovery key', (t) => {
  const f = lifecycleFixture(t);
  const recipe = f.add('filters');
  const old = record(f, recipe, 'old', hosted);
  f.advance(day);
  const changed = f.store.put('recipe', { ...recipe, filters: { installerType: 'msi' } });
  const next = record(f, changed, 'next', hosted);
  assert.equal(next.occurrences, 1);
  assert.equal(next.firstSeenAt, new Date(f.now()).toISOString());
  assert.notEqual(next.fingerprint, old.fingerprint);
});

test('FIX9 same-key hostless joins and legacy issues without a key keep matching', (t) => {
  const f = lifecycleFixture(t);
  const recipe = f.add('same');
  const old = record(f, recipe, 'old', hosted);
  f.advance(day);
  const joined = record(f, recipe, 'joined', hostless);
  assert.equal(joined.fingerprint, old.fingerprint);
  assert.equal(joined.occurrences, 2);
  assert.equal(joined.host, hosted.host);
  assert.equal(joined.discoveryKey, discoveryKey(recipe));
  const { discoveryKey: _key, ...legacy } = joined;
  f.store.put('sourceIssue', legacy);
  const changed = f.store.put('recipe', {
    ...recipe,
    source: 'evergreen',
    evergreenName: 'Fixture',
  });
  f.advance(day);
  const kept = record(f, changed, 'legacy', hostless);
  assert.equal(kept.fingerprint, old.fingerprint);
  assert.equal(kept.occurrences, 3);
  assert.equal(kept.host, hosted.host);
});

for (const [cls, facts] of [
  [
    'decision',
    {
      code: 'NO_COMPATIBLE_VARIANT',
      message: 'No compatible installer',
      sourceEvidence: { variants: [{ installerType: 'msi', scope: 'user' }] },
    },
  ],
  ['configuration', { code: 'UPSTREAM_HTTP', httpStatus: 401, message: 'Credentials required' }],
  [
    'upstream-content',
    { code: 'NO_COMPATIBLE_VARIANT', message: 'No candidates', sourceEvidence: { variants: [] } },
  ],
])
  test(`FIX9 ${cls} evidence matching retains its existing rule across a key change`, (t) => {
    const f = lifecycleFixture(t);
    const recipe = f.add('evidence');
    const first = record(f, recipe, 'first', facts);
    assert.equal(first.class, cls);
    dismissSourceIssue(
      f.store,
      'customer',
      recipe.id,
      { fingerprint: first.fingerprint },
      'operator',
    );
    const dismissed = f.store.get('sourceIssue', first.id);
    f.advance(day);
    const changed = f.store.put('recipe', { ...recipe, filters: { installerType: 'msi' } });
    const next = record(f, changed, 'next', facts);
    assert.equal(next.fingerprint, first.fingerprint);
    assert.equal(next.firstSeenAt, first.firstSeenAt);
    assert.equal(next.occurrences, 2);
    assert.equal(next.dismissedAt, dismissed.dismissedAt);
    assert.equal(next.discoveryKey, undefined);
  });
