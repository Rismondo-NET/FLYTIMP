import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { consoleRouteSource } from './browser-source.js';

const home = readFileSync(new URL('../public/home-ui.js', import.meta.url), 'utf8');

function routeFixture(initialHash) {
  const context = {
    location: { hash: initialHash },
    history: {
      replaceState(_state, _unused, hash) {
        context.location.hash = hash;
      },
    },
    page: '',
    packageSection: 0,
    updateHealthTab: 'issues',
    storageSection: 'local',
  };
  runInNewContext(consoleRouteSource, context);
  return context;
}

test('tab keys restore on reload, back and forward, including the old base routes', () => {
  const c = routeFixture('#builds/jobs');
  c.syncConsoleRoute();
  assert.equal(c.page, 'builds');
  assert.equal(c.packageSection, 2);
  c.location.hash = '#update-health/content';
  c.syncConsoleRoute();
  assert.equal(c.page, 'update-health');
  assert.equal(c.updateHealthTab, 'content');
  c.location.hash = '#builds';
  c.syncConsoleRoute();
  assert.equal(c.packageSection, 0);
  c.location.hash = '#builds/jobs';
  c.syncConsoleRoute();
  assert.equal(c.packageSection, 2);
  assert.equal(c.readConsoleRoute('#settings/signing').tab, 'signing');
  assert.equal(c.readConsoleRoute('#customers/notification-hub').page, 'notification-hub');
  assert.equal(c.readConsoleRoute('#reporting/device-lookup').page, 'device-lookup');
  assert.equal(c.readConsoleRoute('#customers/onboarding').page, 'onboarding');
  assert.equal(c.readConsoleRoute('#customers/binding-readiness').page, 'binding-readiness');
  assert.equal(c.readConsoleRoute('#customers/fleet?board=software').page, 'msp-fleet');
  assert.equal(
    c.readConsoleRoute('#application/example/settings').page,
    'application/example/settings',
  );
});

test('a targeted operation receives focus once per navigation and again after returning', () => {
  const c = routeFixture('#rings?rollout=first');
  c.tenantId = 'customer';
  c.state = { tenant: { directoryId: 'directory' } };
  let focused = 0;
  const target = { focus: () => focused++ };
  c.syncConsoleRoute();
  c.focusConsoleOperation(target);
  c.focusConsoleOperation(target);
  assert.equal(focused, 1);
  c.location.hash = '#overview';
  c.syncConsoleRoute();
  c.location.hash = '#rings?rollout=first';
  c.syncConsoleRoute();
  c.focusConsoleOperation(target);
  assert.equal(focused, 2);
});

test('attention routes resolve to the right console view, tab, and filters', async () => {
  const c = routeFixture('#overview');
  c.currentUser = { role: 'admin' };
  c.updatePolicyForm = () => {};
  runInNewContext(home, c);
  for (const [action, page, tab, query = ''] of [
    ...['customers', 'rings', 'transitions', 'reporting'].map((page) => [
      { type: 'page', page },
      page,
      undefined,
    ]),
    [{ type: 'page', page: 'risk' }, 'risk', 'risk'],
    [{ type: 'page', page: 'recovery' }, 'recovery', 'retention'],
    [{ type: 'page', page: 'update-health' }, 'update-health', undefined],
    [{ type: 'page', page: 'update-health', tab: 'settings' }, 'update-health', 'settings'],
    [{ type: 'page', page: 'update-health', tab: 'content' }, 'update-health', 'content'],
    [{ type: 'page', page: 'update-health/issues' }, 'update-health', 'issues'],
    [{ type: 'page', page: 'settings/package-defaults' }, 'settings', 'package-defaults'],
    [
      { type: 'page', page: 'settings/storage', tab: 'maintenance' },
      'storage-retention',
      'maintenance',
    ],
    [{ type: 'page', page: 'deployments?missing=1' }, 'deployments', undefined, '?missing=1'],
    [
      { type: 'page', page: 'update-health?focus=example', tab: 'issues' },
      'update-health',
      'issues',
      '?focus=example',
    ],
    [{ type: 'application', id: 'example' }, 'application/example', 'example'],
    [
      { type: 'application', id: 'example', tab: 'versions' },
      'application/example/versions',
      'example',
    ],
    [{ type: 'update-policy', id: 'example' }, 'application/example/settings', 'example'],
  ]) {
    await c.runAttentionAction({ action });
    c.location.hash = '#' + c.location.hash;
    const route = c.syncConsoleRoute();
    assert.equal(route.page, page, JSON.stringify(action));
    assert.equal(route.tab, tab, JSON.stringify(action));
    assert.equal(route.query, query, JSON.stringify(action));
  }
});

test('the publication repair link focuses the matching control on the actual Versions route', () => {
  const c = routeFixture('#application/example/versions?publication=failed-b');
  c.tenantId = 'customer';
  c.state = { tenant: { directoryId: 'directory' } };
  c.HTMLElement = class {
    focus() {
      c.focused = this;
    }
  };
  const make = (id) => Object.assign(new c.HTMLElement(), { getAttribute: () => id });
  const controls = [make('failed-a'), make('failed-b')];
  c.document = { querySelectorAll: () => controls };
  c.URLSearchParams = URLSearchParams;
  c.$ = () => null;
  runInNewContext(readFileSync(new URL('../public/job-ui.js', import.meta.url), 'utf8'), c);
  c.syncConsoleRoute();
  c.bindJobHistory();
  assert.equal(c.focused, controls[1]);
  c.document.activeElement = c.focused;
  c.preserveConsoleOperationFocus();
  controls[1] = make('failed-b');
  c.bindJobHistory();
  assert.equal(
    c.focused,
    controls[1],
    'an inventory redraw preserves focus on the replaced button',
  );
  c.document.activeElement = c.focused = controls[0];
  c.preserveConsoleOperationFocus();
  c.bindJobHistory();
  assert.equal(c.focused, controls[0], 'a later redraw leaves the operator’s chosen focus alone');
});

test('legacy routes redirect with their query strings and keep their original destination', () => {
  const c = routeFixture('#cleanup-history?outcome=deleted');
  c.syncConsoleRoute();
  assert.equal(c.location.hash, '#catalog/cleanup-history?outcome=deleted');
  assert.equal(c.page, 'cleanup-history');
  for (const [legacy, destination] of [
    ['recovery', 'catalog/retention'],
    ['storage-retention', 'settings/storage'],
    ['risk', 'reporting/risk'],
    ['appsets', 'customers/app-sets'],
  ]) {
    c.location.hash = '#' + legacy;
    c.syncConsoleRoute();
    assert.equal(c.location.hash, '#' + destination);
    assert.equal(c.page, legacy);
  }
});
