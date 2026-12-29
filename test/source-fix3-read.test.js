import test from 'node:test';
import assert from 'node:assert/strict';
import { SourceFailureError } from '../server/source-failures.js';
import { dismissSourceIssue } from '../server/source-issues.js';
import { fixture, day, at, closed, limited } from './source-fix3-fixture.js';

const failures = [
  ['transient', () => new SourceFailureError(closed, { code: 'ECONNRESET' })],
  [
    'rate-limited',
    () => new SourceFailureError(limited, { code: 'UPSTREAM_HTTP', httpStatus: 429 }),
  ],
  [
    'upstream-content',
    () =>
      new SourceFailureError('Manifest identity did not match', {
        code: 'MANIFEST_IDENTITY_MISMATCH',
      }),
  ],
  [
    'unclassified',
    () => new SourceFailureError('Unknown source failure', { code: 'SOURCE_UNCLASSIFIED' }),
  ],
];
for (const path of ['worker', 'heal'])
  for (const [kind, failure] of failures)
    test(`FIX3 F4 0.45.2-shape ${path} laterRead clears ${kind} while preserving dismissed decision`, async (t) => {
      const f = fixture(t);
      f.fail(f.decision());
      const d1 = f.worker.queueDiscovery('customer', 'profile', {}, 'operator');
      await f.worker.run(d1);
      const issue = f.store.get('sourceIssue', 'customer:profile');
      dismissSourceIssue(
        f.store,
        'customer',
        'profile',
        { fingerprint: issue.fingerprint },
        'operator',
      );
      const dismissed = f.store.get('sourceIssue', issue.id);
      f.advance(day);
      f.fail(failure());
      const n2 = f.worker.queueDiscovery('customer', 'profile', {}, 'operator');
      for (
        let i = 0;
        i < 4 && ['queued', 'running'].includes(f.store.get('job', n2.id).status);
        i++
      ) {
        await f.worker.run(f.store.get('job', n2.id));
        f.advance(45 * 60000);
      }
      assert.equal(f.store.get('job', n2.id).status, 'failed');
      assert.equal(f.store.get('job', n2.id).sourceIssueId, undefined);
      assert.deepEqual(f.store.get('sourceIssue', issue.id), dismissed);
      f.advance(day);
      if (path === 'worker') {
        f.fail(f.decision());
        await f.worker.run(f.worker.queueDiscovery('customer', 'profile', {}, 'operator'));
      } else {
        const e = f.decision();
        f.legacy('night3', {
          code: e.code,
          error: e.message,
          sourceEvidence: e.sourceEvidence,
          createdAt: at(3 * day),
          startedAt: at(3 * day),
          finishedAt: at(3 * day + 30),
        });
        await f.heal();
      }
      const recovered = f.store.get('job', n2.id);
      assert.equal(recovered.status, 'recovered', kind);
      assert.equal(recovered.recoveryReason, 'laterRead');
      assert.equal(f.store.get('job', d1.id).status, 'failed');
      const current = f.store.get('sourceIssue', issue.id);
      assert.equal(current.fingerprint, dismissed.fingerprint);
      assert.equal(current.dismissedAt, dismissed.dismissedAt);
      assert.equal(current.dismissedBy, dismissed.dismissedBy);
    });

test('FIX3 F4 laterRead never recovers decision/configuration or crosses customer/profile/key/build boundaries', async (t) => {
  const f = fixture(t);
  for (const [id, extra] of [
    ['decision', { code: 'NO_COMPATIBLE_VARIANT', sourceEvidence: f.decision().sourceEvidence }],
    ['configuration', { code: 'RECIPE_INCOMPLETE' }],
    ['other-customer', { tenantId: 'other', code: 'ECONNRESET' }],
    ['other-profile', { code: 'ECONNRESET', payload: { recipeId: 'other', discoveryKey: f.key } }],
    ['other-key', { payload: { recipeId: 'profile', discoveryKey: 'obsolete' } }],
    [
      'build',
      {
        code: 'ECONNRESET',
        payload: { recipeId: 'profile', discoveryKey: f.key, buildAfterDiscovery: true },
      },
    ],
  ])
    f.legacy(id, extra);
  const before = new Map(f.store.all('job').map((row) => [row.id, row]));
  f.advance(day);
  f.fail(f.decision());
  await f.worker.run(f.worker.queueDiscovery('customer', 'profile', {}, 'operator'));
  await f.heal();
  for (const [id, row] of before) {
    const current = f.store.get('job', id);
    if (id === 'other-key') {
      assert.equal(current.status, 'recovered');
      assert.equal(current.recoveryReason, 'configurationChanged');
      continue;
    }
    assert.equal(current.status, row.status, id);
    assert.equal(current.recoveryReason, undefined, id);
    if (id === 'build') assert.deepEqual(current, row);
  }
});
