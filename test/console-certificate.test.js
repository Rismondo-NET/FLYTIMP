import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConsoleCertificate } from '../server/console-certificate.js';
import { updateBlockers } from '../server/platform-updates.js';
import { Store } from '../server/store.js';
import { profileFixture } from './profile-fixture.js';
import { pfxFixtures, pfxPassword } from './pfx-fixtures.js';
import { tempDir } from './temp.js';

const windows = { skip: process.platform !== 'win32' },
  address = 'https://console.example.test:8443',
  read = 'platform-certificate:read',
  write = 'platform-certificate:write';
const certificates = process.platform === 'win32' ? pfxFixtures() : {};

/** An installation folder as the installer leaves it: a listener PFX and its server.json. */
function installation(publicUrl = address) {
  const dataDir = tempDir('flytimp-certificate-'),
    folder = join(dataDir, 'private'),
    config = join(folder, 'server.json');
  mkdirSync(folder, { recursive: true });
  const pfx = join(folder, 'https.pfx');
  writeFileSync(pfx, Buffer.from(certificates.old.pfx, 'base64'));
  writeFileSync(
    config,
    JSON.stringify({ host: '127.0.0.1', port: 8443, pfx, passphrase: pfxPassword, publicUrl }),
  );
  return {
    dataDir,
    folder,
    config: () => JSON.parse(readFileSync(config, 'utf8')),
    material: () => readdirSync(folder).filter((name) => /pfx/i.test(name)),
  };
}
/** Start the listener as server/index.js does. */
async function listen(t, service, handler = (_req, res) => res.end('ok')) {
  const { material } = service.start(),
    server = https.createServer(material, handler);
  await new Promise((done) => server.listen(0, '127.0.0.1', () => done()));
  const close = () => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  };
  t.after(close);
  await service.attach(server);
  return { server, close };
}
async function bare(t, options = {}, files = installation()) {
  const store = new Store(join(files.dataDir, 'factory.sqlite'));
  t.after(() => store.close());
  store.put('authPolicy', { id: 'console', publicUrl: address });
  const service = new ConsoleCertificate(store, files.dataDir, options);
  return { ...files, store, service, ...(await listen(t, service)) };
}
const request = (name, extra = {}) => ({
  deploymentId: randomUUID(),
  expectedFingerprint: certificates.old.fingerprint,
  fingerprint: certificates[name].fingerprint,
  pfx: certificates[name].pfx,
  password: pfxPassword,
  ...extra,
});
const served = async (service) => (await service.served()).fingerprint;

test(
  'the answer to a deployment is the stored record, also when time passes',
  windows,
  async (t) => {
    const f = await bare(t);
    let time = Date.now();
    f.store.now = f.service.now = () => ++time;
    const input = request('next'),
      done = await f.service.deploy('admin', input);
    assert.equal(done.state, 'installed');
    assert.deepEqual(f.service.latest(), done);
  },
);
test(
  'the API replaces the certificate without interrupting connections or work',
  windows,
  async (t) => {
    const files = installation(),
      f = await profileFixture(files.dataDir);
    t.after(f.close);
    const { server } = await listen(t, f.consoleCertificate, f.app),
      port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const client = async (actions, extra = {}) => {
      const { data } = await f.api('/automation-identities', 'POST', {
        name: 'Certificate manager',
        actions,
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
        ...extra,
      });
      return {
        ...data,
        call: async (path, method = 'GET', body) => {
          const response = await fetch(f.base + '/api/automation/v1' + path, {
            method,
            headers: { Authorization: 'Bearer ' + data.token, 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          return { status: response.status, data: await response.json() };
        },
      };
    };
    const manager = await client([read, write]);
    assert.deepEqual(manager.identity.customers, []);
    assert.deepEqual((await manager.call('/customers')).data.items, []);
    assert.equal((await manager.call('/platform-updates')).status, 403);

    const before = await manager.call('/platform-certificate');
    assert.equal(before.status, 200, JSON.stringify(before.data));
    assert.equal(before.data.certificate.fingerprint, certificates.old.fingerprint);
    assert.deepEqual(before.data.certificate.dnsNames, ['console.example.test']);
    assert.equal(before.data.hostname, 'console.example.test');
    assert.equal(before.data.port, port);
    assert.equal(before.data.deployment, null);
    assert.deepEqual(before.data.credential, {
      expiresAt: manager.identity.expiresAt,
      actions: [read, write],
    });

    // One keep-alive connection from before the change, and running package work.
    const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
    t.after(() => agent.destroy());
    const sockets = new Set();
    const health = () =>
      new Promise((done, reject) =>
        https
          .get(
            { host: '127.0.0.1', port, path: '/api/health', agent, rejectUnauthorized: false },
            (res) => {
              sockets.add(res.socket);
              res.resume().on('end', () => done(res.statusCode));
            },
          )
          .on('error', reject),
      );
    assert.equal(await health(), 200);
    f.store.put('job', { id: 'busy', kind: 'build', status: 'running', tenantId: 'local' });

    for (const [actions, call] of [
      [[read], (c) => c.call('/platform-certificate/deployments', 'POST', request('next'))],
      [[write], (c) => c.call('/platform-certificate')],
      [[write], (c) => c.call('/platform-certificate/deployments/' + randomUUID())],
      [['platform:read', 'platform-updates:write'], (c) => c.call('/platform-certificate')],
    ])
      assert.equal((await call(await client(actions))).status, 403, actions.join());

    const input = request('next'),
      done = await manager.call('/platform-certificate/deployments', 'POST', input);
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.deepEqual(
      { ...done.data, updatedAt: '' },
      {
        deploymentId: input.deploymentId,
        state: 'installed',
        code: '',
        fingerprint: certificates.next.fingerprint,
        previousFingerprint: certificates.old.fingerprint,
        updatedAt: '',
      },
    );
    assert.equal(await health(), 200);
    assert.equal(sockets.size, 1, 'the old connection stayed open');
    assert.equal(f.store.get('job', 'busy').status, 'running');
    const after = await manager.call('/platform-certificate');
    assert.equal(after.data.certificate.fingerprint, certificates.next.fingerprint);
    assert.equal(after.data.instanceId, before.data.instanceId);
    assert.deepEqual(after.data.deployment, done.data);
    assert.equal(after.data.certificate.chain.match(/BEGIN CERTIFICATE/g).length, 1);
    assert.deepEqual(
      (await manager.call('/platform-certificate/deployments/' + input.deploymentId)).data,
      done.data,
    );
    const missing = await manager.call('/platform-certificate/deployments/' + randomUUID());
    assert.deepEqual([missing.status, missing.data.code], [404, 'DEPLOYMENT_NOT_FOUND']);

    // The retired key is gone, and the host tools find one consistent state.
    assert.equal(files.material().length, 1);
    assert.equal(files.config().previous, undefined);
    assert.match(files.config().pfx, /https-current-[a-f0-9-]{36}\.pfx$/);
    assert.equal(files.config().port, 8443);

    // The console page uses the same path, with a session instead of a credential.
    const upload = {
      fileName: 'renewed.pfx',
      pfx: certificates.wildcard.pfx,
      password: pfxPassword,
      confirmHostname: 'console.example.test',
    };
    for (const [change, message] of [
      [{ confirmHostname: 'other.example.test' }, /exact console hostname/],
      [{ password: 'wrong' }, /could not be opened/],
      [{ pfx: certificates.otherName.pfx }, /does not cover console\.example\.test/],
    ]) {
      const refused = await f.api('/https-settings/renew', 'POST', { ...upload, ...change });
      assert.ok(refused.status >= 400 && refused.status < 500);
      assert.match(refused.data.error, message);
    }
    const renewed = await f.api('/https-settings/renew', 'POST', upload);
    assert.equal(renewed.status, 200, JSON.stringify(renewed.data));
    assert.equal(renewed.data.operation.phase, 'completed');
    assert.equal(await served(f.consoleCertificate), certificates.wildcard.fingerprint);
    assert.equal(
      renewed.data.certificate.fingerprint.replaceAll(':', '').toLowerCase(),
      certificates.wildcard.fingerprint,
    );

    await f.api('/automation-identities/' + manager.identity.id, 'DELETE');
    assert.equal((await manager.call('/platform-certificate')).status, 401);
    // Neither the records nor the audit log hold key material.
    const stored = JSON.stringify([
      f.store.all('consoleCertificateDeployment'),
      f.store.events(''),
      renewed.data,
      after.data,
    ]);
    for (const secret of [pfxPassword, certificates.next.pfx.slice(0, 60), 'https-current-'])
      if (secret === 'https-current-') assert.ok(!JSON.stringify(after.data).includes(secret));
      else assert.ok(!stored.includes(secret));
    for (const action of ['requested', 'installed', 'refused'])
      assert.ok(
        f.store.events('').some((e) => e.action === 'https.certificate.' + action),
        action,
      );
  },
);

test('an installation without its own HTTPS listener says so', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const { data } = await f.api('/automation-identities', 'POST', {
    name: 'Certificate manager',
    actions: [read],
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  });
  const response = await fetch(f.base + '/api/automation/v1/platform-certificate', {
    headers: { Authorization: 'Bearer ' + data.token },
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'HTTPS_NOT_MANAGED');
  assert.equal((await f.api('/https-settings')).data.configured, false);
});

test(
  'every refusal leaves the served certificate, the files and the records alone',
  windows,
  async (t) => {
    const f = await bare(t),
      configuration = JSON.stringify(f.config());
    for (const [name, change, code, reason = /./] of [
      ['otherName', {}, 'HOSTNAME_MISMATCH'],
      ['expiring', {}, 'CERTIFICATE_INVALID'],
      ['future', {}, 'CERTIFICATE_INVALID'],
      ['clientOnly', {}, 'CERTIFICATE_INVALID'],
      ['noChain', {}, 'CERTIFICATE_INVALID'],
      ['weak', {}, 'CERTIFICATE_INVALID', /too weak/],
      ['p521', {}, 'CERTIFICATE_INVALID', /do not support the key/],
      ['noSignature', {}, 'CERTIFICATE_INVALID', /Digital Signature/],
      ['next', { password: 'wrong' }, 'CERTIFICATE_INVALID'],
      ['next', { pfx: 'AAAA' }, 'CERTIFICATE_INVALID'],
      ['next', { pfx: certificates.next.pfx + '!' }, 'CERTIFICATE_INVALID'],
      ['next', { fingerprint: certificates.wildcard.fingerprint }, 'FINGERPRINT_MISMATCH'],
      ['next', { expectedFingerprint: 'a'.repeat(64) }, 'CERTIFICATE_CHANGED'],
    ])
      await assert.rejects(f.service.deploy('actor', request(name, change)), (error) => {
        assert.equal(error.code, code, error.message);
        assert.match(error.message, reason);
        assert.ok(!error.message.includes(pfxPassword));
        return true;
      });
    await assert.rejects(
      f.service.deploy('actor', request('next'), () => {
        throw Object.assign(Error('revoked'), { status: 401 });
      }),
      /revoked/,
    );
    for (const options of [{ updates: { locked: true } }, { storage: { locked: true } }]) {
      Object.assign(f.service, options);
      await assert.rejects(f.service.deploy('actor', request('next')), { code: 'PLATFORM_BUSY' });
      Object.assign(f.service, { updates: undefined, storage: undefined });
    }
    assert.equal(await served(f.service), certificates.old.fingerprint);
    assert.equal(JSON.stringify(f.config()), configuration);
    assert.deepEqual(f.material(), ['https.pfx']);
    assert.equal(f.service.latest(), null);
    assert.equal(f.service.busy, false);
    f.store.put('authPolicy', { id: 'console', publicUrl: '' });
    const { publicUrl, ...rest } = f.config();
    f.service.saveConfig(rest);
    await assert.rejects(f.service.deploy('actor', request('next')), { code: 'HOSTNAME_NOT_SET' });
  },
);

test('one deployment ID installs once, and only one deployment runs', windows, async (t) => {
  let writes = 0;
  const f = await bare(t, { step: (name) => void (name === 'write' && writes++) }),
    input = request('next');
  const [first, second, other, conflict] = await Promise.allSettled([
    f.service.deploy('actor', input),
    f.service.deploy('actor', input),
    f.service.deploy('actor', request('wildcard')),
    f.service.deploy('actor', { ...request('wildcard'), deploymentId: input.deploymentId }),
  ]);
  assert.equal(first.status === 'fulfilled' && first.value.state, 'installed');
  assert.deepEqual(second, first);
  assert.equal(other.status === 'rejected' && other.reason.code, 'DEPLOYMENT_RUNNING');
  assert.equal(conflict.status === 'rejected' && conflict.reason.code, 'DEPLOYMENT_CONFLICT');
  assert.deepEqual(await f.service.deploy('actor', input), first.value);
  await assert.rejects(
    f.service.deploy('actor', { ...request('wildcard'), deploymentId: input.deploymentId }),
    { code: 'DEPLOYMENT_CONFLICT' },
  );
  // A new ID for the certificate that is already served changes nothing.
  const again = await f.service.deploy('actor', request('next'));
  assert.equal(again.state, 'installed');
  assert.equal(writes, 1);
  for (let index = 0; index < 25; index++) await f.service.deploy('actor', request('next'));
  assert.equal(f.store.all('consoleCertificateDeployment').length, 20);
});

for (const step of ['write', 'switch', 'load', 'check'])
  test(`a failure at "${step}" brings the previous certificate back`, windows, async (t) => {
    const f = await bare(t, {
        step: (name) => {
          if (name === step) throw Error('fixture failure');
        },
      }),
      before = f.config(),
      result = await f.service.deploy('actor', request('next'));
    assert.equal(result.state, 'restored');
    assert.equal(
      result.code,
      ['load', 'check'].includes(step) ? 'LISTENER_CHECK_FAILED' : 'WRITE_FAILED',
    );
    assert.equal(await served(f.service), certificates.old.fingerprint);
    assert.deepEqual(f.config(), before);
    assert.deepEqual(f.material(), ['https.pfx']);
    // The next attempt is not blocked.
    f.service.step = () => {};
    assert.equal((await f.service.deploy('actor', request('next'))).state, 'installed');
  });

test('a certificate with a P-384 key is accepted', windows, async (t) => {
  const f = await bare(t);
  assert.equal((await f.service.deploy('actor', request('p384'))).state, 'installed');
  assert.equal(await served(f.service), certificates.p384.fingerprint);
});

test('a failed way back is reported as failed', windows, async (t) => {
  let blocker;
  const f = await bare(t, {
    step: (name) => {
      if (name !== 'check') return;
      mkdirSync(blocker);
      throw Error('fixture failure');
    },
  });
  blocker = join(f.folder, 'server.json.new');
  const result = await f.service.deploy('actor', request('next'));
  assert.deepEqual([result.state, result.code], ['failed', 'RESTORE_FAILED']);
  // server.json still names both, but nobody gets the certificate that failed its check.
  assert.equal(await served(f.service), certificates.old.fingerprint);
  assert.equal(f.config().previous.pfx, join(f.folder, 'https.pfx'));
});

test('a server.json that cannot be written changes nothing', windows, async (t) => {
  const f = await bare(t),
    before = f.config(),
    blocker = join(f.folder, 'server.json.new');
  mkdirSync(blocker);
  const result = await f.service.deploy('actor', request('next'));
  assert.deepEqual([result.state, result.code], ['restored', 'WRITE_FAILED']);
  assert.equal(await served(f.service), certificates.old.fingerprint);
  assert.deepEqual(f.config(), before);
  assert.deepEqual(f.material(), ['https.pfx']);
  rmSync(blocker, { recursive: true });
  assert.equal((await f.service.deploy('actor', request('next'))).state, 'installed');
});

test('a locked server.json does not leave the passphrase behind', windows, async (t) => {
  const f = await bare(t),
    file = join(f.folder, 'server.json').replaceAll("'", "''"),
    // Open without the right to replace it, as a virus scanner can do.
    holder = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$f=[IO.File]::Open('${file}','Open','Read','Read');'held';[void][Console]::In.ReadLine();$f.Dispose()`,
    ]);
  t.after(() => holder.kill());
  await once(holder.stdout, 'data');
  const result = await f.service.deploy('actor', request('next'));
  assert.deepEqual([result.state, result.code], ['restored', 'WRITE_FAILED']);
  assert.ok(!existsSync(join(f.folder, 'server.json.new')));
  assert.deepEqual(f.material(), ['https.pfx']);
  holder.stdin.end('\n');
  await once(holder, 'exit');
  assert.equal((await f.service.deploy('actor', request('next'))).state, 'installed');
});

test('an unfinished deployment settles without anybody asking', windows, async (t) => {
  const f = await bare(t, {
      retryDelay: 20,
      step: (name) => {
        if (name === 'record') throw Error('fixture failure');
      },
    }),
    result = await f.service.deploy('actor', request('next'));
  assert.equal(result.state, 'installing');
  for (let wait = 0; f.service.unfinished() && wait < 100; wait++) await delay(50);
  assert.equal(f.service.latest().state, 'installed');
  assert.deepEqual(updateBlockers(f.store, {}, {}), []);
  assert.equal(f.material().length, 1);
});

test('a start removes keys that nothing loads any more', windows, async (t) => {
  const f = await bare(t);
  await f.service.deploy('actor', request('next'));
  const current = f.material();
  // A stop before the removal, an attempt that left its file, and a file of the host tool.
  const host = `https-current-${randomUUID().replaceAll('-', '')}.pfx`;
  for (const name of ['https.pfx', `https-current-${randomUUID()}.pfx`, host])
    writeFileSync(join(f.folder, name), 'left behind');
  await f.close();
  await listen(t, new ConsoleCertificate(f.store, f.dataDir));
  assert.deepEqual(f.material().sort(), [...current, host].sort());
});

for (const [step, state] of [
  ['write', 'restored'],
  ['switch', 'restored'],
  ['load', 'installed'],
  ['check', 'installed'],
  ['accept', 'installed'],
  ['record', 'installed'],
])
  test(`a stop at "${step}" leaves a start that works and tells the truth`, windows, async (t) => {
    let reached;
    const stopped = new Promise((done) => (reached = done)),
      f = await bare(t, {
        // The process ends here: nothing after this step ever runs.
        step: (name) => (name === step ? (reached(), new Promise(() => {})) : undefined),
      }),
      input = request('next');
    void f.service.deploy('actor', input);
    await stopped;
    assert.ok(
      updateBlockers(f.store, {}, {}).some((message) => /console certificate/.test(message)),
      'a platform update waits',
    );
    await f.close();
    const service = new ConsoleCertificate(f.store, f.dataDir);
    await listen(t, service);
    const expected = certificates[state === 'installed' ? 'next' : 'old'].fingerprint;
    assert.equal(await served(service), expected);
    const result = await service.deployment(input.deploymentId);
    assert.deepEqual(
      [result.state, result.code],
      [state, state === 'installed' ? '' : 'INTERRUPTED'],
    );
    assert.equal(f.config().previous, undefined);
    assert.equal(f.material().length, 1);
    assert.equal((await service.saved(f.config())).fingerprint, expected);
    assert.deepEqual(updateBlockers(f.store, {}, {}), []);
    // The same request never installs again after the restart.
    assert.deepEqual(await service.deploy('actor', input), result);
  });

test('a start falls back when the unproven certificate cannot be loaded', windows, async (t) => {
  let reached;
  const stopped = new Promise((done) => (reached = done)),
    f = await bare(t, {
      step: (name) => (name === 'load' ? (reached(), new Promise(() => {})) : undefined),
    }),
    input = request('next');
  void f.service.deploy('actor', input);
  await stopped;
  await f.close();
  writeFileSync(f.config().pfx, 'damaged');
  const service = new ConsoleCertificate(f.store, f.dataDir);
  await listen(t, service);
  assert.equal(await served(service), certificates.old.fingerprint);
  assert.equal((await service.deployment(input.deploymentId)).state, 'restored');
  assert.deepEqual(f.material(), ['https.pfx']);
});

test('the saved console address reaches the host tools', windows, async (t) => {
  // An installation whose address was changed in the console before this release.
  const files = installation('https://old-name.example.test:8443'),
    f = await bare(t, {}, files);
  assert.equal(f.config().publicUrl, address);
  f.store.put('authPolicy', { id: 'console', publicUrl: 'https://new-name.example.test:8443' });
  assert.equal(f.config().publicUrl, 'https://new-name.example.test:8443');
  assert.equal(f.service.hostname(), 'new-name.example.test');
  await assert.rejects(f.service.deploy('actor', request('next')), { code: 'HOSTNAME_MISMATCH' });
  // The public copy follows the listener.
  writeFileSync(join(f.folder, 'https-public.cer'), 'outdated');
  await f.service.attach(f.server);
  assert.deepEqual(
    readFileSync(join(f.folder, 'https-public.cer')),
    (await f.service.served()).leaf.raw,
  );
  assert.ok(existsSync(join(f.folder, 'https.pfx')));
});

test('a certificate changed outside of the console is not overwritten', windows, async (t) => {
  const f = await bare(t);
  writeFileSync(f.config().pfx, Buffer.from(certificates.wildcard.pfx, 'base64'));
  await assert.rejects(f.service.deploy('actor', request('next')), { code: 'CERTIFICATE_CHANGED' });
  writeFileSync(f.config().pfx, 'damaged');
  await assert.rejects(f.service.deploy('actor', request('next')), { code: 'CERTIFICATE_CHANGED' });
  assert.equal(await served(f.service), certificates.old.fingerprint);
});
