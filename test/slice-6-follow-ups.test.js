import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { buildKey } from '../server/reuse.js';
import { RiskInsight } from '../server/risk-insight.js';
import { Notifications } from '../server/notifications.js';
import { GitHubReleases } from '../server/github-releases.js';
import { notificationFixture, notificationConfigFixture } from './notifications-fixture.js';
import { githubFixtureData } from './github-releases-fixture.js';
import { tempDir } from './temp.js';

const hour = 3600000,
  day = 24 * hour;
function fixture(t) {
  const store = new Store(join(tempDir('factory-slice6-followup-'), 'db'));
  t.after(() => store.close());
  let now = Date.parse('2026-09-29T12:00:00Z');
  for (const id of ['a', 'b']) store.put('tenant', { id, directoryId: 'dir-' + id, name: id });
  const transport = notificationFixture(),
    n = new Notifications(store, transport.graph, Buffer.alloc(32), {
      ...transport.options,
      now: () => now,
    });
  return { store, n, transport, now: () => now, advance: (ms) => (now += ms) };
}
async function keyFixture() {
  const dir = tempDir('factory-slice6-icon-key-');
  await mkdir(join(dir, 'powershell'));
  await writeFile(
    join(dir, 'powershell', 'InstallerIcon.ps1'),
    'function Export-FactoryInstallerIcon { "original" }',
  );
  await writeFile(
    join(dir, 'powershell', 'Catalogue.ps1'),
    'function Sync-FactoryCatalogue { "original" }',
  );
  const recipe = JSON.parse(
    readFileSync(new URL('../catalog/recipes.json', import.meta.url), 'utf8'),
  )[0];
  return {
    dir,
    key: () =>
      buildKey(dir, {
        recipe,
        settings: {},
        release: { version: '1.0', type: 'msi', architecture: 'x64' },
      }),
  };
}
test('R1 installer icon script changes invalidate the build key', async () => {
  const f = await keyFixture(),
    before = f.key();
  await writeFile(
    join(f.dir, 'powershell', 'InstallerIcon.ps1'),
    'function Export-FactoryInstallerIcon { "changed" }',
  );
  assert.notEqual(f.key(), before);
});
test('R1 catalogue sync changes preserve the build key', async () => {
  const f = await keyFixture(),
    before = f.key();
  await writeFile(
    join(f.dir, 'powershell', 'Catalogue.ps1'),
    'function Sync-FactoryCatalogue { "changed" }',
  );
  assert.equal(f.key(), before);
});
test('R2 a permanent single-feed failure refreshes once per configured interval', async (t) => {
  const f = fixture(t),
    requests = [];
  f.store.put('riskConfig', { id: 'global', enabled: true, intervalHours: 24 });
  const risk = new RiskInsight(f.store, {
    now: f.now,
    map: {},
    fetch: async (url) => {
      requests.push(String(url));
      return String(url).includes('endoflife.date')
        ? new Response('{}', { status: 404 })
        : Response.json({ vulnerabilities: [] });
    },
  });
  let products = 0;
  risk.products = () => {
    products++;
    return [{ eol: 'missing-product' }];
  };
  await risk.tick();
  assert.equal(f.store.get('riskRun', 'last').errors.length, 1);
  assert.equal(requests.filter((url) => url.includes('endoflife.date')).length, 1);
  for (let i = 0; i < 23; i++) {
    f.advance(hour);
    await risk.tick();
  }
  assert.equal(products, 1, 'completed refreshes must not enumerate every customer hourly');
  assert.equal(requests.length, 2);
  f.advance(hour);
  await risk.tick();
  assert.equal(products, 2);
  assert.equal(
    requests.filter((url) => url.includes('endoflife.date')).length,
    2,
    'the failed feed is retried at the next interval',
  );
  assert.equal(risk.feed('run').retryAt, 0);
});
test('R2 an interrupted refresh retries within one hour across restart', async (t) => {
  const f = fixture(t);
  f.store.put('riskConfig', { id: 'global', enabled: true, intervalHours: 24 });
  const risk = new RiskInsight(f.store, { now: f.now, map: {} });
  let calls = 0;
  risk.refresh = async () => {
    calls++;
    throw Error('Interrupted');
  };
  await assert.rejects(risk.tick(), /Interrupted/);
  assert.equal(risk.feed('run').fetchedAt, undefined);
  const restarted = new RiskInsight(f.store, { now: f.now, map: {} });
  restarted.refresh = async () => {
    calls++;
    return { errors: [] };
  };
  f.advance(hour - 1);
  await restarted.tick();
  assert.equal(calls, 1);
  f.advance(1);
  await restarted.tick();
  assert.equal(calls, 2);
  assert.equal(restarted.feed('run').fetchedAt, new Date(f.now()).toISOString());
});
test('R3 directory changes cancel pending and sending rows and held digests before switching back', async (t) => {
  const f = fixture(t);
  f.n.save('a', notificationConfigFixture(), 'test');
  f.n.save('b', notificationConfigFixture(), 'test');
  f.n.emit('a', 'publication.failed', 'pending');
  f.n.emit('a', 'publication.failed', 'sending');
  const rows = f.store.all('notificationOutbox', 'a');
  f.store.put('notificationOutbox', { ...rows[1], status: 'sending', leaseUntil: f.now() + hour });
  f.n.save('a', notificationConfigFixture({ digest: { enabled: true, time: '09:00' } }), 'test');
  f.n.emit('a', 'publication.succeeded', 'held');
  const held = f.n.pendingDigest('a')[0];
  f.n.emit('b', 'publication.failed', 'other');
  const other = f.store.all('notificationOutbox', 'b')[0];
  f.store.put('notificationOutbox', { ...other, nextAttemptAt: f.now() + day });
  f.n.retain(f.store.get('tenant', 'a'));
  f.store.put('tenant', { ...f.store.get('tenant', 'a'), directoryId: 'new-directory' });
  await f.n.tick();
  for (const row of rows) {
    const current = f.store.get('notificationOutbox', row.id);
    assert.equal(current.status, 'cancelled');
    assert.equal(current.error, 'Customer directory changed');
    assert.ok(current.finalizedAt);
  }
  assert.equal(f.store.get('notificationEvent', held.id).digestPending, false);
  assert.ok(f.store.get('notificationEvent', held.id).cancelledAt);
  assert.equal(f.store.get('notificationOutbox', other.id).status, 'pending');
  f.store.put('tenant', { ...f.store.get('tenant', 'a'), directoryId: 'dir-a' });
  await f.n.tick();
  assert.equal(f.transport.sends.length, 0);
  assert.equal(f.store.all('notificationEvent', 'a').filter((e) => e.type === 'digest').length, 0);
});
test('R3 retention prunes old events and final outbox rows from previous directories', (t) => {
  const f = fixture(t);
  for (const tenantId of ['a', 'b'])
    for (let i = 0; i < 205; i++) {
      const id = tenantId + '-' + i,
        at = new Date(Date.UTC(2020, 0, 1, 0, 0, i)).toISOString();
      f.store.put('notificationEvent', {
        id,
        tenantId,
        directoryId: 'previous',
        occurredAt: at,
        digestPending: false,
      });
      f.store.put('notificationOutbox', {
        id,
        tenantId,
        directoryId: 'previous',
        eventId: id,
        status: 'accepted',
        acceptedAt: at,
      });
    }
  f.n.retain(f.store.get('tenant', 'a'));
  for (const kind of ['notificationEvent', 'notificationOutbox']) {
    assert.equal(f.store.all(kind, 'a').length, 200);
    assert.equal(f.store.get(kind, 'a-0'), null);
    assert.equal(f.store.all(kind, 'b').length, 205);
  }
});
test('R4 retention preserves active connection and approval observations without re-alerting', (t) => {
  const f = fixture(t);
  f.n.save('a', notificationConfigFixture(), 'test');
  const tenant = f.store.put('tenant', {
    ...f.store.get('tenant', 'a'),
    connectionStatus: 'error',
  });
  for (const id of ['waiting', 'removed', 'empty'])
    f.store.put('rollout', {
      id,
      tenantId: 'a',
      directoryId: 'dir-a',
      status: id === 'empty' ? 'completed' : 'active',
      createdAt: '2020-01-01',
      rings: [{ status: 'pending', requireApproval: true, delayHours: 0 }],
    });
  f.n.observe(tenant);
  const active = f.store.all('notificationObservation', 'a').filter((r) => r.value),
    empty = f.store.all('notificationObservation', 'a').find((r) => !r.value);
  assert.equal(active.length, 3);
  const removedEvent = f.store
    .all('notificationEvent', 'a')
    .find((e) => e.resourceId === 'removed');
  f.store.remove('rollout', 'removed');
  // Simulate observations older than retention and already-expired delivery history.
  f.store.db
    .prepare(
      "UPDATE records SET body=json_set(body,'$.updatedAt',?) WHERE kind='notificationObservation' AND tenant=?",
    )
    .run('2020-01-01T00:00:00Z', 'a');
  for (const row of f.store.all('notificationEvent', 'a'))
    f.store.remove('notificationEvent', row.id);
  for (const row of f.store.all('notificationOutbox', 'a'))
    f.store.remove('notificationOutbox', row.id);
  for (let i = 0; i < 205; i++)
    f.store.put('notificationObservation', {
      id: 'recent-' + i,
      tenantId: 'a',
      directoryId: 'dir-a',
      value: '',
    });
  f.n.retain(tenant);
  const retained = f.store.all('notificationObservation', 'a').filter((r) => r.value);
  assert.equal(
    retained.length,
    2,
    'both still-active conditions survive beyond the newest 200 observations',
  );
  assert.equal(f.store.get('notificationObservation', empty.id), null);
  f.n.observe(tenant);
  assert.equal(
    f.store.all('notificationEvent', 'a').length,
    0,
    'retention must not create another alert for a continuing condition',
  );
  assert.equal(f.store.get('notificationEvent', removedEvent.id), null);
  assert.equal(
    f.store.all('notificationObservation', 'a').filter((r) => r.value).length,
    2,
    'deleted rollouts do not retain active observations',
  );
});
for (const tied of [false, true])
  test(
    'R5 GitHub page selects descending ' +
      (tied ? 'release id when publication times tie' : 'publication time instead of list order'),
    async (t) => {
      const f = fixture(t),
        data = githubFixtureData();
      data.releases = [
        {
          ...data.release,
          id: 199,
          tag_name: 'v1.2.2',
          published_at: tied ? data.release.published_at : '2026-08-01T09:00:00Z',
        },
        data.release,
      ];
      const fetch = async (url, options) =>
        String(url).includes('/releases/199/assets')
          ? Response.json(data.assets)
          : data.fetch(url, options);
      const github = new GitHubReleases(
        f.store,
        Buffer.alloc(32),
        tempDir('factory-slice6-github-'),
        // Request pacing has its own tests; here it would only wait out real seconds.
        { fetch, sleep: async () => {} },
      );
      const result = await github.inspect('a', {
        githubRepository: 'vendor/app',
        githubChannel: 'stable',
        githubTagPattern: 'v1.*',
      });
      assert.equal(result.releaseId, 200);
      assert.equal(result.version, '1.2.3');
    },
  );
test('R6 release docs exclude the internal slice 6 review report', () => {
  assert.equal(existsSync(new URL('../docs/slice-6-review.md', import.meta.url)), false);
});
test('R6 permanent tests exclude history-dependent slice 6 benchmarks', () => {
  assert.equal(existsSync(new URL('./slice-6-measurements.test.js', import.meta.url)), false);
});
