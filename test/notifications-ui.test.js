import test from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { browserSource, consoleFormatSource } from './browser-source.js';
import { notificationConfigFixture } from './notifications-fixture.js';
import { notificationEvents, notificationSeverities } from '../server/notifications.js';

const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
/** The three notification scripts as the console loads them, with the helpers of other files. */
function pages(globals = {}) {
  const context = createContext({
    modalCheckpoint: () => () => true,
    esc,
    date: esc,
    document: {},
    badge: esc,
    title: (_eyebrow, heading) => heading,
    empty: (heading) => heading,
    adminChecked: () => '',
    agoPhrase: () => 'just now',
    consoleRowMenu: (_id, _name, items) => `<menu>${items}</menu>`,
    isMsp: () => true,
    tenantId: 'a',
    page: 'notifications',
    startupGeneration: 1,
    state: { tenant: { directoryId: 'directory-a' } },
    currentUser: { role: 'admin' },
    ...globals,
  });
  runInContext(consoleFormatSource, context);
  for (const file of ['notifications-ui', 'notification-destinations-ui', 'notification-hub-ui'])
    runInContext(browserSource(file + '.js'), context);
  return context;
}
const destination = (values = {}) => ({
  id: 'ops',
  name: 'Operations',
  type: 'smtp',
  enabled: true,
  configured: true,
  recipients: ['ops@example.test', 'second@example.test'],
  ...values,
});
const view = (values = {}, config = {}) => ({
  directoryId: 'directory-a',
  config: notificationConfigFixture({ enabled: true, destinations: [destination()], ...config }),
  timezones: ['UTC'],
  eventTypes: [...notificationEvents],
  criticalEvents: {
    'publication.failed': 'Critical',
    'version.transition': 'Critical when it fails',
  },
  mailServer: { configured: true, sender: 'flytimp@example.test' },
  history: [],
  pendingDigest: 0,
  ...values,
});
function customerPage(c, data) {
  c.keepNotifications('a:directory-a', data);
  return c.notificationsView();
}
/** The hub page with one customer. */
function hubPage(c, data, settings = {}) {
  c.data = data;
  c.settings = {
    customers: [{ id: 'a', name: 'Customer a', directoryId: null, tags: [] }],
    relay: null,
    privateWebhookAllowlist: [],
    ...settings,
  };
  return runInContext(
    'notificationHubSession = 1; hubNotifications().store(data); notificationHubSettings = settings; notificationHubView()',
    c,
  );
}
/** Fields of a form as the dialogs ask for them. */
function formOf(fields) {
  const parts = [];
  return Object.assign(parts, {
    isConnected: true,
    elements: { namedItem: (name) => fields[name] },
    querySelector: () => fields.submit,
    querySelectorAll: (selector) =>
      selector === '[name=events]:checked' ? fields.events.filter(({ checked }) => checked) : parts,
  });
}
const row = (values) => ({
  id: 'row',
  destinationId: 'ops',
  destinationName: 'Operations',
  destinationType: 'smtp',
  eventType: 'test',
  eventId: 'event',
  status: 'accepted',
  current: true,
  attempts: 1,
  createdAt: '2026-01-01T00:00:00Z',
  ...values,
});

test('every event of the server has a group and a label, and an unknown one still appears', () => {
  const c = pages(),
    types = [...new Set(notificationEvents)].filter((type) => type !== 'test');
  const groups = c.notificationGroups(types);
  assert.ok(!groups.some(({ name }) => name === 'Other'));
  assert.deepEqual([...groups.flatMap((group) => [...group.types])].sort(), [...types].sort());
  for (const type of types) assert.notEqual(c.notificationEventLabel(type), type);
  const [other] = c.notificationGroups([...types, 'future.event']).slice(-1);
  assert.equal(other.name, 'Other');
  assert.deepEqual([...other.types], ['future.event']);
  const html = customerPage(c, view({ eventTypes: [...types, 'future.event'] }));
  for (const type of [...types, 'future.event'])
    assert.equal(html.split(`name="events" value="${type}"`).length, 2, type);
  assert.match(html, /Publishing failed <span class="notification-critical">Critical</);
  assert.match(
    html,
    /finished or failed <span class="notification-critical">Critical when it fails</,
  );
});

test('the pages escape what people and services entered', () => {
  const evil = '<script>alert(1)</script>',
    data = view(
      {
        history: [
          row({ eventType: '<img src=x>', destinationName: evil, status: 'failed', error: evil }),
        ],
        mailServer: { configured: true, sender: evil },
      },
      {
        destinations: [
          destination({ name: evil, recipients: [evil], customerTags: [evil] }),
          destination({ id: '"><img src=x>', name: evil, type: 'webhook', host: evil }),
        ],
      },
    );
  const c = pages();
  const customer = customerPage(c, data),
    hub = hubPage(c, data, {
      customers: [{ id: 'a', name: evil, directoryId: null, tags: [evil] }],
      relay: { sender: evil },
      privateWebhookAllowlist: [evil],
    });
  for (const html of [customer, hub]) {
    assert.doesNotMatch(html, /<script|<img/);
    assert.match(html, /&lt;script&gt;/);
  }
});

test('the page says in words whether messages are sent, and offers one next step', () => {
  const c = pages(),
    head = (config, editable = true) =>
      c.notificationHeadMarkup(notificationConfigFixture(config), editable);
  c.notificationData({ mailServer: { configured: true, sender: 'a@example.test' } });
  const none = head({ enabled: false, destinations: [] });
  assert.match(none, /Notifications are off/);
  assert.match(none, /id="notification-add" class="primary"/);
  assert.doesNotMatch(none, /notification-switch/);
  assert.match(head({ enabled: false, destinations: [destination()] }), /Turn on</);
  const unusable = head({ enabled: false, destinations: [destination({ enabled: false })] });
  assert.match(unusable, /Every destination is off/);
  assert.doesNotMatch(unusable, /<button/);
  const on = head({
    enabled: true,
    destinations: [destination()],
    digest: { enabled: true, time: '08:30' },
    quietHours: { enabled: true, start: '21:00', end: '07:00' },
    criticalOverride: true,
    timezone: 'Europe/Berlin',
  });
  assert.match(
    on,
    /once a day at 08:30, but not between 21:00 and 07:00\. Critical ones are sent at once anyway\. Time zone Europe\/Berlin\./,
  );
  assert.match(on, /Turn off</);
  // Without a mail server they cannot be turned on, and the row offers the way there.
  c.notificationData({ mailServer: { configured: false, sender: null } });
  const missing = head({ enabled: false, destinations: [destination()] });
  assert.match(missing, /No destination can send yet/);
  assert.doesNotMatch(missing, /<button/);
  assert.match(
    head({ enabled: true, destinations: [destination()] }),
    /No destination can send yet/,
  );
  const webhook = destination({ id: 'hook', type: 'webhook', host: 'hooks.example.test' });
  assert.match(head({ enabled: false, destinations: [destination(), webhook] }), /Turn on</);
  // Without destinations there is no empty table and no second button.
  const page = customerPage(c, view({}, { enabled: false, destinations: [] }));
  assert.equal(page.split('id="notification-add"').length, 2);
  assert.doesNotMatch(page, /<h2>Destinations/);
});

test('the state of a destination follows its latest result', () => {
  const c = pages(),
    state = (history, values) =>
      c.notificationStateMarkup(
        { key: 'a', data: () => ({ history }) },
        destination({ ...values }),
      );
  c.notificationData({ mailServer: { configured: true, sender: 'a@example.test' } });
  assert.match(state([], { enabled: false }), /Off/);
  assert.match(state([], { configured: false, type: 'email' }), /Not set up/);
  assert.match(state([]), /Not used yet/);
  assert.match(state([row({ destinationId: 'other' })]), /Not used yet/);
  assert.match(state([row({ status: 'pending' })]), /Not used yet/);
  assert.match(state([row({})]), /Works<.*Test accepted just now/);
  assert.match(
    state([row({ detail: 'Not delivered to b@example.test (550 unknown)' })]),
    /Works in part.*b@example\.test/,
  );
  assert.match(
    state([row({ status: 'failed', error: 'The sign-in was refused.' }), row({})]),
    /Last delivery failed.*The sign-in was refused · just now/,
  );
  assert.match(state([row({ status: 'pending', error: 'No answer.' })]), /Trying again.*No answer/);
  // A result of earlier recipients, another way to send or another mail server says nothing.
  assert.match(
    state([row({ status: 'failed', error: 'Old way', current: false })]),
    /Not used yet/,
  );
  c.notificationData({ mailServer: { configured: false, sender: null } });
  assert.match(state([row({})]), /No mail server/);
});

test('people who cannot change notifications read everything and get no dead controls', () => {
  const quiet = { enabled: true, start: '21:00', end: '06:30' },
    off = view({}, { enabled: false, digest: { enabled: true, time: '08:15' }, quietHours: quiet }),
    operator = customerPage(pages({ currentUser: { role: 'operator' } }), off),
    viewer = customerPage(pages({ currentUser: { role: 'viewer' } }), off);
  for (const html of [operator, viewer]) {
    assert.doesNotMatch(html, /<input|<form|<select|data-notification-edit|notification-switch/);
    assert.match(html, /<h2>What is sent and when/);
    assert.match(html, /Publishing failed/);
    assert.match(html, /once a day at 08:15, but not between 21:00 and 06:30/);
    assert.match(html, /ops@example\.test, second@example\.test/);
    assert.match(html, /id="notification-preview"/);
  }
  assert.match(operator, /data-notification-test="ops"/);
  assert.doesNotMatch(viewer, /data-notification-test/);
  assert.doesNotMatch(viewer, />Actions</);
  const without = view({ mailServer: { configured: false, sender: null } });
  assert.doesNotMatch(
    customerPage(pages({ currentUser: { role: 'operator' } }), without),
    /data-notification-mail-server|data-notification-test/,
  );
  assert.match(customerPage(pages(), without), /data-notification-mail-server>Set up mail server/);
});

test('both pages read the state of the mail server from the same place', () => {
  const c = pages(),
    none = { configured: false, sender: null },
    shown = view({ mailServer: none });
  assert.match(customerPage(c, shown), /No mail server/);
  // Saved from the hub: the customer page was read before that.
  assert.match(hubPage(c, view()), /Sends as flytimp@example\.test/);
  const customer = c.notificationsView();
  assert.match(customer, /Sends as flytimp@example\.test/);
  assert.match(customer, /data-notification-test="ops"/);
  assert.doesNotMatch(customer, /No mail server/);
  // Removed from the customer page: the hub was read before that.
  customerPage(c, shown);
  const hub = runInContext('notificationHubView()', c);
  assert.match(hub, /No mail server/);
  assert.doesNotMatch(hub, /Sends as flytimp/);
});

test('hub options are saved as chosen, and only a webhook has webhook options', () => {
  // The dialog passes its form; here the entries stand for it.
  const c = pages({
      FormData: function (entries) {
        return entries;
      },
    }),
    form = (values) => {
      const data = new FormData();
      for (const [name, value] of values) data.append(name, value);
      return data;
    },
    choices = (values, saved = {}) =>
      JSON.parse(JSON.stringify(c.notificationHubDestinationChoices(form(values), saved)));
  const html = c.notificationHubDestinationOptions(
    destination({ type: 'webhook', authHeaderNames: ['authorization'], events: null }),
    view({ severities: [...notificationSeverities] }),
  );
  assert.match(html, /<details class="ux-details notification-options"><summary>More options/);
  assert.match(html, /Saved: authorization/);
  assert.match(html, /name="severity" value="critical"/);
  assert.deepEqual(
    choices([
      ['transport', 'mail'],
      ['tags', 'managed, managed, emea'],
      ['limitEvents', 'on'],
      ['event', 'publication.failed'],
      ['severity', 'critical'],
    ]),
    { customerTags: ['managed', 'emea'], events: ['publication.failed'], severities: null },
  );
  const webhook = choices([
    ['transport', 'webhook'],
    ['tags', ''],
    ['payload', '2'],
    ['signing', 'on'],
    ['headersMode', 'keep'],
  ]);
  assert.equal(webhook.payloadVersion, 2);
  assert.equal(webhook.signingEnabled, true);
  assert.equal('authHeaders' in webhook, false);
  assert.equal(webhook.events, null);
});

/** A server that keeps one configuration and refuses a save for an older one. */
function server(config) {
  let version = 1;
  const state = { config, saves: [], beforePut: () => {} };
  const change = (values) => {
    state.config = { ...state.config, ...values };
    version++;
  };
  const api = async (_path, method, body) => {
    if (method === 'PUT') {
      state.beforePut();
      if (body.version !== version) throw Error('Someone else saved these settings.');
      state.saves.push(body);
      const { version: _version, expectedDirectoryId, ...values } = body;
      change(values);
    }
    return view({ version }, structuredClone(state.config));
  };
  return Object.assign(state, { change, api });
}
const quiet = (values = {}) => ({ enabled: true, start: '22:00', end: '07:00', ...values });
const plain = (value) => JSON.parse(JSON.stringify(value));

test('a save keeps what someone else changed and stops when both changed the same field', async () => {
  const f = server(view().config),
    shown = view(),
    stored = [],
    c = pages({ api: f.api, render() {}, $: () => ({ open: false }) }),
    target = {
      path: '/tenants/a/notifications',
      expected: { expectedDirectoryId: 'directory-a' },
      data: () => shown,
      current: () => true,
      store: (data) => stored.push(data),
    },
    save = (changes) => c.saveNotificationSettings(target, shown.config, new Map(changes));
  f.change({ timezone: 'America/New_York', digest: { enabled: true, time: '08:00' } });
  await assert.rejects(
    save([
      ['timezone', 'UTC'],
      ['digest', { enabled: true, time: '10:00' }],
    ]),
    /Someone else also changed the time zone and how often messages are sent\. Nothing was saved\./,
  );
  assert.equal(f.saves.length, 0);
  assert.equal(stored[0].config.timezone, 'America/New_York', 'the page has the current settings');
  // Other fields are saved together with what is there now.
  await save([
    ['quietHours', quiet()],
    ['event:publication.succeeded', undefined],
    ['event:drift.detected', true],
  ]);
  assert.equal(f.config.timezone, 'America/New_York');
  assert.deepEqual(plain(f.config.digest), { enabled: true, time: '08:00' });
  assert.deepEqual(plain(f.config.quietHours), quiet());
  assert.ok(!f.config.events.includes('publication.succeeded'));
  assert.ok(f.config.events.includes('drift.detected'));
  assert.equal(f.saves[0].expectedDirectoryId, 'directory-a');
  assert.equal('configured' in f.saves[0].destinations[0], false);
  // Both wanted the same: nothing to decide.
  await save([['timezone', 'America/New_York']]);
  assert.equal(f.saves.length, 2);
});

test('destinations and the switch follow the same rule', async () => {
  const other = destination({ id: 'other', name: 'Other' }),
    f = server(view({}, { destinations: [destination(), other] }).config),
    base = structuredClone(f.config),
    c = pages({ api: f.api, render() {}, $: () => ({ open: false }) }),
    target = { path: '', expected: {}, data() {}, current: () => true, store() {} },
    save = (changes) => c.saveNotificationSettings(target, base, new Map(changes));
  f.change({ destinations: [destination({ name: 'Renamed' }), other] });
  await assert.rejects(
    save([['destination:ops', destination({ recipients: ['new@example.test'] })]]),
    /also changed “Renamed”/,
  );
  await save([['destination:other', undefined]]);
  assert.deepEqual(
    plain(f.config.destinations).map(({ name }) => name),
    ['Renamed'],
  );
  // What is left would be the only one: that needs the question the page did not ask yet.
  f.change({ destinations: [destination({ name: 'Renamed', enabled: false }), other] });
  await assert.rejects(save([['destination:other', undefined]]), /also changed the destinations/);
  assert.equal(f.config.destinations.length, 2);
});

test('of two saves at the same time the second one can be repeated', async () => {
  const f = server(view().config),
    base = view().config,
    c = pages({ api: f.api, render() {}, $: () => ({ open: false }) }),
    target = { path: '', expected: {}, data() {}, current: () => true, store() {} },
    save = () => c.saveNotificationSettings(target, base, new Map([['quietHours', quiet()]]));
  f.beforePut = () => f.change({ timezone: 'UTC' });
  await assert.rejects(save(), /Someone else saved these settings/);
  f.beforePut = () => {};
  await save();
  assert.equal(f.config.timezone, 'UTC');
  assert.deepEqual(plain(f.config.quietHours), quiet());
});

/** The rules form of the customer page, filled as the page draws it. */
function rulesForm(rules) {
  return formOf({
    submit: { disabled: false },
    timezone: { value: rules.timezone },
    events: notificationEvents.map((value) => ({ value, checked: rules.events.includes(value) })),
    digest: { value: rules.digest.enabled ? 'daily' : '' },
    digestTime: { value: rules.digest.time },
    quiet: { checked: rules.quietHours.enabled },
    quietStart: { value: rules.quietHours.start },
    quietEnd: { value: rules.quietHours.end },
    criticalOverride: { checked: rules.criticalOverride },
  });
}

test('a draft survives a refresh with the settings it started from', async () => {
  const f = server(view().config),
    work = [],
    problems = [],
    problem = { textContent: '' };
  let form, discard;
  const c = pages({
    api: f.api,
    toast() {},
    perform: (run) => work.push(run().catch((error) => problems.push(error.message))),
    $: (selector) =>
      ({
        '#notification-config': form,
        '#notification-discard': discard,
        '#notification-save-error': problem,
        '#modal': {},
      })[selector],
  });
  c.bindTimezonePicker = () => {};
  const target = c.customerNotifications(),
    draft = () => runInContext('notificationDrafts.get("a:directory-a")', c);
  c.render = () => {
    form = rulesForm(draft()?.rules || target.data().config);
    discard = {};
    c.bindNotificationRulesForm(target);
  };
  const submit = async () => {
    form.onsubmit({ preventDefault() {} });
    await Promise.all(work);
  };
  target.store(await f.api());
  c.render();
  form.elements.namedItem('quiet').checked = true;
  form.oninput();
  // Someone else turns on the digest, and this page reads it before the save.
  f.change({ digest: { enabled: true, time: '08:00' } });
  target.store(await f.api());
  c.render();
  assert.equal(form.elements.namedItem('quiet').checked, true);
  await submit();
  assert.deepEqual(problems, []);
  assert.deepEqual(plain(f.config.digest), { enabled: true, time: '08:00' });
  assert.equal(f.config.quietHours.enabled, true);
  assert.equal(draft(), undefined);

  form.elements.namedItem('timezone').value = 'UTC';
  form.onchange();
  f.change({ timezone: 'America/New_York' });
  target.store(await f.api());
  c.render();
  await submit();
  // Beside the buttons, not over them.
  assert.deepEqual(problems, []);
  assert.match(
    problem.textContent,
    /also changed the time zone\. Nothing was saved\. Discard your changes/,
  );
  assert.equal(f.config.timezone, 'America/New_York');
  assert.equal(draft().rules.timezone, 'UTC', 'what was entered stays');
  discard.onclick();
  assert.equal(form.elements.namedItem('timezone').value, 'America/New_York');
});

test('nothing can be entered while the rules are saved, and only the own dialog closes', async () => {
  const f = server(view().config),
    toasts = [];
  let form,
    closed = 0,
    work,
    putStarted,
    release;
  const c = pages({
    api: async (path, method, body) => {
      if (method === 'PUT')
        await new Promise((resolve) => {
          release = resolve;
          putStarted();
        });
      return f.api(path, method, body);
    },
    toast: (text) => toasts.push(text),
    closeModal: () => closed++,
    perform: (run) => (work = run()),
    $: (selector) =>
      ({
        '#notification-config': form,
        '#notification-discard': {},
        '#notification-save-error': {},
        '#modal': { open: true },
      })[selector],
  });
  c.bindTimezonePicker = () => {};
  const target = c.customerNotifications();
  c.render = () => {
    form = rulesForm(target.data().config);
    c.bindNotificationRulesForm(target);
  };
  target.store(await f.api());
  c.render();
  const submit = async () => {
    const started = new Promise((resolve) => (putStarted = resolve));
    form.elements.namedItem('timezone').value += '/New';
    form.oninput();
    form.onsubmit({ preventDefault() {} });
    await started;
  };
  await submit();
  assert.equal(form.inert, true);
  // The page is drawn again meanwhile, and a destination dialog was opened.
  c.render();
  assert.equal(form.inert, true);
  release();
  await work;
  assert.equal(form.inert, false);
  assert.equal(closed, 0, 'the dialog that is open now belongs to someone else');
  assert.deepEqual(toasts, ['Notification settings saved.']);
  // A refused save gives the form back too.
  await submit();
  f.change({ criticalOverride: false });
  release();
  await work;
  assert.equal(form.inert, false);
  assert.equal(toasts.length, 1);
  for (const isConnected of [false, true]) c.closeNotificationForm({ isConnected })();
  assert.equal(closed, 1);
});

test('a test whose answer brings changed settings draws the page with them', async () => {
  for (const changedAt of ['POST', undefined]) {
    const shown = view({ version: 1 }),
      changed = destination({ recipients: ['new@example.test'] });
    let drawn = 0;
    const answer = (method) =>
      changedAt === 'POST' || method !== 'POST'
        ? view({ version: 2, history: [row({ id: 'queued' })] }, { destinations: [changed] })
        : view({ version: 1, history: [row({ id: 'queued', status: 'pending' })] });
    const c = pages({
      CSS: { escape: String },
      document: { querySelector: () => null },
      $: () => null,
      setTimeout: (done) => done(),
      api: async (_path, method) => answer(method),
    });
    customerPage(c, shown);
    const target = c.customerNotifications();
    c.render = () => {
      drawn++;
      assert.deepEqual(plain(target.data().config.destinations[0].recipients), changed.recipients);
    };
    await c.sendNotificationTest(target, destination());
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(drawn, 1, changedAt || 'while waiting for the result');
  }
});

test('a dialog compares with the settings its row was drawn from', async () => {
  const f = server(view().config),
    buttons = [{ getAttribute: () => 'ops' }],
    opened = [];
  const c = pages({
    document: {
      querySelectorAll: (selector) => (selector === '[data-notification-edit]' ? buttons : []),
    },
    $: () => null,
  });
  c.openNotificationDestination = (_target, base, saved) => opened.push([base, saved]);
  const target = c.customerNotifications(),
    drawn = await f.api();
  target.store(drawn);
  c.bindNotificationDestinations(target);
  f.change({ destinations: [destination({ recipients: ['new@example.test'] })] });
  target.store(await f.api());
  buttons[0].onclick();
  const [[base, saved]] = opened;
  assert.equal(base.destinations[0], saved);
  c.api = f.api;
  c.render = () => {};
  await assert.rejects(
    c.saveNotificationSettings(
      target,
      base,
      new Map([['destination:ops', { ...saved, name: 'Renamed' }]]),
    ),
    /Nothing was saved/,
  );
  assert.deepEqual(plain(f.config.destinations[0].recipients), ['new@example.test']);
});

test('times that are not asked for keep their saved value', () => {
  const problems = [],
    c = pages({ reportFieldProblem: (field, text) => problems.push([field, text]) }),
    base = view({}, { quietHours: quiet({ start: '21:30' }) }).config,
    form = rulesForm(base),
    field = form.elements.namedItem;
  const part = (name) => {
    const inputs = [{ type: 'time' }];
    return { dataset: { notificationWhen: name }, inputs, querySelectorAll: () => inputs };
  };
  form.push(part('digest'), part('quiet'));
  Object.assign(field('quiet'), { checked: false });
  Object.assign(field('quietStart'), { value: '' });
  const rules = c.syncNotificationRules(form, base);
  assert.deepEqual(plain(rules.quietHours), { enabled: false, start: '21:30', end: '07:00' });
  assert.equal(c.notificationRulesProblem(form), false);
  assert.equal(form[1].hidden, true);
  assert.equal(form[1].inputs[0].disabled, true, 'a hidden time cannot stop the form');
  // With quiet hours on, the browser asks for the missing time at its field.
  field('quiet').checked = true;
  c.syncNotificationRules(form, base);
  assert.deepEqual([form[1].inputs[0].disabled, form[1].inputs[0].required], [false, true]);
  field('quietStart').value = field('quietEnd').value;
  assert.equal(c.notificationRulesProblem(form), true);
  assert.equal(problems[0][0], field('quietEnd'));
});

test('a test shows its state and its row in the history at once and at the end', async () => {
  const cell = {},
    history = {},
    texts = [];
  let answers = 0;
  const waiting = { id: 'queued', status: 'pending', nextAttemptAt: 0 },
    earlier = row({ id: 'earlier', status: 'failed', error: 'Earlier test' });
  const c = pages({
    CSS: { escape: String },
    document: { querySelector: () => cell },
    $: (selector) => (selector === '#notification-history' ? history : {}),
    uxTables() {},
    setTimeout: (done) => {
      texts.push([cell.innerHTML, history.innerHTML]);
      done();
    },
    api: async (_path, method) => {
      if (method !== 'POST') answers++;
      // A later test of someone else is done first; it does not end this one.
      return view({
        history: [
          ...(answers > 1 ? [row({ id: 'later' })] : []),
          row(answers > 2 ? { id: 'queued', eventId: 'done-event' } : waiting),
          earlier,
        ],
      });
    },
  });
  customerPage(c, view({ history: [earlier] }));
  await c.sendNotificationTest(c.customerNotifications(), destination());
  for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answers, 3);
  assert.match(texts[0][0], /Testing.*up to 90 seconds/);
  assert.match(texts[0][1], /pending/);
  assert.match(cell.innerHTML, /Works/);
  assert.match(history.innerHTML, /done-event/);
  assert.doesNotMatch(history.innerHTML, /pending/);
});

test('typed tags are discarded only after a question', () => {
  const field = { customer: { value: 'a' }, tags: { value: '' } },
    form = formOf(field),
    asked = [];
  let answer = false;
  const c = pages({
    modal() {},
    closeModal() {},
    confirm: (text) => (asked.push(text), answer),
    $: (selector) => (selector === '#hub-tags-form' ? form : {}),
  });
  hubPage(c, view(), {
    customers: [
      { id: 'a', name: 'Customer a', directoryId: null, tags: ['one'] },
      { id: 'b', name: 'Customer b', directoryId: null, tags: ['two'] },
    ],
  });
  c.notificationHubTagsForm();
  const choose = (id) => {
    field.customer.value = id;
    field.customer.onchange();
    return [field.customer.value, field.tags.value];
  };
  assert.deepEqual(choose('b'), ['b', 'two']);
  assert.equal(asked.length, 0);
  field.tags.value = 'two, typed';
  assert.deepEqual(choose('a'), ['b', 'two, typed']);
  assert.match(asked[0], /Discard the tags you typed for Customer b\?/);
  answer = true;
  assert.deepEqual(choose('a'), ['a', 'one']);
});

test('the mail server dialog names the version it shows and keeps what was typed', async () => {
  const calls = [],
    error = {},
    submit = {},
    field = Object.fromEntries(
      ['host', 'port', 'security', 'username', 'password', 'senderAddress', 'senderName'].map(
        (name) => [name, { value: name, focus() {} }],
      ),
    );
  field.signIn = { checked: true };
  const form = Object.assign(formOf(field), {
      querySelector: (selector) => (selector === '.error-text' ? error : submit),
    }),
    elements = {
      '#mail-server': form,
      '#mail-server-remove': { addEventListener: (_type, run) => (elements.remove = run) },
    };
  let removal;
  const c = pages({
    document: {},
    modal() {},
    lockModal() {},
    closeModal: () => assert.fail('the dialog stays open'),
    confirmAction: async () => true,
    perform: (run) => (removal = run()),
    $: (selector) => (elements[selector] ??= {}),
    api: async (_path, method, body) => {
      if (!method) return { configured: true, version: 'v1', destinations: [], host: 'old.test' };
      calls.push([method, body.version, body.host]);
      throw Error('Someone else changed the mail server');
    },
  });
  await c.openMailServer({ current: () => true, reload: () => assert.fail('nothing changed') });
  field.host.value = 'typed.test';
  form.onsubmit({ preventDefault() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(error.textContent, /Someone else changed the mail server/);
  error.textContent = '';
  elements.remove();
  await removal;
  assert.match(error.textContent, /Someone else changed the mail server/);
  assert.equal(field.host.value, 'typed.test');
  assert.deepEqual(calls, [
    ['PUT', 'v1', 'typed.test'],
    ['DELETE', 'v1', undefined],
  ]);
});

test('a dialog that saves can be neither left nor changed until the answer is there', async () => {
  const error = {},
    focused = [],
    locks = [],
    elements = { '#modal': { open: true } };
  const form = { isConnected: true, inert: false, querySelector: () => error };
  const c = pages({
    document: { activeElement: { focus: () => focused.push(form.inert) } },
    lockModal: (locked) => locks.push(locked),
    $: (selector) => elements[selector],
  });
  let answer,
    calls = 0;
  c.bindNotificationForm(form, () => {
    calls++;
    return new Promise((resolve, reject) => (answer = { resolve, reject }));
  });
  const submit = () => form.onsubmit({ preventDefault() {} });
  const refused = submit();
  submit();
  assert.deepEqual([form.inert, locks, calls], [true, [true], 1]);
  answer.reject(Error('No.'));
  await refused;
  assert.deepEqual([form.inert, locks, error.textContent], [false, [true, false], 'No.']);
  assert.deepEqual(focused, [false], 'the keyboard is back where it was');
  // Another dialog took its place: that one keeps its own lock and errors.
  const replaced = submit();
  form.isConnected = false;
  answer.resolve();
  await replaced;
  assert.deepEqual(locks, [true, false, true]);
  assert.equal(focused.length, 1);
});

test('an answer that was overtaken by a save is read again', async () => {
  const saved = view({ version: 2 }, { destinations: [destination({ name: 'Saved' })] }),
    result = (values, config) => ({
      ...view(values, config),
      history: [row({ id: 'queued' })],
    });
  for (const held of ['POST', undefined]) {
    let overtaken = false,
      reads = 0;
    const c = pages({
      CSS: { escape: String },
      document: { querySelector: () => null },
      $: () => null,
      render() {},
      setTimeout: (done) => done(),
      api: async (_path, method) => {
        if (method !== 'POST') reads++;
        if (method === held && !overtaken) {
          // Read before the save, answered after it.
          overtaken = true;
          c.keepNotifications('a:directory-a', saved);
          return result({ version: 1 });
        }
        return overtaken
          ? result({ version: 2 }, saved.config)
          : { ...view({ version: 1 }), history: [row({ id: 'queued', status: 'pending' })] };
      },
    });
    customerPage(c, view({ version: 1 }));
    const target = c.customerNotifications();
    await c.sendNotificationTest(target, destination());
    for (let turn = 0; turn < 30; turn++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(target.data().config.destinations[0].name, 'Saved', held || 'poll');
    assert.equal(target.data().history[0].id, 'queued');
    assert.equal(reads, 2);
    // Refresh follows the same rule.
    overtaken = false;
    c.api = async () => {
      if (overtaken) return saved;
      overtaken = true;
      c.keepNotifications('a:directory-a', saved);
      return view({ version: 1 });
    };
    await c.loadNotifications();
    assert.equal(target.data().config.destinations[0].name, 'Saved', 'refresh');
  }
});

test('a mail server that went away during a test is gone from the whole page', async () => {
  let drawn = 0;
  const c = pages({
    CSS: { escape: String },
    document: { querySelector: () => null },
    $: () => null,
    render: () => drawn++,
    setTimeout: (done) => done(),
    api: async (_path, method) =>
      view({
        version: 1,
        history: [row({ id: 'queued', status: method ? 'pending' : 'accepted' })],
        mailServer: method ? view().mailServer : { configured: false, sender: null },
      }),
  });
  customerPage(c, view({ version: 1 }));
  await c.sendNotificationTest(c.customerNotifications(), destination());
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drawn, 1);
});

test('the mail server dialog opens only over the page or dialog that asked for it', async () => {
  const first = {},
    elements = {
      '#modal': { open: true },
      '#modal-body': { firstElementChild: first, childNodes: [] },
      '#close-modal': { disabled: false },
    };
  let release;
  const c = pages({
    modal: () => assert.fail('another dialog is open'),
    $: (selector) => elements[selector],
    api: () => new Promise((resolve) => (release = resolve)),
  });
  const target = { current: () => true },
    ask = (change, back) => {
      const opened = c.openMailServer(target, back);
      change();
      release({ configured: false });
      return opened;
    };
  await ask(() => (elements['#modal-body'].firstElementChild = {}), assert.fail);
  await ask(() => (elements['#close-modal'].disabled = true), assert.fail);
  await ask(() => (elements['#modal'].open = false), assert.fail);
  await ask(() => (elements['#modal'].open = true));
});

test('a save that was answered late leaves the newer settings on the page', async () => {
  const newer = view({ version: 3 }, { destinations: [destination({ name: 'Newer' })] }),
    shown = [];
  for (const reachable of [true, false]) {
    let reads = 0;
    const c = pages({
      $: () => ({ open: false }),
      render: () => shown.push(c.customerNotifications().data().config.destinations[0].name),
      api: async (_path, method) => {
        if (method !== 'PUT') {
          if (++reads > 2 && !reachable) throw Error('Not now');
          return reads > 1 ? newer : view({ version: 1 });
        }
        // A refresh that was asked for after the save arrives before its answer.
        await c.loadNotifications();
        return view({ version: 2 });
      },
    });
    customerPage(c, view({ version: 1 }));
    const save = new Map([['timezone', 'UTC']]);
    assert.equal(
      await c.saveNotificationSettings(c.customerNotifications(), view().config, save),
      true,
      'it is saved',
    );
  }
  assert.deepEqual([...new Set(shown)], ['Newer']);
});

test('the keyboard goes to the row of a destination only when it is nowhere', () => {
  const body = {};
  let focused = 0;
  const c = pages({
    CSS: { escape: String },
    document: {
      body,
      activeElement: body,
      querySelector: (selector) =>
        selector === '[data-notification-edit="ops"]' ? { focus: () => focused++ } : null,
    },
  });
  c.focusNotificationDestination('gone');
  c.focusNotificationDestination('ops');
  c.document.activeElement = {};
  c.focusNotificationDestination('ops');
  assert.equal(focused, 1);
});

test('a later save or a later hub refresh outlives an earlier save that cannot read again', async () => {
  const named = (name, version) => view({ version }, { destinations: [destination({ name })] });
  for (const hub of [false, true]) {
    let stored = 'one',
      release,
      reachable = true;
    const c = pages({
      $: () => ({ open: false }),
      render() {},
      document: { querySelector: () => null, body: {} },
      api: async (path, method, body) => {
        if (path.endsWith('/settings')) return {};
        if (!reachable) throw Error('Not now');
        if (method !== 'PUT') return named(stored, stored);
        stored = body.destinations[0].name + stored;
        const answer = named(stored, stored);
        if (body.timezone === 'UTC') await new Promise((resolve) => (release = resolve));
        return { ...answer, signingSecrets: {} };
      },
    });
    let target;
    if (hub) {
      await c.loadNotificationHub();
      c.page = 'notification-hub';
      target = c.hubNotifications();
    } else {
      customerPage(c, named('one', 'one'));
      target = c.customerNotifications();
    }
    const save = (changes) =>
        c.saveNotificationSettings(target, target.data().config, new Map(changes)),
      first = save([['timezone', 'UTC']]);
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    if (hub) {
      stored = 'later';
      await c.loadNotificationHub();
    } else await save([['timezone', 'Europe/Vienna']]);
    const { version } = target.data();
    reachable = false;
    release();
    await first;
    assert.equal(target.data().version, version, hub ? 'hub' : 'customer');
    assert.equal(version, stored);
    assert.equal('signingSecrets' in target.data(), false);
  }
});

test('a save outlives an older answer when the page cannot read again', async () => {
  // The older answer can be from just before the save or from before someone else’s save.
  for (const older of [0, 1]) await outlives(older);
});
async function outlives(older) {
  let reads = 0,
    drawn;
  const saved = view({ version: 2 }, { destinations: [destination({ name: 'Saved' })] });
  const c = pages({
    $: () => ({ open: false }),
    render: () => (drawn = c.customerNotifications().data()),
    api: async (_path, method) => {
      if (method !== 'PUT') {
        if (++reads > 1) throw Error('Not now');
        return view({ version: 1 });
      }
      // A refresh from before the save arrives now, and someone removed the mail server.
      c.keepNotifications(
        'a:directory-a',
        view({ version: older, mailServer: { configured: false, sender: null } }),
      );
      return saved;
    },
  });
  customerPage(c, view({ version: 1 }));
  await c.saveNotificationSettings(
    c.customerNotifications(),
    view().config,
    new Map([['timezone', 'UTC']]),
  );
  assert.equal(drawn.config.destinations[0].name, 'Saved');
  assert.equal(runInContext('notificationMailServer.configured', c), false);
}

test('a test goes only to the destination that the page shows', async () => {
  const changed = (error) => Object.assign(Error(error), { code: 'NOTIFICATIONS_CHANGED' });
  for (const recipients of [undefined, ['new@example.test']]) {
    const asked = [],
      now = view(
        { version: 2, history: [row({ id: 'queued' })] },
        { timezone: 'UTC', ...(recipients && { destinations: [destination({ recipients })] }) },
      );
    const said = [];
    let drawn = 0;
    const c = pages({
      CSS: { escape: String },
      document: { querySelector: () => null },
      $: () => null,
      toast: (message) => said.push(message),
      render: () => drawn++,
      setTimeout: (done) => done(),
      api: async (_path, method, body) => {
        if (method === 'POST') {
          asked.push(body.version);
          if (body.version !== now.version) throw changed('Changed');
        }
        return now;
      },
    });
    customerPage(c, view({ version: 1 }));
    const target = c.customerNotifications(),
      sent = c.sendNotificationTest(target, destination());
    await sent;
    assert.match(said.join(), recipients ? /^“Operations” was changed.*no test was sent/ : /^$/);
    assert.deepEqual(asked, recipients ? [1] : [1, 2]);
    assert.equal(drawn, 1, 'the page shows the current settings');
    assert.equal(target.data().version, 2);
  }
});

test('a reader that is overtaken every time keeps the newest settings', async () => {
  let stored = view({ version: 0 }),
    reads = 0;
  const c = pages({
    api: async () => {
      stored = view({ version: ++reads * 10 });
      return view({ version: 1 });
    },
  });
  const read = await c.readNotifications({ path: '', data: () => stored });
  assert.deepEqual([reads, read.version], [3, 30]);
});

test('the result of a mail server test belongs to what was tested', async () => {
  const names = ['host', 'port', 'security', 'username', 'password', 'senderAddress', 'senderName'],
    field = Object.fromEntries(
      [...names, 'recipient'].map((name) => [name, { value: name, focus() {} }]),
    ),
    elements = {},
    answers = [];
  field.signIn = { checked: true };
  const form = Object.assign(formOf(field), { reportValidity: () => true });
  elements['#mail-server'] = form;
  elements['#mail-server-remove'] = { addEventListener() {} };
  const c = pages({
    document: {},
    modal() {},
    $: (selector) => (elements[selector] ??= {}),
    api: (_path, method) =>
      method
        ? new Promise((resolve) => answers.push(resolve))
        : Promise.resolve({ configured: false, destinations: [] }),
  });
  await c.openMailServer({ current: () => true });
  const test = elements['#mail-server-test'],
    result = elements['#mail-server-result'],
    accepted = { accepted: true, message: 'Accepted.' };
  let sent = test.onclick();
  field.host.value = 'other.test';
  form.oninput();
  assert.deepEqual([result.textContent, test.disabled], ['', false]);
  answers[0](accepted);
  await sent;
  assert.equal(result.textContent, '', 'the answer is about the earlier host');
  sent = test.onclick();
  answers[1](accepted);
  await sent;
  assert.equal(result.textContent, 'Accepted.');
  form.oninput();
  assert.equal(result.textContent, '');
});

test('a refused direct test returns focus to the customer test button', async () => {
  const body = {},
    button = {
      dataset: { notificationTest: 'ops' },
      addEventListener() {},
      focus() {
        document.activeElement = this;
      },
    };
  const document = {
    body,
    activeElement: button,
    querySelectorAll: (s) => (s === '[data-notification-test]' ? [button] : []),
    getElementById: (id) => (id === button.id ? button : null),
  };
  const c = pages({
    document,
    $: () => null,
    toast: () => {},
    render: () => {
      document.activeElement = body;
    },
    api: async (_path, method) => {
      if (method === 'POST')
        throw Object.assign(Error('Changed'), { code: 'NOTIFICATIONS_CHANGED' });
      return view(
        { version: 2 },
        { destinations: [destination({ recipients: ['new@example.test'] })] },
      );
    },
  });
  customerPage(c, view({ version: 1 }));
  c.bindNotifications();
  await c.sendNotificationTest(c.customerNotifications(), destination());
  assert.equal(document.activeElement, button);
});

test('a second direct test clears the earlier refusal before its result appears', async () => {
  const listeners = [],
    button = {
      dataset: { notificationTest: 'ops' },
      getAttribute: () => 'ops',
      addEventListener: (_name, fn) => listeners.push(fn),
    };
  const document = {
    querySelectorAll: (s) => (s === '[data-notification-test]' ? [button] : []),
    querySelector: () => null,
  };
  let live = view(
    { version: 2 },
    { destinations: [destination({ recipients: ['new@example.test'] })] },
  );
  const c = pages({
    document,
    $: () => null,
    CSS: { escape: String },
    perform: (fn) => fn(),
    setTimeout: (fn) => fn(),
    toast: (message) => (c.shownToast = { message, error: false }),
    dismissToast: () => (c.shownToast = null),
    render: () => c.bindNotifications(),
    api: async (_path, method, input) => {
      if (method === 'POST' && input.version !== live.version)
        throw Object.assign(Error('Changed'), { code: 'NOTIFICATIONS_CHANGED' });
      return live;
    },
  });
  customerPage(c, view({ version: 1 }));
  c.bindNotifications();
  const click = () => {
    for (const fn of listeners) fn();
    return button.onclick();
  };
  c.shownToast = null;
  await click();
  assert.match(c.shownToast.message, /no test was sent/);
  live = { ...live, history: [row({ id: 'accepted' })] };
  await click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(c.notificationsView(), /Test accepted/);
  assert.equal(c.shownToast, null);
});

for (const hub of [false, true])
  test('own rotation refreshes the destination and preserves drafts, hub ' + hub, async () => {
    const d = destination({ type: 'webhook', signingEnabled: true, revision: 'old' });
    const data = view({ version: 'before' }, { destinations: [d] });
    let live = view({ version: 'after' }, { destinations: [{ ...d, revision: 'new' }] });
    const c = pages({
      page: hub ? 'notification-hub' : 'notifications',
      perform: (fn) => fn(),
      confirmAction: async () => true,
      render() {},
      api: async (path, method, input) => {
        if (path.includes('rotate')) {
          assert.equal(input.version, 'before');
          return { signingSecret: 'fixture', version: 'after', revision: 'new' };
        }
        if (!method) return live;
        assert.equal(input.version, 'after');
        if (method === 'PUT') {
          assert.equal(input.destinations[0].revision, 'new');
          live = view({ version: 'edited' }, { destinations: input.destinations });
        }
        return live;
      },
    });
    c.showNotificationSigningSecrets = () => {};
    if (hub) hubPage(c, data);
    else customerPage(c, data);
    const target = hub ? c.hubNotifications() : c.customerNotifications();
    runInContext(
      'notificationDrafts.set(' + JSON.stringify(target.key) + ", {rules:{timezone:'UTC'}})",
      c,
    );
    await c.rotateNotificationSecret(target, d);
    assert.equal(target.data().version, 'after');
    assert.equal(target.data().config.destinations[0].revision, 'new');
    assert.equal(runInContext('notificationDrafts.values().next().value.rules.timezone', c), 'UTC');
    assert.ok(await c.requestNotificationTest(target, target.data().config.destinations[0]));
    const edit = () =>
      c.saveNotificationSettings(
        target,
        target.data().config,
        new Map([['destination:ops', { ...target.data().config.destinations[0], name: 'Edited' }]]),
      );
    assert.ok(await edit());
    live = view({ version: 'other' }, { destinations: [{ ...d, revision: 'other' }] });
    await assert.rejects(edit(), /Someone else also changed/);
  });
test('direct test keeps unrelated status and removes queued refusals', () => {
  const clicks = [],
    button = { dataset: { notificationTest: 'ops' }, addEventListener: (_, fn) => clicks.push(fn) };
  const c = pages({
    document: { querySelectorAll: (s) => (s === '[data-notification-test]' ? [button] : []) },
    $: () => null,
    shownToast: { message: 'Notification settings saved.', error: false },
    queuedToasts: [
      {
        message:
          '“Operations” was changed in the meantime, so no test was sent. The page shows the current settings now.',
        error: false,
      },
    ],
    dismissToast: () => (c.shownToast = null),
  });
  customerPage(c, view());
  c.bindNotifications();
  clicks.forEach((fn) => fn());
  assert.equal(c.shownToast?.message, 'Notification settings saved.');
  assert.equal(c.queuedToasts.length, 0);
});
test('direct test returns focus to edit when the destination was switched off', async () => {
  const body = {},
    button = { dataset: { notificationTest: 'ops' }, addEventListener() {} },
    edit = {
      focus() {
        document.activeElement = this;
      },
    };
  const document = {
    activeElement: button,
    body,
    querySelectorAll: (s) => (s === '[data-notification-test]' ? [button] : []),
    getElementById: (id) => (id === 'notification-edit-ops' ? edit : null),
    querySelector: () => edit,
  };
  const c = pages({
    document,
    CSS: { escape: String },
    $: () => null,
    toast() {},
    render() {
      document.activeElement = body;
    },
    api: async (_, method) => {
      if (method === 'POST') throw Object.assign(Error(), { code: 'NOTIFICATIONS_CHANGED' });
      return view({ version: 2 }, { destinations: [destination({ enabled: false })] });
    },
  });
  customerPage(c, view({ version: 1 }));
  c.bindNotifications();
  await c.sendNotificationTest(c.customerNotifications(), destination());
  assert.equal(document.activeElement, edit);
});

for (const changed of [true, false])
  test('rotation rechecks the destination after a conflict: ' + changed, async () => {
    const d = destination({ type: 'webhook', signingEnabled: true, revision: 'old' });
    const live = view(
      { version: 'other' },
      { timezone: 'UTC', destinations: [{ ...d, revision: changed ? 'different' : 'old' }] },
    );
    const posts = [],
      messages = [];
    const c = pages({
      perform: (fn) => fn(),
      confirmAction: async () => true,
      render() {},
      toast: (m) => messages.push(m),
      api: async (path, method, input) => {
        if (!method) return live;
        posts.push(input.version);
        if (input.version !== 'other')
          throw Object.assign(Error('Changed'), { code: 'NOTIFICATIONS_CHANGED' });
        return { signingSecret: 'fixture', version: 'rotated', revision: 'new' };
      },
    });
    c.showNotificationSigningSecrets = () => messages.push('rotated');
    customerPage(c, view({ version: 'before' }, { destinations: [d] }));
    const target = c.customerNotifications();
    await c.rotateNotificationSecret(target, d);
    assert.deepEqual(posts, changed ? ['before'] : ['before', 'other']);
    assert.equal(target.data().version, changed ? 'other' : 'rotated');
    assert.equal(target.data().config.timezone, 'UTC');
    assert.match(messages.join(), changed ? /changed/i : /rotated/);
  });

test('removed destination returns focus to list heading', async () => {
  const button = { dataset: { notificationTest: 'ops' } },
    heading = {
      focus() {
        document.activeElement = this;
      },
    };
  const document = {
    body: {},
    activeElement: button,
    getElementById: () => null,
    querySelector: (s) =>
      s === '.notification-destinations'
        ? { closest: () => ({ querySelector: () => heading }) }
        : null,
  };
  const c = pages({ document, CSS: { escape: String } });
  customerPage(c, view());
  c.customerNotifications().store(view({}, { destinations: [destination({ id: 'two' })] }));
  document.activeElement = document.body;
  await Promise.resolve();
  assert.equal(document.activeElement, heading);
});
test('held history omits past retry time', () => {
  const c = pages();
  const html = customerPage(
    c,
    view({
      history: [
        row({ status: 'pending', nextAttemptAt: undefined, detail: 'Updates are paused.' }),
      ],
    }),
  );
  assert.match(html, /Updates are paused/);
  assert.doesNotMatch(html, /Next attempt|Trying again/);
});

test('lost rotation response explains the uncertain result without replaying it', async () => {
  const d = destination({ type: 'webhook', signingEnabled: true, revision: 'old' });
  let calls = 0;
  const c = pages({
    perform: (fn) => fn(),
    confirmAction: async () => true,
    render() {},
    api: async (_, method) => {
      if (!method)
        return view({ version: 'updated' }, { destinations: [{ ...d, revision: 'new' }] });
      calls++;
      throw new TypeError('Failed to fetch');
    },
  });
  customerPage(c, view({ version: 'before' }, { destinations: [d] }));
  await assert.rejects(
    c.rotateNotificationSecret(c.customerNotifications(), d),
    /unknown whether.*changed.*Rotate again.*valid/i,
  );
  assert.equal(calls, 1);
  assert.equal(c.customerNotifications().data().version, 'updated');
});
