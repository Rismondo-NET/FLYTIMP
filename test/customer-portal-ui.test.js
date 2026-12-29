import { browserReportLanding, browserSource, consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { customerReportFixture } from './customer-reports-fixture.js';

function portalTimezoneFixture(nodes) {
  nodes['portal-timezone'] = {};
  nodes['portal-customer-field'] = {};
  const period = nodes['portal-period'];
  const value = period.elements.timezone;
  const control = { addEventListener() {} };
  const picker = {
    querySelector: (selector) => (selector === '[name="timezone"]' ? value : control),
  };
  period.querySelector = () => picker;
}

test('classic portal uses the shared report renderer without console globals', async (t) => {
  const f = customerReportFixture();
  t.after(f.close);
  const report = f.service.report('lab');
  report.brand = '<Unsafe brand>';
  const nodes = Object.fromEntries(
    [
      'portal-status',
      'portal-report',
      'portal-report-landing',
      'portal-customer',
      'portal-period',
      'portal-logout',
    ].map((id) => [
      id,
      {
        textContent: '',
        innerHTML: '',
        value: '',
        dataset: {},
        replaceChildren() {
          this.innerHTML = '';
        },
      },
    ]),
  );
  nodes['portal-period'].elements = Object.fromEntries(
    ['startDate', 'endDate', 'timezone'].map((key) => [key, { value: '' }]),
  );
  portalTimezoneFixture(nodes);
  const requests = [];
  let responseError = false;
  const context = {
    document: { querySelector: (selector) => nodes[selector.slice(1)] },
    location: { replace: () => assert.fail('Authenticated fixture unexpectedly redirected') },
    URLSearchParams,
    takeNotificationNavigation: () => null,
    fetch: async (path) => {
      requests.push(path);
      const data =
        path === '/api/session'
          ? { csrf: 'fixture-token' }
          : path === '/api/tenants'
            ? [{ id: 'lab', name: '<Customer>' }]
            : responseError
              ? { error: 'Fixture report unavailable' }
              : { report, reports: [] };
      return { status: responseError ? 503 : 200, ok: !responseError, json: async () => data };
    },
  };
  runInNewContext(
    consoleFormatSource +
      browserSource('notifications-ui.js') +
      browserSource('customer-reports-ui.js'),
    context,
  );
  runInNewContext(browserSource('customer-portal.js'), context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.esc, undefined);
  assert.equal(context.$, undefined);
  assert.match(nodes['portal-report'].innerHTML, /&lt;Unsafe brand&gt;/);
  assert.match(nodes['portal-status'].textContent, /Read-only report/);
  assert.equal(nodes['portal-period'].elements.timezone.value, report.period.timezone);
  assert.equal(nodes['portal-customer-field'].hidden, true);
  assert.deepEqual(requests, ['/api/session', '/api/tenants', '/api/tenants/lab/customer-reports']);
  responseError = true;
  nodes['portal-customer'].onchange({ target: { value: 'lab' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes['portal-status'].textContent, 'Fixture report unavailable');
});

test('portal restores a scheduled report after sign-in and renders the saved period', async (t) => {
  const f = customerReportFixture();
  t.after(f.close);
  const saved = f.service.create(
    'lab',
    f.service.defaultPeriod('lab'),
    'scheduler',
    'weekly:2026-09-07',
  );
  const landing = browserReportLanding();
  const nodes = {
    'portal-status': {},
    'portal-report': { replaceChildren() {} },
    'portal-report-landing': landing.root,
    'portal-customer': {},
    'portal-period': {
      elements: Object.fromEntries(Object.keys(saved.period).map((key) => [key, {}])),
    },
    'portal-logout': {},
  };
  portalTimezoneFixture(nodes);
  const requests = [],
    downloads = [],
    cache = new Map();
  const path = `/api/tenants/lab/customer-reports/${saved.id}/artifact/pdf`;
  const context = {
    document: {
      querySelector: (selector) => nodes[selector.slice(1)],
      createElement: () => ({
        click() {
          downloads.push(this.download);
        },
        remove() {},
      }),
    },
    location: new URL(
      `https://console.example/?customer=lab&notification=1&report=${saved.id}#customer-reports`,
    ),
    URLSearchParams,
    URL: class extends URL {
      static createObjectURL() {
        return 'blob:fixture';
      }
      static revokeObjectURL() {}
    },
    Date: class extends Date {
      static now() {
        return f.now();
      }
    },
    setTimeout: () => {},
    sessionStorage: {
      getItem: (key) => cache.get(key),
      setItem: (key, value) => cache.set(key, value),
      removeItem: (key) => cache.delete(key),
    },
    fetch: async (url, options) => {
      requests.push(url);
      if (url === path) {
        assert.equal(options.credentials, 'same-origin');
        return {
          ok: true,
          headers: { get: () => 'application/pdf' },
          blob: async () => new Blob(['fixture PDF']),
        };
      }
      const data = {
        '/api/session': { csrf: 'fixture-token' },
        '/api/tenants': [
          { id: 'other', name: 'Other workspace' },
          { id: 'lab', name: 'Linked workspace' },
        ],
        '/api/tenants/lab/customer-reports': { report: f.service.report('lab'), reports: [saved] },
      };
      assert.ok(Object.hasOwn(data, url), url);
      return { ok: true, json: async () => data[url] };
    },
  };
  runInNewContext(
    consoleFormatSource +
      browserSource('notifications-ui.js') +
      browserSource('notification-navigation.js') +
      browserSource('customer-reports-ui.js'),
    context,
  );
  context.location = new URL('https://console.example/customer-portal.html');
  runInNewContext(browserSource('customer-portal.js'), context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes['portal-customer'].value, 'lab');
  assert.equal(nodes['portal-customer-field'].hidden, false);
  assert.doesNotMatch(nodes['portal-report'].innerHTML, new RegExp('Report ' + saved.id));
  assert.deepEqual(requests, [
    '/api/session',
    '/api/tenants',
    path,
    '/api/tenants/lab/customer-reports',
  ]);
  assert.equal(landing.root.dataset.reportId, saved.id);
  assert.equal(landing.period.hidden, false);
  assert.match(
    landing.period.textContent,
    new RegExp(saved.period.startDate + ' to ' + saved.period.endDate),
  );
  assert.deepEqual(downloads, [`patch-report-${saved.id}.pdf`]);
});
