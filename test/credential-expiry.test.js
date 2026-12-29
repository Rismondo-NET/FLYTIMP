import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Attention } from '../server/attention.js';
import { CustomerCertificates } from '../server/https-settings.js';
import { CredentialExpiry } from '../server/credential-expiry.js';
import { Notifications } from '../server/notifications.js';
import { createApplication } from '../server/index.js';
import { certificate } from './test-certificate.js';
import { notificationConfigFixture, notificationFixture } from './notifications-fixture.js';
import { tempDir } from './temp.js';

const day = 86400000;
const end = Date.parse('2026-11-30T00:00:00Z');
const notAfter = new Date(end).toISOString();
const thumbprint = 'A'.repeat(40);

test('expiry opens attention at 30, 14, 7 and 0 days and emits each band once', async (t) => {
  let clock = end - 31 * day;
  const now = () => clock;
  const store = new Store(join(tempDir('credential-expiry-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'a',
    directoryId: 'dir-a',
    authType: 'secret',
    secretEncrypted: 'fixture',
    clientSecretExpiresAt: notAfter,
  });
  store.put('tenant', { id: 'local' });
  store.put('tenant', { id: 'b', directoryId: 'dir-b' });
  const expiry = new CredentialExpiry(store, {
    httpsCertificate: () => ({ validTo: notAfter, fingerprint: 'tls' }),
  });
  const attention = new Attention(store, { credentialExpiry: expiry });
  const events = [];
  const notifications = {
    observeCredentialExpiries: (id, rows) => {
      for (const row of rows)
        if (!events.some((e) => e.id === id && e.key === row.key))
          events.push({ id, key: row.key, band: row.band });
    },
  };
  assert.deepEqual(attention.forTenant(tenant.id), []);
  for (const band of [30, 14, 7, 0]) {
    clock = end - band * day;
    const [item] = attention.forTenant(tenant.id);
    assert.equal(item.kind, 'credential-expiry');
    assert.equal(item.credential.band, band);
    assert.equal(item.severity, band ? 'warning' : 'critical');
    await expiry.tick(notifications);
    await expiry.tick(notifications);
  }
  assert.deepEqual(
    events.filter((e) => e.id === 'a').map((e) => e.band),
    [30, 14, 7, 0],
  );
  assert.deepEqual(
    events.filter((e) => e.id === 'local').map((e) => e.band),
    [30, 14, 7, 0],
  );
  assert.equal(
    events.some((e) => e.id === 'b'),
    false,
  );
  assert.deepEqual(attention.forUser({ role: 'operator', tenantIds: ['b'] }).items, []);
  assert.ok(
    attention.forUser({ role: 'admin' }).items.some((item) => item.credential?.type === 'https'),
  );
});

test('Entra import persists only verified certificate metadata and monitors the selected thumbprint', async (t) => {
  const now = () => end - 7 * day;
  const store = new Store(join(tempDir('credential-import-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const importer = new CustomerCertificates(store, '.', async () => ({ thumbprint, notAfter }));
  const input = {
    fileName: 'fixture.pfx',
    pfx: 'YQ==',
    password: 'fixture-password',
    confirm: true,
  };
  assert.deepEqual(await importer.import('admin', input), { thumbprint, notAfter });
  assert.equal(store.get('credentialCertificate', thumbprint).notAfter, notAfter);
  const expiry = new CredentialExpiry(store);
  const tenant = store.put('tenant', {
    id: 'a',
    directoryId: 'directory',
    authType: 'certificate',
    certificateThumbprint: thumbprint.toLowerCase(),
  });
  assert.equal(expiry.forTenant(tenant)[0].type, 'entra-certificate');
  assert.deepEqual(expiry.forTenant({ ...tenant, certificateThumbprint: 'B'.repeat(40) }), []);
  assert.doesNotMatch(
    JSON.stringify(store.get('credentialCertificate', thumbprint)),
    /fixture-password|YQ==/,
  );
});

test('a failed expiry probe leaves the import successful and the next monitor probe records expiry', async (t) => {
  const now = () => end - 7 * day;
  const store = new Store(join(tempDir('credential-probe-failure-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'a',
    directoryId: 'directory',
    authType: 'certificate',
    certificateThumbprint: thumbprint,
  });
  const importer = new CustomerCertificates(
    store,
    '.',
    async () => ({ thumbprint }),
    async () => {
      throw Error('Certificate store probe timed out');
    },
  );
  assert.deepEqual(
    await importer.import('admin', {
      tenantId: tenant.id,
      expectedDirectoryId: tenant.directoryId,
      fileName: 'fixture.pfx',
      pfx: 'YQ==',
      confirm: true,
    }),
    { thumbprint },
  );
  assert.equal(store.get('credentialCertificate', thumbprint), null);
  assert.deepEqual(
    store.events(tenant.id).map(({ action }) => action),
    ['customer.certificate.imported'],
  );
  const expiry = new CredentialExpiry(store, {
    readCertificates: async () => new Map([[thumbprint, notAfter]]),
  });
  await expiry.tick();
  assert.equal(store.get('credentialCertificate', thumbprint).notAfter, notAfter);
  assert.equal(expiry.forTenant(tenant)[0].band, 7);
});

test('the expiry monitor reuses legacy signing delivery IDs even when the machine date is normalized', async (t) => {
  let clock = end - 7 * day;
  const now = () => clock;
  const store = new Store(join(tempDir('signing-expiry-legacy-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'a',
    settings: { codeSigning: { enabled: true, certificateThumbprint: thumbprint } },
  });
  const legacy = notAfter.replace('.000Z', '.0000000Z');
  store.put('build', {
    tenantId: tenant.id,
    codeSigning: { enabled: true, certificateThumbprint: thumbprint, certificateExpiresAt: legacy },
  });
  const fake = notificationFixture();
  const notifications = new Notifications(store, fake.graph, randomBytes(32), {
    ...fake.options,
    now,
  });
  notifications.save(tenant.id, notificationConfigFixture(), 'admin');
  const expiry = new CredentialExpiry(store, {
    readCertificates: async () => new Map([[thumbprint, notAfter]]),
  });
  for (const at of [end - 7 * day, end]) {
    clock = at;
    notifications.credentialExpiryManaged = false;
    notifications.observe(tenant);
    const events = store.all('notificationEvent').map(({ id }) => id);
    notifications.credentialExpiryManaged = true;
    await expiry.tick(notifications);
    assert.deepEqual(
      store.all('notificationEvent').map(({ id }) => id),
      events,
    );
  }
  assert.equal(store.all('notificationEvent').length, 2);
});

test('active SAML certificates and selected machine signing certificates use the same clock and real outbox', async (t) => {
  const notAfter = new X509Certificate(certificate).validTo;
  let clock = Date.parse(notAfter) - 14 * day;
  const now = () => clock;
  const store = new Store(join(tempDir('credential-outbox-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  store.put('tenant', { id: 'local' });
  store.put('tenant', {
    id: 'customer',
    settings: { codeSigning: { enabled: true, certificateThumbprint: thumbprint } },
  });
  store.put('authProvider', {
    id: 'saml',
    enabled: true,
    type: 'saml',
    saml: { certificates: [certificate], spCertificate: certificate },
  });
  store.put('authProvider', {
    id: 'disabled',
    enabled: false,
    type: 'saml',
    saml: { certificates: [certificate] },
  });
  const fake = notificationFixture();
  const key = randomBytes(32);
  const notifications = new Notifications(store, fake.graph, key, { ...fake.options, now });
  notifications.credentialExpiryManaged = true;
  for (const id of ['local', 'customer'])
    notifications.save(
      id,
      notificationConfigFixture({ events: ['certificate.expiring', 'credential.expiring'] }),
      'admin',
    );
  const readCertificates = async () => new Map([[thumbprint, notAfter]]);
  await new CredentialExpiry(store, { readCertificates }).tick(notifications);
  await new CredentialExpiry(store, { readCertificates }).tick(notifications);
  await notifications.tick();
  const expiryEvents = () => store.all('notificationEvent').filter((row) => row.credential);
  assert.deepEqual(
    expiryEvents()
      .map((row) => [row.tenantId, row.type, row.credential.type, row.credential.band])
      .sort(),
    [
      ['customer', 'certificate.expiring', 'code-signing', 14],
      ['local', 'credential.expiring', 'saml-idp', 14],
      ['local', 'credential.expiring', 'saml-sp', 14],
    ],
  );
  assert.ok(fake.sends.every(({ payload }) => !JSON.stringify(payload).includes(certificate)));
  for (const row of expiryEvents()) store.remove('notificationEvent', row.id);
  await new CredentialExpiry(store, { readCertificates }).tick(notifications);
  assert.equal(
    expiryEvents().length,
    0,
    'retention of delivery history does not re-emit active expiry',
  );
  clock = Date.parse(notAfter);
  await new CredentialExpiry(store, { readCertificates }).tick(notifications);
  assert.ok(expiryEvents().every((row) => row.critical && row.credential.band === 0));
  assert.equal(expiryEvents().length, 3);
});

test('customer connection API preserves expiry for the same secret and clears it on rotation', async (t) => {
  const now = () => end - 30 * day;
  t.mock.timers.enable({ apis: ['Date'], now: now() });
  const password = 'Isolated console password fixture';
  const c = createApplication({ dataDir: tempDir('secret-expiry-api-'), now, password });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    c.store.close();
  });
  let cookie = '',
    csrf = '';
  const request = (method, path, body) =>
    fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
      body: JSON.stringify(body),
    });
  const login = await request('POST', '/login', { username: 'admin', password });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
  csrf = (await login.json()).csrf;
  const identity = {
    name: 'Fixture',
    directoryId: randomUUID(),
    clientId: randomUUID(),
    authType: 'secret',
  };
  const created = await request('POST', '/tenants', {
    ...identity,
    clientSecret: 'initial-fixture-secret',
    clientSecretExpiresAt: notAfter,
  });
  assert.equal(created.status, 201);
  const tenant = await created.json();
  assert.equal(tenant.clientSecretExpiresAt, notAfter);
  assert.doesNotMatch(JSON.stringify(tenant), /initial-fixture-secret|secretEncrypted/);
  const update = async (fields = {}, expected = 200) => {
    const response = await request('PUT', `/tenants/${tenant.id}`, { ...identity, ...fields });
    assert.equal(response.status, expected);
    return response.json();
  };
  assert.equal((await update({ name: 'Renamed fixture' })).clientSecretExpiresAt, notAfter);
  assert.equal(
    (await update({ clientSecret: 'rotated-fixture-secret' })).clientSecretExpiresAt,
    undefined,
  );
  assert.equal((await update({ clientSecretExpiresAt: notAfter })).clientSecretExpiresAt, notAfter);
  assert.equal((await update({ clientSecretExpiresAt: null })).clientSecretExpiresAt, undefined);
  await update({ clientSecretExpiresAt: 'not-a-timestamp' }, 400);
  await update({ clientSecretExpiresAt: '2026-11-30T00:00:00+99:99' }, 400);
});
