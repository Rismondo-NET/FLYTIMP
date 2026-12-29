import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { browserSource, browserStatement } from './browser-source.js';

function fixture() {
  const events = {};
  const dialog = {
    addEventListener(type, handler) {
      events[type] = handler;
    },
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 100, bottom: 100 }),
    classList: { remove() {}, toggle() {} },
    setAttribute() {},
    removeAttribute() {},
    querySelector() {
      return null;
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
  };
  const c = {
    $: () => dialog,
    finishModal() {},
    placeToast() {},
    MutationObserver: class {
      observe() {}
    },
  };
  const source = browserSource('app.js');
  runInNewContext(
    source.slice(source.indexOf('let modalDismissHandler'), source.indexOf("$('#logout').onclick")),
    c,
  );
  c.modal('one');
  return { c, dialog, events };
}

test('backdrop requires a press outside and ignores the second click of an opening double-click', () => {
  const { events, dialog } = fixture();
  for (const [target, detail, open] of [
    [{}, 1, true],
    [dialog, 2, true],
    [dialog, 1, false],
  ]) {
    events.pointerdown({ target, clientX: 0 });
    events.click({ target: dialog, detail, clientX: 0 });
    assert.equal(dialog.open, open);
  }
});

test('a pending dialog request expires on replacement, dismissal or an intervening open and close', () => {
  const { c } = fixture();
  const first = c.modalCheckpoint();
  assert.ok(first());
  c.modal('two');
  assert.equal(first(), false);
  const second = c.modalCheckpoint();
  c.closeModal();
  assert.equal(second(), false);
  const closed = c.modalCheckpoint();
  c.modal('three');
  c.closeModal();
  assert.equal(closed(), false);
});

test('focus follows a replaced opener without scrolling, unless another dialog or page took over', async () => {
  for (const change of [
    'redraw',
    'after close',
    'missing',
    'closed details',
    'failed focus',
    'navigation',
    'replacement',
  ]) {
    const { c, events, dialog } = fixture();
    const body = {};
    class Control {
      isConnected = true;
      id = 'edit';
      attributes = [];
      closest() {
        return null;
      }
      matches() {
        return false;
      }
      checkVisibility() {
        return this.isConnected && !(this === replacement && change === 'closed details');
      }
      getClientRects() {
        return this.isConnected ? [{}] : [];
      }
      getAttribute() {
        return null;
      }
      focus(options) {
        assert.equal(options.preventScroll, true);
        if (change !== 'failed focus' || this !== replacement) c.document.activeElement = this;
      }
      addEventListener(type, handler) {
        this[type] = handler;
      }
    }
    const opener = new Control(),
      replacement = new Control(),
      heading = new Control();
    Object.assign(c, {
      tenantId: 'customer',
      location: { hash: '#jobs' },
      CSS: { escape: (s) => s },
      HTMLElement: Control,
      queueMicrotask,
      document: {
        body,
        activeElement: opener,
        querySelector: () => (dialog.open ? dialog : null),
        querySelectorAll: (selector) =>
          selector === '#edit' && change !== 'missing' ? [replacement] : [],
      },
      $: (selector) => (selector === '#main h1' ? heading : dialog),
    });
    const summary = new Control();
    if (change === 'closed details')
      replacement.closest = (sel) =>
        sel.includes('details') ? { querySelector: () => summary } : null;
    dialog.contains = () => false;
    events.beforetoggle({ newState: 'open' });
    c.closeModal();
    if (change === 'after close') events.close();
    opener.isConnected = false;
    c.document.activeElement = body;
    if (change === 'navigation') c.location.hash = '#overview';
    if (change === 'replacement') c.modal('next');
    if (change === 'after close') {
      opener.blur();
      await Promise.resolve();
    } else events.close();
    assert.equal(
      c.document.activeElement,
      change === 'closed details'
        ? summary
        : ['missing', 'failed focus'].includes(change)
          ? heading
          : ['navigation', 'replacement'].includes(change)
            ? body
            : replacement,
      change,
    );
  }
});

test('late results preserve the current draft and acknowledge submitted assignments', async () => {
  for (const [file, run, receipt] of [
    [
      'msp-management-ui.js',
      (c) => c.managedBulkHistory('Assignments submitted.'),
      'Assignments submitted.',
    ],
    ['device-reporting-ui.js', (c) => c.deviceReportingHistory('a', 'd')],
    ['device-reporting-ui.js', (c) => c.deviceReportingUserHistory('a', 'u')],
    ['troubleshooting-ui.js', (c) => c.troubleshootingForm('a', 'd')],
  ]) {
    const { c, dialog } = fixture();
    const messages = [];
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    Object.assign(c, {
      tenantId: 'customer',
      state: { tenant: { directoryId: 'directory' } },
      api: () => pending,
      scoped: () => pending,
      toast: (message) => messages.push(message),
    });
    runInNewContext(browserSource(file), c);
    const done = run(c);
    c.modal('draft');
    release([]);
    await done;
    assert.equal(dialog.innerHTML, 'draft');
    assert.equal(dialog.open, true);
    assert.deepEqual(messages, receipt ? [receipt] : []);
  }
});

test('the last opening wins even when the earlier response arrives first', () => {
  const { c } = fixture();
  const close = c.modalCheckpoint();
  const first = c.modalCheckpoint(true);
  const last = c.modalCheckpoint(true);
  assert.equal(first(), false);
  assert.equal(close(), true);
  c.modalCheckpoint();
  assert.equal(last(), true);
});

test('both ends of a backdrop click must lie outside the dialog padding', () => {
  const { events, dialog } = fixture();
  dialog.getBoundingClientRect = () => ({ left: 10, top: 10, right: 100, bottom: 100 });
  for (const [start, end] of [
    [11, 11],
    [11, 2],
    [2, 11],
    [2, 2],
  ]) {
    events.pointerdown({ target: dialog, clientX: start, clientY: 20 });
    events.click({ target: dialog, detail: 1, clientX: end, clientY: 20 });
    assert.equal(dialog.open, start !== 2 || end !== 2);
  }
});

test('a saved change is announced when its follow-up read loses the dialog', async () => {
  for (const [file, read] of [
    ['readiness-ui.js', (c) => c.readinessForm('b', 'Saved.')],
    ['troubleshooting-ui.js', (c) => c.troubleshootingForm('a', 'd', 'Saved.')],
  ]) {
    const { c, dialog } = fixture();
    const messages = [];
    const gate = Promise.withResolvers();
    Object.assign(c, {
      tenantId: 'lab',
      state: { tenant: { directoryId: 'directory' }, build: [] },
      currentUser: { role: 'admin' },
      scoped: () => gate.promise,
      toast: (message) => messages.push(message),
    });
    runInNewContext(browserSource(file), c);
    const pending = read(c);
    c.modal('draft');
    gate.resolve({});
    await pending;
    assert.equal(dialog.innerHTML, 'draft');
    assert.deepEqual(messages, ['Saved.']);
  }
});

test('the first of two pending history reads cannot preempt the latest click', async () => {
  const { c, dialog } = fixture();
  const first = Promise.withResolvers(),
    last = Promise.withResolvers();
  Object.assign(c, {
    tenantId: 'lab',
    state: { tenant: { directoryId: 'directory' } },
    scoped: (path) => (path.endsWith('first') ? first.promise : last.promise),
    esc: String,
  });
  runInNewContext(browserSource('device-reporting-ui.js'), c);
  const a = c.deviceReportingHistory('a', 'first'),
    b = c.deviceReportingHistory('a', 'last');
  first.resolve({ snapshots: [] });
  await a;
  assert.equal(dialog.innerHTML, 'one');
  last.resolve({ snapshots: [] });
  await b;
  assert.match(dialog.innerHTML, /last/);
});

test('a refused write is announced when a newer dialog replaced its form', async () => {
  const cases = {
    support: [
      'troubleshooting-ui.js',
      '#support-request-form',
      (c) => c.supportRequestForm('a', 'd'),
    ],
    upload: [
      'troubleshooting-ui.js',
      '#support-upload-form',
      (c) => c.supportUploadForm({ id: 'r' }),
    ],
    snapshot: [
      'retention-recovery-ui.js',
      '#snapshot-form',
      (c) => c.recoveryWizard('r', { snapshots: [] }, { tenantId: 'lab' }),
    ],
    retryAll: [
      'msp-management-ui.js',
      '#managed-retry-all',
      (c) => c.reviewManagedRetryAll('/x', () => {}),
    ],
    recover: [
      'retention-recovery-ui.js',
      '#recovery-approve',
      async (c, nodes) => {
        await c.recoveryWizard('r', { snapshots: [] }, { tenantId: 'lab' });
        const form = nodes.get('#recovery-wizard');
        await form.onsubmit({ preventDefault() {}, target: form });
      },
    ],
    procedure: [
      'retention-recovery-ui.js',
      '#capability-form',
      (c) => c.recoveryCapabilityForm('r', { capabilities: [] }, { tenantId: 'lab' }),
    ],
    repair: [
      'retention-recovery-ui.js',
      '#recovery-result',
      (c) => c.recoveryEvidenceForm({ id: 'j', plan: { capability: {} } }, { tenantId: 'lab' }),
    ],
    files: ['lifecycle-ui.js', '#delete-confirm', (c) => c.deleteBuildForm('b')],
    stages: ['ring-ui.js', '#rollout-cancel-confirm', (c) => c.cancelRolloutForm('o')],
    status: ['permissions-ui.js', '#status-automation-form', (c) => c.statusAutomationForm()],
    token: [
      'platform-updates-ui.js',
      '#platform-credential-form',
      (c) => c.platformCredentialForm(),
    ],
    feeds: ['risk-ui.js', '#risk-form', (c) => c.riskSettingsForm()],
    certificate: ['https-ui.js', '#https-renew-form', (c) => c.httpsRenewalForm()],
  };
  for (const [name, [source, selector, open]] of Object.entries(cases))
    for (const next of ['draft', undefined]) {
      const { c, dialog } = fixture();
      const messages = [],
        nodes = new Map();
      const file = { name: 'a.pfx', size: 1, arrayBuffer: async () => new ArrayBuffer(1) };
      // Every form control exists, as a property of the form and of its elements.
      const controls = (own) =>
        new Proxy(own, {
          get: (target, key) =>
            key in target || typeof key === 'symbol' || /^on/.test(key)
              ? target[key]
              : (target[key] = { value: '{}', checked: true, files: [file] }),
        });
      const node = () =>
        controls({
          elements: controls({}),
          querySelector: () => ({}),
          isConnected: true,
          disabled: false,
        });
      const gate = Promise.withResolvers();
      const plan = { rollouts: [], reasons: [], execution: 'pause' };
      let calls = 0;
      // Reads and previews answer at once; the confirmed write waits for the gate.
      const request = async (path, method) => {
        if (/preview$/.test(path))
          return { ready: true, targets: [{ tenantId: 'lab', errors: [] }], bundle: {}, ...plan };
        if (!method || method === 'GET') return { products: [], reasons: [] };
        calls++;
        return gate.promise;
      };
      Object.assign(c, {
        TextEncoder,
        tenantId: 'lab',
        state: {
          tenant: { directoryId: 'directory' },
          publication: [],
          build: [{ id: 'b', recipe: {}, release: {} }],
          rollout: [{ id: 'o', status: 'active', rings: [] }],
          statusAutomation: {},
        },
        currentUser: { role: 'admin' },
        page: 'other',
        URL,
        btoa,
        FormData: class {
          get = () => '1';
        },
        whileWaiting: (work) => work,
        recipeName: String,
        consoleCount: String,
        consoleNumber: String,
        setInterval() {},
        esc: String,
        date: String,
        consoleLabel: String,
        customerName: String,
        dismissModal() {},
        perform: (fn) => fn(),
        scoped: request,
        api: request,
        toast: (message, error) => messages.push([message, error]),
      });
      runInNewContext(browserSource(source), c);
      c.httpsConfiguration = { publicUrl: 'https://console.example' };
      runInNewContext('httpsConfiguration = globalThis.httpsConfiguration', c);
      c.retentionApi = (_scope, path, method) => request(path, method);
      c.$ = (id) => {
        if (id === '#modal') return dialog;
        if (!nodes.has(id)) nodes.set(id, node());
        return nodes.get(id);
      };
      await open(c, nodes);
      const form = nodes.get(selector);
      if (name === 'upload') await nodes.get('#support-preview').onclick();
      const pending = (form.onsubmit || form.onclick)({
        preventDefault() {},
        target: form,
        currentTarget: form,
        submitter: {},
      });
      form.isConnected = !next;
      if (next) c.modal(next);
      else dialog.close();
      gate.reject(Error('Refused.'));
      await pending;
      assert.equal(calls, 1, name);
      assert.deepEqual(messages, [['Refused.', true]], name);
      if (next) assert.equal(dialog.open, true);
    }
});

test('a late profile rename leaves a dialog that is still loading alone', async () => {
  const { c, dialog } = fixture();
  const gate = Promise.withResolvers(),
    messages = [],
    nodes = { '#modal': dialog, '#modal-body': dialog };
  Object.assign(c, {
    $: (id) => (nodes[id] ??= {}),
    tenantId: 'lab',
    state: { recipe: [{ id: 'r', name: 'App', profileName: 'Default' }] },
    esc: String,
    api: () => gate.promise,
    localStorage: { setItem() {} },
    refresh: async () => {},
    toast: (message) => messages.push(message),
  });
  c.updateModalName = () => {};
  runInNewContext(browserSource('profile-ui.js'), c);
  await c.profileForm('r', false);
  const pending = nodes['#profile-form'].onsubmit({
    preventDefault() {},
    target: { querySelector: () => ({}), profileName: { value: 'New' } },
  });
  c.closeModal();
  c.modal('loading');
  const loading = c.modalCheckpoint(true);
  gate.resolve({ id: 'r' });
  await pending;
  assert.equal(loading(), true);
  assert.equal(dialog.innerHTML, 'loading');
  assert.deepEqual(messages, ['Profile renamed.']);
});

test('the application editor does not replace a dialog opened during any of its reads', async () => {
  const app = browserSource('app.js');
  const start = app.indexOf('async function applicationForm(');
  const loading = app.slice(start, app.indexOf('  const dependencyModel = {', start));
  // Each read waits in turn and is the last one, so no later check can stand in for its own.
  for (const read of ['capability', 'deployments', 'custom-sources'])
    for (const change of [undefined, 'draft', 'closed']) {
      const { c, dialog } = fixture();
      const gate = Promise.withResolvers(),
        reached = Promise.withResolvers();
      const request = async (path) => {
        if (path.endsWith(read)) {
          reached.resolve();
          await gate.promise;
        }
        return { versions: [] };
      };
      Object.assign(c, {
        tenantId: 'lab',
        state: {
          tenant: { directoryId: 'directory' },
          recipe: [
            {
              id: 'saved',
              ...(read === 'custom-sources' && { source: 'custom', customSourceVersionId: 'v' }),
            },
          ],
        },
        currentUser: { role: 'admin' },
        applicationFormTitle: () => '',
        installationContextLocked: () => read === 'capability',
        customSourceScope: () => 'lab',
        whileWaiting: (work) => work,
        load: async () => ({}),
        scoped: request,
        api: request,
      });
      runInNewContext(
        'let updaterCatalogue;' + loading.replaceAll('import(', 'load(') + "modal('editor');}",
        c,
      );
      const pending = c.applicationForm('saved');
      await reached.promise;
      if (change === 'draft') c.modal('draft');
      if (change === 'closed') c.closeModal();
      gate.resolve();
      await pending;
      assert.equal(dialog.innerHTML, { draft: 'draft', closed: 'one' }[change] || 'editor', read);
      assert.equal(dialog.open, change !== 'closed', read);
    }
});

test('reloading or editing the saved profile gives way to a dialog that changed meanwhile', async () => {
  const app = browserSource('app.js');
  const source = (name) =>
    browserStatement(app, new RegExp('  const ' + name + ' =')).replace('const', 'var');
  for (const [name, button, argument] of [
    ['showRecipeConflict', '#recipe-conflict-reload', undefined],
    ['showReusedProfile', '#recipe-edit-existing', { id: 'saved' }],
  ])
    for (const change of [undefined, 'loading', 'draft']) {
      const { c, dialog } = fixture();
      const gate = Promise.withResolvers(),
        nodes = { '#modal': dialog, '#modal-body': dialog },
        opened = [];
      c.$ = (id) => (nodes[id] ??= { isConnected: true, focus() {} });
      c.updateModalName = () => {};
      Object.assign(c, {
        tenantId: 'lab',
        formScope: 'lab',
        target: 'customer',
        esc: String,
        id: 'saved',
        imported: null,
        onSaved: undefined,
        onCancel: undefined,
        saveNewRecipe: undefined,
        perform: (fn) => fn(),
        refresh: () => gate.promise,
        applicationForm: (id) => opened.push(id),
      });
      runInNewContext(source(name), c);
      c[name](argument);
      const pending = nodes[button].onclick();
      let newer = () => true;
      if (change === 'loading') {
        c.closeModal();
        newer = c.modalCheckpoint(true);
      }
      if (change === 'draft') c.modal('draft');
      gate.resolve();
      await pending;
      assert.equal(newer(), true);
      assert.deepEqual(opened, change ? [] : ['saved'], name);
      if (change === 'draft') assert.equal(dialog.innerHTML + dialog.open, 'drafttrue');
    }
});

test('unsaved settings of a reused profile are reported once their dialog is gone', async () => {
  const between = (file, from, to) => {
    const source = browserSource(file),
      start = source.indexOf(from);
    assert.ok(start > 0, file);
    // An anchor that ends before the branch keeps early returns in front of it under test.
    const begin = from.endsWith('}\n') ? start + from.length : start;
    return source.slice(begin, source.indexOf(to, start));
  };
  const report = between(
    'app.js',
    'function reportReusedProfile(',
    'async function applicationForm(',
  );
  const branches = {
    editor: between(
      'app.js',
      '      if (saved?.unappliedSettings?.length) {',
      "      let note = '';",
    ),
    deployment: between(
      'guided-deployment-ui.js',
      '    if (current()) toast(error.message, true);\n    return;\n  }\n',
      '  rememberCatalogueProfile(saved);',
    ),
    catalogue: between(
      'msp-ui.js',
      '              await configure(failure.message);\n              return;\n            }\n',
      '            rememberCatalogueProfile(saved);',
    ),
  };
  for (const [name, branch] of Object.entries(branches))
    for (const [connected, open, customer] of [
      [true, true, 'lab'],
      [true, false, 'lab'],
      [false, true, 'lab'],
      [true, true, 'other'],
    ]) {
      const visible = connected && open && customer === 'lab';
      const shown = [],
        messages = [];
      await runInNewContext(report + `(async () => {${branch}})()`, {
        saved: { unappliedSettings: ['installArgs'], profileName: 'Default' },
        form: { isConnected: connected },
        $: () => ({ open }),
        tenantId: customer,
        formScope: 'lab',
        scope: 'lab',
        current: () => customer === 'lab',
        currentScope: () => customer === 'lab',
        inspectionOpen: () => connected && open,
        inspectionHeading: {},
        isCurrentInspection: () => visible,
        showReusedProfile: () => shown.push(name),
        configure: async () => shown.push(name),
        toast: (...args) => messages.push(args),
      });
      assert.equal(shown.length, visible ? 1 : 0, name);
      assert.equal(messages.length, visible ? 0 : 1, name);
      if (!visible) {
        assert.match(messages[0][0], /Default.*not saved/);
        assert.deepEqual(messages[0].slice(1), [true, 'lab']);
      }
    }
});
