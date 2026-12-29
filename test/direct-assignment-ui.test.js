import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const source = readFileSync(new URL('../public/deployment-ui.js', import.meta.url), 'utf8');
function fixture(handler = async () => ({})) {
  const node = () => ({
    isConnected: true,
    disabled: false,
    hidden: false,
    textContent: '',
    focus() {
      this.focused = true;
    },
  });
  const controls = {
    target: { ...node(), value: 'groups', querySelector: () => ({ toggleAttribute() {} }) },
    intent: { ...node(), value: 'required', querySelector: () => ({ toggleAttribute() {} }) },
    deadlineDays: { ...node(), value: '2' },
  };
  const included = { ...node(), checked: true, value: 'pilot' },
    excluded = { ...node(), checked: false, value: 'exclude' },
    submit = node(),
    buttons = [submit, node(), node()];
  const form = {
    ...node(),
    elements: controls,
    classList: { toggle() {} },
    setAttribute() {},
    addEventListener() {},
    closest: () => ({ querySelector: () => node() }),
    reportValidity() {
      this.reported = true;
    },
    querySelector(s) {
      if (s === '[type=submit]') return submit;
      if (s === ':invalid') return this.invalid || null;
    },
    querySelectorAll(s) {
      if (s === '[name=groupIds]') return [included];
      if (s === '[name=groupIds]:checked') return included.checked ? [included] : [];
      if (s === 'button,input,select')
        return [...buttons, ...Object.values(controls), included, excluded];
      return [];
    },
  };
  const nodes = Object.fromEntries(
    [
      '#direct-review',
      '#direct-choices',
      '#direct-back',
      '#direct-error',
      '#direct-effect',
      '#direct-exclusion-count',
      '#direct-included',
      '#direct-excluded',
      '#direct-timing',
      '#direct-deadline',
      '#direct-show-ids',
      '#direct-cancel',
      '#direct-refresh',
      '#direct-to-rings',
      '#direct-group-status',
    ].map((key) => [key, node()]),
  );
  nodes['#direct-form'] = form;
  nodes['#modal'] = { open: true };
  nodes['#direct-loading'] = { ...node(), querySelector: () => node() };
  const calls = [],
    messages = [],
    c = {
      tenantId: 'tenant',
      state: {
        tenant: { directoryId: 'directory', name: 'Lab' },
        publication: [{ id: 'pub', recipeId: 'recipe', version: '1' }],
        group: [],
      },
      $: (s) => nodes[s],
      esc: (v) => String(v ?? '').replaceAll('<', '&lt;'),
      recipeName: () => '<App>',
      modal: (s) => {
        c.markup = s;
      },
      closeModal: () => {
        nodes['#modal'].open = false;
      },
      loadAssignmentFilters: async () => {},
      assignmentControlFields: () => '',
      assignmentTimingFields: () => '',
      assignmentTimingSummary: () => '',
      readAssignmentControls: () => ({
        filter: { id: 'filter', mode: 'exclude' },
        notifications: 'hideAll',
        deliveryOptimizationPriority: 'foreground',
      }),
      groupStatusText: () => '',
      bindTargetingPreview: () => {},
      perform: (fn) => fn(),
      ringForm: () => {},
      refresh: async () => {},
      showJobDetails: (id) => {
        c.openedJob = id;
      },
      toast: (s) => messages.push(s),
      location: {},
      packageSection: 0,
      page: 'builds',
      api: async (...args) => {
        calls.push(args);
        if (args[0].endsWith('/groups')) return { groups: [], sync: {} };
        if (args[1] === 'GET') return { assignments: [] };
        return handler(...args);
      },
      FormData: class {
        get(key) {
          return controls[key]?.disabled ? null : controls[key]?.value;
        }
        getAll(key) {
          const item = key === 'groupIds' ? included : excluded;
          return item.checked && !item.disabled ? [item.value] : [];
        }
      },
    };
  runInNewContext(source, c);
  c.bindGroupPickers = () => {};
  c.groupPickerMarkup = () => '';
  return { c, controls, included, excluded, submit, form, nodes, calls, messages };
}
const event = { preventDefault() {} };

test('an empty directory points to Refresh groups beside the assignment pickers', async () => {
  const f = fixture();
  const hints = [];
  f.c.bindGroupPickers = (_form, hint) => hints.push(hint);
  await f.c.directAssignmentForm('pub');
  assert.match(hints[0], /Use Refresh groups/);
  assert.ok(f.c.markup.indexOf('id="direct-refresh"') < f.c.markup.indexOf('id="direct-included"'));
});

test('returning from a broad assignment review restores focus and keeps the chosen targets', async () => {
  const f = fixture();
  f.controls.target.value = 'allUsers';
  await f.c.directAssignmentForm('pub');
  await f.form.onsubmit(event);
  assert.equal(f.nodes['#direct-choices'].hidden, true);
  f.nodes['#direct-back'].onclick();
  assert.equal(f.nodes['#direct-choices'].hidden, false);
  assert.equal(f.nodes['#direct-review'].hidden, true);
  assert.equal(f.controls.target.value, 'allUsers');
  assert.equal(f.controls.target.focused, true);
  assert.equal(f.calls.filter((call) => call[1] === 'POST').length, 0);
});

test('uninstall and broad targets require review and queue only the reviewed snapshot', async () => {
  for (const [target, intent] of [
    ['groups', 'uninstall'],
    ['allUsers', 'required'],
    ['allDevices', 'required'],
  ]) {
    const f = fixture(async () => ({ id: 'job' }));
    for (const id of ['#direct-review', '#direct-choices', '#direct-back'])
      f.nodes[id] = { hidden: true, innerHTML: '', focus() {} };
    f.controls.target.value = target;
    f.controls.intent.value = intent;
    f.excluded.checked = true;
    await f.c.directAssignmentForm('pub');
    await f.form.onsubmit(event);
    assert.equal(f.calls.filter((x) => x[1] === 'POST').length, 0);
    assert.equal(f.nodes['#direct-review'].hidden, false);
    assert.match(f.nodes['#direct-review'].innerHTML, /exclude/);
    assert.match(f.submit.textContent, /^Queue/);
    f.controls.intent.value = 'available';
    await f.form.onsubmit(event);
    assert.equal(f.calls.filter((x) => x[1] === 'POST').length, 1);
    assert.equal(f.calls.at(-1)[2].intent, intent);
  }
});
test('restart settings that do not apply to an uninstall cannot keep the form from being sent', async () => {
  for (const [intent, disabled] of [
    ['uninstall', true],
    ['required', false],
  ]) {
    const f = fixture();
    for (const name of ['restart', 'grace', 'countdown', 'snooze'])
      f.controls[`control-${name}`] = { value: '0', disabled: !disabled };
    f.controls.intent.value = intent;
    await f.c.directAssignmentForm('pub');
    for (const name of ['restart', 'grace', 'countdown', 'snooze'])
      assert.equal(f.controls[`control-${name}`].disabled, disabled, `${intent}: ${name}`);
  }
});
test('an Available assignment can never silently become Required for All Devices', async () => {
  const f = fixture();
  f.controls.intent.value = 'available';
  const devices = {
    toggleAttribute(_name, disabled) {
      this.disabled = disabled;
    },
  };
  f.controls.target.querySelector = () => devices;
  await f.c.directAssignmentForm('pub');
  assert.equal(devices.disabled, true);
  f.controls.target.value = 'allDevices';
  await f.form.onsubmit(event);
  assert.equal(f.controls.intent.value, 'available');
  assert.match(f.nodes['#direct-error'].textContent, /user groups or All Users/);
  assert.equal(f.calls.filter((x) => x[1] === 'POST').length, 0);
});

test('a queued assignment still opens its job when the workspace refresh fails', async () => {
  const f = fixture(async () => ({ id: 'accepted-job' }));
  f.c.refresh = async () => {
    throw Error('Read failed');
  };
  await f.c.directAssignmentForm('pub');
  await f.form.onsubmit(event);
  await f.form.onsubmit(event);
  assert.equal(f.calls.filter((x) => x[1] === 'POST').length, 1);
  assert.equal(f.c.openedJob, 'accepted-job');
  assert.match(f.messages[0], /queued/i);
});

test('a late dependency read cannot reopen a closed dialog or replace another workspace', async () => {
  for (const change of ['close', 'workspace', 'dialog']) {
    const f = fixture();
    f.nodes['#dependency-loading'] = { isConnected: true };
    let resolve;
    const pending = new Promise((r) => {
      resolve = r;
    });
    f.c.scoped = async () => pending;
    const load = f.c.dependencyForm('pub');
    if (change === 'close') f.nodes['#modal'].open = false;
    if (change === 'workspace') f.c.state.tenant.directoryId = 'new-directory';
    if (change === 'dialog') f.nodes['#dependency-loading'].isConnected = false;
    resolve({ apps: [], dependencies: [] });
    await load;
    assert.doesNotMatch(f.c.markup, /id="dependency-form"/);
  }
});

test('the dependency form writes only to the workspace that supplied the review', async () => {
  const f = fixture();
  for (const id of [
    'dependency-loading',
    'dependency-search',
    'dependency-options',
    'dependency-count',
    'dependency-cancel',
    'dependency-reload',
  ])
    f.nodes['#' + id] = { isConnected: true, value: '' };
  const submit = { disabled: false };
  f.nodes['#dependency-form'] = { isConnected: true, querySelector: () => submit };
  f.c.dismissModal = f.c.closeModal;
  const writes = [];
  f.c.scoped = async (...args) => {
    if (args[1]) writes.push(args);
    return { apps: [], dependencies: [], revision: 'r' };
  };
  await f.c.dependencyForm('pub');
  f.c.state.tenant.directoryId = 'different';
  await f.nodes['#dependency-form'].onsubmit(event);
  assert.deepEqual(writes, []);
});

test('failed dependency reads show an inline error and a working retry', async () => {
  const f = fixture();
  f.nodes['#dependency-loading'] = { isConnected: true };
  f.nodes['#dependency-load-retry'] = {};
  let reads = 0;
  f.c.scoped = async () => {
    reads++;
    throw Error('Could not read dependencies');
  };
  await f.c.dependencyForm('pub');
  assert.match(
    f.nodes['#dependency-loading'].innerHTML,
    /role="alert".*Could not read dependencies/,
  );
  const initial = reads;
  await f.nodes['#dependency-load-retry'].onclick();
  assert.ok(reads > initial);
});

test('assignment effect distinguishes uninstall, available, update-only and no target', () => {
  const { c } = fixture(),
    base = { target: 'groups', groupIds: ['a'], excludeGroupIds: [], intent: 'required' };
  assert.match(c.directAssignmentEffect({ ...base, groupIds: [] }), /Choose the groups/);
  assert.match(
    c.directAssignmentEffect({ ...base, intent: 'uninstall', target: 'allDevices' }),
    /^Uninstall this app from all managed devices/,
  );
  assert.match(c.directAssignmentEffect({ ...base, intent: 'available' }), /Company Portal/);
  assert.match(
    c.directAssignmentEffect({ ...base, excludeGroupIds: ['b'] }, true),
    /older installed version.*across all assignments.*does not confirm completion/,
  );
});
test('request preserves delivery controls and uses no deadline for available or uninstall', () => {
  const f = fixture();
  let value = f.c.directAssignmentRequest(f.form);
  assert.equal(value.deadlineDays, 2);
  assert.equal(value.filter.id, 'filter');
  assert.equal(value.notifications, 'hideAll');
  assert.equal(value.deliveryOptimizationPriority, 'foreground');
  f.controls.intent.value = 'uninstall';
  assert.equal(f.c.directAssignmentRequest(f.form).deadlineDays, 0);
  f.controls.target.value = 'allDevices';
  assert.equal(f.c.directAssignmentRequest(f.form).groupIds.length, 0);
});
test('duplicate submission is suppressed and successful queue opens progress without changing pages', async () => {
  let resolve;
  const f = fixture(() => new Promise((r) => (resolve = r)));
  await f.c.directAssignmentForm('pub');
  const pending = f.form.onsubmit(event);
  await f.form.onsubmit(event);
  assert.equal(f.calls.filter((x) => x[1] === 'POST').length, 1);
  assert.equal(f.submit.disabled, true);
  assert.equal(f.controls.target.disabled, true);
  resolve({ id: 'queued-job' });
  await pending;
  assert.equal(f.c.packageSection, 0);
  assert.equal(f.c.location.hash, undefined);
  assert.equal(f.c.openedJob, 'queued-job');
  assert.equal(f.nodes['#modal'].open, true);
  assert.match(f.messages[0], /queued/);
});
test('server errors remain in the form with input preserved and retry enabled', async () => {
  const f = fixture(async () => {
    throw Error('Group is no longer available');
  });
  await f.c.directAssignmentForm('pub');
  await f.form.onsubmit(event);
  assert.equal(f.nodes['#direct-error'].textContent, 'Group is no longer available');
  assert.equal(f.nodes['#direct-error'].focused, true);
  assert.equal(f.nodes['#modal'].open, true);
  assert.equal(f.included.checked, true);
  assert.equal(f.controls.deadlineDays.value, '2');
  assert.equal(f.submit.disabled, false);
});
test('missing and conflicting targets are rejected before requesting an assignment', async () => {
  const f = fixture();
  await f.c.directAssignmentForm('pub');
  f.included.checked = false;
  await f.form.onsubmit(event);
  assert.match(f.nodes['#direct-error'].textContent, /at least one/);
  f.included.checked = true;
  f.excluded.checked = true;
  f.excluded.value = f.included.value;
  await f.form.onsubmit(event);
  assert.match(f.nodes['#direct-error'].textContent, /both included and excluded/);
  assert.equal(f.calls.filter((x) => x[1] === 'POST').length, 0);
});
test('invalid controls inside collapsed details become visible for native validation', async () => {
  const f = fixture();
  await f.c.directAssignmentForm('pub');
  const details = { tagName: 'DETAILS', open: false, parentElement: f.form };
  f.form.invalid = { parentElement: details };
  await f.form.onsubmit(event);
  assert.equal(details.open, true);
  assert.equal(f.form.reported, true);
  assert.equal(f.calls.filter((x) => x[1] === 'POST').length, 0);
});
test('closed dialogs and changed customer directories cannot navigate after a late response', async () => {
  for (const close of [
    (f) => (f.nodes['#modal'].open = false),
    (f) => (f.c.state.tenant.directoryId = 'different'),
  ]) {
    let resolve;
    const f = fixture(() => new Promise((r) => (resolve = r)));
    await f.c.directAssignmentForm('pub');
    const pending = f.form.onsubmit(event);
    close(f);
    resolve({});
    await pending;
    assert.equal(f.c.packageSection, 0);
    assert.equal(f.messages.length, 0);
    assert.equal(
      f.calls.find((x) => x[1] === 'POST')[0],
      '/tenants/tenant/publications/pub/assignments',
    );
  }
});
test('late group loading cannot reopen a closed dialog and metadata is escaped', async () => {
  const g = fixture();
  let finish;
  const loading = new Promise((r) => (finish = r));
  g.c.api = () => loading;
  const p = g.c.directAssignmentForm('pub');
  g.nodes['#modal'].open = false;
  finish({ assignments: [], groups: [] });
  await p;
  assert.ok(!g.c.markup.includes('id="direct-form"'));
  const normal = fixture();
  await normal.c.directAssignmentForm('pub');
  assert.match(normal.c.markup, /Assign &lt;App>/);
});

test('refreshing groups restores controls before recomputing the assignment effect', async () => {
  const f = fixture(async () => ({ groups: [], sync: {} }));
  await f.c.directAssignmentForm('pub');
  await f.nodes['#direct-refresh'].onclick();
  assert.equal(f.controls.target.disabled, false);
  assert.equal(f.included.checked, true);
  assert.match(f.nodes['#direct-effect'].textContent, /1 selected group/);
});
