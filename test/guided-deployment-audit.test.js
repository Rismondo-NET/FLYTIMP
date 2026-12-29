import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext, constants } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { browserStatement } from './browser-source.js';

const read = (file) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
const guided = read('job-ui.js') + '\n' + read('guided-deployment-ui.js');
const app = read('app.js');
const cancel = browserStatement(app, /^\$\('#modal'\)\.addEventListener\('cancel'/m);
const modalSource = app.slice(
  app.indexOf('let modalDismissHandler'),
  app.indexOf(cancel) + cancel.length,
);
const controls = read('assignment-controls-ui.js');
const direct = read('deployment-ui.js').split('function directAssignmentRequest')[0];
const automation = read('app-library-ui.js')
  .split('function automationDescription')[1]
  .split('function assignmentStatusToolbar')[0];

function fixture(subscription, previewVersion = '12.3', useRealProgress = false) {
  const nodes = new Map();
  const node = () => ({
    isConnected: true,
    open: true,
    hidden: false,
    disabled: false,
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 100, bottom: 100 }),
    classList: { toggle() {}, remove() {} },
    setAttribute() {},
    removeAttribute() {},
    focus() {
      this.focused = true;
    },
    addEventListener(type, handler) {
      // A 'close' listener must not replace the dialog's own close() method.
      if (type !== 'close') this[type] = handler;
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
    querySelector: () => node(),
    querySelectorAll: () => [],
    contains: () => false,
  });
  const elements = Object.fromEntries(
    Object.entries({
      purpose: 'required',
      target: 'groups',
      future: '',
      deadlineDays: '3',
      'control-availability': '2',
      'control-timezone': 'local',
      'control-filter': 'filter',
      'control-filter-mode': 'exclude',
      'control-priority': 'foreground',
      'control-notifications': 'showReboot',
      'control-restart': 'on',
      'control-grace': '1440',
      'control-countdown': '15',
      'control-snooze': '240',
    }).map(([key, value]) => [key, { ...node(), value }]),
  );
  const selected = { groupIds: ['pilot'], excludeGroupIds: ['excluded'] };
  const form = {
    ...node(),
    elements,
    addEventListener(type, handler) {
      this[type] = handler;
    },
    querySelector: () => elements.purpose,
    querySelectorAll: () => [],
  };
  const calls = [],
    modals = [];
  const context = {
    tenantId: 'customer',
    state: {
      tenant: { name: 'Customer <North>', directoryId: 'directory' },
      recipe: [
        {
          id: 'recipe',
          name: 'Application',
          profileName: 'Pilot profile',
          source: 'winget',
          wingetId: 'Vendor.App',
          installContext: 'system',
          architecture: 'x64',
        },
      ],
      group: [],
      job: [],
      deploymentFlow: [],
      publication: [],
    },
    $: (selector) => {
      if (!nodes.has(selector)) nodes.set(selector, node());
      return nodes.get(selector);
    },
    esc: (value) =>
      String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;'),
    finishModal() {},
    placeToast() {},
    document: { activeElement: null },
    icon: () => '',
    MutationObserver: class {
      observe() {}
    },
    currentUser: { role: 'operator' },
    setTimeout() {},
    AbortSignal,
    URLSearchParams,
    generatedIds: [],
    crypto: {
      randomUUID: () => {
        const id = context.generatedIds.length
          ? 'request-' + (context.generatedIds.length + 1)
          : 'request';
        context.generatedIds.push(id);
        return id;
      },
    },
    api: async (path, method, body) => {
      calls.push({ path, method, body });
      if (method === 'POST') return { id: 'flow' };
      if (path.endsWith('/groups'))
        return {
          groups: [
            { groupId: 'pilot', displayName: 'Pilot users' },
            { groupId: 'excluded', displayName: 'Excluded <IT>' },
          ],
          sync: {},
        };
      return {
        name: 'App <Suite>',
        publisher: 'Publisher',
        architecture: 'x64',
        version: previewVersion,
        revision: 'revision',
        branding: 'Customer',
        packageAction: 'build',
        subscription,
      };
    },
    scoped: async () => ({ filters: [{ id: 'filter', name: 'Windows <11>', supported: true }] }),
    groupPickerMarkup: () => '',
    bindGroupPickers() {},
    applicationHref: (id) => '#application/' + encodeURIComponent(id),
    location: {},
    refresh: async () => {},
    toast() {},
    whileWaiting: (work) => work,
    FormData: class {
      get(key) {
        const el = elements[key];
        return el && !el.disabled ? el.value : null;
      }
      getAll(key) {
        return selected[key] || [];
      }
    },
  };
  Object.defineProperty(context.$('#modal-body'), 'innerHTML', {
    set(html) {
      modals.push(html);
      if (nodes.has('#flow-loading'))
        nodes.get('#flow-loading').isConnected = html.includes('flow-loading');
      if (html.includes('guided-form')) {
        const options = html.match(/<select name="future">([\s\S]*?)<\/select>/)[1];
        elements.future.value =
          options.match(/<option value="([^"]*)"[^>]*selected/)?.[1] ??
          options.match(/<option value="([^"]*)"/)[1];
      }
    },
  });
  runInNewContext(
    modalSource +
      '\n' +
      controls +
      '\n' +
      direct +
      '\nfunction automationDescription' +
      automation +
      '\n' +
      guided,
    context,
    {
      filename: fileURLToPath(new URL('../public/guided-deployment-ui.js', import.meta.url)),
      importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    },
  );
  runInNewContext(
    "assignmentFilters = [{ id: 'filter', name: 'Windows <11>', supported: true }]; assignmentFilterScope = 'customer:directory';",
    context,
  );
  nodes.set('#guided-form', form);
  if (!useRealProgress)
    context.showDeploymentProgress = async (id) => {
      context.progressId = id;
    };
  return {
    context,
    elements,
    form,
    nodes,
    calls,
    modals,
    selected,
    submit: () => form.onsubmit({ preventDefault() {} }),
    review: () => context.$('#flow-review-facts').innerHTML,
  };
}

test('review and selected summary disclose Pilot users and three-day deadline with submitted settings', async () => {
  const f = fixture({ enabled: true, autoPublish: true, assignmentMode: 'inherit' });
  await f.context.guidedDeploymentForm('recipe');
  assert.match(f.context.$('#flow-assignment-summary').innerHTML || '', /Pilot users/);
  assert.match(f.context.$('#flow-assignment-summary').innerHTML, /3 days after availability/);
  await f.submit();
  for (const text of [
    'Customer &lt;North&gt;',
    'App &lt;Suite&gt;',
    'Pilot profile',
    'WinGet',
    'Vendor.App',
    'System',
    'x64',
    '12.3',
    'Pilot users',
    'Excluded &lt;IT&gt;',
    'Required',
    '2 days after assignment',
    '3 days after availability',
    'Device time zone',
    'Windows &lt;11&gt;',
    'Exclude matching devices',
    'Restart notifications',
    'Foreground',
    '1 day grace · 15 min countdown · 4 h snooze',
  ])
    assert.ok(f.review().includes(text), text);
  assert.equal(f.review().includes('<Suite>'), false);
  await f.submit();
  const sent = f.calls.find((c) => c.method === 'POST').body;
  assert.deepEqual(JSON.parse(JSON.stringify(sent.assignment)), {
    filter: { id: 'filter', mode: 'exclude' },
    deliveryOptimizationPriority: 'foreground',
    notifications: 'showReboot',
    restartGrace: { gracePeriodMinutes: 1440, countdownMinutes: 15, snoozeMinutes: 240 },
    availabilityDays: 2,
    useLocalTime: true,
    target: 'groups',
    groupIds: ['pilot'],
    excludeGroupIds: ['excluded'],
    intent: 'required',
    deadlineDays: 3,
  });
  assert.equal(sent.future, 'keep');
});

for (const subscription of [
  { enabled: false, autoPublish: true, assignmentMode: 'direct' },
  { enabled: true, autoBuild: true, assignmentMode: 'rings' },
]) {
  test(
    'existing ' +
      (subscription.enabled ? 'custom' : 'disabled') +
      ' policy stays selected and unchanged by default',
    async () => {
      const f = fixture(subscription);
      await f.context.guidedDeploymentForm('recipe');
      assert.equal(f.elements.future.value, 'keep');
      await f.submit();
      assert.match(f.review(), /Current policy/);
      assert.match(f.review(), /unchanged/i);
      await f.submit();
      assert.equal(f.calls.find((c) => c.method === 'POST').body.future, 'keep');
    },
  );
}

test('a new profile requires an explicit future policy before review', async () => {
  const f = fixture();
  await f.context.guidedDeploymentForm('recipe');
  assert.equal(f.elements.future.value, '');
  await f.submit();
  assert.match(f.context.$('#flow-error').textContent, /Choose.*future update policy/);
  assert.notEqual(f.context.$('#flow-choices').hidden, true);
  assert.equal(
    f.calls.some((c) => c.method === 'POST'),
    false,
  );
  f.elements.future.value = 'manual';
  await f.submit();
  assert.match(f.review(), /This version only/);
  assert.match(f.review(), /not checked, built or uploaded automatically/);
});

for (const purpose of ['available', 'update', 'upload', 'uploadUpdate']) {
  test(purpose + ' review and submission retain applicable timing semantics', async () => {
    const f = fixture({ enabled: false });
    await f.context.guidedDeploymentForm('recipe');
    f.elements.purpose.value = purpose;
    f.form.change();
    // Available waits for the Company Portal companion answer before Review can open.
    await new Promise((resolve) => setImmediate(resolve));
    await f.submit();
    if (['upload', 'uploadUpdate'].includes(purpose)) {
      assert.match(f.review(), /No assignments/);
      assert.equal(f.review().includes('3 days after availability'), false);
    } else {
      assert.match(f.review(), /2 days after assignment/);
      if (purpose === 'available') assert.match(f.review(), /No installation deadline/);
      else {
        assert.match(f.review(), /3 days after availability/);
        assert.match(f.review(), /older installed version/);
      }
    }
    await f.submit();
    const sent = f.calls.find((c) => c.method === 'POST').body;
    if (['upload', 'uploadUpdate'].includes(purpose)) assert.equal(sent.assignment, undefined);
    else {
      assert.equal(sent.assignment.deadlineDays, purpose === 'available' ? 0 : 3);
      assert.equal(sent.assignment.availabilityDays, 2);
    }
  });
}

test('installation-to-update future policy keeps the installation app assigned for new devices', async () => {
  const f = fixture({ enabled: false });
  await f.context.guidedDeploymentForm('recipe');
  f.elements.future.value = 'inheritUpdate';
  await f.submit();
  assert.match(f.review(), /Current policy.*Manual checks/);
  assert.match(f.review(), /Proposed policy.*Keep up to date/);
  assert.match(f.review(), /Available assignments become Required/);
  assert.match(f.review(), /inherits.*live Intune assignments/);
  assert.match(
    f.review(),
    /installation app keeps its assignments, so new devices still get the app/,
  );
  assert.equal(f.review().includes('previous version’s assignments are removed'), false);
});

test('update-to-update future policy removes previous update assignments after confirmed inheritance', async () => {
  const f = fixture({ enabled: false });
  await f.context.guidedDeploymentForm('recipe');
  f.elements.purpose.value = 'update';
  f.elements.future.value = 'inheritUpdate';
  await f.submit();
  assert.match(
    f.review(),
    /previous Update-only version’s assignments are removed once the new ones are confirmed/,
  );
});

for (const source of ['install', 'update', 'unknown']) {
  test(
    'kept update-only policy truthfully discloses ' + source + ' source retirement',
    async () => {
      const f = fixture({
        enabled: true,
        autoPublish: true,
        assignmentMode: 'inherit',
        inheritanceBehavior: 'updateOnly',
        retirePreviousAssignments: true,
        inheritFromPublicationId: 'source',
      });
      if (source !== 'unknown')
        f.context.state.publication = [
          { id: 'source', recipeId: 'recipe', updatesOnly: source === 'update' },
        ];
      await f.context.guidedDeploymentForm('recipe');
      await f.submit();
      assert.match(f.review(), /live Intune assignments/);
      if (source === 'install')
        assert.match(
          f.review(),
          /installation app keeps its assignments, so new devices still get the app/,
        );
      if (source === 'update')
        assert.match(
          f.review(),
          /previous Update-only version’s assignments are removed once the new ones are confirmed/,
        );
      if (source === 'unknown') {
        assert.match(f.review(), /source purpose is not available/);
        assert.match(f.review(), /only.*same purpose/);
      }
    },
  );
}

test('typing a deadline immediately updates the visible selected-assignment summary', async () => {
  const f = fixture({ enabled: false });
  await f.context.guidedDeploymentForm('recipe');
  f.elements.deadlineDays.value = '7';
  f.form.input?.();
  assert.match(f.context.$('#flow-assignment-summary').innerHTML, /7 days after availability/);
});

test('cancelling saved catalogue setup retains it and offers saved application and continuation', async () => {
  const f = fixture();
  await f.context.guidedDeploymentForm('recipe', { setupSaved: true });
  f.context.$('#flow-close').onclick();
  assert.match(f.modals.at(-1), /Setup saved without deploying/);
  assert.match(f.modals.at(-1), /App &lt;Suite&gt;/);
  assert.equal(
    f.calls.some((c) => c.method === 'POST' || c.method === 'DELETE'),
    false,
  );
  f.context.$('#flow-saved-application').onclick();
  assert.equal(f.context.location.hash, '#application/recipe');
});

for (const dismissal of ['header', 'backdrop', 'escape']) {
  test(
    dismissal + ' dismisses saved setup through disclosure and cleans up its modal callback',
    async () => {
      const f = fixture();
      await f.context.guidedDeploymentForm('recipe', { setupSaved: true });
      const dialog = f.context.$('#modal');
      let prevented = false;
      if (dismissal === 'header') f.context.$('#close-modal').onclick();
      if (dismissal === 'backdrop') {
        dialog.pointerdown({ target: dialog, clientX: 0 });
        dialog.click({ target: dialog, detail: 1, clientX: 0 });
      }
      if (dismissal === 'escape')
        dialog.cancel?.({
          preventDefault() {
            prevented = true;
          },
        });
      assert.match(f.modals.at(-1), /Setup saved without deploying/);
      assert.match(f.modals.at(-1), /Open saved application/);
      assert.match(f.modals.at(-1), /Continue deployment/);
      if (dismissal === 'escape') assert.equal(prevented, true);
      assert.equal(dialog.open, true);
      const count = f.modals.length;
      f.context.$('#close-modal').onclick();
      assert.equal(dialog.open, false);
      assert.equal(f.modals.length, count);
      f.context.modal('<h2>Unrelated dialog</h2>');
      f.context.$('#close-modal').onclick();
      assert.equal(dialog.open, false);
      assert.equal(f.modals.at(-1), '<h2>Unrelated dialog</h2>');
      assert.equal(
        f.calls.some((c) => c.method === 'POST' || c.method === 'DELETE'),
        false,
      );
    },
  );
}

test('replacement and programmatic close clear the saved-setup dismissal callback', async () => {
  const f = fixture();
  await f.context.guidedDeploymentForm('recipe', { setupSaved: true });
  f.context.modal('<h2>Customize application</h2>');
  f.context.$('#close-modal').onclick();
  assert.equal(f.context.$('#modal').open, false);
  assert.equal(f.modals.at(-1), '<h2>Customize application</h2>');
  await f.context.guidedDeploymentForm('recipe', { setupSaved: true });
  f.context.closeModal();
  f.context.modal('<h2>Device results</h2>');
  f.context.$('#close-modal').onclick();
  assert.equal(f.context.$('#modal').open, false);
  assert.equal(f.modals.at(-1), '<h2>Device results</h2>');
});

test('saved-setup dismissals cannot claim no deployment while a submit is busy', async () => {
  const f = fixture({ enabled: false });
  await f.context.guidedDeploymentForm('recipe', { setupSaved: true });
  await f.submit();
  const baseApi = f.context.api;
  let release;
  f.context.api = async (path, method, body) =>
    method === 'POST'
      ? new Promise((resolve) => {
          release = () => resolve({ id: 'flow' });
        })
      : baseApi(path, method, body);
  const pending = f.submit();
  f.context.$('#close-modal').onclick();
  f.context.$('#modal').cancel?.({ preventDefault() {} });
  assert.equal(f.context.$('#modal').open, true);
  assert.equal(f.modals.at(-1).includes('Setup saved without deploying'), false);
  release();
  await pending;
});

test('Escape while a saved setup is loading shows its saved status and prevents a late wizard replacement', async () => {
  const f = fixture();
  const baseApi = f.context.api;
  let release;
  f.context.api = async (path, method, body) =>
    path.includes('/preview/')
      ? new Promise((resolve) => {
          release = () => resolve({ name: 'Late app', subscription: { enabled: false } });
        })
      : baseApi(path, method, body);
  const pending = f.context.guidedDeploymentForm('recipe', { setupSaved: true });
  f.context.$('#modal').cancel?.({ preventDefault() {} });
  assert.match(f.modals.at(-1), /Setup saved without deploying/);
  assert.match(f.modals.at(-1), /Application/);
  release();
  await pending;
  assert.match(f.modals.at(-1), /Setup saved without deploying/);
});

test('completed deployment keeps group names and three-day timing with the assignment outcome', () => {
  const f = fixture();
  f.context.state.group = [
    { groupId: 'pilot', displayName: 'Pilot users' },
    { groupId: 'excluded', displayName: 'Excluded <IT>' },
  ];
  const html = f.context.flowProgressOutcome({
    status: 'completed',
    step: 'assign',
    purpose: 'required',
    assignment: {
      target: 'groups',
      groupIds: ['pilot'],
      excludeGroupIds: ['excluded'],
      intent: 'required',
      deadlineDays: 3,
      availabilityDays: 2,
      useLocalTime: true,
      notifications: 'showAll',
      deliveryOptimizationPriority: 'notConfigured',
    },
  });
  assert.match(html, /Assignments saved to Intune/);
  assert.match(html, /Pilot users/);
  assert.match(html, /Excluded &lt;IT&gt;/);
  assert.match(html, /3 days after availability/);
  assert.match(html, /Device time zone/);
});

test('a deployment that cannot be read shows its error without a loading state', async () => {
  const f = fixture(undefined, '12.3', true);
  f.context.api = async () => {
    throw Error('The deployment could not be read.');
  };
  for (const line of ['#flow-progress-clock', '#flow-progress-status'])
    f.context.$(line).textContent = 'Loading…';
  await f.context.showDeploymentProgress('flow');
  assert.equal(
    f.context.$('#flow-progress-error').textContent,
    'The deployment could not be read.',
  );
  assert.equal(f.context.$('#flow-progress-clock').textContent, '');
  assert.equal(f.context.$('#flow-progress-status').textContent, '');
});

test('the cancellation confirmation protects the running plan and leaves focus in the stopped dialog', async () => {
  const f = fixture(undefined, '12.3', true);
  let status = 'active';
  f.context.api = async (path, method, body) => {
    f.calls.push({ path, method, body });
    if (method === 'POST') status = 'cancelled';
    return [{ id: 'flow', recipeName: 'Application', status, step: 'discover', jobs: [] }];
  };
  await f.context.showDeploymentProgress('flow');
  const cancel = f.context.$('#flow-cancel');
  const keep = f.context.$('#flow-keep-running');
  const confirm = f.context.$('#flow-cancel-confirm');
  const close = f.context.$('#flow-progress-close');
  cancel.onclick();
  assert.equal(keep.focused, true);
  keep.onclick();
  assert.equal(
    f.calls.some((call) => call.method === 'POST'),
    false,
  );
  assert.equal(cancel.focused, true);
  cancel.onclick();
  f.context.document.activeElement = confirm;
  Object.defineProperty(confirm, 'disabled', {
    set(disabled) {
      if (disabled) f.context.document.activeElement = null;
    },
  });
  await confirm.onclick();
  assert.equal(status, 'cancelled');
  assert.equal(confirm.hidden, true);
  assert.equal(close.focused, true);
  assert.deepEqual(
    f.calls.filter((call) => call.method === 'POST').map((call) => call.path),
    ['/tenants/customer/deployment-flows/flow/cancel'],
  );
});

test('catalogue handoff aborts if directory changes while preflight is loading', async () => {
  const f = fixture();
  let configurations = 0;
  f.context.applicationForm = () => {
    configurations++;
  };
  const pending = f.context.deployCatalogueRecipe({ source: 'manual', manualType: 'exe' });
  f.context.state.tenant.directoryId = 'replacement-directory';
  await pending;
  assert.equal(configurations, 0);
  assert.equal(
    f.calls.some((c) => c.method === 'POST'),
    false,
  );
});

test('saved configuration continuation refuses a changed customer directory', async () => {
  const f = fixture();
  let continueSaved;
  f.context.applicationForm = (_id, _draft, _kind, continuation) => {
    continueSaved = continuation;
  };
  await f.context.deployCatalogueRecipe({ source: 'manual', manualType: 'exe' });
  f.context.state.tenant.directoryId = 'replacement-directory';
  await continueSaved({ id: 'recipe' });
  assert.equal(f.calls.length, 0);
  assert.equal(f.modals.length, 0);
});

test('catalogue save completion cannot open deployment in a replacement directory', async () => {
  const f = fixture();
  const baseApi = f.context.api;
  f.context.api = async (path, method, body) => {
    if (method !== 'POST') return baseApi(path, method, body);
    f.calls.push({ path, method, body });
    f.context.state.tenant.directoryId = 'replacement-directory';
    return { id: 'recipe' };
  };
  await f.context.deployCatalogueRecipe({ source: 'manual', manualType: 'msi' });
  assert.equal(f.calls.length, 1);
  assert.equal(f.modals.length, 0);
});

test('customization cannot continue deployment after the customer directory changes', async () => {
  const f = fixture();
  let continuation;
  f.context.applicationForm = (_id, _draft, _kind, callback) => {
    continuation = callback;
  };
  await f.context.guidedDeploymentForm('recipe', { setupSaved: true });
  f.context.$('#flow-customize').onclick();
  const count = f.modals.length;
  const requests = f.calls.length;
  f.context.state.tenant.directoryId = 'replacement-directory';
  await continuation({ id: 'recipe' });
  assert.equal(f.modals.length, count);
  assert.equal(f.calls.length, requests);
});

test('catalogue save opens the saved profile for deployment even if workspace refresh is unavailable', async () => {
  const f = fixture();
  const base = f.context.api;
  f.context.api = async (path, method, body) => {
    if (path.endsWith('/recipes') && method === 'POST') {
      f.calls.push({ path, method, body });
      return { id: 'new-profile', name: 'New application' };
    }
    return base(path, method, body);
  };
  f.context.refresh = async () => {
    throw Error('Workspace unavailable');
  };
  f.context.applicationForm = () =>
    assert.fail('A saved application does not need another create form');
  await f.context.deployCatalogueRecipe({ source: 'manual', manualType: 'msi' });
  assert.ok(f.calls.some((c) => c.path.endsWith('/preview/new-profile')));
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 1);
});

test('closing inspection during a catalogue save updates the profile without reopening deployment', async () => {
  const f = fixture();
  let open = true;
  f.context.api = async (path, method) => {
    assert.match(path, /\/recipes$/);
    assert.equal(method, 'POST');
    open = false;
    return { id: 'new-profile' };
  };
  await f.context.deployCatalogueRecipe(
    { source: 'manual', manualType: 'msi' },
    { inspectionOpen: () => open },
  );
  assert.equal(f.context.state.recipe[0].id, 'new-profile');
  assert.deepEqual(f.modals, []);
});

test('ongoing deployment opens progress even if new deployment preparation is unavailable', async () => {
  const f = fixture();
  f.context.state.deploymentFlow = [{ id: 'existing', recipeId: 'recipe', status: 'active' }];
  f.context.api = async () => {
    throw Error('Cannot read assignment directory');
  };
  await f.context.guidedDeploymentForm('recipe');
  assert.equal(f.context.progressId, 'existing');
  assert.deepEqual(f.modals, []);
});

test('switching All Devices to Company Portal returns to group selection', async () => {
  const f = fixture();
  await f.context.guidedDeploymentForm('recipe');
  f.elements.target.value = 'allDevices';
  f.elements.purpose.value = 'available';
  f.form.input();
  assert.equal(f.elements.target.value, 'groups');
  assert.equal(f.context.$('#flow-included').hidden, false);
});

test('immediate catalogue deployment reviews the escaped inspected version without saving or submitting it', async () => {
  const f = fixture({ enabled: false }, null);
  const baseApi = f.context.api;
  f.context.api = async (path, method, body) => {
    const result = await baseApi(path, method, body);
    return path.endsWith('/recipes') && method === 'POST' ? { id: 'recipe' } : result;
  };
  await f.context.deployCatalogueRecipe(
    { source: 'manual', manualType: 'msi' },
    { inspectedVersion: '142.<1>' },
  );
  await f.submit();
  assert.match(
    f.review(),
    /142\.&lt;1&gt; from catalogue inspection; source checked again before packaging/,
  );
  assert.equal(f.review().includes('142.<1>'), false);
  assert.deepEqual(f.calls.find((c) => c.path.endsWith('/recipes')).body, {
    source: 'manual',
    manualType: 'msi',
  });
  await f.submit();
  const sent = f.calls.find(
    (c) => c.path.endsWith('/deployment-flows') && c.method === 'POST',
  ).body;
  assert.equal(sent.inspectedVersion, undefined);
  assert.equal(sent.version, undefined);
});

test('actual preview version takes precedence over the earlier catalogue inspection', async () => {
  const f = fixture({ enabled: false });
  await f.context.guidedDeploymentForm('recipe', { setupSaved: true, inspectedVersion: '142.<1>' });
  await f.submit();
  assert.match(f.review(), /Available version<\/dt><dd>12\.3<\/dd>/);
  assert.equal(f.review().includes('142.'), false);
});

test('customization retains deployment choices and drops the earlier catalogue version', async () => {
  const f = fixture({ enabled: false }, null);
  let continuation;
  f.context.applicationForm = (_id, _draft, _kind, callback) => {
    continuation = callback;
  };
  await f.context.guidedDeploymentForm('recipe', { setupSaved: true, inspectedVersion: '142.0.1' });
  f.context.HTMLInputElement = class {};
  f.context.HTMLSelectElement = class {};
  f.elements.future = Object.assign(new f.context.HTMLSelectElement(), f.elements.future, {
    name: 'future',
    value: 'manual',
    options: [{ value: 'keep' }, { value: 'manual' }],
  });
  f.form.querySelectorAll = (selector) =>
    selector === 'input[name], select[name]' ? [f.elements.future] : [];
  f.context.$('#flow-customize').onclick();
  await continuation({ id: 'recipe' });
  assert.equal(f.elements.future.value, 'manual');
  await f.submit();
  assert.match(f.review(), /This version only/);
  assert.match(f.review(), /Not checked/);
  assert.equal(f.review().includes('142.0.1'), false);
});

test('later saved-setup continuation drops the earlier catalogue version', async () => {
  const f = fixture({ enabled: false }, null);
  await f.context.guidedDeploymentForm('recipe', { setupSaved: true, inspectedVersion: '142.0.1' });
  f.context.$('#flow-close').onclick();
  f.context.$('#flow-saved-continue').onclick();
  await new Promise((resolve) => setImmediate(resolve));
  await f.submit();
  assert.match(f.review(), /Not checked/);
  assert.equal(f.review().includes('142.0.1'), false);
});

for (const dismissal of ['footer', 'header', 'backdrop', 'escape']) {
  test(
    'accepted POST with lost response: ' +
      dismissal +
      ' preserves unknown outcome and original status request',
    async () => {
      const f = fixture({ enabled: false }, '12.3', true);
      const baseApi = f.context.api;
      let storedFlow;
      f.context.api = async (path, method, body) => {
        if (path.endsWith('/deployment-flows/request') && method === 'GET') {
          f.calls.push({ path, method, body });
          return storedFlow;
        }
        if (method !== 'POST') return baseApi(path, method, body);
        f.calls.push({ path, method, body });
        storedFlow = {
          id: body.requestId,
          recipeId: 'recipe',
          recipeName: 'App <Suite>',
          status: 'active',
          purpose: body.purpose,
          assignment: body.assignment,
          step: 'discover',
          jobs: [],
        };
        throw new TypeError('Failed to fetch');
      };
      await f.context.guidedDeploymentForm('recipe', { setupSaved: true });
      await f.submit();
      await f.submit();
      assert.match(f.context.$('#flow-error').textContent, /outcome.*unknown/);
      if (dismissal === 'footer') f.context.$('#flow-close').onclick();
      if (dismissal === 'header') f.context.$('#close-modal').onclick();
      if (dismissal === 'backdrop') {
        const dialog = f.context.$('#modal');
        dialog.pointerdown({ target: dialog, clientX: 0 });
        dialog.click({ target: dialog, detail: 1, clientX: 0 });
      }
      if (dismissal === 'escape') f.context.$('#modal').cancel({ preventDefault() {} });
      assert.equal(f.context.$('#modal').open, false);
      assert.equal(f.modals.at(-1).includes('No deployment was started'), false);
      assert.equal(f.modals.at(-1).includes('Setup saved without deploying'), false);
      assert.equal(f.modals.at(-1).includes('Continue deployment'), false);
      await f.context.guidedDeploymentForm('recipe', { setupSaved: true });
      assert.match(f.context.$('#flow-error').textContent, /outcome is unknown/);
      assert.equal(f.context.$('#flow-submit').textContent, 'Check deployment status');
      await f.submit();
      assert.match(f.context.$('#flow-progress-outcome').innerHTML, /Work continues on the server/);
      assert.match(f.context.$('#flow-progress-app').innerHTML, /App &lt;Suite&gt;/);
      assert.equal(
        f.calls.filter((c) => c.path.endsWith('/deployment-flows/request') && c.method === 'GET')
          .length,
        2,
      );
      assert.equal(f.calls.filter((c) => c.method === 'POST').length, 1);
      assert.deepEqual(f.context.generatedIds, ['request']);
      assert.equal(
        f.calls.some((c) => c.method === 'DELETE'),
        false,
      );
    },
  );
}

test('opening confirmed progress from another surface clears the pending request', async () => {
  const f = fixture({ enabled: false }, '12.3', true);
  const baseApi = f.context.api;
  const storedFlow = {
    id: 'request',
    recipeId: 'recipe',
    recipeName: 'App',
    status: 'completed',
    purpose: 'upload',
    step: 'publish',
    jobs: [],
  };
  f.context.api = async (path, method, body) => {
    if (method === 'POST') throw new TypeError('Failed to fetch');
    if (path.endsWith('/deployment-flows/request')) return storedFlow;
    return baseApi(path, method, body);
  };
  await f.context.guidedDeploymentForm('recipe');
  await f.submit();
  await f.submit();
  await f.context.showDeploymentProgress('request');
  f.context.state.deploymentFlow = [];
  f.context.$('#flow-submit').textContent = 'Review deployment';
  await f.context.guidedDeploymentForm('recipe');
  assert.equal(f.context.$('#flow-submit').textContent, 'Review deployment');
});

test('uncertain review checks the original status before allowing a replay', async () => {
  const f = fixture({ enabled: false });
  const baseApi = f.context.api;
  f.context.api = async (path, method, body) => {
    if (path.endsWith('/deployment-flows/request') && method === 'GET') return { id: 'request' };
    if (method !== 'POST') return baseApi(path, method, body);
    f.calls.push({ path, method, body });
    throw Object.assign(new Error('Gateway failed'), { status: 502 });
  };
  let customized = false;
  f.context.applicationForm = () => {
    customized = true;
  };
  await f.context.guidedDeploymentForm('recipe', { setupSaved: true });
  await f.submit();
  await f.submit();
  f.context.$('#flow-back').onclick();
  f.context.$('#flow-customize').onclick();
  assert.equal(f.context.$('#flow-choices').hidden, true);
  assert.equal(customized, false);
  assert.equal(f.context.$('#flow-submit').textContent, 'Check deployment status');
  await f.submit();
  assert.equal(f.context.progressId, 'request');
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 1);
  assert.deepEqual(f.context.generatedIds, ['request']);
});

test('an untyped 4xx is definitive and the next submission uses a fresh request', async () => {
  const f = fixture({ enabled: false });
  const baseApi = f.context.api;
  f.context.api = async (path, method, body) => {
    if (method !== 'POST') return baseApi(path, method, body);
    f.calls.push({ path, method, body });
    throw Object.assign(new Error('Settings changed'), { status: 409 });
  };
  await f.context.guidedDeploymentForm('recipe', { setupSaved: true });
  await f.submit();
  await f.submit();
  assert.equal(f.context.$('#flow-error').textContent, 'Settings changed');
  assert.equal(f.context.$('#flow-back').disabled, false);
  await f.submit();
  assert.equal(f.context.progressId, undefined);
  assert.deepEqual(
    f.calls.filter((c) => c.method === 'POST').map((call) => call.body.requestId),
    ['request', 'request-2'],
  );
});

test('guided handoff rechecks a selected licensed user bundle before saving', async () => {
  const f = fixture();
  await assert.rejects(
    f.context.deployCatalogueRecipe(
      { source: 'winget', installContext: 'user', filters: { installerType: 'msix' } },
      {
        variant: {
          type: 'msix',
          uri: 'https://example.test/fixture.msixbundle',
          metadata: { RequiresStoreLicense: true },
        },
      },
    ),
    /separate Store license/,
  );
  assert.equal(f.calls.length, 0);
});

test('catalogue reuse with unapplied settings returns the draft for editing before deployment', async () => {
  const f = fixture();
  const draft = { source: 'manual', manualType: 'msi' };
  const conflict = { id: 'recipe', reused: true, unappliedSettings: ['installArgs'] };
  let editor;
  f.context.api = async () => conflict;
  f.context.applicationForm = (...args) => {
    editor = args;
  };
  await f.context.deployCatalogueRecipe(draft);
  assert.equal(editor?.[1], draft);
  assert.equal(editor?.[6], conflict);
  assert.deepEqual(f.modals, []);
});

test('editing a reused profile explains discarded entries and respects cancellation', async () => {
  const box = { isConnected: true, focus() {} },
    edit = {},
    rename = {};
  let prompted = 0,
    opened = 0;
  const context = {
    $: (selector) =>
      ({ '#recipe-conflict': box, '#recipe-edit-existing': edit, '#recipe-choose-name': rename })[
        selector
      ],
    esc: String,
    tenantId: 'local',
    formScope: 'local',
    target: 'customer',
    onSaved: null,
    onCancel: null,
    modalDirty: true,
    perform: (fn) => fn(),
    refresh: async () => {},
    confirm: () => {
      prompted++;
      return false;
    },
    applicationForm: () => opened++,
    modalCheckpoint: () => () => true,
  };
  runInNewContext(
    browserStatement(app, /const showReusedProfile =/) +
      "\nshowReusedProfile({id:'one',profileName:'Default'})",
    context,
  );
  assert.match(box.innerHTML, /discards/);
  await edit.onclick();
  assert.equal(prompted, 1);
  assert.equal(opened, 0);
  context.modalDirty = false;
  await edit.onclick();
  assert.equal(prompted, 1);
  assert.equal(opened, 1);
});
