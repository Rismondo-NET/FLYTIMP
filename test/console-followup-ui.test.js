import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { browserDeclarations, consoleFormatSource } from './browser-source.js';
import { notificationConfigFixture } from './notifications-fixture.js';

function screen(file, globals = {}) {
  const context = createContext({
    date: (value) => String(value),
    esc: (value) =>
      String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;'),
    ...globals,
  });
  runInContext(consoleFormatSource, context);
  runInContext(readFileSync(new URL(`../public/${file}.js`, import.meta.url), 'utf8'), context);
  return context;
}

test('guided deployment disables only the inheritance choices named by the preview', () => {
  const c = screen('guided-deployment-ui');
  const options = c.flowFutureOptions({
    futureConflicts: { inherit: '<blocked>', inheritUpdate: null },
  });
  assert.match(options, /value="inherit"[^>]*disabled/);
  assert.doesNotMatch(options, /value="(?:inheritUpdate|upload|manual|keep)"[^>]*disabled/);
  assert.match(c.flowFutureWarnings({ inherit: '<blocked>' }), /&lt;blocked&gt;/);
});

test('customer secret expiration can be set, cleared, or left unchanged', () => {
  const c = screen('customer-ui');
  const elements = Object.fromEntries(
    Object.entries({
      name: 'Lab',
      directoryId: 'dir',
      clientId: 'app',
      authType: 'secret',
      clientSecret: '',
      clientSecretExpiresAt: '',
    }).map(([key, value]) => [key, { value }]),
  );
  assert.equal(Object.hasOwn(c.customerRequest({ elements }, {}), 'clientSecretExpiresAt'), false);
  elements.clientSecretExpiresAt.value = '2026-12-31T12:00:00+01:00';
  assert.equal(
    c.customerRequest({ elements }, {}).clientSecretExpiresAt,
    elements.clientSecretExpiresAt.value,
  );
  elements.clientSecretExpiresAt.value = '';
  assert.equal(
    c.customerRequest({ elements }, { clientSecretExpiresAt: '2026-12-31T11:00:00Z' })
      .clientSecretExpiresAt,
    null,
  );
});

test('waiting details cap device identifiers and escape server text', () => {
  const c = screen('update-health-ui');
  const html = c.updateHealthWaitingDevices({
    deviceCount: 102,
    devicesTruncated: true,
    devices: Array.from({ length: 102 }, (_, i) => ({
      deviceId: `<device${i}>`,
      since: '2026-10-08T00:00:00Z',
    })),
  });
  assert.match(html, /100 of 102/);
  assert.match(html, /&lt;device99&gt;/);
  assert.doesNotMatch(html, /device100|<device/);
});

test('troubleshooting exposes the waiting reason or clearly indicates it is unknown', () => {
  const c = screen('troubleshooting-ui');
  assert.match(
    c.investigationEvidenceData({
      kind: 'update-waiting',
      data: { since: null, version: '1', reason: null },
    }),
    /Reason.*Unknown/s,
  );
  assert.match(
    c.investigationEvidenceData({
      kind: 'update-waiting',
      data: { since: null, version: '1', reason: '<reason>' },
    }),
    /&lt;reason&gt;/,
  );
});

test('automation approval sends only the digest for the operation that was reviewed', async () => {
  const calls = [],
    markup = [],
    approve = { isConnected: true };
  const path = '/api/tenants/lab/automation/operations/publishes/plans/exact';
  const plan = {
    status: 'planned',
    reviewDigest: 'ab'.repeat(32),
    expiresAt: '2026-12-01T12:00:00Z',
    resourceName: '<Application>',
    preview: { version: '7' },
    request: { updatesOnly: true },
  };
  class ReviewClock extends Date {
    static now() {
      return Date.parse('2026-11-30T12:00:00Z');
    }
  }
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const c = screen('automation-ui', {
    Date: ReviewClock,
    page: 'automation-api',
    startupGeneration: 1,
    setTimeout: () => {},
    tenantId: 'lab',
    csrf: 'fixture-csrf',
    trackRequest: () => () => {},
    modal: (html) => markup.push(html),
    $: (id) =>
      ({
        '#modal': { open: true },
        '#automation-review-loading': { isConnected: true },
        '#automation-review-approve': approve,
      })[id],
    fetch: async (path, request) => {
      calls.push({
        path,
        method: request.method,
        csrf: request.headers['x-csrf-token'],
        body: request.body && JSON.parse(request.body),
      });
      return {
        ok: true,
        json: async () => (request.method === 'GET' ? plan : { ...plan, status: 'approved' }),
      };
    },
  });
  runInContext(browserDeclarations(app, ['api']), c);
  await c.loadAutomationReview({ id: 'lab', name: 'Lab' }, 'publishes', 'exact');
  assert.match(markup.at(-1), /&lt;Application&gt;/);
  const renderedDigest = markup.at(-1).match(/<p class="mono">([a-f0-9]{64})<\/p>/)?.[1];
  assert.equal(renderedDigest, plan.reviewDigest);
  await approve.onclick();
  assert.deepEqual(
    calls.splice(2).map((call) => call.path),
    ['/api/automation-requests'],
  );
  assert.deepEqual(calls, [
    { path, method: 'GET', csrf: 'fixture-csrf', body: undefined },
    {
      path: path + '/approve',
      method: 'POST',
      csrf: 'fixture-csrf',
      body: { reviewDigest: renderedDigest },
    },
  ]);
  assert.match(markup.at(-1), /<dd>Approved<\/dd>/);
});

test('credential creation blocks dismissal and shows the token even if navigation closes the form', async () => {
  const pending = Promise.withResolvers(),
    session = 3,
    markup = [];
  const submit = {},
    tokenField = { isConnected: true },
    fields = {};
  const form = {
    isConnected: true,
    elements: { namedItem: (name) => (fields[name] ??= {}) },
    querySelectorAll: () => [],
  };
  const dialog = {
    open: true,
    addEventListener(_name, handler) {
      this.onClose = handler;
    },
    removeEventListener() {},
  };
  const c = screen('automation-ui', {
    startupGeneration: session,
    tenants: [{ id: 'lab', name: 'Lab' }],
    closeModal() {},
    $: (id) =>
      ({
        '#automation-create-form': form,
        '#automation-create-cancel': {},
        '#automation-scope-field': {},
        '#automation-expiry-note': {},
        '#automation-create-error': {},
        '#automation-token-copy': {},
        '#automation-platform-note': {},
        '#automation-selected-customers': {},
        '#automation-credential-tags': {},
        '#automation-new-token': tokenField,
        '#automation-token-done': {},
        '#modal': dialog,
      })[id],
    modal(html) {
      markup.push(html);
      dialog.open = true;
    },
    FormData: class {
      get(name) {
        return { name: 'Pipeline', scope: 'selected', expires: '30', rate: '60' }[name];
      }
      getAll(name) {
        return name === 'customer' ? ['lab'] : ['jobs:read'];
      }
    },
    api: () => pending.promise,
    modalDismissHandler: () => {
      dialog.open = false;
    },
  });
  c.automationCreateForm();
  const issuing = form.onsubmit({ preventDefault() {}, submitter: submit });
  c.modalDismissHandler();
  assert.equal(dialog.open, true);
  form.isConnected = dialog.open = false;
  pending.resolve({ token: 'one-time-credential' });
  await issuing;
  assert.equal(tokenField.value, 'one-time-credential');
  assert.doesNotMatch(markup.at(-1), /one-time-credential/);
  dialog.onClose();
  assert.equal(
    tokenField.value,
    'one-time-credential',
    'a queued close from the old form leaves the new dialog intact',
  );
  dialog.open = false;
  dialog.onClose();
  assert.equal(tokenField.value, '');
});

test('risk findings show counts and put severity ahead of device count', () => {
  const c = screen('risk-ui', { currentUser: { role: 'viewer' } });
  const finding = (application, severity, deviceCount) => ({
    application,
    severity,
    deviceCount,
    assessed: true,
    exploited: [],
    cves: [],
  });
  const html = c.riskFindingsMarkup([
    finding('Critical small', 'critical', 2),
    finding('Warning big', 'warning', 888),
    finding('<Critical big>', 'critical', 777),
  ]);
  assert.ok(html.indexOf('&lt;Critical big&gt;') < html.indexOf('Critical small'));
  assert.ok(html.indexOf('Critical small') < html.indexOf('Warning big'));
  assert.match(html, /<td>777<\/td>/);
});

test('notification signing secrets appear only in their own one-time window', () => {
  const windows = [],
    closed = [];
  // Two rotations can be answered while the window of the first one is open.
  const createElement = () => {
    const part = () => ({}),
      own = { input: [part()], '[data-signing-copy]': [part()], '[role=status]': [part()] },
      done = {};
    let onClose;
    const dialog = {
      own,
      done,
      attributes: {},
      removed: 0,
      setAttribute: (name, value) => (dialog.attributes[name] = value),
      addEventListener: (_event, callback) => (onClose = callback),
      querySelectorAll: (selector) => own[selector],
      querySelector: () => done,
      showModal() {},
      close: () => onClose(),
      remove: () => dialog.removed++,
    };
    windows.push(dialog);
    return dialog;
  };
  const c = screen('notification-hub-ui', {
    modal: () => assert.fail('another dialog can be open'),
    placeToast() {},
    focusNotificationDestination: (id) => closed.push(id),
    document: { createElement, body: { append() {} } },
    $: () => assert.fail('each window finds its parts in itself'),
  });
  c.showNotificationSigningSecrets({ west: '<first-secret>' }, [{ id: 'west', name: '<West>' }]);
  c.showNotificationSigningSecrets({ east: 'second-secret' }, [{ id: 'east', name: 'East' }]);
  const [west, east] = windows.map(({ own }) => own.input[0]);
  assert.deepEqual([west.value, east.value], ['<first-secret>', 'second-secret']);
  assert.match(windows[0].innerHTML, /&lt;West&gt;/);
  assert.doesNotMatch(windows[0].innerHTML, /first-secret/);
  assert.notEqual(
    windows[0].attributes['aria-labelledby'],
    windows[1].attributes['aria-labelledby'],
  );
  windows[1].done.onclick();
  assert.deepEqual([west.value, east.value], ['<first-secret>', '']);
  windows[0].done.onclick();
  assert.equal(west.value, '');
  assert.deepEqual(closed, ['east', 'west']);
  assert.deepEqual(
    windows.map(({ removed }) => removed),
    [1, 1],
  );
});

test('a save shows generated signing secrets after its page was left and never caches them', async () => {
  const started = Promise.withResolvers(),
    response = Promise.withResolvers(),
    shown = [];
  const config = notificationConfigFixture({
    destinations: [{ id: 'ops', name: 'Operations', enabled: true }],
  });
  let current = true,
    stored;
  const c = screen('notification-destinations-ui', {
    startupGeneration: 3,
    api: async (_path, method) => {
      if (method !== 'PUT') return { config };
      started.resolve();
      return response.promise;
    },
    render() {
      assert.fail('The departed page should not redraw');
    },
    closeModal() {
      assert.fail('Navigation may have opened another dialog');
    },
    showNotificationSigningSecrets: (secrets) => shown.push(secrets.ops),
  });
  const target = {
    path: '/msp/notifications',
    expected: {},
    data: () => ({ config }),
    current: () => current,
    store: (data) => (stored = data),
  };
  const save = c.saveNotificationSettings(target, config, new Map([['timezone', 'UTC']]));
  await started.promise;
  current = false;
  response.resolve({ config, signingSecrets: { ops: 'new-signing-secret' } });
  assert.equal(await save, false);
  assert.deepEqual(shown, ['new-signing-secret']);
  assert.doesNotMatch(JSON.stringify(stored), /signing/);
});

test('rotation displays the signing secret after navigating away', async () => {
  const started = Promise.withResolvers(),
    response = Promise.withResolvers(),
    shown = [];
  let current = true,
    view = { version: 'before', config: { destinations: [{ id: 'ops' }] } };
  const c = screen('notification-destinations-ui', {
    startupGeneration: 3,
    perform: (work) => work(),
    confirmAction: async () => true,
    api: async (path, method) => {
      assert.equal(path, '/msp/notifications/destinations/ops/rotate-signing-secret');
      assert.equal(method, 'POST');
      started.resolve();
      return response.promise;
    },
    showNotificationSigningSecrets: (secrets) => shown.push(secrets.ops),
  });
  const rotate = c.rotateNotificationSecret(
    {
      path: '/msp/notifications',
      expected: {},
      current: () => current,
      data: () => view,
      store: (next) => (view = next),
    },
    { id: 'ops', name: 'Operations' },
  );
  await started.promise;
  current = false;
  response.resolve({ signingSecret: 'rotated-signing-secret', version: 'after', revision: 'r2' });
  await rotate;
  assert.deepEqual(shown, ['rotated-signing-secret']);
  assert.equal(view.version, 'after');
  assert.equal(view.config.destinations[0].revision, 'r2');
});

test('risk update commits the preview revision only after explicit review', async () => {
  const calls = [],
    jobs = [];
  const dialog = { open: true },
    loading = { isConnected: true };
  const c = screen('risk-ui', {
    tenantId: 'lab',
    state: { tenant: { directoryId: 'directory' } },
    currentUser: { role: 'operator' },
    modal() {},
    closeModal: () => {
      dialog.open = false;
    },
    $: (selector) => ({ '#modal': dialog, '#risk-action-loading': loading })[selector],
    api: async (path, method, body) => {
      calls.push([path, method, JSON.parse(JSON.stringify(body))]);
      return body.revision
        ? { id: 'queued-job' }
        : { preview: { version: '2', revision: 'reviewed', changed: ['<setting>'] } };
    },
    confirmAction: async (review) => {
      assert.equal(calls.length, 1);
      assert.match(review.detailsHtml, /&lt;setting&gt;/);
      return true;
    },
    refresh: async () => {},
    showJobDetails: (job) => jobs.push(job),
  });
  runInContext(
    "riskData = { findings: [{ id: 'finding/id', application: 'App', severity: 'warning' }] }",
    c,
  );
  await c.riskRemediationForm('finding/id', 'update-now');
  assert.deepEqual(calls, [
    ['/tenants/lab/risk/findings/finding%2Fid/remediation', 'POST', { action: 'update-now' }],
    [
      '/tenants/lab/risk/findings/finding%2Fid/remediation',
      'POST',
      { action: 'update-now', revision: 'reviewed' },
    ],
  ]);
  assert.deepEqual(jobs, ['queued-job']);
});

test('risk onboarding pre-fills the identified product and saves through the same finding', async () => {
  const calls = [];
  let editor;
  const c = screen('risk-ui', {
    tenantId: 'lab',
    state: { tenant: { directoryId: 'directory' } },
    currentUser: { role: 'operator' },
    modal() {},
    $: () => ({ isConnected: true, open: true }),
    api: async (path, method, body) => {
      calls.push([path, method, JSON.parse(JSON.stringify(body))]);
      return body.recipe
        ? { id: 'existing', reused: true }
        : { application: 'App', publisher: 'Publisher' };
    },
    applicationForm: (...args) => {
      editor = args;
    },
  });
  runInContext("riskData = { findings: [{id: 'finding', severity: 'warning'}] }", c);
  await c.riskRemediationForm('finding', 'onboard');
  assert.equal(editor[1].name, 'App');
  assert.equal(editor[1].publisher, 'Publisher');
  const recipe = { name: 'App', publisher: 'Publisher', source: 'evergreen' };
  assert.equal((await editor[5](recipe)).reused, true);
  assert.deepEqual(
    calls.map(([, , body]) => body),
    [{ action: 'onboard' }, { action: 'onboard', recipe }],
  );
});

test('unexpired partial plans can be resumed by a different scoped operator', () => {
  const c = screen('desired-configuration-ui');
  const expiry = '2026-10-08T13:00:00Z',
    now = Date.parse('2026-10-08T12:00:00Z');
  const plan = {
    actor: 'first',
    status: 'partial',
    startedAt: '2026-10-08T11:00:00Z',
    expiresAt: '2026-10-08T11:15:00Z',
    executionExpiresAt: expiry,
    resumedBy: '<operator>',
    resumedAt: '2026-10-08T11:30:00Z',
  };
  assert.equal(c.desiredPlanCanStart(plan, true, 'second', now), true);
  assert.equal(c.desiredPlanCanStart(plan, false, 'second', now), false);
  assert.equal(c.desiredPlanCanStart(plan, true, 'second', Date.parse(expiry)), false);
  assert.equal(
    c.desiredPlanCanStart({ ...plan, actor: 'automation:run' }, true, 'second', now),
    false,
  );
  assert.match(
    c.desiredPlanTiming(plan),
    /Execution expires.*2026-10-08T13:00:00Z.*&lt;operator&gt;/s,
  );
});

test('source deletion renders blockers as escaped text and never offers confirmation while blocked', async () => {
  let markup;
  const urls = [];
  const c = screen('custom-sources-ui', {
    modalCheckpoint: () => () => true,
    tenantId: 'lab',
    state: { tenant: { directoryId: 'directory' } },
    modal: (html) => {
      markup = html;
    },
    $: () => null,
    api: async (path) => {
      urls.push(path);
      return {
        version: '<2>',
        bytes: 1234,
        blockers: [{ kind: 'publication', id: 'ref', name: '<blocker>' }],
        revision: 'revision',
      };
    },
  });
  await c.customDeleteVersion('version/id');
  assert.deepEqual(urls, ['/tenants/lab/custom-source-versions/version%2Fid/deletion-preview']);
  assert.match(markup, /&lt;blocker&gt;.*ref/);
  assert.doesNotMatch(markup, /id="custom-delete-confirm"/);
});

test('risk ring approval sends the chosen rollout, ring index, and reviewed timestamp', async () => {
  const calls = [],
    form = { isConnected: true },
    dialog = { open: true };
  let markup;
  const c = screen('risk-ui', {
    tenantId: 'a',
    state: { group: [] },
    modal: (html) => (markup = html),
    $: (id) => ({ '#risk-ring-form': form, '#modal': dialog })[id],
    FormData: class {
      get() {
        return '1';
      }
    },
    assignmentTimingSummary: () => '',
    closeModal() {},
    refresh: async () => {},
    toast() {},
  });
  runInContext(readFileSync(new URL('../public/ring-ui.js', import.meta.url), 'utf8'), c);
  c.riskRingApprovalForm(
    { application: 'Example' },
    [
      { rolloutId: 'other', index: 0, ring: { name: 'First' }, expectedUpdatedAt: 'other-rev' },
      {
        rolloutId: 'selected',
        index: 2,
        ring: { name: 'Pilot' },
        expectedUpdatedAt: 'reviewed-rev',
      },
    ],
    async (body) => calls.push(JSON.parse(JSON.stringify(body))),
    () => true,
  );
  assert.match(markup, /No included groups/);
  await form.onsubmit({ preventDefault() {}, submitter: {} });
  assert.deepEqual(calls, [
    {
      action: 'accelerate-ring',
      approval: { rolloutId: 'selected', index: 2, expectedUpdatedAt: 'reviewed-rev' },
    },
  ]);
});

test('the shared campaign review commits only the approved targets and the reviewed revision', async () => {
  const requests = [],
    form = {},
    back = {},
    submit = { isConnected: true };
  const c = screen('msp-management-ui', {
    modalCheckpoint: () => () => true,
    state: { tenant: { name: 'Customer' } },
    modal() {},
    $: (id) => ({ '#managed-commit': form, '#managed-back': back })[id],
    crypto: { randomUUID: () => 'operation-key' },
    FormData: class {
      getAll() {
        return ['selected'];
      }
    },
    badge: (value) => value,
    perform: (work) => work(),
    api: async (path, method, body) =>
      requests.push([path, method, JSON.parse(JSON.stringify(body))]),
    closeModal() {},
    refresh: async () => {},
    toast() {},
  });
  c.reviewManagedCampaign(
    { name: 'Emergency set' },
    { planId: 'planned', revision: 'approved-revision', ready: 1, targets: [] },
    () => {},
  );
  form.onsubmit({ preventDefault() {}, target: form, submitter: submit });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, [
    [
      '/campaigns',
      'POST',
      {
        planId: 'planned',
        revision: 'approved-revision',
        operationKey: 'operation-key',
        targetIds: ['selected'],
      },
    ],
  ]);
});

test('bulk policy saves only reviewed applications with their own assignment source revisions', async () => {
  const form = { isConnected: true },
    loading = { isConnected: true },
    dialog = { open: true };
  const saved = [],
    requests = [];
  const c = screen('app-library-ui', {
    tenantId: 'lab',
    state: { tenant: { directoryId: 'directory' } },
    modal() {},
    closeModal() {},
    perform: (apply) => apply(),
    recipeName: (id) => id,
    $: (id) =>
      ({
        '#bulk-current-form': form,
        '#bulk-current-loading': loading,
        '#modal': dialog,
        '#bulk-current-cancel': {},
      })[id],
    FormData: class {
      getAll() {
        return ['1'];
      }
      has(name) {
        return name === 'timing-1';
      }
    },
    inheritancePreviewMarkup: () => '<p>Reviewed groups</p>',
    api: async (path) => {
      requests.push(path);
      const recipe = path.split('/')[4];
      return path.endsWith('update-policy')
        ? { updatedAt: `policy-${recipe}`, policy: {} }
        : { revision: `sources-${recipe}`, sources: [{ version: '1', assignments: [] }] };
    },
  });
  await c.reviewBulkCurrentPolicy(['first', 'second'], 'lab', 'directory', (payload) =>
    saved.push(JSON.parse(JSON.stringify(payload))),
  );
  assert.equal(requests.length, 4);
  assert.equal(saved.length, 0);
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(saved, [
    {
      action: 'policy',
      mode: 'current',
      recipeIds: ['second'],
      currentReviews: [
        {
          recipeId: 'second',
          expectedUpdatedAt: 'policy-second',
          deploymentScope: 'all',
          sourcesRevision: 'sources-second',
          behavior: 'preserve',
          retirePrevious: false,
          supersedePrevious: false,
          keepTiming: true,
        },
      ],
    },
  ]);
});

test('bulk policy review limits concurrent reads to four and select all skips unavailable sources', async () => {
  const boxes = [{ checked: false }, { checked: false }];
  const selectAll = {};
  const form = { isConnected: true, querySelectorAll: () => boxes, addEventListener() {} };
  const nodes = {
    '#bulk-current-form': form,
    '#bulk-current-loading': { isConnected: true },
    '#bulk-current-cancel': {},
    '#bulk-current-all': selectAll,
    '#modal': { open: true },
  };
  let active = 0;
  let peak = 0;
  let markup;
  const c = screen('app-library-ui', {
    tenantId: 'lab',
    state: { tenant: { directoryId: 'directory' } },
    modal: (html) => {
      markup = html;
    },
    closeModal() {},
    recipeName: (id) => id,
    $: (id) => nodes[id],
    inheritancePreviewMarkup: () => '',
    api: async (path) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      if (path.endsWith('update-policy')) return { policy: {} };
      return { revision: 'source', sources: path.includes('/c/') ? [] : [{ assignments: [] }] };
    },
  });
  await c.reviewBulkCurrentPolicy(['a', 'b', 'c'], 'lab', 'directory', () => {});
  assert.equal(peak, 4);
  assert.match(markup, /id="bulk-current-all"/);
  assert.match(markup, /value="2"[^>]+disabled/);
  selectAll.checked = true;
  selectAll.onchange();
  assert.deepEqual(
    boxes.map((box) => box.checked),
    [true, true],
  );
});

test('bulk rebuild sends exact-version revisions and identifies each publication result', async () => {
  const rows = ['a', 'b'].map((id) => ({
    publicationId: id,
    application: `App <${id}>`,
    recipeId: 'recipe',
    version: id,
    state: 'behind',
  }));
  const calls = [],
    renders = [],
    form = { isConnected: true };
  const c = screen('package-revisions-ui', {
    tenantId: 'lab',
    state: { tenant: { directoryId: 'directory' }, contentRefresh: { rows } },
    modal: (html) => renders.push(html),
    closeModal() {},
    $: (id) =>
      ({
        '#stale-rebuild-form': form,
        '#stale-rebuild-loading': { isConnected: true },
        '#modal': { open: true },
        '#stale-rebuild-jobs': {},
        '#stale-rebuild-error': {},
      })[id],
    FormData: class {
      getAll() {
        return ['0', '1'];
      }
    },
    api: async (path, method, body) => {
      calls.push([path, method, body && JSON.parse(JSON.stringify(body))]);
      return method === 'POST'
        ? {
            results: [
              { publicationId: 'a', status: 'queued' },
              { publicationId: 'b', status: 'failed', reason: '<review again>' },
            ],
          }
        : { revision: `review-${path.at(-1)}`, changed: [] };
    },
  });
  // Every page loads both scripts.
  runInContext(readFileSync(new URL('../public/update-health-ui.js', import.meta.url), 'utf8'), c);
  await c.reviewStaleRebuilds();
  assert.equal(calls.length, 2);
  await form.onsubmit({ preventDefault() {}, submitter: {} });
  assert.deepEqual(calls[2], [
    '/tenants/lab/content-refresh/queue-stale-rebuilds',
    'POST',
    {
      rows: [
        { publicationId: 'a', revision: 'review-a' },
        { publicationId: 'b', revision: 'review-b' },
      ],
    },
  ]);
  assert.match(
    renders.at(-1),
    /App &lt;a&gt;.*Queued.*App &lt;b&gt;.*Failed.*&lt;review again&gt;/s,
  );
});

test('reporting shows the collection limit and submits it with the directory check', async () => {
  const requests = [],
    form = {
      enabled: { checked: true },
      intervalHours: { value: '24' },
      querySelector: () => ({}),
    };
  let markup;
  const c = screen('permissions-ui', {
    modalCheckpoint: () => () => true,
    tenantId: 'lab',
    state: { tenant: { directoryId: 'directory' }, statusAutomation: { intervalHours: 24 } },
    modal: (html) => {
      markup = html;
    },
    closeModal() {},
    refresh: async () => {},
    toast() {},
    $: (id) => ({ '#status-automation-form': form, '#status-automation-cancel': {} })[id],
    FormData: class {
      get() {
        return '350';
      }
    },
    api: async (path, method, body) =>
      requests.push([path, method, JSON.parse(JSON.stringify(body))]),
  });
  c.statusAutomationForm();
  assert.match(markup, /name="maxApps" min="1" max="500" step="1" value="100"/);
  await form.onsubmit({ preventDefault() {}, target: form });
  assert.deepEqual(requests, [
    [
      '/tenants/lab/status-automation',
      'PUT',
      { enabled: true, intervalHours: 24, maxApps: 350, expectedDirectoryId: 'directory' },
    ],
  ]);
});

test('Overview delivers each new work item to its registered page', async () => {
  const location = {},
    c = screen('home-ui', { location, currentUser: { role: 'viewer' } });
  for (const [kind, page, tab] of [
    ['desired-configuration', 'deployments'],
    ['vm-validation', 'vm-validation'],
    ['transition', 'transitions'],
    ['updateHealth', 'update-health', 'issues'],
    ['licensed-source', 'custom-sources'],
    ['credential-expiry', 'customers'],
  ]) {
    const item = { kind, action: { type: 'page', page, tab } };
    assert.equal(c.attentionShowsDetail(item), true);
    await c.runAttentionAction(item);
    assert.equal(location.hash, [page, tab].filter(Boolean).join('/'));
  }
});

test('the expiry warning of a client secret opens its dialog at the click, for any customer', async () => {
  const opened = [],
    location = {},
    c = screen('home-ui', {
      location,
      tenantId: 'selected',
      tenants: [],
      currentUser: { role: 'admin' },
      customerSecretForm: (id) => opened.push(id) && id !== 'not-loaded',
      customerConnectionForm: () => assert.fail('the edit dialog is not the target'),
    });
  const item = (customerId, type = 'entra-secret') => ({
    kind: 'credential-expiry',
    customerId,
    credential: { type },
    action: { type: 'page', page: 'customers', label: 'Review credential' },
  });
  assert.equal(c.attentionActionLabel(item('other')), 'Enter new secret');
  assert.equal(c.attentionActionLabel(item('other', 'entra-certificate')), 'Review credential');
  void c.runAttentionAction(item('other'));
  assert.deepEqual(opened, ['other'], 'opened during the click, without a switch of the customer');
  assert.equal(location.hash, undefined);
  c.tenantId = 'not-loaded';
  await c.runAttentionAction(item('not-loaded'));
  assert.equal(location.hash, 'customers');
  c.currentUser.role = 'operator';
  assert.equal(c.attentionActionLabel(item('other')), 'Review credential');
});

test('candidate selectors escape captions, identifiers, and release versions', () => {
  const vm = screen('vm-validation-ui');
  assert.match(
    vm.vmCandidateOptions([
      { id: '"build', name: '<app>', version: '<version>', architecture: 'x64' },
    ]),
    /value="&quot;build">&lt;app&gt; · &lt;version&gt; · x64/,
  );
  const transition = screen('version-transitions-ui', { recipeName: () => '<profile>' });
  assert.match(
    transition.transitionCandidateOptions([
      { id: '"pub', version: '<version>', purpose: 'update' },
    ]),
    /value="&quot;pub">&lt;profile&gt; · &lt;version&gt; · Update only/,
  );
});

test('risk publication uses the reviewed build and forwards the selected validation override', async () => {
  let publish;
  const requests = [],
    form = {},
    build = {
      id: 'latest-build',
      recipeId: 'recipe',
      createdAt: 'today',
      recipe: { architecture: 'x64' },
      release: { version: '2' },
    };
  const c = screen('risk-ui', {
    tenantId: 'lab',
    currentUser: { role: 'operator' },
    state: { tenant: { directoryId: 'directory' }, build: [build] },
    modal() {},
    $: () => form,
    FormData: class {
      get() {
        return 'latest-build';
      }
    },
    showPublishForm(id, request) {
      assert.equal(id, build.id);
      publish = request;
    },
    api: async (path, method, body) =>
      requests.push([path, method, JSON.parse(JSON.stringify(body))]),
  });
  runInContext(
    "riskData = { findings: [{id:'finding', application:'App', recipeId:'recipe', vendorVersion:'2', severity:'warning'}] }",
    c,
  );
  await c.riskRemediationForm('finding', 'publish');
  form.onsubmit({ preventDefault() {} });
  assert.equal(requests.length, 0);
  await publish({ updatesOnly: true, allowDuplicate: false, overrideId: 'override' });
  assert.deepEqual(requests, [
    [
      '/tenants/lab/risk/findings/finding/remediation',
      'POST',
      {
        action: 'update-now',
        publication: {
          updatesOnly: true,
          allowDuplicate: false,
          overrideId: 'override',
          buildId: 'latest-build',
          confirm: true,
        },
      },
    ],
  ]);
});

test('emergency campaign preview requires the finding customer and reuses the standard review', async () => {
  let configure;
  const request = [],
    reviewed = [],
    chooser = {},
    form = { isConnected: true };
  const c = screen('risk-ui', {
    state: { tenant: { name: 'Lab' } },
    modal() {},
    $: (id) =>
      ({ '#risk-campaign-form': chooser, '#campaign-form': form, '#modal': { open: true } })[id],
    FormData: class {
      get() {
        return 'set';
      }
    },
    campaignForm(_id, options) {
      configure = options;
    },
    reviewManagedCampaign(set, plan) {
      reviewed.push([set.name, plan.planId]);
    },
  });
  const set = { id: 'set', name: 'Updates' };
  c.riskCampaignForm(
    [set],
    'lab',
    async (body) => {
      request.push(body);
      return { planId: 'reviewed' };
    },
    () => true,
  );
  chooser.onsubmit({ preventDefault() {} });
  assert.equal(configure.requiredCustomer, 'lab');
  const campaign = { appSetId: set.id, tenantIds: [configure.requiredCustomer], stage: 'publish' };
  await configure.review(set, campaign);
  assert.equal(request[0].action, 'emergency-msp-campaign');
  assert.equal(request[0].campaign, campaign);
  assert.deepEqual(reviewed, [['Updates', 'reviewed']]);
});

test('tag-scoped automation credentials cannot accidentally grant all customers', () => {
  const c = screen('automation-ui');
  const fields = (scope, tags) => ({
    get: (key) => (key === 'scope' ? scope : tags),
    getAll: () => ['lab'],
  });
  assert.throws(
    () => c.automationScopeRequest(fields('tags', ' , ')),
    /at least one automation scope tag/,
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(c.automationScopeRequest(fields('tags', ' Pilot, PILOT, stable ')))),
    { tenantIds: ['*'], customerTags: ['pilot', 'stable'] },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(c.automationScopeRequest(fields('selected', 'pilot')))),
    { tenantIds: ['lab'] },
  );
});

test('automation credential form separates platform actions from customer scope', async () => {
  const markup = [],
    nodes = {},
    boxes = [];
  const node = (id) => (nodes[id] ??= { hidden: false, disabled: false });
  const fields = { scope: { value: 'selected' } };
  const form = {
    isConnected: true,
    elements: { namedItem: (name) => (fields[name] ??= {}) },
    querySelectorAll: () => boxes.filter((box) => box.checked),
  };
  const sent = [];
  const c = screen('automation-ui', {
    tenants: [{ id: 'lab', name: 'Lab' }],
    closeModal() {},
    $: (id) => (id === '#automation-create-form' ? form : node(id)),
    modal(html) {
      markup.push(html);
    },
    page: 'overview',
    modalDismissHandler: () => {},
    FormData: class {
      get(name) {
        return { name: 'Platform', scope: 'selected', expires: 'never', rate: '60' }[name];
      }
      getAll(name) {
        return name === 'action' ? boxes.filter((b) => b.checked).map((b) => b.value) : [];
      }
    },
    api: async (_path, method, body) => {
      sent.push(body);
      return { token: 'one-time' };
    },
    startupGeneration: 1,
  });
  c.automationCreateForm();
  const html = markup[0];
  // The notice is part of the row that stays in view next to Create.
  assert.match(html, /<div class="dialog-footer"><p id="automation-platform-note"/);
  assert.match(html, /FLYTIMP updates<\/span><small>Installing or recovering restarts the server/);
  assert.match(html, /value="package-jobs:read"><span>Package jobs/);
  assert.doesNotMatch(html, /name="action"[^>]*checked/, 'nothing is granted by default');
  assert.ok(
    html.indexOf('Package jobs</span>') < html.indexOf('FLYTIMP updates</span>'),
    'customer actions come before the actions for the whole installation',
  );
  assert.match(html, /<option value="updates">/);
  const check = (value, checked) => {
    const box = { value, checked };
    boxes.push(box);
    return box;
  };
  check('platform:read', true);
  form.onchange();
  assert.equal(nodes['#automation-scope-field'].hidden, true);
  assert.equal(nodes['#automation-selected-customers'].hidden, true);
  assert.equal(nodes['#automation-platform-note'].hidden, false);
  assert.match(nodes['#automation-platform-note'].textContent, /no customer to choose/);
  await form.onsubmit({ preventDefault() {}, submitter: {} });
  assert.deepEqual(JSON.parse(JSON.stringify(sent.at(-1).tenantIds)), []);
  assert.equal(sent.at(-1).expiresAt, null);
  assert.equal('customerTags' in sent.at(-1), false);
  assert.deepEqual(JSON.parse(JSON.stringify(sent.at(-1).actions)), ['platform:read']);
  check('jobs:read', true);
  form.onchange();
  assert.equal(nodes['#automation-scope-field'].hidden, false);
  assert.equal(nodes['#automation-selected-customers'].hidden, false);
  assert.equal(nodes['#automation-platform-note'].hidden, false);
  assert.match(
    nodes['#automation-platform-note'].textContent,
    /not only the chosen customers: FLYTIMP updates \(Read status\)\.$/,
  );
  await form.onsubmit({ preventDefault() {}, submitter: {} });
  assert.equal(sent.length, 1, 'a mixed credential without customers is not sent');
  assert.match(nodes['#automation-create-error'].textContent, /at least one customer/);
  // The empty choice starts again; nothing of the earlier purpose stays behind.
  fields.purpose.value = '';
  form.onchange({ target: fields.purpose });
  assert.deepEqual(
    boxes.filter((box) => box.checked),
    [],
  );
  assert.equal(nodes['#automation-platform-note'].hidden, true);
});

test('platform-only credentials are listed as whole installation and mixed ones still need customers', () => {
  const c = screen('automation-ui', { tenants: [{ id: 'lab', name: 'Lab' }] });
  assert.equal(
    c.automationIdentityScope({ customers: [], actions: ['platform:read'] }),
    'Whole installation',
  );
  assert.equal(
    c.automationIdentityScope({ customers: [{ tenantId: 'lab' }], actions: ['jobs:read'] }),
    'Lab',
  );
  assert.equal(c.automationIdentityScope({ customerScope: 'all', customers: [] }), 'All customers');
  const fields = (actions, customers) => ({
    get: () => 'selected',
    getAll: (name) => (name === 'action' ? actions : customers),
  });
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(
        c.automationScopeRequest(fields(['platform:read', 'platform-updates:write'], ['lab'])),
      ),
    ),
    { tenantIds: [] },
  );
  assert.throws(
    () => c.automationScopeRequest(fields(['platform:read', 'package-jobs:read'], [])),
    /at least one customer/,
  );
});
