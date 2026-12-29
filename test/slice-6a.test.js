import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, access } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { VmValidation } from '../server/vm-validation.js';
import { MspManagement } from '../server/msp-management.js';
import { GitHubReleases } from '../server/github-releases.js';
import { GroupDirectory } from '../server/groups.js';
import { ringSchema } from '../server/domain.js';
import { buildKeyInputs, hash, fileHash } from '../server/reuse.js';
import {
  customSourcesFixture,
  customManifest,
  fillCustomUpload,
} from './custom-sources-fixture.js';
import { githubFixtureData } from './github-releases-fixture.js';
import { tempDir } from './temp.js';
const selection = {
  githubRepository: 'vendor/app',
  githubChannel: 'stable',
  githubTagPattern: '*',
  githubAssetPattern: '*.msi',
  githubInstallerType: 'msi',
  requireSignature: true,
};
test('A1 transfer uses eight seconds per tick and renews the scenario deadline', async (t) => {
  const dir = tempDir('factory-slice6-transfer-'),
    store = new Store(join(dir, 'db'));
  t.after(() => store.close());
  const sourcePath = join(dir, 'payload');
  await writeFile(sourcePath, Buffer.alloc(32_000_000));
  let now = 1000,
    writes = 0;
  const service = new VmValidation(store, {}, '.', dir, null, { now: () => now });
  service.rawConfig = () => ({ revision: 1, timeoutMinutes: 90 });
  service.client = () => ({});
  service.guest = async () => {
    now += 20;
    writes++;
  };
  let run = store.put('vmValidationRun', {
    id: 'r',
    tenantId: 't',
    connectionRevision: 1,
    deadlineAt: 5401000,
    timeoutMs: 5400000,
    scenarioIndex: 0,
    status: 'running',
    scenarios: [
      { phase: 'transferring', directory: 'C:\\lab', fileIndex: 0, chunkIndex: 0 },
      { phase: 'allocate' },
    ],
    files: [{ sourcePath, bytes: 32_000_000, sha256: await fileHash(sourcePath) }],
  });
  service.exec = async () => ({ pid: 1 });
  await service.advance(run);
  assert.ok(writes > 16);
  assert.ok(now <= 9020);
  now = 5_000_000;
  run = store.get('vmValidationRun', 'r');
  service.finishScenario(run);
  assert.equal(store.get('vmValidationRun', 'r').deadlineAt, now + 5400000);
});
test('A2 reviewed version deletion rechecks references, frees quota and removes files', async (t) => {
  const f = customSourcesFixture({
    maxTenantBytes: 6,
    now: () => Date.parse('2026-10-08T12:00:00Z'),
  });
  t.after(f.close);
  f.store.put('tenant', { ...f.store.get('tenant', 'lab'), directoryId: 'current' });
  const s = f.sources.save('lab', { name: 'Source', mode: 'installer' }, 'test'),
    files = { 'setup.exe': '123456' },
    u = await f.sources.begin(
      'lab',
      s.id,
      customManifest(files, { primaryPath: 'setup.exe' }),
      'test',
    );
  await fillCustomUpload(f.sources, u, files);
  const preview = f.sources.deletionPreview('lab', u.id);
  for (const [kind, fields] of [
    ['job', { status: 'queued' }],
    ['publication', { appId: 'live-app' }],
    ['campaignTarget', { status: 'pending', directoryId: 'current' }],
    ['mspCustomerBinding', { directoryId: 'current', customSourceVersionId: u.id }],
  ]) {
    const row = f.store.put(kind, {
      id: kind,
      tenantId: 'lab',
      ...fields,
      recipe: { customSourceVersionId: u.id },
    });
    assert.equal(f.sources.deletionPreview('lab', u.id).blockers[0].kind, kind);
    await assert.rejects(
      f.sources.removeVersion('lab', u.id, { revision: preview.revision }, 'test'),
      /referenced|changed/,
    );
    f.store.remove(kind, row.id);
  }
  for (const [kind, fields] of [
    ['recipe', {}],
    ['build', {}],
    ['campaignTarget', { status: 'completed', directoryId: 'current' }],
    ['mspCustomerBinding', { directoryId: 'old', customSourceVersionId: u.id }],
  ])
    f.store.put(kind, {
      id: kind,
      tenantId: 'lab',
      ...fields,
      recipe: { customSourceVersionId: u.id },
    });
  assert.deepEqual(f.sources.deletionPreview('lab', u.id).blockers, []);
  await f.sources.removeVersion('lab', u.id, { revision: preview.revision }, 'test');
  assert.equal(f.store.get('customSourceVersion', u.id), null);
  await assert.rejects(access(f.sources.path(u, 0)));
  await f.sources.begin('lab', s.id, customManifest(files, { primaryPath: 'setup.exe' }), 'test');
  assert.ok(f.store.events('lab').some((e) => e.action === 'custom-source.version.deleted'));
});
test('MSP binding rechecks the selected version after validating groups', async (t) => {
  const f = customSourcesFixture({ now: () => Date.parse('2026-10-08T12:00:00Z') });
  t.after(f.close);
  const tenant = f.store.put('tenant', {
    ...f.store.get('tenant', 'lab'),
    directoryId: randomUUID(),
  });
  const source = f.sources.save(tenant.id, { name: 'Source', mode: 'installer' }, 'operator');
  const files = { 'setup.exe': '123456' };
  const upload = await f.sources.begin(
    tenant.id,
    source.id,
    customManifest(files, { primaryPath: 'setup.exe' }),
    'operator',
  );
  await fillCustomUpload(f.sources, upload, files);
  const { revision } = f.sources.deletionPreview(tenant.id, upload.id);
  const msp = new MspManagement(f.store, {
    graph: {
      validateGroups: () => f.sources.removeVersion(tenant.id, upload.id, { revision }, 'operator'),
    },
  });
  await assert.rejects(
    msp.saveBinding(
      tenant,
      'entry',
      {
        expectedDirectoryId: tenant.directoryId,
        expectedRevision: 0,
        customSourceId: source.id,
        customSourceVersionId: upload.id,
        groups: { pilot: [randomUUID()] },
      },
      'operator',
    ),
    { status: 404 },
  );
  assert.equal(msp.binding(tenant, 'entry'), null);
});

test('A3 disk reserve covers declared uploads across customers and rechecks chunks', async (t) => {
  let free = 20 * 1024 ** 3 + 10;
  const f = customSourcesFixture({ disk: () => ({ bavail: free, bsize: 1 }) });
  t.after(f.close);
  const a = f.sources.save('lab', { name: 'A', mode: 'installer' }, 'test'),
    b = f.sources.save('other', { name: 'B', mode: 'installer' }, 'test'),
    manifest = customManifest({ 'setup.exe': '123456' }, { primaryPath: 'setup.exe' });
  const u = await f.sources.begin('lab', a.id, manifest, 'test');
  await assert.rejects(f.sources.begin('other', b.id, manifest, 'test'), /free disk space/i);
  free = 20 * 1024 ** 3;
  await assert.rejects(
    f.sources.chunk('lab', u.id, 0, 0, Buffer.from('123456')),
    /free disk space/i,
  );
  assert.equal(f.sources.upload('lab', u.id).files[0].received, 0);
});
test('A3 GitHub staging checks real asset size before and during the download', async (t) => {
  const dir = tempDir('factory-slice6-github-'),
    store = new Store(join(dir, 'db'));
  t.after(() => store.close());
  const data = githubFixtureData();
  let free = 20 * 1024 ** 3;
  const g = new GitHubReleases(store, Buffer.alloc(32), dir, {
      fetch: data.fetch,
      // Request pacing has its own tests; here it would only wait out real seconds.
      sleep: async () => {},
      disk: () => ({ bavail: free, bsize: 1 }),
    }),
    release = await g.discover('t', selection);
  await assert.rejects(g.download('t', selection, release, randomUUID()), /free disk space/i);
  free += 1000;
  g.fetch = async (...args) => {
    const response = await data.fetch(...args);
    if (String(args[0]).endsWith('/releases/assets/300')) free = 20 * 1024 ** 3;
    return response;
  };
  await assert.rejects(g.download('t', selection, release, randomUUID()), /free disk space/i);
});
test('A4 release selection uses smaller pages for large metadata and still compares later versions', async (t) => {
  const dir = tempDir('factory-slice6-pages-'),
    store = new Store(join(dir, 'db'));
  t.after(() => store.close());
  const data = githubFixtureData(),
    pages = [],
    releases = Array.from({ length: 100 }, (_, i) => ({
      ...data.release,
      id: i === 60 ? 200 : 1000 + i,
      tag_name: i === 60 ? 'v1.2.4' : i === 30 ? 'v1.2.3' : 'v0.0.1',
      body: 'x'.repeat(44000),
    }));
  const g = new GitHubReleases(store, Buffer.alloc(32), dir, {
    // Request pacing has its own tests; here it would only wait out real seconds.
    sleep: async () => {},
    fetch: async (url, options) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/releases')) {
        const size = Number(u.searchParams.get('per_page'));
        const page = Number(u.searchParams.get('page'));
        pages.push([size, page]);
        return Response.json(releases.slice((page - 1) * size, page * size));
      }
      return data.fetch(url, options);
    },
  });
  const result = await g.inspect('t', {
    githubRepository: 'vendor/app',
    githubChannel: 'stable',
    githubTagPattern: 'v1.*',
  });
  assert.equal(result.releaseId, 200);
  assert.equal(result.version, '1.2.4');
  assert.deepEqual(pages, [
    [100, 1],
    [30, 1],
    [30, 2],
    [30, 3],
    [30, 4],
  ]);
});
test('A5 removed maintained recipe returns licensed source guidance', async (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  f.store.put('recipe', {
    id: 'vendor',
    tenantId: 'lab',
    requireSignature: true,
    signerPattern: 'Vendor',
  });
  const s = f.sources.save(
    'lab',
    { name: 'Licensed', mode: 'licensed', maintainedRecipeId: 'vendor' },
    'test',
  );
  f.store.remove('recipe', 'vendor');
  await assert.rejects(
    f.sources.begin(
      'lab',
      s.id,
      customManifest({ 'setup.exe': '123456' }, { primaryPath: 'setup.exe' }),
      'test',
    ),
    /Licensed content requires an existing maintained recipe/,
  );
});
test('A6 InstallerIcon code participates in build keys', async () => {
  const dir = tempDir('factory-slice6-key-');
  await mkdir(join(dir, 'powershell'));
  await writeFile(join(dir, 'powershell', 'InstallerIcon.ps1'), 'original');
  const before = hash(buildKeyInputs(dir));
  await writeFile(join(dir, 'powershell', 'InstallerIcon.ps1'), 'changed');
  assert.notEqual(hash(buildKeyInputs(dir)), before);
});
test('A7 ring inclusion and exclusion lists stop at 1000 groups', () => {
  const ring = {
    name: 'Pilot',
    delayHours: 0,
    requireApproval: false,
    intent: 'required',
    deadlineDays: 0,
    groupIds: [randomUUID()],
  };
  for (const field of ['groupIds', 'excludeGroupIds']) {
    assert.equal(
      ringSchema.safeParse({ ...ring, [field]: Array.from({ length: 1000 }, randomUUID) }).success,
      true,
    );
    assert.equal(
      ringSchema.safeParse({ ...ring, [field]: Array.from({ length: 1001 }, randomUUID) }).success,
      false,
    );
  }
});
test('A8 reconnect during group refresh discards the old directory snapshot', async (t) => {
  const dir = tempDir('factory-slice6-groups-'),
    store = new Store(join(dir, 'db'));
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 't', directoryId: 'old', clientId: 'first' });
  const groups = new GroupDirectory(store, {
    groupSnapshot: async () => {
      store.put('tenant', { ...tenant, directoryId: 'new', clientId: 'second' });
      return { items: [{ id: 'old-group', displayName: 'Old group' }] };
    },
  });
  await groups.refresh(tenant);
  assert.deepEqual(store.all('group', 't'), []);
  assert.equal(store.get('groupSync', 't'), null);
});
test('A2 deletion catches a newly added reference and retries interrupted file cleanup automatically', async (t) => {
  const f = customSourcesFixture({ maxTenantBytes: 6 });
  t.after(f.close);
  const source = f.sources.save('lab', { name: 'Source', mode: 'installer' }, 'test'),
    files = { 'setup.exe': '123456' },
    u = await f.sources.begin(
      'lab',
      source.id,
      customManifest(files, { primaryPath: 'setup.exe' }),
      'test',
    );
  await fillCustomUpload(f.sources, u, files);
  const preview = f.sources.deletionPreview('lab', u.id),
    inspect = f.sources.removalPath.bind(f.sources);
  f.sources.removalPath = async (row) => {
    const path = await inspect(row);
    f.store.put('job', {
      id: 'queued-build',
      tenantId: 'lab',
      kind: 'build',
      status: 'queued',
      payload: { release: { customSourceVersionId: u.id } },
    });
    return path;
  };
  await assert.rejects(
    f.sources.removeVersion('lab', u.id, { revision: preview.revision }, 'test'),
    /changed/,
  );
  f.sources.removalPath = inspect;
  f.store.remove('job', 'queued-build');
  const finish = f.sources.finishRemoval.bind(f.sources);
  f.sources.finishRemoval = async () => {
    throw Error('File temporarily locked');
  };
  assert.equal(
    (await f.sources.removeVersion('lab', u.id, { revision: preview.revision }, 'test')).pending,
    true,
  );
  await assert.rejects(
    f.sources.begin('lab', source.id, customManifest(files, { primaryPath: 'setup.exe' }), 'test'),
    /quota/,
  );
  f.sources.finishRemoval = finish;
  await f.sources.cleanup();
  await assert.rejects(access(f.sources.path(u, 0)));
  assert.equal(f.sources.upload('lab', u.id).status, 'deleted');
  await f.sources.begin(
    'lab',
    source.id,
    customManifest(files, { primaryPath: 'setup.exe' }),
    'test',
  );
});
