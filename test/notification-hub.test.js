import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Notifications, postNotification } from '../server/notifications.js';
import { notificationConfigFixture } from './notifications-fixture.js';
import { privateWebhookPolicy } from '../server/notification-webhook-policy.js';
import { EventEmitter } from 'node:events';
import { profileFixture } from './profile-fixture.js';
import { passwordHash } from '../server/security.js';
import { tempDir } from './temp.js';

const now = () => Date.parse('2026-11-25T12:00:00Z');

test('MSP webhook routing is independent of the customer configuration and rechecks tags', async (t) => {
  const store = new Store(':memory:', { now });
  t.after(() => store.close());
  const sends = [];
  const service = new Notifications(store, {}, randomBytes(32), {
    now,
    post: async (_url, body, id, options) => {
      options.beforeWrite();
      sends.push({ body, id });
    },
  });
  const tenant = store.put('tenant', {
    id: 'one',
    name: 'Test customer',
    directoryId: 'dir',
    tags: ['managed'],
  });
  store.put('tenant', { id: 'two', name: 'Other customer', directoryId: 'other' });
  const config = notificationConfigFixture({
    destinations: [
      {
        id: 'hook',
        name: 'Webhook',
        type: 'webhook',
        enabled: true,
        url: 'https://example.com/hook',
        customerTags: ['managed'],
        payloadVersion: 2,
        events: ['connection.failed'],
        severities: ['critical'],
        signingEnabled: true,
      },
    ],
  });
  const saved = service.save('*', config, 'admin');
  assert.match(saved.signingSecrets.hook, /^[\w-]{43}$/);
  assert.equal(service.view('*').signingSecrets, undefined);
  service.emit('one', 'connection.failed', 'one');
  service.emit('one', 'connection.failed', 'one');
  service.emit('two', 'connection.failed', 'two');
  service.emit('one', 'publication.succeeded', 'three');
  await service.tick();
  assert.equal(sends.length, 1);
  assert.equal(sends[0].body.schemaVersion, 2);
  assert.equal(sends[0].body.customerName, 'Test customer');
  assert.equal(sends[0].body.severity, 'critical');
  service.emit('one', 'connection.failed', 'four');
  store.put('tenant', { ...tenant, tags: [] });
  await service.tick();
  assert.equal(sends.length, 1);
});

test('the webhook transport sends the signature over the exact body and timestamp', async () => {
  const secret = randomBytes(32).toString('base64url');
  await postNotification('https://example.com/hook', { hello: 'world' }, 'event', {
    now,
    signingSecret: secret,
    resolve: async () => [{ address: '8.8.8.8', family: 4 }],
    request: (_url, options, callback) => {
      const request = new EventEmitter();
      request.end = (body) => {
        const timestamp = options.headers['X-FLYTIMP-Timestamp'];
        assert.equal(timestamp, String(now() / 1000));
        assert.equal(
          options.headers['X-FLYTIMP-Signature'],
          'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex'),
        );
        queueMicrotask(() => callback({ statusCode: 204, resume() {} }));
      };
      return request;
    },
  });
});

test('credential rotation preserves queued sends and signs pending and in-flight requests with current credentials', async (t) => {
  const store = new Store(':memory:', { now });
  t.after(() => store.close());
  const started = Promise.withResolvers();
  const continueLookup = Promise.withResolvers();
  const sends = [];
  let firstLookup = true;
  const service = new Notifications(store, {}, randomBytes(32), {
    post: (url, body, id, options) =>
      postNotification(url, body, id, {
        ...options,
        resolve: async () => {
          if (firstLookup) {
            firstLookup = false;
            started.resolve();
            await continueLookup.promise;
          }
          return [{ address: '8.8.8.8', family: 4 }];
        },
        request: (_url, options, callback) => {
          const request = new EventEmitter();
          request.end = (body) => {
            sends.push({ body, headers: options.headers });
            queueMicrotask(() => callback({ statusCode: 204, resume() {} }));
          };
          return request;
        },
      }),
  });
  store.put('tenant', { id: 'customer', directoryId: 'directory' });
  const headerValue = () => 'Bearer ' + randomBytes(16).toString('hex');
  const firstHeader = headerValue(),
    nextHeader = headerValue();
  const config = notificationConfigFixture({
    destinations: [
      {
        id: 'hook',
        type: 'webhook',
        name: 'Fixture',
        url: 'https://example.com/hook',
        signingEnabled: true,
        authHeaders: [{ name: 'Authorization', value: firstHeader }],
      },
    ],
  });
  const first = service.save('*', config, 'admin').signingSecrets.hook;
  service.emit('customer', 'publication.succeeded', 'pending');
  service.emit('customer', 'publication.succeeded', 'sending');
  const [pending, sending] = store.all('notificationOutbox');
  const delivery = service.deliver(sending);
  await started.promise;
  const next = service.rotateSigningSecret('*', 'hook', 'admin').signingSecret;
  config.destinations[0].authHeaders[0].value = nextHeader;
  service.save('*', config, 'admin');
  continueLookup.resolve();
  await delivery;
  await service.tick();
  assert.notEqual(first, next);
  assert.deepEqual(
    [pending, sending].map(({ id }) => store.get('notificationOutbox', id).status),
    ['accepted', 'accepted'],
  );
  assert.equal(sends.length, 2);
  for (const { headers, body } of sends) {
    const expected = createHmac('sha256', next)
      .update(`${headers['X-FLYTIMP-Timestamp']}.${body}`)
      .digest('hex');
    assert.equal(headers['X-FLYTIMP-Signature'], 'sha256=' + expected);
    assert.equal(headers.authorization, nextHeader);
  }
});

test('the LAN policy checks every answer and pins the authorized HTTPS address', async () => {
  const address = '10.20.0.15';
  const resolve = async () => [{ address, family: 4 }];
  let submitted = 0;
  const request = (_url, options, callback) => {
    submitted++;
    options.lookup('example.com', { all: true }, (_error, addresses) => {
      assert.deepEqual(addresses, [{ address, family: 4 }]);
    });
    const req = new EventEmitter();
    req.end = () => queueMicrotask(() => callback({ statusCode: 204, resume() {} }));
    return req;
  };
  const url = 'https://example.com/hook';
  await assert.rejects(postNotification(url, {}, 'one', { request, resolve, now }), /allowlisted/);
  const policy = privateWebhookPolicy(['10.20.0.0/24']);
  await assert.rejects(
    postNotification(url, {}, 'one', {
      request,
      policy,
      now,
      resolve: async () => [...(await resolve()), { address: '127.0.0.1', family: 4 }],
    }),
    /allowlisted/,
  );
  await postNotification(url, {}, 'one', { request, resolve, policy, now });
  assert.equal(submitted, 1);
});

test('the MSP allowlist rejects entries covering loopback, link-local or unspecified addresses', (t) => {
  const store = new Store(':memory:', { now });
  t.after(() => store.close());
  const service = new Notifications(store, {}, randomBytes(32), { now });
  for (const entry of [
    'LOCALHOST',
    'relay.localhost',
    'localhost.localdomain',
    '127.0.0.1',
    '127.200.0.3/32',
    '127.0.0.0/8',
    '126.2.3.4/7',
    '169.254.169.254',
    '169.254.0.0/16',
    '169.255.0.0/15',
    '0.0.0.0',
    '0.0.0.1/31',
    '0.0.0.0/0',
    '::1',
    '0:0:0:0:0:0:0:1',
    '::',
    '::/0',
    'fe80::1',
    'fe80::/10',
    'febf::/9',
    '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe',
    '::ffff:0.0.0.0',
    '::ffff:0:0/96',
  ]) {
    assert.throws(
      () => service.saveHubSettings({ privateWebhookAllowlist: [entry] }, 'admin'),
      /loopback, link-local or unspecified/i,
      entry,
    );
  }
  const approved = ['10.0.0.0/8', '169.253.0.0/16', 'fc00::/7', 'relay.internal'];
  assert.deepEqual(
    service.saveHubSettings({ privateWebhookAllowlist: approved }, 'admin').privateWebhookAllowlist,
    approved,
  );
});

test('the LAN policy refuses unsafe allowlist entries and local answers for a LAN hostname', () => {
  const policy = privateWebhookPolicy(['localhost', '126.0.0.0/7', '::/127', 'relay.internal']);
  assert.equal(policy.allowsHost('localhost'), false);
  assert.equal(policy.allowsHost('127.0.0.1'), false);
  assert.equal(policy.allowsAddress('relay.internal', '::1'), false);
  assert.equal(policy.allowsAddress('relay.internal', '169.254.169.254'), false);
  assert.equal(policy.allowsAddress('relay.internal', 'fd00::1'), true);
});

test('central relay credentials and webhook headers stay encrypted, and signing secrets rotate once', async (t) => {
  const store = new Store(':memory:', { now });
  t.after(() => store.close());
  const secret = randomBytes(32).toString('hex');
  const graph = {
    request: async (tenant, path, method, body, { beforeWrite }) => {
      beforeWrite();
      sent.push({ tenant, path, method, body });
    },
  };
  const sent = [];
  const service = new Notifications(store, graph, randomBytes(32), {
    now,
    post: async (_url, _body, _id, options) => {
      sent.push({ headers: options.beforeWrite().authHeaders });
    },
  });
  store.put('tenant', { id: 'customer', directoryId: randomUUID() });
  const directoryId = randomUUID(),
    clientId = randomUUID();
  const saved = service.saveHubSettings(
    {
      relay: {
        type: 'm365',
        directoryId,
        clientId,
        sender: 'mail@example.com',
        clientSecret: secret,
      },
    },
    'admin',
  );
  assert.equal(saved.relay.configured, true);
  assert.ok(!JSON.stringify(saved).includes(secret));
  const config = notificationConfigFixture({
    destinations: [
      { id: 'mail', name: 'Central mail', type: 'email', recipients: ['ops@example.com'] },
      {
        id: 'hook',
        name: 'Webhook',
        type: 'webhook',
        url: 'https://example.com/hook',
        signingEnabled: true,
        authHeaders: [{ name: 'Authorization', value: 'Bearer ' + secret }],
      },
    ],
  });
  const created = service.save('*', config, 'admin');
  const first = created.signingSecrets.hook;
  const rotated = service.rotateSigningSecret('*', 'hook', 'admin').signingSecret;
  assert.notEqual(first, rotated);
  assert.deepEqual(service.view('*').config.destinations[1].authHeaderNames, ['authorization']);
  for (const value of [secret, first, rotated]) {
    assert.ok(!JSON.stringify(service.view('*')).includes(value));
    assert.ok(!JSON.stringify(store.all('notificationConfig')).includes(value));
    assert.ok(!JSON.stringify(store.events('*')).includes(value));
  }
  service.emit('customer', 'publication.succeeded', 'fixture');
  await service.tick();
  const mail = sent.find((item) => item.tenant);
  assert.equal(mail.tenant.directoryId, directoryId);
  assert.equal(mail.path, '/users/mail%40example.com/sendMail');
  assert.deepEqual(sent.find((item) => item.headers).headers, [
    { name: 'authorization', value: 'Bearer ' + secret },
  ]);
});

test('connection, drift and campaign recovery require a confirmed transition', async (t) => {
  let clock = now();
  const store = new Store(':memory:', { now: () => clock });
  t.after(() => store.close());
  const service = new Notifications(store, {}, randomBytes(32), { post: async () => {} });
  const tenant = store.put('tenant', {
    id: 'customer',
    connectionStatus: 'error',
    directoryId: 'directory',
  });
  const events = [
    'connection.failed',
    'connection.recovered',
    'drift.detected',
    'drift.resolved',
    'campaign.target.blocked',
    'campaign.target.recovered',
    'campaign.target.completed',
  ];
  service.save('*', notificationConfigFixture({ events }), 'admin');
  const snapshot = (status) =>
    store.put('desiredSnapshot', {
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId: 'app',
      createdAt: new Date(clock).toISOString(),
      diff: [{ status }],
    });
  const campaign = store.put('campaignTarget', {
    id: 'target',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    status: 'blocked',
  });
  snapshot('changed');
  await service.tick();
  clock += 60000;
  snapshot('unavailable');
  store.put('tenant', { ...tenant, connectionStatus: 'untested' });
  await service.tick();
  assert.equal(store.all('notificationEvent').length, 3);
  clock += 60000;
  snapshot('in sync');
  store.put('tenant', { ...tenant, connectionStatus: 'connected' });
  store.put('campaignTarget', {
    ...campaign,
    status: 'completed',
    completedAt: new Date(clock).toISOString(),
  });
  await service.tick();
  await service.tick();
  const records = store.all('notificationEvent');
  assert.deepEqual(records.map(({ type }) => type).sort(), [...events].sort());
  const byType = Object.fromEntries(records.map((event) => [event.type, event]));
  assert.equal(
    byType['connection.failed'].correlationId,
    byType['connection.recovered'].correlationId,
  );
  assert.equal(byType['drift.detected'].correlationId, byType['drift.resolved'].correlationId);
});

test('MSP routes enforce role, directory and customer tag scope', async (t) => {
  const f = await profileFixture(tempDir('factory-hub-'), 0, '127.0.0.1', now);
  t.after(f.close);
  const passwd = 'Fixture account passphrase';
  f.store.put('user', {
    id: 'limited',
    username: 'limited',
    role: 'operator',
    tenantIds: ['local'],
    passwordHash: passwordHash(passwd),
  });
  f.store.put('user', {
    id: 'msp',
    username: 'msp',
    role: 'operator',
    tenantIds: ['*'],
    passwordHash: passwordHash(passwd),
  });
  const base = '/msp/notifications';
  const settings = base + '/settings',
    tags = base + '/customers/local/tags';
  const rotate = base + '/destinations/lab-webhook/rotate-signing-secret';
  const config = notificationConfigFixture();
  config.destinations[0].customerTags = ['managed'];
  config.destinations[0].signingEnabled = true;
  assert.equal(
    (await f.api(tags, 'PUT', { tags: [' Managed '], expectedDirectoryId: 'stale' })).status,
    409,
  );
  assert.deepEqual(
    (await f.api(tags, 'PUT', { tags: [' Managed '], expectedDirectoryId: null })).data.tags,
    ['managed'],
  );
  await f.login('limited', passwd);
  assert.equal((await f.api(base)).status, 403);
  assert.equal((await f.api(base + '/config', 'PUT', config)).status, 403);
  assert.equal((await f.api(settings)).status, 403);
  assert.equal((await f.api(settings, 'PUT', {})).status, 403);
  assert.equal((await f.api(tags, 'PUT', { tags: [], expectedDirectoryId: null })).status, 403);
  assert.equal((await f.api(base + '/test', 'POST', {})).status, 403);
  assert.equal((await f.api(rotate, 'POST', {})).status, 403);
  assert.equal(
    (
      await f.api(
        '/tenants/local/notifications/destinations/lab-webhook/rotate-signing-secret',
        'POST',
        {},
      )
    ).status,
    403,
  );
  await f.login('msp', passwd);
  assert.equal((await f.api(base + '/config', 'PUT', config)).status, 200);
  assert.equal((await f.api(settings, 'PUT', {})).status, 403);
  assert.equal((await f.api(tags, 'PUT', { tags: [], expectedDirectoryId: null })).status, 403);
  assert.equal(
    (
      await f.api(base + '/test', 'POST', {
        tenantId: 'local',
        destinationId: 'lab-webhook',
        expectedDirectoryId: 'stale',
      })
    ).status,
    409,
  );
  f.store.put('tenant', { id: 'other', directoryId: null });
  assert.equal(
    (
      await f.api(base + '/test', 'POST', {
        tenantId: 'other',
        destinationId: 'lab-webhook',
        expectedDirectoryId: null,
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await f.api(base + '/test', 'POST', {
        tenantId: 'local',
        destinationId: 'lab-webhook',
        expectedDirectoryId: null,
        version: 'older',
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await f.api(base + '/test', 'POST', {
        tenantId: 'local',
        destinationId: 'lab-webhook',
        expectedDirectoryId: null,
        version: (await f.api(base)).data.version,
      })
    ).status,
    202,
  );
  const { version } = (await f.api(base)).data;
  const rotated = await f.api(rotate, 'POST', { version });
  assert.equal(rotated.status, 200);
  const current = (await f.api(base)).data;
  assert.equal(rotated.data.version, current.version);
  assert.equal(rotated.data.revision, current.config.destinations[0].revision);
  assert.equal((await f.api(rotate, 'POST', { version })).status, 409);
});
