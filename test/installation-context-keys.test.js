import test from 'node:test';
import assert from 'node:assert/strict';
import { recipeSchema, discoveryKey } from '../server/domain.js';
import { recipeIdentity, buildKey, buildKeySourceFiles, existingRecipe } from '../server/reuse.js';
import { fileURLToPath } from 'node:url';
import { getFileInfo } from 'prettier';

// Frozen before installContext exists. These literals are the system-context compatibility contract.
const settings = {
  companyName: 'Key fixture',
  logPath: 'C:\\Logs',
  msiLogPath: 'C:\\Logs\\MSI',
  cachePath: 'C:\\Cache',
  logMaxHistory: 7,
  logMaxSize: 12,
  compressLogs: true,
  deployMode: 'Silent',
  catalogIntervalHours: 12,
  minimumWindowsRelease: 'W11_22H2',
  codeSigning: {
    enabled: false,
    certificateThumbprint: '',
    timestampServer: 'http://timestamp.digicert.com',
  },
};
const release = {
  version: '1.2.3',
  architecture: 'x64',
  type: 'msi',
  uri: 'https://example.com/app.msi',
  sha256: 'a'.repeat(64),
  productCode: '11111111-1111-4111-8111-111111111111',
};
const inputs = {
  runtime: { psadt: '4.1.0', tool: 'fixed' },
  sources: buildKeySourceFiles.map(() => 'fixed'),
};
const base = {
  name: 'Key fixture',
  publisher: 'Fixture',
  evergreenName: 'ExampleApp',
  architecture: 'x64',
  allowedHosts: ['example.com'],
  signerPattern: 'CN=Fixture, O=Fixture',
  iconUrl: 'https://example.com/icon.png',
};
const fixtures = {
  evergreen: {},
  winget: { source: 'winget', evergreenName: '', wingetId: 'Vendor.Product' },
  manual: {
    source: 'manual',
    evergreenName: '',
    manualUrl: 'https://example.com/setup.exe',
    manualVersion: '1.2.3',
    manualSha256: 'b'.repeat(64),
    manualType: 'exe',
  },
  custom: {
    source: 'custom',
    evergreenName: '',
    customSourceId: '22222222-2222-4222-8222-222222222222',
    customSourceVersionId: '33333333-3333-4333-8333-333333333333',
  },
  github: {
    source: 'github',
    evergreenName: '',
    githubRepository: 'vendor/product',
    githubChannel: 'stable',
    githubTagPattern: '*',
    githubAssetPattern: '*.exe',
    githubInstallerType: 'exe',
  },
  evergreenPatch: { patch: true },
  manualMsp: {
    source: 'manual',
    evergreenName: '',
    manualUrl: 'https://example.com/update.msp',
    manualVersion: '1.2.3',
    manualSha256: 'c'.repeat(64),
    manualType: 'msp',
  },
  archive: { archiveInstaller: 'bin/setup.msi' },
  unknownScope: { filters: { scope: 'unknown' } },
  multiFilter: { filters: { type: 'msi', scope: 'machine', language: 'en-US', channel: 'stable' } },
  namedProfile: { profileName: 'Engineering', profileSettings: { compressLogs: true } },
};
const expected = {
  evergreen: [
    'b9c2b7677a77d04f6e26aaaa7635dfd8472968f9429b70c63f4d095dcc36b7c9',
    '["evergreen","ExampleApp",null,"x64",[],null,null,null,null,null,null,null]',
    '845cda90ea548c4a4702a792a0e887be06719f486a15b85c76238aca6eaf3eb8',
  ],
  winget: [
    '2f7fd6d382f42d94ff73b9643080bc96208bb64821e01b34eace4047cc69bce0',
    '["winget","","Vendor.Product","x64",[],null,null,null,null,null,null,null]',
    '87627bc69901f087a85736845225d73d156f2a0b1dd1d51d8c400703faf6bbe6',
  ],
  manual: [
    '5689c5c764db46ebd712771958b49b186d46df0bde1af12a4cece689e4a81b1d',
    '["manual","",null,"x64",[],"https://example.com/setup.exe","1.2.3","bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","exe",null,null,null]',
    '3f552ec232aa666fa34603ebcdc11d82193c1031cbe2e4b6db6c81d127244135',
  ],
  custom: [
    '248c17ab10c43f1da10ab7c0cbead487f86cceefe12345e33f9ecf4aecd3cc6c',
    '["custom","",null,"x64",[],null,null,null,null,null,"22222222-2222-4222-8222-222222222222","33333333-3333-4333-8333-333333333333"]',
    '025043cff016bf7f727a182048c03dfd45147fdd65427f311f14c73dce6fe4c8',
  ],
  github: [
    'a31b5380fde6bf218d5b65a50058fb57ddc1c4f5c0ff9d6bdd341d35f41761ed',
    '["github","",null,"x64",[],null,null,null,null,null,null,null,{"githubRepository":"vendor/product","githubChannel":"stable","githubTagPattern":"*","githubAssetPattern":"*.exe","githubInstallerType":"exe"}]',
    '95468d4c753f8d12c804f253b66c00577b9842c392ac66bc7821da1d20fe8f2a',
  ],
  evergreenPatch: [
    'b9c2b7677a77d04f6e26aaaa7635dfd8472968f9429b70c63f4d095dcc36b7c9',
    '["evergreen","ExampleApp",null,"x64",[],null,null,null,null,null,null,null,"patch"]',
    'dfffc21efdc187e22b8177032b9826ae5027e1e3461c8045edcb72c8c2d0c5b6',
  ],
  manualMsp: [
    'e49224210b44420e82e55e7d1714cc60d08ffb1b7db393f166461a873d8d5b86',
    '["manual","",null,"x64",[],"https://example.com/update.msp","1.2.3","cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","msp",null,null,null]',
    '313cd99d29a9dda8ba44632a6a4a146b7f4e7ec1ce023208b7deb549d39c4f90',
  ],
  archive: [
    'de1188841e7b48604722f95c6fd8fdb1d4dd560540057e9c179952bdab05b8ee',
    '["evergreen","ExampleApp",null,"x64",[],null,null,null,null,"bin/setup.msi",null,null]',
    '561d5dc7987e4bb4295e33c80e61ef571222fd19c28d2d4bb62132d89974a864',
  ],
  unknownScope: [
    '952e0228e68dd8c420a6cd144c026caec3924a221777e984e9f3d3c7f1a5f81d',
    '["evergreen","ExampleApp",null,"x64",[["scope","unknown"]],null,null,null,null,null,null,null]',
    '89336c2adb5aeeb68a11b4b12b1cc087ab021bc04f747ddcfa18e706c464f24e',
  ],
  multiFilter: [
    '97fbff12620f9fadc4cc61874fe6d88ff7f34d38d5536432e41c8b950d50df17',
    '["evergreen","ExampleApp",null,"x64",[["channel","stable"],["language","en-US"],["scope","machine"],["type","msi"]],null,null,null,null,null,null,null]',
    '9648f1ba16b3771e8c1af5a16ac1f7a01698942586c73da21260a713989d11ed',
  ],
  namedProfile: [
    'b9c2b7677a77d04f6e26aaaa7635dfd8472968f9429b70c63f4d095dcc36b7c9',
    '["evergreen","ExampleApp",null,"x64",[],null,null,null,null,null,null,null]',
    '845cda90ea548c4a4702a792a0e887be06719f486a15b85c76238aca6eaf3eb8',
  ],
};

for (const [name, fields] of Object.entries(fixtures))
  test(`pre-context identity and discovery keys survive scoped build keys: ${name}`, () => {
    const recipe = recipeSchema.parse({ ...base, ...fields });
    const [identity, discovery, legacyBuildKey] = expected[name];
    assert.equal(recipeIdentity(recipe), identity);
    assert.equal(discoveryKey(recipe), discovery);
    const payload = { recipe, settings, release };
    const scopedBuildKey = buildKey(
      '.',
      { ...payload, installerFacts: { type: release.type, modules: [] } },
      inputs,
    );
    assert.notEqual(scopedBuildKey, legacyBuildKey);
    assert.notEqual(scopedBuildKey, buildKey('.', payload, inputs));
  });
test('existingRecipe matches default and normalized named profiles before context support', () => {
  const recipe = recipeSchema.parse(base),
    rows = [
      { ...recipe, id: 'default', tenantId: 'a', profileName: 'Default', isDefaultProfile: true },
      {
        ...recipe,
        id: 'named',
        tenantId: 'a',
        profileName: 'Engineering',
        isDefaultProfile: false,
      },
    ];
  const store = {
    all: (kind, tenantId) => (kind === 'recipe' ? rows.filter((r) => r.tenantId === tenantId) : []),
  };
  assert.equal(existingRecipe(store, 'a', recipe)?.id, 'default');
  assert.equal(existingRecipe(store, 'a', { ...recipe, profileName: ' default ' })?.id, 'default');
  assert.equal(
    existingRecipe(store, 'a', { ...recipe, profileName: ' ENGINEERING ' })?.id,
    'named',
  );
  assert.equal(existingRecipe(store, 'a', { ...recipe, profileName: 'Other' }), undefined);
  assert.equal(existingRecipe(store, 'b', recipe), undefined);
});

test('byte-sensitive build-key sources are excluded by the repository formatter policy', async () => {
  const ignorePath = fileURLToPath(new URL('../.prettierignore', import.meta.url));
  for (const source of buildKeySourceFiles) {
    const path = fileURLToPath(new URL('../' + source, import.meta.url));
    const info = await getFileInfo(path, { ignorePath, resolveConfig: false });
    assert.equal(info.ignored, true, source);
  }
});
