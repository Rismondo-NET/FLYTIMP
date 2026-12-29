import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { consoleBadgeSource, consoleFormatSource } from './browser-source.js';
import { readFileSync } from 'node:fs';
import { Catalogue } from '../server/catalogue.js';
import { readinessFixture } from './readiness-fixture.js';
const source = readFileSync(new URL('../public/app-library-ui.js', import.meta.url), 'utf8');
const columnSource =
  readFileSync(new URL('../public/inventory-list-ui.js', import.meta.url), 'utf8') +
  '\n' +
  readFileSync(new URL('../public/table-columns-ui.js', import.meta.url), 'utf8');
test('bulk source checks display deferred rows with client-local retry times', () => {
  const c = vm.createContext({
    esc: (v) => String(v ?? '').replaceAll('<', '&lt;'),
    Date: class extends Date {
      toLocaleTimeString() {
        return '14:20 LOCAL';
      }
    },
  });
  vm.runInContext(
    consoleBadgeSource +
      '\n' +
      readFileSync(new URL('../public/job-ui.js', import.meta.url), 'utf8') +
      '\n' +
      source,
    c,
  );
  c.result = {
    changed: 1,
    results: [
      {
        ok: true,
        name: '<held profile>',
        message: 'example.test: source checks are paused.',
        waitReason: 'source-hold',
        notBefore: '2026-10-10T12:20:00Z',
      },
      {
        ok: true,
        name: 'Guarded profile',
        message: 'Waiting for the catalogue refresh guard.',
        waitReason: 'catalogue-refresh',
        notBefore: '2026-10-10T12:20:00Z',
      },
      { ok: true, name: 'Queued profile', message: 'Checking for a new version' },
    ],
  };
  const html = vm.runInContext('bulkResult=result; bulkResultMarkup()', c);
  assert.match(html, /&lt;held profile>.*Source checks delayed - retrying at 14:20 LOCAL/);
  assert.match(html, /Guarded profile.*catalogue.*14:20 LOCAL/);
  assert.doesNotMatch(html, /2026-10-10T|<held profile>/);
});
function context() {
  const c = vm.createContext({
    Intl,
    agoPhrase: () => 'just now',
    consoleDetailReady: () => true,
    readinessSummary: { recipes: [] },
    tenantId: 'one',
    state: {
      tenant: { directoryId: 'directory-one' },
      recipe: [
        { id: 'a', name: 'App 10', publisher: 'Vendor', profileName: 'Default', source: 'winget' },
        {
          id: 'b',
          name: 'App 2',
          publisher: 'Vendor',
          profileName: 'Restricted',
          source: 'evergreen',
        },
      ],
      subscription: [{ recipeId: 'b', enabled: true }],
      release: [],
    },
    profileSelection: () => 'a',
  });
  c.recipeReadinessCheck = (id) => c.readinessSummary.recipes.find((item) => item.recipeId === id);
  vm.runInContext(consoleFormatSource + columnSource + '\n' + source, c);
  return c;
}

function libraryFixture(role = 'admin') {
  const c = context(),
    nodes = new Map();
  Object.assign(c, {
    currentUser: { role },
    page: 'catalog',
    readinessSummary: { recipes: [] },
    esc: (value) =>
      String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('"', '&quot;'),
    icon: () => '',
    applicationVersionState: () => ({ state: 'current', current: '1.0' }),
    policyFor: () => ({ mode: 'current', label: 'Keep up to date' }),
    applicationDeviceStatus: () => null,
    consoleNumber: String,
    applicationHref: (id) => '#application/' + id,
    recipeBuildAction: (recipe) => `<button data-action="build">${recipe.name}</button>`,
    document: { querySelectorAll: () => [], getElementById: () => null },
    api: async () => ({ views: [] }),
    $: (selector) => nodes.get(selector),
    bindAppRowMenus() {},
    render() {
      c.html = c.applicationLibrary();
      nodes.clear();
      for (const [, id] of c.html.matchAll(/id="([^"]+)"/g))
        nodes.set('#' + id, {
          removeAttribute(key) {
            delete this[key];
          },
          setAttribute(key, value) {
            this[key] = value;
          },
          focus() {
            c.focused = id;
          },
        });
      c.bindApplicationLibrary();
    },
  });
  const helpers = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  vm.runInContext(
    helpers.slice(helpers.indexOf('const button ='), helpers.indexOf('const icon =')),
    c,
  );
  // Version ordering lives in home-ui.js; the library only calls it.
  const home = readFileSync(new URL('../public/home-ui.js', import.meta.url), 'utf8');
  vm.runInContext(
    home.slice(
      home.indexOf('function compareAppVersionParts'),
      home.indexOf('/** The installations of one application'),
    ),
    c,
  );
  vm.runInContext('savedViewScope=applicationSavedViewScope(tenantId)', c);
  return { c, nodes };
}

test('empty application results offer a working filter reset without discarding sort or page size', () => {
  const { c, nodes } = libraryFixture('viewer');
  vm.runInContext(
    "Object.assign(applicationView(),{query:'Missing',source:'winget',automation:'off',sort:'name-desc',pageSize:10,page:4})",
    c,
  );
  c.render();
  assert.equal(c.applicationRows(c.applicationView()).length, 0);
  assert.equal(typeof nodes.get('#library-empty-clear')?.onclick, 'function');
  nodes.get('#library-empty-clear').onclick();
  assert.deepEqual(
    Array.from(c.applicationRows(c.applicationView()), (row) => row.id),
    ['a', 'b'],
  );
  assert.equal(c.applicationView().query, '');
  assert.equal(c.applicationView().source, 'all');
  assert.equal(c.applicationView().automation, 'all');
  assert.equal(c.applicationView().sort, 'name-desc');
  assert.equal(c.applicationView().pageSize, 10);
  assert.equal(c.applicationView().page, 1);
  assert.equal(c.focused, 'library-search');
});

test('a customer without applications offers catalogue recovery and keeps creation unavailable to viewers', () => {
  for (const role of ['admin', 'viewer']) {
    const { c, nodes } = libraryFixture(role);
    c.state.recipe = [];
    c.render();
    assert.match(c.html, /href="#discover"/);
    assert.equal(nodes.has('#library-empty-clear'), false);
    if (role === 'viewer') assert.doesNotMatch(c.html, /data-action="add-app"/);
    else assert.match(c.html, /data-action="add-app"/);
  }
});

test('Applications groups alternative add actions in a menu while preserving viewer catalogue access', () => {
  const { c } = libraryFixture();
  const html = c.applicationLibrary();
  assert.match(html, /aria-haspopup="menu"[^>]*aria-expanded="false"/);
  const menu =
    html.match(/<div id="application-add-menu"[^>]*role="menu"[^>]*>(.*?)<\/div>/s)?.[1] || '';
  assert.match(menu, /href="#discover" role="menuitem"[^>]*>Browse catalogue/);
  assert.match(menu, /role="menuitem"[^>]*data-action="track-github"/);
  assert.match(menu, /role="menuitem"[^>]*data-action="import-app"/);
  assert.doesNotMatch(menu, /data-action="add-app"/);
  assert.match(html, /class="primary" data-action="add-app"/);

  const viewer = libraryFixture('viewer').c.applicationLibrary();
  assert.match(
    viewer,
    /class="actions page-title-actions"><button[^>]*id="application-export-menu-button".*?<\/div><a href="#discover" class="button">Browse catalogue<\/a><\/div>/,
  );
  assert.doesNotMatch(
    viewer,
    /id="application-add-menu|data-action="(add-app|track-github|import-app)"/,
  );
});

test('typing in Applications search keeps the original input and caret', () => {
  const { c, nodes } = libraryFixture('viewer');
  c.render();
  assert.match(c.html, /id="library-clear"[^>]* hidden/);
  const input = nodes.get('#library-search');
  Object.assign(input, { value: 'App 2', selectionStart: 2, selectionEnd: 2 });
  input.focus();
  c.replaceConsoleResults = (root, markup) => {
    assert.equal(root, nodes.get('#application-results'));
    root.innerHTML = markup;
  };
  c.bindImageFallbacks = () => {};
  input.oninput({ target: input });
  assert.equal(nodes.get('#library-search'), input);
  assert.equal(input.selectionStart, 2);
  assert.equal(c.focused, 'library-search');
  assert.match(nodes.get('#application-results').innerHTML, /App 2/);
  assert.doesNotMatch(nodes.get('#application-results').innerHTML, /App 10/);
  assert.equal(nodes.get('#library-clear').hidden, false);
  input.value = '';
  input.oninput({ target: input });
  assert.equal(nodes.get('#library-clear').hidden, true);
});

test('selecting Applications rows only updates the selection tray', () => {
  const { c, nodes } = libraryFixture();
  const first = { checked: false, dataset: { selectApplication: 'a' } };
  c.document.querySelectorAll = (selector) =>
    selector === '[data-select-application]' ? [first] : [];
  c.render();
  const tray = nodes.get('#application-selection');
  const all = nodes.get('#bulk-all');
  first.checked = true;
  first.onchange();
  assert.equal(nodes.get('#application-selection'), tray);
  assert.equal(all.indeterminate, true);
  assert.match(tray.innerHTML, /1 selected/);
  assert.match(tray.innerHTML, /id="bulk-apply"[^>]*>Apply</);
  assert.match(tray.innerHTML, /id="bulk-clear"[^>]*class="quiet-action"/);
});

test('application rows keep name navigation and show the scoped action only to operators', () => {
  for (const role of ['admin', 'operator', 'viewer']) {
    const { c } = libraryFixture(role);
    c.render();
    const rows = c.html.match(/<tbody>(.*?)<\/tbody>/s)[1];
    assert.match(rows, /href="#application\/a"/);
    assert.equal(
      (rows.match(/<td[^>]*><button class="quiet-action" data-action="guided-deploy"/g) || [])
        .length,
      role === 'viewer' ? 0 : 2,
    );
    assert.doesNotMatch(rows, /data-app-row-menu|popover=|class="row-menu"/);
    assert.doesNotMatch(rows, /class="[^"]*primary/);
  }
  const { c } = libraryFixture();
  c.tenantId = 'local';
  const rows = c.applicationLibrary().match(/<tbody>(.*?)<\/tbody>/s)[1];
  assert.match(rows, /<td[^>]*><button data-action="build"/);
  assert.doesNotMatch(rows, /guided-deploy/);
});

test('Applications shows concise version, policy, and installation evidence', () => {
  const { c } = libraryFixture('viewer');
  c.applicationVersionState = (id) =>
    id === 'a'
      ? { state: 'update', current: '26.06', vendor: '26.07' }
      : { state: 'current', current: '7.0' };
  c.policyFor = (id) =>
    id === 'a'
      ? { mode: 'rings', label: 'Keep up to date with update rings', paused: true }
      : { mode: 'current', label: 'Keep up to date' };
  c.applicationDeviceStatus = (id) =>
    id === 'a'
      ? { installed: 2, failed: 1, reporting: 3, collectedAt: '2026-11-25T06:00:00.000Z' }
      : { installed: 0, reporting: 0 };
  c.state.release = [{ recipeId: 'a', checkedAt: '2026-11-25T06:00:00.000Z' }];
  c.agoPhrase = () => '5 h ago';
  vm.runInContext(
    "applicationColumns().write([...applicationColumns().defaults, 'last-checked'])",
    c,
  );
  const rows = c.applicationLibrary().match(/<tbody>(.*?)<\/tbody>/s)[1];
  assert.match(rows, /class="library-version"[^>]*>26\.06<.*>Update available · 26\.07</);
  assert.match(
    rows,
    /class="library-version"[^>]*>7\.0<\/span><small class="inventory-delivery muted" aria-label="Delivery: Not checked">/,
  );
  assert.match(rows, />Update rings<.*>Paused</);
  assert.match(rows, />Default</);
  // Failures are written out, not carried by the amber meter alone.
  assert.match(
    rows,
    /1 failed.*5 h ago.*>2 \/ 3 <span class="warning">· 1 failed<\/span>.*library-installation-meter warning/,
  );
  assert.match(rows, />No devices reported</);
  assert.match(rows, /<time [^>]*title="[^"]+">5 h ago<\/time>/);
});

test('Columns stands beside View, which contains density, sort and saved views', () => {
  const { c } = libraryFixture();
  const html = c.applicationLibrary();
  assert.match(html, /popovertarget="application-view-menu"[^>]*>View/);
  assert.match(
    html,
    /id="applications-columns-button".*id="application-view-menu".*id="inventory-density".*id="library-sort".*id="application-saved-views"/,
  );
});

test('bulk apply sends exactly the two filtered applications counted after selecting forty', async () => {
  const c = context(),
    nodes = { '#bulk-apply': {}, '#bulk-action': { value: 'check' } },
    calls = [];
  Object.assign(c, {
    currentUser: { role: 'admin' },
    $: (s) => nodes[s],
    document: { querySelectorAll: () => [] },
    perform: (fn) => fn(),
    render() {},
    refresh: async () => {},
    toast() {},
    api: async (...args) => {
      calls.push(args);
      return { changed: 2 };
    },
  });
  c.state.recipe = Array.from({ length: 40 }, (_, i) => ({
    id: String(i),
    name: i < 2 ? 'Visible ' + i : 'Hidden ' + i,
    publisher: 'Vendor',
  }));
  vm.runInContext(
    "state.recipe.forEach(r=>applicationSelection.add(r.id));applicationView().query='Visible'",
    c,
  );
  assert.match(
    c.selectionMarkup(c.applicationRows(c.applicationView())),
    /id="bulk-apply"[^>]*>Apply<\/button>/,
  );
  c.bindApplicationSelection(c.applicationView());
  await nodes['#bulk-apply'].onclick();
  assert.deepEqual(Array.from(calls[0][2].recipeIds), ['0', '1']);
  assert.equal(vm.runInContext('applicationSelection.size', c), 0);
});

test('assignment indicators use fresh Intune observations, never job history or an unknown boolean', () => {
  const c = context();
  assert.equal(vm.runInContext("observedAssignments(['a']).label", c), 'Not checked');
  c.state.inventory = {
    directoryId: 'directory-one',
    complete: true,
    checkedAt: new Date().toISOString(),
    apps: [{ id: 'remote', recipeId: 'a', assigned: true, assignmentKnown: true }],
  };
  assert.equal(vm.runInContext("observedAssignments(['a']).label", c), 'Assigned');
  assert.equal(vm.runInContext("observedAssignments([],['remote']).label", c), 'Assigned');
  c.state.inventory.apps[0].assigned = false;
  assert.equal(vm.runInContext("observedAssignments(['a']).label", c), 'Unassigned');
  c.state.inventory.apps[0].assignmentKnown = false;
  assert.equal(vm.runInContext("observedAssignments(['a']).label", c), 'Not checked');
  c.state.inventory.checkedAt = '2000-01-01';
  assert.equal(vm.runInContext("observedAssignments(['a']).label", c), 'Refresh needed');
  // A caller that shows the check time gets the last complete observation instead.
  c.state.inventory.apps[0].assignmentKnown = true;
  c.state.inventory.apps[0].assigned = true;
  assert.equal(vm.runInContext("observedAssignments(['a'], undefined, true).label", c), 'Assigned');
  // An older snapshot cannot prove that a version published since is missing from Intune.
  assert.equal(
    vm.runInContext("observedAssignments([], ['published-later'], true).label", c),
    'Refresh needed',
  );
  c.state.inventory.checkedAt = new Date().toISOString();
  assert.equal(
    vm.runInContext("observedAssignments([], ['published-later'], true).label", c),
    'Not found in Intune',
  );
  c.state.inventory.pending = [{ appId: 'published-later', recipeId: 'pending-profile' }];
  assert.equal(
    vm.runInContext("observedAssignments([], ['published-later'], true).label", c),
    'Checking Intune',
  );
  assert.equal(vm.runInContext("observedAssignments(['a'], undefined, true).label", c), 'Assigned');
  c.state.publication = [
    {
      id: 'new-publication',
      appId: 'newly-published',
      recipeId: 'p',
      directoryId: c.state.tenant.directoryId,
      createdAt: new Date(Date.parse(c.state.inventory.checkedAt) + 1).toISOString(),
    },
  ];
  assert.equal(
    vm.runInContext("observedAssignments([], ['newly-published'], true).label", c),
    'Refresh needed',
  );
  c.state.inventory.checkedAt = '2000-01-01';
  c.state.inventory.complete = false;
  assert.equal(
    vm.runInContext("observedAssignments(['a'], undefined, true).label", c),
    'Refresh needed',
  );
  c.state.tenant.directoryId = 'other';
  assert.equal(vm.runInContext("observedAssignments(['a']).label", c), 'Not checked');
});
test('upload-only automation is distinct from configured ring assignment', () => {
  const c = context();
  assert.equal(
    vm.runInContext(
      "automationDescription({enabled:true,autoPublish:true,assignmentMode:'none'})",
      c,
    ),
    'Publish · upload only',
  );
  assert.equal(
    vm.runInContext(
      "automationDescription({enabled:true,autoPublish:true,assignmentMode:'rings'})",
      c,
    ),
    'Publish · update rings',
  );
});
test('package freshness follows effective settings while preserving built snapshots and profile overrides', async () => {
  const f = await readinessFixture();
  try {
    assert.equal(f.readiness.recipeStatus(f.recipe).packageSummary.state, 'current');
    const tenant = f.store.get('tenant', 'local'),
      original = f.build.settings.companyName;
    f.store.put('tenant', {
      ...tenant,
      settings: { ...tenant.settings, companyName: 'New brand' },
    });
    assert.equal(f.readiness.recipeStatus(f.recipe).packageSummary.state, 'outdated');
    assert.equal(f.store.get('build', f.build.id, 'local').settings.companyName, original);
    const overridden = f.store.put('recipe', {
      ...f.recipe,
      profileSettings: { companyName: original },
    });
    assert.equal(f.readiness.recipeStatus(overridden).packageSummary.state, 'current');
    f.store.put('build', { ...f.build, artifactsDeletedAt: new Date().toISOString() });
    assert.equal(f.readiness.recipeStatus(overridden).packageSummary.state, 'none');
  } finally {
    f.store.close();
  }
});
test('application filtering combines visible controls and does not inherit a hidden profile selection', () => {
  const c = context();
  assert.equal(vm.runInContext('applicationRows(applicationView()).length', c), 2);
  assert.equal(vm.runInContext('applicationRows(applicationView())[0].id', c), 'b');
  assert.equal(
    vm.runInContext(
      "Object.assign(applicationView(),{query:'Vendor Restricted',source:'evergreen',automation:'on'});applicationRows(applicationView())[0].id",
      c,
    ),
    'b',
  );
  assert.equal(
    vm.runInContext(
      "applicationView().source='winget';applicationRows(applicationView()).length",
      c,
    ),
    0,
  );
});
test('application choices remain separate across customers and directory reconnects', () => {
  const c = context();
  vm.runInContext("applicationView().query='Vendor';tenantId='two'", c);
  assert.equal(vm.runInContext('applicationView().query', c), '');
  vm.runInContext("tenantId='one'", c);
  assert.equal(vm.runInContext('applicationView().query', c), 'Vendor');
  vm.runInContext("state.tenant.directoryId='new-directory'", c);
  assert.equal(vm.runInContext('applicationView().query', c), '');
});

test('application columns sort the full filtered data numerically and preserve customer page size', () => {
  const c = context();
  c.applicationVersionState = (id) => ({ current: id === 'a' ? '10.0' : '2.0' });
  c.applicationDeviceStatus = (id) => ({ installed: id === 'a' ? 100 : 9 });
  c.policyFor = (id) => ({ label: id === 'a' ? 'Build' : 'Upload' });
  for (const [sort, first] of [
    ['version', 'b'],
    ['version-desc', 'a'],
    ['installations', 'b'],
    ['installations-desc', 'a'],
    ['policy', 'a'],
    ['policy-desc', 'b'],
  ]) {
    c.sort = sort;
    assert.equal(
      vm.runInContext('applicationView().sort=sort;applicationRows(applicationView())[0].id', c),
      first,
    );
  }
  vm.runInContext("applicationView().pageSize=50;tenantId='two'", c);
  assert.equal(vm.runInContext('applicationView().pageSize', c), 20);
  vm.runInContext("tenantId='one'", c);
  assert.equal(vm.runInContext('applicationView().pageSize', c), 50);
});

test('optional application columns honor stored visibility, escape values and support sorting', () => {
  const { c } = libraryFixture('viewer');
  Object.assign(c, {
    tableColumnStorage: new Map(),
    date: (value) => value,
  });
  c.localStorage = {
    getItem: (key) => c.tableColumnStorage.get(key),
    setItem: (key, value) => c.tableColumnStorage.set(key, value),
  };
  c.currentUser.user = 'operator-a';
  c.state.release = [
    { recipeId: 'a', version: '<newer>' },
    { recipeId: 'b', version: '2' },
  ];
  c.state.applicationFacts = { a: { assignments: { status: 'unknown' } } };
  c.render();
  assert.doesNotMatch(c.html, /data-library-sort="vendor-version"/);
  assert.doesNotMatch(c.html, /data-custom-columns/);
  vm.runInContext("applicationColumns().write(['vendor-version','assignments'])", c);
  c.render();
  assert.match(c.html, /data-library-sort="vendor-version"/);
  assert.match(c.html, /data-custom-columns/);
  assert.match(c.html, /&lt;newer>/);
  assert.match(c.html, />Unknown</);
  assert.doesNotMatch(c.html, /data-library-sort="version"|<newer>/);
  assert.match(c.html, /data-library-sort="name"/);
  assert.doesNotMatch(c.html, /table-column-actions/);
  c.state.release[0].version = '10';
  c.applicationView().sort = 'vendor-version-desc';
  assert.equal(c.applicationRows(c.applicationView())[0].id, 'a');
  c.currentUser.user = 'operator-b';
  c.render();
  assert.doesNotMatch(c.html, /data-library-sort="vendor-version"/);
  assert.match(c.html, /data-library-sort="version"/);
});

test('optional column facts show loading and unavailable states and allow an explicit retry', async () => {
  const { c, nodes } = libraryFixture('viewer'),
    requests = [];
  c.api = (path) => {
    assert.equal(path, '/tenants/one/state?applicationFacts=1');
    const pending = Promise.withResolvers();
    requests.push(pending);
    return pending.promise;
  };
  vm.runInContext("applicationColumns().write(['assignments'])", c);
  c.render();
  assert.match(c.html, /Loading optional column data/);
  assert.match(c.html, /class="table-column-assignments"><\/td>/);
  requests[0].reject(new Error('not available'));
  await new Promise(setImmediate);
  assert.match(c.html, /Optional column data unavailable/);
  assert.equal(requests.length, 1);
  assert.match(c.html, /class="table-column-assignments"><\/td>/);
  assert.equal(c.html.match(/id="application-facts-retry"/g).length, 1);
  nodes.get('#application-facts-retry').onclick();
  assert.equal(requests.length, 2);
  assert.match(c.html, /Loading optional column data/);
  requests[1].resolve({ applicationFacts: { a: { assignments: { status: 'unknown' } } } });
  await new Promise(setImmediate);
  assert.doesNotMatch(c.html, /Loading optional column data|Optional column data unavailable/);
  assert.match(c.html, /class="table-column-assignments"><span[^>]*>Unknown/);
  assert.match(c.html, /class="table-column-assignments"><span class="muted">—/);
});

test('application column enablement requests scoped facts only when an optional column is visible', async () => {
  const { c } = libraryFixture();
  const calls = [];
  c.api = async (path) => {
    calls.push(path);
    return {
      applicationFacts: {
        a: {
          assignments: { status: 'unassigned' },
        },
      },
    };
  };
  c.agoPhrase = () => '30 h ago';
  c.render();
  vm.runInContext("applicationColumns().write(['version','policy'])", c);
  c.render();
  // Failed devices shows the figures that are already loaded.
  c.applicationDeviceStatus = (id) =>
    id === 'a' ? { failed: 2, collectedAt: '2026-11-25T06:00:00.000Z' } : null;
  vm.runInContext("applicationColumns().write(['failed-devices'])", c);
  c.render();
  assert.deepEqual(calls, []);
  assert.match(c.html, /muted" title="2 · old report · 30 h ago">2 · old report · 30 h ago</);
  vm.runInContext("applicationColumns().write(['failed-devices','assignments'])", c);
  c.render();
  await new Promise(setImmediate);
  assert.deepEqual(calls, ['/tenants/one/state?applicationFacts=1']);
  assert.match(c.html, /class="table-column-assignments"><span class="muted">—<\/span>/);
  assert.doesNotMatch(c.html, /class="table-column-assignments">.*Unknown/);
});
test('historical packages are explained on demand without a recurring evidence-review alarm', () => {
  const c = vm.createContext({
    consoleDetailReady: () => true,
    esc: (v) => String(v).replaceAll('<', '&lt;'),
    date: (v) => v,
    badge: (v) => v,
  });
  vm.runInContext(readFileSync(new URL('../public/readiness-ui.js', import.meta.url), 'utf8'), c);
  vm.runInContext(
    "readinessSummary={policy:{enabled:false},recipes:[{recipeId:'a',level:'package-built',staleBuilds:4,issues:[]}]}",
    c,
  );
  const markup = vm.runInContext("recipeReadiness({id:'a'})", c);
  assert.match(markup, /historical packages use earlier inputs/);
  assert.doesNotMatch(markup, /need evidence review|error-text|Endpoint validation is required/);
  vm.runInContext('readinessSummary.policy.enabled=true', c);
  assert.match(
    vm.runInContext("recipeReadiness({id:'a'})", c),
    /Endpoint validation is required before publication/,
  );
});
test('catalogue numeric name ordering applies before pagination and combines with source filters', () => {
  const fixture = {
    entries: Array.from({ length: 70 }, (_, i) => ({
      name: 'App ' + i,
      id: 'app.' + i,
      provider: i % 2 ? 'evergreen' : 'winget',
      configured: i === 0,
    })),
    status: () => ({}),
  };
  const search = (q) => Catalogue.prototype.search.call(fixture, q);
  assert.equal(search({ sort: 'name-desc', offset: 48, limit: 24 }).items[0].name, 'App 21');
  assert.equal(search({ sort: 'name', offset: 2, limit: 1 }).items[0].name, 'App 2');
  assert.equal(search({ q: 'App', provider: 'evergreen', sort: 'name-desc' }).total, 35);
  assert.equal(search({ sort: 'recommended', limit: 1 }).items[0].name, 'App 0');
});

test('catalogue attribution distinguishes publishers from websites and escapes source metadata', () => {
  const context = vm.createContext({
    esc: (value) =>
      String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
  });
  vm.runInContext(readFileSync('public/msp-ui.js', 'utf8'), context);
  assert.equal(
    vm.runInContext(
      "sourceAttribution({displayPublisher:'Igor Pavlov',websiteLabel:'7-zip.org'})",
      context,
    ),
    '<small title="Publisher">Igor Pavlov</small>',
  );
  assert.equal(
    vm.runInContext("sourceAttribution({websiteLabel:'1password.com'})", context),
    '<small title="Application website">1password.com</small>',
  );
  assert.equal(vm.runInContext('sourceAttribution({})', context), '');
  assert.doesNotMatch(
    vm.runInContext("sourceAttribution({displayPublisher:'<img onerror=bad>'})", context),
    /<img/,
  );
});

test('catalogue cards keep unknown versions honest and use existing workspace assignment evidence', () => {
  const context = vm.createContext({
    state: { recipe: [], tenant: { directoryId: 'directory' } },
    consoleDetailReady: () => true,
    readinessSummary: { recipes: [] },
    esc: (value) =>
      String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
  });
  for (const file of ['app-library-ui', 'delivery-lane', 'application-page-ui', 'msp-ui'])
    vm.runInContext(readFileSync(`public/${file}.js`, 'utf8'), context);
  context.item = { provider: 'evergreen', id: 'app', name: 'App <unsafe>' };
  const card = () =>
    vm.runInContext("catalogueDisplay = 'grid'; sourceProductMarkup(item)", context);
  const unmanaged = card();
  assert.doesNotMatch(unmanaged, /Checked on inspection|Evergreen|data-source-version>[^<]/);
  assert.match(unmanaged, /Not added/);
  assert.doesNotMatch(unmanaged, /<unsafe>|aria-label="Assigned"/);
  context.state.recipe = [{ id: 'recipe', source: 'evergreen', evergreenName: 'app' }];
  context.item.version = '1.2.3';
  assert.match(card(), /aria-label="Added"/);
  assert.match(card(), /1\.2\.3/);
  assert.match(card(), /href="#application\/recipe" aria-label="Open App &lt;unsafe>"/);
  context.state.recipe.push({
    id: 'alternate',
    source: 'evergreen',
    evergreenName: 'app',
    profileName: 'Pilot',
  });
  context.installationContextLabel = () => 'All users';
  for (const display of ['list', 'grid']) {
    const markup = vm.runInContext(
      `catalogueDisplay = '${display}'; sourceProductMarkup(item)`,
      context,
    );
    assert.match(markup, /Profiles \(2\)/);
    assert.match(markup, /href="#application\/alternate">Pilot · All users</);
    assert.match(markup, /href="#application\/recipe">Default · All users</);
    assert.match(markup, /data-action="inspect-source"/);
  }
  context.state.recipe.pop();

  const packageSummary = { count: 1, state: 'outdated' };
  context.readinessSummary.recipes = [{ recipeId: 'recipe', packageSummary }];
  // Intune has not been read for this customer yet, so a packaged app says so.
  assert.match(card(), /aria-label="Package behind · Intune not checked"/);
  packageSummary.state = 'current';
  assert.match(card(), /aria-label="Packaged · Intune not checked"/);

  const now = vm.runInContext(
    'Date.now = () => Date.parse("2026-11-27T12:00:00Z"); Date.now()',
    context,
  );
  const publication = { recipeId: 'recipe', assigned: false, assignmentKnown: true };
  context.state.inventory = {
    directoryId: 'directory',
    checkedAt: new Date(now).toISOString(),
    complete: true,
    apps: [publication],
  };
  assert.match(card(), /aria-label="In Intune"/);
  publication.assigned = true;
  assert.equal((card().match(/class="delivery-lane-bar reached"/g) || []).length, 4);
  assert.match(card(), /aria-label="Assigned"/);
  context.state.inventory.checkedAt = new Date(now - 300_000).toISOString();
  assert.match(card(), /aria-label="Packaged · Refresh needed"/);

  // Unknown assignment state is said, never shown as an earlier stage.
  context.state.inventory.checkedAt = new Date(now).toISOString();
  publication.assignmentKnown = false;
  assert.match(card(), /aria-label="In Intune · Assignments not checked"/);
  assert.equal((card().match(/class="delivery-lane-bar reached"/g) || []).length, 3);
  // Without a package summary, an app Intune reports is still in Intune.
  context.readinessSummary.recipes = [];
  assert.match(card(), /aria-label="In Intune · Assignments not checked"/);
  context.readinessSummary.recipes = [{ recipeId: 'recipe', packageSummary }];
  context.state.inventory = undefined;
  assert.match(card(), /aria-label="Packaged · Intune not checked"/);
});

test('category counts include both publication purposes and combine with saved automation choices', () => {
  const { c } = libraryFixture();
  c.state.release = [
    { recipeId: 'a', version: '2' },
    { recipeId: 'b', version: '2' },
  ];
  c.state.publication = [
    { recipeId: 'a', version: '1', createdAt: '2026-10-01' },
    { recipeId: 'a', version: '2', createdAt: '2026-11-01' },
    { recipeId: 'b', version: '2', createdAt: '2026-11-01' },
    { recipeId: 'b', version: '1', createdAt: '2026-11-01', updatesOnly: true },
  ];
  const view = c.applicationView();
  for (const [automation, expected] of [
    ['update', ['b']],
    ['current', ['a']],
    ['on', ['b']],
    ['off', ['a']],
    ['update+on', ['b']],
    ['current+on', []],
  ]) {
    view.automation = automation;
    assert.deepEqual(
      Array.from(c.applicationRows(view), (r) => r.id),
      expected,
    );
    assert.equal(c.savedApplicationView(view).automation, automation);
  }
  c.state.subscription[0].paused = true;
  view.automation = 'paused';
  const counts = { all: 0, update: 0, current: 0, paused: 0 };
  assert.deepEqual(
    Array.from(c.applicationRows(view, undefined, counts), (r) => r.id),
    ['b'],
  );
  assert.deepEqual(counts, { all: 2, update: 1, current: 1, paused: 1 });
});
test('delivery separates assignment evidence, device reports and missing observations', () => {
  const { c } = libraryFixture();
  const label = () => c.applicationDelivery('a')[1];
  assert.equal(label(), 'Not checked');
  c.state.inventory = {
    directoryId: 'directory-one',
    complete: true,
    checkedAt: new Date().toISOString(),
    apps: [],
  };
  assert.equal(label(), 'Not assigned');
  c.applicationLineStatuses = () => [{ assignedVersion: '1', state: 'current' }];
  assert.equal(label(), 'Current');
  c.applicationDeviceStatus = () => ({ waiting: 1, installed: 0, reporting: 1 });
  assert.equal(label(), 'In progress');
  c.applicationDeviceStatus = () => ({ installed: 1, reporting: 1 });
  assert.equal(label(), 'Installed');
  c.applicationLineStatuses = () => [{ assignedVersion: '1', state: 'behind' }];
  assert.equal(label(), 'Assigned · behind');
});
test('density is remembered per user and table with blocked storage, and old page sizes do not limit fallback results', () => {
  const { c } = libraryFixture();
  c.inventoryDensity('applications', 'one').write(48);
  assert.equal(c.inventoryDensity('applications', 'one').height, 48);
  assert.equal(c.inventoryDensity('applications', 'two').height, 56);
  assert.equal(c.inventoryDensity('other', 'one').height, 56);
  c.state.recipe = Array.from({ length: 105 }, (_, i) => ({ ...c.state.recipe[0], id: String(i) }));
  c.applicationView().pageSize = 10;
  assert.equal(c.applicationLibrary().match(/data-application-row/g).length, 105);
});

test('column preferences retain order across views and users, including without storage', () => {
  const { c } = libraryFixture('viewer');
  c.currentUser.user = 'first';
  const stored = new Map([
    [
      'factory-columns:first:applications',
      '["actions","policy","policy","obsolete","version","name"]',
    ],
  ]);
  c.localStorage = {
    getItem: (key) => stored.get(key),
    setItem: (key, value) => stored.set(key, value),
  };
  const chooser = c.applicationColumns();
  assert.deepEqual([...chooser.read()], ['name', 'policy', 'version', 'actions']);
  assert.deepEqual(
    Array.from(chooser.visible(), (c) => c.id),
    [...chooser.read()],
  );
  assert.deepEqual([...c.savedApplicationView(c.applicationView()).columns], [...chooser.read()]);
  chooser.write(['installations', 'version']);
  assert.deepEqual(JSON.parse(stored.get('factory-columns:first:applications')), [
    'name',
    'installations',
    'version',
    'actions',
  ]);
  Object.defineProperty(c, 'localStorage', {
    get() {
      throw Error('blocked');
    },
  });
  c.currentUser.user = 'second';
  assert.deepEqual(chooser.read(), chooser.defaults);
  chooser.write(['policy']);
  assert.deepEqual([...chooser.read()], ['name', 'policy', 'actions']);
  c.currentUser.user = 'first';
  assert.deepEqual([...chooser.read()], ['name', 'installations', 'version', 'actions']);
});

test('column layout reserves fixed columns and keeps every overflow field in order', () => {
  const { columnLayout } = vm.runInNewContext(columnSource + ';({columnLayout})');
  const columns = [
    { id: 'name', fixed: true, minWidth: 160 },
    { id: 'policy', minWidth: 100 },
    { id: 'version', minWidth: 84 },
    { id: 'actions', fixed: true, minWidth: 96 },
  ];
  const layout = (available, widths = {}) =>
    columnLayout({ columns, available, reserved: 48, widths });
  assert.deepEqual(Array.from(layout(488).inline), columns);
  assert.deepEqual(Array.from(layout(487).overflow), [columns[2]]);
  // A new resize must not shrink when it competes with an older saved width.
  assert.equal(layout(660, { name: 500, version: 180 }).widths.version, 180);
  assert.equal(layout(660, { version: 180, name: 310 }).widths.name, 310);
  const narrow = layout(320, { name: 560 });
  assert.deepEqual(Array.from(narrow.inline), [columns[0], columns[3]]);
  assert.ok(narrow.widths.actions >= 96);
  assert.ok(narrow.widths.name >= 160);
  assert.ok(narrow.widths.name + narrow.widths.actions <= 272);
  assert.deepEqual(Array.from(layout(488, { policy: 220 }).inline), columns);
  for (const available of [0, 240, 320, 390, 480, 1440]) {
    const { inline, overflow, widths } = layout(available);
    if (available >= 304)
      assert.deepEqual([inline[0], inline.at(-1)], [columns[0], columns.at(-1)]);
    else assert.deepEqual(Array.from(inline), available === 0 ? [] : [columns[0]]);
    assert.deepEqual(
      Array.from(overflow),
      columns.filter((c) => !inline.includes(c)),
    );
    for (const c of inline) assert.ok(widths[c.id] >= c.minWidth);
    assert.ok(Object.values(widths).reduce((a, b) => a + b, 0) <= Math.max(0, available - 48));
  }
});

test('replacing results restores only axes that had scrolled, after the table is ready', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const replace = vm.runInNewContext(
    '(' +
      app.slice(app.indexOf('function replaceConsoleResults('), app.indexOf('function bind()')) +
      ')',
    {
      bindConsoleActions() {},
      bindConsolePermissions() {},
      uxTables(root) {
        root.ready = true;
      },
    },
  );
  for (const [left, top] of [
    [0, 0],
    [30, 0],
    [0, 50],
    [30, 50],
  ]) {
    const writes = {};
    const root = {
      querySelector() {
        return this.innerHTML
          ? {
              set scrollLeft(value) {
                assert.ok(root.ready);
                writes.left = value;
              },
              set scrollTop(value) {
                assert.ok(root.ready);
                writes.top = value;
              },
            }
          : { scrollLeft: left, scrollTop: top };
      },
    };
    replace(root, '<table></table>');
    assert.deepEqual(writes, { ...(left && { left }), ...(top && { top }) });
  }
});

test('viewer CSV uses only enabled columns in order across the full filtered list', async () => {
  const { c, nodes } = libraryFixture('viewer');
  c.IntersectionObserver = class {};
  c.state.recipe = Array.from({ length: 200 }, (_, i) => ({
    id: 'private-' + i,
    name: i < 120 ? 'Sample ' + i : 'Other ' + i,
    source: 'manual',
    architecture: 'x64',
    publisher: 'Vendor',
    profileName: 'Managed',
  }));
  c.applicationView().query = 'Sample';
  c.applicationView().sort = 'name-desc';
  c.applicationDeviceStatus = () => ({ installed: 7, reporting: 10, failed: 3, unknown: 0 });
  vm.runInContext(
    "applicationColumns().write(['installations','policy']); applicationSelection.add('private-5')",
    c,
  );
  c.downloadConsoleCsv = (name, csv) => {
    c.file = { name, csv };
  };
  c.render();
  assert.equal(c.html.match(/<tr data-application-row>/g).length, 50);
  assert.match(c.html, /120 matching applications, 11 columns/);
  await nodes.get('#application-export-csv').onclick();
  assert.match(c.file.name, /^applications-\d{4}-\d{2}-\d{2}\.csv$/);
  assert.deepEqual(c.file.csv.trimEnd().split('\r\n'), [
    '"Application","Publisher","Profile","Architecture","Installed devices","Reporting devices","Failed devices","Unknown devices","Installation status","Update policy","Policy notes"',
    ...Array.from(
      { length: 120 },
      (_, i) => `"Sample ${119 - i}","Vendor","Managed","x64","7","10","3","0","","Default",""`,
    ),
  ]);
});

test('export waits for optional data, protects text, and cancels on context changes or failure', async () => {
  for (const change of [
    'customer',
    'directory',
    'user',
    'session',
    'page',
    'list',
    'state',
    'columns',
    'failure',
    'success',
  ]) {
    const { c, nodes } = libraryFixture('viewer');
    c.startupGeneration = 1;
    c.date = String;
    c.state.recipe = [{ id: 'a', name: '=Example "A"', architecture: 'x64' }];
    const request = Promise.withResolvers();
    let calls = 0;
    c.api = () => {
      calls++;
      return request.promise;
    };
    c.toast = (message) => {
      c.message = message;
    };
    c.downloadConsoleCsv = (_name, csv) => {
      c.csv = csv;
    };
    vm.runInContext("applicationColumns().write(['last-upload'])", c);
    c.render();
    const pending = nodes.get('#application-export-csv').onclick();
    assert.equal(nodes.get('#application-export-menu-button')['aria-busy'], 'true');
    assert.equal(calls, 1);
    if (change === 'customer') c.tenantId = 'two';
    if (change === 'directory') c.state.tenant.directoryId = 'other';
    if (change === 'user') c.currentUser.user = 'other';
    if (change === 'session') c.startupGeneration++;
    if (change === 'state') c.state = { ...c.state };
    if (change === 'page') c.page = 'overview';
    if (change === 'list') c.applicationView().query = 'Example';
    if (change === 'columns') {
      vm.runInContext("applicationColumns().write(['version','last-upload'])", c);
      c.render();
    }
    if (change === 'failure') request.reject(Error('offline'));
    else
      request.resolve({ applicationFacts: { a: { lastUploadAt: '2026-10-10T12:00:00+02:00' } } });
    await pending;
    const trigger = nodes.get('#application-export-menu-button');
    assert.equal(trigger.disabled, false, change);
    assert.equal(trigger['aria-busy'], undefined, change);
    if (['list', 'directory', 'state', 'columns'].includes(change))
      assert.equal(c.message, 'The list changed. Export again.', change);
    else if (change !== 'failure') assert.equal(c.message, undefined, change);
    if (change === 'success')
      assert.equal(
        c.csv,
        `"Application","Publisher","Profile","Architecture","Last upload"\r\n"'=Example ""A""","","Default","x64","2026-10-10T10:00:00.000Z"\r\n`,
      );
    else assert.equal(c.csv, undefined, change);
    if (change === 'failure') assert.match(c.message, /not exported/);
    if (change === 'customer') {
      c.state = {
        ...c.state,
        tenant: { directoryId: 'two' },
        recipe: [{ id: 'a', name: 'Second customer' }],
      };
      c.state.applicationFacts = {};
      c.render();
      await nodes.get('#application-export-csv').onclick();
      assert.equal(
        c.csv,
        '"Application","Publisher","Profile","Architecture","Last upload"\r\n"Second customer","","Default","",""\r\n',
      );
    }
  }
});

test('an export stays busy across repaints and only the newest one after a data refresh finishes', async () => {
  for (const change of ['repaint', 'sort', 'refresh', 'refresh with data']) {
    const { c, nodes } = libraryFixture('viewer');
    c.startupGeneration = 1;
    c.date = String;
    c.state.recipe = [{ id: 'a', name: 'Example', architecture: 'x64' }];
    const requests = [],
      messages = [],
      files = [];
    c.api = () => {
      requests.push(Promise.withResolvers());
      return requests.at(-1).promise;
    };
    c.toast = (message) => messages.push(message);
    c.downloadConsoleCsv = (_name, csv) => files.push(csv);
    vm.runInContext("applicationColumns().write(['last-upload'])", c);
    c.render();
    const first = nodes.get('#application-export-csv').onclick();
    if (change === 'sort') c.applicationView().sort = 'name-desc';
    if (change === 'refresh') c.state = { ...c.state };
    if (change === 'refresh with data') c.state = { ...c.state, applicationFacts: {} };
    c.render();
    const busy = !change.startsWith('refresh');
    assert.equal(/aria-busy="true"[^>]*disabled/.test(c.applicationExportMenu()), busy, change);
    const second = nodes.get('#application-export-csv').onclick();
    for (const request of requests) request.resolve({ applicationFacts: {} });
    await Promise.all([first, second]);
    assert.equal(files.length, change === 'sort' ? 0 : 1, change);
    assert.deepEqual(
      messages,
      change === 'sort' ? ['The list changed. Export again.'] : [],
      change,
    );
    assert.doesNotMatch(c.applicationExportMenu(), /aria-busy|Exporting/, change);
  }
});

test('operator CSV omits actions, identifiers and the disabled vendor field', async () => {
  const { c, nodes } = libraryFixture('operator');
  c.state.recipe = [{ id: 'private-id', name: 'Example', architecture: 'arm64' }];
  c.applicationVersionState = () => ({ current: '1', vendor: '99', state: 'update' });
  c.downloadConsoleCsv = (_name, csv) => {
    c.csv = csv;
  };
  c.render();
  await nodes.get('#application-export-csv').onclick();
  assert.match(
    c.csv,
    /^"Application","Publisher","Profile","Architecture","Version","Version status","Delivery","Update policy","Policy notes","Installed devices","Reporting devices","Failed devices","Unknown devices","Installation status"\r\n"Example","","Default","arm64","1","Update available"/,
  );
  assert.doesNotMatch(c.csv, /99|private|Vendor version|Actions|Deploy to Intune/);
});

test('CSV shares failed counts and architecture and separates report dates and attention', async () => {
  const { c, nodes } = libraryFixture('viewer');
  c.applicationDeviceStatus = (id) =>
    id === 'a'
      ? { installed: 0, reporting: 0, failed: 0, unknown: 0, collectedAt: '2026-12-29T12:00:00Z' }
      : null;
  c.attentionData = {
    scope: 'one',
    items: [
      { recipeId: 'a', title: 'Review', id: 'internal' },
      { recipeId: 'a', title: 'Other' },
    ],
  };
  c.downloadConsoleCsv = (_name, csv) => {
    c.csv = csv;
  };
  vm.runInContext(
    "applicationColumns().write(['architecture','failed-devices','installations','attention'])",
    c,
  );
  c.render();
  assert.match(c.html, /2 matching applications, 12 columns/);
  await nodes.get('#application-export-csv').onclick();
  assert.deepEqual(c.csv.trimEnd().split('\r\n'), [
    '"Application","Publisher","Profile","Architecture","Failed devices","Failed devices report date","Installed devices","Reporting devices","Unknown devices","Installation status","Open items","Most important item"',
    '"App 2","Vendor","Restricted","","","","","","","Not reported yet","",""',
    '"App 10","Vendor","Default","","0","2026-12-29T12:00:00.000Z","0","0","0","No devices reported","2","Review"',
  ]);
});

test('export filename follows the local calendar at a UTC day boundary', async () => {
  const { c, nodes } = libraryFixture('viewer');
  c.Date = class extends Date {
    constructor() {
      super('2026-12-31T23:30:00Z');
    }
    getFullYear() {
      return 2027;
    }
    getMonth() {
      return 0;
    }
    getDate() {
      return 1;
    }
  };
  c.state.tenant.directoryId = '';
  c.applicationVersionState = () => ({ state: 'unchecked' });
  c.downloadConsoleCsv = (name, csv) => {
    c.file = { name, csv };
  };
  c.render();
  await nodes.get('#application-export-csv').onclick();
  assert.equal(c.file.name, 'applications-2027-01-01.csv');
  assert.match(c.file.csv, /,"","","","","Local only"/);
  assert.doesNotMatch(c.file.csv, /—/);
});
