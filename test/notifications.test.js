import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import express from 'express';
import { Store } from '../server/store.js';
import { encrypt } from '../server/security.js';
import {
  Notifications,
  registerNotifications,
  notificationUrl,
  publicNotificationAddress,
  postNotification,
  notificationLocalTime,
  notificationQuiet,
  notificationNextAllowed,
  notificationPayload,
  notificationEvents,
} from '../server/notifications.js';
import { notificationFixture, notificationConfigFixture } from './notifications-fixture.js';
import { tempDir } from './temp.js';

function setup(t, { at = '2026-09-11T10:00:00Z', config = {} } = {}) {
  let now = Date.parse(at);
  const dir = tempDir('factory-notifications-'),
    store = new Store(join(dir, 'test.sqlite'), { now: () => now }),
    key = randomBytes(32),
    fixture = notificationFixture();
  store.put('tenant', { id: 'a', directoryId: 'directory-a', connectionStatus: 'connected' });
  store.put('tenant', { id: 'b', directoryId: 'directory-b', connectionStatus: 'connected' });
  const options = { ...fixture.options, now: () => now },
    service = new Notifications(store, fixture.graph, key, options);
  service.save('a', notificationConfigFixture(config), 'admin');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    store,
    key,
    fixture,
    options,
    service,
    setTime: (value) => (now = Date.parse(value)),
    advance: (ms) => (now += ms),
  };
}
test('notifications encrypt destinations, omit secrets from reads, remain disabled by default and redact event payloads', async (t) => {
  const { service, store, fixture } = setup(t);
  assert.equal(service.config('b').enabled, false);
  assert.ok(!JSON.stringify(store.get('notificationConfig', 'a')).includes('fixture-secret'));
  assert.ok(!JSON.stringify(service.view('a')).includes('fixture-secret'));
  store.audit('worker', 'a', 'publish.failed', {
    jobId: 'job-a',
    error: 'Bearer secret-token; installer payload secret',
  });
  await service.tick();
  assert.equal(fixture.sends.length, 1);
  assert.ok(fixture.sends[0].payload.text.includes('job-a'));
  assert.ok(!JSON.stringify(fixture.sends[0].payload).includes('secret'));
  assert.equal(service.history('a')[0].status, 'accepted');
  await service.tick();
  assert.equal(fixture.sends.length, 1);
  assert.equal(service.history('b').length, 0);
});
test('notification references accept safe version-token tildes while keeping bounds and rejecting unsafe characters', (t) => {
  const { service, store } = setup(t, { config: { events: ['update-health.issue'] } });
  for (const [index, resourceId] of [
    'a:app:installer:24.8.0_Build_4~a1b2c3d4',
    'x'.repeat(200),
    'x'.repeat(201),
    'version with spaces',
    '1.2.3+4',
    '<unsafe>',
    'path/ref',
  ].entries()) {
    service.emit('a', 'update-health.issue', 'reference-' + index, { resourceId });
    const event = store.all('notificationEvent', 'a').find((row) => row.resourceId === resourceId);
    if (index < 2) assert.equal(event.resourceId, resourceId);
    else assert.equal(event, undefined);
  }
  assert.equal(
    store.all('notificationEvent', 'a').filter((row) => row.resourceId === '').length,
    5,
  );
});
test('notifications recover after restart with bounded retries, stable provider event ids and redacted history', async (t) => {
  const { service, store, key, fixture, options, advance } = setup(t);
  fixture.failures = 100;
  store.audit('worker', 'a', 'publish.failed', { jobId: 'job-a' });
  await service.tick();
  const first = service.history('a')[0];
  assert.equal(first.status, 'pending');
  assert.ok(!first.error.includes('fixture-secret'));
  const restarted = new Notifications(store, fixture.graph, key, options);
  await restarted.tick();
  assert.equal(fixture.sends.length, 1);
  for (let minute = 1; minute <= 32; minute++) {
    advance(60000);
    if (minute === 20) fixture.failures = 0;
    await restarted.tick();
  }
  await restarted.tick();
  assert.equal(fixture.sends.length, 7);
  assert.equal(new Set(fixture.sends.map((s) => s.eventId)).size, 1);
  assert.equal(restarted.history('a')[0].status, 'accepted');
});
test('certain refusals back off for 24 hours and tests stop at five', async (t) => {
  const { service, fixture, advance } = setup(t);
  fixture.failures = 100;
  service.emit('a', 'publication.succeeded', 'one');
  await service.tick();
  for (const seconds of [30, 60, 120, 240, 480, 960, 1920, 3600]) {
    assert.equal(service.history('a')[0].nextAttemptAt, service.now() + seconds * 1000);
    advance(seconds * 1000);
    await service.tick();
  }
  assert.equal(service.history('a')[0].status, 'pending');
  advance(24 * 3600000);
  await service.tick();
  const [failed] = service.history('a');
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /24 hours/);
  assert.equal(fixture.sends.length, 10, 'one last attempt at the end');
  service.test('a', 'lab-webhook', 'admin');
  for (let i = 0; i < 6; i++) {
    await service.tick();
    advance(3600000);
  }
  assert.equal(fixture.sends.length, 15);
  assert.equal(service.history('a')[0].status, 'failed');
});
test('unknown outcomes count separately across an expired lease and legacy pending rows', async (t) => {
  const { service, fixture, store, advance, key, options } = setup(t);
  service.emit('a', 'publication.succeeded', 'one');
  const [legacy] = store.all('notificationOutbox', 'a');
  store.put('notificationOutbox', { ...legacy, attempts: 2 });
  fixture.failures = 10;
  for (let i = 0; i < 4; i++) {
    await service.tick();
    advance(3600000);
  }
  const [row] = store.all('notificationOutbox', 'a');
  assert.equal(row.attempts, 6);
  store.put('notificationOutbox', { ...row, status: 'sending', attempts: 7, leaseUntil: 0 });
  fixture.status = undefined;
  const restarted = new Notifications(store, fixture.graph, key, options);
  for (let i = 0; i < 3; i++) {
    await restarted.tick();
    advance(3600000);
  }
  assert.equal(fixture.sends.length, 6);
  assert.equal(restarted.history('a')[0].status, 'failed');
});
test('a broken destination defers its entire backlog without hiding a working one', async (t) => {
  const [broken] = notificationConfigFixture().destinations;
  const working = {
    ...broken,
    id: 'working',
    url: 'https://working.example.com/',
    events: ['publication.failed'],
  };
  const { service, store, advance } = setup(t, { config: { destinations: [broken, working] } });
  for (let i = 0; i < 25; i++) service.emit('a', 'publication.succeeded', String(i));
  advance(1000);
  service.emit('a', 'publication.failed', 'last');
  let down = true,
    failures = 0;
  const accepted = [];
  service.post = async (url, payload, id) => {
    if (down && url === broken.url) {
      failures++;
      throw Object.assign(Error(), { status: 429 });
    }
    accepted.push([url, id].join());
  };
  await service.tick();
  assert.equal(failures, 1);
  assert.equal(accepted.length, 1);
  const pending = store.all('notificationOutbox', 'a').filter((r) => r.status === 'pending');
  assert.equal(pending.length, 26);
  assert.equal(
    pending.reduce((n, r) => n + r.attempts, 0),
    1,
  );
  assert.ok(pending.every((r) => r.nextAttemptAt === service.now() + 30000));
  down = false;
  advance(30000);
  await service.tick();
  assert.equal(accepted.length, 21);
  await service.tick();
  assert.equal(new Set(accepted).size, 27);
  assert.equal(accepted.length, 27);
});
test('a message the service always refuses does not hold up the others', async (t) => {
  const { service, store, advance } = setup(t);
  for (let i = 0; i < 6; i++) service.emit('a', 'publication.succeeded', String(i));
  const refused = store.all('notificationOutbox', 'a').sort((a, b) => (a.id < b.id ? -1 : 1))[0],
    accepted = new Set();
  service.post = async (_url, _payload, id) => {
    if (id === refused.eventId) throw Object.assign(Error(), { status: 500 });
    accepted.add(id);
  };
  await service.tick();
  const waiting = store.all('notificationOutbox', 'a').filter((r) => !r.attempts);
  assert.ok(waiting.length && waiting.every((r) => /another message/.test(r.error)));
  advance(30000);
  await service.tick();
  assert.equal(accepted.size, 5);
  assert.equal(store.get('notificationOutbox', refused.id, 'a').status, 'pending');
});
test('a refused message of one customer does not hold up others at a shared destination', async (t) => {
  const { service, store, advance } = setup(t),
    url = 'https://hub.example.com/',
    [webhook] = notificationConfigFixture().destinations;
  service.save(
    '*',
    notificationConfigFixture({ destinations: [{ ...webhook, id: 'shared', url }] }),
    'admin',
  );
  service.emit('a', 'publication.succeeded', 'refused');
  const [refused] = store.all('notificationEvent', 'a'),
    accepted = new Set();
  service.post = async (to, _payload, id) => {
    if (to !== url) return;
    if (id === refused.id) throw Object.assign(Error(), { status: 500 });
    accepted.add(id);
  };
  await service.tick();
  for (let i = 0; i < 5; i++) service.emit('b', 'publication.succeeded', String(i));
  advance(30000);
  await service.tick();
  assert.equal(accepted.size, 5);
  const row = store
    .all('notificationOutbox', 'a')
    .find((r) => r.destinationScope === '*' && r.eventId === refused.id);
  assert.deepEqual([row.status, row.attempts], ['pending', 2]);
});
for (const [name, sameCustomer] of [
  ['the same customer', true],
  ['another customer', false],
])
  test(`a new refused message does not hold up an often retried one of ${name}`, async (t) => {
    const { service, store, advance } = setup(t),
      url = 'https://hub.example.com/',
      [webhook] = notificationConfigFixture().destinations;
    service.save(
      '*',
      notificationConfigFixture({ destinations: [{ ...webhook, id: 'shared', url }] }),
      'admin',
    );
    let down = true;
    const refused = new Set(),
      accepted = [];
    service.post = async (to, _payload, id) => {
      if (to !== url) return;
      if (down || refused.has(id)) throw Object.assign(Error(), { status: 500 });
      accepted.push(id);
    };
    service.emit('b', 'publication.succeeded', 'good');
    const [good] = store.all('notificationEvent', 'b');
    const run = async (minutes) => {
      for (let i = 0; i < minutes; i++) {
        await service.tick();
        advance(60000);
      }
    };
    await run(12 * 60);
    down = false;
    const customer = sameCustomer ? 'b' : 'a';
    service.emit(customer, 'publication.succeeded', 'refused');
    refused.add(store.all('notificationEvent', customer).find((e) => e.id !== good.id).id);
    await run(62);
    assert.deepEqual(accepted, [good.id]);
  });
test('messages of one customer at a shared destination do not hold up another customer', async (t) => {
  const { service, store, advance } = setup(t),
    url = 'https://hub.example.com/',
    [webhook] = notificationConfigFixture().destinations;
  service.save(
    '*',
    notificationConfigFixture({ destinations: [{ ...webhook, id: 'shared', url }] }),
    'admin',
  );
  let down = true;
  const own = [];
  service.post = async (to, _payload, id) => {
    if (to === url && down) throw Object.assign(Error(), { status: 500 });
    if (to !== url) own.push(id);
  };
  service.emit('a', 'publication.succeeded', 'first');
  await service.tick();
  down = false;
  for (let i = 0; i < 40; i++) service.emit('b', 'publication.succeeded', String(i));
  service.emit('a', 'publication.succeeded', 'second');
  const second = store.all('notificationEvent', 'a').find((e) => !own.includes(e.id));
  // The retried shared message heads the queue of this customer, with only its own message behind.
  for (const row of store.all('notificationOutbox', 'a'))
    if (row.destinationScope === '*')
      if (row.eventId === second.id) store.remove('notificationOutbox', row.id);
      else store.put('notificationOutbox', { ...row, nextAttemptAt: 0 });
  advance(30000);
  await service.tick();
  assert.ok(own.includes(second.id));
});
test('a message from before a long stop of the console is still sent', async (t) => {
  const { service, fixture, advance } = setup(t);
  service.emit('a', 'publication.succeeded', 'one');
  advance(25 * 3600000);
  await service.tick();
  assert.equal(fixture.sends.length, 1);
  assert.equal(service.history('a')[0].status, 'accepted');
});
test('an attempt without a connection is never counted as possibly accepted', async (t) => {
  const { service, store, advance } = setup(t),
    connect = () => Object.assign(Error(), { code: 'ETIMEDOUT', syscall: 'connect' });
  let error = Object.assign(new AggregateError([connect(), connect()]), { code: 'ETIMEDOUT' });
  service.post = async () => {
    throw Object.assign(Error('Request failed', { cause: error }));
  };
  service.emit('a', 'publication.succeeded', 'one');
  for (let i = 0; i < 6; i++) {
    await service.tick();
    advance(3600000);
  }
  let [row] = store.all('notificationOutbox', 'a');
  assert.deepEqual([row.status, row.attempts, row.uncertainAttempts], ['pending', 6, 0]);
  error = Object.assign(Error(), { code: 'ECONNRESET', syscall: 'read' });
  await service.tick();
  [row] = store.all('notificationOutbox', 'a');
  assert.equal(row.uncertainAttempts, 1);
});
test('quiet hours protect the first attempt and pausing suspends retries', async (t) => {
  const config = { quietHours: { enabled: true, start: '22:00', end: '07:00' } };
  const { service, fixture, advance } = setup(t, { at: '2026-09-11T21:00:00Z', config });
  service.emit('a', 'publication.succeeded', 'one');
  await service.tick();
  assert.equal(fixture.sends.length, 0);
  advance(33 * 3600000);
  fixture.failures = 1;
  await service.tick();
  assert.equal(service.history('a')[0].status, 'pending');
  service.save('a', notificationConfigFixture({ ...config, enabled: false }), 'admin');
  advance(3600000);
  await service.tick();
  assert.equal(fixture.sends.length, 1);
  service.save('a', notificationConfigFixture(config), 'admin');
  await service.tick();
  assert.equal(service.history('a')[0].status, 'cancelled');
  assert.equal(fixture.sends.length, 1);
});
test('expired sending leases retry after crash; exhausted leases do not exceed bound', async (t) => {
  const { service, store, fixture, advance } = setup(t);
  service.emit('a', 'publication.succeeded', 'one');
  let [row] = store.all('notificationOutbox', 'a');
  assert.ok(!('destinationRevision' in service.history('a')[0]));
  store.put('notificationOutbox', {
    ...row,
    status: 'sending',
    attempts: 1,
    leaseUntil: service.now() + 120000,
  });
  await service.tick();
  assert.equal(fixture.sends.length, 0);
  advance(120001);
  await service.tick();
  assert.equal(fixture.sends.length, 1);
  assert.equal(service.history('a')[0].attempts, 2);
  service.emit('a', 'publication.succeeded', 'two');
  row = store.all('notificationOutbox', 'a').find((r) => r.status === 'pending');
  store.put('notificationOutbox', { ...row, status: 'sending', attempts: 5, leaseUntil: 0 });
  await service.tick();
  assert.equal(fixture.sends.length, 1);
  assert.equal(service.history('a').find((r) => r.id === row.id).status, 'failed');
});
test('destination edits cancel pending records and preserve cancellation while old request completes', async (t) => {
  const f = setup(t);
  let finish;
  f.service.post = () => new Promise((r) => (finish = r));
  f.service.emit('a', 'publication.succeeded', 'one');
  const tick = f.service.tick();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.service.history('a')[0].status, 'sending');
  f.service.save(
    'a',
    notificationConfigFixture({
      destinations: [
        {
          id: 'lab-webhook',
          name: 'Changed',
          type: 'webhook',
          url: 'https://other.example.com/new',
          enabled: true,
        },
      ],
    }),
    'admin',
  );
  finish();
  await tick;
  assert.equal(f.service.history('a')[0].status, 'cancelled');
});
test('changing customer directory disables configuration and prevents old credentials, queued events and digest leakage', async (t) => {
  const { service, store, fixture } = setup(t, {
    config: { digest: { enabled: true, time: '23:00' }, criticalOverride: false },
  });
  service.emit('a', 'publication.succeeded', 'held');
  service.test('a', 'lab-webhook', 'operator');
  store.put('tenant', { ...store.get('tenant', 'a'), directoryId: 'replacement-directory' });
  assert.equal(service.view('a').config.enabled, false);
  assert.equal(service.view('a').pendingDigest, 0);
  await service.tick();
  assert.equal(fixture.sends.length, 0);
  service.save('a', notificationConfigFixture(), 'admin');
  await service.tick();
  assert.equal(fixture.sends.length, 0);
});
test('local digests skip nonexistent spring times and deduplicate repeated autumn times', async (t) => {
  const { service, fixture, setTime } = setup(t, {
    at: '2026-03-29T00:59:00Z',
    config: { digest: { enabled: true, time: '02:30' }, criticalOverride: false },
  });
  service.emit('a', 'publication.succeeded', 'spring');
  await service.tick();
  assert.equal(fixture.sends.length, 0);
  setTime('2026-03-29T01:00:00Z');
  await service.tick();
  assert.equal(fixture.sends.length, 1);
  assert.equal(fixture.sends[0].payload.type, 'digest');
  assert.equal(notificationLocalTime(service.now(), 'Europe/Berlin').time, '03:00');
  setTime('2026-10-25T00:30:00Z');
  service.emit('a', 'publication.succeeded', 'fall-one');
  await service.tick();
  assert.equal(fixture.sends.length, 2);
  setTime('2026-10-25T01:30:00Z');
  service.emit('a', 'publication.succeeded', 'fall-two');
  await service.tick();
  assert.equal(fixture.sends.length, 2);
  assert.equal(service.view('a').pendingDigest, 1);
});
test('quiet hours defer across DST, while configured critical overrides deliver immediately', async (t) => {
  const config = {
    quietHours: { enabled: true, start: '22:00', end: '07:00' },
    criticalOverride: true,
  };
  const { service, fixture, setTime } = setup(t, { at: '2026-03-28T22:30:00Z', config });
  service.emit('a', 'publication.succeeded', 'normal');
  service.emit('a', 'publication.failed', 'critical');
  await service.tick();
  assert.equal(fixture.sends.length, 1);
  assert.equal(fixture.sends[0].payload.type, 'publication.failed');
  const c = service.config('a'),
    allowed = notificationNextAllowed(c, service.now());
  assert.equal(notificationLocalTime(allowed, c.timezone).time, '07:00');
  assert.equal(notificationQuiet(c, allowed), false);
  setTime(new Date(allowed).toISOString());
  await service.tick();
  assert.equal(fixture.sends.length, 2);
});
test('observers honor real audit contracts, approval delays, transition outcomes and detectable signer expiry', async (t) => {
  const { service, store, fixture, advance } = setup(t);
  store.audit('operator', 'a', 'rollout.pause', { rolloutId: 'rollout-one' });
  store.audit('worker', 'a', 'transition.failed', {
    transitionId: 'transition-one',
    error: 'secret',
  });
  store.put('rollout', {
    id: 'rollout-one',
    tenantId: 'a',
    status: 'active',
    createdAt: new Date(service.now()).toISOString(),
    rings: [{ status: 'pending', requireApproval: true, delayHours: 1 }],
  });
  store.put('tenant', {
    ...store.get('tenant', 'a'),
    settings: { codeSigning: { enabled: true, certificateThumbprint: 'A'.repeat(40) } },
  });
  store.put('build', {
    id: 'build-one',
    tenantId: 'a',
    codeSigning: {
      enabled: true,
      certificateThumbprint: 'A'.repeat(40),
      certificateExpiresAt: new Date(service.now() + 3 * 86400000).toISOString(),
    },
  });
  await service.tick();
  assert.deepEqual(fixture.sends.map((s) => s.payload.type).sort(), [
    'certificate.expiring',
    'rollout.paused',
    'version.transition',
  ]);
  assert.match(
    fixture.sends.find((s) => s.payload.type === 'version.transition').payload.text,
    /failed/,
  );
  advance(3600001);
  await service.tick();
  assert.equal(fixture.sends.filter((s) => s.payload.type === 'approval.needed').length, 1);
  await service.tick();
  assert.equal(fixture.sends.length, 4);
});
test('Graph email uses scoped tenant sender and configured recipients; Teams and Slack use compatible safe payloads', async (t) => {
  const { service, store, fixture } = setup(t, {
    config: {
      destinations: [
        {
          id: 'mail',
          name: 'Email',
          type: 'email',
          sender: 'sender@example.com',
          recipients: ['ops@example.com'],
          enabled: true,
        },
        {
          id: 'teams',
          name: 'Teams',
          type: 'teams',
          url: 'https://workflow.example.com/hook',
          enabled: true,
        },
        {
          id: 'slack',
          name: 'Slack',
          type: 'slack',
          url: 'https://hooks.slack.com/services/fixture',
          enabled: true,
        },
      ],
    },
  });
  store.audit('worker', 'a', 'publish.succeeded', { jobId: 'job-a' });
  await service.tick();
  assert.equal(fixture.sends.length, 3);
  const mail = fixture.sends.find((s) => s.transport === 'graph');
  assert.equal(mail.tenantId, 'a');
  assert.equal(mail.path, '/users/sender%40example.com/sendMail');
  assert.equal(mail.body.message.toRecipients[0].emailAddress.address, 'ops@example.com');
  assert.equal(
    fixture.sends.find((s) => s.payload?.attachments).payload.attachments[0].content.type,
    'AdaptiveCard',
  );
  assert.equal(
    fixture.sends.find((s) => s.payload?.blocks).payload.blocks[0].text.type,
    'plain_text',
  );
});
test('Graph sign-in and HTTP refusals leave five uncertain submissions available', async (t) => {
  const { service, fixture, advance } = setup(t, {
    config: {
      destinations: [
        {
          id: 'mail',
          name: 'Email',
          type: 'email',
          sender: 'sender@example.com',
          recipients: ['ops@example.com'],
          enabled: true,
        },
      ],
    },
  });
  let calls = 0;
  fixture.graph.request = async (_tenant, _path, _method, _body, options) => {
    calls++;
    if (calls === 1) throw Object.assign(Error(), { code: 'GRAPH_TIMEOUT' });
    options.beforeWrite();
    options.onDispatch();
    if (calls <= 4) throw Object.assign(Error(), { httpStatus: [408, 429, 503][calls - 2] });
    throw Object.assign(Error(), { code: 'GRAPH_TIMEOUT' });
  };
  service.emit('a', 'publication.succeeded', 'one');
  for (let i = 0; i < 10; i++) {
    await service.tick();
    advance(3600000);
  }
  assert.equal(calls, 9);
  assert.equal(service.history('a')[0].status, 'failed');
});
test('webhook validation blocks private and reserved destinations, mixed DNS, and redirects with pinned public DNS', async () => {
  for (const url of [
    'http://example.com',
    'https://127.0.0.1',
    'https://user:pass@example.com',
    'https://example.com:8443',
    'https://[::1]',
    'https://192.168.1.1',
    'https://example.internal',
  ])
    assert.throws(() => notificationUrl(url));
  for (const ip of [
    '10.1.1.1',
    '169.254.169.254',
    '100.64.1.1',
    '::ffff:127.0.0.1',
    '2001:db8::1',
    '2001:2::1',
    '2002:0808:0808::1',
  ])
    assert.equal(publicNotificationAddress(ip), false, ip);
  assert.equal(publicNotificationAddress('8.8.8.8'), true);
  assert.equal(publicNotificationAddress('2606:4700:4700::1111'), true);
  await assert.rejects(
    postNotification('https://example.com/hook', {}, 'evt', {
      resolve: async () => [
        { address: '8.8.8.8', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ],
      request: () => assert.fail('No request to private DNS'),
    }),
  );
  let calls = 0;
  await assert.rejects(
    postNotification('https://example.com/hook', {}, 'evt', {
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      request: (_url, opts, callback) => {
        calls++;
        opts.lookup('example.com', {}, (err, address, family) => {
          assert.equal(address, '8.8.8.8');
          assert.equal(family, 4);
        });
        assert.equal(opts.headers['X-PackageFactory-Event-Id'], 'evt');
        const req = new EventEmitter();
        req.end = () => callback({ statusCode: 302, resume() {} });
        return req;
      },
    }),
    (e) => e.status === 302,
  );
  assert.equal(calls, 1);
});
test('configured test works while notifications are off, forbids arbitrary destinations, and rate limits', async (t) => {
  const { service, fixture } = setup(t, { config: { enabled: false } });
  assert.throws(() => service.test('a', 'not-saved', 'operator'));
  service.test('a', 'lab-webhook', 'operator');
  assert.throws(
    () => service.test('a', 'lab-webhook', 'operator'),
    (e) => e.status === 429,
  );
  await service.tick();
  assert.equal(fixture.sends.length, 1);
  assert.equal(service.history('a')[0].eventType, 'test');
});
test('notification HTTP endpoints enforce admin configuration, viewer test restrictions and tenant scope', async (t) => {
  const { service, store } = setup(t),
    app = express(),
    scoped = express.Router({ mergeParams: true });
  app.use(express.json());
  app.use('/api/tenants/:tenantId', scoped);
  scoped.use((req, res, next) => {
    req.user = { id: 'test-user', role: req.headers['x-role'] || 'viewer' };
    if (req.params.tenantId !== 'a') return res.sendStatus(404);
    req.tenant = store.get('tenant', 'a');
    next();
  });
  registerNotifications(scoped, { notifications: service });
  app.use((e, req, res, next) => res.status(e.status || 400).json({ error: e.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/tenants`;
  assert.equal((await fetch(base + '/a/notifications')).status, 200);
  assert.equal((await fetch(base + '/b/notifications')).status, 404);
  assert.equal(
    (
      await fetch(base + '/a/notifications/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-role': 'operator' },
        body: JSON.stringify(notificationConfigFixture()),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(base + '/a/notifications/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ destinationId: 'lab-webhook' }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(base + '/a/notifications/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-role': 'operator' },
        body: JSON.stringify({ destinationId: 'lab-webhook', url: 'https://attacker.example.com' }),
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await fetch(base + '/a/notifications/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-role': 'operator' },
        body: JSON.stringify({ destinationId: 'lab-webhook', version: 'older' }),
      })
    ).status,
    409,
  );
});
test('notification browser cache rejects a stale response after same-id customer directory changes', async () => {
  let complete;
  const context = {
    tenantId: 'a',
    state: { tenant: { directoryId: 'old-directory' } },
    page: 'notifications',
    api: () => new Promise((r) => (complete = r)),
    render: () => assert.fail('Stale directory must not render'),
    $: () => null,
    Map,
  };
  vm.createContext(context);
  for (const file of ['notifications-ui.js', 'notification-destinations-ui.js'])
    vm.runInContext(readFileSync(new URL('../public/' + file, import.meta.url), 'utf8'), context);
  const pending = vm.runInContext('loadNotifications()', context);
  context.state.tenant.directoryId = 'new-directory';
  complete({ directoryId: 'old-directory', config: notificationConfigFixture() });
  await pending;
  assert.equal(vm.runInContext('notificationsCache.size', context), 0);
  assert.equal(vm.runInContext('notificationsLoads.size', context), 0);
});
test('time zone choices retain saved aliases and display date-specific and fractional UTC offsets', (t) => {
  const { service } = setup(t, { config: { timezone: 'US/Eastern' } }),
    choices = service.view('a').timezones,
    context = vm.createContext({ Map });
  assert.equal(choices.filter((zone) => zone === 'US/Eastern').length, 1);
  assert.ok(choices.includes('UTC') && choices.includes('Europe/Berlin'));
  for (const zone of choices) assert.doesNotThrow(() => notificationLocalTime(Date.now(), zone));
  vm.runInContext(
    readFileSync(new URL('../public/notifications-ui.js', import.meta.url), 'utf8'),
    context,
  );
  for (const [zone, at, expected] of [
    ['Europe/Berlin', '2026-01-15T12:00:00Z', 'UTC+01:00'],
    ['Europe/Berlin', '2026-07-15T12:00:00Z', 'UTC+02:00'],
    ['US/Eastern', '2026-07-15T12:00:00Z', 'UTC-04:00'],
    ['Asia/Calcutta', '2026-07-15T12:00:00Z', 'UTC+05:30'],
    ['UTC', '2026-07-15T12:00:00Z', 'UTC+00:00'],
  ]) {
    assert.equal(context.timezoneInfo(zone, new Date(at)).offset, expected);
  }
  const info = context.timezoneInfo('America/New_York');
  assert.equal(info.name, 'New York');
  assert.ok(info.search.includes(context.timezoneSearch('New_York')));
});

test('switching from digests to individual messages releases held events without duplicating them', async (t) => {
  const { service, fixture } = setup(t, {
    config: { digest: { enabled: true, time: '23:00' }, criticalOverride: false },
  });
  service.emit('a', 'publication.succeeded', 'held');
  await service.tick();
  assert.equal(fixture.sends.length, 0);
  assert.equal(service.view('a').pendingDigest, 1);
  service.save('a', notificationConfigFixture(), 'admin');
  await service.tick();
  assert.equal(service.view('a').pendingDigest, 0);
  assert.equal(fixture.sends.length, 1);
  service.save('a', notificationConfigFixture(), 'admin');
  await service.tick();
  assert.equal(fixture.sends.length, 1);
});
test('an unrelated save keeps waiting messages, a real change cancels them', (t) => {
  for (const type of ['webhook', 'teams', 'slack']) {
    const f = setup(t),
      url = 'https://notifications.example.com/one?key=fixture-secret',
      // Stored by an earlier version, with its own order of the fields.
      stored = { id: 'ops', name: 'Operations', url, enabled: true, type };
    f.store.put('notificationConfig', {
      id: 'a',
      tenantId: 'a',
      directoryId: 'directory-a',
      encrypted: encrypt(
        JSON.stringify(notificationConfigFixture({ destinations: [stored] })),
        f.key,
      ),
    });
    const status = () => f.store.all('notificationOutbox', 'a').map((row) => row.status),
      save = (destination, changes = {}) =>
        f.service.save(
          'a',
          notificationConfigFixture({ destinations: [destination], ...changes }),
          'admin',
        );
    f.service.emit('a', 'publication.failed', 'one');
    const [{ destinationRevision }] = f.store.all('notificationOutbox', 'a');
    // As the page sends it: without the address, which it never receives.
    const revision = f.service.view('a').config.destinations[0].revision;
    save({ type, enabled: true, name: 'Operations', id: 'ops', revision }, { timezone: 'UTC' });
    const restarted = new Notifications(f.store, f.fixture.graph, f.key, f.options);
    assert.equal(restarted.view('a').config.destinations[0].revision, revision);
    assert.deepEqual(status(), ['pending'], type);
    assert.deepEqual(f.service.config('a').destinations, [stored]);
    f.service.emit('a', 'publication.failed', 'two');
    assert.deepEqual(
      f.store.all('notificationOutbox', 'a').map((row) => row.destinationRevision),
      [destinationRevision, destinationRevision],
    );
    const other = 'https://notifications.example.com/two?key=fixture-secret';
    save({ id: 'ops', name: 'Operations', type, enabled: true, url: other });
    assert.deepEqual(status(), ['cancelled', 'cancelled'], type);
  }
});
test('of two saves at the same time only the first one counts', (t) => {
  const { service } = setup(t),
    { version } = service.view('a');
  const [destination] = service.view('a').config.destinations,
    { configured, host, ...input } = destination;
  const settings = (changes) => notificationConfigFixture({ destinations: [input], ...changes });
  const first = service.save('a', { ...settings({ timezone: 'UTC' }), version }, 'admin');
  assert.notEqual(first.version, version);
  assert.throws(() => service.save('a', { ...settings({ enabled: false }), version }, 'admin'), {
    status: 409,
    code: 'NOTIFICATIONS_CHANGED',
  });
  assert.equal(service.config('a').enabled, true);
  assert.equal(service.config('a').timezone, 'UTC');
  // A test for settings that are others by now is not sent either.
  assert.throws(() => service.test('a', destination.id, 'operator', 'a', version), {
    status: 409,
    code: 'NOTIFICATIONS_CHANGED',
  });
  assert.equal(service.view('a').history.length, 0);
  assert.equal(service.test('a', destination.id, 'operator', 'a', first.version).history.length, 1);
  service.save('a', { ...settings({ enabled: false }), version: first.version }, 'admin');
  // A caller that names no version replaces the settings, as before.
  service.save('a', settings(), 'admin');
  assert.equal(service.config('a').enabled, true);
});
test('an event is delivered as critical exactly when its label says so', (t) => {
  const { service, store } = setup(t, { config: { events: [...notificationEvents] } }),
    credential = (band) => ({
      credential: { type: 'client-secret', band, notAfter: '2026-10-01T00:00:00Z' },
    });
  const situations = {
    Critical: [[{}, true]],
    'Critical when expired': [
      [credential(0), true],
      [credential(7), false],
    ],
    'Critical when it fails': [
      [{ outcome: 'failed' }, true],
      [{ outcome: 'completed' }, false],
    ],
    'Critical when the risk is critical': [
      [{ severity: 'critical' }, true],
      [{ severity: 'high' }, false],
    ],
    undefined: [[{}, false]],
  };
  const { criticalEvents } = service.view('a');
  for (const type of notificationEvents)
    for (const [index, [options, critical]] of situations[criticalEvents[type]].entries()) {
      service.emit('a', type, `source-${index}`, options);
      const event = store.all('notificationEvent', 'a').findLast((row) => row.type === type);
      assert.equal(event.critical, critical, `${type} ${JSON.stringify(options)}`);
      store.remove('notificationEvent', event.id);
    }
});

for (const digest of [false, true])
  test(
    'a queued reach warning waits for resume and rechecks the same incident after restart, digest ' +
      digest,
    async (t) => {
      for (const resolved of [false, true]) {
        const { service, store, fixture, key, options, advance } = setup(t, {
          config: {
            events: ['update-health.issue'],
            digest: { enabled: digest, time: '09:00' },
            timezone: 'UTC',
            criticalOverride: false,
            quietHours: { enabled: true, start: '09:00', end: '11:00' },
          },
        });
        const issue = {
          id: 'issue',
          tenantId: 'a',
          directoryId: 'directory-a',
          recipeId: 'recipe',
          appId: 'app',
          class: 'reaches-no-device',
          status: 'open',
          incidentId: 'incident',
          deviceCount: 1,
          evidenceAt: new Date(options.now()).toISOString(),
        };
        const subscription = {
          id: 'a:recipe',
          tenantId: 'a',
          enabled: true,
          autoPublish: true,
          paused: true,
        };
        issue.publicationId = 'pub';
        store.put('recipe', { id: 'recipe', tenantId: 'a' });
        store.put('publication', {
          id: 'pub',
          appId: 'app',
          recipeId: 'recipe',
          tenantId: 'a',
          directoryId: 'directory-a',
        });
        store.put('updateHealthIssue', issue);
        await service.tick();
        const [queued] = store.all('notificationOutbox');
        assert.equal(queued.nextAttemptAt, options.now() + 3600000);
        store.put('subscription', subscription);
        store.put('updateHealthIssue', {
          ...issue,
          status: 'resolved',
          resolutionReason: 'updates-paused',
        });
        advance(3600000);
        await service.tick();
        assert.equal(fixture.sends.length, 0);
        const held = service.history('a').find((r) => r.reachesNoDevice);
        assert.match(held.detail, /updates are paused/);
        assert.equal(held.nextAttemptAt, undefined);
        assert.equal(held.error, undefined);
        if (digest)
          assert.match(
            service.history('a').find((r) => r.eventType === 'digest').detail,
            /queued separately/,
          );
        store.put('subscription', { ...subscription, paused: false });
        store.put('updateHealthIssue', { ...issue, status: resolved ? 'resolved' : 'open' });
        const restarted = new Notifications(store, fixture.graph, key, options);
        await restarted.tick();
        await restarted.tick();
        assert.equal(fixture.sends.length, resolved ? 0 : 1);
        assert.deepEqual(
          store
            .all('notificationOutbox')
            .map((r) => r.id)
            .sort(),
          digest
            ? [
                queued.id,
                store.all('notificationOutbox').find((r) => r.eventType === 'update-health.issue')
                  .id,
              ].sort()
            : [queued.id],
        );
      }
    },
  );

for (const type of ['webhook', 'teams'])
  test('same-host replacement conflicts for ' + type, (t) => {
    const config = notificationConfigFixture();
    config.destinations[0].type = type;
    const { service } = setup(t, { config });
    const { host, configured, ...seen } = service.view('a').config.destinations[0];
    const replace = (path) =>
      service.save(
        'a',
        { ...config, destinations: [{ ...seen, url: 'https://' + host + '/' + path }] },
        'admin',
      );
    const first = replace('first');
    assert.throws(() => replace('second'), { status: 409, code: 'NOTIFICATIONS_CHANGED' });
    assert.notEqual(first.config.destinations[0].revision, seen.revision);
    assert.match(seen.revision, /^[0-9a-f-]{36}$/);
    assert.ok(!JSON.stringify(first).includes('/first'));
    assert.equal(service.config('a').destinations[0].url, 'https://' + host + '/first');
    assert.ok(!('revision' in service.config('a').destinations[0]));
  });

test('equal disabled quiet times are explained when enabled', (t) => {
  const quietHours = { enabled: false, start: '11:00', end: '11:00' };
  const { service } = setup(t, { config: { quietHours } });
  assert.throws(
    () =>
      service.save(
        'a',
        notificationConfigFixture({ quietHours: { ...quietHours, enabled: true } }),
        'admin',
      ),
    /different start and end/,
  );
  assert.equal(service.config('a').quietHours.enabled, false);
});

test('mixed digest separates paused items per destination across retry and restart', async (t) => {
  const [d] = notificationConfigFixture().destinations;
  const destinations = ['accepted', 'uncertain', 'waiting'].map((id) => ({
    ...d,
    id,
    url: 'https://example.com/' + id,
  }));
  const { service, store, options, key, fixture, advance } = setup(t, {
    config: {
      events: ['publication.failed', 'update-health.issue'],
      destinations,
      digest: { enabled: true, time: '09:00' },
      criticalOverride: false,
      timezone: 'UTC',
    },
  });
  const issue = {
    id: 'issue',
    tenantId: 'a',
    directoryId: 'directory-a',
    recipeId: 'recipe',
    publicationId: 'p',
    appId: 'app',
    class: 'reaches-no-device',
    status: 'open',
    incidentId: 'incident',
    deviceCount: 1,
    evidenceAt: new Date(options.now()).toISOString(),
  };
  store.put('recipe', { id: 'recipe', tenantId: 'a' });
  store.put('publication', {
    id: 'p',
    tenantId: 'a',
    recipeId: 'recipe',
    appId: 'app',
    directoryId: 'directory-a',
  });
  store.put('updateHealthIssue', issue);
  service.emit('a', 'publication.failed', 'job');
  service.observe(store.get('tenant', 'a'));
  service.digest('a');
  const rows = store.all('notificationOutbox');
  await service.deliver(rows.find((r) => r.destinationId === 'accepted'));
  service.post = async () => {
    throw Error('response lost');
  };
  await service.deliver(rows.find((r) => r.destinationId === 'uncertain'));
  const pause = (paused) =>
    store.put('subscription', {
      id: 'a:recipe',
      tenantId: 'a',
      enabled: true,
      autoPublish: true,
      paused,
    });
  pause(true);
  advance(30000);
  const sent = [];
  const restart = () =>
    new Notifications(store, fixture.graph, key, {
      ...options,
      post: async (url, payload, id) => {
        sent.push([url.split('/').pop(), payload.text, id]);
        if (url.endsWith('uncertain') && sent.filter(([name]) => name === 'uncertain').length === 1)
          throw Object.assign(Error(), { status: 503 });
      },
    });
  await restart().tick();
  assert.equal(sent.length, 2);
  assert.ok(sent.every(([, text]) => text.includes('1 events')));
  pause(false);
  advance(60000);
  await restart().tick();
  await restart().tick();
  const singles = store
    .all('notificationOutbox')
    .filter((r) => r.eventType === 'update-health.issue');
  assert.deepEqual(singles.map((r) => r.destinationId).sort(), ['uncertain', 'waiting']);
  assert.ok(singles.every((r) => r.status === 'accepted' && r.attempts === 1));
  assert.equal(sent.length, 5);
  assert.ok(
    sent
      .filter(([, text]) => text.includes('digest'))
      .every(([, text]) => text.includes('1 events')),
  );
});

test('seeded pauses, restarts and refusals preserve digest and hub deliveries', async (t) => {
  let seed = 137;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  for (let run = 0; run < 6; run++) {
    const [d] = notificationConfigFixture().destinations;
    const destinations = (ids) => ids.map((id) => ({ ...d, id, url: 'https://example.com/' + id }));
    const events = ['publication.failed', 'update-health.issue'];
    const { service, store, fixture, key, advance, options } = setup(t, {
      config: {
        events,
        criticalOverride: false,
        destinations: destinations(['x', 'y']),
        digest: { enabled: true, time: '00:00' },
      },
    });
    // Randomized scheduling uses a disposable database and restarts the worker only.
    store.db.exec('PRAGMA synchronous=OFF');
    service.save(
      '*',
      notificationConfigFixture({ events, destinations: destinations(['hub']) }),
      'admin',
    );
    store.put('recipe', { id: 'r', tenantId: 'a' });
    const replacing = run % 3 === 1,
      removed = run % 3 === 2;
    let moved = false;
    const issue = () => {
      for (const id of ['one', 'two']) {
        store.put('updateHealthIssue', {
          id,
          publicationId: moved ? 'next' : id,
          appId: moved ? 'next' : id,
          version: moved ? '3.0' : '2.0',
          tenantId: 'a',
          directoryId: 'directory-a',
          recipeId: 'r',
          status: 'open',
          class: 'reaches-no-device',
          deviceCount: 1,
          incidentId: id,
          evidenceAt: new Date(options.now()).toISOString(),
        });
      }
    };
    for (const id of ['one', 'two'])
      store.put('publication', {
        id,
        appId: id,
        tenantId: 'a',
        recipeId: 'r',
        directoryId: 'directory-a',
      });
    let paused = false,
      settling = false;
    const toggle = () =>
      store.put('subscription', {
        id: 'a:r',
        tenantId: 'a',
        enabled: true,
        autoPublish: true,
        paused: (paused = !paused),
      });
    const got = { x: 0, y: 0, hub: 0 };
    const restart = () =>
      new Notifications(store, fixture.graph, key, {
        ...options,
        post: async (url, payload, id, { beforeWrite }) => {
          if (!settling && random() < 0.2) toggle();
          beforeWrite();
          if (!settling && random() < 0.35) throw Object.assign(Error(), { status: 503 });
          got[url.split('/').pop()] += payload.counts
            ? Object.values(payload.counts).reduce((a, b) => a + b, 0)
            : 1;
        },
      });
    issue();
    service.emit('a', 'publication.failed', 'job');
    service.observe(store.get('tenant', 'a'));
    if (replacing)
      store.put('publication', {
        id: 'next',
        appId: 'next',
        recipeId: 'r',
        updatesOnly: true,
        version: '3.0',
        createdAt: new Date(options.now()).toISOString(),
        tenantId: 'a',
        directoryId: 'directory-a',
      });
    if (removed) for (const id of ['one', 'two']) store.remove('publication', id);
    const moveAt = 1 + Math.floor(random() * 8);
    let worker = restart();
    for (let step = 0; step < 10; step++) {
      if (replacing && step === moveAt) {
        moved = true;
        issue();
      }
      if (random() < 0.35) toggle();
      if (random() < 0.3) worker = restart();
      await worker.tick();
      advance(60000);
    }
    settling = true;
    if (paused) toggle();
    for (let step = 0; step < 6; step++) {
      advance(6 * 3600000);
      issue();
      await worker.tick();
    }
    assert.deepEqual(got, removed ? { x: 1, y: 1, hub: 1 } : { x: 3, y: 3, hub: 3 }, 'run ' + run);
  }
});
