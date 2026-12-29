import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { MailServerError, mailServerSettings, safeMailServer, sendMail } from '../server/smtp.js';
import { certificate } from './test-certificate.js';
import { smtpServer } from './smtp-server.js';

const key = randomBytes(32),
  systemDefaults = getCACertificates('default');
const trustTestAuthority = (trusted) =>
  setDefaultCACertificates(trusted ? [...systemDefaults, certificate] : systemDefaults);
before(() => trustTestAuthority(true));

const entered = (changes = {}) => ({
  host: 'mail.example.test',
  port: 587,
  security: 'starttls',
  username: 'relay-user',
  password: 'relay-password',
  senderAddress: 'flytimp@example.test',
  senderName: 'FLYTIMP',
  ...changes,
});
const settings = (changes) => mailServerSettings(entered(changes), null, key);
const noSignIn = { username: '', password: '' };
const message = (changes = {}) => ({
  id: 'delivery-1',
  eventId: 'event-1',
  recipients: ['one@example.test', 'two@example.test'],
  subject: 'Update stopped',
  html: '<p>Hello</p><img src="cid:brand">',
  text: 'Hello',
  ...changes,
});
/** The product refuses loopback, so the test resolves to a documentation address and opens the
 * socket of its own server instead. */
const reach = (server, changes = {}) => ({
  resolve: async () => [{ address: '192.0.2.10', family: 4 }],
  connect: ({ address }) =>
    new Promise((resolve, reject) => {
      assert.equal(address, '192.0.2.10');
      const socket = createConnection({ host: '127.0.0.1', port: server.port });
      socket.once('error', reject);
      socket.once('connect', () => resolve(socket));
    }),
  ...changes,
});
const failure = async (promise) => {
  const error = await promise.then(
    () => assert.fail('The message was accepted'),
    (caught) => caught,
  );
  assert.ok(error instanceof MailServerError, error.stack);
  assert.doesNotMatch(error.message, /relay-password|relay-user|\n/);
  return error;
};
const closed = async (server) => {
  for (let n = 0; n < 100 && server.open(); n++) await new Promise((done) => setTimeout(done, 10));
  assert.equal(server.open(), 0, 'the connection is closed');
};

test('a message goes out encrypted, signed in and complete', async (t) => {
  for (const security of ['starttls', 'tls']) {
    const server = await smtpServer(t, { tls: security === 'tls' });
    let commandsBeforeWrite;
    const result = await sendMail(
      settings({ security }),
      key,
      message({
        attachments: [
          { name: 'report.pdf', contentType: 'application/pdf', contentBytes: 'UERGLWJ5dGVz' },
          {
            name: 'logo.png',
            contentType: 'image/png',
            contentBytes: 'UE5H',
            contentId: 'brand',
            isInline: true,
          },
        ],
      }),
      reach(server, { beforeWrite: () => (commandsBeforeWrite = [...server.commands]) }),
    );
    assert.deepEqual(result, { refused: [] });
    assert.equal(server.messages.length, 1);
    const [sent] = server.messages;
    assert.equal(sent.secure, true);
    assert.equal(sent.from, 'flytimp@example.test');
    assert.deepEqual(sent.to, ['one@example.test', 'two@example.test']);
    assert.ok(commandsBeforeWrite.some((line) => line.startsWith('AUTH')));
    assert.ok(!commandsBeforeWrite.some((line) => line.startsWith('MAIL')));
    assert.match(sent.data, /^Message-ID: <delivery-1@example\.test>\r$/m);
    assert.match(sent.data, /^x-flytimp-event-id: event-1\r$/im);
    assert.match(sent.data, /^From: FLYTIMP <flytimp@example\.test>\r$/m);
    assert.match(sent.data, /Content-Type: text\/plain/);
    assert.match(sent.data, /Content-Type: text\/html/);
    assert.match(sent.data, /Content-ID: <brand>/i);
    assert.match(sent.data, /filename=report\.pdf/);
    assert.match(sent.data, /UERGLWJ5dGVz/);
    await closed(server);
  }
});
test('STARTTLS is never replaced by plain text', async (t) => {
  const missing = await smtpServer(t, { starttls: false });
  const error = await failure(sendMail(settings(), key, message(), reach(missing)));
  assert.match(error.message, /does not offer STARTTLS/);
  assert.equal(error.permanent, true);
  assert.ok(!missing.commands.some((line) => /^(AUTH|MAIL)/.test(line)));
  await closed(missing);

  const later = await smtpServer(t, {
    reply: (line) => (line === 'STARTTLS' ? '454 TLS not available' : undefined),
  });
  assert.equal(
    (await failure(sendMail(settings(), key, message(), reach(later)))).permanent,
    false,
  );
  assert.ok(!later.commands.some((line) => /^(AUTH|MAIL)/.test(line)));
});
test('without encryption no sign-in is stored or sent', async (t) => {
  for (const changes of [{}, { username: '' }, { password: '' }])
    assert.throws(() => settings({ security: 'none', port: 25, ...changes }), {
      message: /Without encryption no user name or password/,
      status: 400,
    });
  const server = await smtpServer(t);
  await sendMail(settings({ security: 'none', ...noSignIn }), key, message(), reach(server));
  assert.equal(server.messages[0].secure, false);
  assert.ok(!server.commands.some((line) => /^(AUTH|STARTTLS)/.test(line)));
});
test('a certificate must be trusted and issued for the server', async (t) => {
  for (const security of ['starttls', 'tls']) {
    const server = await smtpServer(t, { tls: security === 'tls' });
    const other = await failure(
      sendMail(settings({ security, host: 'other.example.test' }), key, message(), reach(server)),
    );
    assert.match(other.message, /not trusted: it was issued for another name/);
    assert.equal(other.permanent, true);
    trustTestAuthority(false);
    try {
      const unknown = await failure(
        sendMail(settings({ security }), key, message(), reach(server)),
      );
      assert.match(unknown.message, /not trusted: its issuer is unknown/);
      assert.equal(unknown.permanent, true);
    } finally {
      trustTestAuthority(true);
    }
    assert.ok(!server.commands.some((line) => /^(AUTH|MAIL)/.test(line)));
    await closed(server);
  }
});
test('a refused sign-in is final and a busy one is not', async (t) => {
  const server = await smtpServer(t);
  const wrong = await failure(
    sendMail(settings({ password: 'wrong-password' }), key, message(), reach(server)),
  );
  assert.equal(wrong.message, 'The mail server refused the sign-in. Check user name and password.');
  assert.equal(wrong.permanent, true);
  const busy = await smtpServer(t, {
    reply: (line) =>
      line.startsWith('AUTH') ? '454 4.7.0 try later relay-user relay-password' : undefined,
  });
  const later = await failure(sendMail(settings(), key, message(), reach(busy)));
  assert.match(later.message, /could not check the sign-in at the moment/);
  assert.equal(later.permanent, false);
  const none = await smtpServer(t, { auth: false });
  assert.match(
    (await failure(sendMail(settings(), key, message(), reach(none)))).message,
    /does not offer a sign-in/,
  );
});
test('refused senders and recipients are named', async (t) => {
  const answering = (start, answer) =>
    smtpServer(t, { reply: (line) => (line.startsWith(start) ? answer : undefined) });
  const send = async (server) => failure(sendMail(settings(), key, message(), reach(server)));

  const sender = await send(
    await answering('MAIL FROM', '550-5.7.60 relay-user\r\n550 may not send'),
  );
  assert.match(sender.message, /refused the sender flytimp@example\.test\. Its answer: 550/);
  assert.equal(sender.permanent, true);
  const all = await send(await answering('RCPT TO', '550 5.1.1 unknown'));
  assert.match(all.message, /refused every recipient/);
  assert.equal(all.permanent, true);
  const greylisted = await send(await answering('RCPT TO', '451 4.7.1 try again'));
  assert.match(greylisted.message, /did not accept every recipient/);
  assert.equal(greylisted.permanent, false);

  const some = await answering('RCPT TO:<two@', '550 5.1.1 unknown');
  assert.deepEqual(await sendMail(settings(), key, message(), reach(some)), {
    refused: [{ recipient: 'two@example.test', reply: '550 5.1.1 unknown' }],
  });
  assert.deepEqual(some.messages[0].to, ['one@example.test']);

  const content = await send(await answering('MESSAGE', '554 5.6.0 not wanted'));
  assert.match(content.message, /did not accept the message/);
  assert.equal(content.permanent, true);
});
test('a server that stops answering ends in time and closes', async (t) => {
  for (const silent of /** @type {const} */ (['greeting', 'data'])) {
    const server = await smtpServer(t, { silent });
    const error = await failure(
      sendMail(
        settings(),
        key,
        message(),
        reach(server, { limits: { greeting: 200, reply: 200 } }),
      ),
    );
    assert.match(error.message, /did not answer in time/);
    assert.equal(error.permanent, false);
    await closed(server);
  }
  const slow = await smtpServer(t, { silent: 'data' });
  const overall = await failure(
    sendMail(settings(), key, message(), reach(slow, { limits: { overall: 400 } })),
  );
  assert.match(overall.message, /did not answer in time/);
  await closed(slow);
});
test('names that lead to this computer are refused before a connection', async () => {
  const connect = () => assert.fail('No connection may be opened');
  for (const address of [
    '127.0.0.1',
    '127.8.0.1',
    '::1',
    '169.254.1.1',
    'fe80::1',
    '0.0.0.0',
    '::',
  ])
    for (const answers of [[{ address }], [{ address: '192.0.2.10' }, { address }]]) {
      const error = await failure(
        sendMail(settings(), key, message(), { resolve: async () => answers, connect }),
      );
      assert.match(error.message, /leads to this computer itself/);
      assert.equal(error.permanent, true);
    }
  for (const host of [
    'localhost',
    'mail.localhost',
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    'fe80::1',
  ])
    assert.throws(() => settings({ host }), /cannot be this computer itself/);
  for (const host of ['10.0.0.5', '192.168.1.5', 'fd00::5', 'mailrelay'])
    assert.equal(settings({ host }).host, host);
  const unanswered = await failure(
    sendMail(settings(), key, message(), {
      resolve: () => new Promise(() => {}),
      connect,
      limits: { lookup: 50 },
    }),
  );
  assert.match(unanswered.message, /could not be looked up/);
  assert.equal(unanswered.permanent, false);
});
test('a second address is used when the first one does not answer', async (t) => {
  const server = await smtpServer(t),
    tried = [];
  await sendMail(settings(), key, message(), {
    resolve: async () => [{ address: '2001:db8::1' }, { address: '192.0.2.10' }],
    connect: async (target) => {
      tried.push(target.address);
      if (tried.length === 1) throw Object.assign(Error('no route'), { code: 'ENETUNREACH' });
      return reach(server).connect(target);
    },
  });
  assert.deepEqual(tried, ['2001:db8::1', '192.0.2.10']);
  assert.equal(server.messages.length, 1);
});
test('line breaks reach neither headers nor commands', async (t) => {
  for (const changes of [
    { senderName: 'A\r\nBcc: x@example.test' },
    { username: 'a\nb' },
    { senderAddress: 'a@example.test\r\nRCPT TO:<x@example.test>' },
    { host: 'mail.example.test\r\nx' },
  ])
    assert.throws(() => settings(changes), { status: 400 });
  const server = await smtpServer(t);
  await sendMail(
    settings(),
    key,
    message({ subject: 'Update\r\nBcc: hidden@example.test\r\n\r\nBody' }),
    reach(server),
  );
  assert.match(server.messages[0].data, /^Subject: Update Bcc: hidden@example\.test Body\r$/m);
  assert.doesNotMatch(server.messages[0].data, /^Bcc:/m);
  assert.ok(
    await failure(
      sendMail(
        settings(),
        key,
        message({ recipients: ['a@example.test>\r\nDATA'] }),
        reach(server),
      ),
    ),
  );
  assert.equal(server.messages.length, 1);
});
test('beforeWrite can stop a delivery after the sign-in, with its own error', async (t) => {
  const server = await smtpServer(t),
    stop = Object.assign(Error('changed'), { code: 'NOTIFICATION_AUTHORIZATION_CHANGED' });
  await assert.rejects(
    sendMail(
      settings(),
      key,
      message(),
      reach(server, {
        beforeWrite: () => {
          throw stop;
        },
      }),
    ),
    (error) => error === stop,
  );
  assert.ok(server.commands.some((line) => line.startsWith('AUTH')));
  assert.ok(!server.commands.some((line) => line.startsWith('MAIL')));
  await closed(server);
});
test('the stored password belongs to one server and user name', () => {
  const stored = settings();
  assert.ok(!JSON.stringify(stored).includes('relay-password'));
  assert.deepEqual(safeMailServer(stored), {
    configured: true,
    passwordSet: true,
    host: 'mail.example.test',
    port: 587,
    security: 'starttls',
    username: 'relay-user',
    senderAddress: 'flytimp@example.test',
    senderName: 'FLYTIMP',
  });
  assert.deepEqual(safeMailServer(null), { configured: false, passwordSet: false });
  const again = mailServerSettings(entered({ password: '', senderName: 'IT' }), stored, key);
  assert.equal(again.passwordEncrypted, stored.passwordEncrypted);
  assert.notEqual(again.revision, stored.revision);
  for (const changes of [
    { host: 'other.example.test' },
    { port: 2525 },
    { security: 'tls' },
    { username: 'someone-else' },
  ])
    assert.throws(
      () => mailServerSettings(entered({ password: '', ...changes }), stored, key),
      /Enter the password again/,
    );
  assert.equal(mailServerSettings(entered(noSignIn), stored, key).passwordEncrypted, null);
  for (const port of [0, 65536, 1.5]) assert.throws(() => settings({ port }), /port between/);
});
