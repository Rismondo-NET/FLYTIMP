import { createConnection, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { lookup } from 'node:dns/promises';
import { getCACertificates } from 'node:tls';
import { randomUUID } from 'node:crypto';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import MailComposer from 'nodemailer/lib/mail-composer';
import { z } from 'zod';
import { decrypt, encrypt } from './security.js';
import { isNetworkHost, isRestrictedEntry } from './notification-webhook-policy.js';
import { clipText } from './text-presentation.js';

/**
 * @typedef {{host: string, port: number, security: 'starttls' | 'tls' | 'none', username: string,
 *   passwordEncrypted: string | null, senderAddress: string, senderName: string,
 *   revision: string}} MailServer
 */

// Opening takes at most 5 + 2 × 10 s, so the overall limit always finds an open connection.
const defaultLimits = {
  lookup: 5000,
  connect: 10000,
  greeting: 10000,
  reply: 30000,
  quit: 2000,
  overall: 60000,
};
const controls = /[\p{Cc}\u2028\u2029]+/gu;
const invalid = (message) => {
  throw Object.assign(Error(message), { status: 400 });
};

/** A failure whose message is a sentence for the administrator and never holds credentials. */
export class MailServerError extends Error {
  /** @param {string} message @param {boolean} [permanent] another attempt cannot succeed */
  constructor(message, permanent = false) {
    super(message);
    this.name = 'MailServerError';
    this.permanent = permanent;
    this.uncertain = false;
  }
}

const mailServerInput = z
  .object({
    host: z.string().trim().toLowerCase().max(253),
    port: z.number(),
    security: z.enum(['starttls', 'tls', 'none']),
    username: z.string().trim().max(320).default(''),
    password: z.string().max(1024).default(''),
    senderAddress: z.string().trim().max(254),
    senderName: z.string().trim().max(100).default(''),
  })
  .strict();
const mailAddress = z.string().max(254).email();

/**
 * Checks what an administrator entered. A blank password stands for the stored one, but only for
 * the server and user name it was stored for: otherwise a changed host would receive it.
 * @param {unknown} input @param {MailServer | null | undefined} stored @param {Buffer} key
 * @returns {MailServer}
 */
export function mailServerSettings(input, stored, key) {
  const { password, ...value } = mailServerInput.parse(input);
  if (!isNetworkHost(value.host))
    invalid('Enter the name or IP address of the mail server, without a port.');
  if (isRestrictedEntry(value.host))
    invalid('The mail server cannot be this computer itself or a link-local address.');
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535)
    invalid('Enter a port between 1 and 65535.');
  if (!mailAddress.safeParse(value.senderAddress).success)
    invalid('Enter a valid sender address, for example name@example.com.');
  if ([value.username, value.senderName].some((text) => text.search(controls) >= 0))
    invalid('User name and sender name must be on one line.');
  if (value.security === 'none' && (value.username || password))
    invalid('Without encryption no user name or password is sent. Choose STARTTLS or TLS.');
  if (password && !value.username) invalid('Enter the user name for this password.');
  let passwordEncrypted = null;
  if (value.username) {
    const same = ['host', 'port', 'security', 'username'].every(
      (field) => stored?.[field] === value[field],
    );
    if (password) passwordEncrypted = encrypt(password, key);
    else if (same && stored?.passwordEncrypted) passwordEncrypted = stored.passwordEncrypted;
    else
      invalid(
        stored?.passwordEncrypted
          ? 'Enter the password again: server, port, security or user name changed.'
          : 'Enter the password.',
      );
  }
  return /** @type {MailServer} */ ({ ...value, passwordEncrypted, revision: randomUUID() });
}
/** @param {MailServer | null | undefined} server */
export function safeMailServer(server) {
  if (!server) return { configured: false, passwordSet: false };
  const { passwordEncrypted, revision, ...fields } = server;
  return { ...fields, configured: true, passwordSet: !!passwordEncrypted };
}

/** One short line of what the server answered, without anything it may repeat from the sign-in. */
function serverReply(error, secrets) {
  let reply = String(error.response || '').replace(controls, ' ');
  for (const secret of secrets)
    for (const form of [secret, Buffer.from(secret).toString('base64')])
      reply = reply.replaceAll(form, '…');
  return clipText(reply.replace(/\s+/g, ' ').trim(), 160);
}
const certificateProblems = {
  CERT_HAS_EXPIRED: 'it has expired',
  CERT_NOT_YET_VALID: 'it is not valid yet',
  ERR_TLS_CERT_ALTNAME_INVALID: 'it was issued for another name',
};
const connectionProblems = {
  ENOTFOUND: 'The name of the mail server was not found. Check the server name.',
  EAI_AGAIN: 'The name of the mail server could not be looked up. Check the DNS of this server.',
  ECONNREFUSED: 'The mail server refused the connection. Check server and port.',
  EHOSTUNREACH: 'The mail server cannot be reached. Check the network and firewall.',
  ENETUNREACH: 'The mail server cannot be reached. Check the network and firewall.',
  ETIMEDOUT: 'The mail server did not answer in time. Check server, port and firewall.',
  ERR_SSL_WRONG_VERSION_NUMBER:
    'The mail server does not use TLS on this port. Check security and port.',
};
/** @param {any} error @param {MailServer} server @param {string[]} secrets */
function readableFailure(error, server, secrets) {
  if (error instanceof MailServerError) return error;
  const code = error.originalCode || error.code,
    reply = serverReply(error, secrets),
    refused = error.responseCode >= 500,
    answer = reply ? ` Its answer: ${reply}` : '',
    failure = (message, permanent = false) => new MailServerError(message, permanent);
  if (certificateProblems[code] || /CERT|ISSUER|VERIFY/.test(code))
    return failure(
      `The certificate of the mail server is not trusted: ${certificateProblems[code] || 'its issuer is unknown to this server'}.`,
      true,
    );
  if (error.code === 'EAUTH')
    return refused
      ? failure('The mail server refused the sign-in. Check user name and password.', true)
      : failure('The mail server could not check the sign-in at the moment.' + answer);
  if (error.command === 'STARTTLS' && reply)
    return failure(
      'The mail server does not offer STARTTLS on this port. Check security and port.',
      refused,
    );
  if (error.command === 'MAIL FROM' && error.responseCode)
    return failure(
      `The mail server ${refused ? 'refused' : 'did not accept'} the sender ${server.senderAddress}.${answer}`,
      refused,
    );
  if (error.command === 'RCPT TO')
    return failure(
      `The mail server ${refused ? 'refused' : 'did not accept'} every recipient.${answer}`,
      refused,
    );
  if (error.code === 'EMESSAGE' || error.command === 'DATA')
    return error.responseCode
      ? failure(`The mail server did not accept the message.${answer}`, refused)
      : failure('The message is larger than the mail server accepts.', true);
  return failure(
    connectionProblems[code] ||
      connectionProblems[error.code] ||
      `The connection to the mail server failed.${answer}`,
  );
}

/** @param {{address: string, port: number, timeout: number}} target
 * @returns {Promise<import('node:net').Socket>} */
const openSocket = ({ address, port, timeout }) =>
  new Promise((resolve, reject) => {
    const socket = createConnection({ host: address, port });
    const timer = setTimeout(
      () => socket.destroy(Object.assign(Error('Connection timed out'), { code: 'ETIMEDOUT' })),
      timeout,
    );
    const failed = (error) => {
      clearTimeout(timer);
      reject(error);
    };
    socket.once('error', failed);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.off('error', failed);
      resolve(socket);
    });
  });
/** Looks the name up once; the connection then uses exactly the address that was checked. */
async function openMailServer({ host, port }, { resolve, connect, limits }) {
  let timer;
  const answers = isIP(host)
    ? [{ address: host }]
    : await Promise.race([
        resolve(host, { all: true }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(Object.assign(Error('Lookup timed out'), { code: 'EAI_AGAIN' })),
            limits.lookup,
          );
        }),
      ]).finally(() => clearTimeout(timer));
  if (!answers.length) throw Object.assign(Error('No address'), { code: 'ENOTFOUND' });
  if (answers.some(({ address }) => !isIP(address) || isRestrictedEntry(address)))
    throw new MailServerError(
      'The name of the mail server leads to this computer itself or to a link-local address.',
      true,
    );
  let failure;
  // A second address helps where the first one is IPv6 without a route.
  for (const { address } of answers.slice(0, 2))
    try {
      return await connect({ address, port, timeout: limits.connect });
    } catch (error) {
      failure = error;
    }
  throw failure;
}

/** Turns attachments in the shape of Microsoft Graph into the ones of a MIME message. */
const mimeAttachments = (attachments) =>
  attachments.map(({ name, contentType, contentBytes, contentId, isInline }) => ({
    filename: name,
    contentType,
    content: Buffer.from(contentBytes, 'base64'),
    ...(isInline ? { cid: contentId, contentDisposition: /** @type {const} */ ('inline') } : {}),
  }));

/**
 * Sends one message: connect, sign in, `beforeWrite`, send, quit. Throws a MailServerError, or
 * whatever `beforeWrite` threw. Recipients the server refused while it accepted others are returned.
 * @param {MailServer} server @param {Buffer} key
 * @param {{id: string, eventId: string, recipients: string[], subject: string, html: string,
 *   text: string, attachments?: any[]}} message `id` stays the same when a delivery is repeated
 * @param {{beforeWrite?: () => void, resolve?: Function, connect?: typeof openSocket,
 *   limits?: Partial<typeof defaultLimits>}} [options]
 * @returns {Promise<{refused: {recipient: string, reply: string}[]}>}
 */
export async function sendMail(server, key, message, options = {}) {
  const limits = { ...defaultLimits, ...options.limits },
    { resolve = lookup, connect = openSocket, beforeWrite } = options,
    encrypted = server.security !== 'none',
    password = server.passwordEncrypted ? decrypt(server.passwordEncrypted, key) : '',
    secrets = password ? [password, server.username, `\0${server.username}\0${password}`] : [],
    broken = new AbortController();
  /** @template T @param {(done: (error?: any, value?: T) => void) => void} run @returns {Promise<T>} */
  const step = (run) =>
    new Promise((done, reject) => {
      if (broken.signal.aborted) return reject(broken.signal.reason);
      broken.signal.addEventListener('abort', () => reject(broken.signal.reason), { once: true });
      run((error, value) => (error ? reject(error) : done(value)));
    });
  const overall = setTimeout(
    () => broken.abort(Object.assign(Error('Time limit'), { code: 'ETIMEDOUT' })),
    limits.overall,
  );
  let socket,
    connection,
    stopped,
    submitting = false;
  try {
    const content = await step((done) =>
      new MailComposer({
        from: { name: server.senderName, address: server.senderAddress },
        to: message.recipients,
        subject: message.subject.replace(controls, ' '),
        html: message.html,
        text: message.text,
        attachments: mimeAttachments(message.attachments || []),
        messageId: `<${message.id}@${server.senderAddress.split('@').pop()}>`,
        headers: { 'x-flytimp-event-id': message.eventId, 'Auto-Submitted': 'auto-generated' },
        disableFileAccess: true,
        disableUrlAccess: true,
      })
        .compile()
        .build(done),
    );
    socket = await openMailServer(server, { resolve, connect, limits });
    // Closing can still report an error after everything has been decided.
    socket.on('error', () => {});
    connection = new SMTPConnection({
      connection: socket,
      host: server.host,
      port: server.port,
      secure: server.security === 'tls',
      requireTLS: server.security === 'starttls',
      ignoreTLS: !encrypted,
      connectionTimeout: limits.connect,
      greetingTimeout: limits.greeting,
      socketTimeout: limits.reply,
      tls: {
        // The certificates of the operating system bring a company's own authority along.
        ca: [...getCACertificates('default'), ...getCACertificates('system')],
        rejectUnauthorized: true,
      },
    });
    connection.on('error', (error) => broken.abort(error));
    await step((done) => connection.connect(done));
    if (encrypted !== connection.secure)
      throw new MailServerError('The connection to the mail server is not encrypted.', true);
    if (server.username && encrypted) {
      if (!connection.allowsAuth)
        throw new MailServerError(
          'The mail server does not offer a sign-in here. Check the port, or save without a sign-in.',
          true,
        );
      await step((done) => connection.login({ user: server.username, pass: password }, done));
    }
    try {
      beforeWrite?.();
    } catch (error) {
      stopped = error;
      throw error;
    }
    // Nodemailer reads the body only after the server accepts the DATA command.
    const body = Readable.from(
      (function* () {
        submitting = true;
        yield content;
      })(),
    );
    const sent = await step((done) =>
      connection.send(
        { from: server.senderAddress, to: message.recipients, size: content.length },
        body,
        done,
      ),
    );
    // The message is delivered. Taking leave politely must not turn it into a failure.
    const left = new Promise((done) => connection.once('end', done));
    connection.quit();
    await Promise.race([left, new Promise((done) => setTimeout(done, limits.quit).unref())]);
    return {
      refused: (sent.rejectedErrors || []).map((error) => ({
        recipient: error.recipient,
        reply: serverReply(error, secrets),
      })),
    };
  } catch (error) {
    if (stopped) throw stopped;
    const failure = readableFailure(error, server, secrets);
    failure.uncertain = submitting && !error.responseCode && !failure.permanent;
    throw failure;
  } finally {
    clearTimeout(overall);
    connection?.close();
    socket?.destroy();
  }
}
