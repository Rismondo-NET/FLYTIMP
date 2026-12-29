import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { Store } from '../server/store.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { CustomerReports } from '../server/customer-reports.js';
import { RiskInsight } from '../server/risk-insight.js';
import {
  classifyDeploymentVersions,
  reportingDeploymentLines,
} from '../server/assignment-evidence.js';
import { Removal } from '../server/removal.js';
import { tempDir } from './temp.js';
import { consoleFormatSource } from './browser-source.js';

const day = 86400000;
const hour = 3600000;
const key = (tenant, appId) => JSON.stringify([tenant.id, appId]);
const uiSource =
  consoleFormatSource +
  readFileSync(new URL('../public/device-reporting-ui.js', import.meta.url), 'utf8');
const lookupUiSource = readFileSync(
  new URL('../public/device-lookup-ui.js', import.meta.url),
  'utf8',
);

const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

function serverFixture(t) {
  let clock = Date.parse('2026-12-07T08:00:00Z');
  const now = () => clock;
  const at = (offsetMs = 0) => new Date(clock + offsetMs).toISOString();
  const dir = tempDir('reporting-version-filter-');
  const store = new Store(join(dir, 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer-a',
    name: 'Example customer',
    directoryId: randomUUID(),
    connectionStatus: 'connected',
  });
  const reporting = new DeviceReporting(store, {}, { now });
  const recipe = (id, name) =>
    store.put('recipe', {
      id,
      tenantId: tenant.id,
      name,
      source: 'custom',
      customSourceId: id,
    });
  const pub = (recipeId, version, offsetMs, extra = {}) => {
    const appId = extra.appId || randomUUID();
    return store.put('publication', {
      id: extra.id || randomUUID(),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      recipeId,
      appId,
      version,
      updatesOnly: false,
      createdAt: at(offsetMs),
      ...extra,
    });
  };
  const report = (appId, name, extra = {}) => {
    const collectedAt = extra.collectedAt ?? at(-hour);
    return store.put('deploymentTelemetry', {
      id: key(tenant, appId),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId,
      name,
      origin: 'Packaged here',
      requiredVersion: extra.requiredVersion ?? null,
      collectedAt,
      startedAt: extra.startedAt ?? collectedAt,
      appStatus: extra.appStatus ?? 'available',
      complete: extra.complete ?? true,
      devices: extra.devices ?? {
        complete: true,
        rows: [
          {
            deviceId: 'dev-1',
            deviceName: 'PC-01',
            state: 'installed',
            reportedAt: collectedAt,
          },
        ],
      },
      users: { complete: true, rows: [] },
      assignments: extra.assignments ?? { complete: false, rows: [] },
      source: { limitation: 'Assignment membership is not resolved.' },
      ...extra,
    });
  };
  const inventory = (entries, extra = {}) =>
    store.put('inventory', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      checkedAt: at(),
      startedAt: at(-1000),
      complete: true,
      apps: entries.map(([id, assigned]) => ({
        id,
        assignmentKnown: typeof assigned === 'boolean',
        assigned: typeof assigned === 'boolean' ? assigned : undefined,
      })),
      ...extra,
    });
  return {
    store,
    tenant,
    reporting,
    now,
    at,
    advance: (ms) => {
      clock += ms;
    },
    recipe,
    pub,
    report,
    inventory,
  };
}

function uiContext(dashboard, options = {}) {
  const storage = options.storage ?? new Map();
  const localStorage = options.throwingStorage
    ? {
        getItem() {
          throw Error('Storage disabled');
        },
        setItem() {
          throw Error('Storage disabled');
        },
      }
    : {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
      };
  const context = vm.createContext({
    esc,
    date: (v) => String(v || '—'),
    agoPhrase: (v) => 'on ' + v,
    until: (v) => 'on ' + v,
    tenantId: options.tenantId ?? 'customer-a',
    state: {
      publication: [],
      tenant: {
        name: 'Example customer',
        directoryId: options.directoryId !== undefined ? options.directoryId : 'dir-a',
      },
    },
    currentUser: { role: options.role ?? 'admin' },
    title: (_e, h, _d, a = '') => `<h1>${esc(h)}</h1>${a}`,
    button: (label, action, id = '', cls = '') =>
      `<button type="button" data-action="${esc(action)}" data-id="${esc(id)}" class="${esc(cls)}">${esc(label)}</button>`,
    localStorage,
  });
  vm.runInContext(uiSource, context);
  if (dashboard) {
    context._dashboard = dashboard;
    vm.runInContext(
      `deviceReportingScope = tenantId; deviceReportingDirectory = state.tenant.directoryId; deviceReportingDashboard = _dashboard;`,
      context,
    );
  }
  return { context, storage };
}

/** The figures at the top of the page that have a device. */
function shownFigures(html) {
  return Object.fromEntries(
    [...html.matchAll(/data-report-show="([^"]+)"[^>]*>[\s\S]*?<strong>([^<]+)<\/strong>/g)].map(
      ([, key, count]) => [key, Number(count)],
    ),
  );
}

function renderedRowIds(html) {
  // One row of an application names each of its deployments.
  const rows = html.slice(
    html.indexOf('id="reporting-rows"'),
    html.indexOf('id="reporting-collection"'),
  );
  return [
    ...new Set(
      [...rows.matchAll(/data-action="device-report" data-id="([^"]+)"/g)].map((m) => m[1]),
    ),
  ];
}

test('Pilot and Production are both current while both versions hold assignments', (t) => {
  const f = serverFixture(t);
  f.recipe('editor', 'Code Editor');
  const copy = f.pub('editor', '1.0', -60 * day);
  const production = f.pub('editor', '2.0', -20 * day);
  const pilot = f.pub('editor', '3.0', -day);
  const removed = f.pub('editor', '0.9', -90 * day, { deletedAt: f.at(-10 * day) });
  for (const app of [copy, production, pilot, removed]) {
    const telemetry = f.report(app.appId, 'Code Editor ' + app.version, {
      requiredVersion: app.version,
      collectedAt: app === removed ? f.at(-20 * day) : f.at(-hour),
      devices: {
        complete: true,
        rows: [{ deviceId: 'device-1', state: 'failed', reportedAt: f.at(-hour) }],
      },
    });
    if (app === copy || app === removed)
      f.store.put('deploymentTelemetryHistory', {
        ...telemetry,
        id: randomUUID(),
        collectedAt: f.at(-40 * day),
        devices: { complete: true, rows: [] },
      });
  }
  f.inventory([
    [copy.appId, false],
    [production.appId, true],
    [pilot.appId, true],
  ]);
  const dashboard = f.reporting.dashboard(f.tenant.id);
  const previous = dashboard.apps.find((app) => app.appId === copy.appId);
  assert.equal(previous.versionStatus, 'superseded');
  assert.equal(previous.supersededBy.appId, pilot.appId);
  const { context } = uiContext(dashboard);
  const markup = vm.runInContext('deviceReportingView()', context);
  assert.deepEqual(new Set(renderedRowIds(markup)), new Set([production.appId, pilot.appId]));
  // Both versions report the same device, and the application counts it once.
  assert.deepEqual(shownFigures(markup), { failed: 1 });
  const reports = new CustomerReports(f.store, { deviceReporting: f.reporting }, { now: f.now });
  reports.notifications = { safeConfig: () => ({ destinations: [] }) };
  const managed = reports.manage(f.tenant.id).applications;
  assert.deepEqual(
    new Set(managed.map((app) => app.appId)),
    new Set([production.appId, pilot.appId]),
  );
  const result = reports.report(f.tenant.id);
  assert.deepEqual(
    new Set(result.apps.map((app) => app.appId)),
    new Set([production.appId, pilot.appId]),
  );
  assert.equal(result.totals.overdue, 0);
});

test('App reports, Customer reports and Risk insight agree on deployment line versions', (t) => {
  const f = serverFixture(t);
  const { store, tenant, reporting, at, now } = f;
  const reports = new CustomerReports(store, { deviceReporting: reporting }, { now });
  reports.notifications = { safeConfig: () => ({ destinations: [] }) };
  const risk = new RiskInsight(store, { now });
  const recipe = f.recipe('editor', 'Code Editor');
  const fallbackRecipe = f.recipe('tool', 'Example Tool');
  const old = f.pub(recipe.id, '1.0', -30 * day);
  const retired = f.pub(recipe.id, '2.0', -25 * day, {
    assignmentsInheritedAt: at(-24 * day),
    assignmentsRetiredAt: at(-10 * day),
  });
  const production = f.pub(recipe.id, '3.0', -20 * day);
  const pilot = f.pub(recipe.id, '4.0', -12 * day);
  const staged = f.pub(recipe.id, '5.0', -day);
  const updated = f.pub(recipe.id, '6.0', -2 * day, { updatesOnly: true });
  const deleted = f.pub(recipe.id, '7.0', -8 * day);
  const returned = f.pub(recipe.id, '8.0', -7 * day);
  const recovered404 = f.pub(recipe.id, '9.0', -24 * day, {
    assignmentsInheritedAt: at(-23 * day),
  });
  const newer404 = f.pub(recipe.id, '10.0', -5 * day);
  const rosterMissing = f.pub(recipe.id, '11.0', -5 * day);
  const pendingRemoval = f.pub(recipe.id, '12.0', -22 * day);
  const previousFallback = f.pub(fallbackRecipe.id, '13.0', -23 * day);
  const newestFallback = f.pub(fallbackRecipe.id, '14.0', -21 * day, {
    assignmentsInheritedAt: at(-20 * day),
    assignmentsRetiredAt: at(-9 * day),
  });
  const linked = store.put('deploymentLink', {
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: recipe.id,
    version: '15.0',
    appId: randomUUID(),
    createdAt: at(-28 * day),
    updatesOnly: false,
  });
  const standalone = { appId: randomUUID(), version: '16.0' };

  for (const [pub, name] of [
    [production, 'Production'],
    [pilot, 'Pilot'],
  ]) {
    store.put('rollout', {
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      recipeId: recipe.id,
      appId: pub.appId,
      version: pub.version,
      createdAt: pub.createdAt,
      rings: [{ name, status: 'assigned', assignedAt: at(-8 * day) }],
    });
  }
  for (const [pub, status] of [
    [deleted, 'deleted'],
    [pendingRemoval, 'pending'],
  ]) {
    store.put('appRemoval', {
      id: tenant.id + ':' + pub.appId,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId: pub.appId,
      status,
      ...(status === 'deleted' ? { deletedAt: at(-2 * day) } : {}),
    });
  }
  store.put('deploymentReportRetention', {
    id: key(tenant, returned.appId),
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: returned.appId,
    source: 'inventory',
    firstCheckedAt: at(-3 * day),
    goneAt: at(-3 * day),
    confirmedAt: at(-2 * day),
  });

  const cases = [
    [old, 'superseded', false],
    [retired, 'superseded', undefined],
    [production, 'current', undefined],
    [pilot, 'current', undefined],
    [staged, 'unassigned', false],
    [updated, 'current', true],
    [deleted, 'removed', undefined],
    [returned, 'removed', undefined],
    [recovered404, 'current', undefined],
    [newer404, 'removed', false],
    [rosterMissing, 'unassigned', undefined],
    [pendingRemoval, 'superseded', false],
    [previousFallback, 'superseded', false],
    [newestFallback, 'current', false],
    [linked, 'superseded', false],
    [standalone, 'current', false],
  ];
  const inventoryApps = [];
  for (const [app, status, assigned] of cases) {
    const name =
      app === standalone
        ? 'Standalone Tool'
        : app.recipeId === fallbackRecipe.id
          ? fallbackRecipe.name
          : recipe.name;
    const origin =
      app === linked ? 'Linked existing app' : app === standalone ? 'Intune' : 'Packaged here';
    const missing = app === recovered404 || app === newer404;
    f.report(app.appId, name + ' ' + app.version, {
      recipeId: app.recipeId,
      requiredVersion: app.version,
      origin,
      appStatus: missing ? 'missing' : 'available',
      collectedAt:
        app === newer404
          ? at(-hour)
          : app === returned || app === rosterMissing || app === deleted
            ? at(-5 * day)
            : at(-3 * hour),
    });
    if ((status !== 'removed' && app !== rosterMissing) || app === newer404)
      inventoryApps.push({
        id: app.appId,
        name,
        version: app.version,
        recipeId: app.recipeId,
        origin,
        updatesOnly: app.updatesOnly,
        assignmentKnown: assigned !== undefined,
        assigned,
      });
  }
  f.inventory([], {
    apps: inventoryApps,
    checkedAt: at(-2 * hour),
    startedAt: at(-2 * hour - 1000),
  });

  const verify = (expected, anchor) => {
    const dashboard = reporting.dashboard(tenant.id);
    const byId = new Map(dashboard.apps.map((app) => [app.appId, app]));
    const lines = reports.reportLines(tenant, store.all('deploymentTelemetry', tenant.id), now());
    const reportIds = new Set(reports.report(tenant.id).apps.map((app) => app.appId));
    const managedIds = new Set(reports.manage(tenant.id).applications.map((app) => app.appId));
    const { context } = uiContext(dashboard);
    const shown = new Set(renderedRowIds(vm.runInContext('deviceReportingView()', context)));
    vm.runInContext('reportingViewState().showPrevious = true', context);
    const shownWithPrevious = new Set(
      renderedRowIds(vm.runInContext('deviceReportingView()', context)),
    );
    const view = risk.view(tenant.id);
    const riskCurrent = new Set(view.findings.map((row) => row.version));
    const riskPrevious = new Set(view.previousFindings.map((row) => row.version));
    for (const [app, status] of expected) {
      const label = app.version + ' ' + status;
      assert.equal(byId.get(app.appId).versionStatus, status, 'App reports ' + label);
      assert.equal(shown.has(app.appId), status === 'current', 'App reports defaults ' + label);
      assert.equal(
        shownWithPrevious.has(app.appId),
        status !== 'removed',
        'App reports with previous ' + label,
      );
      assert.equal(
        lines(app.appId).versionStatus,
        status,
        'Customer report classification ' + label,
      );
      assert.equal(reportIds.has(app.appId), status === 'current', 'Customer report ' + label);
      assert.equal(
        managedIds.has(app.appId),
        status === 'current',
        'Customer report scope ' + label,
      );
      assert.equal(riskCurrent.has(app.version), status === 'current', 'Risk findings ' + label);
      assert.equal(
        riskPrevious.has(app.version),
        status === 'superseded',
        'Risk previous ' + label,
      );
    }
    assert.equal(byId.get(linked.appId).supersededBy.appId, anchor.appId);
    assert.equal(byId.get(staged.appId).supersededBy, null);
    assert.equal(byId.get(staged.appId).lineCurrent.appId, anchor.appId);
    assert.equal(byId.get(updated.appId).deploymentPurpose, 'update');
    assert.equal(byId.get(updated.appId).lineCurrent, null);
    assert.equal(reporting.detail(tenant.id, staged.appId).lineCurrent.appId, anchor.appId);
  };

  verify(cases, pilot);
  f.report(returned.appId, recipe.name + ' ' + returned.version, {
    recipeId: recipe.id,
    requiredVersion: returned.version,
    collectedAt: at(-hour),
    assignments: {
      complete: true,
      rows: [
        {
          intent: 'required',
          target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
        },
      ],
    },
  });
  verify(
    cases.map(([app, status]) => [app, app === returned ? 'current' : status]),
    returned,
  );
});

test('a partial untrusted roster leaves all saved versions visible', (t) => {
  const f = serverFixture(t);
  const versions = ['1.0', '2.0', '3.0', '4.0'].map((version) => {
    const recipe = f.recipe('profile-' + version, 'Tool ' + version);
    const pub = f.pub(recipe.id, version, -7 * day);
    f.report(pub.appId, recipe.name, { recipeId: recipe.id, requiredVersion: version });
    return pub;
  });
  f.inventory([[versions[0].appId, true]]);
  f.reporting.reportRetention.tick();

  const dashboard = f.reporting.dashboard(f.tenant.id);
  assert.equal(dashboard.retentionHold, true);
  assert.equal(f.store.all('deploymentReportRetention', f.tenant.id).length, 0);
  assert.ok(dashboard.apps.every((app) => app.versionStatus === 'current'));
  const { context } = uiContext(dashboard);
  assert.deepEqual(
    new Set(renderedRowIds(vm.runInContext('deviceReportingView()', context))),
    new Set(versions.map((pub) => pub.appId)),
  );
  const reports = new CustomerReports(f.store, { deviceReporting: f.reporting }, { now: f.now });
  assert.equal(reports.report(f.tenant.id).apps.length, 4);
  const risk = new RiskInsight(f.store, { now: f.now });
  assert.deepEqual(
    new Set(risk.view(f.tenant.id).findings.map((row) => row.version)),
    new Set(versions.map((pub) => pub.version)),
  );
});

test('roster absence hides an app only after confirmation and until newer presence', (t) => {
  const f = serverFixture(t);
  const recipe = f.recipe('editor', 'Code Editor');
  const current = f.pub(recipe.id, '2.0', -2 * day);
  const missing = f.pub(recipe.id, '1.0', -6 * day, {
    assignmentsInheritedAt: f.at(-5 * day),
  });
  f.report(missing.appId, recipe.name, { recipeId: recipe.id, requiredVersion: missing.version });
  const marker = () => f.reporting.reportRetention.marker(f.tenant, missing.appId);
  const expectStatus = (expected) => {
    const dashboard = f.reporting.dashboard(f.tenant.id);
    assert.equal(dashboard.apps[0].versionStatus, expected);
    const { context } = uiContext(dashboard);
    for (const previous of [false, true]) {
      context._previous = previous;
      const markup = vm.runInContext(
        'reportingViewState().showPrevious = _previous; deviceReportingView()',
        context,
      );
      assert.equal(renderedRowIds(markup).includes(missing.appId), expected !== 'removed');
    }
  };

  f.inventory([[current.appId, true]]);
  assert.equal(marker(), null);
  expectStatus('current');
  f.reporting.reportRetention.tick();
  assert.ok(marker().firstCheckedAt);
  assert.equal(marker().confirmedAt, undefined);
  expectStatus('current');

  f.advance(day);
  f.inventory([[current.appId, true]]);
  f.reporting.reportRetention.tick();
  assert.ok(marker().confirmedAt);
  expectStatus('removed');
  f.advance(2 * day);
  expectStatus('removed');

  f.inventory([
    [current.appId, true],
    [missing.appId, true],
  ]);
  assert.ok(marker().confirmedAt);
  expectStatus('current');
});

test('reporting and risk ignore legacy bindings and removals from before a directory change', (t) => {
  const f = serverFixture(t);
  const { store, now, at } = f;
  const tenant = store.put('tenant', {
    ...f.tenant,
    directoryId: 'dir-new',
    directoryChangedAt: at(-3 * day),
  });
  const recipe = f.recipe('editor', 'Code Editor');
  const legacy = f.pub(recipe.id, '1.0', -10 * day, {
    directoryId: undefined,
    assignmentsInheritedAt: at(-9 * day),
  });
  const linked = store.put('deploymentLink', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    appId: randomUUID(),
    version: '2.0',
    createdAt: at(-8 * day),
  });
  const current = f.pub(recipe.id, '3.0', -day, { directoryId: tenant.directoryId });
  store.put('appRemoval', {
    id: tenant.id + ':' + current.appId,
    tenantId: tenant.id,
    appId: current.appId,
    status: 'deleted',
    requestedAt: at(-7 * day),
  });
  f.report(legacy.appId, 'Previous directory report', {
    requiredVersion: legacy.version,
    collectedAt: at(-4 * day),
  });
  f.report(current.appId, 'Current directory report', {
    directoryId: tenant.directoryId,
    requiredVersion: current.version,
  });
  store.put('deploymentReportSchedule', {
    id: key(tenant, legacy.appId),
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: legacy.appId,
  });

  const { members } = classifyDeploymentVersions(store, tenant, now());
  assert.deepEqual([...members.keys()], [current.appId]);
  const dashboard = f.reporting.dashboard(tenant.id);
  assert.deepEqual(
    dashboard.apps.map((app) => [app.appId, app.versionStatus]),
    [[current.appId, 'current']],
  );
  assert.equal(dashboard.schedules[0].name, undefined);
  const reports = new CustomerReports(store, { deviceReporting: f.reporting }, { now });
  assert.deepEqual(
    reports.report(tenant.id).apps.map((app) => app.appId),
    [current.appId],
  );
  const risk = new RiskInsight(store, { now });
  assert.deepEqual(
    risk.observations(tenant.id, { includePrevious: true }).map((row) => row.version),
    ['3.0'],
  );
  assert.deepEqual(
    risk.products(tenant.id).map((row) => row.recipes),
    [[recipe.id]],
  );
  assert.deepEqual(
    risk.findings(tenant.id, { includePrevious: true }).map((row) => row.version),
    ['3.0'],
  );
  assert.ok(!members.has(linked.appId));
});

test('real and legacy app removals respect directory reconnection in every report', async (t) => {
  const f = serverFixture(t);
  const { store, now, at } = f;
  const tenant = store.put('tenant', { ...f.tenant, directoryChangedAt: at(-3 * day) });
  const targets = [
    'Before reconnect',
    'After reconnect',
    'Delete now',
    'Pending now',
    'Inventory link',
  ].map((name, i) => {
    const recipe = f.recipe('profile-' + i, name);
    const pub =
      i === 4
        ? { appId: randomUUID(), recipeId: recipe.id, version: String(i + 1) }
        : f.pub(recipe.id, String(i + 1), -5 * day);
    f.report(pub.appId, name, {
      recipeId: recipe.id,
      requiredVersion: pub.version,
      collectedAt: at(-4 * day),
    });
    return pub;
  });
  const [before, after, deleted, pending, linked] = targets;
  for (const [pub, status, requestedAt, deletedAt] of [
    [before, 'deleted', at(-5 * day), at(-4 * day)],
    [after, 'deleted', at(-2 * day), at(-day)],
    [pending, 'uncertain', at(-day), undefined],
  ])
    store.put('appRemoval', {
      id: tenant.id + ':' + pub.appId,
      tenantId: tenant.id,
      appId: pub.appId,
      status,
      requestedAt,
      deletedAt,
    });
  const graph = {
    async request(_tenant, _path, method, _body, options) {
      if (method === 'DELETE') {
        options.beforeWrite();
        const hold = store.get('appRemoval', tenant.id + ':' + deleted.appId, tenant.id);
        assert.equal(hold.directoryId, tenant.directoryId);
        assert.equal(hold.status, 'pending');
        return;
      }
      return {
        id: deleted.appId,
        '@odata.type': '#microsoft.graph.win32LobApp',
        displayName: 'Delete now',
      };
    },
    async list() {
      return [];
    },
  };
  const removal = new Removal(store, graph, {}, { idle() {}, locked: false, now });
  const preview = await removal.preview(tenant, deleted.appId);
  await removal.remove(
    tenant,
    deleted.appId,
    { revision: preview.revision, confirmAppId: deleted.appId },
    'operator',
  );
  const saved = store.get('appRemoval', tenant.id + ':' + deleted.appId, tenant.id);
  assert.equal(saved.directoryId, tenant.directoryId);
  assert.equal(saved.status, 'deleted');
  assert.equal(saved.createdAt, undefined);
  const scheduled = [...reportingDeploymentLines(store, tenant).values()].flat();
  assert.ok(scheduled.some((pub) => pub.appId === before.appId));
  assert.ok(!scheduled.some((pub) => pub.appId === pending.appId));

  f.inventory([], {
    apps: [
      {
        id: linked.appId,
        recipeId: linked.recipeId,
        origin: 'Linked existing app',
        name: 'Inventory link',
        version: linked.version,
        assignmentKnown: true,
        assigned: true,
      },
    ],
  });
  const { members } = classifyDeploymentVersions(store, tenant, now());
  assert.equal(members.get(linked.appId)?.binding.directoryId, tenant.directoryId);
  const dashboard = f.reporting.dashboard(tenant.id);
  assert.deepEqual(
    new Set(dashboard.apps.filter((row) => row.isCurrent).map((row) => row.appId)),
    new Set([before.appId, pending.appId, linked.appId]),
  );
  const reports = new CustomerReports(store, { deviceReporting: f.reporting }, { now });
  assert.deepEqual(
    new Set(reports.report(tenant.id).apps.map((app) => app.appId)),
    new Set([before.appId, pending.appId, linked.appId]),
  );
  const risk = new RiskInsight(store, { now });
  const findings = risk.findings(tenant.id, { includePrevious: true });
  assert.deepEqual(
    new Set(findings.flatMap((row) => (row.version ? [row.version] : []))),
    new Set([before.version, pending.version, linked.version]),
  );
});

test('unreported publications follow only a fresh trusted roster and never acquire retention markers', (t) => {
  const f = serverFixture(t);
  const { store, tenant, reporting, at, now } = f;
  const publications = ['1.0', '2.0', '3.0', '4.0'].map((version) => {
    const recipe = f.recipe('profile-' + version, 'Tool ' + version);
    return f.pub(recipe.id, version, -7 * day);
  });
  const [unreported, ...peers] = publications;
  const reports = new CustomerReports(store, { deviceReporting: reporting }, { now });
  const risk = new RiskInsight(store, { now });
  const expectStatus = (expected, hasRetentionRecord = false) => {
    const app = reporting.detail(tenant.id, unreported.appId);
    assert.equal(app.versionStatus, expected);
    if (!hasRetentionRecord) {
      assert.equal(app.reportKeptUntil, undefined);
      assert.equal(app.reportRetentionBlocker, undefined);
    }
    assert.equal(reports.reportLines(tenant, [], now())(unreported.appId).versionStatus, expected);
    const riskVersions = risk
      .findings(tenant.id, { includePrevious: true })
      .map((row) => row.version);
    assert.equal(riskVersions.includes(unreported.version), expected === 'current');
  };
  const show = (publications, extra) =>
    f.inventory(
      publications.map((pub) => [pub.appId, true]),
      extra,
    );

  show(peers.slice(0, 1));
  assert.equal(reporting.dashboard(tenant.id).retentionHold, true);
  expectStatus('current');
  show(peers, { complete: false });
  expectStatus('current');

  show(peers);
  assert.equal(reporting.dashboard(tenant.id).retentionHold, false);
  expectStatus('removed');
  reporting.reportRetention.tick();
  f.advance(day);
  show(peers);
  reporting.reportRetention.tick();
  expectStatus('removed');
  assert.equal(reporting.reportRetention.marker(tenant, unreported.appId), null);
  assert.deepEqual(store.get('publication', unreported.id, tenant.id), unreported);

  const id = key(tenant, unreported.appId);
  store.put('deploymentReportSchedule', {
    id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: unreported.appId,
    enabled: false,
  });
  expectStatus('current');
  store.remove('deploymentReportSchedule', id);
  store.put('deploymentReportRetention', {
    id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: unreported.appId,
    source: 'inventory',
    goneAt: at(),
    firstCheckedAt: at(),
  });
  expectStatus('current', true);
  store.remove('deploymentReportRetention', id);

  f.advance(2 * day);
  expectStatus('current');
  show(peers);
  expectStatus('removed');
  f.advance(hour);
  show(publications);
  expectStatus('current');
});

test('Risk insight reads deployment version states once per view', (t) => {
  const f = serverFixture(t);
  const recipe = f.recipe('editor', 'Code Editor');
  f.pub(recipe.id, '1.0', -day);
  const risk = new RiskInsight(f.store, { now: f.now });
  const classification = t.mock.method(risk, 'deploymentVersionStates');

  const view = risk.view(f.tenant.id, { includePrevious: true });

  assert.deepEqual(
    view.products.map((row) => row.versions),
    [['1.0']],
  );
  assert.equal(view.findings[0].version, '1.0');
  assert.equal(classification.mock.callCount(), 1);
});

test('server classifies current, superseded, removed and separate Installation/Update-only lines', (t) => {
  const f = serverFixture(t);
  f.recipe('vscode', 'Visual Studio Code');

  // Installation line: 1.141.0 superseded by 1.142.0 (assigned), 1.140.0 deleted by cleanup.
  const installCleaned = f.pub('vscode', '1.140.0', -60 * day, { deletedAt: f.at(-10 * day) });
  const installOld = f.pub('vscode', '1.141.0', -30 * day);
  const installCurrent = f.pub('vscode', '1.142.0', -2 * day);

  // Update-only line of the SAME recipe: 1.141.1 is superseded by 1.142.0 (Update), still in Intune.
  const updateOld = f.pub('vscode', '1.141.1', -45 * day, { updatesOnly: true });
  const updateCurrent = f.pub('vscode', '1.142.0', -2 * day, { updatesOnly: true });

  // External unmanaged Intune app (no publication) remains current.
  const externalAppId = randomUUID();

  f.report(installCleaned.appId, 'Visual Studio Code 1.140.0 [x64]', {
    requiredVersion: '1.140.0',
    collectedAt: f.at(-40 * day),
  });
  f.report(installOld.appId, 'Visual Studio Code 1.141.0 [x64]', {
    requiredVersion: '1.141.0',
    collectedAt: f.at(-20 * day),
  });
  f.report(installCurrent.appId, 'Visual Studio Code 1.142.0 [x64]', {
    requiredVersion: '1.142.0',
    collectedAt: f.at(-hour),
  });
  f.report(updateOld.appId, 'Visual Studio Code 1.141.1 [x64] (Update)', {
    requiredVersion: '1.141.1',
    collectedAt: f.at(-35 * day),
  });
  f.report(updateCurrent.appId, 'Visual Studio Code 1.142.0 [x64] (Update)', {
    requiredVersion: '1.142.0',
    collectedAt: f.at(-hour),
  });
  f.report(externalAppId, 'External Intune Tool', {
    origin: 'Intune',
    requiredVersion: '3.0',
    collectedAt: f.at(-hour),
  });

  f.inventory([
    [installOld.appId, false],
    [installCurrent.appId, true],
    [updateOld.appId, false],
    [updateCurrent.appId, true],
    [externalAppId, true],
  ]);

  const dashboard = f.reporting.dashboard(f.tenant.id);
  const byId = new Map(dashboard.apps.map((app) => [app.appId, app]));

  // Backward-compatible: list API still returns every saved report with added classification fields.
  assert.equal(dashboard.apps.length, 6);

  assert.equal(byId.get(installCurrent.appId).versionStatus, 'current');
  assert.equal(byId.get(installCurrent.appId).isCurrent, true);
  assert.equal(byId.get(installCurrent.appId).removedFromIntune, false);
  assert.equal(byId.get(installCurrent.appId).deploymentPurpose, 'install');
  assert.equal(byId.get(installCurrent.appId).supersededBy, null);

  assert.equal(byId.get(installOld.appId).versionStatus, 'superseded');
  assert.equal(byId.get(installOld.appId).isCurrent, false);
  assert.equal(byId.get(installOld.appId).removedFromIntune, false);
  assert.equal(byId.get(installOld.appId).deploymentPurpose, 'install');
  assert.deepEqual(byId.get(installOld.appId).supersededBy, {
    appId: installCurrent.appId,
    version: '1.142.0',
    name: 'Visual Studio Code 1.142.0 [x64]',
  });

  assert.equal(byId.get(installCleaned.appId).versionStatus, 'removed');
  assert.equal(byId.get(installCleaned.appId).isCurrent, false);
  assert.equal(byId.get(installCleaned.appId).removedFromIntune, true);
  assert.equal(byId.get(installCleaned.appId).supersededBy, null);

  assert.equal(byId.get(updateCurrent.appId).versionStatus, 'current');
  assert.equal(byId.get(updateCurrent.appId).deploymentPurpose, 'update');

  assert.equal(byId.get(updateOld.appId).versionStatus, 'superseded');
  assert.equal(byId.get(updateOld.appId).deploymentPurpose, 'update');
  assert.deepEqual(byId.get(updateOld.appId).supersededBy, {
    appId: updateCurrent.appId,
    version: '1.142.0',
    name: 'Visual Studio Code 1.142.0 [x64] (Update)',
  });

  assert.equal(byId.get(externalAppId).versionStatus, 'current');
  assert.equal(byId.get(externalAppId).isCurrent, true);
  assert.equal(byId.get(externalAppId).deploymentPurpose, null);

  // Detail endpoint carries the same supersession metadata.
  const detailOld = f.reporting.detail(f.tenant.id, updateOld.appId);
  assert.equal(detailOld.versionStatus, 'superseded');
  assert.equal(detailOld.supersededBy.version, '1.142.0');
  const detailRemoved = f.reporting.detail(f.tenant.id, installCleaned.appId);
  assert.equal(detailRemoved.versionStatus, 'removed');
  assert.equal(detailRemoved.removedFromIntune, true);
});

test('assignment holder is current even when a newer unassigned version exists on the same line', (t) => {
  const f = serverFixture(t);
  f.recipe('browser', 'Example Browser');

  const oldest = f.pub('browser', '1.0.0', -20 * day);
  const holder = f.pub('browser', '1.1.0', -10 * day);
  const newerUnassigned = f.pub('browser', '1.2.0', -day);

  f.report(oldest.appId, 'Example Browser 1.0.0', {
    requiredVersion: '1.0.0',
    collectedAt: f.at(-15 * day),
  });
  f.report(holder.appId, 'Example Browser 1.1.0', {
    requiredVersion: '1.1.0',
    collectedAt: f.at(-hour),
    devices: {
      complete: true,
      rows: [{ deviceId: 'dev-1', state: 'failed', reportedAt: f.at(-hour) }],
    },
  });
  f.report(newerUnassigned.appId, 'Example Browser 1.2.0', {
    requiredVersion: '1.2.0',
    collectedAt: f.at(-hour),
    devices: { complete: true, rows: [] },
  });

  f.inventory([
    [oldest.appId, false],
    [holder.appId, true],
    [newerUnassigned.appId, false],
  ]);

  const byId = new Map(f.reporting.dashboard(f.tenant.id).apps.map((app) => [app.appId, app]));

  assert.equal(byId.get(holder.appId).versionStatus, 'current');
  assert.equal(byId.get(holder.appId).isCurrent, true);
  assert.equal(byId.get(holder.appId).supersededBy, null);

  assert.equal(byId.get(oldest.appId).versionStatus, 'superseded');
  assert.equal(byId.get(oldest.appId).isCurrent, false);
  assert.equal(byId.get(oldest.appId).supersededBy.appId, holder.appId);
  assert.equal(byId.get(oldest.appId).supersededBy.version, '1.1.0');

  // Newer unassigned upload is not current and is not falsely labelled as superseded by an older version.
  assert.equal(byId.get(newerUnassigned.appId).versionStatus, 'unassigned');
  assert.equal(byId.get(newerUnassigned.appId).isCurrent, false);
  assert.equal(byId.get(newerUnassigned.appId).supersededBy, null);
  assert.equal(byId.get(newerUnassigned.appId).lineCurrent.appId, holder.appId);
  assert.equal(byId.get(newerUnassigned.appId).lineCurrent.version, '1.1.0');

  // When live inventory is stale, local inherited assignment evidence still identifies the holder.
  f.store.put('publication', {
    ...holder,
    assignmentsInheritedAt: f.at(-9 * day),
    inheritedAssignmentCount: 2,
  });
  f.inventory(
    [
      [oldest.appId, false],
      [holder.appId, true],
      [newerUnassigned.appId, false],
    ],
    { checkedAt: f.at(-5 * day), startedAt: f.at(-5 * day) },
  );
  const fallbackById = new Map(
    f.reporting.dashboard(f.tenant.id).apps.map((app) => [app.appId, app]),
  );
  assert.equal(fallbackById.get(holder.appId).versionStatus, 'current');
  assert.equal(fallbackById.get(oldest.appId).versionStatus, 'superseded');
  assert.equal(fallbackById.get(newerUnassigned.appId).versionStatus, 'unassigned');
});

test('apps removed via appRemoval, confirmed retention absence, or 404 are marked removed while pending removals stay visible', (t) => {
  const f = serverFixture(t);
  f.recipe('suite', 'Example Suite');

  const live = f.pub('suite', '2.0', -day);
  const deletedByPolicy = f.pub('suite', '1.0', -15 * day);
  const pendingRemoval = f.pub('suite', '1.5', -10 * day);
  const removedInIntune = f.pub('suite', '0.9', -30 * day);
  const missing404 = randomUUID();

  f.report(live.appId, 'Example Suite 2.0', { requiredVersion: '2.0' });
  f.report(deletedByPolicy.appId, 'Example Suite 1.0', {
    requiredVersion: '1.0',
    collectedAt: f.at(-10 * day),
  });
  f.report(pendingRemoval.appId, 'Example Suite 1.5', {
    requiredVersion: '1.5',
    collectedAt: f.at(-5 * day),
  });
  f.report(removedInIntune.appId, 'Example Suite 0.9', {
    requiredVersion: '0.9',
    collectedAt: f.at(-20 * day),
  });
  f.report(missing404, 'Deleted External App', {
    origin: 'Intune',
    appStatus: 'missing',
    complete: false,
    devices: { complete: false, rows: [] },
  });

  f.store.put('appRemoval', {
    id: `${f.tenant.id}:${deletedByPolicy.appId}`,
    tenantId: f.tenant.id,
    appId: deletedByPolicy.appId,
    status: 'deleted',
    deletedAt: f.at(-2 * day),
  });
  f.store.put('appRemoval', {
    id: `${f.tenant.id}:${pendingRemoval.appId}`,
    tenantId: f.tenant.id,
    appId: pendingRemoval.appId,
    status: 'pending',
    requestedAt: f.at(-hour),
  });

  // Two trusted inventory checks 24h apart confirm absence of removedInIntune.
  f.inventory([
    [live.appId, true],
    [pendingRemoval.appId, false],
  ]);
  f.reporting.reportRetention.tick();
  f.advance(day);
  f.inventory([
    [live.appId, true],
    [pendingRemoval.appId, false],
  ]);
  f.reporting.reportRetention.tick();

  const byId = new Map(f.reporting.dashboard(f.tenant.id).apps.map((app) => [app.appId, app]));
  assert.equal(byId.get(live.appId).versionStatus, 'current');
  assert.equal(byId.get(deletedByPolicy.appId).versionStatus, 'removed');
  assert.equal(byId.get(deletedByPolicy.appId).removedFromIntune, true);
  assert.equal(byId.get(removedInIntune.appId).versionStatus, 'removed');
  assert.equal(byId.get(removedInIntune.appId).removedFromIntune, true);
  assert.equal(byId.get(missing404).versionStatus, 'removed');
  assert.equal(byId.get(missing404).removedFromIntune, true);
  // Pending appRemoval has not completed deletion yet; do not drop it as removed.
  assert.equal(byId.get(pendingRemoval.appId).removedFromIntune, false);
});

test('UI hides superseded and removed apps by default, shows only live superseded versions when toggled, and keeps counts synchronized', (t) => {
  const f = serverFixture(t);
  f.recipe('vscode', 'Visual Studio Code');

  const installCurrent = f.pub('vscode', '1.142.0', -2 * day);
  const installSuperseded = f.pub('vscode', '1.141.0', -30 * day);
  const updateCurrent = f.pub('vscode', '1.142.0', -2 * day, { updatesOnly: true });
  const updateSuperseded = f.pub('vscode', '1.141.1', -40 * day, { updatesOnly: true });
  const removedCleaned = f.pub('vscode', '1.140.0', -60 * day, { deletedAt: f.at(-5 * day) });

  // installCurrent: Fresh, 0 failures
  f.report(installCurrent.appId, 'Visual Studio Code 1.142.0 [x64]', {
    requiredVersion: '1.142.0',
    collectedAt: f.at(-hour),
    devices: {
      complete: true,
      rows: [{ deviceId: 'd1', state: 'installed', reportedAt: f.at(-hour) }],
    },
  });
  // updateCurrent: Stale, 1 failure
  f.report(updateCurrent.appId, 'Visual Studio Code 1.142.0 [x64] (Update)', {
    requiredVersion: '1.142.0',
    collectedAt: f.at(-3 * day),
    devices: {
      complete: true,
      rows: [{ deviceId: 'd2', state: 'failed', reportedAt: f.at(-3 * day) }],
    },
  });
  // installSuperseded: Stale, unassigned (gets assignmentDisposition: 'replaced')
  f.report(installSuperseded.appId, 'Visual Studio Code 1.141.0 [x64]', {
    requiredVersion: '1.141.0',
    collectedAt: f.at(-20 * day),
    devices: {
      complete: true,
      rows: [{ deviceId: 'd3', state: 'failed', reportedAt: f.at(-20 * day) }],
    },
  });
  // updateSuperseded: Stale, assignment still unknown/present (would inflate Stale/Failed/Review if unhidden!)
  f.report(updateSuperseded.appId, 'Visual Studio Code 1.141.1 [x64] (Update)', {
    requiredVersion: '1.141.1',
    collectedAt: f.at(-35 * day),
    devices: {
      complete: true,
      rows: [{ deviceId: 'd4', state: 'failed', reportedAt: f.at(-35 * day) }],
    },
  });
  // removedCleaned: Stale, 1 failure, deletedAt set
  f.report(removedCleaned.appId, 'Visual Studio Code 1.140.0 [x64]', {
    requiredVersion: '1.140.0',
    collectedAt: f.at(-50 * day),
    devices: {
      complete: true,
      rows: [{ deviceId: 'd5', state: 'failed', reportedAt: f.at(-50 * day) }],
    },
  });

  f.inventory([
    [installCurrent.appId, true],
    [installSuperseded.appId, false],
    [updateCurrent.appId, true],
    [updateSuperseded.appId, undefined],
  ]);

  const dashboard = f.reporting.dashboard(f.tenant.id);
  const { context, storage } = uiContext(dashboard);

  // Default mode: only current versions shown (installCurrent + updateCurrent).
  const defaultHtml = vm.runInContext('deviceReportingView()', context);
  assert.deepEqual(
    renderedRowIds(defaultHtml).sort(),
    [installCurrent.appId, updateCurrent.appId].sort(),
  );
  assert.deepEqual(shownFigures(defaultHtml), { installed: 1, failed: 1 });
  assert.match(defaultHtml, /1 application · 2 previous versions hidden/);
  // No wall of per-row visible "Open report" / "Delete saved report" buttons — row actions live in popover menu.
  assert.match(defaultHtml, /class="table-link report-app-link"/);
  assert.match(defaultHtml, /data-report-menu-trigger/);

  // Toggle "Show previous versions" ON and persist to localStorage.
  vm.runInContext(
    `reportingViewState().showPrevious = true; saveReportingShowPrevious(true);`,
    context,
  );
  assert.equal(storage.get('factory-reporting-show-previous'), 'true');

  const previousHtml = vm.runInContext('deviceReportingView()', context);
  assert.deepEqual(
    renderedRowIds(previousHtml).sort(),
    [
      installCurrent.appId,
      installSuperseded.appId,
      updateCurrent.appId,
      updateSuperseded.appId,
    ].sort(),
  );
  // Removed app stays hidden even when "Show previous versions" is checked.
  assert.ok(!renderedRowIds(previousHtml).includes(removedCleaned.appId));
  assert.match(previousHtml, new RegExp(`#reporting\\?appId=${removedCleaned.appId}`));
  // Superseded rows are labelled with what superseded them.
  assert.match(previousHtml, /Superseded by 1\.142\.0/);
  assert.match(previousHtml, /class="is-superseded"/);
  // The figures at the top stay those of the current versions, and the list says so.
  assert.deepEqual(shownFigures(previousHtml), shownFigures(defaultHtml));
  assert.match(previousHtml, /Previous versions · not counted above/);

  // Preference reloads in a fresh browser view from localStorage, and survives throwing localStorage.
  const reloaded = uiContext(dashboard, { storage });
  assert.equal(vm.runInContext('reportingViewState().showPrevious', reloaded.context), true);
  const safe = uiContext(dashboard, { throwingStorage: true });
  assert.equal(vm.runInContext('reportingViewState().showPrevious', safe.context), false);
  assert.doesNotThrow(() => vm.runInContext('saveReportingShowPrevious(true)', safe.context));
});

test('UI hides action menus for viewers, labels supersession in report modal, and resolves schedule names', (t) => {
  const f = serverFixture(t);
  f.recipe('editor', 'Code Editor');
  const oldPub = f.pub('editor', '1.0', -10 * day);
  const curPub = f.pub('editor', '2.0', -day);
  f.report(oldPub.appId, 'Code Editor 1.0', {
    requiredVersion: '1.0',
    collectedAt: f.at(-5 * day),
  });
  f.report(curPub.appId, 'Code Editor 2.0', { requiredVersion: '2.0', collectedAt: f.at(-hour) });
  f.store.put('deploymentReportSchedule', {
    id: key(f.tenant, curPub.appId),
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: curPub.appId,
    enabled: true,
    intervalHours: 12,
  });
  f.inventory([
    [oldPub.appId, false],
    [curPub.appId, true],
  ]);

  const dashboard = f.reporting.dashboard(f.tenant.id);
  assert.equal(dashboard.schedules[0].name, 'Code Editor 2.0');

  const viewer = uiContext(dashboard, { role: 'viewer' });
  const viewerHtml = vm.runInContext('deviceReportingView()', viewer.context);
  assert.match(viewerHtml, /Code Editor 2\.0/);
  assert.doesNotMatch(viewerHtml, /data-report-menu-trigger|report-delete|device-report-collect/);

  // Report detail modal displays supersession chip and renders schedule with app name.
  assert.match(viewerHtml, /<strong>Code Editor 2\.0<\/strong>/);
  const detail = f.reporting.detail(f.tenant.id, oldPub.appId);
  viewer.context._detail = detail;
  const modalHtml = vm.runInContext(
    `reportDetailMarkup(_detail, _detail.appId, false)`,
    viewer.context,
  );
  assert.match(modalHtml, /Superseded by 2\.0/);

  // Local workspace and disconnected customer show clear notices without rendering broken controls.
  const localView = uiContext(null, { tenantId: 'local', directoryId: '' });
  assert.match(
    vm.runInContext('deviceReportingView()', localView.context),
    /Select a connected customer/,
  );
  const disconnected = uiContext(null, { tenantId: 'customer-a', directoryId: '' });
  assert.match(
    vm.runInContext('deviceReportingView()', disconnected.context),
    /Connect this customer to Intune/,
  );
});

test('Show previous versions is kept, and the figures lead to exactly the applications they count', (t) => {
  const f = serverFixture(t);
  f.recipe('agent', 'Example Agent');
  const older = f.pub('agent', '1.0', -20 * day);
  const current = f.pub('agent', '2.0', -day);
  f.report(older.appId, 'Example Agent 1.0', {
    requiredVersion: '1.0',
    collectedAt: f.at(-10 * day),
    devices: {
      complete: true,
      rows: [{ deviceId: 'd1', state: 'failed', reportedAt: f.at(-10 * day) }],
    },
  });
  f.report(current.appId, 'Example Agent 2.0', {
    requiredVersion: '2.0',
    collectedAt: f.at(-hour),
    devices: {
      complete: true,
      rows: [{ deviceId: 'd2', state: 'installed', reportedAt: f.at(-hour) }],
    },
  });
  f.inventory([
    [older.appId, false],
    [current.appId, true],
  ]);

  const dashboard = f.reporting.dashboard(f.tenant.id);
  const { context, storage } = uiContext(dashboard);
  const listeners = new Map(),
    drawn = [],
    node = (id) => ({ addEventListener: (event, handler) => listeners.set(id + event, handler) });
  Object.assign(context, {
    page: 'reporting',
    $: node,
    drawn,
    document: { activeElement: null },
    lastFullRefresh: { at: 0 },
  });
  vm.runInContext(
    `drawReporting = (focus) => drawn.push(focus); bindReportMenus = () => {};
     deviceReportingRefresh = lastFullRefresh; bindDeviceReporting()`,
    context,
  );
  for (const checked of [true, false]) {
    listeners.get('#reporting-show-previouschange')({ target: { checked } });
    assert.equal(storage.get('factory-reporting-show-previous'), String(checked));
    assert.equal(vm.runInContext('reportingViewState().showPrevious', context), checked);
    const html = vm.runInContext('deviceReportingView()', context);
    assert.equal(renderedRowIds(html).includes(older.appId), checked);
    assert.deepEqual(shownFigures(html), { installed: 1 });
  }
  assert.deepEqual(drawn, ['#reporting-show-previous', '#reporting-show-previous']);
});

test('device lookup displays Update waiting instead of Install failed for waiting rows', () => {
  const ctx = vm.createContext({
    esc,
    date: esc,
    consoleLabel: (v) => String(v || ''),
    consoleCount: (n, s, p) => `${n} ${n === 1 ? s : p || s + 's'}`,
    state: { tenant: { name: 'Customer A', directoryId: 'dir-a', connectionStatus: 'connected' } },
  });
  vm.runInContext(uiSource + '\n' + lookupUiSource, ctx);
  ctx._data = {
    device: { id: 'dev-1', name: 'PC-01', operatingSystem: 'Windows' },
    appOutcomes: [
      {
        appId: 'app-1',
        name: 'Example App',
        version: '2.0',
        collectedAt: '2026-12-07T07:00:00Z',
        complete: true,
        rows: [
          {
            state: 'failed',
            waiting: true,
            freshness: 'fresh',
            detail: 'Application is running',
            errorHex: '0x00000652',
          },
        ],
        waiting: { durationMs: 3600000, reason: 'Application is open' },
      },
    ],
    remediationEvidence: null,
    software: { available: true, items: [] },
  };
  const html = vm.runInContext('deviceLookupResults(_data, false)', ctx);
  assert.match(html, /Update waiting/);
  assert.doesNotMatch(html, /Install failed/);
});
