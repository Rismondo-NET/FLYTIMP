import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { consoleBadgeSource } from './browser-source.js';
import {
  recipeSchema,
  defaults,
  discoveryKey,
  isPatchRecipe,
  isPatchBuild,
  patchPurposeError,
} from '../server/domain.js';
import { Catalogue } from '../server/catalogue.js';
import { customFingerprint } from '../server/custom-sources.js';
import { createApplication } from '../server/index.js';
import { recipePreflight } from '../public/recipe-validation.js';
import {
  customSourcesFixture,
  customManifest,
  fillCustomUpload,
  customHash,
} from './custom-sources-fixture.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { tempDir } from './temp.js';

const ps = (file, args = []) =>
  spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024 },
  );
const appIcon =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const fixtureProduct = '{CA711C9E-1FCA-4EF4-964A-989C9080E309}';
const patchXml = (product, target, updated) =>
  `<MsiPatch xmlns="http://www.microsoft.com/msi/patch_applicability.xsd" SchemaVersion="1.0.0.0" PatchGUID="{ABCDEF01-2345-6789-ABCD-EF0123456789}" MinMsiVersion="5"><TargetProduct MinMsiVersion="500"><TargetProductCode Validate="true">${product}</TargetProductCode><TargetVersion Validate="true" ComparisonType="Equal" ComparisonFilter="MajorMinorUpdate">${target}</TargetVersion>${updated ? `<UpdatedVersion>${updated}</UpdatedVersion>` : ''}<UpgradeCode Validate="true">{12121212-3434-5656-7878-909090909090}</UpgradeCode></TargetProduct><TargetProductCode>${product}</TargetProductCode></MsiPatch>`;
const base = {
  name: 'Fixture Viewer',
  publisher: 'Fixture Vendor',
  source: 'evergreen',
  evergreenName: 'FixtureViewer',
  architecture: 'x64',
  allowedHosts: ['download.example.test'],
  signerPattern: '*Fixture Vendor*',
  iconSource: 'url',
  iconUrl: 'https://raw.githubusercontent.com/example/icons/main/viewer.png',
};

test(
  'patch applicability is read from real and representative patches, and the device checks follow it',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('factory-msp-');
    const setup = ps(resolve('test/msp-patch-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
    ]);
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    assert.match(setup.stdout, /MSP_PATCH_PASSED:\d+/);
    const cases = JSON.parse(readFileSync(join(scratch, 'cases.json'), 'utf8').replace(/^﻿/, ''));
    assert.equal(cases.length, 19);
    for (const c of cases)
      for (const [kind, output, status] of [
        ['requirement', c.eligible ? 'True' : 'False', 0],
        ['detection', c.detected ? 'Installed' : '', c.detected ? 0 : 1],
      ]) {
        const r = ps(join(scratch, `${c.name}-${kind}.ps1`));
        assert.equal(r.status, status, `${c.name}/${kind}: ${r.stdout}${r.stderr}`);
        assert.equal(r.stdout.trim(), output, `${c.name}/${kind}`);
        assert.equal(r.stderr, '');
      }
  },
);

test('patch profiles are explicit, keep existing discovery keys, and are checked before saving', () => {
  assert.equal(recipeSchema.safeParse(base).success, true);
  assert.equal(
    discoveryKey(recipeSchema.parse(base)),
    discoveryKey(base),
    'installer profiles keep their key',
  );
  assert.equal(JSON.parse(discoveryKey(base)).includes('patch'), false);
  assert.notEqual(
    discoveryKey({ ...base, patch: true }),
    discoveryKey(base),
    'switching to patches discovers again',
  );
  assert.equal(
    recipeSchema.safeParse({ ...base, source: 'winget', wingetId: 'Fixture.Viewer', patch: true })
      .success,
    false,
  );
  assert.equal(
    recipeSchema.safeParse({
      ...base,
      source: 'manual',
      manualUrl: 'https://download.example.test/up.msp',
      manualVersion: '2.1.0',
      manualSha256: 'A'.repeat(64),
      manualType: 'msi',
      patch: true,
    }).success,
    false,
  );
  const manual = recipeSchema.parse({
    ...base,
    source: 'manual',
    manualUrl: 'https://download.example.test/up.msp',
    manualVersion: '2.1.0',
    manualSha256: 'A'.repeat(64),
    manualType: 'msp',
  });
  assert.equal(isPatchRecipe(manual), true);
  assert.equal(isPatchRecipe({ ...base, patch: true }), true);
  assert.equal(isPatchRecipe(base), false);
  assert.equal(isPatchBuild({ release: { type: 'msp' } }), true);
  assert.equal(isPatchBuild({ patchOnly: true, release: { type: 'msi' } }), true);
  assert.equal(isPatchBuild({ release: { type: 'msi' } }), false);
  let check = recipePreflight({ ...base, patch: true });
  assert.equal(check.type, 'msp');
  assert.equal(check.ready, true);
  check = recipePreflight({ ...base, patch: true, iconSource: 'installer' });
  assert.match(check.issues[0].message, /patch has no icon/);
  assert.equal(
    recipePreflight({ ...base, patch: true, iconSource: 'installer', iconBase64: appIcon }).issues
      .length,
    0,
  );
  check = recipePreflight({
    ...base,
    patch: true,
    detectionMode: 'custom',
    detectionScript: "Write-Output 'x'",
  });
  assert.match(check.issues[0].message, /custom update requirement/);
});

test('Evergreen patch variants can be chosen and start a patch profile', async () => {
  const runner = async (_root, action, input) => {
    assert.equal(action, 'Variants');
    assert.equal(input.name, 'AdobeAcrobatDC');
    return {
      items: ['Acrobat', 'Reader'].map((type) => ({
        version: '26.002.21931',
        uri: `https://ardownload2.adobe.com/pub/adobe/acrobat/win/AcrobatDC/2600221931/${type}Upd2600221931.msp`,
        type: 'msp',
        architecture: 'x64',
        sha256: '',
        metadata: { Type: type, Language: 'Multi' },
        source: 'evergreen',
      })),
    };
  };
  const c = new Catalogue(resolve('.'), tempDir('msp-feed-'), runner);
  const { variants, draft, availableArchitectures } = await c.variants(
    'evergreen',
    'AdobeAcrobatDC',
    'x64',
  );
  assert.equal(
    variants.every((v) => v.supported && v.patch),
    true,
  );
  assert.deepEqual(availableArchitectures, ['x64']);
  assert.equal(draft.patch, true);
  assert.equal(draft.iconSource, 'url');
});

test('patch builds are only ever published as update-only apps', async (t) => {
  const graph = new FakeDeploymentGraph(),
    ctx = createApplication({
      dataDir: tempDir('factory-msp-publish-'),
      password: 'Patch publishing fixture 2026',
      graph,
    });
  t.after(() => ctx.store.close());
  const tenant = ctx.store.put('tenant', {
    ...ctx.store.get('tenant', 'local'),
    id: 'lab',
    name: 'Lab',
    directoryId: randomUUID(),
  });
  const patch = ctx.store.put('recipe', {
      ...recipeSchema.parse({ ...base, patch: true }),
      tenantId: tenant.id,
    }),
    installer = ctx.store.put('recipe', {
      ...recipeSchema.parse({ ...base, evergreenName: 'FixtureEditor', name: 'Fixture Editor' }),
      tenantId: tenant.id,
    });
  assert.throws(
    () =>
      ctx.readiness.assertPublish(
        { id: 'b', tenantId: tenant.id, release: { type: 'msp' }, patchOnly: true },
        { updatesOnly: false },
      ),
    new RegExp(patchPurposeError.slice(0, 40)),
  );
  assert.deepEqual(ctx.worker.purposes(tenant, patch.id), [true]);
  assert.notDeepEqual(
    ctx.worker.purposes(tenant, installer.id),
    [true],
    'installer applications keep following their deployments',
  );
  ctx.store.put('release', {
    id: `${tenant.id}:${installer.id}`,
    tenantId: tenant.id,
    recipeId: installer.id,
    type: 'msp',
    version: '2.1.0',
  });
  assert.deepEqual(
    ctx.worker.purposes(tenant, installer.id),
    [true],
    'a custom source that is a patch is update-only too',
  );
  const guided = ctx.worker.guidedDeployment,
    preview = await guided.preview(tenant.id, patch.id);
  assert.equal(preview.patch, true);
  await assert.rejects(
    () =>
      guided.start(
        tenant.id,
        {
          recipeId: patch.id,
          revision: preview.revision,
          requestId: randomUUID(),
          purpose: 'required',
          assignment: {
            target: 'allDevices',
            groupIds: [],
            excludeGroupIds: [],
            intent: 'required',
            deadlineDays: 0,
          },
        },
        'fixture',
      ),
    /patch updates devices that already have the application/,
  );
});

test('custom sources accept patches with an MSI or on their own, and fingerprint them only when present', async (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  const source = f.sources.save('lab', { name: 'Patched suite', mode: 'installer' }, 'tester');
  const begin = (files, extra) =>
    f.sources.begin('lab', source.id, customManifest(files, extra), 'tester');
  const msi = { 'media/setup.msi': 'MSI', 'media/setup.mst': 'MST', 'media/update.msp': 'MSP' };
  for (const [files, extra, pattern] of [
    [
      { 'setup.exe': 'EXE', 'update.msp': 'MSP' },
      { primaryPath: 'setup.exe', patches: ['update.msp'] },
      /applied to an MSI installer/,
    ],
    [
      msi,
      { primaryPath: 'media/setup.msi', patches: ['media/setup.mst'] },
      /must be uploaded \.msp files/,
    ],
    [
      msi,
      { primaryPath: 'media/setup.msi', patches: ['media/update.msp', 'media/update.msp'] },
      /each listed once/,
    ],
    [
      msi,
      { primaryPath: 'media/setup.msi', patches: ['media/missing.msp'] },
      /must be uploaded \.msp files/,
    ],
    [
      { 'update.msp': 'MSP', 'fix.mst': 'MST' },
      { primaryPath: 'update.msp', transforms: ['fix.mst'] },
      /belonging to an MSI installer/,
    ],
  ])
    await assert.rejects(() => begin(files, extra), pattern);
  const upload = await begin(msi, {
    version: '1.1',
    primaryPath: 'media/setup.msi',
    transforms: ['media/setup.mst'],
    patches: ['media/update.msp'],
  });
  const version = await fillCustomUpload(f.sources, upload, msi),
    inspect = f.calls.findLast((c) => c.action === 'InspectCustomSource');
  assert.equal(inspect.payload.type, 'msi');
  assert.deepEqual(
    inspect.payload.patches.map((p) => p.name),
    ['media/update.msp'],
  );
  assert.match(inspect.payload.patches[0].path, /\.msp$/);
  assert.deepEqual(version.patches, ['media/update.msp']);
  const { patches, ...withoutPatches } = version;
  assert.equal(
    customFingerprint({ ...withoutPatches, patches: [] }),
    customFingerprint(withoutPatches),
    'versions without patches keep their fingerprint',
  );
  assert.notEqual(customFingerprint(version), customFingerprint(withoutPatches));
  const standalone = await begin(
    { 'AppUpd210.msp': 'MSP' },
    { version: '2.1.0', primaryPath: 'AppUpd210.msp' },
  );
  await fillCustomUpload(f.sources, standalone, { 'AppUpd210.msp': 'MSP' });
  assert.equal(f.calls.findLast((c) => c.action === 'InspectCustomSource').payload.type, 'msp');
});

test(
  'complete PowerShell builds apply patches with an MSI or as an update-only patch package',
  { skip: process.platform !== 'win32' },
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
    const build = async (name, files, upload, testPatches, recipeExtra = {}) => {
      const source = f.sources.save('lab', { name, mode: 'installer' }, 'tester');
      const version = await fillCustomUpload(
        f.sources,
        await f.sources.begin('lab', source.id, customManifest(files, upload), 'tester'),
        files,
      );
      const recipe = recipeSchema.parse({
        ...starter,
        name,
        source: 'custom',
        customSourceId: source.id,
        customSourceVersionId: version.id,
        requireSignature: false,
        iconSource: 'url',
        iconBase64: appIcon,
        ...recipeExtra,
      });
      const release = f.sources.discover('lab', recipe),
        customSource = await f.sources.resolveBuild('lab', recipe, release),
        outputRoot = join(f.dataDir, name);
      const payloadPath = join(f.dataDir, name + '.json');
      await writeFile(
        payloadPath,
        JSON.stringify({
          recipe,
          release,
          customSource,
          settings: defaults,
          outputRoot,
          runtimeRoot: runtime,
          testPatches,
        }),
      );
      const run = ps(resolve('test/custom-sources-build-fixture.ps1'), [
          '-PayloadPath',
          payloadPath,
        ]),
        line = run.stdout.split(/\r?\n/).find((l) => l.startsWith('CUSTOM_BUILD_RESULT:'));
      return {
        run,
        result: line && JSON.parse(line.slice('CUSTOM_BUILD_RESULT:'.length)),
        read: (file) => readFile(join(outputRoot, file), 'utf8'),
      };
    };
    // An administrative package: MSI, transform and a vendor update applied in the same installation.
    const suite = await build(
      'Suite with update',
      { 'media/setup.msi': 'MSI', 'media/setup.mst': 'MST', 'media/update.msp': 'MSP' },
      {
        version: '1.1',
        primaryPath: 'media/setup.msi',
        transforms: ['media/setup.mst'],
        patches: ['media/update.msp'],
      },
      { 'update.msp': patchXml(fixtureProduct, '1.0', '1.1') },
      { detectionMode: 'automatic' },
    );
    assert.equal(suite.run.status, 0, suite.run.stdout + suite.run.stderr);
    const script = await suite.read('Source/Invoke-AppDeployToolkit.ps1');
    const installLine = script
      .split(/\r?\n/)
      .find((line) => /^\s+Start-ADTMsiProcess -Action Install -FilePath /.test(line));
    const paths = [...installLine.matchAll(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/g)].map(
      (match) => JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')),
    );
    assert.deepEqual(paths, [['media\\setup.mst'], ['media\\update.msp']]);
    assert.match(
      await suite.read('Detect.ps1'),
      /\$target = \[version\]'1\.1\.0\.0'/,
      'detection expects the patched version',
    );
    assert.equal(suite.result.patchOnly, undefined);
    const replacement = '{AABBCCDD-1111-2222-3333-444455556666}';
    const majorPatch = patchXml(fixtureProduct, '1.0', '2.0').replace(
      '</TargetProductCode>',
      `</TargetProductCode><UpdatedProductCode>${replacement}</UpdatedProductCode>`,
    );
    const upgraded = await build(
      'Suite with major patch',
      { 'setup.msi': 'MSI', 'upgrade.msp': 'MSP' },
      { version: '2.0', primaryPath: 'setup.msi', patches: ['upgrade.msp'] },
      { 'upgrade.msp': majorPatch },
      { detectionMode: 'automatic' },
    );
    assert.equal(upgraded.run.status, 0, upgraded.run.stdout + upgraded.run.stderr);
    assert.equal(upgraded.result.msi.ProductCode, fixtureProduct);
    assert.equal(upgraded.result.msi.PatchedProductCode, replacement);
    const installedRule = await upgraded.read('Detect.ps1');
    assert.ok(installedRule.includes(replacement));
    assert.ok(!installedRule.includes(fixtureProduct));
    const eligibilityRule = await upgraded.read('Require-Installed.ps1');
    assert.ok(eligibilityRule.includes(fixtureProduct));
    assert.ok(eligibilityRule.includes(replacement));
    assert.ok(
      (await upgraded.read('Source/Invoke-AppDeployToolkit.ps1')).includes(
        `Start-ADTMsiProcess -Action Uninstall -ProductCode '${replacement}'`,
      ),
    );
    const unsequenced = await build(
      'Suite with conflicting patches',
      { 'setup.msi': 'MSI', 'upgrade.msp': 'MSP', 'fix.msp': 'MSP2' },
      { version: '2.0', primaryPath: 'setup.msi', patches: ['upgrade.msp', 'fix.msp'] },
      { 'upgrade.msp': majorPatch, 'fix.msp': patchXml(fixtureProduct, '1.0', '1.1') },
    );
    assert.notEqual(unsequenced.run.status, 0);
    assert.match(
      unsequenced.run.stdout + unsequenced.run.stderr,
      /cannot sequence a major upgrade patch/,
    );
    // A patch on its own becomes an update-only package that applies it and names what it accepts.
    const update = await build(
      'Viewer update',
      { 'AppUpd210.msp': 'MSP' },
      { version: '2.1.0', primaryPath: 'AppUpd210.msp' },
      {
        'AppUpd210.msp': patchXml(
          '{11111111-2222-3333-4444-555555555555}',
          '2.0.0.42',
          '2.1.0',
        ).replace(
          '</TargetProductCode>',
          '</TargetProductCode><UpdatedProductCode>{66666666-7777-8888-9999-AAAAAAAAAAAA}</UpdatedProductCode>',
        ),
      },
      { detectionMode: 'automatic' },
    );
    assert.equal(update.run.status, 0, update.run.stdout + update.run.stderr);
    assert.equal(update.result.patchOnly, true);
    assert.equal(update.result.updatesSupported, true);
    assert.match(update.result.patch.note, /only updates version 2\.0\.0\. Devices/);
    assert.equal(update.result.patchNote, update.result.patch.note);
    const updateScript = await update.read('Source/Invoke-AppDeployToolkit.ps1');
    assert.match(
      updateScript,
      /Start-ADTMspProcess -FilePath \(Join-Path \$adtSession\.DirFiles 'AppUpd210\.msp'\)/,
    );
    const uninstallLine = updateScript
      .split('\n')
      .find((line) => line.includes('foreach ($factoryProduct in'));
    assert.match(
      uninstallLine,
      /Start-ADTMsiProcess -Action Uninstall -ProductCode \$factoryProduct/,
    );
    assert.deepEqual(
      JSON.parse(
        Buffer.from(uninstallLine.match(/FromBase64String\('([^']+)'\)/)[1], 'base64').toString(
          'utf8',
        ),
      ),
      ['{66666666-7777-8888-9999-AAAAAAAAAAAA}'],
    );
    const requirement = await update.read('Require-Installed.ps1');
    assert.match(requirement, /Test-FactoryPatchTarget/);
    const targetsLine = requirement
      .split('\n')
      .find((line) => line.startsWith('$factoryTargets ='));
    assert.equal(
      JSON.parse(
        Buffer.from(targetsLine.match(/FromBase64String\('([^']+)'\)/)[1], 'base64').toString(
          'utf8',
        ),
      )[0].productCode,
      '{11111111-2222-3333-4444-555555555555}',
    );
    const familyPatch = await build(
      'Major version match',
      { 'Family.msp': 'MSP' },
      { version: '2.1.0', primaryPath: 'Family.msp' },
      {
        'Family.msp': patchXml(fixtureProduct, '2.0.0', '2.1.0').replace(
          'ComparisonFilter="MajorMinorUpdate"',
          'ComparisonFilter="Major"',
        ),
      },
      { detectionMode: 'automatic' },
    );
    assert.equal(familyPatch.run.status, 0, familyPatch.run.stdout + familyPatch.run.stderr);
    assert.doesNotMatch(familyPatch.result.patch.note || '', /only updates version 2\.0\.0/);
    // A patch that keeps the product version cannot be detected by version unless the profile says how.
    const small = await build(
      'Small update',
      { 'Small.msp': 'MSP' },
      { version: '2.1.0', primaryPath: 'Small.msp' },
      { 'Small.msp': patchXml('{11111111-2222-3333-4444-555555555555}', '2.1.0', '') },
      { detectionMode: 'automatic' },
    );
    assert.notEqual(small.run.status, 0);
    assert.match(small.run.stdout + small.run.stderr, /does not change the version/);
    const custom = await build(
      'Version-neutral patch',
      { 'Hotfix.msp': 'MSP' },
      { version: '2.1.0', primaryPath: 'Hotfix.msp' },
      { 'Hotfix.msp': patchXml(fixtureProduct, '2.1.0', '2.1.0') },
      {
        detectionMode: 'custom',
        detectionScript:
          "if (Test-Path -LiteralPath 'HKLM:\\SOFTWARE\\Fixture\\Hotfix') { 'Installed'; exit 0 }; exit 1",
        requirementScript: "Write-Output 'True'",
      },
    );
    assert.equal(custom.run.status, 0, custom.run.stdout + custom.run.stderr);
    assert.equal(custom.result.updatesSupported, true);
    assert.match(await custom.read('Detect.ps1'), /Fixture\\Hotfix/);
    const gated = await custom.read('Require-Installed.ps1');
    assert.match(gated, /if \(-not \$factoryPatchApplicable\).*?False[\s\S]+Write-Output 'True'/);
  },
);

test('a finished patch build says which version the patch updates', () => {
  const c = {};
  runInNewContext(
    readFileSync(new URL('../public/installation-context-ui.js', import.meta.url), 'utf8') +
      '\n' +
      consoleBadgeSource +
      '\n' +
      readFileSync(new URL('../public/job-ui.js', import.meta.url), 'utf8'),
    c,
  );
  const note =
    'This patch only updates version 2.0.0. Devices with another version are not offered it.';
  assert.equal(
    c.jobOutcome({ kind: 'build', status: 'succeeded', result: { patchNote: note } }),
    'Package ready. ' + note,
  );
  assert.equal(c.jobOutcome({ kind: 'build', status: 'succeeded', result: {} }), 'Package ready.');
});

test('the publish dialog offers only update-only publishing for a patch', () => {
  const c = {
    esc: (v) => String(v ?? ''),
    profileLabel: (r) => r.name,
    state: { tenant: { name: 'Lab' } },
    readinessSummary: { policy: { enabled: false } },
  };
  runInNewContext(
    readFileSync(new URL('../public/installation-context-ui.js', import.meta.url), 'utf8') +
      '\n' +
      readFileSync(new URL('../public/delivery-ui.js', import.meta.url), 'utf8'),
    c,
  );
  assert.match(
    c.publishFormMarkup({
      recipe: { name: 'Viewer' },
      release: { version: '2.1.0', type: 'msp' },
      patchOnly: true,
    }),
    /value="install" disabled/,
  );
  assert.doesNotMatch(
    c.publishFormMarkup({ recipe: { name: 'Viewer' }, release: { version: '2.1.0', type: 'msi' } }),
    /value="install" disabled/,
  );
});
