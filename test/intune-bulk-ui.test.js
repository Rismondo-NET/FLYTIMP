import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { consoleRouteSource } from './browser-source.js';

const source = readFileSync(new URL('../public/intune-bulk-ui.js', import.meta.url), 'utf8');
const app = (id = 'a') => ({ id, name: 'App ' + id, version: '1.2', state: 'published' });
const entry = (id = 'a') => ({
  app: app(id),
  detail: { id, app: {}, assignments: [] },
  preview: {
    id,
    revision: 'review-' + id,
    assignments: [],
    reasons: [],
    automaticPublishing: true,
  },
});
function fixture(handler = async () => ({ id: 'job' })) {
  const nodes = new Map([['#modal', { open: false }]]),
    calls = [];
  const c = createContext({
    tenantId: 'customer',
    state: { tenant: { name: 'Customer', directoryId: 'directory' } },
    currentUser: { role: 'admin' },
    page: 'deployments',
    deploymentInventory: {},
    deploymentScope: 'customer',
    inventoryRows: () => [app('a'), app('b')],
    $: (selector) => nodes.get(selector),
    esc: (value) =>
      String(value ?? '')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;'),
    api: async (...args) => {
      calls.push(args);
      return handler(...args);
    },
    modal(html) {
      for (const [selector, node] of nodes) if (selector !== '#modal') node.isConnected = false;
      nodes.get('#modal').open = true;
      c.html = html;
      for (const [, id] of html.matchAll(/id="([^"]+)"/g))
        nodes.set('#' + id, {
          isConnected: true,
          disabled: false,
          hidden: false,
          textContent: '',
          focus() {},
        });
      const form = nodes.get('#intune-bulk-form');
      if (form) {
        form.setAttribute = () => {};
        form.querySelectorAll = () => [nodes.get('#intune-bulk-submit')];
      }
    },
    closeModal() {
      nodes.get('#modal').open = false;
    },
    refresh: async () => {},
    render() {
      c.rendered = (c.rendered || 0) + 1;
    },
  });
  runInContext(source, c);
  const select = () =>
    runInContext("resetIntuneSelection(); intuneSelection.add('a'); intuneSelection.add('b');", c);
  const submit = () => nodes.get('#intune-bulk-form').onsubmit({ preventDefault() {} });
  return { c, calls, nodes, select, submit };
}

test('review reads are bounded, preserve order and never write', async () => {
  let running = 0,
    peak = 0;
  const f = fixture(async (path, method = 'GET') => {
    assert.equal(method, 'GET');
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setImmediate(r));
    running--;
    if (path.includes('/bad')) throw Error('Reference check unavailable');
    return entry(path.split('/').at(-2)).preview;
  });
  const entries = await f.c.readIntuneReview(
    ['a', 'b', 'bad', 'd', 'e'].map(app),
    'customer',
    'delete',
  );
  assert.equal(peak, 3);
  assert.deepEqual(
    Array.from(entries, (e) => e.app.id),
    ['a', 'b', 'bad', 'd', 'e'],
  );
  assert.match(entries[2].error, /unavailable/);
});

test('deletion submits only each exact reviewed app and revision and isolates failures', async () => {
  const f = fixture(async (path) => {
    if (path.endsWith('/b')) throw Error('State changed');
    return {};
  });
  const blocked = {
    ...entry('blocked'),
    preview: { ...entry('blocked').preview, reasons: ['Active rollout'] },
  };
  const results = await f.c.executeIntuneBatch(
    'customer',
    'directory',
    [entry('a'), blocked, entry('b'), entry('c')],
    'delete',
    null,
  );
  assert.deepEqual(
    f.calls.map(([path]) => path),
    [
      '/tenants/customer/deployments/a',
      '/tenants/customer/deployments/b',
      '/tenants/customer/deployments/c',
    ],
  );
  for (const [path, method, body] of f.calls) {
    const id = path.split('/').at(-1);
    assert.equal(method, 'DELETE');
    assert.equal(body.confirmAppId, id);
    assert.equal(body.revision, 'review-' + id);
    assert.equal(body.removeAssignments, true);
    assert.equal(body.disableAutoPublish, true);
  }
  assert.deepEqual(
    Array.from(results, (r) => r.ok),
    [true, false, false, true],
  );
  assert.match(results[1].error, /Active rollout/);
  assert.match(results[2].error, /State changed/);
});

test('incomplete or mismatched reviews fail closed for both operations', async () => {
  const f = fixture();
  for (const action of ['assign', 'delete']) {
    const incomplete = { app: app('a') },
      wrong = entry('b');
    wrong.app = app('a');
    const results = await f.c.executeIntuneBatch(
      'customer',
      'directory',
      [incomplete, wrong],
      action,
      { intent: 'required' },
    );
    assert.ok(results.every((r) => r.skipped));
    assert.ok(results.every((r) => /incomplete/.test(r.error)));
  }
  assert.equal(f.calls.length, 0);
});

test('assignments preserve the requested controls and skip incompatible update-only apps', async () => {
  const f = fixture(),
    update = entry('update');
  update.detail.binding = { updatesOnly: true };
  const request = {
    intent: 'available',
    groupIds: ['group'],
    excludeGroupIds: ['excluded'],
    deadlineDays: 0,
    notifications: 'hideAll',
    filter: { id: 'filter', mode: 'include' },
  };
  const results = await f.c.executeIntuneBatch(
    'customer',
    'directory',
    [entry(), update],
    'assign',
    request,
  );
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][1], 'POST');
  assert.equal(f.calls[0][2], request);
  assert.equal(results[0].jobId, 'job');
  assert.match(results[1].error, /Required/);
  const blocked = entry('context');
  blocked.detail.binding = { inventoryOnly: true };
  assert.match(f.c.intuneReviewReason(blocked, 'assign'), /installation context/);
});

test('closing the review or switching either customer or directory stops the remaining submissions', async () => {
  for (const change of [
    (c) => {
      c.tenantId = 'other';
    },
    (c) => {
      c.state.tenant.directoryId = 'other';
    },
    () => {},
  ]) {
    let active = true;
    const f = fixture(async () => {
      change(f.c);
      active = false;
      return { id: 'job' };
    });
    const results = await f.c.executeIntuneBatch(
      'customer',
      'directory',
      [entry('a'), entry('b')],
      'assign',
      { intent: 'required' },
      () => active,
    );
    assert.equal(f.calls.length, 1);
    assert.equal(results[0].ok, true);
    assert.equal(results[1].skipped, true);
    assert.match(results[1].error, /Not submitted/);
  }
});

test('selection and completion messages reset when the customer directory changes', () => {
  const f = fixture();
  f.select();
  assert.equal(f.c.selectedIntuneRows().length, 2);
  runInContext("intuneBulkOutcome = {action:'delete',results:[]}", f.c);
  f.c.state.tenant.directoryId = 'new';
  assert.equal(f.c.selectedIntuneRows().length, 0);
  assert.equal(f.c.intuneOutcomeMarkup(), '');
});

test('a rapid customer switch away and back clears selection before either refresh completes', () => {
  const f = fixture();
  f.select();
  const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  runInContext(
    consoleRouteSource +
      '\n' +
      appSource.slice(
        appSource.indexOf('let refreshGeneration'),
        appSource.indexOf('function render()'),
      ),
    f.c,
  );
  f.c.refreshGeneration = 0;
  f.c.startupGeneration = 0;
  f.c.location = { hash: '#deployments' };
  f.c.isMsp = () => false;
  f.c.api = () => new Promise(() => {});
  f.c.setTimeout = () => 0;
  f.c.clearTimeout = () => {};
  f.c.tenantId = 'other';
  f.c.refresh();
  f.c.tenantId = 'customer';
  f.c.refresh();
  assert.equal(runInContext('intuneSelection.size', f.c), 0);
});

test('inventory loading retains failed selections and a fresh snapshot prunes removed apps', () => {
  const f = fixture();
  f.select();
  f.c.document = { querySelectorAll: () => [] };
  runInContext('intuneViewsScope = intuneScope()', f.c);
  f.c.inventoryRows = () => [];
  f.c.deploymentInventory = null;
  f.c.bindIntuneSelection();
  assert.equal(runInContext('intuneSelection.size', f.c), 2);
  f.c.inventoryRows = () => [app('b')];
  f.c.deploymentInventory = { directoryId: 'directory' };
  f.c.bindIntuneSelection();
  assert.deepEqual(
    Array.from(f.c.selectedIntuneRows(), (a) => a.id),
    ['b'],
  );
});

test('review markup escapes remote values and does not imply an unverified app purpose', () => {
  const f = fixture(),
    value = entry();
  value.app.name = '<script>';
  const markup = f.c.intuneReviewMarkup([value], 'assign');
  assert.doesNotMatch(markup, /<script>/);
  assert.match(markup, /&lt;script&gt;/);
  assert.match(markup, /Purpose not verified/);
});

test('closing loading or changing the directory never opens a stale bulk confirmation', async () => {
  for (const change of [
    (f) => f.c.closeModal(),
    (f) => {
      f.c.state.tenant.directoryId = 'other';
    },
  ]) {
    let resolve;
    const pending = new Promise((r) => {
      resolve = r;
    });
    const f = fixture(() => pending);
    f.select();
    const loading = f.c.intuneBulkForm('delete');
    change(f);
    resolve(entry().preview);
    await loading;
    assert.doesNotMatch(f.c.html, /id="intune-bulk-form"/);
  }
});

test('duplicate confirmation is suppressed and results survive a failed refresh', async () => {
  let resolve;
  const f = fixture(async (path, method = 'GET') =>
    method === 'DELETE'
      ? new Promise((r) => {
          resolve = r;
        })
      : entry(path.split('/').at(-2)).preview,
  );
  f.select();
  f.c.refresh = async () => {
    throw Error('Offline');
  };
  await f.c.intuneBulkForm('delete');
  const pending = f.submit();
  await f.submit();
  assert.equal(f.calls.filter((c) => c[1] === 'DELETE').length, 1);
  f.c.closeModal();
  resolve({});
  await pending;
  assert.equal(f.calls.filter((c) => c[1] === 'DELETE').length, 1);
  assert.equal(runInContext('intuneBulkBusy', f.c), false);
  assert.equal(f.c.selectedIntuneRows().length, 1);
  assert.match(f.c.intuneOutcomeMarkup(), /1 app removed from Intune/);
  assert.match(f.c.intuneOutcomeMarkup(), /1 need review/);
  assert.equal(f.c.rendered, 1);
});
