import { connectionFingerprint } from '../server/connection-identity.js';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Remediations, remediationPermission } from '../server/remediations.js';
import { PermissionCheck } from '../server/permissions.js';
import { saveUpdateHealthSettings } from '../server/update-health-settings.js';
import { FakeRemediationsGraph } from './fake-remediations-graph.js';
import { tempDir } from './temp.js';
export function fixture(t, mode = 'repair', tenantId = 'customer') {
  let time = Date.parse('2026-10-01T12:00:00Z');
  const now = () => time;
  t.mock.method(Date, 'now', now);
  const store = new Store(join(tempDir('remediations-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: tenantId,
    name: 'Example customer',
    directoryId: '11111111-1111-4111-8111-111111111111',
    connectionStatus: 'connected',
  });
  const graph = new FakeRemediationsGraph();
  const permissions = new PermissionCheck(store, graph, { now });
  graph.accessToken = async () =>
    'e30.' +
    Buffer.from(
      JSON.stringify({ roles: [remediationPermission], tid: tenant.directoryId }),
    ).toString('base64url') +
    '.sig';
  const grant = (roles = [remediationPermission]) =>
    store.put('permissionCheck', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      connectionFingerprint: connectionFingerprint(store.get('tenant', tenant.id)),
      checkedAt: new Date(time).toISOString(),
      roles,
    });
  grant();
  const settings = (mode, scope = 'all', extra = {}) =>
    saveUpdateHealthSettings(
      store,
      tenant,
      {
        revision: store.get('updateHealthPolicy', tenant.id)?.revision || 0,
        expectedDirectoryId: tenant.directoryId,
        remediation: {
          mode,
          scope,
          groupIds: [],
          schedule: { kind: 'daily', interval: 1 },
          ...extra,
        },
      },
      'admin',
    );
  settings(mode);
  const service = new Remediations(store, graph, { permissions, now });
  return {
    store,
    tenant,
    graph,
    permissions,
    service,
    now,
    grant,
    settings,
    advance: (ms) => {
      time += ms;
    },
  };
}
