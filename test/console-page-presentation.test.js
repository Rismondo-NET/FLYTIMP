import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { consoleBadgeSource, consoleFormatSource } from './browser-source.js';

const read = (name) => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const esc = (v) =>
  String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('"', '&quot;');
const load = (name, values = {}) => {
  const c = vm.createContext({ esc, ...values });
  vm.runInContext(consoleBadgeSource + '\n' + consoleFormatSource + read(name), c);
  return c;
};

test('upgrade notice keeps full existing explanation collapsed and retains acknowledgement controls', () => {
  const c = load('running-app-ui.js', {
    state: { runningAppSettings: { notice: true } },
    currentUser: { role: 'admin' },
  });
  const html = c.runningAppNoticeMarkup();
  assert.match(html, /class="information-note running-app-notice"/);
  assert.match(
    html,
    /<details><summary>What changed<\/summary><p>This upgrade changes package content/,
  );
  assert.doesNotMatch(html, /<details[^>]*\bopen/);
  assert.match(html, /Intentional closing requires an administrator choice\.<\/p><\/details>/);
  assert.match(html, /data-running-app-setting/);
  assert.match(html, /id="running-app-notice-dismiss"/);
  assert.ok((html.split('<details>')[0].match(/<p>/g) || []).length <= 1);
  c.currentUser.role = 'viewer';
  assert.doesNotMatch(c.runningAppNoticeMarkup(), /id="running-app-notice-dismiss"/);
  c.state.runningAppSettings.notice = false;
  assert.equal(c.runningAppNoticeMarkup(), '');
});

test('retention menu moves secondary controls without replacing handlers or native keyboard access', () => {
  const make = (attrs = {}) => ({
    attrs,
    children: [],
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    hasAttribute(k) {
      return k in this.attrs;
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
    addEventListener() {},
  });
  const buttons = [
    'data-retention-policy',
    'data-retention-automation',
    'data-recovery-plan',
    'data-recovery-capability',
  ].map((key) => make({ [key]: 'app' }));
  buttons[1].onclick = () => 'original handler';
  const cell = make();
  cell.querySelectorAll = () => buttons;
  cell.closest = () => ({ cells: [{ innerText: 'Application\nDefault' }] });
  const c = load('ux-finish.js', { document: { createElement: () => make() } });
  c.uxTableActions({ querySelectorAll: () => [cell] });
  const actions = cell.children[0],
    menu = actions.children.at(-1),
    trigger = actions.children.at(-2);
  assert.deepEqual(menu.children, buttons.slice(1));
  assert.equal(menu.children[0].onclick(), 'original handler');
  assert.equal(menu.attrs.popover, 'auto');
  assert.equal(trigger.attrs.popovertarget, menu.id);
  assert.equal(trigger.attrs['aria-label'], 'More actions for Application Default');
  assert.equal(trigger.attrs['aria-haspopup'], 'menu');
  assert.equal(menu.children[0].attrs.role, 'menuitem');
  assert.equal(trigger.type, 'button');
});

test('retention actions remain unavailable to viewers and available to operators', async () => {
  const content = { innerHTML: '', querySelector: () => null };
  const c = load('retention-recovery-ui.js', {
    tenantId: 'customer',
    page: 'recovery',
    currentUser: { role: 'viewer' },
    state: { tenant: { directoryId: 'directory' } },
    $: (selector) => (selector === '#recovery-content' ? content : null),
    document: { querySelectorAll: () => [] },
    finishWorkspace() {},
    api: async () => ({
      defaults: {},
      policies: [
        { recipeId: 'app', name: 'Application', profileName: 'Default', protectedVersions: [] },
      ],
      jobs: [],
      limitations: [],
    }),
  });
  vm.runInContext(read('app-library-ui.js'), c);
  vm.runInContext(read('intune-bulk-ui.js'), c);
  await c.loadRetentionRecovery();
  assert.doesNotMatch(
    content.innerHTML,
    /data-retention-policy|data-retention-automation|data-recovery-plan|data-recovery-capability/,
  );
  assert.doesNotMatch(c.retentionRecoveryView(), /id="recovery-customer-intune"/);
  c.currentUser.role = 'operator';
  await c.loadRetentionRecovery();
  for (const attribute of [
    'data-retention-policy',
    'data-retention-automation',
    'data-recovery-plan',
    'data-recovery-capability',
  ])
    assert.ok(content.innerHTML.includes(attribute));
});

test('report labels, dates, counts and duplicate heading are readable without changing input data', () => {
  const c = load('customer-reports-ui.js', { date: () => 'Nov 15, 20:01' });
  const at = '2026-11-15T20:01:53.735Z';
  const data = {
    report: {
      brand: 'Customer',
      customer: { name: 'Customer' },
      period: { startDate: '2026-11-01', endDate: '2026-11-15', timezone: 'UTC' },
      totals: {
        installed: 10000,
        observedApps: 1,
        observedDeviceAppPairs: 1,
        observedDistinctDevices: 1,
        unidentifiedRows: 0,
      },
      asOf: at,
      semantics: {},
      inventory: { collectedAt: at, applicationVersionRows: 1 },
      apps: [],
      devices: [
        { application: 'Application', device: 'Device', status: 'offline', reportedAt: at },
      ],
      exclusions: [],
      completedChanges: [],
      completed: [],
    },
    reports: [],
  };
  const before = JSON.stringify(data);
  const html = c.customerReportBody(data, '/reports');
  assert.match(html, /<h2>Customer<\/h2>/);
  assert.doesNotMatch(html, /Customer · Customer|1 applications|1 observed distinct devices/);
  assert.match(html, /10,000/);
  assert.match(html, /<time datetime="2026-11-15T20:01:53.735Z">Nov 15, 20:01<\/time>/);
  assert.match(html, /Offline/);
  assert.equal(JSON.stringify(data), before);
  for (const [value, label] of Object.entries({
    evergreen: 'Evergreen',
    admin: 'Administrator',
    viewer: 'Viewer',
    none: 'None',
    offline: 'Offline',
    connected: 'Connected',
    enabled: 'Enabled',
    disabled: 'Disabled',
  }))
    assert.equal(c.consoleLabel(value), label);
});

test('outstanding actions name a shared outcome once and repeat it per device only when outcomes differ', () => {
  const c = load('customer-reports-ui.js', { date: () => 'Nov 15, 20:01' });
  const at = '2026-11-15T20:01:53.735Z',
    time = () => '<time>Nov 15</time>',
    row = (device, status) => ({ application: 'App <one>', device, status, reportedAt: at }),
    list = (devices, status = '') =>
      c.customerReportOutstanding(
        devices,
        { q: '', status, page: 0, interactive: true },
        time,
        esc,
      );
  const mixed = list([
    row('PC-1', 'overdue'),
    row('PC-2', 'outstanding'),
    row('PC-3', 'installed'),
  ]);
  assert.match(mixed, /role="status">2 actions · 1 application</);
  assert.equal((mixed.match(/class="report-action-outcome"/g) || []).length, 2);
  assert.match(mixed, /<strong>App &lt;one><\/strong>/);
  // Filtering by status leaves one outcome: the caption carries it, the rows do not.
  for (const html of [
    list([row('PC-1', 'overdue'), row('PC-2', 'outstanding')], 'overdue'),
    list([row('PC-1', 'overdue')]),
  ]) {
    assert.match(html, /role="status">1 action · Overdue · 1 application</);
    assert.doesNotMatch(html, /report-action-outcome/);
  }
  assert.match(
    list([row('PC-1', 'outstanding'), row('PC-2', 'outstanding')]),
    /role="status">2 outstanding actions · 1 application</,
  );
});

test('published content comparison uses singular, plural and grouped counts without repeating pending status', () => {
  const c = load('update-health-ui.js', {
    currentUser: { role: 'viewer' },
    state: { contentRefresh: { rows: [], coverage: [] } },
  });
  for (const [n, expected] of [
    [1, '1 of 1 published version is'],
    [2, '2 of 2 published versions are'],
    [10000, '10,000 of 10,000 published versions are'],
  ]) {
    c.state.contentRefresh.coverage = [
      { recipeId: 'app', publications: n, assessed: 0, awaitingAssessment: n },
    ];
    const html = c.applicationContentStatus('app');
    assert.ok(html.includes(expected + ' awaiting comparison.'));
    assert.match(html, /href="#update-health\/content">Review published content/);
    assert.equal(html.split('awaiting comparison').length, 2);
    assert.doesNotMatch(html, /0 published versions compared/);
  }
});

test('installed software labels preserve filter values and format device totals', () => {
  const inventory = {
    directoryId: 'dir',
    apps: [
      {
        id: 'app',
        name: 'Application',
        version: '1',
        status: 'disabled',
        deviceCount: 10000,
        confidence: 'none',
        evidence: [],
      },
    ],
    sync: { permissionStatus: 'connected' },
  };
  const c = load('software-discovery-ui.js', {
    inventory,
    tenantId: 'customer',
    currentUser: { role: 'viewer' },
    state: { tenant: { directoryId: 'dir' } },
    title: () => '',
    date: () => 'Not yet',
  });
  vm.runInContext('softwareDiscoveryCache.set("customer", inventory)', c);
  const html = c.installedSoftware();
  assert.match(html, /value="managed">Managed/);
  assert.match(html, /data-software-state="disabled"/);
  assert.match(html, /class="badge disabled">Disabled/);
  assert.match(html, /data-software-devices="app"[^>]*>10,000<\/button>/);
  assert.match(html, /<strong>Connected<\/strong>/);
  assert.match(html, /<small>No match<\/small>/);
  assert.doesNotMatch(html, /None confidence/);
});

test('risk sources and singular findings are readable without changing source data', () => {
  const c = load('risk-ui.js', { currentUser: { role: 'viewer' } });
  const finding = {
    application: 'Application',
    version: '1',
    sources: ['evergreen', 'offline'],
    assessed: true,
    exploited: [],
    cves: [{ id: 'CVE-fixture' }],
    kevContext: [{ id: 'entry' }],
  };
  const before = JSON.stringify(finding);
  const html = c.riskFindingsMarkup([finding]);
  assert.match(html, /Evergreen · Offline/);
  assert.match(html, /1 CVE matches this version/);
  assert.match(html, /1 CISA entry describes this product/);
  assert.equal(JSON.stringify(finding), before);
});
