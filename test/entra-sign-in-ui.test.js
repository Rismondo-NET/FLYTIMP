import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { browserSource } from './browser-source.js';

const directoryId = '11111111-1111-4111-8111-111111111111';
const clientId = '22222222-2222-4222-8222-222222222222';
const address = 'https://console.example:8443';

// The page around the provider form: controls come from its markup, layout is not modelled.
function fixture({ origin = address, publicUrl = '', providers = [], respond, read, setup } = {}) {
  const requests = [],
    nodes = new Map();
  const element = (value = '') => ({
    value,
    hidden: false,
    focus() {
      f.focused = this;
    },
    closest: () => element(),
    setCustomValidity(message) {
      this.invalid = message;
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    select() {},
    checkVisibility: () => true,
    after(node) {
      node.beside = this;
    },
    prepend(node) {
      node.beside = this;
    },
  });
  const $ = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, element());
    return nodes.get(selector);
  };
  // A choice whose options come from markup, as in the browser.
  const choice = () => {
    let options = [],
      index = -1;
    return {
      options: () => options,
      get value() {
        return options[index]?.[0] ?? '';
      },
      set value(value) {
        index = options.findIndex(([id]) => id === value);
      },
      set innerHTML(html) {
        options = [...html.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)/g)].map((x) =>
          x.slice(1),
        );
        index = 0;
      },
    };
  };
  const f = {
    requests,
    $,
    opened: 0,
    renders: 0,
    locked: false,
    limits: [],
    toasts: [],
    focused: null,
  };
  const c = vm.createContext({
    URL,
    structuredClone,
    crypto,
    // The time limit of a request runs out when a test says so.
    AbortSignal: {
      timeout(ms) {
        const limit = { ms };
        limit.ended = new Promise((_, reject) => (limit.end = () => reject(Error('timed out'))));
        limit.ended.catch(() => {});
        f.limits.push(limit);
        return limit;
      },
    },
    lockModal: (locked) => (f.locked = locked),
    showSetupAddress() {},
    bindConsoleActions() {},
    CSS: { escape: (value) => value },
    location: { protocol: new URL(origin).protocol, origin },
    navigator: {},
    esc: (value) => String(value ?? ''),
    date: String,
    customerUuidPattern: '.*',
    tenantId: 'customer-a',
    tenants: [{ id: 'customer-a', name: 'Customer A' }],
    state: { tenant: { name: 'Customer A' } },
    currentUser: { role: 'admin' },
    httpsConfiguration: { publicUrl: '' },
    document: { querySelector: () => $('#test-sign-in') },
    $,
    badge: String,
    button: String,
    empty: String,
    customerName: String,
    perform: (work) => work(),
    start: async () => {},
    // The page behind the dialog, reduced to the login policy form.
    render() {
      f.renders++;
      const html = c.authenticationSettings(),
        value = (name) => new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html)[1],
        form = { dataset: { revision: /data-revision="(\d+)"/.exec(html)?.[1] } };
      form.isConnected = true;
      for (const name of ['publicUrl', 'absoluteMinutes', 'idleMinutes'])
        form[name] = { value: value(name) };
      form.mode = { value: 'multiple' };
      form.providerId = choice();
      form.providerId.innerHTML = /<select name="providerId"[^]*?<\/select>/.exec(html)[0];
      form.localEnabled = { checked: true };
      form.closest = () => form.details;
      form.details = { open: false, setAttribute: () => (form.details.open = true) };
      nodes.set('#auth-policy-form', form);
      c.bindAuthentication();
    },
    refresh: async () => {},
    customerLeft: (about) => about !== c.tenantId,
    toast: (message) => f.toasts.push(message),
    markModalEdited() {},
    modal(html) {
      f.opened++;
      f.html = html;
      const elements = {};
      for (const [, tag, attributes] of html.matchAll(/<(input|select|textarea)\b([^>]*)/g)) {
        const name = /\bname="([^"]+)"/.exec(attributes)?.[1];
        if (name) elements[name] ||= element(/\bvalue="([^"]*)"/.exec(attributes)?.[1]);
        if (tag === 'select' && name) elements[name].value = '';
      }
      elements.type.value = 'oidc';
      elements.scope.value = 'owner';
      elements.defaultRole.value = 'none';
      elements.clientAuth.value = 'client_secret_post';
      $('#modal').open = true;
      const previous = nodes.get('#auth-provider-form');
      if (previous) previous.isConnected = false;
      $('#auth-form-error').textContent = '';
      // A dialog that was replaced keeps its own line.
      nodes.delete('#auth-redirect-status');
      nodes.set('#auth-provider-form', {
        ...element(),
        elements,
        isConnected: true,
        addEventListener: (name, listener) => (f['on' + name] = listener),
        querySelector: (selector) => $('form ' + selector),
        querySelectorAll: (selector) =>
          selector === '.dialog-footer button'
            ? [$('#auth-provider-kind'), $('#auth-provider-cancel'), $('form [type=submit]')]
            : [],
      });
    },
    closeModal() {
      $('#modal').open = false;
      f.locked = false;
    },
    FormData: class {
      constructor(form) {
        this.elements = form.elements;
      }
      get(name) {
        return this.elements[name]?.value;
      }
    },
  });
  // What the server has: the providers and the policy of the last answered save. The page reads that
  // after each change, which is not listed among the requests of a test.
  const answer = async (path, method = 'GET', body, options) => {
    const reading = method === 'GET' && path === '/auth/settings';
    if (!reading) requests.push([method, path, body && JSON.parse(JSON.stringify(body))]);
    const pending = reading ? (read || (() => f.server))() : respond(path, method, body);
    const value = await (options?.signal ? Promise.race([pending, options.signal.ended]) : pending);
    if (path.includes('/auth-providers')) {
      const { policy, ...provider } = value;
      f.server = {
        policy,
        providers: [...f.server.providers.filter((x) => x.id !== provider.id), provider],
      };
    }
    return value;
  };
  c.api = answer;
  c.scoped = (path, ...rest) => answer('/tenants/customer-a' + path, ...rest);
  vm.runInContext(browserSource('auth-ui.js'), c);
  f.settings = () => vm.runInContext('authSettings', c);
  c.initial = {
    policy: { ...defaults, publicUrl, revision: 0 },
    providers,
  };
  if (setup) vm.runInContext(browserSource('setup-ui.js'), c);
  vm.runInContext('authSettings = initial', c);
  f.server = c.initial;
  $('#auth-redirect').checkVisibility = () => !$('#auth-callback').hidden;
  c.render();
  f.renders = 0;
  f.policy = () => $('#auth-policy-form');
  f.open = (id) => c.authProviderForm(id);
  f.context = c;
  f.fields = () => $('#auth-provider-form').elements;
  f.fill = (values) => {
    for (const [name, value] of Object.entries(values)) {
      const field = f.fields()[name];
      field.value = value;
      field.oninput?.();
      field.onchange?.();
    }
  };
  f.settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  f.save = async () => {
    $('#auth-provider-form').onsubmit({ preventDefault() {} });
    await f.settle();
  };
  return f;
}
const typed = { directoryId: 'fixture.example ', clientId: ' ' + clientId, clientSecret: 'value' };

const defaults = {
  mode: 'multiple',
  providerId: 'local',
  localEnabled: true,
  absoluteMinutes: 480,
  idleMinutes: 480,
};
// The save answers with the stored provider and the login policy of the same transaction.
const answered = (policy) => (_path, _method, body) => {
  const { publicUrl: _publicUrl, policyRevision: _policyRevision, ...provider } = body;
  return {
    id: 'p',
    name: 'Microsoft Entra',
    accessTenantIds: [],
    ...provider,
    tenantId: 'customer-a',
    policy: { ...defaults, ...policy },
  };
};
const created = answered({ publicUrl: address, revision: 1 });
const refusal = (status, details, message = 'Refused.') =>
  Object.assign(Error(message), { status, details });
const hanging = () => new Promise(() => {});

test('three typed values and the browser address make one complete save', async () => {
  const f = fixture({ respond: created });
  f.open();
  assert.equal(f.fields().publicUrl.value, address);
  const redirect = f.$('#auth-redirect').value;
  assert.match(redirect, /^https:\/\/console\.example:8443\/auth\/p\/[0-9a-f-]{36}\/callback$/);
  f.fill(typed);
  await f.save();
  assert.equal(f.requests.length, 1);
  const [method, path, body] = f.requests[0];
  assert.deepEqual([method, path], ['POST', '/tenants/customer-a/auth-providers']);
  assert.deepEqual(body, {
    type: 'oidc',
    defaultRole: 'none',
    accessTenantIds: ['customer-a'],
    rules: [],
    policyRevision: 0,
    id: redirect.split('/')[5],
    publicUrl: address,
    oidc: {
      clientAuth: 'client_secret_post',
      scopes: 'openid profile email',
      nameClaim: 'name',
      groupsClaim: 'groups',
      issuer: 'https://login.microsoftonline.com/fixture.example/v2.0',
      clientId,
    },
    clientSecret: 'value',
  });
  assert.equal(f.settings().policy.publicUrl, address);
  assert.equal(f.context.httpsConfiguration, null, 'the certificate page loads the new address');
  assert.equal(f.focused, f.$('#test-sign-in'));
  assert.equal(f.opened, 1);
});

test('switching the provider or cancelling stores nothing and keeps what was typed', () => {
  const f = fixture({ respond: () => assert.fail('nothing may be sent') });
  f.open();
  f.fill({ ...typed, publicUrl: 'https://typed.example' });
  const redirect = f.$('#auth-redirect').value;
  f.$('#auth-provider-kind').onclick();
  assert.equal(f.fields().issuer.value, 'https://login.microsoftonline.com/fixture.example/v2.0');
  assert.equal(f.fields().clientId.value, clientId);
  assert.equal(f.fields().clientSecret.value, 'value');
  assert.equal(f.fields().publicUrl.value, 'https://typed.example');
  assert.equal(f.$('#auth-redirect').value, redirect);
  assert.match(f.fields().entityId.value, /^https:\/\/typed\.example\/saml\//);
  f.fill({ issuer: 'https://idp.example/issuer' });
  f.$('#auth-provider-kind').onclick();
  assert.equal(f.fields().directoryId.value, 'fixture.example');
  f.$('#auth-provider-kind').onclick();
  assert.equal(f.fields().issuer.value, 'https://idp.example/issuer');
  f.$('#auth-provider-cancel').onclick();
  assert.equal(f.settings().policy.publicUrl, '');
  // The redirect address may already be registered, so a reopened form shows the same one.
  f.open();
  f.fill({ publicUrl: 'https://typed.example' });
  assert.equal(f.$('#auth-redirect').value, redirect);
});

test('the address is suggested only over HTTPS and must be an origin', () => {
  const f = fixture({ origin: 'http://console.example', respond: () => assert.fail() });
  f.open();
  const field = f.fields().publicUrl;
  assert.equal(field.value, '');
  assert.equal(f.$('#auth-redirect-copy').disabled, true);
  for (const value of ['http://console.example', address + '/path', 'https://a:b@c.example', 'x']) {
    f.fill({ publicUrl: value });
    assert.match(field.invalid, /Enter the HTTPS address staff use/);
    assert.equal(f.$('#auth-redirect').value, '');
  }
  f.fill({ publicUrl: address + '/' });
  assert.equal(field.invalid, '');
  assert.equal(f.$('#auth-redirect-copy').disabled, false);
});

test('an address saved in another tab replaces the typed one and keeps the form', async () => {
  const other = 'https://other.example';
  const f = fixture({
    respond() {
      throw refusal(409, { publicUrl: other, policyRevision: 1 }, `The address is ${other}.`);
    },
  });
  f.open();
  f.fill(typed);
  await f.save();
  assert.equal(f.$('#modal').open, true);
  assert.match(f.$('#auth-form-error').textContent, /other\.example/);
  assert.equal(f.$('#auth-form-error').beside, f.$('#auth-redirect'));
  assert.equal(f.$('#auth-console-address').hidden, true);
  assert.match(f.$('#auth-redirect').value, /^https:\/\/other\.example\/auth\/p\//);
  assert.equal(f.fields().clientSecret.value, 'value');
  await f.save();
  assert.equal(f.requests.length, 2, 'the refusal says what applies now');
  const retry = f.requests[1][2];
  assert.equal(retry.publicUrl, other);
  assert.equal(retry.policyRevision, 1);
  assert.equal(retry.id, f.requests[0][2].id);
  assert.equal('name' in retry, false, 'the server names the provider');
});

test('a derived Microsoft Entra provider opens with its three values, a customized one with all', () => {
  const oidc = {
    issuer: `https://login.microsoftonline.com/${directoryId}/v2.0`,
    clientId,
    clientAuth: 'client_secret_post',
    scopes: 'openid profile email',
    nameClaim: 'name',
    groupsClaim: 'groups',
  };
  const provider = {
    type: 'oidc',
    name: 'Work',
    accessTenantIds: ['customer-a'],
    defaultRole: 'none',
    rules: [],
    clientSecretConfigured: true,
  };
  const f = fixture({
    publicUrl: address,
    providers: [
      { ...provider, id: 'preset', oidc },
      { ...provider, id: 'roles', oidc: { ...oidc, groupsClaim: 'roles' } },
    ],
    respond: () => assert.fail(),
  });
  f.open('preset');
  assert.equal(f.fields().directoryId.value, directoryId);
  assert.equal(f.fields().clientSecret.required, false);
  assert.equal(f.$('#auth-provider-kind').hidden, false);
  f.$('#auth-provider-kind').onclick();
  assert.equal(f.$('#auth-provider-kind').hidden, true);
  f.open('roles');
  assert.equal(f.$('#auth-provider-kind').hidden, true);
});

test('a refused save changes nothing behind the dialog', async () => {
  const cleared = { publicUrl: '', policyRevision: 2, field: 'publicUrl' };
  const f = fixture({
    publicUrl: 'https://stored.example',
    respond() {
      throw refusal(409, cleared);
    },
  });
  f.policy().idleMinutes.value = '15';
  const settings = JSON.stringify(f.settings());
  f.open();
  assert.equal(f.$('#auth-console-address').hidden, true);
  f.fill(typed);
  await f.save();
  assert.equal(f.renders, 0);
  assert.equal(JSON.stringify(f.settings()), settings);
  const { revision, idleMinutes, publicUrl } = f.context.authenticationPolicyRequest(f.policy());
  assert.deepEqual([revision, idleMinutes, publicUrl], [0, 15, 'https://stored.example']);
  // The dialog asks for the address again and keeps what was typed.
  assert.equal(f.requests[0][2].publicUrl, 'https://stored.example');
  assert.equal(f.requests[0][2].policyRevision, 0);
  assert.equal(f.$('#auth-console-address').hidden, false);
  assert.equal(f.$('#auth-form-error').beside, f.fields().publicUrl);
  assert.equal(f.focused, f.fields().publicUrl);
  assert.equal(f.fields().clientSecret.value, 'value');
  await f.save();
  assert.equal(f.requests[1][2].policyRevision, 2);
  assert.equal(f.requests[1][2].publicUrl, address);
});

test('the dialog cannot be left while it saves', async () => {
  let answer;
  const f = fixture({
    respond: (_path, _method, body) =>
      new Promise((resolve) => (answer = () => resolve(created('', '', body)))),
  });
  f.open();
  f.fill(typed);
  await f.save();
  const submit = f.$('form [type=submit]'),
    footer = [f.$('#auth-provider-cancel'), f.$('#auth-provider-kind'), submit];
  assert.equal(f.locked, true);
  assert.ok(footer.every((button) => button.disabled));
  assert.equal(submit.textContent, 'Saving…');
  assert.equal(f.limits[0].ms, 30000);
  answer();
  await f.settle();
  assert.equal(f.$('#modal').open, false);
  assert.equal(f.locked, false);
  assert.equal(f.settings().providers.length, 1);
});

test('without an answer the wait ends, the list is read again and the dialog can be used', async () => {
  for (const readable of [true, false]) {
    const f = fixture({
      respond: hanging,
      read() {
        if (!readable) throw Error('offline');
        const provider = {
          id: 'stored',
          name: 'Stored',
          accessTenantIds: [],
          tenantId: 'customer-a',
        };
        return { policy: { ...defaults, publicUrl: address, revision: 1 }, providers: [provider] };
      },
    });
    f.open();
    f.fill(typed);
    const id = f.$('#auth-redirect').value;
    await f.save();
    f.limits[0].end();
    await f.settle();
    assert.equal(f.$('#modal').open, true);
    assert.equal(f.locked, false);
    assert.equal(f.$('#auth-provider-cancel').disabled, false);
    const { textContent } = f.$('#auth-form-error');
    assert.match(textContent, /^No answer came[^.]*provider list[^.]*\.$/);
    assert.equal(/could not be read/.test(f.$('#auth-settings-notice').innerHTML), !readable);
    assert.equal(f.settings().providers.length, readable ? 1 : 0);
    if (readable) assert.match(f.$('#auth-provider-list').innerHTML, /Stored/);
    assert.equal(f.renders, 0);
    // The provider may be stored, so another form gets another address.
    f.$('#auth-provider-cancel').onclick();
    f.open();
    assert.notEqual(f.$('#auth-redirect').value, id);
  }
});

test('an answer for a dialog the Back button closed changes nothing in another dialog', async () => {
  for (const outcome of ['stored', 'refused', 'silent']) {
    let answer;
    const f = fixture({
      respond(_path, _method, body) {
        return new Promise((resolve, reject) => {
          answer = {
            stored: () => resolve(created('', '', body)),
            refused: () => reject(refusal(409, { publicUrl: '', policyRevision: 2 })),
            silent: () => f.limits[0].end(),
          }[outcome];
        });
      },
    });
    f.open();
    f.fill(typed);
    await f.save();
    f.context.closeModal();
    f.open();
    f.fill({ clientSecret: 'second' });
    f.locked = 'by the second form';
    const { focused } = f;
    answer();
    await f.settle();
    // What the server stored belongs to the installation, so the page still learns it.
    assert.equal(f.settings().providers.length, outcome === 'stored' ? 1 : 0, outcome);
    assert.equal(f.renders, 0);
    assert.deepEqual(f.toasts, []);
    assert.equal(f.$('#modal').open, true);
    assert.equal(f.locked, 'by the second form');
    assert.equal(f.focused, focused);
    assert.ok(!f.$('#auth-form-error').textContent);
    assert.equal(f.fields().clientSecret.value, 'second');
  }
});

test('a save updates the list and an untouched address, and keeps an edited form', async () => {
  const f = fixture({ respond: created });
  f.open();
  f.fill(typed);
  await f.save();
  assert.equal(f.renders, 0);
  assert.match(f.$('#auth-provider-list').innerHTML, /Microsoft Entra/);
  const shown = f.context.authenticationPolicyRequest(f.policy());
  assert.deepEqual([shown.publicUrl, shown.revision], [address, 1]);
  assert.equal(f.focused, f.$('#test-sign-in'));

  for (const [name, value] of [
    ['idleMinutes', '15'],
    ['publicUrl', 'https://typed.example'],
  ]) {
    const g = fixture({ respond: created });
    g.policy()[name].value = value;
    const before = g.context.authenticationPolicyRequest(g.policy());
    g.open();
    g.fill(typed);
    await g.save();
    assert.deepEqual(g.context.authenticationPolicyRequest(g.policy()), before, name);
    assert.equal(g.renders, 0);
  }
});

test('settings that arrive without a redraw do not lend their revision to old values', () => {
  const f = fixture({ respond: () => assert.fail() });
  vm.runInContext('authSettings = {...authSettings, policy: {revision: 9}}', f.context);
  assert.equal(f.context.authenticationPolicyRequest(f.policy()).revision, 0);
});

test('a refused form keeps its redirect address and names the field that is visible', async () => {
  const f = fixture({
    respond() {
      throw refusal(400, { field: 'directoryId' }, 'Unknown domain.');
    },
  });
  f.open();
  f.fill(typed);
  const redirect = f.$('#auth-redirect').value;
  await f.save();
  assert.equal(f.$('#auth-form-error').beside, f.fields().directoryId);
  assert.equal(f.focused, f.fields().directoryId);
  f.oninvalid();
  assert.equal(f.$('#auth-form-error').hidden, true, 'one sentence per field');
  f.$('#auth-provider-kind').onclick();
  await f.save();
  assert.equal(
    f.$('#auth-form-error').beside,
    f.fields().issuer,
    'the domain is in the issuer here',
  );
  assert.equal(f.focused, f.fields().issuer);
  f.$('#auth-provider-cancel').onclick();
  f.open();
  assert.equal(f.$('#auth-redirect').value, redirect);
});

test('the first visible field has the focus in every variant', () => {
  const oidc = { issuer: 'https://idp.example', clientId: 'x', scopes: 'openid' };
  const provider = { name: 'P', accessTenantIds: ['customer-a'], defaultRole: 'none', rules: [] };
  const f = fixture({
    publicUrl: address,
    providers: [{ ...provider, id: 'other', type: 'oidc', oidc }],
    respond: () => assert.fail(),
  });
  f.open();
  assert.equal(f.focused, f.fields().directoryId);
  f.$('#auth-provider-kind').onclick();
  assert.equal(f.focused, f.fields().name);
  f.focused = null;
  f.$('#auth-provider-kind').onclick();
  assert.equal(f.focused, f.fields().name);
  f.open('other');
  assert.equal(f.focused, f.fields().name);
});

test('an edit sends every value nobody changed exactly as it is stored', async () => {
  const provider = {
    type: 'oidc',
    accessTenantIds: ['customer-a'],
    defaultRole: 'none',
    rules: [],
    clientSecretConfigured: true,
    revision: 3,
  };
  const derived = {
    clientId,
    clientAuth: 'client_secret_post',
    scopes: 'openid profile email',
    nameClaim: 'name',
    groupsClaim: 'groups',
  };
  const slash = `https://login.microsoftonline.com/${directoryId.toUpperCase()}/v2.0/`;
  const stored = [
    { ...derived, issuer: slash },
    { ...derived, issuer: 'https://idp.example', scopes: ' openid  email ', groupsClaim: 'roles' },
  ];
  for (const oidc of stored) {
    const f = fixture({
      publicUrl: address,
      providers: [{ ...provider, id: 'p', name: 'Old', oidc }],
      respond: created,
    });
    f.open('p');
    f.fields().clientAuth.value = oidc.clientAuth;
    f.fill({ name: 'New' });
    await f.save();
    assert.equal(f.requests[0][2].name, 'New');
    assert.deepEqual(f.requests[0][2].oidc, oidc);
  }
  const f = fixture({
    publicUrl: address,
    providers: [{ ...provider, id: 'p', name: 'Old', oidc: stored[0] }],
    respond: created,
  });
  f.open('p');
  f.fill({ directoryId: 'other.example' });
  await f.save();
  assert.equal(
    f.requests[0][2].oidc.issuer,
    'https://login.microsoftonline.com/other.example/v2.0',
  );
});

const source = browserSource('app.js'),
  shell = browserSource('console-shell-ui.js'),
  part = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));
test('leaving during a save says nothing about it there, and a customer link waits for it', async () => {
  for (const way of ['link', 'revoked link', 'back', 'switch', 'sign-out'])
    for (const outcome of ['stored', 'refused']) {
      let answer;
      const f = fixture({
          respond: (path, _method, body) =>
            path === '/logout'
              ? {}
              : new Promise((resolve, reject) => {
                  answer = () =>
                    outcome === 'stored'
                      ? resolve(created('', '', body))
                      : reject(refusal(409, { publicUrl: '', policyRevision: 2 }));
                }),
        }),
        c = f.context,
        listeners = {},
        switched = [],
        dialog = f.$('#modal');
      dialog.close = () => (dialog.open = false);
      dialog.setAttribute = () => {};
      Object.assign(c, {
        URLSearchParams,
        history: { replaceState: (_state, _title, hash) => (c.location.hash = hash) },
        window: { addEventListener: (name, listener) => (listeners[name] = listener) },
        syncConsoleRoute() {},
        consoleStaticContext() {},
        loadVisibleConsoleData() {},
        workspaceReady: true,
        sessionEnding: false,
        rememberWorkspace() {},
        workspaceAvailability() {},
        closeCustomerMenu() {},
        setWorkspaceMenu() {},
        showsAllCustomers: () => false,
        pickerCustomer: { id: 'customer-a' },
        loadCustomerWorkspace: async (id) => (switched.push(id), (c.tenantId = id), true),
      });
      c.document.querySelector = (selector) =>
        selector.startsWith('dialog') ? null : f.$('#test-sign-in');
      c.location.hash = '#settings/access';
      c.location.replace = () => (f.replaced = true);
      c.state.tenant.id = 'customer-a';
      c.tenants.push({ id: 'customer-b', name: 'Customer B' });
      vm.runInContext(
        'var modalDirty = false, modalDismissHandler, startupGeneration = 0, refreshGeneration = 0,' +
          ' sessionEstablished = true;' +
          part('function showLogin()', '/** @param {string | number | Date} value') +
          part('function closeModal()', '/** @param {BrowserConfirmOptions') +
          part("$('#logout').onclick", "$('#add-customer').onclick") +
          part('async function selectWorkspace(', 'function readConsoleRoute(') +
          part('function readConsoleRoute(', 'let focusedConsoleOperation') +
          part('// A search link may open', 'async function start()') +
          shell.slice(
            shell.indexOf('async function chooseCustomer('),
            shell.indexOf('function customerPickerKeys('),
          ),
        c,
      );
      f.open();
      f.fill(typed);
      await f.save();
      const go = (hash) => {
        c.location.hash = hash;
        return listeners.hashchange({ oldURL: address + '/#settings/access' });
      };
      f.toasts.length = 0;
      if (way === 'link') await go('#catalog?workspace=customer-b');
      if (way === 'revoked link') await go('#catalog?workspace=customer-z');
      if (way === 'back') await go('#overview');
      if (way === 'switch') await c.chooseCustomer('customer-b');
      if (way === 'sign-out') await f.$('#logout').onclick();
      const { renders, focused } = f,
        toasts = f.toasts.length,
        name = `${way}, ${outcome}`;
      assert.equal(dialog.open, way === 'link', name);
      if (way === 'link') {
        assert.equal(c.location.hash, '#settings/access');
        assert.equal(f.$('#close-modal').disabled, true, 'the save still runs');
      }
      assert.deepEqual(switched, way === 'switch' ? ['customer-b'] : []);
      answer();
      await f.settle();
      if (way === 'link') {
        // The administrator stayed, so the answer is for this page.
        assert.equal(dialog.open, outcome === 'refused', name);
        assert.equal(f.settings().providers.length, outcome === 'stored' ? 1 : 0);
        assert.equal(f.$('#close-modal').disabled, false);
        continue;
      }
      assert.equal(dialog.open, false, name);
      assert.equal(f.settings().providers.length, outcome === 'stored' ? 1 : 0, name);
      assert.equal(f.toasts.length, toasts, name);
      assert.equal(f.renders, renders, name);
      assert.equal(f.focused, focused, name);
      assert.ok(!f.$('#auth-form-error').textContent, name);
    }
});
test('an answer about a customer who was left is not shown to another one', async () => {
  let answer;
  const f = fixture({
    respond: (_path, _method, body) =>
      new Promise((resolve) => (answer = () => resolve(created('', '', body)))),
  });
  f.open();
  f.fill(typed);
  await f.save();
  f.context.tenantId = 'customer-b';
  answer();
  await f.settle();
  assert.equal(f.settings().providers[0].tenantId, 'customer-a');
  assert.doesNotMatch(f.$('#auth-provider-list').innerHTML, /Microsoft Entra/);
  assert.deepEqual(f.toasts, []);
});
test('a locked dialog refuses Close and Escape, and leaving the page closes it', () => {
  const listeners = {},
    close = { disabled: false },
    dialog = {
      open: true,
      close: () => (dialog.open = false),
      setAttribute: (name, value) => (dialog[name] = value),
    };
  const c = vm.createContext({
    $: (selector) => (selector === '#modal' ? dialog : close),
    window: { addEventListener: (name, listener) => (listeners[name] = listener) },
    syncConsoleRoute() {},
    consoleStaticContext() {},
    workspaceReady: false,
    state: {},
    confirm: () => true,
  });
  vm.runInContext(
    'var modalDirty = false, modalDismissHandler;' +
      part('function closeModal()', '/** @param {BrowserConfirmOptions') +
      part("window.addEventListener('hashchange'", 'async function start()'),
    c,
  );
  c.lockModal(true);
  c.dismissModal();
  assert.equal(dialog.open, true);
  assert.equal(dialog.closedby, 'none');
  listeners.hashchange();
  assert.equal(dialog.open, false);
  assert.equal(close.disabled, false, 'the next dialog can be closed');
  dialog.open = true;
  listeners.hashchange();
  assert.equal(dialog.open, true, 'other dialogs stay open as before');
  c.dismissModal();
  assert.equal(dialog.open, false);
});

// A server that works on every request at once, while a test says when its answer arrives.
function liveServer(providers, policy) {
  const waiting = [],
    find = (path) => {
      const p = server.providers.find((x) => path.split('/').includes(x.id));
      if (!p) throw refusal(404, {}, 'Identity provider not found');
      return p;
    };
  const server = {
    policy: { ...defaults, publicUrl: address, revision: 1, ...policy },
    providers,
    unreadable: false,
    // Which answers wait for release().
    holding: () => false,
    waiting: () => waiting.map((x) => x.name),
    // Of two answers with the same name the earlier one, unless `last` is set.
    async release(name, last) {
      const at = waiting[last ? 'findLastIndex' : 'findIndex']((x) => x.name === name);
      assert.ok(at >= 0, `${name} was not asked for: ${server.waiting()}`);
      waiting.splice(at, 1)[0].arrive();
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    },
    read: () => server.respond('/auth/settings', 'GET'),
    respond(path, method, body) {
      const name = `${method} ${path}`;
      let value, error;
      try {
        value = structuredClone(server.work(path, method, body));
      } catch (failure) {
        error = failure;
      }
      return new Promise((resolve, reject) => {
        const arrive = () => (error ? reject(error) : resolve(value));
        if (server.holding(name)) waiting.push({ name, arrive });
        else arrive();
      });
    },
    work(path, method, body) {
      if (method === 'GET') {
        if (server.unreadable) throw refusal(503, {}, 'Unavailable.');
        return { policy: server.policy, providers: server.providers };
      }
      if (path === '/auth/settings') {
        if (body.revision !== server.policy.revision) throw refusal(409, {}, 'Changed.');
        return (server.policy = { ...body, revision: body.revision + 1 });
      }
      const p = find(path);
      if (method === 'DELETE') {
        server.providers = server.providers.filter((x) => x !== p);
        return { ok: true };
      }
      if (path.endsWith('/enabled')) return Object.assign(p, { enabled: body.enabled });
      if (path.endsWith('/test')) {
        p.rejectedIdentity = { subject: body.username };
        throw Object.assign(refusal(400, {}, 'No rule matched.'), {
          original: 'ACCESS_RULE_MISSING',
        });
      }
      Object.assign(p, { name: body.name, enabled: false, revision: p.revision + 1 });
      return { ...p, policy: server.policy };
    },
  };
  return server;
}
const stored = (id, values) => ({
  id,
  type: 'oidc',
  name: id,
  tenantId: 'customer-a',
  accessTenantIds: ['customer-a'],
  defaultRole: 'none',
  rules: [],
  revision: 1,
  enabled: false,
  verifiedAt: '2026-01-01',
  oidc: { issuer: 'https://idp.example', clientId: 'x', clientAuth: 'none' },
  ...values,
});
const plain = (value) => JSON.parse(JSON.stringify(value));
const isRead = (name) => name.startsWith('GET');
const readName = 'GET /auth/settings';
// The real reader of the page, which app.js starts when the page is opened.
function pageReader(f) {
  Object.assign(f.context, {
    startupGeneration: 1,
    readConsoleRoute: () => ({ path: 'settings/access' }),
    isMsp: () => false,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(
    part('const consoleStaticReads = new Map', 'async function loadVisibleConsoleData('),
    f.context,
  );
  return () =>
    f.context.loadConsoleStatic(['/auth/settings'], f.context.consoleStaticContext(), 'boot.1');
}
// The page of the setup guide has the same list and the form for the address.
function guideForm(f, value = f.settings().policy.publicUrl) {
  const form = f.$('#setup-address-form'),
    controls = {};
  Object.assign(form, {
    isConnected: true,
    reportValidity: () => true,
    elements: { publicUrl: { value, defaultValue: value } },
    querySelector: (selector) =>
      (controls[selector] ||= { focus() {}, hidden: true, isConnected: true }),
  });
  f.context.bindSetupAddress();
  return Object.assign(form, { controls, field: form.elements.publicUrl });
}
function livePage(server) {
  const f = fixture({ respond: server.respond, read: server.read, setup: true });
  f.context.initial = plain(server.work('', 'GET'));
  vm.runInContext('authSettings = initial', f.context);
  f.context.confirmAction = async () => true;
  f.context.render();
  f.renders = 0;
  f.guide = guideForm(f);
  f.reopen = pageReader(f);
  f.notice = () => f.$('#auth-settings-notice').innerHTML;
  f.act = (action, id) => f.context.handleAuthentication(action, id).catch(() => {});
  f.test = (username) => {
    const { modal } = f.context,
      target = { username: { value: username }, password: { value: 'p' }, isConnected: true };
    f.context.modal = () => (f.$('#modal').open = true);
    f.act('auth-test', 'directory');
    f.context.modal = modal;
    f.$('#auth-directory-test').onsubmit({ preventDefault() {}, target });
    return target;
  };
  return f;
}
const liveProviders = () => [
  stored('p', { enabled: true }),
  stored('q'),
  stored('directory', { type: 'ldap', ldap: {}, oidc: undefined }),
];
// Every kind of change, how it is started and the request it sends.
const changes = {
  disable: [(f) => f.act('auth-disable', 'p'), 'PUT /auth/providers/p/enabled'],
  enable: [(f) => f.act('auth-enable', 'p'), 'PUT /auth/providers/p/enabled'],
  'enable another': [(f) => f.act('auth-enable', 'q'), 'PUT /auth/providers/q/enabled'],
  remove: [(f) => f.act('auth-remove', 'q'), 'DELETE /auth/providers/q'],
  policy: [
    (f) => {
      f.policy().idleMinutes.value = '33';
      f.policy()
        .onsubmit({ preventDefault() {} })
        ?.catch?.(() => {});
    },
    'PUT /auth/settings',
  ],
  address: [
    (f) => {
      f.guide.field.value = 'https://typed.example';
      f.guide.onsubmit({ preventDefault() {} });
    },
    'PUT /auth/settings',
  ],
  test: [(f) => f.test('ada'), 'POST /auth/providers/directory/test'],
  save: [
    (f) => {
      f.open('p');
      f.fill({ name: 'Renamed' });
      f.$('#auth-provider-form').onsubmit({ preventDefault() {} });
    },
    'PUT /tenants/customer-a/auth-providers/p',
  ],
};
test('whatever the order of two changes, their answers and the reads, the page has what the server has', async () => {
  const wrong = [];
  let two = 0;
  for (const [first, [startFirst, firstName]] of Object.entries(changes))
    for (const [second, [startSecond, secondName]] of Object.entries(changes))
      for (const swapped of [false, true])
        for (const readsSwapped of [false, true]) {
          const server = liveServer(liveProviders()),
            f = livePage(server);
          f.context.perform = (work) => work().catch(() => {});
          server.holding = () => true;
          startFirst(f);
          await f.settle();
          // The page is opened again in between and reads what the first change did.
          server.holding = (name) => !isRead(name);
          await f.reopen();
          f.context.closeModal();
          server.holding = () => true;
          startSecond(f);
          await f.settle();
          // Not sent: a change of a removed provider, removing an enabled one, saving an address twice.
          const names = [firstName, secondName].slice(0, server.waiting().length);
          if (names.length === 2) two++;
          await server.release(names.at(swapped ? -1 : 0), swapped);
          if (names.length === 2) await server.release(names[swapped ? 0 : 1]);
          while (server.waiting().length) await server.release(readName, readsSwapped);
          const page = plain(f.settings()),
            { mode: _mode, ...policy } = f.context.authenticationPolicyRequest(f.policy());
          if (
            JSON.stringify(page) !== JSON.stringify(plain(server.work('', 'GET'))) ||
            policy.revision !== server.policy.revision ||
            policy.idleMinutes !== server.policy.idleMinutes ||
            policy.publicUrl !== server.policy.publicUrl
          )
            wrong.push([first, second, swapped, readsSwapped].join());
        }
  assert.deepEqual(wrong, []);
  assert.equal(two, 4 * (8 * 8 - 4));
});
test('a redirect address is reserved for a provider of one customer', () => {
  const f = fixture({ publicUrl: address, respond: () => assert.fail() }),
    offered = (customer) => {
      f.context.tenantId = customer;
      f.open();
      return f.$('#auth-redirect').value;
    },
    first = offered('customer-a');
  assert.notEqual(offered('customer-b'), first);
  assert.equal(offered('customer-a'), first, 'it may already be registered for this customer');
});
test('an error about a hidden field stands in the footer and the focus stays in the form', async () => {
  const f = fixture({
    publicUrl: address,
    respond() {
      throw refusal(409, { publicUrl: 'https://other.example', policyRevision: 1 }, 'Changed.');
    },
  });
  f.open();
  f.$('#auth-provider-kind').onclick();
  f.fill({ type: 'ldap' });
  assert.equal(f.$('#auth-callback').hidden, true);
  await f.save();
  assert.equal(f.$('#auth-form-error').textContent, 'Changed.');
  assert.equal(f.$('#auth-form-error').beside, f.$('#modal .dialog-footer'));
  assert.equal(f.focused, f.$('#modal .dialog-footer [type=submit]'));
});
test('after a save the choices of the login policy and the locked address follow the providers', async () => {
  const providers = liveProviders();
  providers[1].enabled = true;
  const server = liveServer(providers),
    f = livePage(server),
    form = f.policy(),
    choices = () => form.providerId.options().map(([id]) => id),
    edit = async (id) => {
      f.open(id);
      f.fill({ name: 'New name' });
      await f.save();
    };
  form.idleMinutes.value = '15';
  form.providerId.value = 'q';
  const typedPolicy = f.context.authenticationPolicyRequest(form);
  await edit('p');
  assert.deepEqual(choices(), ['local', 'q']);
  assert.deepEqual(f.context.authenticationPolicyRequest(form), typedPolicy);
  assert.equal(f.guide.field.readOnly, true);
  // The chosen provider is no longer enabled. Nothing else is chosen in its place.
  form.mode.value = 'single';
  await edit('q');
  assert.deepEqual(choices(), ['local']);
  assert.equal(form.providerId.value, '');
  assert.equal(form.idleMinutes.value, '15');
  assert.equal(f.guide.field.readOnly, false);
  assert.match(f.$('#setup-address-action').innerHTML, /^<button type="submit">/);
  form.mode.value = 'multiple';
  form.mode.onchange();
  assert.equal(form.providerId.value, 'local', 'without a choice nothing is asked');
});
test('the result of copying belongs to the dialog in which it was clicked', async () => {
  let copied;
  const f = fixture({ publicUrl: address, respond: () => assert.fail() });
  f.context.navigator.clipboard = { writeText: () => new Promise((done) => (copied = done)) };
  f.open();
  const status = f.$('#auth-redirect-status');
  f.$('#auth-redirect-copy').onclick();
  f.$('#auth-provider-cancel').onclick();
  f.open();
  copied();
  await f.settle();
  assert.equal(status.textContent, 'Copied.');
  assert.ok(!f.$('#auth-redirect-status').textContent);
});
test('a list that was asked for before a change never replaces the one read after it', async () => {
  for (const swapped of [false, true]) {
    const server = liveServer(liveProviders()),
      f = livePage(server);
    server.holding = isRead;
    const opened = f.reopen();
    f.open('p');
    f.fill({ name: 'New name' });
    await f.save();
    assert.equal(f.locked, true, 'the dialog waits for the list');
    assert.deepEqual(f.toasts, []);
    await server.release(readName, swapped);
    await server.release(readName);
    assert.equal(f.locked, false);
    assert.equal(f.toasts.length, 1);
    assert.equal(await opened, true);
    assert.equal(f.settings().providers[0].name, 'New name');
    assert.match(f.$('#auth-provider-list').innerHTML, /New name/);
  }
});
test('a provider that somebody else removed does not come back with a held answer', async () => {
  const server = liveServer(liveProviders()),
    f = livePage(server);
  server.holding = (name) => !isRead(name);
  f.act('auth-disable', 'p');
  server.providers = server.providers.filter((x) => x.id !== 'p');
  await f.reopen();
  assert.equal(f.settings().providers.length, 2);
  await server.release('PUT /auth/providers/p/enabled');
  assert.doesNotMatch(f.$('#auth-provider-list').innerHTML, /<strong>p</);
  assert.equal(f.settings().providers.length, 2);
});
test('a form that was opened again gets the values and the revision of a held save together', async () => {
  const server = liveServer(liveProviders()),
    f = livePage(server),
    now = () => f.context.authenticationPolicyRequest(f.policy());
  f.context.start = () => assert.fail('the console is not started again');
  server.holding = (name) => !isRead(name);
  f.policy().idleMinutes.value = '33';
  f.policy().onsubmit({ preventDefault() {} });
  f.context.render();
  await server.release('PUT /auth/settings');
  assert.deepEqual([now().idleMinutes, now().revision], [33, 2]);
  assert.deepEqual(f.toasts, ['Console login policy saved.']);
  // So does the form that was saved, and a draft in it stays with the revision it was typed for.
  server.holding = () => false;
  for (const minutes of [44, 55]) {
    f.policy().idleMinutes.value = String(minutes);
    f.policy().onsubmit({ preventDefault() {} });
    await f.settle();
    assert.equal(server.policy.idleMinutes, minutes);
  }
  f.policy().idleMinutes.value = '66';
  server.policy = { ...server.policy, absoluteMinutes: 100, revision: 9 };
  assert.equal(await f.reopen(), true);
  assert.equal(vm.runInContext("consoleStaticReads.get('/auth/settings').shown", f.context), true);
  assert.deepEqual([now().idleMinutes, now().absoluteMinutes, now().revision], [66, 480, 4]);
});
test('the setup guide follows an address that was cleared, saved or typed', async () => {
  const server = liveServer([], { publicUrl: 'https://old.example' }),
    f = livePage(server),
    saved = () => f.$('#setup-address-saved').textContent;
  server.holding = (name) => !isRead(name);
  f.policy().publicUrl.value = '';
  f.policy().onsubmit({ preventDefault() {} });
  await server.release('PUT /auth/settings');
  assert.equal(f.guide.field.value, address, 'the address of the browser is suggested');
  assert.match(saved(), /not been saved/);
  // The next save uses the new revision, and the page is not drawn again for it.
  server.holding = () => false;
  f.guide.field.value = ' https://typed.example ';
  await f.guide.onsubmit({ preventDefault() {} });
  assert.equal(server.policy.publicUrl, 'https://typed.example');
  assert.match(saved(), /typed\.example/);
  assert.equal(f.renders, 0);
  assert.equal(f.toasts.at(-1), 'Console address saved.');
  // What is typed while a save runs is a draft on top of that save.
  server.holding = (name) => !isRead(name);
  f.guide.field.value = 'https://second.example';
  const second = f.guide.onsubmit({ preventDefault() {} });
  f.guide.field.value = 'https://third.example';
  await server.release('PUT /auth/settings');
  await second;
  assert.equal(f.guide.field.value, 'https://third.example');
  server.holding = () => false;
  await f.guide.onsubmit({ preventDefault() {} });
  assert.equal(server.policy.publicUrl, 'https://third.example');
});
test('a list that cannot be read after a change is said and can be loaded again, nothing old is opened', async () => {
  for (const [name, [start]] of Object.entries(changes)) {
    const server = liveServer(liveProviders()),
      f = livePage(server);
    f.context.perform = (work) => work().catch((error) => f.toasts.push(error.message));
    server.unreadable = true;
    await start(f);
    await f.settle();
    const opened = f.opened;
    assert.match(
      f.toasts.join(),
      name === 'test' ? /No rule matched/ : /updated|removed|saved/,
      name,
    );
    assert.equal(f.toasts.length, 1, name);
    assert.match(f.notice(), /could not be read.*Load again/, name);
    assert.equal(f.$('#auth-provider-list').innerHTML, '', name);
    assert.equal(f.$('#setup-address-saved').textContent, '', name);
    assert.equal(f.locked, false, name);
    assert.ok(!f.$('#modal').open, name);
    server.unreadable = false;
    // Neither opens a form, and neither starts a read that would open one later.
    for (const action of ['auth-edit', 'auth-add']) {
      await f.act(action, action === 'auth-edit' ? 'q' : undefined);
      await f.settle();
      assert.equal(f.opened, opened, name);
      assert.match(f.toasts.at(-1), /Choose Load again first/, name);
      assert.match(f.notice(), /could not be read/, name);
    }
    await f.act('auth-reload');
    assert.equal(f.toasts.at(-1), 'Sign-in settings loaded.', name);
    assert.equal(f.notice(), '', name);
    assert.equal(f.opened, opened, name);
    assert.deepEqual(plain(f.settings()), plain(server.work('', 'GET')), name);
    // A saved form goes on with the revision of its save.
    if (name === 'policy') assert.equal(f.policy().dataset.revision, '2');
  }
});
test('a refused or lost change also ends with a read', async () => {
  for (const status of [409, undefined]) {
    const server = liveServer(liveProviders()),
      f = livePage(server);
    f.context.api = async (path, method = 'GET') => {
      if (method === 'GET') return server.read();
      server.providers[1].name = 'Changed elsewhere';
      throw Object.assign(Error('Not done.'), { status });
    };
    await f.act('auth-enable', 'q');
    await f.settle();
    assert.match(f.$('#auth-provider-list').innerHTML, /Changed elsewhere/);
    assert.deepEqual(f.toasts, []);
  }
});
test('a directory test without a matching rule opens the configuration only with its own result', async () => {
  const server = liveServer(liveProviders()),
    f = livePage(server),
    test = async (user) => {
      f.test(user);
      await f.settle();
    };
  await test('ada');
  assert.equal(f.opened, 1);
  assert.match(f.html, /ada/);
  assert.equal(f.$('#auth-form-error').textContent, 'No rule matched.');
  f.context.closeModal();
  server.unreadable = true;
  await test('grace');
  assert.equal(f.opened, 1);
  assert.deepEqual(f.toasts, ['No rule matched.']);
  // Loading the list again is enough to open it with the second result.
  server.unreadable = false;
  await f.act('auth-reload');
  await f.act('auth-edit', 'directory');
  assert.equal(f.opened, 2);
  assert.match(f.html, /grace/);
});
test('the dialog can be used at the time limit, before the list was read', async () => {
  const f = fixture({ respond: hanging, read: hanging });
  f.open();
  f.fill(typed);
  await f.save();
  assert.equal(f.locked, true);
  f.limits[0].end();
  await f.settle();
  assert.equal(f.locked, false);
  assert.match(f.$('#auth-form-error').textContent, /^No answer came/);
  assert.equal(f.limits[1].ms, 5000);
  // The late end of the reading does not write into a form that was sent again.
  await f.save();
  f.limits[1].end();
  await f.settle();
  assert.equal(f.$('#auth-form-error').textContent, '');
});
test('a test sign-in that answers late leaves other dialogs and pages alone', async () => {
  for (const outcome of ['passed', 'No rule matched.', 'Refused.']) {
    const server = liveServer(liveProviders()),
      f = livePage(server),
      { work } = server;
    server.work = (path, method, body) => {
      if (!path.endsWith('/test') || outcome === 'No rule matched.')
        return work(path, method, body);
      if (outcome === 'Refused.') throw Object.assign(refusal(400), { original: outcome });
      return { identity: { name: 'Ada', role: 'admin' } };
    };
    server.holding = (name) => name.startsWith('POST');
    const target = f.test('ada');
    f.context.closeModal();
    target.isConnected = false;
    f.open();
    f.fill({ clientSecret: 'typed' });
    await server.release('POST /auth/providers/directory/test');
    assert.equal(f.$('#modal').open, true);
    assert.equal(f.opened, 1);
    assert.equal(f.fields().clientSecret.value, 'typed');
    assert.ok(!f.$('#auth-form-error').textContent);
    assert.equal(f.toasts.length, 1, 'the result is still reported');
  }
  // A redirect to the identity provider is for the list in which it was started.
  for (const leave of [
    (f) => (f.context.tenantId = 'customer-b'),
    (f) => f.open(),
    (f) => (f.context.$ = ((find) => (s) => (s === '#auth-provider-list' ? null : find(s)))(f.$)),
    () => {},
  ]) {
    const server = liveServer(liveProviders()),
      f = livePage(server),
      visited = [];
    server.work = () => ({ url: 'https://idp.example/authorize' });
    server.holding = () => true;
    f.context.location.assign = (url) => visited.push(url);
    f.act('auth-test', 'q');
    leave(f);
    await server.release('POST /auth/providers/q/test');
    assert.equal(visited.length, leave.length ? 0 : 1);
  }
});
test('disabling or saving the own provider signs out', async () => {
  for (const name of ['disable', 'save']) {
    const f = livePage(liveServer(liveProviders()));
    let left = 0;
    f.context.showLogin = () => left++;
    f.context.currentUser.providerId = 'p';
    await changes[name][0](f);
    await f.settle();
    assert.equal(left, 1, name);
    assert.match(f.toasts.join(), /Sign in with another method/, name);
  }
});
