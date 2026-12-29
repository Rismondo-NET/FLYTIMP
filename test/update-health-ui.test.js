import { consoleFormatSource, consoleRouteSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { updateHealthCodeDefaults } from '../server/update-health-settings.js';
const clock = globalThis.Date.parse('2026-10-01T12:00:00Z');
const Date = class extends globalThis.Date {
  constructor(value = clock) {
    super(value);
  }
  static now() {
    return clock;
  }
};
const source =
  consoleFormatSource +
  readFileSync(new URL('../public/home-ui.js', import.meta.url), 'utf8') +
  '\n' +
  readFileSync(new URL('../public/update-health-ui.js', import.meta.url), 'utf8');
const notificationSource = readFileSync(
  new URL('../public/notifications-ui.js', import.meta.url),
  'utf8',
);
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const effective = () => ({
  ...structuredClone(updateHealthCodeDefaults),
  revision: 2,
  platformRevision: 1,
  directoryId: 'directory-a',
  source: { remediation: 'platform', fixWorkflow: 'platform' },
});
const issue = (extra = {}) => ({
  id: 'issue-a',
  appId: 'app-a',
  directoryId: 'directory-a',
  application: '<img src=x onerror=bad()>',
  version: '2.0<bad>',
  class: 'detection',
  classTitle: 'Detection failure',
  status: 'open',
  codes: ['0x87D1041C', '<code>'],
  deviceCount: 4,
  dormantFailedDevices: 0,
  reportingDeviceCount: 10,
  firstSeenAt: new Date(Date.now() - 7200000).toISOString(),
  lastSeenAt: new Date().toISOString(),
  evidenceAt: new Date().toISOString(),
  evidenceStale: false,
  fingerprint: 'a'.repeat(64),
  recommendation: 'revision',
  samples: [
    {
      deviceId: '<device>',
      deviceName: '<script>device</script>',
      reportedAt: new Date().toISOString(),
    },
  ],
  classification: {
    confidence: 'confirmed',
    basis: 'official',
    explanation: '<explanation>Detection rule did not match',
    sources: [
      'https://example.com/source?a=1&b=2',
      'javascript:bad()',
      'http://example.com/unsafe',
    ],
  },
  ...extra,
});
function fixture(role = 'admin') {
  const requests = [],
    messages = [],
    confirmations = [],
    nodes = new Map();
  const node = (selector) => {
    if (!nodes.has(selector)) {
      const status = { textContent: '' };
      nodes.set(selector, {
        isConnected: true,
        disabled: false,
        open: true,
        dataset: {},
        innerHTML: '',
        textContent: '',
        querySelector: () => status,
        setAttribute() {},
        focus() {
          c.document.activeElement = this;
        },
        addEventListener() {},
      });
    }
    return nodes.get(selector);
  };
  const c = {
    URL,
    Date,
    console,
    tenantId: 'customer-a',
    state: { tenant: { directoryId: 'directory-a', name: 'Example customer' }, group: [] },
    currentUser: { role },
    page: 'update-health',
    esc,
    applicationHref: (id) => '#application/' + id,
    date: (value) => String(value ?? ''),
    title: (_icon, title, description, action) => `<h1>${title}</h1><p>${description}</p>${action}`,
    empty: (title, description) => `<p>${title}</p><p>${description}</p>`,
    groupPickerMarkup: () => '<fieldset>Shared group picker</fieldset>',
    bindGroupPickers() {},
    document: { querySelectorAll: () => [] },
    navigator: { clipboard: { writeText: async (value) => messages.push(value) } },
    $: node,
    render() {},
    perform: (fn) => fn(),
    modal: (html) => {
      node('#modal-body').innerHTML = html;
    },
    closeModal: () => {
      node('#modal').open = false;
    },
    toast: (message) => messages.push(message),
    deviceReportingHistory: (...args) => messages.push(args),
    api: async (path, method = 'GET', body) => {
      requests.push({ path, method, body });
      return c.response(path, method, body);
    },
    response: (path) =>
      path.endsWith('/content-refresh/operations')
        ? []
        : path.endsWith('/content-refresh')
          ? {
              mode: 'approve-first',
              rows: [],
              policy: [],
              counts: { behind: 0, unknown: 0, applications: 0, publications: 0, attention: 0 },
            }
          : path.includes('/issues/')
            ? issue()
            : path.includes('/defaults')
              ? { ...effective(), revision: 1 }
              : {
                  settings: effective(),
                  remediation: null,
                  issues: [issue()],
                  counts: { open: 1, resolved: 0, dismissed: 0 },
                },
    confirmAction: async (options) => {
      confirmations.push(options);
      return true;
    },
    FormData: class {
      constructor(form) {
        this.values = form.values;
      }
      get(name) {
        return this.values[name] ?? null;
      }
      getAll(name) {
        return this.values[name] || [];
      }
    },
  };
  c.location = { hash: '#update-health' };
  c.history = {
    pushState: (_state, _unused, hash) => {
      c.location.hash = hash;
    },
  };
  vm.createContext(c);
  vm.runInContext(consoleRouteSource + '\n' + source, c);
  return { c, requests, messages, confirmations, node, run: (code) => vm.runInContext(code, c) };
}

test('group search keeps remediation inherited until a remediation control changes', () => {
  const { c } = fixture();
  const form = {
    dataset: { uhSettings: 'customer', remediationOverride: 'false' },
    querySelector: () => ({}),
    querySelectorAll: () => [],
  };
  c.FormData = class {
    get() {
      return '';
    }
  };
  c.bindUpdateHealthSettingsForm(form);
  form.onchange({ target: { type: 'search' } });
  assert.equal(form.dataset.remediationOverride, 'false');
  form.onchange({ target: { name: 'customer-uh-groups' } });
  assert.equal(form.dataset.remediationOverride, 'true');
});

test('the interval of an hourly schedule cannot block a daily one', () => {
  const { c } = fixture(),
    form = formFixture({ uhSettings: 'customer' });
  c.bindUpdateHealthSettingsForm(form);
  for (const [kind, hidden] of [
    ['daily', true],
    ['hourly', false],
  ]) {
    form.values['uh-kind'] = kind;
    form.onchange({ target: { name: 'uh-kind' } });
    assert.equal(form.querySelector('[data-uh-hours]').hidden, hidden);
    assert.equal(form.querySelector('[name="uh-interval"]').disabled, hidden);
  }
});

test('client evidence shows the observed version with either generation of the API', async () => {
  for (const extra of [{}, { members: [{ name: 'LegacyName', type: 'Fixture' }] }]) {
    const f = fixture();
    f.c.response = () =>
      issue({
        classification: {
          basis: 'client',
          confidence: 'probable',
          sources: [],
          clientEvidence: { imeVersion: '1.2.3.4', ...extra },
        },
      });
    await f.c.updateHealthIssueDrawer('issue-a');
    const html = f.node('#modal-body').innerHTML;
    assert.match(html, /Intune Management Extension.*1\.2\.3\.4/);
    assert.doesNotMatch(html, /LegacyName/);
  }
});

test('review waiting drawer binds its dynamic setting link behaviorally', async () => {
  const f = fixture(),
    handlers = [];
  const link = { addEventListener: (_name, handler) => handlers.push(handler) };
  f.c.document.querySelectorAll = (selector) =>
    selector === '[data-running-app-setting]' ? [link] : [];
  f.c.response = () => issue({ class: 'waiting', waitingDays: 30 });
  vm.runInContext(readFileSync('public/running-app-ui.js', 'utf8'), f.c);
  await f.c.updateHealthIssueDrawer('issue-a');
  assert.equal(handlers.length, 1, 'drawer dynamically binds setting link');
  handlers[0]({ preventDefault() {} });
  assert.equal(f.c.location.hash, '#settings/package-defaults');
});

test('an update that reaches no device opens the application once its profile changed', async () => {
  for (const [profileChanged, role, id, label, hash, calls] of /** @type {const} */ ([
    [undefined, 'operator', 'uh-edit-profile', 'Edit profile', '#update-health', ['app']],
    [true, 'operator', 'uh-open-application', 'Open application', '#application/app', []],
    [true, 'viewer', 'uh-open-application', 'Open application', '#application/app', []],
  ])) {
    const f = fixture(role),
      edited = [];
    f.c.applicationHref = (id) => '#application/' + id;
    f.c.applicationForm = (id) => edited.push(id);
    f.c.response = () => issue({ class: 'reaches-no-device', recipeId: 'app', profileChanged });
    await f.c.updateHealthIssueDrawer('issue-a');
    assert.match(f.node('#modal-body').innerHTML, new RegExp(`"${id}" type="button">${label}<`));
    f.node('#' + id).onclick();
    assert.deepEqual(edited, calls);
    assert.equal(f.c.location.hash, hash);
  }
});
function formFixture(extra = {}) {
  const nodes = new Map();
  return {
    isConnected: true,
    dataset: { remediationOverride: 'true', fixOverride: 'true', ...extra },
    values: {
      'uh-mode': 'report',
      'uh-scope': 'groups',
      'uh-kind': 'hourly',
      'uh-interval': '4',
      'uh-fix': 'approve-first',
      'customer-uh-groups': ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      'platform-uh-groups': [],
    },
    querySelector: (selector) => {
      if (!nodes.has(selector))
        nodes.set(selector, { isConnected: true, disabled: false, textContent: '' });
      return nodes.get(selector);
    },
    querySelectorAll: () => [],
  };
}
test('all four issue filters use API counts and show only their own rows, including every resolution', () => {
  const f = fixture();
  const data = {
    counts: { open: 8, decision: 3, dismissed: 4, resolved: 7 },
    issues: [
      issue({ id: 'open' }),
      issue({ id: 'decision', fixStatus: 'proposed' }),
      issue({ id: 'dismissed', status: 'dismissed', fixStatus: 'proposed' }),
      issue({
        id: 'recovered',
        status: 'resolved',
        resolvedAt: '<resolved-time>',
        resolutionReason: 'recovered',
        resolvedAfterFix: true,
      }),
      issue({
        id: 'unpublished',
        status: 'resolved',
        resolvedAt: '<resolved-time>',
        resolutionReason: 'unpublished',
      }),
      issue({ id: 'replaced', status: 'resolved', resolutionReason: 'replaced' }),
      issue({ id: 'not-assigned', status: 'resolved', resolutionReason: 'not-assigned' }),
    ],
  };
  for (const [filter, expected] of [
    ['open', ['open', 'decision']],
    ['decision', ['decision']],
    ['dismissed', ['dismissed']],
    ['resolved', ['recovered', 'unpublished', 'replaced', 'not-assigned']],
  ]) {
    f.run('updateHealthIssueFilter=' + JSON.stringify(filter));
    const html = f.c.updateHealthIssuesMarkup(data);
    assert.match(html, /Open \(8\).*Needs a decision \(3\).*Dismissed \(4\).*Resolved \(7\)/);
    for (const item of data.issues)
      assert.equal(html.includes('data-uh-row="' + item.id + '"'), expected.includes(item.id));
    if (filter === 'resolved') {
      assert.match(html, /&lt;resolved-time&gt;/);
      assert.match(html, /recovered/);
      assert.match(html, /unpublished/);
      assert.match(html, />Replaced<\/small>/);
      assert.match(html, />Not assigned<\/small>/);
      assert.match(html, /class="update-health-status">Resolved after fix/);
      assert.doesNotMatch(html, /<resolved-time>/);
    }
  }
});
test('each empty filter has a next step; missing directory and publications explain prerequisites', () => {
  const f = fixture();
  for (const [filter, expected] of [
    ['open', 'Incomplete reports cannot confirm recovery'],
    ['decision', 'Review Open issues'],
    ['dismissed', 'Dismiss an open issue'],
    ['resolved', '24 hours since the last failure sighting'],
  ]) {
    f.run('updateHealthIssueFilter=' + JSON.stringify(filter));
    const unrelatedIssue = { status: filter === 'resolved' ? 'open' : 'resolved' };
    const html = f.c.updateHealthIssuesMarkup({ issues: [unrelatedIssue] });
    assert.match(html, /Issue status/);
    assert.ok(html.includes(expected));
  }
  f.run("updateHealthIssueFilter='open'");
  assert.doesNotMatch(f.c.updateHealthIssuesMarkup({ issues: [] }), /uh-issue-filter/);
  f.c.state.publication = [];
  assert.match(
    f.c.updateHealthIssuesMarkup({ issues: [] }),
    /No published applications to evaluate.*Publish an application/,
  );
  f.c.state.tenant.directoryId = '';
  assert.match(
    f.c.updateHealthIssuesMarkup({ issues: [] }),
    /Connect a customer directory.*An administrator must connect/,
  );
});
test('tabs support arrows, Home and End, and the filter retains focus after rendering', async () => {
  const f = fixture();
  await f.c.loadUpdateHealth();
  const tab = f.node('#uh-tab-issues');
  tab.dataset.uhTab = 'issues';
  f.c.document.querySelectorAll = (selector) => (selector === '[data-uh-tab]' ? [tab] : []);
  f.c.bindUpdateHealth();
  for (const [key, expected] of [
    ['ArrowRight', 'content'],
    ['ArrowRight', 'settings'],
    ['ArrowLeft', 'content'],
    ['End', 'settings'],
    ['Home', 'issues'],
  ]) {
    let prevented = false;
    tab.onkeydown({
      key,
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(f.run('updateHealthTab'), expected);
    assert.equal(f.c.document.activeElement, f.node('#uh-tab-' + expected));
  }
  const filter = f.node('#uh-issue-filter');
  filter.value = 'resolved';
  filter.onchange();
  assert.equal(f.run('updateHealthIssueFilter'), 'resolved');
  assert.equal(f.c.document.activeElement, filter);
});
test('drawer moves focus to its title and returns to a surviving or re-rendered opener on close', async () => {
  for (const survives of [true, false]) {
    const f = fixture(),
      dialog = f.node('#modal'),
      opener = f.node('#review');
    dialog.open = false;
    opener.dataset.uhIssue = 'issue-a';
    opener.focus();
    let closed;
    dialog.addEventListener = (event, listener) => {
      if (event === 'close') closed = listener;
    };
    f.c.modal = (html) => {
      f.node('#modal-body').innerHTML = html;
      dialog.open = true;
    };
    await f.c.updateHealthIssueDrawer('issue-a');
    assert.equal(f.c.document.activeElement, f.node('#uh-issue-title'));
    opener.isConnected = survives;
    const replacement = f.node('#new-review');
    replacement.dataset.uhIssue = 'issue-a';
    f.c.document.querySelectorAll = () => [replacement];
    dialog.open = false;
    closed();
    assert.equal(f.c.document.activeElement, survives ? opener : replacement);
  }
});
test('failed drawer loads offer Close and a next step, and late drawer errors cannot replace new content', async () => {
  for (const kind of ['issue', 'scripts']) {
    const f = fixture(),
      // The issue drawer replaces the dialog body; the scripts dialog replaces its loading section.
      surface = f.node(kind === 'issue' ? '#modal-body' : '#uh-scripts-loading'),
      title = kind === 'issue' ? '#uh-loading-title' : '#uh-scripts-loading-title',
      close = kind === 'issue' ? '#uh-loading-close' : '#uh-scripts-loading-close';
    f.c.response = () => {
      throw Object.assign(Error('<raw graph error>'), { status: 409 });
    };
    await (kind === 'issue'
      ? f.c.updateHealthIssueDrawer('issue-a')
      : f.c.remediationScriptsDrawer());
    const html = surface.innerHTML;
    assert.match(html, /could not be loaded/);
    assert.match(html, /<p role="alert"[^>]*>[^<]*Refresh Update health/);
    assert.match(html, new RegExp(`<button id="${close.slice(1)}"[^>]*>Close</button>`));
    assert.doesNotMatch(html, /raw graph error|Loading issue evidence|Loading reviewed scripts/);
    assert.equal(typeof f.node(close).onclick, 'function');
    assert.equal(f.c.document.activeElement, f.node(title));
    let reject;
    f.c.response = () =>
      new Promise((_resolve, r) => {
        reject = r;
      });
    const pending =
      kind === 'issue' ? f.c.updateHealthIssueDrawer('issue-a') : f.c.remediationScriptsDrawer();
    f.run('updateHealthDrawerGeneration++');
    surface.innerHTML = 'Newer drawer';
    reject(Error('<raw error>'));
    await pending;
    assert.equal(surface.innerHTML, 'Newer drawer');
  }
});
test('blocked reasons and request failures use fixed next steps without raw error details', () => {
  const f = fixture();
  for (const reason of [
    'duplicate-script-packages',
    'application-limit',
    'package-identity-changed',
    'license-required',
    'approval-required',
    'endpoint-unavailable',
    'invalid-request',
    '<unknown>',
  ]) {
    const html = f.c.remediationStatusMarkup(
      remediationStatus('blocked', { blockedReason: reason, detail: '<raw Graph error>' }),
    );
    assert.doesNotMatch(html, /raw Graph error|<unknown>/);
    assert.match(html, /Review|Select|Confirm|Complete|Check/);
  }
  assert.match(
    f.c.updateHealthRequestError({ status: 403, message: '<secret>' }, 'Failed.'),
    /Review your customer access/,
  );
  assert.match(
    f.c.updateHealthRequestError({ status: 409, message: '<secret>' }, 'Failed.'),
    /changed.*Refresh/,
  );
});
test('issue dismissal prevents double submissions and drops errors from a closed drawer', async () => {
  const f = fixture('operator');
  await f.c.updateHealthIssueDrawer('issue-a');
  let reject;
  f.c.response = () =>
    new Promise((_resolve, r) => {
      reject = r;
    });
  const button = f.node('#uh-issue-action');
  const pending = button.onclick();
  await button.onclick();
  assert.equal(f.requests.filter((request) => request.method === 'POST').length, 1);
  button.isConnected = false;
  f.node('#modal').open = false;
  reject(Error('<raw error>'));
  await pending;
  assert.equal(f.node('#uh-action-error').textContent, '');
});
test('page renders loading, empty and stale states, class chips and one action per row with escaped values', async () => {
  const f = fixture();
  assert.match(f.c.updateHealthView(), /Loading Update health/);
  await f.c.loadUpdateHealth();
  const html = f.c.updateHealthView();
  assert.match(html, /Update health/);
  assert.match(html, /Waiting for status/);
  assert.match(html, /data-class="detection"/);
  assert.doesNotMatch(html, /<img|<bad>/);
  assert.equal((html.match(/data-uh-issue=/g) || []).length, 1);
  assert.match(
    f.c.updateHealthIssuesMarkup({ issues: [] }),
    /No failing updates in the latest reports/,
  );
  assert.match(
    f.c.updateHealthIssuesMarkup({ issues: [issue({ evidenceStale: true })] }),
    /Evidence is older than 24 hours or the device collection is incomplete/,
  );
  assert.match(
    f.c.updateHealthIssuesMarkup({ issues: [issue({ evidenceStale: true })] }),
    /24 hours since the last failure sighting/,
  );
  assert.doesNotMatch(
    f.c.updateHealthIssuesMarkup({ issues: [issue({ status: 'resolved' })] }),
    /data-uh-issue/,
  );
  assert.equal(f.run('updateHealthAge(null)'), 'Time unavailable');
});
test('zero-device issues show their recovery hold and request fresh evidence when stale', () => {
  const f = fixture();
  const waiting = issue({ deviceCount: 0, lastSeenAt: '2026-10-04T02:23:56.029Z' });
  const html = f.c.updateHealthIssuesMarkup({ issues: [waiting] });
  assert.match(html, /Recovery hold/);
  assert.match(html, /Await recovery confirmation/);
  assert.doesNotMatch(html, /Review detection and package revision/);
  assert.match(f.c.updateHealthIssueWaiting(waiting), /Until/);
  assert.equal(
    f.c.updateHealthIssueNextStep({ ...waiting, evidenceStale: true }),
    'Collect fresh device reports',
  );
  assert.match(
    f.c.updateHealthIssuesMarkup({ issues: [{ ...waiting, evidenceStale: true }] }),
    /Collect fresh device reports/,
  );
  assert.doesNotThrow(() => f.c.updateHealthIssueWaiting({ ...waiting, lastSeenAt: null }));
  assert.doesNotMatch(f.c.updateHealthIssueWaiting(issue()), /Recovery hold/);
});

test('work-account skip details guide sign-in without offering a package repair', () => {
  const f = fixture();
  const html = f.c.updateHealthDrawerMarkup(
    issue({
      class: 'no-signed-in-user',
      classTitle: 'No signed-in work account',
      codes: [],
      recommendation: 'investigate',
      classification: {
        confidence: 'probable',
        explanation: 'Intune skipped the app.',
        sources: [],
      },
    }),
  );
  assert.match(html, /No signed-in work account/);
  assert.match(html, /Sign in to Windows with a work account/);
  assert.match(html, /Intune skipped the app/);
  assert.doesNotMatch(html, /Error codes|<h3>Fix<\/h3>/);
});

test('drawer separates dormant counts from current samples and explains factory codes in plain language', () => {
  const f = fixture();
  const factory = issue({
    dormantFailedDevices: 7,
    classification: {
      basis: 'factory',
      confidence: 'confirmed',
      sources: [],
      explanation: 'The package did not detect the target version after its own check.',
    },
  });
  const html = f.c.updateHealthDrawerMarkup(factory);
  assert.match(html, /7 more devices last reported a failure more than 14 days ago/);
  assert.match(html, /Sample devices \(1, at most 10\)/);
  assert.match(html, /This code is defined by the packages this platform builds\./);
  assert.doesNotMatch(html, /docs\/|Factory contract/);
  assert.doesNotMatch(f.c.updateHealthDrawerMarkup(issue()), /more devices last reported/);
});
test('issue sorting puts newest then largest first and dismissed rows stay reviewable', () => {
  const f = fixture(),
    at = new Date().toISOString();
  const html = f.c.updateHealthIssuesMarkup({
    issues: [
      issue({ id: 'older', lastSeenAt: '2025-01-01', deviceCount: 100 }),
      issue({ id: 'small', lastSeenAt: at, deviceCount: 1 }),
      issue({ id: 'large', lastSeenAt: at, deviceCount: 10 }),
    ],
  });
  assert.ok(html.indexOf('data-uh-row="large"') < html.indexOf('data-uh-row="small"'));
  assert.ok(html.indexOf('data-uh-row="small"') < html.indexOf('data-uh-row="older"'));
  f.run("updateHealthIssueFilter='dismissed'");
  assert.match(
    f.c.updateHealthIssuesMarkup({ issues: [issue({ status: 'dismissed' })] }),
    /Dismissed until failure changes/,
  );
});
test('drawer escapes references and device names, labels evidence and links only HTTPS catalogue sources', () => {
  const f = fixture('operator'),
    html = f.c.updateHealthDrawerMarkup(issue());
  assert.match(html, /Intune report · Confirmed/);
  assert.match(html, /Last report/);
  assert.match(html, /data-uh-device="&lt;device&gt;"/);
  assert.match(html, /href="#reporting"/);
  assert.match(html, /href="https:\/\/example.com\/source\?a=1&amp;b=2"/);
  assert.doesNotMatch(html, /<script>|<explanation>|javascript:|http:\/\/example.com/);
  assert.match(html, /Dismiss until the failure changes/);
  assert.match(f.c.updateHealthDrawerMarkup(issue({ status: 'dismissed' })), />Reopen</);
  assert.doesNotMatch(
    f.c.updateHealthDrawerMarkup(issue({ status: 'resolved' })),
    /id="uh-issue-action"/,
  );
  f.c.currentUser.role = 'viewer';
  assert.doesNotMatch(f.c.updateHealthDrawerMarkup(issue()), /id="uh-issue-action"/);
});
test('settings are read only for viewers and operators; administrators see defaults and inheritance controls', async () => {
  for (const role of ['viewer', 'operator', 'admin']) {
    const f = fixture(role);
    await f.c.loadUpdateHealth();
    f.run("updateHealthTab='settings'");
    const html = f.c.updateHealthView();
    assert.match(html, /Customer settings/);
    assert.match(html, /Inherited from platform default/);
    assert.match(html, /No delete, recreate, uninstall, downgrade/);
    if (role === 'admin') {
      assert.match(html, /Platform defaults/);
      assert.match(html, /Reset to platform default/);
      assert.match(html, /type="submit"/);
    } else {
      assert.match(html, /<fieldset disabled>/);
      assert.doesNotMatch(html, /type="submit"|Reset to platform default|Platform defaults/);
      assert.equal(
        f.requests.some((r) => r.path === '/update-health/defaults'),
        false,
      );
    }
  }
});
test('settings saves use top-level overrides, selected groups, schedule, revision and directory; resets send null', async () => {
  const f = fixture();
  await f.c.loadUpdateHealth();
  const form = formFixture();
  await f.c.saveUpdateHealthForm(form, false);
  const put = f.requests.find((r) => r.method === 'PUT');
  assert.equal(put.path, '/tenants/customer-a/update-health/settings');
  assert.deepEqual(JSON.parse(JSON.stringify(put.body)), {
    revision: 2,
    expectedDirectoryId: 'directory-a',
    remediation: {
      mode: 'report',
      scope: 'groups',
      groupIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      schedule: { kind: 'hourly', interval: 4 },
    },
    fixWorkflow: 'approve-first',
    contentRefresh: null,
    staleRebuilds: null,
  });
  const reset = formFixture({ remediationOverride: 'false', fixOverride: 'false' });
  await f.c.saveUpdateHealthForm(reset, false);
  const payload = f.requests.filter((r) => r.method === 'PUT').at(-1).body;
  assert.equal(payload.remediation, null);
  assert.equal(payload.fixWorkflow, null);
  const platform = formFixture();
  platform.values['uh-kind'] = 'daily';
  await f.c.saveUpdateHealthForm(platform, true);
  const platformPut = f.requests.filter((r) => r.method === 'PUT').at(-1);
  assert.equal(platformPut.path, '/update-health/defaults');
  assert.equal(platformPut.body.expectedDirectoryId, undefined);
  assert.equal(platformPut.body.remediation.schedule.interval, 1);
});

test('content refresh setting offers only off and approval and saves its own override', async () => {
  const f = fixture();
  await f.c.loadUpdateHealth();
  const html = f.c.updateHealthSettingsFormMarkup(effective());
  assert.match(html, /Content refresh/);
  assert.match(html, /Approve first \(default\)/);
  const options = [
    ...html
      .match(/<select name="uh-content">([\s\S]*?)<\/select>/)[1]
      .matchAll(/<option value="([^"]+)"/g),
  ].map((match) => match[1]);
  assert.deepEqual(options, ['off', 'approve-first']);
  assert.match(html, /data-uh-reset="contentRefresh"/);
  const form = formFixture({ contentOverride: 'true' });
  form.values['uh-content'] = 'off';
  await f.c.saveUpdateHealthForm(form, false);
  assert.equal(f.requests.find((request) => request.method === 'PUT').body.contentRefresh, 'off');
  assert.equal(f.confirmations.length, 0);
  const reset = formFixture({ contentOverride: 'false' });
  await f.c.saveUpdateHealthForm(reset, false);
  assert.equal(
    f.requests.filter((request) => request.method === 'PUT').at(-1).body.contentRefresh,
    null,
  );
});

test('obsolete published detection uses the shared refresh action and suppresses the separate fix proposal', () => {
  const f = fixture('operator');
  const entry = JSON.parse(readFileSync('catalog/registered-products.json', 'utf8'))[0];
  const detail = issue({
    contentRefresh: {
      state: 'behind',
      recipeId: 'recipe',
      expectedBuildId: 'build',
      application: entry.name,
    },
  });
  const markup = f.c.updateHealthFixMarkup(detail);
  assert.match(markup, /published detection predates the current catalogue/);
  assert.match(markup, /refreshing the content is expected to fix this/);
  assert.match(markup, /data-content-refresh-build="build"/);
  assert.doesNotMatch(markup, /data-uh-fix-action/);
  f.c.currentUser.role = 'viewer';
  assert.doesNotMatch(f.c.updateHealthFixMarkup(detail), /data-content-refresh-build/);
});

test('the issue drawer names the publication kind whose detection is behind', () => {
  const f = fixture('operator');
  for (const kind of ['Install', 'Update-only']) {
    const detail = issue({
      publicationId: 'issue-publication',
      contentRefresh: {
        state: 'behind',
        publicationId: 'behind-publication',
        recipeId: 'recipe',
        expectedBuildId: 'build',
        application: 'Example application',
        kind,
      },
    });
    const markup = f.c.updateHealthDrawerMarkup(detail);
    assert.ok(markup.includes(`The ${kind} published detection predates the current catalogue`));
    assert.match(markup, /data-content-refresh-build="build"/);
    assert.doesNotMatch(markup, /data-uh-fix-action/);
  }
});
test('repair and auto-apply changes require an effect confirmation; cancellation and scope changes write nothing', async () => {
  const f = fixture();
  await f.c.loadUpdateHealth();
  f.run(
    "updateHealthData.settings.remediation.mode='off';updateHealthData.settings.fixWorkflow='off'",
  );
  const form = formFixture();
  form.values['uh-mode'] = 'repair';
  form.values['uh-fix'] = 'auto-apply';
  f.c.confirmAction = async (options) => {
    f.confirmations.push(options);
    return false;
  };
  await f.c.saveUpdateHealthForm(form, false);
  assert.equal(f.requests.filter((r) => r.method === 'PUT').length, 0);
  assert.match(f.confirmations[0].description, /restart the Intune Management Extension/);
  assert.match(f.confirmations[0].description, /24 hours/);
  f.c.confirmAction = async () => {
    f.c.state.tenant.directoryId = 'directory-b';
    return true;
  };
  await f.c.saveUpdateHealthForm(form, false);
  assert.equal(f.requests.filter((r) => r.method === 'PUT').length, 0);
});
test('save is single flight, surfaces validation errors and refuses non-admin direct calls', async () => {
  const f = fixture();
  await f.c.loadUpdateHealth();
  const form = formFixture();
  let finish;
  f.c.response = (path, method) =>
    method === 'PUT'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : { settings: effective(), issues: [] };
  const saving = f.c.saveUpdateHealthForm(form, false);
  await f.c.saveUpdateHealthForm(form, false);
  assert.equal(f.requests.filter((r) => r.method === 'PUT').length, 1);
  assert.equal(form.querySelector('[type=submit]').disabled, true);
  finish(effective());
  await saving;
  f.c.response = () => {
    throw Error('<validation error>');
  };
  await f.c.saveUpdateHealthForm(form, false);
  assert.match(form.querySelector('[data-uh-error]').textContent, /Settings could not be saved/);
  assert.doesNotMatch(form.querySelector('[data-uh-error]').textContent, /validation error/);
  const count = f.requests.length;
  f.c.currentUser.role = 'operator';
  await f.c.saveUpdateHealthForm(form, false);
  assert.equal(f.requests.length, count);
});
test('late page and drawer responses cannot cross a customer or directory', async () => {
  const f = fixture();
  let respond;
  f.c.api = (path) =>
    path.includes('/content-refresh')
      ? Promise.resolve(path.endsWith('/operations') ? [] : { rows: [], mode: 'approve-first' })
      : path.includes('/defaults')
        ? Promise.resolve(effective())
        : new Promise((r) => {
            respond = r;
          });
  const pending = f.c.loadUpdateHealth();
  f.c.tenantId = 'customer-b';
  respond({ settings: effective(), issues: [] });
  await pending;
  assert.match(f.c.updateHealthView(), /Loading Update health/);
  const drawer = f.c.updateHealthIssueDrawer('issue-a');
  f.c.state.tenant.directoryId = 'directory-b';
  respond(issue());
  await drawer;
  assert.doesNotMatch(f.node('#modal-body').innerHTML, /uh-issue-title/);
});
test('drawer action uses captured directory and fingerprint, then reloads after dismissal', async () => {
  const f = fixture('operator');
  await f.c.loadUpdateHealth();
  await f.c.updateHealthIssueDrawer('issue-a');
  await f.node('#uh-issue-action').onclick();
  const post = f.requests.find((r) => r.method === 'POST');
  assert.equal(post.path, '/tenants/customer-a/update-health/issues/issue-a/dismiss');
  assert.deepEqual(JSON.parse(JSON.stringify(post.body)), {
    expectedDirectoryId: 'directory-a',
    fingerprint: 'a'.repeat(64),
  });
  assert.equal(f.node('#modal').open, false);
});
test('a failed page load remains customer scoped and does not prevent loading the next customer', async () => {
  const f = fixture();
  f.c.response = () => {
    throw Error('<unavailable>');
  };
  await f.c.loadUpdateHealth();
  assert.match(f.c.updateHealthView(), /Update health could not be loaded/);
  assert.doesNotMatch(f.c.updateHealthView(), /<unavailable>|Loading Update health/);
  f.c.tenantId = 'customer-b';
  assert.doesNotMatch(f.c.updateHealthView(), /unavailable/);
  f.c.response = () => ({ settings: effective(), issues: [], remediation: null });
  f.c.bindUpdateHealth();
  await new Promise((r) => setImmediate(r));
  assert.match(f.c.updateHealthView(), /No failing updates/);
});
test('notification configuration and delivery history use the readable update-health event label', () => {
  const f = fixture();
  vm.runInContext(notificationSource, f.c);
  assert.equal(f.c.notificationEventLabel('update-health.issue'), 'Update failures detected');
  assert.equal(f.c.notificationEventLabel('update-health.fix-pending'), 'Fix needs approval');
  assert.equal(f.c.notificationEventLabel('update-health.fix-applied'), 'Fix applied');
  assert.match(
    f.c.notificationDeliveryLabel({ eventType: 'update-health.issue', waiting: true }),
    /Updates waiting/,
    'waiting delivery history has honest wording',
  );
  assert.equal(
    f.c.notificationDeliveryLabel({ eventType: 'update-health.issue' }),
    'Update failures detected',
  );
  assert.equal(
    f.c.notificationDeliveryLabel({ eventType: 'update-health.issue', noSignedInUser: true }),
    'No signed-in work account: per-user app skipped',
  );
  assert.equal(
    f.c.notificationDeliveryLabel({ eventType: 'update-health.issue', reachesNoDevice: true }),
    'Update reaches no device',
  );
});

test('below-threshold waiting summary includes protective conditions without assuming an open application', () => {
  const f = fixture();
  const html = f.c.updateHealthIssuesMarkup({
    issues: [],
    waiting: [
      {
        application: '<fixture>',
        deviceCount: 1,
        waitingDays: 2,
        since: new Date(clock - 2 * 86400000).toISOString(),
      },
    ],
  });
  assert.match(html, /<h2>Updates waiting<\/h2>/);
  assert.match(html, /wait while an application is open or a protective condition is unmet/);
  assert.match(html, /device package log gives the reason/);
  assert.match(html, /Issues appear after the waiting alert threshold/);
  assert.match(html, /&lt;fixture&gt;/);
  assert.match(html, /<td>Up to 2 days<\/td>/);
  assert.doesNotMatch(html, /Waiting for applications to close|Prompts repeat automatically/);
});

test('waiting drawer separates collected evidence and formats all dates through the console helper', () => {
  const f = fixture();
  f.c.date = (value) => `Human date: ${value}`;
  const row = issue({ class: 'waiting' });
  const html = f.c.updateHealthDrawerMarkup(row);
  assert.match(html, /Confirmed<small> · Collected Human date:/);
  for (const [label, timestamp] of [
    ['Waiting since', row.firstSeenAt],
    ['First seen', row.firstSeenAt],
    ['Last seen', row.lastSeenAt],
  ])
    assert.ok(html.includes(`<dt>${label}</dt><dd>Human date: ${timestamp}</dd>`));
});

const fix = (extra = {}) => ({
  id: 'fix-a',
  revision: 3,
  directoryId: 'directory-a',
  issueFingerprint: 'a'.repeat(64),
  status: 'proposed',
  workflow: 'auto-apply',
  autoApproved: false,
  autoReason: 'policy-requires-approval',
  expiresAt: new Date(Date.now() + 86400000).toISOString(),
  evidenceAt: new Date().toISOString(),
  plan: {
    steps: ['rebuild', 'publish'],
    version: '2.0<bad>',
    changes: '<change>Package content',
    preserves: '<stay>App ID and targeting',
  },
  ...extra,
});
const fixIssue = (extra = {}) => issue({ eligibility: { eligible: true }, fix: fix(), ...extra });

test('Fix section covers every state, truthful evidence, automatic badge, job references and one primary action', () => {
  const f = fixture('operator');
  const no = f.c.updateHealthFixMarkup(
    fixIssue({ fix: null, eligibility: { eligible: false, reason: 'newer-version-available' } }),
  );
  assert.match(no, /A newer version is available; the update policy delivers it/);
  assert.doesNotMatch(no, /data-uh-fix-action/);
  assert.match(f.c.updateHealthFixMarkup(fixIssue({ fix: null })), /Propose fix/);
  for (const status of [
    'proposed',
    'approved',
    'waiting',
    'building',
    'publishing',
    'applied',
    'failed',
    'rejected',
    'cancelled',
    'expired',
    'superseded',
  ]) {
    const html = f.c.updateHealthDrawerMarkup(
      fixIssue({
        fix: fix({
          status,
          autoApproved: status === 'applied',
          buildJobId: ['building', 'publishing', 'failed'].includes(status)
            ? '<build-job>'
            : undefined,
          publishJobId: ['publishing', 'applied', 'failed'].includes(status)
            ? '<publish-job>'
            : undefined,
          error: '<error>Publication failed',
          blockedReason: status === 'waiting' ? '<blocker>Rollout active' : null,
        }),
      }),
    );
    assert.match(html, /<h3>Fix<\/h3>/, status);
    assert.match(html, /Intune report · 0 min old/, status);
    assert.doesNotMatch(
      html,
      /<change>|<stay>|<error>|<blocker>|<build-job>|<publish-job>|<bad>/,
      status,
    );
    assert.ok((html.match(/class="primary"/g) || []).length <= 1, status);
    if (status === 'proposed') {
      assert.match(html, /What changes/);
      assert.match(html, /What stays/);
      assert.match(html, /Intune report · 0 min old/);
      assert.match(html, /person must decide/);
      assert.match(html, /Approve fix/);
      assert.match(html, />Reject</);
    }
    if (status === 'waiting') assert.match(html, /Review its build or publication job/);
    if (['building', 'publishing', 'failed'].includes(status))
      assert.match(html, /data-uh-fix-job="&lt;build-job&gt;"/);
    if (status === 'applied') {
      assert.match(html, /Approved automatically/);
      assert.match(html, /Fix applied, waiting for devices to retry/);
    }
    if (status === 'failed') {
      assert.match(html, /Review its build or publication job/);
      assert.match(html, /Propose again/);
    }
  }
});

test('fix controls obey roles and stale issue/directory reviews, and measurement appears in drawer and table', () => {
  for (const role of ['viewer', 'operator', 'admin']) {
    const f = fixture(role),
      html = f.c.updateHealthFixMarkup(fixIssue());
    assert.equal(html.includes('Approve fix'), role !== 'viewer');
    assert.equal(html.includes('>Reject<'), role !== 'viewer');
    assert.equal(
      f.c
        .updateHealthFixMarkup(fixIssue({ fix: fix({ status: 'approved' }) }))
        .includes('Cancel fix'),
      role !== 'viewer',
    );
    assert.doesNotMatch(
      f.c.updateHealthFixMarkup(fixIssue({ fix: fix({ issueFingerprint: 'old' }) })),
      /Approve fix|Propose again/,
    );
    assert.doesNotMatch(
      f.c.updateHealthFixMarkup(fixIssue({ fix: fix({ directoryId: 'other' }) })),
      /Approve fix|Propose again/,
    );
    assert.match(
      f.c.updateHealthFixMarkup(fixIssue({ fixIneffective: true })),
      /The fix did not resolve the failures/,
    );
    assert.match(
      f.c.updateHealthFixMarkup(fixIssue({ resolvedAfterFix: true })),
      /Failures resolved after the fix/,
    );
    assert.match(
      f.c.updateHealthIssuesMarkup({ issues: [issue({ fixStatus: 'proposed' })] }),
      /Needs a decision/,
    );
    assert.match(
      f.c.updateHealthIssuesMarkup({ issues: [issue({ fixIneffective: true })] }),
      /The fix did not resolve the failures/,
    );
    f.run("updateHealthIssueFilter='resolved'");
    assert.match(
      f.c.updateHealthIssuesMarkup({
        issues: [issue({ status: 'resolved', resolvedAfterFix: true })],
      }),
      /Resolved after fix/,
    );
    f.run("updateHealthIssueFilter='decision'");
    const filtered = f.c.updateHealthIssuesMarkup({
      issues: [
        issue({ id: 'pending', fixStatus: 'proposed' }),
        issue({ id: 'running', fixStatus: 'building' }),
      ],
    });
    assert.match(filtered, /data-uh-row="pending"/);
    assert.doesNotMatch(filtered, /data-uh-row="running"/);
  }
});

test('fix writes capture directory, fingerprint and revision and suppress concurrent decisions', async () => {
  const f = fixture('operator');
  await f.c.loadUpdateHealth();
  let finish;
  f.c.response = (path, method) =>
    method === 'POST'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : path.includes('/issues/')
        ? fixIssue({ fix: fix({ status: 'approved' }) })
        : { settings: effective(), issues: [] };
  const button = f.node('#approve'),
    second = f.node('#reject');
  const saving = f.c.updateHealthFixAction(fixIssue(), 'approve', button);
  await f.c.updateHealthFixAction(fixIssue(), 'approve', button);
  await f.c.updateHealthFixAction(fixIssue(), 'reject', second);
  assert.equal(f.requests.filter((r) => r.method === 'POST').length, 1);
  const post = f.requests.find((r) => r.method === 'POST');
  assert.equal(post.path, '/tenants/customer-a/update-health/fixes/fix-a/approve');
  assert.deepEqual(JSON.parse(JSON.stringify(post.body)), {
    expectedFingerprint: 'a'.repeat(64),
    expectedDirectoryId: 'directory-a',
    expectedRevision: 3,
  });
  assert.equal(button.disabled, true);
  finish(fix({ status: 'approved' }));
  await saving;
  assert.equal(button.disabled, false);
  assert.ok(f.messages.includes('Fix approved.'));
});

test('propose, reject and cancel paths are scoped; viewers cannot call writes directly', async () => {
  for (const action of ['propose', 'reject', 'cancel']) {
    const f = fixture('operator');
    await f.c.loadUpdateHealth();
    await f.c.updateHealthFixAction(fixIssue(), action, f.node('#action'));
    const post = f.requests.find((r) => r.method === 'POST');
    assert.equal(
      post.path,
      action === 'propose'
        ? '/tenants/customer-a/update-health/issues/issue-a/fixes'
        : '/tenants/customer-a/update-health/fixes/fix-a/' + action,
    );
    assert.equal(post.body.expectedRevision, action === 'propose' ? undefined : 3);
  }
  const f = fixture('viewer');
  await f.c.updateHealthFixAction(fixIssue(), 'approve', f.node('#approve'));
  assert.equal(f.requests.length, 0);
});

test('late fix responses cannot affect another customer, directory, or newer drawer; stale conflicts use textContent', async () => {
  for (const change of ['customer', 'directory', 'drawer', 'close']) {
    const f = fixture('operator');
    let finish;
    f.c.response = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const saving = f.c.updateHealthFixAction(fixIssue(), 'approve', f.node('#approve'));
    if (change === 'customer') f.c.tenantId = 'customer-b';
    if (change === 'directory') f.c.state.tenant.directoryId = 'directory-b';
    if (change === 'drawer') f.run('updateHealthDrawerGeneration++');
    if (change === 'close') f.node('#modal').open = false;
    finish(fix({ status: 'approved' }));
    await saving;
    assert.equal(f.messages.length, 0);
    assert.equal(f.requests.length, 1);
  }
  const f = fixture('operator');
  f.c.response = () => {
    throw Error('<stale fingerprint>');
  };
  const button = f.node('#approve');
  await f.c.updateHealthFixAction(fixIssue(), 'approve', button);
  assert.match(f.node('#uh-fix-error').textContent, /The fix action could not complete/);
  assert.doesNotMatch(f.node('#uh-fix-error').textContent, /stale fingerprint/);
  assert.equal(button.disabled, false);
});

test('fix job buttons open detail-only jobs without putting them back in the list', async () => {
  const f = fixture('viewer'),
    jobButton = f.node('#fix-job');
  jobButton.dataset.uhFixJob = 'job-a';
  f.c.state.job = [];
  f.c.showJobDetails = (...args) => f.messages.push(args);
  f.c.document.querySelectorAll = (selector) =>
    selector === '[data-uh-fix-job]' ? [jobButton] : [];
  f.c.response = (path) =>
    path.includes('/jobs/')
      ? { id: 'job-a', status: 'succeeded' }
      : fixIssue({ fix: fix({ status: 'building', buildJobId: 'job-a' }) });
  await f.c.updateHealthIssueDrawer('issue-a');
  await jobButton.onclick();
  assert.deepEqual(f.messages, [['job-a', true, { id: 'job-a', status: 'succeeded' }]]);
  assert.equal(f.c.state.job.length, 0);
  assert.ok(f.requests.some((r) => r.path === '/tenants/customer-a/jobs/job-a'));
  assert.equal(f.requests.filter((r) => r.method === 'POST').length, 0);
});

const remediationStatus = (state = 'active', extra = {}) => ({
  state,
  detail: 'Example status.',
  mode: 'repair',
  contentVerified: true,
  permission: { granted: true, missing: [], feature: 'remediations' },
  script: {
    id: 'script',
    contentHash: 'a'.repeat(64),
    scripts: [],
    updatedAt: '2026-10-01T12:00:00Z',
  },
  assignments: { count: 2, scope: 'targeted', schedule: { kind: 'daily', interval: 1 } },
  lastReconciledAt: '2026-10-01T12:00:00Z',
  nextReconcileAt: '2026-10-01T18:00:00Z',
  backoffUntil: null,
  blockedReason: null,
  summary: {
    collectedAt: '2026-10-01T12:00:00Z',
    states: 20,
    parsed: 18,
    unparseable: 2,
    markerless: 5,
    failedMarkerDevices: 12,
    truncated: false,
    identityAvailable: true,
  },
  effectiveness: {
    windowDays: 30,
    attempted: 12,
    recovered: 5,
    rate: 5 / 12,
    updatedAt: '2026-10-01T12:00:00Z',
  },
  ...extra,
});

test('script errors show the escaped saved reconciliation reason', () => {
  const f = fixture();
  const html = f.c.remediationStatusMarkup(
    remediationStatus('error', {
      detail: 'Assignment verification failed: <unexpected target>',
    }),
  );
  assert.match(html, /Assignment verification failed: &lt;unexpected target&gt;/);
  assert.doesNotMatch(html, /<unexpected target>/);
});

test('script errors retain generic help when the saved reason is empty', () => {
  const f = fixture();
  const html = f.c.remediationStatusMarkup(remediationStatus('error', { detail: '' }));
  assert.match(
    html,
    /Update health scripts could not be published or their assignments could not be verified/,
  );
  assert.match(html, /retry after the displayed delay/);
});

test('script errors with an unknown replacement hash still render status', () => {
  const f = fixture();
  const html = f.c.remediationStatusMarkup(
    remediationStatus('error', {
      contentVerified: false,
      script: { id: 'replacement', contentHash: null, scripts: [], updatedAt: null },
      detail: 'Replacement verification unavailable',
    }),
  );
  assert.match(html, /data-state="error"/);
  assert.match(html, /<dt>Published content<\/dt><dd class="mono">Not verified<\/dd>/);
  assert.match(html, /Published script content could not be read back/);
});
for (const value of ['inactive', 'needs-permission', 'blocked', 'pending', 'active', 'error'])
  test('live Remediations state ' + value + ' appears in status and header', async () => {
    const f = fixture();
    await f.c.loadUpdateHealth();
    f.c.liveStatus = remediationStatus(value);
    f.run('updateHealthData.remediation=liveStatus; updateHealthTab="settings"');
    const html = f.c.updateHealthView();
    assert.match(html, new RegExp('data-state="' + value + '"'));
    assert.match(html, /Check the scope|permission|licensing|publication|assignments|off/);
    assert.match(html, /12 attempted, 5 recovered/);
    assert.doesNotMatch(html, /Not available yet/);
  });

test('unreadable published script content is shown plainly to every role without changing status', () => {
  const f = fixture();
  for (const role of ['viewer', 'operator', 'admin']) {
    f.c.currentUser.role = role;
    const html = f.c.remediationStatusMarkup(
      remediationStatus('active', { contentVerified: false }),
    );
    assert.match(html, /<p>Published script content could not be read back\.<\/p>/);
    assert.match(html, /data-state="active"/);
    for (const contentVerified of [true, null, undefined])
      assert.doesNotMatch(
        f.c.remediationStatusMarkup(remediationStatus('active', { contentVerified })),
        /could not be read back/,
      );
  }
});
test('live status protects role actions, validates consent URL and escapes external facts', () => {
  for (const role of ['viewer', 'operator', 'admin']) {
    const f = fixture(role),
      status = remediationStatus('error', {
        detail: '<script>bad</script>',
        script: { contentHash: '<img>'.repeat(10) },
        assignments: {
          count: '<count>',
          scope: '<scope>',
          schedule: { kind: 'hourly', interval: '<hours>' },
        },
        summary: {
          collectedAt: '<time>',
          states: '<states>',
          parsed: '<parsed>',
          unparseable: '<bad>',
          markerless: '<empty>',
          failedMarkerDevices: '<failed>',
          truncated: true,
          identityAvailable: false,
        },
        effectiveness: { attempted: 4, recovered: 2 },
      });
    f.c.state.permissions = {
      consentUrl: 'https://login.microsoftonline.com/directory-a/adminconsent?client_id=example',
    };
    let html = f.c.remediationStatusMarkup(status);
    assert.doesNotMatch(html, /<script>|<img>|<count>|<scope>|<hours>|<states>/);
    assert.match(html, /not enough data/);
    assert.match(html, /aggregate counts only/);
    assert.match(html, /Grant admin consent in Microsoft Entra/);
    assert.equal(html.includes('id="uh-reconcile"'), role === 'admin');
    assert.equal(html.includes('id="uh-view-scripts"'), role !== 'viewer');
    for (const url of [
      'javascript:bad()',
      'https://evil.example/adminconsent',
      'https://login.microsoftonline.com/other/adminconsent?client_id=example',
      'https://login.microsoftonline.com/directory-a/adminconsent?client_id=example&client_secret=secret',
    ]) {
      f.c.state.permissions.consentUrl = url;
      html = f.c.remediationStatusMarkup(status);
      assert.doesNotMatch(html, /href=/);
    }
  }
});
test('device-reported drawer facts have their own label and age and escape every value', () => {
  const f = fixture();
  const html = f.c.updateHealthDrawerMarkup(
    issue({
      deviceReported: {
        devices: '<devices>',
        classes: { '<class>': '<count>' },
        latestAt: '<time>',
      },
    }),
  );
  assert.match(html, /Intune report · Device report/);
  assert.match(html, /Latest device report/);
  assert.doesNotMatch(html, /<devices>|<class>|<count>|<time>/);
});
test('reconcile prevents double submission, ignores stale responses and handles errors safely', async () => {
  const f = fixture();
  await f.c.loadUpdateHealth();
  const button = f.node('#uh-reconcile');
  let resolve;
  f.c.response = () =>
    new Promise((r) => {
      resolve = r;
    });
  const first = f.c.remediationAction('reconcile', button, 'customer-a:directory-a');
  await f.c.remediationAction('reconcile', button, 'customer-a:directory-a');
  assert.equal(f.requests.filter((r) => r.method === 'POST').length, 1);
  assert.equal(button.disabled, true);
  f.c.tenantId = 'customer-b';
  resolve({ state: 'active' });
  await first;
  assert.equal(
    f.requests.filter((r) => r.method === 'GET' && r.path.includes('customer-b')).length,
    0,
  );
  f.c.tenantId = 'customer-a';
  f.c.response = () => {
    throw Error('<unsafe>');
  };
  await f.c.remediationAction('reconcile', button, 'customer-a:directory-a');
  assert.match(f.c.remediationStatusMarkup(remediationStatus()), /operation could not complete/);
  assert.doesNotMatch(f.c.remediationStatusMarkup(remediationStatus()), /unsafe/);
  f.c.currentUser.role = 'operator';
  const count = f.requests.length;
  await f.c.remediationAction('reconcile', button, 'customer-a:directory-a');
  assert.equal(f.requests.length, count);
});
test('remove requires repeated customer name and cancellation writes nothing', async () => {
  const f = fixture();
  await f.c.loadUpdateHealth();
  f.c.response = () => ({
    settings: effective(),
    issues: [],
    remediation: remediationStatus('inactive', { mode: 'off' }),
    counts: {},
  });
  const button = f.node('#uh-remove-scripts');
  await f.c.remediationAction('remove', button, 'customer-a:directory-a');
  assert.equal(f.confirmations.at(-1).confirmValue, 'Example customer');
  assert.equal(
    f.requests.find((r) => r.path.endsWith('/remove')).body.customerName,
    'Example customer',
  );
  f.c.confirmAction = async () => false;
  const count = f.requests.length;
  await f.c.remediationAction('remove', button, 'customer-a:directory-a');
  assert.equal(f.requests.length, count);
});
test('scripts drawer is read only, copies only hashes and suppresses stale or viewer responses', async () => {
  const f = fixture('operator'),
    script = { name: '<script>.ps1', sha256: '<hash>', text: '<img src=x>\nRestart-Service IME' };
  f.c.response = () => ({ scripts: [script] });
  await f.c.remediationScriptsDrawer();
  const html = f.node('#modal-body').innerHTML;
  assert.match(html, /exact files the console publishes/);
  assert.match(html, /Copy hash/);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<textarea|<script>|contenteditable/);
  const hashButton = f.node('#hash');
  hashButton.dataset.uhCopyHash = '0';
  f.c.document.querySelectorAll = () => [hashButton];
  await f.c.remediationScriptsDrawer();
  await hashButton.onclick();
  assert.equal(f.messages.at(-1), '<hash>');
  let resolve;
  f.c.response = () =>
    new Promise((r) => {
      resolve = r;
    });
  const pending = f.c.remediationScriptsDrawer();
  const loading = f.node('#modal-body').innerHTML;
  f.c.tenantId = 'customer-b';
  resolve({ scripts: [script] });
  await pending;
  assert.equal(f.node('#modal-body').innerHTML, loading);
  f.c.currentUser.role = 'viewer';
  const count = f.requests.length;
  await f.c.remediationScriptsDrawer();
  assert.equal(f.requests.length, count);
});

test('several stale applications keep one visible bulk action and a review button per application in the table', () => {
  const f = fixture('operator');
  const row = (n) => ({
    recipeId: 'recipe-' + n,
    expectedBuildId: 'build-' + n,
    application: 'Application ' + n,
    version: '1.0',
    state: 'behind',
    reasons: [],
    unknown: [],
  });
  const rows = [row(1), row(2), row(3), row(4)];
  const many = f.c.contentRefreshBulkActions(rows, '');
  assert.equal((many.match(/id="content-refresh-bulk"/g) || []).length, 1);
  assert.doesNotMatch(many, /<details|data-content-refresh-build/);
  // The bulk action reads the loaded rows; each application still keeps its own review button.
  const table = f.c.contentRefreshTable(rows, []);
  assert.equal((table.match(/data-content-refresh-build="/g) || []).length, 4);
  assert.match(table, /aria-label="Review refresh for Application 1 1\.0"/);
  const one = f.c.contentRefreshBulkActions([row(1)], '');
  assert.doesNotMatch(one, /content-refresh-bulk/);
  assert.match(f.c.contentRefreshTable([row(1)], []), /data-content-refresh-build="build-1"/);
  f.c.currentUser.role = 'viewer';
  assert.equal(f.c.contentRefreshBulkActions(rows, ''), '');
  assert.doesNotMatch(f.c.contentRefreshTable(rows, []), /data-content-refresh-build/);
});

test('a stale publication rebuild button carries the publication version', () => {
  const f = fixture('operator');
  const stale = (recipeId, version) => ({
    state: 'behind',
    recipeId,
    expectedBuildId: null,
    application: 'Application',
    version,
  });
  const markup = f.c.contentRefreshActionsMarkup([
    stale('recipe-1', '1.2.3'),
    stale('recipe-1', '2.0.0'),
  ]);
  assert.match(
    markup,
    /data-content-refresh-rebuild="recipe-1" data-content-refresh-version="1.2.3"/,
  );
  assert.match(markup, /data-content-refresh-version="2.0.0"/);
  assert.match(markup, /Build package · Application 1.2.3/);
  assert.equal((markup.match(/data-content-refresh-rebuild=/g) || []).length, 2);
});

test('approval expiry shows the effective deadline and says when the clock is paused', () => {
  const f = fixture('operator'),
    stored = '2030-01-01T00:00:00.000Z',
    effective = '2030-01-09T00:00:00.000Z';
  const waiting = (extra) =>
    f.c.updateHealthFixMarkup(
      fixIssue({
        fix: fix({ status: 'waiting', expiresAt: stored, effectiveExpiresAt: effective, ...extra }),
      }),
    );
  const started = new Date(Date.now() - 86400000).toISOString();
  const paused = waiting({ blockedReason: 'updates-paused', operatorWaitStartedAt: started });
  assert.match(
    paused,
    new RegExp(`Approval expires ${effective}, paused while updates are paused\.`),
  );
  assert.doesNotMatch(paused, new RegExp(stored));
  assert.match(
    waiting({ blockedReason: 'customer-disconnected', operatorWaitStartedAt: started }),
    /Approval expires 2030-01-09T00:00:00\.000Z, paused while the customer is disconnected\./,
  );
  const other = waiting({
    blockedReason: 'Another task for this application needs to finish first.',
  });
  assert.match(other, new RegExp(`Approval expires ${effective}\.`));
  assert.doesNotMatch(other, /paused while/);
  // Once the 14-day pause credit is used up, the deadline no longer moves.
  const capped = waiting({
    blockedReason: 'updates-paused',
    operatorWaitCreditMs: 14 * 86400000,
    operatorWaitStartedAt: new Date().toISOString(),
  });
  assert.doesNotMatch(capped, /paused while/);
  assert.match(capped, new RegExp(`Approval expires ${effective}\.`));
  // The cap is also reached by time spent in the current wait.
  const elapsed = waiting({
    blockedReason: 'updates-paused',
    operatorWaitCreditMs: 10 * 86400000,
    operatorWaitStartedAt: new Date(Date.now() - 5 * 86400000).toISOString(),
  });
  assert.doesNotMatch(elapsed, /paused while/);
  // Before the server has recorded the start of the wait, it credits nothing.
  assert.doesNotMatch(waiting({ blockedReason: 'updates-paused' }), /paused while/);
  assert.match(
    f.c.updateHealthFixMarkup(
      fixIssue({ fix: fix({ status: 'approved', expiresAt: stored, effectiveExpiresAt: null }) }),
    ),
    new RegExp(`Approval expires ${stored}\.`),
  );
  assert.match(
    f.c.updateHealthFixMarkup(fixIssue({ fix: fix({ status: 'approved', expiresAt: stored }) })),
    new RegExp(`Approval expires ${stored}\.`),
  );
});

test('Cancel is offered for approved and waiting fixes, also after a finished job, never to viewers', () => {
  for (const [role, shown] of [
    ['operator', true],
    ['admin', true],
    ['viewer', false],
  ]) {
    const f = fixture(role);
    for (const status of ['approved', 'waiting'])
      for (const jobs of [{}, { buildJobId: 'job-a', buildId: 'build-a' }])
        assert.equal(
          f.c
            .updateHealthFixMarkup(fixIssue({ fix: fix({ status, ...jobs }) }))
            .includes('Cancel fix'),
          shown,
        );
  }
  const f = fixture('operator');
  for (const status of ['building', 'publishing'])
    assert.doesNotMatch(
      f.c.updateHealthFixMarkup(fixIssue({ fix: fix({ status, buildJobId: 'job-a' }) })),
      /Cancel fix/,
    );
});

test('Cancel of an already applied fix shows the server message as the outcome and refreshes the fix', async () => {
  const f = fixture('operator');
  await f.c.loadUpdateHealth();
  const message = 'This fix was already applied. It is recorded as Fix applied.';
  f.c.response = (path, method) =>
    method === 'POST'
      ? { ...fix({ status: 'applied' }), message }
      : path.includes('/issues/')
        ? fixIssue({ fix: fix({ status: 'applied', appliedAt: '2030-01-02T00:00:00.000Z' }) })
        : { settings: effective(), issues: [] };
  await f.c.updateHealthFixAction(
    fixIssue({ fix: fix({ status: 'waiting' }) }),
    'cancel',
    f.node('#action'),
  );
  assert.ok(f.messages.includes(message));
  assert.ok(!f.messages.includes('Fix cancelled.'));
  assert.equal(f.node('#uh-fix-error').textContent, '');
  assert.ok(
    f.requests.some((r) => r.method === 'GET' && r.path.includes('/update-health/issues/')),
  );
  assert.match(
    f.c.updateHealthFixMarkup(fixIssue({ fix: fix({ status: 'applied' }) })),
    /Fix applied, waiting for devices to retry/,
  );
});

test('Cancel refused while the fix package update runs shows the server message and a Job history link', async () => {
  const f = fixture('operator');
  const message =
    "This fix's package update is queued or running. Cancel it from the package update in Job history.";
  f.c.response = () => {
    throw Object.assign(Error(message), { status: 409, code: 'FIX_JOB_RUNNING' });
  };
  const link = f.node('#uh-fix-jobs-link');
  link.hidden = true;
  await f.c.updateHealthFixAction(
    fixIssue({ fix: fix({ status: 'waiting' }) }),
    'cancel',
    f.node('#action'),
  );
  assert.equal(f.node('#uh-fix-error').textContent, message);
  assert.equal(link.hidden, false);
  assert.equal(f.messages.length, 0);
  assert.match(
    f.c.updateHealthFixMarkup(fixIssue({ fix: fix({ status: 'waiting' }) })),
    /<a href="#builds\/jobs" id="uh-fix-jobs-link" hidden>Open Job history<\/a>/,
  );
  // Any other conflict keeps the generic wording and no link.
  f.c.response = () => {
    throw Object.assign(Error('<stale>'), { status: 409 });
  };
  await f.c.updateHealthFixAction(
    fixIssue({ fix: fix({ status: 'waiting' }) }),
    'cancel',
    f.node('#action'),
  );
  assert.match(f.node('#uh-fix-error').textContent, /customer, settings or evidence changed/);
  assert.equal(link.hidden, true);
});

test('the rebuild setting starts automatic and saves its own override', async () => {
  const f = fixture();
  await f.c.loadUpdateHealth();
  const html = f.c.updateHealthSettingsFormMarkup(effective());
  const select = html.match(/<select name="uh-stale">([\s\S]*?)<\/select>/)[1];
  assert.deepEqual(
    [...select.matchAll(/<option value="([^"]+)" ?(selected)?>([^<]+)/g)].map((match) => [
      match[1],
      !!match[2],
      match[3],
    ]),
    [
      ['automatic', true, 'Automatic (default)'],
      ['manual', false, 'Only when I ask'],
    ],
  );
  assert.match(html, /data-uh-reset="staleRebuilds"/);
  const form = formFixture({ staleOverride: 'true' });
  form.values['uh-stale'] = 'manual';
  await f.c.saveUpdateHealthForm(form, false);
  assert.equal(f.requests.find((request) => request.method === 'PUT').body.staleRebuilds, 'manual');
});
