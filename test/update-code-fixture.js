import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Store } from '../server/store.js';
import { UpdateHealth } from '../server/update-health.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { Notifications } from '../server/notifications.js';
import { updateMarkerId } from '../server/reuse.js';

const clock = Date.parse('2026-10-10T12:00:00Z');
export const now = () => clock;
export const at = new Date(clock).toISOString();
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const recipeFixture = JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0];

export function greenshotPair(f) {
  const name = JSON.parse(readFileSync('catalog/evergreen.json', 'utf8')).items.find(
    (recipe) => recipe.id === 'Greenshot',
  ).name;
  const first = f.store.put('updateHealthIssue', { ...f.original, application: name });
  const publication = f.store.put('publication', {
    ...f.publication,
    id: 'pub-pair',
    appId: 'app-pair',
  });
  const second = f.store.put('updateHealthIssue', {
    ...first,
    id: 'customer:app-pair:unknown:2',
    appId: publication.appId,
    publicationId: publication.id,
    incidentId: 'pair-incident',
  });
  f.store.put('deploymentTelemetry', {
    ...f.store.all('deploymentTelemetry')[0],
    id: JSON.stringify([f.tenant.id, publication.appId]),
    appId: publication.appId,
  });
  f.notices.observe(f.tenant);
  f.health.dismiss(f.tenant, second.id, 'operator');
  return [first, f.store.get('updateHealthIssue', second.id)];
}

export function fixture(
  t,
  { appId = 'app-hex', version = '2', devices = ['a', 'b'], status = 'open' } = {},
) {
  let time = clock;
  const now = () => time;
  const timestamp = () => new Date(time).toISOString();
  const store = new Store(':memory:', { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: 'directory',
    connectionStatus: 'connected',
  });
  const recipe = store.put('recipe', {
    ...recipeFixture,
    id: 'r',
    tenantId: tenant.id,
    profileName: 'Identity fixture',
    isDefaultProfile: false,
  });
  const build = store.put('build', {
    id: 'build',
    tenantId: tenant.id,
    recipeId: recipe.id,
    recipe,
    updateResilience: true,
  });
  const publication = store.put('publication', {
    id: 'pub',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: recipe.id,
    buildId: build.id,
    appId,
    version,
  });
  const reporting = new DeviceReporting(
    store,
    {
      request() {
        throw Error('Offline fixture: Graph forbidden');
      },
    },
    { now },
  );
  const health = new UpdateHealth(store, { deviceReporting: reporting, now });
  const notices = new Notifications(store, {}, Buffer.alloc(32), { now });
  notices.save(
    tenant.id,
    {
      ...notices.config(tenant.id),
      enabled: true,
      destinations: [
        {
          id: 'sink',
          name: 'Fixture',
          type: 'webhook',
          url: 'https://example.com/events',
          enabled: true,
        },
      ],
    },
    'admin',
  );
  const codes = ['0x80070005'];
  const original = store.put('updateHealthIssue', {
    id: `${tenant.id}:${appId}:unknown:${version}`,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId,
    version,
    recipeId: recipe.id,
    publicationId: publication.id,
    application: recipe.name,
    class: 'unknown',
    classTitle: 'Unknown code',
    codes,
    classification: {
      class: 'unknown',
      confidence: 'unknown',
      entryId: null,
      title: 'Unknown code',
      explanation: null,
      remedy: 'investigate',
      basis: null,
      sources: [],
      rawValue: codes[0],
    },
    fingerprint: digest({ class: 'unknown', version, codes }),
    incidentId: 'original-incident',
    incidentStartedAt: at,
    firstSeenAt: new Date(clock - 3 * 86400000).toISOString(),
    lastSeenAt: at,
    evidenceAt: at,
    status: 'open',
    sampleDevices: devices.slice(0, 10),
    deviceCount: devices.length,
    dormantFailedDevices: 0,
    reportingDeviceCount: devices.length,
    fixId: 'durable-fix',
    fixAppliedAt: at,
  });
  const report = (rows) =>
    store.put('deploymentTelemetry', {
      id: JSON.stringify([tenant.id, appId]),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId,
      name: recipe.name,
      requiredVersion: version,
      appStatus: 'available',
      collectedAt: timestamp(),
      devices: {
        complete: true,
        rows: rows.map(([deviceId, errorCode]) => ({
          deviceId,
          errorCode,
          state: 'failed',
          reportedAt: timestamp(),
        })),
      },
      users: { complete: true, rows: [] },
      assignments: { complete: true, rows: [] },
    });
  report(devices.map((id) => [id, codes[0]]));
  notices.observe(tenant);
  if (status === 'dismissed') health.dismiss(tenant, original.id, 'operator');
  const evaluate = () => {
    health.evaluate(tenant);
    notices.observe(tenant);
  };
  const auditCount = () => store.db.prepare('SELECT count(*) AS n FROM audit').get().n;
  return {
    store,
    tenant,
    recipe,
    build,
    publication,
    reporting,
    health,
    notices,
    original: store.get('updateHealthIssue', original.id),
    now,
    advance: (days) => {
      time += days * 86400000;
    },
    report,
    evaluate,
    auditCount,
  };
}
