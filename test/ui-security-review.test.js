import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { parseNvd } from '../server/risk-insight.js';
import { consoleFormatSource, browserDeclarations } from './browser-source.js';
const read = (file) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
function context() {
  const c = vm.createContext({});
  vm.runInContext(consoleFormatSource, c);
  vm.runInContext(browserDeclarations(read('app.js'), ['esc', 'button', 'title', 'empty']), c);
  return c;
}
test('shared UI helpers escape text and explicitly preserve actions HTML', () => {
  const c = context();
  for (const expression of [
    "button('<b>&','x')",
    "title('<b>&','<b>&','<b>&','<button>Action</button>')",
    "empty('<b>&','<b>&')",
  ]) {
    const html = vm.runInContext(expression, c);
    assert.match(html, /&lt;b&gt;&amp;/);
    assert.doesNotMatch(html, /<b>/);
    if (expression.startsWith('title')) assert.match(html, /<button>Action<\/button>/);
  }
});
test('main view helper callers escape customer, provider and stage names exactly once', () => {
  const c = context();
  Object.assign(c, {
    currentUser: { role: 'admin' },
    tenants: [],
    tenantId: 'a',
    state: { tenant: { name: 'A & <B>' }, recipe: [], job: [], publication: [], subscription: [] },
    isMsp: () => false,
  });
  for (const file of ['home-ui.js', 'ring-ui.js', 'readiness-ui.js'])
    vm.runInContext(read(file), c);
  vm.runInContext("statusLine=()=>'';homeFigures=()=>'';attentionItemsMarkup=()=>''", c);
  assert.match(c.homeView(), /What needs attention in A &amp; &lt;B&gt;/);
  const html = c.ringApprovalMarkup(
    {
      id: 'r',
      status: 'active',
      rings: [{ name: 'A & <B>', requireApproval: true, status: 'pending' }],
    },
    0,
  );
  assert.match(html, /Approve A &amp; &lt;B&gt;/);
  assert.doesNotMatch(html, /&amp;(amp|lt);/);
  c.curatedApps = [];
  const source = read('readiness-ui.js');
  assert.doesNotMatch(source, /button\(\s*'Inspect '\s*\+\s*esc\(/);
});
test('CVSS scores accept only finite numbers in the inclusive range zero to ten', () => {
  for (const score of [0, 10, 9.8, -1, 11, NaN, Infinity, '9.8', '<img src=x>', null]) {
    const feed = {
      vulnerabilities: [
        {
          cve: {
            id: 'test',
            metrics: { cvssMetricV31: [{ cvssData: { baseScore: score } }] },
            configurations: [
              {
                nodes: [
                  { cpeMatch: [{ vulnerable: true, criteria: 'cpe:2.3:a:v:p:*:*:*:*:*:*:*:*' }] },
                ],
              },
            ],
          },
        },
      ],
    };
    assert.equal(
      parseNvd(feed, 'cpe:2.3:a:v:p')[0].score,
      typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 10
        ? score
        : null,
    );
  }
});
test('risk summary and expanded CVEs cannot render stored score markup', () => {
  const c = context();
  Object.assign(c, { currentUser: { role: 'viewer' } });
  vm.runInContext(read('risk-ui.js'), c);
  const html = c.riskFindingsMarkup([
    {
      exploited: [],
      cves: [{ id: 'CVE-test', score: '<img src=x onerror=bad>' }],
      sources: [],
      application: 'App',
    },
  ]);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /CVSS/);
});
test('local login leaves username empty and retains username autocomplete', () => {
  const c = context();
  vm.runInContext(read('auth-ui.js'), c);
  const html = c.loginMethodsMarkup({ local: true, providers: [] });
  assert.match(html, /name="username"[^>]*autocomplete="username"/);
  assert.doesNotMatch(html, /name="username"[^>]*value="admin"/);
});
test('customer portal logout and 401 already replace the document', async () => {
  for (const expired of [false, true]) {
    const nodes = new Map(),
      redirects = [],
      c = vm.createContext({});
    Object.assign(c, {
      location: { replace: (url) => redirects.push(url) },
      document: {
        querySelector: (s) => {
          if (!nodes.has(s)) nodes.set(s, {});
          return nodes.get(s);
        },
      },
      takeNotificationNavigation: () => null,
      timezonePicker: () => '',
      bindTimezonePicker: () => () => {},
      fetch: async (url) => ({
        status: expired ? 401 : 200,
        ok: !expired,
        json: async () => (url.endsWith('/tenants') ? [] : { csrf: 'token' }),
      }),
    });
    vm.runInContext(read('customer-portal.js'), c);
    await new Promise((r) => setImmediate(r));
    if (!expired) await nodes.get('#portal-logout').onclick();
    assert.ok(redirects.includes('/'));
  }
});
test('renewal UI names the hostname, requires confirmation, uses wide dialog and hides actions for non-admins', () => {
  const c = context(),
    nodes = new Map();
  Object.assign(c, {
    currentUser: { role: 'admin' },
    URL,
    setInterval() {},
    $: (s) => {
      if (!nodes.has(s)) nodes.set(s, { elements: {} });
      return nodes.get(s);
    },
    modal: (html, options) => {
      c.html = html;
      c.options = options;
    },
    closeModal() {},
  });
  vm.runInContext(read('https-ui.js'), c);
  vm.runInContext("httpsConfiguration={publicUrl:'https://console.example.com'}", c);
  c.httpsRenewalForm();
  assert.match(c.html, /console.example.com/);
  assert.match(c.html, /name="confirmHostname" required/);
  assert.equal(c.options.wide, true);
  c.html = '';
  c.currentUser.role = 'viewer';
  c.httpsRenewalForm();
  assert.equal(c.html, '');
  assert.doesNotMatch(c.httpsView(), /Renew certificate|Copy host/);
});
