import test from 'node:test';
import assert from 'node:assert/strict';
import { jobNeedsAttention } from '../server/attention.js';
import { createApplication } from '../server/index.js';
import { healSourceFailures } from '../server/source-issues.js';
import { fixture0451 } from './source-fix4-fixture.js';
import { history0451 } from './source-fix4-0451-fixture.js';
import { tempDir } from './temp.js';
import { seedWinget } from './winget-fixture.js';

for (const shape of ['build', 'rebuild'])
  test(`FIX4 F3 repro4 0.45.1 ${shape} ownership is removed once without changing its outcome`, async (t) => {
    const f = fixture0451(t, shape);
    const old = f.history.job[0];
    assert.equal(jobNeedsAttention(old), false);
    // Class migration is a separate rule. Ownership cleanup must leave this issue alone.
    await f.heal({ locked: true });
    const issue = f.store.get('sourceIssue', f.history.sourceIssue[0].id);
    f.store.db
      .prepare('UPDATE records SET body=? WHERE kind=? AND id=?')
      .run(JSON.stringify({ ...issue, class: 'decision' }), 'sourceIssue', issue.id);
    const before = f.store.get('sourceIssue', issue.id);
    await f.heal();
    const repaired = f.store.get('job', old.id);
    assert.equal(jobNeedsAttention(repaired), true);
    const { sourceIssueFingerprint, ...expected } = old;
    assert.ok(sourceIssueFingerprint);
    assert.deepEqual(repaired, expected);
    assert.deepEqual(f.store.get('sourceIssue', issue.id), before);
    const revision = f.store.revision;
    f.advance(6 * 60000);
    await f.heal();
    assert.equal(f.store.revision, revision);
    await f.run();
    assert.equal(f.store.get('job', old.id).status, 'failed');
    assert.equal(jobNeedsAttention(f.store.get('job', old.id)), true);
  });

test('FIX4 F3 dismissed 0.45.1 build row remains byte-for-byte untouched', async (t) => {
  const f = fixture0451(t, 'buildDismissed');
  await f.heal();
  assert.deepEqual(f.store.get('job', f.history.job[0].id), f.history.job[0]);
});

test('FIX4 F3 operator cleanup counts toward the same 100-job cursor and removes exactly three fields', async (t) => {
  const f = fixture0451(t, 'build');
  const original = f.history.job[0];
  f.store.remove('job', original.id);
  for (let i = 0; i < 101; i++)
    f.store.put('job', {
      ...original,
      id: `operator-${String(i).padStart(3, '0')}`,
      sourceIssueId: 'customer:greenshot',
      sourceIssueCountedFingerprint: original.sourceIssueFingerprint,
    });
  const first = await f.heal();
  assert.equal(first.scanned, 100);
  assert.equal(f.store.all('job').filter(jobNeedsAttention).length, 100);
  const cleaned = f.store.get('job', 'operator-000');
  for (const field of ['sourceIssueId', 'sourceIssueFingerprint', 'sourceIssueCountedFingerprint'])
    assert.equal(field in cleaned, false);
  f.advance(6 * 60000);
  await f.heal();
  assert.equal(f.store.all('job').filter(jobNeedsAttention).length, 101);
});

test('FIX4 F3 frozen 0.45.1 Build now is visible and Retry endpoint preserves build intent', async (t) => {
  const now = () => Date.parse('2026-10-11T12:00:00Z');
  const c = createApplication({
    dataDir: seedWinget(tempDir('fix4-api-'), now),
    password: 'Fix4 fixture password',
    now,
    runner: async () => ({}),
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    c.store.close();
  });
  for (const kind of ['tenant', 'recipe', 'job', 'sourceIssue'])
    for (const row of history0451.build[kind])
      c.store.db
        .prepare('INSERT INTO records(kind,id,tenant,body) VALUES(?,?,?,?)')
        .run(kind, row.id, row.tenantId || '', JSON.stringify(row));
  await healSourceFailures(c.store);
  const old = history0451.build.job[0];
  assert.equal(jobNeedsAttention(c.store.get('job', old.id)), true);
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'Fix4 fixture password' }),
  });
  const auth = await login.json();
  const response = await fetch(base + `/tenants/customer/jobs/${old.id}/retry`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      cookie: login.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': auth.csrf,
    },
    body: '{}',
  });
  assert.equal(response.status, 202);
  const retry = await response.json();
  assert.equal(retry.payload.retryOf, old.id);
  assert.equal(retry.payload.buildAfterDiscovery, true);
});
