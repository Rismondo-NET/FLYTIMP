import { reportEvidenceFreshnessMs } from './reporting-summary.js';
import { currentReports } from './report-index.js';
import {
  reportAbsenceConfirmed,
  storedReportAbsences,
  storedRetentionContext,
} from './report-retention.js';
import { ASSIGNMENT_SETTLE_MS, latestAssignmentChanges } from './inventory-settle.js';
import { orderedDeploymentLine } from './assignment-inheritance.js';
import { rolloutAssignmentBodies, rolloutAssignmentStages } from './rollout-assignments.js';
import { revisionHash } from './package-revisions.js';
import { sameAssignmentTarget } from './graph.js';
import { appRemovalInDirectory, publicationInDirectory, reviewedDirectory } from './write-gate.js';

export const assignmentAppKey = (recipeId, appId) => JSON.stringify([recipeId, appId]);
const assignmentLine = (recipeId, updatesOnly) => JSON.stringify([recipeId, !!updatesOnly]);
const recordLatest = (times, key, time) => {
  if (Number.isFinite(time) && time > (times.get(key) ?? -Infinity)) times.set(key, time);
};
export const ringAssignmentConfirmationMs = 2 * 3600000;
export const pendingRingAssignmentAt = (ring) => Date.parse(ring.assignmentPending?.at);
const inclusionTargetTypes = [
  'microsoft.graph.groupAssignmentTarget',
  'microsoft.graph.allDevicesAssignmentTarget',
  'microsoft.graph.allLicensedUsersAssignmentTarget',
];
const exclusionTargetType = 'microsoft.graph.exclusionGroupAssignmentTarget';
const targetType = (row) => row?.target?.['@odata.type']?.replace(/^#/, '');
const installIntents = ['required', 'available', 'availableWithoutEnrollment'];
/** Whether a complete collection shows that Intune offers the app to a known target. */
export const reportsInstallTarget = (report) =>
  report?.assignments?.complete === true &&
  !!report.assignments.rows?.some(
    (row) =>
      installIntents.includes(row.intent) &&
      inclusionTargetTypes.includes(targetType(row)) &&
      (targetType(row) !== 'microsoft.graph.groupAssignmentTarget' || !!row.target.groupId),
  );

export async function readPendingRingTarget(graph, tenant, rollout, index, stages = 'rings') {
  const ring = rollout[stages][index];
  const pending = ring.assignmentPending ?? ring.assignmentReconciled;
  const body =
    pending.body ??
    rolloutAssignmentBodies(
      stages === 'rings' ? rollout : { ...rollout, rings: [ring] },
      stages === 'rings' ? index : 0,
    ).find((assignment) => revisionHash([assignment.intent, assignment.target]) === pending.target);
  if (!body) throw Error('The previous assignment target could not be identified.');
  const rows = await graph.list(
    tenant,
    `/deviceAppManagement/mobileApps/${rollout.appId}/assignments`,
  );
  const matches = rows.filter((row) => row?.id && sameAssignmentTarget(row, body));
  if (!matches.length && rows.some((row) => !row?.id || !row.intent || !targetType(row)))
    throw Error('Intune returned incomplete assignment targets.');
  return { body, matches };
}

export function recordedRingWrites(tenant, rollouts, publications, now) {
  const published = new Map(
    publications.map((p) => [assignmentAppKey(p.recipeId, p.appId), Date.parse(p.createdAt)]),
  );
  const legacyLimit = 48 * 3600000;
  const times = new Map();
  for (const rollout of rollouts) {
    if (rollout.tenantId !== tenant.id || reviewedDirectory(tenant, rollout) !== tenant.directoryId)
      continue;
    for (const ring of rolloutAssignmentStages(rollout)) {
      const includes = ring.assignmentSnapshots?.length
        ? ring.assignmentSnapshots.some((row) => inclusionTargetTypes.includes(targetType(row)))
        : ring.status === 'assigned';
      const pendingAt =
        rollout.status !== 'cancelled' &&
        ring.status !== 'superseded' &&
        ring.assignmentPending?.includes
          ? pendingRingAssignmentAt(ring)
          : NaN;
      if (
        !includes &&
        !ring.assignmentSnapshots?.length &&
        !ring.assignmentIds?.length &&
        !Number.isFinite(pendingAt)
      )
        continue;
      const key = assignmentAppKey(rollout.recipeId, rollout.appId);
      let at = Date.parse(ring.assignmentWrittenAt || ring.assignedAt);
      if (Number.isFinite(pendingAt))
        at = Math.max(Number.isFinite(at) ? at : -Infinity, pendingAt);
      if (!Number.isFinite(at)) {
        const updated = Date.parse(rollout.updatedAt);
        const created = Date.parse(rollout.createdAt) || published.get(key);
        const cap = Number.isFinite(created)
          ? created + legacyLimit - ASSIGNMENT_SETTLE_MS
          : now - legacyLimit;
        at = Math.min(Number.isFinite(updated) ? updated : cap, cap);
      }
      if (!Number.isFinite(at)) continue;
      const prior = times.get(key);
      times.set(key, {
        at: Math.max(at, prior?.at ?? -Infinity),
        includes: Boolean(prior?.includes || includes),
        excludes: Boolean(
          prior?.excludes ||
          ring.assignmentSnapshots?.some((row) => targetType(row) === exclusionTargetType),
        ),
      });
    }
  }
  return times;
}

function lineChanges(tenant, publications, jobs, ringWrites) {
  const times = new Map(),
    legacy = new Map();
  const byApp = new Map(),
    byId = new Map();
  for (const pub of publications) {
    if (!publicationInDirectory(tenant, pub)) continue;
    const app = assignmentAppKey(pub.recipeId, pub.appId);
    const line = assignmentLine(pub.recipeId, pub.updatesOnly);
    byApp.set(app, line);
    byId.set(pub.id, { line, recipeId: pub.recipeId });
    for (const stamp of [pub.assignmentsInheritedAt, pub.handedOverAt, pub.assignmentsRetiredAt])
      recordLatest(times, line, Date.parse(stamp));
    recordLatest(times, line, ringWrites.get(app)?.at);
  }
  for (const job of jobs) {
    if (
      job.status !== 'succeeded' ||
      !['assign', 'handover', 'retire'].includes(job.kind) ||
      (job.payload?.directoryId && job.payload.directoryId !== tenant.directoryId)
    )
      continue;
    const recipeId = job.payload?.recipeId;
    if (!recipeId) continue;
    const scoped = byId.get(job.payload?.publicationId ?? job.payload?.successorPublicationId);
    const line =
      byApp.get(assignmentAppKey(recipeId, job.result?.appId)) ||
      (scoped?.recipeId === recipeId ? scoped.line : undefined);
    const at = Date.parse(job.finishedAt);
    if (line) recordLatest(times, line, at);
    else recordLatest(legacy, recipeId, at);
  }
  return (pub) =>
    Math.max(
      times.get(assignmentLine(pub.recipeId, pub.updatesOnly)) ?? -Infinity,
      legacy.get(pub.recipeId) ?? -Infinity,
    );
}

function storedAssignmentPublications(store, tenant) {
  return store.db
    .prepare(
      `SELECT id, json_extract(body,'$.recipeId') AS recipeId,
            json_extract(body,'$.appId') AS appId,
            json_extract(body,'$.directoryId') AS directoryId,
            json_extract(body,'$.createdAt') AS createdAt,
            json_extract(body,'$.updatesOnly') AS updatesOnly,
            json_extract(body,'$.assignmentsInheritedAt') AS assignmentsInheritedAt,
            json_extract(body,'$.handedOverAt') AS handedOverAt,
            json_extract(body,'$.assignmentsRetiredAt') AS assignmentsRetiredAt
     FROM records WHERE kind='publication' AND tenant=?`,
    )
    .all(tenant.id)
    .map((pub) => ({ ...pub, directoryId: pub.directoryId ?? undefined }));
}

function storedAssignmentJobs(store, tenant) {
  return store.db
    .prepare(
      `SELECT json_extract(body,'$.kind') AS kind, json_extract(body,'$.status') AS status,
            json_extract(body,'$.finishedAt') AS finishedAt,
            json_extract(body,'$.payload.recipeId') AS recipeId,
            json_extract(body,'$.payload.directoryId') AS directoryId,
            json_extract(body,'$.payload.publicationId') AS publicationId,
            json_extract(body,'$.payload.successorPublicationId') AS successorPublicationId,
            json_extract(body,'$.result.appId') AS appId,
            json_array_length(body,'$.result.assignmentIds') AS assignmentCount
     FROM record_overviews WHERE kind='job' AND tenant=?
       AND json_extract(body,'$.status')='succeeded'
       AND json_extract(body,'$.kind') IN ('assign','handover','retire')`,
    )
    .all(tenant.id)
    .map(
      ({
        recipeId,
        directoryId,
        publicationId,
        successorPublicationId,
        appId,
        assignmentCount,
        ...job
      }) => ({
        ...job,
        payload: { recipeId, directoryId, publicationId, successorPublicationId },
        result: { appId, assignmentCount },
      }),
    );
}

export function reportingDeploymentLines(
  store,
  tenant,
  publications = store.all('publication', tenant.id),
  {
    recipes = new Map(store.all('recipe', tenant.id).map((recipe) => [recipe.id, recipe])),
    removedApps = new Set(
      store
        .all('appRemoval', tenant.id)
        .filter((row) => appRemovalInDirectory(tenant, row))
        .map((row) => row.appId),
    ),
  } = {},
) {
  const lines = new Map();
  for (const publication of publications) {
    if (
      publication.deletedAt ||
      publication.obsoleteCopy ||
      !publication.appId ||
      !publicationInDirectory(tenant, publication) ||
      ['pending', 'failed'].includes(publication.configurationStatus) ||
      removedApps.has(publication.appId) ||
      !recipes.has(publication.recipeId)
    )
      continue;
    const key = publication.recipeId + ':' + !!publication.updatesOnly;
    if (!lines.has(key)) lines.set(key, []);
    lines.get(key).push(publication);
  }
  return lines;
}

export function inactiveReportingApps(
  store,
  tenant,
  now,
  publications = undefined,
  observed = undefined,
  recipes = undefined,
) {
  const inactive = /** @type {Map<string, 'replaced' | 'not-assigned'>} */ (new Map());
  if (!tenant?.directoryId) return inactive;
  const lines = reportingDeploymentLines(store, tenant, publications, { recipes });
  if (![...lines.values()].some((line) => line.length > 1)) return inactive;
  const assignmentStatus = observed || storedAssignmentStatus(store, tenant, now),
    current = new Set();
  for (const line of lines.values()) {
    const newest = orderedDeploymentLine(line, !!line[0].updatesOnly).find(
      (publication) =>
        Number.isFinite(Date.parse(publication.createdAt)) &&
        !assignmentStatus.missing(publication),
    );
    const newestAt = Date.parse(newest?.createdAt);
    const reason = newest && assignmentStatus(newest) === false ? 'not-assigned' : 'replaced';
    for (const publication of line) {
      if (
        newest &&
        newest.appId !== publication.appId &&
        newestAt > Date.parse(publication.createdAt) &&
        assignmentStatus(publication) === false
      ) {
        if (inactive.get(publication.appId) !== 'replaced') inactive.set(publication.appId, reason);
      } else current.add(publication.appId);
    }
  }
  for (const appId of current) inactive.delete(appId);
  return inactive;
}

/**
 * Classify live Intune apps on their installation or update-only line.
 * The newest assignment holder anchors the line, with the newest live app as a fallback.
 *
 * @param {import('./store.js').Store} store
 * @param {any} tenant
 * @param {number} now
 * @param {{
 *   publications?: any[],
 *   observed?: ReturnType<typeof storedAssignmentStatus>,
 *   reportAbsences?: Map<string, any>,
 *   telemetry?: any[],
 *   inventory?: any,
 *   recipes?: Map<string, any>,
 * }} [options]
 */
export function classifyDeploymentVersions(store, tenant, now, options = {}) {
  const members = new Map();
  const defaultFacts = {
    versionStatus: /** @type {'current' | 'superseded' | 'unassigned' | 'removed'} */ ('current'),
    isCurrent: true,
    removedFromIntune: false,
    recipeId: /** @type {string | null} */ (null),
    deploymentPurpose: /** @type {'install' | 'update' | null} */ (null),
    requiredVersion: /** @type {string | null} */ (null),
    supersededBy:
      /** @type {{appId: string, version: string | null, name: string | null} | null} */ (null),
    lineCurrent:
      /** @type {{appId: string, version: string | null, name: string | null} | null} */ (null),
  };
  // An app can be current in one profile and replaced in another, so each line has its own answer.
  /** @type {Map<string, {recipeId: string, updatesOnly: boolean, createdAt: string}[]>} */
  const currentLines = new Map();
  if (!tenant?.directoryId)
    return { members, currentLines, versionFor: () => ({ ...defaultFacts }) };
  const publications = options.publications ?? store.all('publication', tenant.id);
  const links = store.all('deploymentLink', tenant.id);
  const reportAbsences = options.reportAbsences ?? storedReportAbsences(store, tenant);
  const assignmentStatus =
    options.observed ?? storedAssignmentStatus(store, tenant, now, { publications });
  const inventory = options.inventory ?? store.get('inventory', tenant.id, tenant.id);
  const removals = new Map(
    store
      .all('appRemoval', tenant.id)
      .filter((row) => row.status === 'deleted' && appRemovalInDirectory(tenant, row))
      .map((row) => [row.appId, row]),
  );
  const recipes =
    options.recipes ?? new Map(store.all('recipe', tenant.id).map((row) => [row.id, row]));
  const telemetry =
    options.telemetry ??
    store.db
      .prepare(
        `SELECT json_extract(body, '$.appId') AS appId,
              json_extract(body, '$.recipeId') AS recipeId,
              json_extract(body, '$.requiredVersion') AS requiredVersion,
              json_extract(body, '$.name') AS name,
              json_extract(body, '$.appStatus') AS appStatus,
              json_extract(body, '$.startedAt') AS startedAt,
              json_extract(body, '$.collectedAt') AS collectedAt
       FROM ${currentReports} WHERE json_extract(body, '$.directoryId')=?`,
      )
      .all(tenant.id, tenant.directoryId);
  const telemetryByApp = new Map(telemetry.map((row) => [row.appId, row]));
  const bindingsByApp = new Map();
  const recordedAppIds = new Set();
  for (const [kind, rows] of [
    ['publication', publications],
    ['deploymentLink', links],
  ]) {
    for (const row of rows) {
      if (!row.appId) continue;
      recordedAppIds.add(row.appId);
      if (!publicationInDirectory(tenant, row)) continue;
      const bindings = bindingsByApp.get(row.appId) || [];
      bindings.push({ ...row, bindingKind: kind });
      bindingsByApp.set(row.appId, bindings);
    }
  }
  if (inventory?.directoryId === tenant.directoryId) {
    // Older inventory records can carry a link even when there is no separate binding record.
    for (const app of inventory.apps || []) {
      if (
        app.id &&
        app.origin === 'Linked existing app' &&
        app.recipeId &&
        !recordedAppIds.has(app.id)
      )
        bindingsByApp.set(app.id, [
          {
            ...app,
            appId: app.id,
            directoryId: inventory.directoryId,
            bindingKind: 'deploymentLink',
          },
        ]);
    }
  }

  const time = (stamp, fallback = -Infinity) => {
    const at = Date.parse(stamp);
    return Number.isFinite(at) ? at : fallback;
  };
  const inventoryAt = time(assignmentStatus.inventoryCheckedAt);
  const catalogApps = new Set(
    inventory?.directoryId === tenant.directoryId &&
      inventory.complete &&
      inventoryAt <= now + 300000 &&
      now - inventoryAt <= reportEvidenceFreshnessMs
      ? (inventory.catalogApps || []).map((app) => app.id)
      : [],
  );
  let retention;
  let scheduledApps;
  const rosterAbsenceAt = (appId, bindings) => {
    if (!bindings.length || assignmentStatus.present(appId) || catalogApps.has(appId))
      return -Infinity;
    const context = (retention ??= storedRetentionContext(store, tenant, now));
    if (
      !context.trusted ||
      !bindings.every((binding) =>
        context.inventory.missing({
          appId,
          createdAt: binding.createdAt || binding.observedContext?.observedAt || binding.updatedAt,
        }),
      )
    )
      return -Infinity;
    scheduledApps ??= new Set(
      store.db
        .prepare(
          `SELECT json_extract(body, '$.appId') AS appId
           FROM records WHERE kind='deploymentReportSchedule' AND tenant=?
             AND json_extract(body, '$.directoryId')=?`,
        )
        .all(tenant.id, tenant.directoryId)
        .map((row) => row.appId),
    );
    return scheduledApps.has(appId) ? -Infinity : time(context.inventory.checkedAt);
  };
  const isRemoved = (appId, report = telemetryByApp.get(appId)) => {
    const bindings = bindingsByApp.get(appId) || [];
    const removal = removals.get(appId);
    const marker = reportAbsences.get(appId);
    const confirmed = reportAbsenceConfirmed(marker);
    // Report data uses retention's two-roster confirmation. Without report data,
    // absence is a view decision based on the fresh trusted roster only.
    const latestAbsence = Math.max(
      removal ? time(removal.deletedAt, time(removal.updatedAt, 0)) : -Infinity,
      bindings.length && bindings.every((binding) => binding.deletedAt)
        ? Math.max(...bindings.map((binding) => time(binding.deletedAt, 0)))
        : -Infinity,
      confirmed
        ? time(marker.confirmedAt, time(marker.firstCheckedAt || marker.goneAt, 0))
        : -Infinity,
      report?.appStatus === 'missing' ? time(report.startedAt || report.collectedAt, 0) : -Infinity,
      marker || report || telemetryByApp.has(appId) ? -Infinity : rosterAbsenceAt(appId, bindings),
    );
    if (!Number.isFinite(latestAbsence)) return false;
    const latestPresence = Math.max(
      assignmentStatus.present(appId) || catalogApps.has(appId) ? inventoryAt : -Infinity,
      report?.appStatus === 'available' ? time(report.startedAt || report.collectedAt) : -Infinity,
      ...bindings.map((binding) => time(binding.createdAt)),
    );
    return latestPresence <= latestAbsence;
  };

  const eligible = [];
  const obsolete = [];
  for (const [appId, bindings] of bindingsByApp) {
    if (isRemoved(appId)) continue;
    const hasLiveBinding = bindings.some((binding) => !binding.deletedAt);
    for (const binding of bindings) {
      if (binding.deletedAt && hasLiveBinding) continue;
      if (binding.obsoleteCopy) {
        obsolete.push(binding);
        continue;
      }
      // A newer presence observation can revive a deleted binding. Legacy links without a
      // creation timestamp sort behind dated publications instead of using the date of adoption.
      eligible.push({ ...binding, deletedAt: undefined, createdAt: binding.createdAt || '' });
    }
  }

  const describe = (binding) => {
    const report = telemetryByApp.get(binding.appId);
    return {
      appId: binding.appId,
      version: binding.version || report?.requiredVersion || null,
      name:
        report?.name ||
        binding.displayName ||
        binding.name ||
        recipes.get(binding.recipeId)?.name ||
        null,
    };
  };
  const purpose = (binding) =>
    /** @type {'install' | 'update'} */ (binding.updatesOnly ? 'update' : 'install');
  const lineAnchors = new Map();
  const priority = { current: 2, superseded: 1, unassigned: 0 };
  const recordMember = (binding, assigned, anchor, versionStatus) => {
    const prior = members.get(binding.appId);
    if (prior && priority[prior.facts.versionStatus] >= priority[versionStatus]) return;
    members.set(binding.appId, {
      binding,
      assigned,
      facts: {
        ...defaultFacts,
        versionStatus,
        isCurrent: versionStatus === 'current',
        recipeId: binding.recipeId,
        deploymentPurpose: purpose(binding),
        requiredVersion: describe(binding).version,
        supersededBy: versionStatus === 'superseded' ? anchor : null,
        lineCurrent: binding.appId === anchor.appId ? null : anchor,
      },
    });
  };
  const lines = reportingDeploymentLines(store, tenant, eligible, {
    recipes,
    removedApps: new Set(),
  });
  for (const [key, line] of lines) {
    const ordered = orderedDeploymentLine(line, !!line[0].updatesOnly);
    const entries = ordered.map((binding) => ({
      binding,
      // A raw roster miss cannot establish assignments for an app that may still exist.
      assigned:
        assignmentStatus.evidence(binding, false, true).assigned ??
        (assignmentStatus.localAssigned(binding) || null),
    }));
    const anchorIndex = Math.max(
      0,
      entries.findIndex(({ assigned }) => assigned === true),
    );
    const anchor = describe(entries[anchorIndex].binding);
    lineAnchors.set(key, { anchor, binding: entries[anchorIndex].binding });
    for (const [index, { binding, assigned }] of entries.entries()) {
      const current = index === anchorIndex || assigned === true,
        { appId, recipeId, updatesOnly, createdAt } = binding;
      if (!currentLines.has(appId)) currentLines.set(appId, []);
      if (current)
        currentLines.get(appId).push({ recipeId, updatesOnly: !!updatesOnly, createdAt });
      recordMember(
        binding,
        assigned,
        anchor,
        current ? 'current' : index > anchorIndex ? 'superseded' : 'unassigned',
      );
    }
  }
  // An obsolete upload can still have a saved report. It never anchors a line.
  for (const binding of obsolete) {
    if (members.has(binding.appId)) continue;
    const line = lineAnchors.get(binding.recipeId + ':' + !!binding.updatesOnly);
    if (!line) continue;
    const status =
      String(binding.createdAt || '').localeCompare(line.binding.createdAt) > 0
        ? 'unassigned'
        : 'superseded';
    recordMember(binding, null, line.anchor, status);
  }

  const versionFor = (appId, fallbackReport = undefined) => {
    const report = telemetryByApp.get(appId) ?? fallbackReport;
    const removed = isRemoved(appId, report);
    if (!removed && members.has(appId)) return members.get(appId).facts;
    const bindings = bindingsByApp.get(appId) || [];
    const binding = bindings.find((row) => row.bindingKind === 'publication') || bindings[0];
    return {
      ...defaultFacts,
      versionStatus: removed ? 'removed' : 'current',
      isCurrent: !removed,
      removedFromIntune: removed,
      recipeId: report?.recipeId || binding?.recipeId || null,
      deploymentPurpose: binding ? purpose(binding) : null,
      requiredVersion: report?.requiredVersion || binding?.version || null,
    };
  };
  return { members, currentLines, versionFor };
}

/** @type {(...args: Parameters<typeof classifyDeploymentVersions>) => ReturnType<typeof classifyDeploymentVersions>['versionFor']} */
export function reportingLineVersions(...args) {
  return classifyDeploymentVersions(...args).versionFor;
}

export function storedAppInventory(store, tenant, now) {
  const fresh = (at) =>
    Number.isFinite(at) && at <= now + 300000 && now - at <= reportEvidenceFreshnessMs;
  // Read only assignment fields. The Home view also uses this selection.
  const inventory = store.db
    .prepare(
      `SELECT json_extract(app.value,'$.id') AS appId,
              CASE WHEN app.key=0 OR app.key IS NULL THEN json_extract(i.body,'$.pending') END AS pending,
              json_extract(i.body,'$.checkedAt') AS checkedAt,
              json_extract(i.body,'$.startedAt') AS startedAt,
              coalesce(json_extract(app.value,'$.target."@odata.type"'),
                       json_extract(app.value,'$.targetType')) AS targetType,
              CASE WHEN json_type(app.value,'$.assignments') IN ('array','object')
                   THEN json_extract(app.value,'$.assignments') END AS assignments,
              CASE WHEN json_type(app.value,'$.assignmentKnown')='true'
                     AND json_type(app.value,'$.assigned') IN ('true','false')
                   THEN json_extract(app.value,'$.assigned') END AS assigned
       FROM records i LEFT JOIN json_each(i.body,'$.apps') app ON true
       WHERE i.kind='inventory' AND i.id=? AND i.tenant=?
         AND json_extract(i.body,'$.directoryId')=? AND json_type(i.body,'$.complete')='true'
         AND json_type(i.body,'$.apps')='array'`,
    )
    .all(tenant.id, tenant.id, tenant.directoryId);
  const checkedAt = inventory[0]?.checkedAt,
    inventoryTime = Date.parse(checkedAt),
    inventoryFresh = fresh(inventoryTime),
    pending = new Set(
      JSON.parse(inventory.find((row) => row.pending)?.pending || '[]').map((p) => p.appId),
    ),
    inventoryApps = new Map(inventory.filter((app) => app.appId).map((app) => [app.appId, app]));
  const live = inventoryFresh
    ? store.db
        .prepare(
          `SELECT json_extract(body,'$.appId') AS appId FROM records
         WHERE kind='publication' AND tenant=? AND coalesce(json_extract(body,'$.deletedAt'),'')=''
           AND coalesce(json_extract(body,'$.directoryId'),'') IN ('',?)
           AND coalesce(json_extract(body,'$.configurationStatus'),'') NOT IN ('pending','failed')`,
        )
        .all(tenant.id, tenant.directoryId)
        .filter((row) => row.appId)
    : [];
  return {
    checkedAt,
    startedAt: inventory[0]?.startedAt,
    apps: inventoryApps,
    fresh: inventoryFresh,
    absenceUsable:
      inventoryFresh && (!live.length || live.some((row) => inventoryApps.has(row.appId))),
    present: (appId) => inventoryFresh && inventoryApps.has(appId),
    // The roster must have been checked after the app was published to establish absence.
    missing: (publication) =>
      inventoryFresh &&
      !pending.has(publication.appId) &&
      !inventoryApps.has(publication.appId) &&
      Date.parse(publication.createdAt) <= Date.parse(inventory[0]?.startedAt || checkedAt),
  };
}

// A null state means the available records cannot establish whether the app has assignments.
/** @param {{includeTargets?: boolean, jobs?: any[], publications?: any[], ringWrites?: Map<string, {at: number, includes: boolean, excludes?: boolean}>}} [options] */
export function storedAssignmentStatus(store, tenant, now, options = {}) {
  const { includeTargets = false, publications = storedAssignmentPublications(store, tenant) } =
    options;
  const fresh = (at) =>
    Number.isFinite(at) && at <= now + 300000 && now - at <= reportEvidenceFreshnessMs;
  const {
    checkedAt,
    startedAt,
    apps: inventoryApps,
    fresh: inventoryFresh,
    present: rosterPresent,
    missing: rosterMissing,
    absenceUsable,
  } = storedAppInventory(store, tenant, now);
  const inventoryTime = Date.parse(checkedAt);
  const inventoryStart = Date.parse(startedAt);
  const jobs = options.jobs ?? storedAssignmentJobs(store, tenant);
  const assignedJobApps = new Set(
    jobs
      .filter(
        (job) =>
          job.kind === 'assign' &&
          job.status === 'succeeded' &&
          (!job.payload?.directoryId || job.payload.directoryId === tenant.directoryId) &&
          job.result?.appId &&
          job.result.assignmentCount > 0,
      )
      .map((job) => assignmentAppKey(job.payload?.recipeId, job.result.appId)),
  );
  // Positive evidence keeps its existing freshness rule. A later write on
  // another version of the line does not make an older app's assignments vanish.
  const positiveChanges = latestAssignmentChanges(jobs);
  const ringWrites =
    options.ringWrites ??
    recordedRingWrites(tenant, store.all('rollout', tenant.id), publications, now);
  const latestWrite = lineChanges(tenant, publications, jobs, ringWrites);
  const reports = new Map(
    store.db
      .prepare(
        `SELECT json_extract(body,'$.appId') AS appId,
                json_extract(body,'$.startedAt') AS startedAt,
                json_extract(body,'$.collectedAt') AS collectedAt,
                CASE WHEN json_type(body,'$.assignments.complete')='true'
                     AND json_type(body,'$.assignments.rows')='array'
                     THEN CASE
                       WHEN EXISTS (
                         SELECT 1 FROM json_each(body,'$.assignments.rows') AS assignment
                         WHERE ltrim(json_extract(assignment.value,'$.target."@odata.type"'),'#')
                           IN (${inclusionTargetTypes.map((type) => `'${type}'`).join(',')})
                       ) THEN 1
                       WHEN NOT EXISTS (
                         SELECT 1 FROM json_each(body,'$.assignments.rows') AS assignment
                         WHERE coalesce(ltrim(json_extract(assignment.value,'$.target."@odata.type"'),'#'),'')
                           <> '${exclusionTargetType}'
                       ) THEN 0
                     END END AS hasInclusion,
                json_array_length(body,'$.assignments.rows') AS assignmentCount,
                CASE WHEN ? AND json_type(body,'$.assignments.complete')='true'
                     AND json_type(body,'$.assignments.rows')='array'
                     THEN json_extract(body,'$.assignments.rows') END AS targets
         FROM ${currentReports} WHERE json_extract(body,'$.directoryId')=?
           AND (? OR (json_type(body,'$.assignments.complete')='true'
                      AND json_type(body,'$.assignments.rows')='array'))`,
      )
      .all(Number(includeTargets), tenant.id, tenant.directoryId, Number(includeTargets))
      .map((row) => [row.appId, row]),
  );
  // A list can take long enough to finish after the settling window while
  // still reflecting the state before the write.
  const positiveReportAt = (publication) => {
    const report = reports.get(publication.appId);
    return report?.hasInclusion === 1 ? Date.parse(report.collectedAt) || -Infinity : -Infinity;
  };
  const usableNegative = (write, start, finish, positiveAt = -Infinity) => {
    const cutoff = Math.max(write + ASSIGNMENT_SETTLE_MS, positiveAt);
    return cutoff === -Infinity || (start > cutoff && start <= finish && finish <= now);
  };
  const missing = (publication) =>
    absenceUsable &&
    rosterMissing(publication) &&
    usableNegative(
      latestWrite(publication),
      inventoryStart,
      inventoryTime,
      positiveReportAt(publication),
    );
  const evidence = (publication, holderOnly = false, skipRosterAbsence = false) => {
    const report = reports.get(publication.appId),
      reportedAt = Date.parse(report?.collectedAt),
      collectionStarted = Date.parse(report?.startedAt || report?.collectedAt),
      changeAt = latestWrite(publication),
      positiveChangeAt = positiveChanges.get(publication.recipeId) ?? -Infinity,
      reportedAssigned = report?.hasInclusion === 1,
      app = inventoryApps.get(publication.appId),
      details = app?.assignments ? JSON.parse(app.assignments) : null,
      assignmentRows = Array.isArray(details) ? details : details?.rows,
      inventoryIncludes =
        inclusionTargetTypes.includes(app?.targetType?.replace(/^#/, '')) ||
        (Array.isArray(assignmentRows) &&
          assignmentRows.some((row) => inclusionTargetTypes.includes(targetType(row)))),
      journal = ringWrites.get(assignmentAppKey(publication.recipeId, publication.appId)),
      // Intune's app-level flag can also be true when the only assignment is an exclusion.
      exclusionOnly =
        (report?.hasInclusion === 0 && report.assignmentCount > 0 && fresh(reportedAt)) ||
        (!reportedAssigned && journal?.excludes && !journal.includes),
      inventoryAssigned =
        inventoryIncludes || (!holderOnly && app?.assigned === 1 && !exclusionOnly),
      reportKnown =
        report?.hasInclusion != null &&
        fresh(reportedAt) &&
        (reportedAssigned
          ? collectionStarted > positiveChangeAt
          : usableNegative(
              changeAt,
              Date.parse(report.startedAt),
              reportedAt,
              inventoryAssigned ? inventoryTime : -Infinity,
            )),
      inventoryKnown =
        inventoryFresh &&
        (inventoryAssigned
          ? inventoryTime >= positiveChangeAt + ASSIGNMENT_SETTLE_MS
          : app?.assigned === 0 &&
            usableNegative(changeAt, inventoryStart, inventoryTime, positiveReportAt(publication)));
    if (!skipRosterAbsence && missing(publication)) return { assigned: false };
    if (reportKnown && (!inventoryKnown || collectionStarted >= inventoryTime))
      return {
        assigned: reportedAssigned,
        targets: report.targets ? JSON.parse(report.targets) : undefined,
      };
    return { assigned: inventoryKnown ? inventoryAssigned : null };
  };
  return Object.assign((publication) => evidence(publication).assigned, {
    missing,
    present: rosterPresent,
    inventoryCheckedAt: checkedAt,
    localAssigned: (publication) => {
      if (publication.assignmentsRetiredAt) return false;
      const appKey = assignmentAppKey(publication.recipeId, publication.appId);
      return Boolean(
        ringWrites.get(appKey)?.includes ||
        assignedJobApps.has(appKey) ||
        (publication.assignmentsInheritedAt && publication.inheritedAssignmentCount !== 0),
      );
    },
    evidence,
    holder: (publication) => evidence(publication, true).assigned,
  });
}
