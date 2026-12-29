// A mail server for tests, on loopback only. `behave` changes single answers.
import { createServer } from 'node:net';
import { TLSSocket, createSecureContext, createServer as createSecureServer } from 'node:tls';
import { certificate, privateKey } from './test-certificate.js';

/**
 * @param {any} t
 * @param {{tls?: boolean, starttls?: boolean, auth?: boolean, silent?: 'greeting' | 'envelope' | 'data',
 *   user?: string, password?: string, reply?: (line: string, attempt: number) => string | void,
 *   host?: string, port?: number, material?: {cert: string, key: string}}} [behave]
 */
export async function smtpServer(t, behave = {}) {
  const { starttls = true, auth = true, user = 'relay-user', password = 'relay-password' } = behave,
    material = behave.material || { cert: certificate, key: privateKey },
    secureContext = createSecureContext(material),
    sockets = new Set(),
    state = { commands: [], messages: [], refused: [], connections: 0, secured: 0, port: 0 };
  const talk = (socket, secure) => {
    let buffer = '',
      body = null,
      login = null,
      envelope = { from: '', to: [] };
    const say = (...lines) => !socket.destroyed && socket.write(lines.join('\r\n') + '\r\n');
    const line = (text) => {
      if (body !== null) {
        if (text !== '.') return void (body += text.replace(/^\./, '') + '\r\n');
        const data = body;
        body = null;
        if (behave.silent === 'data') return;
        const answer = behave.reply?.('MESSAGE', state.connections);
        (answer ? state.refused : state.messages).push({ ...envelope, data, secure });
        envelope = { from: '', to: [] };
        return say(answer || '250 queued');
      }
      if (login) {
        login.push(Buffer.from(text, 'base64').toString());
        if (login.length < 2) return say('334 UGFzc3dvcmQ6');
        const good = login[0] === user && login[1] === password;
        login = null;
        return say(good ? '235 ok' : `535 5.7.8 refused ${user} ${password}`);
      }
      state.commands.push(text);
      const answer = behave.reply?.(text, state.connections);
      if (answer) return say(answer);
      const command = text.toUpperCase();
      if (command.startsWith('EHLO'))
        return say(
          '250-test',
          ...(starttls && !secure ? ['250-STARTTLS'] : []),
          ...(auth ? ['250-AUTH LOGIN PLAIN'] : []),
          '250 SIZE 10000000',
        );
      if (command === 'STARTTLS') {
        if (!starttls) return say('502 not offered');
        say('220 go ahead');
        socket.removeAllListeners('data');
        const upgraded = new TLSSocket(socket, { isServer: true, secureContext });
        upgraded.on('error', () => socket.destroy());
        upgraded.on('secure', () => state.secured++);
        return talk(upgraded, true);
      }
      if (command.startsWith('AUTH PLAIN')) {
        const [, name, secret] = Buffer.from(text.slice(11), 'base64').toString().split('\0');
        return say(
          name === user && secret === password ? '235 ok' : `535 5.7.8 refused ${name} ${secret}`,
        );
      }
      if (command.startsWith('AUTH LOGIN')) {
        login = [];
        return say('334 VXNlcm5hbWU6');
      }
      if (command.startsWith('MAIL FROM')) envelope.from = /<(.*?)>/.exec(text)[1];
      if (command.startsWith('RCPT TO')) envelope.to.push(/<(.*?)>/.exec(text)[1]);
      if (command === 'DATA') {
        if (behave.silent === 'envelope') return;
        body = '';
        return say('354 go on');
      }
      if (command === 'QUIT') {
        say('221 bye');
        return socket.end();
      }
      say('250 ok');
    };
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (let end; (end = buffer.indexOf('\r\n')) >= 0;) {
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        line(text);
      }
    });
    return say;
  };
  const greet = (socket) => {
    if (behave.silent === 'greeting') return;
    talk(socket, !!behave.tls)(behave.reply?.('GREETING', state.connections) || '220 test');
  };
  const server = behave.tls ? createSecureServer(material, greet) : createServer(greet);
  server.on('connection', (raw) => {
    state.connections++;
    sockets.add(raw);
    raw.on('error', () => {});
    raw.on('close', () => sockets.delete(raw));
  });
  await new Promise((done) =>
    server.listen(behave.port || 0, behave.host || '127.0.0.1', () => done(undefined)),
  );
  state.port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((done) => server.close(done));
  };
  t?.after(close);
  return Object.assign(state, { close, open: () => sockets.size });
}
