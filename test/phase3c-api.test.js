import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createApplication } from '../server/index.js';
import { digest } from '../server/security.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';

const time = Date.parse('2026-11-16T12:00:00Z');
const logoBase64 = readFileSync(new URL('../public/brand/icon-192.png', import.meta.url)).toString(
  'base64',
);

async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: time });
  const now = Date.now;
  const store = new Store(':memory:', { now });
  const alpha = store.put('tenant', {
    id: 'alpha',
    name: 'Northwind Alpha',
    tags: ['pilot'],
    automationTags: ['other'],
    directoryId: randomUUID(),
  });
  const bravo = store.put('tenant', {
    id: 'bravo',
    name: 'Northwind Bravo',
    tags: ['other'],
    directoryId: randomUUID(),
  });
  const graph = {
    request: async () => assert.fail('Fleet requests must use only stored evidence'),
    list: async () => assert.fail('Fleet requests must use only stored evidence'),
  };
  const app = createApplication({
    store,
    graph,
    now,
    riskOptions: { map: {}, fetch: async () => assert.fail('Unexpected feed request') },
    dataDir: tempDir('phase3c-'),
    password: 'Fixture password long enough',
  });
  store.remove('tenant', 'local');
  const server = app.app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  await new Promise((resolve) => server.once('listening', resolve));
  for (const [id, role, tenantIds, portalOnly] of [
    ['admin', 'admin', ['*'], false],
    ['operator', 'operator', ['alpha'], false],
    ['viewer', 'viewer', ['alpha'], false],
    ['portal', 'viewer', ['alpha'], true],
  ]) {
    store.put('user', { id, role, tenantIds, portalOnly });
    store.put('session', { id: digest(id), userId: id, csrf: id, expires: time + 3600000 });
  }
  async function api(path, { user = 'operator', method = 'GET', body, csrf = user } = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: {
        ...(user ? { cookie: `factory_session=${user}`, 'x-csrf-token': csrf } : {}),
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const type = response.headers.get('content-type');
    return {
      status: response.status,
      type,
      data: type?.includes('application/json')
        ? await response.json()
        : Buffer.from(await response.arrayBuffer()),
    };
  }
  return { ...app, api, alpha, bravo, store };
}

test('fleet routes enforce the session and scope, and the switcher uses customer tags', async (t) => {
  const { api } = await fixture(t);
  for (const path of [
    '/msp/customers',
    '/msp/fleet/risk',
    '/msp/fleet/software',
    '/msp/fleet/baselines',
    '/msp/fleet/baselines/no-such-set',
  ]) {
    assert.equal((await api(path, { user: null })).status, 401);
    assert.equal((await api(path, { user: 'portal' })).status, 403);
    if (path !== '/msp/customers') assert.equal((await api(path, { user: 'viewer' })).status, 403);
  }
  const search = '/msp/customers?search=northwind&limit=1';
  const scoped = await api(search);
  assert.equal(scoped.data.total, 1);
  assert.deepEqual(
    scoped.data.items.map((r) => r.id),
    ['alpha'],
  );
  assert.deepEqual((await api(search + '&tag=other')).data.items, []);
  assert.deepEqual((await api(search + '&tag=PILOT')).data.items[0].tags, ['pilot']);
  assert.equal((await api(search + '&offset=1', { user: 'admin' })).data.items[0].id, 'bravo');
  assert.equal((await api('/msp/customers?limit=101')).status, 400);
});

test('fleet software and risk combine cached observations within the caller’s scope', async (t) => {
  const { api, alpha, bravo, store, worker } = await fixture(t);
  const at = new Date(time).toISOString();
  for (const tenant of [alpha, bravo]) {
    const apps = ['1.0', '2.0'].map((version, i) => ({
      id: version,
      name: `Fixture Product ${version}`,
      publisher: 'Fixture Publisher',
      version,
      platform: 'Windows',
      architecture: null,
      deviceCount: (i + 1) * (tenant === alpha ? 4 : 20),
    }));
    store.put('softwareDiscoverySnapshot', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      checkedAt: at,
      apps,
    });
  }
  store.put('recipe', {
    id: randomUUID(),
    tenantId: 'alpha',
    name: 'Fixture Product',
    publisher: 'Fixture Publisher',
  });
  store.put('riskConfig', { id: 'global', enabled: true });
  const findings = t.mock.method(worker.riskInsight, 'findings', (tenantId) =>
    [4, 8].map((deviceCount) => ({
      key: 'fixture publisher|fixture product',
      application: 'Fixture Product',
      severity: tenantId === 'alpha' ? 'warning' : 'critical',
      deviceCount: tenantId === 'alpha' ? deviceCount : 5 * deviceCount,
      cves: [{ id: 'CVE-2026-12345', score: 8 }],
      exploited: tenantId === 'alpha' ? [] : [{ cve: 'CVE-2026-12345' }],
      support: tenantId === 'alpha' ? null : { ended: true },
      checkedAt: at,
    })),
  );
  const software = (await api('/msp/fleet/software')).data;
  assert.equal(software.total, 1);
  assert.equal(software.items[0].observationCount, 2);
  assert.equal(software.items[0].deviceCount, 8);
  assert.equal(software.items[0].managedCustomerCount, 1);
  assert.deepEqual(
    software.items[0].customers.map((r) => r.tenantId),
    ['alpha'],
  );
  const risk = (await api('/msp/fleet/risk')).data.items[0];
  assert.equal(risk.severity, 'warning');
  assert.equal(risk.deviceCount, 8);
  assert.equal(risk.kev, false);
  assert.equal(risk.eol, false);
  assert.deepEqual(
    risk.customers.map((r) => r.tenantId),
    ['alpha'],
  );
  await api('/msp/fleet/risk?limit=1');
  assert.equal(findings.mock.callCount(), 1);
  const all = (await api('/msp/fleet/risk', { user: 'admin' })).data.items[0];
  assert.equal(all.deviceCount, 48);
  assert.equal(all.kev, true);
  assert.equal(all.eol, true);
  assert.deepEqual(
    all.customers.map((r) => r.tenantId),
    ['alpha', 'bravo'],
  );
  assert.equal(findings.mock.callCount(), 2);
  store.put('softwareDiscoverySnapshot', {
    ...store.get('softwareDiscoverySnapshot', 'alpha', 'alpha'),
    directoryId: 'old-directory',
  });
  assert.deepEqual((await api('/msp/fleet/software')).data.items, []);
});

test('fleet projections stay warm across drilldowns for more than 24 visible customers', async (t) => {
  const { api, alpha, bravo, store, worker } = await fixture(t);
  const customers = [alpha, bravo];
  for (let i = 0; i < 40; i++) {
    const id = `fleet-${i}`;
    customers.push(store.put('tenant', { id, name: id, directoryId: randomUUID() }));
  }
  const checkedAt = new Date(time).toISOString();
  for (const { id, directoryId } of customers)
    store.put('softwareDiscoverySnapshot', {
      id,
      tenantId: id,
      directoryId,
      checkedAt,
      apps: [
        {
          id: 'sample',
          name: 'Fixture Product',
          publisher: 'Fixture Publisher',
          version: '1.0',
          platform: 'Windows',
          deviceCount: 2,
        },
      ],
    });
  store.put('riskConfig', { id: 'global', enabled: true });
  store.put('riskFeed', {
    id: 'eol:fixture-product',
    schemaVersion: 2,
    fetchedAt: checkedAt,
    cycles: [{ cycle: '1', eol: true }],
  });
  worker.riskInsight.saveGlobalMapping(
    {
      key: 'fixture publisher|fixture product',
      identity: { label: 'Fixture Product', eol: 'fixture-product' },
      expectedUpdatedAt: null,
      confirm: true,
    },
    'admin',
  );
  const softwareReads = t.mock.method(worker.softwareDiscovery, 'fleetObservations');
  const riskReads = t.mock.method(worker.riskInsight, 'findings');
  const read = (path) => api(`/msp/fleet/${path}`, { user: 'admin' });
  const software = (await read('software')).data.items[0];
  const risk = (await read('risk')).data.items[0];
  assert.equal(software.customerCount, customers.length);
  assert.equal(risk.customerCount, customers.length);
  const page = (row) =>
    `?key=${encodeURIComponent(row.key)}&customerOffset=${row.nextCustomerOffset}`;
  assert.equal((await read('software' + page(software))).data.items[0].customers.length, 20);
  assert.equal((await read('risk' + page(risk))).data.items[0].customers.length, 20);
  assert.equal(softwareReads.mock.callCount(), customers.length);
  assert.equal(riskReads.mock.callCount(), customers.length);

  store.put('tenant', { ...alpha, name: 'Renamed customer' });
  const refreshed = (await read('software')).data.items[0];
  assert.equal(refreshed.customerCount, customers.length);
  assert.equal(softwareReads.mock.callCount(), customers.length + 1);
  store.put('authPolicy', {
    ...store.get('authPolicy', 'console'),
    id: 'console',
    publicUrl: 'https://console.example',
  });
  assert.deepEqual((await read('software')).data.items[0], refreshed);
  assert.equal(softwareReads.mock.callCount(), customers.length + 1);
});

test('fleet risk refreshes within a minute after feeds, mappings, inventory or directory change', async (t) => {
  const { api, alpha, store, worker } = await fixture(t);
  const checkedAt = new Date(time).toISOString();
  const key = 'fixture publisher|fixture product';
  const inventory = (version, directoryId = alpha.directoryId) => {
    store.put('inventory', {
      id: alpha.id,
      tenantId: alpha.id,
      directoryId,
      checkedAt,
      apps: [{ name: 'Fixture Product', publisher: 'Fixture Publisher', version }],
    });
  };
  const feed = (product, eol) =>
    store.put('riskFeed', {
      id: `eol:${product}`,
      schemaVersion: 2,
      fetchedAt: checkedAt,
      cycles: [{ cycle: '1', eol }],
    });
  feed('shared-product', true);
  feed('customer-product', true);
  inventory('1.0');
  store.put('riskConfig', { id: 'global', enabled: true });
  const read = async () => (await api('/msp/fleet/risk')).data.items.map((row) => row.name);
  assert.deepEqual(await read(), []);
  worker.riskInsight.saveGlobalMapping(
    {
      key,
      identity: { label: 'Shared product', eol: 'shared-product' },
      expectedUpdatedAt: null,
      confirm: true,
    },
    'admin',
  );
  assert.deepEqual(await read(), ['Shared product']);
  feed('shared-product', false);
  assert.deepEqual(await read(), []);
  worker.riskInsight.saveMapping(
    alpha,
    {
      key,
      identity: { label: 'Customer product', eol: 'customer-product' },
      expectedUpdatedAt: null,
      expectedDirectoryId: alpha.directoryId,
      confirm: true,
    },
    'operator',
  );
  assert.deepEqual(await read(), ['Customer product']);
  inventory('2.0');
  assert.deepEqual(await read(), []);
  inventory('1.0');
  assert.deepEqual(await read(), ['Customer product']);
  const newDirectory = randomUUID();
  store.put('tenant', { ...alpha, directoryId: newDirectory });
  assert.deepEqual(await read(), []);
  inventory('1.0', newDirectory);
  assert.deepEqual(await read(), []);
  assert.equal(Date.now(), time);
});

test('fleet baseline pages report enrolled revisions and missing entries only for visible customers', async (t) => {
  const { api, alpha, store, worker } = await fixture(t);
  const service = worker.mspManagement;
  const set = store.all('appSet')[0];
  const revision = service.revision('appSet', set.id, set.revision);
  for (const entry of revision.entries)
    store.put('enrollment', {
      id: `${alpha.id}:${set.id}:${entry.entryId}`,
      tenantId: alpha.id,
      appSetId: set.id,
      entryId: entry.entryId,
      appSetRevision: set.revision,
      appliedConfigurationRevision: entry.libraryRevision,
    });
  const path = '/msp/fleet/baselines/' + set.id;
  const result = (await api(path)).data;
  assert.deepEqual(
    result.items.map((r) => [r.tenantId, r.status]),
    [['alpha', 'current']],
  );
  const all = (await api(path, { user: 'admin' })).data.items;
  assert.deepEqual(
    all.map((r) => [r.tenantId, r.status]),
    [
      ['alpha', 'current'],
      ['bravo', 'missing'],
    ],
  );
  assert.equal((await api('/msp/fleet/baselines')).data.items[0].counts.current, 1);
  assert.equal((await api(path + '?revision=999')).status, 404);
  const id = `${alpha.id}:${set.id}:${revision.entries[0].entryId}`;
  store.put('enrollment', { ...store.get('enrollment', id, alpha.id), appSetRevision: 999 });
  assert.equal((await api(path)).data.items[0].status, 'drifted');
});

test('branding settings enforce role, customer, revision, CSRF and PNG validation', async (t) => {
  const { api, alpha, bravo, store, customerReports } = await fixture(t);
  const global = '/msp/report-branding';
  const path = '/tenants/alpha/customer-reports/branding';
  const user = 'admin',
    method = 'PUT';
  const body = { revision: 0, logoBase64 };
  for (const role of ['portal', 'operator', 'viewer'])
    assert.equal((await api(global, { user: role })).status, 403);
  assert.equal((await api(global, { user: null })).status, 401);
  assert.equal((await api(global, { user, method, body, csrf: 'invalid' })).status, 403);
  assert.equal(
    (await api(global, { user, method, body: { ...body, logoBase64: 'aGVsbG8=' } })).status,
    400,
  );
  assert.equal((await api(global, { user, method, body })).status, 200);
  assert.equal((await api(global, { user, method, body })).status, 409);
  assert.equal((await api(path, { user: 'portal' })).data.source, 'msp');
  assert.equal((await api(path + '/logo', { user: 'portal' })).type, 'image/png');
  assert.equal((await api(path + '/logo', { user: null })).status, 401);
  assert.equal(
    (await api('/tenants/bravo/customer-reports/branding/logo', { user: 'portal' })).status,
    404,
  );
  assert.equal((await api(path, { user: 'portal', method, body })).status, 403);
  assert.equal(
    (await api(path, { method, body: { ...body, expectedDirectoryId: bravo.directoryId } })).status,
    409,
  );
  assert.equal(
    (await api(path, { method, body: { ...body, expectedDirectoryId: alpha.directoryId } })).data
      .source,
    'customer',
  );
  assert.equal(
    (
      await api(path, {
        method,
        body: { revision: 1, logoBase64: null, expectedDirectoryId: alpha.directoryId },
      })
    ).data.source,
    'msp',
  );
  const saved = customerReports.create('alpha', customerReports.defaultPeriod('alpha'), 'operator');
  assert.equal(
    (await api('/tenants/alpha/customer-reports', { user: 'portal' })).data.report.branding.source,
    'msp',
  );
  assert.equal(
    (await api(global, { user, method, body: { revision: 1, logoBase64: null } })).status,
    200,
  );
  assert.equal((await api(path + '/logo', { user: 'portal' })).status, 404);
  const artifact = `/tenants/alpha/customer-reports/${saved.id}/artifact/`;
  assert.match(
    (await api(artifact + 'html', { user: 'portal' })).data.toString(),
    /data:image\/png;base64,/,
  );
  const pdf = await api(artifact + 'pdf', { user: 'portal' });
  assert.equal(pdf.status, 200);
  assert.match(pdf.data.toString('latin1'), /\/Subtype \/Image/);
  assert.equal(
    store.prepare("SELECT count(*) AS n FROM image_assets WHERE scope='customer:alpha'").get().n,
    1,
  );
  store.put('tenant', { ...alpha, directoryId: bravo.directoryId });
  assert.equal((await api(path, { user: 'portal' })).data.revision, 0);
});

function emailPolicy(notifications, tenantId, destinationId = 'mail') {
  notifications.save(
    tenantId,
    {
      ...notifications.config(tenantId),
      enabled: true,
      destinations: [
        {
          id: destinationId,
          name: 'Fixture mail',
          type: 'email',
          enabled: true,
          sender: 'service@example.com',
          recipients: ['owner@example.com'],
        },
      ],
    },
    'admin',
  );
}

const reportConfig = (tenant, cadence) => ({
  expectedDirectoryId: tenant.directoryId,
  revision: 0,
  brand: 'Fixture service',
  accent: '#006b87',
  timezone: 'Europe/Berlin',
  freshHours: 48,
  targets: [{ name: 'Standard', days: 30 }],
  classes: [],
  schedule: { enabled: true, cadence, time: '09:00', periodDays: 30, destinationIds: ['mail'] },
});

test('weekly and monthly reports enqueue the previous calendar period once, with local time catch-up', async (t) => {
  const { api, alpha, bravo, store, customerReports, notifications } = await fixture(t);
  for (const [customer, cadence] of [
    [alpha, 'weekly'],
    [bravo, 'monthly'],
  ]) {
    emailPolicy(notifications, customer.id);
    const path = `/tenants/${customer.id}/customer-reports/config`;
    const body = reportConfig(customer, cadence);
    assert.equal((await api(path, { method: 'PUT', body, user: 'portal' })).status, 403);
    assert.equal(
      (await api(path, { method: 'PUT', body })).status,
      customer.id === 'alpha' ? 200 : 404,
    );
    if (customer.id === 'bravo')
      assert.equal((await api(path, { method: 'PUT', body, user: 'admin' })).status, 200);
  }
  await customerReports.tick();
  assert.equal(store.all('customerReport').length, 0);
  t.mock.timers.setTime(Date.parse('2026-11-23T07:59:00Z'));
  await customerReports.tick();
  assert.equal(store.all('customerReport').length, 0);
  t.mock.timers.setTime(Date.parse('2026-11-24T08:00:00Z'));
  await customerReports.tick();
  await customerReports.tick();
  const [weekly] = customerReports.history('alpha');
  assert.deepEqual(weekly.period, {
    startDate: '2026-11-16',
    endDate: '2026-11-22',
    timezone: 'Europe/Berlin',
  });
  assert.equal(customerReports.history('bravo').length, 0);
  t.mock.timers.setTime(Date.parse('2026-12-02T09:00:00Z'));
  await customerReports.tick();
  const [monthly] = customerReports.history('bravo');
  assert.deepEqual(monthly.period, {
    startDate: '2026-11-01',
    endDate: '2026-11-30',
    timezone: 'Europe/Berlin',
  });
  assert.equal(store.all('notificationOutbox', 'alpha').length, 2);
  assert.equal(store.all('notificationOutbox', 'bravo').length, 1);
});

test('editing an enabled monthly schedule preserves the due cycle and retry time', async (t) => {
  const { alpha, store, customerReports, notifications } = await fixture(t);
  const config = reportConfig(alpha, 'monthly');
  emailPolicy(notifications, alpha.id);
  customerReports.save(alpha.id, config, 'operator');
  const queue = t.mock.method(notifications, 'reportReady', () => {
    throw Error('Fixture queue error');
  });
  t.mock.timers.setTime(Date.parse('2026-12-02T09:00:00Z'));
  await customerReports.tick();
  queue.mock.restore();
  const first = customerReports.policy(alpha.id);
  assert.equal(first.lastScheduledDate, '2026-11-16');
  assert.ok(first.retryAt > Date.now());
  emailPolicy(notifications, alpha.id, 'replacement');
  const updated = customerReports.save(
    alpha.id,
    {
      ...config,
      revision: 1,
      schedule: { ...config.schedule, destinationIds: ['replacement'] },
    },
    'operator',
  ).policy;
  assert.equal(updated.lastScheduledDate, first.lastScheduledDate);
  assert.equal(updated.retryAt, first.retryAt);
  assert.ok(updated.lastScheduleError);
  await customerReports.tick();
  assert.equal(customerReports.policy(alpha.id).retryAt, first.retryAt);
  t.mock.timers.setTime(first.retryAt);
  await customerReports.tick();
  const complete = customerReports.policy(alpha.id);
  assert.equal(complete.lastScheduledDate, '2026-12-02');
  assert.equal(complete.retryAt, undefined);
  assert.deepEqual(
    store.all('notificationOutbox', alpha.id).map((row) => row.destinationId),
    ['replacement'],
  );
});

test('newly enabled schedules and changed cadences start in the next local cycle', async (t) => {
  const { alpha, customerReports, notifications } = await fixture(t);
  const config = reportConfig(alpha, 'monthly');
  emailPolicy(notifications, alpha.id);
  customerReports.save(
    alpha.id,
    { ...config, schedule: { ...config.schedule, enabled: false } },
    'operator',
  );
  t.mock.timers.setTime(Date.parse('2026-12-02T09:00:00Z'));
  const enabled = customerReports.save(alpha.id, { ...config, revision: 1 }, 'operator').policy;
  assert.equal(enabled.lastScheduledDate, '2026-12-02');
  await customerReports.tick();
  assert.equal(customerReports.history(alpha.id).length, 0);
  t.mock.timers.setTime(Date.parse('2026-12-09T09:00:00Z'));
  const changed = customerReports.save(
    alpha.id,
    { ...config, revision: 2, schedule: { ...config.schedule, cadence: 'weekly' } },
    'operator',
  ).policy;
  assert.equal(changed.lastScheduledDate, '2026-12-09');
  await customerReports.tick();
  assert.equal(customerReports.history(alpha.id).length, 0);
});

test('report email uses an expiring authenticated PDF link above 2 MiB and keeps smaller attachments', async (t) => {
  const { api, alpha, store, customerReports, notifications } = await fixture(t);
  emailPolicy(notifications, alpha.id);
  customerReports.save(alpha.id, reportConfig(alpha, 'weekly'), 'operator');
  const period = customerReports.defaultPeriod(alpha.id);
  const large = customerReports.create(alpha.id, period, 'operator');
  const small = customerReports.create(alpha.id, period, 'operator');
  const reports = [large, small];
  store.put('authPolicy', {
    ...store.get('authPolicy', 'console'),
    id: 'console',
    publicUrl: 'https://console.example',
  });
  const render = t.mock.method(customerReports, 'artifact', (_tenantId, id) => ({
    bytes: Buffer.alloc(2 * 1024 * 1024 + Number(id === large.id)),
    filename: id + '.pdf',
  }));
  const mails = [];
  notifications.graph.request = async (_tenant, path, method, body, { beforeWrite }) => {
    assert.match(path, /\/sendMail$/);
    assert.equal(method, 'POST');
    beforeWrite();
    mails.push(body.message);
  };
  for (const report of reports) notifications.reportReady(alpha.id, report.id, 1, ['mail']);
  await notifications.tick();
  assert.equal(mails.length, 2);
  const withAttachment = mails.find((mail) =>
    mail.attachments.some((a) => a.contentType === 'application/pdf'),
  );
  const withLink = mails.find(
    (mail) => !mail.attachments.some((a) => a.contentType === 'application/pdf'),
  );
  assert.equal(
    withAttachment.attachments.find((a) => a.contentType === 'application/pdf')?.name,
    small.id + '.pdf',
  );
  const href = withLink.body.content.match(/href="([^"]*report=[^"]+)"/i)?.[1];
  assert.ok(href, 'The email must link to a console page with a report identifier');
  const landing = new URL(href.replaceAll('&amp;', '&'));
  assert.equal(landing.origin, 'https://console.example');
  assert.equal(landing.pathname, '/');
  assert.equal(landing.hash, '#customer-reports');
  assert.equal(landing.searchParams.get('customer'), alpha.id);
  assert.equal(landing.searchParams.get('notification'), '1');
  assert.equal(landing.searchParams.get('report'), large.id);
  const link = `/tenants/${alpha.id}/customer-reports/${large.id}/artifact/pdf`;
  assert.ok(!withLink.body.content.includes('/api' + link));
  assert.ok(withLink.body.content.includes(large.expiresAt));
  render.mock.restore();
  assert.equal((await api(link, { user: null })).status, 401);
  assert.equal((await api(link, { user: 'portal' })).status, 200);
  assert.equal((await api(link.replace('/alpha/', '/bravo/'), { user: 'portal' })).status, 404);
  const row = store.get('customerReport', large.id, alpha.id);
  store.put('customerReport', { ...row, expiresAt: new Date(time).toISOString() });
  assert.equal((await api(link, { user: 'portal' })).status, 404);
});

test('an oversized report waits for the console HTTPS address without using delivery attempts', async (t) => {
  const { api, alpha, store, customerReports, notifications } = await fixture(t);
  emailPolicy(notifications, alpha.id);
  customerReports.save(alpha.id, reportConfig(alpha, 'weekly'), 'operator');
  const report = customerReports.create(
    alpha.id,
    customerReports.defaultPeriod(alpha.id),
    'operator',
  );
  const artifact = t.mock.method(customerReports, 'artifact', () => ({
    bytes: Buffer.alloc(2 * 1024 * 1024 + 1),
  }));
  const mails = [];
  notifications.graph.request = async (_tenant, _path, _method, body, { beforeWrite }) => {
    beforeWrite();
    mails.push(body.message);
  };
  notifications.reportReady(alpha.id, report.id, 1, ['mail']);
  await notifications.tick();
  const current = () => store.all('notificationOutbox', alpha.id)[0];
  let waiting = current();
  assert.equal(waiting.status, 'pending');
  assert.equal(waiting.attempts, 0);
  assert.match(waiting.error, /console HTTPS address/i);
  assert.ok(waiting.nextAttemptAt >= time + 3600000);
  const visible = await api('/tenants/alpha/notifications');
  assert.equal(visible.status, 200);
  assert.match(JSON.stringify(visible.data), /console HTTPS address/i);
  t.mock.timers.setTime(waiting.nextAttemptAt);
  await notifications.tick();
  waiting = current();
  assert.equal(artifact.mock.callCount(), 1);
  assert.equal(waiting.attempts, 0);
  assert.equal(mails.length, 0);
  store.put('authPolicy', {
    ...store.get('authPolicy', 'console'),
    id: 'console',
    publicUrl: 'https://console.example',
  });
  await notifications.tick();
  assert.ok(Date.now() < waiting.nextAttemptAt);
  assert.equal(mails.length, 1);
  assert.equal(current().status, 'accepted');
  assert.equal(current().attempts, 1);
  assert.equal(current().error, undefined);
});

test('quiet hours preserve the missing console address reason for an oversized report', async (t) => {
  const { alpha, store, customerReports, notifications } = await fixture(t);
  emailPolicy(notifications, alpha.id);
  notifications.save(
    alpha.id,
    {
      ...notifications.config(alpha.id),
      quietHours: { enabled: true, start: '12:30', end: '15:00' },
    },
    'admin',
  );
  customerReports.save(alpha.id, reportConfig(alpha, 'weekly'), 'operator');
  const report = customerReports.create(
    alpha.id,
    customerReports.defaultPeriod(alpha.id),
    'operator',
  );
  const artifact = t.mock.method(customerReports, 'artifact', () => ({
    bytes: Buffer.alloc(2 * 1024 * 1024 + 1),
  }));
  const sent = t.mock.method(
    notifications.graph,
    'request',
    async (_tenant, _path, _method, _body, { beforeWrite }) => beforeWrite(),
  );
  notifications.reportReady(alpha.id, report.id, 1, ['mail']);
  await notifications.tick();
  const current = () => store.all('notificationOutbox', alpha.id)[0];
  const waitReason = current().waitReason;
  assert.equal(waitReason, 'REPORT_CONSOLE_URL_REQUIRED');
  t.mock.timers.setTime(time + 3600000);
  await notifications.tick();
  assert.equal(current().waitReason, waitReason);
  assert.match(current().error, /console HTTPS address/i);
  assert.equal(current().attempts, 0);
  const quietEnd = current().nextAttemptAt;
  store.put('authPolicy', {
    ...store.get('authPolicy', 'console'),
    id: 'console',
    publicUrl: 'https://console.example',
  });
  await notifications.tick();
  assert.equal(sent.mock.callCount(), 0);
  assert.equal(current().waitReason, waitReason);
  t.mock.timers.setTime(quietEnd);
  await notifications.tick();
  assert.equal(sent.mock.callCount(), 1);
  assert.equal(current().status, 'accepted');
  assert.equal(artifact.mock.callCount(), 1);
});

test('a customer risk history write failure is audited and does not stop report scheduling', async (t) => {
  const { alpha, bravo, store, customerReports, notifications } = await fixture(t);
  store.put('riskConfig', { id: 'global', enabled: true });
  for (const customer of [alpha, bravo]) {
    emailPolicy(notifications, customer.id);
    customerReports.save(customer.id, reportConfig(customer, 'weekly'), 'operator');
  }
  const put = store.put.bind(store);
  t.mock.method(store, 'put', (kind, record) => {
    if (kind === 'customerReportRiskHistory' && record.tenantId === alpha.id)
      throw Error('Fixture capture error');
    return put(kind, record);
  });
  t.mock.timers.setTime(Date.parse('2026-11-23T12:00:00Z'));
  await customerReports.tick();
  assert.equal(customerReports.history(alpha.id).length, 1);
  assert.equal(customerReports.history(bravo.id).length, 1);
  assert.ok(store.get('customerReportRiskHistory', bravo.id, bravo.id));
  assert.ok(
    store.events(alpha.id).some((event) => event.action === 'customer.report.risk-capture.failed'),
  );
});

test('risk reports preserve observed trends with gaps and no evidence from another directory', async (t) => {
  const { api, alpha, bravo, store, worker, customerReports } = await fixture(t);
  store.put('riskConfig', { id: 'global', enabled: true });
  t.mock.method(worker.riskInsight, 'findings', (id) => [
    {
      application: 'Fixture Product',
      version: '1.0',
      assessed: true,
      severity: id === 'alpha' && Date.now() === time ? 'warning' : 'critical',
      deviceCount: 4,
      cves: [{ id: 'CVE-2026-12345' }],
      exploited: [],
      support: null,
      incomplete: false,
      checkedAt: new Date(Date.now()).toISOString(),
    },
  ]);
  await customerReports.tick();
  await customerReports.tick();
  t.mock.timers.setTime(time + 2 * 86400000);
  store.put('session', {
    id: digest('portal'),
    userId: 'portal',
    csrf: 'portal',
    expires: Date.now() + 3600000,
  });
  const path = '/tenants/alpha/customer-reports';
  const risk = (await api(path, { user: 'portal' })).data.report.risk;
  assert.equal(risk.summary.critical, 1);
  assert.deepEqual(
    risk.trend.map((r) => [r.at.slice(0, 10), r.warning, r.critical]),
    [
      ['2026-11-16', 1, 0],
      ['2026-11-18', 0, 1],
    ],
  );
  const historical = (
    await api(path + '?startDate=2026-11-16&endDate=2026-11-17&timezone=UTC', { user: 'portal' })
  ).data.report.risk;
  assert.deepEqual(
    historical.trend.map((r) => r.warning),
    [1],
  );
  const saved = customerReports.create('alpha', customerReports.defaultPeriod('alpha'), 'operator');
  const html = await api(`${path}/${saved.id}/artifact/html`, { user: 'portal' });
  assert.match(html.data.toString(), /Risk trend values/);
  assert.equal((await api(`${path}/${saved.id}/artifact/pdf`, { user: 'portal' })).status, 200);
  store.put('tenant', { ...alpha, directoryId: bravo.directoryId });
  assert.deepEqual(
    (await api(path, { user: 'portal' })).data.report.risk.trend.map((r) => r.warning),
    [0],
  );
});
