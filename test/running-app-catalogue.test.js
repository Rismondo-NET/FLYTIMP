import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import './powershell.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';
import vm from 'node:vm';
import {
  runningAppProfiles,
  runningAppCatalogueSchema,
  runningAppSchema,
} from '../server/running-app.js';

function ui() {
  const context = vm.createContext({
    esc: (s) =>
      String(s ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('"', '&quot;'),
  });
  vm.runInContext(
    consoleFormatSource +
      readFileSync(new URL('../public/running-app-ui.js', import.meta.url), 'utf8'),
    context,
  );
  return context;
}
function form(policy = {}) {
  const p = runningAppSchema.parse(policy),
    fields = {
      runningAppEnabled: { checked: p.enabled },
      runningAppProcesses: { value: p.processes.map((x) => x.name).join('\n') },
      runningAppLanguage: { value: p.language },
    };
  for (const a of ['install', 'update', 'uninstall'])
    for (const [k, v] of Object.entries(p[a]))
      fields[`runningApp_${a}_${k}`] = { value: String(v), checked: v === true };
  return { elements: { namedItem: (name) => fields[name] }, fields };
}
const snapshot = (context, f) =>
  JSON.parse(JSON.stringify(context.readRecipeRunningAppFields(f).runningApp));

test('editing an imported explicit policy preserves its after-deferrals closing restriction', () => {
  const context = ui();
  for (const restricted of [true, false]) {
    const policy = runningAppSchema.parse({
      enabled: true,
      processes: [{ name: 'fixtureapp' }],
      closeAfterDeferrals: restricted,
      update: { behavior: 'prompt', timeoutAction: 'close' },
    });
    const f = form(policy);
    f.fields.runningAppCloseAfterDeferrals = { value: String(restricted) };
    assert.equal(snapshot(context, f).closeAfterDeferrals, restricted);
    assert.match(
      context.recipeRunningAppFields({ runningApp: policy }),
      new RegExp(`name="runningAppCloseAfterDeferrals" value="${restricted}"`),
    );
  }
});

test('every package-producing catalogue fixture composes discovery before lifecycle hooks with valid syntax and identical legacy output', () => {
  const read = (file) => JSON.parse(readFileSync(resolve('catalog', file), 'utf8'));
  const recipes = [
    ...read('recipes.json'),
    ...read('registered-products.json').map((p) => ({
      name: p.name,
      publisher: p.publisher,
      architecture: 'x64',
      detectionRegistryKey:
        'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + p.registryKey,
    })),
  ];
  for (const profile of runningAppProfiles)
    recipes.push({ name: profile.name, publisher: profile.name, architecture: 'x64' });
  const cases = recipes.map((recipe) => ({
    recipe: {
      ...recipe,
      preInstallScript: "Write-Output 'pre'",
      postInstallScript: "Write-Output 'post'",
      runningApp: runningAppSchema.parse({
        enabled: true,
        discoverFromInstallLocation: true,
        update: { behavior: 'prompt' },
      }),
    },
    release: {
      version: '2.0',
      appsAndFeaturesEntries: [{ DisplayName: recipe.name, Publisher: recipe.publisher }],
    },
  }));
  const output = tempDir('running-catalogue-');
  writeFileSync(join(output, 'cases.json'), JSON.stringify(cases));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  if (process.platform === 'win32')
    env.PSModulePath = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      resolve('test/running-app-conformance-fixture.ps1'),
      '-Root',
      resolve('.'),
      '-Output',
      output,
    ],
    { env, windowsHide: true, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout.trim()).entries, cases.length);
});

test('catalogue entries require reviewed process names, source identities and HTTPS evidence', () => {
  assert.ok(runningAppProfiles.length > 1);
  const p = runningAppProfiles[0];
  for (const changed of [
    { processes: [] },
    { processes: [{ name: 'C:\\Code.exe' }] },
    { processes: [{ name: 'Code' }, { name: 'code.exe' }] },
    { references: ['javascript:alert(1)'] },
    { references: [] },
    { reviewedAt: 'unknown' },
    { matches: [{ source: 'manual', id: 'https://example.com' }] },
  ])
    assert.equal(runningAppCatalogueSchema.safeParse([{ ...p, ...changed }]).success, false);
  assert.equal(runningAppCatalogueSchema.safeParse([p, p]).success, false);
});

test('catalogue matching requires exact provider identity and edition; unknown and ambiguous sources get no suggestion', () => {
  const { matchRunningAppProfile: match } = ui(),
    recipe = {
      source: 'evergreen',
      evergreenName: 'MicrosoftVisualStudioCode',
      filters: { Channel: 'Stable' },
    };
  assert.equal(match(recipe, runningAppProfiles).id, 'microsoft-vscode-stable');
  assert.equal(match({ ...recipe, filters: { Channel: 'Insider' } }, runningAppProfiles), null);
  assert.equal(match({ ...recipe, filters: {} }, runningAppProfiles), null);
  assert.equal(
    match(
      { ...recipe, source: 'manual', wingetId: 'Microsoft.VisualStudioCode' },
      runningAppProfiles,
    ),
    null,
  );
  assert.equal(
    match(
      {
        source: 'winget',
        wingetId: 'Microsoft.VisualStudioCode.Insiders',
        name: 'Visual Studio Code',
      },
      runningAppProfiles,
    ),
    null,
  );
  assert.equal(
    match({ source: 'winget', wingetId: 'microsoft.visualstudiocode' }, runningAppProfiles).id,
    'microsoft-vscode-stable',
  );
  assert.equal(
    match({ source: 'winget', wingetId: 'Mozilla.Firefox.ESR' }, runningAppProfiles).id,
    'mozilla-firefox',
  );
  assert.equal(
    match(
      { source: 'evergreen', evergreenName: 'Unknown', name: 'Mozilla Firefox' },
      runningAppProfiles,
    ),
    null,
  );
  assert.equal(
    match(recipe, [...runningAppProfiles, { ...runningAppProfiles[0], id: 'ambiguous' }]),
    null,
  );
});

test('adopting a process list preserves all explicit policy choices and copies data into the recipe', () => {
  const context = ui(),
    f = form({
      enabled: true,
      language: 'de',
      processes: [{ name: 'custom' }],
      install: { behavior: 'proceed' },
      update: { behavior: 'skip', message: 'Local instruction' },
      uninstall: { behavior: 'close', blockRelaunch: true },
    });
  const before = snapshot(context, f),
    catalogueBefore = JSON.stringify(runningAppProfiles);
  context.useRunningAppProcessList(f, runningAppProfiles[0]);
  const after = snapshot(context, f);
  assert.deepEqual({ ...after, processes: before.processes }, before);
  assert.equal(after.processes[0].name, 'Code');
  f.fields.runningAppProcesses.value = 'customOverride';
  assert.equal(snapshot(context, f).processes[0].name, 'customOverride');
  assert.equal(JSON.stringify(runningAppProfiles), catalogueBefore);
  const disabled = form();
  context.useRunningAppProcessList(disabled, runningAppProfiles[0]);
  assert.equal(disabled.fields.runningAppEnabled.checked, false);
});

test('explicit retry preset requires a process list and sets prompt, unattended skip and retry timeout for every action', () => {
  const context = ui(),
    f = form();
  assert.equal(context.useRunningAppRetryPreset(f), false);
  assert.equal(f.fields.runningAppEnabled.checked, false);
  context.useRunningAppProcessList(f, runningAppProfiles[1]);
  assert.equal(context.useRunningAppRetryPreset(f), true);
  const p = runningAppSchema.parse(snapshot(context, f));
  assert.equal(p.enabled, true);
  for (const action of ['install', 'update', 'uninstall'])
    assert.deepEqual(p[action], {
      behavior: 'prompt',
      noUserBehavior: 'skip',
      deferTimes: 3,
      deferDeadline: '',
      timeoutSeconds: 600,
      timeoutAction: 'retry',
      blockRelaunch: false,
      message: '',
    });
});

test('source edits refresh suggestions without mutating saved policy; catalogue descriptions are escaped', () => {
  const context = ui(),
    f = form({ processes: [{ name: 'custom' }], update: { behavior: 'skip' } }),
    listeners = {};
  for (const [name, value] of Object.entries({
    source: 'evergreen',
    evergreenName: 'MicrosoftVisualStudioCode',
    wingetId: '',
    filters: '{"Channel":"Stable"}',
  }))
    f.fields[name] = {
      value,
      addEventListener: (event, callback) => (listeners[name + event] = callback),
    };
  const adopt = {},
    preset = {},
    box = { innerHTML: '', querySelector: () => adopt };
  f.querySelector = (s) => (s === '#running-app-catalogue' ? box : preset);
  const before = snapshot(context, f),
    profiles = structuredClone(runningAppProfiles);
  profiles[0].notes = '<script>bad()</script>';
  let changes = 0;
  context.bindRunningAppCatalogue(f, profiles, () => changes++);
  assert.match(box.innerHTML, /&lt;script>/);
  assert.ok(!box.innerHTML.includes('<script>'));
  assert.deepEqual(snapshot(context, f), before);
  f.fields.filters.value = '{"Channel":"Insider"}';
  listeners.filtersinput();
  assert.match(box.innerHTML, /No verified process list/);
  assert.deepEqual(snapshot(context, f), before);
  f.fields.filters.value = '{';
  listeners.filtersinput();
  assert.match(box.innerHTML, /No verified process list/);
  f.fields.filters.value = '{"Channel":"Stable"}';
  listeners.filterschange();
  adopt.onclick();
  assert.equal(changes, 1);
  assert.equal(snapshot(context, f).update.behavior, 'skip');
  assert.equal(snapshot(context, f).enabled, false);
  preset.onclick();
  assert.equal(changes, 2);
  assert.equal(snapshot(context, f).enabled, true);
});
