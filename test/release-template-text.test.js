// Text that comes from the application source (the release), not from the recipe, reaches the same
// script template substitutions. It is refused at discovery and again before generation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readinessFixture } from './readiness-fixture.js';
import { tempDir } from './temp.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { buildKey } from '../server/reuse.js';
import { defaults, recipeSchema } from '../server/domain.js';
import { runningAppBuildPayload } from '../server/running-app-settings.js';
import {
  assertReleaseTemplateText,
  releaseTemplateTextIssues,
  scriptTemplateReleaseFields,
} from '../server/script-template-text.js';
import { ContentRefresh } from '../server/content-refresh.js';
import { contentArtifacts } from '../server/content-artifacts.js';

const seed = JSON.parse(readFileSync(new URL('../catalog/recipes.json', import.meta.url)))[0];
const fixedNow = Date.parse('2026-11-01T12:00:00Z');
const sourceText = /application source/;

// One reserved value per guarded release field (and per Apps and Features entry property).
const reservedValues = {
  version: { version: '2.0##' },
  type: { type: 'msi##' },
  installerType: { installerType: 'inno##' },
  installArgs: { installArgs: '/S ##legacy' },
};

test('every guarded release field has a reserved value, and clean or odd releases never throw', () => {
  const covered = new Set(Object.keys(reservedValues).map((key) => key.split('.')[0]));
  assert.deepEqual([...covered].sort(), [...scriptTemplateReleaseFields].sort());
  for (const [key, patch] of Object.entries(reservedValues)) {
    const issues = releaseTemplateTextIssues({ version: '1.0', ...patch });
    assert.equal(issues.length, 1, key);
    assert.equal(issues[0].field.split('.')[0], key.split('.')[0], key);
    assert.match(issues[0].message, /contains ##/);
    assert.throws(() => assertReleaseTemplateText({ version: '1.0', ...patch }), {
      status: 422,
      code: 'RELEASE_TEMPLATE_TEXT',
      message:
        /^The application source supplied text that cannot be packaged: .*No package was generated\./,
    });
  }
  const clean = {
    version: '1.0',
    type: 'exe',
    installerType: 'inno',
    installArgs: '/S # single hash',
    productCode: '{ABC}',
    appsAndFeaturesEntries: [
      { DisplayName: 'A', Publisher: 'B', ProductCode: '{C}', UpgradeCode: '' },
    ],
    uri: 'https://downloads.example/a##b.exe', // downloaded, never written into a script
  };
  assert.deepEqual(releaseTemplateTextIssues(clean), []);
  // Reach scripts only as base64 JSON, or not at all: never refused (see the conformance tests).
  assert.deepEqual(
    releaseTemplateTextIssues({
      ...clean,
      productCode: '{##}',
      archiveInstaller: 'setup##.exe',
      appsAndFeaturesEntries: [{ DisplayName: 'App ##', Publisher: '## Ltd', ProductCode: '{##}' }],
    }),
    [],
  );
  for (const odd of [
    null,
    undefined,
    'x',
    7,
    [],
    { appsAndFeaturesEntries: 'x' },
    { appsAndFeaturesEntries: [null, 3] },
  ])
    assert.deepEqual(releaseTemplateTextIssues(odd), []);
});

test('a build whose release carries reserved source text fails typed before generation, for every field', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: fixedNow });
  const now = () => Date.now();
  const dir = tempDir('release-template-build-');
  const store = new Store(join(dir, 'store.db'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: 'fixture',
    settings: defaults,
  });
  const generated = [];
  const runner = async (_root, action, input) => {
    generated.push([action, input]);
    return {};
  };
  const worker = new Worker(store, {}, resolve('.'), dir, runner, {
    now,
    installerVersionInspector: async () => ({ verdict: 'unavailable', embedded: {} }),
  });
  const recipe = store.put('recipe', {
    ...recipeSchema.parse(seed),
    id: 'profile-release-text',
    profileName: 'Release text',
    isDefaultProfile: false,
    tenantId: tenant.id,
  });
  const release = {
    version: '2.0',
    type: 'msi',
    architecture: seed.architecture,
    uri: 'https://downloads.example/setup.msi',
  };
  for (const [key, patch] of Object.entries(reservedValues)) {
    const queued = worker.enqueue(
      'build',
      tenant.id,
      {
        recipeId: recipe.id,
        recipe,
        release,
        settings: defaults,
      },
      'operator',
    );
    // Written directly, as a release stored by an earlier version (or a resumed job) holds it.
    const job = store.put('job', {
      ...queued,
      payload: { ...queued.payload, release: { ...release, ...patch } },
    });
    await worker.run(job);
    const failed = store.get('job', job.id);
    assert.equal(failed.status, 'failed', key);
    assert.equal(failed.code, 'RELEASE_TEMPLATE_TEXT', key);
    assert.match(failed.error, sourceText, key);
    assert.match(failed.error, /No package was generated/, key);
    assert.match(failed.error, new RegExp(key.split('.')[0]), key);
    // The operator cannot fix it in the recipe: no edit-recipe wording or prefix.
    assert.doesNotMatch(failed.error, /^Recipe needs configuration|^EXE recipe is incomplete/, key);
    assert.doesNotMatch(failed.error, /Edit the recipe/, key);
    assert.notEqual(failed.retry?.state, 'waiting', key);
  }
  assert.deepEqual(generated, [], 'no package generation received source text with ##');
  assert.equal(store.all('build').length, 0);
});

async function releaseFixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: fixedNow });
  const f = await readinessFixture();
  t.after(() => f.store.close());
  const release = { ...f.build.release, installArgs: '/S ##legacy' };
  const payload = runningAppBuildPayload(
    f.store,
    { id: 'local' },
    { recipe: f.recipe, release, settings: f.build.settings },
  );
  const legacyBuild = f.store.put('build', {
    ...f.build,
    ...payload,
    id: 'legacy-release-build',
    buildKey: buildKey(resolve('.'), payload),
  });
  return { ...f, legacyBuild, release };
}

test('stored builds and releases with source text that is now reserved still load, and are never current or publishable', async (t) => {
  const f = await releaseFixture(t);
  assert.doesNotThrow(() =>
    buildKey(
      resolve('.'),
      runningAppBuildPayload(
        f.store,
        { id: 'local' },
        { recipe: f.recipe, release: f.release, settings: f.build.settings },
      ),
    ),
  );
  // A release stored by an earlier version for another recipe of the customer.
  const other = f.store.all('recipe', 'local').find((r) => r.id !== f.recipe.id);
  f.store.put('release', { ...f.release, id: 'local:' + other.id, tenantId: 'local' });
  for (const recipe of f.store.all('recipe', 'local'))
    assert.doesNotThrow(() => f.readiness.recipeStatus(recipe), recipe.id);
  // A source problem is never reported as an incomplete recipe; the discovery failure carries it.
  const listed = f.readiness.recipeStatus(other);
  assert.equal(
    listed.issues.some((i) => /application source|##/i.test(i)),
    false,
  );
  assert.notEqual(f.readiness.recipeStatus(f.recipe).buildId, f.legacyBuild.id);
  const stale = f.readiness.status(f.legacyBuild);
  assert.ok(stale.identity, 'the snapshot keeps its identity');
  assert.ok(
    stale.invalidation.some((reason) => sourceText.test(reason) && !/Edit the recipe/.test(reason)),
  );
  assert.throws(() => f.readiness.assertPublish(f.legacyBuild, { updatesOnly: false }), {
    status: 409,
    message: /^Publication blocked: The application source supplied text/,
  });
  assert.deepEqual(f.readiness.status(f.build).invalidation, []);
  assert.equal(f.readiness.assertPublish(f.build, { updatesOnly: false }).allowed, true);
});

test('content refresh never previews generation from a release with source text and says it is the source', async (t) => {
  const f = await releaseFixture(t);
  const prints = {
    schema: 1,
    detection: 'd',
    requirement: 'r',
    requirementProperties: 'p',
    commands: 'c',
    updateCommands: 'u',
    payload: 'x',
    payloadExceptDetection: 'y',
  };
  const previews = [];
  const measure = async (_root, payload) => {
    if (payload.mode === 'preview') previews.push(payload);
    return { ...prints };
  };
  const model = new ContentRefresh(f.store, f.worker, { now: () => fixedNow, measure });
  const publication = f.store.put('publication', {
    id: 'release-pub',
    tenantId: 'local',
    recipeId: f.legacyBuild.recipeId,
    buildId: f.legacyBuild.id,
    buildKey: f.legacyBuild.buildKey,
    version: f.legacyBuild.release.version,
    updatesOnly: false,
    appId: 'release-pub-app',
  });
  const assessed = await model.assess(f.store.get('tenant', 'local'), publication, {
    runtime: { changed: true },
    sources: [],
  });
  assert.equal(assessed.state, 'unknown');
  assert.equal(assessed.errorCode, 'RELEASE_TEMPLATE_TEXT');
  assert.match(assessed.error, sourceText);
  assert.equal(assessed.automaticSafe, false);
  assert.deepEqual(previews, []);
  // The tool's own Node entry point refuses before it starts PowerShell.
  let spawned = 0;
  for (const mode of ['preview', 'Preview', 'PREVIEW', undefined])
    await assert.rejects(
      contentArtifacts(resolve('.'), { mode, recipe: f.recipe, release: f.release }, 1000, {
        spawnProcess: () => {
          spawned++;
          throw Error('must not start');
        },
      }),
      { code: 'RELEASE_TEMPLATE_TEXT' },
      String(mode),
    );
  assert.equal(spawned, 0);
});

// Conformance. The generator may write only the guarded release fields into script text. Every
// other release property it reads is listed here with the reason it cannot carry a marker,
// verified against the generator source (powershell/*.ps1).
const generatorGuardedReleaseReads = {
  msiCustomInstallArgs:
    'Assert-FactoryReleaseReadiness rejects reserved MSI argument text before build staging',
};
const unguardedReleaseReads = {
  installArgsProfile:
    'only read for argument-mode comparison and a static build note; never emitted',
  upgradeBehavior:
    'compared with fixed behavior names; only controls whether a generated guard is included',
  readinessWarnings:
    'reported as build notes and manifest evidence only; never written to script text',
  expectedReturnCodes:
    'converted to numeric codes and fixed outcomes, then emitted as encoded JSON',
  installerSuccessCodes: 'converted to numeric codes, then emitted as encoded JSON',
  architecture:
    'Convert-FactoryArchitecture, then compared with literals and the recipe (Architecture.ps1:114-115, Factory.Core.ps1:138); never emitted',
  applicationArchitectures:
    'only -contains "x64" and "x86" (Architecture.ps1:129); the emitted expression is a fixed string',
  source: 'only compared with the literal winget (Factory.Core.ps1:341)',
  expectedPackageFormat:
    'compared with the format read from installer bytes; never emitted into script text',
  scope:
    'only compared with the literal user (Factory.Core.ps1:403) and recorded in the manifest installation plan (InstallationContext.ps1:48)',
  sha256:
    'hash comparison, a hex-pattern test and manifest.json evidence; never emitted into script text',
  uri: 'passed to the downloader only (Factory.Core.ps1:346); never emitted into script text',
  metadata:
    'only the truthiness of RequiresStoreLicense and BundleOnlyDependencies is read (InstallationContext.ps1:56-57)',
  requiresStoreLicense: 'truthiness test only (InstallationContext.ps1:56)',
  bundleOnlyDependencies: 'truthiness test only (InstallationContext.ps1:57)',
  productCode:
    'reaches scripts only through ConvertTo-FactoryJsonExpression identities (base64 JSON: AutomaticUninstall.ps1:56,62; Detection.ps1:217,227,546,557)',
  appsAndFeaturesEntries:
    'DisplayName, Publisher, ProductCode and UpgradeCode reach scripts only through the same base64 JSON identities (AutomaticUninstall.ps1:51-62; Detection.ps1:213-227,542-557)',
};
// Release properties no generator script reads at all: it reads the recipe's own value instead.
const neverReadFromRelease = {
  archiveInstaller: 'the generator reads $recipe.archiveInstaller (Factory.Core.ps1:319,322,352)',
};
function generatorScripts() {
  // tools/content-artifacts.ps1 reads the release itself before it calls the generator.
  return [
    ...readdirSync(resolve('powershell'))
      // Get-FLYTIMP.ps1 downloads FLYTIMP itself: its $Release is a GitHub release, not an application.
      .filter((name) => name.endsWith('.ps1') && name !== 'Get-FLYTIMP.ps1')
      .map((name) => 'powershell/' + name),
    'tools/content-artifacts.ps1',
  ].map((name) => [name, readFileSync(resolve(name), 'utf8')]);
}
test('every release property the generator reads is guarded or allow-listed with a reason', () => {
  const read = new Map();
  for (const [file, text] of generatorScripts())
    for (const [, name] of text.matchAll(/\$(?:\w+\.)?release\.(\w+)/gi)) {
      const key = name[0].toLowerCase() + name.slice(1);
      read.set(key, [...(read.get(key) || []), file]);
    }
  assert.ok(read.size >= 10, 'the scan finds the generator reads');
  for (const known of [
    'version',
    'installArgs',
    'productCode',
    'appsAndFeaturesEntries',
    'installerType',
    'type',
  ])
    assert.ok(read.has(known), known + ' is read by the generator');
  assert.ok(
    read.get('type').includes('tools/content-artifacts.ps1'),
    'the preview tool is scanned too',
  );
  for (const name of Object.keys(neverReadFromRelease))
    assert.ok(!read.has(name), name + ' is now read from the release: guard it or list it');
  const guarded = new Set([
    ...scriptTemplateReleaseFields,
    ...Object.keys(generatorGuardedReleaseReads),
  ]);
  for (const [name, reason] of Object.entries(generatorGuardedReleaseReads)) {
    assert.ok(read.has(name), name + ' is now unused');
    assert.ok(reason.length > 20);
  }
  const allowed = Object.keys(unguardedReleaseReads);
  for (const name of allowed)
    assert.ok(!guarded.has(name), name + ' is both guarded and allow-listed');
  const unaccounted = [...read.keys()].filter(
    (name) => !guarded.has(name) && !allowed.includes(name),
  );
  assert.deepEqual(unaccounted, [], 'new release properties need a guard or an allow-list reason');
  const unused = allowed.filter((name) => !read.has(name));
  assert.deepEqual(unused, [], 'allow-list entries the generator no longer reads');
  for (const reason of Object.values(unguardedReleaseReads)) assert.ok(reason.length > 20);
});

// Data flow of the release identity values (product code, Apps and Features entries) through the
// generator. Every line, in every function that reads them or the running-app identities built from
// them, that mentions these values or the variables they are assigned to ($entry, $identities, $name)
// is pinned with its allowed shape. A new use fails here until it is added deliberately, after review:
//   build        constructs the identities array (data, never script text)
//   encoded      writes them into a script, and does so through ConvertTo-FactoryJsonExpression (base64 JSON)
//   running-app  hands the same array to the running-app policy, which is encoded the same way
//   msi          reads the installer's own MSI codes (GUID-checked by Assert-FactoryMsiGuids), not release data
//   endpoint     literal text of the generated endpoint script, where $entry is an endpoint variable
//   endpoint-identity  escaped identity variables resolved inside the endpoint script
//   quoted-nonidentity   supports the generated command using guarded installer settings only
const identityLines = [
  ['powershell/AutomaticUninstall.ps1', 'build', '$identities=@()'],
  [
    'powershell/AutomaticUninstall.ps1',
    'build',
    '$identities=@(Get-FactoryDetectionIdentities $Recipe $null $Release | Where-Object {$_.name -and $_.publisher} | ForEach-Object {',
  ],
  [
    'powershell/AutomaticUninstall.ps1',
    'build',
    '@{name=(Convert-FactoryProductName $_.name);publisher=$_.publisher.Trim();lines=@(Get-FactoryProductVersionLines $_.name)}',
  ],
  [
    'powershell/AutomaticUninstall.ps1',
    'build',
    'foreach($entry in @($Release.appsAndFeaturesEntries)){',
  ],
  [
    'powershell/AutomaticUninstall.ps1',
    'build',
    'if($entry.ProductCode -or ($entry.DisplayName -and $entry.Publisher)){',
  ],
  [
    'powershell/AutomaticUninstall.ps1',
    'build',
    '$identities+=@{productCode=[string]$entry.ProductCode;name=[string]$entry.DisplayName;publisher=[string]$entry.Publisher}',
  ],
  [
    'powershell/AutomaticUninstall.ps1',
    'build',
    'if(-not $identities.Count){$identities+=@{productCode=[string]$Release.productCode;name=[string]$Recipe.name;publisher=[string]$Recipe.publisher}}',
  ],
  [
    'powershell/AutomaticUninstall.ps1',
    'encoded',
    '$script+="`$FactoryRegisteredProducts = "+(ConvertTo-FactoryJsonExpression @(Get-FactoryRegisteredProductData $identities))+"`r`n"',
  ],
  [
    'powershell/AutomaticUninstall.ps1',
    'quoted-nonidentity',
    "$arguments=' -Architecture '+$architecture+' -InstallerType '+(Quote-PS $Release.installerType)+' -AdditionalArguments '+(Quote-PS $Recipe.uninstallArgs)+$scope",
  ],
  [
    'powershell/AutomaticUninstall.ps1',
    'encoded',
    '$script+="`$factoryPreviousIdentities = "+(ConvertTo-FactoryJsonExpression @($identities))+"`r`n"',
  ],
  [
    'powershell/AutomaticUninstall.ps1',
    'endpoint-identity',
    '`$factoryPreviousIdentity = Find-FactoryPreviousUninstallIdentity `$factoryPreviousIdentities $architecture `$factoryUpgradeTarget $(Quote-PS $context)',
  ],
  [
    'powershell/AutomaticUninstall.ps1',
    'endpoint-identity',
    '`$factoryUninstall = Get-FactoryAutomaticUninstall -Identities @(`$factoryPreviousIdentity)$arguments',
  ],
  [
    'powershell/AutomaticUninstall.ps1',
    'encoded',
    '$script+="`$factoryUninstall = Get-FactoryAutomaticUninstall -Identities ("+(ConvertTo-FactoryJsonExpression @($identities))+\')\'+$arguments+"`r`n"',
  ],
  [
    'powershell/Detection.ps1',
    'build',
    'function Get-FactoryRegisteredProductData($Identities=$null) {',
  ],
  [
    'powershell/Detection.ps1',
    'build',
    'if($null -eq $Identities){foreach($product in $products){$product};return}',
  ],
  [
    'powershell/Detection.ps1',
    'build',
    'if($FactoryBuildSelections){$FactoryBuildSelections.registeredIdentities.Add(@($Identities))}',
  ],
  [
    'powershell/Detection.ps1',
    'build',
    "$selected=(Invoke-FactoryBuildCatalogue 'registered-products.json' @($products) @{identities=@($Identities)}).result",
  ],
  [
    'powershell/Detection.ps1',
    'build',
    'function Get-FactoryDetectionIdentities($Recipe,$Msi,$Release){',
  ],
  ['powershell/Detection.ps1', 'build', '$identities=@()'],
  [
    'powershell/Detection.ps1',
    'build',
    'if($Recipe.name -and $Recipe.publisher){$identities+=@{name=[string]$Recipe.name;publisher=[string]$Recipe.publisher}}',
  ],
  [
    'powershell/Detection.ps1',
    'build',
    'if($Msi.ProductName -and $Msi.Manufacturer){$identities+=@{name=[string]$Msi.ProductName;publisher=[string]$Msi.Manufacturer}}',
  ],
  ['powershell/Detection.ps1', 'build', 'foreach($entry in @($Release.appsAndFeaturesEntries)){'],
  [
    'powershell/Detection.ps1',
    'build',
    '$name=if($entry.DisplayName){[string]$entry.DisplayName}else{[string]$Recipe.name}',
  ],
  [
    'powershell/Detection.ps1',
    'build',
    'if($name -and ($entry.Publisher -or $entry.ProductCode -or $entry.UpgradeCode)){$identities+=@{name=$name;publisher=[string]$entry.Publisher;productCode=[string]$entry.ProductCode;upgradeCode=[string]$entry.UpgradeCode}}',
  ],
  [
    'powershell/Detection.ps1',
    'build',
    'if($Release.productCode -and $Recipe.name){$identities+=@{name=[string]$Recipe.name;productCode=[string]$Release.productCode}}',
  ],
  [
    'powershell/Detection.ps1',
    'build',
    '$identities+=@{name=[string]$Recipe.name;productCode=$Matches[1]}',
  ],
  ['powershell/Detection.ps1', 'build', '$identities'],
  [
    'powershell/Detection.ps1',
    'build',
    "function Get-FactoryRegisteredQuery($Recipe,$Msi,$Release,[ValidateSet('machine','user')][string]$Context,[bool]$ArchitectureKnown,[bool]$FileProbe,[bool]$NativeMsi=$false,[switch]$AllowPartialMsi){",
  ],
  [
    'powershell/Detection.ps1',
    'build',
    '$identities=@(Get-FactoryDetectionIdentities $Recipe $Msi $Release)',
  ],
  [
    'powershell/Detection.ps1',
    'build',
    '$registeredProbe=$ArchitectureKnown -and -not $FileProbe -and $identities.Count -gt 0 -and',
  ],
  [
    'powershell/Detection.ps1',
    'encoded',
    '$helpers+="`$FactoryRegisteredProducts = "+(ConvertTo-FactoryJsonExpression @(Get-FactoryRegisteredProductData $identities))+"`r`n"',
  ],
  [
    'powershell/Detection.ps1',
    'encoded',
    '$probe="`$identities = "+(ConvertTo-FactoryJsonExpression @($identities))+"`r`n`$versions += @(Get-FactoryRegisteredVersions -Identities `$identities -Architecture "+$expected+$scope+")"',
  ],
  [
    'powershell/Detection.ps1',
    'msi',
    'elseif($Msi -and ($Msi.UpgradeCode -or $Msi.ProductCode) -and -not $Msi.IsWrapper){$probes+=@"',
  ],
  [
    'powershell/Detection.ps1',
    'msi',
    '`$versions += @(foreach (`$product in $(if($Msi.UpgradeCode){"`$installer.RelatedProducts("+(Quote-PS $Msi.UpgradeCode)+")"}else{"@("+(Quote-PS $Msi.ProductCode)+")"})) {',
  ],
  [
    'powershell/Detection.ps1',
    'build',
    '$registered=Get-FactoryRegisteredQuery $Recipe $Msi $Release machine $architectureKnown $fileProbe',
  ],
  [
    'powershell/Detection.ps1',
    'endpoint',
    '`$entry = Get-ItemProperty -LiteralPath `$key -ErrorAction Stop',
  ],
  ['powershell/Detection.ps1', 'endpoint', '`$versions += [string]`$entry.DisplayVersion'],
  [
    'powershell/Detection.ps1',
    'msi',
    '$nativeMsi=$Msi -and ($Msi.UpgradeCode -or $Msi.ProductCode) -and -not $Msi.IsWrapper',
  ],
  [
    'powershell/Detection.ps1',
    'msi',
    "if($Msi.PatchedProductCode){$readOption+=' -PatchedProductCode '+(Quote-PS $Msi.PatchedProductCode)}",
  ],
  [
    'powershell/Detection.ps1',
    'msi',
    '`$versions += @(foreach (`$product in @(Get-FactoryUserMsiProducts -ProductCode $(Quote-PS $Msi.ProductCode) -UpgradeCode $(Quote-PS $Msi.UpgradeCode)$readOption)) {',
  ],
  [
    'powershell/Detection.ps1',
    'build',
    '$registered=Get-FactoryRegisteredQuery $Recipe $Msi $Release user $architectureKnown $fileProbe $nativeMsi -AllowPartialMsi:([bool]$DetectionTarget)',
  ],
  [
    'powershell/InstallerLogging.ps1',
    'running-app',
    '$identities=@(Get-FactoryRunningAppIdentities $Recipe $MsiMetadata $BuildContext.release)',
  ],
  [
    'powershell/InstallerLogging.ps1',
    'build',
    "$config=@{learnedGateEnabled=[bool]$Recipe.runningApp.enabled;markerId=$id;context=$(if($Recipe.installContext -eq 'user'){'user'}else{'system'});signatures=$signatures;discovery=@{enabled=$true;discoverFromInstallLocation=$true;discovery=@{markerId=$id;identities=$identities;profiles=@(Get-FactoryRegisteredProductData $identities);detectionRoot=''}}}",
  ],
  [
    'powershell/RunningAppPolicy.ps1',
    'running-app',
    'function Get-FactoryRunningAppIdentities($Recipe,$Msi,$Release){',
  ],
  [
    'powershell/RunningAppPolicy.ps1',
    'running-app',
    'Get-FactoryDetectionIdentities $Recipe $Msi $Release',
  ],
  [
    'powershell/RunningAppPolicy.ps1',
    'running-app',
    '$identities=@(Get-FactoryRunningAppIdentities $Recipe $MsiMetadata $BuildContext.release)',
  ],
  [
    'powershell/RunningAppPolicy.ps1',
    'running-app',
    '$policy | Add-Member -NotePropertyName discovery -NotePropertyValue @{markerId=$id;identities=$identities;profiles=@(Get-FactoryRegisteredProductData $identities);detectionRoot=$root;architecture=[string]$Recipe.architecture}',
  ],
];
const identityKinds = {
  build: (text) => !/Quote-PS|\$(?:script|probes|helpers|load|install|uninstall)\s*\+?=/.test(text),
  encoded: (text) => /ConvertTo-FactoryJsonExpression/.test(text),
  'running-app': (text) => !/Quote-PS/.test(text),
  msi: (text) => !/\$Release\./.test(text),
  endpoint: (text) => /^`\$entry|`\$entry\./.test(text),
  'endpoint-identity': (text) =>
    /`\$factoryPreviousIdentit(?:y|ies)\b/.test(text) &&
    !/(?<!`)\$factoryPreviousIdentit(?:y|ies)\b/.test(text),
  'quoted-nonidentity': (text) =>
    [...text.matchAll(/Quote-PS (\$[\w.]+)/g)].map(([, value]) => value).join(',') ===
      '$Release.installerType,$Recipe.uninstallArgs' &&
    !/\$(?:entry|identit(?:y|ies)|factoryPreviousIdentit(?:y|ies))\b/.test(text),
};
test('identity values reach generated scripts only as encoded JSON, and every use is pinned', () => {
  const trigger =
    /\$Release\.productCode|appsAndFeaturesEntries|Get-FactoryRunningAppIdentities|Get-FactoryDetectionIdentities|Get-FactoryRegisteredQuery|^function Get-FactoryRegisteredProductData/i;
  const interesting =
    /productCode|appsAndFeaturesEntries|\$entry\b|\$identities|\$factoryPreviousIdentit(?:y|ies)\b|Get-FactoryProductVersionLines \$_\.name|\$Release\.|Get-FactoryRunningAppIdentities|Get-FactoryRegisteredProductData|Get-FactoryDetectionIdentities|Get-FactoryRegisteredQuery/i;
  const found = [];
  for (const [file, text] of generatorScripts()) {
    const lines = text.split(/\r?\n/);
    const starts = lines.flatMap((line, i) => (/^function /i.test(line) ? [i] : []));
    starts.forEach((start, k) => {
      const body = lines.slice(start, starts[k + 1] ?? lines.length);
      if (!body.some((line) => trigger.test(line))) return;
      for (const [i, line] of body.entries())
        if (interesting.test(line)) found.push([file, line.trim(), start + i + 1]);
    });
  }
  const pinned = identityLines.map(([file, , text]) => file + ' | ' + text);
  assert.deepEqual(
    found.map(([file, text]) => file + ' | ' + text),
    pinned,
    'a use of release identity values changed: review that it still reaches scripts only as encoded JSON, then update the pins',
  );
  for (const [file, kind, text] of identityLines)
    assert.ok(identityKinds[kind]?.(text), `${file}: ${kind}: ${text}`);
  assert.equal(identityLines.length, 47);
  assert.deepEqual([...new Set(identityLines.map(([file]) => file))].sort(), [
    'powershell/AutomaticUninstall.ps1',
    'powershell/Detection.ps1',
    'powershell/InstallerLogging.ps1',
    'powershell/RunningAppPolicy.ps1',
  ]);
});

test('both Node entry points to the package generator check the release as well as the recipe', () => {
  const worker = readFileSync(resolve('server/worker.js'), 'utf8'),
    call = worker.search(/\(\s*[\w.]+\s*,\s*'Build'/),
    recipeGuard = worker.lastIndexOf('assertRecipeTemplateText(job.payload.recipe);', call),
    releaseGuard = worker.lastIndexOf('assertReleaseTemplateText(job.payload.release);', call);
  assert.ok(recipeGuard > 0 && releaseGuard > recipeGuard);
  assert.doesNotMatch(
    worker.slice(releaseGuard, call),
    /\bjob\s*=|job\.payload\s*=|job\.payload\.release\s*=/,
  );
  assert.match(worker.slice(call, worker.indexOf('});', call)), /release: job\.payload\.release,/);
  const artifacts = readFileSync(resolve('server/content-artifacts.js'), 'utf8'),
    refusal = artifacts.indexOf('assertReleaseTemplateText(payload.release);');
  assert.ok(refusal > 0 && refusal < artifacts.indexOf('spawnProcess('));
  assert.ok(artifacts.lastIndexOf("payload.mode !== 'measure'", refusal) > 0);
  const refresh = readFileSync(resolve('server/content-refresh.js'), 'utf8'),
    releaseCheck = refresh.indexOf('assertReleaseTemplateText(release);');
  assert.ok(
    releaseCheck > refresh.indexOf('assertRecipeTemplateText(recipe);') &&
      releaseCheck < refresh.indexOf("mode: 'preview'"),
  );
  // Discovery refuses inside the source read, before the release is stored.
  const discovery = worker.indexOf('const reservedText = releaseTemplateTextIssues(result);');
  assert.ok(
    discovery > 0 &&
      discovery < worker.indexOf('sourceReadActive = false;', discovery) &&
      discovery < worker.indexOf("this.store.put('release', releaseValue)"),
  );
});
