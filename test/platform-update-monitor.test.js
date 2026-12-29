import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import https from 'node:https';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import vm from 'node:vm';
import {
  issuePlatformUpdateMonitorGrant,
  validatePlatformUpdateMonitorGrant,
  createPlatformUpdateMonitor,
  readPlatformUpdateMonitorRequest,
  controlPlatformUpdateMonitor,
  monitorReceiptRemoved,
  retryMonitorWrite,
} from '../tools/platform-update-monitor.mjs';
import { certificate, privateKey } from './test-certificate.js';
import { tempDir } from './temp.js';

const session = 'S'.repeat(43),
  sessionId = createHash('sha256').update(session).digest('hex');

test(
  'Windows sharing violations retry on the timer without blocking the caller',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let attempts = 0;
    const write = retryMonitorWrite(() => {
      if (++attempts === 1)
        throw Object.assign(Error('Fixture sharing violation'), { code: 'EBUSY' });
      return 'written';
    });
    assert.equal(attempts, 1);
    t.mock.timers.tick(100);
    assert.equal(await write, 'written');
    assert.equal(attempts, 2);
  },
);

function fixture() {
  const root = tempDir('flytimp-monitor-'),
    operationId = randomUUID(),
    directory = join(root, 'data/private/platform-updates', operationId),
    request = { root, directory, operationId, version: '0.41.2', release: { version: '0.41.3' } },
    requestFile = join(directory, 'request.json');
  mkdirSync(directory, { recursive: true });
  writeFileSync(requestFile, JSON.stringify(request));
  const setState = (fields = {}) =>
    writeFileSync(
      join(directory, 'state.json'),
      JSON.stringify({
        operationId,
        phase: 'installing',
        step: 'backup',
        updatedAt: new Date().toISOString(),
        ...fields,
      }),
    );
  setState();
  return { root, directory, operationId, request, requestFile, setState };
}
const cookie = (token) => ({
  Cookie: 'factory_update_status=' + token + '; factory_session=' + session,
});
const settle = () => new Promise((fulfill) => setImmediate(fulfill));

test('maintenance listener requires the originating session and rejects legacy unbound grants', async () => {
  const f = fixture(),
    grant = issuePlatformUpdateMonitorGrant(
      f.directory,
      f.operationId,
      Date.now() + 60000,
      undefined,
      sessionId,
    ),
    monitor = createPlatformUpdateMonitor({
      request: f.request,
      port: 0,
      probe: async () => 'running',
    });
  const { port } = await monitor.start(),
    origin = 'http://127.0.0.1:' + port,
    read = (sessionCookie = '') =>
      fetch(origin + '/api/platform-updates', {
        headers: { Cookie: 'factory_update_status=' + grant.token + sessionCookie },
      });
  try {
    assert.equal((await read('; factory_session=' + session)).status, 200);
    assert.equal((await read()).status, 401);
    assert.equal((await read('; factory_session=' + 'X'.repeat(43))).status, 401);
    const file = join(f.directory, 'monitor-access.json'),
      access = JSON.parse(readFileSync(file, 'utf8'));
    delete access.grants[0].sessionId;
    writeFileSync(file, JSON.stringify(access));
    assert.equal((await read('; factory_session=' + session)).status, 401);
  } finally {
    await monitor.close();
  }
});

test('maintenance grants store hashes, preserve concurrent admins, expire and never extend authorization', () => {
  const f = fixture(),
    expiresAt = Date.now() + 60000,
    secondSession = 'X'.repeat(43),
    first = issuePlatformUpdateMonitorGrant(
      f.directory,
      f.operationId,
      expiresAt,
      undefined,
      sessionId,
    ),
    second = issuePlatformUpdateMonitorGrant(
      f.directory,
      f.operationId,
      expiresAt,
      undefined,
      createHash('sha256').update(secondSession).digest('hex'),
    ),
    raw = readFileSync(join(f.directory, 'monitor-access.json'), 'utf8');
  assert.match(first.token, /^[a-f0-9]{64}$/);
  assert.notEqual(first.token, second.token);
  assert.ok(!raw.includes(first.token) && !raw.includes(second.token));
  assert.ok(raw.includes(createHash('sha256').update(first.token).digest('hex')));
  assert.ok(
    validatePlatformUpdateMonitorGrant(f.directory, f.operationId, first.token, undefined, session),
  );
  assert.ok(
    validatePlatformUpdateMonitorGrant(
      f.directory,
      f.operationId,
      second.token,
      undefined,
      secondSession,
    ),
  );
  assert.equal(
    validatePlatformUpdateMonitorGrant(f.directory, randomUUID(), first.token, undefined, session),
    false,
  );
  assert.equal(
    validatePlatformUpdateMonitorGrant(f.directory, f.operationId, first.token, expiresAt, session),
    false,
  );
  const reused = issuePlatformUpdateMonitorGrant(
    f.directory,
    f.operationId,
    expiresAt + 60000,
    first.token,
    sessionId,
  );
  assert.deepEqual(reused, first);
  assert.equal(readFileSync(join(f.directory, 'monitor-access.json'), 'utf8'), raw);
  const shortened = issuePlatformUpdateMonitorGrant(
    f.directory,
    f.operationId,
    expiresAt - 30000,
    first.token,
    sessionId,
  );
  assert.equal(shortened.token, first.token);
  assert.equal(shortened.expiresAt, expiresAt - 30000);
  assert.equal(
    validatePlatformUpdateMonitorGrant(
      f.directory,
      f.operationId,
      first.token,
      expiresAt - 30000,
      session,
    ),
    false,
  );
  assert.equal(
    issuePlatformUpdateMonitorGrant(
      f.directory,
      f.operationId,
      Date.now() - 1,
      undefined,
      sessionId,
    ),
    null,
  );
});

test('grants are bounded and malformed protected authorization fails closed', () => {
  const f = fixture();
  for (let index = 0; index < 20; index++)
    issuePlatformUpdateMonitorGrant(
      f.directory,
      f.operationId,
      Date.now() + 60000,
      undefined,
      sessionId,
    );
  assert.equal(
    JSON.parse(readFileSync(join(f.directory, 'monitor-access.json'))).grants.length,
    16,
  );
  writeFileSync(join(f.directory, 'monitor-access.json'), '{broken');
  assert.equal(
    validatePlatformUpdateMonitorGrant(
      f.directory,
      f.operationId,
      'a'.repeat(64),
      undefined,
      session,
    ),
    false,
  );
  assert.throws(() =>
    issuePlatformUpdateMonitorGrant(
      f.directory,
      f.operationId,
      Date.now() + 60000,
      undefined,
      sessionId,
    ),
  );
});

test('listener serves live actual progress without application or SQLite and exposes no private state', async () => {
  const f = fixture(),
    grant = issuePlatformUpdateMonitorGrant(
      f.directory,
      f.operationId,
      Date.now() + 60000,
      undefined,
      sessionId,
    );
  const monitor = createPlatformUpdateMonitor({
    request: f.request,
    port: 0,
    probe: async () => 'running',
  });
  const { port } = await monitor.start(),
    origin = 'http://127.0.0.1:' + port;
  try {
    assert.equal(existsSync(join(f.root, 'factory.sqlite')), false);
    assert.equal(existsSync(join(f.root, 'server')), false);
    assert.equal((await fetch(origin + '/api/platform-updates')).status, 401);
    assert.equal(
      (await fetch(origin + '/api/platform-updates', { headers: cookie('a'.repeat(64)) })).status,
      401,
    );
    assert.equal(
      (
        await fetch(origin + '/api/platform-updates', {
          method: 'POST',
          headers: cookie(grant.token),
        })
      ).status,
      405,
    );
    assert.equal((await fetch(origin + '/api/health')).status, 404);
    const read = async () =>
      (await fetch(origin + '/api/platform-updates', { headers: cookie(grant.token) })).json();
    let data = await read();
    assert.equal(data.operation.step, 'backup');
    assert.equal(data.maintenance.active, true);
    assert.equal(data.supported, false);
    assert.deepEqual(data.jobs, []);
    assert.deepEqual(data.blockers, []);
    f.setState({
      step: 'health',
      message: 'secret github_pat_private',
      backup: f.root,
      token: 'private-password',
      release: { version: '77.0.0' },
      debug: { path: f.root },
    });
    data = await read();
    assert.equal(data.operation.step, 'health');
    assert.equal(data.operation.version, '0.41.3');
    const raw = JSON.stringify(data);
    for (const secret of ['github_pat_private', 'private-password', f.root, '77.0.0', grant.token])
      assert.ok(!raw.includes(secret), secret);
    assert.equal(data.operation.recoveryAvailable, false);
    const response = await fetch(origin + '/');
    assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(await response.text(), /independent updater/);
  } finally {
    await monitor.close();
  }
  assert.equal(existsSync(join(f.directory, 'monitor.json')), false);
});

test('failed or mismatched state reads retain the last verified phase and mark status unavailable', async () => {
  const f = fixture(),
    monitor = createPlatformUpdateMonitor({
      request: f.request,
      port: 0,
      probe: async () => 'running',
    });
  const initial = await monitor.status();
  writeFileSync(join(f.directory, 'state.json'), '{partial');
  let data = await monitor.status();
  assert.equal(data.operation.step, initial.operation.step);
  assert.equal(data.maintenance.statusUnavailable, true);
  f.setState({ operationId: randomUUID(), step: 'restart' });
  data = await monitor.status();
  assert.equal(data.operation.step, 'backup');
  assert.equal(data.maintenance.statusUnavailable, true);
  f.setState({ step: 'install' });
  data = await monitor.status();
  assert.equal(data.operation.step, 'install');
  assert.equal(data.maintenance.statusUnavailable, undefined);
});

test('task running/stopped requires a confirmed probe and progress invalidates old evidence', async () => {
  const f = fixture();
  let probe = 'running',
    now = Date.now(),
    calls = 0;
  const monitor = createPlatformUpdateMonitor({
    request: f.request,
    port: 0,
    now: () => now,
    probe: async () => {
      calls++;
      return probe;
    },
  });
  let data = await monitor.status();
  assert.equal(data.operation.taskState, undefined);
  await settle();
  data = await monitor.status();
  assert.equal(data.operation.taskState, 'running');
  now += 60 * 60 * 1000;
  probe = 'stopped';
  await monitor.status();
  await settle();
  data = await monitor.status();
  assert.equal(data.operation.taskState, 'stopped');
  assert.equal(data.operation.phase, 'installing');
  f.setState({ step: 'install', updatedAt: new Date(now + 1).toISOString() });
  data = await monitor.status();
  assert.equal(data.operation.taskState, undefined);
  assert.equal(calls, 2);
});

test('verified deployment and rollback report an outcome without claiming the service is running', async () => {
  const f = fixture(),
    monitor = createPlatformUpdateMonitor({
      request: f.request,
      port: 0,
      probe: async () => 'stopped',
    });
  f.setState({ phase: 'completed', step: 'restart' });
  let data = await monitor.status();
  assert.equal(data.maintenance.outcomeVersion, '0.41.3');
  assert.match(data.operation.message, /Waiting for the console/);
  assert.doesNotMatch(data.operation.message, /is running/);
  f.setState({
    phase: 'failed',
    step: 'recover',
    recovery: { version: '0.41.2', rolledBack: true, backup: 'private' },
  });
  data = await monitor.status();
  assert.equal(data.operation.phase, 'failed');
  assert.equal(data.maintenance.outcomeVersion, '0.41.2');
  assert.equal(data.operation.recoveryAvailable, false);
  assert.match(data.operation.message, /Recovery verified/);
});

test('private loopback control verifies ownership and hands the port back without public stop access', async () => {
  const f = fixture(),
    monitor = createPlatformUpdateMonitor({
      request: f.request,
      requestFile: f.requestFile,
      port: 0,
      probe: async () => 'running',
    });
  const { port } = await monitor.start(),
    origin = 'http://127.0.0.1:' + port;
  try {
    assert.deepEqual(await controlPlatformUpdateMonitor(f.requestFile, 'check'), { running: true });
    assert.equal(
      (
        await fetch(origin + '/_platform-update-monitor/' + f.operationId + '/stop', {
          method: 'POST',
        })
      ).status,
      403,
    );
    const receipt = JSON.parse(readFileSync(join(f.directory, 'monitor.json')));
    assert.equal(
      (
        await fetch(origin + '/_platform-update-monitor/' + f.operationId + '/stop', {
          method: 'POST',
          headers: { 'x-platform-update-control': receipt.controlToken },
        })
      ).status,
      403,
    );
    assert.deepEqual(await controlPlatformUpdateMonitor(f.requestFile, 'check'), { running: true });
    assert.deepEqual(await controlPlatformUpdateMonitor(f.requestFile, 'stop'), { running: false });
    await monitor.close();
    assert.deepEqual(await controlPlatformUpdateMonitor(f.requestFile, 'check'), {
      running: false,
    });
    assert.deepEqual(await controlPlatformUpdateMonitor(f.requestFile, 'stop'), { running: false });
    const replacement = createPlatformUpdateMonitor({
      request: f.request,
      port,
      probe: async () => 'running',
    });
    await replacement.start();
    await replacement.close();
  } finally {
    await monitor.close();
  }
});

test('private control remains loopback reachable when public localhost resolves to IPv6', async () => {
  const f = fixture(),
    monitor = createPlatformUpdateMonitor({
      request: f.request,
      requestFile: f.requestFile,
      host: 'localhost',
      port: 0,
      probe: async () => 'running',
    });
  await monitor.start();
  try {
    const receipt = JSON.parse(readFileSync(join(f.directory, 'monitor.json')));
    assert.equal(receipt.controlHost, '127.0.0.1');
    assert.notEqual(receipt.controlPort, receipt.port);
    assert.deepEqual(await controlPlatformUpdateMonitor(f.requestFile, 'check'), { running: true });
    assert.deepEqual(await controlPlatformUpdateMonitor(f.requestFile, 'stop'), { running: false });
  } finally {
    await monitor.close();
  }
});

test('a receipt deleted while the stop command reads it confirms the shutdown', () => {
  const failing = (code) => () => {
    throw Object.assign(Error(code), { code });
  };
  assert.equal(monitorReceiptRemoved(failing('ENOENT'), 'a'), true);
  for (const code of ['EPERM', 'EBUSY', 'EACCES'])
    assert.equal(monitorReceiptRemoved(failing(code), 'a'), false);
  assert.equal(
    monitorReceiptRemoved(() => ({ monitorId: 'a' }), 'a'),
    false,
  );
  assert.equal(
    monitorReceiptRemoved(() => ({ monitorId: 'b' }), 'a'),
    true,
  );
  assert.throws(() => monitorReceiptRemoved(failing('EIO'), 'a'), { code: 'EIO' });
});

test('preserved standalone CLI starts and stops without installed application dependencies', async () => {
  const f = fixture(),
    runner = join(f.directory, 'runner/tools'),
    module = join(runner, 'platform-update-monitor.mjs');
  mkdirSync(runner, { recursive: true });
  copyFileSync(new URL('../tools/platform-update-monitor.mjs', import.meta.url), module);
  writeFileSync(
    join(f.root, 'data/private/server.json'),
    JSON.stringify({ host: '127.0.0.1', port: 0 }),
  );
  const child = spawn(process.execPath, [module, 'serve', f.requestFile], {
      windowsHide: true,
      stdio: 'pipe',
    }),
    exit = once(child, 'exit');
  let errors = '';
  child.stderr.on('data', (part) => {
    errors += part;
  });
  try {
    const deadline = Date.now() + 30000;
    while (!existsSync(join(f.directory, 'monitor.json'))) {
      if (Date.now() >= deadline || child.exitCode !== null)
        assert.fail(errors || 'CLI did not become ready');
      await new Promise((fulfill) => setTimeout(fulfill, 20));
    }
    const call = promisify(execFile);
    const check = await call(process.execPath, [module, 'check', f.requestFile], {
      windowsHide: true,
      timeout: 60000,
    });
    assert.deepEqual(JSON.parse(check.stdout), { running: true });
    const stop = await call(process.execPath, [module, 'stop', f.requestFile], {
      windowsHide: true,
      timeout: 60000,
    });
    assert.deepEqual(JSON.parse(stop.stdout), { running: false });
    assert.equal((await exit)[0], 0, errors);
    assert.equal(existsSync(join(f.directory, 'monitor.json')), false);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await exit;
    }
  }
});

test('standalone maintenance page returns only after matching operation and verified running version', async () => {
  const f = fixture(),
    monitor = createPlatformUpdateMonitor({
      request: f.request,
      port: 0,
      probe: async () => 'running',
    });
  const { port } = await monitor.start();
  const script = await (
    await fetch('http://127.0.0.1:' + port + '/platform-update-monitor.js')
  ).text();
  await monitor.close();
  const run = async (responses) => {
    const elements = new Map(),
      timers = [],
      deadlines = new Map(),
      redirects = [];
    let nextTimer = 0;
    const element = (tag) => ({
      tag,
      textContent: '',
      hidden: true,
      dataset: {},
      children: [],
      replaceChildren(...items) {
        this.children = items;
      },
      append(...items) {
        this.children.push(...items);
      },
      querySelector(selector) {
        return this.children.find((child) => child.tag === selector);
      },
    });
    vm.runInNewContext(script, {
      document: {
        getElementById(id) {
          if (!elements.has(id)) elements.set(id, element());
          return elements.get(id);
        },
        createElement: element,
      },
      fetch: async (_url, options) => {
        const response = responses.shift();
        if (response === 'hang')
          return new Promise((_fulfill, reject) =>
            options.signal.addEventListener('abort', () => reject(Error('Request timed out'))),
          );
        if (response instanceof Error) throw response;
        return {
          ok: !response?.httpStatus,
          status: response?.httpStatus || 200,
          json: async () => response,
        };
      },
      setTimeout: (callback, delay) => {
        const id = ++nextTimer;
        if (delay === 2000) timers.push(callback);
        else deadlines.set(id, callback);
        return id;
      },
      clearTimeout: (id) => deadlines.delete(id),
      AbortController,
      location: { replace: (url) => redirects.push(url) },
      Date,
    });
    await settle();
    while (responses.length) {
      timers.shift()();
      await settle();
    }
    return { redirects, elements, timers, deadlines };
  };
  const initial = {
    version: '0.41.2',
    maintenance: { active: true },
    operation: {
      operationId: f.operationId,
      version: '0.41.3',
      phase: 'installing',
      step: 'backup',
      updatedAt: new Date().toISOString(),
      message: 'Backing up',
    },
  };
  let result = await run([
    initial,
    {
      version: '0.41.2',
      operation: { operationId: f.operationId, phase: 'failed', outcomeVersion: '0.41.2' },
    },
  ]);
  assert.deepEqual(result.redirects, ['/#platform-updates']);
  assert.equal(result.elements.get('version-heading').textContent, 'FLYTIMP 0.41.2 → 0.41.3');
  assert.match(
    result.elements.get('recovery-command').textContent,
    /\.\\runner\\powershell\\Recover-PlatformUpdate\.ps1/,
  );
  assert.ok(result.elements.get('recovery-command').textContent.endsWith(f.operationId));
  result = await run([
    initial,
    {
      version: '0.41.3',
      operation: {
        operationId: randomUUID(),
        phase: 'completed',
        outcomeVersion: '0.41.3',
        version: '0.41.3',
      },
    },
  ]);
  assert.deepEqual(result.redirects, []);
  result = await run([
    initial,
    { version: '0.41.2', operation: { operationId: f.operationId, phase: 'failed' } },
  ]);
  assert.deepEqual(result.redirects, []);
  result = await run([
    {
      version: '0.41.3',
      operation: { operationId: f.operationId, phase: 'completed', version: '0.41.3' },
    },
  ]);
  assert.deepEqual(result.redirects, ['/#platform-updates']);
  result = await run([initial, { httpStatus: 401 }]);
  assert.equal(result.elements.get('heading').textContent, 'Administrator authorization required');
  assert.equal(result.elements.get('steps').children.length, 0);
  assert.equal(result.elements.get('activity').textContent, '');
  assert.equal(result.elements.get('guidance').hidden, true);
  assert.equal(result.elements.get('version-heading').textContent, 'FLYTIMP update status');
  result = await run([initial, 'hang']);
  assert.equal(result.deadlines.size, 1);
  result.deadlines.values().next().value();
  await settle();
  assert.match(result.elements.get('message').textContent, /Reconnecting automatically/);
  assert.equal(result.elements.get('steps').children[2].dataset.state, 'stale');
  assert.equal(result.elements.get('steps').children[2].children[1].textContent, 'Last confirmed');
  assert.equal(result.deadlines.size, 0);
  assert.equal(result.timers.length, 1);
});

test('a second maintenance instance never overwrites a live owned receipt', async () => {
  const f = fixture(),
    first = createPlatformUpdateMonitor({
      request: f.request,
      port: 0,
      probe: async () => 'running',
    });
  await first.start();
  try {
    const original = readFileSync(join(f.directory, 'monitor.json'), 'utf8'),
      second = createPlatformUpdateMonitor({
        request: f.request,
        port: 0,
        probe: async () => 'running',
      });
    await assert.rejects(second.start(), /already has/);
    assert.equal(readFileSync(join(f.directory, 'monitor.json'), 'utf8'), original);
    assert.deepEqual(await controlPlatformUpdateMonitor(f.requestFile, 'check'), { running: true });
  } finally {
    await first.close();
  }
});

test('a live endpoint with wrong control evidence is never treated as safely stopped', async () => {
  const f = fixture(),
    monitor = createPlatformUpdateMonitor({
      request: f.request,
      requestFile: f.requestFile,
      port: 0,
      probe: async () => 'running',
    });
  await monitor.start();
  try {
    const receiptPath = join(f.directory, 'monitor.json'),
      receipt = JSON.parse(readFileSync(receiptPath));
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, controlToken: 'a'.repeat(64) }));
    await assert.rejects(controlPlatformUpdateMonitor(f.requestFile, 'stop'));
    writeFileSync(receiptPath, JSON.stringify(receipt));
    assert.deepEqual(await controlPlatformUpdateMonitor(f.requestFile, 'check'), { running: true });
  } finally {
    await monitor.close();
  }
});

test('TLS monitoring uses the existing certificate and validates the private control channel', async () => {
  const f = fixture(),
    grant = issuePlatformUpdateMonitorGrant(
      f.directory,
      f.operationId,
      Date.now() + 60000,
      undefined,
      sessionId,
    );
  writeFileSync(join(f.root, 'data/private/https-public.cer'), certificate);
  const monitor = createPlatformUpdateMonitor({
    request: f.request,
    requestFile: f.requestFile,
    port: 0,
    tls: { key: privateKey, cert: certificate },
    probe: async () => 'running',
  });
  const { port } = await monitor.start();
  try {
    const data = await new Promise((fulfill, reject) => {
      const request = https.get(
        {
          hostname: '127.0.0.1',
          port,
          servername: 'localhost',
          ca: certificate,
          rejectUnauthorized: true,
          path: '/api/platform-updates',
          headers: cookie(grant.token),
        },
        (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (part) => {
            body += part;
          });
          response.on('end', () => fulfill(JSON.parse(body)));
          response.on('error', reject);
        },
      );
      request.on('error', reject);
    });
    assert.equal(data.operation.step, 'backup');
    assert.deepEqual(await controlPlatformUpdateMonitor(f.requestFile, 'check'), { running: true });
  } finally {
    await monitor.close();
  }
});

test('invalid paths, non-loopback plaintext and invalid initial evidence fail before binding', () => {
  const f = fixture();
  assert.deepEqual(readPlatformUpdateMonitorRequest(f.requestFile), f.request);
  assert.throws(() =>
    createPlatformUpdateMonitor({ request: f.request, host: '0.0.0.0', port: 0 }),
  );
  assert.throws(() =>
    createPlatformUpdateMonitor({ request: { ...f.request, directory: f.root }, port: 0 }),
  );
  assert.throws(() =>
    createPlatformUpdateMonitor({ request: { ...f.request, operationId: '../outside' }, port: 0 }),
  );
  assert.throws(() =>
    createPlatformUpdateMonitor({
      request: f.request,
      requestFile: join(f.root, 'request.json'),
      port: 0,
    }),
  );
  f.setState({ operationId: randomUUID() });
  assert.throws(() => createPlatformUpdateMonitor({ request: f.request, port: 0 }));
});

test('maintenance cookie expires while the listener continues and failure does not end status availability', async () => {
  const f = fixture(),
    expiry = Date.now() + 60000,
    grant = issuePlatformUpdateMonitorGrant(
      f.directory,
      f.operationId,
      expiry,
      undefined,
      sessionId,
    );
  let now = Date.now();
  const monitor = createPlatformUpdateMonitor({
    request: f.request,
    requestFile: f.requestFile,
    port: 0,
    now: () => now,
    probe: async () => 'stopped',
  });
  const { port } = await monitor.start(),
    origin = 'http://127.0.0.1:' + port;
  try {
    f.setState({ phase: 'failed', step: 'recover' });
    let response = await fetch(origin + '/api/platform-updates', { headers: cookie(grant.token) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).operation.phase, 'failed');
    assert.deepEqual(await controlPlatformUpdateMonitor(f.requestFile, 'check'), { running: true });
    now = expiry;
    response = await fetch(origin + '/api/platform-updates', { headers: cookie(grant.token) });
    assert.equal(response.status, 401);
    assert.deepEqual(await controlPlatformUpdateMonitor(f.requestFile, 'check'), { running: true });
  } finally {
    await monitor.close();
  }
});
