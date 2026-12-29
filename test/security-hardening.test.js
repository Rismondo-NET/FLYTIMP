import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { browserDeclarations } from './browser-source.js';
import { createApplication } from '../server/index.js';
import * as serverModule from '../server/index.js';
import * as buildResponse from '../server/build-response.js';
import * as security from '../server/security.js';
import { IdentityProtocols } from '../server/identity.js';
import { tempDir } from './temp.js';
import { listenHttps, httpsRequest, trustTestCertificate } from './fake-identity-provider.js';

const clock = Date.parse('2026-11-01T00:00:00Z');
trustTestCertificate();
async function fixture(t) {
  let now = clock;
  t.mock.method(Date, 'now', () => now);
  const f = createApplication({
    dataDir: tempDir('security-hardening-'),
    password: 'Synthetic password fixture',
    now: () => now,
  });
  const server = f.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    f.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const raw = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'Synthetic password fixture' }),
  });
  assert.equal(raw.status, 200);
  const cookie = raw.headers.get('set-cookie').split(';')[0],
    csrf = (await raw.json()).csrf;
  const request = (path, method = 'GET', body, headers = {}) =>
    fetch(base + path, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return {
    ...f,
    base,
    request,
    advance: (ms) => {
      now += ms;
    },
  };
}

test('LDAP substitutions preserve literal dollar patterns at every username placeholder', async (t) => {
  const filters = [];
  class Directory {
    async bind() {}
    async unbind() {}
    async search(_base, options) {
      filters.push(options.filter);
      return {
        searchEntries: [{ dn: 'uid=fixture', entryUUID: 'fixture-id' }],
        searchReferences: [],
      };
    }
  }
  const protocols = new IdentityProtocols(null, Buffer.alloc(32), { LdapClient: Directory });
  const provider = {
    ldap: {
      url: 'ldaps://directory.example',
      bindDn: 'cn=search',
      baseDn: 'dc=example',
      userFilter: '(&(uid={username})(alias={username}))',
      idAttribute: 'entryUUID',
      nameAttribute: 'cn',
      groupAttribute: 'memberOf',
    },
  };
  for (const username of ["$'", '$`', '$&', '$$', 'a$1b', '*$&(a)']) {
    await protocols.ldap(provider, username, 'synthetic');
    const escaped = username === '*$&(a)' ? '\\2a$&\\28a\\29' : username;
    assert.equal(filters.at(-1), '(&(uid=' + escaped + ')(alias=' + escaped + '))');
  }
  t.mock.method(protocols, 'tlsProbe', async () => ({ ok: true }));
  assert.equal((await protocols.probeDirectory(provider)).ok, true);
  const names = [...filters.at(-1).matchAll(/probe-[a-zA-Z0-9_-]{16}/g)].map((m) => m[0]);
  assert.equal(names.length, 2);
  assert.equal(names[0], names[1], 'one probe username must fill every placeholder');
});

test('HTTP server limits are explicit', () => {
  const server = http.createServer();
  serverModule.applyServerLimits(server);
  assert.equal(server.headersTimeout, 15000);
  assert.equal(server.requestTimeout, 120000);
  assert.equal(server.keepAliveTimeout, 5000);
  assert.equal(server.maxHeadersCount, 100);
  assert.equal(server.maxConnections, 512);
});

test('compressed JSON is refused before parsing or authentication, with a JSON 415', async (t) => {
  const f = await fixture(t);
  // Valid gzip containing invalid JSON proves the parser never inflates/parses it.
  const result = await fetch(f.base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    body: gzipSync(Buffer.from('invalid-json')),
  });
  assert.equal(result.status, 415);
  assert.match((await result.json()).error, /encoding|compress/i);
  assert.equal(f.authentication.attempts.size, 0);
  const saml = await fetch(f.base + '/auth/p/fixture/callback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Encoding': 'gzip' },
    body: gzipSync(Buffer.from('SAMLResponse=fixture')),
  });
  assert.equal(saml.status, 415);
  assert.match((await saml.json()).error, /encoding|compress/i);
  const upload = await f.request(
    '/api/tenants/local/custom-uploads/fixture/files/0',
    'PUT',
    'synthetic',
    { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'gzip' },
  );
  assert.equal(upload.status, 415);
  assert.match((await upload.json()).error, /encoding|compress/i);
});

test('HSTS is present on HTTPS and absent on plain loopback HTTP', async (t) => {
  const f = await fixture(t);
  assert.equal(
    (await fetch(f.base + '/api/health')).headers.get('strict-transport-security'),
    null,
  );
  const host = await listenHttps(f.app);
  t.after(() => host.close());
  assert.equal(
    (await httpsRequest(host.url + '/api/health')).headers['strict-transport-security'],
    'max-age=31536000',
  );
});

test('Viewer build detail and state omit server paths without changing the stored record', async (t) => {
  const f = await fixture(t);
  const relocated = tempDir('security-relocated-artifacts-');
  f.storage.root = relocated;
  const privateValues = [
    join(f.dataDir, 'package.intunewin'),
    join(f.dataDir, 'icon.png'),
    join(f.dataDir, 'detect.ps1'),
    join(f.dataDir, 'require.ps1'),
    join(f.dataDir, 'source'),
    join(serverModule.root, 'private', 'host'),
    join(relocated, 'relocated-package'),
    (f.dataDir + '/private/CASE').toUpperCase(),
    f.dataDir + '/artifacts/../private/normalised',
  ];
  const noServerPaths = (value) => {
    if (typeof value === 'string')
      assert.ok(!privateValues.includes(value), 'server path disclosed: ' + value);
    else if (value && typeof value === 'object')
      for (const child of Object.values(value)) noServerPaths(child);
  };
  const build = f.store.put('build', {
    id: 'fixture',
    tenantId: 'local',
    recipeId: 'synthetic',
    packagePath: privateValues[0],
    iconPath: privateValues[1],
    detectionPath: privateValues[2],
    requirementPath: privateValues[3],
    sourcePath: privateValues[4],
    nested: {
      arbitrary: privateValues[5],
      renamed: privateValues[6],
      values: [privateValues[7], privateValues[8], 'Files/setup.exe'],
      relativePath: 'Files/setup.exe',
    },
    settings: {
      companyName: 'Synthetic',
      logPath: 'C:\\ProgramData\\Endpoint\\Logs',
      msiLogPath: 'C:\\ProgramData\\Endpoint\\MSI',
      cachePath: 'C:\\ProgramData\\Endpoint\\Cache',
      externalRoot: f.dataDir + '-endpoint',
    },
    recipe: {
      name: 'Synthetic',
      publisher: 'Fixture',
      detectionPath: 'C:\\Program Files\\Fixture',
      uninstallFile: 'C:\\Program Files\\Fixture\\uninstall.exe',
      installArgs: '/quiet',
    },
    sourceManifest: [{ path: 'Files/setup.exe' }],
    generatedScripts: { detection: { path: privateValues[2] } },
    warnings: [privateValues[5], 'Safe note'],
  });
  f.store.put('user', { ...f.store.get('user', 'admin'), role: 'viewer' });
  const detail = await f.request('/api/tenants/local/builds/fixture');
  assert.equal(detail.status, 200);
  const data = await detail.json();
  noServerPaths(data);
  assert.equal(data.hasIcon, true);
  assert.equal(data.hasPackage, true);
  assert.equal(data.nested.relativePath, 'Files/setup.exe');
  assert.deepEqual(data.recipe, build.recipe, 'endpoint recipe paths must survive');
  assert.deepEqual(data.settings, build.settings, 'endpoint settings paths must survive');
  assert.equal(data.nested.arbitrary, undefined);
  assert.equal(data.nested.renamed, undefined);
  assert.deepEqual(data.nested.values, ['Files/setup.exe']);
  assert.equal(
    data.recipe.installArgs,
    '/quiet',
    'slash-prefixed arguments are not filesystem paths',
  );
  const state = await f.request('/api/tenants/local/state');
  assert.equal(state.status, 200);
  const rows = (await state.json()).build;
  assert.equal(rows.length, 1);
  noServerPaths(rows);
  assert.equal(rows[0].hasIcon, true);
  f.store.put('job', {
    id: 'build-job',
    tenantId: 'local',
    kind: 'build',
    status: 'succeeded',
    payload: { recipeId: build.recipeId },
    result: build,
  });
  const job = await f.request('/api/tenants/local/jobs/build-job');
  assert.equal(job.status, 200);
  noServerPaths((await job.json()).result);
  const stateWithJob = await f.request('/api/tenants/local/state');
  assert.equal(stateWithJob.status, 200);
  const jobSummary = (await stateWithJob.json()).job.find((j) => j.id === 'build-job');
  noServerPaths(jobSummary.result);
  assert.deepEqual(jobSummary.result.warnings, ['Safe note']);
  for (const path of ['/api/tenants/local/jobs/activity', '/api/msp']) {
    const response = await f.request(path);
    assert.equal(response.status, 200);
    noServerPaths((await response.json()).jobs.find((j) => j.id === 'build-job').result);
  }
  const target = f.store.put('campaignTarget', {
    id: 'target',
    tenantId: 'local',
    campaignId: 'campaign',
    checkpoints: { build: { status: 'completed', result: build } },
  });
  const targets = await f.request('/api/campaigns/campaign/targets');
  assert.equal(targets.status, 200);
  noServerPaths((await targets.json())[0].checkpoints.build.result);
  assert.deepEqual(f.store.get('campaignTarget', target.id), target);
  f.store.put('user', { ...f.store.get('user', 'admin'), role: 'admin' });
  const restore = await f.request('/api/tenants/local/jobs/build-job/restore', 'POST', {
    expectedUpdatedAt: 'stale',
  });
  assert.equal(restore.status, 200);
  noServerPaths((await restore.json()).currentJob.result);
  assert.deepEqual(f.store.get('build', build.id), build);
});

test('host path projection normalises case, separators and traversal with directory boundaries', () => {
  const responses = buildResponse.createBuildResponses(() => [
    'C:\\SERVER\\Install',
    'D:\\SERVER\\Data',
    '\\\\storage\\packages',
    '/opt/server',
  ]);
  const result = responses.build({
    metadata: {
      a: 'c:/server/install/private.txt',
      b: 'D:\\server\\data\\artifacts\\..\\private.txt',
      c: '\\\\STORAGE\\packages\\item.bin',
      d: '/opt/server/./private.txt',
      e: '\\\\?\\C:\\server\\install\\private.txt',
      f: '\\\\?\\UNC\\storage\\packages\\item.bin',
      g: '\\\\.\\C:\\server\\install\\private.txt',
      h: '\\\\.\\UNC\\storage\\packages\\item.bin',
      location: '/opt/server-other/client',
      path: 'C:\\Endpoint\\client.exe',
      label: '/quiet',
    },
    recipe: { detectionPath: 'C:\\Endpoint', uninstallFile: 'C:\\Endpoint\\uninstall.exe' },
  });
  assert.deepEqual(result.metadata, {
    location: '/opt/server-other/client',
    path: 'C:\\Endpoint\\client.exe',
    label: '/quiet',
  });
  assert.deepEqual(result.recipe, {
    detectionPath: 'C:\\Endpoint',
    uninstallFile: 'C:\\Endpoint\\uninstall.exe',
  });
});

test('messages redact every owned root with escaped literals and directory boundaries', () => {
  const responses = buildResponse.createBuildResponses(() => [
    'C:\\SERVER\\Install',
    'D:\\SERVER\\Data',
    'D:\\SERVER\\Data\\artifacts',
    '\\\\storage\\packages',
    '/opt/server',
    'E:\\build.[1]+(root)',
  ]);
  const endpoint = 'C:\\Program Files\\App\\app.exe';
  const record = {
    error: `ENOENT open 'c:/server/INSTALL/logs/error.txt'; endpoint '${endpoint}'`,
    warnings: [
      'Retry D:\\server/data\\artifacts\\item.bin and \\\\STORAGE/packages/file.bin',
      'Read /opt/server/log.txt and E:\\build.[1]+(root)\\output.txt',
      'Siblings C:\\SERVER\\Install-other\\file and /opt/server-other/file',
      'Open "D:\\SERVER\\.\\Data\\private.bin" and D:\\SERVER\\\\Data\\retry.bin',
      'Read "\\\\?\\UNC\\storage\\packages\\private.bin" and "\\\\.\\UNC\\storage\\packages\\retry.bin"',
      'Sibling "C:\\SERVER\\Install endpoint\\app.exe" and "C:\\SERVER\\Install;endpoint\\app.exe"',
      `Sibling "C:\\SERVER\\Install' endpoint\\app.exe" and C:\\opt\\server\\app.exe`,
      `Open "D:\\SERVER\\Data\\artifacts' endpoint\\file.bin"`,
      'Failed in "D:\\SERVER\\Data".',
    ],
    message: 'Failed in D:\\SERVER\\Data',
    recipe: {
      detectionPath: endpoint,
      uninstallFile: "C:\\SERVER\\Install' endpoint\\uninstall.exe",
    },
    settings: { logPath: 'C:\\ProgramData\\Endpoint\\Logs', cachePath: 'C:\\opt\\server\\cache' },
    nested: { message: 'Read C:\\SERVER/Install/log.txt', path: 'D:\\SERVER\\Data\\private' },
  };
  const projected = responses.build(record);
  assert.equal(projected.error, `ENOENT open '[server]/logs/error.txt'; endpoint '${endpoint}'`);
  assert.deepEqual(projected.warnings, [
    'Retry [server]\\item.bin and [server]/file.bin',
    'Read [server]/log.txt and [server]\\output.txt',
    'Siblings C:\\SERVER\\Install-other\\file and /opt/server-other/file',
    'Open "[server]\\private.bin" and [server]\\retry.bin',
    'Read "[server]\\private.bin" and "[server]\\retry.bin"',
    'Sibling "C:\\SERVER\\Install endpoint\\app.exe" and "C:\\SERVER\\Install;endpoint\\app.exe"',
    `Sibling "C:\\SERVER\\Install' endpoint\\app.exe" and C:\\opt\\server\\app.exe`,
    `Open "[server]\\artifacts' endpoint\\file.bin"`,
    'Failed in "[server]".',
  ]);
  assert.equal(projected.message, 'Failed in [server]');
  assert.deepEqual(projected.nested, { message: 'Read [server]/log.txt' });
  assert.deepEqual(projected.recipe, record.recipe);
  assert.deepEqual(projected.settings, record.settings);
  for (const kind of ['build', 'publish', 'discover']) {
    const job = responses.job({ ...record, kind, result: { warnings: record.warnings } });
    assert.equal(job.error, projected.error, kind);
    assert.deepEqual(job.warnings, projected.warnings, kind);
    assert.deepEqual(job.result.warnings, projected.warnings, kind);
    assert.deepEqual(job.nested, projected.nested, kind);
  }
  assert.equal(record.message, 'Failed in D:\\SERVER\\Data', 'stored text is unchanged');
});

test('Viewer job detail, activity and state redact message paths for every job kind', async (t) => {
  const f = await fixture(t);
  const dataRoot = f.dataDir.replaceAll('\\', '/');
  const endpoint = 'C:\\Program Files\\App\\app.exe';
  const sibling = dataRoot + '-sibling/private/input.bin';
  const error = `ENOENT open '${dataRoot}/private/input.bin'; endpoint '${endpoint}'; sibling '${sibling}'`;
  const expected = `ENOENT open '[server]/private/input.bin'; endpoint '${endpoint}'; sibling '${sibling}'`;
  const warning = `Retry '${dataRoot.toUpperCase()}/private/retry.bin'`;
  const jobs = ['build', 'publish', 'discover'].map((kind) =>
    f.store.put('job', {
      id: 'message-' + kind,
      kind,
      tenantId: 'local',
      status: 'failed',
      payload: { recipeId: 'synthetic' },
      error,
      warnings: [warning],
      result: { warnings: [warning] },
    }),
  );
  const build = f.store.put('build', {
    id: 'message-build',
    tenantId: 'local',
    recipeId: 'synthetic',
    error,
    warnings: [warning],
  });
  f.store.put('user', { ...f.store.get('user', 'admin'), role: 'viewer' });
  const verify = (record) => {
    assert.equal(record.error, expected);
    assert.deepEqual(record.warnings, ["Retry '[server]/private/retry.bin'"]);
  };
  for (const job of jobs) {
    const response = await f.request('/api/tenants/local/jobs/' + job.id);
    assert.equal(response.status, 200);
    const projected = await response.json();
    verify(projected);
    assert.deepEqual(projected.result.warnings, ["Retry '[server]/private/retry.bin'"]);
  }
  for (const path of ['/api/tenants/local/jobs/activity', '/api/msp', '/api/tenants/local/state']) {
    const response = await f.request(path);
    assert.equal(response.status, 200);
    const data = await response.json();
    const records = data.job || data.jobs;
    for (const job of jobs) {
      const projected = records.find((record) => record.id === job.id);
      verify(projected);
      assert.deepEqual(projected.result.warnings, ["Retry '[server]/private/retry.bin'"]);
    }
    if (data.build) verify(data.build.find((record) => record.id === build.id));
  }
  const detail = await f.request('/api/tenants/local/builds/' + build.id);
  assert.equal(detail.status, 200);
  verify(await detail.json());
  for (const job of jobs) assert.deepEqual(f.store.get('job', job.id), job);
  assert.deepEqual(f.store.get('build', build.id), build);
  // Administrator-only platform rows are appended by these same routes outside the queue.
  f.store.put('user', { ...f.store.get('user', 'admin'), role: 'admin' });
  f.store.put('platformUpdateHistory', {
    id: 'message-platform',
    operationId: 'message-platform',
    phase: 'failed',
    release: { version: '1.0.0' },
    message: warning,
  });
  for (const path of ['/api/tenants/local/jobs/activity', '/api/tenants/local/state']) {
    const response = await f.request(path);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(
      (data.jobs || data.job).find((job) => job.id === 'platform-update:message-platform').message,
      "Retry '[server]/private/retry.bin'",
    );
  }
});

test('both browser icon helpers use availability flags without filesystem paths', () => {
  const recipe = {
    id: 'profile',
    source: 'winget',
    wingetId: 'Synthetic.App',
    iconSource: 'installer',
  };
  const context = {
    state: { recipe: [recipe], build: [{ id: 'build', recipeId: recipe.id, hasIcon: true }] },
    tenantId: 'local',
    recipe,
    item: { provider: 'winget', id: 'Synthetic.App' },
  };
  const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const mspSource = readFileSync(new URL('../public/msp-ui.js', import.meta.url), 'utf8');
  runInNewContext(
    browserDeclarations(appSource, ['esc', 'icon']) +
      '\n' +
      mspSource +
      '\nrenderIcon = () => icon(recipe);',
    context,
  );
  for (const render of [context.renderIcon, () => context.sourceLogo(context.item)]) {
    assert.match(render(), /\/api\/tenants\/local\/builds\/build\/icon/);
    context.state.build[0].hasIcon = false;
    assert.doesNotMatch(render(), /<img/);
    context.state.build[0].hasIcon = true;
  }
});

test('missing icon filesystem errors return a generic 404 and log their detail', async (t) => {
  const f = await fixture(t),
    errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  f.store.put('build', {
    id: 'missing',
    tenantId: 'local',
    iconPath: join(f.dataDir, 'missing.png'),
  });
  const res = await f.request('/api/tenants/local/builds/missing/icon');
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'Not found' });
  assert.ok(errors.some((args) => args.some((e) => e?.code === 'ENOENT')));
});

test('system errors honour deliberate 4xx statuses while keeping generic messages', async (t) => {
  const f = await fixture(t),
    errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  let error;
  t.mock.method(f.customSources, 'upload', () => {
    throw error;
  });
  for (const [properties, status] of [
    [{ code: 'EACCES' }, 500],
    [{ code: 'EACCES', status: 403 }, 403],
    [{ code: 'ENOTDIR', status: 404 }, 404],
    [{ code: 'ENAMETOOLONG', statusCode: 404 }, 404],
    [{ code: 'ENOENT' }, 404],
    [{ code: 'EACCES', status: 503 }, 500],
    [{ code: 'ENOENT', statusCode: 410 }, 410],
    [{ code: 'ENOTDIR', status: 503, statusCode: 404 }, 404],
  ]) {
    error = Object.assign(Error('Denied /private/secret'), {
      syscall: 'open',
      errno: -13,
      details: { path: '/private/secret' },
      ...properties,
    });
    const failed = await f.request('/api/tenants/local/custom-uploads/fixture');
    assert.equal(failed.status, status, JSON.stringify(properties));
    assert.deepEqual(await failed.json(), {
      error: status === 404 || properties.code === 'ENOENT' ? 'Not found' : 'Request failed',
    });
  }
  assert.equal(errors.length, 8);
  const missing = await f.request('/api/tenants/local/builds/absent');
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /not found/i);
});

test('CSRF token matching rejects missing, array and wrong-length headers', () => {
  for (const header of [undefined, ['token'], '', 'toke', 'tokenx', 'wrong'])
    assert.equal(security.requestTokenMatches(header, 'token'), false);
  assert.equal(security.requestTokenMatches('token', 'token'), true);
});

test('GCM decrypt rejects truncated authentication tags', () => {
  const key = randomBytes(32),
    value = security.encrypt('synthetic secret', key),
    parts = value.split('.');
  assert.equal(Buffer.from(parts[3], 'base64').length, 16);
  assert.equal(security.decrypt(value, key), 'synthetic secret');
  for (const size of [0, 4, 8, 12, 15]) {
    parts[3] = Buffer.from(value.split('.')[3], 'base64').subarray(0, size).toString('base64');
    assert.throws(() => security.decrypt(parts.join('.'), key));
  }
});

test('password changes allow only five failed current-password checks per user in fifteen minutes', async (t) => {
  const f = await fixture(t),
    body = { current: 'wrong', password: 'New synthetic password' };
  for (let i = 0; i < 5; i++)
    assert.equal((await f.request('/api/password', 'PUT', body)).status, 403);
  assert.equal((await f.request('/api/password', 'PUT', body)).status, 429);
  const login = await fetch(f.base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'Synthetic password fixture' }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0],
    csrf = (await login.json()).csrf;
  assert.equal(
    (await f.request('/api/password', 'PUT', body, { cookie, 'x-csrf-token': csrf })).status,
    429,
  );
  f.advance(900000);
  assert.equal(
    (await f.request('/api/password', 'PUT', { ...body, current: 'Synthetic password fixture' }))
      .status,
    200,
  );
});
