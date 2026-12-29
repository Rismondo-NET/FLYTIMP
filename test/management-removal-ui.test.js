import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { consoleBadgeSource } from './browser-source.js';

const source =
  consoleBadgeSource +
  '\n' +
  ['removal-confirmation.js', 'management-ui.js']
    .map((file) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8'))
    .join('\n');
const esc = (v) =>
  String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const event = () => ({ preventDefault() {} });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
function fixture(extra = {}) {
  const nodes = new Map(),
    requests = [],
    messages = [],
    opened = [],
    preview = {
      name: 'draw.io',
      reasons: [],
      blockers: [],
      builds: 1,
      publications: 1,
      revision: 'reviewed-revision',
      ...extra,
    },
    dialog = { open: false },
    node = (id) => {
      if (id === '#modal') return dialog;
      if (!nodes.has(id))
        nodes.set(id, {
          isConnected: true,
          disabled: false,
          focus() {
            this.focused = true;
          },
          addEventListener(name, handler) {
            this['on' + name] = handler;
          },
        });
      return nodes.get(id);
    },
    c = vm.createContext({
      tenantId: 'customer',
      state: { tenant: { directoryId: 'directory' } },
      operators: [{ id: 'technician', name: 'Technician', updatedAt: 'operator-revision' }],
      setInterval() {},
      window: { addEventListener() {} },
      esc,
      localStorage: { removeItem: (key) => opened.push(key) },
      location: { hash: '' },
      profileSelection: () => 'draw.io',
      toast: (...args) => messages.push(args),
      refresh: async () => {},
      $: (id) =>
        id === '#management-removal-resolve' && !c.html.includes('id="management-removal-resolve"')
          ? null
          : node(id),
      modal(html) {
        for (const n of nodes.values()) n.isConnected = false;
        nodes.clear();
        dialog.open = true;
        c.html = html;
        if (html.includes('id="management-removal"')) {
          const form = node('#management-removal');
          form.elements = html.includes('name="confirmation"')
            ? { confirmation: { value: '' } }
            : {};
          node('#submit').disabled = /<button type="submit" class="danger" disabled/.test(html);
          form.querySelector = () => node('#submit');
          if (html.includes('id="management-removal-resolve"'))
            node('#management-removal-resolve').disabled =
              /id="management-removal-resolve" class="danger" disabled/.test(html);
        }
      },
      closeModal() {
        dialog.open = false;
      },
      get: async () => preview,
      save: async () => ({ removed: true }),
      api: async (path, method = 'GET', body) => {
        requests.push({ path, method, body });
        return method === 'GET' ? c.get() : c.save();
      },
      perform: (work) => work(),
      deploymentForm: (id) => opened.push('publication:' + id),
      showDeploymentProgress: (id) => opened.push('flow:' + id),
      showJobDetails: (id) => opened.push('job:' + id),
      document: {
        querySelectorAll(selector) {
          const attribute = selector.slice(1, -1),
            key = attribute.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
          return [
            ...c.html.matchAll(
              new RegExp('<(?:a|button)[^>]*' + attribute + '(?:="([^"]*)")?[^>]*>', 'g'),
            ),
          ].map((match, i) => {
            const n = node(selector + i);
            n.dataset = { [key]: match[1] };
            return n;
          });
        },
      },
    });
  vm.runInContext(source, c);
  return {
    c,
    node,
    requests,
    messages,
    opened,
    preview,
    submit: () => node('#management-removal').onsubmit(event()),
    open: (kind = 'application', id = 'draw.io') => c.managementRemovalForm(kind, id),
  };
}

test('removal identifies destructive confirmation and initially focuses Cancel', async () => {
  const f = fixture();
  await f.open('operator', 'technician');
  assert.match(f.c.html, /id="management-removal-cancel" autofocus/);
  assert.match(f.c.html, /<button type="submit" class="danger"[^>]*>Delete operator/);
  assert.equal(f.node('#management-removal-cancel').focused, true);
});
const dependencies = () => [
  {
    subscriptionId: 'customer:dependent',
    recipeId: 'dependent / profile',
    name: 'Dependent <profile>',
    sources: [
      { id: 'source', recipeId: 'draw.io', appId: 'source-app', name: 'draw.io Install 1' },
    ],
    publications: [
      {
        id: 'dependent-publication',
        recipeId: 'dependent / profile',
        appId: 'dependent-app',
        name: 'Dependent Update 2',
      },
    ],
  },
];

test('platform removal uses a normal confirmation with a revision and no typed-name payload', async () => {
  const f = fixture();
  await f.open();
  assert.doesNotMatch(f.c.html, /name="confirmation"|Type the profile name/);
  assert.match(f.c.html, /Existing Intune apps and installed software are unaffected/);
  assert.equal(f.node('#submit').disabled, false);
  await f.submit();
  const request = f.requests.find((r) => r.method === 'DELETE');
  assert.equal(request.path, '/tenants/customer/recipes/draw.io');
  assert.deepEqual(JSON.parse(JSON.stringify(request.body)), { revision: f.preview.revision });
  assert.equal(f.node('#modal').open, false);
  assert.match(f.messages[0][0], /Application removed/);
});

test('dependent profiles and publications have escaped names and usable links; only the explicit action resolves them', async () => {
  const f = fixture({ inheritanceDependents: dependencies() });
  await f.open();
  assert.match(f.c.html, /href="#application\/dependent%20%2F%20profile"/);
  assert.match(f.c.html, /Dependent &lt;profile&gt;/);
  assert.doesNotMatch(f.c.html, /Dependent <profile>/);
  assert.match(f.c.html, /data-removal-publication="dependent-app">Dependent Update 2/);
  assert.match(f.c.html, /data-removal-publication="source-app">draw.io Install 1/);
  assert.match(f.c.html, /current Intune assignments stay exactly as they are/);
  assert.match(f.c.html, /Future automatic uploads will be unassigned/);
  assert.match(f.c.html, /including sources belonging to other applications/);
  assert.doesNotMatch(f.c.html, /name="confirmation"/);
  assert.equal(f.node('#submit').disabled, true);
  await f.submit();
  assert.equal(f.requests.filter((r) => r.method === 'DELETE').length, 0);
  await f.node('#management-removal-resolve').onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(f.requests.at(-1).body)), {
    revision: f.preview.revision,
    stopAutomaticInheritance: true,
  });
});

test('the dependency publication link opens that Intune application', async () => {
  const f = fixture({ inheritanceDependents: dependencies() });
  await f.open();
  f.node('[data-removal-publication]1').onclick(event());
  assert.deepEqual(f.opened, ['publication:dependent-app']);
  assert.equal(f.node('#modal').open, false);
});

test('hard blockers keep both removal actions disabled and retain Open actions', async () => {
  const f = fixture({
    inheritanceDependents: dependencies(),
    reasons: ['Unfinished work'],
    blockers: [
      { kind: 'job', id: 'busy' },
      { kind: 'rollout', id: 'r' },
      { kind: 'deploymentFlow', id: 'flow' },
      { kind: 'versionTransition', id: 'transition' },
      { kind: 'campaignTarget', id: 'campaign' },
      { kind: 'intuneConfigurationOperation', id: 'operation' },
    ],
  });
  await f.open();
  assert.equal(f.node('#submit').disabled, true);
  assert.equal(f.node('#management-removal-resolve').disabled, true);
  await f.submit();
  await f.node('#management-removal-resolve').onclick();
  assert.equal(f.requests.filter((r) => r.method === 'DELETE').length, 0);
  assert.match(
    f.c.html,
    /Open update rings.*Open guided deployment.*Open version transitions.*Open app sets.*Open Intune configuration/,
  );
  await f.node('[data-removal-job]0').onclick();
  assert.deepEqual(f.opened, ['job:busy']);
});

test('submission is single-flight; a server rejection stays visible and retry keeps the consent flag', async () => {
  const f = fixture({ inheritanceDependents: dependencies() }),
    pending = deferred();
  await f.open();
  f.c.save = async () => {
    await pending.promise;
    throw Error('Application changed. Reload the removal preview.');
  };
  const first = f.node('#management-removal-resolve').onclick();
  await f.node('#management-removal-resolve').onclick();
  await f.submit();
  assert.equal(f.requests.filter((r) => r.method === 'DELETE').length, 1);
  assert.equal(f.node('#management-removal-resolve').disabled, true);
  pending.resolve();
  await first;
  assert.match(f.node('#management-removal-error').textContent, /changed/);
  assert.equal(f.node('#submit').disabled, true);
  assert.equal(f.node('#management-removal-resolve').disabled, false);
  f.c.save = async () => ({});
  await f.node('#management-removal-resolve').onclick();
  assert.equal(f.requests.filter((r) => r.method === 'DELETE').length, 2);
  assert.equal(f.requests.at(-1).body.stopAutomaticInheritance, true);
});

test('accounts and saved historical observations retain typed confirmation', async () => {
  const f = fixture();
  await f.open('operator', 'technician');
  assert.match(f.c.html, /<span>Type <strong class="mono">technician<\/strong> to confirm<\/span>/);
  await f.submit();
  assert.equal(f.requests.filter((r) => r.method === 'DELETE').length, 0);
  f.node('#management-removal').elements.confirmation.value = 'technician';
  await f.submit();
  assert.equal(f.requests.at(-1).body.confirmUsername, 'technician');
  await f.open('report', 'app-id');
  assert.match(f.c.html, /<span>Type <strong class="mono">app-id<\/strong> to confirm<\/span>/);
  await f.submit();
  assert.equal(f.requests.filter((r) => r.method === 'DELETE').length, 1);
});

test('the typed-confirmation prompt escapes the value it quotes and still compares the raw value', async () => {
  const f = fixture(),
    hostile = '<img src=x onerror="alert(1)">';
  await f.open('operator', hostile);
  assert.match(
    f.c.html,
    /<span>Type <strong class="mono">&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;<\/strong> to confirm<\/span>/,
  );
  assert.doesNotMatch(f.c.html, /<img/);
  f.node('#management-removal').elements.confirmation.value = hostile;
  await f.submit();
  assert.equal(f.requests.at(-1).body.confirmUsername, hostile);
});

test('confirmation policy retains Intune and irrecoverable protections and defaults conservatively', () => {
  const f = fixture();
  for (const impact of ['intune', 'account', 'irrecoverable', 'unknown'])
    assert.equal(f.c.removalConfirmationValue(impact, 'name'), 'name');
  assert.equal(f.c.removalConfirmationValue('platform', 'name'), undefined);
});
test('reload obtains a fresh revision and updated dependencies before explicit resolution', async () => {
  const f = fixture({ inheritanceDependents: dependencies() });
  await f.open();
  f.preview.revision = 'fresh-revision';
  await f.node('#management-removal-reload').onclick();
  assert.equal(f.requests.filter((r) => r.method === 'GET').length, 2);
  await f.node('#management-removal-resolve').onclick();
  assert.equal(f.requests.at(-1).body.revision, 'fresh-revision');
  assert.equal(f.requests.at(-1).body.stopAutomaticInheritance, true);
});

test('Intune deletion confirms the exact reviewed app and revision with one explicit submission', async () => {
  const f = fixture({ id: 'intune-app', assignments: [], relationships: [] });
  vm.runInContext(readFileSync(new URL('../public/lifecycle-ui.js', import.meta.url), 'utf8'), f.c);
  await f.c.deleteIntuneForm('/deployments/intune-app');
  assert.doesNotMatch(f.c.html, /Type the Intune app ID to confirm|name="appId"/);
  assert.match(f.c.html, /Delete draw.io\?/);
  const form = f.node('#intune-delete-form');
  form.querySelector = () => f.node('#intune-submit');
  const submit = () => form.onsubmit({ preventDefault() {}, target: form });
  assert.equal(f.requests.filter((r) => r.method === 'DELETE').length, 0);
  await submit();
  assert.equal(f.requests.at(-1).path, '/tenants/customer/deployments/intune-app');
  assert.equal(f.requests.at(-1).method, 'DELETE');
  assert.equal(f.requests.at(-1).body.confirmAppId, 'intune-app');
  assert.equal(f.requests.at(-1).body.revision, 'reviewed-revision');
  assert.equal(f.requests.at(-1).body.removeAssignments, true);
});

test('closing or changing customer during preview cannot open a delayed removal dialog', async () => {
  for (const change of ['close', 'scope', 'directory', 'dialog']) {
    const f = fixture(),
      pending = deferred();
    f.c.get = () => pending.promise;
    const opening = f.open();
    if (change === 'close') f.c.closeModal();
    if (change === 'scope') f.c.tenantId = 'other';
    if (change === 'directory') f.c.state.tenant.directoryId = 'other';
    if (change === 'dialog') f.c.modal('<h2>Another action</h2>');
    pending.resolve(f.preview);
    await opening;
    assert.doesNotMatch(f.c.html, /id="management-removal"/);
  }
});

test('closed dialogs and changed customers ignore late writes and send no new mutations', async () => {
  const f = fixture(),
    pending = deferred();
  await f.open();
  f.c.save = () => pending.promise;
  const writing = f.submit();
  f.c.modal('<h2>Another action</h2>');
  f.c.tenantId = 'other';
  pending.resolve();
  await writing;
  assert.equal(f.c.html, '<h2>Another action</h2>');
  assert.equal(f.node('#modal').open, true);
  assert.deepEqual(f.messages, []);
  const fresh = fixture({ inheritanceDependents: dependencies() });
  await fresh.open();
  fresh.c.state.tenant.directoryId = 'other';
  await fresh.node('#management-removal-resolve').onclick();
  assert.equal(fresh.requests.filter((r) => r.method === 'DELETE').length, 0);
});

test('a refresh failure after successful removal reports success without enabling another delete', async () => {
  const f = fixture();
  await f.open();
  f.c.refresh = async () => {
    throw Error('Workspace unavailable');
  };
  await f.submit();
  assert.match(f.messages[0][0], /Application removed/);
  assert.match(f.messages[1][0], /Removal saved.*could not refresh/);
  assert.equal(f.requests.filter((r) => r.method === 'DELETE').length, 1);
});
