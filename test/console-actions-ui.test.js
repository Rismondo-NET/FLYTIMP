import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { consoleFormatSource } from './browser-source.js';
import { readFileSync } from 'node:fs';
const read = (file) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8'),
  esc = (v) =>
    String(v ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
function fixture(file) {
  const nodes = new Map(),
    calls = [],
    c = vm.createContext({
      esc,
      currentUser: { role: 'admin' },
      $: (s) => {
        if (!nodes.has(s)) nodes.set(s, { elements: {} });
        return nodes.get(s);
      },
      modal: (html, options) => {
        c.html = html;
        c.options = options;
      },
      closeModal() {},
      render() {},
      toast() {},
      api: async (...args) => {
        calls.push(args);
        return { thumbprint: 'A'.repeat(40), notAfter: '2026-12-31T12:00:00.000Z' };
      },
      document: { querySelector: () => null },
      empty: (a, b) => a + b,
      title: () => '',
      adminChecked: () => '',
      button: (label) => label,
      date: () => '',
    });
  vm.runInContext(consoleFormatSource + read(file), c);
  return { c, nodes, calls };
}
test('release token dialog is write-only, clears input on save and is admin-only', async () => {
  const f = fixture('platform-updates-ui.js');
  f.c.modalCheckpoint = () => () => true;
  f.c.platformCredentialForm();
  assert.match(f.c.html, /name="token" type="password"/);
  assert.doesNotMatch(f.c.html, /value=/);
  assert.equal(f.c.options.wide, true);
  const form = f.nodes.get('#platform-credential-form');
  form.elements.token = { value: 'github_pat_private' };
  await form.onsubmit({ preventDefault() {} });
  assert.equal(f.calls[0][0], '/platform-updates/credential');
  assert.equal(form.elements.token.value, '');
  f.c.currentUser.role = 'viewer';
  f.c.html = '';
  f.c.platformCredentialForm();
  assert.equal(f.c.html, '');
});
test('failure UI renders escaped phase, message, rollback and log with console recovery', () => {
  const f = fixture('platform-updates-ui.js');
  vm.runInContext(
    "platformUpdateData={version:'1.0.0',credentialSource:'console',supported:true,blockers:[],operation:{version:'2.0.0',phase:'failed',message:'Failed',recoveryAvailable:true,failure:{phase:'installing',message:'<failure>',rollback:'Restored 1.0.0',logExcerpt:'<script>bad</script>'}}}",
    f.c,
  );
  const html = f.c.platformUpdatesView();
  assert.match(html, /Rollback outcome.*Restored 1\.0\.0/s);
  assert.match(html, /Sanitized log excerpt/);
  assert.match(html, /platform-update-recover/);
  assert.doesNotMatch(
    html,
    /<script>|Inspect data\/private|elevated PowerShell|Restart the server/,
  );
});
test('customer PFX import confirms the named customer, fills its thumbprint and clears the password', async () => {
  const f = fixture('customer-ui.js'),
    form = {
      isConnected: true,
      elements: {
        customerPfx: { files: [{ name: 'customer.pfx' }] },
        customerPfxPassword: { value: 'only-in-memory' },
        certificateThumbprint: { value: '' },
        name: { value: 'Contoso' },
      },
    };
  f.c.certificateFilePayload = async () => ({ fileName: 'customer.pfx', pfx: 'YQ==' });
  f.c.confirmAction = async (options) => {
    assert.match(options.heading, /customer.pfx.*Contoso/);
    return true;
  };
  f.c.bindCustomerCertificateUpload(form, { id: 'customer', directoryId: 'dir' });
  await f.nodes.get('#customer-cert-import').onclick();
  assert.equal(f.calls[0][0], '/customer-certificates');
  assert.equal(f.calls[0][2].expectedDirectoryId, 'dir');
  assert.equal(form.elements.certificateThumbprint.value, 'A'.repeat(40));
  assert.match(f.nodes.get('#customer-certificate-expiry').textContent, /2026-12-31T12:00:00.000Z/);
  assert.equal(form.elements.customerPfxPassword.value, '');
  f.c.currentUser.role = 'viewer';
  assert.equal(f.c.customerCertificateUploadMarkup(), '');
});
