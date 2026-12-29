import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInContext, createContext } from 'node:vm';
import { browserSource, browserStatement } from './browser-source.js';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'),
  management = readFileSync(new URL('../public/management-ui.js', import.meta.url), 'utf8');
const T0 = Date.parse('2026-10-08T12:00:00Z');

// Real startup/refresh/polling code from app.js and the activity poll from management-ui.js,
// with a fake network, a fake clock and no real timers.
function fixture() {
  const nodes = new Map(),
    requests = [],
    intervals = [],
    listeners = {},
    clock = { now: T0 },
    timers = [],
    server = {
      revision: 'boot.1',
      failRevision: false,
      failReadiness: false,
      hang: false,
      onState: null,
      stateHold: null,
      hangState: false,
      staticRead: null,
    };
  const element = (selector) => {
    if (!nodes.has(selector))
      nodes.set(selector, {
        // The toast starts hidden in the page, so placing it is a no-op until a toast is shown.
        hidden: selector === '#toast',
        textContent: '',
        innerHTML: '',
        open: false,
        contains: (node) => node === nodes.get(selector) || node?.parent === nodes.get(selector),
        querySelector: () => null,
        closest: () => null,
        matches: () => false,
        focus() {},
        setAttribute() {},
        addEventListener(name, handler) {
          this[name] = handler;
        },
        close() {},
      });
    return nodes.get(selector);
  };
  class FakeDate extends Date {
    static now() {
      return clock.now;
    }
  }
  const data = {
    '/tenants/lab/state': { tenant: { id: 'lab', name: 'Lab' } },
    '/msp': {},
    '/tenants/lab/readiness': {},
    '/curated': [],
    '/library': [],
    '/app-sets': [],
    '/users': [],
    '/auth/settings': { policy: {}, providers: [] },
    '/tenants/lab/attention': { items: [] },
  };
  const doc = {
    hidden: false,
    activeElement: null,
    querySelector: (selector) => (selector.startsWith('.app-options') ? null : element(selector)),
    addEventListener: (name, callback) => (listeners[name] = callback),
  };
  const c = createContext({
    customersUndrawn: false,
    URLSearchParams,
    console,
    Date: FakeDate,
    currentUser: { role: 'viewer' },
    homeScope: 'customer',
    document: doc,
    MutationObserver: class {
      constructor(callback) {
        listeners.modalBodyMutation = callback;
      }
      observe() {}
    },
    window: { addEventListener() {} },
    location: { hash: '#overview', search: '', pathname: '/', replace() {} },
    history: { replaceState() {} },
    localStorage: { getItem: () => 'lab', setItem() {} },
    setInterval: (fn, ms) => intervals.push({ fn, ms }),
    setTimeout: (fn, ms) => {
      const timer = { fn, at: clock.now + ms };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      const i = timers.indexOf(timer);
      if (i >= 0) timers.splice(i, 1);
    },
    AbortController,
    isMsp: () => false,
    validationPolicyStatus: () => '',
    perform: async (action) => action(),
    loadCatalogue() {},
    render() {},
    renders: 0,
    refreshActivityCalls: 0,
    fetch: async (url, init = {}) => {
      const path = url.slice(4);
      requests.push(path);
      if (path === '/tenants/lab/console-revision') {
        if (server.hang)
          return new Promise((_, reject) =>
            init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
          );
        if (server.failRevision) throw new Error('network down');
        return { ok: true, status: 200, json: async () => ({ revision: server.revision }) };
      }
      if (path === '/tenants/lab/state') {
        server.onState?.();
        if (server.hangState)
          return new Promise((_, reject) =>
            init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
          );
        await server.stateHold?.();
      }
      if (path === '/tenants/lab/readiness' && server.failReadiness)
        throw new Error('readiness down');
      assert.ok(path in data, 'Unexpected request ' + path);
      if (['/library', '/app-sets'].includes(path) && server.staticRead) {
        const payload = await server.staticRead(path, init);
        return { ok: true, status: 200, json: async () => payload };
      }
      return { ok: true, status: 200, json: async () => data[path] };
    },
  });
  const renderStart = app.search(/^function\s+render\s*\(/m);
  runInContext(
    browserSource('home-ui.js') +
      '\n' +
      browserSource('console-shell-ui.js') +
      '\n' +
      app.slice(0, renderStart),
    c,
  );
  // pollConsole and its guard live before render(); the interval and visibility hooks follow it.
  runInContext(browserStatement(app, /^setInterval\(pollConsole/m), c);
  runInContext(browserStatement(app, /^document\.addEventListener\?\./m), c);
  c.render = () => c.renders++;
  c.refreshActivity = async () => {
    c.refreshActivityCalls++;
    return true;
  };
  runInContext(browserStatement(management, /^let activitySeen/m), c);
  Object.assign(c, { activityExpanded: false, activityJobs: [] });
  const pollStart = management.search(/^async function pollActivity/m);
  runInContext(
    management.slice(pollStart, management.indexOf('setInterval(pollActivity', pollStart)),
    c,
  );
  runInContext(`tenantId = 'lab'; workspaceReady = true; page = 'overview';`, c);
  const flush = async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
  };
  const stateReads = () => requests.filter((p) => p === '/tenants/lab/state').length;
  const revisionReads = () => requests.filter((p) => p.endsWith('/console-revision')).length;
  // Mock clock: moves time and fires the timers that fall due.
  const advance = async (ms) => {
    clock.now += ms;
    for (const timer of timers.filter((x) => x.at <= clock.now)) {
      timers.splice(timers.indexOf(timer), 1);
      timer.fn();
    }
    await flush();
  };
  return {
    c,
    element,
    advance,
    doc,
    clock,
    server,
    requests,
    intervals,
    listeners,
    flush,
    stateReads,
    revisionReads,
    pollConsole: async () => {
      intervals.find((i) => i.ms === 15000).fn();
      await flush();
    },
    pollActivity: async () => {
      c.pollActivity();
      await flush();
    },
  };
}

test('the console polls every 15 s and the job list every 10 s', () => {
  const f = fixture();
  assert.deepEqual(
    f.intervals.map((i) => i.ms),
    [15000],
  );
  assert.match(management, /setInterval\(pollActivity, 10000\)/);
});

test('a list loaded behind an open modal is drawn by the next quiet poll', async () => {
  const f = fixture();
  f.c.isMsp = () => true;
  f.c.location.hash = '#customers/app-sets';
  runInContext("page = 'appsets'", f.c);
  await f.c.refresh();
  await f.flush();
  const renders = f.c.renders;
  runInContext("consoleStaticReads.delete('/app-sets')", f.c);
  f.server.onState = () => (f.element('#modal').open = true);
  await f.pollConsole();
  assert.equal(f.c.renders, renders);
  f.server.onState = null;
  f.element('#modal').open = false;
  await f.pollConsole();
  assert.equal(f.c.renders, renders + 1);
  assert.equal(f.requests.filter((path) => path === '/app-sets').length, 2);
});

test('an unchanged revision costs one revision read and no state read', async () => {
  const f = fixture();
  await f.c.refresh();
  assert.equal(f.stateReads(), 1);
  const reads = f.requests.length;
  f.clock.now += 15000;
  await f.pollConsole();
  assert.deepEqual(f.requests.slice(reads), ['/tenants/lab/console-revision']);
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 1);
});

test('a changed revision runs one full refresh and is remembered afterwards', async () => {
  const f = fixture();
  await f.c.refresh();
  f.server.revision = 'boot.2';
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 2);
  assert.equal(f.c.renders, 2);
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 2, 'the refresh captured the new revision');
});

test('a failed background reload is retried by the next poll while older data stays loaded', async () => {
  const f = fixture();
  await f.c.refresh();
  await f.flush();
  f.server.failReadiness = true;
  f.server.revision = 'boot.2';
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 2);
  const readinessReads = () => f.requests.filter((p) => p === '/tenants/lab/readiness').length;
  assert.equal(readinessReads(), 2);
  f.server.failReadiness = false;
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 3, 'the unchanged revision still retries the failed read');
  assert.equal(readinessReads(), 3);
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 3, 'a successful retry ends the extra refreshes');
});

test('a changed revision paints refreshed Home before reading fleet and readiness', async () => {
  const f = fixture();
  await f.c.refresh();
  await f.flush();
  const frames = [];
  f.c.window.requestAnimationFrame = (callback) => frames.push(callback);
  const before = f.requests.length;
  f.server.revision = 'boot.2';
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.c.renders, 2);
  assert.deepEqual(f.requests.slice(before), [
    '/tenants/lab/console-revision',
    '/tenants/lab/console-revision',
    '/tenants/lab/state',
    '/tenants/lab/attention',
  ]);
  frames.shift()();
  assert.equal(f.requests.length, before + 4);
  frames.shift()();
  await f.flush();
  assert.deepEqual(f.requests.slice(-2), ['/msp', '/tenants/lab/readiness']);
  assert.equal(f.c.renders, 2);
});

test('static catalogue reads follow visits and revision changes without reloading on background ticks', async () => {
  const f = fixture();
  await f.c.refresh();
  assert.equal(f.requests.includes('/curated'), false, 'Overview does not need maintained recipes');
  runInContext("page = 'curated'; location.hash = '#curated';", f.c);
  await f.c.loadVisibleConsoleData();
  await f.c.loadVisibleConsoleData();
  assert.equal(f.requests.filter((path) => path === '/curated').length, 1);
  runInContext("page = 'overview'; location.hash = '#overview';", f.c);
  f.server.revision = 'boot.2';
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.requests.filter((path) => path === '/curated').length, 1);
  runInContext("page = 'curated'; location.hash = '#curated';", f.c);
  await f.c.loadVisibleConsoleData();
  assert.equal(f.requests.filter((path) => path === '/curated').length, 2);
});

test('an open App sets view reads the updated lists once when the console revision changes', async () => {
  const f = fixture();
  Object.assign(f.c, { sharedLibrary: [], applicationSets: [], isMsp: () => true });
  runInContext("page = 'appsets'; location.hash = '#customers/app-sets';", f.c);
  await f.c.refresh();
  const staticPaths = () => f.requests.filter((path) => ['/library', '/app-sets'].includes(path));
  assert.deepEqual(staticPaths(), ['/library', '/app-sets']);
  f.clock.now += 15000;
  await f.pollConsole();
  assert.deepEqual(staticPaths(), ['/library', '/app-sets']);
  f.server.revision = 'boot.2';
  f.server.staticRead = (path) => (path === '/app-sets' ? [{ id: 'new-set' }] : []);
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 2);
  assert.equal(f.c.applicationSets[0]?.id, 'new-set');
  assert.deepEqual(staticPaths(), ['/library', '/app-sets', '/library', '/app-sets']);
  await f.c.refresh();
  assert.deepEqual(staticPaths(), ['/library', '/app-sets', '/library', '/app-sets']);
});

test('navigation list reads survive unrelated workspace refresh generation changes', async () => {
  const f = fixture();
  Object.assign(f.c, { sharedLibrary: [], applicationSets: [], isMsp: () => true });
  await f.c.refresh();
  await f.flush();
  runInContext("page = 'appsets'; location.hash = '#customers/app-sets';", f.c);
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  f.server.staticRead = (path) => (path === '/library' ? [] : pending);
  const opening = f.c.loadVisibleConsoleData();
  await f.flush();
  runInContext('refreshGeneration++', f.c);
  release([{ id: 'set-after-job-patch' }]);
  await opening;
  assert.equal(f.c.applicationSets[0]?.id, 'set-after-job-patch');
  assert.equal(f.c.renders, 2);
});

test('a background poll fills missing lists even at the workspace revision already read', async () => {
  const f = fixture();
  Object.assign(f.c, { sharedLibrary: [], applicationSets: [], isMsp: () => true });
  await f.c.refresh();
  runInContext("page = 'appsets'; location.hash = '#customers/app-sets';", f.c);
  f.server.staticRead = (path) => (path === '/app-sets' ? [{ id: 'available-set' }] : []);
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.c.applicationSets[0]?.id, 'available-set');
  assert.equal(f.c.consoleStaticReady('/library', '/app-sets'), true);
});

test('a delayed navigation response cannot overwrite the newer App sets list from a poll', async () => {
  const f = fixture();
  Object.assign(f.c, { sharedLibrary: [], applicationSets: [], isMsp: () => true });
  await f.c.refresh();
  runInContext("page = 'appsets'; location.hash = '#customers/app-sets';", f.c);
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  f.server.staticRead = (path) => (path === '/library' ? [] : pending);
  const opening = f.c.loadVisibleConsoleData();
  await f.flush();
  f.server.revision = 'boot.2';
  f.server.staticRead = (path) => (path === '/app-sets' ? [{ id: 'new-set' }] : []);
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.c.applicationSets[0]?.id, 'new-set');
  release([{ id: 'old-set' }]);
  await opening;
  assert.equal(f.c.applicationSets[0]?.id, 'new-set');
});

test('a Catalogue library prefetch keeps the browse controls in place', async () => {
  const f = fixture();
  Object.assign(f.c, { sharedLibrary: [], isMsp: () => true });
  runInContext("page = 'discover'; location.hash = '#discover';", f.c);
  f.server.staticRead = () => [{ id: 'catalogue-library' }];
  await f.c.loadVisibleConsoleData();
  assert.equal(f.c.sharedLibrary[0]?.id, 'catalogue-library');
  assert.equal(f.c.renders, 0);
});

test('Catalogue preloads the library for MSP users and revalidates it for an editor', async () => {
  const f = fixture();
  Object.assign(f.c, { sharedLibrary: [], isMsp: () => true });
  runInContext("page = 'discover'; location.hash = '#discover';", f.c);
  f.server.staticRead = () => [{ id: 'initial-library' }];
  await f.c.refresh();
  assert.equal(f.c.sharedLibrary[0]?.id, 'initial-library');
  assert.equal(f.requests.includes('/app-sets'), false);
  f.server.revision = 'boot.2';
  f.server.staticRead = () => [{ id: 'updated-library' }];
  await f.c.loadConsoleEditorLibrary(f.c.consoleStaticContext());
  assert.equal(f.c.sharedLibrary[0]?.id, 'updated-library');
  assert.equal(f.requests.filter((path) => path === '/library').length, 2);
});

test('operator and authentication data load only for the admin views that use them', async () => {
  const f = fixture();
  Object.assign(f.c, {
    operators: [],
    authSettings: { providers: [] },
  });
  runInContext(
    "readAuthSettings = async () => (authSettings = await api('/auth/settings'));" +
      "currentUser.role = 'admin'; page = 'settings'; location.hash = '#settings/signing';",
    f.c,
  );
  await f.c.refresh();
  assert.equal(f.requests.includes('/auth/settings'), false);
  runInContext("location.hash = '#settings/access';", f.c);
  await f.c.loadVisibleConsoleData();
  assert.equal(f.requests.filter((path) => path === '/auth/settings').length, 1);
  assert.equal(f.requests.includes('/users'), false);
  runInContext("page = 'operators'; location.hash = '#operators';", f.c);
  await f.c.loadVisibleConsoleData();
  assert.equal(f.requests.filter((path) => path === '/users').length, 1);
  assert.equal(f.requests.filter((path) => path === '/auth/settings').length, 1);
});

test('a write that lands while a refresh is reading is picked up by the next poll', async () => {
  const f = fixture();
  f.server.onState = () => (f.server.revision = 'boot.2');
  await f.c.refresh();
  f.server.onState = null;
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 2, 'the captured revision predates the write');
});

test('a restarted server (new boot nonce) refreshes even when the counter matches', async () => {
  const f = fixture();
  await f.c.refresh();
  f.server.revision = 'other.1';
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 2);
});

test('a quiet console still refreshes at the 120 s ceiling', async () => {
  const f = fixture();
  await f.c.refresh();
  f.clock.now += 119999;
  await f.pollConsole();
  assert.equal(f.stateReads(), 1);
  f.clock.now += 1;
  const reads = f.revisionReads();
  await f.pollConsole();
  assert.equal(f.stateReads(), 2);
  assert.equal(f.revisionReads(), reads + 1, 'only the refresh itself reads the revision');
});

test('a failed revision read falls back to a full refresh', async () => {
  const f = fixture();
  await f.c.refresh();
  f.server.failRevision = true;
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 2);
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 3, 'an unknown revision never counts as unchanged');
  f.server.failRevision = false;
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 4, 'the first readable revision differs from the unknown one');
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 4);
});

test('a hidden tab neither polls nor reads the revision, and one check runs when it returns', async () => {
  const f = fixture();
  await f.c.refresh();
  f.doc.hidden = true;
  f.server.revision = 'boot.2';
  f.clock.now += 300000;
  const reads = f.requests.length;
  await f.pollConsole();
  await f.pollActivity();
  assert.equal(f.requests.length, reads);
  assert.equal(f.c.refreshActivityCalls, 0);
  f.doc.hidden = false;
  f.listeners.visibilitychange();
  await f.flush();
  assert.equal(f.stateReads(), 2, 'the gated check ran once and found a change');
  assert.equal(f.c.refreshActivityCalls, 1);
});

test('polling stays off while the operator is working in a dialog or on another page', async () => {
  const f = fixture();
  await f.c.refresh();
  f.server.revision = 'boot.2';
  const reads = f.requests.length;
  runInContext(`page = 'settings'`, f.c);
  await f.pollConsole();
  assert.equal(f.requests.length, reads);
});

test('activity: unchanged revision skips the job list, a change or the ceiling fetches it', async () => {
  const f = fixture();
  await f.pollActivity();
  assert.equal(f.c.refreshActivityCalls, 1, 'first look always reads');
  f.clock.now += 10000;
  await f.pollActivity();
  assert.equal(f.c.refreshActivityCalls, 1);
  f.server.revision = 'boot.2';
  f.clock.now += 10000;
  await f.pollActivity();
  assert.equal(f.c.refreshActivityCalls, 2);
  f.clock.now += 10000;
  await f.pollActivity();
  assert.equal(f.c.refreshActivityCalls, 2);
  f.clock.now += 120000;
  await f.pollActivity();
  assert.equal(f.c.refreshActivityCalls, 3);
});

test('activity: an open panel follows a running job, whose progress moves no revision', async () => {
  const f = fixture();
  await f.pollActivity();
  const reads = async (expanded, status) => {
    f.c.activityExpanded = expanded;
    f.c.activityJobs = [{ id: 'job', status }];
    const before = f.c.refreshActivityCalls;
    await f.pollActivity();
    return f.c.refreshActivityCalls - before;
  };
  assert.equal(await reads(true, 'running'), 1);
  assert.equal(await reads(false, 'running'), 0, 'a closed panel shows no progress');
  assert.equal(await reads(true, 'queued'), 0);
});

test('activity: a failed revision read or a failed job read is retried, not remembered', async () => {
  const f = fixture();
  f.server.failRevision = true;
  await f.pollActivity();
  f.clock.now += 10000;
  await f.pollActivity();
  assert.equal(f.c.refreshActivityCalls, 2);
  f.server.failRevision = false;
  f.c.refreshActivity = async () => {
    f.c.refreshActivityCalls++;
    return false;
  };
  f.clock.now += 10000;
  await f.pollActivity();
  f.clock.now += 10000;
  await f.pollActivity();
  assert.equal(f.c.refreshActivityCalls, 4, 'a read that did not complete is not marked seen');
});

test('the console and job polls share one revision read when they fire together', async () => {
  const f = fixture();
  await f.c.refresh();
  f.clock.now += 30000;
  const reads = f.revisionReads();
  f.intervals.find((i) => i.ms === 15000).fn();
  f.c.pollActivity();
  await f.flush();
  assert.equal(f.revisionReads(), reads + 1);
});

test('a revision read that never answers is abandoned after 4 s and the poll then refreshes', async () => {
  const f = fixture();
  await f.c.refresh();
  f.server.hang = true;
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 1, 'still waiting for the revision');
  await f.advance(3999);
  assert.equal(f.stateReads(), 1);
  await f.advance(1);
  assert.equal(f.stateReads(), 1, 'the refresh takes its own capture, which also waits');
  await f.advance(4000);
  assert.equal(f.stateReads(), 2, 'a timed-out read counts as unknown, which refreshes');
});

test('a refresh after a user action is not held up by a hung shared revision read', async () => {
  const f = fixture();
  await f.c.refresh();
  f.server.hang = true;
  f.clock.now += 15000;
  await f.pollConsole();
  const reads = f.revisionReads();
  const refreshed = f.c.refresh();
  await f.flush();
  assert.equal(f.revisionReads(), reads, 'it joins the pending read instead of starting another');
  assert.equal(f.stateReads(), 1);
  await f.advance(4000);
  await refreshed;
  assert.ok(f.stateReads() >= 2, 'the explicit refresh ran once the read timed out');
  f.server.hang = false;
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.revisionReads() > reads, true, 'later reads start afresh');
});

test('a superseded refresh does not record its revision as seen', async () => {
  const f = fixture();
  await f.c.refresh();
  f.server.revision = 'boot.2';
  let release;
  const held = new Promise((r) => (release = r));
  f.server.stateHold = () => held;
  const first = f.c.refresh();
  await f.flush();
  const second = f.c.refresh();
  await f.flush();
  release();
  await Promise.all([first, second]);
  f.server.stateHold = null;
  const reads = f.stateReads();
  f.clock.now += 15000;
  await f.pollConsole();
  // Only the newest refresh may record; the superseded one must not have marked boot.2 seen.
  assert.equal(f.stateReads(), reads, 'the newest refresh recorded boot.2');
  const stale = fixture();
  await stale.c.refresh();
  stale.server.revision = 'boot.2';
  let free;
  stale.server.stateHold = () => new Promise((r) => (free = r));
  const older = stale.c.refresh();
  await stale.flush();
  runInContext('refreshGeneration++', stale.c);
  free();
  await older;
  stale.server.stateHold = null;
  const before = stale.stateReads();
  stale.clock.now += 15000;
  await stale.pollConsole();
  assert.equal(
    stale.stateReads(),
    before + 1,
    'a superseded refresh left the old revision in place',
  );
});

test('a customer switch while state is loading does not record the revision as seen', async () => {
  const f = fixture();
  await f.c.refresh();
  f.server.revision = 'boot.2';
  let release;
  f.server.stateHold = () => new Promise((r) => (release = r));
  const pending = f.c.refresh();
  await f.flush();
  runInContext(`tenantId = 'other'`, f.c);
  release();
  await pending;
  f.server.stateHold = null;
  runInContext(`tenantId = 'lab'`, f.c);
  const reads = f.stateReads();
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), reads + 1);
});

test('background polling continues after navigation focuses main or a button', async () => {
  for (const page of ['builds', 'overview', 'rings']) {
    const f = fixture();
    await f.c.refresh();
    const main = f.element('#main');
    for (const target of [main, { parent: main, closest: () => null }]) {
      f.c.targetPage = page;
      runInContext('page = targetPage', f.c);
      f.doc.activeElement = target;
      f.server.revision += '.new';
      f.clock.now += 15000;
      const reads = f.stateReads();
      await f.pollConsole();
      assert.equal(f.stateReads(), reads + 1, page);
    }
  }
});

test('background polling waits while the operator edits a filter or has a menu open', async () => {
  const f = fixture(),
    main = f.element('#main');
  await f.c.refresh();
  f.server.revision = 'boot.2';
  f.clock.now += 15000;
  const filter = {
    parent: main,
    closest: (selector) => (selector.includes('input') ? filter : null),
  };
  f.doc.activeElement = filter;
  await f.pollConsole();
  assert.equal(f.stateReads(), 1);
  f.doc.activeElement = main;
  main.querySelector = (selector) => (selector.includes(':popover-open') ? {} : null);
  await f.pollConsole();
  assert.equal(f.stateReads(), 1);
});

test('an open customer list blocks a background refresh, also one already in flight', async () => {
  const f = fixture(),
    menu = f.element('#customer-menu'),
    held = Promise.withResolvers();
  let open = false;
  menu.matches = (selector) => selector === ':popover-open' && open;
  menu.hidePopover = () => (open = false);
  await f.c.refresh();
  await f.flush();
  open = true;
  const renders = f.c.renders;
  f.server.revision = 'boot.2';
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 1);
  open = false;
  f.server.stateHold = () => held.promise;
  await f.pollConsole();
  assert.equal(f.stateReads(), 2);
  open = true;
  held.resolve();
  await f.flush();
  assert.equal(f.c.renders, renders);
  assert.equal(open, true, 'the list stays open');
  open = false;
  await f.pollConsole();
  assert.equal(f.c.renders, renders + 1);
});

test('an in-flight background refresh leaves an opened Columns popover in place', async () => {
  const f = fixture(),
    main = f.element('#main');
  runInContext("page = 'catalog'", f.c);
  await f.c.refresh();
  await f.flush();
  const previousRenders = f.c.renders;
  f.server.revision = 'boot.2';
  f.clock.now += 15000;
  let release;
  f.server.stateHold = () => new Promise((resolve) => (release = resolve));
  await f.pollConsole();
  assert.equal(f.stateReads(), 2);
  main.querySelector = (selector) => (selector.includes(':popover-open') ? {} : null);
  release();
  await f.flush();
  assert.equal(f.c.renders, previousRenders);
  main.querySelector = () => null;
  f.server.stateHold = null;
  await f.pollConsole();
  assert.equal(f.stateReads(), 3);
  assert.equal(f.c.renders, previousRenders + 1);
});

test('opening Columns after a poll cannot discard an action refresh already in flight', async () => {
  const f = fixture(),
    main = f.element('#main'),
    held = Promise.withResolvers();
  runInContext("page = 'catalog'", f.c);
  await f.c.refresh();
  await f.flush();
  const previousRenders = f.c.renders;
  f.server.revision = 'boot.2';
  f.clock.now += 15000;
  f.server.stateHold = () => held.promise;
  const action = f.c.refresh();
  await f.flush();
  assert.equal(f.stateReads(), 2);
  await f.pollConsole();
  main.querySelector = (selector) => (selector.includes(':popover-open') ? {} : null);
  held.resolve();
  await action;
  await f.flush();
  assert.equal(f.stateReads(), 2);
  assert.equal(f.c.renders, previousRenders + 1);
  assert.equal(runInContext('lastFullRefresh.revision', f.c), 'boot.2');
});

test('switching customers leaves an application detail route for the Applications list', async () => {
  const f = fixture();
  runInContext("page = 'application/example/versions'", f.c);
  const replacements = [];
  f.c.history.replaceState = (...args) => replacements.push(args.at(-1));
  let refreshState;
  f.c.refresh = async () => {
    refreshState = Array.from(runInContext('[page, tenantId]', f.c));
    runInContext('state.tenant = { id: tenantId }', f.c);
  };
  await f.c.chooseCustomer('other');
  assert.deepEqual(refreshState, ['catalog', 'other']);
  assert.deepEqual(replacements, ['#catalog']);
});

test('a failed customer switch restores the visible customer, route and stored selection', async () => {
  const f = fixture();
  await f.c.refresh();
  f.c.history.replaceState = (_value, _title, hash) => (f.c.location.hash = hash);
  f.c.location.hash = '#application/original/versions';
  f.c.syncConsoleRoute();
  const saved = [];
  f.c.localStorage.setItem = (_key, value) => saved.push(value);
  let reject;
  f.c.refresh = () =>
    new Promise((_resolve, fail) => {
      reject = fail;
    });
  const switchRead = f.c.loadCustomerWorkspace('other', { fromPicker: true });
  assert.equal(f.element('#shell').inert, true);
  assert.equal(f.c.location.hash, '#catalog');
  reject(Error('Target customer unavailable'));
  await assert.rejects(switchRead, /Target customer unavailable/);
  assert.equal(f.element('#shell').inert, false);
  assert.equal(runInContext('pickerCustomer.id', f.c), 'lab');
  assert.equal(f.c.location.hash, '#application/original/versions');
  assert.deepEqual(Array.from(runInContext('[tenantId, state.tenant.id]', f.c)), ['lab', 'lab']);
  assert.deepEqual(saved, ['lab']);
});

test('a superseded customer switch cannot re-enable the previous workspace or roll back the latest selection', async () => {
  const f = fixture();
  await f.c.refresh();
  const reads = [];
  f.c.refresh = () => new Promise((resolve, reject) => reads.push({ resolve, reject }));
  const first = f.c.loadCustomerWorkspace('first');
  const second = f.c.loadCustomerWorkspace('second');
  reads[0].reject(Error('First customer timed out'));
  assert.equal(await first, false);
  assert.equal(f.element('#shell').inert, true);
  assert.equal(runInContext('pickerCustomer.id', f.c), 'second');
  runInContext("state.tenant = { id: 'second' }", f.c);
  reads[1].resolve();
  assert.equal(await second, true);
  assert.equal(f.element('#shell').inert, false);
  assert.deepEqual(Array.from(runInContext('[tenantId, state.tenant.id]', f.c)), [
    'second',
    'second',
  ]);
});

test('switching customers clears the previous customer’s Overview attention link', async () => {
  const f = fixture();
  await f.c.refresh();
  f.c.location.hash = '#overview?attention=old-customer';
  f.c.history.replaceState = (_value, _title, hash) => (f.c.location.hash = hash);
  const fetch = f.c.fetch;
  f.c.fetch = (url, init) =>
    url === '/api/tenants/other/state'
      ? Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ tenant: { id: 'other', name: 'Other' } }),
        })
      : fetch(url.replace('/tenants/other/', '/tenants/lab/'), init);
  await f.c.chooseCustomer('other');
  assert.equal(f.c.location.hash, '#overview');
  assert.deepEqual(Array.from(runInContext('[page, tenantId]', f.c)), ['overview', 'other']);
});

test('an open Rings action menu or focus on an expanded summary defers a refresh', async () => {
  const f = fixture(),
    main = f.element('#main');
  await f.c.refresh();
  runInContext("page = 'rings'", f.c);
  f.server.revision = 'boot.2';
  f.clock.now += 15000;
  main.querySelector = (selector) =>
    selector.includes('.row-options') && selector.includes('[open]') ? {} : null;
  f.doc.activeElement = main;
  await f.pollConsole();
  assert.equal(f.stateReads(), 1, 'an open action menu stays visible after focus leaves');
  main.querySelector = () => null;
  const summary = {
    parent: main,
    closest: (selector) => (selector === 'details[open] > summary' ? summary : null),
  };
  f.doc.activeElement = summary;
  await f.pollConsole();
  assert.equal(f.stateReads(), 1, 'focus on the expanded summary keeps it stable');
});

test('Rings refreshes after a dialog returns focus to a control inside an open rollout review', async () => {
  const f = fixture(),
    main = f.element('#main'),
    review = { parent: main };
  await f.c.refresh();
  runInContext("page = 'rings'", f.c);
  f.server.revision = 'boot.2';
  f.clock.now += 15000;
  f.doc.activeElement = {
    parent: review,
    closest: (selector) => (selector === 'details[open]' ? review : null),
  };
  await f.pollConsole();
  assert.equal(f.stateReads(), 2);
});

test('shared dialog names its first heading, including after replacing modal content', () => {
  const f = modalFixture();
  f.c.modal('<h2>Loading</h2>');
  assert.ok(f.heading.id);
  assert.equal(f.attrs.get('aria-labelledby'), f.heading.id);
  f.heading = { id: 'new-heading' };
  f.body.innerHTML = '<h2 id="new-heading">Results</h2>';
  f.listeners.modalBodyMutation?.();
  assert.equal(f.attrs.get('aria-labelledby'), 'new-heading');
  f.heading = null;
  f.body.innerHTML = '<p>No heading</p>';
  f.listeners.modalBodyMutation?.();
  assert.equal(f.attrs.has('aria-labelledby'), false);
  assert.ok(f.attrs.get('aria-label'));
});

test('untouched Edit application closes after async dependency controls are populated', async () => {
  const f = modalFixture(),
    toggle = modalControl({ type: 'checkbox', checked: false }),
    options = {};
  const nodes = {
    '[data-profile-dependencies-enabled]': toggle,
    '[data-profile-dependency-status]': {},
    '[data-profile-dependency-options]': options,
    '[data-profile-dependency-search]': { value: '' },
    '[data-profile-dependency-reload]': {},
  };
  const root = { isConnected: true, querySelector: (selector) => nodes[selector] };
  const form = { querySelector: () => root };
  f.body.querySelectorAll = () => [toggle];
  runInContext(`state = { tenant: { directoryId: 'directory' }, publication: [] }`, f.c);
  runInContext(
    readFileSync(new URL('../public/profile-dependencies-ui.js', import.meta.url), 'utf8'),
    f.c,
  );
  let finishPolicy;
  const policy = new Promise((resolve) => (finishPolicy = resolve));
  f.c.fetch = async (url) => ({
    ok: true,
    json: () =>
      url.endsWith('/dependencies') ? policy : { apps: [{ id: 'runtime', name: 'Runtime' }] },
  });
  f.c.modal('<h2>Edit application</h2><form id="application-form"></form>');
  f.c.bindRecipeDependencies(form, {
    tenantId: 'lab',
    directoryId: 'directory',
    recipeId: 'example',
  });
  await f.flush();
  finishPolicy({
    enabled: true,
    revision: 1,
    dependencies: [{ appId: 'runtime', mode: 'detect' }],
  });
  await f.flush();
  assert.equal(toggle.checked, true);
  assert.match(options.innerHTML, /data-profile-dependency="runtime"/);
  f.body.change?.({ target: toggle, isTrusted: false });
  f.escape();
  assert.equal(f.dialog.open, false);
  assert.equal(f.prompts.length, 0);
});

test('search and display filters can be changed without a discard prompt', async () => {
  const f = modalFixture();
  const search = modalControl({ type: 'search' }),
    outcome = modalControl({ type: 'select-one', filter: true });
  f.body.querySelectorAll = () => [search, outcome];
  f.c.modal('<h2>Deployment report</h2>');
  await Promise.resolve();
  search.value = 'pilot';
  outcome.value = 'failed';
  f.body.input?.({ target: search, isTrusted: true });
  f.body.change?.({ target: outcome, isTrusted: true });
  f.escape();
  assert.equal(f.dialog.open, false);
  assert.equal(f.prompts.length, 0);
});

test('source inspection step may replace its body with transient selectors before closing', async () => {
  const f = modalFixture(),
    fields = [];
  f.body.querySelectorAll = () => fields;
  f.c.modal('<h2>Inspecting source</h2>');
  await Promise.resolve();
  const variant = modalControl({ type: 'select-one', saved: false });
  fields.push(variant);
  f.body.innerHTML = '<h2>Inspect source</h2><select id="inspect-variant"></select>';
  f.body.change?.({ target: variant, isTrusted: true });
  f.escape();
  assert.equal(f.dialog.open, false);
  assert.equal(f.prompts.length, 0);
});

test('trusted changes in saved fields prompt on Escape, backdrop and close', () => {
  const f = modalFixture(),
    control = modalControl();
  f.c.modal('<h2>Application settings</h2>');
  f.body.input?.({ target: control, isTrusted: true });
  f.escape();
  assert.equal(f.dialog.open, true);
  f.dialog.getBoundingClientRect = () => ({ left: 10, top: 10, right: 100, bottom: 100 });
  f.dialog.pointerdown({ target: f.dialog, clientX: 0, clientY: 0 });
  f.dialog.click({ target: f.dialog, detail: 1, clientX: 0, clientY: 0 });
  assert.equal(f.dialog.open, true);
  f.c.confirm = (message) => (f.prompts.push(message), true);
  f.element('#close-modal').onclick();
  assert.equal(f.dialog.open, false);
  assert.equal(f.prompts.length, 3);
});

test('adding or removing a row from a button counts as an edit, only while a dialog is open', () => {
  const f = modalFixture();
  f.c.markModalEdited();
  f.c.modal('<h2>Update rings</h2>');
  f.escape();
  assert.equal(f.dialog.open, false, 'a mark made before the dialog opened is not carried in');
  f.c.modal('<h2>Update rings</h2>');
  f.c.markModalEdited();
  f.escape();
  assert.equal(f.dialog.open, true);
  assert.equal(f.prompts.length, 1);
});

test('explicit Save and guided dismissal keep their original behavior', () => {
  const f = modalFixture(),
    control = modalControl({ type: 'select-one', saved: 'marked' });
  f.c.modal('<h2>Application settings</h2>');
  f.body.change?.({ target: control, isTrusted: true });
  f.escape();
  assert.equal(f.dialog.open, true);
  assert.equal(f.prompts.length, 1);
  f.c.closeModal();
  assert.equal(f.dialog.open, false);
  f.c.modal('<h2>Application settings</h2>');
  f.escape();
  assert.equal(f.dialog.open, false);
  let guided = 0;
  f.c.modal('<h2>Deploy</h2>', { onDismiss: () => guided++ });
  f.body.change?.({ target: control, isTrusted: true });
  f.escape();
  assert.equal(guided, 1);
  assert.equal(f.prompts.length, 1);
});

function modalControl({ type = 'text', saved = true, filter = false, checked = false } = {}) {
  return {
    type,
    checked,
    value: '',
    matches: (selector) =>
      selector.includes(type === 'select-one' ? 'select' : 'input') &&
      !(type === 'search' && selector.includes('[type=search]')),
    closest(selector) {
      if (filter && selector.includes('[data-modal-filter]')) return this;
      if (saved === 'marked' && selector.includes('[data-modal-edit]')) return this;
      return saved === true && selector.includes('form') ? {} : null;
    },
  };
}

function modalFixture() {
  const f = fixture(),
    dialog = f.element('#modal'),
    body = f.element('#modal-body');
  f.heading = { id: '' };
  const attrs = new Map(),
    prompts = [];
  body.querySelector = () => f.heading;
  body.querySelectorAll = () => [];
  dialog.classList = { remove() {}, toggle() {} };
  dialog.removeAttribute = (name) => attrs.delete(name);
  dialog.setAttribute = (name, value) => attrs.set(name, value);
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
  };
  f.c.finishModal = () => {};
  f.c.queueMicrotask = queueMicrotask;
  f.c.confirm = (message) => (prompts.push(message), false);
  const escape = () => dialog.cancel({ preventDefault() {} });
  return Object.assign(f, { dialog, body, attrs, prompts, escape });
}

test('a hung workspace request times out and the next background refresh can render', async () => {
  const f = fixture();
  await f.c.refresh();
  f.server.revision = 'boot.2';
  f.server.hangState = true;
  f.clock.now += 15000;
  await f.pollConsole();
  assert.equal(f.stateReads(), 2);
  assert.equal(f.c.renders, 1);
  await f.advance(30000);
  f.server.hangState = false;
  await f.pollConsole();
  assert.equal(f.stateReads(), 3);
  assert.equal(f.c.renders, 2);
});
