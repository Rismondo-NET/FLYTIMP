// Disposable local UI fixture: no worker, Graph calls or outbound notifications.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication } from '../server/index.js';
import { healthPolicySchema } from '../server/health-gates.js';
const graph = {
  request: async () => {
    throw Error('Graph is disabled in this fixture');
  },
  list: async () => [],
  groups: async () => [],
};
const c = createApplication({
  dataDir: mkdtempSync(join(tmpdir(), 'factory-health-')),
  password: 'Review health fixture 2026',
  graph,
  storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
});
const local = c.store.get('tenant', 'local'),
  tenant = c.store.put('tenant', {
    ...local,
    id: 'health-lab',
    name: 'Health policy review lab',
    directoryId: '11111111-1111-4111-8111-111111111111',
  }),
  policy = healthPolicySchema.parse({ enabled: true });
c.healthGates.configure(tenant, { expectedDirectoryId: tenant.directoryId, policy }, 'fixture');
const r = c.store.put('rollout', {
  id: 'review-health-rollout',
  tenantId: tenant.id,
  appId: 'fixture-app',
  version: '2.0',
  status: 'paused',
  healthDirectoryId: tenant.directoryId,
  healthPolicy: policy,
  rings: [
    { name: 'Pilot', status: 'assigned', assignedAt: new Date().toISOString() },
    { name: 'Broad', status: 'pending', requireApproval: true },
  ],
});
c.store.put('healthPopulation', {
  id: 'fixture-population',
  tenantId: tenant.id,
  directoryId: tenant.directoryId,
  kind: 'rollout',
  rolloutId: r.id,
  index: 0,
  deviceIds: ['fixture-device-1', 'fixture-device-2'],
  semantics: 'Both frozen devices remain in the denominator',
});
c.store.put('healthDecision', {
  id: 'fixture-decision',
  tenantId: tenant.id,
  directoryId: tenant.directoryId,
  kind: 'rollout',
  rolloutId: r.id,
  index: 0,
  status: 'pause',
  reason: 'Failure rate 50.0% exceeds 0%',
  denominator: 2,
  covered: 2,
  counts: { installed: 1, failed: 1 },
});
const server = c.app.listen(0, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password: 'Review health fixture 2026',
      pid: process.pid,
    }),
  ),
);
process.on('SIGINT', () =>
  server.close(() => {
    c.store.close();
    process.exit(0);
  }),
);
