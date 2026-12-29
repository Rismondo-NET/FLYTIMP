import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { consoleBadgeSource, consoleFormatSource } from './browser-source.js';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../public/device-reporting-ui.js', import.meta.url), 'utf8');
const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
function setup() {
  const context = vm.createContext({
    esc,
    tenantId: 'a',
    state: { tenant: { name: 'Customer A', directoryId: 'one' } },
    date: esc,
    agoPhrase: (value) => 'on ' + value,
    failureMarkup: (text) => `<p>${esc(text)}</p>`,
    currentUser: { role: 'admin' },
    title: () => '',
    button: () => '',
  });
  vm.runInContext(consoleFormatSource + source, context);
  return context;
}
function fresh() {
  return {
    collectedAt: '2026-09-19T12:00:00Z',
    collectionFreshness: 'fresh',
    complete: true,
    appStatus: 'available',
    summary: {
      available: true,
      observedDevices: 3,
      conflictingDevices: 0,
      staleOrUndatedDevices: 0,
      unidentifiedObservations: 0,
      counts: {
        installed: 3,
        failed: 0,
        uninstallFailed: 0,
        pendingInstall: 0,
        notInstalled: 0,
        unknown: 0,
        notApplicable: 0,
      },
    },
  };
}
const parts = [
  'installed',
  'failed',
  'waiting',
  'unknown',
  'notInstalled',
  'notChosen',
  'notApplicable',
];
const figures = (values) => ({
  reporting: 0,
  noSignedInUserDevices: 0,
  ...Object.fromEntries(parts.map((part) => [part, 0])),
  ...values,
});
/** One application report as the server sends it. */
const detail = (values = {}) => ({
  ...fresh(),
  figures: figures({ reporting: 4, installed: 2, failed: 1, waiting: 1 }),
  failureReasons: [],
  devices: { rows: [] },
  users: { rows: [] },
  history: [],
  source: {},
  runs: [],
  ...values,
});
const call = (c, name, ...args) => {
  c.args = args;
  return vm.runInContext(`${name}(...args)`, c);
};
test('device results show the work-account reason on qualifying rows only', () => {
  const row = {
    deviceId: 'd',
    deviceName: 'One device',
    state: 'notApplicable',
    result: 'notApplicable',
    detail: '0',
  };
  const html = call(setup(), 'reportDeviceTable', [
    { ...row, noSignedInUser: true },
    { ...row, deviceName: 'Other device' },
  ]);
  assert.match(html, /title="[^"]*Intune checked[^"]*">No signed-in work account<\/small>/);
  assert.equal(html.match(/>No signed-in work account</g)?.length, 1);
  assert.match(html, /Other device.*>Not applicable</);
});
test('old check-ins and results without a device are named beside the figures', () => {
  const d = detail({ summary: { staleOrUndatedDevices: 2, unidentifiedObservations: 1 } });
  const html = call(setup(), 'reportOverviewMarkup', d, true);
  assert.match(html, /results of 2 devices are older than 24 hours/);
  assert.match(html, /1 result without a device identity is not counted/);
});
test('report links validate identifiers and encode fallback device names', () => {
  const c = setup();
  assert.equal(call(c, 'reportAppHref', 'invalid&deviceId=another'), '');
  assert.match(
    call(c, 'reportAppHref', '11111111-2222-4333-8444-555555555555'),
    /^#reporting\?appId=/,
  );
  assert.match(call(c, 'reportLookupLink', 'invalid', 'PC 1&"'), /\?name=PC%201%26%22/);
  assert.equal(call(c, 'reportLookupLink', 'invalid', 'bad\u0000name'), '');
});
test('device CSV escapes formulas and preserves commas, quotes and line breaks', () => {
  const csv = call(setup(), 'reportDevicesCsv', [
    {
      deviceName: '=malicious',
      userPrincipalName: 'user@example.invalid',
      state: 'failed',
      result: 'unknown',
      detail: 'Agent said "try, later"\nCheck device',
    },
  ]);
  assert.match(csv, /"'=malicious"/);
  assert.match(
    csv,
    /"Unknown","Install failed"/,
    'the result of the device and what this row reported',
  );
  assert.match(csv, /"Agent said ""try, later""\nCheck device"/);
});
test('saved history combines install and uninstall failures, and unknown counts stay unknown', () => {
  const c = setup(),
    d = fresh();
  d.summary.counts.failed = 1;
  d.summary.counts.uninstallFailed = 2;
  assert.equal(call(c, 'reportFailedCount', d.summary), 3);
  d.summary.counts = null;
  assert.equal(call(c, 'reportingCount', d.summary, 'installed'), 'Unavailable');
  assert.equal(call(c, 'reportFailedCount', d.summary), null);
});
test('the latest attempt decides what the application page says about the collection', () => {
  const c = setup(),
    d = fresh();
  d.latestRunStatus = 'running';
  assert.equal(call(c, 'reportCollection', d).label, 'Collecting');
  d.latestRunStatus = 'failed';
  assert.equal(call(c, 'reportCollection', d).label, 'Last attempt failed');
  d.latestRunStatus = 'completed';
  assert.equal(call(c, 'reportCollection', d).label, 'Complete');
  d.collectionTimedOut = true;
  assert.equal(call(c, 'reportCollection', d).label, 'Timed out');
});

test('the report says in one sentence what it knows, in every state', () => {
  const c = setup(),
    overview = (values, collectable = true) =>
      call(c, 'reportOverviewMarkup', detail(values), collectable);
  assert.match(
    overview({}),
    /<h3>2 of 4 reporting devices installed<\/h3>.*Failed<\/span><strong>1</,
  );
  assert.match(overview({ figures: figures({}) }), /No device has reported yet/);
  assert.match(overview({ collectedAt: null }), /No report yet.*Collect from Intune reads/);
  assert.doesNotMatch(overview({ collectedAt: null }, false), /Collect from Intune/);
  assert.match(
    overview({ collectedAt: null, latestRunStatus: 'running' }),
    /No report yet.*The first collection from Intune takes a few minutes/,
  );
  const unread = overview({ figures: null, devices: { rows: [], error: { message: 'Denied' } } });
  assert.match(unread, /The newest report could not be read<.*Denied.*tries again/);
  assert.doesNotMatch(unread, /installed|chart-bar/);
});
test('a running collection says so and cannot be started twice', () => {
  const html = call(
    setup(),
    'reportDetailMarkup',
    detail({ latestRunStatus: 'running' }),
    'app',
    true,
  );
  assert.match(html, /Waiting for Intune\. The new figures appear here by themselves/);
  assert.match(html, /id="report-collect"[^>]*disabled/);
});

test('background report polling follows completion without starting another export', async () => {
  const c = setup(),
    timers = [],
    heading = { isConnected: true },
    status = {},
    opened = [];
  let calls = 0;
  Object.assign(c, {
    page: 'other',
    setTimeout: (fn) => timers.push(fn),
    $: (id) =>
      id === '#report-title'
        ? heading
        : id === '#modal'
          ? { open: true }
          : id === '#modal-body'
            ? scheduleFields()
            : status,
    document: { querySelector: () => ({ dataset: { reportTab: 'issues' } }) },
    scoped: async () => {
      calls++;
      return { runs: [{ status: calls === 1 ? 'running' : 'completed' }] };
    },
    deviceReportingForm: async (...args) => opened.push(args),
  });
  call(c, 'watchReportCollection', 'app', 'a', 'one');
  await timers.shift()();
  assert.equal(opened.length, 0);
  await timers.shift()();
  assert.deepEqual(opened, [['app', false, 'issues']]);
  assert.equal(timers.length, 0);
});

/** The schedule fields on screen: a checkbox that was off and an interval of 12 hours. */
const scheduleFields = ({ checked = false, value = '12' } = {}) => ({
  querySelectorAll: () => [
    // A checkbox without a value attribute has this value and an empty default.
    { type: 'checkbox', value: 'on', defaultValue: '', checked, defaultChecked: false },
    { type: 'number', value, defaultValue: '12', checked: false, defaultChecked: false },
  ],
});
test('a collection that ends leaves an edited schedule on screen, and the pages behind it know', async () => {
  for (const outcome of ['completed', 'partial', 'failed', 'interrupted'])
    for (const [edit, page] of [
      [{ checked: true }, 'reporting'],
      [{ value: '' }, 'application/recipe'],
      [{}, 'reporting'],
    ]) {
      const c = setup(),
        timers = [],
        status = {},
        opened = [],
        edited = Object.keys(edit).length > 0;
      let pages = 0,
        drawn = 0;
      Object.assign(c, {
        page,
        lastFullRefresh: {},
        perform: (action) => action(),
        setTimeout: (fn) => timers.push(fn),
        render: () => drawn++,
        $: (id) =>
          id === '#report-title'
            ? { isConnected: true }
            : id === '#modal'
              ? { open: true }
              : id === '#modal-body'
                ? scheduleFields(edit)
                : status,
        document: { querySelector: () => ({ dataset: { reportTab: 'history' } }) },
        scoped: async () => ({ appId: 'app', runs: [{ status: outcome }] }),
        deviceReportingForm: async (...args) => opened.push(args),
        loadDeviceReporting() {
          pages++;
          vm.runInContext('deviceReportingRefresh = lastFullRefresh', c);
        },
      });
      const running = { appId: 'app', latestRunStatus: 'running', runs: [{ status: 'running' }] };
      c.latestReport = () => running;
      call(c, 'watchReportCollection', 'app', 'a', 'one');
      await timers.shift()();
      const kept = vm.runInContext('deviceReportingLatest.get(latestReportKey("app"))', c);
      assert.equal(timers.length, 0);
      assert.equal(pages, page === 'reporting' ? 1 : 0);
      if (!edited) {
        assert.deepEqual(opened, [['app', false, 'history']], 'nothing to keep');
        assert.equal(status.textContent, undefined);
        continue;
      }
      assert.deepEqual(opened, []);
      assert.match(
        status.textContent,
        /^The collection has ended, but this report still shows the state before it\. Save your changes or reload the report\./,
      );
      assert.equal(kept.latestRunStatus, outcome, 'the application page can collect again');
      assert.equal(drawn, page === 'reporting' ? 0 : 1);
    }
});

test('background report polling stops for closed or replaced dialogs and changed customers', async () => {
  for (const change of ['closed', 'replaced', 'customer', 'directory']) {
    const c = setup(),
      timers = [],
      heading = { isConnected: true },
      modal = { open: true };
    let calls = 0;
    Object.assign(c, {
      setTimeout: (fn) => timers.push(fn),
      $: (id) => (id === '#report-title' ? heading : modal),
      scoped: async () => {
        calls++;
      },
    });
    call(c, 'watchReportCollection', 'app', 'a', 'one');
    if (change === 'closed') modal.open = false;
    if (change === 'replaced') heading.isConnected = false;
    if (change === 'customer') c.tenantId = 'b';
    if (change === 'directory') c.state.tenant.directoryId = 'two';
    await timers.shift()();
    assert.equal(calls, 0);
    assert.equal(timers.length, 0);
  }
});

test('failed background status refresh explains recovery and does not restart collection', async () => {
  const c = setup(),
    timers = [],
    status = {};
  Object.assign(c, {
    setTimeout: (fn) => timers.push(fn),
    $: (id) =>
      id === '#report-title' ? { isConnected: true } : id === '#modal' ? { open: true } : status,
    scoped: async () => {
      throw Error('Network unavailable');
    },
  });
  call(c, 'watchReportCollection', 'app', 'a', 'one');
  await timers.shift()();
  assert.match(status.textContent, /The collection continues; reload this report/);
  assert.match(status.textContent, /Network unavailable/);
  assert.equal(timers.length, 0);
});

test('a report that Intune refused names the reason once and links to the permissions', () => {
  const c = setup(),
    error = { status: 403, message: 'Permission unavailable' },
    html = call(
      c,
      'reportDetailMarkup',
      detail({
        figures: null,
        failureReasons: [],
        devices: { rows: [], error },
        users: { rows: [], error },
        runs: [{ status: 'failed', error }],
      }),
      'app',
      true,
    ),
    overview = html.slice(
      html.indexOf('id="report-panel-overview"'),
      html.indexOf('id="report-panel-devices"'),
    );
  assert.match(overview, /<strong>Device results, User results<\/strong>/);
  assert.equal(overview.match(/Permission unavailable/g).length, 1);
  assert.match(overview, /href="#permissions"/);
  assert.equal(html.match(/class="primary"/g).length, 1, 'one main action');
});
test('search, result, reason and age narrow the list of applications', () => {
  const c = setup(),
    row = (name, values, app = {}, extra = {}) => ({
      name,
      section: '',
      figures: figures(values),
      deployments: [{ ...fresh(), appId: name, requiredVersion: '1.0', ...app }],
      ...extra,
    }),
    rows = [
      row('Chrome', { reporting: 1, installed: 1 }),
      row(
        'Firefox',
        { reporting: 1, failed: 1 },
        { collectionFreshness: 'stale' },
        { reasons: [{ id: 'failed:windows-1603' }] },
      ),
      row(
        'Gimp',
        {},
        { summary: { available: false } },
        { figures: null, section: 'The newest report could not be read' },
      ),
    ],
    shown = (view) =>
      rows.filter((item) => call(c, 'reportMatches', item, view)).map((r) => r.name);
  assert.deepEqual(shown({}), ['Chrome', 'Firefox', 'Gimp']);
  assert.deepEqual(shown({ q: 'fire', show: 'failed' }), ['Firefox']);
  assert.deepEqual(shown({ q: 'chrome', show: 'failed' }), []);
  assert.deepEqual(shown({ show: 'stale' }), ['Firefox']);
  assert.deepEqual(shown({ show: 'unread' }), ['Gimp']);
  assert.deepEqual(shown({ reason: 'failed:windows-1603' }), ['Firefox']);
  const order = (sort) => Array.from(call(c, 'reportSortedRows', rows, sort), (r) => r.name);
  assert.deepEqual(order('attention'), ['Firefox', 'Chrome', 'Gimp']);
  assert.equal(order('failed-asc').at(-1), 'Gimp', 'an unknown figure is never the smallest');
});
test('device filters use the result that counts the device, and find text and unknown age', () => {
  const c = setup(),
    r = {
      deviceName: 'Laptop',
      userName: 'Alex',
      state: 'uninstallFailed',
      result: 'failed',
      errorHex: '0xABC',
      freshness: 'unknown',
      conflicting: true,
      reason: 'uninstallFailed:0xABC',
    };
  assert.equal(
    call(c, 'reportDeviceMatches', r, { q: 'Alex', state: 'failed', freshness: 'unknown' }),
    true,
  );
  assert.equal(call(c, 'reportDeviceMatches', r, { q: '0xabc' }), true);
  assert.equal(call(c, 'reportDeviceMatches', r, { state: 'uninstallFailed' }), false);
  assert.equal(call(c, 'reportDeviceMatches', r, { state: 'installed' }), false);
  assert.equal(call(c, 'reportDeviceMatches', r, { reason: r.reason }), true);
  assert.equal(call(c, 'reportDeviceMatches', r, { reason: 'failed:0xABC' }), false);
});
test('report filters are scoped to customer and directory', () => {
  const c = setup();
  vm.runInContext("reportingViewState().q='secret';tenantId='b'", c);
  assert.equal(vm.runInContext('reportingViewState().q', c), '');
  vm.runInContext("tenantId='a';state.tenant.directoryId='two'", c);
  assert.equal(vm.runInContext('reportingViewState().q', c), '');
});
test('detail escapes report metadata and keeps mutations unavailable to viewers', () => {
  const c = setup(),
    d = {
      ...fresh(),
      name: '<img src=x onerror=bad>',
      requiredVersion: '<script>',
      devices: {
        rows: [{ deviceId: 'd', deviceName: '<unsafe>', state: 'failed', freshness: 'fresh' }],
      },
      users: { rows: [], complete: true, independent: true },
      history: [],
      source: { adapter: 'Graph' },
      schedule: { enabled: false, intervalHours: 24 },
      runs: [],
    };
  const html = call(c, 'reportDetailMarkup', d, 'app', false);
  assert.doesNotMatch(
    html,
    /<img|<script>|<unsafe>|id="report-collect"|id="report-delete"|id="report-schedule-form"/,
  );
  assert.match(html, /&lt;img/);
  assert.match(html, /role="tablist"/);
  assert.match(html, /id="report-panel-devices".*?hidden/);
  assert.match(html, /Installations by user/);
});

test('viewers can open saved reports while collection actions remain disabled', () => {
  const nodes = [
    { dataset: { action: 'device-report' }, disabled: false },
    { dataset: { action: 'device-report-collect' }, disabled: false },
  ];
  const context = vm.createContext({
    page: 'reporting',
    currentUser: { role: 'viewer' },
    document: { querySelectorAll: () => [] },
    $: () => ({ querySelectorAll: (selector) => (selector === '[data-action]' ? nodes : []) }),
  });
  vm.runInContext(
    consoleBadgeSource +
      '\n' +
      readFileSync(new URL('../public/msp-ui.js', import.meta.url), 'utf8'),
    context,
  );
  vm.runInContext("currentUser.role='viewer';bindMsp()", context);
  assert.equal(nodes[0].disabled, false);
  assert.equal(nodes[1].disabled, true);
});
