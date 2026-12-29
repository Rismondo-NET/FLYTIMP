// Stored recipes and build snapshots from releases before the script-template reserved-text rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readinessFixture } from './readiness-fixture.js';
import { tempDir } from './temp.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { buildKey, buildKeyInputs } from '../server/reuse.js';
import { defaults, recipeSchema } from '../server/domain.js';
import { runningAppBuildPayload } from '../server/running-app-settings.js';
import { exportProfile, resolveProfile, serializePortable } from '../server/portable-profiles.js';
import { scriptTemplateRecipeFields } from '../server/script-template-text.js';
import { ContentRefresh } from '../server/content-refresh.js';
import { contentArtifacts } from '../server/content-artifacts.js';
import { sourceSites, enclosingSite } from './source-sites.js';

const seed = JSON.parse(readFileSync(new URL('../catalog/recipes.json', import.meta.url)))[0];
const reserved = /contains ##, which is reserved for script template markers/;

// One legacy value per enforced field, valid for every other rule of that field.
const legacyValues = {
  name: 'Legacy ## Name',
  publisher: 'Legacy ## Publisher',
  installArgs: '/S ##legacy',
  uninstallFile: '%ProgramFiles%\\Legacy\\##uninstall.exe',
  uninstallArgs: '/S ##legacy',
  uninstallRegistryKey: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Legacy##',
  desktopShortcutMSIArgs: 'NOSHORTCUT=##1',
  desktopShortcutEXEArgs: '/NoShortcut ##',
  manualVersion: undefined,
  archiveInstaller: 'setup##.exe',
  msixDependencies: [{ path: 'deps/##runtime.msix', sha256: 'b'.repeat(64) }],
  updaterActions: [{ type: 'installArgument', value: 'UPDATES=##0' }],
};

test('every enforced field holds legacy text that still parses on read', () => {
  for (const field of scriptTemplateRecipeFields) {
    if (field === 'manualVersion') continue; // its own rule admits only dotted numbers
    assert.ok(Object.hasOwn(legacyValues, field), field);
    const recipe = { ...seed, [field]: legacyValues[field] };
    assert.doesNotThrow(() => recipeSchema.parse(recipe), field);
  }
});

test('the recipe-scoped key deliberately supersedes the legacy format for clean recipes', () => {
  // Computed on the unmodified base commit with the same recipes and release.
  const fixtures = [
    {
      name: 'Fixture Browser',
      publisher: 'Fixture Vendor',
      source: 'evergreen',
      evergreenName: 'FixtureBrowser',
      architecture: 'x64',
      filters: { Type: 'msi' },
      allowedHosts: ['downloads.example'],
      iconUrl: 'https://downloads.example/icon.png',
      signerPattern: 'CN="Fixture Vendor", O="Fixture Vendor"',
      installArgs: '/qn ALLUSERS=1 # single hash',
    },
    {
      name: 'Fixture Tool',
      publisher: 'Fixture Labs',
      source: 'winget',
      wingetId: 'Fixture.Tool',
      architecture: 'x64',
      allowedHosts: [],
      iconSource: 'installer',
      signerPattern: '*',
      requireSignature: false,
      installMode: 'custom',
      installArgs: '/S /D=%ProgramFiles%\\Fixture',
      uninstallMode: 'registry',
      uninstallRegistryKey: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\FixtureTool',
      desktopShortcutEXEArgs: '/NoShortcut',
      msixDependencies: [{ path: 'deps/runtime.msix', sha256: 'b'.repeat(64) }],
    },
  ];
  const release = {
    version: '1.2.3',
    architecture: 'x64',
    type: 'msi',
    uri: 'https://downloads.example/app.msi',
    sha256: 'a'.repeat(64),
  };
  const legacy = [
    'c2662b54d348588884f580188f0b26687518b81c8a5410034b0c42896fa55d1b',
    '255ca31b16c3bb8349ae4205659a3d9e7f4d46e821dec419c3ca4e39a8da39c9',
  ];
  const inputs = buildKeyInputs(resolve('.'));
  for (const [index, recipe] of fixtures.entries()) {
    const payload = { recipe, settings: defaults, release };
    const scoped = buildKey(
      resolve('.'),
      { ...payload, installerFacts: { type: release.type, modules: [] } },
      inputs,
    );
    assert.notEqual(scoped, legacy[index]);
    assert.notEqual(scoped, buildKey(resolve('.'), payload, inputs));
  }
});

const fixedNow = Date.parse('2026-11-01T12:00:00Z');
async function legacyFixture(t) {
  // One clock for every service the fixture creates; its fixed build date is earlier.
  t.mock.timers.enable({ apis: ['Date'], now: fixedNow });
  const f = await readinessFixture();
  t.after(() => f.store.close());
  // The fixture's own recipe and build stay clean; a second customer recipe is legacy.
  const other = f.store.all('recipe', 'local').find((r) => r.id !== f.recipe.id);
  const legacy = f.store.put('recipe', { ...other, installArgs: '/S ##legacy' });
  const payload = runningAppBuildPayload(
    f.store,
    { id: 'local' },
    { recipe: legacy, release: f.build.release, settings: f.build.settings },
  );
  const legacyBuild = f.store.put('build', {
    ...f.build,
    ...payload,
    id: 'legacy-build',
    recipeId: legacy.id,
    buildKey: buildKey(resolve('.'), payload),
  });
  f.store.put('release', { ...f.build.release, id: 'local:' + legacy.id, tenantId: 'local' });
  return { ...f, legacy, legacyBuild };
}

test('a legacy recipe and build snapshot never make readiness or publication of others throw', async (t) => {
  const f = await legacyFixture(t);
  for (const recipe of f.store.all('recipe', 'local'))
    assert.doesNotThrow(() => f.readiness.recipeStatus(recipe), recipe.id);
  const status = f.readiness.recipeStatus(f.legacy);
  assert.equal(status.recipeComplete, false);
  assert.ok(
    status.issues.some((issue) => /^Install arguments/.test(issue) && reserved.test(issue)),
  );
  assert.notEqual(status.packageSummary.state, 'current');
  assert.equal(status.buildId, null);

  const stale = f.readiness.status(f.legacyBuild);
  assert.ok(stale.identity, 'the legacy snapshot keeps its identity');
  assert.ok(stale.invalidation.some((reason) => /Recipe text contains ##/.test(reason)));
  assert.throws(() => f.readiness.assertPublish(f.legacyBuild, { updatesOnly: false }), {
    status: 409,
    message: /^Publication blocked: Recipe text contains ##/,
  });
  assert.deepEqual(f.readiness.status(f.build).invalidation, []);
  assert.equal(f.readiness.assertPublish(f.build, { updatesOnly: false }).allowed, true);
  assert.equal(f.readiness.recipeStatus(f.recipe).buildId, f.build.id);
});

test('a build of a legacy recipe fails typed before reuse and generation, for every field', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: fixedNow });
  const now = () => Date.now();
  const dir = tempDir('legacy-template-build-');
  const store = new Store(join(dir, 'store.db'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: 'fixture',
    settings: defaults,
  });
  const generated = [];
  const runner = async (_root, action, input) => {
    assert.equal(action, 'Build');
    generated.push(input);
    return {};
  };
  const worker = new Worker(store, {}, resolve('.'), dir, runner, {
    now,
    installerVersionInspector: async () => ({ verdict: 'unavailable', embedded: {} }),
  });
  const release = {
    version: '2.0',
    type: 'msi',
    architecture: seed.architecture,
    uri: 'https://downloads.example/setup.msi',
  };
  for (const field of scriptTemplateRecipeFields) {
    if (field === 'manualVersion') continue;
    const clean = store.put('recipe', {
      ...recipeSchema.parse(seed),
      id: 'profile-' + field,
      profileName: 'Legacy ' + field,
      isDefaultProfile: false,
      tenantId: tenant.id,
    });
    const queued = worker.enqueue(
      'build',
      tenant.id,
      {
        recipeId: clean.id,
        recipe: clean,
        release,
        settings: defaults,
      },
      'operator',
    );
    // The stored record predates the rule: written directly, as an earlier release stored it.
    const recipe = store.put('recipe', { ...clean, [field]: legacyValues[field] });
    const job = store.put('job', { ...queued, payload: { ...queued.payload, recipe } });
    await worker.run(job);
    const failed = store.get('job', job.id);
    assert.equal(failed.status, 'failed', field);
    assert.equal(failed.code, 'RECIPE_TEMPLATE_TEXT', field);
    assert.match(failed.error, /^Recipe needs configuration: /, field);
    assert.match(failed.error, reserved, field);
    assert.notEqual(failed.retry?.state, 'waiting', field);
  }
  assert.deepEqual(generated, [], 'no package generation received recipe text with ##');
  assert.equal(store.all('build').length, 0);
});

test('the console workspace loads, the operator edits the recipe and the old build stays stale', async (t) => {
  const f = await legacyFixture(t);
  const server = f.app.listen(0, '127.0.0.1');
  t.after(() => new Promise((done) => server.close(done)));
  await new Promise((done) => server.once('listening', done));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const r = await fetch(base + path, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  const login = await api('/login', 'POST', {
    username: 'admin',
    password: 'Readiness fixture password 2026',
  });
  cookie = login.headers.get('set-cookie').split(';')[0];
  csrf = login.data.csrf;

  const readiness = await api('/tenants/local/readiness');
  assert.equal(readiness.status, 200);
  assert.equal(readiness.data.recipes.length, f.store.all('recipe', 'local').length);
  const listed = readiness.data.recipes.find((r) => r.recipeId === f.legacy.id);
  assert.ok(listed.issues.some((issue) => reserved.test(issue)));
  assert.equal((await api('/tenants/local/builds/legacy-build/readiness')).status, 200);
  assert.equal((await api(`/tenants/local/recipes/${f.legacy.id}/transfer`)).status, 200);

  const { id, tenantId, createdAt, updatedAt, ...editable } = f.store.get(
    'recipe',
    f.legacy.id,
    'local',
  );
  // Saving still refuses the reserved text, with the same message as before.
  const refused = await api('/tenants/local/recipes/' + f.legacy.id, 'PUT', editable);
  assert.equal(refused.status, 400);
  assert.match(JSON.stringify(refused.data), /Text cannot contain ## \(reserved for script/);
  const saved = await api('/tenants/local/recipes/' + f.legacy.id, 'PUT', {
    ...editable,
    installArgs: '/S',
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const edited = f.readiness.recipeStatus(f.store.get('recipe', f.legacy.id, 'local'));
  assert.equal(
    edited.issues.some((issue) => reserved.test(issue)),
    false,
  );
  const old = f.readiness.status(f.legacyBuild);
  assert.ok(old.invalidation.includes('Recipe revision changed'));
  assert.ok(old.invalidation.some((reason) => /Recipe text contains ##/.test(reason)));
});

test('portable export of a legacy recipe works and its import is refused', async (t) => {
  const f = await legacyFixture(t);
  const legacy = f.store.put('recipe', { ...f.legacy, publisher: 'Legacy ## Publisher' });
  const document = exportProfile(legacy);
  assert.equal(document.spec.recipe.publisher, 'Legacy ## Publisher');
  const bindings = Object.fromEntries(
    Object.entries(document.spec.references).map(([field, name]) => [name, legacy[field]]),
  );
  assert.throws(
    () => resolveProfile(serializePortable(document), bindings),
    /Text cannot contain ## \(reserved for script template markers\)/,
  );
});

test('content refresh never previews generation from a legacy recipe and asks for an edit', async (t) => {
  const f = await legacyFixture(t);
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
    if (payload.mode === 'preview') previews.push(payload.recipe);
    return { ...prints };
  };
  const model = new ContentRefresh(f.store, f.worker, { now: () => fixedNow, measure });
  const publish = (id, build) =>
    f.store.put('publication', {
      id,
      tenantId: 'local',
      recipeId: build.recipeId,
      buildId: build.id,
      buildKey: build.buildKey,
      version: build.release.version,
      updatesOnly: false,
      appId: id + '-app',
    });
  const tenant = f.store.get('tenant', 'local');
  // Changed generator inputs: no retained build matches, so the clean recipe is previewed.
  const inputs = { runtime: { changed: true }, sources: [] };
  const legacy = await model.assess(tenant, publish('legacy-pub', f.legacyBuild), inputs);
  assert.equal(legacy.state, 'unknown');
  assert.equal(legacy.errorCode, 'RECIPE_TEMPLATE_TEXT');
  assert.match(legacy.error, reserved);
  assert.equal(legacy.automaticSafe, false);
  const clean = await model.assess(tenant, publish('clean-pub', f.build), inputs);
  assert.equal(clean.errorCode, null);
  assert.equal(previews.length, 1, 'the clean recipe is still previewed');
  assert.ok(previews.every((recipe) => !JSON.stringify(recipe).includes('##')));
  // The tool's own Node entry point refuses a preview without starting PowerShell.
  // The tool compares its mode without regard to case, so every mode but an exact measure is refused.
  let spawned = 0;
  for (const mode of ['preview', 'Preview', 'PREVIEW', 'Measure', undefined])
    await assert.rejects(
      contentArtifacts(resolve('.'), { mode, recipe: f.legacy }, 1000, {
        spawnProcess: () => {
          spawned++;
          throw Error('must not start');
        },
      }),
      { code: 'RECIPE_TEMPLATE_TEXT' },
      String(mode),
    );
  assert.equal(spawned, 0);
});

// Conformance: the strict schemas parse only at reviewed save and import entry points.
// The list names the call sites only. That the editor routes really refuse ## in every reserved field (so no route
// parses a schema that lacks the refinement) is proved through POST and PUT in test/recipe-clearing.test.js.
test('read and execution paths never parse the strict recipe schemas', () => {
  assert.deepEqual(
    sourceSites('server', /\brecipe(?:Save|Rewrite|EditSave|EditBody)Schema\b/g),
    [
      'automation-api.js:(import)',
      'automation-api.js:tick',
      'automation-api.js:tick',
      'desired-configuration.js:(import)',
      'desired-configuration.js:validateValue',
      'domain.js:recipeEditBodySchema',
      'domain.js:recipeEditSaveSchema',
      'domain.js:recipeEditSaveSchema',
      'domain.js:recipeEditSaveSchema',
      'domain.js:recipeSaveSchema',
      'domain.js:recipeSaveSchema',
      'domain.js:recipeSchema',
      'domain.js:refineRecipe',
      'domain.js:refineSave',
      'index.js:(import)',
      'index.js:(import)',
      'index.js:(import)',
      'index.js:createApplication',
      'index.js:createApplication',
      'index.js:createRecipe',
      'index.js:post /recipes/:id/clone',
      'index.js:post /scripts/validate',
      'index.js:put /recipes/:id',
      'index.js:validateRecipeUpdate',
      'installer-families.js:(import)',
      'installer-families.js:review',
      'msp-management.js:(import)',
      'msp-management.js:commit',
      'msp-management.js:preview',
      'msp-management.js:saveLibrary',
      'msp-management.js:saveLibrary',
      'package-transfer.js:(import)',
      'package-transfer.js:move',
      'package-transfer.js:move',
      'portable-profiles.js:(import)',
      'portable-profiles.js:portableProfileSchema',
      'portable-profiles.js:resolveProfile',
    ],
    'Parse recipeSchema on read and execution paths; recipeSaveSchema and recipeRewriteSchema belong to reviewed save and import entry points only.',
  );
});

// Conformance: every PowerShell caller of the package generator, and the Node entry point that
// starts it, refuses recipe text with the reserved prefix before the generator receives it.
function scripts(directory) {
  return readdirSync(resolve(directory), { recursive: true })
    .map(String)
    .filter((name) => name.endsWith('.ps1'))
    .map((name) => (directory + '/' + name).replaceAll('\\', '/'));
}
test('every package generator caller is entered through a guarded Node entry point', () => {
  const callers = [...scripts('powershell'), ...scripts('tools')].filter((path) =>
    readFileSync(resolve(path), 'utf8')
      .split(/\r?\n/)
      .some((line) => /\bNew-FactoryBuild\b/.test(line) && !/^\s*function\s/i.test(line)),
  );
  assert.deepEqual(callers.sort(), [
    'powershell/Invoke-Factory.ps1',
    'tools/content-artifacts.ps1',
  ]);
  const nodeSources = ['server', 'tools'].flatMap((directory) =>
    readdirSync(resolve(directory))
      .filter((name) => /\.(?:js|mjs)$/.test(name))
      .map((name) => directory + '/' + name),
  );
  const entries = (script) =>
    nodeSources.filter((path) => readFileSync(resolve(path), 'utf8').includes(script)).sort();
  assert.deepEqual(entries('Invoke-Factory.ps1'), ['server/bridge.js']);
  assert.deepEqual(entries('content-artifacts.ps1'), ['server/content-artifacts.js']);

  // The bridge runs any action; its generating action is 'Build', requested only by the worker.
  assert.deepEqual(sourceSites('server', /\(\s*[\w.]+\s*,\s*'Build'/g), ['worker.js:runJob']);
  assert.deepEqual(sourceSites('server', /this\.runJob\(/g), ['worker.js:run', 'worker.js:run']);
  const worker = readFileSync(resolve('server/worker.js'), 'utf8'),
    call = worker.search(/\(\s*[\w.]+\s*,\s*'Build'/),
    guard = worker.lastIndexOf('assertRecipeTemplateText(job.payload.recipe);', call);
  assert.ok(guard > 0 && enclosingSite(worker, guard) === 'runJob');
  assert.doesNotMatch(
    worker.slice(guard, call),
    /\bjob\s*=|job\.payload\s*=|job\.payload\.recipe\s*=/,
  );
  assert.match(worker.slice(call, worker.indexOf('});', call)), /recipe: job\.payload\.recipe,/);
  // The source's own release text is checked on the same terms (see test/release-template-text.test.js).
  assert.ok(worker.lastIndexOf('assertReleaseTemplateText(job.payload.release);', call) > guard);
  assert.match(worker.slice(call, worker.indexOf('});', call)), /release: job\.payload\.release,/);

  // The preview tool refuses before it spawns, on the recipe it sends.
  const artifacts = readFileSync(resolve('server/content-artifacts.js'), 'utf8'),
    refusal = artifacts.indexOf(
      "if (payload.mode !== 'measure') assertRecipeTemplateText(payload.recipe);",
    );
  assert.ok(refusal > 0 && refusal < artifacts.indexOf('spawnProcess('));
  assert.ok(
    artifacts.indexOf(
      "if (payload.mode !== 'measure') assertReleaseTemplateText(payload.release);",
    ) > refusal,
  );
  assert.match(artifacts, /child\.stdin\.end\(JSON\.stringify\(\{ root, \.\.\.payload \}\)\)/);
});
