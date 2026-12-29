import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  browserReportLanding,
  browserSource,
  browserStatement,
  consoleFormatSource,
} from './browser-source.js';
import { customerReportFixture } from './customer-reports-fixture.js';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
const flush = () => new Promise((resolve) => setImmediate(resolve));
function fixture({ saved = 'lab', session = {}, handlers = {} } = {}) {
  const nodes = new Map(),
    events = {},
    requests = [],
    intervals = [],
    frames = [];
  const element = (selector) => {
    if (!nodes.has(selector))
      nodes.set(selector, {
        hidden: selector === '#shell',
        textContent: '',
        innerHTML: '',
        disabled: false,
        inert: false,
        open: false,
        toggleAttribute(k, v) {
          this[k] = v;
        },
        setAttribute(k, v) {
          this[k] = v;
        },
        addEventListener() {},
        contains() {
          return false;
        },
        matches() {
          return false;
        },
        focus() {},
        close() {
          this.open = false;
        },
      });
    return nodes.get(selector);
  };
  const identity = {
    user: 'entra-user',
    name: 'Alex Entra',
    providerId: 'entra-provider',
    role: 'admin',
    csrf: 'token',
    ...session,
  };
  const data = {
    '/session': identity,
    '/tenants': [{ id: 'lab', name: 'Entra customer' }],
    '/tenants/lab/state': {
      tenant: { id: 'lab', name: 'Entra customer' },
      validationPolicyEnabled: true,
    },
    '/msp': {},
    '/tenants/lab/readiness': {},
    '/curated': [],
    '/users': [],
    '/auth/settings': { providers: [] },
    '/tenants/lab/attention': { items: [] },
  };
  const c = {
    customersUndrawn: false,
    URLSearchParams,
    Date: class extends Date {
      static now() {
        return Date.parse('2026-10-20T12:00:00Z');
      }
    },
    MutationObserver: class {
      observe() {}
    },
    console,
    currentUser: {},
    homeScope: 'customer',
    mspDisplayLabel: (value) => value,
    document: {
      querySelectorAll: () => [],
      querySelector: (selector) =>
        selector.startsWith('.app-options') ||
        (selector.startsWith('dialog[open]') && !element(selector).open)
          ? null
          : element(selector),
    },
    window: {
      addEventListener: (name, callback) => (events[name] = callback),
      requestAnimationFrame: (callback) => frames.push(callback),
    },
    location: {
      hash: '#overview',
      search: '',
      pathname: '/',
      replace: (url) => (c.redirect = url),
    },
    history: { replaceState() {} },
    localStorage: { getItem: () => saved, setItem() {} },
    setInterval: (fn) => intervals.push(fn),
    setTimeout,
    clearTimeout,
    isMsp: () => false,
    render: () => {
      c.renders++;
      element('#main').innerHTML = '<h1>Overview</h1>';
    },
    renders: 0,
    renderLoginMethods: () => {
      c.loginRenders++;
      c.modalOpenAtLogin = element('#modal').open;
    },
    loginRenders: 0,
    fetch: async (url) => {
      const path = url.slice(4);
      requests.push(path);
      if (handlers[path]) return handlers[path]();
      assert.ok(path in data, 'Unexpected request ' + path);
      return { ok: true, status: 200, json: async () => data[path] };
    },
  };
  // Exercise the real startup, refresh and polling functions with a deferred network boundary.
  const renderStart = source.search(/^function\s+render\s*\(/m);
  assert.ok(renderStart >= 0, 'The application render function must exist');
  runInNewContext(
    consoleFormatSource +
      browserSource('console-shell-ui.js') +
      '\n' +
      browserSource('home-ui.js') +
      '\n' +
      source.slice(0, renderStart),
    c,
  );
  runInNewContext(browserStatement(source, /^setInterval\s*\(/m), c);
  return {
    c,
    element,
    events,
    requests,
    intervals,
    handlers,
    data,
    paint: () => frames.splice(0).forEach((callback) => callback()),
    start: () => c.start().catch(() => c.showLogin()),
  };
}

async function reportLandingFixture(t) {
  const reports = customerReportFixture();
  t.after(reports.close);
  const saved = reports.service.create(
    'lab',
    reports.service.defaultPeriod('lab'),
    'scheduler',
    'weekly:2026-09-07',
  );
  const path = `/api/tenants/lab/customer-reports/${saved.id}/artifact/pdf`;
  const body = deferred();
  const reads = [],
    downloads = [],
    signals = [];
  const f = fixture();
  f.data['/tenants/lab/state'].tenant.directoryId = reports.tenant.directoryId;
  f.data['/tenants'].push({ id: 'other', name: 'Other customer' });
  f.data['/tenants/other/state'] = { tenant: { id: 'other', name: 'Other customer' } };
  f.data['/tenants/other/readiness'] = {};
  f.data['/tenants/other/attention'] = { items: [] };
  f.data['/tenants/other/customer-reports'] = {
    report: reports.service.report('other'),
    reports: [],
  };
  f.data['/tenants/lab/customer-reports'] = {
    report: reports.service.report('lab'),
    reports: [saved],
  };
  const { c } = f;
  const originalFetch = c.fetch;
  c.fetch = (url, options) => {
    if (url !== path)
      return originalFetch(
        url.startsWith('/api/tenants/lab/customer-reports?') ? url.split('?')[0] : url,
        options,
      );
    reads.push(url);
    signals.push(options.signal);
    return Promise.resolve({
      ok: true,
      headers: { get: () => 'application/pdf' },
      blob: () => body.promise,
    });
  };
  let landing;
  const querySelector = c.document.querySelector;
  c.document.querySelector = (selector) =>
    selector === '#customer-report-landing' ? landing?.root : querySelector(selector);
  c.document.createElement = () => ({
    click() {
      downloads.push(this.download);
    },
    remove() {},
  });
  c.document.querySelectorAll = () => [];
  f.element('#customer-report-period').isConnected = true;
  f.element('#customer-report-results').querySelector = () => null;
  f.element('#customer-report-period').elements = Object.fromEntries(
    Object.keys(saved.period).map((key) => [key, { value: '' }]),
  );
  const cache = new Map();
  c.sessionStorage = {
    getItem: (key) => cache.get(key),
    setItem: (key, value) => cache.set(key, value),
    removeItem: (key) => cache.delete(key),
  };
  c.URL = class extends URL {
    static createObjectURL() {
      return 'blob:fixture';
    }
    static revokeObjectURL() {}
  };
  c.Date = class extends Date {
    static now() {
      return reports.now();
    }
  };
  c.location = new URL(
    `https://console.example/?customer=lab&notification=1&report=${saved.id}#customer-reports`,
  );
  c.history.replaceState = (_state, _title, path) => {
    c.location = new URL(path, c.location);
  };
  c.setTimeout = () => {};
  c.AbortController = AbortController;
  c.finishWorkspace = () => {};
  c.bindTimezonePicker = (form) => (zone) => {
    form.elements.timezone.value = zone;
  };
  c.render = () => {
    if (landing) landing.root.isConnected = false;
    landing = c.readConsoleRoute().page === 'customer-reports' ? browserReportLanding() : null;
    c.bindCustomerReports();
  };
  runInNewContext(
    browserSource('notification-navigation.js') +
      browserSource('device-reporting-ui.js') +
      browserSource('customer-reports-ui.js'),
    c,
  );
  c.location = new URL('https://console.example/');
  await f.start();
  await flush();
  return { ...f, saved, path, body, reads, downloads, signals, landing: () => landing };
}

test('console restores a scheduled report after sign-in and downloads once across a workspace rerender', async (t) => {
  const f = await reportLandingFixture(t);
  const { c, saved, path, body, reads, downloads, landing } = f;
  assert.equal(c.location.hash, '#customer-reports');
  assert.equal(landing().root.dataset.reportId, saved.id);
  assert.deepEqual(reads, [path]);
  const original = landing();
  await c.refresh({ workspaceOnly: true });
  await flush();
  assert.notEqual(landing(), original);
  assert.equal(landing().root.dataset.reportId, saved.id);
  assert.match(
    landing().status.textContent || landing().root.innerHTML,
    /Preparing the authenticated PDF/,
  );
  body.resolve(new Blob(['fixture PDF']));
  await flush();
  assert.deepEqual(reads, [path]);
  assert.deepEqual(downloads, [`patch-report-${saved.id}.pdf`]);
  assert.match(landing().status.textContent, /PDF download started/);
  assert.equal(landing().period.hidden, false);
  assert.match(landing().period.textContent, new RegExp(saved.period.startDate));
  assert.doesNotMatch(original.status.textContent, /PDF download started/);
  await c.refresh({ workspaceOnly: true });
  await flush();
  assert.equal(downloads.length, 1);
});

for (const destination of ['page', 'customer']) {
  test(`leaving the linked ${destination} discards an in-flight PDF when returning later`, async (t) => {
    const f = await reportLandingFixture(t);
    const { c, saved, path, body, reads, downloads, signals, landing } = f;
    assert.equal(landing().root.dataset.reportId, saved.id);
    assert.deepEqual(reads, [path]);
    async function navigate(hash, customer) {
      if (destination === 'page') {
        c.location.hash = hash;
        f.events.hashchange();
      } else {
        await f.c.chooseCustomer(customer);
      }
      await flush();
    }
    await navigate('#overview', 'other');
    assert.deepEqual(downloads, []);
    body.resolve(new Blob(['fixture PDF']));
    await flush();
    assert.deepEqual(downloads, []);
    await navigate('#customer-reports', 'lab');
    assert.deepEqual(downloads, []);
    assert.deepEqual(reads, [path]);
    assert.equal(landing().root.dataset.reportId, undefined);
    assert.equal(signals[0]?.aborted, true);
  });
}

test('Entra identity appears before customer or workspace requests finish', async () => {
  const tenantGate = deferred(),
    stateGate = deferred();
  const f = fixture({
    handlers: {
      '/tenants': async () => {
        await tenantGate.promise;
        return { ok: true, json: async () => f.data['/tenants'] };
      },
      '/tenants/lab/state': async () => {
        await stateGate.promise;
        return { ok: true, json: async () => f.data['/tenants/lab/state'] };
      },
    },
  });
  const pending = f.start();
  await flush();
  assert.equal(f.element('.operator').textContent, 'Alex Entra');
  assert.equal(f.element('#shell').hidden, false);
  assert.equal(f.element('#customer-name').textContent, 'Loading workspace…');
  assert.match(f.element('#main').innerHTML, /role="status">Loading workspace/);
  assert.equal(f.element('#main')['aria-busy'], 'true');
  assert.equal(f.element('#customer-picker').disabled, true);
  assert.equal(f.element('#console-search').disabled, true);
  assert.equal(f.element('#shell nav').inert, true);
  tenantGate.resolve();
  await flush();
  assert.equal(f.element('#customer-name').textContent, 'Entra customer');
  assert.equal(f.c.renders, 0);
  const requests = f.requests.length;
  f.intervals[0]();
  assert.equal(f.requests.length, requests, 'polling must not start a competing refresh');
  stateGate.resolve();
  await pending;
  assert.equal(f.c.renders, 1);
  assert.equal(f.element('#main')['aria-busy'], 'false');
  assert.equal(f.element('#customer-picker').disabled, false);
  assert.equal(f.element('#console-search').disabled, false);
  assert.equal(f.element('#shell nav').inert, false);
});

test('local and restricted accounts show their actual identity and available customer', async () => {
  const f = fixture({
    saved: 'inaccessible',
    session: {
      user: 'technician',
      name: 'Local Technician',
      providerId: 'local',
      role: 'operator',
    },
  });
  await f.start();
  assert.equal(f.element('.operator').textContent, 'Local Technician');
  assert.equal(f.element('#customer-name').textContent, 'Entra customer');
  assert.equal(f.element('#add-customer').hidden, true);
  assert.equal(f.c.renders, 1);
});

for (const [hash, expectedTenant, expectedHash] of [
  ['', 'local', '#setup'],
  ['#setup', 'local', '#setup'],
  ['#application/profile/settings', 'lab', '#application/profile/settings'],
  ['#overview?attention=1', 'lab', '#overview?attention=1'],
  ['#application/profile?workspace=local', 'local', '#application/profile'],
  ['#overview?workspace=local', 'local', '#overview'],
])
  test(`active setup respects the workspace and destination when opening ${hash || 'the console'}`, async () => {
    const f = fixture();
    f.data['/tenants'].push({ id: 'local', name: 'Local packaging' });
    f.c.location.hash = hash;
    f.c.history.replaceState = (_state, _title, url) => {
      f.c.location.hash = url.slice(url.indexOf('#'));
    };
    f.c.loadSetupState = async () => ({ status: 'active', tenantId: 'local' });
    let loadedTenant;
    f.c.refresh = async () => {
      loadedTenant = runInNewContext('tenantId', f.c);
    };
    await f.start();
    assert.equal(loadedTenant, expectedTenant);
    assert.equal(f.c.location.hash, expectedHash);
  });

test('Home paints before MSP and readiness, with setup started alongside tenants', async () => {
  const tenants = deferred(),
    readiness = deferred();
  const f = fixture({
    handlers: {
      '/tenants': async () => (
        await tenants.promise,
        { ok: true, json: async () => f.data['/tenants'] }
      ),
      '/setup': async () => ({ ok: true, json: async () => ({ status: 'completed' }) }),
      '/tenants/lab/console-revision': async () => ({
        ok: true,
        json: async () => ({ revision: '1' }),
      }),
      '/tenants/lab/readiness': async () => ({ ok: true, json: () => readiness.promise }),
    },
  });
  f.c.loadSetupState = () => runInNewContext("api('/setup')", f.c);
  f.c.profileLabel = (recipe) => recipe.name;
  runInNewContext(browserSource('readiness-ui.js') + browserSource('delivery-ui.js'), f.c);
  const pending = f.start();
  await flush();
  assert.deepEqual(f.requests, ['/session', '/tenants', '/setup']);
  tenants.resolve();
  await pending;
  assert.equal(f.c.renders, 1);
  assert.deepEqual(f.requests, [
    '/session',
    '/tenants',
    '/setup',
    '/tenants/lab/console-revision',
    '/tenants/lab/state',
    '/tenants/lab/attention',
  ]);
  assert.match(f.c.recipeBuildAction({ id: 'recipe' }), /Loading package readiness/);
  assert.doesNotMatch(f.c.validationPolicySettings(), /scenarios:|policy is off/i);
  const publish = f.c.publishFormMarkup({ recipe: { name: 'Fixture' }, release: { version: '1' } });
  assert.match(publish, /Validation policy is enabled/);
  assert.doesNotMatch(publish, /Validation policy is off/);
  f.paint();
  await flush();
  assert.equal(f.requests.includes('/msp'), false);
  f.paint();
  await flush();
  assert.deepEqual(f.requests.slice(-2), ['/msp', '/tenants/lab/readiness']);
  assert.equal(f.c.renders, 1, 'supplemental data does not repaint Home');
  const dialogs = [];
  f.c.modal = (markup) => dialogs.push(markup);
  const policy = f.c.validationPolicyForm();
  await flush();
  assert.deepEqual(dialogs, []);
  readiness.resolve({
    recipes: [
      {
        recipeId: 'recipe',
        sourceDiscovered: true,
        recipeComplete: false,
        issues: ['Installer command required'],
      },
    ],
    policy: { enabled: true, requiredScenarios: ['clean-install'] },
    scenarios: ['clean-install'],
  });
  await policy;
  assert.match(dialogs[0], /name="enabled" type="checkbox" checked/);
  assert.equal(f.requests.filter((path) => path === '/tenants/lab/readiness').length, 1);
  assert.match(f.c.recipeBuildAction({ id: 'recipe' }), /Configure recipe first/);
  assert.match(f.c.validationPolicySettings(), /Required endpoint scenarios: clean-install/);
});

test('late fleet and readiness responses from a prior customer cannot overwrite the current workspace', async () => {
  const oldFleet = deferred(),
    oldReadiness = deferred();
  const ok = (value) => ({ ok: true, json: async () => value });
  const f = fixture({
    handlers: {
      '/msp': () => oldFleet.promise,
      '/tenants/lab/readiness': () => oldReadiness.promise,
    },
  });
  runInNewContext(browserSource('readiness-ui.js') + browserSource('msp-ui.js'), f.c);
  await f.start();
  f.paint();
  f.paint();
  await flush();
  const oldDialogData = f.c.waitForConsoleDetail('readiness');
  f.data['/tenants/other/state'] = { tenant: { id: 'other', name: 'Other customer' } };
  f.data['/tenants/other/attention'] = { items: [] };
  f.handlers['/msp'] = () => ok({ marker: 'new fleet' });
  f.handlers['/tenants/other/readiness'] = () => ok({ marker: 'new readiness', recipes: [] });
  await f.c.chooseCustomer('other');
  f.paint();
  f.paint();
  await flush();
  oldFleet.resolve(ok({ marker: 'old fleet' }));
  oldReadiness.resolve(ok({ marker: 'old readiness' }));
  assert.equal(await oldDialogData, false);
  await flush();
  assert.equal(runInNewContext('state.tenant.id', f.c), 'other');
  assert.equal(runInNewContext('fleet.marker', f.c), 'new fleet');
  assert.equal(runInNewContext('readinessSummary.marker', f.c), 'new readiness');
});

test('actions wait for a readiness reload in flight and refuse data a failed reload left behind', async () => {
  const ok = (value) => ({ ok: true, json: async () => value });
  const summary = (recipeComplete) => ({
    recipes: [{ recipeId: 'recipe', sourceDiscovered: true, recipeComplete, issues: [] }],
    policy: { enabled: false, requiredScenarios: [] },
    scenarios: [],
  });
  const f = fixture({ handlers: { '/tenants/lab/readiness': () => ok(summary(false)) } });
  runInNewContext(browserSource('readiness-ui.js') + browserSource('msp-ui.js'), f.c);
  await f.start();
  f.paint();
  f.paint();
  await flush();
  assert.equal(await f.c.waitForConsoleDetail('readiness'), true);
  assert.equal(f.c.recipeReadinessCheck('recipe').recipeComplete, false);
  // A refresh after the recipe is fixed: the old summary is still loaded while the new one is read.
  const reload = deferred();
  f.handlers['/tenants/lab/readiness'] = () => reload.promise;
  await f.c.refresh();
  let settled = false;
  const waiting = f.c.waitForConsoleDetail('readiness').then((ready) => (settled = true) && ready);
  f.paint();
  f.paint();
  await flush();
  assert.equal(settled, false, 'an action does not act on the summary being replaced');
  reload.resolve(ok(summary(true)));
  assert.equal(await waiting, true);
  assert.equal(f.c.recipeReadinessCheck('recipe').recipeComplete, true);
  // A failed reload leaves older data loaded, which an action must not rely on.
  let reads = 0;
  f.handlers['/tenants/lab/readiness'] = () => {
    reads++;
    throw Error('Readiness unavailable');
  };
  await f.c.refresh();
  f.paint();
  f.paint();
  await flush();
  assert.equal(reads, 1);
  // The action reads again itself instead of repeating the cached error.
  const failed = assert.rejects(f.c.waitForConsoleDetail('readiness'), /Readiness unavailable/);
  f.paint();
  f.paint();
  await failed;
  assert.equal(reads, 2);
  // Once the server answers again, the next action recovers without a page reload.
  f.handlers['/tenants/lab/readiness'] = () => ok(summary(false));
  const recovered = f.c.waitForConsoleDetail('readiness');
  f.paint();
  f.paint();
  assert.equal(await recovered, true);
  assert.equal(f.c.recipeReadinessCheck('recipe').recipeComplete, false);
});

test('policy workspace refresh avoids unrelated datasets and discards stale customer responses', async () => {
  const f = fixture();
  await f.start();
  f.requests.length = 0;
  f.handlers['/msp'] = () => {
    throw Error('Unrelated dataset must not be fetched');
  };
  await f.c.refresh({ workspaceOnly: true });
  assert.deepEqual(f.requests.sort(), ['/tenants/lab/attention', '/tenants/lab/state']);
  const gate = deferred(),
    renders = f.c.renders;
  f.handlers['/tenants/lab/state'] = async () => {
    await gate.promise;
    return { ok: true, json: async () => f.data['/tenants/lab/state'] };
  };
  const pending = f.c.refresh({ workspaceOnly: true });
  await flush();
  runInNewContext("tenantId='another-customer'", f.c);
  gate.resolve();
  await pending;
  assert.equal(f.c.renders, renders);
});

test('workspace failures retain the authenticated identity and allow a successful retry', async () => {
  const f = fixture({
    handlers: {
      '/tenants/lab/state': async () => ({
        ok: false,
        status: 503,
        json: async () => ({ error: 'Service <unavailable>' }),
      }),
    },
  });
  await f.start();
  assert.equal(f.element('#shell').hidden, false);
  assert.equal(f.element('#login').hidden, true);
  assert.equal(f.c.loginRenders, 0);
  assert.equal(f.element('.operator').textContent, 'Alex Entra');
  assert.match(f.element('#main').innerHTML, /Unable to load workspace/);
  assert.match(f.element('#main').innerHTML, /Service &lt;unavailable&gt;/);
  assert.equal(f.element('#main')['aria-busy'], 'false');
  assert.equal(f.element('#shell nav').inert, true);
  delete f.handlers['/tenants/lab/state'];
  await f.element('#startup-retry').onclick();
  assert.equal(f.c.renders, 1);
  assert.equal(f.element('#shell nav').inert, false);
  assert.equal(f.c.loginRenders, 0);
});

test('session expiry during initial loading returns to login without rendering stale workspace data', async () => {
  const gate = deferred();
  const f = fixture({
    handlers: {
      '/tenants/lab/state': async () => {
        await gate.promise;
        return {
          ok: false,
          status: 401,
          json: async () => ({ error: 'Session ended', code: 'SESSION_INVALID' }),
        };
      },
    },
  });
  const pending = f.start();
  await flush();
  gate.resolve();
  await pending;
  assert.equal(f.element('#shell').hidden, true);
  assert.equal(f.element('#login').hidden, false);
  assert.equal(f.c.redirect, '/');
  assert.equal(f.c.loginRenders, 0);
  assert.equal(f.c.renders, 0);
});

test('session expiry closes an open dialog before showing login', async () => {
  const f = fixture();
  await f.start();
  const renders = f.c.renders;
  f.element('#modal').open = true;
  // Other windows, such as the one for signing secrets, have their own dialog element.
  const own = { open: true, close: () => (own.open = false) };
  f.c.document.querySelectorAll = (selector) =>
    selector === 'dialog[open]' && own.open ? [own] : [];
  f.handlers['/tenants/lab/state'] = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ error: 'Session ended', code: 'SESSION_INVALID' }),
  });
  await assert.rejects(f.c.refresh(), /Session ended/);
  assert.equal(own.open, false, 'no other dialog stays over the login screen');
  assert.equal(
    f.element('#modal').open,
    false,
    'a modal dialog must not keep the login screen inert',
  );
  assert.equal(f.c.redirect, '/');
  assert.equal(f.element('#shell').hidden, true);
  assert.equal(f.element('#login').hidden, false);
  assert.equal(f.c.loginRenders, 0);
  assert.equal(f.c.renders, renders, 'expired workspace data must not render');
  delete f.handlers['/tenants/lab/state'];
  await f.start();
  assert.equal(f.element('#shell').hidden, false);
  assert.equal(f.element('#shell nav').inert, false);
  assert.equal(f.element('#modal').open, false);
});

test('an operation returning 401 without session expiry keeps the dialog and workspace open', async () => {
  const f = fixture();
  await f.start();
  f.element('#modal').open = true;
  f.handlers['/tenants/lab/state'] = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ error: 'Directory access denied' }),
  });
  await assert.rejects(f.c.refresh(), /Directory access denied/);
  assert.equal(f.element('#modal').open, true);
  assert.equal(f.element('#shell').hidden, false);
  assert.equal(f.c.loginRenders, 0);
});

test('signing out during loading discards a late successful refresh', async () => {
  const gate = deferred();
  const f = fixture({
    handlers: {
      '/tenants/lab/state': async () => {
        await gate.promise;
        return { ok: true, json: async () => f.data['/tenants/lab/state'] };
      },
    },
  });
  const pending = f.start();
  await flush();
  f.c.showLogin();
  gate.resolve();
  await pending;
  assert.equal(f.element('#shell').hidden, true);
  assert.equal(f.c.renders, 0);
  assert.equal(f.element('#shell nav').inert, true);
});

test('portal sessions redirect without showing the console workspace', async () => {
  const f = fixture({ session: { portalOnly: true } });
  await f.start();
  assert.equal(f.c.redirect, '/customer-portal.html');
  assert.equal(f.element('#shell').hidden, true);
  assert.deepEqual(f.requests, ['/session']);
});

test('the static shell contains no fabricated local workspace or administrator identity', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /<span id="customer-name">Loading workspace…<\/span\s*>/);
  assert.match(html, /<strong id="workspace-page-name" aria-current="page"><\/strong>/);
  assert.match(html, /<span class="operator"><\/span>/);
});

test('ending an authenticated session replaces the page exactly once to discard module caches', async () => {
  const f = fixture();
  await f.start();
  let replacements = 0;
  f.c.location.replace = (url) => {
    assert.equal(url, '/');
    replacements++;
  };
  f.c.showLogin();
  f.c.showLogin();
  assert.equal(replacements, 1);
  assert.equal(f.c.loginRenders, 0);
});
test('initial unauthenticated load does not reload or discard an auth_error query', async () => {
  const f = fixture({
    handlers: {
      '/session': async () => ({
        ok: false,
        status: 401,
        json: async () => ({ code: 'SESSION_INVALID' }),
      }),
    },
  });
  f.c.location.search = '?auth_error=denied';
  await f.start();
  assert.equal(f.c.redirect, undefined);
  assert.equal(f.c.loginRenders, 1);
  assert.equal(f.c.location.search, '?auth_error=denied');
});

/** Reads that answer on request, with a clock that runs only the timers that are due. */
function slowReads() {
  const f = fixture(),
    timers = new Map();
  let id = 0,
    now = 0;
  f.c.setTimeout = (run, after = 0) => (timers.set(++id, { run, at: now + after }), id);
  f.c.clearTimeout = (timer) => timers.delete(timer);
  const answers = new Map();
  for (const path of ['/slow', '/second'])
    f.handlers[path] = async () => ({
      ok: true,
      json: () => new Promise((resolve) => answers.set(path, resolve)),
    });
  const notice = f.element('#slow-notice');
  notice.hidden = true;
  const settle = () => new Promise(setImmediate);
  return {
    f,
    notice,
    async read(path = '/slow') {
      const reading = runInNewContext(`api('${path}')`, f.c);
      await settle();
      return { reading };
    },
    async answer(path = '/slow') {
      answers.get(path)({ done: true });
      await settle();
    },
    act: () => runInNewContext('noteAction()', f.c),
    pass(ms) {
      for (const end = now + ms; ;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end);
        if (!due.length) return void (now = end);
        const [key, timer] = due.sort((a, b) => a[1].at - b[1].at)[0];
        timers.delete(key);
        now = timer.at;
        timer.run();
      }
    },
  };
}

test('a read that somebody waits for says that it is slow until its whole answer has arrived', async () => {
  const { f, notice, read, answer, pass } = slowReads();
  const { reading } = await read();
  pass(7999);
  assert.equal(notice.hidden, true);
  pass(1);
  assert.equal(notice.hidden, false, 'the headers alone are not the answer');
  assert.match(notice.textContent, /^The server is taking long to answer\./);
  await answer();
  assert.equal((await reading).done, true);
  assert.equal(notice.hidden, true);
  f.handlers['/slow'] = async () => {
    throw new Error('offline');
  };
  await assert.rejects(runInNewContext("api('/slow')", f.c), /offline/);
  pass(20000);
  assert.equal(notice.hidden, true, 'a failed read leaves nothing waiting');
});

test('reads that the console starts by itself stay silent until somebody waits for them', async () => {
  const { f, notice, read, answer, act, pass } = slowReads();
  await read();
  await answer();
  pass(1000);
  // A poll with two requests on an idle page, twice.
  for (let i = 0; i < 2; i++) {
    await read('/second');
    await answer('/second');
    await read();
    pass(60000);
    assert.equal(notice.hidden, true);
    await answer();
    pass(5000);
  }
  // Somebody presses a button that needs the answer of a running poll.
  await read();
  pass(30000);
  act();
  pass(7999);
  assert.equal(notice.hidden, true);
  pass(1);
  assert.equal(notice.hidden, false);
  // The next request of the same action still belongs to it.
  await answer();
  assert.equal(notice.hidden, true);
  pass(500);
  await read('/second');
  pass(8000);
  assert.equal(notice.hidden, false);
  await answer('/second');
  // A long upload keeps somebody waiting for the read after it, although it is no read itself.
  pass(1000);
  act();
  const uploaded = runInNewContext('trackRequest(false)', f.c);
  pass(30000);
  assert.equal(notice.hidden, true);
  uploaded();
  await read();
  pass(8000);
  assert.equal(notice.hidden, false);
  await answer();
  // An action without any request is over at once.
  pass(1000);
  act();
  pass(1000);
  await read();
  pass(60000);
  assert.equal(notice.hidden, true);
});

test('an upload outside api() counts as a request that somebody waits for', () => {
  const source = readFileSync(new URL('../public/custom-sources-ui.js', import.meta.url), 'utf8');
  assert.match(
    source,
    /answered = trackRequest\(false\);[^;]*;\s*try \{\s*response = await fetch\(/,
  );
  assert.match(source, /finally \{\s*answered\(\);/);
});

test('reading a chosen file or loading a module counts as waiting until it ends or fails', async () => {
  const f = fixture();
  await f.start();
  const open = () => runInNewContext('openRequests', f.c),
    whileWaiting = runInNewContext('whileWaiting', f.c),
    before = open(),
    reading = Promise.withResolvers(),
    read = whileWaiting(reading.promise);
  assert.equal(open(), before + 1);
  reading.resolve('content');
  assert.equal(await read, 'content');
  assert.equal(open(), before);
  await assert.rejects(whileWaiting(Promise.reject(Error('unreadable'))), /unreadable/);
  assert.equal(open(), before);
  // Otherwise a slow file or module ends the wait, and a slow answer after it stays silent.
  let checked = 0;
  for (const name of readdirSync(new URL('../public/', import.meta.url)).filter(
    (file) => file.endsWith('-ui.js') || file === 'app.js',
  )) {
    const source = readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
    for (const { index } of source.matchAll(
      /(?<![.\w])(?:\w+\.(?:arrayBuffer|text)\(\)|import\('[^']+'\)(?!\.|\)?\.then))/g,
    )) {
      checked++;
      assert.match(source.slice(0, index), /whileWaiting\(\s*$/, name + ':' + index);
    }
  }
  assert.equal(checked, 12);
});

test('a search result for a customer outside the session cannot load an application in another customer', async () => {
  const f = fixture();
  f.c.location.hash = '#application/profile?workspace=foreign';
  f.c.history.replaceState = (_state, _title, url) => {
    f.c.location.hash = url;
  };
  const notices = [];
  f.c.toast = (message) => notices.push(message);
  await f.start();
  assert.equal(f.c.location.hash, '#overview');
  assert.equal(f.element('#customer-name').textContent, 'Entra customer');
  assert.equal(
    f.requests.some((path) => path.includes('foreign')),
    false,
  );
  assert.match(notices[0], /no longer have access/);
});

function workspaceFixture(tab, shared, hash = '#overview') {
  const f = fixture();
  f.data['/tenants'].push({ id: 'other', name: 'Another customer' });
  f.data['/tenants/other/state'] = { tenant: f.data['/tenants'][1] };
  f.data['/tenants/other/attention'] = { items: [] };
  f.c.sessionStorage = tab;
  f.c.localStorage = shared;
  // Like a browser, it adds the # to an address without one.
  f.c.location = {
    ...f.c.location,
    get hash() {
      return hash;
    },
    set hash(value) {
      hash = '#' + value.replace(/^#/, '');
    },
  };
  f.c.URL = URL;
  f.c.history.replaceState = (_state, _title, href) => {
    f.c.location.hash = href.slice(href.indexOf('#'));
  };
  f.notices = [];
  f.c.toast = (...args) => f.notices.push(args);
  return f;
}
function workspaceStorage(id) {
  const values = new Map([['factory-tenant', id]]);
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}
test('a scoped address wins over the inherited tab, survives reload and tracks the picker in both stores', async () => {
  const tab = workspaceStorage('lab'),
    shared = workspaceStorage('lab');
  const opened = workspaceFixture(tab, shared, '#catalog?workspace=other');
  await opened.start();
  assert.equal(opened.element('#customer-name').textContent, 'Another customer');
  assert.equal(opened.c.location.hash, '#catalog');
  for (const storage of [tab, shared]) assert.equal(storage.getItem('factory-tenant'), 'other');
  shared.setItem('factory-tenant', 'lab');
  const reloaded = workspaceFixture(tab, shared, opened.c.location.hash);
  await reloaded.start();
  assert.equal(reloaded.element('#customer-name').textContent, 'Another customer');
  await reloaded.c.chooseCustomer('lab');
  for (const storage of [tab, shared]) assert.equal(storage.getItem('factory-tenant'), 'lab');
});
test('a tab drops inaccessible workspaces and remembers its first authorized selection', async () => {
  const tab = workspaceStorage('revoked'),
    shared = workspaceStorage('other');
  const f = workspaceFixture(tab, shared);
  await f.start();
  assert.equal(f.element('#customer-name').textContent, 'Another customer');
  assert.equal(f.element('#customer-name').title, 'Another customer');
  assert.equal(tab.getItem('factory-tenant'), 'other');
  assert.ok(!f.requests.some((path) => path.includes('revoked')));
});
test('a pasted workspace hash switches through the picker path and preserves the destination and query', async () => {
  const tab = workspaceStorage('lab'),
    shared = workspaceStorage('lab');
  const f = workspaceFixture(tab, shared);
  await f.start();
  f.c.location.hash = '#application/tool?workspace=other&focus=history';
  const changing = f.events.hashchange({ oldURL: 'https://example.test/#overview' });
  assert.equal(f.element('#shell').inert, true);
  await changing;
  assert.equal(f.element('#shell').inert, false);
  assert.equal(f.element('#customer-name').title, 'Another customer');
  assert.equal(runInNewContext('pickerCustomer.id', f.c), 'other');
  assert.equal(f.c.location.hash, '#application/tool?focus=history');
  assert.equal(runInNewContext('page', f.c), 'application/tool');
  for (const storage of [tab, shared]) assert.equal(storage.getItem('factory-tenant'), 'other');
  f.c.location.hash = '#application/secret?workspace=revoked';
  await f.events.hashchange();
  assert.equal(f.c.location.hash, '#overview');
  assert.equal(runInNewContext('page', f.c), 'overview');
  assert.equal(f.notices.length, 1);
  assert.ok(!f.requests.some((path) => path.includes('revoked')));
});
test('a failed pasted workspace restores the previous route and keeps the existing selection', async () => {
  const tab = workspaceStorage('lab'),
    shared = workspaceStorage('lab');
  const f = workspaceFixture(tab, shared, '#catalog');
  await f.start();
  f.handlers['/tenants/other/state'] = async () => {
    throw Error('Customer unavailable');
  };
  f.c.location.hash = '#application/elsewhere?workspace=other';
  await f.events.hashchange({ oldURL: 'https://example.test/#catalog' });
  assert.equal(f.c.location.hash, '#catalog');
  assert.equal(runInNewContext('pickerCustomer.id', f.c), 'lab');
  assert.equal(f.element('#shell').inert, false);
  assert.deepEqual(f.notices, [['Customer unavailable', true]]);
  for (const storage of [tab, shared]) assert.equal(storage.getItem('factory-tenant'), 'lab');
});
async function editedCustomer() {
  const tab = workspaceStorage('lab'),
    shared = workspaceStorage('lab'),
    f = workspaceFixture(tab, shared, '#customers');
  await f.start();
  runInNewContext(browserSource('customer-ui.js'), f.c);
  Object.assign(f.c, { modal() {}, appendActionMenu() {} });
  f.data['/tenants/other'] = { id: 'other', name: 'Another customer' };
  f.element('#customer-connection-result').isConnected = true;
  const fields = Object.fromEntries(
    ['name', 'directoryId', 'clientId', 'authType', 'clientSecret'].map((name) => [
      name,
      { value: name === 'authType' ? 'secret' : '' },
    ]),
  );
  for (const name of ['certificateThumbprint', 'clientSecretExpiresAt'])
    fields[name] = { value: '' };
  Object.assign(f.element('#customer-connection-form'), {
    elements: { ...fields, namedItem: (name) => fields[name] },
    isConnected: true,
    reportValidity: () => true,
    querySelectorAll: () => [],
  });
  f.c.customerConnectionForm('other', { id: 'other', directoryId: '' });
  return { f, tab, shared };
}
const checkedCustomers = (f) => {
  f.c.navigationIcon = () => '';
  f.element('#customer-query').value = '';
  f.c.drawCustomerList();
  return [
    ...f
      .element('#customer-options')
      .innerHTML.matchAll(/aria-selected="true"[^>]*data-customer="(\w+)"/g),
  ].map((match) => match[1]);
};
// What the picker shows: the customer on its button and the one marked in its list.
const shownCustomers = (f) => [f.element('#customer-name').textContent, ...checkedCustomers(f)];
test('the picker names the customer on the page until the page changes', async () => {
  const f = workspaceFixture(workspaceStorage('lab'), workspaceStorage('lab'));
  const reading = deferred();
  await f.start();
  assert.deepEqual(shownCustomers(f), ['Entra customer', 'lab']);
  f.handlers['/tenants/other/state'] = () => reading.promise;
  const switching = f.c.chooseCustomer('other');
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(runInNewContext('tenantId', f.c), 'other');
  assert.equal(f.element('#customer-name').textContent, 'Entra customer');
  assert.equal(f.element('#shell').inert, true, 'nothing can be chosen meanwhile');
  reading.resolve({ ok: true, json: async () => f.data['/tenants/other/state'] });
  await switching;
  assert.deepEqual(shownCustomers(f), ['Another customer', 'other']);
  f.handlers['/tenants/lab/state'] = async () => {
    throw Error('No answer.');
  };
  await f.c.chooseCustomer('lab');
  assert.deepEqual(shownCustomers(f), ['Another customer', 'other'], 'after a failed switch');
});
for (const failure of ['setup', 'session'])
  test(`a saved customer whose ${failure} request fails leaves the picker with the page on screen`, async () => {
    const { f } = await editedCustomer();
    if (failure === 'setup') f.c.setupData = { status: 'active', tenantId: 'lab', revision: 1 };
    f.handlers['/' + failure] = async () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: 'Try later.' }),
    });
    const drawn = f.c.renders;
    await f.element('#customer-save-only').onclick();
    assert.match(f.element('#customer-connection-result').innerHTML, /Try later\./);
    assert.equal(f.c.renders, drawn, 'the earlier page stays');
    assert.equal(runInNewContext('tenantId', f.c), 'other');
    assert.deepEqual(shownCustomers(f), ['Entra customer', 'lab']);
    if (failure === 'session') return;
    // The saved customer is active already, and choosing it opens it.
    await f.c.chooseCustomer('other');
    assert.equal(runInNewContext('state.tenant.id', f.c), 'other');
    assert.deepEqual(shownCustomers(f), ['Another customer', 'other']);
  });
test('a page read after Setup refused a saved customer brings its name and its mark', async () => {
  const { f } = await editedCustomer();
  f.c.setupData = { status: 'active', tenantId: 'lab', revision: 1 };
  f.handlers['/setup'] = async () => ({
    ok: false,
    status: 409,
    json: async () => ({ error: 'Setup changed.' }),
  });
  await f.element('#customer-save-only').onclick();
  await f.c.refresh();
  assert.deepEqual(shownCustomers(f), ['Another customer', 'other']);
  await f.c.chooseCustomer('lab');
  assert.equal(runInNewContext('state.tenant.id', f.c), 'lab');
  assert.deepEqual(shownCustomers(f), ['Entra customer', 'lab']);
});
test('the overview of all customers waits while the picker is open', async () => {
  const f = workspaceFixture(workspaceStorage('lab'), workspaceStorage('lab'));
  f.c.isMsp = () => true;
  f.data['/tenants'].push({ id: 'third', name: 'Third customer' });
  const menu = f.element('#customer-menu'),
    listeners = {};
  let open = false;
  menu.matches = () => open;
  menu.addEventListener = (name, handler) => (listeners[name] = handler);
  f.element('#main').querySelector = () => null;
  await f.start();
  f.c.bindCustomerPicker();
  runInNewContext("homeScope = 'all'", f.c);
  for (const finish of ['close', 'poll']) {
    const answer = deferred();
    f.handlers['/attention'] = () => answer.promise;
    const reading = f.c.loadAllAttention();
    open = true;
    const drawn = f.c.renders;
    answer.resolve({ ok: true, json: async () => ({ items: [] }) });
    await reading;
    assert.equal(f.c.renders, drawn, 'the view behind the open list stays');
    f.c.pollConsole();
    assert.equal(f.c.renders, drawn);
    open = false;
    if (finish === 'close') listeners.toggle({ newState: 'closed' });
    else f.c.pollConsole();
    assert.equal(f.c.renders, drawn + 1, finish);
    listeners.toggle({ newState: 'closed' });
    assert.equal(f.c.renders, drawn + 1, 'drawn once');
  }
});
test('a customer found by tag shows its own overview, also when it was active already', async () => {
  const f = workspaceFixture(workspaceStorage('lab'), workspaceStorage('lab'));
  f.c.isMsp = () => true;
  f.data['/tenants'].push({ id: 'third', name: 'Third customer' });
  await f.start();
  const body = (file, name) =>
    new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm').exec(browserSource(file))[0];
  runInNewContext(
    body('msp-ui.js', 'switchCustomer') + '\n' + body('msp-fleet-ui.js', 'bindFleetCustomerLinks'),
    f.c,
  );
  f.c.closeModal = () => {};
  f.c.perform = (run) => (f.running = run());
  const link = { dataset: { fleetCustomer: '0' } },
    choose = (id) => {
      runInNewContext("homeScope = 'all'", f.c);
      f.c.drawCustomerPicker();
      assert.equal(f.element('#customer-name').textContent, 'All customers');
      f.c.bindFleetCustomerLinks({ querySelectorAll: () => [link] }, [{ id }], 'overview');
      link.onclick();
      return f.running;
    };
  for (const [id, name] of [
    ['other', 'Another customer'],
    ['other', 'Another customer'],
  ]) {
    await choose(id);
    assert.equal(runInNewContext('homeScope', f.c), 'customer');
    assert.equal(f.element('#customer-name').textContent, name);
  }
});
test('a failed sign-out leaves the tab intact and reports the failure, successful sign-out clears it', async () => {
  const tab = workspaceStorage('lab'),
    shared = workspaceStorage('lab');
  const f = workspaceFixture(tab, shared);
  await f.start();
  f.handlers['/logout'] = async () => {
    throw Error('internal ID');
  };
  await f.element('#logout').onclick();
  assert.match(f.notices[0][0], /could not sign out/i);
  assert.equal(f.notices[0][1], true);
  assert.equal(tab.getItem('factory-tenant'), 'lab');
  assert.equal(f.element('#shell').hidden, false);
  f.handlers['/logout'] = async () => ({ ok: true, json: async () => ({}) });
  await f.element('#logout').onclick();
  assert.equal(tab.getItem('factory-tenant'), null);
  assert.equal(f.element('#shell').hidden, true);
});

for (const ending of ['sign-out', 'expiry'])
  test(`signing in again after ${ending} opens the last customer`, async () => {
    const tab = workspaceStorage('other'),
      shared = workspaceStorage('other');
    const f = workspaceFixture(tab, shared);
    await f.start();
    if (ending === 'sign-out') {
      f.handlers['/logout'] = async () => ({ ok: true, json: async () => ({}) });
      await f.element('#logout').onclick();
    } else f.c.showLogin();
    assert.equal(tab.getItem('factory-tenant'), null);
    const again = workspaceFixture(tab, shared);
    await again.start();
    assert.equal(again.element('#customer-name').textContent, 'Another customer');
  });

test('retrying a failed initial read keeps the customer of a notification link', async () => {
  const tab = workspaceStorage('lab'),
    shared = workspaceStorage('lab');
  const f = workspaceFixture(tab, shared);
  let link = { denied: false, customer: 'other', route: 'update-health', expires: Infinity };
  f.c.takeNotificationNavigation = () => {
    const once = link;
    link = null;
    return once;
  };
  f.handlers['/tenants/other/state'] = async () => {
    throw Error('Customer unavailable');
  };
  await f.start();
  assert.equal(shared.getItem('factory-tenant'), 'lab');
  delete f.handlers['/tenants/other/state'];
  await f.element('#startup-retry').onclick();
  assert.equal(f.element('#customer-name').textContent, 'Another customer');
  assert.equal(f.c.location.hash, '#update-health');
});

test('a pasted workspace link waits until an open confirmation is answered', async () => {
  const tab = workspaceStorage('lab'),
    shared = workspaceStorage('lab');
  const f = workspaceFixture(tab, shared, '#catalog');
  await f.start();
  const confirmation = f.element('dialog[open]:not(#modal)');
  confirmation.open = true;
  f.c.location.hash = '#overview?workspace=other';
  await f.events.hashchange({ oldURL: 'https://example.test/#catalog' });
  assert.equal(f.c.location.hash, '#catalog');
  assert.equal(confirmation.open, true);
  assert.equal(tab.getItem('factory-tenant'), 'lab');
  assert.ok(!f.requests.some((path) => path.includes('other')));
});

test('retrying a failed initial read keeps the customer named in the link', async () => {
  const tab = workspaceStorage('lab'),
    shared = workspaceStorage('lab');
  const f = workspaceFixture(tab, shared, '#application/tool?workspace=other');
  f.handlers['/tenants/other/state'] = async () => {
    throw Error('Customer unavailable');
  };
  await f.start();
  delete f.handlers['/tenants/other/state'];
  await f.element('#startup-retry').onclick();
  assert.equal(f.element('#customer-name').textContent, 'Another customer');
  assert.equal(f.c.location.hash, '#application/tool');
  assert.equal(tab.getItem('factory-tenant'), 'other');
});

test('reloading the Setup guide does not override the customer already active in this tab', async () => {
  const tab = workspaceStorage('other'),
    shared = workspaceStorage('lab');
  const f = workspaceFixture(tab, shared, '#setup');
  f.c.loadSetupState = async () => ({ status: 'active', tenantId: 'lab' });
  await f.start();
  assert.equal(f.element('#customer-name').textContent, 'Another customer');
  assert.equal(f.c.location.hash, '#setup');
});

test('pasting a new customer link respects unsaved edits before switching the workspace', async () => {
  const f = workspaceFixture(workspaceStorage('lab'), workspaceStorage('lab'));
  await f.start();
  f.element('#modal').open = true;
  runInNewContext('modalDirty = true', f.c);
  const event = { oldURL: 'https://example.test/#overview' };
  f.c.confirm = () => false;
  f.c.location.hash = '#catalog?workspace=other';
  await f.events.hashchange(event);
  assert.equal(f.c.location.hash, '#overview');
  assert.equal(f.element('#customer-name').textContent, 'Entra customer');
  assert.equal(f.element('#modal').open, true);
  f.c.confirm = () => true;
  f.c.location.hash = '#catalog?workspace=other';
  await f.events.hashchange(event);
  assert.equal(f.c.location.hash, '#catalog');
  assert.equal(f.element('#customer-name').textContent, 'Another customer');
  assert.equal(f.element('#modal').open, false);
});

test('moving a shared package remembers the destination in this tab and in the picker preference', async () => {
  const tab = workspaceStorage('lab'),
    shared = workspaceStorage('lab');
  const f = workspaceFixture(tab, shared);
  await f.start();
  runInNewContext(browserSource('management-ui.js'), f.c);
  f.c.modal = () => {
    f.element('#modal').open = true;
  };
  f.element('#package-transfer').isConnected = true;
  f.element('#transfer-customer').value = 'other';
  f.element('#transfer-name').value = 'Profile';
  f.handlers['/library/tool/transfer-preview'] = () => ({
    ok: true,
    json: async () => ({ targetTenantId: 'other', name: 'Profile', builds: [], reasons: [] }),
  });
  f.handlers['/library/tool/transfer'] = () => ({
    ok: true,
    json: async () => ({ targetTenantId: 'other', builds: 0 }),
  });
  await f.c.packageTransferForm('tool', true);
  await f.element('#transfer-confirm').onclick();
  for (const storage of [tab, shared]) assert.equal(storage.getItem('factory-tenant'), 'other');
  assert.equal(runInNewContext('pickerCustomer.id', f.c), 'other');
  // If the destination cannot be read, the earlier page keeps its name and can be chosen again.
  await f.c.chooseCustomer('lab');
  f.handlers['/tenants/other/state'] = async () => {
    throw Error('No answer.');
  };
  await f.c.packageTransferForm('tool', true);
  await f.element('#transfer-confirm').onclick();
  assert.deepEqual(shownCustomers(f), ['Entra customer', 'other']);
  await f.c.chooseCustomer('lab');
  assert.equal(runInNewContext('tenantId', f.c), 'lab');
  assert.deepEqual(shownCustomers(f), ['Entra customer', 'lab']);
});

test('New source opens from the search before its page has read anything', () => {
  let shown = '';
  const c = {
    tenantId: 'lab',
    state: { tenant: { directoryId: 'directory' }, recipe: [] },
    esc: String,
    modal: (content) => {
      shown = content;
      throw Error('drawn');
    },
  };
  runInNewContext(browserSource('custom-sources-ui.js'), c);
  assert.throws(() => runInNewContext('customSourceForm()', c), /drawn/);
  assert.match(shown, /Create custom source/);
});
