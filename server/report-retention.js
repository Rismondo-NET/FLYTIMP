import { storedAppInventory } from './assignment-evidence.js';
import { appRemovalInDirectory, publicationInDirectory } from './write-gate.js';
import { reportEvidenceFreshnessMs } from './reporting-summary.js';
import { resolveHoldMs, resolveInactiveUpdateHealthIssue } from './update-health-resolution.js';

export const reportRetentionKind = 'deploymentReportRetention';
export const reportRetentionGraceMs = 7 * 86400000;
const confirmationDelayMs = 86400000;
const batchSize = 20;
const win32App = '#microsoft.graph.win32LobApp';
const reportKey = (tenant, appId) => JSON.stringify([tenant.id, appId]);
const inventoryContexts = new WeakMap();
const trustInputs = ['tenant', 'inventory', 'publication', 'deploymentLink', 'appRemoval'];
const reportFields = `json_extract(r.body,'$.appId') AS appId,
  json_extract(r.body,'$.appType') AS appType,
  json_extract(r.body,'$.appStatus') AS appStatus,
  json_extract(r.body,'$.collectedAt') AS collectedAt,
  json_extract(r.body,'$.startedAt') AS startedAt`;

export function reportAbsenceConfirmed(marker) {
  return !!marker?.confirmedAt && (marker.source === 'deletion' || !!marker.firstCheckedAt);
}

export function storedReportAbsences(store, tenant, { confirmedOnly = false } = {}) {
  return new Map(
    store
      .all(reportRetentionKind, tenant.id)
      .filter(
        (row) =>
          row.directoryId === tenant.directoryId && (!confirmedOnly || reportAbsenceConfirmed(row)),
      )
      .map((row) => [row.appId, row]),
  );
}

export function storedRetentionContext(store, tenant, now) {
  let contexts = inventoryContexts.get(store);
  if (!contexts) inventoryContexts.set(store, (contexts = new Map()));
  const cached = contexts.get(tenant.id);
  // Store revisions avoid rereading the roster's checkedAt and app list on every tick.
  // Other SQLite connections can also replace the roster or a publication.
  const revision = store.revisions(trustInputs),
    external = store.db.prepare('PRAGMA data_version').get().data_version;
  const sameRecords =
    cached?.directoryId === tenant.directoryId &&
    cached.revision === revision &&
    cached.external === external;
  // Some scheduler callers provide only the tenant ID and directory ID. Project the
  // one field instead of parsing the whole tenant record on every cold page.
  const directoryChangedAt = Object.hasOwn(tenant, 'directoryChangedAt')
    ? tenant.directoryChangedAt
    : sameRecords
      ? cached.directoryChangedAt
      : (store.db
          .prepare(
            "SELECT json_extract(body,'$.directoryChangedAt') AS at FROM records WHERE kind='tenant' AND id=?",
          )
          .get(tenant.id)?.at ?? undefined);
  if (sameRecords && cached.directoryChangedAt === directoryChangedAt) {
    const checked = Date.parse(cached.value.inventory.checkedAt);
    const fresh = checked <= now + 300000 && now - checked <= reportEvidenceFreshnessMs;
    if (fresh === cached.value.inventory.fresh) return cached.value;
  }
  const inventory = storedAppInventory(store, tenant, now);
  // Uploads can leave publications unbound. Only the current directory's roster can make a line visible.
  const publications = store.db
    .prepare(
      `SELECT kind, json_extract(body,'$.appId') AS appId, json_extract(body,'$.recipeId') AS recipeId,
            json_extract(body,'$.updatesOnly') AS updatesOnly, json_extract(body,'$.version') AS version,
            coalesce(json_extract(body,'$.createdAt'),'') AS createdAt,
            json_extract(body,'$.deletedAt') AS deletedAt,
            json_extract(body,'$.directoryId') AS directoryId
     FROM records WHERE kind IN ('publication','deploymentLink') AND tenant=?
       AND coalesce(json_extract(body,'$.directoryId'),'') IN ('',?)`,
    )
    .all(tenant.id, tenant.directoryId);
  const scope = { ...tenant, directoryChangedAt };
  const removals = new Map(
    store
      .all('appRemoval', tenant.id)
      .filter((row) => appRemovalInDirectory(scope, row))
      .map((row) => [row.appId, row]),
  );
  const bindings = new Map();
  const lines = new Map();
  const checkedAt = Date.parse(inventory.checkedAt);
  for (const row of publications) {
    const publication = { ...row, directoryId: row.directoryId ?? undefined };
    if (!publication.appId || !publicationInDirectory(scope, publication)) continue;
    const matches = bindings.get(publication.appId) || [];
    matches.push(publication);
    bindings.set(publication.appId, matches);
    const removal = removals.get(publication.appId);
    if (
      !inventory.fresh ||
      publication.kind !== 'publication' ||
      !publication.recipeId ||
      publication.deletedAt ||
      !(Date.parse(publication.createdAt) <= checkedAt) ||
      removal?.status === 'deleted'
    )
      continue;
    const key = JSON.stringify([publication.recipeId, !!publication.updatesOnly]);
    const visible = inventory.apps.has(publication.appId);
    const line = lines.get(key);
    if (visible || !line || (!line.visible && !line.version))
      lines.set(key, {
        recipeId: String(publication.recipeId),
        visible,
        version: publication.version,
      });
  }
  const invisible = [...lines.values()].filter((line) => !line.visible);
  const trusted = lines.size > 0 && invisible.length * 2 <= lines.size;
  const profiles = new Map();
  if (!trusted)
    for (const { recipeId, version } of invisible)
      if (version || !profiles.has(recipeId)) profiles.set(recipeId, { recipeId, version });
  const value = {
    inventory,
    bindings,
    removals,
    trusted,
    invisibleProfiles: [...profiles.values()],
  };
  contexts.set(tenant.id, {
    directoryId: tenant.directoryId,
    directoryChangedAt,
    revision,
    external,
    value,
  });
  return value;
}

export function reportRetentionFailure(store, tenant) {
  return store.db
    .prepare(
      `SELECT min(json_extract(body,'$.removalFailedAt')) AS since
     FROM records WHERE kind='deploymentReportRetention' AND tenant=?
       AND json_extract(body,'$.directoryId')=? AND json_extract(body,'$.removalFailureCount')>=3`,
    )
    .get(tenant.id, tenant.directoryId)?.since;
}

export class ReportRetention {
  /** @param {import('./device-reporting.js').DeviceReporting} reporting */
  constructor(reporting) {
    this.reporting = reporting;
    this.store = reporting.store;
    this.now = reporting.now;
    this.cursor = '';
    this.errors = new Set();
  }
  marker(tenant, appId) {
    const marker = this.store.get(reportRetentionKind, reportKey(tenant, appId), tenant.id);
    return marker?.directoryId === tenant.directoryId ? marker : null;
  }
  batch() {
    // The latest report and its schedule share one ID. Include markers so that an app
    // that returns can resume collection even after its saved report has been purged.
    return this.store.db
      .prepare(
        `WITH reports AS (
           SELECT id FROM records WHERE kind='deploymentTelemetry' AND id>? ORDER BY id LIMIT ?
         ), schedules AS (
           SELECT id FROM records WHERE kind='deploymentReportSchedule' AND id>? ORDER BY id LIMIT ?
         ), markers AS (
           SELECT id FROM records WHERE kind='deploymentReportRetention' AND id>? ORDER BY id LIMIT ?
         )
         SELECT id FROM reports UNION SELECT id FROM schedules UNION SELECT id FROM markers
         ORDER BY id LIMIT ?`,
      )
      .all(this.cursor, batchSize, this.cursor, batchSize, this.cursor, batchSize, batchSize);
  }
  covered(row, bindings) {
    return row.appType
      ? row.appType === win32App
      : bindings.some((binding) => binding.kind === 'publication');
  }
  evidence(row, tenant, context, marker, now) {
    const { inventory, bindings: publications, removals } = context;
    const bindings = publications.get(row.appId) || [];
    const reportAt = Date.parse(row.startedAt || row.collectedAt);
    const publishedAt = Math.max(
      -Infinity,
      ...bindings.map((binding) => Date.parse(binding.createdAt)).filter(Number.isFinite),
    );
    const knownAt = Number.isFinite(reportAt) ? Math.max(reportAt, publishedAt) : publishedAt;
    const presentAt =
      row.appStatus === 'available' && Number.isFinite(reportAt) ? reportAt : -Infinity;
    const removal = removals.get(row.appId);
    const removalAt =
      removal?.status === 'deleted' &&
      (removal.directoryId === tenant.directoryId ||
        (!removal.directoryId && Number.isFinite(knownAt)))
        ? Date.parse(removal.deletedAt)
        : NaN;
    const retiredAt = Math.max(
      Number.isFinite(removalAt) ? removalAt : -Infinity,
      ...(bindings.every((binding) => !!binding.deletedAt)
        ? bindings.map((binding) => Date.parse(binding.deletedAt)).filter(Number.isFinite)
        : []),
    );
    const firstAbsenceAt = Date.parse(marker?.firstCheckedAt || marker?.goneAt);
    const checkedAt = Date.parse(inventory.checkedAt);
    if (
      (inventory.present(row.appId) && checkedAt >= retiredAt && !(checkedAt < firstAbsenceAt)) ||
      (presentAt > retiredAt && presentAt > firstAbsenceAt)
    )
      return { present: true };
    if (
      retiredAt >= Math.max(publishedAt, presentAt) &&
      Number.isFinite(retiredAt) &&
      retiredAt <= now
    )
      return { source: 'deletion', absentSince: retiredAt };
    // This inventory covers Win32 LOB apps. A publication or recorded app type
    // establishes roster coverage. An external link alone does not establish the type.
    if (
      context.trusted &&
      this.covered(row, bindings) &&
      Number.isFinite(knownAt) &&
      inventory.missing({ appId: row.appId, createdAt: new Date(knownAt).toISOString() })
    )
      return { source: 'inventory', absentSince: checkedAt };
    return {};
  }
  openIssues(tenant, appId) {
    return this.store
      .all('updateHealthIssue', tenant.id)
      .filter(
        (issue) =>
          issue.directoryId === tenant.directoryId &&
          issue.appId === appId &&
          issue.status === 'open',
      );
  }
  removalBlocker(tenant, appId, issues, now) {
    return (
      this.reporting.reportRemovalBlockers(tenant, appId)[0] ||
      (issues.some((issue) => now - Date.parse(issue.lastSeenAt) < resolveHoldMs) &&
        'update-health')
    );
  }
  deferral(tenant, appId, marker, now) {
    if (marker.source === 'inventory' && !storedRetentionContext(this.store, tenant, now).trusted)
      return 'inventory-untrusted';
    if (!reportAbsenceConfirmed(marker) && !marker.removalFailureCount)
      return 'awaiting-confirmation';
    try {
      return (
        this.removalBlocker(tenant, appId, this.openIssues(tenant, appId), now) ||
        (marker.removalFailureCount ? 'removal-failed' : 'pending-removal')
      );
    } catch (error) {
      if (marker.removalFailureCount) return 'removal-failed';
      throw error;
    }
  }
  deferRemoval(marker) {
    if (marker?.removalFailureCount)
      this.store.put(reportRetentionKind, {
        ...marker,
        removalFailureCount: undefined,
        removalFailedAt: undefined,
      });
    return 0;
  }
  process(row, tenant, context, now) {
    const appId = row.appId;
    let marker = this.marker(tenant, appId);
    const evidence = this.evidence(row, tenant, context, marker, now);
    if (evidence.present) {
      if (marker) this.store.remove(reportRetentionKind, marker.id);
      return 0;
    }
    if (!evidence.source) return this.deferRemoval(marker);
    const at = new Date(now).toISOString(),
      localDeletion = evidence.source === 'deletion';
    if (
      !marker ||
      (localDeletion && marker.source !== 'deletion') ||
      (marker.source === 'inventory' && !marker.firstCheckedAt)
    ) {
      const goneAt = new Date(Math.max(now, evidence.absentSince)).toISOString();
      this.store.put(reportRetentionKind, {
        id: reportKey(tenant, appId),
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        appId,
        goneAt,
        source: evidence.source,
        ...(localDeletion
          ? { confirmedAt: goneAt }
          : {
              firstCheckedAt: new Date(evidence.absentSince).toISOString(),
            }),
      });
      return 0;
    }
    if (
      !reportAbsenceConfirmed(marker) &&
      evidence.absentSince - Date.parse(marker.firstCheckedAt) >= confirmationDelayMs
    )
      marker = this.store.put(reportRetentionKind, {
        ...marker,
        confirmedAt: new Date(evidence.absentSince).toISOString(),
      });
    if (
      marker.purgedAt ||
      !reportAbsenceConfirmed(marker) ||
      !(now - Date.parse(marker.goneAt) >= reportRetentionGraceMs)
    )
      return this.deferRemoval(marker);
    const issues = this.openIssues(tenant, appId);
    if (this.removalBlocker(tenant, appId, issues, now)) return this.deferRemoval(marker);
    for (const issue of issues)
      resolveInactiveUpdateHealthIssue(this.store, issue, 'unpublished', at);
    const removed = this.reporting.removeReportData(tenant, appId);
    this.store.put(reportRetentionKind, {
      ...marker,
      purgedAt: at,
      removalFailureCount: undefined,
      removalFailedAt: undefined,
    });
    return removed;
  }
  recordFailure(tenant, appId, now) {
    const marker = this.marker(tenant, appId);
    if (
      !marker ||
      marker.purgedAt ||
      marker.removalFailureCount >= 3 ||
      !(now - Date.parse(marker.goneAt) >= reportRetentionGraceMs)
    )
      return;
    this.store.put(reportRetentionKind, {
      ...marker,
      removalFailureCount: (marker.removalFailureCount || 0) + 1,
      removalFailedAt: marker.removalFailedAt || new Date(now).toISOString(),
    });
  }
  auditError(error) {
    const message = String(error?.message || error).slice(0, 300);
    if (this.errors.has(message)) return;
    this.errors.add(message);
    try {
      this.store.audit('scheduler', '', 'deployment.reporting.retention.failed', { message });
    } catch {
      // The report scheduler can continue if the retention audit is unavailable.
    }
  }
  tick() {
    const batch = this.batch(),
      now = this.now(),
      totals = new Map();
    // Advance the cursor even if one of these records cannot be processed.
    this.cursor = batch.length < batchSize ? '' : String(batch.at(-1).id);
    if (!batch.length) return;
    const readRecord = this.store.db.prepare(
      `SELECT r.tenant, json_extract(r.body,'$.directoryId') AS directoryId, ${reportFields}
       FROM records r JOIN records t ON t.kind='tenant' AND t.id=r.tenant
       WHERE r.id=? AND r.kind IN ('deploymentTelemetry','deploymentReportSchedule','deploymentReportRetention')
         AND json_extract(r.body,'$.directoryId')=json_extract(t.body,'$.directoryId')
       ORDER BY CASE r.kind WHEN 'deploymentTelemetry' THEN 0 ELSE 1 END LIMIT 1`,
    );
    for (const { id } of batch) {
      /** @type {{tenant?: {id: string, directoryId: string}, appId?: string}} */
      const attempt = {};
      try {
        const result = this.store.transaction(() => {
          const row = readRecord.get(id);
          if (!row?.appId) return null;
          const tenant = { id: String(row.tenant), directoryId: String(row.directoryId) },
            appId = String(row.appId);
          attempt.tenant = tenant;
          attempt.appId = appId;
          const records = this.process(
            { ...row, appId },
            tenant,
            storedRetentionContext(this.store, tenant, now),
            now,
          );
          return { tenantId: tenant.id, records };
        });
        if (!result?.records) continue;
        const { tenantId, records } = result;
        const total = totals.get(tenantId) || { customerId: tenantId, reports: 0, records: 0 };
        total.reports++;
        total.records += records;
        totals.set(tenantId, total);
      } catch (error) {
        this.auditError(error);
        if (attempt.tenant && attempt.appId) {
          try {
            this.recordFailure(attempt.tenant, attempt.appId, now);
          } catch (recordError) {
            this.auditError(recordError);
          }
        }
      }
    }
    if (totals.size)
      this.store.audit('scheduler', '', 'deployment.reporting.retention', {
        customers: [...totals.values()].sort((a, b) => a.customerId.localeCompare(b.customerId)),
      });
  }
}
