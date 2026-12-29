import test from 'node:test';
import assert from 'node:assert/strict';
import { Attention, jobNeedsAttention, sourceIssueDetail } from '../server/attention.js';
import { classifySourceFailure } from '../server/source-failures.js';
import {
  recordSourceIssue,
  sourceIssueVisible,
  registerSourceIssues,
} from '../server/source-issues.js';
import { fixture0451, day } from './source-fix4-fixture.js';

for (const shape of ['zero', 'zeroDismissed', 'decision', 'decisionDismissed']) {
  test(`FIX4 F1 0.45.1 ${shape} heal adds only the classifier class`, async (t) => {
    const f = fixture0451(t, shape, { jobs: false });
    const old = f.history.sourceIssue[0];
    const expected = classifySourceFailure({
      code: old.code,
      message: old.message,
      details: old.details,
      sourceEvidence: old.evidence,
    }).class;
    await f.heal();
    assert.deepEqual(f.store.get('sourceIssue', old.id), { ...old, class: expected });
    const revision = f.store.revision;
    f.advance(6 * 60000);
    await f.heal();
    assert.equal(f.store.revision, revision);
  });
  test(`FIX4 F1 0.45.1 ${shape} identical evidence retains fingerprint and dismissal`, async (t) => {
    const f = fixture0451(t, shape);
    const old = f.history.sourceIssue[0];
    await f.heal();
    const recorded = recordSourceIssue(f.store, 'customer', 'greenshot', f.failure(), {
      exhausted: true,
    });
    assert.ok(recorded, 'identical legacy evidence remains owned');
    assert.equal(recorded.unchanged, true);
    assert.equal(recorded.issue.fingerprint, old.fingerprint);
    assert.equal(recorded.issue.dismissedAt, old.dismissedAt);
    assert.equal(recorded.issue.dismissedBy, old.dismissedBy);
  });
}

test('FIX4 F1 classless fallback uses the same classifier before heal', (t) => {
  const f = fixture0451(t, 'zero');
  const old = f.history.sourceIssue[0];
  assert.equal(sourceIssueVisible(old, Date.parse(old.firstSeenAt) + 23 * 3600000), false);
  assert.doesNotMatch(sourceIssueDetail(old), /installer choice/);
  assert.equal(
    new Attention(f.store, { now: f.now })
      .forTenant('customer')
      .filter((i) => i.kind === 'source-issue').length,
    0,
  );
});

for (const shape of ['zero', 'zeroDismissed'])
  test(`FIX4 F1 repro2 0.45.1 ${shape} three nights have one condition and no visible failed jobs`, async (t) => {
    const f = fixture0451(t, shape);
    const old = f.history.sourceIssue[0];
    await f.heal();
    f.fail(f.failure);
    for (let night = 1; night <= 3; night++) {
      await f.run();
      f.advance(6 * 60000);
      await f.heal();
      const issue = f.store.get('sourceIssue', old.id);
      assert.equal(issue.class, 'upstream-content');
      assert.equal(issue.fingerprint, old.fingerprint);
      assert.equal(issue.dismissedAt, old.dismissedAt);
      assert.equal(f.store.all('job').filter(jobNeedsAttention).length, 0);
      for (const job of f.store.all('job'))
        assert.equal(job.sourceIssueFingerprint, old.fingerprint);
      const home = new Attention(f.store, { now: f.now })
        .forTenant('customer')
        .filter((i) => ['source-issue', 'job'].includes(i.kind));
      assert.equal(home.length, shape === 'zeroDismissed' ? 0 : 1);
      if (home.length) assert.equal(home[0].title, 'Greenshot: check installer availability');
      f.advance(day);
    }
  });

test('FIX4 F1 source issue API classifies frozen 0.45.1 evidence before bounded migration', (t) => {
  const f = fixture0451(t, 'zero', { jobs: false });
  let handler, response;
  registerSourceIssues(
    {
      get: (path, callback) => {
        handler = callback;
      },
      post: () => {},
    },
    { store: f.store },
  );
  handler(
    { tenant: { id: 'customer' }, params: { id: 'greenshot' } },
    {
      json: (value) => {
        response = value;
      },
    },
  );
  assert.equal(response.class, 'upstream-content');
  assert.equal(f.store.get('sourceIssue', 'customer:greenshot').class, undefined);
});
