import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Notifications } from '../server/notifications.js';
import { Worker } from '../server/worker.js';
import { RiskInsight } from '../server/risk-insight.js';
import { Attention } from '../server/attention.js';
import { notificationFixture, notificationConfigFixture } from './notifications-fixture.js';
import { tempDir } from './temp.js';
function fixture(t) {
  const store = new Store(join(tempDir('factory-slice6-signals-'), 'db'));
  t.after(() => store.close());
  let now = Date.parse('2026-09-20T12:00:00Z');
  for (const id of ['a', 'b']) store.put('tenant', { id, directoryId: 'dir-' + id, name: id });
  const f = notificationFixture(),
    n = new Notifications(store, f.graph, Buffer.alloc(32), { ...f.options, now: () => now });
  return { store, f, n, now: () => now, advance: (ms) => (now += ms) };
}
test('B5 notifications run even when rings throw and isolate corrupt customer configuration', async (t) => {
  const f = fixture(t);
  f.n.save('a', notificationConfigFixture(), 'test');
  f.n.save('b', notificationConfigFixture(), 'test');
  f.n.emit('b', 'publication.failed', 'job');
  f.store.put('notificationConfig', {
    id: 'a',
    tenantId: 'a',
    directoryId: 'dir-a',
    encrypted: 'corrupt',
  });
  const worker = Object.assign(Object.create(Worker.prototype), {
    controlBusy: false,
    now: f.now,
    store: f.store,
    notifications: f.n,
    backgroundWork: new Set(),
    tickFailureAudits: new Map(),
    rings: async () => {
      throw Error('Ring failed');
    },
  });
  // A failing rollout tick is isolated and audited; the other control work still runs.
  await worker.controlTick();
  await worker.waitForBackground();
  assert.match(
    f.store
      .events('')
      .filter((e) => e.action === 'rollout.tick.failed')
      .map((e) => e.detail?.error)
      .join(' '),
    /Ring failed/,
  );
  assert.equal(f.f.sends.length, 1);
  await f.n.tick();
  assert.equal(
    f.store.events('a').filter((e) => e.action === 'notifications.tick.failed').length,
    1,
  );
});
test('B6 report authorization revoked during PDF fetch cancels delivery immediately', async (t) => {
  const f = fixture(t),
    config = notificationConfigFixture({
      destinations: [
        {
          id: 'mail',
          name: 'Mail',
          type: 'email',
          sender: 'from@example.com',
          recipients: ['to@example.com'],
          enabled: true,
        },
      ],
    });
  f.n.save('a', config, 'test');
  let allowed = true;
  f.n.customerReports = {
    authorizeDelivery: () => allowed,
    artifact: async () => {
      allowed = false;
      return { bytes: Buffer.from('pdf'), filename: 'report.pdf' };
    },
  };
  f.n.reportReady('a', 'report', 1, ['mail']);
  await f.n.tick();
  const row = f.n.history('a')[0];
  assert.equal(row.status, 'cancelled');
  assert.match(row.error, /report.*authorization/i);
  assert.equal(f.f.sends.length, 0);
});
test('B6 report authorization rejected immediately before transport is cancelled', async (t) => {
  const f = fixture(t);
  f.n.save('a', notificationConfigFixture(), 'test');
  let allowed = true;
  f.n.customerReports = { authorizeDelivery: () => allowed };
  f.n.post = async (_u, _p, _e, { beforeWrite }) => {
    allowed = false;
    beforeWrite();
  };
  f.n.reportReady('a', 'report', 1, ['lab-webhook']);
  await f.n.tick();
  assert.equal(f.n.history('a')[0].status, 'cancelled');
});
test('B7 re-enabling notifications cancels old pending alerts without cancelling destination tests', (t) => {
  const f = fixture(t),
    config = notificationConfigFixture();
  f.n.save('a', config, 'test');
  f.n.emit('a', 'publication.failed', 'old');
  f.n.test('a', 'lab-webhook', 'test');
  f.n.save('a', { ...config, enabled: false }, 'test');
  f.n.save('a', config, 'test');
  assert.equal(
    f.n.history('a').find((r) => r.eventType === 'publication.failed').status,
    'cancelled',
  );
  assert.equal(f.n.history('a').find((r) => r.eventType === 'test').status, 'pending');
});
test('B10 tick reads due rows only, checks certificates hourly and retains latest 200 old final rows', async (t) => {
  const f = fixture(t);
  f.store.put('tenant', {
    ...f.store.get('tenant', 'a'),
    settings: { codeSigning: { enabled: true, certificateThumbprint: 'thumb' } },
  });
  f.n.save('a', notificationConfigFixture(), 'test');
  for (let i = 0; i < 205; i++) {
    f.store.put('notificationEvent', {
      id: 'event-' + i,
      tenantId: 'a',
      directoryId: 'dir-a',
      type: 'publication.succeeded',
      occurredAt: '2020-01-01T00:00:00Z',
    });
    f.store.put('notificationOutbox', {
      id: 'old-' + i,
      tenantId: 'a',
      directoryId: 'dir-a',
      eventId: 'event-' + i,
      status: 'accepted',
      createdAt: new Date(Date.UTC(2020, 0, 1, 0, 0, i)).toISOString(),
    });
  }
  const all = f.store.all.bind(f.store);
  let builds = 0;
  f.store.all = (kind, ...args) => {
    assert.notEqual(kind, 'notificationOutbox', 'must select only due rows');
    if (kind === 'build') builds++;
    return all(kind, ...args);
  };
  await f.n.tick();
  await f.n.tick();
  assert.equal(builds, 1);
  assert.equal(all('notificationOutbox', 'a').length, 200);
  assert.equal(all('notificationEvent', 'a').length, 200);
});
test('B11 audit queries have a tenant and sequence index', (t) => {
  const f = fixture(t),
    plan = f.store.db
      .prepare(
        'EXPLAIN QUERY PLAN SELECT seq,at,action,detail FROM audit WHERE tenant=? AND seq>? ORDER BY seq LIMIT 1000',
      )
      .all('quiet', 1);
  assert.ok(
    plan.some((p) => /tenant.*seq|audit_tenant/i.test(p.detail)),
    JSON.stringify(plan),
  );
});
function riskFixture(t) {
  const f = fixture(t),
    risk = new RiskInsight(f.store, {
      now: f.now,
      map: {
        'google|chrome': {
          label: 'Chrome',
          aliases: ['Google Chrome'],
          cpe: 'cpe:2.3:a:google:chrome',
          kev: [['Google', 'Chrome']],
        },
      },
    });
  f.store.put('riskConfig', { id: 'global', enabled: true, intervalHours: 24 });
  f.store.put('recipe', { id: 'chrome', tenantId: 'a', name: 'Chrome', publisher: 'Google' });
  for (const [id, version, createdAt] of [
    ['old', '1.0', '2026-01-01'],
    ['new', '2.0', '2026-09-01'],
  ])
    f.store.put('publication', {
      id,
      tenantId: 'a',
      directoryId: 'dir-a',
      recipeId: 'chrome',
      appId: id,
      version,
      createdAt,
    });
  f.store.put('release', { id: 'a:chrome', tenantId: 'a', version: '3.0' });
  f.store.put('riskFeed', {
    id: 'kev',
    schemaVersion: 2,
    fetchedAt: new Date(f.now()).toISOString(),
    products: { 'google|chrome': [{ cve: 'CVE-2026-1' }] },
  });
  f.store.put('riskFeed', {
    id: 'nvd:cpe:2.3:a:google:chrome',
    schemaVersion: 2,
    fetchedAt: new Date(f.now()).toISOString(),
    complete: true,
    cves: [{ id: 'CVE-2026-1', score: 8, ranges: [{ endExcluding: '2.0' }] }],
  });
  return { ...f, risk };
}
test('B4 exploited CVEs require a complete version-matching NVD feed; retained publications do not alert', (t) => {
  const f = riskFixture(t),
    findings = f.risk.findings('a');
  assert.equal(findings.find((r) => r.version === '2.0').exploited.length, 0);
  assert.equal(findings.find((r) => r.version === '2.0').severity, null);
  const attention = new Attention(f.store, { riskInsight: f.risk });
  assert.equal(attention.forTenant('a').filter((r) => r.kind === 'risk').length, 0);
  f.store.put('inventory', {
    id: 'a',
    tenantId: 'a',
    directoryId: 'dir-a',
    apps: [{ name: 'Chrome', publisher: 'Google', version: '1.0', recipeId: 'chrome' }],
  });
  assert.equal(attention.forTenant('a').filter((r) => r.kind === 'risk').length, 1);
  f.store.put('riskFeed', { ...f.risk.feed('nvd:cpe:2.3:a:google:chrome'), complete: false });
  const old = f.risk.findings('a').find((r) => r.version === '1.0');
  assert.equal(old.exploited.length, 0);
  assert.equal(old.kevVersionAssessed, false);
  assert.equal(old.kevContext.length, 1);
});
test('B9 interrupted risk refresh retries within an hour and records completion only after success', async (t) => {
  const f = riskFixture(t);
  let calls = 0;
  f.risk.refresh = async () => {
    calls++;
    throw Error('Interrupted');
  };
  await assert.rejects(f.risk.tick(), /Interrupted/);
  assert.equal(f.risk.feed('run')?.fetchedAt, undefined);
  f.risk.refresh = async () => {
    calls++;
    return { errors: [] };
  };
  await f.risk.tick();
  assert.equal(calls, 1);
  f.advance(3600000);
  await f.risk.tick();
  assert.equal(calls, 2);
  assert.ok(f.risk.feed('run').fetchedAt);
});
test('B14 attention assesses only recipe-linked observations and uses a prebuilt alias index', (t) => {
  const f = riskFixture(t);
  f.store.put('softwareDiscoverySnapshot', {
    id: 'a',
    tenantId: 'a',
    directoryId: 'dir-a',
    apps: Array.from({ length: 1000 }, (_, i) => ({
      name: 'Unmanaged ' + i,
      publisher: 'Other',
      version: '1.0',
    })),
  });
  let calls = 0;
  const identity = f.risk.identity.bind(f.risk);
  f.risk.identity = (...args) => {
    calls++;
    return identity(...args);
  };
  new Attention(f.store, { riskInsight: f.risk }).forTenant('a');
  assert.ok(calls <= 2, 'Unmanaged inventory was assessed: ' + calls);
  f.risk.map = new Proxy(f.risk.map, {
    ownKeys() {
      throw Error('Alias map rebuilt');
    },
  });
  assert.equal(f.risk.identity({ name: 'Google Chrome', publisher: 'Google' }).label, 'Chrome');
});
test('B4 attention combines current purposes and alias-linked installed versions at worst severity', (t) => {
  const f = riskFixture(t);
  f.store.put('publication', {
    id: 'update',
    tenantId: 'a',
    directoryId: 'dir-a',
    recipeId: 'chrome',
    appId: 'update',
    version: '1.0',
    updatesOnly: true,
    createdAt: '2026-09-10',
  });
  f.store.put('softwareDiscoverySnapshot', {
    id: 'a',
    tenantId: 'a',
    directoryId: 'dir-a',
    apps: [{ name: 'Google Chrome 1.1', publisher: 'Google', version: '1.1' }],
  });
  const items = new Attention(f.store, { riskInsight: f.risk })
    .forTenant('a')
    .filter((r) => r.kind === 'risk');
  assert.equal(items.length, 1);
  assert.equal(items[0].severity, 'critical');
  assert.ok(
    f.risk.findings('a', { recipeLinked: true, current: true }).some((r) => r.version === '1.1'),
  );
  assert.ok(f.risk.findings('a').some((r) => r.version === '1.0'));
});
test('B5 a throw before delivery handling does not block later rows and the audit throttle survives restart', async (t) => {
  const f = fixture(t);
  f.n.save('a', notificationConfigFixture(), 'test');
  f.n.emit('a', 'publication.failed', 'first');
  f.advance(1);
  f.n.emit('a', 'publication.failed', 'second');
  const deliver = f.n.deliver.bind(f.n);
  let calls = 0;
  f.n.deliver = async (row) => {
    if (++calls === 1) throw Error('Unexpected configuration failure');
    return deliver(row);
  };
  await f.n.tick();
  assert.equal(f.f.sends.length, 1);
  const restarted = new Notifications(f.store, f.f.graph, Buffer.alloc(32), { now: f.now });
  restarted.tickError('a', Error('Again'));
  assert.equal(
    f.store.events('a').filter((e) => e.action === 'notifications.tick.failed').length,
    1,
  );
});
test('B10 retention keeps pending work and recent acceptance while removing orphaned delivered events', async (t) => {
  const f = fixture(t);
  f.n.save('a', notificationConfigFixture(), 'test');
  for (let i = 0; i < 205; i++)
    f.store.put('notificationEvent', {
      id: 'orphan-' + i,
      tenantId: 'a',
      directoryId: 'dir-a',
      type: 'publication.succeeded',
      occurredAt: '2020-01-01T00:00:00Z',
    });
  f.store.put('notificationOutbox', {
    id: 'pending',
    tenantId: 'a',
    directoryId: 'dir-a',
    eventId: 'orphan-0',
    status: 'pending',
    nextAttemptAt: f.now() + 3600000,
    createdAt: '2020-01-01T00:00:00Z',
  });
  f.store.put('notificationOutbox', {
    id: 'recent',
    tenantId: 'a',
    directoryId: 'dir-a',
    status: 'accepted',
    createdAt: '2020-01-01T00:00:00Z',
    acceptedAt: new Date(f.now()).toISOString(),
  });
  await f.n.tick();
  assert.ok(f.store.get('notificationEvent', 'orphan-0'));
  assert.ok(f.store.get('notificationOutbox', 'pending'));
  assert.ok(f.store.get('notificationOutbox', 'recent'));
  assert.ok(f.store.all('notificationEvent', 'a').length < 205);
});
