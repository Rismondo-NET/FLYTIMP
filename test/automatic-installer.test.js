import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { normalizeWinget, Catalogue } from '../server/catalogue.js';
import { EvergreenRenames } from '../server/evergreen-renames.js';
import { recipePreflight } from '../public/recipe-validation.js';
import { installerFields } from '../public/installer-ui.js';

test('WinGet silent arguments include inherited Custom switches and respect installer overrides', () => {
  const manifest = {
    PackageVersion: '1.0',
    InstallerType: 'inno',
    InstallerSwitches: { Silent: '/quiet', Custom: 'ALLUSERS=1' },
    Installers: [
      {
        Architecture: 'x64',
        InstallerSwitches: { Silent: '/VERYSILENT' },
        InstallerUrl: 'https://example.com/setup.exe',
        InstallerSha256: 'a'.repeat(64),
        AppsAndFeaturesEntries: [
          { DisplayName: 'App', Publisher: 'Vendor', ProductCode: 'App_is1' },
        ],
      },
    ],
  };
  const [r] = normalizeWinget(manifest);
  assert.equal(r.installArgs, '/VERYSILENT ALLUSERS=1');
  assert.equal(r.appsAndFeaturesEntries[0].ProductCode, 'App_is1');
  delete manifest.InstallerSwitches.Silent;
  delete manifest.Installers[0].InstallerSwitches;
  assert.match(normalizeWinget(manifest)[0].installArgs, /^\/VERYSILENT .*ALLUSERS=1$/);
  manifest.InstallerType = 'msi';
  assert.equal(normalizeWinget(manifest)[0].installArgs, 'ALLUSERS=1');
  manifest.InstallerType = 'exe';
  assert.equal(
    normalizeWinget(manifest)[0].installArgs,
    '',
    'Custom alone does not establish silence',
  );
});

test('manual source enrichment requires an exact payload, version and unique variant', async () => {
  const release = {
    type: 'exe',
    version: '1.0',
    architecture: 'x64',
    sha256: 'a'.repeat(64),
    uri: 'https://vendor.example/setup.exe',
  };
  const c = Object.create(Catalogue.prototype);
  c.runner = async () => release;
  let variants = [
    {
      ...release,
      supported: true,
      installArgs: '/S',
      installerType: 'nullsoft',
      appsAndFeaturesEntries: [],
    },
  ];
  c.variants = async () => ({ variants });
  const recipe = { source: 'manual', wingetId: 'Vendor.App', architecture: 'x64' };
  assert.equal((await c.discover(recipe)).installArgs, '/S');
  variants = [{ ...variants[0], sha256: 'b'.repeat(64) }];
  assert.equal((await c.discover(recipe)).installArgs, undefined);
  variants = [{ ...variants[0], sha256: release.sha256, version: '2.0' }];
  assert.equal((await c.discover(recipe)).installArgs, undefined);
  variants = [
    { ...variants[0], version: '1.0' },
    { ...variants[0], version: '1.0', installArgs: '/quiet' },
  ];
  assert.equal((await c.discover(recipe)).installArgs, undefined);
});

function enrichmentFixture(source, scope = 'unknown') {
  const release = {
    type: 'msi',
    version: '1.0',
    architecture: 'x64',
    sha256: 'a'.repeat(64),
    uri: 'https://vendor.example/setup.msi',
  };
  const variant = {
    ...release,
    source: 'winget',
    scope: 'unknown',
    supported: true,
    installArgs: 'ALLUSERS=1',
    installerType: 'msi',
    productCode: 'product',
    appsAndFeaturesEntries: [
      { DisplayName: 'App', Publisher: 'Vendor', ProductCode: 'product', Metadata: { b: 2, a: 1 } },
    ],
  };
  const catalogue = Object.create(Catalogue.prototype);
  catalogue.runner = async () => release;
  catalogue.overrides = {};
  // This catalogue skips loading, so it has no renames: every id is sent upstream as stored.
  catalogue.evergreenRenames = new EvergreenRenames([]);
  catalogue.evergreenAvailable = new Set();
  const recipe = {
    source,
    evergreenName: 'Unmapped',
    wingetId: 'Vendor.App',
    architecture: 'x64',
    filters: { scope },
  };
  return {
    variant,
    async discover(variants) {
      catalogue.variants = async () => ({ variants });
      return catalogue.discover(recipe);
    },
  };
}

for (const source of ['manual', 'evergreen']) {
  test(`${source} enrichment rejects identical duplicates regardless of object-key order`, async () => {
    const f = enrichmentFixture(source),
      v = f.variant;
    for (const duplicate of [
      structuredClone(v),
      {
        ...v,
        appsAndFeaturesEntries: [
          {
            Metadata: { a: 1, b: 2 },
            ProductCode: 'product',
            Publisher: 'Vendor',
            DisplayName: 'App',
          },
        ],
      },
    ]) {
      const found = await f.discover([v, duplicate]);
      for (const key of ['installArgs', 'installerType', 'productCode', 'appsAndFeaturesEntries'])
        assert.equal(found[key], undefined);
    }
  });

  test(`${source} enrichment prefers a unique machine match over conflicting undeclared switches`, async () => {
    const f = enrichmentFixture(source, 'machine'),
      machine = { ...f.variant, scope: 'machine' },
      unknown = { ...f.variant, installArgs: 'ALLUSERS=2' };
    for (const variants of [
      [unknown, machine],
      [machine, unknown],
    ])
      assert.equal((await f.discover(variants)).installArgs, machine.installArgs);
  });

  test(`${source} enrichment rejects conflicting fields in the top unknown preference class`, async () => {
    const f = enrichmentFixture(source),
      v = f.variant;
    for (const change of [
      { installArgs: 'ALLUSERS=2' },
      { installerType: 'wix' },
      { productCode: 'other' },
      { appsAndFeaturesEntries: [{ ...v.appsAndFeaturesEntries[0], Publisher: 'Other' }] },
    ]) {
      const conflicting = { ...v, ...change },
        fallback = { ...v, scope: 'machine' };
      for (const variants of [
        [fallback, v, conflicting],
        [conflicting, v, fallback],
      ]) {
        const found = await f.discover(variants);
        for (const key of ['installArgs', 'installerType', 'productCode', 'appsAndFeaturesEntries'])
          assert.equal(found[key], undefined, key);
      }
    }
  });
}

test('automatic profiles use registered detection; packaged uninstall requires removal arguments', () => {
  const r = {
    name: 'Example App',
    publisher: 'Example Vendor',
    installMode: 'automatic',
    uninstallMode: 'automatic',
  };
  assert.equal(recipePreflight(r, { type: 'exe' }).ready, true);
  assert.equal(
    recipePreflight({ ...r, uninstallMode: 'installer' }, { type: 'exe' }).issues[0].field,
    'uninstallArgs',
  );
  assert.equal(
    recipePreflight(
      { ...r, uninstallMode: 'installer', uninstallArgs: '/uninstall /quiet' },
      { type: 'exe' },
    ).ready,
    true,
  );
  assert.equal(
    recipePreflight(
      { ...r, uninstallMode: 'executable', uninstallRegistryKey: 'stale-key' },
      { type: 'exe' },
    ).issues[0].field,
    'uninstallFile',
  );
  assert.match(installerFields(r), /value="automatic" selected/);
  assert.match(
    installerFields({ uninstallFile: 'C:\\App\\uninstall.exe' }),
    /value="executable" selected/,
  );
  assert.match(installerFields({ uninstallRegistryKey: 'key' }), /value="registry" selected/);
  assert.doesNotMatch(installerFields(r), /EXE fallback/);
});

test(
  'generated EXE uninstall selects exact machine identity, quiet commands and packaged files',
  { skip: process.platform !== 'win32' },
  () => {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/automatic-installer-fixture.ps1'),
        '-Workspace',
        resolve('.'),
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, FACTORY_NODE_EXECUTABLE: process.execPath },
        windowsHide: true,
        timeout: 60000,
      },
    );
    assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
    assert.match(result.stdout, /AUTOMATIC_INSTALLER_CHECKS_PASSED/);
  },
);
