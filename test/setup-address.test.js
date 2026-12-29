import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const source =
  consoleFormatSource + readFileSync(new URL('../public/setup-ui.js', import.meta.url), 'utf8');
function fixture(api) {
  const policy = {
    mode: 'single',
    providerId: 'existing-provider',
    localEnabled: false,
    publicUrl: 'https://old.example',
    absoluteMinutes: 300,
    idleMinutes: 45,
    revision: 7,
  };
  const button = { isConnected: true, disabled: false },
    error = {
      hidden: true,
      focus() {
        this.focused = true;
      },
    };
  const form = {
    isConnected: true,
    elements: { publicUrl: { value: ' https://console.example:8443 ' } },
    reportValidity: () => true,
    querySelector: (s) => (s === '#setup-address-error' ? error : button),
  };
  const c = {
    authSettings: { policy, providers: [] },
    $: () => form,
    api,
    // The read after a change is in auth-ui.js and tested in entra-sign-in-ui.test.js.
    changeAuthSettings: (change) => change,
    render() {
      c.renders++;
    },
    toast() {},
    renders: 0,
  };
  runInNewContext(source, c);
  c.bindSetupAddress();
  return { c, form, button, error, policy, submit: () => form.onsubmit({ preventDefault() {} }) };
}
test('saving the setup address preserves provider-only login and session limits', async () => {
  let request;
  const f = fixture(async (...args) => {
    request = args;
    return { ...args[2], revision: 8 };
  });
  await f.submit();
  assert.equal(request[0], '/auth/settings');
  assert.equal(request[1], 'PUT');
  assert.deepEqual(JSON.parse(JSON.stringify(request[2])), {
    ...f.policy,
    publicUrl: 'https://console.example:8443',
  });
  assert.equal(f.c.renders, 0);
  assert.equal(f.button.disabled, false);
  await f.submit();
  assert.equal(request[2].revision, 8, 'the form goes on from what it saved');
});
test('address conflicts keep the typed value and existing policy with inline feedback', async () => {
  const f = fixture(async () => {
    throw Error('Login policy changed. Reload settings before saving.');
  });
  await f.submit();
  assert.equal(f.error.hidden, false);
  assert.equal(f.error.focused, true);
  assert.match(f.error.textContent, /Reload settings/);
  assert.equal(f.form.elements.publicUrl.value, ' https://console.example:8443 ');
  assert.equal(f.c.authSettings.policy, f.policy);
  assert.equal(f.c.renders, 0);
});
test('duplicate saves are suppressed and late success does not redraw a different step', async () => {
  let finish,
    calls = 0;
  const f = fixture(() => {
    calls++;
    return new Promise((r) => (finish = r));
  });
  const first = f.submit();
  await f.submit();
  assert.equal(calls, 1);
  assert.equal(f.button.disabled, true);
  f.form.isConnected = false;
  finish({ ...f.policy, publicUrl: 'https://console.example:8443', revision: 8 });
  await first;
  assert.equal(f.c.renders, 0);
  assert.equal(f.c.authSettings.policy, f.policy, 'only a read changes the settings');
});
test('a provider can be added before an address is saved, and its save updates the notice', () => {
  const elements = { publicUrl: { value: '', defaultValue: '' } },
    nodes = {
      '#setup-address-form': { elements },
      '#setup-address-saved': {},
      '#setup-address-open': {},
      '#setup-address-action': {},
    };
  const c = {
    authSettings: { policy: { publicUrl: '' }, providers: [] },
    authSettingsUnread: false,
    authenticationSettings: () => '<button data-action="auth-add">Add</button>',
    location: { protocol: 'https:', origin: 'https://browser.example' },
    document: {
      createElement: () => ({ innerHTML: '', content: { querySelector: () => null } }),
    },
    esc: String,
    $: (selector) => nodes[selector],
  };
  runInNewContext(source, c);
  const html = c.setupSignInMarkup();
  assert.match(html, /data-action="auth-add">/);
  assert.doesNotMatch(html, /disabled|class="notice"/);
  c.authSettings.policy = { publicUrl: 'https://console.example', revision: 1 };
  c.showSetupAddress();
  assert.equal(elements.publicUrl.value, 'https://console.example');
  assert.match(nodes['#setup-address-saved'].textContent, /console\.example/);
  assert.match(nodes['#setup-address-open'].innerHTML, /open the console at/);
});
