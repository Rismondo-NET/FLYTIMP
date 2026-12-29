import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const source = readFileSync(new URL('../public/troubleshooting-ui.js', import.meta.url), 'utf8');
const context = () => {
  const c = {
    esc: (v) =>
      String(v ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('"', '&quot;'),
    date: (v) => String(v || 'Unavailable'),
    modalCheckpoint: () => () => true,
    currentUser: { role: 'operator' },
  };
  runInNewContext(source, c);
  return c;
};
const data = {
  name: '<img src=x onerror=bad()>',
  appId: 'app',
  deviceId: '<script>bad()</script>',
  generatedAt: 'now',
  findings: [
    {
      level: 'hypothesis',
      title: '<b>Cause?</b>',
      explanation: 'Unverified',
      nextStep: 'Collect',
      effect: 'Resolve',
      evidence: ['e1'],
    },
  ],
  evidence: [
    {
      id: 'e1',
      kind: 'device-report',
      recordId: '<record>',
      at: 'now',
      freshness: 'fresh',
      data: { state: '<script>bad()</script>' },
    },
  ],
  supportRequests: [{ id: 'request', status: 'awaiting-upload', expiresAt: 'later' }],
};
test('investigation markup escapes external fields and every finding references expandable evidence', () => {
  const c = context(),
    html = c.investigationMarkup(data);
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.match(html, /&lt;record>/);
  assert.match(html, /data-investigation-evidence="e1"/);
  assert.match(html, /id="investigation-e1"/);
  assert.match(html, /Hypotheses to investigate/);
  assert.match(html, /Expected effect/);
});
test('viewers can read conclusions but cannot collect configuration or support evidence', () => {
  const c = context();
  c.currentUser.role = 'viewer';
  const html = c.investigationMarkup(data);
  assert.match(html, /Unverified/);
  assert.doesNotMatch(
    html,
    /id="investigation-inspect"|id="investigation-support"|data-support-upload|data-support-remove/,
  );
});
test('late investigation response cannot open in another customer or directory', async () => {
  const c = context();
  c.tenantId = 'a';
  c.state = { tenant: { directoryId: 'one' } };
  let respond,
    opened = false;
  c.scoped = () => new Promise((r) => (respond = r));
  c.modal = () => (opened = true);
  const result = c.troubleshootingForm('app', 'device');
  c.tenantId = 'b';
  respond(data);
  await result;
  assert.equal(opened, false);
});
test('changed support input invalidates the reviewed bundle and disables final storage', () => {
  const c = context(),
    nodes = {},
    el = () => ({ disabled: false, value: '', textContent: '', innerHTML: '' }),
    form = {
      elements: { bundle: el(), confirm: { ...el(), checked: false } },
      querySelector: () => nodes.submit,
    };
  for (const id of [
    '#support-preview',
    '#support-back',
    '#support-preview-result',
    '#support-error',
  ])
    nodes[id] = el();
  nodes.submit = el();
  nodes['#support-upload-form'] = form;
  c.$ = (id) => nodes[id];
  c.modal = () => {};
  c.tenantId = 'a';
  c.state = { tenant: { directoryId: 'one' } };
  c.supportUploadForm({
    id: 'request',
    appId: 'app',
    deviceId: 'device',
    scope: 'manual',
    expiresAt: 'later',
  });
  form.elements.confirm.checked = true;
  form.elements.bundle.oninput();
  assert.equal(nodes.submit.disabled, true);
  assert.equal(form.elements.confirm.disabled, true);
  assert.equal(form.elements.confirm.checked, false);
  assert.match(nodes['#support-preview-result'].textContent, /Preview.*again/);
});
