import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = (file) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
const source = read('console-format.js') + '\n' + read('lifecycle-ui.js');
const preview = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'draw.io 31.5.3 [x64] (Update)',
  version: '31.5.3',
  revision: 'reviewed-state',
  assignments: [{ id: 'assignment', intent: 'required' }],
  relationships: [],
  reasons: [],
  automaticPublishing: true,
  assignmentInheritance: true,
};
function fixture(handler = async (_path, method) => (method === 'DELETE' ? {} : preview)) {
  const nodes = new Map([['#modal', { open: false }]]),
    calls = [],
    messages = [],
    c = {
      tenantId: 'tenant',
      state: { tenant: { name: 'Customer', directoryId: 'directory' } },
      deploymentInventory: {},
      $: (selector) => nodes.get(selector),
      esc: (value) =>
        String(value ?? '')
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;'),
      modal(html) {
        for (const [selector, node] of nodes) if (selector !== '#modal') node.isConnected = false;
        nodes.get('#modal').open = true;
        c.html = html;
        nodes.set('#modal-body h2', { isConnected: true });
        for (const match of html.matchAll(/id="([^"]+)"/g)) {
          const node = { isConnected: true, disabled: false, hidden: false, textContent: '' };
          nodes.set('#' + match[1], node);
        }
        const form = nodes.get('#intune-delete-form');
        if (form) {
          const submit = {
            disabled: /class="danger" disabled/.test(html),
            textContent: 'Delete from Intune',
          };
          form.querySelector = () => submit;
          c.submit = submit;
        }
      },
      closeModal() {
        nodes.get('#modal').open = false;
        c.closed = (c.closed || 0) + 1;
      },
      api: async (...args) => {
        calls.push(args);
        return handler(...args);
      },
      perform: (fn) => fn(),
      refresh: async () => {
        c.refreshed = (c.refreshed || 0) + 1;
      },
      toast: (message) => messages.push(message),
    };
  runInNewContext(source, c);
  const submit = () =>
    nodes
      .get('#intune-delete-form')
      .onsubmit({ preventDefault() {}, target: nodes.get('#intune-delete-form') });
  return { c, nodes, calls, messages, submit };
}

test('Intune deletion confirms the reviewed app with one button and no typed ID or checkboxes', async () => {
  const f = fixture();
  await f.c.deleteIntuneForm('/deployments/' + preview.id);
  assert.doesNotMatch(f.c.html, /<input|Type the Intune app ID/);
  assert.match(f.c.html, /1 assignment will be removed/);
  assert.match(f.c.html, /Automatic publishing.*turned off/);
  assert.match(f.c.html, /cleared as an automatic assignment source/);
  assert.match(f.c.html, /Update\)\?/);
  assert.equal(f.calls.filter((call) => call[1] === 'DELETE').length, 0);
  await f.submit();
  const [path, method, body] = f.calls.at(-1);
  assert.equal(path, '/tenants/tenant/deployments/' + preview.id);
  assert.equal(method, 'DELETE');
  assert.equal(body.confirmAppId, preview.id);
  assert.equal(body.revision, preview.revision);
  assert.equal(body.removeAssignments, true);
  assert.equal(body.disableAutoPublish, true);
  assert.equal(f.c.closed, 1);
  assert.equal(f.c.refreshed, 1);
});

test('closing a loading dialog or changing customer directory never opens a stale confirmation', async () => {
  for (const change of [
    (f) => f.c.closeModal(),
    (f) => {
      f.c.state.tenant.directoryId = 'changed';
    },
  ]) {
    let resolve;
    const f = fixture(
        () =>
          new Promise((r) => {
            resolve = r;
          }),
      ),
      pending = f.c.deleteIntuneForm('/publications/source');
    assert.match(f.c.html, /Loading app details/);
    change(f);
    resolve(preview);
    await pending;
    assert.doesNotMatch(f.c.html, /id="intune-delete-form"/);
  }
});

test('duplicate deletion submissions are suppressed and failures expose refresh without losing the dialog', async () => {
  let reject;
  const f = fixture(async (_path, method) =>
    method === 'DELETE'
      ? new Promise((_resolve, r) => {
          reject = r;
        })
      : preview,
  );
  await f.c.deleteIntuneForm('/publications/source');
  const pending = f.submit();
  await f.submit();
  assert.equal(f.calls.filter((call) => call[1] === 'DELETE').length, 1);
  reject(Object.assign(Error('Intune app state changed'), { status: 409 }));
  await pending;
  assert.equal(f.c.submit.disabled, true);
  assert.equal(f.nodes.get('#intune-delete-reload').disabled, false);
  assert.equal(f.nodes.get('#intune-delete-reload').hidden, false);
  assert.match(f.nodes.get('#intune-delete-error').textContent, /state changed/);
  assert.equal(f.c.closed, undefined);
  await f.nodes.get('#intune-delete-reload').onclick();
  assert.equal(f.c.submit.disabled, false);
});

test('blocked previews and a customer switch cannot issue deletion requests', async () => {
  const f = fixture(async () => ({ ...preview, reasons: ['Active rollout'] }));
  await f.c.deleteIntuneForm('/publications/source');
  await f.submit();
  assert.equal(f.calls.length, 1);
  const ready = fixture();
  await ready.c.deleteIntuneForm('/publications/source');
  ready.c.tenantId = 'another';
  await ready.submit();
  assert.equal(ready.calls.length, 1);
});

test('completion after the dialog is replaced leaves the new dialog open', async () => {
  let resolve;
  const f = fixture(async (_path, method) =>
    method === 'DELETE'
      ? new Promise((r) => {
          resolve = r;
        })
      : preview,
  );
  await f.c.deleteIntuneForm('/publications/source');
  const pending = f.submit();
  f.c.modal('<h2>Another dialog</h2>');
  resolve({ deleted: true });
  await pending;
  assert.equal(f.nodes.get('#modal').open, true);
  assert.equal(f.c.closed, undefined);
});
