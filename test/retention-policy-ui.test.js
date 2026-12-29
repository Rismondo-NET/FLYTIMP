import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source =
  consoleFormatSource +
  readFileSync(new URL('../public/lifecycle-ui.js', import.meta.url), 'utf8') +
  readFileSync(new URL('../public/retention-recovery-ui.js', import.meta.url), 'utf8');
const gate = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
const flush = () => new Promise((r) => setImmediate(r));
const policy = {
  recipeId: 'app',
  name: 'Brave',
  profileName: 'Default',
  source: 'application',
  revision: 2,
  enabled: false,
  keepVersions: 2,
  minAgeDays: 7,
  localArtifacts: true,
  intuneApps: true,
  protectedVersions: [],
};
const scope = { tenantId: 'a', directoryId: 'dir' };
function fixture() {
  const nodes = new Map(),
    requests = [],
    messages = [],
    dialog = { open: false };
  let html = '';
  const node = (id) => nodes.get(id);
  const c = {
    tenantId: 'a',
    state: { tenant: { directoryId: 'dir' } },
    esc: (v) => String(v ?? ''),
    $: (id) => (id === '#modal' ? dialog : node(id)),
    modalCheckpoint: () => () => true,
    modal(value) {
      for (const n of nodes.values()) n.isConnected = false;
      nodes.clear();
      dialog.open = true;
      html = value;
      for (const [, id] of value.matchAll(/id="([^"]+)"/g))
        nodes.set('#' + id, {
          isConnected: true,
          disabled: false,
          textContent: '',
          hidden: value.includes(`id="${id}" hidden`),
          addEventListener() {},
        });
      const form = node('#profile-retention-form');
      if (form) {
        form.elements = {
          enabled: { checked: false },
          keepVersions: { value: '2' },
          minAgeDays: { value: '7' },
          localArtifacts: { checked: true },
          intuneApps: { checked: true },
        };
        form.querySelectorAll = () => [{ value: '1.0' }, { value: '2.0' }];
      }
      const automation = node('#automatic-retention-form');
      if (automation) {
        automation.confirm = { checked: false };
        automation.querySelector = () => ({ disabled: true });
      }
    },
    closeModal() {
      dialog.open = false;
    },
    dismissModal() {
      dialog.open = false;
    },
    toast: (...args) => messages.push(args),
    perform: async (fn) => fn(),
    api: async (path, method, body) => {
      requests.push({ path, method, body });
      return c.response(path, method, body);
    },
    response: async () => ({ ...policy, revision: 3 }),
  };
  vm.createContext(c);
  vm.runInContext(source, c);
  return {
    c,
    node,
    requests,
    messages,
    dialog,
    get html() {
      return html;
    },
  };
}
const submit = (form) => form.onsubmit({ target: form, currentTarget: form, preventDefault() {} });

test('retention save gives immediate progress, sends form values once and confirms disabled policy', async () => {
  const f = fixture(),
    pending = gate();
  f.c.response = () => pending.promise;
  await f.c.retentionPolicyForm(policy, scope);
  const form = f.node('#profile-retention-form');
  const saving = submit(form);
  await submit(form);
  assert.equal(f.requests.length, 1);
  assert.equal(form.inert, true);
  assert.equal(f.node('#retention-preview').disabled, true);
  assert.match(f.node('#retention-status').textContent, /Saving/);
  assert.deepEqual(JSON.parse(JSON.stringify(f.requests[0].body)), {
    revision: 2,
    enabled: false,
    keepVersions: 2,
    minAgeDays: 7,
    localArtifacts: true,
    intuneApps: true,
    protectedVersions: ['1.0', '2.0'],
    expectedDirectoryId: 'dir',
  });
  pending.resolve({ ...policy, revision: 3 });
  await saving;
  assert.equal(f.dialog.open, false);
  assert.match(f.messages[0][0], /rule saved.*cleanup is off/);
});

test('save rejection remains visible inside the dialog and permits correction', async () => {
  const f = fixture();
  f.c.response = async () => {
    throw Error('Retention policy changed. Reload it.');
  };
  await f.c.retentionPolicyForm(policy, scope);
  const form = f.node('#profile-retention-form');
  await submit(form);
  assert.match(f.node('#retention-error').textContent, /policy changed/);
  assert.equal(form.inert, false);
  assert.equal(f.node('#retention-save').disabled, false);
  assert.equal(f.dialog.open, true);
  assert.equal(f.messages.length, 0);
});

test('saved policy is confirmed before live preview, and preview retry never saves twice or enables cleanup', async () => {
  const f = fixture(),
    pending = gate();
  f.c.response = async (_path, method) =>
    method === 'PUT' ? { ...policy, enabled: true, revision: 3 } : pending.promise;
  await f.c.retentionPolicyForm(policy, scope);
  const form = f.node('#profile-retention-form');
  form.elements.enabled.checked = true;
  const saving = submit(form);
  await flush();
  assert.match(f.messages[0][0], /rule saved/);
  assert.match(f.html, /Your policy is saved.*cleanup remains off/);
  pending.reject(Error('Graph unavailable'));
  await saving;
  assert.match(f.node('#retention-preview-status').textContent, /policy was saved/);
  assert.match(f.node('#retention-preview-error').textContent, /Graph unavailable/);
  assert.equal(f.node('#retention-preview-retry').hidden, false);
  f.c.response = async () => ({
    entries: [],
    policy: { ...policy, enabled: true },
    revision: 'review',
  });
  await f.node('#retention-preview-retry').onclick();
  assert.equal(f.requests.filter((r) => r.method === 'PUT').length, 1);
  assert.ok(
    f.requests.filter((r) => r.method === 'POST').every((r) => r.path.endsWith('/preview')),
  );
  assert.match(f.html, /Enable automatic cleanup/);
  assert.match(f.html, /Automatic cleanup · Brave<\/h2>/);
  assert.doesNotMatch(f.html, /Graph unavailable/);
});

test('preview button shows its waiting state immediately and reports empty results without approving cleanup', async () => {
  const f = fixture(),
    pending = gate();
  f.c.response = () => pending.promise;
  await f.c.retentionPolicyForm(policy, scope);
  const preview = f.node('#retention-preview').onclick();
  assert.match(f.html, /Checking saved policy/);
  assert.equal(f.requests[0].method, 'POST');
  assert.ok(f.requests[0].path.endsWith('/preview'));
  pending.resolve({ entries: [], revision: 'review' });
  await preview;
  assert.match(f.html, /0 eligible items/);
  assert.match(f.html, /id="cleanup-approve"[^>]*disabled/);
  assert.equal(f.requests.length, 1);
});

test('late preview responses cannot replace a closed dialog or a newer dialog', async () => {
  for (const mode of ['closed', 'replaced']) {
    const f = fixture(),
      pending = gate();
    f.c.response = () => pending.promise;
    const loading = f.c.retentionPreviewForm('app', scope);
    await flush();
    if (mode === 'closed') f.c.closeModal();
    else f.c.modal('<h2>Another dialog</h2>');
    const before = f.html;
    pending.resolve({ entries: [], revision: 'review' });
    await loading;
    assert.equal(f.html, before);
  }
});

test('late save does not close another dialog and directory change blocks preview results', async () => {
  const f = fixture(),
    pending = gate();
  f.c.response = () => pending.promise;
  await f.c.retentionPolicyForm(policy, scope);
  const saving = submit(f.node('#profile-retention-form'));
  f.c.modal('<h2>Another dialog</h2>');
  pending.resolve({ ...policy, revision: 3 });
  await saving;
  assert.equal(f.dialog.open, true);
  assert.match(f.html, /Another dialog/);
  assert.equal(f.messages.length, 0);
  const g = fixture(),
    preview = gate();
  g.c.response = () => preview.promise;
  const loading = g.c.retentionPreviewForm('app', scope);
  g.c.state.tenant.directoryId = 'other';
  preview.resolve({ entries: [] });
  await loading;
  assert.match(g.node('#retention-preview-error').textContent, /Customer connection changed/);
  assert.doesNotMatch(g.html, /Approve .*deletions/);
});

test('saving a recovery capability only reloads the recovery page when it is mounted', async () => {
  const f = fixture();
  let refreshes = 0;
  f.c.loadRetentionRecovery = async () => {
    refreshes++;
  };
  for (const mounted of [false, true]) {
    f.c.recoveryCapabilityForm('app', { capabilities: [] }, scope);
    const form = f.node('#capability-form');
    const original = f.c.$;
    f.c.$ = (id) => (id === '#recovery-content' ? mounted && {} : original(id));
    await form.onsubmit({
      preventDefault() {},
      target: {
        enabled: { checked: true },
        buildId: { value: ' b ' },
        evidenceId: { value: ' e ' },
        expectedVersion: { value: ' 1.0 ' },
        procedure: { value: 'Reviewed repair procedure' },
        dataEffects: { value: 'No data affected' },
        uninstallReinstall: { checked: false },
        exactVersionVerification: { checked: true },
      },
    });
    f.c.$ = original;
    assert.equal(refreshes, Number(mounted));
  }
});
