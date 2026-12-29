import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createContext, runInContext } from 'node:vm';
import { z } from 'zod';
import { readableError } from '../public/readable-errors.js';
import { createApplication } from '../server/index.js';
import { browserSource, browserStatement } from './browser-source.js';
import { tempDir } from './temp.js';

const id = '7f3c1111-2222-3333-4444-555566667777';
const intune = (said) =>
  JSON.stringify(
    {
      _version: 3,
      Message: `${said} - Operation ID (for customer support): ${id} - Activity ID: ${id} - Url: https://fef.example.test/Service?api-version=1`,
      CustomApiErrorPhrase: '',
      RetryAfter: null,
    },
    null,
    2,
  );
const issues = (schema, value) => JSON.stringify(schema.safeParse(value).error.issues, null, 2);
const machine = [
  [
    'Graph 403: Forbidden — Insufficient privileges to complete the operation.',
    'Microsoft Graph refused access: Insufficient privileges to complete the operation.',
  ],
  [
    'Graph 403: Forbidden — The tenant has no licence for this feature.',
    'Microsoft Graph refused access: The tenant has no licence for this feature.',
  ],
  [
    `Graph 403: Forbidden — The application ${id} needs Group.Read.All.`,
    `Microsoft Graph refused access: The application ${id} needs Group.Read.All.`,
  ],
  [
    'Graph 404: Request_ResourceNotFound — The group does not exist.',
    'Microsoft Graph could not find this item: The group does not exist.',
  ],
  [
    'Graph 409: Conflict — The request timed out',
    'Microsoft Graph reported a conflict: The request timed out.',
  ],
  [
    'Graph 412: PreconditionFailed — ',
    'Microsoft Graph refused the change because a condition for it was not met.',
  ],
  [
    'Graph 429: TooManyRequests — Too Many Requests',
    'Microsoft Graph is limiting requests. Try again in a few minutes.',
  ],
  [
    `Graph 400: BadRequest — ${intune('An error has occurred')}`,
    'Microsoft Intune refused this request.',
  ],
  [
    `Graph 400: BadRequest — ${intune(intune('The install command line is missing.'))}`,
    'Microsoft Intune refused this request: The install command line is missing.',
  ],
  [
    `App state unknown: Graph 503: UnknownError — ${intune('An error has occurred')}. Assignments unknown: Graph 401: x — y. Review it.`,
    'App state unknown: Microsoft Intune has a problem at the moment. Assignments unknown: Microsoft Graph did not accept the sign-in: y. Review it.',
  ],
  [
    `Graph 403: Forbidden — ${intune('Access denied').replace('?api-version=1', '?api-version=1. Ask your administrator to grant Group.Read.All.')}`,
    'Microsoft Intune refused access: Access denied. Ask your administrator to grant Group.Read.All.',
  ],
  [
    `Graph 403: Forbidden — ${intune('The app lacks access').replace(/ - Url: [^"]*/, ' - Document: contact the helpdesk.')}`,
    'Microsoft Intune refused access: The app lacks access - Document: contact the helpdesk.',
  ],
  [
    'Graph 429: TooManyRequests — Too Many Requests. Do not retry until tomorrow.',
    'Microsoft Graph is limiting requests. Do not retry until tomorrow.',
  ],
  [
    'Graph 503: ServiceUnavailable — The service is unavailable. Wait for the maintenance to end.',
    'Microsoft Graph has a problem at the moment. Wait for the maintenance to end.',
  ],
  [
    'Graph 429: TooManyRequests — Too Many Requests — do not retry until tomorrow.',
    'Microsoft Graph is limiting requests: Too Many Requests — do not retry until tomorrow.',
  ],
  [
    'Microsoft Graph throttling exceeded the request wait budget. The next check starts tomorrow.',
    'Microsoft Graph is limiting requests. The next check starts tomorrow.',
  ],
  [
    'Tenant authentication failed: invalid_client',
    'Microsoft did not accept the sign-in of FLYTIMP.',
  ],
  [
    'Upload failed. Tenant authentication failed: 503. Nothing was sent.',
    'Upload failed. Microsoft cannot check the sign-in at the moment. Nothing was sent.',
  ],
  [
    'Unable to retrieve certificate access token from IntuneWin32App',
    'FLYTIMP could not sign in with the certificate.',
  ],
  [
    'Graph returned non-JSON (502)',
    'Microsoft Graph has a problem at the moment. Try again in a few minutes.',
  ],
  [
    'Microsoft Graph exceeded the request budget.',
    'Microsoft Graph did not answer in time. Try again in a few minutes.',
  ],
  [
    'Cannot convert value "RateLimited" to type "System.Version". Error: "Version string portion was too short or too long."',
    'GitHub is limiting version checks from this server. Try again later.',
  ],
  [
    `Live state unknown: ${issues(z.object({ rings: z.array(z.string()).min(1), mode: z.enum(['a']) }), { rings: [], mode: 'x' })}. Review it.`,
    'Live state unknown: Rings must have at least 1 entry. Mode is not one of the available choices. Review it.',
  ],
];
const vendor = '[{"code":"NOT_FOUND","path":["device"],"message":"No device"}]';

test('machine texts become sentences, once', () => {
  for (const [text, sentence] of machine) {
    assert.equal(readableError(text), sentence);
    assert.equal(readableError(sentence), sentence);
  }
});
test('text that only resembles a failure stays as it is', () => {
  for (const text of [
    vendor,
    JSON.stringify(JSON.parse(vendor), null, 2),
    'Graph 403 while checking group assignments',
    'CN=Graph 400 Research, O=Graph 400 Research',
    'Codes: [{"code":1603}]',
    '[{"code":"custom"}] and {"message":"x"}',
    // Codes the validator uses too, without what it always writes for them.
    '[{"code":"invalid_type","path":["device"],"message":"Invalid device certificate - renew it"}]',
    '[{"code":"too_small","message":"Number must have a unit","path":["size"],"type":"number"}]',
    '[{"code":"too_small","minimum":1,"type":"number","inclusive":true,"path":[],"message":"Number must be greater than or equal to 1"}]',
    '[{"code":"invalid_string","validation":7,"path":["id"],"message":"Invalid"}]',
    '[{"code":["custom"],"path":["id"],"message":"Invalid input"}]',
    '[{"code":"invalid_enum_value","options":"a","received":"b","path":[],"message":"Invalid enum value. Expected \'a\', received \'b\'"}]',
    // One foreign entry makes the whole list foreign.
    JSON.stringify([
      { code: 'invalid_date', path: ['start'], message: 'Invalid date' },
      { code: 'NOT_FOUND', path: ['device'], message: 'No device' },
    ]),
    // The explanation says more than its message.
    `Graph 403: Forbidden — {"_version":3,"Message":"Access denied.","details":[{"message":"Grant Group.Read.All."}]}`,
    `Graph 403: Forbidden — {"_version":3,"Message":"An error has occurred","CustomApiErrorPhrase":"The tenant has no Intune licence."}`,
    `Graph 429: TooManyRequests — {"_version":3,"Message":"Too many requests","RetryAfter":3600}`,
    "Installer publisher mismatch. Signature is Valid; actual signer: 'CN=Graph 400: Research — Software, O=Org'; actual issuer: 'CN=Issuer'; expected pattern: 'CN=Expected'. Review the exact CN/O and issuer certificate identity.",
    'Installer exited with 1603.',
    `The app ${id} is not there.`,
    '',
  ])
    assert.equal(readableError(text), text);
});
test('nothing makes it fail', () => {
  for (const value of [undefined, null, 7, {}, []]) assert.equal(readableError(value), value);
  const named = () => {
    throw Error('no names');
  };
  assert.equal(readableError(`The app ${id} is gone.`, named), `The app ${id} is gone.`);
});
test('validation problems are read in every property order, compact and cut off', () => {
  const schema = z
    .object({
      groupId: z.string().uuid(),
      delayHours: z.number().max(5),
      names: z.array(z.string().max(2)),
      enabled: z.boolean(),
      host: z.string().regex(/^a/, 'Use a name that starts with a'),
      kind: z.literal('x'),
    })
    .strict();
  const list = JSON.parse(
    issues(schema, {
      groupId: 'x',
      delayHours: 9,
      names: ['long'],
      host: 'b',
      kind: 'y',
      other: 1,
    }),
  );
  const sentence =
    'Group id is not valid. Delay hours must be at most 5. Names, entry 1 must have at most 2 characters. Enabled is missing. Host: Use a name that starts with a. Kind is not one of the available choices. This value is not valid.';
  const turned = list.map((issue) => Object.fromEntries(Object.entries(issue).reverse()));
  for (const value of [list, turned])
    for (const text of [
      JSON.stringify(value),
      JSON.stringify(value, null, 2),
      JSON.stringify(value, null, 2).replace(/\s+/g, ' '),
    ])
      assert.equal(readableError(text), sentence);
  const text = JSON.stringify(list, null, 2);
  // Nothing in it proves yet that the validator wrote it.
  assert.equal(readableError(text.slice(0, 60)), text.slice(0, 60));
  assert.equal(readableError(text.slice(0, text.indexOf('too_big'))), 'Group id is not valid.');
});
test('a sentence somebody wrote for a complete validation problem stays', () => {
  const schema = z.object({
    age: z.number({ invalid_type_error: 'Invalid age - write digits' }),
    size: z.number().min(5, 'Number must have a unit'),
    count: z.number().int(),
  });
  assert.equal(
    readableError(issues(schema, { age: 'x', size: 1, count: 1.5 })),
    'Age: Invalid age - write digits. Size: Number must have a unit. Count must be a whole number.',
  );
});
test('an explanation behind the support numbers survives the cut of Overview', () => {
  const text = `Graph 403: Forbidden — {"_version":3,"Message":"Access denied - Operation ID (for customer support): ${id} - Activity ID: `,
    read = (rest) =>
      readableError(text + rest + '…').replace('Microsoft Intune refused access: ', '');
  assert.equal(
    read(id + '. Grant Group.Read.All. Contact your administrator'),
    'Access denied. Grant Group.Read.All. Contact your administrator…',
  );
  for (const rest of ['', id.slice(0, 1), id.slice(0, 20), id, id + ' - Url: https://fef.exam'])
    assert.equal(read(rest), 'Access denied…', rest);
});
test('a text cut off anywhere shows no support numbers', () => {
  const [text] = machine[8];
  for (let end = 'Graph 400: BadRequest —'.length; end < text.length; end++)
    assert.doesNotMatch(readableError(text.slice(0, end)), /Graph \d|\{|"|Operation|[0-9a-f]{8}-/);
});
/** The median of three first calls: one pause of the machine is not the code's time, a slow text is. */
function medianTime(...calls) {
  const times = calls.map((call) => {
    const started = performance.now();
    call();
    return performance.now() - started;
  });
  return times.sort((a, b) => a - b)[1];
}
test('long texts cost no time', () => {
  const failure = 'Graph 400: BadRequest — ';
  for (const text of [
    failure + 'a' + ' '.repeat(16_000) + 'b',
    '['.concat(' '.repeat(100_000)),
    '[ '.repeat(50_000),
    '[{"'.repeat(33_000),
    '[{"a":1}]'.repeat(11_000),
    failure.repeat(4_000),
    `${failure}{"message":"a${' '.repeat(100_000)}b"}`,
    `${failure}{"message":"${' - Operation'.repeat(9_000)}`,
    `${failure}{${'"message" '.repeat(10_000)}`,
    'Cannot convert value "RateLimited" to type "'.repeat(2_500),
  ]) {
    // Nothing is cached, and the end of the text differs each time.
    const calls = ['', '1', '2'].map((end) => () => readableError(text + end));
    assert.ok(medianTime(...calls) < 500, text.slice(0, 40));
  }
});

const [installId, updateId, financeId, groupId, twinId] = Array.from({ length: 5 }, randomUUID);
function consolePage(state) {
  const context = createContext({
    state,
    tenantId: state.tenant?.id,
    esc: (value) => String(value).replaceAll('<', '&lt;'),
  });
  runInContext("let csrf = '';" + browserSource('console-format.js'), context);
  context.readableError = readableError;
  return context;
}
const customer = {
  tenant: { id: 'a' },
  group: [
    { groupId: groupId.toUpperCase(), displayName: 'Pilot' },
    { groupId: twinId, displayName: 'Twin' },
    { groupId: randomUUID(), displayName: 'Twin' },
  ],
  recipe: [
    { id: 'r', name: 'PuTTY', profileName: 'Default' },
    { id: 'f', name: 'PuTTY', profileName: 'Finance' },
  ],
  publication: [
    { appId: installId, recipeId: 'r', version: '0.85' },
    { appId: updateId, recipeId: 'r', version: '0.85', updatesOnly: true },
    { appId: financeId, recipeId: 'f', version: '0.85' },
  ],
};
test('names replace the IDs of the loaded customer, and different failures read differently', () => {
  const { failureText } = consolePage(customer);
  const text = (appId) => `Intune app ${appId} has no assignment ${groupId}_1_0.`;
  assert.deepEqual(
    [installId, updateId, financeId].map((appId) => failureText(text(appId))),
    [
      'Intune app “PuTTY 0.85” has no assignment “Pilot” (1_0).',
      'Intune app “PuTTY 0.85 · update only” has no assignment “Pilot” (1_0).',
      'Intune app “PuTTY 0.85 · Finance” has no assignment “Pilot” (1_0).',
    ],
  );
  // Another assignment of the same group.
  assert.equal(failureText(`Assignment ${groupId}_2_0`), 'Assignment “Pilot” (2_0)');
  assert.equal(failureText(`Resource '${groupId}' is gone`), 'Resource “Pilot” is gone');
  // Two groups share this name, so it would not tell them apart.
  assert.equal(failureText(`Group ${twinId} is empty.`), `Group ${twinId} is empty.`);
  for (const other of ['b', '']) assert.equal(failureText(text(installId), other), text(installId));
});
test('names follow every change of the loaded data', () => {
  const state = structuredClone(customer);
  const context = consolePage(state);
  const shown = () => context.failureText(`${groupId} ${installId}`);
  assert.equal(shown(), '“Pilot” “PuTTY 0.85”');
  state.group = [{ groupId, displayName: 'Pilot two' }];
  assert.equal(shown(), '“Pilot two” “PuTTY 0.85”');
  state.recipe = [{ id: 'r', name: 'PuTTY suite' }];
  assert.equal(shown(), '“Pilot two” “PuTTY suite 0.85”');
  state.publication = [{ appId: installId, recipeId: 'r', version: '0.86' }];
  assert.equal(shown(), '“Pilot two” “PuTTY suite 0.86”');
  state.group.push({ groupId: twinId, displayName: 'Pilot two' });
  assert.equal(shown(), `${groupId} “PuTTY suite 0.86”`);
  context.state = { tenant: { id: 'b' } };
  assert.equal(shown(), `${groupId} ${installId}`);
});
test('the loaded data is read once for many failures, and not at all without an ID', () => {
  let reads = 0;
  const rows = (length, row) => {
    const list = Array.from({ length }, (_, index) => row(index));
    return new Proxy(list, {
      get(target, key) {
        if (key === Symbol.iterator || key === 'map' || key === 'find') reads++;
        return Reflect.get(target, key);
      },
    });
  };
  const ids = Array.from({ length: 1_000 }, randomUUID);
  const { failureText } = consolePage({
    tenant: { id: 'a' },
    group: rows(1_000, (index) => ({ groupId: ids[index], displayName: 'Group ' + index })),
    recipe: rows(1_000, (index) => ({ id: 'r' + index, name: 'App ' + index })),
    publication: rows(1_000, (index) => ({ appId: randomUUID(), recipeId: 'r' + index })),
  });
  failureText(machine[0][0]);
  assert.equal(reads, 0);
  for (const [index, id] of ids.entries())
    assert.equal(failureText(`Group ${id} is empty.`), `Group “Group ${index}” is empty.`);
  assert.equal(reads, 3);
  const calls = [1, 2, 3].map((group) => () => {
    const shown = failureText((ids[group] + ' ').repeat(2_702));
    assert.equal(shown, `“Group ${group}” `.repeat(2_702));
  });
  assert.ok(medianTime(...calls) < 250);
  assert.equal(reads, 3);
});
/** The console's own messages, requests and actions around one page. */
function messages({ confirm = '' } = {}) {
  const classes = new Set(),
    line = {},
    note = {
      hidden: true,
      classList: { contains: (name) => classes.has(name) },
      set className(value) {
        classes.clear();
        for (const name of value.split(' ')) classes.add(name);
      },
      querySelector: (selector) => (selector === 'span' ? line : {}),
      setAttribute() {},
      removeAttribute() {},
      matches: () => false,
    };
  const context = consolePage(structuredClone(customer));
  Object.assign(context, {
    $: () => note,
    toastTimer: 0,
    setTimeout: () => 0,
    clearTimeout() {},
    document: { body: { append() {} }, querySelectorAll: () => [] },
    trackRequest: () => () => {},
    showInstallationContextFailure: () => false,
    refresh: async () => {},
    fetch: async (url) => {
      if (url.includes(confirm || 'nothing')) return { ok: true, json: async () => ({ count: 2 }) };
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: `Group ${groupId} is gone from ${url}` }),
      };
    },
  });
  const app = browserSource('app.js');
  runInContext(
    app.slice(app.indexOf('const queuedToasts'), app.indexOf('/** @param {boolean} ready */')) +
      browserStatement(app, /^const api = /m) +
      browserStatement(app, /^const scoped = /m) +
      /^async function perform[^]*?^}/m.exec(app)[0] +
      /^function bindConsoleActions[^]*?^}/m.exec(app)[0] +
      'globalThis.queued = () => queuedToasts.map((entry) => entry.message);',
    context,
  );
  return {
    context,
    run: (code) => runInContext(code, context),
    seen: () => [note.hidden ? '' : line.textContent, ...context.queued()],
    close: () => context.dismissToast(),
    select(id) {
      context.tenantId = id;
      context.showWorkspaceState({ tenant: { id } });
    },
    // Holds the answers until the returned function is called.
    hold() {
      const answer = context.fetch;
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      context.fetch = (...request) => gate.then(() => answer(...request));
      return release;
    },
  };
}
test('a message about a customer leaves with that customer, a global one stays', async () => {
  const { context, run, seen, select } = messages();
  for (const path of ['/tenants/a/x', '/tenants/a/y', '/users'])
    await run(`perform(() => api('${path}'))`);
  context.toast('Publication reconciled.');
  context.toast('Account updated.', false, true);
  assert.deepEqual(seen(), [
    'Group “Pilot” is gone from /api/tenants/a/x',
    'Group “Pilot” is gone from /api/tenants/a/y',
    `Group ${groupId} is gone from /api/users`,
    'Publication reconciled.',
    'Account updated.',
  ]);
  // The same customer, read again.
  context.showWorkspaceState({ ...customer });
  assert.equal(seen().length, 5);
  select('b');
  assert.deepEqual(seen(), [`Group ${groupId} is gone from /api/users`, 'Account updated.']);
});
test('what an action reports after the customer was left is not shown', async () => {
  for (const [action, failed] of [
    ['test-connection', false],
    ['sync-groups', false],
    ['sync-groups', true],
  ]) {
    const page = messages({ confirm: failed ? '' : '/api/tenants' }),
      { context } = page;
    let refreshed = 0;
    context.refresh = async () => refreshed++;
    for (const name of ['Authentication', 'RiskActions', 'PermissionActions', 'ApplicationActions'])
      context['handle' + name] = async () => false;
    for (const name of ['handleMsp', 'handleLifecycle', 'handleReadiness'])
      context[name] = async () => false;
    const press = () => {
      const button = { dataset: { action } };
      context.bindConsoleActions({ querySelectorAll: () => [button] });
      return button.onclick();
    };
    await press();
    assert.notEqual(page.seen()[0], '', action);
    page.close();
    refreshed = 0;
    const release = page.hold(),
      late = press();
    await new Promise(setImmediate);
    page.select('b');
    release();
    await late;
    assert.deepEqual(page.seen(), [''], action);
    assert.equal(refreshed, 0, 'the next customer keeps what is half entered');
  }
  // A refusal of the page itself, after the request.
  const { context, run, seen, select, hold } = messages({ confirm: '/x' });
  const release = hold();
  const late = run("perform(async () => { await scoped('/x'); throw Error('Nothing to do.'); })");
  select('b');
  release();
  await late;
  assert.deepEqual(seen(), ['']);
  // Closing a message during a switch does not lose the ones behind it.
  for (const about of ['b', 'b', true]) context.toast('About ' + about, true, about);
  context.tenantId = 'a';
  context.dismissToast();
  assert.deepEqual(seen(), ['About b', 'About true']);
  select('a');
  assert.deepEqual(seen(), ['About true']);
});
test('the two report buttons open their dialog and do not draw the page again', async () => {
  const { context } = messages();
  const done = [];
  context.refresh = async () => done.push('refresh');
  context.customerReportSettings = async () => done.push('settings');
  context.customerReportException = async () => done.push('exclusion');
  for (const name of ['Authentication', 'RiskActions', 'PermissionActions', 'ApplicationActions'])
    context['handle' + name] = async () => false;
  for (const name of ['handleMsp', 'handleLifecycle', 'handleReadiness'])
    context[name] = async () => false;
  const buttons = ['report-config', 'report-exception'].map((action) => ({ dataset: { action } }));
  context.bindConsoleActions({ querySelectorAll: () => buttons });
  for (const button of buttons) await button.onclick();
  assert.deepEqual(done, ['settings', 'exclusion']);
});
test('a chosen time zone counts as an entry of its dialog', () => {
  const source = browserSource('app.js').match(/^function trackModalEdit\([^]*?^}/m)[0],
    context = createContext({ $: () => ({ open: true }) });
  runInContext('let modalDirty = false;' + source, context);
  const edited = (event, matches) => {
    runInContext('modalDirty = false', context);
    context.trackModalEdit({
      ...event,
      target: { matches, closest: (selector) => selector.startsWith('form') },
    });
    return runInContext('modalDirty', context);
  };
  const zone = (selector) => selector === '.timezone-picker input[type=hidden]';
  assert.equal(edited({ type: 'change', isTrusted: false }, zone), true);
  assert.equal(
    edited({ type: 'change', isTrusted: false }, () => false),
    false,
  );
});
test('a link out of the report settings asks about unsaved entries first', () => {
  const app = browserSource('app.js'),
    reports = browserSource('customer-reports-ui.js'),
    dialog = {
      open: true,
      close() {
        this.open = false;
      },
      setAttribute() {},
    },
    questions = [];
  let answer = false,
    stayed = 0;
  const context = createContext({
    $: (selector) => (selector === '#modal' ? dialog : {}),
    confirm: (question) => (questions.push(question), answer),
  });
  const part = (source, name) => source.match(new RegExp(`^function ${name}\\([^]*?^}`, 'm'))[0];
  runInContext(
    'let modalDirty = true, modalDismissHandler;' +
      ['closeModal', 'lockModal', 'dismissModal'].map((name) => part(app, name)).join('\n') +
      part(reports, 'leaveReportSettings'),
    context,
  );
  const follow = () => context.leaveReportSettings({ preventDefault: () => stayed++ });
  follow();
  assert.deepEqual([dialog.open, stayed, questions.length], [true, 1, 1]);
  answer = true;
  follow();
  assert.deepEqual([dialog.open, stayed, questions.length], [false, 1, 2]);
  assert.match(reports, /\(link\)\.onclick = leaveReportSettings;/);
});
test('an answer about the customer on screen is kept until another one has loaded', async () => {
  for (const loads of [false, true]) {
    const { context, run, seen, select, hold } = messages();
    const release = hold(),
      late = run("perform(() => scoped('/approve'))");
    context.tenantId = 'b';
    release();
    await late;
    if (loads) select('b');
    else context.tenantId = 'a';
    assert.deepEqual(seen(), [loads ? '' : 'Group “Pilot” is gone from /api/tenants/a/approve']);
  }
});
test('a request that gets no answer keeps its scope', async () => {
  const { context, run, seen, select } = messages();
  context.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  await run("perform(() => api('/catalogue/sync', 'POST'))");
  await run("perform(() => scoped('/x'))");
  assert.equal(seen().length, 2);
  select('b');
  assert.deepEqual(seen(), ['Failed to fetch']);
  context.fetch = async () => ({ ok: true, json: () => Promise.reject(new SyntaxError('Cut')) });
  await assert.rejects(run("api('/users')"), { message: 'Cut', about: true });
});
test('a switch that fails is reported to the customer who stays', async () => {
  const { context, run, seen } = messages();
  Object.assign(context, { page: 'overview', homeScope: 'customer', location: { hash: '' } });
  Object.assign(context, {
    $: ((original) => (selector) => (selector === '#toast' ? original() : {}))(context.$),
    localStorage: { setItem() {} },
    showPickerCustomer() {},
    syncConsoleRoute() {},
    render() {},
    refresh: () => run("scoped('/state')"),
  });
  const home = browserSource('home-ui.js');
  run(
    browserStatement(home, /^const rememberWorkspace = /m) +
      browserStatement(home, /^let pendingCustomerSwitch = /m) +
      /^async function loadCustomerWorkspace[^]*?^}/m.exec(home)[0],
  );
  await run("perform(() => loadCustomerWorkspace('b'))");
  assert.equal(context.tenantId, 'a');
  assert.deepEqual(seen(), [`Group ${groupId} is gone from /api/tenants/b/state`]);
});
test('the test of a sign-in provider belongs to its customer', async () => {
  const start = async (failed) => {
    const page = messages({ confirm: failed ? '' : '/test' }),
      { context } = page,
      form = { prepend() {}, open: true },
      reopened = [],
      dialogError = {};
    const target = { username: { value: 'u' }, password: { value: 'p' }, isConnected: true };
    Object.assign(context, {
      $: ((original) => (selector) => {
        if (selector === '#toast') return original();
        if (/^#auth-(provider-list|policy|settings)/.test(selector)) return null;
        if (selector !== '#auth-form-error') return form;
        return reopened.includes('p') ? dialogError : null;
      })(context.$),
      modal() {},
      closeModal: () => (reopened.push('closed'), (form.open = false)),
      showSetupAddress() {},
      AbortSignal,
    });
    page.run(browserSource('auth-ui.js') + 'authProviderForm = (id) => reopen(id);');
    context.reopen = (id) => reopened.push(id);
    page.run(
      "authSettings = { policy: {}, providers: [{ id: 'p', type: 'ldap', tenantId: 'a', ldap: {} }] }",
    );
    context.fetch = async (url) =>
      url.endsWith('/auth/settings')
        ? { ok: true, json: async () => ({ policy: {}, providers: [] }) }
        : failed
          ? {
              ok: false,
              status: 400,
              json: async () => ({ error: 'Refused (ACCESS_RULE_MISSING).' }),
            }
          : { ok: true, json: async () => ({ identity: { name: 'Ada', role: 'operator' } }) };
    await page.run("handleAuthentication('auth-test', 'p')");
    return {
      ...page,
      reopened,
      dialogError,
      submit: () => form.onsubmit({ preventDefault() {}, target }),
    };
  };
  for (const failed of [false, true]) {
    const page = await start(failed);
    await page.submit();
    for (let i = 0; i < 9; i++) await new Promise(setImmediate);
    // The refusal is about the form that opens again, so it stands in that form.
    assert.match(
      failed ? page.dialogError.textContent : page.seen()[0],
      failed ? /ACCESS_RULE_MISSING/ : /Ada · operator/,
    );
    assert.deepEqual(page.reopened, failed ? ['closed', 'p'] : ['closed']);
    page.select('b');
    assert.deepEqual(page.seen(), ['']);
    // The answer arrives after the switch: nothing of it reaches the other customer's page.
    const late = await start(failed),
      release = late.hold();
    late.submit();
    late.select('b');
    release();
    for (let i = 0; i < 9; i++) await new Promise(setImmediate);
    assert.deepEqual(late.seen(), ['']);
    assert.deepEqual(late.reopened, []);
    assert.equal(late.dialogError.textContent, undefined);
  }
});
test('an API failure is shown readable and keeps the exact answer', async () => {
  const context = consolePage(customer);
  const [text, sentence] = machine[0];
  context.fetch = async () => ({
    ok: false,
    status: 403,
    json: async () => ({ error: `${text} ${groupId}`, code: 'X', details: { reason: text } }),
  });
  context.trackRequest = () => () => {};
  context.AbortController = AbortController;
  runInContext(browserStatement(browserSource('app.js'), /^const api = /m), context);
  const refused = (path) =>
    runInContext(`api(${JSON.stringify(path)})`, context).then(assert.fail, (error) => error);
  const own = await refused('/tenants/a/groups');
  assert.equal(own.message, `${sentence} “Pilot”.`);
  assert.equal(own.original, `${text} ${groupId}`);
  assert.equal(own.details.reason, text);
  assert.equal((await refused('/tenants/b/groups')).message, `${sentence} ${groupId}.`);
});
test('Overview translates stored failures only, and offers the original', () => {
  const context = consolePage(customer);
  const home = browserSource('home-ui.js');
  for (const name of ['attentionFailureKinds', 'attentionFailure', 'attentionDetail'])
    runInContext(browserStatement(home, new RegExp(`^const ${name} = `, 'm')), context);
  runInContext(/^function attentionDetailMarkup[^]*?^}/m.exec(home)[0], context);
  const shown = (item) => {
    context.item = item;
    const html = context.attentionDetailMarkup(item, '');
    return [runInContext('attentionDetail(item)', context), html.slice(html.indexOf('</p>') + 4)];
  };
  const [text, sentence] = machine[1];
  const [said, original] = shown({ kind: 'job', customerId: 'a', detail: text });
  assert.equal(said, sentence);
  assert.match(original, /<summary>Original error text<\/summary><pre>Graph 403: Forbidden/);
  assert.deepEqual([...shown({ kind: 'job', detail: 'Exit code 1603.' })], ['Exit code 1603.', '']);
  assert.deepEqual([...shown({ kind: 'risk', detail: text })], [text, '']);
  // These mix the failure with names somebody typed.
  for (const item of [
    { id: 'campaign-wait:1', kind: 'campaign', detail: `Graph 400: x — y is waiting. ${text}` },
    { id: 'rollout-wait:1', kind: 'rollout', detail: `Waiting for Graph 400: x — y. ${text}` },
    { id: 'application-lock:1', kind: 'job', detail: 'Graph 400: x — y is locked by operator.' },
    { id: 'report-retention-hold', kind: 'status', detail: 'Profiles include Graph 400: x — y.' },
  ])
    assert.deepEqual([...shown(item)], [item.detail, '']);
});
test('a stage name in the line status stays as it was typed', () => {
  const context = consolePage({
    ...customer,
    tenant: { id: 'a', directoryId: 'd' },
    lineStatuses: { r: [{ purpose: 'install', state: 'held', reason: '' }] },
  });
  context.canOpenAttentionAction = () => false;
  runInContext(browserSource('application-page-ui.js'), context);
  const reason = `Stage ${groupId} is waiting for operator approval.`;
  context.state.lineStatuses.r[0].reason = reason;
  assert.ok(context.applicationLineStatusMarkup('r').includes(reason));
});
test('every stored failure in a list offers its own original text', async () => {
  const context = consolePage(customer);
  Object.assign(context, { date: String, consoleLabel: String, badge: String, button: () => '' });
  const [[text, sentence], [other]] = machine;
  const originals = (html) =>
    [...html.matchAll(/<summary>Original error text<\/summary><pre>([^<]*)<\/pre>/g)].map(
      (match) => match[1],
    );
  runInContext(browserSource('device-reporting-ui.js'), context);
  const runs = [text, other, 'Exit code 1603.'].map((message) => ({
    startedAt: 1,
    status: 'failed',
    error: { message },
  }));
  const reports = context.reportingScheduleFields({ runs, schedule: { lastError: runs[0].error } });
  assert.ok(reports.includes(sentence));
  assert.deepEqual(originals(reports), [text, text, other]);
  runInContext(browserSource('desired-configuration-ui.js'), context);
  const row = { key: 'app.x', status: 'unavailable', unavailable: other, owner: '', source: '' };
  const drift = context.desiredSnapshotMarkup({
    diff: [row],
    desired: { source: {} },
    live: { collectedAt: 1, unavailable: { assignments: { message: text } } },
  });
  assert.deepEqual(originals(drift), [text, other]);
  runInContext(browserSource('retention-recovery-ui.js'), context);
  let dialog = '';
  Object.assign(context, {
    tenantId: 'a',
    modalCheckpoint: () => () => true,
    retentionNumberField: () => '',
    retentionDialogFooter: () => '',
    api: async () => ({ policy: { source: 'customer' }, automation: { lastError: text } }),
    modal: (html) => {
      dialog = html;
      throw Error('shown');
    },
  });
  context.state.tenant.directoryId = 'd';
  await assert.rejects(context.intuneRetentionForm('r', {}), /shown/);
  assert.deepEqual(originals(dialog), [text]);
});

test('server answers carry the stored texts unchanged', async (t) => {
  const now = Date.parse('2026-12-01T10:00:00Z'),
    at = new Date(now).toISOString(),
    password = 'Readable errors password 2026';
  let failure;
  const { app, store } = createApplication({
    dataDir: tempDir('readable-errors-'),
    password,
    now: () => now,
    graph: {
      request: async () => {
        throw failure;
      },
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0] };
  const get = async (path) => (await fetch(base + path, { headers })).json();
  const [tenantId, recipeId, directoryId, appId, jobId] = Array.from({ length: 5 }, randomUUID);
  const own = { tenantId, directoryId, recipeId, createdAt: at, updatedAt: at };
  const details = { expectedCN: 'Graph 400 Research', reason: vendor };
  for (const error of [vendor, ...machine.map(([text]) => text.replaceAll('?api-version=1', ''))]) {
    const put = (kind, row) => store.put(kind, { ...own, ...row });
    store.put('tenant', {
      id: tenantId,
      name: 'Alpha',
      directoryId,
      clientId: randomUUID(),
      connectionStatus: 'error',
      connectionError: error,
      settings: {},
    });
    put('recipe', { id: recipeId, name: 'PuTTY', source: 'winget', retention: {} });
    put('publication', {
      id: 'p',
      appId,
      version: '1.0',
      configurationStatus: 'failed',
      configurationError: error,
    });
    put('job', {
      id: jobId,
      kind: 'publish',
      status: 'failed',
      error,
      details,
      finishedAt: at,
      payload: { recipeId, guidedId: 'f' },
    });
    put('deploymentFlow', { id: 'f', status: 'attention', jobs: [jobId], error });
    put('versionTransition', { id: 'v', status: 'cancelled', steps: [], error });
    put('customerPatchException', {
      id: 'x',
      owner: 'Operator',
      reason: 'Graph 403 while checking group assignments ' + error,
      expiresAt: new Date(now + 86_400_000).toISOString(),
    });
    const scope = '/tenants/' + tenantId;
    const [state, job, flow, transitions, attention, reports] = await Promise.all(
      [
        '/state',
        '/jobs/' + jobId,
        '/deployment-flows/f',
        '/version-transitions',
        '/attention',
        '/customer-reports/manage',
      ].map((path) => get(scope + path)),
    );
    assert.equal(state.tenant.connectionError, error);
    assert.equal(state.publication[0].configurationError, error);
    assert.equal(state.job[0].error, error);
    assert.equal(job.error, error);
    assert.deepEqual(job.details, details);
    assert.equal(flow.error, error);
    assert.ok(JSON.stringify(transitions).includes(JSON.stringify(error)));
    // This list puts a text on one line and shortens it, as before.
    const { detail } = attention.items.find((item) => item.kind === 'connection');
    assert.ok(error.replace(/\s+/g, ' ').startsWith(detail.replace(/…$/, '')), detail);
    assert.equal(
      reports.exceptions[0].reason,
      'Graph 403 while checking group assignments ' + error,
    );
    failure = Object.assign(Error(error), { status: 400 });
    assert.equal((await get(`${scope}/publications/p/report`)).error, error);
  }
});
