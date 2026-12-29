import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { deviceFigures } from '../server/reporting-summary.js';
import { consoleBadgeSource, consoleFormatSource, browserDeclarations } from './browser-source.js';

const read = (name) => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
function setup(role = 'admin') {
  const context = vm.createContext({
    tenantId: 'customer',
    page: 'application/recipe/devices',
    currentUser: { role },
    state: {
      tenant: { name: 'Customer', directoryId: 'directory' },
      recipe: [{ id: 'recipe', name: 'Example <app>' }],
      publication: [
        {
          id: 'pub',
          appId: 'app',
          recipeId: 'recipe',
          version: '2.4',
          createdAt: '2026-10-07T09:00:00Z',
        },
      ],
      group: [
        { id: 'customer:guid', groupId: 'guid', displayName: 'Team <Ops> & "IT"' },
        { id: 'legacy', displayName: 'Legacy group' },
      ],
      deviceStatus: [],
    },
    agoPhrase: () => 'an hour ago',
    date: (value) => value || 'Not yet',
  });
  vm.runInContext(browserDeclarations(read('app.js'), ['esc', 'button', 'empty']), context);
  vm.runInContext(
    consoleBadgeSource + '\n' + consoleFormatSource + read('application-page-ui.js'),
    context,
  );
  for (const file of ['device-reporting-ui.js', 'app-library-ui.js', 'intune-bulk-ui.js'])
    vm.runInContext(read(file), context);
  return context;
}
const installed = (count) => ({ ...deviceFigures([]), reporting: count, installed: count });
/** The report of the only deployment of the application, with its figures. */
const reported = (count) => ({
  requiredVersion: '2.4',
  deploymentPurpose: 'install',
  figures: installed(count),
  applications: [{ id: 'recipe', appIds: ['app'], figures: installed(count) }],
});
const call = (c, name, ...args) => {
  c.args = args;
  return vm.runInContext(`${name}(...args)`, c);
};
function assignments(c, rows) {
  c.rows = rows;
  vm.runInContext("assignmentCache.set('customer:app', { rows, at: Date.now() })", c);
  return call(c, 'applicationAssignments', { id: 'recipe' });
}

test('saved targets resolve Graph groupId before internal id and escape names, exclusions and unresolved identifiers', () => {
  const c = setup();
  assert.equal(call(c, 'assignmentTargetName', { groupId: 'guid' }), 'Team <Ops> & "IT"');
  assert.equal(call(c, 'assignmentTargetName', { groupId: 'legacy' }), 'Legacy group');
  assert.equal(call(c, 'assignmentTargetName', { groupId: 'missing' }), 'missing');
  assert.equal(call(c, 'assignmentTargetName', {}), 'Unknown target');
  assert.equal(call(c, 'assignmentTargetName', null), 'Unknown target');
  const html = assignments(c, [
    {
      intent: 'required',
      target: { groupId: 'guid', '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget' },
    },
    {
      intent: 'available',
      target: { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' },
    },
    {
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
    },
    { intent: 'required', target: { groupId: '<missing>' } },
  ]);
  assert.match(html, /Team &lt;Ops&gt; &amp; &quot;IT&quot;/);
  assert.match(html, /Excluded/);
  assert.match(html, /All Users/);
  assert.match(html, /All Devices/);
  assert.match(html, /&lt;missing&gt;/);
  assert.doesNotMatch(html, /<Ops>|<missing>/);
});

test('saved assignments render actual timing, time zone, notifications, download and restart facts', () => {
  const c = setup();
  const rows = [
    {
      intent: 'required',
      target: { groupId: 'guid' },
      settings: {
        notifications: 'showReboot',
        deliveryOptimizationPriority: 'foreground',
        installTimeSettings: {
          startDateTime: '2026-10-08T09:30:00Z',
          deadlineDateTime: '2026-10-10T17:00:00Z',
          useLocalTime: true,
        },
        restartSettings: {
          gracePeriodInMinutes: 120,
          countdownDisplayBeforeRestartInMinutes: 15,
          restartNotificationSnoozeDurationInMinutes: 30,
        },
      },
    },
  ];
  const table = assignments(c, rows);
  assert.match(table, /data-assignment-delivery="app" data-assignment-index="0"/);
  assert.doesNotMatch(table, /Restart only|120 minutes|<details>/);
  const html = call(c, 'savedAssignmentDelivery', rows[0].settings);
  for (const fact of [
    'Availability',
    '2026-10-08 09:30',
    'Deadline',
    '2026-10-10 17:00',
    'Device local time',
    'Restart only',
    'Foreground',
    '120 minutes',
    '15 minutes',
    '30 minutes',
  ])
    assert.ok(html.includes(fact), fact);
  assert.match(html, /<dl class="flow-facts">/);
  const utc = call(c, 'savedAssignmentDelivery', {
    installTimeSettings: { startDateTime: '2026-10-08T09:30:00Z', useLocalTime: false },
  });
  assert.match(utc, /UTC/);
});

test('missing and unknown saved settings never imply an immediate deadline or disabled restart', () => {
  const c = setup();
  const html = call(c, 'savedAssignmentDelivery', {
    notifications: '<future>',
    installTimeSettings: { startDateTime: 'invalid' },
    restartSettings: { gracePeriodInMinutes: 0 },
  });
  assert.match(html, /Unknown/);
  assert.match(html, /Not specified/);
  assert.match(html, /0 minutes/);
  assert.match(html, /&lt;future&gt;/);
  assert.doesNotMatch(html, /Immediately|Restart disabled|Invalid Date|undefined/);
});

test('application Devices gives writers a direct collection action and viewers saved-report access', () => {
  for (const role of ['admin', 'operator', 'viewer']) {
    const c = setup(role),
      html = call(c, 'applicationDevices', { id: 'recipe' });
    assert.match(html, /data-action="device-report"/);
    assert.equal(html.includes('data-action="device-report-collect"'), role !== 'viewer');
    assert.match(html, /No installation report yet/);
    assert.doesNotMatch(
      html,
      /It is collected automatically|Updated automatically every undefined/,
    );
    assert.doesNotMatch(html, /schedule unknown|Recurring collection for this app/i);
  }
});

test('application Devices retains unavailable counts and only shows known collection, freshness and schedule facts', () => {
  const c = setup();
  c.state.deviceStatus = [
    {
      appId: 'app',
      collectedAt: '2026-10-07T08:00:00Z',
      freshness: 'unknown',
      ...reported(0),
    },
  ];
  c.state.statusAutomation = { enabled: true, intervalHours: 6 };
  let html = call(c, 'applicationDevices', { id: 'recipe' });
  assert.match(html, /No device has reported yet/);
  assert.match(html, /Freshness unknown/i);
  assert.doesNotMatch(html, /null reporting|undefined|NaN|Next collection:.*2026/);
  vm.runInContext(
    "deviceReportingScope = 'customer'; deviceReportingDirectory = 'directory'; deviceReportingDashboard = { apps: [{ appId: 'app', collectedAt: '2026-10-07T08:00:00Z', schedule: { enabled: true, intervalHours: 6, nextRunAt: '2026-10-07T14:00:00Z' }, runs: [{ status: 'running' }] }] }",
    c,
  );
  html = call(c, 'applicationDevices', { id: 'recipe' });
  assert.match(html, /Collecting/);
  assert.match(html, /2026-10-07T14:00:00Z/);
  assert.match(html, /data-action="device-report-collect"[^>]*disabled/);
  c.tenantId = 'other-customer';
  html = call(c, 'applicationDevices', { id: 'recipe' });
  assert.doesNotMatch(html, /2026-10-07T14:00:00Z|Collecting/);
});

test('newer completed compact evidence replaces stale running dashboard status and discards its next-run prediction', () => {
  const c = setup();
  vm.runInContext(
    "deviceReportingScope = 'customer'; deviceReportingDirectory = 'directory'; deviceReportingDashboard = { apps: [{ appId: 'app', collectedAt: '2026-10-07T08:00:00Z', latestRunStatus: 'running', schedule: { enabled: true, intervalHours: 6, nextRunAt: '2026-10-07T09:00:00Z' } }] }",
    c,
  );
  c.state.deviceStatus = [
    {
      appId: 'app',
      collectedAt: '2026-10-07T08:00:00Z',
      complete: true,
      appStatus: 'available',
      freshness: 'fresh',
      ...reported(3),
    },
  ];
  let html = call(c, 'applicationDevices', { id: 'recipe' });
  assert.match(html, /Collecting/);
  assert.match(html, /data-action="device-report-collect"[^>]*disabled/);
  c.state.deviceStatus[0] = {
    ...c.state.deviceStatus[0],
    collectedAt: '2026-10-07T09:05:00Z',
    ...reported(5),
  };
  html = call(c, 'applicationDevices', { id: 'recipe' });
  assert.match(html, /5 of 5 reporting devices installed/);
  assert.match(html, />Complete<\/span>/);
  assert.match(html, /· Fresh</);
  assert.doesNotMatch(
    html,
    /Collecting|data-action="device-report-collect"[^>]*disabled|2026-10-07T09:00:00Z/,
  );
  assert.doesNotMatch(html, /schedule unknown|Recurring collection for this app|Next collection/);
});

test('completed first collection also supersedes a running dashboard with no previous saved report', () => {
  const c = setup();
  vm.runInContext(
    "deviceReportingScope = 'customer'; deviceReportingDirectory = 'directory'; deviceReportingDashboard = { apps: [{ appId: 'app', collectedAt: null, latestRunStatus: 'running' }] }",
    c,
  );
  c.state.deviceStatus = [
    {
      appId: 'app',
      collectedAt: '2026-10-07T09:05:00Z',
      complete: true,
      appStatus: 'available',
      freshness: 'fresh',
      ...reported(0),
    },
  ];
  const html = call(c, 'applicationDevices', { id: 'recipe' });
  assert.match(html, />Complete<\/span>/);
  assert.match(html, /No device has reported yet/);
  assert.doesNotMatch(html, /Collecting|data-action="device-report-collect"[^>]*disabled/);
});

test('unavailable saved device reports keep the known collection time without claiming no collection exists', () => {
  const c = setup();
  c.state.deviceStatus = [
    {
      appId: 'app',
      collectedAt: '2026-10-07T08:00:00Z',
      freshness: 'unknown',
      complete: false,
      appStatus: 'unavailable',
      figures: null,
      applications: [{ id: 'recipe', appIds: ['app'], figures: null }],
    },
  ];
  const html = call(c, 'applicationDevices', { id: 'recipe' });
  assert.match(html, /Unavailable/);
  assert.match(html, /Collected an hour ago/);
  assert.match(html, /Freshness unknown/);
  assert.doesNotMatch(html, /No installation report yet/);
  c.state.deviceStatus[0].freshness = 'fresh';
  assert.doesNotMatch(call(c, 'applicationDevices', { id: 'recipe' }), /· Fresh</);
});

test('report schedule controls distinguish unknown timing from a known disabled schedule', () => {
  const c = setup();
  let html = call(c, 'reportingScheduleFields', {}, true);
  assert.match(html, /Recurring collection · unknown/);
  assert.match(html, /Next collection: Unknown/);
  assert.doesNotMatch(html, /value="24"|undefined|Last result: Not run/);
  html = call(
    c,
    'reportingScheduleFields',
    { schedule: { enabled: true, intervalHours: 6 } },
    true,
  );
  assert.match(html, /Next collection: Unknown/);
  html = call(
    c,
    'reportingScheduleFields',
    { schedule: { enabled: false, intervalHours: 6 } },
    true,
  );
  assert.match(html, /Next collection: Not scheduled/);
});

function formFixture(role = 'admin', response = {}) {
  const c = setup(role),
    requests = [],
    rendered = [],
    nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id))
      nodes.set(id, {
        value: '',
        isConnected: true,
        open: true,
        dataset: {},
        firstElementChild: { isConnected: true },
        classList: { add() {} },
        setAttribute() {},
        focus() {},
        addEventListener() {},
        querySelectorAll: () => [],
      });
    return nodes.get(id);
  };
  Object.assign(c, {
    $: node,
    document: {
      querySelectorAll: () => [],
      querySelector: () => ({ dataset: { reportTab: 'overview' } }),
    },
    modal: (html) => rendered.push(html),
    closeModal() {},
    render() {},
    scoped: async (path, method) => {
      requests.push({ path, method });
      return {
        appId: 'app',
        collectedAt: null,
        source: {},
        history: [],
        schedule: { enabled: false, intervalHours: 24 },
        runs: [],
        devices: { rows: [], complete: false },
        users: { rows: [], complete: false },
        summary: { available: false, counts: null },
        ...response,
      };
    },
  });
  return { c, requests, rendered };
}

test('absent saved report inherits current publication name and version without inventing observations', async () => {
  const f = formFixture();
  await call(f.c, 'deviceReportingForm', 'app');
  assert.deepEqual(f.requests, [{ path: '/deployments/app/reporting', method: 'GET' }]);
  assert.match(f.rendered[1], /Example &lt;app&gt;/);
  assert.match(f.rendered[1], /Version <span class="mono">2.4<\/span>/);
  assert.match(f.rendered[1], /No report yet/);
  assert.doesNotMatch(f.rendered[1], /reporting device|chart-bar/);
});

test('opening a completed saved report clears an obsolete dashboard run without collecting or predicting a schedule', async () => {
  const f = formFixture('admin', {
    collectedAt: '2026-10-07T09:05:00Z',
    complete: true,
    runs: [{ status: 'completed' }],
    schedule: undefined,
    summary: { available: true, counts: { installed: 5 } },
  });
  vm.runInContext(
    `deviceReportingScope = 'customer'; deviceReportingDirectory = 'directory';
     deviceReportingDashboard = {
       limitation: 'Saved observations',
       apps: [
         { appId: 'app', collectedAt: '2026-10-07T08:00:00Z', complete: true, applications: ['saved'], latestRunStatus: 'running', schedule: { enabled: true, nextRunAt: '2026-10-07T09:00:00Z' } },
         { appId: 'other', latestRunStatus: 'completed', schedule: { enabled: true, nextRunAt: '2026-10-07T14:00:00Z' } },
       ],
     };
     deviceReportingRefresh = lastFullRefresh = {};`,
    f.c,
  );
  const otherApp = vm.runInContext('deviceReportingDashboard.apps[1]', f.c);
  const redraws = [];
  f.c.render = () => redraws.push(call(f.c, 'applicationDevices', { id: 'recipe' }));
  await call(f.c, 'deviceReportingForm', 'app');
  assert.deepEqual(f.requests, [{ path: '/deployments/app/reporting', method: 'GET' }]);
  const html = call(f.c, 'applicationDevices', { id: 'recipe' });
  assert.doesNotMatch(
    html,
    /Collecting|data-action="device-report-collect"[^>]*disabled|2026-10-07T09:00:00Z/,
  );
  assert.doesNotMatch(html, /schedule unknown|Recurring collection for this app|Next collection/);
  assert.match(html, />Complete<\/span>/);
  assert.deepEqual(redraws, [html]);
  assert.strictEqual(vm.runInContext('deviceReportingDashboard.apps[1]', f.c), otherApp);
  assert.equal(vm.runInContext('deviceReportingDashboard.limitation', f.c), 'Saved observations');
  // The figures are not patched, and App reports reads all of them again.
  const { collectedAt, applications } = vm.runInContext('deviceReportingDashboard.apps[0]', f.c);
  assert.equal(collectedAt, '2026-10-07T08:00:00Z');
  assert.deepEqual([...applications], ['saved']);
  assert.equal(vm.runInContext('deviceReportingRefresh', f.c), null);
});

test('the Devices tab shows the outcome of the newest collection that a dialog has read', async () => {
  const outcomes = {
    Complete: { complete: true },
    Partial: { complete: false },
    'Timed out': { complete: false, collectionTimedOut: true },
    Unavailable: { complete: false, summary: { available: false } },
    'Last attempt failed': { complete: true, runs: [{ status: 'failed' }] },
  };
  for (const [before, older] of Object.entries(outcomes))
    for (const [after, newer] of Object.entries(outcomes)) {
      const saved = { summary: { available: true }, runs: [{ status: 'completed' }] },
        f = formFixture('admin', { ...saved, collectedAt: '2026-10-07T09:05:00Z', ...newer }),
        row = { appId: 'app', collectedAt: '2026-10-07T08:00:00Z', ...saved, ...older };
      vm.runInContext('(row) => { deviceReportingDashboard = { apps: [row] }; }', f.c)(row);
      vm.runInContext(
        "deviceReportingScope = 'customer'; deviceReportingDirectory = 'directory'",
        f.c,
      );
      const label = () =>
        call(f.c, 'applicationDevices', { id: 'recipe' }).match(
          /Collection: <span[^>]*>([^<]+)</,
        )[1];
      assert.equal(label(), before);
      await call(f.c, 'deviceReportingForm', 'app');
      assert.equal(label(), after, `${before} to ${after}`);
    }
});

test('a run that a dialog has confirmed counts although the figures of the page are older', async () => {
  const f = formFixture('admin', {
    collectedAt: '2026-10-07T09:05:00Z',
    complete: true,
    runs: [
      {
        status: 'running',
        startedAt: '2026-10-07T09:10:00Z',
        leaseUntil: Date.parse('2026-10-07T09:20:00Z'),
      },
    ],
    schedule: { enabled: true, intervalHours: 12 },
  });
  f.c.setTimeout = () => {};
  vm.runInContext(
    "deviceReportingScope = 'customer'; deviceReportingDirectory = 'directory'; deviceReportingDashboard = { apps: [{ appId: 'app', collectedAt: '2026-10-07T08:00:00Z', complete: true }] }",
    f.c,
  );
  f.c.state.deviceStatus = [
    { appId: 'app', collectedAt: '2026-10-07T09:05:00Z', complete: true, ...reported(5) },
  ];
  await call(f.c, 'deviceReportingForm', 'app');
  const html = call(f.c, 'applicationDevices', { id: 'recipe' });
  assert.match(html, /Collecting/);
  assert.match(html, /data-action="device-report-collect"[^>]*disabled/);
  assert.match(html, /every 12 hours/);
});

test('whatever a dialog reads or changes, App reports reads its figures again', async () => {
  const rows = { known: [{ appId: 'app' }], missing: [] };
  for (const [name, apps] of Object.entries(rows)) {
    const f = formFixture('admin', { collectedAt: '2026-10-07T09:05:00Z' }),
      run = (code) => vm.runInContext(code, f.c);
    run('(apps) => { deviceReportingDashboard = { apps }; }')(apps);
    run(`deviceReportingScope = 'customer'; deviceReportingDirectory = 'directory';
      deviceReportingRefresh = lastFullRefresh = {}`);
    await call(f.c, 'deviceReportingForm', 'app');
    assert.equal(run('deviceReportingRefresh'), null, name);
  }
  // A saved schedule and a collection that has ended count even if the next answer fails.
  const f = formFixture('admin', { runs: [{ status: 'completed' }] }),
    run = (code) => vm.runInContext(code, f.c),
    timers = [];
  let submit;
  f.c.setTimeout = (action) => timers.push(action);
  f.c.$('#report-schedule-form').addEventListener = (_event, action) => (submit = action);
  await call(f.c, 'deviceReportingForm', 'app');
  // The dialog says itself that it could not read the report, or somebody has closed it.
  run(`loads = 0; lastFullRefresh = {}; deviceReportingForm = async () => {};
    perform = (action) => action();
    loadDeviceReporting = () => { loads++; }`);
  const form = {
    querySelector: () => ({}),
    elements: { enabled: { checked: false }, intervalHours: { value: '12' } },
  };
  run('deviceReportingRefresh = lastFullRefresh');
  await submit({ preventDefault() {}, currentTarget: form });
  assert.equal(f.requests.at(-1).method, 'PUT');
  assert.equal(run('deviceReportingRefresh'), null, 'schedule');
  run('deviceReportingRefresh = lastFullRefresh');
  call(f.c, 'watchReportCollection', 'app', 'customer', 'directory');
  await timers.at(-1)();
  assert.equal(run('deviceReportingRefresh'), null, 'ended collection');
  assert.equal(run('loads'), 0, 'another page has no figures to read');
  run("page = 'reporting'");
  call(f.c, 'watchReportCollection', 'app', 'customer', 'directory');
  await timers.at(-1)();
  assert.equal(run('loads'), 1, 'App reports shows the result although the dialog failed');
});

test('opening a saved report with no in-flight run preserves the cached dashboard', async () => {
  const f = formFixture('admin', {
    collectedAt: '2026-10-07T09:05:00Z',
    complete: true,
    runs: [{ status: 'completed' }],
  });
  const dashboard = vm.runInContext(
    `deviceReportingScope = 'customer'; deviceReportingDirectory = 'directory';
     deviceReportingDashboard = { apps: [{ appId: 'app', collectedAt: '2026-10-07T09:05:00Z', latestRunStatus: 'completed' }] };`,
    f.c,
  );
  await call(f.c, 'deviceReportingForm', 'app');
  assert.deepEqual(f.requests, [{ path: '/deployments/app/reporting', method: 'GET' }]);
  assert.strictEqual(vm.runInContext('deviceReportingDashboard', f.c), dashboard);
});

test('opening a still-running saved report retains the active run and replaces its stale schedule prediction', async () => {
  const f = formFixture('admin', {
    collectedAt: '2026-10-07T08:00:00Z',
    complete: true,
    runs: [
      { status: 'running', startedAt: '2026-10-07T09:00:00Z', leaseUntil: Date.now() + 60000 },
    ],
    schedule: { enabled: true, intervalHours: 6 },
  });
  const timers = [];
  f.c.setTimeout = (fn) => timers.push(fn);
  vm.runInContext(
    "deviceReportingScope = 'customer'; deviceReportingDirectory = 'directory'; deviceReportingDashboard = { apps: [{ appId: 'app', collectedAt: '2026-10-07T08:00:00Z', latestRunStatus: 'running', schedule: { enabled: true, intervalHours: 6, nextRunAt: '2026-10-07T09:00:00Z' } }] }",
    f.c,
  );
  f.c.state.deviceStatus = [
    {
      appId: 'app',
      collectedAt: '2026-10-07T08:00:00Z',
      complete: true,
      appStatus: 'available',
      freshness: 'fresh',
      ...reported(5),
    },
  ];
  const before = call(f.c, 'applicationDevices', { id: 'recipe' });
  assert.match(before, /Collecting/);
  assert.match(before, /data-action="device-report-collect"[^>]*disabled/);
  await call(f.c, 'deviceReportingForm', 'app');
  assert.deepEqual(f.requests, [{ path: '/deployments/app/reporting', method: 'GET' }]);
  const after = call(f.c, 'applicationDevices', { id: 'recipe' });
  assert.match(after, /Collecting/);
  assert.match(after, /data-action="device-report-collect"[^>]*disabled/);
  assert.match(after, /5 of 5 reporting devices installed/);
  assert.match(after, /Next collection: Unknown/);
  assert.doesNotMatch(after, /2026-10-07T09:00:00Z|>Complete<\/span>/);
  assert.equal(
    timers.length,
    1,
    'existing polling watches the confirmed run without another export',
  );
});

test('explicit collection reuses existing POST flow while viewer collection requests remain read-only', async () => {
  for (const role of ['admin', 'viewer']) {
    const f = formFixture(role);
    await call(f.c, 'deviceReportingForm', 'app', true);
    assert.deepEqual(f.requests, [
      {
        path:
          role === 'viewer'
            ? '/deployments/app/reporting'
            : '/deployments/app/reporting/collect?background=1',
        method: role === 'viewer' ? 'GET' : 'POST',
      },
    ]);
    assert.equal(f.rendered[1].includes('id="report-collect"'), role !== 'viewer');
  }
});

test('permissions changed during report loading remove all writer controls at render time', async () => {
  const f = formFixture();
  const request = f.c.scoped;
  f.c.scoped = async (...args) => {
    const result = await request(...args);
    f.c.currentUser.role = 'viewer';
    return result;
  };
  await call(f.c, 'deviceReportingForm', 'app');
  assert.doesNotMatch(
    f.rendered[1],
    /id="report-collect"|id="report-delete"|id="report-schedule-form"/,
  );
});

test('a refused collection explains the conflict and can open the saved report without retrying Intune', async () => {
  const f = formFixture('admin', {
    collectedAt: '2026-10-07T09:05:00Z',
    complete: true,
    runs: [{ status: 'completed' }],
  });
  const read = f.c.scoped;
  let attempts = 0;
  f.c.perform = (fn) => fn();
  f.c.scoped = async (path, method, data) => {
    if (method === 'POST') {
      attempts++;
      assert.equal(data.expectedDirectoryId, 'directory');
      throw Error('Two report collections are already running.');
    }
    return read(path, method);
  };
  await call(f.c, 'deviceReportingForm', 'app', true);
  assert.match(f.rendered.at(-1), /The report could not be requested/);
  assert.match(f.rendered.at(-1), /Two report collections are already running/);
  assert.match(f.rendered.at(-1), /View saved report/);
  f.c.state.tenant.directoryId = 'new-directory';
  await f.c.$('#report-load-retry').onclick();
  await f.c.$('#report-open-saved').onclick();
  assert.equal(f.requests.length, 0);
  f.c.state.tenant.directoryId = 'directory';
  await f.c.$('#report-open-saved').onclick();
  assert.equal(attempts, 1);
  assert.deepEqual(f.requests, [{ path: '/deployments/app/reporting', method: 'GET' }]);
  assert.match(f.rendered.at(-1), /2026-10-07T09:05:00Z/);
});

test('report handoff keeps server context authoritative and ignores removed or wrong-app publications', async () => {
  const authoritative = formFixture('admin', { name: 'Graph name', requiredVersion: '3.0' });
  await call(authoritative.c, 'deviceReportingForm', 'app');
  assert.match(authoritative.rendered[1], /Graph name/);
  assert.match(authoritative.rendered[1], />3.0<\/span>/);
  for (const mutate of [
    (p) => {
      p.deletedAt = '2026-10-07';
    },
    (p) => {
      p.appId = 'different';
    },
  ]) {
    const f = formFixture();
    mutate(f.c.state.publication[0]);
    await call(f.c, 'deviceReportingForm', 'app');
    assert.match(f.rendered[1], /Version unavailable/);
    assert.doesNotMatch(f.rendered[1], /Example &lt;app&gt;/);
  }
});

test('unenriched Graph identifier uses publication context while pending report reads stay in customer scope', async () => {
  const unenriched = formFixture('admin', { name: 'app' });
  await call(unenriched.c, 'deviceReportingForm', 'app');
  assert.match(unenriched.rendered[1], /Example &lt;app&gt;/);
  for (const change of ['customer', 'directory']) {
    const f = formFixture();
    let resolve;
    f.c.scoped = () =>
      new Promise((done) => {
        resolve = done;
      });
    const pending = call(f.c, 'deviceReportingForm', 'app');
    if (change === 'customer') f.c.tenantId = 'elsewhere';
    else f.c.state.tenant.directoryId = 'elsewhere';
    resolve({});
    await pending;
    assert.equal(f.rendered.length, 1, 'old response does not replace another customer report');
  }
});

test('direct Collect from Intune action invokes existing flow once and releases its button after completion', async () => {
  const c = setup(),
    node = { dataset: { action: 'device-report-collect', id: 'app' }, disabled: false };
  const source = read('app.js');
  const calls = [];
  let resolve;
  Object.assign(c, {
    $: () => null,
    document: { querySelectorAll: (selector) => (selector === '[data-action]' ? [node] : []) },
    perform: (fn) => fn(),
    deviceReportingForm: (...args) => {
      calls.push(args);
      return new Promise((done) => {
        resolve = done;
      });
    },
    bindHealthGates() {},
    bindUpdateHealth() {},
    bindContentRefresh() {},
    bindJobHistory() {},
    bindAuthentication() {},
    bindPsadtBranding() {},
    handleAuthentication: async () => false,
    handleRiskActions: async () => false,
    handlePermissionActions: async () => false,
    handleApplicationActions: async () => false,
    handleMsp: async () => false,
    handleLifecycle: async () => false,
    handleReadiness: async () => false,
    refresh: async () => {
      throw Error('Collection must not fall through to unrelated refresh');
    },
  });
  vm.runInContext(
    source.slice(
      source.indexOf('function bindConsoleActions('),
      source.indexOf('setInterval(pollConsole', source.indexOf('function bind()')),
    ),
    c,
  );
  c.bind();
  const pending = node.onclick();
  await new Promise((done) => setImmediate(done));
  assert.equal(node.disabled, true);
  assert.deepEqual(calls, [['app', true]]);
  await node.onclick();
  assert.equal(calls.length, 1);
  resolve();
  await pending;
  assert.equal(node.disabled, false);
});
