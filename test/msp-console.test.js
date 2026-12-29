import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserSource, consoleFormatSource } from './browser-source.js';

const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const hostile = '<img src=x onerror=alert(1)>';

function browser(scripts, globals = {}) {
  const context = vm.createContext({
    esc,
    badge: esc,
    date: esc,
    empty: (heading) => esc(heading),
    title: (_eyebrow, heading) => esc(heading),
    state: { tenant: { id: 'alpha', directoryId: 'directory' }, group: [] },
    tenantId: 'alpha',
    currentUser: { role: 'admin', tenantIds: ['*'] },
    URLSearchParams,
    ...globals,
  });
  vm.runInContext(consoleFormatSource, context);
  for (const name of scripts) vm.runInContext(browserSource(name), context);
  return context;
}

test('regression guard for the existing risk approval fallback for legacy rings without group arrays', () => {
  let html;
  const c = browser(['risk-ui.js', 'ring-ui.js', 'assignment-controls-ui.js'], {
    modal: (value) => (html = value),
    $: () => ({}),
  });
  c.riskRingApprovalForm(
    { application: 'Fixture application' },
    [{ version: '2.0', ring: { name: hostile, target: 'groups', intent: 'required' } }],
    () => assert.fail('Rendering must not approve a ring'),
    () => true,
  );
  assert.match(html, /No included groups/);
  assert.ok(html.includes(esc(hostile)));
  assert.ok(!html.includes(hostile));
});

test('retry-all waits for confirmation and sends the preview revision', async () => {
  const paths = [];
  const messages = [];
  const form = { isConnected: true, open: true };
  let html;
  const c = browser(['msp-management-ui.js'], {
    modalCheckpoint: () => () => true,
    $: () => form,
    modal: (markup) => (html = markup),
    customerName: () => hostile,
    perform: (work) => work(),
    toast: (message) => messages.push(message),
    api: async (...args) => {
      paths.push(args);
      return {
        id: 'plan-1',
        revision: 'exact revision',
        ready: true,
        targets: [{ targetId: 'target-1', tenantId: 'alpha', status: 'failed', errors: [] }],
      };
    },
  });
  for (const path of ['/campaigns/campaign-1', '/msp/bulk/bulk-1']) {
    paths.length = messages.length = 0;
    await c.reviewManagedRetryAll(path, () => {});
    assert.ok(html.includes(esc(hostile)));
    assert.ok(!html.includes(hostile));
    assert.equal(paths.length, 1);
    assert.equal(paths[0][0], path + '/retry-preview');
    await form.onsubmit({ preventDefault() {}, submitter: { disabled: false } });
    assert.equal(paths[1][0], path + '/resume');
    assert.equal(JSON.stringify(paths[1][2]), '{"planId":"plan-1","revision":"exact revision"}');
    assert.deepEqual(messages, ['Failed targets resumed.']);
  }
});

test('binding suggestions stay explicit and keep unrelated bindings when reviewed', () => {
  const c = browser(['msp-readiness-ui.js']);
  const entry = {
    groups: [
      { key: 'pilot', status: 'missing', ids: [], suggestions: [{ id: 'one', name: hostile }] },
    ],
    filters: [],
  };
  const html = c.bindingSuggestionFields(entry);
  assert.ok(html.includes(esc(hostile)));
  assert.ok(!html.includes(hostile));
  assert.ok(!html.includes(' selected'));
  const original = { groups: { unrelated: ['two'] }, filters: { edge: 'three' } };
  const merged = c.bindingDraft(original, { kind: 'groups', key: 'pilot', id: 'one' });
  assert.equal(JSON.stringify(merged.groups), '{"unrelated":["two"],"pilot":["one"]}');
  assert.deepEqual(original.groups, { unrelated: ['two'] });
});

test('scoped fleet navigation hides MSP boards from viewers and permits scoped operators', () => {
  const c = browser(['msp-fleet-ui.js', 'workspace-ui.js'], {
    currentUser: { role: 'viewer', tenantIds: ['alpha'] },
    isMsp: () => false,
  });
  const tabs = () =>
    vm.runInContext("sectionPages(navigationSections.find(s => s.key === 'customers'))", c);
  assert.ok(!tabs().some(([key]) => key === 'msp-fleet' || key === 'onboarding'));
  assert.doesNotMatch(c.mspFleetView(), /id="fleet-results"/);
  c.currentUser = { role: 'operator', tenantIds: ['alpha'] };
  assert.ok(tabs().some(([key]) => key === 'msp-fleet'));
  assert.ok(!tabs().some(([key]) => key === 'onboarding'));
});

test('customer switcher filters on input and Enter without showing IDs in unfiltered results', async () => {
  const dialog = { open: true },
    root = {
      isConnected: true,
      setAttribute() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    form = { requestSubmit: () => form.onsubmit({ preventDefault() {} }) },
    fields = { search: '', tags: '' },
    requests = [],
    pending = [];
  const id = '01234567-89ab-4def-8012-3456789abcde',
    customer = { id, name: hostile, tags: ['pilot', hostile], connectionStatus: 'offline' },
    response = { items: [customer], offset: 0, total: 1, nextOffset: null };
  const c = browser(['msp-fleet-ui.js'], {
    $: (selector) =>
      ({ '#modal': dialog, '#fleet-customers-results': root, '#fleet-customers-filter': form })[
        selector
      ],
    modal() {},
    FormData: class {
      get(name) {
        return fields[name];
      }
    },
    setTimeout: (callback) => {
      pending[0] = callback;
      return 1;
    },
    clearTimeout: () => {
      pending.length = 0;
    },
    api: async (path) => {
      requests.push(new URL(path, 'http://localhost').searchParams);
      return response;
    },
  });
  c.openFleetCustomerSwitcher();
  await new Promise(setImmediate);
  assert.match(root.innerHTML, /Offline/);
  assert.match(root.innerHTML, /<span>pilot<\/span>/);
  assert.ok(root.innerHTML.includes(esc(hostile)));
  assert.ok(!root.innerHTML.includes(hostile));
  assert.ok(!root.innerHTML.includes(id));

  fields.search = '01234567';
  form.oninput();
  fields.tags = ' pilot, priority ';
  form.oninput();
  assert.equal(requests.length, 1);
  await pending.pop()();
  assert.equal(requests[1].get('search'), '01234567');
  assert.deepEqual(requests[1].getAll('tag'), ['pilot', 'priority']);
  assert.ok(root.innerHTML.includes(`<small class="mono">${id}</small>`));

  fields.search = '';
  form.oninput();
  form.onkeydown({ key: 'Enter', preventDefault() {} });
  await new Promise(setImmediate);
  assert.equal(requests[2].get('search'), '');
  assert.equal(pending.length, 0);
  assert.ok(!root.innerHTML.includes(id));
});

test('device requests confirm by name and keep the reviewed device and directory in the request', async () => {
  const form = { isConnected: true },
    cancel = {},
    error = {},
    requests = [];
  let markup,
    closes = 0,
    current = true;
  const c = browser(['device-lookup-ui.js'], {
    $: (selector) =>
      ({
        '#device-action-form': form,
        '#device-action-cancel': cancel,
        '#device-action-error': error,
      })[selector],
    modal: (value) => (markup = value),
    closeModal: () => closes++,
    toast() {},
    api: async (path, method, body) => requests.push([path, method, { ...body }]),
  });
  const data = {
    device: { id: 'managed-device', name: 'Front desk & kiosk' },
    directoryRevision: 'reviewed-directory',
  };
  const open = (action) => c.reviewDeviceAction('alpha', data, action, () => current);
  open('syncDevice');
  assert.match(markup, /Front desk &amp; kiosk/);
  assert.doesNotMatch(markup, /managed-device|<input/);
  cancel.onclick();
  assert.equal(closes, 1);
  assert.equal(requests.length, 0);

  for (const action of ['syncDevice', 'createDeviceLogCollectionRequest']) {
    open(action);
    await form.onsubmit({ preventDefault() {}, submitter: { disabled: false } });
    assert.deepEqual(requests.at(-1), [
      '/tenants/alpha/device-lookup/managed-device/actions',
      'POST',
      { action, directoryRevision: 'reviewed-directory', confirmDeviceId: 'managed-device' },
    ]);
  }
  current = false;
  await form.onsubmit({ preventDefault() {}, submitter: { disabled: false } });
  assert.equal(requests.length, 2);
});

test('device evidence escapes app, inventory and wait strings and hides actions for viewers', () => {
  const c = browser(['device-reporting-ui.js', 'device-lookup-ui.js']);
  const html = c.deviceLookupResults(
    {
      device: { name: hostile, id: 'device' },
      appOutcomes: [
        {
          name: hostile,
          rows: [{ state: 'pendingInstall', detail: hostile }],
          waiting: { durationMs: 3900000, reason: hostile },
        },
      ],
      remediationEvidence: { markers: [{ markerId: hostile }] },
      software: { available: true, items: [{ name: hostile, publisher: hostile }] },
    },
    false,
  );
  assert.ok(!html.includes(hostile));
  assert.ok(html.includes(esc(hostile)));
  assert.match(html, /1 hour · 5 minutes/);
  assert.doesNotMatch(html, /data-device-action/);
});

test('report email restores a validated ID across sign-in and builds a same-origin artifact path', () => {
  const id = '12345678-1234-4234-8234-123456789abc';
  const cache = new Map();
  const c = browser(['notification-navigation.js'], {
    Date: class extends Date {
      static now() {
        return Date.parse('2026-11-10T12:00:00Z');
      }
    },
    location: { search: '', hash: '' },
    sessionStorage: {
      getItem: (key) => cache.get(key),
      setItem: (key, value) => cache.set(key, value),
      removeItem: (key) => cache.delete(key),
    },
  });
  for (const [value, expected] of [
    [id, id],
    ['//evil.example/report', undefined],
  ]) {
    c.location = {
      search: '?customer=alpha&notification=1&report=' + encodeURIComponent(value),
      hash: '#customer-reports',
    };
    c.rememberNotificationNavigation();
    c.location = { search: '', hash: '' };
    assert.equal(c.takeNotificationNavigation([{ id: 'alpha' }])?.report, expected);
  }
  assert.equal(
    c.notificationReportPath('alpha', id),
    '/api/tenants/alpha/customer-reports/' + id + '/artifact/pdf',
  );
  assert.equal(c.notificationReportPath('alpha', '../report'), null);
  assert.equal(c.notificationReportPath('../alpha', id), null);
  assert.equal(c.notificationReportPath('alpha', 'A'.repeat(64)), null);
  assert.equal(c.notificationReportPath('alpha', 'a'.repeat(63)), null);
  assert.equal(c.notificationReportPath('alpha', 'a'.repeat(64) + '\n'), null);
});

test('report logo preflight rejects invalid PNG headers and dimensions before encoding or upload', async () => {
  const valid = readFileSync(new URL('../public/brand/icon-192.png', import.meta.url));
  const wrongSignature = Buffer.from(valid);
  wrongSignature[7] = 0;
  const missingHeader = Buffer.from(valid);
  missingHeader.write('IDAT', 12);
  const wide = Buffer.from(valid);
  wide.writeUInt32BE(2049, 16);
  const zeroHeight = Buffer.from(valid);
  zeroHeight.writeUInt32BE(0, 20);
  const status = {},
    writes = [],
    submit = { name: '', disabled: false };
  const input = { files: [] };
  const form = {
    elements: { namedItem: () => input },
    isConnected: true,
    querySelectorAll: () => [submit],
  };
  let encoded = 0;
  const c = browser(['customer-reports-ui.js'], {
    $: (selector) =>
      ({
        '#modal': { open: true },
        '#report-logo-cancel': {},
        '#report-logo-form': form,
        '#report-logo-error': status,
      })[selector],
    modal() {},
    closeModal() {},
    render() {},
    toast() {},
    whileWaiting: (work) => work,
    btoa: (binary) => {
      encoded++;
      return btoa(binary);
    },
    api: async (_path, method, payload) => {
      if (method === 'PUT') writes.push(payload);
      return { revision: 0, source: 'none' };
    },
  });
  await c.editCustomerReportLogo(false, { firstElementChild: { isConnected: true } });
  for (const bytes of [Buffer.from('not a PNG'), wrongSignature, missingHeader, wide, zeroHeight]) {
    input.files = [{ size: bytes.length, arrayBuffer: async () => Uint8Array.from(bytes).buffer }];
    await form.onsubmit({ preventDefault() {}, submitter: submit });
    assert.equal(status.textContent, 'Use a valid PNG up to 256 KiB and 2048 × 2048 pixels');
  }
  assert.equal(encoded, 0);
  assert.equal(writes.length, 0);
  input.files = [{ size: valid.length, arrayBuffer: async () => Uint8Array.from(valid).buffer }];
  await form.onsubmit({ preventDefault() {}, submitter: submit });
  assert.equal(encoded, 1);
  assert.equal(writes[0].logoBase64, valid.toString('base64'));
});

test('linked report requests only its authenticated PDF and reports expiry without downloading', async () => {
  const id = '12345678-1234-4234-8234-123456789abc';
  const fetches = [];
  const status = {};
  let response = { status: 404 };
  let download;
  const root = {
    dataset: {},
    querySelector: (selector) => (selector === '.actions' ? { append() {} } : status),
    append() {},
  };
  const c = browser(['notification-navigation.js', 'customer-reports-ui.js'], {
    location: { search: '', hash: '' },
    fetch: async (...args) => {
      fetches.push(args);
      return response;
    },
    document: {
      createElement: () => ({
        click() {
          download = { href: this.href, name: this.download };
        },
        remove() {},
      }),
    },
    URL: { createObjectURL: () => 'blob:fixture', revokeObjectURL() {} },
    setTimeout: () => {},
  });
  const target = { customer: 'alpha', report: id };
  await c.openLinkedCustomerReport(target, root, () => true);
  assert.match(status.textContent, /unavailable or expired/);
  assert.equal(download, undefined);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0][0], '/api/tenants/alpha/customer-reports/' + id + '/artifact/pdf');
  assert.equal(fetches[0][1].credentials, 'same-origin');
  assert.equal(fetches[0][1].redirect, 'error');
  response = { ok: true, headers: { get: () => 'application/pdf' }, blob: async () => ({}) };
  await c.openLinkedCustomerReport(target, root, () => true);
  assert.deepEqual(download, { href: 'blob:fixture', name: 'patch-report-' + id + '.pdf' });
});

test('a report destination without a mail server is shown but not newly chosen', () => {
  const choice = (role, changes, schedule) =>
    browser(['customer-reports-ui.js'], { currentUser: { role } }).customerReportDestination(
      { id: 'mail', name: 'Operations', type: 'smtp', enabled: true, configured: true, ...changes },
      { enabled: true, destinationIds: [], ...schedule },
    );
  assert.doesNotMatch(choice('admin', {}), /disabled|mail server/);
  const missing = choice('admin', { configured: false });
  assert.match(missing, /disabled>Operations.*\(No mail server\)/);
  assert.match(missing, /href="#notifications"[^>]*>Set up mail server/);
  assert.doesNotMatch(choice('operator', { configured: false }), /Set up mail server/);
  // One the schedule already uses stays selected, so saving something else does not drop it.
  const used = choice('admin', { configured: false }, { destinationIds: ['mail'] });
  assert.match(used, /checked\s*>Operations.*\(No mail server\)/);
});

test('workspace count mentions local packaging only when visible', () => {
  const c = browser(['msp-ui.js'], {
    consoleDetailReady: () => true,
    consoleFigures: (rows) => rows[0][2],
    button: () => '',
    consoleCount: String,
  });
  vm.runInContext('fleet={customers:[],counts:{},campaigns:[],jobs:[]}', c);
  assert.doesNotMatch(c.mspBoard(), /Includes local packaging/);
  vm.runInContext("fleet.customers.push({id:'local'})", c);
  assert.match(c.mspBoard(), /Includes local packaging/);
});

test('only the last requested retry opens and names its customer and application', async () => {
  for (const campaign of [false, true])
    for (const sequence of [
      ['one', 'two'],
      ['one', 'all'],
      ['all', 'two'],
    ])
      for (const reversed of [false, true]) {
        const requests = [],
          dialogs = [],
          anchor = { isConnected: true, open: true };
        const c = browser(['msp-management-ui.js'], {
          $: () => anchor,
          modal: (html) => dialogs.push(html),
          customerName: () => hostile,
          api: () => {
            const r = Promise.withResolvers();
            requests.push(r);
            return r.promise;
          },
        });
        const source = browserSource('app.js');
        vm.runInContext(
          source.slice(
            source.indexOf('let modalVersion'),
            source.indexOf('function updateModalName'),
          ),
          c,
        );
        const attempts = sequence.map((id) =>
          id === 'all'
            ? c.reviewManagedRetryAll('/x', () => {})
            : campaign
              ? c.reviewManagedCampaignTarget('/x', () => {}, anchor, hostile, id + '<app>')
              : c.reviewManagedBulkTarget('/x', anchor, hostile, id + '<app>'),
        );
        for (const i of reversed ? [1, 0] : [0, 1]) {
          requests[i].resolve({ completed: [], step: 'apply', targets: [] });
          await attempts[i];
        }
        assert.equal(dialogs.length, 1);
        if (sequence[1] === 'all') assert.match(dialogs[0], /Retry all failed/);
        else {
          assert.ok(dialogs[0].includes(esc(hostile)));
          assert.ok(dialogs[0].includes(esc('two<app>')));
          assert.ok(!dialogs[0].includes(hostile));
        }
      }
});
