import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  browserDeclarations,
  browserSource,
  browserStatement,
  consoleFormatSource,
} from './browser-source.js';
const source =
  consoleFormatSource + readFileSync(new URL('../public/customer-ui.js', import.meta.url), 'utf8');
function fixture(api = async () => ({ id: 'saved', name: 'Customer' })) {
  const elements = Object.fromEntries(
    Object.entries({
      name: ' Customer ',
      directoryId: ' directory ',
      clientId: ' client ',
      authType: 'secret',
      certificateThumbprint: 'A '.repeat(40),
      clientSecret: 'secret value',
      clientSecretExpiresAt: '',
    }).map(([key, value]) => [key, { value }]),
  );
  elements.namedItem = (name) => elements[name];
  const footer = {},
    buttons = [{}, { parentElement: footer }, {}],
    form = {
      elements,
      isConnected: true,
      reportValidity: () => true,
      querySelectorAll: () => buttons,
    };
  const error = {
      focus() {
        this.focused = true;
      },
    },
    status = {},
    nodes = {
      '#customer-connection-form': form,
      '#customer-save-error': error,
      '#customer-save-status': status,
      '#customer-certificate': {},
      '#customer-secret': {},
      '#customer-secret-expiry': {},
      '#customer-cancel': buttons[0],
      '#customer-save-only': buttons[1],
    };
  const outcomes = [],
    c = {
      tenants: [],
      tenantId: 'local',
      attentionData: { scope: 'local', items: [] },
      allAttention: null,
      $: (s) => nodes[s],
      esc: (v) =>
        String(v ?? '')
          .replaceAll('<', '&lt;')
          .replaceAll('"', '&quot;'),
      modal: () => {},
      closeModal: () => {},
      appendActionMenu: (actions, label, items) => {
        assert.equal(actions, footer);
        assert.equal(label, 'More save options');
        assert.equal(items.length, 1);
        assert.equal(items[0], buttons[1]);
      },
      api,
      localStorage: { setItem: () => {} },
      sessionStorage: { setItem: (key, value) => (c.tab = [key, value]) },
    };
  runInNewContext(
    browserDeclarations(browserSource('home-ui.js'), ['rememberWorkspace']) + '\n' + source,
    c,
  );
  c.showCustomerConnectionResult = async (saved, verify) => outcomes.push({ saved, verify });
  return { c, elements, form, error, status, buttons, nodes, outcomes };
}
test('only the selected credential type is sent; an empty saved secret is omitted', () => {
  const { c, form, elements } = fixture();
  let payload = c.customerRequest(form);
  assert.equal(payload.clientSecret, 'secret value');
  assert.equal(payload.certificateThumbprint, undefined);
  assert.equal(payload.name, 'Customer');
  elements.clientSecret.value = '';
  assert.equal(c.customerRequest(form).clientSecret, undefined);
  elements.authType.value = 'certificate';
  payload = c.customerRequest(form);
  assert.equal(payload.certificateThumbprint, 'A'.repeat(40));
  assert.equal(payload.clientSecret, undefined);
});
test('existing certificate credentials cannot accidentally satisfy secret requirements', () => {
  const { c } = fixture();
  assert.equal(
    c.customerCredentialState({ authType: 'certificate', credentialsConfigured: true }, 'secret')
      .secretRequired,
    true,
  );
  assert.equal(
    c.customerCredentialState({ authType: 'secret', credentialsConfigured: true }, 'secret')
      .secretRequired,
    false,
  );
  assert.equal(c.customerCredentialState({}, 'certificate').certificate, true);
});
test('a prefilled expiry follows a replacement secret or a change to either credential ID', () => {
  const { c, form, elements } = fixture();
  const expiry = '2026-12-31T11:00:00Z';
  const record = {
    id: 'customer',
    authType: 'secret',
    directoryId: 'directory',
    clientId: 'client',
    clientSecretExpiresAt: expiry,
  };
  elements.clientSecretExpiresAt.value = expiry;
  assert.equal(c.customerRequest(form, record).clientSecretExpiresAt, expiry);

  elements.clientSecret.value = '';
  assert.ok(!Object.hasOwn(c.customerRequest(form, record), 'clientSecretExpiresAt'));
  for (const name of ['directoryId', 'clientId']) {
    const before = elements[name].value;
    elements[name].value = 'replacement';
    assert.equal(c.customerRequest(form, record).clientSecretExpiresAt, expiry, name);
    elements[name].value = before;
  }
  elements.clientSecretExpiresAt.value = '';
  assert.equal(c.customerRequest(form, record).clientSecretExpiresAt, null);
});
test('saving disables duplicate submission, normalizes pasted IDs and clears the secret after persistence', async () => {
  let resolve;
  const calls = [];
  const f = fixture((...args) => {
    calls.push(args);
    return new Promise((r) => (resolve = r));
  });
  f.c.customerConnectionForm();
  const pending = f.form.onsubmit({ preventDefault() {} });
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/tenants');
  assert.equal(calls[0][2].directoryId, 'directory');
  assert.ok(f.buttons.every((b) => b.disabled));
  resolve({ id: 'saved', name: 'Customer' });
  await pending;
  assert.equal(f.elements.clientSecret.value, '');
  assert.equal(f.c.tenantId, 'saved');
  assert.deepEqual(f.c.tab, ['factory-tenant', 'saved']);
  assert.equal(f.outcomes[0].verify, true);
});
test('save errors preserve input and focus feedback; invalid forms do not send requests', async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    throw Error('Directory already exists');
  });
  f.c.customerConnectionForm();
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.elements.clientSecret.value, 'secret value');
  assert.equal(f.error.focused, true);
  assert.equal(f.error.textContent, 'Directory already exists');
  assert.ok(f.buttons.every((b) => !b.disabled));
  f.form.reportValidity = () => false;
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(calls, 1);
});
test('an edit names the connection it was opened for and loads the saved one after a refusal', async () => {
  const saved = [{ id: 'contoso', directoryId: 'directory', connectionRevision: 'two' }],
    sent = [],
    f = fixture(async (path, method, body) => {
      if (path === '/tenants') return saved;
      sent.push(body.connectionRevision);
      throw Object.assign(Error('Changed in the meantime.'), {
        details: { connectionChanged: true },
      });
    });
  f.c.tenants = [{ id: 'contoso', directoryId: 'directory', connectionRevision: 'one' }];
  Object.assign(f.c, { page: 'customers', consoleCanReplaceView: () => false });
  f.c.customerConnectionForm('contoso');
  await f.form.onsubmit({ preventDefault() {} });
  assert.deepEqual(sent, ['one']);
  assert.equal(f.error.textContent, 'Changed in the meantime.');
  assert.equal(f.c.tenants, saved, 'the next form starts from the saved connection');
});
test('editing updates the existing record; closing a pending form does not reopen it', async () => {
  const calls = [];
  let resolve;
  const f = fixture((...args) => {
    calls.push(args);
    return new Promise((r) => (resolve = r));
  });
  f.c.customerConnectionForm('old', { id: 'old', directoryId: 'directory' });
  const pending = f.form.onsubmit({ preventDefault() {} });
  f.form.isConnected = false;
  resolve({ id: 'old' });
  await pending;
  assert.deepEqual(calls[0].slice(0, 2), ['/tenants/old', 'PUT']);
  assert.equal(f.outcomes.length, 0);
});
test('connection form escapes customer metadata and does not repopulate secrets', () => {
  const { c } = fixture();
  const html = c.customerConnectionMarkup({ name: '<img src=x>', clientSecret: 'do-not-render' });
  assert.ok(html.includes('&lt;img'));
  assert.ok(!html.includes('do-not-render'));
  assert.ok(html.includes('LocalMachine\\My'));
});

test('editing a directory previews hidden areas and requires exact confirmation before saving', async () => {
  const calls = [],
    f = fixture(async (path, method, body) => {
      calls.push({ path, method, body });
      return method === 'PUT'
        ? { id: 'old', name: 'Customer', directoryId: 'directory' }
        : {
            directoryId: 'directory',
            previousDirectoryId: 'old-directory',
            areas: [{ label: 'Notifications', count: 3 }],
          };
    });
  let accepted = false;
  f.c.confirmAction = async (options) => {
    assert.equal(options.confirmValue, 'directory');
    assert.match(options.detailsHtml, /Notifications: 3/);
    return accepted;
  };
  f.c.customerConnectionForm('old', { id: 'old', name: 'Customer', directoryId: 'old-directory' });
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(calls.length, 1);
  assert.match(calls[0].path, /directory-change-preview/);
  accepted = true;
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(calls.at(-1).body.confirmDirectoryId, 'directory');
  assert.equal(calls.at(-1).body.expectedDirectoryId, 'old-directory');
});

function resultFixture(api) {
  const result = { isConnected: true },
    classes = () => ({ add() {}, remove() {} }),
    button = () => ({ classList: classes(), parentElement: { append() {} } });
  const testButton = button(),
    finish = button(),
    edit = button();
  const nodes = {
    '#customer-connection-result': result,
    '#customer-test': testButton,
    '#customer-finish': finish,
    '#customer-edit': edit,
  };
  const c = {
    tenantId: 'saved',
    esc: (v) => String(v ?? '').replaceAll('<', '&lt;'),
    $: (s) => nodes[s],
    modal: () => {},
    api,
    start: async () => {},
    perform: (fn) => fn(),
    closeModal: () => {},
    location: {},
  };
  runInNewContext(source, c);
  return { c, result, testButton, finish, edit };
}
test('connection failure is distinct from saving and retry only tests the saved record', async () => {
  const requests = [];
  let attempts = 0;
  const t = resultFixture(async (path, method) => {
    requests.push([path, method]);
    if (!attempts++) throw Error('Consent missing');
    return { id: 'saved', connectionStatus: 'connected' };
  });
  await t.c.showCustomerConnectionResult({ id: 'saved', name: 'Customer' }, true);
  assert.match(t.result.innerHTML, /Connection needs attention/);
  assert.equal(t.testButton.disabled, false);
  await t.testButton.onclick();
  assert.match(t.result.innerHTML, /Connection verified/);
  assert.equal(t.finish.textContent, 'Open app catalogue');
  assert.deepEqual(requests, [
    ['/tenants/saved/connection-test', 'POST'],
    ['/tenants/saved/connection-test', 'POST'],
  ]);
});
test('save without testing leaves verification explicit; late test results do not replace another dialog', async () => {
  let resolve,
    calls = 0;
  const t = resultFixture(() => {
    calls++;
    return new Promise((r) => (resolve = r));
  });
  await t.c.showCustomerConnectionResult({ id: 'saved', name: 'Customer' }, false);
  assert.equal(calls, 0);
  const pending = t.testButton.onclick();
  t.result.isConnected = false;
  resolve({ connectionStatus: 'connected' });
  await pending;
  assert.ok(!t.result.innerHTML.includes('Connection verified'));
});

/** The secret dialog on the console's real modal functions, with a dialog that behaves like a browser's. */
function secretFixture({ role = 'admin', tenants, api = async () => ({}) } = {}) {
  const calls = [],
    toasts = [],
    shown = [],
    listeners = { close: [], cancel: [] },
    nodes = {};
  let form;
  const closeButton = { disabled: false };
  const dialog = {
    open: false,
    classList: { remove() {}, toggle() {} },
    setAttribute() {},
    addEventListener: (type, run, { once = false } = {}) => listeners[type]?.push({ run, once }),
    showModal: () => (dialog.open = true),
    close() {
      dialog.open = false;
      const all = listeners.close;
      listeners.close = all.filter((listener) => !listener.once);
      for (const { run } of all) run();
    },
  };
  const body = {
    addEventListener() {},
    set innerHTML(markup) {
      shown.push(markup);
      if (form) form.isConnected = false;
      for (const id of Object.keys(nodes)) delete nodes[id];
      for (const [, id] of markup.matchAll(/id="([^"]+)"/g))
        nodes['#' + id] = { focus: () => (c.focused = id) };
      if (!nodes['#customer-secret-form']) return;
      const save = {},
        elements = {
          clientSecret: { value: '', select() {}, focus: () => (c.focused = 'clientSecret') },
          clientSecretExpiresAt: { value: '' },
          namedItem: (name) => elements[name],
        };
      form = Object.assign(nodes['#customer-secret-form'], {
        isConnected: true,
        elements,
        save,
        querySelector: () => save,
      });
    },
  };
  const c = {
    tenantId: 'contoso',
    page: 'customers',
    state: { tenant: { id: 'contoso', connectionStatus: 'error', connectionError: 'Old' } },
    tenants: tenants || [
      { id: 'contoso', name: 'Contoso', authType: 'secret', connectionRevision: 'one' },
      { id: 'fabrikam', name: 'Fabrikam', authType: 'certificate', connectionRevision: 'two' },
    ],
    currentUser: { role },
    $: (id) =>
      ({ '#modal': dialog, '#modal-body': body, '#close-modal': closeButton })[id] || nodes[id],
    esc: String,
    confirm: () => true,
    updateModalName() {},
    finishModal() {},
    placeToast() {},
    render: () => (c.renders = (c.renders || 0) + 1),
    consoleCanReplaceView: () => !dialog.open,
    pollConsole: () => (c.polled = true),
    perform: (run) => run(),
    switchCustomer: (...target) => (c.switched = target),
    toast: (...message) => toasts.push(message),
    api: (...request) => {
      calls.push(JSON.parse(JSON.stringify(request)));
      return request[0] === '/tenants' ? Promise.resolve(c.tenants) : api(...request);
    },
  };
  const app = browserSource('app.js'),
    part = (start, end) => app.slice(app.indexOf(start), app.indexOf(end));
  runInNewContext(
    part('let modalDismissHandler', 'function updateModalName') +
      part('/** @param {string} content @param {{wide', '/** @param {BrowserConfirmOptions') +
      browserStatement(app, /^\$\('#modal'\)\.addEventListener\('cancel'/m) +
      source,
    c,
  );
  return {
    c,
    calls,
    toasts,
    shown,
    dialog,
    nodes,
    form: () => form,
    escape: () => listeners.cancel.forEach(({ run }) => run({ preventDefault() {} })),
    submit: (secret, expires = '') => {
      form.elements.clientSecret.value = secret;
      form.elements.clientSecretExpiresAt.value = expires;
      return form.onsubmit({ preventDefault() {} });
    },
  };
}
const refusedSecret = (failedStep, message = 'The client secret is wrong.') =>
  Object.assign(Error(message), { details: { failedStep } });

test('the secret dialog opens at once from loaded data, and only for an administrator', () => {
  const f = secretFixture();
  assert.equal(f.c.customerSecretForm('contoso'), true);
  assert.equal(f.dialog.open, true);
  assert.deepEqual(f.calls, [], 'nothing is loaded first');
  for (const [options, id] of [
    [{ role: 'operator' }, 'contoso'],
    [{}, 'fabrikam'],
    [{}, 'unknown'],
    [{ tenants: [{ id: 'contoso', authType: 'secret' }] }, 'contoso'],
  ]) {
    const other = secretFixture(options);
    assert.equal(other.c.customerSecretForm(id), false);
    assert.equal(other.dialog.open, false);
  }
});
test('Escape, Cancel and success empty the secret field', async () => {
  for (const leave of [(f) => f.escape(), (f) => f.nodes['#customer-secret-cancel'].onclick()]) {
    const f = secretFixture();
    f.c.customerSecretForm('contoso');
    f.form().elements.clientSecret.value = 'typed-secret';
    leave(f);
    assert.equal(f.dialog.open, false);
    assert.equal(f.form().elements.clientSecret.value, '');
  }
  const f = secretFixture();
  f.c.customerSecretForm('contoso');
  const form = f.form();
  await f.submit('new-secret');
  assert.equal(form.elements.clientSecret.value, '');
  assert.match(f.shown.at(-1), /Contoso is connected/);
  assert.equal(f.c.focused, 'customer-secret-result');
  assert.match(f.shown.at(-1), /<a href="#builds\/jobs"/);
  f.nodes['#customer-secret-jobs'].onclick({ preventDefault() {} });
  assert.deepEqual([...f.c.switched], ['contoso', 'builds/jobs']);
  assert.equal(f.dialog.open, false);
});
test('the form sends the connection it was opened for, once, with a trimmed secret', async () => {
  const answer = Promise.withResolvers(),
    f = secretFixture({ api: () => answer.promise });
  f.c.customerSecretForm('contoso');
  f.c.tenants = [{ ...f.c.tenants[0], connectionRevision: 'changed elsewhere' }];
  const pending = f.submit(' new-secret ', '2027-03-01'),
    { clientSecret, clientSecretExpiresAt } = f.form().elements;
  assert.deepEqual([clientSecret.readOnly, clientSecretExpiresAt.readOnly], [true, true]);
  await f.submit('second click');
  answer.resolve({});
  await pending;
  assert.deepEqual(
    f.calls.filter(([, method]) => method === 'PUT'),
    [
      [
        '/tenants/contoso/client-secret',
        'PUT',
        {
          connectionRevision: 'one',
          clientSecret: 'new-secret',
          clientSecretExpiresAt: '2027-03-01T00:00:00Z',
        },
      ],
    ],
  );
});
test('the page behind shows the new state and never loses what somebody enters after closing the dialog', async () => {
  for (const [closed, page, renders, atWork, step] of [
    [false, 'customers', 1],
    [false, 'overview', undefined],
    [true, 'customers', 1],
    [true, 'setup', undefined],
    [true, 'setup', undefined, false, 1],
    [true, 'setup', 1, false, 3],
    [true, 'setup', undefined, true, 3],
    [true, 'customers', undefined, true],
  ]) {
    const list = Promise.withResolvers(),
      f = secretFixture({ api: async () => ({ permissions: 'checked' }) }),
      { api } = f.c;
    f.c.page = page;
    f.c.setupData = { step };
    f.c.api = (path, ...rest) => (path === '/tenants' ? list.promise : api(path, ...rest));
    f.c.customerSecretForm('contoso');
    const pending = f.submit('new-secret');
    await new Promise((resolve) => setImmediate(resolve));
    if (closed) f.escape();
    if (atWork) f.c.consoleCanReplaceView = () => false;
    list.resolve([{ id: 'contoso', connectionStatus: 'connected', connectionRevision: 'two' }]);
    await pending;
    assert.equal(f.c.renders, renders, page);
    assert.equal(f.c.tenants[0].connectionRevision, 'two', 'the next form knows the new secret');
    assert.equal(f.c.state.tenant.connectionStatus, 'connected');
    assert.equal(f.c.state.permissions, 'checked');
    if (atWork) {
      f.c.consoleCanReplaceView = () => true;
      runInNewContext('if (customersUndrawn) drawCustomers()', f.c);
      assert.equal(f.c.renders, 1, 'the next poll draws the list');
      runInNewContext('if (customersUndrawn) drawCustomers()', f.c);
      assert.equal(f.c.renders, 1, 'once');
    }
    if (closed) continue;
    f.nodes['#customer-secret-done'].onclick();
    assert.equal(f.c.polled, true);
  }
});
test('a refused secret stays in the form; a saved one whose connection test failed is not called connected', async () => {
  const f = secretFixture({
    api: async () => {
      throw refusedSecret('secret');
    },
  });
  f.c.customerSecretForm('contoso');
  await f.submit('wrong');
  assert.equal(f.dialog.open, true);
  assert.equal(f.nodes['#customer-secret-error'].textContent, 'The client secret is wrong.');
  assert.equal(f.form().save.disabled, false);
  assert.equal(f.form().elements.clientSecret.readOnly, false);
  assert.equal(f.c.renders, undefined, 'nothing was saved');
  assert.equal(f.shown.length, 1);

  const g = secretFixture({
    api: async () => {
      throw refusedSecret('connection-test', 'Access denied.');
    },
  });
  g.c.customerSecretForm('contoso');
  await g.submit('right');
  assert.match(g.shown.at(-1), /The new secret was saved.*connection test failed.*Access denied\./);
  assert.doesNotMatch(g.shown.at(-1), /is connected|builds\/jobs/);
});
test('a late answer is only a message: it opens nothing and does not touch an open form', async () => {
  for (const [settle, words, failed] of [
    [(answer) => answer.resolve({}), /Contoso is connected with the new secret/, false],
    [
      (answer) => answer.reject(refusedSecret('secret')),
      /^New secret for Contoso: The client secret is wrong\.$/,
      true,
    ],
    [(answer) => answer.reject(refusedSecret('connection-test')), /was saved, but/, true],
  ]) {
    const answer = Promise.withResolvers(),
      f = secretFixture({ api: () => answer.promise });
    f.c.customerSecretForm('contoso');
    const pending = f.submit('first');
    f.escape();
    f.c.customerSecretForm('contoso');
    f.form().elements.clientSecret.value = 'being typed';
    settle(answer);
    await pending;
    assert.equal(f.shown.length, 2);
    assert.equal(f.dialog.open, true);
    assert.equal(f.form().elements.clientSecret.value, 'being typed');
    assert.equal(f.nodes['#customer-secret-error'].textContent, undefined);
    assert.equal(f.toasts.length, 1);
    assert.match(f.toasts[0][0], words);
    assert.equal(f.toasts[0][1], failed);
  }
});
test('a failed connection test offers the new secret for exactly the tested connection', async () => {
  const t = resultFixture(async () => {
    throw Error('The client secret has expired.');
  });
  const opened = [];
  t.c.currentUser = { role: 'admin' };
  t.c.customerSecretForm = (...args) => opened.push(args);
  const node = {},
    find = t.c.$;
  t.c.$ = (id) => (id === '#customer-new-secret' ? node : find(id));
  const saved = { id: 'saved', name: 'Customer', authType: 'secret', connectionRevision: 'one' };
  await t.c.showCustomerConnectionResult(saved, true);
  assert.match(t.result.innerHTML, /Enter new secret/);
  node.onclick();
  assert.deepEqual(opened, [['saved', saved]]);
});

test('verified sign-in explains a separate failure to read permission roles', async () => {
  const t = resultFixture(async () => ({
    connectionStatus: 'connected',
    permissions: { error: 'No roles' },
  }));
  await t.c.showCustomerConnectionResult({ id: 'saved', name: 'Customer' }, true);
  assert.match(t.result.innerHTML, /Sign-in succeeded.*could not read.*permission roles/i);
});
