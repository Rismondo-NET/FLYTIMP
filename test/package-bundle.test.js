import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import { windowsTest } from './powershell.js';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { priorRemovalRequirement } from './system-golden-confinement.js';
import { mkdirSync, renameSync } from 'node:fs';
import { Catalogue, normalizeWinget } from '../server/catalogue.js';
import { inspectInstallerVersion } from '../server/installer-version.js';
import { assertRecipePreflight, packageFormatOf } from '../public/recipe-validation.js';
import { tempDir } from './temp.js';

const id = 'Fixture.Bundle';
const installer = (extension, type = 'msix') => ({
  Architecture: 'x64',
  InstallerType: type,
  InstallerUrl: 'https://example.test/App-1.2.3.' + extension,
  InstallerSha256: 'A'.repeat(64),
});
const manifest = (...Installers) => ({
  PackageIdentifier: id,
  PackageVersion: '1.2.3',
  Installers,
});
const recipe = {
  source: 'winget',
  wingetId: id,
  architecture: 'x64',
  filters: { installerType: 'msix' },
};
function fixture(data, store) {
  const catalogue = new Catalogue(
    resolve('.'),
    seedWinget(tempDir('package-bundle-'), () => Date.UTC(2026, 10, 30), id, 'Bundle fixture'),
    undefined,
    {
      now: () => Date.UTC(2026, 10, 30),
      store,
    },
  );
  catalogue.yaml = async () => data;
  return catalogue;
}

test('bundle-only WinGet manifests offer a supported msix or appx variant', async () => {
  for (const type of ['msix', 'appx']) {
    const item = installer(type.toUpperCase() + 'BUNDLE?x=1', type);
    const c = fixture(manifest(item));
    const { variants } = await c.variants('winget', id);
    assert.equal(variants[0].supported, true);
    assert.equal(variants[0].type, type);
    assert.equal(
      (await c.discover({ ...recipe, filters: { installerType: type } })).uri,
      item.InstallerUrl,
    );
  }
});

test('a standalone package wins a WinGet installer tie with a bundle of the same type and architecture', async () => {
  const bundle = installer('msixbundle');
  const single = installer('msix');
  assert.equal(normalizeWinget(manifest(bundle, single))[0].uri, single.InstallerUrl);
  const c = fixture(manifest(bundle, single));
  assert.equal((await c.discover(recipe)).uri, single.InstallerUrl);
});

test('source-mode discovery binds an existing line to the actual published build format', async () => {
  const bundle = installer('msixbundle');
  const single = installer('msix');
  const profile = { ...recipe, id: 'recipe', tenantId: 'tenant', installArgsMode: 'source' };
  const build = { release: { type: 'msix', uri: single.InstallerUrl }, msix: { isBundle: true } };
  const store = {
    all: (kind, tenantId) =>
      kind === 'publication' && tenantId === 'tenant'
        ? [{ recipeId: 'recipe', appId: 'app', buildId: 'build' }]
        : [],
    get: (kind, id, tenantId) =>
      kind === 'build' && id === 'build' && tenantId === 'tenant' ? build : undefined,
  };
  assert.equal(
    (await fixture(manifest(bundle, single), store).discover(profile)).uri,
    bundle.InstallerUrl,
  );
  delete build.msix;
  assert.equal(
    (await fixture(manifest(bundle, single), store).discover(profile)).uri,
    single.InstallerUrl,
  );
  await assert.rejects(fixture(manifest(bundle), store).discover(profile), (error) => {
    assert.equal(error.code, 'PACKAGE_FORMAT_CHANGED');
    assert.equal(error.details.replacementFormat, 'bundle');
    return true;
  });
});

test('a saved format conflicting with a published build produces a source decision', async () => {
  const bundle = installer('msixbundle');
  const single = installer('msix');
  const profile = {
    ...recipe,
    id: 'recipe',
    tenantId: 'tenant',
    filters: { ...recipe.filters, packageFormat: 'bundle' },
  };
  const store = {
    all: () => [{ recipeId: 'recipe', appId: 'app', buildId: 'build' }],
    get: () => ({ release: { type: 'msix' }, msix: { isBundle: false } }),
  };
  await assert.rejects(fixture(manifest(bundle, single), store).discover(profile), {
    code: 'PACKAGE_FORMAT_CHANGED',
  });
});

test('an inconclusive Appx download address is unknown until the media is inspected', async () => {
  const bundle = installer('msixbundle');
  const opaque = { ...bundle, InstallerUrl: 'https://example.test/download?name=Setup.msixbundle' };
  const catalogue = fixture(manifest(opaque));
  const result = await catalogue.discover(recipe);
  assert.equal(packageFormatOf(result), 'unknown');
  assert.equal(result.packageFormat, 'unknown');
});

test('an unpublished explicit format also refuses a silent format switch', async () => {
  const profile = { ...recipe, filters: { ...recipe.filters, packageFormat: 'bundle' } };
  const bundle = installer('msixbundle');
  const single = installer('msix');
  assert.equal(
    (await fixture(manifest(single, bundle)).discover(profile)).uri,
    bundle.InstallerUrl,
  );
  await assert.rejects(fixture(manifest(single)).discover(profile), {
    code: 'PACKAGE_FORMAT_CHANGED',
  });
});

test('a manually selected Appx format also reports a source decision on a published line', async () => {
  const bundle = installer('msixbundle');
  const current = {
    ...recipe,
    source: 'manual',
    manualType: 'msix',
    id: 'recipe',
    tenantId: 'tenant',
    filters: {},
  };
  const store = {
    all: () => [{ recipeId: 'recipe', appId: 'app', buildId: 'build' }],
    get: () => ({ release: { type: 'msix' } }),
  };
  const catalogue = fixture(manifest(), store);
  catalogue.runner = async () => ({
    source: 'manual',
    type: 'msix',
    architecture: 'x64',
    version: '2.0',
    uri: bundle.InstallerUrl,
  });
  await assert.rejects(catalogue.discover(current), (error) => {
    assert.equal(error.code, 'PACKAGE_FORMAT_CHANGED');
    assert.equal(error.sourceEvidence.variants[0].uri, bundle.InstallerUrl);
    assert.equal(error.details.replacementFormat, 'bundle');
    return true;
  });
  assert.equal(
    (await catalogue.discover({ ...current, id: undefined, filters: { packageFormat: 'bundle' } }))
      .packageFormat,
    'bundle',
  );
});

test('WinGet includes a declared Store license in current-user variant preflight', async () => {
  const bundle = installer('msixbundle');
  const catalogue = fixture(manifest({ ...bundle, RequiresStoreLicense: true }));
  const { variants } = await catalogue.variants('winget', id, 'x64', { context: 'user' });
  assert.throws(() => assertRecipePreflight({ ...recipe, installContext: 'user' }, variants[0]), {
    code: 'USER_CONTEXT_UNSUPPORTED_OPTION',
  });
});

test('neutral WinGet bundles are offered to arm64 build-time inspection', async () => {
  const item = { ...installer('msixbundle'), Architecture: 'neutral' };
  const single = { ...installer('msix'), Architecture: 'neutral' };
  const c = fixture(manifest(item, single));
  const found = await c.variants('winget', id, 'arm64');
  assert.ok(found.availableArchitectures.includes('arm64'));
  assert.deepEqual(
    found.variants.map((v) => v.uri),
    [item.InstallerUrl],
  );
  const release = await c.discover({ ...recipe, architecture: 'arm64' });
  assert.equal(release.sourceArchitecture, 'neutral');
  assert.equal(release.architecture, 'arm64');
});

test('Evergreen prefers a standalone package only within the same release and variant', async () => {
  const c = fixture(manifest());
  const bundle = {
    type: 'msix',
    architecture: 'x64',
    version: '2.0',
    uri: installer('msixbundle').InstallerUrl,
  };
  const single = { ...bundle, uri: installer('msix').InstallerUrl };
  let candidates = [bundle, { ...single, version: '1.0' }, single];
  c.runner = async () => ({ candidates });
  const profile = { source: 'evergreen', evergreenName: 'FixtureBundle', architecture: 'x64' };
  assert.equal((await c.discover(profile)).uri, single.uri);
  assert.equal(
    (await c.discover({ ...profile, filters: { packageFormat: 'bundle' } })).uri,
    bundle.uri,
  );
  candidates = candidates.slice(0, 2);
  assert.equal((await c.discover(profile)).uri, bundle.uri);
});

const reviewFixture = (name, scratch = tempDir('package-bundle-review-')) =>
  spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      resolve('test/package-bundle-review-fixture.ps1'),
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
      '-Case',
      name,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );

// These need no part of Windows; the others read Appx, icons or file locks.
const portable = ['defaults', 'evergreen', 'build-format', 'empty-filter', 'arm64'];
for (const [name, title] of [
  [
    'publication',
    'install and update publication and replacement retain an x86 bundle requirement',
  ],
  [
    'lifecycle',
    'bundle detection and eligibility use the scope’s bundle only and removal ignores standalone packages',
  ],
  [
    'unknown',
    'unparseable same-family Appx identities stop install and removal and fail detection',
  ],
  [
    'record-evidence',
    'Appx evidence absent or contradictory routes to the bundle unknown path in strict mode',
  ],
  ['marker', 'bundle recovery keeps the release marker and verifies the bundle detection target'],
  ['defaults', 'the bundle reader defaults omitted Architecture to neutral and Type to resource'],
  ['evergreen', 'both Evergreen provider paths normalize bundle types and preserve format'],
  ['build-format', 'strict build inspection checks the binding and discovers an unknown format'],
  ['empty-filter', 'an omitted Evergreen property matches an empty filter'],
  ['cleanup', 'retained media inspection removes only stale scratch folders'],
  ['icon', 'the logo copy refuses understated ZIP sizes and cleans up partial output'],
  ['arm64', 'an x86 bundle with arm64 and no x64 keeps the ordinary x86 target'],
]) {
  (portable.includes(name) ? test : windowsTest)(title, () => {
    const result = reviewFixture(name);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /REVIEW_CASE_PASSED/);
  });
}

test('retained bundle media supplies outer and selected inner installer-version evidence', async () => {
  const scratch = tempDir('package-bundle-version-');
  const result = reviewFixture('audit', scratch);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const files = resolve(scratch, 'Files');
  mkdirSync(files);
  renameSync(resolve(scratch, 'fixture.msixbundle'), resolve(files, 'Installer.msixbundle'));
  const checked = await inspectInstallerVersion(
    resolve('.'),
    {
      sourcePath: scratch,
      installerPrimaryPath: 'Installer.msix',
      msix: { installerPrimaryPath: 'Installer.msixbundle' },
      recipe: { architecture: 'x86' },
      release: {
        type: 'msix',
        version: '3.2.0.0',
        uri: 'https://example.test/setup-5.0.0.msixbundle',
      },
    },
    { now: () => Date.UTC(2026, 10, 30) },
  );
  assert.equal(checked.embedded.IdentityVersion, '5.0.0.0');
  assert.equal(checked.embedded.ProductVersion, '3.2.0.0');
  assert.equal(checked.verdict, 'ok');
});

test('preflight accepts primary bundle addresses and still refuses bundle-only dependencies', () => {
  for (const type of ['msix', 'appx']) {
    const uri = installer(type + 'bundle', type).InstallerUrl;
    assert.doesNotThrow(() => assertRecipePreflight(recipe, { type, uri }));
    assert.doesNotThrow(() =>
      assertRecipePreflight({ source: 'manual', manualType: type, manualUrl: uri }),
    );
    assert.throws(
      () =>
        assertRecipePreflight(
          { ...recipe, installContext: 'user' },
          { type, bundleOnlyDependencies: true },
        ),
      { code: 'USER_CONTEXT_UNSUPPORTED_OPTION', message: /bundle-only/i },
    );
  }
});

windowsTest(
  'bundle reader and generated lifecycle scripts run under Windows PowerShell 5.1 strict mode',
  () => {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/package-bundle-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        tempDir('package-bundle-pwsh-'),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /MSIX_BUNDLE_CHECKS_PASSED/);
  },
);

windowsTest(
  'standalone SYSTEM and current-user scripts preserve the baseline outside the reviewed recovery changes',
  () => {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/msix-standalone-baseline-fixture.ps1'),
        '-Workspace',
        resolve('.'),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    // SHA-256 of installation, removal, detection, eligibility, recovery detection,
    // recovery eligibility and previous removal from the base generator, by context.
    // Recovery detection differs from an early 0.53.0 build only by the profile-bound marker
    // ownership check; bundle support changes none of these standalone outputs.
    const hashes = result.stdout
      .trim()
      .split(/\r?\n/)
      .map((encoded, i) => {
        const script = Buffer.from(encoded, 'base64');
        const historical = [3, 5].includes(i % 7)
          ? priorRemovalRequirement(script, '3.2.0.0')
          : script;
        return createHash('sha256').update(historical).digest('base64');
      });
    assert.deepEqual(hashes, [
      'hbgxyEI/UdrwG6QH8c2cYhaYZVIW7WBF8UAN5iunc84=',
      'JqEqTswzZRfvF+z5DRPUgIqCLB8PBCiXmO8PWb0lcjM=',
      'B2bedtx4Xv5B27VPO58nyIlZaGVcu3BlycLUyrIWVG0=',
      'CyH8f3iP+gBqwSx52Sg9yOiFCo0rFIbK+TGw8ONmrsk=',
      'UIdqgOEgKRhsbqZ6LB9oRRw7L3opY/U5tIKD/7YEBTU=',
      'CyH8f3iP+gBqwSx52Sg9yOiFCo0rFIbK+TGw8ONmrsk=',
      'bJNZVIydJpg1wKCM1nmjqM13EdZI7W1s7L6U+xH/jmc=',
      'a/mJTcWFFv6HWkupk0aKVfECWp9FUePhqHxeYJIeP3c=',
      'jqIEwkfBEOaltI86vvcT43OsnBCNg2D/5nNLWSYDwjA=',
      'dQGdHr/d04aB9sSCUzzjfQseE6Dk8qjsh5SRN13KeRw=',
      '1eZP68kXLA/qW+NotTQgoKwt2HbQznCcTTKvTKqXOuw=',
      '1xrp0iVEpoHOJoNbIGg/jOdiUQn4XelEW7/DIMhQ/4o=',
      '1eZP68kXLA/qW+NotTQgoKwt2HbQznCcTTKvTKqXOuw=',
      'hdDmoxrSNVROF8q/T85s345euKCKdsPcK6llJrNXt3s=',
    ]);
  },
);

test('a bound source offering only the other format proposes a new profile', async () => {
  const bundle = installer('msixbundle');
  const profile = { ...recipe, filters: { ...recipe.filters, packageFormat: 'standalone' } };
  await assert.rejects(fixture(manifest(bundle)).discover(profile), (error) => {
    assert.equal(error.code, 'PACKAGE_FORMAT_CHANGED');
    assert.equal(error.class, 'decision');
    assert.equal(error.retryable, false);
    assert.equal(
      error.message,
      'This application now only offers a bundle. Create a new application profile from that installer, then remove this one.',
    );
    assert.equal(error.details.replacementFormat, 'bundle');
    return true;
  });
});
