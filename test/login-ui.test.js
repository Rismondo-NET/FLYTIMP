import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const esc = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
const context = vm.createContext({ esc });
vm.runInContext(readFileSync(new URL('../public/auth-ui.js', import.meta.url), 'utf8'), context);
const markup = (options) => {
  context.options = options;
  return vm.runInContext('loginMethodsMarkup(options)', context);
};

test('login preserves permitted providers and hides local fields until requested', () => {
  const options = {
    local: true,
    providers: [
      { id: 'directory', type: 'ldap', name: 'Directory' },
      { id: 'entra', type: 'oidc', name: 'Microsoft Entra' },
    ],
  };
  const html = markup(options);
  assert.ok(html.indexOf('/auth/p/entra/start') < html.indexOf('data-directory-provider'));
  assert.match(html, /data-directory-provider="directory"/);
  // A name an administrator can type freely never puts another company's logo on the page.
  assert.match(html, /start">Sign in with Microsoft Entra<\/a>/);
  assert.match(
    html,
    /<details[^>]*><summary[^>]*>Use local account<\/summary><form id="login-form">/,
  );
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
  assert.deepEqual(
    options.providers.map((p) => p.id),
    ['directory', 'entra'],
  );
});
test('SSO-only policy does not expose local login and local-only does not invent Microsoft auth', () => {
  const sso = markup({
    local: false,
    providers: [{ id: 'company', type: 'saml', name: 'Company SSO' }],
  });
  assert.match(sso, /href="\/auth\/p\/company\/start"/);
  assert.doesNotMatch(sso, /local-account|login-form/);
  const local = markup({ local: true, providers: [] });
  assert.match(local, /^<form id="login-form">/);
  assert.doesNotMatch(local, /Use local account|first password/);
  assert.doesNotMatch(local, /\/auth\/p\//);
});
test('the sign-in page says where the first password is only while it works, and how to reset a lost one', () => {
  const entra = { id: 'entra', type: 'oidc', name: 'Microsoft Entra' };
  for (const providers of [[], [entra]]) {
    const html = markup({ local: true, firstPasswordAvailable: true, providers });
    assert.match(
      html,
      /first password for <strong>admin<\/strong>[^.]*data\\private\\first-login\.txt/,
    );
    assert.ok(html.indexOf('first password') < html.indexOf('<form id="login-form">'));
    assert.doesNotMatch(
      markup({ local: true, firstPasswordAvailable: false, providers }),
      /The first password/,
    );
  }
  // A provider that no longer works is the other reason to need the recovery command.
  for (const options of [
    { local: true, providers: [] },
    { local: false, providers: [entra] },
  ]) {
    const html = markup(options);
    assert.match(html, /Forgot the administrator password\?/);
    assert.match(html, /PowerShell as administrator/);
    assert.match(html, /recover-auth\.mjs --confirm-local-recovery --reset-admin-password/);
  }
  // The documentation shows the same command.
  const docs = readFileSync(new URL('../docs/AUTHENTICATION.md', import.meta.url), 'utf8');
  assert.ok(
    docs.includes(vm.runInContext("authRecoveryCommand('--reset-admin-password')", context)),
  );
});
test('provider labels and identifiers are escaped in login markup', () => {
  const html = markup({
    local: false,
    providers: [{ id: 'a" onfocus="bad', type: 'oidc', name: '<img src=x onerror=bad>' }],
  });
  assert.doesNotMatch(html, /<img|id="a"|href="[^"]*" onfocus/);
  assert.match(html, /&lt;img/);
  assert.match(html, /a&quot; onfocus=&quot;bad/);
});
