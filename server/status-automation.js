// Keeps status current without operator clicks: device installation reports for each application's
// current Intune apps, assignment/inventory checks, installed software and permission checks.
// Only read operations are scheduled; manual per-app report schedules are left as configured.
import { z } from 'zod';
import { settledRefreshDue } from './inventory-settle.js';
import { newestPublicationFirst, orderedDeploymentLine } from './assignment-inheritance.js';
import {
  inactiveReportingApps,
  reportingDeploymentLines,
  storedAssignmentStatus,
} from './assignment-evidence.js';
import { storedReportAbsences, storedRetentionContext } from './report-retention.js';
import { reportingAppLimit } from './device-reporting.js';
import { currentReports } from './report-index.js';

const hour = 3600000;
// The settled-refresh condition reads the customer's job list, so it is evaluated at most once a minute.
const settleCheckMs = 60000;
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
export const statusAutomationSchema = z
  .object({
    enabled: z.boolean(),
    intervalHours: z.number().int().min(1).max(168),
    expectedDirectoryId: z.string().min(1).max(200),
    maxApps: reportingAppLimit.optional(),
  })
  .strict();
export const defaultStatusAutomation = { enabled: true, intervalHours: 12 };
// Same identity as DeviceReporting schedules, so an app never gets a second schedule row.
const reportKey = (tenantId, appId) => JSON.stringify([tenantId, appId]);

export class StatusAutomation {
  /**
   * @param {import('./store.js').Store} store
   * @param {{deviceReporting?: import('./device-reporting.js').DeviceReporting, softwareDiscovery?: import('./software-discovery.js').SoftwareDiscovery, inventory?: import('./inventory.js').Inventory, permissions?: import('./permissions.js').PermissionCheck, now?: () => number, maxApps?: number, retryMs?: number, reconcileMs?: number}} [options]
   */
  constructor(
    store,
    {
      deviceReporting,
      softwareDiscovery,
      inventory,
      permissions,
      now = store.now,
      maxApps = 100,
      retryMs = 30 * 60000,
      reconcileMs = 60000,
    } = {},
  ) {
    this.store = store;
    this.deviceReporting = deviceReporting;
    this.softwareDiscovery = softwareDiscovery;
    this.inventory = inventory;
    this.permissions = permissions;
    this.now = now;
    this.maxApps = reportingAppLimit.parse(maxApps);
    this.retryMs = retryMs;
    this.reconcileMs = reconcileMs;
    this.attempts = new Map();
    this.running = false;
  }
  config(tenantId, directoryId = this.store.get('tenant', tenantId)?.directoryId) {
    const row = this.store.get('statusAutomation', tenantId, tenantId);
    const configured = reportingAppLimit.safeParse(row?.maxApps);
    return row && directoryId && row.directoryId === directoryId
      ? {
          enabled: row.enabled,
          intervalHours: row.intervalHours,
          maxApps: configured.success ? configured.data : this.maxApps,
          changedBy: row.changedBy,
          updatedAt: row.updatedAt,
          configured: true,
        }
      : { ...defaultStatusAutomation, maxApps: this.maxApps, configured: false };
  }
  targets(tenantId, schedules = undefined) {
    const directoryId = this.store.db
      .prepare(
        "SELECT json_extract(body,'$.directoryId') AS directoryId FROM records WHERE kind='tenant' AND id=?",
      )
      .get(tenantId)?.directoryId;
    if (typeof directoryId !== 'string' || !directoryId) return [];
    const tenant = { id: tenantId, directoryId },
      lines = reportingDeploymentLines(this.store, tenant);
    if (!lines.size) return [];
    const now = this.now(),
      assignmentStatus = storedAssignmentStatus(this.store, tenant, now),
      confirmedAbsences = storedReportAbsences(this.store, tenant, { confirmedOnly: true }),
      retention = confirmedAbsences.size ? storedRetentionContext(this.store, tenant, now) : null,
      goneApps = new Set(
        retention?.trusted
          ? [...confirmedAbsences.keys()].filter((appId) => !retention.inventory.present(appId))
          : [],
      ),
      openIssues = new Set(
        this.store
          .all('updateHealthIssue', tenantId)
          .filter((issue) => issue.directoryId === directoryId && issue.status === 'open')
          .map((issue) => issue.appId),
      ),
      monitored = new Set(
        schedules
          ? schedules
              .filter((r) => r.directoryId === directoryId && r.automatic && r.enabled)
              .map((r) => r.appId)
          : this.store.db
              .prepare(
                `SELECT json_extract(body,'$.appId') AS appId FROM records
               WHERE kind='deploymentReportSchedule' AND tenant=? AND json_extract(body,'$.directoryId')=?
                 AND json_type(body,'$.automatic')='true' AND json_type(body,'$.enabled')='true'`,
              )
              .all(tenantId, directoryId)
              .map((r) => r.appId),
      ),
      candidates = new Map();
    const include = (publication, priority) => {
      if (goneApps.has(publication.appId)) return;
      const current = candidates.get(publication.appId);
      if (!current || priority < current.priority)
        candidates.set(publication.appId, { publication, priority });
    };
    for (const line of lines.values()) {
      const statuses = orderedDeploymentLine(line, !!line[0].updatesOnly).map((publication) => ({
        publication,
        assigned: assignmentStatus(publication),
      }));
      const source = statuses.find(
        (p) => p.assigned === true && !goneApps.has(p.publication.appId),
      );
      // An upload that a fresh, complete inventory no longer lists has nothing to report on.
      if (!assignmentStatus.missing(statuses[0].publication)) include(statuses[0].publication, 3);
      if (source) include(source.publication, 0);
      // Confirmed assignments rank first. Unknown assignments with open issues
      // rank ahead of other monitored unknown apps and new uploads.
      for (const { publication, assigned } of statuses) {
        if (assigned === false) continue;
        if (openIssues.has(publication.appId)) include(publication, assigned === true ? 0 : 1);
        else if (monitored.has(publication.appId)) include(publication, assigned === true ? 0 : 2);
      }
    }
    return [...candidates.values()]
      .sort(
        (a, b) =>
          a.priority - b.priority ||
          newestPublicationFirst(a.publication, b.publication) ||
          a.publication.id.localeCompare(b.publication.id),
      )
      .slice(0, this.config(tenantId, directoryId).maxApps)
      .map(({ publication: p }) => ({
        appId: p.appId,
        recipeId: p.recipeId,
        publicationId: p.id,
        version: p.version,
        updatesOnly: !!p.updatesOnly,
      }));
  }
  reconcile(tenant) {
    if (!tenant?.directoryId) return { created: 0, updated: 0, disabled: 0 };
    const schedules = this.store
      .all('deploymentReportSchedule', tenant.id)
      .filter((r) => r.directoryId === tenant.directoryId);
    const config = this.config(tenant.id),
      targets = config.enabled ? this.targets(tenant.id, schedules) : [],
      wanted = new Set(targets.map((t) => t.appId));
    let created = 0,
      updated = 0,
      disabled = 0;
    targets.forEach((target, index) => {
      const row = schedules.find((r) => r.appId === target.appId);
      // Stagger first collections so a customer's apps are not exported all at once.
      const firstRun = new Date(this.now() + Math.min(index, 60) * 2 * 60000).toISOString();
      if (this.deviceReporting?.scheduleStatus(tenant.id, target.appId).optedOut) return;
      if (!row) {
        this.store.put('deploymentReportSchedule', {
          id: reportKey(tenant.id, target.appId),
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          appId: target.appId,
          enabled: true,
          intervalHours: config.intervalHours,
          nextRunAt: firstRun,
          failureCount: 0,
          automatic: true,
          changedBy: 'status-automation',
        });
        created++;
        return;
      }
      if (!row.automatic) return;
      if (!row.enabled || row.intervalHours !== config.intervalHours) {
        const next =
          row.enabled && row.nextRunAt
            ? new Date(
                Math.min(Date.parse(row.nextRunAt), this.now() + config.intervalHours * hour),
              ).toISOString()
            : firstRun;
        this.store.put('deploymentReportSchedule', {
          ...row,
          enabled: true,
          intervalHours: config.intervalHours,
          nextRunAt: next,
          changedBy: 'status-automation',
        });
        updated++;
      }
    });
    const unwanted = schedules.filter((r) => r.automatic && r.enabled && !wanted.has(r.appId));
    // Let retention handle the schedule while it has a trusted list. Otherwise normal
    // target selection already applies the assignment inventory's absence guard.
    const retention =
      config.enabled && unwanted.length
        ? storedRetentionContext(this.store, tenant, this.now())
        : null;
    const retained = retention?.trusted ? storedReportAbsences(this.store, tenant) : new Map();
    const pending = new Set();
    if (retention?.trusted) {
      for (const publication of this.store.all('publication', tenant.id))
        if (
          !publication.deletedAt &&
          (!publication.directoryId || publication.directoryId === tenant.directoryId) &&
          retention.inventory.missing(publication)
        )
          pending.add(publication.appId);
    }
    for (const row of unwanted) {
      if (retained.has(row.appId) || pending.has(row.appId)) continue;
      this.store.put('deploymentReportSchedule', {
        ...row,
        enabled: false,
        nextRunAt: null,
        changedBy: 'status-automation',
      });
      disabled++;
    }
    return { created, updated, disabled };
  }
  due(key, intervalMs) {
    const last = this.attempts.get(key) || 0;
    return this.now() - last >= intervalMs;
  }
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      for (const tenant of this.store
        .all('tenant')
        .filter((t) => t.directoryId && t.connectionStatus === 'connected')) {
        if (this.stopped) return;
        try {
          // New publications get report schedules within a minute; the scan itself stays cheap between ticks.
          if (this.due('reconcile:' + tenant.id, this.reconcileMs)) {
            this.attempts.set('reconcile:' + tenant.id, this.now());
            this.reconcile(tenant);
          }
          const config = this.config(tenant.id);
          if (!config.enabled) continue;
          const interval = config.intervalHours * hour;
          const credentials =
            !!tenant.clientId && !!(tenant.secretEncrypted || tenant.certificateThumbprint);
          if (
            credentials &&
            this.permissions?.stale(tenant.id) &&
            this.due('permissions:' + tenant.id, this.retryMs)
          ) {
            this.attempts.set('permissions:' + tenant.id, this.now());
            await this.permissions.check(tenant, { actor: 'status-automation' });
          }
          const inventory = this.store.get('inventory', tenant.id, tenant.id),
            inventoryAge =
              inventory?.directoryId === tenant.directoryId
                ? this.now() - Date.parse(inventory.checkedAt)
                : Infinity;
          // A snapshot older than a settled assignment change is refreshed once, without waiting for the interval.
          let settled = false;
          if (inventoryAge < interval && this.due('settle:' + tenant.id, settleCheckMs)) {
            this.attempts.set('settle:' + tenant.id, this.now());
            settled = settledRefreshDue(
              inventory,
              this.store.overviews('job', tenant.id),
              this.now(),
            );
          }
          const waitingForPublication = inventory?.pending?.length && inventoryAge >= 60000;
          if (
            (inventoryAge >= interval || settled || waitingForPublication) &&
            this.due('inventory:' + tenant.id, waitingForPublication ? 60000 : this.retryMs)
          ) {
            this.attempts.set('inventory:' + tenant.id, this.now());
            await this.inventory?.sync(tenant).catch((error) =>
              this.store.audit('status-automation', tenant.id, 'status.inventory.failed', {
                error: String(error.message).slice(0, 300),
              }),
            );
          }
          if (
            this.softwareDiscovery &&
            this.inventoryPermitted(tenant.id) &&
            this.due('software:' + tenant.id, this.retryMs)
          ) {
            const status = this.softwareDiscovery.status(tenant.id);
            const explicit = this.store.get('softwareDiscoveryConfig', tenant.id, tenant.id),
              saved =
                explicit && (!explicit.directoryId || explicit.directoryId === tenant.directoryId)
                  ? explicit
                  : null;
            const due = saved
              ? saved.enabled &&
                this.now() - Date.parse(status.checkedAt || '2000-01-01') >=
                  saved.intervalHours * hour
              : status.stale;
            if (
              due &&
              (!this.softwareDiscovery.due ||
                this.softwareDiscovery.due(tenant, saved || { enabled: true, intervalHours: 24 }))
            ) {
              this.attempts.set('software:' + tenant.id, this.now());
              await this.softwareDiscovery
                .refresh(tenant, { actor: 'status-automation', force: !status.error })
                .catch(() => {});
            }
          }
        } catch (error) {
          try {
            this.store.audit('status-automation', tenant.id, 'status.automation.failed', {
              error: String(error.message).slice(0, 300),
            });
          } catch {
            return;
          }
        }
      }
    } finally {
      this.running = false;
    }
  }
  inventoryPermitted(tenantId) {
    const check = this.permissions?.latest(tenantId);
    if (check?.roles)
      return check.roles.some((r) =>
        [
          'DeviceManagementManagedDevices.Read.All',
          'DeviceManagementManagedDevices.ReadWrite.All',
        ].includes(r),
      );
    return this.softwareDiscovery?.status(tenantId)?.permissionStatus === 'granted';
  }
  view(tenantId) {
    const tenant = this.store.get('tenant', tenantId);
    if (!tenant) fail('Customer not found', 404);
    const config = this.config(tenantId),
      targets = this.targets(tenantId);
    const schedules = this.store
      .all('deploymentReportSchedule', tenantId)
      .filter((r) => r.directoryId === tenant.directoryId && r.enabled);
    const inventory = this.store.get('inventory', tenantId, tenantId),
      software = this.softwareDiscovery?.status(tenantId);
    const failing = schedules.filter((r) => (r.failureCount || 0) >= 3);
    return {
      tenantId,
      directoryId: tenant.directoryId || null,
      ...config,
      apps: targets.length,
      scheduledApps: schedules.length,
      automaticSchedules: schedules.filter((r) => r.automatic).length,
      lastCollectedAt: this.store
        .prepare(
          `SELECT max(json_extract(body,'$.collectedAt')) AS at FROM ${currentReports} WHERE json_extract(body,'$.directoryId')=?`,
        )
        .get(tenantId, tenant.directoryId || null).at,
      nextRunAt:
        schedules
          .map((r) => r.nextRunAt)
          .filter(Boolean)
          .sort()[0] || null,
      overdueCount: schedules.filter(
        (r) => r.nextRunAt && this.now() - Date.parse(r.nextRunAt) > r.intervalHours * hour,
      ).length,
      failing: failing.map((r) => ({
        appId: r.appId,
        failureCount: r.failureCount,
        lastError: r.lastError?.message || r.lastError || null,
        lastRunAt: r.lastRunAt || null,
      })),
      assignmentsCheckedAt:
        inventory?.directoryId === tenant.directoryId ? inventory.checkedAt : null,
      installedSoftware: {
        permitted: this.inventoryPermitted(tenantId),
        checkedAt: software?.checkedAt || null,
        error: software?.error || null,
      },
      permissionsCheckedAt: this.permissions?.latest(tenantId)?.checkedAt || null,
    };
  }
  save(tenant, input, actor) {
    const data = statusAutomationSchema.parse(input);
    if (!tenant.directoryId)
      fail('Connect this customer to Intune before configuring status updates');
    if (data.expectedDirectoryId !== tenant.directoryId)
      fail('Customer connection changed. Reload before saving.');
    const old = this.store.get('statusAutomation', tenant.id, tenant.id);
    const maxApps =
      data.maxApps ?? (old?.directoryId === tenant.directoryId ? old.maxApps : undefined);
    const row = this.store.put('statusAutomation', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      enabled: data.enabled,
      intervalHours: data.intervalHours,
      maxApps,
      changedBy: actor,
    });
    this.reconcile(this.store.get('tenant', tenant.id));
    this.store.audit(actor, tenant.id, 'status.automation.saved', {
      enabled: data.enabled,
      intervalHours: data.intervalHours,
      maxApps,
    });
    return { ...this.view(tenant.id), saved: row.updatedAt };
  }
  // Overview follows apps still in scope. Application pages can also show inactive app history.
  /** @param {string} tenantId
   * @param {{includeInactive?: boolean, publications?: any[], recipes?: any[], observed?: any}} [options] */
  summaries(tenantId, { includeInactive = false, ...evidence } = {}) {
    const tenant = this.store.get('tenant', tenantId);
    if (!tenant?.directoryId || !this.deviceReporting) return [];
    const inactiveApps = includeInactive
      ? null
      : inactiveReportingApps(this.store, tenant, this.now());
    const { apps } = this.deviceReporting.dashboard(
      tenantId,
      { brief: true, applications: includeInactive, ...evidence },
      { tenantId, tenant },
    );
    return apps
      .filter((a) => !inactiveApps?.has(a.appId))
      .map((a) => {
        return {
          appId: a.appId,
          requiredVersion: a.requiredVersion,
          deploymentPurpose: a.deploymentPurpose,
          collectedAt: a.collectedAt,
          freshness: a.collectionFreshness,
          complete: a.complete,
          appStatus: a.appStatus,
          observedDevices: a.summary.observedDevices,
          noSignedInUserDevices: a.summary.noSignedInUserDevices,
          counts: a.summary.counts,
          figures: a.figures,
          ...(a.applications ? { applications: a.applications } : {}),
        };
      });
  }
}

export function registerStatusAutomation(scoped, { statusAutomation }) {
  scoped.get('/status-automation', (req, res) => res.json(statusAutomation.view(req.tenant.id)));
  scoped.put('/status-automation', (req, res) =>
    res.json(statusAutomation.save(req.tenant, req.body, req.user.id)),
  );
}
