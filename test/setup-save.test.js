import { browserDeclarations, browserSource, consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInContext, runInNewContext } from 'node:vm';
const source =
  consoleFormatSource +
  browserDeclarations(browserSource('home-ui.js'), ['rememberWorkspace']) +
  '\n' +
  readFileSync(new URL('../public/setup-ui.js', import.meta.url), 'utf8');
test('Finish later saves the setup action and opens Overview', async () => {
  const calls = [];
  const context = {
    $: () => null,
    tenantId: 'local',
    currentUser: { role: 'admin' },
    location: { hash: '#setup' },
    api: async (...args) => {
      calls.push(args);
      return { revision: 1 };
    },
  };
  runInNewContext(source, context);
  await context.loadSetupState();
  await context.setupAdvance('later');
  assert.equal(calls[1][2].action, 'later');
  assert.equal(context.location.hash, 'overview');
});
test('choosing local packaging switches the console to the saved workspace before branding', async () => {
  let shown = 'customer';
  const observed = [];
  const c = {
    $: () => null,
    showPickerCustomer: ({ id }) => (shown = id),
    tenantId: 'customer',
    currentUser: { role: 'admin' },
    localStorage: { setItem: (key, value) => observed.push([key, value]) },
    sessionStorage: { setItem: (key, value) => observed.push(['tab', key, value]) },
    api: async (_path, method, data) => {
      if (method === 'PUT') assert.equal(data.tenantId, 'customer');
      return {
        revision: method === 'PUT' ? 2 : 1,
        tenantId: method === 'PUT' ? 'local' : 'customer',
      };
    },
    refresh: async () => observed.push([c.tenantId, shown]),
  };
  runInNewContext(source, c);
  await c.loadSetupState();
  await c.setupAdvance('skip');
  assert.deepEqual(observed, [
    ['tab', 'factory-tenant', 'local'],
    ['factory-tenant', 'local'],
    ['local', 'local'],
  ]);
});

test('a rejected workspace selection preserves the current customer', async () => {
  let shown = 'customer';
  const observed = [];
  const c = {
    $: () => null,
    showPickerCustomer: ({ id }) => (shown = id),
    tenantId: 'customer',
    currentUser: { role: 'admin' },
    localStorage: { setItem: (key, value) => observed.push([key, value]) },
    api: async (_path, method, data) => {
      if (method === 'PUT') {
        assert.equal(data.tenantId, 'candidate');
        throw Error('Setup changed in another session.');
      }
      return { revision: 1, tenantId: 'customer' };
    },
  };
  runInNewContext(source, c);
  await c.loadSetupState();
  await assert.rejects(c.setupAdvance('select', 'candidate'), /another session/);
  assert.equal(c.tenantId, 'customer');
  assert.equal(shown, 'customer');
  assert.deepEqual(observed, []);
});

function fixture(save, forCustomer) {
  const next = {
      isConnected: true,
      disabled: false,
      setAttribute(name, value) {
        this[name] = value;
      },
    },
    other = { isConnected: true, disabled: true };
  const error = {
      hidden: true,
      focus() {
        this.focused = true;
      },
    },
    status = {},
    form = { id: 'test-form', isConnected: true, reportValidity: () => true };
  const nodes = { '#setup-next': next, '#setup-save-error': error, '#setup-save-status': status },
    calls = [];
  const c = {
    $: (s) => nodes[s],
    tenantId: 'local',
    document: { querySelectorAll: () => [next, other] },
    toast: (m, _error, about) => calls.push(m, about),
  };
  runInNewContext(source, c);
  c.setupAdvance = async (action) => calls.push(action);
  c.loadSetupState = async () => calls.push('load');
  c.refresh = async () => calls.push('refresh');
  c.bindSetupSave(form, save, 'Saved', undefined, forCustomer);
  return {
    form,
    next,
    other,
    error,
    status,
    calls,
    submit: (continueStep = true) =>
      form.onsubmit({ preventDefault() {}, submitter: continueStep ? next : {} }),
  };
}
test('Save and continue waits for persistence, prevents duplicate requests and then advances', async () => {
  let finish,
    count = 0;
  const f = fixture(() => {
    count++;
    return new Promise((r) => (finish = r));
  });
  const first = f.submit();
  await f.submit();
  assert.equal(count, 1);
  assert.deepEqual(f.calls, []);
  assert.equal(f.next.disabled, true);
  finish();
  await first;
  assert.deepEqual(f.calls, ['continue']);
  assert.equal(f.next.disabled, false);
  assert.equal(f.other.disabled, true);
  assert.equal(f.next.form, 'test-form');
});
test('a failed save keeps the step and displays the error; manual Save stays on the step', async () => {
  const failed = fixture(async () => {
    throw Error('Wait for image validation to finish');
  });
  await failed.submit();
  assert.deepEqual(failed.calls, []);
  assert.equal(failed.error.hidden, false);
  assert.equal(failed.error.focused, true);
  assert.match(failed.error.textContent, /image validation/);
  const saved = fixture(async () => {});
  await saved.submit(false);
  assert.deepEqual(saved.calls, ['load', 'refresh', 'Saved', true]);
  const customer = fixture(async () => {}, true);
  await customer.submit(false);
  assert.deepEqual(customer.calls, ['load', 'refresh', 'Saved', 'local']);
});
test('invalid input, required reauthentication and navigation away never advance the wizard', async () => {
  let count = 0;
  const invalid = fixture(async () => {
    count++;
  });
  invalid.form.reportValidity = () => false;
  await invalid.submit();
  assert.equal(count, 0);
  const login = fixture(async () => false);
  await login.submit();
  assert.deepEqual(login.calls, []);
  const away = fixture(async () => {
    away.form.isConnected = false;
  });
  await away.submit();
  assert.deepEqual(away.calls, []);
});

// The setup page of an administrator, with the sign-in helpers it shares with Settings.
const authSource = readFileSync(new URL('../public/auth-ui.js', import.meta.url), 'utf8');
async function setupPage(user, setup, policy = {}) {
  const c = {
    $: () => null,
    esc: String,
    title: () => '',
    settings: () => '',
    setupFragment: () => '',
    tenantId: 'local',
    state: { tenant: { name: 'Local', settings: { companyName: 'Fixture' } } },
    authSettings: { providers: [], policy: {} },
    currentUser: { role: 'admin', providerId: 'local', ...user },
    api: async () => ({
      status: 'active',
      fresh: true,
      step: 1,
      checks: [],
      completed: [0],
      skipped: [],
      steps: ['Welcome', 'Administrator', '', '', '', '', '', 'Review'],
      passwordPending: true,
      ...setup,
    }),
  };
  runInNewContext(authSource + source, c);
  runInContext(`authSettings.policy = ${JSON.stringify(policy)}`, c);
  c.setupFragment = () => '';
  await c.loadSetupState();
  return c.setupView();
}
test('the password step asks for the current password only without a recent sign-in', async () => {
  const proven = await setupPage({ user: 'admin', firstPasswordProven: true });
  assert.match(proven, /id="current-password" hidden/);
  assert.match(proven, /At least 14 characters/);
  assert.match(proven, /Show password/);
  assert.doesNotMatch(proven, /setup-sign-out/);
  const late = await setupPage({ user: 'admin', firstPasswordProven: false });
  assert.match(late, /id="current-password" >Current password<input [^>]*required/);
});
test('another administrator learns who has to sign in and only finishing waits for it', async () => {
  const provider = { user: 'idp-fixture', providerId: 'sso' };
  for (const user of [{ user: 'named' }, provider]) {
    const step = await setupPage(user, {});
    assert.match(step, /Sign in as <strong>admin<\/strong> to replace it/);
    assert.match(step, /id="setup-sign-out"/);
    assert.doesNotMatch(step, /setup-password-form|setup-blocker|setup-reset-admin/);
    const review = await setupPage(user, { step: 7 });
    assert.match(review, /id="setup-sign-out"/);
    assert.match(review, /id="setup-next" class="primary" disabled/);
  }
  // Signing in as admin is impossible while local sign-in is off.
  for (const step of [1, 7]) {
    const off = await setupPage(provider, { step, loginPolicy: { localEnabled: false } });
    assert.match(off, /Local sign-in is off/);
    assert.match(off, /id="setup-reset-admin"/);
    assert.doesNotMatch(off, /setup-sign-out|Sign in as/);
  }
  const done = await setupPage({ user: 'named' }, { passwordPending: false });
  assert.doesNotMatch(done, /setup-sign-out|setup-password-form/);
});
test('the guide follows a login policy that was saved in Settings meanwhile', async () => {
  const user = { user: 'idp-fixture', providerId: 'sso' },
    old = { step: 7, passwordPending: false, loginPolicy: { localEnabled: true } };
  assert.match(await setupPage(user, old, { localEnabled: false }), /Disabled by login policy/);
  assert.match(
    await setupPage(user, { ...old, loginPolicy: { localEnabled: false } }, { localEnabled: true }),
    /Local sign-in<\/dt><dd>Available/,
  );
  const pending = { ...old, passwordPending: true };
  assert.match(await setupPage(user, pending, { localEnabled: false }), /setup-reset-admin/);
  // With one provider only, that provider decides and the other choice does not count.
  for (const localEnabled of [true, false]) {
    const only = (providerId) => ({ mode: 'single', providerId, localEnabled });
    assert.match(await setupPage(user, old, only('sso')), /Disabled by login policy/);
    assert.match(await setupPage(user, pending, only('sso')), /setup-reset-admin/);
    assert.match(await setupPage(user, old, only('local')), /Local sign-in<\/dt><dd>Available/);
    assert.match(await setupPage(user, pending, only('local')), /setup-sign-out/);
  }
});
test('an optional row opens its settings directly and has its own dismiss control', async () => {
  const context = { currentUser: { role: 'admin' } };
  runInNewContext(source + "\nsetupOptionalKeys = ['notifications', 'backup'];", context);
  const rows = context.setupOptionalRows();
  assert.match(rows, /<a class="button" href="#notifications"/);
  assert.match(rows, /<a class="button" href="#settings\/storage\/maintenance"/);
  assert.match(
    rows,
    /data-setup-dismiss="backup" aria-label="Dismiss Backup for all administrators"/,
  );
  assert.doesNotMatch(rows, /popover|Options/);
});
test('dismissing an optional row moves the focus to the next row, then to the page', async () => {
  let focused = '';
  let left = ['notifications', 'sign-in', 'backup'];
  const main = { focus: () => (focused = 'main') };
  const section = {
    isConnected: true,
    set innerHTML(html) {
      this.buttons = [...html.matchAll(/data-setup-dismiss="([^"]+)"/g)].map(([, key]) => ({
        dataset: { setupDismiss: key },
        focus: () => (focused = key),
      }));
    },
    querySelectorAll() {
      return this.buttons;
    },
  };
  const context = {
    currentUser: { role: 'admin' },
    consoleStaticContext: () => 'view',
    perform: (action) => action(),
    $: (selector) => (selector === '#main' ? main : section),
    api: async (path, method, body) => {
      if (method === 'PUT') left = left.filter((key) => key !== body.key);
      return left;
    },
  };
  runInNewContext(source + "\nsetupOptionalView = 'view';", context);
  section.innerHTML = left.map((key) => `<button data-setup-dismiss="${key}">`).join('');
  context.bindSetupOptional();
  for (const [key, next] of [
    ['notifications', 'sign-in'],
    ['backup', 'sign-in'],
    ['sign-in', 'main'],
  ]) {
    await section.buttons.find((button) => button.dataset.setupDismiss === key).onclick();
    assert.equal(focused, next);
  }
});
