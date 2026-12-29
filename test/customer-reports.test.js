import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { CustomerReports, reportPeriod } from '../server/customer-reports.js';
import { Notifications, notificationPayload } from '../server/notifications.js';
import {
  renderCustomerHtml,
  renderCustomerCsv,
  renderCustomerPdf,
} from '../server/customer-report-artifacts.js';
import { profileFixture } from './profile-fixture.js';
import { Authentication } from '../server/auth.js';
import { RiskInsight } from '../server/risk-insight.js';

import { customerReportFixture } from './customer-reports-fixture.js';
const setup = (t) => {
  const f = customerReportFixture();
  t.after(f.close);
  return f;
};
test('reports display scoped cached risk evidence when configured', (t) => {
  const f = setup(t);
  const now = f.now;
  f.store.now = now;
  f.service.riskInsight = new RiskInsight(f.store, {
    now,
    map: {
      '|inventory product': { label: 'Inventory product', eol: 'inventory-product' },
    },
  });
  assert.equal(f.service.report(f.tenant.id).risk.enabled, false);
  f.service.riskInsight.save({ enabled: true }, 'admin');
  f.store.put('riskFeed', {
    id: 'eol:inventory-product',
    schemaVersion: 2,
    fetchedAt: new Date(now()).toISOString(),
    cycles: [{ cycle: '1', eol: true }],
  });
  const report = f.service.report(f.tenant.id);
  assert.match(report.semantics.vulnerabilities, /Configured public feeds/);
  assert.equal(report.risk.totalFindings, 1);
  assert.equal(report.risk.findings[0].deviceCount, 500);
  assert.match(renderCustomerHtml(report), /Product risk/);
  assert.equal(f.service.report(f.other.id).risk.totalFindings, 0);
});
test('totals separate observed pairs, unknown population, not applicable and freshness', (t) => {
  const f = setup(t),
    r = f.service.report('lab');
  assert.deepEqual(r.totals, {
    observedDeviceAppPairs: 6,
    observedDistinctDevices: 6,
    observedApps: 1,
    unidentifiedRows: 0,
    installed: 1,
    overdue: 2,
    outstanding: 0,
    excluded: 0,
    notApplicable: 1,
    unknown: 2,
  });
  assert.equal(r.eligibleDeviceCount, null);
  assert.equal(r.inventory.applicationVersionRows, 2);
  assert.equal(r.apps[0].ageDays, 41);
  assert.match(r.semantics.ageOrigin, /not the vendor/);
  assert.equal(f.posts(), 0);
});
test('per-class targets and approved exclusions preserve underlying outcomes; expiry restores overdue', (t) => {
  const f = setup(t);
  f.save({
    targets: [
      { name: 'Critical', days: 7 },
      { name: 'Standard', days: 60 },
    ],
    classes: [{ appId: f.appId, className: 'Standard' }],
  });
  assert.equal(f.service.report('lab').totals.outstanding, 2);
  const e = f.service.addException(
    'lab',
    {
      expectedDirectoryId: f.tenant.directoryId,
      appId: f.appId,
      deviceId: 'device-1',
      owner: 'Customer owner',
      reason: 'Approved compatibility exception',
      expiresAt: '2026-09-12T12:00:00Z',
    },
    'operator',
  );
  let r = f.service.report('lab');
  assert.equal(r.totals.excluded, 1);
  assert.equal(r.devices.find((d) => d.deviceId === 'device-1').underlyingStatus, 'outstanding');
  f.advance(86400001);
  r = f.service.report('lab');
  assert.equal(r.totals.excluded, 0);
  assert.equal(r.exclusions[0].active, false);
  assert.equal(r.totals.installed, 1);
  f.service.revokeException('lab', e.id, f.tenant.directoryId, 'operator');
  assert.equal(f.service.report('lab').exclusions[0].revoked, true);
});
test('contradictory and future observations and incomplete exports remain unknown', (t) => {
  const f = setup(t);
  f.report.devices.rows.push({ ...f.report.devices.rows[0], state: 'failed' });
  f.report.devices.rows[1].reportedAt = '2026-09-12T12:00:00Z';
  f.report.devices.rows.push({ state: 'installed', reportedAt: '2026-09-11T12:00:00Z' });
  f.store.put('deploymentTelemetry', f.report);
  let r = f.service.report('lab');
  assert.equal(r.totals.installed, 0);
  assert.equal(r.totals.unknown, 4);
  assert.equal(r.totals.unidentifiedRows, 1);
  f.store.put('deploymentTelemetry', {
    ...f.report,
    devices: { ...f.report.devices, complete: false },
  });
  r = f.service.report('lab');
  assert.equal(r.totals.unknown, 6);
});
test('period boundaries follow timezone/DST and cannot leak future snapshots', (t) => {
  const f = setup(t);
  f.store.put('deploymentTelemetryHistory', {
    ...f.report,
    id: 'spring',
    collectedAt: '2026-03-29T22:30:00Z',
  });
  const berlin = f.service.report('lab', {
    startDate: '2026-03-29',
    endDate: '2026-03-29',
    timezone: 'Europe/Berlin',
  });
  assert.equal(berlin.totals.observedApps, 0);
  assert.equal(berlin.asOf, '2026-03-29T21:59:59.999Z');
  const utc = f.service.report('lab', {
    startDate: '2026-03-29',
    endDate: '2026-03-29',
    timezone: 'UTC',
  });
  assert.equal(utc.totals.observedApps, 1);
  assert.throws(
    () =>
      reportPeriod({ startDate: '2026-09-12', endDate: '2026-09-11', timezone: 'UTC' }, f.now()),
    /ordered/,
  );
  assert.throws(() =>
    reportPeriod({ startDate: '2026-02-30', endDate: '2026-03-01', timezone: 'UTC' }, f.now()),
  );
});
test('sanitized immutable artifacts are directory scoped, expire, escape HTML and CSV formula injection', async (t) => {
  const f = setup(t);
  f.report.devices.rows[0].deviceName = '=HYPERLINK("https://private.example/token")';
  f.report.manualUrl = 'https://secret.example/token';
  f.store.put('deploymentTelemetry', f.report);
  const saved = f.service.create('lab', f.service.defaultPeriod('lab'), 'operator');
  const original = f.service.get('lab', saved.id).report;
  assert.ok(!JSON.stringify(original).includes('secret.example'));
  assert.ok(!JSON.stringify(original).includes('private.example'));
  const html = renderCustomerHtml(original),
    csv = renderCustomerCsv(original);
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('<script>'));
  assert.ok(csv.includes("'=HYPERLINK"));
  f.report.requiredVersion = '3.0';
  f.store.put('deploymentTelemetry', f.report);
  assert.equal(f.service.get('lab', saved.id).report.apps[0].requiredVersion, '2.0');
  assert.throws(() => f.service.get('other', saved.id), /not found/);
  const pdf = await renderCustomerPdf(original);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.length > 2000);
  f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
  assert.throws(() => f.service.get('lab', saved.id), /not found/);
  assert.equal(f.service.report('lab').totals.observedApps, 0);
});
test('schedule defaults off, starts next local day, enqueues once and retries via existing outbox', async (t) => {
  const f = setup(t);
  await f.service.tick();
  assert.equal(f.store.all('customerReport').length, 0);
  const c = f.notifications.config('lab');
  f.notifications.save(
    'lab',
    {
      ...c,
      enabled: true,
      destinations: [
        {
          id: 'email',
          name: 'Customer mail',
          type: 'email',
          sender: 'service@example.com',
          recipients: ['owner@example.com'],
          enabled: true,
        },
      ],
    },
    'admin',
  );
  f.save({ schedule: { enabled: true, time: '09:00', periodDays: 30, destinationIds: ['email'] } });
  await f.service.tick();
  assert.equal(f.store.all('customerReport').length, 0);
  f.advance(86400000);
  await Promise.all([f.service.tick(), f.service.tick()]);
  await f.service.tick();
  assert.equal(f.store.all('customerReport').length, 1);
  assert.equal(f.store.all('notificationOutbox').length, 1);
  let requests = [];
  f.notifications.graph.request = async (_t, path, method, body) => {
    requests.push({ path, method, body });
    if (requests.length === 1) throw Error('Simulated transport interruption');
  };
  await f.notifications.tick();
  let out = f.store.all('notificationOutbox')[0];
  assert.equal(out.status, 'pending');
  assert.equal(out.attempts, 1);
  f.advance(31000);
  await f.notifications.tick();
  out = f.store.all('notificationOutbox')[0];
  assert.equal(out.status, 'accepted');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.message.attachments[0].contentType, 'application/pdf');
  assert.equal(
    requests[1].body.message.internetMessageHeaders[0].value,
    requests[0].body.message.internetMessageHeaders[0].value,
  );
  assert.ok(
    !JSON.stringify(notificationPayload('webhook', f.store.all('notificationEvent')[0])).includes(
      'contentBytes',
    ),
  );
});
test('schedule changes and customer reconnect revoke pending report delivery', async (t) => {
  const f = setup(t);
  f.notifications.save(
    'lab',
    {
      ...f.notifications.config('lab'),
      enabled: true,
      destinations: [
        {
          id: 'dest',
          name: 'Webhook',
          type: 'webhook',
          url: 'https://example.com/hook',
          enabled: true,
        },
      ],
    },
    'admin',
  );
  f.save({ schedule: { enabled: true, time: '09:00', periodDays: 30, destinationIds: ['dest'] } });
  f.advance(86400000);
  await f.service.tick();
  f.save({ schedule: { enabled: false, time: '09:00', periodDays: 30, destinationIds: ['dest'] } });
  await f.notifications.tick();
  assert.equal(f.posts(), 0);
  assert.equal(f.store.all('notificationOutbox')[0].status, 'cancelled');
  assert.throws(
    () =>
      f.service.save('lab', { revision: 0, expectedDirectoryId: f.tenant.directoryId }, 'actor'),
    /configuration changed/,
  );
});
test('scoped portal sessions expose only sanitized reports and reject all writes and other customers', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const local = f.store.get('tenant', 'local'),
    appId = randomUUID(),
    collectedAt = new Date().toISOString();
  f.store.put('tenant', {
    ...local,
    secretEncrypted: 'SECRET',
    clientId: 'PRIVATE-CLIENT',
    settings: { privateUrl: 'https://private' },
  });
  f.store.put('deploymentTelemetry', {
    id: 'test-report',
    tenantId: 'local',
    directoryId: local.directoryId,
    appId,
    name: 'Report app',
    requiredVersion: '1',
    collectedAt,
    appStatus: 'available',
    devices: { complete: true, rows: [] },
  });
  const saved = f.customerReports.create(
    'local',
    f.customerReports.defaultPeriod('local'),
    'operator',
  );
  f.store.put('user', {
    ...f.store.get('user', 'admin'),
    role: 'viewer',
    tenantIds: ['local'],
    portalOnly: true,
  });
  for (const path of [
    '/tenants/local/state',
    '/tenants/local/notifications',
    '/msp',
    '/users',
    '/tenants/local/customer-reports/manage',
  ])
    assert.equal((await f.api(path)).status, 403, path);
  assert.equal((await f.api('/tenants/local/customer-reports')).status, 200);
  assert.deepEqual((await f.api('/tenants')).data, [{ id: 'local', name: local.name }]);
  assert.equal((await f.api('/tenants/elsewhere/customer-reports')).status, 404);
  assert.equal((await f.api('/tenants/local/customer-reports', 'POST', {})).status, 403);
  assert.equal((await f.api('/session')).data.portalOnly, true);
  assert.ok(saved.id);
});
test('artifact HTTP endpoints require a session, scope, directory and non-expired snapshot', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const saved = f.customerReports.create(
      'local',
      f.customerReports.defaultPeriod('local'),
      'operator',
    ),
    path = '/api/tenants/local/customer-reports/' + saved.id + '/artifact/pdf';
  assert.equal((await fetch(f.base + path)).status, 401);
  const login = await fetch(f.base + '/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Isolated profiles fixture 2026' }),
    }),
    cookie = login.headers.get('set-cookie').split(';')[0];
  f.store.put('user', {
    ...f.store.get('user', 'admin'),
    role: 'viewer',
    tenantIds: ['local'],
    portalOnly: true,
  });
  let r = await fetch(f.base + path, { headers: { cookie } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.match(r.headers.get('content-disposition'), /^attachment;/);
  assert.equal(
    Buffer.from(await r.arrayBuffer())
      .subarray(0, 5)
      .toString(),
    '%PDF-',
  );
  assert.equal(
    (await fetch(f.base + path.replace('/local/', '/other/'), { headers: { cookie } })).status,
    404,
  );
  f.store.put('customerReport', {
    ...f.store.get('customerReport', saved.id),
    expiresAt: '2000-01-01T00:00:00Z',
  });
  assert.equal((await fetch(f.base + path, { headers: { cookie } })).status, 404);
});
test('disabling reporting while a PDF is rendering prevents the external send', async (t) => {
  const f = setup(t);
  f.notifications.save(
    'lab',
    {
      ...f.notifications.config('lab'),
      enabled: true,
      destinations: [
        {
          id: 'mail',
          name: 'Email',
          type: 'email',
          sender: 'sender@example.com',
          recipients: ['customer@example.com'],
          enabled: true,
        },
      ],
    },
    'admin',
  );
  f.save({ schedule: { enabled: true, time: '09:00', periodDays: 30, destinationIds: ['mail'] } });
  f.advance(86400000);
  await f.service.tick();
  f.service.artifact = async () => {
    f.save({
      schedule: { enabled: false, time: '09:00', periodDays: 30, destinationIds: ['mail'] },
    });
    return { bytes: Buffer.from('fixture'), filename: 'report.pdf' };
  };
  await f.notifications.tick();
  assert.equal(f.posts(), 0);
  assert.equal(f.store.all('notificationOutbox')[0].status, 'cancelled');
});
test('completed service changes are separated from device installation and directory scoped', (t) => {
  const f = setup(t);
  for (const [id, directoryId] of [
    ['valid', f.tenant.directoryId],
    ['old', 'retired-directory'],
  ])
    f.store.put('versionTransition', {
      id,
      tenantId: 'lab',
      directoryId,
      status: 'completed',
      sourceVersion: '1',
      targetVersion: '2',
      completedAt: '2026-09-11T11:00:00Z',
      configurationSnapshot: { privateUrl: 'secret' },
    });
  const report = f.service.report('lab');
  assert.equal(report.completedChanges.length, 1);
  assert.match(report.completedChanges[0].outcome, /device installation is reported separately/);
  assert.ok(!JSON.stringify(report).includes('privateUrl'));
});
test('federated sign-in preserves portal restrictions and rejects newly broadened provider access', (t) => {
  const f = setup(t),
    auth = new Authentication({ store: f.store, key: randomBytes(32) }),
    provider = { id: 'provider' },
    identity = { subject: 'subject', name: 'Portal user' },
    id = auth.identityId(provider, identity.subject);
  f.store.put('user', { id, portalOnly: true, role: 'viewer', tenantIds: ['lab'] });
  assert.equal(
    auth.externalUser(provider, identity, { role: 'viewer', tenantIds: ['lab'] }).portalOnly,
    true,
  );
  assert.throws(
    () => auth.externalUser(provider, identity, { role: 'viewer', tenantIds: ['*'] }),
    /explicit customers/,
  );
  assert.throws(
    () => auth.externalUser(provider, identity, { role: 'operator', tenantIds: ['lab'] }),
    /Viewer/,
  );
});

test('PDF rendering rechecks snapshot expiry and retention removal before returning bytes', async (t) => {
  const f = setup(t);
  let saved = f.service.create('lab', f.service.defaultPeriod('lab'), 'operator');
  const expired = f.service.artifact('lab', saved.id, 'pdf');
  f.advance(90 * 86400000);
  await assert.rejects(expired, (e) => e.status === 404 && /expired/.test(e.message));
  saved = f.service.create('lab', f.service.defaultPeriod('lab'), 'operator');
  const removed = f.service.artifact('lab', saved.id, 'pdf');
  f.store.remove('customerReport', saved.id);
  await assert.rejects(removed, (e) => e.status === 404);
});

test('report delivery rechecks authorization after Graph tokens and webhook DNS resolve', async (t) => {
  const { Graph } = await import('../server/graph.js');
  const { postNotification } = await import('../server/notifications.js');
  for (const type of ['email', 'webhook']) {
    const f = setup(t);
    const destination =
      type === 'email'
        ? { sender: 'sender@example.com', recipients: ['customer@example.com'] }
        : { url: 'https://example.com/hook' };
    f.notifications.save(
      'lab',
      {
        ...f.notifications.config('lab'),
        enabled: true,
        destinations: [
          { id: 'dest', name: 'Report destination', type, enabled: true, ...destination },
        ],
      },
      'admin',
    );
    f.save({
      schedule: { enabled: true, time: '09:00', periodDays: 30, destinationIds: ['dest'] },
    });
    f.advance(86400000);
    await f.service.tick();
    let writes = 0;
    const cancel = () =>
      f.save({
        schedule: { enabled: false, time: '09:00', periodDays: 30, destinationIds: ['dest'] },
      });
    if (type === 'email') {
      const graph = new Graph('.', randomBytes(32));
      graph.accessToken = async () => {
        await Promise.resolve();
        cancel();
        return 'fixture-token';
      };
      f.notifications.graph = graph;
      t.mock.method(globalThis, 'fetch', async () => {
        writes++;
        return { status: 202, ok: true, text: async () => '' };
      });
    } else
      f.notifications.post = (url, payload, id, options) =>
        postNotification(url, payload, id, {
          ...options,
          resolve: async () => {
            await Promise.resolve();
            cancel();
            return [{ address: '8.8.8.8', family: 4 }];
          },
          request: () => {
            writes++;
            throw Error('No live request permitted');
          },
        });
    await f.notifications.tick();
    assert.equal(writes, 0, type);
    assert.equal(f.store.all('notificationOutbox')[0].status, 'cancelled', type);
  }
});
