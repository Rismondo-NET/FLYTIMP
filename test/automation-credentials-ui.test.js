import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { browserSource, consoleFormatSource } from './browser-source.js';
import { automationActions } from '../server/automation-identities.js';

const now = Date.parse('2026-12-28T12:00:00Z');
const page = (globals = {}) => {
  const context = vm.createContext({
    tenants: [{ id: 'lab', name: 'Lab <1>' }],
    tenantId: 'lab',
    location: { hash: '#automation-api' },
    isMsp: () => true,
    empty: (title) => title,
    agoPhrase: () => '5 min ago',
    esc: (value) =>
      String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;'),
    URLSearchParams,
    ...globals,
  });
  vm.runInContext(consoleFormatSource + browserSource('automation-ui.js'), context);
  return context;
};
const plain = (value) => JSON.parse(JSON.stringify(value));
const identity = (fields) => ({
  id: 'one',
  name: 'Pipeline',
  customers: [{ tenantId: 'lab' }],
  actions: ['profiles:read', 'profiles:plan'],
  createdAt: '2026-12-01T00:00:00Z',
  expiresAt: '2027-12-01T00:00:00Z',
  lastUsedAt: null,
  ...fields,
});

test('every action the server knows has a place and a name in the form', () => {
  const c = page(),
    areas = plain(c.automationAreasOf([...automationActions]));
  // The form offers this list without asking the server.
  assert.deepEqual(
    [...vm.runInContext('automationAreas.flatMap((area) => Object.keys(area.actions))', c)].sort(),
    [...automationActions].sort(),
  );
  assert.equal(
    areas.some((area) => area.name === 'Other'),
    false,
  );
  assert.deepEqual(
    areas.flatMap((area) => Object.keys(area.actions)).sort(),
    [...automationActions].sort(),
  );
  // A newer server may offer more than this page knows. It stays selectable.
  assert.deepEqual(plain(page().automationAreasOf(['secrets:read'])), [
    { name: 'Other', note: '', actions: { 'secrets:read': 'Read secrets' } },
  ]);
});

test('a purpose is named only when it grants exactly the chosen actions', () => {
  const c = page();
  const certificate = ['platform-certificate:write', 'platform-certificate:read'];
  assert.equal(c.automationPurposeOf([]), '');
  assert.equal(c.automationPurposeOf(certificate), 'certificate');
  assert.equal(c.automationPurposeOf([...certificate, 'jobs:read']), 'custom');
  assert.equal(c.automationPurposeOf(certificate.slice(1)), 'custom');
});

test('the expiry is a number of days, the end of a chosen day or never', () => {
  const c = page(),
    expiry = (fields) => c.automationExpiry(new Map(Object.entries(fields)), now);
  assert.equal(expiry({ expires: 'never' }), null);
  assert.equal(expiry({ expires: '30' }), '2027-01-27T12:00:00.000Z');
  assert.equal(
    expiry({ expires: 'date', expiryDate: '2027-02-01' }),
    new Date('2027-02-01T23:59:59').toISOString(),
  );
  for (const expiryDate of ['', '2026-12-01'])
    assert.throws(() => expiry({ expires: 'date', expiryDate }), /Choose the date/);
});

test('working credentials can be revoked, ended ones deleted', () => {
  const c = page();
  const html = c.automationCredentialsMarkup(
    [
      identity({ id: 'forever', name: 'Forever', expiresAt: null, lastUsedAt: 'x' }),
      identity({ id: 'soon', name: 'Soon', expiresAt: '2027-01-02T12:00:00Z' }),
      identity({ id: 'expired', name: 'Expired', expiresAt: '2026-12-20T00:00:00Z' }),
      identity({ id: 'revoked', name: '<Revoked>', revokedAt: '2026-12-10T00:00:00Z' }),
    ],
    now,
  );
  const ids = (name) => [...html.matchAll(new RegExp(`data-automation-${name}="(.*?)"`, 'g'))];
  assert.deepEqual(
    ids('revoke').map((m) => m[1]),
    ['forever', 'soon'],
  );
  assert.deepEqual(
    ids('delete').map((m) => m[1]),
    ['expired', 'revoked'],
  );
  assert.match(html, /<td data-sort-value="\d+">Never<\/td>/);
  assert.match(html, /5 min ago/);
  assert.match(html, /<small class="warning">in 5 days</);
  assert.match(html, /Revoked and expired \(2\)/);
  assert.match(html, /id="automation-delete-all"/);
  assert.match(html, /&lt;Revoked&gt;/);
  assert.match(html, /Application profiles<\/span> <small>Read, Plan<\/small>/);
  assert.match(c.automationCredentialsMarkup([], now), /No active credentials/);
});

test('open requests are listed with their customer and the credential that asks', () => {
  const c = page();
  vm.runInContext(
    `automationRequests = ${JSON.stringify([
      {
        id: 'plan',
        tenantId: 'lab',
        operation: 'builds',
        resourceName: '<App>',
        requestedBy: 'Pipeline',
        expiresAt: new Date(now + 12 * 60000).toISOString(),
      },
      {
        id: 'late',
        tenantId: 'lab',
        operation: 'builds',
        resourceName: 'Late',
        requestedBy: '',
        expiresAt: new Date(now - 1).toISOString(),
      },
    ])}`,
    c,
  );
  const html = c.automationRequestList(now);
  assert.match(html, /Build a package/);
  assert.match(html, /&lt;App&gt;/);
  assert.match(html, /Lab &lt;1&gt;<\/td><td>Pipeline<\/td>/);
  assert.match(html, /in 12 minutes/);
  assert.doesNotMatch(html, /Late|Try again/);
  assert.match(c.automationRequestList(now + 60000), /in 11 minutes/, 'the time runs');
  assert.match(c.automationRequestList(now + 3600000), /Nothing is waiting/);
  assert.doesNotMatch(c.automationRequestsMarkup(), /automation-lookup" open/);
  c.location.hash = '#automation-api?kind=builds&plan=abc';
  assert.match(c.automationRequestsMarkup(), /automation-lookup" open.*value="abc"/s);
});

test('a list that could not be read says so and can be read again', () => {
  const c = page();
  assert.match(c.automationRequestList(now), /Loading requests/);
  vm.runInContext(`automationRequestsError = 'The server is busy <1>'`, c);
  assert.match(
    c.automationRequestList(now),
    /could not be loaded: The server is busy &lt;1&gt; <button[^>]*>Try again/,
  );
  vm.runInContext('automationRequests = []', c);
  assert.match(c.automationRequestList(now), /may be out of date.*Nothing is waiting/s);
});

test('an unchanged list keeps its rows; only the time left changes', () => {
  let clock = now,
    drawn = 0;
  const list = {
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: (selector) => (selector.includes('time') ? cells : []),
    set innerHTML(html) {
      drawn++;
      cells = [...html.matchAll(/data-automation-time="(\w+)"/g)].map(([, id]) => ({
        dataset: { automationTime: id },
      }));
    },
  };
  let cells = [];
  const c = page({
    page: 'automation-api',
    Date: Object.assign(class extends Date {}, { now: () => clock }),
    document: { activeElement: null },
    $: (id) => (id === '#automation-request-list' ? list : null),
  });
  const show = (...minutes) => {
    const items = minutes.map((minute) => ({
      id: 'plan' + minute,
      tenantId: 'lab',
      operation: 'builds',
      resourceName: 'App',
      requestedBy: 'Pipeline',
      expiresAt: new Date(now + minute * 60000).toISOString(),
    }));
    vm.runInContext(`automationRequests = ${JSON.stringify(items)}`, c);
    c.refreshAutomationRequests();
  };
  show(12, 20);
  assert.equal(drawn, 1);
  clock += 60000;
  show(12, 20);
  assert.equal(drawn, 1);
  assert.deepEqual(
    cells.map((cell) => cell.textContent),
    ['in 11 minutes', 'in 19 minutes'],
  );
  show(12, 20, 25);
  assert.equal(drawn, 2);
  clock = now + 13 * 60000;
  show(12, 20, 25);
  assert.equal(drawn, 3, 'a request that expired leaves the list');
});

test('credentials that could not be read are offered again', async () => {
  const nodes = { '#automation-identity-status': {}, '#automation-identity-retry': {} },
    reported = [];
  let fails = true;
  const c = page({
    page: 'automation-api',
    startupGeneration: 1,
    $: (id) => nodes[id],
    render: () => {},
    perform: async (work) => work().catch((error) => reported.push(error.message)),
    api: async () => {
      if (fails) throw Error('The server is busy <1>');
      return { identities: [] };
    },
  });
  await c.perform(c.loadAutomationIdentities);
  assert.match(
    nodes['#automation-identity-status'].innerHTML,
    /could not be loaded: The server is busy &lt;1&gt;.*Try again/,
  );
  assert.deepEqual(reported, []);
  fails = false;
  await c.perform(c.loadAutomationIdentities);
  fails = true;
  // The list that is there stays; the caller reports the failed renewal.
  await c.perform(c.loadAutomationIdentities);
  assert.deepEqual(reported, ['The server is busy <1>']);
});

test('an older answer never replaces a newer list, and its failure stays silent', async () => {
  const reads = [];
  const c = page({
    page: 'automation-api',
    startupGeneration: 1,
    $: () => null,
    render: () => {},
    api: () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
  });
  const names = () => vm.runInContext('automationIdentityData?.identities.join()', c),
    loads = [1, 2, 3].map(() => c.loadAutomationIdentities());
  reads[2].resolve({ identities: ['old', 'created'] });
  await loads[2];
  assert.equal(names(), 'old,created');
  reads[0].resolve({ identities: ['old'] });
  reads[1].reject(Error('The server is busy'));
  await Promise.all(loads);
  assert.equal(names(), 'old,created');
});

test('a list that becomes empty under the keyboard keeps looking for new requests', async () => {
  const header = { dataset: {}, closest: () => ({ cellIndex: 3 }) },
    planned = [];
  const list = {
    contains: (node) => node === header,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const c = page({
    page: 'automation-api',
    startupGeneration: 1,
    document: { activeElement: header },
    $: (id) => (id === '#automation-request-list' ? list : null),
    setTimeout: (work, wait) => planned.push(wait),
    api: async () => ({ items: [] }),
  });
  await c.loadAutomationRequests();
  assert.match(list.innerHTML, /Nothing is waiting/);
  assert.deepEqual(planned, [20000]);
});

test('actions for the whole installation are named beside the chosen customers', () => {
  const c = page(),
    scope = (fields) => c.automationScopeCell(identity(fields));
  assert.equal(scope({}), '<td>Lab &lt;1&gt;</td>');
  const mixed = ['profiles:read', 'platform:read', 'platform-certificate:write'];
  const named = 'FLYTIMP updates and HTTPS certificate: whole installation';
  assert.equal(scope({ actions: mixed }), `<td>Lab &lt;1&gt;<small>${named}</small></td>`);
  assert.equal(
    scope({ actions: mixed, customers: [], customerScope: 'all' }),
    `<td>All customers<small>${named}</small></td>`,
  );
  assert.equal(scope({ actions: ['platform:read'], customers: [] }), '<td>Whole installation</td>');
});

test('a request that nobody can approve gives the reason in place of the button', () => {
  const c = page(),
    plan = { status: 'planned', expiresAt: new Date(now + 60000).toISOString(), preview: {} };
  const markup = (fields) =>
    c.automationOperationMarkup({ ...plan, ...fields }, { name: 'Lab' }, 'builds', now);
  assert.match(markup({ requestedBy: 'Pipeline' }), /<dd>Pipeline<\/dd>.*Approve reviewed/s);
  const blocked = markup({ blocked: 'It no longer works.' });
  assert.match(blocked, /It no longer works\./);
  assert.doesNotMatch(blocked, /Approve reviewed|Requested by/);
});
