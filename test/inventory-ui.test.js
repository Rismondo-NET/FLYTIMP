import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Inventory } from '../server/inventory.js';
import { storedAppInventory } from '../server/assignment-evidence.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';

function fixture(role = 'admin', apps = []) {
  const nodes = new Map(),
    c = vm.createContext({
      tenantId: 'customer',
      page: 'deployments',
      location: { hash: '#deployments' },
      URLSearchParams,
      state: { tenant: { directoryId: 'directory' }, recipe: [], publication: [] },
      currentUser: { role },
      esc: (value) =>
        String(value ?? '')
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('"', '&quot;'),
      date: (value) => value,
      badge: (value) => value,
      inventoryContextMarkup: () => '',
      inventoryContextBlockMarkup: () => '',
      otherContextMatchesMarkup: () => '',
      contextUpdatesBlocked: () => false,
      document: { querySelectorAll: () => [] },
      bindImageFallbacks() {},
      $: (selector) => nodes.get(selector),
      render() {
        c.html = c.deployments();
        nodes.clear();
        for (const [, id] of c.html.matchAll(/id="([^"]+)"/g))
          nodes.set('#' + id, {
            addEventListener(event, handler) {
              this[event] = handler;
            },
            focus() {
              c.focused = id;
            },
          });
        c.bindInventory();
      },
    });
  const helpers = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  vm.runInContext(
    helpers.slice(helpers.indexOf('const button ='), helpers.indexOf('const icon =')),
    c,
  );
  vm.runInContext(readFileSync(new URL('../public/app-library-ui.js', import.meta.url), 'utf8'), c);
  vm.runInContext(readFileSync(new URL('../public/inventory-ui.js', import.meta.url), 'utf8'), c);
  vm.runInContext(readFileSync(new URL('../public/intune-bulk-ui.js', import.meta.url), 'utf8'), c);
  c.inventory = { directoryId: 'directory', checkedAt: '2026-10-05', apps, missing: [] };
  vm.runInContext(
    'deploymentInventory=inventory;deploymentScope=tenantId;inventoryView.tenant=intuneScope();intuneViewsScope=intuneScope()',
    c,
  );
  return { c, nodes };
}

test('a failed deployment read closes its loading dialog and reports the fetch error', async () => {
  const { c, nodes } = fixture();
  const calls = [];
  c.modal = (markup) => {
    assert.match(markup, /Reading the current app/);
    nodes.set('#modal', { open: true });
    nodes.set('#deployment-loading', { isConnected: true });
  };
  c.scoped = async (path) => {
    if (path.startsWith('/deployments/')) throw Error('Intune inventory unavailable');
    return { groups: [] };
  };
  c.closeModal = () => calls.push('closed');
  c.toast = (message, error) => calls.push([message, error]);
  await c.deploymentForm('app');
  assert.deepEqual(calls, ['closed', ['Intune inventory unavailable', true]]);
});

test('empty Intune search results can clear filters and retain the selected sort', () => {
  const { c, nodes } = fixture('viewer', [
    { id: 'a', name: 'App 10', publisher: 'Vendor', version: '10', state: 'published' },
    { id: 'b', name: 'App 2', publisher: 'Vendor', version: '2', state: 'published' },
  ]);
  vm.runInContext(
    "Object.assign(inventoryView,{query:'Missing',status:'assigned',management:'managed',sort:'name-desc',page:3})",
    c,
  );
  c.render();
  assert.equal(c.inventoryRows().length, 0);
  assert.equal(typeof nodes.get('#inventory-empty-clear')?.click, 'function');
  nodes.get('#inventory-empty-clear').click();
  assert.deepEqual(
    Array.from(c.inventoryRows(), (row) => row.id),
    ['a', 'b'],
  );
  assert.equal(vm.runInContext('inventoryView.query', c), '');
  assert.equal(vm.runInContext('inventoryView.status', c), 'all');
  assert.equal(vm.runInContext('inventoryView.management', c), 'all');
  assert.equal(vm.runInContext('inventoryView.sort', c), 'name-desc');
  assert.equal(vm.runInContext('inventoryView.page', c), 1);
  assert.equal(c.focused, 'deployment-search');
});

test('Intune apps expose publisher ordering through the Publisher column', () => {
  const { c } = fixture('viewer', [
    { id: 'a', name: 'App A', publisher: 'Vendor Z', state: 'published' },
    { id: 'b', name: 'App B', publisher: 'Vendor A', state: 'published' },
  ]);
  vm.runInContext("inventoryView.sort = 'publisher'", c);
  c.render();
  assert.match(
    c.html,
    /aria-sort="ascending"><button[^>]*data-inventory-sort="publisher">Publisher/,
  );
  assert.doesNotMatch(c.html, /id="inventory-sort"|library-pagination/);
  assert.deepEqual(
    Array.from(c.inventoryRows(), (row) => row.id),
    ['b', 'a'],
  );
});

test('typing in Intune search leaves the focused input and caret in place', () => {
  const { c, nodes } = fixture('viewer', [
    { id: 'a', name: 'First app', state: 'published' },
    { id: 'b', name: 'Second app', state: 'published' },
  ]);
  c.render();
  const input = nodes.get('#deployment-search');
  Object.assign(input, { value: 'Second', selectionStart: 3, selectionEnd: 3 });
  input.focus();
  c.replaceConsoleResults = (root, markup) => {
    assert.equal(root, nodes.get('#inventory-results'));
    root.innerHTML = markup;
  };
  input.input({ target: input });
  assert.equal(nodes.get('#deployment-search'), input);
  assert.equal(input.selectionStart, 3);
  assert.equal(c.focused, 'deployment-search');
  assert.match(nodes.get('#inventory-results').innerHTML, /Second app/);
  assert.doesNotMatch(nodes.get('#inventory-results').innerHTML, /First app/);
});

test('the Overview link offers removal only to operators for unbound and current-directory publications', async (t) => {
  const now = Date.parse('2026-10-05T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const store = new Store(join(tempDir('missing-intune-ui-'), 'db.sqlite'), { now: () => now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'customer', directoryId: 'directory' });
  for (const properties of [
    { appId: 'removed-app', version: '2.0' },
    { appId: 'current-app', version: '3.0', directoryId: tenant.directoryId },
    { appId: 'foreign-app', version: '4.0', directoryId: 'previous-directory' },
  ])
    store.put('publication', { tenantId: tenant.id, recipeId: 'profile', ...properties });
  const reads = [];
  const inventory = new Inventory(
    store,
    {
      list: async () => [],
      request: async (_, path) => {
        reads.push(path.split('/').at(-1));
        throw Object.assign(Error('Gone'), { status: 404 });
      },
    },
    { locks: new Set() },
  );
  const data = await inventory.sync(tenant);
  assert.deepEqual(reads.sort(), ['current-app', 'removed-app']);
  assert.deepEqual(
    data.historical.map((row) => row.appId),
    ['foreign-app'],
  );
  assert.deepEqual(data.missing.map((row) => row.appId).sort(), ['current-app', 'removed-app']);
  await inventory.sync(tenant);
  assert.equal(reads.length, 2, 'recent confirmed absences need no repeat point read');
  for (const role of ['admin', 'viewer']) {
    const { c } = fixture(role);
    c.recipeName = () => 'Example application';
    Object.assign(c.inventory, data);
    c.render();
    assert.match(c.html, /<details class="inventory-missing">/);
    c.location.hash = '#deployments?missing=1';
    c.render();
    assert.match(c.html, /<details class="inventory-missing" open>/);
    assert.match(c.html, /Example application · 2.0/);
    assert.match(c.html, /Publications from a previous directory \(1\)/);
    assert.doesNotMatch(c.html, /data-id="foreign-app"/);
    if (role === 'viewer') assert.doesNotMatch(c.html, /data-action="deployment-delete"/);
    else {
      assert.match(c.html, /data-action="deployment-delete" data-id="removed-app"/);
      assert.match(c.html, /data-action="deployment-delete" data-id="current-app"/);
      assert.doesNotMatch(c.html, /data-action="deployment-delete" data-id="foreign-app"/);
    }
  }
});

test('a concurrent publication omitted by the collection waits for Intune and recovers by ID', async (t) => {
  let now = Date.parse('2026-10-05T12:00:00Z');
  const store = new Store(join(tempDir('publication-inventory-'), 'db.sqlite'), { now: () => now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'customer', directoryId: 'directory' });
  const known = {
    '@odata.type': '#microsoft.graph.win32LobApp',
    id: 'known',
    displayName: 'Known app',
    isAssigned: true,
  };
  const newApp = {
    ...known,
    id: 'pilot',
    displayName: 'Pilot app',
    displayVersion: '2',
    publishingState: 'published',
    isAssigned: false,
  };
  let publication,
    readable = false;
  const graph = {
    list: async () => {
      if (!publication) {
        now += 1000;
        publication = store.put('publication', {
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          recipeId: 'profile',
          buildId: 'build',
          version: '2',
          appId: 'pilot',
          createdAt: new Date(now).toISOString(),
        });
      }
      return [known];
    },
    request: async (customer, path) => {
      assert.equal(customer.directoryId, tenant.directoryId);
      assert.equal(path.split('/').at(-1), newApp.id);
      if (!readable) throw Object.assign(Error('Not visible'), { status: 404 });
      return newApp;
    },
  };
  const inventory = new Inventory(store, graph, { locks: new Set() });
  const waiting = await inventory.sync(tenant);
  assert.ok(Date.parse(waiting.startedAt) < Date.parse(publication.createdAt));
  assert.deepEqual(waiting.missing, []);
  assert.deepEqual(
    waiting.pending.map((p) => p.appId),
    ['pilot'],
  );
  const evidence = storedAppInventory(store, tenant, now);
  assert.equal(evidence.present('known'), true);
  assert.equal(evidence.missing(publication), false);
  const { c } = fixture('admin');
  c.Date = class extends Date {
    static now() {
      return now;
    }
  };
  c.recipeName = () => 'Pilot app';
  Object.assign(c.inventory, waiting);
  c.render();
  assert.match(c.html, /Waiting for Intune to show Pilot app 2/);
  assert.doesNotMatch(c.html, /missing from Intune|Review removal/);
  let reloads = 0;
  c.loadDeployments = () => reloads++;
  c.pollPendingIntuneInventory();
  c.pollPendingIntuneInventory();
  assert.equal(reloads, 1);
  readable = true;
  now += 30000;
  const confirmed = await inventory.sync(tenant);
  assert.deepEqual(confirmed.pending, []);
  assert.deepEqual(confirmed.missing, []);
  const app = confirmed.apps.find((a) => a.id === newApp.id);
  assert.equal(app.publicationId, publication.id);
  assert.equal(app.assignmentKnown, true);
  assert.equal(app.assigned, false);
  assert.equal(app.state, 'published');
  Object.assign(c.inventory, confirmed);
  c.pollPendingIntuneInventory();
  assert.equal(reloads, 1);
  readable = false;
  now += 11 * 60000;
  const gone = await inventory.sync(tenant);
  assert.deepEqual(gone.pending, []);
  assert.deepEqual(
    gone.missing.map((p) => p.appId),
    ['pilot'],
  );
  assert.equal(storedAppInventory(store, tenant, now).missing(publication), true);
});

test('opening the cached Intune list after a new local publication requests a fresh inventory', () => {
  const { c } = fixture();
  let reloads = 0;
  c.loadDeployments = () => reloads++;
  const publication = {
    createdAt: '2026-10-05T12:00:00Z',
    directoryId: 'directory',
    appId: 'new-app',
    recipeId: 'new-profile',
  };
  c.state.publication = [
    { ...publication, deletedAt: publication.createdAt },
    { ...publication, directoryId: 'old-directory' },
  ];
  c.render();
  assert.equal(reloads, 0);
  c.state.publication.push(publication);
  c.render();
  assert.equal(reloads, 1);
  c.inventory.checkedAt = '2026-10-05T12:00:01Z';
  c.render();
  assert.equal(reloads, 1);
});

test('a background inventory result waits for the active menu to close', async () => {
  const { c } = fixture();
  c.render();
  let updates = 0;
  c.updateInventoryResults = () => updates++;
  c.replaceConsoleResults = () => {};
  c.consoleCanReplaceView = () => false;
  c.scoped = async () => c.inventory;
  await c.loadDeployments(true);
  assert.equal(updates, 0);
  c.consoleCanReplaceView = () => true;
  c.pollPendingIntuneInventory();
  c.pollPendingIntuneInventory();
  assert.equal(updates, 1);
});

test('deletion during a publication lookup invalidates the listed roster', async (t) => {
  const now = Date.parse('2026-10-05T12:00:00Z');
  const store = new Store(join(tempDir('removed-inventory-'), 'db.sqlite'), { now: () => now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'customer', directoryId: 'directory' });
  store.put('publication', {
    tenantId: tenant.id,
    appId: 'new',
    directoryId: tenant.directoryId,
    createdAt: new Date(now).toISOString(),
  });
  const app = { id: 'old', '@odata.type': '#microsoft.graph.win32LobApp', displayName: 'Old' };
  let lists = 0;
  const inventory = new Inventory(
    store,
    {
      list: async () => {
        lists++;
        return [app]; // Graph can still list a deleted app on the retry.
      },
      request: async () => {
        store.put('appRemoval', {
          id: 'customer:old',
          tenantId: tenant.id,
          appId: 'old',
          status: 'deleted',
          deletedAt: new Date(now).toISOString(),
        });
        store.remove('inventory', tenant.id);
        return { ...app, id: 'new', displayName: 'New' };
      },
    },
    { locks: new Set() },
  );
  const result = await inventory.sync(tenant);
  assert.equal(lists, 2);
  assert.deepEqual(
    result.apps.map((row) => row.id),
    ['new'],
  );
  assert.deepEqual(
    store.get('inventory', tenant.id).apps.map((row) => row.id),
    ['new'],
  );
});

test('an inconclusive app read preserves the previous snapshot and directory changes fence in-flight reads', async (t) => {
  const now = Date.parse('2026-10-05T12:00:00Z');
  const store = new Store(join(tempDir('scoped-inventory-'), 'db.sqlite'), { now: () => now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'customer', directoryId: 'directory' });
  const starting = store.put('inventory', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    apps: [],
    checkedAt: '2026-10-05T11:00:00Z',
  });
  store.put('publication', {
    tenantId: tenant.id,
    appId: 'pilot',
    directoryId: tenant.directoryId,
    createdAt: new Date(now).toISOString(),
  });
  const graph = {
    list: async () => [],
    request: async () => {
      throw Object.assign(Error('Access denied'), { status: 403 });
    },
  };
  const inventory = new Inventory(store, graph, { locks: new Set() });
  graph.list = async () => [
    { id: 'listed', '@odata.type': '#microsoft.graph.win32LobApp', displayName: 'Listed' },
  ];
  const display = inventory.displayInventory(tenant);
  await assert.rejects(() => inventory.sync(tenant), /Access denied/);
  const partial = await display;
  assert.equal(partial.complete, false);
  assert.deepEqual(
    partial.apps.map((app) => app.id),
    ['listed'],
  );
  assert.deepEqual(partial.missing, []);
  assert.deepEqual(
    partial.unverified.map((app) => app.appId),
    ['pilot'],
  );
  assert.deepEqual(store.get('inventory', tenant.id), starting);
  let release;
  graph.list = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const late = inventory.sync(tenant);
  const changed = store.put('tenant', {
    ...tenant,
    directoryId: 'other',
    directoryChangedAt: new Date(now).toISOString(),
  });
  graph.list = async () => [];
  const current = await inventory.sync(changed);
  release([
    { id: 'pilot', '@odata.type': '#microsoft.graph.win32LobApp', displayName: 'Old pilot' },
  ]);
  await assert.rejects(late, /directory changed/);
  assert.equal(current.directoryId, 'other');
  assert.equal(store.get('inventory', tenant.id).directoryId, 'other');
  assert.deepEqual(current.missing, []);
  assert.deepEqual(current.pending, []);
});

test('an empty Intune inventory differs from filtered results and local mode keeps connection guidance', () => {
  for (const role of ['admin', 'viewer']) {
    const { c, nodes } = fixture(role);
    c.render();
    assert.match(c.html, /No Intune apps/);
    assert.doesNotMatch(c.html, /No matching apps/);
    assert.equal(nodes.has('#inventory-empty-clear'), false);
    if (role === 'viewer') assert.doesNotMatch(c.html, /data-action="add-app"/);
    c.tenantId = 'local';
    c.render();
    assert.match(c.html, /Select a connected customer/);
    assert.doesNotMatch(c.html, /href="#discover"|data-action="add-app"/);
  }
});

test('selecting an Intune app keeps the total matching result count visible', () => {
  const { c } = fixture('admin', [
    { id: 'a', name: 'App 10', version: '10', state: 'published' },
    { id: 'b', name: 'App 2', version: '2', state: 'published' },
  ]);
  vm.runInContext("intuneSelectionScope=intuneScope();intuneSelection.add('a')", c);
  c.render();
  assert.match(c.html, /<span id="inventory-range" role="status">1–2 of 2 Intune apps<\/span>/);
  assert.equal(vm.runInContext('intuneSelection.size', c), 1);
});

test('selecting an Intune app does not replace its row or the search field', () => {
  const { c, nodes } = fixture('admin', [
    { id: 'a', name: 'App 10', version: '10', state: 'published' },
    { id: 'b', name: 'App 2', version: '2', state: 'published' },
  ]);
  const row = {
    classList: {
      toggle(_class, active) {
        row.selected = active;
      },
    },
  };
  const first = { checked: false, dataset: { selectIntune: 'a' }, closest: () => row };
  c.document.querySelectorAll = (selector) => (selector === '[data-select-intune]' ? [first] : []);
  c.render();
  const search = nodes.get('#deployment-search'),
    tray = nodes.get('#intune-selection');
  first.checked = true;
  first.onchange();
  assert.equal(nodes.get('#deployment-search'), search);
  assert.equal(row.selected, true);
  assert.match(tray.innerHTML, /1 app selected/);
});
