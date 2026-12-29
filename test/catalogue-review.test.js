import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { UpstreamClient } from '../server/upstream.js';
import { upstreamFixture } from './upstream-fixture.js';
import { tempDir } from './temp.js';

for (const status of [401, 404, 429, 503])
  test(`F5 catalogue browse keeps API status 400 for upstream HTTP ${status}`, async (t) => {
    const f = upstreamFixture();
    f.fetch = async (url, options) => {
      f.starts.push({ url, options, at: f.now() });
      return new Response('', { status, headers: status === 429 ? { 'retry-after': '60' } : {} });
    };
    const { app, store, catalogue } = createApplication({
      dataDir: seedWinget(tempDir('catalogue-review-'), f.now),
      password: 'testing password 123',
      now: f.now,
      upstream: new UpstreamClient(f),
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    t.after(async () => {
      await new Promise((r) => server.close(r));
      store.close();
    });
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const login = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'testing password 123' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    await login.json();
    const entry = catalogue.entries.find((e) => e.provider === 'winget');
    const path = `/catalogue/winget/${encodeURIComponent(entry.id)}/variants`;
    const response = await fetch(base + path, { headers: { cookie } });
    const data = await response.json();
    assert.equal(response.status, 400);
    assert.equal(data.code, 'UPSTREAM_HTTP');
    assert.match(data.error, new RegExp(`HTTP ${status}`));
    assert.ok(f.starts.length > 0);
  });

test('F9 catalogue browsing preserves the honest no-request hold error', async (t) => {
  const f = upstreamFixture([new Response('', { status: 429, headers: { 'retry-after': '60' } })]);
  const { catalogue, store } = createApplication({
    dataDir: seedWinget(tempDir('catalogue-deferral-'), f.now),
    password: 'testing password 123',
    now: f.now,
    upstream: new UpstreamClient(f),
  });
  t.after(() => store.close());
  const entry = catalogue.entries.find((e) => e.provider === 'winget');
  await assert.rejects(catalogue.variants('winget', entry.id));
  await assert.rejects(catalogue.variants('winget', entry.id), (e) => {
    assert.equal(e.code, 'UPSTREAM_ON_HOLD');
    assert.equal(e.httpStatus, undefined);
    assert.match(e.message, /paused until .*no request was sent/);
    assert.doesNotMatch(e.message, /Manifest source returned/);
    return true;
  });
  assert.equal(f.starts.length, 1);
});
