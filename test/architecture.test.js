import test from 'node:test';
import { windowsTest } from './powershell.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Catalogue, normalizeWinget } from '../server/catalogue.js';
import { customSourcesFixture } from './custom-sources-fixture.js';
import { SoftwareDiscovery } from '../server/software-discovery.js';
import { Inventory } from '../server/inventory.js';
import { profileFixture } from './profile-fixture.js';
import { buildKey, recipeIdentity } from '../server/reuse.js';
import { tempDir } from './temp.js';
const ps = (file) =>
  spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
windowsTest(
  'real PE/MSI inspection, bootstrapper boundaries and installed provider ARM64 payloads',
  () => {
    const scratch = tempDir('factory-architecture-'),
      r = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          resolve('test/architecture-fixture.ps1'),
          '-Scratch',
          scratch,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000 },
      );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /ARCHITECTURE_FIXTURE_PASSED/);
    const wrong = ps(join(scratch, 'detect-x64.ps1')),
      native = ps(join(scratch, 'detect-arm64.ps1'));
    assert.equal(wrong.status, 1);
    assert.equal(native.status, 1, 'An unversioned native PE is not detected');
    assert.equal(ps(join(scratch, 'require-x64.ps1')).stdout.trim(), 'False');
    assert.equal(ps(join(scratch, 'require-arm64.ps1')).stdout.trim(), 'False');
    for (const [name, detected, eligible] of [
      ['older', false, true],
      ['equal', true, false],
      ['newer', true, false],
      ['wrong-equal', false, false],
      ['wrong-newer', false, false],
      ['x86-older', false, true],
      ['default-root', false, true],
      ['mixed-case-root', false, true],
      ['native-root', true, false],
      ['dual-root-64', true, false],
      ['dual-root-32', false, true],
      ['absent', false, false],
    ]) {
      const detection = ps(join(scratch, 'matrix-detect-' + name + '.ps1')),
        requirement = ps(join(scratch, 'matrix-require-' + name + '.ps1'));
      assert.equal(detection.status, detected ? 0 : 1, name + ' detection ' + detection.stderr);
      assert.equal(
        requirement.stdout.trim(),
        eligible ? 'True' : 'False',
        name + ' requirement ' + requirement.stderr,
      );
    }
  },
);
test('ARM64 source selection cannot fall back to neutral or x64 MSI and preserves requested draft architecture', async () => {
  const c = new Catalogue(resolve('.'), tempDir('factory-arm-catalogue-'), async () => ({
    items: [
      { version: '1.0', type: 'msi', architecture: 'x64', uri: 'https://example.com/x64.msi' },
      {
        version: '1.0',
        type: 'msi',
        architecture: 'neutral',
        uri: 'https://example.com/neutral.msi',
      },
      { version: '1.0', type: 'exe', architecture: 'aarch64', uri: 'https://example.com/arm.exe' },
    ],
  }));
  const v = await c.variants('evergreen', '7zip', 'arm64');
  assert.equal(v.draft.architecture, 'arm64');
  assert.deepEqual(
    v.variants.map((v) => v.uri),
    ['https://example.com/arm.exe'],
  );
  const normalized = normalizeWinget({
    PackageVersion: '1.0',
    Installers: [
      {
        Architecture: 'AARCH64',
        InstallerType: 'exe',
        InstallerUrl: 'https://example.com/arm.exe',
        InstallerSha256: 'A'.repeat(64),
      },
    ],
  });
  assert.equal(normalized[0].architecture, 'arm64');
  c.runner = async () => ({
    version: '1.0',
    architecture: 'arm64',
    sourceArchitecture: 'unknown',
    type: 'exe',
  });
  await assert.rejects(
    c.discover({ source: 'evergreen', evergreenName: '7zip', architecture: 'arm64' }),
    /did not identify/,
  );
});
test('same-name and version observations with missing or conflicting architecture cannot identify ARM64', (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  f.store.put('recipe', {
    id: 'arm',
    tenantId: 'lab',
    name: 'Native Tool',
    publisher: 'Vendor',
    architecture: 'arm64',
  });
  const service = new SoftwareDiscovery(f.store, {}, {}),
    c = service.candidates('lab'),
    app = {
      id: 'observed',
      name: 'Native Tool',
      publisher: 'Vendor',
      version: '1.0',
      platform: 'windows',
      architecture: null,
      fingerprint: 'x',
    };
  assert.equal(service.match(app, c, 'lab').status, 'ambiguous');
  assert.equal(service.match({ ...app, architecture: 'x64' }, c, 'lab').selected, null);
  assert.equal(service.match({ ...app, architecture: 'arm64' }, c, 'lab').selected.id, 'arm');
});

test('inventory preserves x86-on-x64 and never treats same-version x64 or unnamed apps as ARM duplicates', async (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  const tenant = f.store.get('tenant', 'lab'),
    recipe = {
      id: 'arm',
      tenantId: 'lab',
      name: 'Native Tool',
      publisher: 'Vendor',
      architecture: 'arm64',
    };
  f.store.put('recipe', recipe);
  const apps = ['Native Tool', 'Native Tool x64', 'Native Tool ARM64'].map((displayName, i) => ({
      id: 'app' + i,
      displayName,
      publisher: 'Vendor',
      displayVersion: '2.0',
      publishingState: 'published',
      installExperience: { runAsAccount: 'system' },
      '@odata.type': '#microsoft.graph.win32LobApp',
    })),
    service = new Inventory(
      f.store,
      { list: async () => apps },
      { locks: new Set(), app: async (_tenant, id) => apps.find((a) => a.id === id) },
    ),
    snapshot = await service.sync(tenant);
  assert.deepEqual(snapshot.apps.find((a) => a.id === 'app0').matches, []);
  assert.deepEqual(snapshot.apps.find((a) => a.id === 'app1').matches, []);
  assert.equal(snapshot.apps.find((a) => a.id === 'app2').matches[0].recipeId, 'arm');
  assert.deepEqual(
    (
      await service.duplicates(
        tenant,
        { recipeId: 'arm', recipe, release: { version: '2.0' } },
        false,
      )
    ).map((a) => a.id),
    ['app2'],
  );
  await assert.rejects(
    service.link(tenant, 'app1', { recipeId: 'arm', updatesOnly: false }, 'tester'),
    /architecture/,
  );
  await assert.rejects(
    service.link(tenant, 'app0', { recipeId: 'arm', updatesOnly: false }, 'tester'),
    /architecture/,
  );
  f.store.put('recipe', { ...recipe, id: 'legacy', architecture: 'x86' });
  assert.equal(
    (await service.link(tenant, 'app0', { recipeId: 'legacy', updatesOnly: false }, 'tester'))
      .recipeId,
    'legacy',
  );
});

test('ARM64 draft replaces architecture-bound starter filters with the selected provider metadata', async () => {
  const c = new Catalogue(resolve('.'), tempDir('factory-arm-platform-'), async () => ({
    items: [
      {
        version: '1.0',
        type: 'exe',
        architecture: 'arm64',
        uri: 'https://example.com/code-arm.exe',
        metadata: { Platform: 'win32-arm64' },
      },
    ],
  }));
  const result = await c.variants('evergreen', 'MicrosoftVisualStudioCode', 'arm64');
  assert.equal(result.draft.architecture, 'arm64');
  assert.equal(result.draft.filters.Platform, 'win32-arm64');
  assert.equal(result.draft.filters.Channel, 'Stable');
});

test('cloning an ARM64 profile preserves bootstrapper evidence inputs and clearing the declaration invalidates reuse', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const seed = f.store.all('recipe', 'local')[0];
  const created = await f.api('/tenants/local/recipes', 'POST', {
    ...seed,
    architecture: 'arm64',
    installerArchitecture: 'x64',
    detectionPath: '%ProgramFiles%\\Native Tool',
    detectionFile: 'native.exe',
    filters: { Channel: 'Stable', Architecture: 'arm64' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const original = created.data;
  const response = await f.api(`/tenants/local/recipes/${original.id}/clone`, 'POST', {
    profileName: 'ARM64 pilot',
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  const clone = response.data;
  for (const field of [
    'architecture',
    'installerArchitecture',
    'detectionPath',
    'detectionFile',
    'filters',
  ])
    assert.deepEqual(clone[field], original[field], field);
  assert.notEqual(clone.id, original.id);
  assert.equal(recipeIdentity(clone), recipeIdentity(original));
  assert.notEqual(recipeIdentity(clone), recipeIdentity({ ...clone, architecture: 'x64' }));
  const release = {
    version: '1.0',
    architecture: 'arm64',
    type: 'exe',
    uri: 'https://example.invalid/arm.exe',
    sha256: 'A'.repeat(64),
  };
  const key = (recipe) =>
    buildKey(resolve('.'), { recipe, settings: f.store.get('tenant', 'local').settings, release });
  assert.equal(key(clone), key(original));
  const cleared = await f.api(`/tenants/local/recipes/${clone.id}`, 'PUT', {
    ...clone,
    installerArchitecture: null,
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(cleared.data.installerArchitecture, null);
  assert.equal(f.store.get('recipe', clone.id, 'local').installerArchitecture, null);
  assert.equal(f.store.get('recipe', original.id, 'local').installerArchitecture, 'x64');
  assert.equal(recipeIdentity(cleared.data), recipeIdentity(original));
  assert.notEqual(key(cleared.data), key(original));
});
