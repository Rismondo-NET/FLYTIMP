import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { DOMParser } from '@xmldom/xmldom';
import { sourceIssuePresentation } from '../server/source-issues.js';
import { sourceFailureCatalogue } from '../server/source-failures.js';
import { consoleFormatSource } from './browser-source.js';

const source = readFileSync(new URL('../public/home-ui.js', import.meta.url), 'utf8');
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const app = { id: 'profile', name: 'draw.io', profileName: 'Default' };
const decision = {
  code: 'NO_COMPATIBLE_VARIANT',
  class: 'decision',
  firstSeenAt: '2026-12-17T12:00:00Z',
  lastGoodVersion: '32.8.8',
  message: '<script>technical record</script>',
  details: {
    rejectedVariants: [
      {
        type: 'msi',
        scope: 'unknown',
        architecture: 'x64',
        mismatches: [{ key: 'locale', expected: 'en-US', actual: 'de-DE' }],
      },
      {
        type: 'exe',
        scope: 'machine',
        architecture: 'x64',
        mismatches: [{ key: 'locale', expected: 'en-US', actual: 'de-DE' }],
      },
    ],
  },
};
function sourceDialog(issue, role = 'operator', recipe = app) {
  const name = [recipe.name, recipe.profileName !== 'Default' && recipe.profileName]
    .filter(Boolean)
    .join(' · ');
  const nodes = new Map(),
    calls = [];
  const c = fixture({
    state: { recipe: [recipe] },
    currentUser: { role },
    scoped: async () => ({
      ...issue,
      ...sourceIssuePresentation(issue, { application: name, updatesEnabled: true }),
    }),
    modalCheckpoint: () => () => true,
    modal: (html) => {
      c.html = html;
    },
    $: (selector) => {
      if (!nodes.has(selector)) nodes.set(selector, {});
      return nodes.get(selector);
    },
    closeModal() {},
    applicationForm: async (id) => calls.push(['editor', id]),
    bindInstallationContextRecovery: () => calls.push(['bind reviewed switch']),
    sourcePackageFormatActions: (_, editable) =>
      editable ? '<button class="primary">Create profile for this installer</button>' : '',
  });
  return { c, nodes, calls };
}
test('source decision names the app, explains both exact language mismatches, and shows one primary action', async () => {
  const { c, nodes, calls } = sourceDialog(decision);
  await c.showSourceIssue(app.id);
  assert.match(
    c.html,
    /<h2 class="source-issue-heading" tabindex="-1" autofocus>draw\.io: choose an installer<\/h2>/,
  );
  assert.match(
    c.html,
    /Automatic updates for draw\.io are on hold at 32\.8\.8 since Dec 17\. The publisher offers installers, but none matches the settings saved in this profile\./,
  );
  assert.match(c.html, /MSI.*x64 · Install scope not stated.*EXE.*x64 · All users/s);
  assert.equal(
    c.html.match(/Profile expects language en-US\. This installer has de-DE\./g).length,
    2,
  );
  assert.equal(c.html.match(/class="primary"/g).length, 1);
  assert.doesNotMatch(
    c.html,
    /<script>|data-family-key|Inspect variants|Review installation context/,
  );
  const control = nodes.get('#application-form [name="filters"]:not([type="hidden"])');
  // The field is first queried after opening the editor.
  nodes.set('#application-form [name="filters"]:not([type="hidden"])', {
    ...control,
    closest: () => ({ getAttribute: () => 'source-tab' }),
    scrollIntoView: () => calls.push('scroll filters'),
    focus: () => calls.push('focus filters'),
  });
  nodes.set('#source-tab', { click: () => calls.push('source tab') });
  await nodes.get('#source-issue-profile').onclick();
  assert.deepEqual(calls, [
    ['bind reviewed switch'],
    ['editor', app.id],
    'source tab',
    'scroll filters',
    'focus filters',
  ]);
});

test('Edit profile reports a profile that cannot be loaded', async () => {
  const { c, nodes } = sourceDialog(decision);
  const reported = [];
  c.perform = (fn) => Promise.resolve(fn()).catch((error) => reported.push(error.message));
  c.applicationForm = async () => {
    throw Error('This application is no longer available.');
  };
  await c.showSourceIssue(app.id);
  await nodes.get('#source-issue-profile').onclick();
  assert.deepEqual(reported, ['This application is no longer available.']);
});

for (const [fallback, issue] of [
  [
    'evidence',
    { evidence: { variants: [{ type: 'exe', scope: 'machine', architecture: 'arm64' }] } },
  ],
  [
    'alternatives',
    { details: { alternatives: [{ key: 'legacy-key', type: 'exe', scope: 'machine' }] } },
  ],
])
  test('older source decision uses ' + fallback + ' without technical error wording', async () => {
    const { c } = sourceDialog({ ...decision, details: undefined, ...issue });
    await c.showSourceIssue(app.id);
    assert.match(c.html, /<strong>EXE<\/strong>.*All users/);
    assert.match(
      c.html,
      fallback === 'evidence'
        ? /earlier check did not record the exact reason/
        : /data-family-key="legacy-key".*Use this installer/,
    );
  });

test('each safe choice is in its own row and the viewer sees no write controls', async () => {
  const issue = {
    ...decision,
    details: {
      rejectedVariants: [
        { ...decision.details.rejectedVariants[0], familyKey: 'msi-choice' },
        { ...decision.details.rejectedVariants[1], familyKey: 'exe-choice' },
      ],
    },
  };
  for (const role of ['operator', 'viewer']) {
    const { c, calls } = sourceDialog(issue, role);
    await c.showSourceIssue(app.id);
    assert.match(c.html, /Close<\/button>/);
    if (role === 'viewer') {
      assert.doesNotMatch(
        c.html,
        /data-family-key|Edit profile|Check again|Hide until something changes/,
      );
      assert.deepEqual(calls, []);
    } else {
      assert.match(
        c.html,
        /<li><div><strong>MSI<\/strong>.*?data-family-key="msi-choice".*?<\/li><li><div><strong>EXE<\/strong>.*?data-family-key="exe-choice"/,
      );
      assert.match(c.html, /Check again.*Hide until something changes/);
      assert.doesNotMatch(c.html, /class="primary"/);
    }
  }
});

test('source dialog names the application and non-default profile for every source failure code and class', async () => {
  const fixtures = sourceFailureCatalogue.entries.map((entry) => ({
    ...entry.fixture.error,
    class: entry.class,
  }));
  fixtures.push({ code: 'INSTALLER_VERSION_MISMATCH', class: 'upstream-content' });
  for (const issue of fixtures) {
    const { c } = sourceDialog(issue, 'operator', { ...app, profileName: 'Pilot' });
    await c.showSourceIssue(app.id);
    assert.match(c.html, /<h2[^>]+>draw\.io · Pilot: [^<]+<\/h2>/, issue.code);
    assert.ok((c.html.match(/class="primary"/g) || []).length <= 1, issue.code);
    assert.doesNotMatch(
      c.html,
      /\b(?:scope|variant|evidence|recipe|fingerprint|installer family|machine-compatible)\b/i,
      issue.code,
    );
  }
});

test('source worklist uses the explanation shared by Home and notifications', () => {
  const { c } = sourceDialog(decision);
  const detail = 'Automatic updates are on hold at 32.8.8. Compare the installers.';
  const html = c.attentionWorklistMarkup(
    [
      {
        kind: 'source-issue',
        severity: 'warning',
        title: 'draw.io: choose an installer',
        detail,
        sourceIssue: { message: 'Technical failure details' },
      },
    ],
    false,
  );
  assert.match(html, /draw\.io: choose an installer/);
  assert.ok(html.includes(detail));
  assert.doesNotMatch(html, /Technical failure details/);
});

test('Edit profile attention actions open the editor for operators and the settings page for viewers', async () => {
  const action = {
    type: 'edit-profile',
    id: 'app',
    href: '#application/app/settings',
    label: 'Edit profile',
  };
  const calls = [];
  const c = fixture({ currentUser: { role: 'operator' }, applicationForm: (id) => calls.push(id) });
  await c.runAttentionAction({ action });
  assert.deepEqual(calls, ['app']);
  await assert.rejects(
    c.runAttentionAction({ action: { ...action, id: 'missing' } }),
    /Refresh the page/,
  );
  c.currentUser.role = 'viewer';
  await c.runAttentionAction({ action });
  assert.equal(c.location.hash, '#application/app/settings');
  assert.deepEqual(calls, ['app']);
});

test('Review publisher opens the profile at the publisher certificate, also from the application page', async () => {
  const calls = [];
  const c = fixture({
    page: 'application/app',
    currentUser: { role: 'operator' },
    applicationForm: async (id) => calls.push(['form', id]),
    showPublisherIdentityField: (signer) => calls.push(['field', signer.suggestion]),
  });
  const action = {
    type: 'edit-profile',
    id: 'app',
    signer: { publisher: 'Vendor', current: '*Vendor*', suggestion: 'CN="Vendor", O="Vendor"' },
    href: '#application/app/settings',
    label: 'Review publisher',
  };
  assert.match(c.attentionItemsMarkup([{ title: 'T', action }], false), />Review publisher</);
  await c.runAttentionAction({ action });
  assert.deepEqual(calls, [
    ['form', 'app'],
    ['field', 'CN="Vendor", O="Vendor"'],
  ]);
});

test('the catalogue identity is offered only for the publisher and the value of the warning', () => {
  const ui = readFileSync(new URL('../public/publisher-trust-ui.js', import.meta.url), 'utf8');
  const signer = { publisher: 'Vendor', current: '*Vendor*', suggestion: 'CN="V", O="V"' };
  const open = (values, warning = signer) => {
    const hints = [],
      listeners = {},
      use = {},
      label = { after: (hint) => hints.push(hint), scrollIntoView() {} },
      fields = {
        signerPattern: {
          value: values.pattern,
          closest: () => label,
          focus: () => (c.focused = true),
          dispatchEvent() {},
        },
        publisher: {
          value: values.publisher,
          addEventListener: (type, run) => (listeners[type] = run),
        },
        requireSignature: {
          checked: values.required ?? true,
          addEventListener: (type, run) => (listeners[type] = run),
        },
      };
    const c = vm.createContext({
      esc,
      Event,
      edited: 0,
      markModalEdited: () => c.edited++,
      document: {
        querySelector: () => ({ elements: { namedItem: (name) => fields[name] } }),
        createElement: () => ({ querySelector: () => use }),
      },
    });
    vm.runInContext(ui, c);
    c.showPublisherIdentityField(warning);
    assert.ok(c.focused);
    return { c, hints, listeners, use, fields };
  };
  const f = open({ publisher: 'Vendor', pattern: '*Vendor*' });
  assert.match(f.hints[0].innerHTML, /CN=&quot;V&quot;.*Use this identity/);
  f.use.onclick();
  assert.equal(f.fields.signerPattern.value, signer.suggestion);
  assert.equal(f.c.edited, 1, 'closing the form asks before it drops the value');
  f.fields.requireSignature.checked = false;
  f.listeners.change();
  assert.equal(f.hints[0].hidden, true, 'no build compares the certificate then');
  f.fields.requireSignature.checked = true;
  f.listeners.change();
  assert.equal(f.hints[0].hidden, false);
  f.fields.publisher.value = 'Other';
  f.listeners.input();
  assert.doesNotMatch(f.hints[0].innerHTML, /<button/);
  // The profile was corrected or belongs to another publisher since the warning was read.
  assert.deepEqual(open({ publisher: 'Vendor', pattern: 'CN="A", O="A"' }).hints, []);
  const other = open({ publisher: 'Other', pattern: '*Vendor*' });
  assert.match(other.hints[0].innerHTML, /Digital Signatures/);
  assert.doesNotMatch(other.hints[0].innerHTML, /<button/);
  const off = open({ publisher: 'Vendor', pattern: '*Vendor*', required: false });
  assert.equal(off.hints[0].hidden, true);
});

test('an application page offers no button that leads back to itself', () => {
  const button = (page, action, role = 'operator') =>
    fixture({ page, currentUser: { role } })
      .attentionItemsMarkup([{ title: 'T', action }], false)
      .includes('<button');
  const open = { type: 'application', id: 'app', label: 'Open application' };
  assert.equal(button('application/app', open), false);
  assert.equal(button('overview', open), true);
  assert.equal(button('application/other', open), true);
  assert.equal(button('application/app', { ...open, tab: 'versions' }), true);
  const companion = { ...open, href: '#application/app?companion=review' };
  assert.equal(button('application/app', companion), true);
  assert.equal(button('application/app', companion, 'viewer'), false);
  // The same page under another name.
  assert.equal(button('application/app', { ...open, tab: 'overview' }), false);
  assert.equal(button('application/app/overview', open), false);
  assert.equal(button('application/app', { ...open, href: '#application/app' }), false);
});

const items = Array.from({ length: 8 }, (_, index) => ({
  id: 'attention-' + index,
  customerId: 'a',
  customerName: 'Customer A',
  severity: index < 3 ? 'critical' : index < 6 ? 'warning' : 'info',
  title: 'Issue ' + index,
  application: 'Application ' + index,
  detail: 'Evidence <script> for issue ' + index,
  since: new Date(Date.now() - 7200000).toISOString(),
  action: { type: 'page', page: 'destination-' + index, label: 'Review issue ' + index },
}));
const attention = (rows, scope = 'a') => ({
  scope,
  items: rows,
  checkedAt: new Date().toISOString(),
  summary: { total: rows.length, critical: 3, warning: 3, info: 2 },
});

function fixture(overrides = {}) {
  const context = vm.createContext({
    esc,
    Date,
    Intl,
    URLSearchParams,
    title: (_eyebrow, heading, description, actions) =>
      `<div class="page-title"><h1>${esc(heading)}</h1><p>${esc(description)}</p>${actions}</div>`,
    button: (label, action) => `<button data-action="${action}">${esc(label)}</button>`,
    isMsp: () => true,
    tenants: [{ id: 'local' }, { id: 'a', name: 'Customer A' }, { id: 'b', name: 'Customer B' }],
    tenantId: 'a',
    currentUser: { role: 'admin' },
    page: 'overview',
    state: {
      tenant: { id: 'a', name: 'Customer A', directoryId: 'directory-a' },
      recipe: [{ id: 'app', name: 'Application' }],
      release: [],
      publication: [],
      deviceStatus: [],
      job: [{ id: 'finished-job', kind: 'build', status: 'succeeded' }],
    },
    jobKindLabel: (job) => job.kind,
    jobStatusLabel: (job) => job.status,
    jobApplication: () => 'Application',
    location: { hash: '' },
    localStorage: { setItem() {} },
    $: () => ({ value: '' }),
    showPickerCustomer() {},
    perform: (fn) => fn(),
    refresh: async () => {},
    document: { querySelectorAll: () => [] },
    ...overrides,
  });
  vm.runInContext(consoleFormatSource + source, context);
  context.rows = items;
  context.data = attention(items);
  vm.runInContext('attentionData=data', context);
  return context;
}
function render(context) {
  const html = vm.runInContext('homeView()', context);
  return new DOMParser().parseFromString(`<root>${html}</root>`, 'text/xml').documentElement;
}
test('Overview shows stale report age inline and opens the app report for a viewer', async () => {
  const opened = [];
  const c = fixture({
    currentUser: { role: 'viewer' },
    deviceReportingForm: async (id) => opened.push(id),
  });
  const item = {
    customerId: 'a',
    kind: 'updateHealth',
    severity: 'warning',
    title: 'Update health needs a fresh report',
    since: '2026-08-30T12:00:00Z',
    detail: 'The last report is 35 days old. A collection is scheduled.',
    action: { type: 'device-report', id: 'app', label: 'Open device report' },
  };
  const html = c.attentionWorklistMarkup([item], false);
  assert.match(html, /<p class="home-worklist-context">The last report is 35 days old/);
  assert.doesNotMatch(html, /<details|class="home-worklist-wait"/);
  assert.doesNotMatch(c.attentionItemsMarkup([item], false), /Waiting/);
  assert.match(html, /<button[^>]+>Open device report<\/button>/);
  await c.runAttentionAction(item);
  assert.deepEqual(opened, ['app']);
});
test('refreshing an all-customer Overview keeps stale evidence below other warnings', () => {
  const c = fixture();
  const current = {
    customerId: 'b',
    id: 'permissions',
    severity: 'warning',
    since: '2026-09-11T12:00:00Z',
  };
  const stale = {
    customerId: 'a',
    id: 'update-health:older',
    severity: 'warning',
    evidenceStale: true,
  };
  const refreshed = c.withCustomerAttention({ items: [current] }, 'a', {
    items: [stale, { ...stale, id: 'update-health:newer', since: '2026-09-01T12:00:00Z' }],
  });
  assert.deepEqual(
    Array.from(refreshed.items, (item) => item.id),
    ['permissions', 'update-health:newer', 'update-health:older'],
  );
});
const elements = (root, tag, className) =>
  Array.from(root.getElementsByTagName(tag)).filter(
    (node) => !className || node.getAttribute('class').split(/\s+/).includes(className),
  );
const actions = (root) =>
  elements(root, 'button')
    .filter((node) => node.hasAttribute('data-attention-index'))
    .map((node) => ({ dataset: { attentionIndex: node.getAttribute('data-attention-index') } }));

test('Overview keeps five priorities visible and every remaining item reachable with its original action index', () => {
  const context = fixture();
  const document = render(context);
  const lists = elements(document, 'ul', 'home-worklist');
  assert.equal(lists.length, 2);
  assert.equal(elements(lists[0], 'li').length, 5);
  const more = elements(document, 'details', 'home-worklist-more')[0];
  assert.ok(more, 'Remaining work is available through a native disclosure');
  assert.equal(more.hasAttribute('open'), false);
  assert.match(elements(more, 'summary')[0].textContent, /3 more/);
  assert.equal(elements(more, 'li').length, 3);
  assert.deepEqual(
    actions(document).map((node) => Number(node.dataset.attentionIndex)),
    [0, 1, 2, 3, 4, 5, 6, 7],
  );
  assert.deepEqual(
    elements(document, 'strong', 'home-worklist-title').map((node) => node.textContent),
    ['Issue 0', 'Issue 1', 'Issue 2', 'Issue 3', 'Issue 4', 'Issue 5', 'Issue 6', 'Issue 7'],
    'The server priority order is preserved across the disclosure boundary',
  );
  assert.match(
    document.textContent,
    /Needs attention8 total · 3 critical · 3 need review · 2 waiting/,
  );
  assert.equal(elements(document, 'script').length, 0);
  const details = elements(document, 'details', 'home-worklist-detail');
  assert.equal(details.length, 8);
  assert.ok(details.every((node) => !node.hasAttribute('open')));
  assert.match(details[7].textContent, /Evidence <script> for issue 7/);
  assert.match(document.textContent, /Waiting 2 h(?! ago)/);
});

test('an action in the remaining work disclosure navigates using its full-list index', async () => {
  const context = fixture();
  const buttons = actions(render(context));
  context.document.querySelectorAll = (selector) =>
    selector === '[data-attention-index]' ? buttons : [];
  vm.runInContext('bindHome()', context);
  await buttons[6].onclick();
  assert.equal(context.location.hash, 'destination-6');
  assert.equal(context.tenantId, 'a');
});

test('viewer worklists retain evidence while exposing only existing read actions', () => {
  const context = fixture({ currentUser: { role: 'viewer' } });
  context.data = attention([
    { ...items[0], action: { type: 'update-policy', id: 'app', label: 'Change update policy' } },
    { ...items[1], action: { type: 'job', id: 'job', label: 'Open job' } },
    { ...items[2], action: { type: 'source-issue', id: 'app', label: 'Review source' } },
  ]);
  vm.runInContext('attentionData=data', context);
  const document = render(context);
  assert.deepEqual(
    actions(document).map((node) => node.dataset.attentionIndex),
    ['1', '2'],
  );
  assert.match(document.textContent, /Evidence <script> for issue 0/);
  assert.doesNotMatch(document.textContent, /Change update policy|Add application/);
  assert.equal(elements(document, 'details', 'home-worklist-detail').length, 3);
});

test('all-customer work uses the displayed customer scope when a hidden item is opened', async () => {
  const context = fixture();
  context.refresh = async () => {
    context.state.tenant = context.tenants.find((tenant) => tenant.id === context.tenantId);
  };
  context.allData = attention(
    items.map((item, index) =>
      index === 6 ? { ...item, customerId: 'b', customerName: 'Customer B' } : item,
    ),
    'all',
  );
  vm.runInContext("homeScope='all';allAttention=allData", context);
  const document = render(context);
  assert.match(document.textContent, /All customers/);
  assert.match(document.textContent, /Attention across customers/);
  assert.doesNotMatch(document.textContent, /Add application/);
  assert.match(document.textContent, /Customer B/);
  assert.equal(elements(document, 'div', 'home-jobs-entry').length, 0);
  const buttons = actions(document);
  context.document.querySelectorAll = (selector) =>
    selector === '[data-attention-index]' ? buttons : [];
  vm.runInContext('bindHome()', context);
  await buttons[6].onclick();
  assert.equal(context.tenantId, 'b');
  assert.equal(vm.runInContext('homeScope', context), 'customer');
  assert.equal(context.location.hash, 'destination-6');
});

test('losing MSP scope binds the current-customer list even if the old scope selection was all', async () => {
  const context = fixture({ tenants: [{ id: 'a', name: 'Customer A' }] });
  context.allData = attention(
    [{ ...items[0], action: { type: 'page', page: 'stale-all' } }],
    'all',
  );
  vm.runInContext("homeScope='all';allAttention=allData", context);
  const buttons = actions(render(context));
  context.document.querySelectorAll = (selector) =>
    selector === '[data-attention-index]' ? buttons : [];
  vm.runInContext('bindHome()', context);
  await buttons[0].onclick();
  assert.equal(context.location.hash, 'destination-0');
});

test('Attention opens a retained job outside the workspace summary without reloading Home', async () => {
  const calls = [];
  const c = fixture({ showJobDetails: (id) => calls.push(id) });
  await c.runAttentionAction({ customerId: 'a', action: { type: 'job', id: 'older-job' } });
  assert.deepEqual(calls, ['older-job']);
});

test('Attention distinguishes an unavailable check from an empty list and retries in the same scope', async () => {
  const retry = {};
  const paths = [];
  const c = fixture({
    $: (selector) => (selector === '#home-attention-retry' ? retry : null),
    render: () => {},
    api: async (path) => {
      paths.push(path);
      if (paths.length === 1) throw Error('Temporary outage');
      return { items: [], summary: { total: 0, critical: 0, info: 0, warning: 0 } };
    },
  });
  vm.runInContext(readFileSync(new URL('../public/permissions-ui.js', import.meta.url), 'utf8'), c);
  c.tenantId = 'b';
  await c.refreshAttention();
  assert.match(render(c).textContent, /Couldn’t load attention items.*Temporary outage/s);
  assert.doesNotMatch(render(c).textContent, /Nothing needs attention|Evidence|0 total/);
  c.bindHome();
  await retry.onclick();
  assert.match(render(c).textContent, /Nothing needs attention/);
  assert.deepEqual(paths, ['/tenants/b/attention', '/tenants/b/attention']);
});

test('a failed global Attention refresh keeps the last list and retries without switching customers', async () => {
  const retry = {},
    calls = [];
  const c = fixture({
    $: (selector) => (selector === '#home-attention-retry' ? retry : null),
    render() {},
    api: async (path) => {
      calls.push(path);
      if (calls.length === 1) throw Error('Temporary outage');
      return { items: [], summary: { total: 0, critical: 0, info: 0, warning: 0 } };
    },
  });
  c.consoleCanReplaceView = () => true;
  vm.runInContext("homeScope='all';allAttention=data", c);
  await c.loadAllAttention();
  assert.match(render(c).textContent, /Last successful check/);
  assert.match(render(c).textContent, /Evidence/);
  c.bindHome();
  await retry.onclick();
  assert.match(render(c).textContent, /Nothing needs attention/);
  assert.deepEqual(calls, ['/attention', '/attention']);
});

test('Overview sends execution history to Jobs and retains first-run guidance and status freshness', () => {
  const context = fixture();
  const document = render(context);
  assert.doesNotMatch(document.textContent, /Recent work/);
  const entry = elements(document, 'div', 'home-jobs-entry')[0];
  assert.ok(entry);
  assert.ok(
    entry.parentNode.parentNode.getAttribute('class').split(' ').includes('attention-toolbar'),
  );
  assert.equal(entry.textContent, 'Job history');
  assert.doesNotMatch(document.textContent, /Open Jobs/);
  assert.match(elements(entry, 'a')[0].getAttribute('href'), /^#builds\/jobs$/);
  assert.match(document.textContent, /Assignments not checked yet/);
  context.state.recipe = [];
  const firstRun = render(context);
  assert.match(firstRun.textContent, /Get started/);
  assert.match(firstRun.textContent, /Find an application in the catalogue/);
  assert.ok(elements(firstRun, 'div', 'home-jobs-entry')[0]);
});

test('relative time includes one complete phrase and handles invalid dates', () => {
  const { ago, agoPhrase } = fixture();
  const now = Date.parse('2026-11-26T12:00:00Z');
  assert.equal(agoPhrase('2026-11-26T12:00:00Z', now), 'just now');
  assert.equal(agoPhrase('2026-11-26T11:55:00Z', now), '5 min ago');
  assert.equal(agoPhrase('2026-11-26T09:00:00Z', now), '3 h ago');
  assert.equal(agoPhrase('invalid', now), '—');
  assert.equal(ago('2026-11-26T11:55:00Z', now), '5 min');
});

test('Overview links each full metric to its existing destination with its count in the name', () => {
  const document = render(fixture());
  const figures = elements(document, 'div', 'console-figures')[0];
  assert.ok(figures);
  const links = elements(figures, 'a', 'console-figure');
  assert.deepEqual(
    links.map((link) => link.getAttribute('href')),
    [
      '#catalog?overview=all',
      '#catalog?overview=current',
      '#catalog?overview=update',
      '#reporting?overview=installations',
    ],
  );
  assert.match(links[0].getAttribute('aria-label'), /^Applications: \d+$/);
  const caption = elements(links[0], 'small')[0];
  assert.equal(links[0].getAttribute('aria-describedby'), caption.getAttribute('id'));
  assert.match(caption.textContent, /Intune apps/);
});

test('the shared application attention renderer keeps its full-detail default', () => {
  const context = fixture();
  const html = vm.runInContext('attentionItemsMarkup(rows,false)', context);
  assert.match(html, /class="attention-detail"/);
  assert.doesNotMatch(html, /home-worklist|<details/);
  assert.equal((html.match(/data-attention-index=/g) || []).length, 8);
});

test('the Overview Job history link opens the unfiltered history tab for the current customer', () => {
  const link = {},
    context = fixture({
      $: (selector) => (selector === '#home-job-history' ? link : { value: '' }),
      packageSection: 0,
      jobView: { tenant: 'b', query: 'stale', status: 'failed', limit: 10 },
    });
  assert.equal(
    elements(render(context), 'a', '').filter((a) => a.getAttribute('id') === 'home-job-history')
      .length,
    1,
  );
  vm.runInContext('bindHome()', context);
  assert.equal(typeof link.onclick, 'function');
  link.onclick();
  assert.equal(context.packageSection, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(context.jobView)), {
    tenant: 'a',
    query: '',
    status: 'all',
    limit: 50,
  });
});

test('the Company Portal attention item shows its detail and opens the companion review route', async () => {
  const location = { hash: '' };
  const c = fixture({ location });
  const item = {
    id: 'cp',
    customerId: 'a',
    kind: 'company-portal-not-updated',
    severity: 'warning',
    title: 'Company Portal installs are not updated',
    application: '<App>',
    detail: 'Users keep the version they installed.',
    action: {
      type: 'application',
      id: 'app',
      label: 'Add update-only companion',
      href: '#application/app?companion=review',
    },
  };
  const html = c.attentionWorklistMarkup([item], false);
  assert.match(html, /Users keep the version they installed/);
  assert.doesNotMatch(html, /<details/);
  assert.match(html, /<button[^>]+>Add update-only companion<\/button>/);
  assert.doesNotMatch(html, /<App>/);
  assert.match(c.attentionItemsMarkup([item], false), /Add update-only companion/);
  await c.runAttentionAction(item);
  assert.equal(location.hash, '#application/app?companion=review');
});

test('an attention kind this console does not know renders its label, detail and action', async () => {
  const location = { hash: '' };
  const c = fixture({ location });
  const item = {
    id: 'new',
    customerId: 'a',
    kind: 'kind-from-a-newer-server',
    severity: 'critical',
    title: 'Directory needs fresh review',
    detail: 'Review the directory before writes resume.',
    action: { type: 'future-action', label: 'Do <it>', href: '#settings/access' },
  };
  const html = c.attentionWorklistMarkup([item], false);
  assert.match(html, /Directory needs fresh review/);
  assert.match(html, /Review the directory before writes resume/);
  assert.match(html, /Do &lt;it&gt;/);
  await c.runAttentionAction(item);
  assert.equal(location.hash, '#settings/access');
  item.action.href = 'javascript:alert(1)';
  location.hash = '';
  await c.runAttentionAction(item);
  assert.equal(location.hash, '');
});

test('viewers get a neutral application route instead of the write action', async () => {
  const location = { hash: '' };
  const c = fixture({ location, currentUser: { role: 'viewer' } });
  const item = {
    id: 'cp',
    customerId: 'a',
    kind: 'company-portal-not-updated',
    severity: 'warning',
    title: 'Company Portal installs are not updated',
    detail: 'Users keep the version they installed.',
    action: {
      type: 'application',
      id: 'app',
      label: 'Add update-only companion',
      href: '#application/app?companion=review',
    },
  };
  for (const html of [
    c.attentionWorklistMarkup([item], false),
    c.attentionItemsMarkup([item], false),
  ]) {
    assert.match(html, /<button[^>]+>Open application<\/button>/);
    assert.doesNotMatch(html, /Add update-only companion/);
  }
  await c.runAttentionAction(item);
  assert.equal(location.hash, 'application/app');
  const unknown = { ...item, action: { type: 'future-action', label: 'Do it', href: '#settings' } };
  assert.doesNotMatch(c.attentionWorklistMarkup([unknown], false), /<button/);
  location.hash = '';
  await c.runAttentionAction(unknown);
  assert.equal(location.hash, '');
});

test('the optional setup list belongs to the customer overview of administrators', () => {
  const setup = readFileSync(new URL('../public/setup-ui.js', import.meta.url), 'utf8');
  const c = fixture({ consoleStaticContext: () => null, api: async () => [] });
  vm.runInContext(setup + ";setupOptionalKeys=['backup','logo']", c);
  assert.match(
    vm.runInContext('homeView()', c),
    /Set up when you need it[\s\S]*Backup[\s\S]*Company logo/,
  );
  vm.runInContext("homeScope='all'", c);
  assert.doesNotMatch(vm.runInContext('homeView()', c), /Set up when you need it/);
  vm.runInContext("homeScope='customer';currentUser={role:'operator'}", c);
  assert.doesNotMatch(vm.runInContext('homeView()', c), /setup-optional/);
});
