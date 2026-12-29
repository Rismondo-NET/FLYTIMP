import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { browserDeclarations, consoleFormatSource } from './browser-source.js';
import * as recipeEditor from '../public/recipe-validation.js';
import { recipeSchema } from '../server/domain.js';

const read = (name) => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const app = read('app.js');
const esc = (value) => String(value ?? '').replaceAll('<', '&lt;');

test('edit input comparison covers the server build recipe and effective profile settings', () => {
  const excluded = ['companyPortal', 'requirements', 'profileName', 'profileSettings'];
  assert.deepEqual(
    [...recipeEditor.recipeBuildFields].sort(),
    Object.keys(recipeSchema.innerType().shape)
      .filter((key) => !excluded.includes(key))
      .sort(),
  );
  const read = (recipe) =>
    recipeEditor.recipeBuildInputSnapshot(recipe, { deployMode: 'Silent' }, 'off');
  const original = {
    name: 'Example',
    installContext: 'system',
    filters: { Type: 'msi', Channel: 'Stable' },
  };
  assert.equal(
    read(original),
    read({
      ...original,
      profileName: 'Renamed',
      companyPortal: { description: 'New copy' },
      requirements: { minimumMemoryMB: 4000 },
      dependencyPolicy: { enabled: true },
      profileSettings: { deployMode: 'Silent' },
      filters: { Channel: 'Stable', Type: 'msi' },
    }),
  );
  assert.notEqual(read(original), read({ ...original, installArgs: '/quiet' }));
  assert.notEqual(read(original), read({ ...original, installArgsMode: 'override' }));
  assert.notEqual(
    read(original),
    read({ ...original, upgradeBehaviorOverride: 'uninstallPrevious' }),
  );
  assert.notEqual(read(original), read({ ...original, failedUpdateDays: 14 }));
  assert.notEqual(read(original), read({ ...original, installContext: 'user' }));
  assert.notEqual(read(original), read({ ...original, profileSettings: { deployMode: 'Auto' } }));
});

function mspFixture() {
  const c = {
    esc,
    title: (_eyebrow, heading, detail, actions) => `<h1>${heading}</h1>${detail}${actions || ''}`,
    catalogueResults: () => '',
    assignmentStatusToolbar: () => '',
    dismissModal() {},
    tenantId: 'customer',
    tenants: [],
  };
  runInNewContext(browserDeclarations(app, ['button', 'badge']), c);
  runInNewContext(read('msp-ui.js') + ";currentUser={role:'admin'};", c);
  return c;
}

test('catalogue manual add is ordinary while the dialog title follows its opening page', () => {
  const c = mspFixture();
  const html = c.sourceCatalogue();
  assert.match(html, /class="small"[^>]*data-action="add-app"[^>]*>Add manually/);
  runInNewContext(
    app.slice(
      app.indexOf('function applicationFormTitle('),
      app.indexOf('async function applicationForm('),
    ),
    c,
  );
  c.page = 'discover';
  assert.equal(c.applicationFormTitle(), 'Add application manually');
  c.page = 'catalog';
  assert.equal(c.applicationFormTitle(), 'Add application');
  assert.equal(c.applicationFormTitle('saved'), 'Edit application');
  c.page = 'discover';
  assert.equal(c.applicationFormTitle(null, {}), 'Add application');
});

test('operator role and status labels are readable and keep role values in options', () => {
  const c = mspFixture();
  runInNewContext(
    "operators=['admin','operator','viewer'].map((role,i)=>({id:'user'+i,name:role,role,disabled:i===2,tenantIds:['*']}));",
    c,
  );
  const html = c.operatorsView();
  for (const label of ['Administrator', 'Operator', 'Viewer', 'Enabled', 'Disabled'])
    assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /<td>admin<|<td>viewer<|>enabled<|>disabled</);
  const form = {};
  c.$ = () => form;
  c.modal = (value) => {
    c.formHtml = value;
  };
  c.operatorForm('user1');
  assert.equal(form.onclick, c.dismissModal);
  for (const [value, label] of [
    ['admin', 'Administrator'],
    ['operator', 'Operator'],
    ['viewer', 'Viewer'],
  ])
    assert.match(c.formHtml, new RegExp(`<option value="${value}"[^>]*>${label}</option>`));
});

function saveFixture({ fail = false, role = 'operator', build = true, changeScope = false } = {}) {
  const calls = [];
  const form = { requireSignature: { checked: true } };
  const rebuild = { requestSubmit: () => calls.push('build') };
  const c = {
    id: null,
    imported: null,
    target: 'customer',
    onSaved: null,
    tenantId: 'customer',
    formScope: 'customer',
    saveNewRecipe: undefined,
    currentUser: { role },
    base: {},
    original: null,
    clearableRecipeFields: [],
    $: (selector) =>
      selector === '#application-form' ? form : selector === '#icon-file' ? { files: [] } : rebuild,
    FormData: class {
      *[Symbol.iterator]() {
        yield* Object.entries({ filters: '{}', allowedHosts: 'example.test', source: 'evergreen' });
      }
    },
    perform: (fn) => fn(),
    readProfileFields() {},
    readRecipeShortcutFields: () => ({}),
    readRecipeRunningAppFields: () => ({}),
    readUpdateResilienceField() {},
    readInstallerPolicy: () => ({}),
    readUpdaterFields() {},
    readRecipeAppDetails: () => false,
    readRecipeInstallationContext() {},
    readGithubRecipeFields() {},
    readRecipeDependencies: () => null,
    showInstallationContextFailure: () => false,
    scoped: async () => {
      calls.push('save');
      if (fail) throw Error('Save failed');
      return { id: 'saved' };
    },
    closeModal() {},
    refresh: async () => {
      calls.push('refresh');
      if (changeScope) c.tenantId = 'other';
    },
    showRebuildForm: async (id) => calls.push('preview:' + id),
    showSavedApplication() {},
    toast() {},
  };
  runInNewContext(
    app.slice(
      app.indexOf('function collectApplicationRecipe('),
      app.indexOf('async function applicationForm('),
    ),
    c,
  );
  const start = app.indexOf("  $('#application-form').onsubmit = async (e) => {");
  const end = app.indexOf('\nfunction importForm()', start);
  runInNewContext(app.slice(start, end).replace(/\n}\s*$/, ''), c);
  return {
    calls,
    c,
    submit: () =>
      form.onsubmit({
        preventDefault() {},
        target: form,
        submitter: { value: build ? 'build' : 'save' },
      }),
  };
}

test('save and build saves first and reuses the existing build preview and submit flow', async () => {
  const f = saveFixture();
  await f.submit();
  assert.deepEqual(f.calls, ['save', 'refresh', 'preview:saved', 'build']);
});

test('save only, failed saves, viewers and changed customer scope cannot start a build', async () => {
  const only = saveFixture({ build: false });
  await only.submit();
  assert.deepEqual(only.calls, ['save', 'refresh']);
  const failed = saveFixture({ fail: true });
  await assert.rejects(failed.submit(), /Save failed/);
  assert.deepEqual(failed.calls, ['save']);
  const viewer = saveFixture({ role: 'viewer' });
  await viewer.submit();
  assert.deepEqual(viewer.calls, []);
  const changed = saveFixture({ changeScope: true });
  await changed.submit();
  assert.deepEqual(changed.calls, ['save', 'refresh']);
});

test('save and build uses the existing rebuild revision and route, and retains build errors', async () => {
  const f = saveFixture();
  const nodes = new Map();
  const submit = { disabled: false };
  const form = {
    elements: {},
    isConnected: true,
    querySelector: () => submit,
    requestSubmit() {
      this.pending = this.onsubmit({ preventDefault() {} });
    },
  };
  const oldQuery = f.c.$;
  f.c.$ = (selector) =>
    selector === '#rebuild-form' ? form : nodes.get(selector) || oldQuery(selector);
  nodes.set('#rebuild-cancel', {});
  nodes.set('#rebuild-error', {});
  f.c.state = { recipe: [{ id: 'saved' }], tenant: { name: 'Customer' } };
  f.c.profileLabel = () => 'Application';
  f.c.esc = esc;
  f.c.modalCheckpoint = () => () => true;
  f.c.modal = () => {};
  f.c.showJobDetails = (id) => f.calls.push('job:' + id);
  const requests = [];
  f.c.api = async (path, method, data) => {
    requests.push({ path, method, data });
    if (method === 'POST') return { id: 'job' };
    return { revision: 7, changed: [], hasBuild: false, current: false };
  };
  const source = read('package-revisions-ui.js');
  runInNewContext(
    source.slice(
      source.indexOf('async function showRebuildForm('),
      source.indexOf('function revisionCandidates('),
    ),
    f.c,
  );
  await f.submit();
  await form.pending;
  assert.deepEqual(
    requests.map((r) => [r.path, r.method]),
    [
      ['/tenants/customer/recipes/saved/rebuild-preview', undefined],
      ['/tenants/customer/recipes/saved/rebuild', 'POST'],
    ],
  );
  assert.deepEqual(JSON.parse(JSON.stringify(requests[1].data)), { revision: 7, force: false });
  assert.ok(f.calls.includes('job:job'));
  f.c.api = async (_path, method) => {
    if (method === 'POST') throw Error('Build blocked by source validation');
    return { revision: 8, changed: [], hasBuild: false, current: false };
  };
  await f.submit();
  await form.pending;
  assert.equal(nodes.get('#rebuild-error').textContent, 'Build blocked by source validation');
});

test('the build dialog offers Intune only where the package can be uploaded', async () => {
  const c = {
    tenantId: 'local',
    state: { recipe: [{ id: 'app' }], tenant: { name: 'Local packaging' } },
    api: async () => ({ revision: 1, changed: [], hasBuild: false, current: false }),
    profileLabel: () => 'Application',
    esc,
    modalCheckpoint: () => () => true,
    modal: (html) => (c.html = html),
    closeModal() {},
    $: () => ({ elements: {}, querySelector: () => ({}) }),
  };
  const source = read('package-revisions-ui.js');
  runInNewContext(
    source.slice(
      source.indexOf('async function showRebuildForm('),
      source.indexOf('function revisionCandidates('),
    ),
    c,
  );
  await c.showRebuildForm('app');
  assert.match(c.html, /choose a connected customer and build the package there/);
  assert.doesNotMatch(c.html, /Intune publication/);
  c.tenantId = 'customer';
  await c.showRebuildForm('app');
  assert.match(c.html, /update an existing Intune publication or publish separately/);
});

test('a guided save keeps its continuation and never auto-builds', async () => {
  const f = saveFixture();
  f.c.onSaved = async (saved) => f.calls.push('continue:' + saved.id);
  await f.submit();
  assert.deepEqual(f.calls, ['save', 'refresh', 'continue:saved']);
});

test('maintained recipes show a computed count, evidence disclosure and endpoint status', () => {
  const c = mspFixture();
  c.URL = URL;
  runInNewContext(
    consoleFormatSource +
      read('readiness-ui.js') +
      `;curatedApps=[{
    id:'fixture',records:[],history:[],limitations:'Review installer behavior',documentation:['https://docs.example.test/guide'],endpointLifecycleTested:false
  }];`,
    c,
  );
  let html = c.curatedView();
  assert.match(html, /1 maintained recipe from Catalogue/);
  assert.match(html, /<th scope="col">Signer<\/th>/);
  assert.match(
    html,
    /<summary aria-controls="recipe-evidence-fixture">Recipe and evidence<\/summary><\/details>/,
  );
  assert.match(
    html,
    /<tr class="recipe-evidence-row" id="recipe-evidence-fixture"><td colspan="5"><p>Review installer behavior<\/p>/,
  );
  assert.match(html, />docs.example.test</);
  assert.match(html, /Not verified on endpoints/);
  assert.doesNotMatch(html, /class="notice"|Documentation 1/);
  runInNewContext('curatedApps[0].endpointLifecycleTested=true', c);
  html = c.curatedView();
  assert.match(html, /Endpoint lifecycle tested/);
  assert.doesNotMatch(html, /Not verified on endpoints/);
});

test('existing vendor profiles retain their feed when saved in either editor', () => {
  const { c } = saveFixture();
  c.FormData = class {
    *[Symbol.iterator]() {
      yield* Object.entries({ filters: '{}', allowedHosts: '', source: 'vendor' });
    }
  };
  const vendorFeed = {
    url: 'https://feed.example/list',
    releases: '*',
    version: 'version',
    download: 'url',
    installerType: 'msi',
    downloadHosts: ['files.example'],
  };
  for (const target of ['customer', 'library']) {
    const { data } = c.collectApplicationRecipe(
      { requireSignature: { checked: true } },
      { source: 'vendor', vendorFeed },
      target,
      [],
      () => {},
    );
    assert.equal(data.vendorFeed, vendorFeed);
  }
});
test('download policy binding leaves vendor hosts optional after a source change', () => {
  const context = {};
  runInNewContext(read('customization-ui.js'), context);
  const fields = Object.fromEntries(
    ['source', 'downloadPolicy', 'allowedHosts'].map((key) => [
      key,
      {
        value: '',
        closest: () => ({}),
        addEventListener(_, fn) {
          this.update = fn;
        },
      },
    ]),
  );
  fields.source.value = 'vendor';
  context.bindDownloadPolicy({
    elements: { namedItem: (key) => fields[key] },
    querySelector: () => null,
  });
  assert.equal(fields.allowedHosts.required, false);
  fields.source.value = 'manual';
  fields.source.update();
  assert.equal(fields.allowedHosts.required, true);
  fields.source.value = 'vendor';
  fields.source.update();
  assert.equal(fields.allowedHosts.required, false);
});
