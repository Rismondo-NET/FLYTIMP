import { isWaiting } from './reporting-summary.js';
import { deviceWaitReason } from './remediation-evidence.js';
import { normalizeMarkerVersion, updateMarkerId } from './reuse.js';

const maxWaitingDevices = 100;
// Waiting means that a device keeps asking while the application stays open. A device that is
// switched off does not ask, so a longer silence is not part of the wait.
export const silentAfterMs = 2 * 86400000;
/** @param {{since: string, offlineMs?: number, silentSince?: number | null}} wait */
export const waitedMs = (wait, at) =>
  Math.max(
    0,
    Math.min(at, wait.silentSince ?? at) - Date.parse(wait.since) - (wait.offlineMs || 0),
  );

// Continuous observations survive repeated Intune retry timestamps. A complete report
// showing success, another outcome or absence ends that device's waiting interval.
export function observeRunningAppWaiting(
  store,
  tenant,
  report,
  version,
  now,
  recipeId = undefined,
  contact = /** @type {{reporting: boolean, at: (deviceId: string) => number | null} | null} */ (
    null
  ),
) {
  const id = JSON.stringify([tenant.id, report.appId]);
  const previous = store.get('updateHealthWaiting', id, tenant.id);
  const old =
    previous?.directoryId === tenant.directoryId && previous.version === version
      ? new Map(previous.devices.map((row) => [row.deviceId, row]))
      : new Map();
  // Silence that nobody observed cannot be told apart from a pause of this service.
  const observed = now - Date.parse(previous?.observedAt) <= silentAfterMs;
  const groups = new Map();
  for (const row of report.devices.rows) {
    if (!row.deviceId) continue;
    const rows = groups.get(row.deviceId) || [];
    rows.push(row);
    groups.set(row.deviceId, rows);
  }
  const devices = [];
  for (const [deviceId, rows] of groups) {
    if (
      !rows.every(
        (row) =>
          isWaiting(row) &&
          Number.isFinite(Date.parse(row.reportedAt)) &&
          Date.parse(row.reportedAt) <= now + 300000,
      )
    )
      continue;
    const newest = Math.max(...rows.map((row) => Date.parse(row.reportedAt)));
    const before = old.get(deviceId);
    const retained = Date.parse(before?.since);
    // Without script evidence for this device nothing is known about its silence: count in full.
    const contactAt = contact?.at(deviceId) || null;
    const known = Date.parse(before?.contactAt);
    const silence =
      observed && contactAt && contactAt - known > silentAfterMs ? contactAt - known : 0;
    const offlineMs = (before?.offlineMs || 0) + silence;
    devices.push({
      deviceId,
      since: new Date(
        Number.isFinite(retained) && retained <= now ? Math.min(retained, newest) : newest,
      ).toISOString(),
      ...(contactAt ? { contactAt: new Date(contactAt).toISOString() } : {}),
      ...(offlineMs ? { offlineMs } : {}),
      ...(contact?.reporting && contactAt && now - contactAt > silentAfterMs
        ? { silentSince: contactAt }
        : {}),
    });
  }
  if (!devices.length) {
    if (previous) store.remove('updateHealthWaiting', id);
    return new Map();
  }
  const since = devices.map((row) => row.since).sort()[0];
  store.put('updateHealthWaiting', {
    id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: report.appId,
    application: report.name || report.appId,
    version,
    devices,
    deviceCount: devices.length,
    since,
    waitingDays: Math.floor(Math.max(...devices.map((row) => waitedMs(row, now))) / 86400000),
    observedAt: new Date(now).toISOString(),
    evidenceAt: report.collectedAt,
    reportId: report.id,
    ...(recipeId ? { recipeId } : {}),
  });
  return new Map(devices.map((row) => [row.deviceId, row]));
}
export function runningAppWaitingView(store, tenant, now) {
  if (!tenant.directoryId) return [];
  const published = store.db.prepare(
    "SELECT 1 FROM records WHERE kind='publication' AND tenant=? AND json_extract(body,'$.appId')=? AND coalesce(json_extract(body,'$.deletedAt'),'')='' AND (coalesce(json_extract(body,'$.directoryId'),'')='' OR json_extract(body,'$.directoryId')=?) LIMIT 1",
  );
  return store
    .all('updateHealthWaiting', tenant.id)
    .filter(
      (row) =>
        row.directoryId === tenant.directoryId &&
        store.get(
          'deploymentTelemetry',
          row.reportId || JSON.stringify([tenant.id, row.appId]),
          tenant.id,
        ) &&
        published.get(tenant.id, row.appId, tenant.directoryId),
    )
    .map(({ devices, ...row }) => {
      const recipe = row.recipeId && store.get('recipe', row.recipeId, tenant.id),
        markerId = recipe && updateMarkerId(recipe),
        version = normalizeMarkerVersion(row.version),
        maxAge = 86400000;
      return {
        ...row,
        devices: [...(devices || [])]
          .sort(
            (a, b) =>
              String(a.since).localeCompare(String(b.since)) ||
              a.deviceId.localeCompare(b.deviceId),
          )
          .slice(0, maxWaitingDevices)
          .map(({ deviceId, since }) => {
            const evidence =
              markerId && store.get('remediationEvidence', tenant.id + ':' + deviceId, tenant.id);
            const age = now - Date.parse(evidence?.markersAt || evidence?.lastStateUpdateAt);
            const reason =
              evidence?.directoryId === tenant.directoryId && age >= 0 && age <= maxAge
                ? deviceWaitReason(evidence, markerId, version, now, maxAge)
                : null;
            return { deviceId, since, ...(reason ? { reason } : {}) };
          }),
        devicesTruncated: (devices?.length || 0) > maxWaitingDevices,
        evidenceStale:
          !Number.isFinite(Date.parse(row.evidenceAt)) ||
          Date.parse(row.evidenceAt) > now + 300000 ||
          now - Date.parse(row.evidenceAt) >= 86400000,
      };
    });
}
