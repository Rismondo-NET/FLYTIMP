import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { defaults } from '../server/domain.js';
import {
  buildKey,
  buildKeyInputs,
  buildKeySourceFiles,
  currentBuildKey,
  isCurrentBuild,
  scopedBuildKeyVersion,
} from '../server/reuse.js';
import * as selectors from '../powershell/BuildCatalogue.mjs';
import { generationFixture, powershell } from './installation-generation-fixture.js';
import { tempDir } from './temp.js';

const root = resolve('.');

test(
  'the PowerShell catalogue selector requires an existing configured Node executable',
  { skip: process.platform !== 'win32' },
  () => {
    const selector = resolve('powershell/BuildCatalogue.ps1').replaceAll("'", "''");
    const select = (node) => {
      const env = { ...process.env, FACTORY_NODE_EXECUTABLE: node };
      if (node === undefined) delete env.FACTORY_NODE_EXECUTABLE;
      return spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$ErrorActionPreference='Stop'; . '${selector}'; Invoke-FactoryBuildCatalogue 'registered-products.json' @() @{identities=@()} | ConvertTo-Json -Compress`,
        ],
        { env, encoding: 'utf8', windowsHide: true, timeout: 60000 },
      );
    };
    for (const node of [undefined, join(tempDir('missing-factory-node-'), 'node.exe')]) {
      const result = select(node);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /FACTORY_NODE_EXECUTABLE/);
    }
    const result = select(process.execPath);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).result, []);
  },
);

test('scoped keys refuse unknown and missing generator modules', () => {
  const recipe = JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0];
  const payload = { recipe, release: { version: '1.0', type: 'exe' }, settings: defaults };
  assert.throws(
    () => buildKey(root, { ...payload, installerFacts: { modules: ['powershell/Unknown.ps1'] } }),
    /unknown module/i,
  );
  const inputs = buildKeyInputs(root);
  inputs.sources[buildKeySourceFiles.indexOf('powershell/DesktopShortcuts.ps1')] = '';
  assert.throws(
    () =>
      buildKey(
        root,
        { ...payload, installerFacts: { modules: ['powershell/DesktopShortcuts.ps1'] } },
        inputs,
      ),
    /missing module/i,
  );
});

test('stored scoped builds with retired or missing modules are stale', () => {
  const recipe = JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0];
  const release = { version: '1.0', type: 'exe' };
  const payload = { recipe, release, settings: defaults };
  const available = 'powershell/DesktopShortcuts.ps1';
  const installerFacts = { type: 'exe', modules: [available] };
  const build = {
    release,
    installerFacts,
    buildKeyVersion: scopedBuildKeyVersion,
    buildKey: buildKey(root, { ...payload, installerFacts }),
  };
  assert.equal(isCurrentBuild(root, payload, build), true);
  const retired = {
    ...build,
    installerFacts: { ...installerFacts, modules: ['powershell/Retired.ps1'] },
  };
  assert.equal(currentBuildKey(root, payload, retired), null);
  assert.equal(isCurrentBuild(root, payload, retired), false);
  const inputs = buildKeyInputs(root);
  inputs.sources[buildKeySourceFiles.indexOf(available)] = '';
  assert.equal(currentBuildKey(root, payload, build, inputs), null);
  assert.equal(isCurrentBuild(root, payload, build, inputs), false);
});
test(
  'fixture builds record invoked modules, copied support and embedded helpers',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const fixture = await generationFixture(t);
    const msix = tempDir('trace-msix-');
    const media = powershell('test/user-msix-package-fixture.ps1', ['-Output', msix]);
    assert.equal(media.status, 0, media.stdout + media.stderr);
    const dependency = readFileSync(join(msix, 'dependency.msix'));
    const patchXml =
      '<MsiPatch PatchGUID="{ABCDEF01-2345-6789-ABCD-EF0123456789}"><TargetProduct><TargetProductCode>{CA711C9E-1FCA-4EF4-964A-989C9080E309}</TargetProductCode><TargetVersion Validate="true" ComparisonType="Equal">0.9</TargetVersion><UpdatedVersion>1.0</UpdatedVersion></TargetProduct></MsiPatch>';
    for (const [name, options, expected] of [
      ['exe', { type: 'exe' }, { support: ['RunningAppDiscovery.ps1', 'RunningAppRollback.ps1'] }],
      ['msi', { type: 'msi' }, { embedded: ['Convert-FactoryProductName'] }],
      [
        'off',
        { type: 'exe', recipe: { updateResilience: 'off', runningApp: { enabled: false } } },
        {},
      ],
      [
        'user-msi',
        { recipe: { installContext: 'user' }, release: { scope: 'user' }, msi: { ALLUSERS: '2' } },
        {
          embedded: ['Test-FactoryUserIdentity', 'Get-FactoryMsiArchitecture'],
          modules: ['AutomaticUninstall.ps1'],
        },
      ],
      [
        'user-msix',
        {
          type: 'msix',
          installerBytes: readFileSync(join(msix, 'main.msix')),
          files: { 'deps/framework.msix': dependency },
          recipe: {
            installContext: 'user',
            requireSignature: true,
            signerPattern: 'CN=Fixture Vendor, O=Fixture Vendor',
            msixDependencies: [
              {
                path: 'deps/framework.msix',
                sha256: createHash('sha256').update(dependency).digest('hex'),
              },
            ],
          },
        },
        { modules: ['Msix.ps1'] },
      ],
      [
        'zip',
        {
          type: 'exe',
          recipe: {
            archiveInstaller: 'payload/inner.exe',
            uninstallMode: 'registry',
            uninstallRegistryKey:
              'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Fixture',
          },
          release: { type: 'zip', uri: 'https://example.test/fixture.zip' },
          payload: { testLocalArchive: true },
        },
        { embedded: ['Split-FactoryUninstallCommand'], modules: ['AutomaticUninstall.ps1'] },
      ],
      [
        'msp',
        { type: 'msp', payload: { testPatches: { 'setup.msp': patchXml } } },
        { modules: ['Patch.ps1'] },
      ],
      [
        'script',
        {
          mode: 'script',
          recipe: { detectionMode: 'custom', detectionScript: "Write-Output 'fixture'" },
        },
        {},
      ],
      [
        'icon',
        {
          payload: (recipe) => ({
            recipe: { ...recipe, iconUrl: 'https://example.test/icon.png', iconBase64: '' },
            testIconRefused: 'fallback',
            testInstallerIcon: recipe.iconBase64,
          }),
        },
        { modules: ['InstallerIcon.ps1'] },
      ],
    ]) {
      const build = await fixture.build('trace-' + name, {
        ...options,
        fixtureScript: 'test/trace-build-modules-fixture.ps1',
        payload: (recipe) => ({
          markerId: '928f65ec-9011-5db8-b0af-b8537fafddbd',
          ...(typeof options.payload === 'function' ? options.payload(recipe) : options.payload),
        }),
      });
      assert.equal(
        build.process.status,
        0,
        name + ': ' + build.process.stdout + build.process.stderr,
      );
      const { invoked, support, embedded } = JSON.parse(
        build.process.stdout.match(/^BUILD_MODULE_TRACE:(.+)$/m)?.[1],
      );
      const modules = build.result.installerFacts.modules;
      assert.ok(invoked.includes('powershell/Factory.Core.ps1'), name + ' trace must run');
      assert.ok(
        invoked.includes('powershell/DesktopShortcuts.ps1'),
        name + ' shortcut call must be traced',
      );
      assert.ok(
        invoked.includes('powershell/CodeSigning.ps1'),
        name + ' signing call must be traced',
      );
      for (const module of invoked)
        assert.ok(modules.includes(module), name + ' invoked ' + module);
      for (const file of support)
        assert.ok(modules.includes(file.module), name + ' copied ' + file.name);
      for (const fn of embedded)
        assert.ok(modules.includes(fn.module), name + ' embedded ' + fn.name);
      for (const file of expected.support || [])
        assert.ok(
          support.some((f) => f.name === file),
          name + ' must copy ' + file,
        );
      for (const fn of expected.embedded || [])
        assert.ok(
          embedded.some((f) => f.name === fn),
          name + ' must embed ' + fn,
        );
      for (const module of expected.modules || [])
        assert.ok(modules.includes('powershell/' + module), name + ' requires ' + module);
      assert.equal(modules.includes('powershell/Msix.ps1'), name === 'user-msix');
      assert.equal(
        invoked.includes('powershell/InstallerIcon.ps1'),
        name === 'icon',
        name + ' installer icon extraction',
      );
      assert.equal(
        modules.includes('powershell/InstallerIcon.ps1'),
        name === 'icon',
        name + ' installer icon module',
      );
    }

    const script = await fixture.build('trace-script-with-installer-icon', {
      mode: 'script',
      recipe: { detectionMode: 'custom', detectionScript: "Write-Output 'fixture'" },
      payload: (recipe) => ({
        recipe: { ...recipe, iconSource: 'installer', iconBase64: '' },
        testIconRefused: 'fallback',
        testInstallerIcon: recipe.iconBase64,
      }),
    });
    // A script package keeps using its associated icon, so the icon module is part of its key.
    assert.equal(script.process.status, 0, script.failure?.error || script.process.stderr);
    assert.ok(
      script.result.installerFacts.modules.includes('powershell/InstallerIcon.ps1'),
      'script icon module',
    );
  },
);

test(
  'product names normalize identically in Node and Windows PowerShell',
  { skip: process.platform !== 'win32' },
  () => {
    const corpus = [
      'Fixture (x64)',
      'Fixture v1.2.3 (en-US)',
      '  Fixture\t Tool\t v2.0\t',
      '\u0085Fixture\u0085v1.2\u0085 (x64)\u0085',
      '\uFEFFFixture\uFEFFv1.2\uFEFF',
      '\u00a0Fixture\u00a0v1.2\u00a0',
      'Fixture (x64\u0085en-US)\t',
      'Fixture\u0085\u00a0\t Tool',
      'Fixture\uFEFF(x64)',
      'Fixture (Enterprise)',
    ];
    const file = join(tempDir('normalizer-parity-'), 'names.json');
    writeFileSync(file, JSON.stringify(corpus));
    const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
    const script = `$ErrorActionPreference='Stop'
    . ${quote(resolve('powershell/Detection.ps1'))}
    $values = Get-Content -LiteralPath ${quote(file)} -Raw -Encoding UTF8 | ConvertFrom-Json
    $normalized = @($values | ForEach-Object { Convert-FactoryProductName $_ })
    [Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $normalized -Compress))))`;
    const run = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(run.status, 0, run.stderr);
    const expected = JSON.parse(Buffer.from(run.stdout.trim(), 'base64').toString('utf8'));
    assert.deepEqual(
      corpus.map((value) => selectors.normalizeProductName(value)),
      expected,
    );
  },
);
