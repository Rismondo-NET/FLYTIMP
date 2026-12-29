import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { Store } from '../server/store.js';
import { Notifications } from '../server/notifications.js';
import { CustomerReports } from '../server/customer-reports.js';
import { sendMail } from '../server/smtp.js';
import { encrypt, passwordHash } from '../server/security.js';
import { notificationConfigFixture } from './notifications-fixture.js';
import { profileFixture } from './profile-fixture.js';
import { certificate } from './test-certificate.js';
import { smtpServer } from './smtp-server.js';
import { tempDir } from './temp.js';

setDefaultCACertificates([...getCACertificates('default'), certificate]);

const mailServer = (changes = {}) => ({
  host: 'mail.example.test',
  port: 587,
  security: 'starttls',
  username: 'relay-user',
  password: 'relay-password',
  senderAddress: 'flytimp@example.test',
  senderName: 'FLYTIMP',
  ...changes,
});
const mailDestination = (changes = {}) => ({
  id: 'mail',
  name: 'Operations',
  type: 'smtp',
  recipients: ['one@example.test', 'two@example.test'],
  enabled: true,
  ...changes,
});
const config = (changes = {}) =>
  notificationConfigFixture({ destinations: [mailDestination()], ...changes });

const unfolded = ({ data }) => data.replace(/\r\n /g, ' ');

/** The product resolves the name itself; here it leads to the test's own server. */
const throughTestServer =
  (server, limits = {}) =>
  (settings, key, message, options) =>
    sendMail(settings, key, message, {
      ...options,
      limits,
      resolve: async () => [{ address: '192.0.2.10' }],
      connect: () =>
        new Promise((resolve, reject) => {
          const socket = createConnection({ host: '127.0.0.1', port: server.port });
          socket.once('error', reject);
          socket.once('connect', () => resolve(socket));
        }),
    });
async function setup(t, behave) {
  const server = await smtpServer(t, behave),
    key = randomBytes(32);
  let time = Date.parse('2026-12-28T10:00:00Z');
  const store = new Store(':memory:', { now: () => time });
  t.after(() => store.close());
  for (const id of ['a', 'b'])
    store.put('tenant', { id, name: 'Customer ' + id, directoryId: 'directory-' + id });
  const service = new Notifications(store, {}, key, {
    now: () => time,
    mail: throughTestServer(server),
  });
  return {
    store,
    key,
    server,
    service,
    /** Saves as someone who has just opened the settings. */
    useServer: (values) =>
      service.saveMailServer({ ...values, version: service.mailServerView().version }, 'admin'),
    removeServer: () => service.removeMailServer(service.mailServerView().version, 'admin'),
    advance: (ms) => (time += ms),
    fail: (id) => store.audit('worker', 'a', 'publish.failed', { jobId: id }),
    rows: () => store.all('notificationOutbox', 'a'),
    // Everything readable without the key: records, the audit log and what the console shows.
    assertNoSecret: () => {
      const text = JSON.stringify([
        store.db.prepare('SELECT * FROM records').all(),
        store.db.prepare('SELECT * FROM audit').all(),
        service.view('a'),
        service.view('*'),
        service.safeHubSettings(),
        service.mailServerView(),
      ]);
      assert.doesNotMatch(text, /relay-password|cmVsYXktcGFzc3dvcmQ/);
    },
  };
}

test('a customer event reaches the recipients through the mail server', async (t) => {
  const f = await setup(t);
  assert.throws(() => f.service.save('a', config(), 'admin'), {
    code: 'MAIL_SERVER_REQUIRED',
    message: /needs a mail server/,
  });
  f.useServer(mailServer());
  assert.throws(
    () => f.service.save('a', config({ destinations: [mailDestination({ recipients: [] })] })),
    /at least one recipient/,
  );
  const saved = f.service.save(
    'a',
    config({ destinations: [mailDestination({ sender: 'spoof@example.test' })] }),
    'admin',
  );
  const [{ revision, ...destination }] = saved.config.destinations;
  assert.ok(revision);
  assert.deepEqual(destination, { ...mailDestination(), configured: true });
  assert.deepEqual(saved.mailServer, { configured: true, sender: 'flytimp@example.test' });
  f.fail('job-1');
  await f.service.tick();
  const [row] = f.rows();
  assert.equal(row.status, 'accepted');
  assert.equal(row.detail, undefined);
  assert.equal(f.server.messages.length, 1);
  const [mail] = f.server.messages;
  assert.equal(mail.from, 'flytimp@example.test');
  assert.ok(unfolded(mail).includes(`Message-ID: <${row.id}@example.test>`));
  assert.match(unfolded(mail), new RegExp(`^x-flytimp-event-id: ${row.eventId}`, 'im'));
  assert.match(mail.data, /Content-ID: <flytimp-brand>/i);
  f.assertNoSecret();
});
test('a temporary refusal is repeated with the same message identity', async (t) => {
  const f = await setup(t, {
    reply: (line, connection) =>
      line.startsWith('RCPT') && connection === 1 ? '451 4.7.1 come back' : undefined,
  });
  f.useServer(mailServer());
  f.service.save('a', config(), 'admin');
  f.service.test('a', 'mail', 'admin');
  await f.service.tick();
  assert.equal(f.rows()[0].status, 'pending');
  assert.match(f.rows()[0].error, /did not accept every recipient\. Its answer: 451/);
  f.advance(31000);
  await f.service.tick();
  const [row] = f.rows();
  assert.equal(row.status, 'accepted');
  assert.equal(row.error, undefined);
  assert.equal(row.attempts, 2);
  assert.ok(unfolded(f.server.messages[0]).includes(`Message-ID: <${row.id}@example.test>`));
});
test('a message refused after its content keeps its identity when it is sent again', async (t) => {
  const f = await setup(t, {
    reply: (line, connection) =>
      line === 'MESSAGE' && connection === 1 ? '451 4.3.0 try again later' : undefined,
  });
  f.useServer(mailServer());
  f.service.save('a', config(), 'admin');
  f.service.test('a', 'mail', 'admin');
  await f.service.tick();
  assert.equal(f.rows()[0].status, 'pending');
  f.advance(31000);
  await f.service.tick();
  assert.equal(f.rows()[0].status, 'accepted');
  const identity = (mail) => /^message-id: (.*)$/im.exec(unfolded(mail))[1].trim();
  assert.equal(f.server.refused.length, 1);
  assert.equal(f.server.messages.length, 1);
  assert.equal(identity(f.server.refused[0]), `<${f.rows()[0].id}@example.test>`);
  assert.equal(identity(f.server.messages[0]), identity(f.server.refused[0]));
});
test('a mail server in maintenance refuses the greeting and gets the message later', async (t) => {
  let maintenance = true;
  const f = await setup(t, {
    reply: (line) =>
      line === 'GREETING' && maintenance ? '554 5.3.2 Service not available' : undefined,
  });
  f.useServer(mailServer());
  f.service.save('a', config(), 'admin');
  f.service.test('a', 'mail', 'admin');
  await f.service.tick();
  assert.equal(f.rows()[0].status, 'pending');
  maintenance = false;
  f.advance(31000);
  await f.service.tick();
  assert.equal(f.rows()[0].status, 'accepted');
});
test('SMTP silence is uncertain only after the body is handed over', async (t) => {
  for (const silent of ['greeting', 'envelope', 'data']) {
    const f = await setup(t, { silent });
    f.useServer(mailServer());
    f.service.save('a', config(), 'admin');
    // An ordinary answer on a busy machine must not count as silence, or an attempt ends before the body.
    f.service.mail = throughTestServer(f.server, {
      greeting: silent === 'greeting' ? 250 : 30000,
      reply: silent === 'data' ? 2000 : 250,
    });
    f.fail('unanswered');
    const count = silent === 'data' ? 5 : 1;
    for (let i = 0; i < count; i++) {
      await f.service.tick();
      f.advance(3600000);
    }
    const [row] = f.rows();
    assert.equal(row.uncertainAttempts, silent === 'data' ? 5 : 0, silent);
    assert.equal(row.status, silent === 'data' ? 'failed' : 'pending');
  }
});
test('a long wait for a report link leaves time to retry a temporary SMTP refusal', async (t) => {
  const f = await setup(t, {
    reply: (line, attempt) => (line === 'MESSAGE' && attempt === 1 ? '451 retry' : undefined),
  });
  f.useServer(mailServer());
  f.service.save('a', config(), 'admin');
  let ready = false;
  f.service.customerReports = {
    authorizeDelivery: () => true,
    deliveryLink: () => {
      if (!ready) throw Object.assign(Error(), { code: 'REPORT_CONSOLE_URL_REQUIRED' });
      return { url: 'https://console.example/report' };
    },
    artifact: async () => ({ filename: 'large.pdf', bytes: Buffer.alloc(2 * 1024 * 1024 + 1) }),
  };
  f.service.reportReady('a', 'large', 1, ['mail']);
  await f.service.tick();
  assert.equal(f.rows()[0].attempts, 0);
  f.advance(25 * 3600000);
  ready = true;
  await f.service.tick();
  assert.equal(f.rows()[0].attempts, 1);
  assert.equal(f.rows()[0].uncertainAttempts, 0);
  f.advance(30000);
  await f.service.tick();
  assert.equal(f.rows()[0].status, 'accepted');
});
test('a permanent refusal ends the delivery with a readable reason', async (t) => {
  const f = await setup(t, { password: 'another-password' });
  f.useServer(mailServer());
  f.service.save('a', config(), 'admin');
  f.service.test('a', 'mail', 'admin');
  await f.service.tick();
  const [row] = f.rows();
  assert.equal(row.status, 'failed');
  assert.equal(row.error, 'The mail server refused the sign-in. Check user name and password.');
  f.assertNoSecret();
});
test('a partly accepted message is not sent again and names who is missing', async (t) => {
  const f = await setup(t, {
    reply: (line) => (line.startsWith('RCPT TO:<two@') ? '550 5.1.1 unknown' : undefined),
  });
  f.useServer(mailServer());
  f.service.save('a', config(), 'admin');
  f.service.test('a', 'mail', 'admin');
  await f.service.tick();
  f.advance(3600000);
  await f.service.tick();
  assert.equal(f.server.messages.length, 1);
  const [row] = f.rows();
  assert.equal(row.status, 'accepted');
  assert.equal(row.detail, 'Not delivered to two@example.test (550 5.1.1 unknown)');
});
test('queued mail is cancelled when the mail server changes or goes away', async (t) => {
  const f = await setup(t);
  f.useServer(mailServer());
  f.service.save('a', config(), 'admin');
  f.service.test('a', 'mail', 'admin');
  f.useServer(mailServer({ host: 'other.example.test' }));
  await f.service.tick();
  assert.equal(f.rows()[0].status, 'cancelled');

  f.advance(31000);
  f.service.test('a', 'mail', 'admin');
  assert.deepEqual(f.service.mailServerView().destinations, [
    { customer: 'Customer a', name: 'Operations' },
  ]);
  const removed = f.removeServer();
  assert.equal(removed.configured, false);
  await f.service.tick();
  assert.deepEqual(
    f.rows().map(({ status }) => status),
    ['cancelled', 'cancelled'],
  );
  assert.equal(f.server.connections, 0);

  // The destination stays, is shown as not working and does not block other settings.
  const view = f.service.view('a');
  assert.equal(view.config.destinations[0].configured, false);
  assert.deepEqual(view.mailServer, { configured: false, sender: null });
  f.service.save('a', config({ timezone: 'UTC' }), 'admin');
  f.fail('job-2');
  await f.service.tick();
  assert.ok(f.rows().some(({ error }) => error === 'No mail server is set up.'));
});
test('a mail server changed during a delivery stops it before the message', async (t) => {
  let service;
  const f = await setup(t, {
    reply: (line) => {
      if (line.startsWith('AUTH')) f.useServer(mailServer({ senderName: 'IT' }));
    },
  });
  service = f.service;
  f.useServer(mailServer());
  service.save('a', config(), 'admin');
  service.test('a', 'mail', 'admin');
  await service.tick();
  assert.equal(f.rows()[0].status, 'cancelled');
  assert.ok(!f.server.commands.some((line) => line.startsWith('MAIL')));
});
test('reports are attached, or linked when they are too large', async (t) => {
  const f = await setup(t);
  f.useServer(mailServer());
  f.service.save('a', config(), 'admin');
  f.service.customerReports = {
    authorizeDelivery: () => true,
    deliveryLink: (_tenant, id) => ({
      url: 'https://console.example/?report=' + id,
      expiresAt: '2027-01-28',
    }),
    artifact: async (_tenant, id) => ({
      filename: id + '.pdf',
      bytes: Buffer.alloc(id === 'large' ? 2 * 1024 * 1024 + 1 : 2 * 1024 * 1024, 1),
    }),
  };
  for (const id of ['small', 'large']) f.service.reportReady('a', id, 1, ['mail']);
  await f.service.tick();
  assert.equal(f.server.messages.length, 2);
  const attached = f.server.messages.filter(({ data }) => data.includes('small.pdf'));
  assert.equal(attached.length, 1);
  const linked = f.server.messages.find((mail) => mail !== attached[0]);
  assert.ok(linked.data.length < 200000);
  assert.match(linked.data.replace(/=\r\n/g, ''), /console\.example\/\?report=3Dlarge/);
});
test('a report without a mail server says so, however large it is', async (t) => {
  for (const waiting of [false, true]) {
    const f = await setup(t);
    let prepared = 0;
    f.useServer(mailServer());
    f.service.save('a', config(), 'admin');
    f.service.customerReports = {
      authorizeDelivery: () => true,
      deliveryLink: () => {
        throw Object.assign(Error('No address'), { code: 'REPORT_CONSOLE_URL_REQUIRED' });
      },
      artifact: async () => {
        prepared++;
        return { filename: 'large.pdf', bytes: Buffer.alloc(2 * 1024 * 1024 + 1, 1) };
      },
    };
    if (waiting) {
      // With a mail server it is worth waiting for the address of the console.
      f.service.reportReady('a', 'large', 1, ['mail']);
      await f.service.tick();
      assert.equal(f.rows()[0].status, 'pending');
      assert.match(f.rows()[0].error, /Set the console HTTPS address/);
      f.advance(3600000);
    }
    f.removeServer();
    if (!waiting) f.service.reportReady('a', 'large', 1, ['mail']);
    await f.service.tick();
    assert.equal(f.rows()[0].status, waiting ? 'cancelled' : 'failed');
    if (!waiting) assert.equal(f.rows()[0].error, 'No mail server is set up.');
    assert.equal(prepared, waiting ? 1 : 0);
    assert.equal(f.server.messages.length, 0);
  }
});
test('the hub sends through the mail server and keeps its other settings', async (t) => {
  const f = await setup(t);
  // Settings and rows written before the mail server existed.
  const relay = {
    type: 'm365',
    directoryId: '11111111-1111-4111-8111-111111111111',
    clientId: '22222222-2222-4222-8222-222222222222',
    sender: 'hub@example.test',
    secretEncrypted: encrypt('graph-secret', f.key),
    revision: 'old-revision',
  };
  f.store.put('notificationConfig', {
    id: 'notification-hub-settings',
    tenantId: '*',
    encrypted: encrypt(JSON.stringify({ privateWebhookAllowlist: ['10.0.0.0/8'], relay }), f.key),
  });
  assert.equal(f.service.view('*').mailServer.configured, false);
  f.useServer(mailServer());
  assert.deepEqual(f.service.hubSettings().relay, relay);
  assert.deepEqual(f.service.hubSettings().privateWebhookAllowlist, ['10.0.0.0/8']);
  const { revision } = f.service.hubSettings().mailServer;
  f.service.saveHubSettings({ privateWebhookAllowlist: ['10.1.0.0/16'] }, 'admin');
  assert.equal(f.service.hubSettings().mailServer.revision, revision);
  assert.equal(f.service.safeHubSettings().mailServer, undefined);

  f.service.save('*', config(), 'admin');
  assert.deepEqual(f.service.mailServerView().destinations, [
    { customer: null, name: 'Operations' },
  ]);
  f.service.test('*', 'mail', 'admin', 'b');
  await f.service.tick();
  assert.equal(f.store.all('notificationOutbox', 'b')[0].status, 'accepted');
  assert.match(f.server.messages[0].data, /Customer b/);
  f.assertNoSecret();
});
test('a stale dialog cannot replace or remove a mail server someone else saved', async (t) => {
  const f = await setup(t);
  const opened = f.service.mailServerView().version;
  f.useServer(mailServer());
  for (const change of [
    () => f.service.saveMailServer({ ...mailServer({ host: 'b.test' }), version: opened }, 'admin'),
    () => f.service.saveMailServer(mailServer({ host: 'b.test' }), 'admin'),
    () => f.service.removeMailServer(opened, 'admin'),
    () => f.service.removeMailServer(undefined, 'admin'),
  ])
    assert.throws(change, { status: 409, message: /Someone else changed the mail server/ });
  assert.equal(f.service.mailServerView().host, 'mail.example.test');
  const { version } = f.service.mailServerView();
  assert.equal(f.useServer(mailServer({ host: 'b.test' })).host, 'b.test');
  assert.notEqual(f.service.mailServerView().version, version);
});
test('notifications start only with a destination that can send', async (t) => {
  const f = await setup(t);
  f.useServer(mailServer());
  f.service.save('a', config({ enabled: false }), 'admin');
  f.removeServer();
  assert.throws(() => f.service.save('a', config(), 'admin'), /No destination can send yet/);
  assert.equal(f.service.config('a').enabled, false);
  f.useServer(mailServer());
  f.service.save('a', config(), 'admin');
  // Losing the mail server later turns nothing off and blocks no other change.
  f.removeServer();
  assert.equal(f.service.save('a', config({ timezone: 'UTC' }), 'admin').config.enabled, true);
});
test('a result counts only for the destination and the mail server as they are now', async (t) => {
  const f = await setup(t);
  f.useServer(mailServer());
  f.service.save('a', config(), 'admin');
  f.service.test('a', 'mail', 'admin');
  await f.service.tick();
  const latest = () => f.service.view('a').history[0];
  assert.equal(latest().current, true);
  assert.equal('mailServerRevision' in latest(), false);
  f.useServer(mailServer({ senderName: 'IT' }));
  assert.equal(latest().current, false, 'another mail server');
  f.advance(31000);
  f.service.test('a', 'mail', 'admin');
  await f.service.tick();
  assert.deepEqual([latest().current, latest().status], [true, 'accepted']);
  const recipients = ['three@example.test'];
  f.service.save('a', config({ destinations: [mailDestination({ recipients })] }), 'admin');
  assert.equal(latest().current, false, 'another recipient');
  assert.equal(latest().status, 'accepted', 'the history keeps it');
  f.service.save('a', config({ destinations: [mailDestination({ id: 'new' })] }), 'admin');
  assert.equal(latest().current, false, 'removed');
});
test('a due report waits until a chosen destination can send', async (t) => {
  const f = await setup(t),
    reports = new CustomerReports(f.store, { notifications: f.service }),
    policy = () => reports.policy('a');
  f.service.customerReports = reports;
  const plan = (destinationIds, changes = {}) => {
    const { brand, accent, timezone, freshHours, targets, classes, schedule, revision } = policy();
    return reports.save(
      'a',
      {
        ...{ brand, accent, timezone, freshHours, targets, classes, revision },
        expectedDirectoryId: 'directory-a',
        schedule: { ...schedule, enabled: true, destinationIds },
        ...changes,
      },
      'operator',
    );
  };
  f.useServer(mailServer());
  f.service.save('a', config(), 'admin');
  f.removeServer();
  assert.throws(() => plan(['mail']), /cannot send yet\. Set up the mail server first/);
  f.useServer(mailServer());
  assert.equal(plan(['mail']).destinations[0].configured, true);
  const planned = policy().lastScheduledDate;
  f.removeServer();
  assert.equal(plan(['mail'], { brand: 'New name' }).destinations[0].configured, false);

  f.advance(86400000);
  await reports.tick();
  assert.equal(policy().lastScheduledDate, planned, 'the date is not used up');
  assert.match(policy().lastScheduleError, /None of the selected destinations can send/);
  assert.equal(reports.history('a').length, 0);
  assert.equal(f.rows().length, 0);

  f.useServer(mailServer());
  f.advance(3600000);
  await reports.tick();
  await f.service.tick();
  assert.equal(policy().lastScheduledDate, '2026-12-29');
  assert.equal(policy().lastScheduleError, undefined);
  assert.deepEqual(
    f.rows().map(({ eventType, status }) => [eventType, status]),
    [['customer.report', 'accepted']],
  );
  assert.ok(f.server.messages[0].data.includes('application/pdf'));
});
test('a test message answers at once, one at a time', async (t) => {
  const f = await setup(t);
  const check = (changes) =>
    f.service.testMailServer(
      { ...mailServer(), recipient: 'me@example.test', ...changes },
      'admin',
    );
  await assert.rejects(check({ recipient: 'nobody' }), /address that receives/);
  const [first, second] = await Promise.allSettled([check(), check()]);
  assert.deepEqual(first, {
    status: 'fulfilled',
    value: {
      accepted: true,
      message: 'The mail server accepted the test message for me@example.test.',
    },
  });
  assert.equal(/** @type {PromiseRejectedResult} */ (second).reason.status, 429);
  assert.equal(f.service.mailServerView().configured, false, 'a test saves nothing');
  assert.deepEqual(f.server.messages[0].to, ['me@example.test']);
  await assert.rejects(check(), { status: 429 });
  f.advance(6000);
  await assert.rejects(check({ password: '' }), /Enter the password/);
  assert.deepEqual(await check({ password: 'wrong' }), {
    accepted: false,
    message: 'The mail server refused the sign-in. Check user name and password.',
  });
  f.useServer(mailServer());
  f.advance(6000);
  assert.equal((await check({ password: '' })).accepted, true);
  f.advance(6000);
  await assert.rejects(
    check({ password: '', host: 'collector.example.test' }),
    /Enter the password again/,
  );
  f.assertNoSecret();
});
test('only administrators of the installation reach the mail server', async (t) => {
  const f = await profileFixture(tempDir('factory-mail-server-'));
  t.after(f.close);
  const passwd = 'Fixture account passphrase';
  for (const [id, role, tenantIds] of [
    ['msp', 'operator', ['*']],
    ['limited', 'operator', ['local']],
    ['reader', 'viewer', ['local']],
  ])
    f.store.put('user', { id, username: id, role, tenantIds, passwordHash: passwordHash(passwd) });
  const { version } = (await f.api('/mail-server')).data;
  assert.equal((await f.api('/mail-server', 'PUT', mailServer())).status, 409, 'without a version');
  const saved = await f.api('/mail-server', 'PUT', { ...mailServer(), version });
  assert.equal(saved.status, 200);
  const late = await f.api('/mail-server', 'PUT', { ...mailServer({ host: 'b.test' }), version });
  assert.equal(late.status, 409);
  assert.match(late.data.error, /Someone else changed the mail server/);
  assert.equal((await f.api('/mail-server', 'DELETE', { version })).status, 409);
  assert.equal((await f.api('/mail-server', 'DELETE')).status, 409);
  assert.deepEqual((await f.api('/mail-server')).data, saved.data, 'the first change stays');
  assert.equal(saved.data.passwordSet, true);
  assert.doesNotMatch(JSON.stringify(saved.data), /relay-password|passwordEncrypted|revision/);
  const refused = await f.api('/mail-server', 'PUT', {
    ...mailServer({ host: '127.0.0.1' }),
    version: saved.data.version,
  });
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /^The mail server cannot be this computer/);
  for (const user of ['msp', 'limited', 'reader']) {
    await f.login(user, passwd);
    for (const [path, method, body] of [
      ['/mail-server', 'GET'],
      ['/mail-server', 'PUT', mailServer()],
      ['/mail-server', 'DELETE'],
      ['/mail-server/test', 'POST', {}],
    ])
      assert.equal((await f.api(path, method, body)).status, 403, `${user} ${method} ${path}`);
    const view = await f.api('/tenants/local/notifications');
    assert.deepEqual(view.data.mailServer, { configured: true, sender: 'flytimp@example.test' });
    assert.doesNotMatch(JSON.stringify(view.data), /mail\.example\.test|relay-user/);
    assert.ok(!JSON.stringify(view.data).includes(saved.data.version));
  }
});
