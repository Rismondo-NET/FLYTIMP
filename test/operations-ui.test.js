import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  browserSource as read,
  consoleBadgeSource,
  consoleFormatSource,
} from './browser-source.js';
import { deviceFigures, deviceParts, reportColumns } from '../server/reporting-summary.js';

const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

test('test machine actions appear once the lab is configured, and a paused lab keeps template and refresh', () => {
  const c = vm.createContext({
    tenantId: 'a',
    state: { tenant: { directoryId: 'dir' }, build: [] },
    currentUser: { role: 'admin' },
    // The shared "Checked · Refresh" header lives in storage-retention-ui.js.
    adminChecked: (_at, control) => control,
    title: (_eyebrow, _heading, _description, actions) => actions,
    empty: (heading, description) => heading + description,
  });
  vm.runInContext(read('vm-validation-ui.js'), c);
  const render = (configuration) => {
    c.configuration = configuration;
    return vm.runInContext(
      'vmValidationScope = vmValidationKey(); vmValidationDashboard = configuration; vmValidationView()',
      c,
    );
  };
  const disabled = (markup, action) =>
    new RegExp(
      `id="vm-validation-${action}"[^>]*disabled aria-describedby="vm-validation-availability"`,
    ).test(markup);
  const unconfigured = render({ configured: false, enabled: false, runs: [] });
  assert.match(unconfigured, /<button id="vm-validation-config" class="primary">/);
  for (const action of ['template', 'new', 'refresh'])
    assert.doesNotMatch(unconfigured, new RegExp(`id="vm-validation-${action}"`));
  assert.match(
    unconfigured,
    /id="vm-validation-availability">Configure the lab to register templates and request validation\. /,
  );
  const paused = render({ configured: true, enabled: false, runs: [] });
  assert.ok(disabled(paused, 'new'));
  assert.match(paused, /<button id="vm-validation-template">Register template<\/button>/);
  assert.match(paused, /<button id="vm-validation-refresh" class="link-button">Refresh<\/button>/);
  assert.match(paused, /id="vm-validation-availability">Enable the lab to request validation\. /);
});

test('every console script loads into one page without clashing global names', () => {
  const files = [...read('index.html').matchAll(/<script src="\/?([^"?]+)[^"]*"/g)].map(
    (m) => m[1],
  );
  assert.ok(
    files.includes('home-ui.js') &&
      files.includes('application-page-ui.js') &&
      files.includes('permissions-ui.js'),
  );
  assert.ok(
    files.indexOf('application-page-ui.js') < files.indexOf('app.js'),
    'page scripts load before app.js starts',
  );
  const element = {
    addEventListener() {},
    append() {},
    prepend() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {} },
  };
  const context = vm.createContext({
    window: {
      addEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {} }),
    },
    document: {
      documentElement: { dataset: {} },
      querySelector: () => element,
      querySelectorAll: () => [],
      addEventListener() {},
      createElement: () => element,
    },
    localStorage: { getItem: () => null, setItem() {} },
    setInterval() {},
    setTimeout() {},
    fetch: () => new Promise(() => {}),
    navigator: {},
    location: { hash: '', search: '' },
    URLSearchParams,
    Intl,
    console,
    crypto: { randomUUID: () => 'id' },
  });
  for (const file of files)
    assert.doesNotThrow(() => {
      try {
        vm.runInContext(read(file), context, { filename: file });
      } catch (error) {
        if (error?.name === 'SyntaxError') throw error;
      }
    }, file);
});

function context(overrides = {}) {
  const c = vm.createContext({
    esc,
    Intl,
    Date,
    encodeURIComponent,
    decodeURIComponent,
    title: (eyebrow, heading, description, actions = '') =>
      `<div class="page-title"><h1>${heading}</h1><p>${description}</p>${actions}</div>`,
    button: (label, action, id = '', className = 'small') =>
      `<button class="${className}" data-action="${action}" data-id="${esc(id)}">${label}</button>`,
    empty: (heading, text) => `<div class="empty"><strong>${heading}</strong>${text}</div>`,
    icon: () => '<span class="app-glyph"></span>',
    date: (v) => String(v),
    recipeReadiness: () => '<p>ready</p>',
    recipeBuildAction: () => '<button data-action="build">Build</button>',
    jobKindLabel: (j) => j.kind,
    jobStatusLabel: (j) => j.status,
    jobOutcome: () => 'done',
    jobApplication: () => 'Chrome',
    render() {},
    isMsp: () => true,
    tenants: [{ id: 'local' }, { id: 'a' }, { id: 'b' }],
    tenantId: 'a',
    page: 'overview',
    currentUser: { role: 'admin', tenantIds: ['*'] },
    state: {
      tenant: { id: 'a', name: 'Customer <A>', directoryId: 'dir' },
      recipe: [
        {
          id: 'chrome',
          name: 'Chrome <b>',
          publisher: 'Google',
          profileName: 'Default',
          architecture: 'x64',
          source: 'evergreen',
        },
      ],
      release: [{ recipeId: 'chrome', version: '141.0', checkedAt: new Date().toISOString() }],
      publication: [
        {
          id: 'p1',
          recipeId: 'chrome',
          appId: 'app-1',
          version: '140.0',
          updatesOnly: false,
          createdAt: '2026-09-10T00:00:00Z',
        },
        {
          id: 'p0',
          recipeId: 'chrome',
          appId: 'app-0',
          version: '139.0',
          updatesOnly: false,
          createdAt: '2026-09-01T00:00:00Z',
          assignmentsRetiredAt: '2026-09-10T01:00:00Z',
        },
      ],
      build: [],
      job: [],
      subscription: [{ recipeId: 'chrome', enabled: true, updatedAt: 'u' }],
      deviceStatus: [
        {
          appId: 'app-1',
          collectedAt: new Date().toISOString(),
          applications: [
            {
              id: 'chrome',
              appIds: ['app-1'],
              collectedAt: new Date().toISOString(),
              figures: { ...deviceFigures([]), reporting: 10, installed: 8, failed: 2 },
            },
          ],
        },
      ],
      updatePolicies: {
        chrome: {
          mode: 'current',
          label: 'Keep up to date',
          summary: 'Each new version gets the current version’s assignments.',
          paused: true,
          sourceVersion: '140.0',
        },
      },
      statusAutomation: {
        enabled: true,
        intervalHours: 12,
        lastCollectedAt: new Date().toISOString(),
        nextRunAt: new Date(Date.now() + 3600000).toISOString(),
      },
      permissions: { checkedAt: new Date().toISOString(), results: [] },
    },
    ...overrides,
  });
  vm.runInContext(consoleBadgeSource + '\n' + consoleFormatSource, c);
  for (const file of [
    'installation-context-ui.js',
    'home-ui.js',
    'update-health-ui.js',
    'application-page-ui.js',
    'app-library-ui.js',
    'intune-bulk-ui.js',
    'permissions-ui.js',
    'msp-fleet-ui.js',
  ])
    vm.runInContext(read(file), c, { filename: file });
  vm.runInContext(read('workspace-ui.js').split('function enhanceWorkspace')[0], c);
  return c;
}

test('navigation has eight destinations and keeps every existing page reachable as a tab', () => {
  const c = context();
  assert.deepEqual(
    JSON.parse(vm.runInContext('JSON.stringify(navigationSections.map(s=>s.label))', c)),
    [
      'Overview',
      'Catalogue',
      'Applications',
      'Update rings',
      'Devices & reports',
      'Customers',
      'Automation',
      'Settings',
    ],
  );
  assert.deepEqual(Array.from(vm.runInContext('navigationSections.map(s => s.group)', c)), [
    null,
    'Software',
    'Software',
    'Operations',
    'Operations',
    'Administration',
    'Administration',
    'Administration',
  ]);
  for (const [page, section] of [
    ['deployments', 'applications'],
    ['builds', 'applications'],
    ['health-gates', 'rollouts'],
    ['update-health', 'rollouts'],
    ['software', 'reports'],
    ['msp', 'customers'],
    ['notification-hub', 'customers'],
    ['vm-validation', 'automation'],
    ['application/chrome/devices', 'applications'],
    ['unknown', 'home'],
  ])
    assert.equal(
      vm.runInContext(`workspaceSection(${JSON.stringify(page)}).key`, c),
      section,
      page,
    );
  assert.equal(
    vm.runInContext(
      "workspaceSection('reporting').pages.find(([key]) => key === 'reporting')[1]",
      c,
    ),
    'App reports',
  );
  const pages = [
    'discover',
    'curated',
    'custom-sources',
    'appsets',
    'catalog',
    'deployments',
    'builds',
    'rings',
    'health-gates',
    'update-health',
    'transitions',
    'reporting',
    'device-lookup',
    'software',
    'customer-reports',
    'customers',
    'msp',
    'msp-fleet',
    'binding-readiness',
    'onboarding',
    'operators',
    'notifications',
    'notification-hub',
    'intune-configuration',
    'recovery',
    'vm-validation',
    'automation-api',
    'risk',
    'settings',
    'https',
    'storage-retention',
    'setup',
    'platform-updates',
    'overview',
  ];
  assert.deepEqual(
    JSON.parse(
      vm.runInContext('JSON.stringify(navigationSections.flatMap(s=>s.pages.map(p=>p[0])))', c),
    ).sort(),
    [...pages].sort(),
  );
  c.isMsp = () => false;
  vm.runInContext("currentUser.role='operator';currentUser.tenantIds=['a']", c);
  assert.deepEqual(
    JSON.parse(
      vm.runInContext(
        "JSON.stringify(sectionPages(workspaceSection('customers')).map(p=>p[0]))",
        c,
      ),
    ),
    ['customers', 'msp', 'msp-fleet'],
  );
  assert.equal(
    vm.runInContext("sectionPages(workspaceSection('https')).some(p=>p[0]==='https')", c),
    false,
  );
  for (const [view, section] of [
    ['cleanup-history', 'applications'],
    ['recovery', 'applications'],
    ['storage-retention', 'settings'],
    ['risk', 'reports'],
    ['appsets', 'customers'],
  ])
    assert.equal(vm.runInContext(`workspaceSection('${view}').key`, c), section);
});

test('Home lists what needs attention with escaped details and one action each', () => {
  const c = context();
  vm.runInContext(
    "attentionData={scope:'a',summary:{total:2,critical:1,warning:0,info:1},items:[{customerId:'a',customerName:'Customer <A>',severity:'critical',title:'Upload <b>failed</b>',application:'Chrome',detail:'<img src=x>',since:new Date(Date.now()-7200000).toISOString(),action:{type:'job',id:'j',label:'Open job'}},{customerId:'a',severity:'info',title:'Update available',detail:'x',action:{type:'application',id:'chrome',label:'Open application'}}]}",
    c,
  );
  const html = vm.runInContext('homeView()', c);
  assert.match(
    html,
    /<h2 id="attention-heading">Needs attention<\/h2><p>2 total · 1 critical · 0 need review · 1 waiting<\/p>/,
  );
  assert.doesNotMatch(html, /<img src=x>|<b>failed/);
  assert.match(html, /Waiting 2 h</);
  assert.equal((html.match(/data-attention-index=/g) || []).length, 2);
  assert.match(html, /data-home-scope="all"/, 'MSP operators can switch to all customers');
  assert.match(html, />80%<\/strong><small[^>]*>8 of 10 reported results installed · 2 failed</);
  vm.runInContext(
    "attentionData={scope:'a',summary:{total:0,critical:0,warning:0,info:0},items:[]}",
    c,
  );
  assert.match(vm.runInContext('homeView()', c), /Nothing needs attention/);
});

test('platform attention opens recovery settings without switching customers', async () => {
  const c = context({
    location: { hash: '' },
    localStorage: {
      setItem() {
        throw Error('Must keep the current customer');
      },
    },
    refresh() {
      throw Error('Must not refresh customer state');
    },
  });
  await vm.runInContext(
    "runAttentionAction({customerId:null,customerName:'Platform',action:{type:'page',page:'settings',label:'Runtime recovery'}})",
    c,
  );
  assert.equal(c.location.hash, 'settings');
  assert.equal(c.tenantId, 'a');
});

test('the application page brings versions, policy and installations together; viewers see no change actions', () => {
  const c = context();
  vm.runInContext(
    "attentionData={scope:'a',items:[],summary:{total:0}};page='application/chrome'",
    c,
  );
  const overview = vm.runInContext('applicationPage()', c);
  assert.match(overview, /<h1>Chrome &lt;b&gt;<\/h1>/);
  const drawer = vm.runInContext('applicationDrawerContent(state.recipe[0])', c);
  assert.ok(overview.includes(drawer.header.split('<span class="inventory-copy">')[0]));
  assert.ok(overview.includes(`<div class="actions">${drawer.footer}</div>`));
  assert.match(drawer.body, /<meter [^>]*value="8" max="10"/);
  assert.doesNotMatch(overview, /<meter|inventory-copy|Open application page/);
  assert.match(overview, /application-overview-rail/);
  assert.doesNotMatch(drawer.body, /application-overview-rail|Package readiness/);
  assert.match(overview, /Keep up to date/);
  assert.match(overview, /Paused/);
  assert.match(overview, /data-action="updates-resume"/);
  assert.match(overview, /data-action="guided-deploy"/);
  assert.match(overview, /8 of 10/);
  assert.match(overview, /Update available/);
  vm.runInContext("page='application/chrome/versions'", c);
  const versions = vm.runInContext('applicationPage()', c);
  assert.match(versions, /aria-current="page"[^>]*>Versions/);
  assert.match(versions, /Moved to a newer version/);
  assert.match(versions, /<span class="status-chip good">Current<\/span>/);
  vm.runInContext("page='application/missing'", c);
  assert.match(vm.runInContext('applicationPage()', c), /Application not found/);
  vm.runInContext("currentUser.role='viewer';page='application/chrome'", c);
  const viewer = vm.runInContext('applicationPage()', c);
  assert.doesNotMatch(
    viewer,
    /data-action="(guided-deploy|update-policy|updates-resume|application-remove)"/,
  );
});

test('status and permission summaries speak in plain terms', () => {
  const c = context();
  assert.equal(vm.runInContext('ago(new Date(Date.now()-90*60000).toISOString())', c), '2 h');
  assert.equal(
    vm.runInContext('until(new Date(Date.now()+30*60000).toISOString())', c),
    'in 30 min',
  );
  assert.equal(vm.runInContext("compareAppVersions('1.10','1.9')", c), 1);
  const markup = vm.runInContext(
    "permissionsMarkup({checkedAt:new Date().toISOString(),results:[{permission:'Group.Read.All',purpose:'Groups',required:true,status:'granted'},{permission:'Mail.Send',purpose:'Email',featureLabel:'Email notifications',status:'optional'},{permission:'Device.Read.All',purpose:'Health',featureLabel:'Health gates',inUse:true,status:'missing'}]})",
    c,
  );
  assert.match(markup, /1 missing/);
  assert.match(markup, /Other permissions \(1\)/);
  assert.ok(
    markup.indexOf('Device.Read.All') < markup.indexOf('Other permissions'),
    'missing permissions are listed before unused ones',
  );
});

test('application attention buttons use the displayed application subset and navigate to risk details', async () => {
  const buttons = [{ dataset: { attentionIndex: '0' } }, { dataset: { attentionIndex: '1' } }],
    opened = [];
  const c = context({
    location: { hash: '#application/chrome' },
    $: () => null,
    perform: (fn) => fn(),
    showJobDetails: (id) => opened.push(id),
    document: {
      querySelectorAll: (selector) => (selector === '[data-attention-index]' ? buttons : []),
    },
  });
  vm.runInContext(
    `page='application/chrome';attentionData={scope:'a',items:[
    {customerId:'a',recipeId:'other',action:{type:'job',id:'other-job'}},
    {customerId:'a',recipeId:'chrome',action:{type:'page',page:'risk',label:'Review risk details'}},
    {customerId:'a',recipeId:'chrome',action:{type:'job',id:'chrome-job'}}
  ]};state.job=[{id:'chrome-job'}];bindApplicationPage()`,
    c,
  );
  await buttons[0].onclick();
  assert.equal(c.location.hash, 'risk');
  await buttons[1].onclick();
  assert.deepEqual(opened, ['chrome-job']);
});

test('direct application navigation loads risk findings and renders the returned panel', async () => {
  let resolveRequest,
    rendered = '';
  const c = context({
    location: { hash: '#application/chrome' },
    $: () => null,
    document: { querySelectorAll: () => [], querySelector: () => null },
    clearTimeout() {},
    api: () =>
      new Promise((resolve) => {
        resolveRequest = resolve;
      }),
    render: () => {
      rendered = vm.runInContext('applicationPage()', c);
    },
  });
  vm.runInContext(read('risk-ui.js'), c);
  vm.runInContext("page='application/chrome';bindApplicationPage()", c);
  assert.equal(typeof resolveRequest, 'function');
  resolveRequest({
    findings: [
      {
        recipeId: 'chrome',
        assessed: true,
        severity: 'warning',
        cves: [],
        exploited: [{ cve: 'CVE-2026-111' }],
      },
    ],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(rendered, /Known risk/);
  assert.match(rendered, /1 exploited vulnerability/);
});

test('risk findings arriving after a customer switch do not render in the new customer', async () => {
  let resolveRequest,
    renders = 0;
  const c = context({
    clearTimeout() {},
    api: () =>
      new Promise((resolve) => {
        resolveRequest = resolve;
      }),
    render: () => renders++,
  });
  vm.runInContext(read('risk-ui.js'), c);
  const pending = vm.runInContext("page='application/chrome';loadRisk()", c);
  vm.runInContext("tenantId='b'", c);
  resolveRequest({ findings: [{ recipeId: 'chrome' }] });
  await pending;
  assert.equal(renders, 0);
  assert.equal(vm.runInContext('riskData', c), null);
});

test('late risk findings preserve an open modal, menu or focused editor and remain available to render', async () => {
  for (const guard of ['modal', 'menu', 'focus']) {
    let resolveRequest,
      renders = 0;
    const c = context({
      clearTimeout() {},
      $: (selector) =>
        selector === '#modal'
          ? { open: guard === 'modal' }
          : selector === '#main'
            ? { contains: () => guard === 'focus' }
            : null,
      document: { querySelector: () => (guard === 'menu' ? {} : null), activeElement: {} },
      api: () =>
        new Promise((resolve) => {
          resolveRequest = resolve;
        }),
      render: () => renders++,
    });
    vm.runInContext(read('risk-ui.js'), c);
    const pending = vm.runInContext("page='application/chrome';loadRisk()", c);
    resolveRequest({
      findings: [
        {
          recipeId: 'chrome',
          assessed: true,
          severity: 'warning',
          cves: [],
          exploited: [{ cve: 'CVE-2026-111' }],
        },
      ],
    });
    await pending;
    assert.equal(renders, 0, guard);
    assert.equal(vm.runInContext('riskData.findings.length', c), 1);
    assert.match(vm.runInContext('applicationPage()', c), /1 exploited vulnerability/);
  }
});

test('Risk insight draws the first result when navigation has focused the page container', async () => {
  const main = { contains: () => true };
  let renders = 0;
  const c = context({
    clearTimeout() {},
    $: (selector) => (selector === '#main' ? main : null),
    document: { querySelector: () => null, activeElement: main },
    api: async () => ({ findings: [] }),
    render: () => renders++,
  });
  vm.runInContext(read('risk-ui.js'), c);
  await vm.runInContext("page='risk';loadRisk()", c);
  assert.equal(renders, 1);
});
/** The report summaries of the Install and the Update deployment, as the server sends them. */
function deviceSummaries(install, update, installContext) {
  const columns = [install, update].map((states) =>
      reportColumns({
        installContext,
        devices: {
          complete: true,
          rows: Object.entries(states).map(([deviceId, state]) => ({ deviceId, state })),
        },
      }),
    ),
    figures = (...reports) => deviceFigures(deviceParts(reports)),
    collectedAt = '2026-09-10';
  return [
    {
      appId: 'app-1',
      collectedAt,
      figures: figures(columns[0]),
      applications: [
        { id: 'chrome', appIds: ['app-1', 'update'], collectedAt, figures: figures(...columns) },
      ],
    },
    { appId: 'update', collectedAt, figures: figures(columns[1]) },
  ];
}
test('Install and Update reports count overlapping devices once and unknown statuses are explicit', () => {
  const c = context();
  vm.runInContext(
    `state.publication.push({id:'u',recipeId:'chrome',appId:'update',updatesOnly:true,version:'140.0',createdAt:'2026-09-10T00:00:00Z'})`,
    c,
  );
  c.state.deviceStatus = deviceSummaries({ a: 'installed' }, { a: 'installed', b: 'installed' });
  assert.deepEqual(
    JSON.parse(
      vm.runInContext(
        "JSON.stringify([applicationDeviceStatus('chrome').installed,applicationDeviceStatus('chrome').reporting])",
        c,
      ),
    ),
    [2, 2],
  );
  // Every device is in one figure: a failure or a waiting update decides over an installed app.
  c.state.deviceStatus = deviceSummaries(
    { a: 'installed', c: 'notInstalled', d: 'notInstalled', e: 'installed' },
    { a: 'installed', b: 'installed', c: 'notApplicable', d: 'pendingInstall', e: 'failed' },
  );
  assert.deepEqual(
    JSON.parse(vm.runInContext("JSON.stringify(applicationDeviceStatus('chrome'))", c)),
    {
      reporting: 5,
      installed: 2,
      failed: 1,
      waiting: 1,
      unknown: 0,
      notInstalled: 1,
      notChosen: 0,
      notApplicable: 0,
      noSignedInUserDevices: 0,
      collectedAt: '2026-09-10',
      deployments: 2,
    },
  );
  c.state.deviceStatus = [{ appId: 'app-1', applications: [{ id: 'chrome', figures: null }] }];
  assert.equal(vm.runInContext("applicationDeviceStatus('chrome')", c), null);
});

test('the installed count explains skipped devices without doubling them across deployment lines', () => {
  const c = context();
  vm.runInContext(read('device-reporting-ui.js'), c);
  const absent = { a: 'notApplicable' };
  c.state.deviceStatus = deviceSummaries(absent, absent, 'user');
  const html = vm.runInContext('applicationInstallationCell({recipe: state.recipe[0]})', c);
  assert.match(html, /0 \/ 1/);
  assert.match(
    html,
    /title="[^"]*Intune checked[^"]*">1 device: no signed-in work account<\/small>/,
  );
  c.state.deviceStatus = deviceSummaries({ a: 'installed' }, absent, 'user');
  const installed = vm.runInContext('applicationInstallationCell({recipe: state.recipe[0]})', c);
  assert.match(installed, /1 \/ 1/);
  assert.doesNotMatch(installed, /no signed-in work account/);
});

test('application Overview lists skipped devices once, and Versions escapes the deployment version', () => {
  const c = context();
  vm.runInContext(read('device-reporting-ui.js'), c);
  vm.runInContext("state.publication[0].version = '140.0<img src=x>'", c);
  const [install] = deviceSummaries({ a: 'notApplicable', b: 'notInstalled' }, {}, 'user');
  c.state.deviceStatus = [{ ...install, noSignedInUserDevices: 1 }];
  const overview = vm.runInContext("applicationOverview(state.recipe[0], policyFor('chrome'))", c);
  assert.match(
    overview,
    /1 not installed · 1 not applicable \(1 without a signed-in work account\)/,
  );
  const versions = vm.runInContext(
    'applicationVersions(applicationPublications(state.recipe[0].id), applicationUnpublishedBuilds(state.recipe[0].id))',
    c,
  );
  assert.match(versions, /140\.0&lt;img src=x&gt;/);
  assert.match(
    versions,
    />0 of 2<small title="[^"]+">1 device: no signed-in work account<\/small>/,
  );
  assert.doesNotMatch(versions, /<img src=x>/);
});

test('a current Install deployment cannot hide an outdated Update deployment', () => {
  const c = context();
  vm.runInContext(
    `state.release=[{recipeId:'chrome',version:'142.0'}];state.publication=[{recipeId:'chrome',appId:'i',version:'142.0',updatesOnly:false,createdAt:'2026-09-14'},{recipeId:'chrome',appId:'u',version:'141.0',updatesOnly:true,createdAt:'2026-09-13'}]`,
    c,
  );
  assert.equal(vm.runInContext("applicationVersionState('chrome').state", c), 'update');
  vm.runInContext(
    "state.publication.push({recipeId:'chrome',appId:'new-u',version:'142.0',updatesOnly:true,createdAt:'2026-09-15'})",
    c,
  );
  assert.equal(vm.runInContext("applicationVersionState('chrome').state", c), 'current');
});

test('permission summaries report errors and incomplete checks without implying grants', () => {
  const c = context();
  c.permissionView = {
    checkedAt: '2026-10-08T12:00:00Z',
    results: [
      { permission: 'Group.Read.All', required: true, inUse: true, status: 'granted' },
      { permission: 'Device.Read.All', inUse: true, status: 'unknown' },
      { permission: 'Mail.Send', inUse: false, status: 'optional' },
    ],
  };
  const summary = () =>
    vm.runInContext('permissionsMarkup(permissionView)', c).match(/role="status">([^<]+)/)[1];
  assert.match(summary(), /Check incomplete.*1 granted.*0 missing.*1 not checked/i);
  c.permissionView.error = 'Connection failed';
  c.permissionView.results[1].status = 'granted';
  assert.match(summary(), /Check failed.*2 granted.*0 missing.*0 not checked/i);
  c.permissionView.error = null;
  assert.match(summary(), /All permissions in use are granted/);
});
