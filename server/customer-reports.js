import { createHash, randomUUID } from 'node:crypto';
import { systemNow } from './clock.js';
import { reportingLineVersions } from './assignment-evidence.js';
import { z } from 'zod';
import { notificationLocalTime, reportConsoleUrlRequired } from './notifications.js';
import { notificationConsoleUrl } from './notification-email.js';
import { withoutAddressCredentials } from './address-credentials.js';
import {
  renderCustomerHtml,
  renderCustomerCsv,
  renderCustomerPdf,
} from './customer-report-artifacts.js';
import { seedVersionObservations, versionObservationId } from './report-version-observations.js';
import { cachedRiskFindings } from './cached-risk-findings.js';
import { customerReportBranding } from './customer-report-branding.js';
import { captureReportRisk, reportRiskSummary, reportRiskTrend } from './customer-report-risk.js';

const fail = (message, status = 400) => {
  throw Object.assign(Error(message), { status });
};
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => new Date(v).toISOString().slice(0, 10) === v, 'Use a valid date');
const label = z.string().trim().min(1).max(160);
const day = 86400000;
const isoDate = (time) => new Date(time).toISOString().slice(0, 10);
function cycleStart(date, cadence) {
  if (!date) return null;
  if (cadence === 'monthly') return date.slice(0, 7) + '-01';
  if (cadence === 'weekly') {
    const utc = new Date(date);
    return isoDate(utc.getTime() - ((utc.getUTCDay() + 6) % 7) * day);
  }
  return date;
}

function previousPeriod(cycle, cadence, timezone) {
  const end = Date.parse(cycle) - day;
  return {
    startDate: cadence === 'weekly' ? isoDate(end - 6 * day) : isoDate(end).slice(0, 7) + '-01',
    endDate: isoDate(end),
    timezone,
  };
}

const policySchema = z
  .object({
    brand: label,
    accent: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    timezone: z.string().max(100),
    freshHours: z.number().int().min(1).max(720),
    targets: z
      .array(z.object({ name: label, days: z.number().int().min(1).max(365) }).strict())
      .min(1)
      .max(20),
    classes: z.array(z.object({ appId: z.string().uuid(), className: label }).strict()).max(2000),
    schedule: z
      .object({
        enabled: z.boolean(),
        time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
        periodDays: z.number().int().min(1).max(366),
        cadence: z.enum(['daily', 'weekly', 'monthly']).optional(),
        destinationIds: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)).max(10),
      })
      .strict(),
  })
  .strict();
const exceptionSchema = z
  .object({
    appId: z.string().uuid(),
    deviceId: z.string().min(1).max(200).nullable(),
    owner: label,
    reason: z.string().trim().min(5).max(1000),
    expiresAt: z.string().datetime(),
    expectedDirectoryId: z.string().nullable(),
  })
  .strict();
const publicText = (v, max = 160) =>
  String(v ?? '')
    .replace(/https?:\/\/\S+/gi, '[link omitted]')
    .replace(/[\x00-\x1f]/g, ' ')
    .slice(0, max);
const millis = (v) =>
  typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null;
export const patchReportSemantics = {
  ageOrigin:
    'Elapsed days since the first Intune report collection observing this exact required version for this app. When earlier history may have been pruned, the age is a minimum. This is an observation age, not the vendor release date or vulnerability age.',
  denominator:
    'Observed distinct device/app pairs only. Customer device eligibility and unobserved populations are unknown. Not applicable, stale, conflicting and unidentified rows are never successful installations. Application-version inventory counts cannot be summed as distinct devices.',
  outcomes:
    'Installed means a fresh, non-conflicting device observation reporting installed at the required version. A different version is not ordered or assumed vulnerable. Exclusions are shown separately, never as installed.',
  vulnerabilities:
    'No vulnerability feed is configured. CVE mappings and vulnerability scores are unavailable.',
};
export function reportPeriod(input, now = systemNow()) {
  const value = z
    .object({ startDate: date, endDate: date, timezone: z.string().max(100) })
    .strict()
    .parse(input);
  notificationLocalTime(now, value.timezone);
  if (
    value.startDate > value.endDate ||
    Date.parse(value.endDate) - Date.parse(value.startDate) > 366 * 86400000 ||
    value.endDate > notificationLocalTime(now, value.timezone).date
  )
    fail('Choose an ordered reporting period of at most 367 days ending no later than today');
  return value;
}
const periodFormatters = new WeakMap();
function localDay(at, p) {
  let format = periodFormatters.get(p);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone: p.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    periodFormatters.set(p, format);
  }
  const v = Object.fromEntries(format.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return `${v.year}-${v.month}-${v.day}`;
}
function inPeriod(at, p) {
  const n = millis(at);
  if (n === null) return false;
  const day = localDay(n, p);
  return day >= p.startDate && day <= p.endDate;
}
function beforeEnd(at, p) {
  const n = millis(at);
  return n !== null && localDay(n, p) <= p.endDate;
}
function asOf(p, now) {
  if (notificationLocalTime(now, p.timezone).date === p.endDate) return now;
  let lo = Date.parse(p.endDate) - 86400000,
    hi = Date.parse(p.endDate) + 3 * 86400000;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (notificationLocalTime(mid, p.timezone).date <= p.endDate) lo = mid;
    else hi = mid;
  }
  return lo;
}
const noReportDestination =
  'None of the selected destinations can send. Check them under Notifications.';
const defaults = (tenant) => ({
  brand: publicText(tenant.name || 'Patch service'),
  accent: '#006b87',
  timezone: 'UTC',
  freshHours: 48,
  targets: [{ name: 'Standard', days: 30 }],
  classes: [],
  schedule: { enabled: false, time: '09:00', periodDays: 30, destinationIds: [] },
});

export class CustomerReports {
  /**
   * @param {import('./store.js').Store} store
   * @param {{deviceReporting?: import('./device-reporting.js').DeviceReporting, softwareDiscovery?: import('./software-discovery.js').SoftwareDiscovery, notifications?: import('./notifications.js').Notifications, riskInsight?: import('./risk-insight.js').RiskInsight}} services
   * @param {{now?: () => number}} [options]
   */
  constructor(
    store,
    { deviceReporting, softwareDiscovery, notifications, riskInsight },
    { now = store.now } = {},
  ) {
    this.store = store;
    this.deviceReporting = deviceReporting;
    this.softwareDiscovery = softwareDiscovery;
    this.notifications = notifications;
    this.riskInsight = riskInsight;
    this.now = now;
    this.busy = false;
  }
  tenant(id) {
    const t = this.store.get('tenant', id);
    if (!t) fail('Customer not found', 404);
    return t;
  }
  current(kind, tenant) {
    return this.store.all(kind, tenant.id).filter((r) => r.directoryId === tenant.directoryId);
  }
  policy(id) {
    const t = this.tenant(id),
      r = this.store.get('customerReportPolicy', id, id);
    return r?.directoryId === t.directoryId
      ? r
      : { id, tenantId: id, directoryId: t.directoryId, revision: 0, ...defaults(t) };
  }
  save(id, input, actor) {
    const t = this.tenant(id),
      { expectedDirectoryId, revision, ...body } = input;
    if (expectedDirectoryId !== t.directoryId) fail('Customer directory changed', 409);
    const old = this.policy(id);
    if (revision !== old.revision)
      fail('Reporting configuration changed; reload before saving', 409);
    const value = policySchema.parse(body);
    if (!value.schedule.cadence && old.schedule.cadence)
      value.schedule.cadence = old.schedule.cadence;
    const now = this.now();
    const local = notificationLocalTime(now, value.timezone);
    const resetSchedule =
      (value.schedule.enabled && !old.schedule.enabled) ||
      (value.schedule.cadence || 'daily') !== (old.schedule.cadence || 'daily');
    if (
      new Set(value.targets.map((r) => r.name)).size !== value.targets.length ||
      new Set(value.classes.map((r) => r.appId)).size !== value.classes.length ||
      value.classes.some((r) => !value.targets.some((c) => c.name === r.className))
    )
      fail('Choose unique application classes and valid targets');
    if (value.schedule.enabled) {
      const c = this.notifications.safeConfig(id),
        kept = old.schedule.enabled ? old.schedule.destinationIds : [];
      if (
        !c.enabled ||
        !value.schedule.destinationIds.length ||
        value.schedule.destinationIds.some(
          (id) => !c.destinations.some((d) => d.id === id && d.enabled),
        )
      )
        fail('Enable notifications and select enabled destinations first');
      // One that lost its mail server stays chosen; it does not block other settings.
      if (
        c.destinations.some(
          (d) =>
            value.schedule.destinationIds.includes(d.id) && !d.configured && !kept.includes(d.id),
        )
      )
        fail('A selected destination cannot send yet. Set up the mail server first');
    }
    const result = this.store.put('customerReportPolicy', {
      ...value,
      id,
      tenantId: id,
      directoryId: t.directoryId,
      revision: old.revision + 1,
      configuredAt: new Date(now).toISOString(),
      lastScheduledDate: resetSchedule ? local.date : old.lastScheduledDate,
      retryAt: resetSchedule ? undefined : old.retryAt,
      lastScheduleError: resetSchedule ? undefined : old.lastScheduleError,
    });
    // Changing or disabling the schedule cancels undelivered reports from its previous authorization.
    for (const row of this.current('notificationOutbox', t).filter(
      (r) => r.eventType === 'customer.report' && ['pending', 'sending'].includes(r.status),
    ))
      this.store.put('notificationOutbox', {
        ...row,
        status: 'cancelled',
        error: 'Report schedule changed',
      });
    this.store.audit(actor, id, 'customer.report.configured', {
      revision: result.revision,
      scheduled: value.schedule.enabled,
    });
    return this.manage(id);
  }
  reportLines(tenant, telemetry, now) {
    return reportingLineVersions(this.store, tenant, now, { telemetry });
  }
  manage(id) {
    const t = this.tenant(id);
    const telemetry = this.current('deploymentTelemetry', t);
    const lines = this.reportLines(t, telemetry, this.now());
    const applications = telemetry
      .flatMap((row) => {
        const line = lines(row.appId, row);
        return line.isCurrent && z.string().uuid().safeParse(row.appId).success
          ? [
              {
                appId: row.appId,
                name: row.name || 'Intune application',
                requiredVersion: row.requiredVersion || line.requiredVersion,
                deploymentPurpose: line.deploymentPurpose,
              },
            ]
          : [];
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      policy: this.policy(id),
      applications,
      exceptions: this.current('customerPatchException', t),
      destinations: this.notifications
        .safeConfig(id)
        .destinations.map(({ id, name, type, enabled, configured }) => ({
          id,
          name,
          type,
          enabled,
          configured,
        })),
      reports: this.history(id),
    };
  }
  addException(id, input, actor) {
    const t = this.tenant(id),
      v = exceptionSchema.parse(input);
    if (v.expectedDirectoryId !== t.directoryId) fail('Customer directory changed', 409);
    if (
      Date.parse(v.expiresAt) <= this.now() ||
      Date.parse(v.expiresAt) > this.now() + 366 * 86400000
    )
      fail('Exception expiry must be in the next 366 days');
    if (!this.current('deploymentTelemetry', t).some((r) => r.appId === v.appId))
      fail('Collect this customer application report before adding an exception', 404);
    if (
      this.current('customerPatchException', t).filter(
        (e) => !e.revokedAt && Date.parse(e.expiresAt) > this.now(),
      ).length >= 2000
    )
      fail('Active exception limit reached', 409);
    const { expectedDirectoryId, ...value } = v;
    const e = this.store.put('customerPatchException', {
      ...value,
      id: randomUUID(),
      tenantId: id,
      directoryId: t.directoryId,
      createdAt: new Date(this.now()).toISOString(),
      actor,
    });
    this.store.audit(actor, id, 'customer.patch.exception.approved', {
      exceptionId: e.id,
      appId: e.appId,
    });
    return e;
  }
  revokeException(id, exceptionId, expectedDirectoryId, actor) {
    const t = this.tenant(id),
      e = this.store.get('customerPatchException', exceptionId, id);
    if (expectedDirectoryId !== t.directoryId) fail('Customer directory changed', 409);
    if (!e || e.directoryId !== t.directoryId) fail('Exception not found', 404);
    this.store.put('customerPatchException', {
      ...e,
      revokedAt: new Date(this.now()).toISOString(),
      revokedBy: actor,
    });
    this.store.audit(actor, id, 'customer.patch.exception.revoked', { exceptionId });
  }
  defaultPeriod(id) {
    const p = this.policy(id),
      endDate = notificationLocalTime(this.now(), p.timezone).date,
      startDate = new Date(Date.parse(endDate) - (p.schedule.periodDays - 1) * 86400000)
        .toISOString()
        .slice(0, 10);
    return { startDate, endDate, timezone: p.timezone };
  }
  report(id, input = this.defaultPeriod(id)) {
    const tenant = this.tenant(id),
      policy = this.policy(id),
      now = this.now(),
      period = reportPeriod(input, now),
      cutoff = asOf(period, now),
      history = this.store.reportHistory(tenant.id, tenant.directoryId),
      latest = this.current('deploymentTelemetry', tenant),
      latestByApp = new Map(latest.map((r) => [r.appId, r])),
      lineVersions = this.reportLines(tenant, latest, now),
      all = [...history, ...latest].filter(
        (r) => beforeEnd(r.collectedAt, period) && millis(r.collectedAt) <= cutoff,
      ),
      selected = new Map();
    for (const r of all) {
      if (
        !selected.has(r.appId) ||
        millis(selected.get(r.appId).collectedAt) < millis(r.collectedAt)
      )
        selected.set(r.appId, r);
    }
    for (const [appId, record] of selected)
      if (!lineVersions(appId, latestByApp.get(appId) || record).isCurrent) selected.delete(appId);
    if (selected.size > 2000)
      fail('Report exceeds 2,000 application limit; narrow the customer scope', 413);
    const observations = this.store.transaction(() =>
        seedVersionObservations(this.store, history, latest, this.deviceReporting?.maxHistory),
      ),
      exceptions = this.current('customerPatchException', tenant),
      apps = [],
      devices = [],
      completed = [];
    let unidentifiedRows = 0;
    const active = (e) =>
      millis(e.createdAt) <= cutoff &&
      millis(e.expiresAt) > cutoff &&
      (!e.revokedAt || millis(e.revokedAt) > cutoff);
    for (const selectedRecord of selected.values()) {
      const r = selectedRecord.devices
        ? selectedRecord
        : this.store.get('deploymentTelemetryHistory', selectedRecord.id, tenant.id);
      if (!r || r.directoryId !== tenant.directoryId) continue;
      const className =
          policy.classes.find((c) => c.appId === r.appId)?.className || policy.targets[0].name,
        target = policy.targets.find((c) => c.name === className) || policy.targets[0],
        observation = observations.get(versionObservationId(r)),
        observedAt = millis(observation?.firstObservedAt),
        origin = observedAt !== null && observedAt <= cutoff ? observedAt : null,
        ageDays = origin === null ? null : (cutoff - origin) / 86400000,
        groups = new Map();
      for (const row of r.devices?.rows || []) {
        if (!row.deviceId) {
          unidentifiedRows++;
          continue;
        }
        const list = groups.get(row.deviceId) || [];
        list.push(row);
        groups.set(row.deviceId, list);
      }
      const counts = {
        installed: 0,
        overdue: 0,
        outstanding: 0,
        excluded: 0,
        notApplicable: 0,
        unknown: 0,
      };
      for (const [deviceId, rows] of groups) {
        const states = new Set(rows.map((x) => [x.state, x.reportedVersion].join(':'))),
          fresh =
            rows.every((x) => {
              const at = millis(x.reportedAt);
              return (
                at !== null &&
                at <= cutoff &&
                cutoff - at <= policy.freshHours * 3600000 &&
                !x.conflicting
              );
            }) &&
            r.devices.complete &&
            r.appStatus === 'available' &&
            cutoff - millis(r.collectedAt) <= policy.freshHours * 3600000,
          first = rows[0],
          ex = exceptions.find(
            (e) => e.appId === r.appId && (!e.deviceId || e.deviceId === deviceId) && active(e),
          );
        let status =
          !fresh || states.size !== 1
            ? 'unknown'
            : first.state === 'notApplicable'
              ? 'notApplicable'
              : first.state === 'installed' &&
                  r.requiredVersion &&
                  first.reportedVersion === r.requiredVersion
                ? 'installed'
                : first.state === 'unknown'
                  ? 'unknown'
                  : ageDays === null
                    ? 'unknown'
                    : ageDays > target.days
                      ? 'overdue'
                      : 'outstanding';
        const underlyingStatus = status;
        if (ex && status !== 'installed' && status !== 'notApplicable') status = 'excluded';
        counts[status]++;
        devices.push({
          appId: r.appId,
          application: publicText(r.name),
          deviceId,
          device: publicText(first.deviceName || deviceId),
          requiredVersion: publicText(r.requiredVersion, 100),
          reportedVersion: publicText(first.reportedVersion, 100),
          status,
          underlyingStatus,
          reportedAt: millis(first.reportedAt) === null ? null : first.reportedAt,
          collectedAt: r.collectedAt,
          ageDays: ageDays === null ? null : Math.floor(ageDays),
          targetDays: target.days,
          exceptionId: ex?.id || null,
        });
        if (status === 'installed' && inPeriod(first.reportedAt, period))
          completed.push({
            appId: r.appId,
            application: publicText(r.name),
            device: publicText(first.deviceName || deviceId),
            observedAt: first.reportedAt,
            outcome:
              'Installed at required version; observation is not proof the change occurred in this period',
          });
      }
      apps.push({
        appId: r.appId,
        installContext: r.installContext || 'unknown',
        contextSource: r.contextSource || 'unknown',
        deploymentPurpose: lineVersions(r.appId, latestByApp.get(r.appId) || r).deploymentPurpose,
        name: publicText(r.name),
        requiredVersion: publicText(r.requiredVersion, 100),
        className: publicText(className),
        targetDays: target.days,
        ageDays: ageDays === null ? null : Math.floor(ageDays),
        ageOriginAt: origin === null ? null : new Date(origin).toISOString(),
        ageIsLowerBound: origin !== null && observation.incomplete === true,
        collectedAt: r.collectedAt,
        complete: !!r.devices?.complete,
        counts,
        observedDevices: groups.size,
      });
    }
    if (devices.length > 50000) fail('Report exceeds 50,000 observed device/app pairs', 413);
    const inventory = this.current('softwareDiscoverySnapshot', tenant).find(
        (r) => beforeEnd(r.checkedAt, period) && millis(r.checkedAt) <= cutoff,
      ),
      inventoryApps = (inventory?.apps || []).map((a) => ({
        name: publicText(a.name),
        version: publicText(a.version, 100),
        observedVersionDeviceCount: a.deviceCount ?? null,
      }));
    const completedChanges = this.current('versionTransition', tenant)
      .filter((p) => p.status === 'completed' && inPeriod(p.completedAt, period))
      .map((p) => ({
        reference: p.id,
        fromVersion: publicText(p.sourceVersion, 100),
        toVersion: publicText(p.targetVersion, 100),
        completedAt: p.completedAt,
        outcome:
          'Version transition completed in the deployment service; device installation is reported separately',
      }));
    const totals = {
      observedDeviceAppPairs: devices.length,
      observedDistinctDevices: new Set(devices.map((d) => d.deviceId)).size,
      observedApps: apps.length,
      unidentifiedRows,
      installed: 0,
      overdue: 0,
      outstanding: 0,
      excluded: 0,
      notApplicable: 0,
      unknown: 0,
    };
    for (const d of devices) totals[d.status]++;
    const exclusions = exceptions
      .filter((e) => millis(e.createdAt) <= cutoff)
      .map((e) => ({
        id: e.id,
        appId: e.appId,
        deviceId: e.deviceId,
        owner: publicText(e.owner),
        reason: publicText(e.reason, 1000),
        expiresAt: e.expiresAt,
        active: active(e),
        revoked: !!e.revokedAt && millis(e.revokedAt) <= cutoff,
      }));
    const riskConfigured = !!this.riskInsight?.config().enabled;
    const assessedRows = riskConfigured ? cachedRiskFindings(this.riskInsight, tenant.id) : [];
    const riskRows = assessedRows.filter((r) => r.severity);
    const summary = reportRiskSummary(assessedRows);
    const generatedAt = new Date(this.now()).toISOString();
    return {
      schemaVersion: 1,
      customer: { id: tenant.id, name: publicText(tenant.name) },
      brand: publicText(policy.brand),
      accent: policy.accent,
      branding: customerReportBranding(this.store, tenant).public,
      period,
      generatedAt,
      asOf: new Date(cutoff).toISOString(),
      configurationRevision: policy.revision,
      configurationApplied:
        'Current saved targets and deployment lines are applied to evidence as of the period end. Current lines include every live version that holds assignments, or the newest live version if unassigned.',
      semantics: {
        ...patchReportSemantics,
        ...(riskConfigured
          ? {
              vulnerabilities:
                'Configured public feeds assess observed product versions at report generation. Feed coverage may be incomplete, and matches do not establish exposure on individual devices.',
            }
          : {}),
      },
      risk: {
        enabled: riskConfigured,
        totalFindings: riskRows.length,
        summary,
        trend: riskConfigured
          ? reportRiskTrend(this.store, tenant, { at: generatedAt, ...summary }, (at) =>
              inPeriod(at, period),
            )
          : [],
        findings: riskRows.slice(0, 100).map((row) => ({
          application: publicText(row.application),
          version: publicText(row.version),
          severity: row.severity,
          deviceCount: row.deviceCount,
          cves: row.cves.filter((id) => /^CVE-\d{4}-\d{4,}$/i.test(id)),
          outOfSupport: row.eol,
          incomplete: !!row.incomplete,
          checkedAt: row.checkedAt,
        })),
      },
      totals,
      unknownPopulation: true,
      eligibleDeviceCount: null,
      apps: apps.sort((a, b) => a.name.localeCompare(b.name)),
      devices,
      exclusions,
      completed,
      completedChanges,
      inventory: {
        collectedAt: inventory?.checkedAt || null,
        fresh: !!inventory && cutoff - millis(inventory.checkedAt) <= policy.freshHours * 3600000,
        applicationVersionRows: inventoryApps.length,
        apps: inventoryApps,
        coverage:
          'Observed installed-software versions only; these counts are not deployment outcomes or a unique device denominator.',
      },
    };
  }
  create(id, input, actor, scheduledKey) {
    const t = this.tenant(id),
      reportId = scheduledKey ? hash([id, t.directoryId, scheduledKey]) : randomUUID();
    let row = this.store.get('customerReport', reportId, id);
    if (row) return this.meta(row);
    const report = this.report(id, input);
    const { logoBase64 } = customerReportBranding(this.store, t);
    const records = this.current('customerReport', t);
    if (records.length >= 120) {
      const oldest = records.sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      this.store.remove('customerReport', oldest.id);
    }
    row = this.store.put('customerReport', {
      id: reportId,
      tenantId: id,
      directoryId: t.directoryId,
      report: { ...report, ...(logoBase64 ? { logoBase64 } : {}) },
      createdAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(this.now() + 90 * 86400000).toISOString(),
      actor,
    });
    this.store.audit(actor, id, 'customer.report.created', {
      reportId: row.id,
      pairs: report.totals.observedDeviceAppPairs,
    });
    return this.meta(row);
  }
  meta(r) {
    return {
      id: r.id,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      period: r.report.period,
      totals: r.report.totals,
    };
  }
  history(id) {
    const t = this.tenant(id);
    return this.current('customerReport', t)
      .filter((r) => Date.parse(r.expiresAt) > this.now())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => this.meta(r));
  }
  get(id, reportId) {
    const t = this.tenant(id),
      r = this.store.get('customerReport', reportId, id);
    if (!r || r.directoryId !== t.directoryId || Date.parse(r.expiresAt) <= this.now())
      fail('Report not found or expired', 404);
    return r;
  }
  async artifact(id, reportId, format) {
    const r = this.get(id, reportId),
      directory = r.directoryId,
      report = withoutAddressCredentials(r.report),
      bytes =
        format === 'pdf'
          ? await renderCustomerPdf(report)
          : Buffer.from(format === 'csv' ? renderCustomerCsv(report) : renderCustomerHtml(report));
    if (this.tenant(id).directoryId !== directory) fail('Customer directory changed', 409);
    this.get(id, reportId);
    return {
      bytes,
      type: {
        pdf: 'application/pdf',
        html: 'text/html; charset=utf-8',
        csv: 'text/csv; charset=utf-8',
      }[format],
      filename: `patch-report-${reportId}.${format}`,
    };
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const riskEnabled = this.riskInsight?.config().enabled;
      const sampleAt = this.now();
      const sampleDay = isoDate(sampleAt);
      const collectRisk = riskEnabled && sampleDay !== this.riskCapturedOn;
      for (const t of this.store.all('tenant')) {
        const p = this.policy(t.id),
          local = notificationLocalTime(this.now(), p.timezone),
          cadence = p.schedule.cadence || 'daily',
          cycle = cycleStart(local.date, cadence);
        for (const r of this.current('customerReport', t))
          if (Date.parse(r.expiresAt) <= this.now()) this.store.remove('customerReport', r.id);
        if (collectRisk) {
          try {
            captureReportRisk(this.store, this.riskInsight, t, sampleAt);
          } catch {
            this.store.audit('scheduler', t.id, 'customer.report.risk-capture.failed', {});
          }
        }
        if (
          !p.schedule.enabled ||
          cycleStart(p.lastScheduledDate, cadence) === cycle ||
          local.time < p.schedule.time ||
          (p.retryAt || 0) > this.now()
        )
          continue;
        try {
          const c = this.notifications.safeConfig(t.id);
          if (!c.enabled) continue;
          // The date stays open, so the report of this cycle follows once a destination can send.
          if (
            !c.destinations.some(
              (d) => p.schedule.destinationIds.includes(d.id) && d.enabled && d.configured,
            )
          )
            fail(noReportDestination);
          const report = this.create(
            t.id,
            cadence === 'daily'
              ? this.defaultPeriod(t.id)
              : previousPeriod(cycle, cadence, p.timezone),
            'scheduler',
            `${p.revision}:${cycle}`,
          );
          this.notifications.reportReady(t.id, report.id, p.revision, p.schedule.destinationIds);
          this.store.put('customerReportPolicy', {
            ...p,
            lastScheduledDate: local.date,
            lastScheduleError: undefined,
            retryAt: undefined,
          });
        } catch (error) {
          this.store.put('customerReportPolicy', {
            ...p,
            lastScheduleError:
              error.message === noReportDestination
                ? noReportDestination
                : 'Scheduled report could not be prepared. Check report size and enabled notification destinations.',
            retryAt: this.now() + 3600000,
          });
          this.store.audit('scheduler', t.id, 'customer.report.schedule.failed', {
            revision: p.revision,
          });
        }
      }
      if (collectRisk) this.riskCapturedOn = sampleDay;
    } finally {
      this.busy = false;
    }
  }
  authorizeDelivery(event) {
    const p = this.policy(event.tenantId);
    return (
      p.schedule.enabled &&
      p.revision === event.reportPolicyRevision &&
      this.get(event.tenantId, event.resourceId).directoryId === event.directoryId
    );
  }
  deliveryLink(id, reportId) {
    const r = this.get(id, reportId);
    const origin = this.store.get('authPolicy', 'console')?.publicUrl;
    const portal = notificationConsoleUrl(origin, id, 'customer-reports');
    if (!portal)
      throw Object.assign(Error('Console HTTPS address is missing'), {
        code: reportConsoleUrlRequired,
      });
    const url = new URL(portal);
    url.searchParams.set('report', r.id);
    return {
      url: url.href,
      expiresAt: r.expiresAt,
    };
  }
}
export function registerCustomerReports(scoped, { customerReports }) {
  scoped.get('/customer-reports', (req, res) =>
    res.json({
      report: customerReports.report(
        req.tenant.id,
        Object.keys(req.query).length ? req.query : undefined,
      ),
      reports: customerReports.history(req.tenant.id),
    }),
  );
  scoped.get('/customer-reports/manage', (req, res) => {
    if (req.user.portalOnly || req.user.role === 'viewer')
      return res.status(403).json({ error: 'Reporting configuration is for operators' });
    res.json(customerReports.manage(req.tenant.id));
  });
  scoped.put('/customer-reports/config', (req, res) =>
    res.json(customerReports.save(req.tenant.id, req.body, req.user.id)),
  );
  scoped.post('/customer-reports/exceptions', (req, res) =>
    res.status(201).json(customerReports.addException(req.tenant.id, req.body, req.user.id)),
  );
  scoped.delete('/customer-reports/exceptions/:id', (req, res) => {
    customerReports.revokeException(
      req.tenant.id,
      req.params.id,
      req.body.expectedDirectoryId,
      req.user.id,
    );
    res.json({ ok: true });
  });
  scoped.post('/customer-reports', (req, res) => {
    const { expectedDirectoryId, ...period } = req.body;
    if (expectedDirectoryId !== req.tenant.directoryId) fail('Customer directory changed', 409);
    res.status(201).json(customerReports.create(req.tenant.id, period, req.user.id));
  });
  scoped.get('/customer-reports/:id/artifact/:format', async (req, res) => {
    const format = z.enum(['pdf', 'html', 'csv']).parse(req.params.format),
      a = await customerReports.artifact(req.tenant.id, req.params.id, format);
    res.set({
      'Content-Type': a.type,
      'Content-Disposition': `attachment; filename="${a.filename}"`,
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
    });
    res.send(a.bytes);
  });
}
