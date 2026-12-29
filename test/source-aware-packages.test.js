import assert from 'node:assert/strict';
import test from 'node:test';
import * as catalogue from '../server/catalogue.js';
import { recipeSchema } from '../server/domain.js';
import { buildKey } from '../server/reuse.js';
import { powershell } from './installation-generation-fixture.js';
import { tempDir } from './temp.js';
import { resolve } from 'node:path';

test('WinGet install behavior follows the selected installer and manifest fallback', () => {
  const [release] = catalogue.normalizeWinget({
    PackageVersion: 'v2.0.0',
    UpgradeBehavior: 'deny',
    InstallerSuccessCodes: [42],
    ExpectedReturnCodes: [{ InstallerReturnCode: 43, ReturnResponse: 'rebootRequiredToFinish' }],
    Dependencies: { WindowsFeatures: ['FeatureOne'] },
    Installers: [{ InstallerType: 'msi', UpgradeBehavior: 'uninstallPrevious' }],
  });
  assert.equal(release.upgradeBehavior, 'uninstallPrevious');
  assert.deepEqual(release.installerSuccessCodes, [42]);
  assert.deepEqual(release.expectedReturnCodes, [
    { InstallerReturnCode: 43, ReturnResponse: 'rebootRequiredToFinish' },
  ]);
  assert.deepEqual(release.dependencies, { WindowsFeatures: ['FeatureOne'] });
  assert.match(release.readinessWarnings[0], /dependenc/i);
});

test('legacy installer arguments only follow the source when historical metadata corroborates them', () => {
  const parse = (fields) =>
    recipeSchema.parse({
      name: 'Fixture',
      publisher: 'Fixture',
      evergreenName: 'Fixture',
      architecture: 'x64',
      allowedHosts: ['example.test'],
      signerPattern: '*',
      iconSource: 'installer',
      ...fields,
    });
  const historical = { installArgs: '/old' };
  const { resolveInstallArguments } = catalogue;
  assert.equal(resolveInstallArguments(parse({})).installArgsMode, 'source');
  assert.equal(
    resolveInstallArguments(parse({ installArgs: '/old' })).installArgsNeedsReview,
    true,
  );
  assert.deepEqual(resolveInstallArguments(parse({ installArgs: '/old' }), historical), {
    installArgsMode: 'source',
    installArgs: '',
    installArgsNeedsReview: false,
  });
  assert.deepEqual(resolveInstallArguments(parse({ installArgs: '/override' }), historical), {
    installArgsMode: 'override',
    installArgs: '/override',
    installArgsNeedsReview: true,
  });
  assert.equal(
    resolveInstallArguments(parse({ installArgs: '/old', installArgsMode: 'override' }), historical)
      .installArgsMode,
    'override',
  );
});

test('discovery binds source-following to the current selected release after migration', async () => {
  const service = Object.create(catalogue.Catalogue.prototype);
  service.cache = new Map();
  service.variants = async () => ({
    entry: { version: 'v2.0.0' },
    variants: catalogue.normalizeWinget({
      PackageVersion: 'v2.0.0',
      Installers: [
        {
          Architecture: 'x64',
          Scope: 'machine',
          InstallerType: 'msi',
          InstallerUrl: 'https://example.test/install.msi',
          InstallerSha256: 'a'.repeat(64),
          InstallerSwitches: { Custom: 'FEATURE=current' },
        },
      ],
    }),
  });
  const recipe = {
    source: 'winget',
    wingetId: 'Fixture.App',
    architecture: 'x64',
    installArgs: 'FEATURE=previous',
  };
  const current = await service.discover(recipe, {
    historicalRelease: { installArgs: 'FEATURE=previous' },
  });
  assert.equal(current.version, 'v2.0.0');
  assert.equal(current.installArgs, 'FEATURE=current');
  assert.deepEqual(current.installArgsProfile, {
    installArgsMode: 'source',
    installArgsNeedsReview: false,
  });
  assert.deepEqual((await service.discover(recipe)).installArgsProfile, {
    installArgsMode: 'override',
    installArgsNeedsReview: true,
  });
  const variants = service.variants;
  service.variants = async () => {
    const result = await variants();
    return {
      ...result,
      variants: result.variants.map((variant) => ({ ...variant, version: 'v2.0.0-rc.5' })),
    };
  };
  await assert.rejects(service.discover(recipe), { code: 'CUSTOM_DETECTION_REQUIRED' });
  assert.equal(
    (await service.discover({ ...recipe, detectionMode: 'custom' })).version,
    'v2.0.0-rc.5',
  );
});

test('package reuse changes when install argument intent or selected return-code behavior changes', () => {
  const recipe = {
    name: 'Fixture',
    publisher: 'Fixture',
    source: 'winget',
    wingetId: 'Fixture.App',
    architecture: 'x64',
    iconSource: 'installer',
    allowedHosts: ['example.test'],
    signerPattern: '*',
    installArgs: 'FEATURE=selected',
  };
  const release = {
    version: '2.0',
    architecture: 'x64',
    type: 'msi',
    uri: 'https://example.test/install.msi',
    installArgs: 'FEATURE=selected',
  };
  const payload = { recipe, settings: {}, release };
  const original = buildKey(resolve('.'), payload);
  assert.notEqual(
    original,
    buildKey(resolve('.'), { ...payload, recipe: { ...recipe, installArgsMode: 'source' } }),
  );
  assert.notEqual(
    original,
    buildKey(resolve('.'), { ...payload, release: { ...release, installerSuccessCodes: [42] } }),
  );
});

test(
  'device scripts follow successive releases across catalogue entries and installer classes',
  {
    skip: process.platform !== 'win32',
  },
  () => {
    const result = powershell('test/source-aware-packages-fixture.ps1', [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      tempDir('source-aware-packages-'),
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /SOURCE_AWARE_PACKAGES_PASSED/);
  },
);
