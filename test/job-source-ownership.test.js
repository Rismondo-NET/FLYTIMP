import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';

test('FIX4 F6 all Jobs DTO routes derive ownership from an existing customer/profile issue', async (t) => {
  const c = createApplication({
    dataDir: tempDir('fix4-owner-api-'),
    password: 'Fix4 ownership password',
    now: () => Date.parse('2026-10-11T12:00:00Z'),
    runner: async () => ({}),
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    c.store.close();
  });
  const recipe = c.store.all('recipe', 'local')[0];
  const issue = c.store.put('sourceIssue', {
    id: `local:${recipe.id}`,
    tenantId: 'local',
    recipeId: recipe.id,
    fingerprint: 'a'.repeat(64),
    class: 'decision',
  });
  const plain = {
    tenantId: 'local',
    kind: 'discover',
    status: 'failed',
    payload: { recipeId: recipe.id },
    code: 'NO_COMPATIBLE_VARIANT',
  };
  for (const [id, extra] of [
    ['owned-id', { sourceIssueId: issue.id }],
    ['owned-fingerprint', { sourceIssueFingerprint: issue.fingerprint }],
    ['build', { payload: { recipeId: recipe.id, buildAfterDiscovery: true } }],
    ['cleared', { sourceIssueId: 'local:missing', sourceIssueFingerprint: 'b'.repeat(64) }],
    ['other-profile', { payload: { recipeId: 'other' }, sourceIssueId: issue.id }],
  ])
    c.store.put('job', { ...plain, id, ...extra });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'Fix4 ownership password' }),
  });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0] };
  const routes = [
    '/tenants/local/state',
    '/tenants/local/jobs/activity',
    '/tenants/local/jobs/owned-id',
  ];
  const check = async (exists) => {
    for (const path of routes) {
      const response = await fetch(base + path, { headers });
      assert.equal(response.status, 200);
      const body = await response.json(),
        rows = body.job || body.jobs || [body];
      for (const row of rows.filter((row) =>
        ['owned-id', 'owned-fingerprint', 'build', 'cleared', 'other-profile'].includes(row.id),
      ))
        assert.equal(
          row.sourceIssueExists,
          exists && row.id.startsWith('owned-'),
          path + ': ' + row.id,
        );
    }
  };
  await check(true);
  c.store.remove('sourceIssue', issue.id);
  await check(false);
  for (const row of c.store.all('job')) assert.equal('sourceIssueExists' in row, false);
});
