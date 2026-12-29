import test from 'node:test';
import { windowsTest } from './powershell.js';
import assert from 'node:assert/strict';
import { writeFile, appendFile, readFile, mkdir, cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { recipeSchema, defaults } from '../server/domain.js';
import { spawnSync } from 'node:child_process';
import { CustomSources, customPath, customFingerprint } from '../server/custom-sources.js';
import {
  customSourcesFixture,
  customManifest,
  fillCustomUpload,
  customHash,
} from './custom-sources-fixture.js';
import { profileFixture } from './profile-fixture.js';
import { passwordHash } from '../server/security.js';
import vm from 'node:vm';

test('deletion ignores historical references but protects live publications and active jobs through builds', (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  const tenantId = 'lab';
  f.store.put('customSourceVersion', { id: 'media', tenantId, version: '1', files: [] });
  const build = f.store.put('build', {
    id: 'build',
    tenantId,
    recipe: { customSourceVersionId: 'media' },
  });
  f.store.put('recipe', { id: 'profile', tenantId, customSourceVersionId: 'media' });
  const publication = f.store.put('publication', {
    id: 'publication',
    tenantId,
    appId: 'app',
    buildId: build.id,
  });
  const job = f.store.put('job', {
    id: 'job',
    tenantId,
    status: 'queued',
    payload: { buildId: build.id },
  });
  const blockers = () => f.sources.deletionPreview(tenantId, 'media').blockers.map((row) => row.id);
  assert.deepEqual(blockers().sort(), ['job', 'publication']);
  f.store.put('publication', { ...publication, deletedAt: '2026-01-01T00:00:00Z' });
  f.store.put('job', { ...job, status: 'succeeded' });
  assert.deepEqual(blockers(), []);
  f.store.put('job', {
    id: 'publication-job',
    tenantId,
    kind: 'assign',
    status: 'running',
    payload: { publicationId: publication.id },
  });
  f.store.put('job', {
    id: 'discovery-job',
    tenantId,
    kind: 'discover',
    status: 'queued',
    payload: { recipeId: 'profile' },
  });
  f.store.put('job', {
    id: 'direct-job',
    tenantId,
    kind: 'build',
    status: 'queued',
    payload: { release: { customSourceVersionId: 'media' } },
  });
  f.store.put('job', {
    id: 'foreign-job',
    tenantId: 'another',
    kind: 'build',
    status: 'running',
    payload: { release: { customSourceVersionId: 'media' } },
  });
  assert.deepEqual(blockers(), ['direct-job', 'discovery-job', 'publication-job']);
  for (const id of blockers()) f.store.put('job', { ...f.store.get('job', id), status: 'failed' });
  assert.deepEqual(blockers(), []);
});

test('custom upload resumes durable offsets after restart and an uncommitted disk write', async (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  const s = f.sources.save('lab', { name: 'Scripts', mode: 'script' }, 'tester'),
    files = {
      'scripts/install.ps1': 'Write-Output "install"',
      'scripts/uninstall.ps1': 'Write-Output "remove"',
    },
    input = customManifest(files, {
      entryPoints: { install: 'scripts/install.ps1', uninstall: 'scripts/uninstall.ps1' },
    });
  let u = await f.sources.begin('lab', s.id, input, 'tester');
  await f.sources.chunk(
    'lab',
    u.id,
    0,
    0,
    Buffer.from(files['scripts/install.ps1']).subarray(0, 5),
  );
  await appendFile(f.sources.path(u, 0), 'uncommitted');
  const restarted = new CustomSources(f.store, '.', f.dataDir, { disk: f.sources.storage.disk });
  u = restarted.upload('lab', u.id);
  assert.equal(u.files[0].received, 5);
  await assert.rejects(restarted.chunk('lab', u.id, 0, 0, Buffer.from('x')), /offset/);
  const v = await fillCustomUpload(restarted, u, files);
  assert.equal(v.status, 'ready');
  assert.equal(await readFile(restarted.path(u, 0), 'utf8'), files['scripts/install.ps1']);
  assert.equal(f.calls.length, 0);
});
test('nested installer files and transforms retain exact fingerprint and version history', async (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  const s = f.sources.save('lab', { name: 'MSI', mode: 'installer' }, 'tester'),
    files = {
      'media/setup.msi': 'fixture MSI',
      'media/custom.mst': 'fixture transform',
      'media/config/config.xml': '<config/>',
    };
  const u = await f.sources.begin(
      'lab',
      s.id,
      customManifest(files, { primaryPath: 'media/setup.msi', transforms: ['media/custom.mst'] }),
      'tester',
    ),
    v = await fillCustomUpload(f.sources, u, files),
    r = { source: 'custom', customSourceId: s.id, customSourceVersionId: v.id };
  const release = f.sources.discover('lab', r),
    resolved = await f.sources.resolveBuild('lab', r, release);
  assert.deepEqual(resolved.transforms, ['media/custom.mst']);
  assert.equal(resolved.files[0].storageName, '0.msi');
  assert.equal(v.fingerprint, customFingerprint(v));
  const u2 = await f.sources.begin(
    'lab',
    s.id,
    customManifest(
      { ...files, 'media/config/config.xml': '<changed/>' },
      { version: '2.0', primaryPath: 'media/setup.msi' },
    ),
    'tester',
  );
  const v2 = await fillCustomUpload(f.sources, u2, {
    ...files,
    'media/config/config.xml': '<changed/>',
  });
  assert.notEqual(v.fingerprint, v2.fingerprint);
  assert.equal(f.sources.view('lab').versions.length, 2);
});
test('custom path and archive rejection prevents ZIP slip and Windows ambiguities', async (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  for (const p of [
    '../setup.exe',
    '/abs.exe',
    'a/../b.exe',
    'C:/setup.exe',
    'a\\b.exe',
    'NUL.exe',
    'a/file:ads',
    'a./b',
    'a//b',
    'a/CON',
  ])
    assert.throws(() => customPath(p));
  assert.equal(customPath('folder name/config.mst'), 'folder name/config.mst');
  const s = f.sources.save('lab', { name: 'Archives', mode: 'installer' }, 'tester');
  await assert.rejects(
    f.sources.begin(
      'lab',
      s.id,
      customManifest({ 'bad.zip': 'not even a ZIP' }, { primaryPath: 'bad.zip' }),
      'tester',
    ),
    /Archives are not accepted/,
  );
  await assert.rejects(
    f.sources.begin(
      'lab',
      s.id,
      customManifest({ 'a.msi': '1', 'A.msi': '2' }, { primaryPath: 'a.msi' }),
      'tester',
    ),
    /Duplicate/,
  );
});
test('private customer content cannot be selected or fetched by another tenant', async (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  const s = f.sources.save('lab', { name: 'Secret', mode: 'installer' }, 'tester'),
    u = await f.sources.begin(
      'lab',
      s.id,
      customManifest({ 'setup.exe': 'MZfixture' }, { primaryPath: 'setup.exe' }),
      'tester',
    );
  assert.throws(() => f.sources.upload('other', u.id), /not found/);
  await assert.rejects(f.sources.chunk('other', u.id, 0, 0, Buffer.from('x')), /not found/);
  assert.throws(
    () => f.sources.discover('other', { customSourceId: s.id, customSourceVersionId: u.id }),
    /not found/,
  );
  assert.deepEqual(f.sources.view('other').sources, []);
  assert.ok(!JSON.stringify(f.sources.view('lab')).includes(f.dataDir));
});
test('modified bytes and stored metadata fail build fingerprint validation', async (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  const s = f.sources.save('lab', { name: 'Integrity', mode: 'installer' }, 'tester'),
    files = { 'setup.exe': 'MZgood' };
  const u = await f.sources.begin(
      'lab',
      s.id,
      customManifest(files, { primaryPath: 'setup.exe' }),
      'tester',
    ),
    v = await fillCustomUpload(f.sources, u, files),
    r = { customSourceId: s.id, customSourceVersionId: v.id },
    release = f.sources.discover('lab', r);
  await writeFile(f.sources.path(u, 0), 'MZevil');
  await assert.rejects(f.sources.resolveBuild('lab', r, release), /bytes changed/);
  await writeFile(f.sources.path(u, 0), files['setup.exe']);
  f.store.put('customSourceVersion', { ...v, version: '9.0' });
  await assert.rejects(f.sources.resolveBuild('lab', r, release), /fingerprint changed/);
});
test('incomplete, excessive and incorrect hash uploads are rejected without verification', async (t) => {
  const f = customSourcesFixture({ maxTenantBytes: 10, maxUploadBytes: 8 });
  t.after(f.close);
  const s = f.sources.save('lab', { name: 'Quota', mode: 'installer' }, 'tester');
  await assert.rejects(
    f.sources.begin(
      'lab',
      s.id,
      customManifest({ 'setup.exe': '123456789' }, { primaryPath: 'setup.exe' }),
      'tester',
    ),
    /quota/,
  );
  const u = await f.sources.begin(
    'lab',
    s.id,
    customManifest({ 'setup.exe': '123456' }, { primaryPath: 'setup.exe' }),
    'tester',
  );
  await assert.rejects(
    f.sources.begin(
      'lab',
      s.id,
      customManifest({ 'setup.exe': '123456' }, { primaryPath: 'setup.exe' }),
      'tester',
    ),
    /quota/,
  );
  await assert.rejects(f.sources.commit('lab', u.id, 'tester'), /Finish/);
  await f.sources.chunk('lab', u.id, 0, 0, Buffer.from('654321'));
  await assert.rejects(f.sources.commit('lab', u.id, 'tester'), /integrity/);
  assert.equal(f.calls.length, 0);
});
test('script-only packages require PowerShell entry points and custom detection', async (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  const s = f.sources.save('lab', { name: 'Script', mode: 'script' }, 'tester');
  await assert.rejects(
    f.sources.begin(
      'lab',
      s.id,
      customManifest(
        { 'install.cmd': 'echo hello' },
        { entryPoints: { install: 'install.cmd', uninstall: 'install.cmd' } },
      ),
      'tester',
    ),
    /PowerShell/,
  );
  const files = { 'install.ps1': 'Write-Output 1', 'remove.ps1': 'Write-Output 0' },
    u = await f.sources.begin(
      'lab',
      s.id,
      customManifest(files, { entryPoints: { install: 'install.ps1', uninstall: 'remove.ps1' } }),
      'tester',
    ),
    v = await fillCustomUpload(f.sources, u, files),
    r = { customSourceId: s.id, customSourceVersionId: v.id };
  assert.throws(() => f.sources.discover('lab', r), /custom detection/);
  assert.equal(
    f.sources.discover('lab', {
      ...r,
      detectionMode: 'custom',
      detectionScript: 'Write-Output "found"',
      iconSource: 'url',
    }).type,
    'script',
  );
});
test('licensed binaries require independent maintained hash, exact version and matching signer', async (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  const recipe = f.store.put('recipe', {
      id: 'maintained',
      tenantId: 'lab',
      name: 'Vendor',
      source: 'manual',
      requireSignature: true,
      signerPattern: '*Fixture Vendor*',
    }),
    s = f.sources.save(
      'lab',
      { name: 'Licensed', mode: 'licensed', maintainedRecipeId: recipe.id },
      'tester',
    ),
    files = { 'setup.exe': 'MZlicensed' };
  await assert.rejects(
    f.sources.begin('lab', s.id, customManifest(files, { primaryPath: 'setup.exe' }), 'tester'),
    /Discover a maintained/,
  );
  f.store.put('release', {
    id: 'lab:maintained',
    tenantId: 'lab',
    version: '1.0',
    sha256: customHash('wrong'),
  });
  await assert.rejects(
    f.sources.begin('lab', s.id, customManifest(files, { primaryPath: 'setup.exe' }), 'tester'),
    /hash does not match/,
  );
  f.store.put('release', {
    id: 'lab:maintained',
    tenantId: 'lab',
    version: '1.0',
    sha256: customHash(files['setup.exe']),
  });
  const u = await f.sources.begin(
    'lab',
    s.id,
    customManifest(files, { primaryPath: 'setup.exe' }),
    'tester',
  );
  await fillCustomUpload(f.sources, u, files);
  assert.equal(f.calls[0].payload.requireSignature, true);
  assert.equal(f.sources.view('lab').licensedReadiness[0].status, 'ready');
  f.store.put('release', {
    id: 'lab:maintained',
    tenantId: 'lab',
    version: '2.0',
    sha256: customHash('new version'),
  });
  assert.equal(f.sources.view('lab').licensedReadiness[0].status, 'awaiting-customer-binary');
});
test('licensed bundle uploads keep the filename and forward the maintained architecture', async (t) => {
  const f = customSourcesFixture({ now: () => Date.UTC(2026, 10, 30) });
  const inspect = f.sources.runner;
  f.sources.runner = async (...args) => ({ ...(await inspect(...args)), packageFormat: 'bundle' });
  t.after(f.close);
  const recipe = f.store.put('recipe', {
    id: 'maintained',
    tenantId: 'lab',
    name: 'Vendor',
    source: 'manual',
    architecture: 'arm64',
    requireSignature: true,
    signerPattern: '*Fixture Vendor*',
  });
  const source = f.sources.save(
    'lab',
    { name: 'Licensed', mode: 'licensed', maintainedRecipeId: recipe.id },
    'tester',
  );
  for (const [type, extension] of [
    ['msix', 'msixbundle'],
    ['appx', 'appxbundle'],
    ['msix', 'msix'],
  ]) {
    const primaryPath = 'installer.' + extension;
    const files = { [primaryPath]: 'fixture bundle ' + type };
    f.store.put('release', {
      id: 'lab:maintained',
      tenantId: 'lab',
      version: '1.0',
      sha256: customHash(files[primaryPath]),
    });
    const upload = await f.sources.begin(
      'lab',
      source.id,
      customManifest(files, { primaryPath }),
      'tester',
    );
    const version = await fillCustomUpload(f.sources, upload, files);
    const { payload } = f.calls.at(-1);
    assert.equal(payload.type, type);
    assert.equal(payload.architecture, 'arm64');
    assert.equal(payload.requireSignature, true);
    assert.ok(payload.path.endsWith('.' + extension));
    assert.equal(version.primaryPath, primaryPath);
    const release = f.sources.discover('lab', {
      source: 'custom',
      customSourceId: source.id,
      customSourceVersionId: version.id,
      architecture: 'arm64',
    });
    assert.equal(release.type, type);
    assert.equal(release.packageFormat, 'bundle');
    const pinned = {
      ...recipe,
      id: 'existing-profile',
      source: 'custom',
      filters: { packageFormat: 'standalone' },
      customSourceId: source.id,
      customSourceVersionId: version.id,
    };
    assert.throws(() => f.sources.discover('lab', pinned), { code: 'PACKAGE_FORMAT_CHANGED' });
    assert.equal(
      f.sources.discover('lab', {
        ...pinned,
        id: 'new-profile',
        filters: { packageFormat: 'bundle' },
      }).packageFormat,
      'bundle',
    );
  }
});
test('licensed verification rejects a correct hash with an invalid publisher', async (t) => {
  const f = customSourcesFixture({
    runner: async (_root, _action, p) => ({
      version: p.expectedVersion,
      sha256: customHash('MZlicensed'),
      signature: 'Valid',
      publisherMatches: false,
    }),
  });
  t.after(f.close);
  f.store.put('recipe', {
    id: 'maintained',
    tenantId: 'lab',
    name: 'Vendor',
    source: 'manual',
    requireSignature: true,
    signerPattern: '*Fixture Vendor*',
  });
  f.store.put('release', {
    id: 'lab:maintained',
    tenantId: 'lab',
    version: '1.0',
    sha256: customHash('MZlicensed'),
  });
  const s = f.sources.save(
      'lab',
      { name: 'Licensed', mode: 'licensed', maintainedRecipeId: 'maintained' },
      'tester',
    ),
    u = await f.sources.begin(
      'lab',
      s.id,
      customManifest({ 'setup.exe': 'MZlicensed' }, { primaryPath: 'setup.exe' }),
      'tester',
    );
  await assert.rejects(fillCustomUpload(f.sources, u, { 'setup.exe': 'MZlicensed' }), /signature/);
  assert.equal(f.sources.view('lab').versions.length, 0);
});
test('abandoned staging cleanup leaves verified source versions intact', async (t) => {
  let now = 1000;
  const f = customSourcesFixture({ now: () => now, staleMs: 100 });
  t.after(f.close);
  const s = f.sources.save('lab', { name: 'Cleanup', mode: 'installer' }, 'tester'),
    files = { 'setup.exe': 'MZvalid' },
    u = await f.sources.begin(
      'lab',
      s.id,
      customManifest(files, { primaryPath: 'setup.exe' }),
      'tester',
    );
  await fillCustomUpload(f.sources, u, files);
  const abandoned = await f.sources.begin(
    'lab',
    s.id,
    customManifest(files, { version: '2.0', primaryPath: 'setup.exe' }),
    'tester',
  );
  now = 1200;
  await f.sources.cleanup();
  assert.equal(f.sources.upload('lab', abandoned.id).status, 'cancelled');
  assert.equal(f.sources.upload('lab', u.id).status, 'complete');
  assert.throws(
    () =>
      f.sources.save(
        'lab',
        { name: 'Rights', mode: 'installer', sharingRights: 'redistributable' },
        'tester',
      ),
    /permission/,
  );
});
test('PowerShell custom source helper parses without executing uploaded content', () => {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$errors=$null;$tokens=$null;[void][Management.Automation.Language.Parser]::ParseFile((Join-Path (Get-Location) 'powershell/CustomSources.ps1'),[ref]$tokens,[ref]$errors);if($errors){$errors.Message;exit 1}",
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('source UI creates a real script profile and preserves licensed recipe trust without overwriting its identity', async () => {
  const calls = [],
    context = vm.createContext({
      tenantId: 'lab',
      state: {
        tenant: { directoryId: null },
        recipe: [
          {
            id: 'vendor',
            tenantId: 'lab',
            applicationId: 'vendor-group',
            name: 'Vendor',
            publisher: 'Vendor Inc',
            source: 'manual',
            signerPattern: '*Vendor Inc*',
            requireSignature: true,
            installArgs: '/silent',
            detectionMode: 'automatic',
            iconSource: 'url',
            iconUrl: 'https://example.com/icon.png',
          },
        ],
      },
      applicationForm: async (...args) => calls.push(args),
    });
  vm.runInContext(await readFile('public/custom-sources-ui.js', 'utf8'), context);
  vm.runInContext(
    "customSourcesCache.set(customSourceScope(),{sources:[{id:'scripts',name:'Scripts',mode:'script'},{id:'licensed',name:'Licensed',mode:'licensed',maintainedRecipeId:'vendor'}],versions:[{id:'script-version',sourceId:'scripts'},{id:'licensed-version',sourceId:'licensed'}]})",
    context,
  );
  await vm.runInContext("customCreateApplication('script-version')", context);
  await vm.runInContext("customCreateApplication('licensed-version')", context);
  vm.runInContext(
    `const data = customSourcesCache.get(customSourceScope());
     data.sources.push({id:'local',name:'Local installer',mode:'installer'});
     data.versions.push(
       {id:'local-msi',sourceId:'local',primaryPath:'bin/Setup.MSI',verification:{installerIconVerified:true}},
       {id:'unconfirmed-msi',sourceId:'local',primaryPath:'Setup.msi',verification:{}},
       {id:'older-bundle',sourceId:'local',primaryPath:'Setup.msixbundle'},
       {id:'patch',sourceId:'local',primaryPath:'Update.MSP'}
     );`,
    context,
  );
  await vm.runInContext("customCreateApplication('local-msi')", context);
  for (const id of ['unconfirmed-msi', 'older-bundle', 'patch'])
    await vm.runInContext(`customCreateApplication('${id}')`, context);
  assert.equal(calls[0][0], null);
  assert.equal(calls[0][1].source, 'custom');
  assert.equal(calls[0][1].detectionMode, 'custom');
  assert.equal(calls[0][1].detectionScript, '');
  assert.equal(calls[0][1].iconSource, 'url');
  assert.equal(calls[1][1].id, undefined);
  assert.equal(calls[1][1].tenantId, undefined);
  assert.equal(calls[1][1].applicationId, undefined);
  assert.equal(calls[1][1].signerPattern, '*Vendor Inc*');
  assert.equal(calls[1][1].installArgs, '/silent');
  assert.equal(calls[1][1].iconSource, 'url');
  assert.equal(calls[1][1].iconUrl, 'https://example.com/icon.png');
  assert.equal(calls[2][1].iconSource, 'installer');
  assert.equal(calls[2][1].customSourceType, 'msi');
  for (const call of calls.slice(3)) assert.equal(call[1].iconSource, 'url');
  assert.equal(context.state.recipe[0].source, 'manual');
});

test('authenticated custom upload routes enforce CSRF, role, tenant and public-file boundaries', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const login = await f.api('/login', 'POST', {
      username: 'admin',
      password: 'Isolated profiles fixture 2026',
    }),
    cookie = login.headers.get('set-cookie').split(';')[0],
    csrf = login.data.csrf;
  const http = async (path, method = 'GET', body) => {
    const r = await fetch(f.base + '/api' + path, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json() };
  };
  const created = await http('/tenants/local/custom-sources', 'POST', {
    name: 'HTTP scripts',
    mode: 'script',
  });
  assert.equal(created.status, 201);
  const files = { 'install.ps1': 'Write-Output "fixture"', 'remove.ps1': 'Write-Output "removed"' },
    started = await http(
      `/tenants/local/custom-sources/${created.data.id}/uploads`,
      'POST',
      customManifest(files, { entryPoints: { install: 'install.ps1', uninstall: 'remove.ps1' } }),
    );
  assert.equal(started.status, 201);
  const u = started.data;
  let response = await fetch(f.base + `/api/tenants/local/custom-uploads/${u.id}/files/0`, {
    method: 'PUT',
    headers: { cookie, 'Content-Type': 'application/octet-stream', 'Upload-Offset': '0' },
    body: Buffer.from(files['install.ps1']),
  });
  assert.equal(response.status, 403);
  for (let i = 0; i < u.files.length; i++) {
    response = await fetch(f.base + `/api/tenants/local/custom-uploads/${u.id}/files/${i}`, {
      method: 'PUT',
      headers: {
        cookie,
        'x-csrf-token': csrf,
        'Content-Type': 'application/octet-stream',
        'Upload-Offset': '0',
      },
      body: Buffer.from(files[u.files[i].path]),
    });
    assert.equal(response.status, 200, await response.text());
  }
  const committed = await http(`/tenants/local/custom-uploads/${u.id}/commit`, 'POST', {});
  assert.equal(committed.status, 200);
  response = await fetch(f.base + `/private/custom-sources/${u.id}/0.ps1`);
  assert.ok(response.status !== 200 || !(await response.text()).includes(files['install.ps1']));
  f.store.put('user', {
    id: 'custom-viewer',
    name: 'Viewer',
    role: 'viewer',
    tenantIds: ['local'],
    passwordHash: passwordHash('Viewer custom fixture 2026'),
    enabled: true,
  });
  await f.login('custom-viewer', 'Viewer custom fixture 2026');
  assert.equal((await f.api('/tenants/local/custom-sources', 'GET')).status, 200);
  assert.equal(
    (await f.api('/tenants/local/custom-sources', 'POST', { name: 'Denied', mode: 'script' }))
      .status,
    403,
  );
  f.store.put('tenant', { id: 'other-custom', name: 'Other' });
  assert.equal((await f.api(`/tenants/other-custom/custom-uploads/${u.id}`)).status, 404);
});

windowsTest(
  'complete PowerShell build renders actual PSADT script-only and MSI transform packages without executing uploads',
  async (t) => {
    const f = customSourcesFixture();
    t.after(f.close);
    const runtime = join(f.dataDir, 'runtime');
    await mkdir(runtime, { recursive: true });
    await cp(resolve('runtime/PSADT'), join(runtime, 'PSADT'), { recursive: true });
    const tool = Buffer.from('Fixture only; execution replaced');
    await writeFile(join(runtime, 'IntuneWinAppUtil.exe'), tool);
    await writeFile(
      join(runtime, 'runtime-lock.json'),
      JSON.stringify({ intuneWinSha256: customHash(tool) }),
    );
    const starter = JSON.parse(await readFile('catalog/recipes.json', 'utf8'))[0];
    for (const [mode, architecture] of [
      ['script', 'x64'],
      ['installer', 'x64'],
      ['installer', 'arm64'],
    ]) {
      const s = f.sources.save('lab', { name: 'Build ' + mode, mode }, 'tester'),
        files =
          mode === 'script'
            ? {
                'entry/install.ps1': "throw 'Uploaded install must not execute on build host'",
                'entry/uninstall.ps1': "throw 'Uploaded uninstall must not execute on build host'",
                'entry/repair.ps1': "throw 'Uploaded repair must not execute on build host'",
                'config/settings.json': '{}',
              }
            : { 'media/setup.msi': 'Fixture MSI', 'transforms/language.mst': 'Fixture transform' },
        input = customManifest(
          files,
          mode === 'script'
            ? {
                entryPoints: {
                  install: 'entry/install.ps1',
                  uninstall: 'entry/uninstall.ps1',
                  repair: 'entry/repair.ps1',
                },
              }
            : { primaryPath: 'media/setup.msi', transforms: ['transforms/language.mst'] },
        ),
        u = await f.sources.begin('lab', s.id, input, 'tester'),
        v = await fillCustomUpload(f.sources, u, files);
      const recipe = recipeSchema.parse({
          ...starter,
          architecture,
          name: 'Build ' + mode,
          installerPolicy: {
            returnCodes: [
              { returnCode: 0, type: 'success' },
              { returnCode: 42, type: 'success' },
              { returnCode: 1618, type: 'retry' },
              { returnCode: 7020, type: 'softReboot' },
            ],
          },
          runningApp: {
            enabled: true,
            language: 'de',
            processes: [{ name: 'fixture.exe', description: 'Fixture application' }],
            install: { behavior: 'prompt' },
            update: { behavior: 'skip' },
            uninstall: { behavior: 'close' },
          },
          source: 'custom',
          customSourceId: s.id,
          customSourceVersionId: v.id,
          requireSignature: false,
          detectionMode: 'custom',
          detectionScript: "Write-Output 'fixture detected'",
          requirementScript: "Write-Output 'True'",
          iconSource: 'url',
          iconBase64:
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
        }),
        release = f.sources.discover('lab', recipe),
        customSource = await f.sources.resolveBuild('lab', recipe, release),
        outputRoot = join(f.dataDir, 'build-' + mode + '-' + architecture),
        payload = {
          recipe,
          release,
          customSource,
          settings: defaults,
          outputRoot,
          runtimeRoot: runtime,
        },
        payloadPath = join(f.dataDir, mode + '.json');
      await writeFile(payloadPath, JSON.stringify(payload));
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          resolve('test/custom-sources-build-fixture.ps1'),
          '-PayloadPath',
          payloadPath,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 2 * 1024 * 1024 },
      );
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const build = JSON.parse(result.stdout.match(/CUSTOM_BUILD_RESULT:(.*)/)[1]),
        script = await readFile(join(outputRoot, 'Source', 'Invoke-AppDeployToolkit.ps1'), 'utf8');
      assert.equal(build.updatesSupported, true);
      assert.equal(build.architectureEvidence.applicationArchitecture, architecture);
      assert.equal(build.architectureEvidence.endpointTested, false);
      assert.ok(build.sourceManifest.some((x) => x.path === 'Invoke-AppDeployToolkit.exe'));
      for (const entry of build.sourceManifest) {
        const bytes = await readFile(join(build.sourcePath, entry.path));
        assert.equal(entry.sha256, customHash(bytes));
        assert.equal(entry.bytes, bytes.length);
      }
      assert.match(script, /AppSuccessExitCodes = @\(0, 42\)/);
      assert.match(script, /AppRebootExitCodes = @\(7020\)/);
      assert.ok(build.generatedScripts.some((f) => f.path === 'Invoke-AppDeployToolkit.ps1'));
      if (mode === 'script') {
        assert.match(script, /entry\\install\.ps1/);
        assert.match(script, /entry\\uninstall\.ps1/);
        assert.match(script, /entry\\repair\.ps1/);
        assert.match(script, /LASTEXITCODE/);
        assert.equal(build.signature, 'NotApplicable');
        assert.equal(build.payloadInstallerSha256, v.fingerprint);
        assert.ok(build.generatedScripts.some((f) => f.path === 'Files/entry/install.ps1'));
      } else {
        assert.ok(
          script.includes(
            '-Transforms @(([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(',
          ),
        );
        assert.ok(
          script.includes(
            Buffer.from(JSON.stringify(['transforms\\language.mst'])).toString('base64'),
          ),
        );
        assert.equal(
          await readFile(join(outputRoot, 'Source', 'Files', 'transforms', 'language.mst'), 'utf8'),
          'Fixture transform',
        );
      }
      assert.match(await readFile(build.packagePath, 'utf8'), /simulated package/);
      if (mode === 'script') {
        for (const mutation of ['add', 'modify']) {
          await writeFile(
            payloadPath,
            JSON.stringify({
              ...payload,
              outputRoot: outputRoot + '-' + mutation,
              testSourceMutation: mutation,
            }),
          );
          const changed = spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-ExecutionPolicy',
              'Bypass',
              '-File',
              resolve('test/custom-sources-build-fixture.ps1'),
              '-PayloadPath',
              payloadPath,
            ],
            { encoding: 'utf8', windowsHide: true, timeout: 60000 },
          );
          assert.notEqual(changed.status, 0);
          assert.match(changed.stderr, /Package source changed during content preparation/);
        }
      }
    }
  },
);
