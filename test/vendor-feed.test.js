import test from 'node:test';
import assert from 'node:assert/strict';
import { recipeSchema, discoveryKey } from '../server/domain.js';
import { recipeIdentity, buildKey } from '../server/reuse.js';
const base = {
  iconSource: 'installer',
  name: 'Fixture',
  publisher: 'Vendor',
  architecture: 'x64',
  evergreenName: 'Tool',
  allowedHosts: ['a.example'],
  signerPattern: 'CN="P", O="P"',
};
const cases = [
  {},
  {
    source: 'manual',
    manualSha256: 'A'.repeat(64),
    manualUrl: 'https://a.example/A.msi',
    manualVersion: '1.0',
    manualType: 'msi',
  },
  { source: 'winget', wingetId: 'X.App' },
  {
    source: 'github',
    githubRepository: 'a/b',
    githubTagPattern: '*',
    githubChannel: 'stable',
    githubAssetPattern: '*.msi',
    githubInstallerType: 'msi',
  },
  {
    source: 'custom',
    customSourceId: '4b6dd4cb-5f7c-47a2-8f62-0f4e2c9c0b1a',
    customSourceVersionId: '4b6dd4cb-5f7c-47a2-8f62-0f4e2c9c0b1a',
  },
];
const keys = cases.map((c) => {
  const recipe = recipeSchema.parse({ ...base, ...c });
  return [
    recipeIdentity(recipe),
    discoveryKey(recipe),
    buildKey(
      '.',
      { recipe, release: { version: '1.0', type: 'msi', architecture: 'x64' }, settings: {} },
      { runtime: {}, sources: [] },
    ),
  ];
});
test('existing source identities and keys at v0.60.5', () =>
  assert.deepEqual(keys, [
    [
      '7fd065a3c3cf414fbb78a673b1cd21a64a84a00c842a7e4027e6e1aa1c5032c5',
      '["evergreen","Tool",null,"x64",[],null,null,null,null,null,null,null]',
      '5aa48390de6bac742239bb0ff2393192246c5bcac843754fe284ed2daf1706ed',
    ],
    [
      'fbe95caea1d697e85f611c55e3c8d824557af2751274d31f5124495a8530b8de',
      '["manual","Tool",null,"x64",[],"https://a.example/A.msi","1.0","AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","msi",null,null,null]',
      '313f66d6833bcf6da97893ff244096ce60be8fecdb1de1ab9587e3ad57752617',
    ],
    [
      '72256ef07cb408ef725d9a00a266b0c40c9c606ff72c53bc719fc5c904ff54c1',
      '["winget","Tool","X.App","x64",[],null,null,null,null,null,null,null]',
      '616d69a27a3a67892e70bdc2f14e31fe9517f2c0feed137fd1fc5b9446affa53',
    ],
    [
      'ffb953c2605801c9a83cb975d8f83864007a7cbcec32ed6f08a4f7acf009c5d0',
      '["github","Tool",null,"x64",[],null,null,null,null,null,null,null,{"githubRepository":"a/b","githubChannel":"stable","githubTagPattern":"*","githubAssetPattern":"*.msi","githubInstallerType":"msi"}]',
      '636b6077806fd77e5a6314ac2a97069cd34a750741bee0ceca096a5412cc03bf',
    ],
    [
      'd64c7bc50acbd23f3913d19d1f85a7e6ec7d9750457a5db21fdc3203cb1c17f7',
      '["custom","Tool",null,"x64",[],null,null,null,null,null,"4b6dd4cb-5f7c-47a2-8f62-0f4e2c9c0b1a","4b6dd4cb-5f7c-47a2-8f62-0f4e2c9c0b1a"]',
      '1cadce276d7d1859ef967415806612745dd77e00851b413cb0afe6ead0869a4f',
    ],
  ]));
const vendorFeed = {
  url: 'https://feed.example/list',
  releases: '0.*',
  where: [{ field: 'title', pattern: 'Tool *' }],
  version: 'version',
  files: 'package.*',
  fileWhere: [{ field: 'title', pattern: 'Windows MSI x86_64' }],
  download: 'url',
  checksum: { field: 'hash_url', algorithm: 'sha512', kind: 'url' },
  installerType: 'msi',
  downloadHosts: ['files.example'],
};
const recipe = { ...base, source: 'vendor', vendorFeed, requireSignature: false };
test('strict vendor selection', () => {
  assert.deepEqual(recipeSchema.parse(recipe).vendorFeed, vendorFeed);
  for (const patch of [
    { extra: 1 },
    { download: '__proto__' },
    { version: 'constructor.name' },
    { checksum: undefined },
    { where: Array(6).fill(vendorFeed.where[0]) },
    ...[
      'http://a.example',
      'https://127.0.0.1',
      'https://localhost',
      'https://a.internal',
      'https://a.example:8080',
      'https://x:y@a.example',
      ...['token', 'api_key', 'sig', 'code', 'auth', 'secret', 'password', 'signature'].map(
        (k) => 'https://a.example?' + k + '=x',
      ),
    ].map((url) => ({ url })),
  ])
    assert.equal(
      recipeSchema.safeParse({ ...recipe, vendorFeed: { ...vendorFeed, ...patch } }).success,
      false,
    );
});
import { Worker } from '../server/worker.js';
import { Store } from '../server/store.js';
import { VendorFeed } from '../server/vendor-feed.js';
import { lifecycleFixture } from './source-fix6-fixture.js';
import { fixtureDisk } from './storage-fixture.js';
import { SourceStorage } from '../server/source-storage.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { installerReplaced } from '../server/reuse.js';
const bytes = 'synthetic installer',
  digest = (algorithm) => createHash(algorithm).update(bytes).digest('hex');
const file = {
  title: 'Windows MSI x86_64',
  url: 'https://files.example/app.msi',
  hash_url: 'https://files.example/hash',
};
const row = (version, files = [file]) => ({ version, title: 'Tool ' + version, package: files });
const resolve = async () => [{ address: '8.8.8.8', family: 4 }];
function fixture(t, options = {}) {
  const f = lifecycleFixture(t);
  const data = {
    feed: [
      [
        row('9.5.9'),
        row('v9.6.0', [
          file,
          file,
          ...[' (beta)', ' (TECH PREVIEW)'].map((s) => ({
            ...file,
            title: file.title + s,
            url: 'https://files.example/beta.msi',
          })),
        ]),
        row('9.5.7+build202611302114'),
        row('65536.0'),
        row('1.2.3.4.5'),
        row('1'),
      ],
    ],
    hash: digest('sha512') + '  app.msi',
    requests: [],
    installer: bytes,
  };
  const fetch = async (url, init, pinned) => {
    assert.equal(pinned.address, '8.8.8.8');
    assert.equal(init.redirect, 'manual');
    assert.deepEqual(
      [...new Headers(init.headers).keys()].filter((k) => k !== 'accept'),
      [],
    );
    data.requests.push(url);
    if (url === vendorFeed.url) return data.response?.() || Response.json(data.feed);
    if (url === file.hash_url) return new Response(data.hash);
    return data.download?.() || new Response(data.installer);
  };
  const vendor = new VendorFeed(f.store, {
    now: f.now,
    sleep: async (ms) => f.advance(ms),

    resolve,
    fetch,
    ...options,
  });
  f.worker.vendor = vendor;
  const downloads = f.worker.installerDownloads;
  downloads.resolve = resolve;
  downloads.storage = new SourceStorage(f.store, f.dir, fixtureDisk());
  if (options.maxBytes) downloads.maxBytes = options.maxBytes;
  downloads.request = (url, init, reply) => {
    data.requests.push(url.href);
    const req = new EventEmitter();
    req.end = () => {
      if (data.failure) return req.emit('error', data.failure);
      const response = data.download?.() || new Response(data.installer);
      const body = response.body
        ? Readable.fromWeb(response.body, { signal: init.signal })
        : Readable.from([]);
      reply(
        Object.assign(body, {
          statusCode: response.status,
          headers: Object.fromEntries(response.headers),
        }),
      );
    };
    return req;
  };
  const download = async (r, release, progress = undefined) => {
    const vendorUrl = await vendor.recheck('customer', r, release);
    return downloads.download('customer', r, release, randomUUID(), progress, { vendorUrl });
  };
  return { ...f, data, vendor, download, discover: () => vendor.discover('customer', recipe) };
}
test('highest numeric release, exact file, shared concurrent reads, named sidecar and verified plan', async (t) => {
  const { download, vendor, data, discover } = fixture(t);
  const [a, b] = await Promise.all([discover(), discover()]);
  assert.deepEqual(a, b);
  assert.equal(a.version, '9.6');
  assert.equal(data.requests.length, 2);
  data.hash = digest('sha512') + '  other.msi\n' + data.hash;
  data.feed[0][0].date = '2099-12-01';
  assert.deepEqual(await discover(), a);
  const p = (await vendor.inspect('customer', vendorFeed)).preview;
  assert.equal(p.matched, 2);
  assert.equal(p.skipped, 4);
  assert.deepEqual(p.versions, ['9.6', '9.5.9']);
  const progress = [];
  const { plan, cleanup } = await download(recipe, a, (n) => progress.push(n));
  try {
    assert.equal(plan.fingerprint, digest('sha256').toUpperCase());
    assert.equal(await readFile(join(plan.root, plan.files[0].storageName), 'utf8'), bytes);
    assert.deepEqual(progress, [bytes.length]);
  } finally {
    await cleanup();
  }
  data.hash = '0'.repeat(128) + '  app.msi';
  assert.ok(installerReplaced(await discover(), { release: a }));
  await assert.rejects(download(recipe, a), /changed/);
  assert.equal(data.requests.filter((u) => u === file.url).length, 1);
});
test('named keys, literal dots, inline SHA256 and no files path', async (t) => {
  const { download, data, vendor } = fixture(t);
  const r = {
    ...recipe,
    vendorFeed: {
      ...vendorFeed,
      releases: 'releases.latest.Product - 11\\.2\\.4.*',
      where: [],
      files: undefined,
      fileWhere: [],
      download: 'file_url',
      checksum: { algorithm: 'sha256', kind: 'value', field: 'sha256' },
    },
  };
  data.feed = {
    releases: {
      latest: {
        'Product - 11.2.4': [{ version: '11.2.4', file_url: file.url, sha256: digest('sha256') }],
      },
    },
  };
  const a = await vendor.discover('customer', r);
  assert.equal(a.sha256, digest('sha256').toUpperCase());
  const result = await download(r, a);
  await result.cleanup();
});
test('no fallback, bounded ambiguity, missing metadata, wrong checksum and oversized responses', async (t) => {
  const { data, vendor, discover } = fixture(t);
  data.feed[0].push(row('10.0', []));
  await assert.rejects(discover(), /0 installers/);
  data.feed[0].push(
    row(
      '10.0',
      Array.from({ length: 25 }, (_, i) => ({
        ...file,
        url: 'https://files.example/' + i + '.msi',
      })),
    ),
  );
  await assert.rejects(discover(), /25 installers/);
  assert.equal((await vendor.inspect('customer', vendorFeed)).preview.matches.length, 20);
  for (const feed of [
    [],
    {},
    [[{}]],
    [[row('2.0', [{ ...file, hash_url: undefined }])]],
    [[row('2.0', [{ ...file, url: undefined }])]],
  ]) {
    data.feed = feed;
    await assert.rejects(discover(), /missing|empty|No releases/);
  }
  data.feed = [[row('2.0')]];
  for (const hash of ['abc  app.msi', '', digest('sha512') + '  another.msi']) {
    data.hash = hash;
    await assert.rejects(discover(), /checksum/);
  }
  for (const body of ['<html>', '{']) {
    data.response = () => new Response(body);
    await assert.rejects(discover(), /valid JSON/);
  }
  data.response = () => new Response('[]', { headers: { 'content-length': 33554433 } });
  await assert.rejects(discover(), /size/);
});
test('installer mismatch and streamed overflow remove staged bytes', async (t) => {
  const { download, data, vendor, discover, dir } = fixture(t, { maxBytes: bytes.length });
  const a = await discover();
  for (const content of ['bad', bytes + 'x']) {
    data.installer = content;
    await assert.rejects(download(recipe, a), /checksum|size/);
    assert.deepEqual(await readdir(join(dir, 'private', 'installer-downloads')), []);
  }
});
const redirect = (location) => new Response(null, { status: 302, headers: { location } });
test('metadata and installer redirect boundaries, public names with private answers', async (t) => {
  const { download, data, vendor, discover } = fixture(t);
  const a = await discover();
  for (const target of [
    'http://files.example/a',
    'https://foreign.example/a',
    'https://10.0.0.1/a',
    'https://files.example/a?token=hidden',
    'https://files.example/loop',
  ]) {
    data.response = () => redirect(target);
    data.download = data.response;
    await assert.rejects(discover(), /approved host|redirect/);
    data.response = null;
    await assert.rejects(download(recipe, a), /approved host|redirect/);
  }
  vendor.resolve = async (host) =>
    host === 'files.example' ? [{ address: '192.168.0.1', family: 4 }] : resolve();
  data.response = () => redirect('https://files.example/list');
  await assert.rejects(discover(), /public addresses/);
  vendor.resolve = async () => [{ address: '::1', family: 6 }];
  await assert.rejects(discover(), /public addresses/);
});
for (const mode of ['broken', 'older'])
  test('worker keeps last release and starts no build on ' + mode + ' feed', async (t) => {
    const { store, worker, data, advance, now } = fixture(t);
    store.put('recipe', { ...recipeSchema.parse(recipe), id: 'tool', tenantId: 'customer' });
    const run = async (payload) => {
      const job = worker.queueDiscovery('customer', 'tool', payload, 'operator');
      await worker.run(job);
      return store.get('job', job.id);
    };
    const first = await run({});
    const good = store.get('release', 'customer:tool');
    assert.equal(good?.version, '9.6', first.error);
    data.feed = mode === 'broken' ? [] : [[row('9.5.9')]];
    const failed = await run({ buildAfterDiscovery: true });
    assert.match(failed.error || failed.message || '', /older|empty/);
    assert.deepEqual(store.get('release', good.id), good);
    store.put('subscription', { tenantId: 'customer', recipeId: 'tool', enabled: true });
    const scheduled = await run({ scheduled: true });
    assert.equal(scheduled.sourceReadFailed, true);
    assert.equal(scheduled.retry.refreshCatalogue, undefined);
    advance(Date.parse(scheduled.notBefore) - now());
    await worker.run(scheduled);
    assert.equal(store.get('sourceIssue', good.id, 'customer')?.lastGoodVersion, good.version);
    assert.ok(store.all('job').every((j) => j.kind === 'discover'));
  });
import { exportProfile, resolveProfile, serializePortable } from '../server/portable-profiles.js';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { tempDir } from './temp.js';
import { defaults } from '../server/domain.js';
import { upstreamFixture } from './upstream-fixture.js';
test('portable JSON and YAML preserve source rules', () => {
  for (const format of ['json', 'yaml']) {
    const doc = serializePortable(exportProfile(recipe), format);
    assert.deepEqual(resolveProfile(doc).vendorFeed, vendorFeed);
  }
});
test('worker passes a verified installer plan and removes it', async (t) => {
  const { worker, store, data } = fixture(t);
  store.put('tenant', { id: 'customer', settings: defaults });
  const r = store.put('recipe', { ...recipeSchema.parse(recipe), tenantId: 'customer' });
  let received;
  worker.runner = async (_root, action, payload) => {
    assert.equal(action, 'Build');
    received = payload.customSource;
    assert.equal(await readFile(join(received.root, '0.msi'), 'utf8'), bytes);
    return { signature: 'Valid' };
  };
  const job = worker.queueDiscovery('customer', r.id, { buildAfterDiscovery: true }, 'operator');
  await worker.run(job);
  const build = store.all('job', 'customer').find((j) => j.kind === 'build');
  assert.ok(build, store.get('job', job.id).error);
  await worker.run(build);
  assert.equal(store.get('job', build.id).status, 'succeeded', store.get('job', build.id).error);
  assert.equal(received.fingerprint, digest('sha256').toUpperCase());
  await assert.rejects(readdir(received.root), { code: 'ENOENT' });
  store.put('subscription', {
    tenantId: 'customer',
    recipeId: r.id,
    enabled: true,
    autoBuild: true,
  });
  const recheck = async () => {
    const check = worker.queueDiscovery('customer', r.id, { scheduled: true }, 'operator');
    await worker.run(check);
    assert.equal(store.get('job', check.id).status, 'succeeded', store.get('job', check.id).error);
    return store.all('job', 'customer').filter((j) => j.kind === 'build').length;
  };
  data.feed[0][0].date = '2099-12-01';
  assert.equal(await recheck(), 1, 'unrelated edits must not queue a build');
  for (const rows of [['9.6.0', '9.6'], ['9.6', '9.6.0'], ['9.6.0'], ['9.6']]) {
    data.feed = [rows.map((version) => row(version))];
    assert.equal(await recheck(), 1, 'equivalent versions must not queue a build');
  }
  data.hash = 'A'.repeat(128) + '  app.msi';
  assert.equal(await recheck(), 2, 'a different checksum needs a fresh build');
});
test('preview, profile editing and clone respect customer scope', async (t) => {
  const clock = upstreamFixture(),
    password = 'Vendor fixture password 2026';
  const c = createApplication({
    dataDir: tempDir('vendor-api-'),
    password,
    now: clock.now,
    runner: async () => ({ valid: true }),
    vendorOptions: {
      resolve,
      sleep: clock.sleep,
      fetch: async (url) =>
        url === vendorFeed.url
          ? Response.json([[{ ...row('1.2'), privateText: 'never return this' }]])
          : new Response(digest('sha512') + '  app.msi'),
    },
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body, token = csrf) => {
    const response = await fetch(base + path, {
      method,
      headers: { cookie, 'x-csrf-token': token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (username, password) => {
    const result = await api('/login', 'POST', { username, password });
    cookie = result.headers.get('set-cookie').split(';')[0];
    csrf = result.data.csrf;
  };
  c.store.put('tenant', { id: 'other', settings: defaults });
  for (const role of ['operator', 'viewer'])
    c.store.put('user', {
      id: role,
      name: role,
      role,
      tenantIds: ['local'],
      passwordHash: passwordHash(password),
    });
  const path = '/tenants/local/vendor/preview';
  assert.equal((await api(path, 'POST', { vendorFeed })).status, 401);
  await login('operator', password);
  assert.equal((await api(path, 'POST', { vendorFeed }, 'wrong')).status, 403);
  assert.equal((await api('/tenants/other/vendor/preview', 'POST', { vendorFeed })).status, 404);
  const preview = await api(path, 'POST', { vendorFeed });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.version, '1.2');
  assert.ok(!JSON.stringify(preview.data).includes('never return this'));
  const refused = await api('/tenants/local/recipes', 'POST', {
    ...recipe,
    vendorFeed: { ...vendorFeed, url: vendorFeed.url + '?channel=public;token=refused-marker' },
  });
  assert.equal(refused.status, 400);
  assert.ok(
    !JSON.stringify([
      refused.data,
      c.store.all('recipe'),
      c.store.db.prepare('select * from audit').all(),
    ]).includes('refused-marker'),
  );
  const saved = await api('/tenants/local/recipes', 'POST', recipe);
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  const profile = '/tenants/local/recipes/' + saved.data.id;
  const copy = await api(profile + '/clone', 'POST', { profileName: 'Other' });
  assert.equal(copy.status, 201);
  assert.deepEqual(copy.data.vendorFeed, vendorFeed);
  const edited = await api(profile, 'PUT', { ...recipe, name: 'Edited' });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.deepEqual(edited.data.vendorFeed, vendorFeed);
  assert.equal(
    (
      await api('/tenants/other/recipes/' + saved.data.id + '/clone', 'POST', {
        profileName: 'Hidden',
      })
    ).status,
    404,
  );
  for (let n = 1; n < 10; n++) assert.equal((await api(path, 'POST', { vendorFeed })).status, 200);
  const limited = await api(path, 'POST', { vendorFeed });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  clock.advance(60001);
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  c.vendor.fetch = async (_url, { signal }) => {
    started.resolve(signal);
    return finish.promise;
  };
  const browser = new AbortController();
  const pending = fetch(base + path, {
    method: 'POST',
    headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ vendorFeed }),
    signal: browser.signal,
  });
  await started.promise;
  const busy = await api(path, 'POST', { vendorFeed });
  assert.equal(busy.status, 429);
  assert.ok(Number(busy.headers.get('retry-after')) > 0);
  browser.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const stillBusy = await api(path, 'POST', { vendorFeed });
  assert.equal(stillBusy.status, 429);
  assert.equal((await started.promise).aborted, false);
  finish.resolve(Response.json([]));
  await c.vendor.client('local', 'feed.example').state('feed.example').tail;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(c.vendor.previews.get('local').active, false);
  await login('viewer', password);
  assert.equal((await api(path, 'POST', { vendorFeed })).status, 403);
});
test('Windows wildcard excludes ZIP beside MSI, explains wrong types and refuses unsafe names', async (t) => {
  const { vendor, data } = fixture(t);
  const f = { ...vendorFeed, fileWhere: [{ field: 'title', pattern: 'Windows*' }] };
  const zip = { title: 'Windows archive', url: 'https://files.example/app.zip' };
  data.feed = [[row('2.0', [zip, file])]];
  assert.equal((await vendor.inspect('customer', f)).preview.name, 'app.msi');
  data.feed = [[row('2.0', [zip])]];
  assert.match((await vendor.inspect('customer', f)).preview.message, /different installer type/);
  await assert.rejects(
    vendor.discover('customer', { ...recipe, vendorFeed: f }),
    /0 installers.*different installer type/,
  );
  data.feed = [[row('2.0', [file, { ...zip, url: 'https://files.example/bad%2Fname.zip' }])]];
  await assert.rejects(vendor.inspect('customer', f), /unsafe/);
});
test('release or URL changes stop before download and a missing newest MSI never falls back', async (t) => {
  const { download, vendor, data, discover } = fixture(t);
  const original = await discover();
  data.feed[0].push(row('9.6.1'));
  await assert.rejects(download(recipe, original), /changed/);
  const latest = await discover();
  data.feed[0].at(-1).package = [{ ...file, url: file.url + '?channel=public' }];
  await assert.rejects(download(recipe, latest), /changed/);
  assert.equal(data.requests.filter((u) => u.includes('.msi')).length, 0);
  const updated = await discover();
  assert.equal(updated.uri, file.url);
  data.download = () => new Response(null, { status: 404 });
  await assert.rejects(
    download(recipe, updated),
    (e) => e.httpStatus === 404 && !e.message.includes('?'),
  );
  assert.equal(data.requests.filter((u) => u.includes('.msi')).length, 1);
});
test('checksum size, redirects, holds and mixed DNS answers fail before installation', async (t) => {
  const { vendor, data, discover } = fixture(t);
  data.hash = 'x'.repeat(65537);
  await assert.rejects(discover(), /size/);
  const original = vendor.fetch;
  vendor.fetch = async (url, ...args) =>
    url === file.hash_url ? redirect('https://feed.example/hash') : original(url, ...args);
  await assert.rejects(discover(), /approved host/);
  vendor.resolve = async () => [...(await resolve()), { address: '169.254.2.3', family: 4 }];
  await assert.rejects(discover(), /public addresses/);
  const count = data.requests.length;
  vendor.client('customer', 'feed.example').hold('feed.example', 60000);
  await assert.rejects(discover(), { code: 'UPSTREAM_ON_HOLD' });
  assert.equal(data.requests.length, count);
  assert.equal(vendor.client('customer', 'feed.example').inflight.size, 0);
});
test('no checksum requires signature and EXE preview limits the newest list', async (t) => {
  const { vendor, data, download } = fixture(t);
  const noHash = {
    ...recipe,
    vendorFeed: {
      ...vendorFeed,
      checksum: undefined,
      installerType: 'exe',
      fileWhere: [{ field: 'title', pattern: 'Windows ?64' }],
    },
  };
  data.feed = [
    Array.from({ length: 15 }, (_, i) =>
      row('1.' + i, [{ title: 'Windows x64', url: 'https://files.example/setup.exe' }]),
    ),
  ];
  await assert.rejects(vendor.discover('customer', noHash), /publisher signature/);
  const r = recipeSchema.parse({ ...noHash, requireSignature: true });
  const release = await vendor.discover('customer', r);
  assert.equal(release.version, '1.14');
  const media = await download(r, release);
  assert.equal(media.plan.fingerprint, digest('sha256').toUpperCase());
  await media.cleanup();
  const { preview } = await vendor.inspect('customer', r.vendorFeed);
  assert.equal(preview.versions.length, 10);
  assert.equal(preview.checksum, null);
  assert.equal(preview.read, 15);
});
import { mkdir, writeFile, symlink } from 'node:fs/promises';
test('equal version spellings share one identity across reordering and replacement', async (t) => {
  const { data, discover, vendor } = fixture(t);
  data.feed = [[row('9.6.0'), row('9.6')]];
  const original = await discover();
  for (const versions of [['9.6', '9.6.0'], ['9.6'], ['9.6.0'], ['v09.006.0.00']]) {
    data.feed = [versions.map((v) => row(v))];
    assert.deepEqual(await discover(), original);
    assert.equal((await vendor.inspect('customer', vendorFeed)).preview.versions.length, 1);
  }
  data.feed = [[row('9.6'), row('9.6.0', [{ ...file, url: 'https://files.example/another.msi' }])]];
  await assert.rejects(discover(), /2 installers/);
});
test('metadata rejects compressed and incorrectly sized responses', async (t) => {
  const { data, discover } = fixture(t);
  for (const headers of [
    { 'content-length': '1' },
    { 'content-length': '10000' },
    { 'content-encoding': 'gzip' },
  ]) {
    data.response = () => Response.json(data.feed, { headers });
    await assert.rejects(discover(), /size|encoding|compressed/i);
  }
});
test('portable profiles reject credential-like feed parameters and token paths', () => {
  for (const suffix of [
    '?channel%3Bsas=hidden',
    '?channel%3Bpat=hidden',
    '?channel=stable;token=hidden',
    '?client_assertion=hidden',
    '?channel=%67hp_1234567890123456789012345',
    '/%67hp_1234567890123456789012345',
    '?sas=hidden',
    '?pat=hidden',
    '?passphrase=hidden',
    '?%61pi_key=hidden',
    '/tokens/hidden',
  ]) {
    const url = vendorFeed.url + suffix;
    const profile = exportProfile(recipe);
    profile.spec.recipe.vendorFeed.url = url;
    assert.throws(() => resolveProfile(JSON.stringify(profile)));
    assert.throws(() => exportProfile({ ...recipe, vendorFeed: { ...vendorFeed, url } }));
  }
});
test('compressed installer responses never reach staging', async (t) => {
  const { download, vendor, data, discover } = fixture(t);
  const release = await discover();
  data.download = () => new Response(bytes, { headers: { 'content-encoding': 'gzip' } });
  await assert.rejects(download(recipe, release), /encoding|compressed/i);
});
import { inspect } from 'node:util';
import { classifySourceFailure } from '../server/source-failures.js';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
test('recovery leaves mixed directories and links alone', async (t) => {
  const { dir, worker, download, discover } = fixture(t);
  const root = join(dir, 'private', 'installer-downloads');
  const mixed = randomUUID(),
    outside = join(dir, 'outside');
  await mkdir(join(root, mixed), { recursive: true });
  await writeFile(join(root, mixed, '0.exe'), 'keep');
  await writeFile(join(root, mixed, 'note.txt'), 'keep');
  await mkdir(outside);
  await writeFile(join(outside, '0.msi'), 'keep');
  await symlink(outside, join(root, randomUUID()), 'junction');
  worker.installerDownloads.recover();
  for (const path of [join(root, mixed, '0.exe'), join(outside, '0.msi')])
    assert.equal(await readFile(path, 'utf8'), 'keep');
  worker.installerDownloads.dataDir = join(dir, 'linked');
  await mkdir(join(dir, 'linked'));
  await symlink(outside, join(dir, 'linked', 'private'), 'junction');
  await assert.rejects(download(recipe, await discover()), { code: 'UNSAFE_INSTALLER_STAGING' });
});
test('failed reads keep query strings out of error causes, worker evidence and audit', async (t) => {
  const { data, discover, worker, store } = fixture(t);
  const marker = 'query-marker-private';
  data.response = () => {
    throw Error('read https://feed.example/list?channel=' + marker);
  };
  await assert.rejects(discover(), (e) => !inspect(e, { depth: 10 }).includes(marker));
  data.response = () => redirect('https://files.example/other?token=' + marker);
  store.put('recipe', { ...recipeSchema.parse(recipe), id: 'tool', tenantId: 'customer' });
  const job = worker.queueDiscovery('customer', 'tool', {}, 'operator');
  await worker.run(job);
  const records = [
    store.all('job'),
    store.all('sourceIssue'),
    store.db.prepare('select * from audit').all(),
  ];
  assert.ok(!JSON.stringify(records).includes(marker));
});
test('the HTTPS socket uses the checked answer and rechecks DNS after redirect', async (t) => {
  let lookups = 0,
    requests = 0;
  const { discover } = fixture(t, {
    fetch: undefined,
    resolve: async () => (++lookups === 1 ? resolve() : [{ address: '127.0.0.1', family: 4 }]),
    request: (url, options, reply) => {
      requests++;
      assert.equal(options.agent, false);
      options.lookup(new URL(url).hostname, {}, (err, ip) => {
        assert.ifError(err);
        assert.equal(ip, '8.8.8.8');
      });
      const req = new EventEmitter();
      req.end = () =>
        reply(
          Object.assign(Readable.from([]), { statusCode: 302, headers: { location: '/redirect' } }),
        );
      return req;
    },
  });
  await assert.rejects(discover(), /public addresses/);
  assert.equal(lookups, 2);
  assert.equal(requests, 1);
});
test('endless metadata and installer streams are cancelled at their byte limits', async (t) => {
  const { download, data, vendor, discover } = fixture(t, { maxBytes: 100 });
  const release = await discover();
  let cancelled = 0;
  const endless = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
        cancel() {
          cancelled++;
        },
      }),
    );
  data.download = endless;
  await assert.rejects(download(recipe, release), /size/);
  data.response = endless;
  await assert.rejects(discover(), /size/);
  assert.equal(cancelled, 2);
});
test('a stalled HTTPS body is destroyed when the metadata deadline expires', async (t) => {
  let stalls = 0;
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, 60000);
    const controller = new AbortController();
    setImmediate(() => controller.abort(new DOMException('Deadline', 'TimeoutError')));
    return controller.signal;
  });
  const { discover } = fixture(t, {
    fetch: undefined,
    request: (_url, _options, reply) => {
      const req = new EventEmitter();
      req.end = () => {
        const body = new Readable({ read() {} });
        const timer = setTimeout(() => body.push(null), 100);
        body.on('close', () => {
          clearTimeout(timer);
          if (body.errored) stalls++;
        });
        reply(Object.assign(body, { statusCode: 200, headers: {} }));
      };
      return req;
    },
  });
  await assert.rejects(
    discover(),
    (e) => /timed out/.test(e.message) && classifySourceFailure(e).retryable,
  );
  assert.equal(stalls, 3);
});
test('restart interrupts a vendor build, removes its staged media and allows a fresh build', async (t) => {
  const { worker, store, now, vendor } = fixture(t);
  const dir = tempDir('vendor-restart-'),
    database = join(dir, 'db.sqlite');
  const r = store.put('recipe', { ...recipeSchema.parse(recipe), tenantId: 'customer' });
  const check = worker.queueDiscovery('customer', r.id, { buildAfterDiscovery: true }, 'operator');
  await worker.run(check);
  const build = store.all('job', 'customer').find((j) => j.kind === 'build');
  const root = join(dir, 'private', 'installer-downloads', build.id);
  // Capture exactly what survives a hard stop, before the runner returns and cleanup runs.
  worker.runner = async (_root, action, payload) => {
    assert.equal(action, 'Build');
    store.db.prepare('VACUUM INTO ?').run(database);
    await mkdir(root, { recursive: true });
    await copyFile(join(payload.customSource.root, '0.msi'), join(root, '0.msi'));
    return { signature: 'Valid' };
  };
  await worker.run(build);
  assert.equal(store.get('job', build.id).status, 'succeeded', store.get('job', build.id).error);
  const reopened = new Store(database, { now });
  t.after(() => reopened.close());
  const restarted = new Worker(
    reopened,
    {},
    worker.root,
    dir,
    async (_root, action, payload) => {
      assert.equal(action, 'Build');
      assert.equal(await readFile(join(payload.customSource.root, '0.msi'), 'utf8'), bytes);
      return { signature: 'Valid' };
    },
    { now },
  );
  restarted.vendor = new VendorFeed(reopened, { now, resolve, fetch: vendor.fetch });
  Object.assign(restarted.installerDownloads, {
    resolve,
    request: worker.installerDownloads.request,
    storage: new SourceStorage(reopened, dir, fixtureDisk()),
  });
  assert.equal(reopened.get('job', build.id).status, 'running');
  assert.equal(await readFile(join(root, '0.msi'), 'utf8'), bytes);
  restarted.recover();
  assert.equal(reopened.get('job', build.id).status, 'interrupted');
  await assert.rejects(readdir(root), { code: 'ENOENT' });
  const retry = restarted.enqueue('build', 'customer', build.payload, 'operator');
  await restarted.run(retry);
  assert.equal(
    reopened.get('job', retry.id).status,
    'succeeded',
    reopened.get('job', retry.id).error,
  );
  assert.deepEqual(await readdir(join(dir, 'private', 'installer-downloads')), []);
});
test('a vendor hold only affects its customer and origin', async (t) => {
  const { vendor, data, discover, worker } = fixture(t);
  data.response = () => new Response('', { status: 429, headers: { 'retry-after': '120' } });
  await assert.rejects(discover());
  data.response = null;
  assert.equal((await vendor.discover('other', recipe)).version, '9.6');
  await assert.rejects(discover(), { code: 'UPSTREAM_ON_HOLD' });
  assert.equal(worker.upstream.holdUntil('feed.example'), null);
  for (let n = 0; n < 300; n++) vendor.client('customer', n + '.example');
  assert.equal(vendor.clients.size, 256);
});
test('installer TLS failures retain their classification without native error text', async (t) => {
  const { data, download, discover } = fixture(t);
  data.failure = Object.assign(Error('https://files.example/app.msi?channel=private-marker'), {
    code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  });
  await assert.rejects(download(recipe, await discover()), (e) => {
    assert.equal(classifySourceFailure(e).retryable, false);
    assert.ok(!inspect(e, { depth: 10 }).includes('private-marker'));
    return true;
  });
});
for (const phase of ['discover', 'build after discovery', 'recheck', 'installer'])
  for (const action of ['cancel', 'stop'])
    test(action + ' during vendor ' + phase, { timeout: 15000 }, async (t) => {
      const { worker, store, data, dir, vendor } = fixture(t);
      const r = store.put('recipe', { ...recipeSchema.parse(recipe), tenantId: 'customer' });
      let active = worker.queueDiscovery(
        'customer',
        r.id,
        phase === 'discover' ? { scheduled: true } : { buildAfterDiscovery: true },
        'operator',
      );
      if (['recheck', 'installer'].includes(phase)) {
        await worker.run(active);
        active = store.all('job', 'customer').find((j) => j.kind === 'build');
      }
      const ready = Promise.withResolvers(),
        finish = Promise.withResolvers();
      let aborted = false;
      if (phase === 'installer') {
        data.download = () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array([1]));
              },
              pull() {
                ready.resolve();
              },
              cancel() {
                aborted = true;
              },
            }),
          );
      } else {
        const original = vendor.fetch;
        vendor.fetch = async (url, init, pinned) => {
          if (phase === 'build after discovery' && url === vendorFeed.url)
            return original(url, init, pinned);
          ready.resolve(init.signal);
          return finish.promise;
        };
      }
      const snapshot = () =>
        JSON.stringify([
          store.get('job', active.id),
          store.all('sourceIssue'),
          store.db.prepare('select * from audit').all(),
        ]);
      const running = worker.run(active);
      const wire = await ready.promise;
      const before = snapshot();
      if (action === 'stop') worker.stop();
      else store.put('job', { ...store.get('job', active.id), status: 'cancelled' });
      await running;
      if (phase === 'installer') {
        assert.equal(aborted, true);
        assert.deepEqual(await readdir(join(dir, 'private', 'installer-downloads')), []);
      } else {
        finish.resolve(new Response('', { status: 404 }));
        assert.equal(wire.aborted, false);
        await Promise.all(
          [...vendor.clients.values()].flatMap((client) =>
            [...client.origins.values()].map((state) => state.tail),
          ),
        );
      }
      if (action === 'cancel') assert.equal(store.get('job', active.id).status, 'cancelled');
      else {
        assert.equal(snapshot(), before);
        worker.recover();
        const recovered = store.get('job', active.id);
        assert.equal(recovered.status, phase === 'discover' ? 'queued' : 'interrupted');
        if (phase === 'discover') assert.equal(recovered.retry.restartRequeues, 1);
      }
    });
for (const failures of [0, 4])
  for (const phase of ['queued', 'streaming'])
    test(
      'detaching a ' +
        phase +
        ' reader preserves ' +
        failures +
        ' previous failures until the read finishes',
      async (t) => {
        const { vendor, advance, now } = fixture(t);
        const client = vendor.client('customer', 'feed.example'),
          state = client.state('feed.example');
        const waiting = Promise.withResolvers(),
          resume = Promise.withResolvers(),
          streaming = Promise.withResolvers();
        const starts = [];
        state.failures = failures;
        if (phase === 'queued') state.lastStart = now();
        client.sleep = async (ms) => {
          waiting.resolve();
          await resume.promise;
          advance(ms);
        };
        vendor.fetch = async (url, { signal }) => {
          starts.push(now());
          if (starts.length > 1) return new Response('second');
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode('first'));
                signal.addEventListener('abort', () => c.error(signal.reason));
              },
              pull(c) {
                streaming.resolve({ c, signal });
              },
            }),
          );
        };
        const controller = new AbortController(),
          url = new URL(vendorFeed.url);
        const pending = vendor.sharedRead('customer', url, false, controller.signal);
        await (phase === 'queued' ? waiting : streaming).promise;
        controller.abort();
        await assert.rejects(pending, { name: 'AbortError' });
        for (let n = 0; n < 256; n++) vendor.client('customer', n + '.example');
        assert.equal(vendor.client('customer', 'feed.example'), client);
        const next = vendor.sharedRead('customer', new URL('/next', url), false);
        resume.resolve();
        const { c, signal } = await streaming.promise;
        assert.equal(signal.aborted, false);
        assert.equal(state.failures, failures);
        assert.equal(state.open, 0);
        c.close();
        assert.equal((await next).body, 'second');
        assert.deepEqual(starts, [now() - 2000, now()]);
        assert.equal(state.open, 0);
        assert.equal(state.failures, 0);
      },
    );
test('a second reader still receives the shared feed after the first detaches', async (t) => {
  const ready = Promise.withResolvers(),
    response = Promise.withResolvers();
  let requests = 0,
    wire;
  const { vendor } = fixture(t, {
    fetch: async (url, { signal }) => {
      if (url === file.hash_url) return new Response(digest('sha512'));
      wire = signal;
      requests++;
      ready.resolve();
      return response.promise;
    },
  });
  const controller = new AbortController();
  const first = vendor.discover('customer', recipe, controller.signal);
  const second = vendor.discover('customer', recipe);
  await ready.promise;
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(wire.aborted, false);
  response.resolve(Response.json([[row('1.0')]]));
  assert.equal((await second).version, '1.0');
  assert.equal(requests, 1);
});
