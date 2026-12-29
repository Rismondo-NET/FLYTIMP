// Standalone maintenance listener. Only Node built-ins may be imported here: the
// application, its dependencies and its database are replaced while this runs.
import {
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  existsSync,
  lstatSync,
  realpathSync,
} from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const opaque = /^[a-f0-9]{64}$/;
const sessionToken = /^[A-Za-z0-9_-]{43}$/;
const version = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const phases = ['preparing', 'prepared', 'installing', 'completed', 'failed'];
const steps = ['download', 'verify', 'backup', 'install', 'health', 'restart', 'recover'];
const accessName = 'monitor-access.json';
const receiptName = 'monitor.json';
const cookieName = 'factory_update_status';
const loopback = (host) => ['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'].includes(host);
const samePath = (a, b) =>
  process.platform === 'win32'
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b);
const hash = (value) => createHash('sha256').update(value).digest('hex');
const readJson = (file, limit = 1024 * 1024) => {
  const bytes = readFileSync(file);
  if (bytes.length > limit) throw Error('Maintenance evidence exceeds its size limit.');
  return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
};
const writeJson = (file, value) => {
  const temporary = file + '.' + randomBytes(8).toString('hex') + '.new';
  try {
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary))
      try {
        unlinkSync(temporary);
      } catch {}
  }
};

/** Retry a fresh read or write after Windows briefly locks an evidence file. */
export async function retryMonitorWrite(write) {
  for (let attempt = 0; ; attempt++) {
    try {
      return write();
    } catch (error) {
      if (
        process.platform !== 'win32' ||
        !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) ||
        attempt >= 4
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

function assertDirectory(directory, operationId) {
  if (
    !uuid.test(operationId || '') ||
    dirname(directory).split(/[\\/]/).at(-1) !== 'platform-updates'
  )
    throw Error('Invalid maintenance operation directory.');
  if (resolve(directory).split(/[\\/]/).at(-1) !== operationId)
    throw Error('Maintenance operation does not match its directory.');
  for (const path of [directory, dirname(directory), dirname(dirname(directory))])
    if (lstatSync(path).isSymbolicLink())
      throw Error('Maintenance evidence cannot use symbolic links.');
}

const validGrant = (grant, now) =>
  grant &&
  opaque.test(grant.hash || '') &&
  opaque.test(grant.sessionId || '') &&
  Number.isFinite(grant.expiresAt) &&
  grant.expiresAt > now;

/** Issue a read-only, operation-scoped grant bound to the authorized session's hash and expiry. */
export function issuePlatformUpdateMonitorGrant(
  directory,
  operationId,
  expiresAt,
  currentToken,
  sessionId,
  now = Date.now(),
) {
  assertDirectory(directory, operationId);
  const expires = Math.min(Number(expiresAt), now + 24 * 60 * 60 * 1000);
  if (!opaque.test(sessionId || '') || !Number.isFinite(expires) || expires <= now) return null;
  let previous = { operationId, grants: [] };
  if (existsSync(join(directory, accessName)))
    previous = readJson(join(directory, accessName), 65536);
  if (previous.operationId !== operationId || !Array.isArray(previous.grants))
    throw Error('Maintenance authorization does not match its operation.');
  const grants = previous.grants.filter((grant) => validGrant(grant, now));
  const existing = opaque.test(currentToken || '')
    ? grants.find((grant) => grant.hash === hash(currentToken) && grant.sessionId === sessionId)
    : null;
  if (existing) {
    const previousExpiry = existing.expiresAt;
    existing.expiresAt = Math.min(existing.expiresAt, expires);
    if (existing.expiresAt !== previousExpiry || grants.length !== previous.grants.length)
      writeJson(join(directory, accessName), { schema: 1, operationId, grants: grants.slice(-16) });
    return { token: currentToken, expiresAt: existing.expiresAt };
  }
  const token = randomBytes(32).toString('hex');
  grants.push({ hash: hash(token), sessionId, expiresAt: expires });
  writeJson(join(directory, accessName), { schema: 1, operationId, grants: grants.slice(-16) });
  return { token, expiresAt: expires };
}

export function validatePlatformUpdateMonitorGrant(
  directory,
  operationId,
  token,
  now = Date.now(),
  session,
) {
  if (
    !uuid.test(operationId || '') ||
    !opaque.test(token || '') ||
    !sessionToken.test(session || '')
  )
    return false;
  try {
    assertDirectory(directory, operationId);
    const access = readJson(join(directory, accessName), 65536);
    return (
      access.operationId === operationId &&
      Array.isArray(access.grants) &&
      access.grants.some(
        (grant) =>
          validGrant(grant, now) &&
          timingSafeEqual(Buffer.from(grant.sessionId, 'hex'), Buffer.from(hash(session), 'hex')) &&
          timingSafeEqual(Buffer.from(grant.hash, 'hex'), Buffer.from(hash(token), 'hex')),
      )
    );
  } catch {
    return false;
  }
}
export const validateGrant = validatePlatformUpdateMonitorGrant;

/** The running application supplies live authorization; the standalone monitor only reads evidence. */
export function prunePlatformUpdateMonitorGrants(
  directory,
  operationId,
  sessionExpiry,
  now = Date.now(),
) {
  assertDirectory(directory, operationId);
  const file = join(directory, accessName);
  if (!existsSync(file)) return;
  const previous = readJson(file, 65536);
  if (previous.operationId !== operationId || !Array.isArray(previous.grants))
    throw Error('Maintenance authorization does not match its operation.');
  const grants = [];
  for (const grant of previous.grants) {
    if (!validGrant(grant, now)) continue;
    const expiresAt = Math.min(grant.expiresAt, Number(sessionExpiry(grant.sessionId)));
    if (Number.isFinite(expiresAt) && expiresAt > now) grants.push({ ...grant, expiresAt });
  }
  if (JSON.stringify(grants) !== JSON.stringify(previous.grants))
    writeJson(file, { schema: 1, operationId, grants });
}

export function readPlatformUpdateMonitorRequest(requestFile) {
  const request = readJson(requestFile);
  assertRequest(request, requestFile);
  return request;
}

function assertRequest(request, requestFile) {
  const directory = resolve(
    request.root,
    'data/private/platform-updates',
    request.operationId || '',
  );
  if (
    !uuid.test(request.operationId || '') ||
    !version.test(request.version || '') ||
    !version.test(request.release?.version || '') ||
    !samePath(request.directory, directory) ||
    (requestFile && !samePath(requestFile, join(directory, 'request.json')))
  )
    throw Error('Invalid maintenance request.');
  assertDirectory(directory, request.operationId);
  if (!samePath(realpathSync(directory), directory))
    throw Error('Maintenance request cannot traverse redirected directories.');
}

function readState(request) {
  const state = readJson(join(request.directory, 'state.json'));
  if (
    state.operationId !== request.operationId ||
    !phases.includes(state.phase) ||
    (state.step && !steps.includes(state.step)) ||
    (state.updatedAt && !Number.isFinite(Date.parse(state.updatedAt)))
  )
    throw Error('Maintenance state does not match its operation.');
  return state;
}

function publicMessage(state) {
  if (state.phase === 'completed') return 'Release verified. Waiting for the console to return.';
  if (state.phase === 'failed')
    return state.recovery?.version
      ? 'Recovery verified a release. Waiting for the console to return.'
      : 'The update stopped. Review the updater on the server before continuing.';
  if (state.recoveryRequestedAt || state.step === 'recover')
    return 'Verifying the installation and restoring the previous release if necessary.';
  return (
    {
      download: 'Downloading the release archive.',
      verify: 'Verifying the release before installation.',
      backup: 'Backing up application files, the database and server configuration.',
      install: 'Installing the verified release and initializing its runtime.',
      health: 'Checking startup and the installed console assets.',
      restart: 'Returning control to the console service.',
    }[state.step] || 'The independent updater is working.'
  );
}

async function probeTask(request) {
  const script = join(request.directory, 'runner/powershell/Get-PlatformTaskStatus.ps1');
  if (process.platform !== 'win32' || !existsSync(script))
    throw Error('Task status is unavailable.');
  const result = await promisify(execFile)(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      '-Root',
      request.root,
      '-OperationId',
      request.operationId,
      '-Mode',
      'recover',
    ],
    { windowsHide: true, timeout: 5000, maxBuffer: 65536 },
  );
  const task = JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim());
  if (typeof task.running !== 'boolean') throw Error('Task status is unconfirmed.');
  return task.running ? 'running' : 'stopped';
}

// This page remains deliberately independent from release assets. Nothing here can
// authorize deployment or recovery, and no server path or private log is exposed.
const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FLYTIMP update status</title><link rel="stylesheet" href="/platform-update-monitor.css"><body><main><p class="eyebrow">FLYTIMP PLATFORM UPDATE</p><h1 id="version-heading">The console is updating</h1><p>The independent updater keeps working while the console is offline.</p><section aria-live="polite"><h2 id="heading">Checking authorized update status…</h2><p id="message">This page reconnects automatically.</p><ol id="steps"></ol><p id="activity"></p></section><p id="guidance" hidden>If recovery is required, open an elevated PowerShell window in this operation’s protected update directory on the server and use the preserved runner: <code id="recovery-command"></code> Let active maintenance tasks finish before recovery.</p><p><a href="/#platform-updates">Return to console</a></p></main><script src="/platform-update-monitor.js"></script></body></html>`;
const stylesheet = `:root{color-scheme:dark;font:16px/1.55 system-ui;background:#080f13;color:#e4edf5}body{margin:0}main{max-width:760px;margin:8vh auto;padding:24px}.eyebrow{font-size:12px;letter-spacing:.13em;color:#a8c4d6}h1{font-size:34px;margin:12px 0}h2{font-size:21px}section{border:1px solid #2b404d;border-radius:10px;background:#101a21;padding:24px;margin:28px 0}ol{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:12px;list-style:none;padding:0}li{border-top:3px solid #344753;padding-top:10px;min-width:0}li span{display:block;font-size:14px}li small{display:block;font-size:12px;color:#a8c4d6;margin-top:4px}li[data-state=complete]{border-color:#39ce89}li[data-state=current]{border-color:#95bbff}li[data-state=stale],li[data-state=stopped]{border-color:#f2c74a}#activity{font-size:13px;color:#a8c4d6}a{color:#b5d52b}code{font-size:12px;overflow-wrap:anywhere}#guidance{border-left:3px solid #f2c74a;padding-left:16px}@media(max-width:700px){ol{grid-template-columns:repeat(3,minmax(0,1fr))}}@media(max-width:460px){ol{grid-template-columns:repeat(2,minmax(0,1fr))}main{padding:16px}section{padding:20px}h1{font-size:28px}}`;
const browserScript = `(() => {
  const labels = ['Download','Verify','Back up','Install','Health check','Restart'];
  const keys = ['download','verify','backup','install','health','restart'];
  let outcome, operationId, connectionLostAt;
  async function refresh() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch('/api/platform-updates', {cache:'no-store', credentials:'same-origin', signal:controller.signal});
      if (response.status === 401 || response.status === 403) {
        document.getElementById('version-heading').textContent = 'FLYTIMP update status';
        document.getElementById('heading').textContent = 'Administrator authorization required';
        document.getElementById('message').textContent = 'Keep the browser used to start the update open. Sign in again when the console returns.';
        document.getElementById('steps').replaceChildren();
        document.getElementById('activity').textContent = '';
        document.getElementById('guidance').hidden = true;
        document.getElementById('recovery-command').textContent = '';
        return;
      }
      if (!response.ok) throw Error('Status unavailable');
      const data = await response.json();
      connectionLostAt = null;
      if (!data.maintenance?.active) {
        const verifiedOutcome = data.operation?.outcomeVersion;
        if (!operationId && data.operation?.phase === 'completed') operationId = data.operation.operationId;
        if (verifiedOutcome && (!operationId || data.operation.operationId === operationId)) {
          outcome = verifiedOutcome;
          operationId = data.operation.operationId;
        }
        if (outcome && data.version === outcome && data.operation?.operationId === operationId) location.replace('/#platform-updates');
        else {
          document.getElementById('heading').textContent = 'Console responding';
          document.getElementById('message').textContent = 'Confirming the installed version before returning to the console.';
          const expected = data.operation?.phase === 'completed' ? data.operation.version : null;
          if (expected && data.version === expected && data.operation?.operationId === operationId) location.replace('/#platform-updates');
        }
        return;
      }
      if (data.maintenance.outcomeVersion) outcome = data.maintenance.outcomeVersion;
      const operation = data.operation;
      operationId = operation.operationId;
      document.getElementById('version-heading').textContent = 'FLYTIMP ' + data.version + ' → ' + operation.version;
      document.getElementById('recovery-command').textContent = 'powershell -NoProfile -ExecutionPolicy Bypass -File .\\\\runner\\\\powershell\\\\Recover-PlatformUpdate.ps1 -Root (Resolve-Path "..\\\\..\\\\..\\\\..").Path -OperationId ' + operationId;
      document.getElementById('heading').textContent = operation.phase === 'failed' ? 'Update needs attention' : operation.phase === 'completed' ? 'Release verified' : operation.recovering ? 'Recovering platform' : 'Installing update';
      document.getElementById('message').textContent = data.maintenance.statusUnavailable ? 'Progress could not be refreshed. Showing the last confirmed status and checking again.' : operation.message;
      document.getElementById('activity').textContent = operation.updatedAt ? 'Last confirmed activity: ' + new Date(operation.updatedAt).toLocaleString() : '';
      document.getElementById('guidance').hidden = operation.phase !== 'failed' && operation.taskState !== 'stopped';
      const list = document.getElementById('steps'); list.replaceChildren();
      const current = keys.indexOf(operation.step);
      labels.forEach((label, index) => {
        const item = document.createElement('li');
        const state = operation.phase === 'completed' || (current >= 0 && index < current) ? 'complete' : index === current ? 'current' : 'pending';
        const stopped = operation.phase === 'failed' || operation.taskState === 'stopped';
        item.dataset.state = state === 'current' && data.maintenance.statusUnavailable ? 'stale' : state === 'current' && stopped ? 'stopped' : state;
        const name = document.createElement('span'), detail = document.createElement('small');
        name.textContent = label;
        detail.textContent = state === 'complete' ? 'Complete' : state === 'current' ? (data.maintenance.statusUnavailable ? 'Last confirmed' : stopped ? 'Stopped' : 'In progress') : 'Pending';
        item.append(name, detail);
        list.append(item);
      });
      if (operation.recovering || operation.step === 'recover') list.replaceChildren();
    } catch {
      connectionLostAt ||= Date.now();
      const elapsed = Math.floor((Date.now() - connectionLostAt) / 1000);
      document.getElementById('message').textContent = elapsed >= 120 ? 'Status has been unavailable for ' + Math.floor(elapsed / 60) + ' minutes. No update outcome has been confirmed. Check the independent updater on the server if this persists.' : elapsed >= 30 ? 'Waiting for a connection. Update progress cannot currently be confirmed. Reconnecting automatically…' : 'The console connection is changing. Reconnecting automatically…';
      for (const item of document.getElementById('steps').children) {
        const detail = item.querySelector('small');
        if (item.dataset.state === 'current' && detail?.textContent === 'In progress') {
          detail.textContent = 'Last confirmed';
          item.dataset.state = 'stale';
        }
      }
    } finally { clearTimeout(timeout); setTimeout(refresh, 2000); }
  }
  refresh();
})();`;

/**
 * @param {{request: any, requestFile?: string, host?: string, port?: number,
 * tls?: import('node:https').ServerOptions | null, probe?: Function, now?: Function,
 * probeInterval?: number}} options
 */
export function createPlatformUpdateMonitor(options) {
  const { request } = options;
  assertRequest(request, options.requestFile);
  const config = existsSync(join(request.root, 'data/private/server.json'))
      ? readJson(join(request.root, 'data/private/server.json'))
      : {},
    host = options.host ?? config.host ?? '127.0.0.1',
    port = options.port ?? config.port ?? 5173,
    tls =
      options.tls !== undefined
        ? options.tls
        : config.pfx
          ? { pfx: readFileSync(config.pfx), passphrase: config.passphrase }
          : null,
    now = options.now || Date.now,
    controlToken = randomBytes(32).toString('hex'),
    monitorId = randomBytes(16).toString('hex'),
    startedAt = new Date(now()).toISOString(),
    receiptPath = join(request.directory, receiptName);
  if (!loopback(host) && !tls) throw Error('Network maintenance monitoring requires TLS.');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid maintenance port.');
  let lastState = readState(request),
    lastStatusAt = new Date(now()).toISOString(),
    probeAt = -Infinity,
    probeUpdatedAt,
    taskState,
    probePending;

  async function status() {
    let unavailable = false;
    try {
      lastState = readState(request);
      lastStatusAt = new Date(now()).toISOString();
    } catch {
      unavailable = true;
    }
    const state = lastState;
    if (
      ['installing', 'failed'].includes(state.phase) &&
      now() - probeAt >= (options.probeInterval ?? 10000) &&
      !probePending
    ) {
      probeAt = now();
      const updatedAt = state.updatedAt;
      probePending = Promise.resolve()
        .then(() => (options.probe || probeTask)(request))
        .then((result) => {
          taskState = ['running', 'stopped'].includes(result) ? result : 'unknown';
          probeUpdatedAt = updatedAt;
        })
        .catch(() => {
          taskState = 'unknown';
          probeUpdatedAt = updatedAt;
        })
        .finally(() => {
          probePending = null;
        });
    }
    const outcomeVersion = ['completed', 'failed'].includes(state.phase)
      ? version.test(state.recovery?.version || '')
        ? state.recovery.version
        : state.phase === 'completed'
          ? request.release.version
          : undefined
      : undefined;
    return {
      version: request.version,
      supported: false,
      checking: false,
      blockers: [],
      jobs: [],
      maintenance: {
        active: true,
        observedAt: new Date(now()).toISOString(),
        lastStatusAt,
        ...(unavailable ? { statusUnavailable: true } : {}),
        ...(outcomeVersion ? { outcomeVersion } : {}),
      },
      operation: {
        operationId: request.operationId,
        phase: state.phase,
        ...(state.step ? { step: state.step } : {}),
        version: request.release.version,
        message: publicMessage(state),
        ...(state.updatedAt ? { updatedAt: state.updatedAt } : {}),
        recovering:
          state.phase === 'installing' && (!!state.recoveryRequestedAt || state.step === 'recover'),
        ...(probeUpdatedAt === state.updatedAt && taskState ? { taskState } : {}),
        recoveryAvailable: false,
      },
    };
  }

  const headers = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
  const handler = async (req, res, allowControl = false) => {
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    const send = (code, value, type = 'application/json; charset=utf-8') => {
      res.writeHead(code, { 'Content-Type': type });
      res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
    };
    const path = String(req.url || '').split('?')[0];
    if (path.startsWith('/_platform-update-monitor/')) {
      if (
        !allowControl ||
        !loopback(req.socket.remoteAddress) ||
        req.method !== 'POST' ||
        req.headers['x-platform-update-control'] !== controlToken ||
        ![
          '/_platform-update-monitor/' + request.operationId + '/check',
          '/_platform-update-monitor/' + request.operationId + '/stop',
        ].includes(path)
      )
        return send(403, { error: 'Maintenance control denied.' });
      if (path.endsWith('/stop'))
        res.once('finish', () => {
          void close();
        });
      send(200, { operationId: request.operationId, monitorId, pid: process.pid });
      return;
    }
    if (allowControl) return send(404, { error: 'Maintenance control denied.' });
    if (req.method !== 'GET') return send(405, { error: 'Maintenance status is read-only.' });
    if (path === '/api/platform-updates') {
      const cookies = String(req.headers.cookie || '')
          .split(';')
          .map((value) => value.trim()),
        token = cookies
          .find((value) => value.startsWith(cookieName + '='))
          ?.slice(cookieName.length + 1),
        session = cookies
          .find((value) => value.startsWith('factory_session='))
          ?.slice('factory_session='.length);
      if (
        !validatePlatformUpdateMonitorGrant(
          request.directory,
          request.operationId,
          token,
          now(),
          session,
        )
      )
        return send(401, {
          error: 'Administrator authorization required.',
          code: 'MAINTENANCE_AUTH_REQUIRED',
        });
      try {
        return send(200, await status());
      } catch {
        return send(503, { error: 'Maintenance status is unavailable.' });
      }
    }
    if (path === '/' || path === '/index.html') return send(200, page, 'text/html; charset=utf-8');
    if (path === '/platform-update-monitor.js')
      return send(200, browserScript, 'text/javascript; charset=utf-8');
    if (path === '/platform-update-monitor.css')
      return send(200, stylesheet, 'text/css; charset=utf-8');
    return send(404, { error: 'The console is offline for maintenance.' });
  };
  const publicHandler = (req, res) => handler(req, res),
    privateHandler = (req, res) => handler(req, res, true),
    server = tls ? https.createServer(tls, publicHandler) : http.createServer(publicHandler),
    controlServer = tls
      ? https.createServer(tls, privateHandler)
      : http.createServer(privateHandler);
  for (const listener of [server, controlServer]) {
    listener.requestTimeout = 5000;
    listener.headersTimeout = 5000;
    listener.keepAliveTimeout = 1000;
  }
  let closing;
  async function close() {
    if (closing) return closing;
    closing = Promise.all(
      [server, controlServer].map(
        (listener) =>
          new Promise((fulfill, reject) => {
            listener.close((error) => {
              error &&
              /** @type {NodeJS.ErrnoException} */ (error).code !== 'ERR_SERVER_NOT_RUNNING'
                ? reject(error)
                : fulfill();
            });
            listener.closeIdleConnections();
          }),
      ),
    ).then(() =>
      retryMonitorWrite(() => {
        try {
          if (readJson(receiptPath).monitorId === monitorId) unlinkSync(receiptPath);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }),
    );
    return closing;
  }
  async function start() {
    if (
      existsSync(receiptPath) &&
      (
        await controlPlatformUpdateMonitor(
          options.requestFile || join(request.directory, 'request.json'),
          'check',
        )
      ).running
    )
      throw Error('This operation already has a maintenance listener.');
    try {
      for (const [listener, listenerPort, listenerHost] of [
        [server, port, host],
        [controlServer, 0, '127.0.0.1'],
      ])
        await new Promise((fulfill, reject) => {
          listener.once('error', reject);
          listener.listen(listenerPort, listenerHost, () => {
            listener.off('error', reject);
            fulfill();
          });
        });
      const address = /** @type {import('node:net').AddressInfo} */ (server.address()),
        controlAddress = /** @type {import('node:net').AddressInfo} */ (controlServer.address());
      await retryMonitorWrite(() =>
        writeJson(receiptPath, {
          schema: 1,
          operationId: request.operationId,
          monitorId,
          pid: process.pid,
          requestFile: options.requestFile || join(request.directory, 'request.json'),
          host,
          port: address.port,
          controlHost: '127.0.0.1',
          controlPort: controlAddress.port,
          protocol: tls ? 'https:' : 'http:',
          controlToken,
          startedAt,
        }),
      );
      return { host, port: address.port, protocol: tls ? 'https:' : 'http:' };
    } catch (error) {
      await close();
      throw error;
    }
  }
  return { start, close, status, server };
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

/**
 * Tell whether a stopping listener has removed its receipt. The listener deletes the file while it
 * is being polled: a missing file is the confirmation, and Windows can briefly refuse to open a
 * file that is being deleted, which only means "look again".
 */
export function monitorReceiptRemoved(read, monitorId) {
  try {
    return read().monitorId !== monitorId;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    if (['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) return false;
    throw error;
  }
}

/** Verify receipt ownership through a private loopback challenge before stopping anything. */
export async function controlPlatformUpdateMonitor(requestFile, mode) {
  if (!['check', 'stop'].includes(mode)) throw Error('Invalid maintenance control mode.');
  const request = readPlatformUpdateMonitorRequest(requestFile),
    receiptPath = join(request.directory, receiptName);
  let receipt;
  try {
    receipt = await retryMonitorWrite(() => readJson(receiptPath, 65536));
  } catch (error) {
    if (error.code === 'ENOENT') return { running: false };
    throw error;
  }
  if (
    receipt.operationId !== request.operationId ||
    !samePath(receipt.requestFile, requestFile) ||
    !opaque.test(receipt.controlToken || '') ||
    !/^[a-f0-9]{32}$/.test(receipt.monitorId || '') ||
    !Number.isInteger(receipt.pid) ||
    receipt.pid <= 0 ||
    !Number.isInteger(receipt.port) ||
    receipt.port <= 0 ||
    receipt.port > 65535 ||
    receipt.controlHost !== '127.0.0.1' ||
    !Number.isInteger(receipt.controlPort) ||
    receipt.controlPort <= 0 ||
    receipt.controlPort > 65535 ||
    !['https:', 'http:'].includes(receipt.protocol) ||
    (receipt.protocol === 'http:' && !loopback(receipt.host))
  )
    throw Error('Maintenance listener ownership could not be verified.');
  if (!processExists(receipt.pid)) return { running: false };
  let tls = {};
  if (receipt.protocol === 'https:') {
    const cert = new X509Certificate(
        readFileSync(join(request.root, 'data/private/https-public.cer')),
      ),
      servername =
        cert.subjectAltName?.match(/(?:^|, )DNS:([^,]+)/)?.[1] ||
        cert.subject.match(/(?:^|\n)CN=([^\n]+)/)?.[1];
    if (!servername) throw Error('Maintenance TLS identity is unavailable.');
    tls = {
      ca: cert.toString(),
      servername,
      rejectUnauthorized: true,
      allowPartialTrustChain: true,
    };
  }
  const outcome = await new Promise((fulfill, reject) => {
    const call = (receipt.protocol === 'https:' ? https : http).request(
      {
        hostname: receipt.controlHost,
        port: receipt.controlPort,
        method: 'POST',
        path: '/_platform-update-monitor/' + request.operationId + '/' + mode,
        headers: { 'x-platform-update-control': receipt.controlToken, Connection: 'close' },
        ...tls,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
          if (text.length > 8192) call.destroy(Error('Invalid maintenance control response.'));
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            const result = JSON.parse(text);
            if (
              res.statusCode !== 200 ||
              result.operationId !== request.operationId ||
              result.monitorId !== receipt.monitorId ||
              result.pid !== receipt.pid
            )
              throw Error('Maintenance listener ownership could not be verified.');
            fulfill({ running: mode !== 'stop' });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    call.on('error', reject);
    call.setTimeout(3000, () =>
      call.destroy(Error('Maintenance listener ownership could not be verified.')),
    );
    call.end();
  });
  if (mode === 'stop') {
    const deadline = Date.now() + 3000;
    while (!monitorReceiptRemoved(() => readJson(receiptPath), receipt.monitorId)) {
      if (Date.now() >= deadline) throw Error('Maintenance listener did not confirm shutdown.');
      await new Promise((fulfill) => setTimeout(fulfill, 20));
    }
  }
  return outcome;
}

async function main() {
  const [mode, requestFile] = process.argv.slice(2);
  if (!requestFile || !['serve', 'check', 'stop'].includes(mode))
    throw Error('Supply maintenance mode and protected request path.');
  if (mode !== 'serve')
    return console.log(JSON.stringify(await controlPlatformUpdateMonitor(requestFile, mode)));
  const monitor = createPlatformUpdateMonitor({
    request: readPlatformUpdateMonitorRequest(requestFile),
    requestFile,
  });
  await monitor.start();
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, () => {
      void monitor.close();
    });
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(() => {
    console.error('Platform maintenance listener could not verify its configuration or ownership.');
    process.exitCode = 1;
  });
