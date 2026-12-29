import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { browserSource as read, consoleFormatSource } from './browser-source.js';

const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

function loadRiskUi(overrides = {}) {
  const c = vm.createContext({
    esc,
    date: (value) => String(value || ''),
    title: (_eyebrow, heading, description) => `<h1>${heading}</h1><p>${description}</p>`,
    empty: (heading, description) =>
      `<div class="empty"><strong>${heading}</strong><p>${description}</p></div>`,
    button: (label, action, id = '', cls = '') =>
      `<button type="button" data-action="${esc(action)}" data-id="${esc(id)}" class="${esc(cls)}">${esc(label)}</button>`,
    tenantId: 'lab',
    page: 'risk',
    currentUser: { role: 'admin' },
    state: {
      tenant: { id: 'lab', name: 'Test customer', directoryId: 'dir-1' },
      build: [],
      group: [],
    },
    isMsp: () => false,
    $: () => null,
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      activeElement: null,
      addEventListener() {},
    },
    render() {},
    toast() {},
    modalCheckpoint: () => () => true,
    modal() {},
    closeModal() {},
    clearTimeout() {},
    setTimeout() {
      return 1;
    },
    api: async () => ({}),
    ...overrides,
  });
  vm.runInContext(consoleFormatSource, c);
  vm.runInContext(read('risk-ui.js'), c);
  return c;
}

test('CSV export uses the visible findings in the selected order and protects every text cell', () => {
  const c = loadRiskUi();
  const row = (application, extra = {}) => ({
    application,
    publisher: '@Vendor, "Inc."',
    sources: ['Installed software'],
    severity: 'critical',
    version: '-2.0',
    deviceCount: 3,
    ...extra,
  });
  const data = {
    findings: [
      row('=Tool', { deviceCount: 28 }),
      row('+Tool', { deviceCount: 92 }),
      row('Other app'),
      row('Tool unassessed', { unmapped: true }),
      row('Tool from Intune', { sources: ['Intune apps'] }),
    ],
    previousFindings: [row('Tool old', { superseded: true })],
  };
  const options = {
    query: 'tool',
    filter: 'critical',
    source: 'Installed software',
    sort: 'devices',
  };
  const visible = c.riskVisibleFindings(data, options);
  assert.deepEqual(
    Array.from(visible, (finding) => finding.application),
    ['+Tool', '=Tool'],
  );
  const csv = c.riskCsv(visible);
  assert.equal(csv.split('\r\n').length, 4);
  assert.match(csv, /"'\+Tool","'@Vendor, ""Inc\.""","'-2\.0"/);
  for (const prefix of ['=', '+', '-', '@', '\t', '\r', '\n', ' =', '  +', '\n='])
    assert.ok(c.riskCsv([row(prefix + 'value')]).includes(`"'${prefix}value"`));
  assert.deepEqual(
    Array.from(
      c.riskVisibleFindings(data, { ...options, previous: true }),
      (finding) => finding.application,
    ),
    ['+Tool', '=Tool', 'Tool old'],
  );
  assert.equal(c.riskVisibleFindings(data, { ...options, filter: 'unmapped' }).length, 0);
});

test('feed errors give readers a recovery step without exposing raw diagnostics in the status strip', () => {
  const c = loadRiskUi();
  c._seed = {
    enabled: true,
    intervalHours: 24,
    lastRun: { at: '2026-09-14T12:00:00Z', errors: ['NVD returned HTTP 429'] },
    feeds: [{ id: 'nvd:product', label: 'NVD · Product', error: 'NVD returned HTTP 429' }],
    findings: [],
  };
  vm.runInContext("riskScope = 'lab'; riskDirectory = 'dir-1'; riskData = _seed;", c);
  const html = c
    .riskView()
    .split('role="status"')
    .find((part) => part.includes('Rate limited'));
  assert.match(html || '', /Rate limited/);
  assert.match(html, /next scheduled refresh/);
  assert.doesNotMatch(html, /HTTP 429/);
});

test('Risk insight hides previous versions by default and reveals them with Show previous versions', () => {
  const c = loadRiskUi();
  const data = {
    enabled: true,
    intervalHours: 24,
    refreshing: false,
    directoryId: 'dir-1',
    lastRun: { at: '2026-09-14T12:00:00Z', errors: [] },
    feeds: [{ id: 'kev', label: 'CISA KEV', fetchedAt: '2026-09-14T12:00:00Z', entries: 1200 }],
    products: [
      { key: 'google|chrome', name: 'Google Chrome', publisher: 'Google', mapped: true },
      {
        key: 'contoso|small',
        name: 'Small Utility',
        publisher: 'Contoso',
        mapped: false,
        deviceCount: 3,
        versions: ['1.0'],
        sources: ['Installed software'],
      },
      {
        key: 'contoso|big',
        name: 'Core ERP',
        publisher: 'Contoso',
        mapped: false,
        deviceCount: 240,
        versions: ['4.2', '4.1'],
        sources: ['Installed software'],
      },
    ],
    unmapped: 2,
    summary: {
      total: 1,
      mapped: 1,
      unmapped: 2,
      withFindings: 1,
      critical: 1,
      warning: 0,
      info: 0,
      kev: 1,
      eol: 0,
      endingSoon: 0,
      incomplete: 0,
      previous: 1,
    },
    findings: [
      {
        id: 'cur-1',
        recipeId: 'chrome',
        key: 'google|chrome',
        application: 'Google Chrome',
        product: 'Google Chrome',
        publisher: 'Google',
        version: '140.0.5',
        vendorVersion: '141.0.9',
        behind: true,
        sources: ['Packaged here', 'Intune apps'],
        deviceCount: 150,
        assessed: true,
        unmapped: false,
        current: true,
        superseded: false,
        severity: 'critical',
        cveCount: 32,
        maxCvss: 9.8,
        cves: Array.from({ length: 20 }, (_, i) => ({
          id: `CVE-2026-${100 + i}`,
          score: i === 0 ? 9.8 : 7.5,
          description: 'Memory issue',
        })),
        exploited: [
          {
            cve: 'CVE-2026-100',
            name: 'Sandbox escape',
            addedAt: '2026-09-01',
            dueAt: '2026-09-22',
            ransomware: true,
          },
        ],
        kevVersionAssessed: true,
        incomplete: false,
        incompleteReasons: [],
        pendingRingApprovals: 0,
      },
    ],
    previousFindings: [
      {
        id: 'prev-1',
        recipeId: 'chrome',
        key: 'google|chrome',
        application: 'Google Chrome',
        product: 'Google Chrome',
        publisher: 'Google',
        version: '138.0.1',
        vendorVersion: '141.0.9',
        behind: true,
        sources: ['Packaged here', 'Intune apps'],
        deviceCount: null,
        assessed: true,
        unmapped: false,
        current: false,
        superseded: true,
        severity: 'critical',
        cveCount: 5,
        maxCvss: 9.1,
        cves: [{ id: 'CVE-2026-050', score: 9.1 }],
        exploited: [],
        incomplete: false,
        incompleteReasons: [],
        pendingRingApprovals: 0,
      },
    ],
    previousCount: 1,
  };
  c._seed = data;
  vm.runInContext("riskScope = 'lab'; riskDirectory = 'dir-1'; riskData = _seed;", c);

  const defaultHtml = c.riskView();
  assert.match(defaultHtml, /Show previous versions \(1\)/);
  assert.match(defaultHtml, /140\.0\.5/);
  assert.doesNotMatch(defaultHtml, /138\.0\.1/, 'superseded previous version is hidden by default');
  assert.match(defaultHtml, /32 CVEs match this version · CVSS 9\.8/);
  assert.match(defaultHtml, /Exploited \(KEV\)/);
  assert.match(defaultHtml, /Ransomware/);
  const evidence = c.riskEvidenceMarkup(data.findings[0]);
  assert.match(evidence, /Top 20 of 32 CVEs by CVSS/);
  assert.match(evidence, /Sandbox escape/);
  assert.match(evidence, /known ransomware use/);
  assert.doesNotMatch(
    defaultHtml,
    /Approve pending ring/,
    'dead ring approval button is omitted when pendingRingApprovals is 0',
  );
  assert.ok(
    defaultHtml.indexOf('Core ERP') < defaultHtml.indexOf('Small Utility'),
    'unmapped products sort by highest observed device count first',
  );

  vm.runInContext('riskShowPrevious = true', c);
  const withPrevHtml = c.riskView();
  assert.match(withPrevHtml, /138\.0\.1/);
  assert.match(withPrevHtml, /Previous version/);
  assert.doesNotMatch(
    withPrevHtml,
    /data-risk-finding="prev-1"/,
    'previous version rows do not offer active remediation buttons',
  );
});

test('incomplete findings distinguish missing version from stale feeds and keep row actions compact', () => {
  const c = loadRiskUi();
  const rows = [
    {
      id: 'missing-ver',
      recipeId: 'app-1',
      key: 'vendor|app-1',
      application: 'Unpublished App',
      publisher: 'Vendor',
      version: null,
      sources: ['Package recipe'],
      assessed: true,
      severity: null,
      incomplete: true,
      incompleteReasons: ['missing-version'],
      cves: [],
      exploited: [],
      pendingRingApprovals: 0,
    },
    {
      id: 'partial-warn',
      recipeId: 'app-2',
      key: 'vendor|app-2',
      application: 'Partial App',
      publisher: 'Vendor',
      version: '2.0',
      sources: ['Intune apps'],
      assessed: true,
      severity: 'warning',
      incomplete: true,
      incompleteReasons: ['nvd-stale'],
      support: { cycle: '2', endingWithin: '2026-11-01' },
      cves: [],
      exploited: [],
      pendingRingApprovals: 1,
    },
    {
      id: 'clean-unlinked',
      recipeId: null,
      key: 'vendor|clean',
      application: 'Clean Unlinked App',
      publisher: 'Vendor',
      version: '3.0',
      sources: ['Installed software'],
      assessed: true,
      severity: null,
      incomplete: false,
      incompleteReasons: [],
      cves: [],
      exploited: [],
      pendingRingApprovals: 0,
    },
  ];

  const html = c.riskFindingsMarkup(rows);
  assert.match(html, /No deployed version is reported yet/);
  assert.match(
    c.riskEvidenceMarkup(rows[1]),
    /NVD feed is stale, unavailable or awaiting a complete refresh/,
  );
  assert.match(
    html,
    /Review<\/span><span class="status-chip info">Assessment incomplete<\/span>/,
    'partial feed warning shows both severity and Assessment incomplete chips',
  );
  assert.match(
    html,
    /data-risk-finding="partial-warn" data-risk-action="accelerate-ring">Approve pending ring/,
    'pending ring approval button appears when pendingRingApprovals > 0',
  );
  assert.match(
    html,
    /class="quiet-action" data-risk-map="vendor\|clean"/,
    'clean unlinked rows use a quiet action instead of a bordered button wall',
  );
});

test('empty mapped state explains unmapped products when feeds are on, and directory switch clears cached data', () => {
  const c = loadRiskUi();
  c._seed = {
    enabled: true,
    intervalHours: 24,
    lastRun: { at: '2026-09-14T12:00:00Z', errors: [] },
    feeds: [],
    products: [{ key: 'contoso|tool', name: 'Tool', publisher: 'Contoso', mapped: false }],
    unmapped: 1,
    findings: [],
    previousFindings: [],
    previousCount: 0,
  };
  vm.runInContext("riskScope = 'lab'; riskDirectory = 'dir-1'; riskData = _seed;", c);
  const html = c.riskView();
  assert.match(html, /No mapped applications yet/);
  assert.doesNotMatch(html, /Turn the feeds on and refresh them/);

  // Reconnecting the customer to a different Entra directory resets cached riskData.
  c.state.tenant.directoryId = 'dir-2';
  const switchedHtml = c.riskView();
  assert.match(switchedHtml, /Reading risk information/);
  assert.equal(vm.runInContext('riskData', c), null);
});

test('settings save and manual refresh trigger a re-render on the Risk insight page', async () => {
  let renders = 0;
  const form = {
    enabled: { checked: true },
    intervalHours: { value: '24' },
    nvdApiKey: { value: '' },
    elements: {},
  };
  const cancel = {};
  const c = loadRiskUi({
    $: (selector) =>
      ({
        '#risk-form': form,
        '#risk-cancel': cancel,
        '#modal': { open: false },
        '#main': { contains: () => true },
      })[selector] || null,
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      activeElement: {},
      addEventListener() {},
    },
    render: () => renders++,
    api: async (path, method) => {
      if (path === '/risk/refresh' && method === 'POST') return { started: true };
      if (path === '/risk' && method === 'PUT') return {};
      if (path === '/risk') return { enabled: false, intervalHours: 24, products: [], unmapped: 0 };
      return { enabled: true, intervalHours: 24, products: [], unmapped: 0, findings: [] };
    },
  });

  await c.riskSettingsForm();
  await form.onsubmit({ preventDefault() {}, target: form });
  assert.equal(renders, 1, 'saving risk settings re-renders Risk insight');

  await c.handleRiskActions('risk-refresh');
  assert.equal(renders, 2, 'manual refresh re-renders Risk insight immediately');
});

test('a first risk load always replaces the placeholder; a busy refresh waits for the dialog to close', async () => {
  let renders = 0;
  const listeners = {};
  const modal = {
    open: false,
    addEventListener: (type, fn) => (listeners['modal:' + type] = fn),
  };
  const c = loadRiskUi({
    $: (selector) => ({ '#modal': modal, '#main': { contains: () => true } })[selector] || null,
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      activeElement: {},
      hidden: false,
      addEventListener: (type, fn) => (listeners[type] = fn),
    },
    render: () => renders++,
    api: async () => ({ enabled: true, findings: [], products: [], unmapped: 0 }),
  });
  listeners.DOMContentLoaded();

  // Focus sits inside the page and a dialog is not open: the first load still renders.
  await c.loadRisk();
  assert.equal(renders, 1, 'first load renders even with focus inside the page');

  // A refresh while the operator is busy is held, then shown when the dialog closes.
  modal.open = true;
  await c.loadRisk();
  assert.equal(renders, 1, 'refresh does not replace the view while the operator is busy');
  modal.open = false;
  listeners['modal:close']();
  assert.equal(renders, 2, 'held refresh renders once the dialog closes');

  // A first load that lands while a dialog is open renders after the dialog closes.
  vm.runInContext("riskData = null; riskScope = '';", c);
  modal.open = true;
  await c.loadRisk();
  assert.equal(renders, 2);
  modal.open = false;
  listeners['modal:close']();
  assert.equal(renders, 3, 'deferred first load renders on dialog close');
});

test('a refresh held by focus in the page appears when focus leaves, and a direct render clears it', async () => {
  let renders = 0;
  const listeners = {};
  const doc = {
    querySelector: () => null,
    querySelectorAll: () => [],
    activeElement: /** @type {object | null} */ ({}),
    hidden: false,
    addEventListener: (type, fn) => (listeners[type] = fn),
  };
  const c = loadRiskUi({
    $: (selector) =>
      ({
        '#modal': { open: false, addEventListener() {} },
        '#main': { contains: (node) => !!node },
      })[selector] || null,
    document: doc,
    setTimeout: (fn) => {
      fn();
      return 1;
    },
    render: () => {
      renders++;
      c.riskView();
    },
    api: async () => ({ enabled: true, findings: [], products: [], unmapped: 0 }),
  });
  listeners.DOMContentLoaded();
  await c.loadRisk();
  assert.equal(renders, 1, 'first load renders');

  // Focus is on a control inside the page: the refresh is held.
  await c.loadRisk();
  assert.equal(renders, 1);
  assert.equal(vm.runInContext('riskRenderPending', c), true);
  listeners.focusout();
  assert.equal(renders, 1, 'focus moving within the page keeps the refresh held');

  // Focus leaves the page: the held refresh appears.
  doc.activeElement = null;
  listeners.focusout();
  assert.equal(renders, 2, 'held refresh renders once focus leaves the page');
  assert.equal(vm.runInContext('riskRenderPending', c), false);

  // A direct render, such as a filter change, also shows the newest data and clears the hold.
  doc.activeElement = {};
  await c.loadRisk();
  assert.equal(vm.runInContext('riskRenderPending', c), true);
  c.riskView();
  assert.equal(vm.runInContext('riskRenderPending', c), false);
  listeners.focusout();
  doc.activeElement = null;
  listeners.toggle();
  assert.equal(renders, 2, 'nothing left to flush after a direct render');
});

test('applicationRiskPanel names the observed version and ignores superseded findings', () => {
  const c = loadRiskUi();
  c._seed = {
    findings: [
      {
        recipeId: 'chrome',
        version: '138.0',
        superseded: true,
        assessed: true,
        severity: 'critical',
        cves: [],
        exploited: [{ cve: 'CVE-2026-001' }],
      },
      {
        recipeId: 'chrome',
        version: '140.0.5',
        superseded: false,
        sources: ['Installed software'],
        deviceCount: 12,
        assessed: true,
        severity: 'warning',
        cves: [{ id: 'CVE-2026-222', score: 8.1 }],
        cveCount: 1,
        exploited: [],
        checkedAt: '2026-09-14T12:00:00Z',
      },
      {
        recipeId: 'chrome',
        version: '139.0.1',
        superseded: false,
        sources: ['Installed software'],
        deviceCount: 2,
        assessed: true,
        severity: 'info',
        cves: [{ id: 'CVE-2026-333', score: 4.0 }],
        cveCount: 1,
        exploited: [],
      },
    ],
  };
  vm.runInContext("riskScope = 'lab'; riskDirectory = 'dir-1'; riskData = _seed;", c);
  const panel = c.applicationRiskPanel('chrome');
  assert.match(panel, /Observed version 140\.0\.5/);
  assert.match(panel, /12 devices/);
  assert.match(panel, /1 other current version also reported/);
  assert.doesNotMatch(panel, /138\.0/);
});
