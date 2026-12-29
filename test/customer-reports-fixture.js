import { randomUUID, randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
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
import { tempDir } from './temp.js';

export function customerReportFixture() {
  let now = Date.parse('2026-09-11T12:00:00Z'),
    posts = 0;
  const dir = tempDir('factory-customer-reports-'),
    store = new Store(join(dir, 'test.sqlite'), { now: () => now });
  const graph = {
      request: async () => {
        posts++;
      },
    },
    notifications = new Notifications(store, graph, randomBytes(32), {
      now: () => now,
      post: async () => {
        posts++;
      },
    }),
    service = new CustomerReports(store, { notifications }, { now: () => now });
  notifications.customerReports = service;
  const tenant = store.put('tenant', {
      id: 'lab',
      directoryId: randomUUID(),
      name: 'Example customer',
    }),
    other = store.put('tenant', {
      id: 'other',
      directoryId: randomUUID(),
      name: 'SECRET OTHER CUSTOMER',
    }),
    appId = randomUUID(),
    at = new Date(now).toISOString(),
    rows = ['installed', 'failed', 'notApplicable', 'pendingInstall', 'unknown', 'failed'].map(
      (state, i) => ({
        deviceId: 'device-' + i,
        deviceName: 'Device ' + i,
        state,
        reportedVersion: i === 0 ? '2.0' : '1.0',
        reportedAt: i === 5 ? '2026-08-01T12:00:00Z' : at,
      }),
    );
  const report = {
    id: JSON.stringify([tenant.id, appId]),
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId,
    name: 'Enterprise application with an exceptionally long untrusted name <script>alert(1)</script> and & symbols',
    requiredVersion: '2.0',
    collectedAt: at,
    appStatus: 'available',
    devices: { complete: true, rows },
  };
  store.put('deploymentTelemetry', report);
  store.put('deploymentTelemetryHistory', {
    ...report,
    id: 'old',
    collectedAt: '2026-08-01T12:00:00Z',
    devices: { complete: true, rows: [] },
  });
  store.put('softwareDiscoverySnapshot', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    checkedAt: at,
    apps: [
      { name: 'Inventory product', version: '1.0', deviceCount: 500 },
      { name: 'Inventory product', version: '2.0', deviceCount: 500 },
    ],
  });
  const policy = () => service.policy(tenant.id),
    save = (value) => {
      const p = policy();
      const {
        id,
        tenantId,
        directoryId,
        revision,
        updatedAt,
        configuredAt,
        lastScheduledDate,
        ...body
      } = p;
      return service.save(
        tenant.id,
        { ...body, ...value, revision, expectedDirectoryId: directoryId },
        'operator',
      );
    };
  return {
    store,
    service,
    notifications,
    tenant,
    other,
    appId,
    report,
    save,
    policy,
    now: () => now,
    advance: (ms) => (now += ms),
    posts: () => posts,
    close: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
