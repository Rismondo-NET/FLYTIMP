import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import { consoleFormatSource } from './browser-source.js';
const read = (file) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
const esc = (value) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
function fixture(file) {
  const nodes = new Map(),
    calls = [],
    c = vm.createContext({
      esc,
      currentUser: { role: 'admin' },
      tenantId: 'a',
      state: { tenant: { directoryId: 'dir' }, rollout: [], publication: [], ringTemplate: [] },
      $: (s) => {
        if (!nodes.has(s)) nodes.set(s, { elements: {}, dataset: {} });
        return nodes.get(s);
      },
      modalCheckpoint: () => () => true,
      modal: (html, options) => {
        c.html = html;
        c.options = options;
      },
      closeModal() {},
      api: async (...args) => calls.push(args),
      refresh: async () => {},
      toast() {},
      page: '',
      reportRefusal: (_form, _field, message) => assert.fail(message),
      perform: (fn) => fn(),
      recipeName: () => 'App & <Name>',
      button: (label, action) => '<button data-action="' + action + '">' + esc(label) + '</button>',
      title: () => '',
      empty: () => '',
      badge: () => '',
      date: (v) => v,
    });
  vm.runInContext(consoleFormatSource + read(file), c);
  return { c, nodes, calls };
}
test('rollout cancellation names version and pending stages, waits for confirmation and hides viewer controls', async () => {
  const f = fixture('ring-ui.js'),
    r = {
      id: 'r',
      recipeId: 'recipe',
      version: '2.0',
      status: 'active',
      rings: [
        { name: 'Done', status: 'assigned' },
        { name: 'Broad & <All>', status: 'pending' },
      ],
    };
  f.c.state.rollout = [r];
  assert.equal(typeof f.c.cancelRolloutForm, 'function');
  f.c.cancelRolloutForm('r');
  assert.match(f.c.html, /App &amp; &lt;Name&gt;.*2\.0/s);
  assert.match(f.c.html, /Broad &amp; &lt;All&gt;/);
  assert.match(f.c.html, /cannot be undone/i);
  assert.match(f.c.html, /existing.*assignments.*(stay|remain)/i);
  assert.equal(f.calls.length, 0);
  await f.nodes.get('#rollout-cancel-confirm').onclick();
  assert.equal(f.calls[0][0], '/tenants/a/rollouts/r/cancel');
  f.c.currentUser.role = 'viewer';
  const html = f.c.ringPageMarkup();
  assert.doesNotMatch(html, /data-action="(?:pause|resume|cancel|approve)"/);
});
test('public scripts and HTML contain no inline style attributes under strict CSP', () => {
  for (const file of readdirSync(new URL('../public/', import.meta.url)).filter((f) =>
    /\.(js|html)$/.test(f),
  ))
    assert.doesNotMatch(read(file), /\bstyle\s*=\s*["']/i, file);
});
test('removing a disabled identity provider requires named confirmation of credentials and access-rule deletion', async () => {
  const f = fixture('auth-ui.js');
  vm.runInContext(
    "authSettings={policy:{},providers:[{id:'p',name:'Corporate & <SSO>',enabled:false}]};" +
      'changeAuthSettings=(change)=>change;',
    f.c,
  );
  f.c.confirmAction = async (options) => {
    assert.match(options.heading, /Corporate & <SSO>/);
    assert.match(options.description, /credentials.*access rules|access rules.*credentials/);
    return false;
  };
  await f.c.handleAuthentication('auth-remove', 'p');
  assert.equal(f.calls.length, 0);
  f.c.confirmAction = async () => true;
  await f.c.handleAuthentication('auth-remove', 'p');
  assert.equal(f.calls[0][1], 'DELETE');
});
test('custom assignment timing reports missing dates and reverse order without writing', async () => {
  let reported;
  const f = fixture('inventory-ui.js'),
    form = f.c.$('#assignment-edit');
  Object.assign(f.c, {
    loadAssignmentFilters: async () => {},
    assignmentControlFields: () => '',
    assignmentTarget: () => 'All Devices',
    readAssignmentControls: () => ({}),
    scoped: async (...args) => f.calls.push(args),
    deploymentForm: async () => {},
    reportFieldProblem: (...problem) => (reported = problem),
  });
  Object.assign(form, {
    isConnected: true,
    timing: { value: 'custom' },
    start: { value: '' },
    deadline: { value: '' },
    zone: { value: 'utc' },
    intent: { value: 'required' },
    notifications: { value: 'showAll' },
    querySelector: () => ({}),
  });
  await f.c.assignmentEditForm(
    'app',
    { app: { displayName: 'App' }, assignments: [{ id: 'a', settings: {} }] },
    'a',
  );
  for (const [timing, hidden] of [
    ['preserve', true],
    ['custom', false],
  ]) {
    form.timing.value = timing;
    form.timing.onchange();
    assert.equal(form.start.disabled, hidden);
    assert.equal(form.deadline.disabled, hidden);
  }
  f.c.$('#assignment-edit-error').textContent = 'Intune refused the earlier attempt.';
  for (const [start, deadline, field, message] of [
    ['', '', 'start', 'start'],
    ['2026-01-02T00:00', '', 'deadline', 'deadline'],
    ['2026-01-02T00:00', '2026-01-01T00:00', 'deadline', 'before'],
  ]) {
    form.start.value = start;
    form.deadline.value = deadline;
    await form.onsubmit({ preventDefault() {} });
    assert.equal(reported[0], form[field], 'the message belongs to the field');
    assert.match(reported[1], new RegExp(message, 'i'));
    assert.equal(f.c.$('#assignment-edit-error').textContent, '');
    assert.equal(f.calls.length, 0);
  }
});
test('Remove saved NVD key sends an explicit empty key instead of retaining it', async () => {
  const f = fixture('risk-ui.js');
  const form = f.c.$('#risk-form');
  Object.assign(form, {
    enabled: { checked: true },
    intervalHours: { value: '24' },
    nvdApiKey: { value: '' },
    elements: { removeNvdKey: { checked: true } },
  });
  f.c.api = async (path, method, body) => {
    if (method === 'PUT') {
      f.calls.push(body);
      return {};
    }
    return { enabled: true, intervalHours: 24, nvdApiKey: 'set', products: [], unmapped: 0 };
  };
  await f.c.riskSettingsForm();
  assert.match(f.c.html, /Remove saved key/);
  await form.onsubmit({ preventDefault() {}, target: form });
  assert.equal(f.calls[0].nvdApiKey, '');
});
test('GitHub disconnect asks before deleting the named repository connection', async () => {
  const f = fixture('github-releases-ui.js'),
    controls = {
      githubRepository: { value: 'owner/repository' },
      githubConnectionId: {
        value: 'c',
        selectedOptions: [{ textContent: 'owner/repository · saved token' }],
        replaceChildren() {},
        add() {},
      },
      githubAssetPattern: { value: '' },
      githubTagPattern: { value: '*' },
    },
    buttons = {};
  for (const key of [
    '[data-github-result]',
    '[data-github-connect]',
    '[data-github-disconnect]',
    '[data-github-preview]',
  ])
    buttons[key] = { classList: { add() {}, remove() {} } };
  const panel = {
      dataset: {},
      querySelector: (s) => buttons[s],
      querySelectorAll: () => [],
      addEventListener() {},
    },
    form = {
      isConnected: true,
      elements: controls,
      querySelector: () => panel,
      addEventListener() {},
    };
  f.c.Option = class {};
  f.c.api = async (...args) => {
    f.calls.push(args);
    return [];
  };
  let accepted = false;
  f.c.confirmAction = async (options) => {
    assert.match(options.heading, /owner\/repository/);
    assert.match(options.description, /token/);
    return accepted;
  };
  f.c.bindGithubRecipeFields(form);
  await new Promise((r) => setImmediate(r));
  await buttons['[data-github-disconnect]'].onclick({
    target: buttons['[data-github-disconnect]'],
  });
  assert.equal(f.calls.filter((c) => c[1] === 'DELETE').length, 0);
  accepted = true;
  await buttons['[data-github-disconnect]'].onclick({
    target: buttons['[data-github-disconnect]'],
  });
  assert.equal(f.calls.filter((c) => c[1] === 'DELETE').length, 1);
});
