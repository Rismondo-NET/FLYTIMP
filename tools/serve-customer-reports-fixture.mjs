import { createApplication } from '../server/index.js';
import { customerReportFixture } from '../test/customer-reports-fixture.js';
import { passwordHash } from '../server/security.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const f = customerReportFixture(),
  fixedTime = f.now();
for (let i = 6; i < 5000; i++)
  f.report.devices.rows.push({
    deviceId: 'device-' + i,
    deviceName: 'Customer workstation ' + i,
    state: 'installed',
    reportedVersion: '2.0',
    reportedAt: new Date(fixedTime).toISOString(),
  });
f.store.put('deploymentTelemetry', f.report);
const c = createApplication({
  store: f.store,
  dataDir: join(process.cwd(), '.fixture-data'),
  password: 'Report fixture password 2026',
  graph: {
    request: async () => {
      throw Error('Remote call forbidden in reporting fixture');
    },
  },
  catalogue: {
    entries: [],
    sources: { winget: { updatedAt: new Date().toISOString() } },
    status: () => ({ counts: {} }),
  },
  customerReportOptions: { now: () => fixedTime },
  storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
});
c.store.put('user', {
  id: 'portal',
  name: 'Customer viewer',
  role: 'viewer',
  tenantIds: ['lab'],
  portalOnly: true,
  passwordHash: passwordHash('Portal fixture password 2026'),
});
const saved = c.customerReports.create('lab', c.customerReports.defaultPeriod('lab'), 'fixture');
mkdirSync('output/pdf', { recursive: true });
for (const format of ['pdf', 'html', 'csv']) {
  const a = await c.customerReports.artifact('lab', saved.id, format);
  writeFileSync('output/pdf/customer-report.' + format, a.bytes);
}
const server = c.app.listen(0, '127.0.0.18', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.18:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      admin: 'admin',
      password: 'Report fixture password 2026',
      portal: 'portal',
      portalPassword: 'Portal fixture password 2026',
      pid: process.pid,
      reportId: saved.id,
    }),
  ),
);
process.on('SIGINT', () =>
  server.close(() => {
    f.close();
    process.exit(0);
  }),
);
