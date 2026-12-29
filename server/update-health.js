import {
  observeRunningAppWaiting,
  runningAppWaitingView,
  silentAfterMs,
  waitedMs,
} from './running-app-waiting.js';
import {
  continuedCondition,
  continuedSkip,
  sameSkips,
  skipConditionId,
  skippedAppClass,
  skippedDeviceList,
  skipWithin,
} from './skipped-app-condition.js';
import { runningAppSettings } from './running-app-settings.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  classifyFailureForIssue as classifyFailure,
  failureCatalogue,
  failureHex,
  failureGroupTitle,
  failureGroupClassification,
} from './update-failure-classes.js';
import { normalizeMarkerVersion, updateMarkerId } from './reuse.js';
import { buildContext, effectiveContext } from './installation-context.js';
import { detectionRefreshAssessment } from './content-refresh-policy.js';
import {
  inactiveReportingApps,
  reportingDeploymentLines,
  reportsInstallTarget,
  storedAppInventory,
  storedAssignmentStatus,
} from './assignment-evidence.js';
import { automaticUpdatesPaused } from './lifecycle-conflicts.js';
import { assignedPublications, deliveryLineKey, publicationInDirectory } from './write-gate.js';
import {
  reachAfterProfileChange,
  updateReachClass,
  updateReachGroup,
  updateReachLines,
} from './update-reach.js';
import { storedReportAbsences } from './report-retention.js';
import { devicesWithoutSignedInUser } from './device-reporting.js';
import { columnDates } from './reporting-summary.js';
import { resolveHoldMs, resolveInactiveUpdateHealthIssue } from './update-health-resolution.js';
import {
  effectiveUpdateHealthSettings,
  updateHealthPlatformSettings,
  saveUpdateHealthSettings,
} from './update-health-settings.js';

const day = 86400000;
const failureWindowDays = 14;
const reevaluateAfterMs = 6 * 3600000;
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const versionToken = (version) => {
  const token = version.replace(/[^A-Za-z0-9._-]+/g, '_');
  return token !== version || token.length > 64
    ? token.slice(0, 56) + '~' + createHash('sha256').update(version).digest('hex').slice(0, 8)
    : token;
};
const fail = (message, status = 404) => {
  throw Object.assign(Error(message), { status });
};
const current = (record, tenant) =>
  !!tenant?.directoryId && record.directoryId === tenant.directoryId;
export function updateHealthEvidenceStale(issue, now) {
  const evidenceAt = Date.parse(issue.evidenceAt);
  return (
    !!issue.evidenceStale ||
    !Number.isFinite(evidenceAt) ||
    evidenceAt > now + 300000 ||
    now - evidenceAt >= day
  );
}
const collectionUsable = (report, now) =>
  report?.devices?.complete === true &&
  report.appStatus === 'available' &&
  !report.devices.error &&
  Number.isFinite(Date.parse(report.collectedAt)) &&
  Date.parse(report.collectedAt) <= now + 300000 &&
  now - Date.parse(report.collectedAt) < day;
const newestRow = (rows) =>
  rows.reduce((latest, row) =>
    Number.isFinite(Date.parse(row.reportedAt)) &&
    (!Number.isFinite(Date.parse(latest.reportedAt)) ||
      Date.parse(row.reportedAt) > Date.parse(latest.reportedAt))
      ? row
      : latest,
  );

// The issue row is reused, but each resolved-to-open transition is a new incident.
// Its earlier outcome stays on the durable fix, independently of loop protection.
export function renewIncident(store, issue, at) {
  if (
    issue?.fixId &&
    (issue.resolvedAfterFix ||
      (issue.status === 'resolved' &&
        issue.resolutionReason === 'recovered' &&
        Date.parse(issue.resolvedAt) >= Date.parse(issue.fixAppliedAt)))
  ) {
    const fix = store.get('updateHealthFix', issue.fixId, issue.tenantId);
    if (
      fix?.status === 'applied' &&
      fix.directoryId === issue.directoryId &&
      fix.issueFingerprint === issue.fingerprint &&
      fix.measurement?.outcome !== 'resolved-after-fix'
    )
      store.put('updateHealthFix', {
        ...fix,
        revision: (fix.revision || 0) + 1,
        measurement: {
          outcome: 'resolved-after-fix',
          observedAt: issue.resolvedAt || undefined,
          issueIncidentId: issue.incidentId,
          issueFingerprint: issue.fingerprint,
        },
      });
  }
  return {
    incidentId: randomUUID(),
    incidentStartedAt: at,
    firstSeenAt: at,
    fixId: undefined,
    fixAppliedAt: undefined,
    fixIneffective: false,
    resolvedAfterFix: false,
  };
}

// LastModifiedDateTime is when the status changed, not when it was collected.
// Count distinct failed devices relative to the snapshot, independently of row freshness.
function issueGroups(
  report,
  facts,
  deviceEvidence = (_deviceId) => null,
  alertAfterDays = 7,
  waits = new Map(),
) {
  const snapshotAt = Date.parse(report.collectedAt);
  const rows = report.devices.rows;
  const devices = new Map();
  for (const row of rows) {
    if (!row.deviceId) continue;
    const values = devices.get(row.deviceId) || [];
    values.push(row);
    devices.set(row.deviceId, values);
  }
  const groups = new Map();
  for (const values of devices.values()) {
    if (values.some((row) => row.state !== 'failed' || row.conflicting)) continue;
    const newest = newestRow(values);
    const reportedAt = Date.parse(newest.reportedAt);
    if (!Number.isFinite(reportedAt) || reportedAt > snapshotAt + 300000) continue;
    const reported = deviceEvidence(newest.deviceId);
    const deviceClassification =
      reported &&
      classifyFailure({ errorCode: reported.marker.exitCode, facts: { resilient: true } });
    const results = values.map((row) => {
      const intune = classifyFailure({ ...row, facts });
      return intune.class === 'unknown' &&
        deviceClassification &&
        !['unknown', 'reboot'].includes(deviceClassification.class)
        ? { ...deviceClassification, confidence: 'confirmed' }
        : intune.confidence === 'probable' && deviceClassification?.class === intune.class
          ? { ...intune, confidence: 'confirmed' }
          : intune;
    });
    // Conflicting classes keep the raw codes without inventing a common explanation.
    const classification =
      new Set(results.map((result) => result.class)).size === 1 ? results[0] : classifyFailure({});
    if (classification.class === 'reboot') continue;
    const wait = waits.get(newest.deviceId) || { since: newest.reportedAt };
    if (classification.class === 'waiting' && waitedMs(wait, snapshotAt) <= alertAfterDays * day)
      continue;
    const group = groups.get(classification.class) || {
      classification,
      rows: [],
      dormantFailedDevices: 0,
      codes: new Set(),
      deviceReported: { devices: 0, classes: {}, latestAt: null },
    };
    if (classification.class !== 'waiting' && snapshotAt - reportedAt > failureWindowDays * day)
      group.dormantFailedDevices++;
    else {
      if (!group.rows.length) group.classification = classification;
      group.rows.push(classification.class === 'waiting' ? { ...newest, wait } : newest);
      if (reported) {
        group.deviceReported.devices++;
        const name = deviceClassification.class;
        group.deviceReported.classes[name] = (group.deviceReported.classes[name] || 0) + 1;
        if (!group.deviceReported.latestAt || reported.at > group.deviceReported.latestAt)
          group.deviceReported.latestAt = reported.at;
      }
      for (const row of values)
        group.codes.add(
          failureHex(row.errorHex) ||
            failureHex(row.errorCode) ||
            String(row.errorHex ?? row.errorCode ?? 'undated code'),
        );
    }
    groups.set(classification.class, group);
  }
  // The status-change timestamp starts the grace period. The same skip can remain current.
  const skipped =
    report.devices.complete === true
      ? [...devicesWithoutSignedInUser(rows, report.installContext).values()].filter(
          (row) => snapshotAt - Date.parse(row.reportedAt) >= day,
        )
      : [];
  if (skipped.length) {
    const { title, meaning } = failureCatalogue.classes['no-signed-in-user'];
    groups.set('no-signed-in-user', {
      classification: {
        class: 'no-signed-in-user',
        confidence: 'probable',
        entryId: null,
        title,
        explanation: meaning,
        remedy: 'investigate',
        basis: null,
        sources: [],
      },
      rows: skipped,
      dormantFailedDevices: 0,
      codes: new Set(),
      deviceReported: { devices: 0, classes: {}, latestAt: null },
    });
  }
  return groups;
}

// When each device in scope of the health scripts last made contact, and whether its silence means
// that it is switched off. That holds while other devices run the scripts, or when no device sends
// anything at all. If only the scripts are silent, they have stopped, which proves nothing.
function deviceContact(store, tenant, reports, now) {
  const recent = (at) => now - at <= silentAfterMs;
  const usable = (value) => {
    const at = typeof value === 'number' ? value : Date.parse(value);
    return at <= now + 300000 ? at : 0;
  };
  const contacts = new Map();
  const stored = store.get('remediationState', tenant.id, tenant.id);
  const summary = current(stored || {}, tenant) ? stored.summary : null;
  const collectedAt = Date.parse(summary?.collectedAt);
  let scriptAt = usable(summary?.latestRunAt),
    intuneAt = 0;
  for (const row of store.all('remediationEvidence', tenant.id)) {
    // The latest collections no longer list this device: it left the scope of the scripts.
    if (!current(row, tenant) || collectedAt - Date.parse(row.collectedAt) > silentAfterMs)
      continue;
    const at = Math.max(usable(row.lastContactAt), usable(row.lastStateUpdateAt || row.markersAt));
    if (!at) continue;
    contacts.set(row.id.slice(tenant.id.length + 1), at);
    scriptAt = Math.max(scriptAt, at);
  }
  for (const report of reports) {
    if (!current(report, tenant)) continue;
    // One report at a time and without its rows: together they can exceed the memory of the server.
    const columns = store.reportColumns(report.id, tenant.id);
    if (!columns) continue;
    for (const [deviceId, times] of columnDates(columns)) {
      const at = times.reduce((latest, time) => Math.max(latest, usable(time)), 0);
      intuneAt = Math.max(intuneAt, at);
      if (contacts.has(deviceId)) contacts.set(deviceId, Math.max(contacts.get(deviceId), at));
    }
  }
  return {
    reporting: recent(scriptAt) || !recent(intuneAt),
    at: (deviceId) => contacts.get(deviceId) ?? null,
  };
}

export class UpdateHealth {
  /** @param {import('./store.js').Store} store
   * @param {{deviceReporting: import('./device-reporting.js').DeviceReporting, now?: () => number}} options */
  constructor(store, { deviceReporting, now = store.now }) {
    this.store = store;
    this.deviceReporting = deviceReporting;
    this.now = now;
    this.evaluations = new Map();
    this.collectionKeys = new Map();
    this.running = new Map();
  }
  issues(tenant, presentation = false) {
    const live = this.store.get('tenant', tenant.id);
    return this.store
      .all('updateHealthIssue', tenant.id)
      .filter((issue) => current(issue, live))
      .map((issue) => ({
        ...issue,
        ...(presentation
          ? {
              classTitle: failureGroupTitle(issue),
              classLabel: failureCatalogue.classes[issue.class]?.title || issue.class,
              classification: failureGroupClassification(issue),
              ...reachAfterProfileChange(this.store, tenant, issue),
            }
          : {}),
        contentRefresh: detectionRefreshAssessment(this.store, this.contentRefresh, tenant, issue),
        dormantFailedDevices: issue.dormantFailedDevices ?? 0,
        evidenceStale: updateHealthEvidenceStale(issue, this.now()),
      }))
      .sort(
        (a, b) =>
          String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)) || b.deviceCount - a.deviceCount,
      );
  }
  issue(tenant, id, presentation = false) {
    const issue = this.issues(tenant, presentation).find((row) => row.id === id);
    if (!issue) fail('Update health issue not found');
    const report = issue.appId ? this.deviceReporting.detail(tenant.id, issue.appId) : null;
    const publication =
      issue.publicationId && this.store.get('publication', issue.publicationId, tenant.id);
    const build = publication?.buildId && this.store.get('build', publication.buildId, tenant.id);
    const recipe = issue.recipeId && this.store.get('recipe', issue.recipeId, tenant.id);
    const sampleDevices = Array.isArray(issue.sampleDevices) ? issue.sampleDevices : [];
    const completeContext = !!(
      issue.appId &&
      publication &&
      build &&
      recipe &&
      issue.sampleDevices
    );
    const markerRecipe = completeContext && (build.recipe || recipe);
    const markerId = markerRecipe && updateMarkerId(markerRecipe);
    const packageMarkerExitCodes = new Set();
    for (const deviceId of sampleDevices) {
      const evidence = this.store.get('remediationEvidence', tenant.id + ':' + deviceId, tenant.id);
      if (!evidence || !current(evidence, tenant)) continue;
      for (const marker of evidence.markers || [])
        if (
          markerId &&
          marker.markerId?.toLowerCase() === markerId &&
          marker.version === normalizeMarkerVersion(issue.version) &&
          marker.exitCode != null
        )
          packageMarkerExitCodes.add(marker.exitCode);
    }
    return {
      ...issue,
      installContext:
        issue.class === 'no-signed-in-user'
          ? 'user'
          : completeContext
            ? buildContext(build) || effectiveContext(recipe)
            : 'unknown',
      packageMarkerExitCodes: [...packageMarkerExitCodes].sort((a, b) => a - b),
      samples: sampleDevices.map((id) => {
        const rows = (report?.devices?.rows || []).filter((row) => row.deviceId === id);
        const row = rows.length ? newestRow(rows) : null;
        return {
          deviceId: id,
          deviceName: row?.deviceName || id,
          reportedAt: row?.reportedAt || null,
        };
      }),
    };
  }
  dismiss(tenant, id, actor) {
    return this.changeStatus(tenant, id, actor, 'dismissed');
  }
  reopen(tenant, id, actor) {
    return this.changeStatus(tenant, id, actor, 'open');
  }
  changeStatus(tenant, id, actor, status) {
    return this.store.transaction(() => {
      const issue = this.issues(tenant, false).find((row) => row.id === id);
      if (!issue) fail('Update health issue not found');
      if (status === 'open' && issue.status === 'resolved')
        fail('Resolved issue requires fresh failing evidence', 409);
      const at = new Date(this.now()).toISOString();
      const save = (row, extra) => {
        const saved = this.store.put('updateHealthIssue', {
          ...row,
          status,
          statusChangedAt: at,
          ...(status === 'dismissed'
            ? { dismissedAt: at, dismissedBy: actor }
            : { dismissedAt: null, dismissedBy: null }),
          ...extra,
        });
        this.store.audit(
          actor,
          tenant.id,
          'updateHealth.issue.' + (status === 'open' ? 'reopened' : 'dismissed'),
          { issueId: row.id, class: row.class, version: row.version, fingerprint: row.fingerprint },
        );
        return saved;
      };
      if (issue.class !== skippedAppClass) return save(issue, {});
      // The other versions skipped on the same devices are part of the dismissed condition.
      if (status === 'dismissed')
        for (const other of sameSkips(
          this.store.all('updateHealthIssue', tenant.id).filter((row) => current(row, tenant)),
          issue,
        ))
          save(other, {
            conditionId: skipConditionId(issue),
            knownDevices: issue.skippedDevices,
          });
      // An explicit decision about this issue no longer depends on an earlier one.
      return save(issue, {
        knownDevices: undefined,
        ...(status === 'open' ? { conditionId: undefined } : {}),
      });
    });
  }
  evaluate(tenant) {
    const live = this.store.get('tenant', tenant.id);
    if (!live || live.directoryId !== tenant.directoryId || live.connectionStatus !== 'connected')
      return;
    const now = this.now(),
      at = new Date(now).toISOString();
    const goneApps = storedReportAbsences(this.store, tenant, { confirmedOnly: true });
    const allPublications = this.store.all('publication', tenant.id);
    const publications = allPublications.filter(
      (p) =>
        p.recipeId &&
        p.appId &&
        !p.deletedAt &&
        !goneApps.has(p.appId) &&
        (!p.directoryId || current(p, tenant)),
    );
    const reports = this.store.reportOverviews(tenant.id, tenant.directoryId);
    const publishedApps = new Set(publications.map((p) => p.appId));
    const contact = deviceContact(this.store, tenant, reports, now);
    const reachLines = updateReachLines(
      allPublications.filter((publication) => publicationInDirectory(live, publication)),
    );
    const observed = reachLines.size
      ? storedAssignmentStatus(this.store, live, now, { publications })
      : undefined;
    const inactiveApps = inactiveReportingApps(this.store, tenant, now, publications, observed);
    const assigned = reachLines.size
      ? assignedPublications(this.store, live, {
          publications: [...reportingDeploymentLines(this.store, live, publications).values()]
            .flatMap((line) => line.filter((p) => p.updatesOnly && !inactiveApps.has(p.appId)))
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
          now,
          assignmentStatus: observed,
        })
      : new Map();
    const currentReports = new Map(reports.map((report) => [report.appId, report.id]));
    // The overviews have no device rows, so the few reports this check compares are read in full.
    const currentReport = (appId) =>
      currentReports.has(appId)
        ? this.store.get('deploymentTelemetry', currentReports.get(appId), tenant.id)
        : undefined;
    const reachEvaluated = new Set();
    const updatesPaused = (recipeId) =>
      automaticUpdatesPaused(this.store.get('subscription', `${tenant.id}:${recipeId}`, tenant.id));
    const reachIssueId = (recipeId) =>
      'update-reach:' + digest([tenant.id, tenant.directoryId, deliveryLineKey(recipeId, true)]);
    if (inactiveApps.size) {
      const inventory = storedAppInventory(this.store, tenant, now);
      // Confirmed absences were excluded above. Keep evaluating reports for provisional misses.
      if (inventory.absenceUsable)
        for (const publication of publications)
          if (inactiveApps.has(publication.appId) && inventory.missing(publication))
            inactiveApps.delete(publication.appId);
    }
    const reportApps = new Set(
      reports.filter((row) => current(row, tenant)).map((row) => row.appId),
    );
    for (const row of this.store.all('updateHealthWaiting', tenant.id)) {
      if (
        !current(row, tenant) ||
        !publishedApps.has(row.appId) ||
        inactiveApps.has(row.appId) ||
        !reportApps.has(row.appId)
      )
        this.store.remove('updateHealthWaiting', row.id);
    }
    for (const stored of reports) {
      if (!current(stored, tenant) || inactiveApps.has(stored.appId)) continue;
      const publication = publications
        .filter((p) => p.appId === stored.appId)
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
      if (!publication) continue;
      const report = this.deviceReporting.detail(tenant.id, stored.appId, {}, inactiveApps);
      const lineKey = deliveryLineKey(publication.recipeId, publication.updatesOnly);
      const evaluatesReach = assigned.get(lineKey)?.id === publication.id;
      const reachId = reachIssueId(publication.recipeId);
      const oldReach = evaluatesReach && this.store.get('updateHealthIssue', reachId, tenant.id);
      const oldIssues = this.store
        .all('updateHealthIssue', tenant.id)
        .filter(
          (issue) =>
            current(issue, tenant) &&
            issue.appId === stored.appId &&
            issue.class !== updateReachClass,
        );
      if (!collectionUsable(report, now)) {
        for (const issue of oldIssues)
          this.store.put('updateHealthIssue', {
            ...issue,
            evidenceStale: true,
            lastEvaluatedAt: at,
          });
        continue;
      }
      const build = publication.buildId && this.store.get('build', publication.buildId, tenant.id);
      const facts = {
        resilient: build?.updateResilience === true || build?.updateResilience?.enabled === true,
      };
      const version = String(report.requiredVersion || publication.version || 'unknown');
      const recipe = this.store.get('recipe', publication.recipeId, tenant.id);
      const markerId = recipe ? updateMarkerId(recipe) : null;
      const markerVersion = normalizeMarkerVersion(version);
      const reportedFor = (deviceId) => {
        if (!markerId) return null;
        const evidence = this.store.get(
          'remediationEvidence',
          tenant.id + ':' + deviceId,
          tenant.id,
        );
        if (
          !evidence ||
          !current(evidence, tenant) ||
          !Number.isFinite(Date.parse(evidence.markersAt || evidence.lastStateUpdateAt)) ||
          now - Date.parse(evidence.markersAt || evidence.lastStateUpdateAt) >= day ||
          Date.parse(evidence.markersAt || evidence.lastStateUpdateAt) > now + 300000
        )
          return null;
        const marker = evidence.markers?.find(
          (m) =>
            m.markerId?.toLowerCase() === markerId &&
            m.state === 'failed' &&
            m.version === markerVersion,
        );
        return marker ? { marker, at: evidence.markersAt || evidence.lastStateUpdateAt } : null;
      };
      const waits = observeRunningAppWaiting(
        this.store,
        tenant,
        report,
        version,
        now,
        recipe?.id,
        contact,
      );
      const groups = issueGroups(
          report,
          facts,
          reportedFor,
          runningAppSettings(this.store, tenant).setting.alertAfterDays,
          waits,
        ),
        seen = new Set();
      // Without a current install target, "not applicable" says nothing about the update.
      if (
        evaluatesReach &&
        !updatesPaused(publication.recipeId) &&
        observed.holder(publication) === true &&
        reportsInstallTarget(report)
      ) {
        const reach = updateReachGroup({
          store: this.store,
          tenant,
          publication,
          report,
          build,
          line: reachLines.get(lineKey),
          currentReport,
          history: (tenantId, appId) => this.deviceReporting.history(tenantId, appId),
          collectionUsable,
          previousDifference: oldReach?.reachDifference,
        });
        if (reach !== undefined) {
          reachEvaluated.add(reachId);
          if (reach) groups.set(updateReachClass, reach);
          if (oldReach) oldIssues.push(oldReach);
        }
      }
      this.store.transaction(() => {
        for (const [className, group] of groups) {
          if (!group.rows.length) continue;
          const reach = className === updateReachClass;
          const id = reach
              ? reachId
              : `${tenant.id}:${stored.appId}:${className}:${versionToken(version)}`,
            codes = [...group.codes].sort();
          seen.add(id);
          const previous =
            this.store.get('updateHealthIssue', id, tenant.id) ||
            oldIssues.find(
              (issue) => issue.id === `${tenant.id}:${stored.appId}:${className}:${version}`,
            );
          const old = previous && current(previous, tenant) ? previous : null;
          if (old) seen.add(old.id);
          const assignmentResolvedAt = Date.parse(old?.assignmentResolvedAt);
          // A retained snapshot from before assignment-based resolution cannot raise a new incident.
          if (old?.status === 'resolved' && Date.parse(report.collectedAt) < assignmentResolvedAt)
            continue;
          const fingerprint = digest({
            class: className,
            version,
            codes,
            ...(reach ? { publicationId: publication.id, difference: group.difference } : {}),
          });
          // One row follows an update line. Advancing its publication changes the review
          // fingerprint, while the same target difference keeps the incident and dismissal.
          const sameReach =
            reach &&
            old &&
            continuedCondition(
              [old],
              (issue) => digest(issue.reachDifference || []) === digest(group.difference),
            );
          const changed = !old || (reach ? !sameReach : old.fingerprint !== fingerprint);
          const legacyRecurrence = old?.status === 'open' && old.resolvedAfterFix;
          const resumed =
            !changed &&
            old.status === 'resolved' &&
            ['expired', 'updates-paused'].includes(old.resolutionReason);
          const skippedDevices =
            className === skippedAppClass ? skippedDeviceList(group.rows) : null;
          // A device that the continued condition did not include makes this a new one.
          const grown = !!old?.knownDevices && !skipWithin(skippedDevices, old.knownDevices);
          const newIncident =
            changed || grown || (old?.status === 'resolved' && !resumed) || legacyRecurrence;
          const continued =
            !old && skippedDevices
              ? continuedSkip(
                  this.store
                    .all('updateHealthIssue', tenant.id)
                    .filter((issue) => current(issue, tenant)),
                  publication.recipeId,
                  skippedDevices,
                  now,
                )
              : null;
          const inherited = continued?.status === 'dismissed';
          const status = inherited
            ? 'dismissed'
            : changed || grown || old.status === 'resolved'
              ? 'open'
              : old.status;
          let firstSeenAt = old && !changed ? old.firstSeenAt : at;
          if (!reach && (!old || changed)) {
            for (const snapshot of this.deviceReporting.history(tenant.id, stored.appId)) {
              const collectedAt = Date.parse(snapshot.collectedAt);
              if (
                !current(snapshot, tenant) ||
                collectedAt <= assignmentResolvedAt ||
                String(snapshot.requiredVersion || publication.version || 'unknown') !== version ||
                !collectionUsable(snapshot, collectedAt)
              )
                continue;
              const historyGroup = issueGroups(snapshot, facts).get(className);
              if (historyGroup?.rows.length && snapshot.collectedAt < firstSeenAt)
                firstSeenAt = snapshot.collectedAt;
            }
          }
          this.store.put('updateHealthIssue', {
            ...old,
            ...(newIncident
              ? renewIncident(this.store, old, legacyRecurrence ? old.statusChangedAt || at : at)
              : {
                  incidentId:
                    old.incidentId ||
                    'legacy:' +
                      digest([
                        old.directoryId,
                        old.id,
                        old.firstSeenAt || old.statusChangedAt || at,
                      ]),
                  incidentStartedAt:
                    old.incidentStartedAt || old.firstSeenAt || old.statusChangedAt || at,
                }),
            id,
            ...(old && old.id !== id ? { previousId: old.previousId || old.id } : {}),
            tenantId: tenant.id,
            directoryId: tenant.directoryId,
            recipeId: publication.recipeId,
            appId: stored.appId,
            publicationId: publication.id,
            application: report.name || stored.appId,
            class: className,
            version,
            codes,
            deviceCount: group.rows.length,
            ...(className === 'waiting'
              ? {
                  waitingDays: Math.floor(
                    Math.max(...group.rows.map((row) => waitedMs(row.wait, now) / day)),
                  ),
                  waitingSince: group.rows.map((row) => row.wait.since).sort()[0],
                }
              : {}),
            dormantFailedDevices: group.dormantFailedDevices,
            reportingDeviceCount:
              report.summary?.observedDevices ??
              new Set(report.devices.rows.map((row) => row.deviceId).filter(Boolean)).size,
            sampleDevices: (group.samples || group.rows)
              .map((row) => row.deviceId)
              .sort()
              .slice(0, 10),
            firstSeenAt:
              !changed && newIncident
                ? legacyRecurrence
                  ? old.statusChangedAt || at
                  : at
                : firstSeenAt,
            lastSeenAt: at,
            lastEvaluatedAt: at,
            evidenceAt: report.collectedAt,
            evidenceLabel: 'intune-reported',
            evidenceLabels: [
              'intune-reported',
              ...(group.deviceReported.devices ? ['device-reported'] : []),
            ],
            deviceReported: group.deviceReported.devices ? group.deviceReported : null,
            evidenceStale: false,
            fingerprint,
            recommendation: group.classification.remedy,
            classification: group.classification,
            classTitle: failureCatalogue.classes[className].title,
            ...(className === skippedAppClass ? { skippedDevices } : {}),
            ...(reach
              ? { reachDifference: group.difference, profileRemedy: group.profileRemedy }
              : {}),
            // A new incident of an existing issue leaves the condition it continued.
            ...(newIncident
              ? {
                  conditionId: continued ? skipConditionId(continued) : undefined,
                  knownDevices: continued?.skippedDevices,
                }
              : {}),
            status,
            ...(newIncident
              ? {
                  dismissedAt: null,
                  dismissedBy: null,
                  resolvedAt: null,
                  resolutionReason: undefined,
                  statusChangedAt: legacyRecurrence ? old.statusChangedAt || at : at,
                }
              : resumed
                ? { resolvedAt: null, resolutionReason: undefined, statusChangedAt: at }
                : {}),
            ...(inherited
              ? { dismissedAt: continued.dismissedAt, dismissedBy: continued.dismissedBy }
              : {}),
          });
          if (old && old.id !== id) {
            this.store.remove('updateHealthIssue', old.id);
            this.store.audit('scheduler', tenant.id, 'updateHealth.issue.id.changed', {
              previousIssueId: old.id,
              issueId: id,
              class: className,
              version,
            });
          }
          if (status === 'open' && (changed || grown || old.status === 'resolved'))
            this.store.audit('scheduler', tenant.id, 'updateHealth.issue.raised', {
              issueId: id,
              class: className,
              version,
              fingerprint,
            });
        }
        for (const issue of oldIssues.filter((issue) => !seen.has(issue.id))) {
          const group = groups.get(issue.class);
          const resolved =
            issue.status === 'open' &&
            (issue.version !== version || !group?.rows.length) &&
            now - Date.parse(issue.lastSeenAt) >= resolveHoldMs;
          this.store.put('updateHealthIssue', {
            ...issue,
            deviceCount: 0,
            sampleDevices: [],
            dormantFailedDevices: issue.version === version ? group?.dormantFailedDevices || 0 : 0,
            lastEvaluatedAt: at,
            evidenceAt: report.collectedAt,
            evidenceStale: false,
            ...(resolved
              ? {
                  status: 'resolved',
                  resolvedAt: at,
                  statusChangedAt: at,
                  resolutionReason: 'recovered',
                }
              : {}),
          });
          if (resolved)
            this.store.audit('scheduler', tenant.id, 'updateHealth.issue.resolved', {
              issueId: issue.id,
              class: issue.class,
              version: issue.version,
              reason: 'recovered',
            });
        }
      });
    }
    // Neither an inactive app nor an unusable report can confirm current failures.
    this.store.transaction(() => {
      for (const issue of this.store.all('updateHealthIssue', tenant.id)) {
        if (!current(issue, tenant)) continue;
        if (issue.class === updateReachClass) {
          if (issue.status === 'resolved' || reachEvaluated.has(issue.id)) continue;
          const lineKey = deliveryLineKey(issue.recipeId, true);
          const bound = reachLines.get(lineKey)?.find((p) => p.id === issue.publicationId);
          const unpublished = !bound || bound.deletedAt || goneApps.has(issue.appId);
          const unassigned =
            bound &&
            (bound.assignmentsRetiredAt ||
              (observed?.holder(bound) === false && !observed.missing(bound)));
          if (issue.status === 'open' && updatesPaused(issue.recipeId)) {
            resolveInactiveUpdateHealthIssue(this.store, issue, 'updates-paused', at);
          } else if (
            issue.status === 'open' &&
            (unpublished || (unassigned && !assigned.has(lineKey))) &&
            now - Date.parse(issue.lastSeenAt) >= resolveHoldMs
          ) {
            resolveInactiveUpdateHealthIssue(
              this.store,
              issue,
              unpublished ? 'unpublished' : 'not-assigned',
              at,
            );
          } else if (!issue.evidenceStale) {
            this.store.put('updateHealthIssue', {
              ...issue,
              evidenceStale: true,
              lastEvaluatedAt: at,
            });
          }
          continue;
        }
        if (issue.status !== 'open') continue;
        const inactiveReason = inactiveApps.get(issue.appId);
        const unseenFor = now - Date.parse(issue.lastSeenAt);
        if (!inactiveReason && publishedApps.has(issue.appId)) {
          if (!(unseenFor >= failureWindowDays * day)) continue;
          const schedule = this.deviceReporting.scheduleStatus(tenant.id, issue.appId);
          const windows = schedule.enabled && schedule.failureCount > 0 ? 2 : 1;
          if (unseenFor >= failureWindowDays * day * windows)
            resolveInactiveUpdateHealthIssue(this.store, issue, 'expired', at);
          continue;
        }
        if (!(unseenFor >= resolveHoldMs)) {
          if (inactiveReason && !issue.evidenceStale)
            this.store.put('updateHealthIssue', {
              ...issue,
              evidenceStale: true,
              lastEvaluatedAt: at,
            });
          continue;
        }
        resolveInactiveUpdateHealthIssue(this.store, issue, inactiveReason || 'unpublished', at);
      }
    });
  }
  retain(tenant) {
    for (const issue of this.store.all('updateHealthIssue', tenant.id))
      if (
        ['resolved', 'dismissed'].includes(issue.status) &&
        this.now() -
          Date.parse([issue.lastSeenAt, issue.statusChangedAt].filter(Boolean).sort().at(-1)) >
          90 * day
      )
        this.store.remove('updateHealthIssue', issue.id);
  }
  collectionKey(tenant) {
    const revision = this.store.revisions(['deploymentTelemetry']);
    const cached = this.collectionKeys.get(tenant.id);
    if (cached?.revision === revision && cached.directoryId === tenant.directoryId)
      return cached.key;
    // Return metadata only; device/user/assignment bodies never enter the poll path.
    // The kind revision also avoids repeating this query for unchanged collections.
    const values = this.store.db
      .prepare(
        "SELECT json_extract(body,'$.appId') AS appId,json_extract(body,'$.collectedAt') AS collectedAt FROM records WHERE kind='deploymentTelemetry' AND tenant=? AND json_extract(body,'$.directoryId')=? ORDER BY appId",
      )
      .all(tenant.id, tenant.directoryId)
      .map((row) => [row.appId, row.collectedAt]);
    const key = digest([tenant.directoryId, values]);
    this.collectionKeys.set(tenant.id, { revision, directoryId: tenant.directoryId, key });
    return key;
  }
  async tick() {
    const auditError = (tenantId, error) => {
      try {
        this.store.audit('scheduler', tenantId, 'updateHealth.tick.failed', {
          message: String(error.message || error).slice(0, 2000),
        });
      } catch {
        /* Shutdown may close the store. */
      }
    };
    try {
      for (const tenant of this.store.all('tenant')) {
        try {
          this.retain(tenant);
          if (
            !tenant.directoryId ||
            tenant.connectionStatus !== 'connected' ||
            this.running.has(tenant.id)
          )
            continue;
          const old = this.evaluations.get(tenant.id);
          if (old && this.now() - old.at < 15 * 60000) continue;
          const key = this.collectionKey(tenant);
          if (old && old.key === key && this.now() - old.at < reevaluateAfterMs) continue;
          const pending = Promise.resolve().then(() => this.evaluate(tenant));
          this.evaluations.set(tenant.id, { at: this.now(), key: old?.key });
          this.running.set(tenant.id, pending);
          try {
            await pending;
            this.evaluations.set(tenant.id, { at: this.now(), key });
          } finally {
            this.running.delete(tenant.id);
          }
        } catch (error) {
          auditError(tenant.id, error);
        }
      }
    } catch (error) {
      auditError('', error);
    }
  }
}

export function registerUpdateHealth(
  app,
  scoped,
  { updateHealth, updateHealthFixes = null, adminOnly, remediations },
) {
  const store = updateHealth.store;
  app.get('/api/update-health/defaults', adminOnly, (_req, res) =>
    res.json(updateHealthPlatformSettings(store)),
  );
  app.put('/api/update-health/defaults', adminOnly, (req, res) =>
    res.json(saveUpdateHealthSettings(store, null, req.body, req.user.id)),
  );
  scoped.get('/update-health/settings', (req, res) =>
    res.json(effectiveUpdateHealthSettings(store, req.tenant)),
  );
  scoped.put('/update-health/settings', adminOnly, (req, res) =>
    res.json(saveUpdateHealthSettings(store, req.tenant, req.body, req.user.id)),
  );
  scoped.get('/update-health', async (req, res) => {
    const directoryId = req.tenant.directoryId;
    const remediation = remediations ? await remediations.status(req.tenant) : null;
    if (directoryId !== store.get('tenant', req.tenant.id)?.directoryId)
      fail('Customer directory changed. Reload Update health.', 409);
    const issues = updateHealth.issues(req.tenant, true).map((issue) => ({
      ...issue,
      skippedDevices: undefined,
      knownDevices: undefined,
      ...(updateHealthFixes
        ? { fixStatus: updateHealthFixes.latest(req.tenant, issue)?.status }
        : {}),
    }));
    res.json({
      settings: effectiveUpdateHealthSettings(store, req.tenant),
      remediation,
      waiting: runningAppWaitingView(store, req.tenant, updateHealth.now()),
      issues,
      counts: {
        open: issues.filter((issue) => issue.status === 'open').length,
        decision: issues.filter(
          (issue) => issue.status === 'open' && issue.fixStatus === 'proposed',
        ).length,
        dismissed: issues.filter((issue) => issue.status === 'dismissed').length,
        resolved: issues.filter((issue) => issue.status === 'resolved').length,
      },
    });
  });
  scoped.get('/update-health/issues/:id', (req, res) =>
    res.json(
      (() => {
        const issue = updateHealth.issue(req.tenant, req.params.id, true);
        return {
          ...issue,
          ...(updateHealthFixes ? updateHealthFixes.review(req.tenant, issue) : {}),
        };
      })(),
    ),
  );
  for (const action of ['dismiss', 'reopen'])
    scoped.post('/update-health/issues/:id/' + action, (req, res) => {
      if (!['admin', 'operator'].includes(req.user.role))
        return res
          .status(403)
          .json({ error: 'Only operators and administrators can change issues' });
      if (req.body?.expectedDirectoryId !== (req.tenant.directoryId || ''))
        fail('Customer directory changed. Reload Update health.', 409);
      const issue = updateHealth.issue(req.tenant, req.params.id);
      if (req.body?.fingerprint !== issue.fingerprint)
        fail('Failure changed. Review the current issue.', 409);
      res.json(updateHealth[action](req.tenant, req.params.id, req.user.id));
    });
}
