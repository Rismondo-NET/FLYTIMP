import { Store } from '../server/store.js';
import { UpdateHealth } from '../server/update-health.js';
import { UpdateHealthFixes } from '../server/update-health-fixes.js';
import { classifyFailure } from '../server/update-failure-classes.js';

export const at = '2026-10-10T12:00:00.000Z';
export const now = () => Date.parse(at);

export function writeFixture(
  t,
  className,
  modules = { Store, UpdateHealth, UpdateHealthFixes, classifyFailure },
) {
  const store = new modules.Store(':memory:', { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: 'directory',
    connectionStatus: 'connected',
  });
  const classification =
    className === 'unknown'
      ? {
          class: 'unknown',
          confidence: 'unknown',
          entryId: null,
          title: 'Unknown code',
          explanation: null,
          remedy: 'investigate',
          basis: null,
          sources: [],
          rawValue: '0x80070005',
        }
      : { ...modules.classifyFailure({ errorHex: '0x87D1041C' }), class: className };
  const issue = store.put('updateHealthIssue', {
    id: 'issue',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: 'app',
    recipeId: 'recipe',
    publicationId: 'publication',
    version: '2',
    class: className,
    classTitle: className === 'unknown' ? 'Unknown code' : 'Detection failure',
    codes: className === 'unknown' ? ['0x80070005'] : ['0x87D1041C'],
    classification,
    fingerprint: 'failure',
    incidentId: 'incident',
    incidentStartedAt: at,
    firstSeenAt: at,
    lastSeenAt: at,
    evidenceAt: at,
    status: 'open',
    deviceCount: 2,
    reportingDeviceCount: 2,
    sampleDevices: [],
  });
  const fix = store.put('updateHealthFix', {
    id: 'fix',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    issueId: issue.id,
    issueFingerprint: issue.fingerprint,
    issueIncidentId: issue.incidentId,
    status: 'publishing',
    approvedBy: 'operator',
  });
  const health = new modules.UpdateHealth(store, {
    deviceReporting: /** @type {import('../server/device-reporting.js').DeviceReporting} */ ({
      detail: () => null,
    }),
    now,
  });
  const fixes = new modules.UpdateHealthFixes(store, {
    updateHealth: health,
    packageRevisions: /** @type {import('../server/package-revisions.js').PackageRevisions} */ ({}),
    worker: /** @type {import('../server/worker.js').Worker} */ ({}),
    now,
  });
  return { store, tenant, issue, fix, health, fixes };
}

export function runWrite(f, action) {
  if (action === 'recordApplied')
    f.fixes.recordApplied(f.tenant, f.fix, { id: 'publish-job', finishedAt: at });
  else {
    f.store.put('updateHealthIssue', {
      ...f.issue,
      resolvedAfterFix: true,
      fixId: f.fix.id,
      fixAppliedAt: at,
      resolvedAt: at,
      statusChangedAt: at,
    });
    f.store.put('updateHealthFix', { ...f.fix, status: 'applied', appliedAt: at });
    f.fixes.measure(f.tenant);
  }
  return f.store.get('updateHealthIssue', f.issue.id, f.tenant.id);
}
