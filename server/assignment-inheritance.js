import { installRequirements, checkInstallRequirements } from './install-requirements.js';
import { ASSIGNMENT_SETTLE_MS } from './inventory-settle.js';
import { HandoverRecovery } from './handover-recovery.js';
import {
  deferredDelivery,
  isDeliveryDeferred,
  transientDeliveryError,
  unresolvedAssignmentWrite,
} from './delivery-outcome.js';
import { sameAssignmentTarget, verifyWithBackoff } from './graph.js';
import { jobOrigin } from './job-origin.js';
import { boundedErrorDetails } from './error-details.js';
import {
  applicationLockConflict,
  jobLockHolder,
  lifecycleConflict,
  withLifecycleIdentity,
} from './lifecycle-conflicts.js';
import { assertRelationshipApps, bindingContext } from './installation-context.js';
import { assertPublicationInstallerVersion } from './installer-version-gate.js';
import { recordVersionSignal, reviewedDirectory, publicationInDirectory } from './write-gate.js';
import { randomUUID } from 'node:crypto';
import { assignmentBody, compareVersions, uuid } from './domain.js';
import { revisionHash } from './package-revisions.js';
import {
  comparableAssignments,
  assignmentDifferencePaths,
  withoutNullProperties,
} from './assignment-comparison.js';
import {
  uploadPurpose,
  uploadPurposes,
  deploymentLines,
  assertNoTransitionPolicy,
  inheritanceBehaviorFor,
} from './update-policy.js';
import {
  isAssignmentSweep,
  companionProtectsAvailable,
  inheritancePurposes,
  sweepPolicyReady,
  sweepSelectionContext,
  assignmentSweepCandidates,
  uncoveredAssignments,
  recordSweepOutcome,
} from './assignment-sweep-selection.js';

const base = 'https://graph.microsoft.com/beta/deviceAppManagement/mobileApps';
const isNewerVersion = (version, source) =>
  !!version && !!source.version && compareVersions(version, source.version) > 0;
const followsSourceVersion = (version, source, ctx) =>
  isNewerVersion(version, source) ||
  (ctx?.companionSourceId === source.id &&
    !source.updatesOnly &&
    !!source.version &&
    compareVersions(version, source.version) === 0);
const fixedCompanionChoice = (sub) => {
  const choice = sub?.updateCompanion?.targets;
  return choice?.mode && choice.mode !== 'available' ? choice : undefined;
};
const dependencyType = '#microsoft.graph.mobileAppDependency',
  supersedenceType = '#microsoft.graph.mobileAppSupersedence';
// The relationships an app owns; Graph also lists the ones pointing at it, which belong to other apps.
const ownRelationships = (rows, appId) =>
  rows
    .filter((r) => r.targetType !== 'parent' && (!r.sourceId || r.sourceId === appId))
    .map((r) => {
      if (![dependencyType, supersedenceType].includes(r['@odata.type']))
        fail('An unsupported relationship exists on this app. Review it in Intune.');
      return {
        '@odata.type': r['@odata.type'],
        targetId: r.targetId,
        ...(r['@odata.type'] === dependencyType
          ? { dependencyType: r.dependencyType }
          : { supersedenceType: r.supersedenceType }),
      };
    });
const fail = (message, code = undefined) => {
  throw Object.assign(Error(message), { status: 409, ...(code ? { code } : {}) });
};
const assertInheritancePair = (plan, source, target) => {
  if (
    plan &&
    (plan.sourceAppId !== source.appId ||
      (plan.targetAppId && plan.targetAppId !== target.appId) ||
      (plan.sourceUpdatesOnly !== undefined &&
        plan.sourceUpdatesOnly !== Boolean(source.updatesOnly)))
  )
    fail('Inheritance publication identity changed. Review the saved source and destination.');
};
const transientConfirmationError = (error) =>
  [error, error.cause].filter(Boolean).some((cause) => {
    const status = cause.code === 'GRAPH_NON_JSON' ? cause.httpStatus : cause.status;
    if (cause.code === 'GRAPH_NON_JSON')
      return [408, 429].includes(status) || (status >= 500 && status <= 599);
    return (
      [408, 429].includes(status) ||
      (status >= 500 && status <= 599) ||
      cause.name === 'TimeoutError' ||
      [
        'GRAPH_NETWORK',
        'GRAPH_TIMEOUT',
        'ASSIGNMENT_APP_LOCKED',
        'ECONNRESET',
        'ECONNABORTED',
        'EPIPE',
        'ETIMEDOUT',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_HEADERS_TIMEOUT',
        'UND_ERR_BODY_TIMEOUT',
        'UND_ERR_SOCKET',
      ].includes(cause.code) ||
      /^(?:Graph (?:5\d\d|408|429)\b|Graph returned non-JSON \((?:5\d\d|408|429)\))/.test(
        cause.message || '',
      ) ||
      /\b(?:socket hang up|connection (?:reset|closed)|timed out)\b/i.test(cause.message || '')
    );
  });
export const newestPublicationFirst = (a, b) =>
  String(b.createdAt).localeCompare(String(a.createdAt));
export function orderedDeploymentLine(publications, updatesOnly) {
  return publications
    .filter((p) => !p.deletedAt && !p.obsoleteCopy && p.appId && !!p.updatesOnly === updatesOnly)
    .sort(newestPublicationFirst);
}
const clean = (value) =>
  Array.isArray(value)
    ? value.map(clean)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .filter(
              ([k, v]) => v !== undefined && (!k.startsWith('@odata.') || k === '@odata.type'),
            )
            .map(([k, v]) => [
              k,
              k === '@odata.type' ? '#' + String(v).replace(/^#/, '') : clean(v),
            ]),
        )
      : value;
export const inheritedAssignments = (rows) =>
  rows
    .map((a) => {
      const type = String(a.target?.['@odata.type'] || '').replace(/^#/, '');
      if (
        !['required', 'available', 'uninstall'].includes(a.intent) ||
        ![
          'microsoft.graph.groupAssignmentTarget',
          'microsoft.graph.exclusionGroupAssignmentTarget',
          'microsoft.graph.allDevicesAssignmentTarget',
          'microsoft.graph.allLicensedUsersAssignmentTarget',
        ].includes(type)
      )
        fail('The source has an unsupported assignment intent or target. Review it in Intune.');
      if (a.source && a.source !== 'direct')
        fail(
          'Policy-managed assignments cannot be inherited. Select a source with direct assignments.',
        );
      if (type.endsWith('GroupAssignmentTarget') || type.endsWith('.groupAssignmentTarget'))
        uuid.parse(a.target.groupId);
      return {
        '@odata.type': '#microsoft.graph.mobileAppAssignment',
        intent: a.intent,
        target: clean(a.target),
        settings: clean(a.settings || null),
      };
    })
    .sort((a, b) => revisionHash(a).localeCompare(revisionHash(b)));
const digest = (rows) => revisionHash(inheritedAssignments(rows));
// Strip before write cleanup loses the distinction between undefined-only and originally empty objects.
export const comparisonAssignments = (rows) =>
  comparableAssignments(
    inheritedAssignments(
      rows.map((row) => ({
        ...row,
        target: withoutNullProperties(row.target),
        settings: withoutNullProperties(row.settings),
      })),
    ),
    revisionHash,
  );
const comparisonDigest = (rows, fixed = false) =>
  revisionHash(comparisonAssignments(fixedCompanionRows(rows, fixed)));
const noFilterIds = [null, '00000000-0000-0000-0000-000000000000'];
const exclusionTargetType = '#microsoft.graph.exclusionGroupAssignmentTarget';
function fixedCompanionRows(rows, fixed) {
  if (!fixed) return rows;
  return rows.map((row) => {
    const type = row.target?.['@odata.type'];
    // Exclusions identify who is out of scope. Their identity is the intent and group target.
    if (type === exclusionTargetType || type === exclusionTargetType.slice(1))
      return {
        ...row,
        target: { '@odata.type': exclusionTargetType, groupId: row.target.groupId },
        settings: null,
      };
    // Graph can add unfiltered defaults to included rows.
    const {
      deviceAndAppManagementAssignmentFilterId: _id,
      deviceAndAppManagementAssignmentFilterType: _type,
      ...target
    } = row.target || {};
    const unfiltered = noFilterIds.some((id) =>
      sameAssignmentTarget(row, {
        ...row,
        target: {
          ...target,
          deviceAndAppManagementAssignmentFilterId: id,
          deviceAndAppManagementAssignmentFilterType: 'none',
        },
      }),
    );
    return unfiltered ? { ...row, target } : row;
  });
}
// Recompute from saved rows: old plans have a null-sensitive digest and no comparisonDigest.
const matchesAssignments = (
  rows,
  legacyDigest,
  assignments,
  savedComparisonDigest,
  fixed = false,
) => {
  const live = fixedCompanionRows(rows, fixed);
  return (
    digest(live) === legacyDigest ||
    comparisonDigest(live) ===
      (Array.isArray(assignments) ? comparisonDigest(assignments, fixed) : savedComparisonDigest)
  );
};
const matchesPlan = (rows, plan, fixed) =>
  matchesAssignments(rows, plan.digest, plan.assignments, undefined, fixed);
export function inheritanceTargets(rows, behavior) {
  const transformed = inheritedAssignments(rows).map((a) =>
    behavior === 'updateOnly' && a.intent === 'available' ? { ...a, intent: 'required' } : a,
  );
  if (behavior === 'updateOnly' && transformed.some((a) => a.intent !== 'required'))
    fail(
      'Update-only inheritance cannot carry Uninstall assignments. Choose Preserve assignments or change the source.',
    );
  const targets = new Map();
  for (const a of transformed) {
    const key = revisionHash({
      intent: a.intent,
      type: a.target['@odata.type'],
      groupId: a.target.groupId,
    });
    if (targets.has(key) && revisionHash(targets.get(key)) !== revisionHash(a))
      fail(
        'Converting Available to Required produces conflicting target settings. Review the source assignments.',
      );
    targets.set(key, a);
  }
  return [...targets.values()];
}

export function fixedCompanionTargets(choice) {
  if (!choice || choice.mode === 'available') return undefined;
  const policy = {
    intent: 'required',
    target: choice.mode,
    deliveryOptimizationPriority: 'notConfigured',
  };
  return inheritanceTargets(
    [
      ...(choice.mode === 'groups' ? choice.groupIds : [undefined]).map((groupId) =>
        assignmentBody(groupId, policy),
      ),
      ...(choice.excludeGroupIds || []).map((groupId) => assignmentBody(groupId, policy, true)),
    ],
    'updateOnly',
  );
}

// Keeping the same timing: each assignment's dates are measured from the moment its version received
// them and applied from the moment the new version receives them. The deadline window is kept exactly;
// an availability delay only when it lies within the 90 days an assignment can be delayed. A deadline
// without an availability date is measured from that moment; when that cannot be read (before it, or
// more than 90 days after), the date is kept as it is rather than guessed.
const second = 1000,
  maxTimingOffset = 90 * 86400000;
const timeOf = (value) => {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};
const includedTarget = (a) =>
  !String(a.target?.['@odata.type'] || '')
    .toLowerCase()
    .includes('exclusion');
const wholeSeconds = (ms) => Math.round(ms / second) * second;
// Graph returns dates in its own text form and plan digests compare that text, so a date moved by whole
// seconds keeps the source's fraction digits and zone.
export function shiftDate(value, ms) {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(
    String(value),
  );
  if (!m) return new Date(ms).toISOString();
  const offset =
    m[3] === 'Z'
      ? 0
      : (m[3][0] === '-' ? -1 : 1) *
        (Number(m[3].slice(1, 3)) * 60 + Number(m[3].slice(4, 6))) *
        60000;
  return new Date(ms + offset).toISOString().slice(0, 19) + (m[2] || '') + m[3];
}
export function assignmentTiming(settings, anchor) {
  const t = settings?.installTimeSettings,
    start = timeOf(t?.startDateTime),
    deadline = timeOf(t?.deadlineDateTime);
  if (start === null && deadline === null) return null;
  const delay = start === null ? 0 : start - anchor,
    window = deadline === null ? null : deadline - (start ?? anchor);
  const readable = (value) => value >= 0 && value <= maxTimingOffset;
  return {
    start,
    deadline,
    delay: start !== null && readable(delay) ? wholeSeconds(delay) : 0,
    delayIgnored: start !== null && !readable(delay),
    window:
      window === null
        ? null
        : start !== null
          ? wholeSeconds(Math.max(0, window))
          : readable(window)
            ? wholeSeconds(window)
            : null,
    kept: start === null && deadline !== null && !readable(window),
  };
}
export function reanchorSettings(settings, anchor, destinationAnchor) {
  const timing = assignmentTiming(settings, anchor);
  if (!timing) return settings;
  const t = settings.installTimeSettings,
    next = { ...t },
    begin = wholeSeconds(destinationAnchor) + timing.delay;
  if (timing.start !== null)
    next.startDateTime = shiftDate(
      t.startDateTime,
      timing.start + wholeSeconds(begin - timing.start),
    );
  if (timing.deadline !== null && !timing.kept)
    next.deadlineDateTime = shiftDate(
      t.deadlineDateTime,
      timing.deadline + wholeSeconds(begin + timing.window - timing.deadline),
    );
  return { ...settings, installTimeSettings: next };
}
export const reanchorAssignments = (rows, anchor, destinationAnchor) =>
  rows.map((a) =>
    includedTarget(a)
      ? { ...a, settings: reanchorSettings(a.settings, anchor, destinationAnchor) }
      : a,
  );
export function earliestDeadline(rows) {
  const times = rows
    .filter(includedTarget)
    .map((a) => timeOf(a.settings?.installTimeSettings?.deadlineDateTime))
    .filter((v) => v !== null);
  return times.length ? new Date(Math.min(...times)).toISOString() : null;
}
// What the review shows for each dated assignment: its dates now, and what a version assigned at `at` would get either way.
export function timingPreview(rows, anchor, at) {
  return rows
    .filter(includedTarget)
    .map((a) => {
      const timing = assignmentTiming(a.settings, anchor);
      if (!timing) return null;
      const kept = reanchorSettings(a.settings, anchor, at).installTimeSettings;
      return {
        intent: a.intent,
        target: a.target,
        startDateTime: a.settings.installTimeSettings.startDateTime || null,
        deadlineDateTime: a.settings.installTimeSettings.deadlineDateTime || null,
        useLocalTime: !!a.settings.installTimeSettings.useLocalTime,
        deadlinePassed: timing.deadline !== null && timing.deadline < at,
        delayDays: timing.delay / 86400000,
        delayIgnored: timing.delayIgnored,
        windowDays: timing.window === null ? null : timing.window / 86400000,
        kept: timing.kept,
        next: {
          startDateTime: kept.startDateTime || null,
          deadlineDateTime: kept.deadlineDateTime || null,
        },
      };
    })
    .filter(Boolean);
}
export class AssignmentInheritance {
  constructor(
    store,
    worker,
    {
      now = store.now,
      sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      pollWindowMs = 60000,
      pollIntervalMs = 5000,
      confirmationTimeoutMs = 90 * 60000,
    } = {},
  ) {
    this.store = store;
    this.worker = worker;
    this.graph = worker.graph;
    this.now = now;
    this.handoverRecovery = new HandoverRecovery(store, worker, { now });
    this.sleep = sleep;
    this.pollWindowMs = pollWindowMs;
    this.pollIntervalMs = pollIntervalMs;
    this.confirmationTimeoutMs = confirmationTimeoutMs;
    this.nextHeal = 0;
    this.healCursor = '';
    this.healing = false;
  }
  subscription(tenant, recipeId) {
    return this.store.get('subscription', tenant.id + ':' + recipeId, tenant.id);
  }
  source(tenant, recipeId, id, role = 'source', allowPendingConfiguration = false) {
    uuid.parse(id);
    const p = this.store.get('publication', id, tenant.id);
    if (
      !p ||
      p.recipeId !== recipeId ||
      !publicationInDirectory(tenant, p) ||
      p.deletedAt ||
      this.store.get('appRemoval', tenant.id + ':' + p.appId)
    )
      fail(
        role === 'destination'
          ? 'The new app’s publication is unavailable or was removed. Its assignments cannot be inherited.'
          : 'The assignment source is unavailable in this customer/profile. Select a source again.',
      );
    if (
      !allowPendingConfiguration &&
      p.configurationStatus &&
      p.configurationStatus !== 'completed'
    )
      throw deferredDelivery(
        role === 'destination'
          ? 'Finish the new app’s publication configuration before inheriting assignments.'
          : 'Finish source app configuration before inheriting assignments.',
      );
    return p;
  }
  // An upload that never started leaves nothing to assign, so it cannot block later versions.
  unresolved(tenantId, recipeId, policyId, exceptId, line, { includeQueued = false } = {}) {
    return this.store.all('job', tenantId).find((j) => {
      const ctx =
        j.payload?.inheritance || (['retire', 'handover'].includes(j.kind) ? j.payload : null);
      const jobLine =
        ctx?.line ||
        (['retire', 'handover'].includes(j.kind)
          ? this.store.get('publication', ctx?.publicationId, tenantId)?.updatesOnly
            ? 'update'
            : 'install'
          : undefined);
      return (
        !isAssignmentSweep(j) &&
        j.id !== exceptId &&
        ctx?.policyId === policyId &&
        (line === undefined || jobLine === line) &&
        j.payload.recipeId === recipeId &&
        (j.status === 'running' ||
          (includeQueued && j.status === 'queued') ||
          unresolvedAssignmentWrite(j))
      );
    });
  }
  directory(tenant, directoryId = tenant.directoryId) {
    if (
      !directoryId ||
      this.store.get('tenant', tenant.id)?.directoryId !== directoryId ||
      tenant.directoryId !== directoryId
    )
      fail('Customer directory changed. Review assignment inheritance again.');
  }
  // Inheritance takes its purpose from the reviewed source; every other policy follows the deployment
  // a new version replaces, so an installation app is not silently succeeded by an update-only app.
  purpose(tenant, recipeId) {
    const sub = this.subscription(tenant, recipeId);
    if (sub?.assignmentMode === 'inherit')
      return (
        inheritanceBehaviorFor(sub) === 'updateOnly' ||
        !!this.source(tenant, recipeId, sub.inheritFromPublicationId).updatesOnly
      );
    return uploadPurpose(
      sub,
      this.store
        .all('publication', tenant.id)
        .filter(
          (p) =>
            p.recipeId === recipeId &&
            publicationInDirectory(tenant, p) &&
            !this.store.get('appRemoval', tenant.id + ':' + p.appId),
        ),
    );
  }
  purposes(tenant, recipeId) {
    const sub = this.subscription(tenant, recipeId);
    if (sub?.assignmentMode === 'inherit')
      return sub.inheritanceSources || companionProtectsAvailable(sub, sub.inheritFromPublicationId)
        ? inheritancePurposes(sub, [])
        : [this.purpose(tenant, recipeId)];
    return uploadPurposes(
      sub,
      this.store
        .all('publication', tenant.id)
        .filter(
          (p) =>
            p.recipeId === recipeId &&
            publicationInDirectory(tenant, p) &&
            !this.store.get('appRemoval', tenant.id + ':' + p.appId),
        ),
    );
  }
  // A deployment's assignments live on the app that carries them, which is not always its newest app:
  // versions uploaded without assignments, before this policy or under upload-only, sit on top of it.
  // Copying from the newest would hand every new version nothing and never retire the app that really
  // delivers, so each line's source is its newest app with assignments. Newer apps passed over are named,
  // and receive the assignments at the next check. A line with no assigned app keeps its newest.
  async lineSource(tenant, recipeId, publications, updatesOnly) {
    const line = orderedDeploymentLine(publications, updatesOnly);
    if (!line.length) return null;
    const newest = await this.snapshot(tenant, recipeId, line[0].id),
      skipped = [];
    if (newest.assignments.length) return { ...newest, newerUnassigned: [] };
    skipped.push({ publicationId: newest.publicationId, version: newest.version });
    for (const p of line.slice(1)) {
      // An older app that cannot be a source (removed, unconfigured) is passed over, never a reason to stop the review.
      let candidate;
      try {
        candidate = await this.snapshot(tenant, recipeId, p.id);
      } catch {
        continue;
      }
      if (candidate.assignments.length) return { ...candidate, newerUnassigned: skipped };
      skipped.push({ publicationId: candidate.publicationId, version: candidate.version });
    }
    return { ...newest, newerUnassigned: [] };
  }
  async snapshots(tenant, recipeId) {
    const publications = () =>
      this.store
        .all('publication', tenant.id)
        .filter(
          (p) =>
            p.recipeId === recipeId &&
            publicationInDirectory(tenant, p) &&
            !this.store.get('appRemoval', tenant.id + ':' + p.appId),
        );
    const lines = deploymentLines(publications());
    const sources = [];
    for (const line of lines) {
      const source = await this.lineSource(tenant, recipeId, publications(), line.updatesOnly);
      if (source) sources.push(source);
    }
    if (!sources.length) fail('Deploy a version before configuring automatic deployment updates.');
    if (revisionHash(lines) !== revisionHash(deploymentLines(publications())))
      fail('Deployments changed while reading assignments. Review them again.');
    // The timing preview depends on the current time, so it is left out of what the save compares.
    return {
      sources,
      revision: revisionHash({
        recipeId,
        directoryId: tenant.directoryId,
        sources: sources.map(({ timing, ...source }) => source),
      }),
    };
  }
  async configureAll(tenant, recipeId, revision) {
    const preview = await this.snapshots(tenant, recipeId);
    if (preview.revision !== revision)
      fail('Deployment assignments changed. Review all deployments again.');
    return {
      inheritanceSources: Object.fromEntries(
        preview.sources.map((s) => [s.updatesOnly ? 'update' : 'install', s.publicationId]),
      ),
      inheritFromPublicationId: null,
      inheritanceBehavior: 'preserve',
      inheritancePolicyId: randomUUID(),
      inheritanceDirectoryId: tenant.directoryId,
    };
  }
  available(tenant, recipeId, appIds = [], configurationOperationId, queueOptions) {
    for (const id of appIds)
      this.worker.deployment.assertLifecycleAvailable?.(
        tenant.id,
        id,
        recipeId,
        configurationOperationId,
        queueOptions,
      );
    const rollout = this.store
      .all('rollout', tenant.id)
      .find((r) => r.recipeId === recipeId && ['active', 'paused'].includes(r.status));
    if (rollout)
      throw lifecycleConflict(
        this.store,
        tenant.id,
        'INHERITANCE_ROLLOUT_PENDING',
        'Finish or cancel the application’s update rings before inheriting assignments.',
        { details: { rolloutId: rollout.id, status: rollout.status } },
      );
    assertNoTransitionPolicy(this.store, tenant, recipeId);
  }
  async snapshot(tenant, recipeId, id, lifecycleOptions = undefined) {
    const p = this.source(tenant, recipeId, id);
    this.available(tenant, recipeId, [p.appId], undefined, lifecycleOptions);
    const app = await this.worker.deployment.app(tenant, p.appId),
      assignments = inheritedAssignments(
        await this.graph.list(tenant, `${base}/${p.appId}/assignments`),
      );
    if (p.updatesOnly && assignments.some((a) => a.intent !== 'required'))
      fail(
        'The update-only source has non-Required assignments. Correct it in Intune before enabling inheritance.',
      );
    this.directory(tenant);
    this.recordTiming(tenant, p, {
      deadline: earliestDeadline(assignments),
      directoryId: tenant.directoryId,
      available: assignments.some((row) => row.intent === 'available' && includedTarget(row)),
    });
    return {
      publicationId: p.id,
      appId: p.appId,
      name: app.displayName,
      version: p.version,
      updatesOnly: !!p.updatesOnly,
      assignments,
      timing: timingPreview(assignments, this.timingAnchor(tenant, p), this.now()),
      revision: revisionHash({
        publicationId: p.id,
        appId: p.appId,
        version: p.version,
        updatesOnly: !!p.updatesOnly,
        directoryId: tenant.directoryId,
        assignments,
      }),
    };
  }
  // When a version received its assignments: recorded when this console gives them, otherwise its upload.
  timingAnchor(tenant, publication) {
    return (
      timeOf(
        this.store.get('assignmentTiming', tenant.id + ':' + publication.id, tenant.id)?.anchor,
      ) ??
      timeOf(publication.createdAt) ??
      this.now()
    );
  }
  // The earliest deadline seen on a version's assignments, kept apart from the publication so reading it never changes a record a review depends on.
  recordTiming(tenant, publication, values) {
    const id = tenant.id + ':' + publication.id,
      old = this.store.get('assignmentTiming', id, tenant.id),
      next = {
        ...old,
        id,
        tenantId: tenant.id,
        publicationId: publication.id,
        appId: publication.appId,
        ...values,
      };
    if (
      old &&
      ['deadline', 'anchor', 'appId', 'directoryId', 'available'].every(
        (k) => (old[k] ?? null) === (next[k] ?? null),
      )
    )
      return old;
    return this.store.put('assignmentTiming', {
      ...next,
      observedAt: new Date(this.now()).toISOString(),
    });
  }
  // The daily check reads each deployment's current source, so Home can warn before a new version copies a deadline that has passed.
  async observeTiming(tenant, recipeId) {
    const sub = this.subscription(tenant, recipeId);
    if (
      !sub?.enabled ||
      sub.paused ||
      !sub.autoPublish ||
      sub.assignmentMode !== 'inherit' ||
      sub.inheritanceTiming === 'shift'
    )
      return;
    for (const id of new Set(
      [...Object.values(sub.inheritanceSources || {}), sub.inheritFromPublicationId].filter(
        Boolean,
      ),
    )) {
      try {
        await this.snapshot(tenant, recipeId, id);
      } catch {
        /* A source that cannot be read now is read again at the next check. */
      }
    }
  }
  async configure(tenant, recipeId, input) {
    const preview = await this.snapshot(tenant, recipeId, input.inheritFromPublicationId);
    if (preview.revision !== input.inheritanceRevision)
      fail('Source assignments changed. Review the source again.');
    const inheritanceBehavior = input.inheritanceBehavior || 'preserve';
    if (!['preserve', 'updateOnly'].includes(inheritanceBehavior))
      fail('Select an inheritance behavior.');
    inheritanceTargets(preview.assignments, inheritanceBehavior);
    return {
      inheritFromPublicationId: preview.publicationId,
      inheritanceBehavior,
      inheritancePolicyId: randomUUID(),
      inheritanceDirectoryId: tenant.directoryId,
    };
  }
  guard(tenant, payload, queueOptions) {
    const sub = this.subscription(tenant, payload.recipeId),
      ctx = payload.inheritance;
    this.directory(tenant, ctx.directoryId);
    const sourceId = ctx.line ? sub?.inheritanceSources?.[ctx.line] : sub?.inheritFromPublicationId;
    if (sub?.inheritancePolicyId === ctx.policyId && sub.paused)
      throw deferredDelivery(
        'Automatic updates are paused. Inheritance will continue after they resume.',
      );
    if (
      !sub?.enabled ||
      sub.paused ||
      !sub.autoPublish ||
      sub.assignmentMode !== 'inherit' ||
      sub.inheritancePolicyId !== ctx.policyId ||
      sourceId !== ctx.sourcePublicationId
    )
      fail(
        'Assignment inheritance policy or source changed. Review the automation setting before retrying.',
        'INHERITANCE_POLICY_CHANGED',
      );
    const source = this.source(tenant, payload.recipeId, ctx.sourcePublicationId);
    if (
      inheritanceBehaviorFor(sub, ctx.line) !== ctx.behavior ||
      (ctx.line === 'update' ? sub.updateCompanion?.sourcePublicationId : undefined) !==
        ctx.companionSourceId ||
      (ctx.behavior === 'updateOnly' || !!source.updatesOnly) !== ctx.updatesOnly
    )
      fail('The source application purpose changed. Review inheritance again.');
    if (
      revisionHash(ctx.companionTargets ?? null) !==
      revisionHash((ctx.line === 'update' && fixedCompanionChoice(sub)) || null)
    )
      fail(
        'The companion targets changed. Review inheritance again.',
        'INHERITANCE_POLICY_CHANGED',
      );
    if (!ctx.updatesOnly && companionProtectsAvailable(sub, source.id))
      fail(
        'The Available app keeps its Company Portal assignments while its companion updates installed copies.',
        'WRITE_POLICY_CANCELLED',
      );
    this.available(tenant, payload.recipeId, [source.appId], undefined, queueOptions);
    return source;
  }
  recordVersionBlock(version, source, ctx) {
    const sub = this.subscription({ id: source.tenantId }, source.recipeId);
    if (sub?.inheritancePolicyId !== ctx.policyId) return;
    recordVersionSignal(this.store, source, {
      updatesOnly: ctx.updatesOnly,
      version,
      reason: 'obsolete-copy',
      policyId: ctx.policyId,
    });
  }
  assertNewerVersion(version, source, ctx) {
    if (!followsSourceVersion(version, source, ctx)) {
      this.recordVersionBlock(version, source, ctx);
      throw Object.assign(
        Error(
          `Assignment inheritance requires a version newer than the current source (${source.version || 'unknown'}). This copy needs no assignments.`,
        ),
        {
          status: 409,
          code: 'INHERITANCE_VERSION_NOT_NEWER',
          versionBlock: { version, sourceVersion: source.version, sourceId: source.id },
        },
      );
    }
  }
  async prepare(job, tenant, build = undefined) {
    const sub = this.subscription(tenant, job.payload.recipeId);
    if (!job.payload.inheritance && sub?.assignmentMode !== 'inherit') return job;
    if (!build && job.payload.buildId)
      build = this.store.get('build', job.payload.buildId, tenant.id);
    if (
      !job.payload.inheritance ||
      (job.uploadAttempted === false &&
        job.payload.inheritance.policyId === sub?.inheritancePolicyId)
    ) {
      const line = sub.inheritanceSources
        ? job.payload.updatesOnly
          ? 'update'
          : 'install'
        : undefined;
      const source = this.source(
        tenant,
        job.payload.recipeId,
        line ? sub.inheritanceSources[line] : sub.inheritFromPublicationId,
      );
      if (this.unresolved(tenant.id, job.payload.recipeId, sub.inheritancePolicyId, job.id, line))
        throw deferredDelivery(
          'Waiting for earlier inherited assignments on this deployment line to be confirmed.',
        );
      const behavior = inheritanceBehaviorFor(sub, line);
      const updatesOnly = behavior === 'updateOnly' || !!source.updatesOnly;
      job = this.store.put('job', {
        ...job,
        payload: {
          ...job.payload,
          updatesOnly,
          inheritance: {
            sourcePublicationId: source.id,
            policyId: sub.inheritancePolicyId,
            directoryId: sub.inheritanceDirectoryId,
            updatesOnly,
            behavior,
            ...(line === 'update' && sub.updateCompanion
              ? {
                  companionSourceId: sub.updateCompanion.sourcePublicationId,
                  companionTargets: fixedCompanionChoice(sub),
                }
              : {}),
            ...(line ? { line } : {}),
          },
        },
      });
    }
    const lifecycleOptions = {
      newPublication: true,
      version: build?.release?.version,
      updatesOnly: !!job.payload.updatesOnly,
      requester: job.payload.lifecycleOrder || job,
    };
    const source = this.guard(tenant, job.payload, lifecycleOptions);
    if (build) this.assertNewerVersion(build.release?.version, source, job.payload.inheritance);
    if (
      this.unresolved(
        tenant.id,
        job.payload.recipeId,
        job.payload.inheritance.policyId,
        job.id,
        job.payload.inheritance.line,
      )
    )
      throw deferredDelivery(
        'Waiting for earlier inherited assignments on this deployment line to be confirmed.',
      );
    const ctx = job.payload.inheritance;
    if (!ctx.companionTargets || source.id === ctx.companionSourceId) {
      const preview = await this.snapshot(
        tenant,
        job.payload.recipeId,
        source.id,
        lifecycleOptions,
      );
      inheritanceTargets(preview.assignments, ctx.behavior);
    }
    const liveSource = this.guard(tenant, job.payload, lifecycleOptions);
    if (build) this.assertNewerVersion(build.release?.version, liveSource, job.payload.inheritance);
    return job;
  }
  // A version already in Intune that its deployment never gave assignments to, because it was uploaded
  // before this policy or under upload-only, receives them from the line's source now instead of at the
  // next vendor release. It is an ordinary inheritance assignment job: every live check applies, the
  // source is retired afterwards if the policy says so, and a destination with assignments is never
  // overwritten. Nothing is queued while earlier work on the line is unresolved.
  /** @param {import('../types/contracts.js').JobOrigin} origin */
  catchUp(tenant, recipeId, publication, origin) {
    const sub = this.subscription(tenant, recipeId);
    // Only an app automation uploaded: a version someone published by hand, for a test, is theirs to assign.
    if (
      !publication?.automatic ||
      publication.assignmentsInheritedAt ||
      !sub?.enabled ||
      sub.paused ||
      !sub.autoPublish ||
      sub.assignmentMode !== 'inherit' ||
      !sub.inheritancePolicyId
    )
      return null;
    const line = sub.inheritanceSources
      ? publication.updatesOnly
        ? 'update'
        : 'install'
      : undefined;
    const sourceId = line ? sub.inheritanceSources[line] : sub.inheritFromPublicationId,
      source = sourceId ? this.store.get('publication', sourceId, tenant.id) : null;
    if (
      !source ||
      source.id === publication.id ||
      source.recipeId !== recipeId ||
      source.deletedAt ||
      (!publication.updatesOnly && companionProtectsAvailable(sub, sourceId))
    )
      return null;
    const behavior = inheritanceBehaviorFor(sub, line);
    const updatesOnly = behavior === 'updateOnly' || !!source.updatesOnly;
    const companionSourceId =
      line === 'update' ? sub.updateCompanion?.sourcePublicationId : undefined;
    if (
      updatesOnly !== !!publication.updatesOnly ||
      this.unresolved(tenant.id, recipeId, sub.inheritancePolicyId, undefined, line)
    )
      return null;
    // An app someone assigned by hand is already delivering; inheritance would refuse to overwrite it anyway.
    const inventory = this.store.get('inventory', tenant.id);
    if (
      inventory?.directoryId === tenant.directoryId &&
      (inventory.apps || []).find((a) => a.id === publication.appId)?.assigned
    )
      return null;
    if (!followsSourceVersion(publication.version, source, { companionSourceId })) {
      this.recordVersionBlock(publication.version, source, {
        updatesOnly,
        policyId: sub.inheritancePolicyId,
      });
      return null;
    }
    if (!(String(source.createdAt) < String(publication.createdAt))) return null;
    return this.enqueue(
      {
        tenantId: tenant.id,
        payload: {
          inheritance: {
            sourcePublicationId: source.id,
            policyId: sub.inheritancePolicyId,
            directoryId: sub.inheritanceDirectoryId,
            updatesOnly,
            behavior,
            ...(companionSourceId
              ? { companionSourceId, companionTargets: fixedCompanionChoice(sub) }
              : {}),
            ...(line ? { line } : {}),
          },
        },
      },
      publication,
      origin,
    );
  }
  // A current version that received its deployment's assignments before hand-over existed still has
  // Enrollment Status Page profiles and supersedence pointing at the version it replaced. It is handed
  // over at the next check, once, from the app it copied its assignments from.
  /** @param {import('../types/contracts.js').JobOrigin} origin */
  catchUpHandover(tenant, recipeId, publication, origin) {
    const sub = this.subscription(tenant, recipeId);
    if (
      !publication?.assignmentsInheritedAt ||
      !publication.inheritedFromAppId ||
      publication.handedOverAt ||
      !sub?.enabled ||
      sub.paused ||
      !sub.autoPublish ||
      sub.assignmentMode !== 'inherit' ||
      !sub.inheritancePolicyId
    )
      return null;
    const previous = this.store
      .all('publication', tenant.id)
      .find(
        (p) =>
          p.recipeId === recipeId &&
          p.appId === publication.inheritedFromAppId &&
          p.id !== publication.id,
      );
    if (
      !previous ||
      previous.deletedAt ||
      companionProtectsAvailable(sub, previous.id) ||
      this.store.get('appRemoval', tenant.id + ':' + previous.appId)
    )
      return null;
    const line = sub.inheritanceSources
      ? publication.updatesOnly
        ? 'update'
        : 'install'
      : undefined;
    if (this.unresolved(tenant.id, recipeId, sub.inheritancePolicyId, undefined, line)) return null;
    if (
      this.store
        .all('job', tenant.id)
        .some(
          (job) =>
            job.kind === 'handover' &&
            job.payload.publicationId === publication.id &&
            job.payload.policyId === sub.inheritancePolicyId &&
            ['queued', 'running'].includes(job.status),
        )
    )
      return null;
    return this.queueHandover(
      tenant,
      previous,
      publication,
      {
        policyId: sub.inheritancePolicyId,
        directoryId: sub.inheritanceDirectoryId,
        line,
      },
      origin,
    );
  }
  /** @param {import('../types/contracts.js').JobOrigin} origin */
  enqueue(job, publication, origin) {
    if (!job.payload.inheritance) return null;
    // A reused upload can resolve to the source itself or an app that already inherited; never queue it again.
    if (
      publication.id === job.payload.inheritance.sourcePublicationId ||
      publication.assignmentsInheritedAt
    )
      return null;
    const ctx = job.payload.inheritance;
    const tenant = this.store.get('tenant', job.tenantId);
    if (!tenant) return null;
    const sub = this.subscription(tenant, publication.recipeId);
    const sourceId = ctx.line ? sub?.inheritanceSources?.[ctx.line] : sub?.inheritFromPublicationId;
    if (sub?.inheritancePolicyId !== ctx.policyId || !sourceId || sourceId === publication.id)
      return null;
    if (!publication.updatesOnly && companionProtectsAvailable(sub, sourceId)) return null;
    const source = this.source(tenant, publication.recipeId, sourceId, 'source', true);
    if (!followsSourceVersion(publication.version, source, ctx)) {
      this.recordVersionBlock(publication.version, source, ctx);
      return null;
    }
    if (sourceId !== ctx.sourcePublicationId) return null;
    const samePublication = this.store
      .all('job', job.tenantId)
      .filter(
        (j) =>
          j.kind === 'assign' &&
          j.payload.inheritance?.policyId === ctx.policyId &&
          j.payload.publicationId === publication.id,
      );
    const existing = samePublication.find((j) =>
      ['queued', 'running', 'succeeded'].includes(j.status),
    );
    if (existing) return existing;
    if (samePublication.some(unresolvedAssignmentWrite)) return null;
    return this.worker.enqueue(
      'assign',
      job.tenantId,
      {
        recipeId: publication.recipeId,
        publicationId: publication.id,
        automatic: true,
        inheritance: job.payload.inheritance,
        guidedId: job.payload.guidedId,
        ...(job.payload.guidedId && job.payload.lifecycleOrder
          ? { lifecycleOrder: job.payload.lifecycleOrder }
          : {}),
        writePolicy: job.payload.writePolicy,
        companionTargetRevision: job.payload.companionTargetRevision,
      },
      origin,
    );
  }
  async retry(tenant, job, queueOptions) {
    this.guard(tenant, job.payload, queueOptions);
    const pub = this.source(tenant, job.payload.recipeId, job.payload.publicationId, 'destination');
    const rows = await this.graph.list(tenant, `${base}/${pub.appId}/assignments`);
    this.guard(tenant, job.payload, queueOptions);
    if (
      rows.length &&
      (!job.payload.inheritancePlan ||
        !matchesPlan(rows, job.payload.inheritancePlan, !!job.payload.inheritance.companionTargets))
    )
      fail('Destination assignments differ. Review them in Intune before retrying.');
    // Refresh only a plan known never to have been sent. An empty read cannot prove an
    // uncertain write failed; older checkpoints without this marker remain conservative.
    return {
      ...job.payload,
      inheritancePlan:
        !rows.length && job.payload.inheritancePlan?.writeAttempted === false
          ? undefined
          : job.payload.inheritancePlan,
    };
  }
  async assign(tenant, job) {
    const savedPlan = job.payload.inheritancePlan;
    let checking = !!(
      job.verification?.deadline ||
      (savedPlan?.verificationJobId === job.id && savedPlan.verificationDeadline)
    );
    try {
      return await this.runAssign(tenant, job, () => {
        checking = true;
      });
    } catch (error) {
      if (job.attemptId && !this.worker.attempts.currentAttempt(job)) return null;
      const current = this.store.get('job', job.id, tenant.id),
        plan = current?.payload?.inheritancePlan,
        deadline =
          current?.verification?.deadline ||
          (plan?.verificationJobId === job.id && plan.verificationDeadline);
      if (
        !checking ||
        !deadline ||
        !plan?.writeAttempted ||
        !(
          transientConfirmationError(error) ||
          isDeliveryDeferred(error) ||
          transientDeliveryError(error)
        )
      )
        throw error;
      // A temporary read or edit lock must not end an accepted write's confirmation window.
      // Local guard failures still win, including changes made while the read was pending.
      this.confirmationContext(tenant, current);
      const checkpoint = { ...current, verification: { ...current.verification, deadline } };
      if (this.now() >= Date.parse(deadline)) this.expireConfirmation(checkpoint);
      return this.waitForConfirmation(checkpoint, 60000);
    }
  }
  async inheritedRequirements(tenant, source, pub) {
    const pair = await assertRelationshipApps(this.store, this.graph, tenant, source.appId, [
      pub.appId,
    ]);
    if (source.updatesOnly || pub.updatesOnly) return null;
    const target = pair.targets.get(pub.appId);
    return { ...installRequirements(pair.source, target), target };
  }
  async prepareRequirements(tenant, source, pub, plan, original, save, guard, finalGuard) {
    if (!original) return;
    if (!plan.installRequirements) save({ installRequirements: original.snapshot });
    const reviewed = plan.installRequirements;
    checkInstallRequirements(reviewed, original.snapshot, { allowCopy: true });
    if (original.snapshot.before === original.snapshot.desired) return;
    const wait = () =>
      deferredDelivery('Waiting for Intune to confirm the copied installation requirements.');
    const check = async () => {
      const current = await this.inheritedRequirements(tenant, source, pub);
      checkInstallRequirements(reviewed, current.snapshot, { allowCopy: true });
      return current;
    };
    const pending = plan.requirementsDispatch;
    if (pending) {
      const readStarted = this.now();
      if ((await check()).snapshot.before === reviewed.desired) return;
      const settleUntil = pending.startedAt + ASSIGNMENT_SETTLE_MS;
      if (pending.accepted && readStarted >= settleUntil)
        fail(
          'Intune accepted the installation requirements but has not confirmed them. Review the destination before moving assignments.',
          'INSTALL_REQUIREMENTS_REVIEW',
        );
      if (readStarted < settleUntil) throw wait();
      if (!(pending.absentReadAt >= settleUntil && pending.absentReadAt < readStarted)) {
        save({ requirementsDispatch: { ...pending, absentReadAt: readStarted } });
        throw wait();
      }
    }
    const target = original.target;
    const checkBeforePatch = async () => {
      if ((await check()).snapshot.before !== reviewed.before) throw wait();
      finalGuard();
    };
    await this.graph.request(
      tenant,
      `${base}/${pub.appId}`,
      'PATCH',
      {
        '@odata.type': '#microsoft.graph.win32LobApp',
        requirementRules: original.requirementRules,
      },
      {
        headers: target['@odata.etag'] ? { 'If-Match': target['@odata.etag'] } : {},
        beforeWrite: async () => {
          await guard();
          await checkBeforePatch();
        },
        afterAssignmentGuard: checkBeforePatch,
        finalGuard,
        onDispatch: () => {
          save({ requirementsDispatch: { startedAt: this.now() } });
          return () => save({ requirementsDispatch: undefined });
        },
      },
    );
    save({ requirementsDispatch: { startedAt: this.now(), accepted: true } });
    if ((await check()).snapshot.before !== reviewed.desired) throw wait();
  }
  async runAssign(tenant, job, accepted = () => {}) {
    const active = () => {
      if (!job.attemptId) return job;
      const current = this.worker.attempts.currentAttempt(job);
      if (!current) fail('Assignment attempt is no longer active.');
      return current;
    };
    const savePlan = (plan) => {
      const latest = active();
      return this.store.put('job', {
        ...latest,
        payload: { ...latest.payload, inheritancePlan: plan },
      });
    };
    const { payload } = job,
      ctx = payload.inheritance,
      savedPlan = payload.inheritancePlan,
      verifying = !!(
        savedPlan?.writeAttempted &&
        savedPlan.verificationDeadline &&
        (savedPlan.verificationJobId === job.id || job.verification?.deadline || !payload.retryOf)
      ),
      pub = this.source(tenant, payload.recipeId, payload.publicationId, 'destination', verifying);
    if (pub.id === ctx.sourcePublicationId || !!pub.updatesOnly !== ctx.updatesOnly)
      fail('Invalid inheritance destination or purpose.');
    const source = this.source(
        tenant,
        payload.recipeId,
        ctx.sourcePublicationId,
        'source',
        verifying,
      ),
      targetSource = ctx.companionSourceId
        ? this.source(tenant, payload.recipeId, ctx.companionSourceId)
        : source,
      fixedSuccessor = ctx.companionTargets && targetSource.id !== source.id,
      sourceSnapshot = async () => {
        if (!ctx.companionSourceId) return this.snapshot(tenant, payload.recipeId, source.id);
        const available = await this.companionSnapshot(tenant, payload.recipeId, targetSource.id);
        if (!fixedSuccessor) return available;
        if (source.companionSourcePublicationId !== targetSource.id)
          fail(
            'The companion’s Available source changed. Review inheritance again.',
            'INHERITANCE_POLICY_CHANGED',
          );
        // Fixed successors require live Available coverage and bind the app's identity and version.
        const { publicationId, appId, version, updatesOnly } = available;
        return {
          ...available,
          revision: revisionHash({ publicationId, appId, version, updatesOnly }),
        };
      },
      keys = [...new Set([source.appId, targetSource.appId, pub.appId])].map(
        (id) => tenant.id + ':' + id,
      ),
      locks = this.worker.deployment.locks;
    if (source.appId === pub.appId)
      fail('Inheritance source and destination refer to the same Intune app.');
    if (!verifying) this.assertNewerVersion(pub.version, source, ctx);
    if (keys.some((k) => locks.has(k)))
      throw applicationLockConflict(
        locks,
        keys,
        'The source or destination app is being edited. Retry after it finishes.',
        { code: 'ASSIGNMENT_APP_LOCKED' },
      );
    keys.forEach((k) => locks.add(k, jobLockHolder(job)));
    try {
      assertInheritancePair(savedPlan, source, pub);
      if (ctx.companionSourceId && savedPlan && !savedPlan.assignments.some(includedTarget)) {
        await sourceSnapshot();
        fail(
          'The earlier companion plan has no targets. Review the Available targets before retrying.',
        );
      }
      let requirements;
      try {
        assertPublicationInstallerVersion(this.store, pub);
        this.guard(tenant, payload);
        this.available(tenant, payload.recipeId, [pub.appId]);
        requirements = await this.inheritedRequirements(tenant, source, pub);
        await this.worker.deployment.app(tenant, pub.appId);
      } catch (error) {
        if (!verifying || !isDeliveryDeferred(error)) throw error;
      }
      if (verifying) return await this.verify(tenant, job);
      let plan = savedPlan;
      const current = await this.graph.list(tenant, `${base}/${pub.appId}/assignments`);
      if (!plan) {
        if (current.length)
          fail('The destination already has assignments. Inheritance will not overwrite them.');
        const snapshot = await sourceSnapshot();
        if (
          payload.companionTargetRevision &&
          snapshot.revision !== payload.companionTargetRevision
        )
          fail('Available targets changed. Review the companion again.', 'REVIEW_STALE');
        const targets =
          fixedCompanionTargets(ctx.companionTargets) ||
          inheritanceTargets(
            ctx.companionSourceId
              ? snapshot.assignments.filter((row) => row.intent === 'available')
              : snapshot.assignments,
            ctx.behavior,
          );
        let retiringAssignments = snapshot.assignments;
        if (fixedSuccessor) {
          // Only previously verified policy rows are eligible for retirement. Since 0.53.3 the
          // saved comparison digest of a fixed companion compares exclusions by target only;
          // plans saved earlier hold the plain digest, so either form proves the same rows.
          const verified = (fixed) =>
            matchesAssignments(
              targets,
              source.inheritedAssignmentDigest,
              undefined,
              source.inheritedAssignmentComparisonDigest,
              fixed,
            );
          retiringAssignments = verified(false) || verified(true) ? targets : [];
        } else if (targetSource.id !== source.id)
          retiringAssignments = (await this.snapshot(tenant, payload.recipeId, source.id))
            .assignments;
        // The policy's timing choice applies when the plan is made; the saved plan keeps it for every retry.
        const capturedAt = new Date(this.now()).toISOString();
        const timing =
          this.subscription(tenant, payload.recipeId)?.inheritanceTiming === 'shift'
            ? 'shift'
            : 'copy';
        const assignments =
          timing === 'shift'
            ? reanchorAssignments(
                targets,
                this.timingAnchor(tenant, source),
                Date.parse(capturedAt),
              )
            : targets;
        plan = {
          sourceRevision: snapshot.revision,
          assignments,
          digest: digest(assignments),
          comparisonDigest: comparisonDigest(assignments, !!ctx.companionTargets),
          sourceAppId: source.appId,
          targetAppId: pub.appId,
          sourceUpdatesOnly: Boolean(source.updatesOnly),
          sourceRows: retiringAssignments.map((a) => revisionHash(a)).sort(),
          sourceAssignments: retiringAssignments,
          capturedAt,
          timing,
          writeAttempted: false,
        };
        job = savePlan(plan);
      }
      const alreadyApplied = matchesPlan(current, plan, !!ctx.companionTargets);
      if (!alreadyApplied) {
        if (current.length)
          fail(
            'Destination assignments differ from this job. Review Intune before retrying; nothing was overwritten.',
          );
        if ((await sourceSnapshot()).revision !== plan.sourceRevision)
          fail(
            'Source assignments changed during inheritance. Review the source and stopped job before continuing.',
          );
        await this.graph.validateGroups(
          tenant,
          plan.assignments.map((a) => a.target.groupId).filter(Boolean),
        );
        await this.worker.assignmentControls?.validate(
          tenant,
          plan.assignments.map((a) => ({
            filter: { id: a.target.deviceAndAppManagementAssignmentFilterId || undefined },
          })),
        );
        if ((await sourceSnapshot()).revision !== plan.sourceRevision)
          fail('Source assignments changed during validation. No assignments were written.');
        if ((await this.graph.list(tenant, `${base}/${pub.appId}/assignments`)).length)
          fail('Destination assignments changed. No assignments were overwritten.');
        const finalGuard = () => {
          active();
          const destination = this.source(tenant, payload.recipeId, pub.id, 'destination');
          const liveSource = this.guard(tenant, payload);
          if (pub.appId !== destination.appId || !!destination.updatesOnly !== ctx.updatesOnly)
            fail('Inheritance destination identity changed. Review the saved publication.');
          assertInheritancePair(plan, liveSource, destination);
          this.worker.checkJobWrite(tenant, job, { publication: destination });
          this.assertNewerVersion(destination.version, liveSource, ctx);
          this.available(tenant, payload.recipeId, [pub.appId]);
        };
        const guard = async () => {
          finalGuard();
          if ((await sourceSnapshot()).revision !== plan.sourceRevision)
            fail('Source assignments changed before the write. No assignments were overwritten.');
          if ((await this.graph.list(tenant, `${base}/${pub.appId}/assignments`)).length)
            fail(
              'Destination assignments changed. Retry to verify this job; no assignments were overwritten.',
            );
          finalGuard();
        };
        const saveRequirements = (patch) => {
          Object.assign(plan, patch);
          job = savePlan(plan);
        };
        await this.prepareRequirements(
          tenant,
          source,
          pub,
          plan,
          requirements,
          saveRequirements,
          guard,
          finalGuard,
        );
        const checkRequirements = async () => {
          const current = await this.inheritedRequirements(tenant, source, pub);
          if (current) checkInstallRequirements(plan.installRequirements, current.snapshot);
          finalGuard();
        };
        let writeAttemptedAt;
        const beforeWrite = async () => {
          await guard();
          await checkRequirements();
          writeAttemptedAt ??= new Date(this.now()).toISOString();
          plan = {
            ...plan,
            writeAttempted: true,
            writeAttemptedAt,
            verificationJobId: job.id,
            verificationDeadline: new Date(
              Date.parse(writeAttemptedAt) + this.confirmationTimeoutMs,
            ).toISOString(),
          };
          job = savePlan(plan);
        };
        // One complete assignment operation avoids an inclusion being applied before its exclusions.
        try {
          await this.graph.request(
            tenant,
            `${base}/${pub.appId}/assign`,
            'POST',
            { mobileAppAssignments: plan.assignments },
            { beforeWrite, afterAssignmentGuard: checkRequirements, finalGuard },
          );
        } catch (error) {
          const status = error.status ?? error.httpStatus;
          if (!plan.writeAttempted) throw error;
          if (status >= 400 && status < 500 && status !== 408) {
            savePlan({ ...plan, writeAttempted: false });
            throw error;
          }
          accepted();
          if (!transientDeliveryError(error)) throw error;
          // The POST may have landed. Continue with reads before deciding whether it can be sent again.
          return await this.verify(tenant, job);
        }
        accepted();
        return await this.verify(tenant, job, { poll: true });
      }
      return await this.finalize(tenant, job);
    } finally {
      keys.forEach((k) => locks.delete(k));
    }
  }
  // Repeat guards after Graph awaits and immediately before the local success transaction. They
  // check the read-back and settlement of a write this job already sent, which is not a new write:
  // the guards see it as that job's settlement (a transition that has written lets it through).
  confirmationContext(tenant, job) {
    return withLifecycleIdentity({ settlesJobId: job.id }, () =>
      this.checkConfirmationContext(tenant, job),
    );
  }
  checkConfirmationContext(tenant, job) {
    const { payload } = job,
      ctx = payload.inheritance;
    const currentTenant = this.store.get('tenant', tenant.id);
    this.directory(tenant, ctx.directoryId);
    if (currentTenant?.connectionStatus === 'disconnected')
      fail('Customer Intune connection changed. Review assignment inheritance again.');
    this.graph.credentials(currentTenant);
    const source = this.guard(tenant, payload),
      pub = this.source(tenant, payload.recipeId, payload.publicationId, 'destination');
    assertPublicationInstallerVersion(this.store, pub);
    if (pub.id === source.id || pub.appId === source.appId || !!pub.updatesOnly !== ctx.updatesOnly)
      fail('Invalid inheritance destination or purpose.');
    this.available(tenant, payload.recipeId, [source.appId, pub.appId]);
    if (!job.payload.inheritancePlan) fail('Inheritance confirmation requires a saved plan.');
    assertInheritancePair(job.payload.inheritancePlan, source, pub);
    return { source, pub };
  }
  async finalize(tenant, job) {
    const { payload } = job,
      ctx = payload.inheritance,
      plan = payload.inheritancePlan;
    let { source, pub } = this.confirmationContext(tenant, job);
    const currentRequirements = await this.inheritedRequirements(tenant, source, pub);
    if (currentRequirements)
      checkInstallRequirements(plan.installRequirements, currentRequirements.snapshot);
    ({ source, pub } = this.confirmationContext(tenant, job));
    let retirementSkipped;
    if (
      ctx.companionTargets &&
      source.updatesOnly &&
      followsSourceVersion(pub.version, source, ctx) &&
      this.subscription(tenant, payload.recipeId).retirePreviousAssignments
    ) {
      retirementSkipped = 'previousAssignmentsUnverified';
      if (plan.sourceRows?.length) {
        const rows = await this.graph
          .list(tenant, `${base}/${source.appId}/assignments`)
          .catch(() => null);
        retirementSkipped = rows ? 'previousAssignmentsChanged' : 'previousAssignmentsUnavailable';
        try {
          if (
            rows &&
            matchesAssignments(
              rows,
              source.inheritedAssignmentDigest,
              plan.sourceAssignments,
              source.inheritedAssignmentComparisonDigest,
              true,
            )
          )
            retirementSkipped = undefined;
        } catch {
          // An unsupported assignment also leaves the previous version in place.
        }
        ({ source, pub } = this.confirmationContext(tenant, job));
      }
    }
    return this.store.transaction(() => {
      const currentJob = this.store.get('job', job.id, tenant.id);
      if (
        !currentJob ||
        currentJob.status !== job.status ||
        currentJob.attemptId !== job.attemptId ||
        (['failed', 'interrupted'].includes(job.status) &&
          !this.healEligible(currentJob, this.store.all('job')))
      )
        return null;
      job = {
        ...currentJob,
        lifecycleWaitStartedAt: undefined,
        lifecycleAttentionStartedAt: undefined,
        lifecycleWaitKey: undefined,
      };
      if (!followsSourceVersion(pub.version, source, ctx)) {
        // The assignments are confirmed. Keep the reviewed source and skip hand-over.
        this.recordVersionBlock(pub.version, source, ctx);
        const result = {
          appId: pub.appId,
          sourceAppId: source.appId,
          inherited: true,
          assignmentCount: plan.assignments.length,
          sourceRetained: true,
        };
        this.store.put('job', {
          ...job,
          status: 'succeeded',
          error: undefined,
          code: undefined,
          notBefore: undefined,
          finishedAt: new Date(this.now()).toISOString(),
          result,
        });
        return result;
      }
      /** @type {ReturnType<import('./worker.js').Worker['enqueue']> | null} */
      let retireJob = null;
      const sub = this.subscription(tenant, payload.recipeId),
        finishedAt = new Date(this.now()).toISOString();
      this.store.put('subscription', {
        ...sub,
        ...(ctx.line
          ? { inheritanceSources: { ...sub.inheritanceSources, [ctx.line]: pub.id } }
          : { inheritFromPublicationId: pub.id }),
      });
      this.store.put('publication', {
        ...this.source(tenant, payload.recipeId, pub.id, 'destination'),
        inheritedFromAppId: source.appId,
        inheritedAssignmentCount: plan.assignments.length,
        inheritedAssignmentDigest: plan.digest,
        inheritedAssignmentComparisonDigest: comparisonDigest(
          plan.assignments,
          !!ctx.companionTargets,
        ),
        ...(ctx.companionSourceId ? { companionSourcePublicationId: ctx.companionSourceId } : {}),
        ...(ctx.companionTargets ? { companionFixedTargets: true } : {}),
        ...(ctx.companionSourceId && !ctx.companionTargets
          ? { companionTargetRevision: plan.sourceRevision }
          : {}),
        assignmentsInheritedAt: finishedAt,
      });
      // The next version measures its timing from the moment this one was given its assignments.
      this.recordTiming(tenant, pub, {
        anchor: plan.capturedAt,
        deadline: earliestDeadline(plan.assignments),
      });
      this.store.put('job', {
        ...job,
        status: 'succeeded',
        error: undefined,
        code: undefined,
        notBefore: undefined,
        finishedAt,
        result: {
          appId: pub.appId,
          sourceAppId: source.appId,
          inherited: true,
          assignmentCount: plan.assignments.length,
        },
      });
      // Every earlier attempt for this app and policy is resolved together with the source advance,
      // including retries of retries; left open they would block the next version.
      for (const old of this.store
        .all('job', tenant.id)
        .filter(
          (j) =>
            j.id !== job.id &&
            j.kind === 'assign' &&
            j.payload?.inheritance?.policyId === ctx.policyId &&
            j.payload.publicationId === pub.id &&
            ['failed', 'interrupted'].includes(j.status),
        ))
        this.store.put('job', {
          ...old,
          status: 'recovered',
          recoveredBy: job.id,
          recoveredAt: finishedAt,
        });
      this.store.audit('worker', tenant.id, 'assignments.inherited', {
        jobId: job.id,
        sourceAppId: source.appId,
        appId: pub.appId,
        count: plan.assignments.length,
        digest: plan.digest,
        timing: plan.timing || 'copy',
      });
      // Moving, not copying: the policy can remove the copied assignments from the previous version as a separate recoverable job.
      // Only between apps of the same purpose: an installation app that feeds an update-only version keeps serving new devices.
      if (sub.retirePreviousAssignments && retirementSkipped) {
        this.store.audit('worker', tenant.id, 'updateCompanion.retirementSkipped', {
          recipeId: payload.recipeId,
          previousPublicationId: source.id,
          successorPublicationId: pub.id,
          reason: retirementSkipped,
        });
      } else if (
        sub.retirePreviousAssignments &&
        plan.sourceRows?.length &&
        source.appId !== pub.appId &&
        !!source.updatesOnly === !!pub.updatesOnly
      ) {
        retireJob =
          this.store
            .all('job', tenant.id)
            .find(
              (j) =>
                j.kind === 'retire' &&
                j.payload.publicationId === source.id &&
                j.payload.successorPublicationId === pub.id &&
                j.status !== 'cancelled',
            ) ||
          this.worker.enqueue(
            'retire',
            tenant.id,
            {
              recipeId: payload.recipeId,
              publicationId: source.id,
              successorPublicationId: pub.id,
              policyId: ctx.policyId,
              directoryId: ctx.directoryId,
              ...(ctx.line ? { line: ctx.line } : {}),
              expectedRows: plan.sourceRows,
              expectedAssignments: plan.sourceAssignments,
              expectedSuccessorDigest: plan.digest,
              expectedSuccessorComparisonDigest: comparisonDigest(
                plan.assignments,
                !!ctx.companionTargets,
              ),
              automatic: true,
            },
            jobOrigin(job),
          );
        this.store.put('job', {
          ...this.store.get('job', job.id, tenant.id),
          result: {
            appId: pub.appId,
            sourceAppId: source.appId,
            inherited: true,
            assignmentCount: plan.assignments.length,
            retireJobId: retireJob.id,
          },
        });
      }
      if (!retireJob && source.appId !== pub.appId)
        this.queueHandover(
          tenant,
          source,
          pub,
          {
            policyId: ctx.policyId,
            directoryId: ctx.directoryId,
            line: ctx.line,
          },
          jobOrigin(job),
        );
      return {
        appId: pub.appId,
        sourceAppId: source.appId,
        inherited: true,
        assignmentCount: plan.assignments.length,
        ...(retireJob ? { retireJobId: retireJob.id } : {}),
      };
    });
  }
  async companionSnapshot(
    tenant,
    recipeId,
    sourceId,
    lifecycleOptions = undefined,
    active = () => true,
  ) {
    const id = `${tenant.id}:${recipeId}`;
    const review = (reason) => {
      const current = this.store.get('companionSourceReview', id, tenant.id);
      if (
        this.store.get('tenant', tenant.id)?.directoryId === tenant.directoryId &&
        companionProtectsAvailable(this.subscription(tenant, recipeId), sourceId) &&
        (current?.sourceId !== sourceId ||
          current.directoryId !== tenant.directoryId ||
          current.reason !== reason)
      )
        this.store.put('companionSourceReview', {
          id,
          tenantId: tenant.id,
          recipeId,
          directoryId: tenant.directoryId,
          sourceId,
          reason,
        });
      // An operator-owned lifecycle wait: the standard clock, back-off and six-hour attention item.
      throw Object.assign(Error(reason), {
        status: 409,
        code: 'COMPANION_SOURCE_REVIEW',
        lifecycleLock: true,
        details: { companionReviewId: id, recipeId },
      });
    };
    let snapshot;
    try {
      snapshot = await this.snapshot(tenant, recipeId, sourceId, lifecycleOptions);
    } catch (error) {
      const status = error?.status ?? error?.httpStatus;
      if (!active()) return;
      // Transport failures and 401s that Graph can retry leave the Available targets unverified.
      if (
        isDeliveryDeferred(error) ||
        transientDeliveryError(error) ||
        ![401, 403, 404].includes(status)
      )
        throw error;
      review(
        'FLYTIMP could not verify the Available app targets. Review the Company Portal assignments in Intune.',
      );
    }
    if (!active()) return;
    if (!snapshot.assignments.some((row) => row.intent === 'available' && includedTarget(row)))
      review(
        'The Available app has no Available targets. Review its Company Portal assignments in Intune.',
      );
    const current = this.store.get('companionSourceReview', id, tenant.id);
    if (current?.sourceId === sourceId && current.directoryId === tenant.directoryId)
      this.store.remove('companionSourceReview', id);
    return snapshot;
  }
  async queueCompanionRefresh(tenant, recipeId, origin, active = () => true) {
    const sub = this.subscription(tenant, recipeId);
    const sourceId = sub?.updateCompanion?.sourcePublicationId;
    const destinationId = sub?.inheritanceSources?.update;
    if (
      !sub?.enabled ||
      sub.paused ||
      sub.assignmentMode !== 'inherit' ||
      fixedCompanionChoice(sub) ||
      !sourceId ||
      !destinationId ||
      destinationId === sourceId
    )
      return;
    const pub = this.source(tenant, recipeId, destinationId, 'destination');
    if (pub.companionSourcePublicationId !== sourceId) return;
    let snapshot;
    try {
      snapshot = await this.companionSnapshot(tenant, recipeId, sourceId, undefined, active);
    } catch (error) {
      if (error.code !== 'COMPANION_SOURCE_REVIEW') throw error;
      return;
    }
    if (fixedCompanionChoice(this.subscription(tenant, recipeId))) return;
    if (!snapshot || !active() || pub.companionTargetRevision === snapshot.revision) return;
    if (
      this.store
        .all('job', tenant.id)
        .some(
          (job) =>
            job.kind === 'assign' &&
            job.payload?.companionRefresh?.revision === snapshot.revision &&
            job.payload.publicationId === pub.id &&
            ['queued', 'running', 'failed', 'interrupted'].includes(job.status),
        )
    )
      return;
    return this.worker.enqueue(
      'assign',
      tenant.id,
      {
        recipeId,
        publicationId: pub.id,
        automatic: true,
        companionRefresh: { sourceId, revision: snapshot.revision },
      },
      origin,
    );
  }
  async refreshCompanion(tenant, job) {
    const { recipeId, publicationId, companionRefresh } = job.payload;
    const previous = this.source(tenant, recipeId, publicationId, 'destination');
    const source = this.source(tenant, recipeId, companionRefresh.sourceId);
    const keys = [source.appId, previous.appId].map((id) => `${tenant.id}:${id}`);
    const locks = this.worker.deployment.locks;
    if (keys.some((key) => locks.has(key)))
      throw applicationLockConflict(locks, keys, 'The Available app or companion is being edited.');
    keys.forEach((key) => locks.add(key, jobLockHolder(job)));
    try {
      const assertCurrent = () => {
        const sub = this.subscription(tenant, recipeId);
        if (
          sub?.updateCompanion?.sourcePublicationId !== source.id ||
          fixedCompanionChoice(sub) ||
          sub.inheritanceSources?.update !== previous.id
        )
          fail('The companion source or destination changed.', 'WRITE_POLICY_CANCELLED');
        this.worker.checkJobWrite(tenant, job, { publication: previous });
        this.available(tenant, recipeId, [source.appId, previous.appId]);
      };
      assertCurrent();
      const snapshot = await this.companionSnapshot(tenant, recipeId, source.id);
      if (companionRefresh.revision && snapshot.revision !== companionRefresh.revision)
        fail('Available targets changed again.', 'WRITE_POLICY_CANCELLED');
      const desired = inheritanceTargets(
        snapshot.assignments.filter((row) => row.intent === 'available'),
        'updateOnly',
      );
      const planned = comparisonDigest(desired);
      const path = `${base}/${previous.appId}`;
      const read = () => this.graph.list(tenant, `${path}/assignments`);
      let current = await read();
      const targets = (rows) =>
        inheritedAssignments(rows).map(({ intent, target }) => ({ intent, target }));
      const priorTargets = companionRefresh.beforeTargets || targets(current);
      if (comparisonDigest(current) !== planned) {
        const assertOwned = (rows) => {
          if (
            !matchesAssignments(
              rows,
              previous.inheritedAssignmentDigest,
              undefined,
              previous.inheritedAssignmentComparisonDigest,
            )
          )
            fail(
              'The companion assignments were edited in Intune. Review them before changing the targets.',
              'COMPANION_ASSIGNMENTS_CHANGED',
            );
        };
        assertOwned(current);
        await this.graph.validateGroups(
          tenant,
          desired.map((row) => row.target.groupId).filter(Boolean),
        );
        await this.worker.assignmentControls?.validate(
          tenant,
          desired.map((row) => ({
            filter: { id: row.target.deviceAndAppManagementAssignmentFilterId || undefined },
          })),
        );
        await this.graph.request(
          tenant,
          `${path}/assign`,
          'POST',
          { mobileAppAssignments: desired },
          {
            beforeWrite: async () => {
              await assertRelationshipApps(this.store, this.graph, tenant, source.appId, [
                previous.appId,
              ]);
              if (
                (await this.companionSnapshot(tenant, recipeId, source.id)).revision !==
                snapshot.revision
              )
                fail('Available targets changed again.', 'WRITE_POLICY_CANCELLED');
              assertOwned(await read());
              assertCurrent();
              const saved = this.store.get('job', job.id, tenant.id);
              this.store.put('job', {
                ...saved,
                payload: {
                  ...saved.payload,
                  companionRefresh: {
                    ...saved.payload.companionRefresh,
                    beforeTargets: priorTargets,
                  },
                },
              });
            },
          },
        );
        current = await verifyWithBackoff(read, (rows) => comparisonDigest(rows) === planned, {
          sleep: this.sleep,
          random: this.worker.random,
        });
        if (comparisonDigest(current) !== planned)
          throw Object.assign(Error('Intune has not confirmed the companion targets.'), {
            retryDelivery: true,
          });
      }
      assertCurrent();
      const nextTargets = targets(desired);
      const broad = (rows) =>
        rows
          .map((row) => row.target['@odata.type'])
          .filter((type) =>
            [
              '#microsoft.graph.allDevicesAssignmentTarget',
              '#microsoft.graph.allLicensedUsersAssignmentTarget',
            ].includes(type),
          );
      const priorBroad = new Set(broad(priorTargets)),
        nextBroad = new Set(broad(nextTargets));
      const newlyBroad = [...nextBroad].filter((type) => !priorBroad.has(type));
      const broadChanges = [
        ...new Set([...(previous.companionBroadTargets || []), ...newlyBroad]),
      ].filter((type) => nextBroad.has(type));
      this.store.transaction(() => {
        this.store.put('publication', {
          ...this.store.get('publication', previous.id, tenant.id),
          companionSourcePublicationId: source.id,
          companionTargetRevision: snapshot.revision,
          inheritedAssignmentCount: desired.length,
          inheritedAssignmentDigest: digest(desired),
          inheritedAssignmentComparisonDigest: planned,
          companionBroadTargets: broadChanges,
          companionBroadTargetNoticeId: newlyBroad.length
            ? randomUUID()
            : previous.companionBroadTargetNoticeId,
        });
        if (revisionHash(priorTargets) !== revisionHash(nextTargets))
          this.store.audit('worker', tenant.id, 'updateCompanion.targetsFollowed', {
            recipeId,
            publicationId,
            before: priorTargets,
            after: nextTargets,
          });
      });
      return { appId: previous.appId, assignmentCount: desired.length };
    } finally {
      keys.forEach((key) => locks.delete(key));
    }
  }
  recordVerification(job, rows, state = 'checking') {
    const plan = job.payload.inheritancePlan;
    let observedDigest,
      expectedDigest = plan.digest,
      matches = false,
      differences;
    try {
      const fixed = !!job.payload.inheritance.companionTargets;
      const live = fixedCompanionRows(rows, fixed);
      const expected = fixedCompanionRows(plan.assignments, fixed);
      observedDigest = digest(live);
      if (fixed) expectedDigest = digest(expected);
      matches = matchesAssignments(live, plan.digest, expected);
      differences = assignmentDifferencePaths(
        comparisonAssignments(expected),
        comparisonAssignments(live),
      );
    } catch {
      observedDigest = revisionHash(clean(rows));
      // Unsupported rows still get field names, never the untrusted row values.
      const project = (assignments) =>
        comparableAssignments(
          assignments.map((a) =>
            clean({
              '@odata.type': '#microsoft.graph.mobileAppAssignment',
              intent: a.intent,
              target: a.target,
              settings: a.settings,
              ...(a.source && a.source !== 'direct' ? { source: a.source } : {}),
            }),
          ),
          revisionHash,
        );
      differences = assignmentDifferencePaths(project(plan.assignments), project(rows));
    }
    const knownTypes = new Set([
      'microsoft.graph.groupAssignmentTarget',
      'microsoft.graph.exclusionGroupAssignmentTarget',
      'microsoft.graph.allDevicesAssignmentTarget',
      'microsoft.graph.allLicensedUsersAssignmentTarget',
    ]);
    return this.store.put('job', {
      ...this.store.get('job', job.id, job.tenantId),
      verification: {
        checkedAt: new Date(this.now()).toISOString(),
        attempts: (job.verification?.attempts || 0) + 1,
        deadline: plan.verificationDeadline,
        expectedDigest,
        expectedCount: plan.assignments.length,
        observedDigest,
        observedCount: rows.length,
        settled: job.verification?.settled,
        differences,
        observed: rows.slice(0, 20).map((row) => {
          const target = row.target || {},
            type = String(target['@odata.type'] || '').replace(/^#/, '');
          return {
            intent: ['required', 'available', 'uninstall'].includes(row.intent)
              ? row.intent
              : 'unsupported',
            targetType: knownTypes.has(type) ? type : 'unsupported',
            ...(uuid.safeParse(target.groupId).success ? { groupId: target.groupId } : {}),
            ...(['include', 'exclude', 'none'].includes(
              target.deviceAndAppManagementAssignmentFilterType,
            )
              ? { filterType: target.deviceAndAppManagementAssignmentFilterType }
              : {}),
          };
        }),
        state: matches ? 'confirmed' : state,
      },
    });
  }
  expireConfirmation(job, settled = false) {
    const retry = settled && job.verification.observedCount === 0;
    job = this.store.put('job', {
      ...job,
      verification: { ...job.verification, state: 'expired', settled },
      ...(retry
        ? {
            payload: {
              ...job.payload,
              inheritancePlan: { ...job.payload.inheritancePlan, writeAttempted: false },
            },
          }
        : {}),
    });
    const elapsed = Math.max(
        0,
        Math.floor((this.now() - Date.parse(job.payload.inheritancePlan.writeAttemptedAt)) / 60000),
      ),
      count = job.verification.observedCount,
      observed =
        count === undefined
          ? 'no confirmation read succeeded'
          : count
            ? count + ' assignment(s) found that differ from the plan'
            : 'none found';
    throw Object.assign(
      Error(
        'Intune has not confirmed the inherited assignments after ' +
          elapsed +
          ' minutes: ' +
          observed +
          (retry
            ? '. Intune shows no assignments and the saved plan can be retried.'
            : '. Review the observed assignments in the job.'),
      ),
      { status: 409, code: 'INTUNE_ASSIGNMENT_CONFIRMATION_TIMEOUT', retryDelivery: retry },
    );
  }
  waitForConfirmation(job, delay, advancePass = false) {
    this.store.put('job', {
      ...job,
      status: 'queued',
      lifecycleWaitStartedAt: undefined,
      lifecycleAttentionStartedAt: undefined,
      lifecycleWaitKey: undefined,
      startedAt: undefined,
      finishedAt: undefined,
      error: undefined,
      code: undefined,
      result: undefined,
      notBefore: new Date(
        Math.min(Date.parse(job.verification.deadline), this.now() + delay),
      ).toISOString(),
      verificationPasses: (job.verificationPasses || 0) + (advancePass ? 1 : 0),
      verification: { ...job.verification, state: 'waiting' },
    });
    return null;
  }
  // Only the initial accepted write polls in place. Later runs perform one read and release the apps.
  async verify(tenant, job, { poll = false } = {}) {
    let rows;
    const { payload } = job;
    this.directory(tenant, payload.inheritance.directoryId);
    if (this.store.get('tenant', tenant.id)?.connectionStatus === 'disconnected')
      fail('Customer Intune connection changed. Review assignment inheritance again.');
    const pub = this.source(tenant, payload.recipeId, payload.publicationId, 'destination', true),
      plan = payload.inheritancePlan,
      deadline = Date.parse(plan.verificationDeadline),
      until = Math.min(deadline, this.now() + (poll ? this.pollWindowMs : 0));
    for (;;) {
      rows ??= await this.graph.list(tenant, base + '/' + pub.appId + '/assignments');
      if (job.attemptId) {
        const latest = this.worker.attempts.currentAttempt(job);
        if (!latest) return null;
        job = latest;
      }
      job = this.recordVerification(job, rows);
      if (job.verification.state === 'confirmed') return await this.finalize(tenant, job);
      this.directory(tenant, payload.inheritance.directoryId);
      if (this.now() >= deadline) this.expireConfirmation(job, true);
      this.confirmationContext(tenant, job);
      if (this.now() >= until) {
        const pass = job.verificationPasses || 0,
          delays = [1, 2, 5, 10];
        return this.waitForConfirmation(job, delays[Math.min(pass, 3)] * 60000, true);
      }
      await this.sleep(Math.min(this.pollIntervalMs, until - this.now()));
      rows = undefined;
    }
  }
  healEligible(job, jobs) {
    if (
      !job ||
      job.kind !== 'assign' ||
      !job.payload?.inheritance ||
      !['failed', 'interrupted'].includes(job.status) ||
      !job.payload.publicationId
    )
      return false;
    const plan = job.payload?.inheritancePlan,
      publication = this.store.get('publication', job.payload?.publicationId, job.tenantId);
    return (
      (unresolvedAssignmentWrite(job) ||
        job.verification?.state === 'confirmed' ||
        String(job.error || '').startsWith('Intune has not confirmed the inherited assignments') ||
        job.code === 'INTUNE_ASSIGNMENT_CONFIRMATION_TIMEOUT') &&
      plan?.writeAttempted === true &&
      Array.isArray(plan.assignments) &&
      !!plan.digest &&
      (unresolvedAssignmentWrite(job) ||
        job.verification?.state === 'confirmed' ||
        Date.parse(job.createdAt) >= this.now() - 30 * 86400000) &&
      publication &&
      !publication.assignmentsInheritedAt &&
      !jobs.some(
        (newer) =>
          newer.id !== job.id &&
          newer.tenantId === job.tenantId &&
          newer.kind === 'assign' &&
          newer.payload?.publicationId === job.payload.publicationId &&
          newer.payload.inheritance?.policyId === job.payload.inheritance.policyId &&
          (['queued', 'running', 'succeeded'].includes(newer.status) ||
            unresolvedAssignmentWrite(newer)) &&
          (String(newer.createdAt) > String(job.createdAt) || newer.payload?.retryOf === job.id),
      )
    );
  }
  // Read-only repair: same five-minute cadence and list budget as the assignment sweep.
  async heal() {
    if (
      this.healing ||
      this.now() < this.nextHeal ||
      this.worker.storage?.locked ||
      this.worker.platformUpdates?.locked
    )
      return;
    this.healing = true;
    this.nextHeal = this.now() + 5 * 60000;
    try {
      const jobs = this.store.all('job'),
        candidates = jobs
          .filter((j) => this.healEligible(j, jobs))
          .sort((a, b) => a.id.localeCompare(b.id));
      let start = candidates.findIndex((j) => j.id > this.healCursor);
      if (start < 0) start = 0;
      let calls = 0;
      for (let offset = 0; offset < Math.min(3, candidates.length) && calls < 8; offset++) {
        let job = candidates[(start + offset) % candidates.length];
        this.healCursor = job.id;
        const tenant = this.store.get('tenant', job.tenantId),
          locks = this.worker.deployment.locks;
        let keys = [];
        try {
          const { source, pub } = this.confirmationContext(tenant, job);
          keys = [source.appId, pub.appId].map((id) => tenant.id + ':' + id);
          if (keys.some((key) => locks.has(key))) {
            keys = [];
            continue;
          }
          keys.forEach((key) => locks.add(key, jobLockHolder(job)));
          calls++;
          const rows = await this.graph.list(tenant, base + '/' + pub.appId + '/assignments');
          // Re-read so an unconfirmed observation preserves dismissal; deleted or changed jobs stop.
          job = this.store.get('job', job.id, tenant.id);
          if (!this.healEligible(job, this.store.all('job'))) continue;
          // Legacy plans have no deadline: use their original write checkpoint, never the repair time.
          const plan = job.payload.inheritancePlan,
            writtenAt = plan.writeAttemptedAt || job.startedAt || plan.capturedAt || job.createdAt;
          job = this.store.put('job', {
            ...job,
            payload: {
              ...job.payload,
              inheritancePlan: {
                ...plan,
                writeAttemptedAt: writtenAt,
                verificationDeadline:
                  plan.verificationDeadline ||
                  new Date(Date.parse(writtenAt) + this.confirmationTimeoutMs).toISOString(),
              },
            },
          });
          job = this.recordVerification(job, rows, 'expired');
          this.confirmationContext(tenant, job);
          if (!this.healEligible(this.store.get('job', job.id, tenant.id), this.store.all('job')))
            continue;
          if (job.verification.state === 'confirmed') await this.finalize(tenant, job);
          else if (this.now() >= Date.parse(job.verification.deadline)) {
            try {
              this.expireConfirmation(job, true);
            } catch (error) {
              if (error.retryDelivery && job.payload.automatic)
                this.worker.deferJob(this.store.get('job', job.id, tenant.id), error, true);
            }
          }
        } catch {
          // Keep the original failure and recovery action when guards or Graph prevent confirmation.
        } finally {
          keys.forEach((key) => locks.delete(key));
        }
      }
    } finally {
      this.healing = false;
    }
  }
  // A new version takes over from the one it replaces, beyond its assignments: Enrollment Status Page
  // profiles that wait for the previous version wait for the new one, the new version gets the previous
  // version's scope tags and categories, and when the policy asks for it, the new version supersedes the
  // previous one in Intune. Every part reads its current state first, so a retry repeats only what is
  // not in place. A permission the customer has not granted skips that part and is reported, rather than
  // stopping the deployment.
  /**
   * @param tenant
   * @param previous
   * @param successor
   * @param {{supersede?: boolean, owningJobId?: string, beforeWrite?: (operationId?: string) => void | Promise<void>}} [options]
   */
  async handover(
    tenant,
    previous,
    successor,
    { supersede = false, owningJobId, beforeWrite = () => {} } = {},
  ) {
    const originalGuard = beforeWrite;
    beforeWrite = async (...args) => {
      await originalGuard(...args);
      await assertRelationshipApps(this.store, this.graph, tenant, previous.appId, [
        successor.appId,
      ]);
      await originalGuard(...args);
      assertPublicationInstallerVersion(
        this.store,
        this.store.get('publication', successor.id, tenant.id) || successor,
      );
    };
    await beforeWrite();
    const result = {
        espProfiles: 0,
        scopeTags: false,
        categories: 0,
        supersedes: null,
        warnings: [],
      },
      integration = this.worker.intuneConfiguration;
    if (integration) {
      let snapshot;
      try {
        // Older versions of the same deployment count too, so a profile that skipped a version is repaired.
        const older = this.store
          .all('publication', tenant.id)
          .filter(
            (p) =>
              p.recipeId === successor.recipeId &&
              publicationInDirectory(tenant, p) &&
              bindingContext(p) === bindingContext(successor) &&
              !!p.updatesOnly === !!successor.updatesOnly &&
              p.appId &&
              p.appId !== successor.appId &&
              String(p.createdAt) < String(successor.createdAt),
          )
          .map((p) => p.appId);
        snapshot = await integration.previewTransition(tenant, previous.appId, successor.appId, {
          publication: successor,
          replaceAppIds: older,
        });
        if (snapshot.steps.length) {
          await integration.applyTransition(
            tenant,
            { ...snapshot, origin: 'handover', ...(owningJobId ? { owningJobId } : {}) },
            { beforeWrite: () => beforeWrite(snapshot.id) },
          );
          result.espProfiles = snapshot.steps.filter((s) => s.kind === 'esp').length;
          result.categories = snapshot.steps.filter((s) => s.kind === 'category').length;
          result.scopeTags = snapshot.steps.some((s) => s.kind === 'tags');
        }
      } catch (error) {
        if (error.status !== 403) {
          const operation =
            snapshot && this.store.get('intuneConfigurationOperation', snapshot.id, tenant.id);
          if (operation?.failureClass === 'transient')
            this.handoverRecovery.close(
              tenant,
              operation.id,
              'Closed this transiently failed hand-over attempt; the next attempt previews live Intune state.',
              'transient',
            );
          error.details = boundedErrorDetails({
            ...boundedErrorDetails(error.details),
            phase: error.details?.phase || 'Intune configuration preview',
          });
          throw error;
        }
        // A denied write leaves a partial journal. Close only this attempt when skipping optional
        // configuration, retaining its completed steps; a pause or policy change must keep it open.
        await beforeWrite(snapshot?.id);
        if (
          snapshot &&
          this.store.get('intuneConfigurationOperation', snapshot.id, tenant.id)?.origin ===
            'handover'
        )
          integration.cancel(tenant, snapshot.id, 'worker');
        result.warnings.push(
          'Enrollment Status Page profiles, scope tags and categories were not carried over: grant DeviceManagementServiceConfig.ReadWrite.All and DeviceManagementRBAC.Read.All to the customer connection.',
        );
      }
    }
    // Supersedence only replaces a version of the same kind: an update-only app never supersedes the installation app.
    if (supersede && !!previous.updatesOnly === !!successor.updatesOnly)
      try {
        result.supersedes = await this.supersede(tenant, previous, successor, beforeWrite, {
          onUnattributed: (message) => result.warnings.push(message),
        });
      } catch (error) {
        error.details = boundedErrorDetails({
          ...boundedErrorDetails(error.details),
          phase: 'Supersedence',
        });
        throw error;
      }
    await beforeWrite();
    const latest = this.store.get('publication', successor.id, tenant.id);
    this.store.put('publication', {
      ...latest,
      handedOverAt: new Date(this.now()).toISOString(),
      handedOverFromAppId: previous.appId,
      handover: {
        espProfiles: result.espProfiles,
        scopeTags: result.scopeTags,
        categories: result.categories,
        supersedes: result.supersedes,
        warnings: result.warnings,
      },
    });
    this.store.audit('worker', tenant.id, 'version.handedOver', {
      appId: successor.appId,
      previousAppId: previous.appId,
      espProfiles: result.espProfiles,
      supersedes: result.supersedes,
      warnings: result.warnings.length,
    });
    return result;
  }
  // An earlier attempt that stopped part-way is closed rather than resumed: the next preview reads the
  // current state, every step is idempotent, and an open operation would keep retention away from both
  // apps. Operations a version transition or a publication owns are never touched.
  healHandoverOperations() {
    this.handoverRecovery.heal();
  }
  backfillManagedSupersedence() {
    const migrationId = 'managed-supersedence-v1';
    if (this.store.get('migration', migrationId)) return;
    this.store.transaction(() => {
      for (const tenant of this.store.all('tenant')) {
        if (!tenant.directoryId) continue;
        const publications = this.store.all('publication', tenant.id);
        const byApp = new Map(publications.map((publication) => [publication.appId, publication]));
        for (const successor of publications) {
          const targetId = successor.handover?.supersedes;
          const previous = byApp.get(targetId);
          if (
            !targetId ||
            targetId !== successor.handedOverFromAppId ||
            !successor.handedOverAt ||
            !successor.appId ||
            !previous ||
            successor.recipeId !== previous.recipeId ||
            !!successor.updatesOnly !== !!previous.updatesOnly ||
            successor.deletedAt ||
            previous.deletedAt ||
            successor.handover.warnings?.some((warning) => /attribut/i.test(warning)) ||
            [successor, previous].some(
              (publication) => reviewedDirectory(tenant, publication) !== tenant.directoryId,
            )
          )
            continue;
          const id = `${tenant.id}:${tenant.directoryId}:${successor.appId}:${targetId}`;
          if (this.store.get('managedSupersedence', id, tenant.id)) continue;
          // A 0.52.3 receipt proves the hand-over ensured the link existed. An identical
          // administrator link for the same app pair and type is indistinguishable and attributed here.
          this.store.put('managedSupersedence', {
            id,
            tenantId: tenant.id,
            directoryId: tenant.directoryId,
            appId: successor.appId,
            targetId,
            supersedenceType: successor.installerFamilySupersedes?.includes(previous.id)
              ? 'replace'
              : 'update',
            legacyHandover: true,
          });
        }
      }
      this.store.put('migration', { id: migrationId });
    });
  }
  closeHandoverOperations(tenant, previous, successor) {
    const planned = new Set(
      this.store
        .all('versionTransition', tenant.id)
        .flatMap((t) => (t.steps || []).map((s) => s.snapshot?.id))
        .filter(Boolean),
    );
    for (const o of this.store.all('intuneConfigurationOperation', tenant.id))
      if (
        o.directoryId === tenant.directoryId &&
        o.recipeId === successor.recipeId &&
        o.sourceAppId === previous.appId &&
        o.targetAppId === successor.appId &&
        (!o.origin || o.origin === 'handover') &&
        !o.publicationId &&
        !planned.has(o.id) &&
        !['completed', 'cancelled'].includes(o.status)
      )
        this.handoverRecovery.close(
          tenant,
          o.id,
          'Replaced by a new hand-over attempt.',
          'newAttempt',
        );
  }
  // The new version supersedes the previous one as an update in place: replacing would uninstall the
  // application first, and an update-only version must never remove what it is meant to update. The
  // previous version stops superseding the one before it, so a chain never outgrows Intune's limit and
  // older versions stay free for retention to remove.
  async supersede(
    tenant,
    previous,
    successor,
    beforeWrite = () => {},
    { uninstallPrevious = false, preserveOlder = false, onUnattributed = (_message) => {} } = {},
  ) {
    const originalGuard = beforeWrite;
    beforeWrite = async () => {
      await originalGuard();
      await assertRelationshipApps(this.store, this.graph, tenant, previous.appId, [
        successor.appId,
      ]);
      await originalGuard();
      assertPublicationInstallerVersion(
        this.store,
        this.store.get('publication', successor.id, tenant.id) || successor,
      );
    };
    await beforeWrite();
    const read = async (id) => {
      const rows = await this.graph.list(tenant, `${base}/${id}/relationships`);
      return rows.filter((r) => r.targetType !== 'parent' && (!r.sourceId || r.sourceId === id));
    };
    const collection = (rows, appId) => ownRelationships(rows, appId);
    const key = (appId, targetId) => `${tenant.id}:${tenant.directoryId}:${appId}:${targetId}`;
    const managed = (appId, row) => {
      if (row['@odata.type'] !== supersedenceType) return false;
      const link = this.store.get('managedSupersedence', key(appId, row.targetId), tenant.id);
      if (!link || !row.id || link.supersedenceType !== row.supersedenceType) return false;
      if (link.legacyHandover) {
        this.store.put('managedSupersedence', {
          ...link,
          legacyHandover: undefined,
          relationshipId: row.id,
        });
        return true;
      }
      return link.relationshipId === row.id;
    };
    const write = (appId, baseline, relationships) =>
      this.graph.request(
        tenant,
        `${base}/${appId}/updateRelationships`,
        'POST',
        { relationships },
        {
          beforeWrite: async () => {
            await beforeWrite();
            const live = await read(appId);
            if (
              revisionHash(live.map(revisionHash).sort()) !==
              revisionHash(baseline.map(revisionHash).sort())
            )
              throw deferredDelivery('Intune relationships changed while preparing hand-over.');
            await beforeWrite();
          },
        },
      );
    const mine = await read(successor.appId);
    if (mine.some((r) => r['@odata.type'] === dependencyType && r.targetId === previous.appId))
      fail(
        'The new version depends on the previous version, so it cannot supersede it. Review its relationships in Intune.',
      );
    const familyReplacement = this.store
      .get('publication', successor.id, tenant.id)
      ?.installerFamilySupersedes?.includes(previous.id);
    const wanted = uninstallPrevious || familyReplacement ? 'replace' : 'update';
    const matches = (r) =>
      r['@odata.type'] === supersedenceType &&
      r.targetId === previous.appId &&
      r.supersedenceType === wanted;
    const existing = mine.find(
      (r) => r['@odata.type'] === supersedenceType && r.targetId === previous.appId,
    );
    if (existing && !managed(successor.appId, existing)) {
      onUnattributed(
        'A supersedence on the new version could not be attributed to FLYTIMP. Review it in Intune.',
      );
      if (!matches(existing)) return null;
    }
    if (!existing || !matches(existing)) {
      await write(successor.appId, mine, [
        ...collection(
          mine.filter((row) => row !== existing),
          successor.appId,
        ),
        { '@odata.type': supersedenceType, targetId: previous.appId, supersedenceType: wanted },
      ]);
      const confirmed = await verifyWithBackoff(
        () => read(successor.appId),
        (rows) => rows.some(matches),
        {
          sleep: this.sleep,
          random: this.worker.random,
        },
      );
      const relationship = confirmed.find(matches);
      if (!relationship)
        throw Object.assign(Error('Intune has not confirmed the supersedence.'), {
          retryDelivery: true,
        });
      this.store.put('managedSupersedence', {
        id: key(successor.appId, previous.appId),
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        appId: successor.appId,
        targetId: previous.appId,
        supersedenceType: wanted,
        relationshipId: relationship.id || null,
      });
    }
    const older = await read(previous.appId);
    const remove = older.filter((row) => managed(previous.appId, row));
    if (older.some((row) => row['@odata.type'] === supersedenceType && !remove.includes(row)))
      onUnattributed(
        'Supersedence on the previous version could not be attributed to FLYTIMP. Review it in Intune.',
      );
    if (!preserveOlder && !familyReplacement && remove.length) {
      const retained = older.filter((row) => !remove.includes(row));
      await write(previous.appId, older, collection(retained, previous.appId));
      const supersedes = (r) =>
        remove.some((row) => r.targetId === row.targetId && managed(previous.appId, r));
      const remaining = await verifyWithBackoff(
        () => read(previous.appId),
        (rows) => !rows.some(supersedes),
        {
          sleep: this.sleep,
          random: this.worker.random,
        },
      );
      if (remaining.some(supersedes))
        throw Object.assign(
          Error('Intune has not confirmed removal of supersedence from the previous version.'),
          { retryDelivery: true },
        );
      for (const row of remove)
        this.store.remove('managedSupersedence', key(previous.appId, row.targetId));
    }
    await beforeWrite();
    return previous.appId;
  }
  proofPlan(tenant, previous, successor, legacyDigest, allowUnsuccessful = false) {
    return this.store
      .all('job', tenant.id)
      .filter(
        (j) =>
          j.kind === 'assign' &&
          j.payload.publicationId === successor.id &&
          j.payload.inheritance?.sourcePublicationId === previous.id &&
          j.payload.inheritancePlan?.digest &&
          (!legacyDigest || j.payload.inheritancePlan.digest === legacyDigest) &&
          (legacyDigest || allowUnsuccessful || j.status === 'succeeded'),
      )
      .sort(
        (a, b) =>
          Number(a.status === 'succeeded') - Number(b.status === 'succeeded') ||
          (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0) ||
          a.id.localeCompare(b.id),
      )
      .at(-1)?.payload.inheritancePlan;
  }
  // A version that received its deployment's assignments but was never handed over, because it was
  // published before hand-over existed or with moving turned off, is handed over on its own.
  async runHandover(tenant, job) {
    const { payload } = job,
      sub = this.subscription(tenant, payload.recipeId);
    this.directory(tenant, payload.directoryId || sub?.inheritanceDirectoryId);
    if (sub?.inheritancePolicyId === payload.policyId && sub.paused)
      throw deferredDelivery(
        'Automatic updates are paused. Hand-over will continue after they resume.',
      );
    if (
      !sub?.enabled ||
      sub.paused ||
      !sub.autoPublish ||
      sub.assignmentMode !== 'inherit' ||
      sub.inheritancePolicyId !== payload.policyId
    )
      fail('The update policy changed. Review it before handing over the new version.');
    const successor = this.source(tenant, payload.recipeId, payload.publicationId, 'destination'),
      previous = this.store.get('publication', payload.previousPublicationId, tenant.id);
    if (!successor.assignmentsInheritedAt)
      throw deferredDelivery('Waiting for the new version to confirm its inherited assignments.');
    if (!previous || previous.recipeId !== payload.recipeId)
      fail('The previous version’s publication is unavailable.');
    if (companionProtectsAvailable(sub, previous.id))
      return { appId: previous.appId, removed: 0, companyPortalSource: true };
    if (previous.deletedAt || this.store.get('appRemoval', tenant.id + ':' + previous.appId))
      return { appId: successor.appId, previousRemoved: true };
    const keys = [previous.appId, successor.appId].map((id) => tenant.id + ':' + id),
      locks = this.worker.deployment.locks;
    if (keys.some((key) => locks.has(key)))
      throw applicationLockConflict(locks, keys, 'The previous or new version is being edited.');
    keys.forEach((key) => locks.add(key, jobLockHolder(job)));
    try {
      this.closeHandoverOperations(tenant, previous, successor);
      const guard = (configurationOperationId) => {
        this.worker.checkJobWrite(tenant, job, { publication: successor });
        const current = this.subscription(tenant, payload.recipeId);
        if (companionProtectsAvailable(current, previous.id))
          fail(
            'The previous app now supplies the Company Portal targets. Its assignments were kept.',
            'WRITE_POLICY_CANCELLED',
          );
        this.directory(tenant, payload.directoryId || current?.inheritanceDirectoryId);
        if (current?.inheritancePolicyId === payload.policyId && current.paused)
          throw deferredDelivery(
            'Automatic updates are paused. Hand-over will continue after they resume.',
          );
        if (
          !current?.enabled ||
          current.paused ||
          !current.autoPublish ||
          current.assignmentMode !== 'inherit' ||
          current.inheritancePolicyId !== payload.policyId
        )
          fail('The update policy changed. Review it before handing over the new version.');
        if (!!current.supersedePrevious !== !!sub.supersedePrevious)
          throw deferredDelivery(
            'The supersedence setting changed. Hand-over will continue with the current setting.',
          );
        for (const pub of [previous, successor]) {
          const live = this.source(tenant, payload.recipeId, pub.id, 'destination');
          if (live.appId !== pub.appId || !!live.updatesOnly !== !!pub.updatesOnly)
            fail('Publication identity changed. Review the hand-over again.');
        }
        this.available(
          tenant,
          payload.recipeId,
          [previous.appId, successor.appId],
          configurationOperationId,
        );
      };
      const plan = this.proofPlan(tenant, previous, successor, successor.inheritedAssignmentDigest);
      let proof = successor.inheritedAssignmentDigest || plan?.digest,
        proofAssignments = plan?.assignments;
      const beforeWrite = async (configurationOperationId) => {
        guard(configurationOperationId);
        const app = await this.worker.deployment.app(tenant, successor.appId);
        if (!app.committedContentVersion) fail('Replacement Intune content is not confirmed.');
        const rows = await this.graph.list(tenant, `${base}/${successor.appId}/assignments`);
        if (
          proof
            ? !matchesAssignments(
                rows,
                proof,
                proofAssignments,
                successor.inheritedAssignmentComparisonDigest,
                !!successor.companionFixedTargets,
              )
            : !rows.length
        )
          fail('Replacement assignments changed. Review them before handing over the new version.');
        // Historical publications may predate the saved digest; keep their initial live set stable throughout this attempt.
        if (!proof) {
          proof = digest(rows);
          proofAssignments = rows;
        }
        guard(configurationOperationId);
      };
      return {
        appId: successor.appId,
        previousAppId: previous.appId,
        ...(await this.handover(tenant, previous, successor, {
          supersede: !!sub.supersedePrevious,
          owningJobId: job.id,
          beforeWrite,
        })),
      };
    } finally {
      keys.forEach((key) => locks.delete(key));
    }
  }
  // One hand-over per new version: an open one, or a retirement that will hand over first, is reused.
  /** @param {import('../types/contracts.js').JobOrigin} origin */
  queueHandover(tenant, previous, successor, { policyId, directoryId, line }, origin) {
    const existing = this.store
      .all('job', tenant.id)
      .find(
        (j) =>
          j.payload.policyId === policyId &&
          ((j.kind === 'handover' &&
            j.payload.publicationId === successor.id &&
            !['cancelled', 'failed', 'interrupted'].includes(j.status)) ||
            (j.kind === 'retire' &&
              !isAssignmentSweep(j) &&
              j.payload.successorPublicationId === successor.id &&
              ['queued', 'running'].includes(j.status))),
      );
    return (
      existing ||
      this.worker.enqueue(
        'handover',
        tenant.id,
        {
          recipeId: successor.recipeId,
          publicationId: successor.id,
          previousPublicationId: previous.id,
          policyId,
          directoryId,
          ...(line ? { line } : {}),
          automatic: true,
        },
        origin,
      )
    );
  }
  // Removes assignments from the previous version after the new version holds the copied set.
  // Only rows that were copied are removed; anything added or changed since stops the job without writes.
  async retire(tenant, job) {
    try {
      return await this.retireAssignments(tenant, job);
    } catch (error) {
      if (isAssignmentSweep(job)) {
        if (error.sweepReferenced) return { removed: 0, sweepSkipped: 'referenced' };
        const previous = this.store.get('publication', job.payload.publicationId, tenant.id);
        if (previous)
          recordSweepOutcome(this.store, previous, error.sweepSkipped ? 'busy' : 'error', {
            reason: error.sweepSkipped || String(error.message).slice(0, 300),
          });
        if (error.sweepSkipped) return { removed: 0, sweepSkipped: error.sweepSkipped };
      }
      if (!error.cleanupHistoryRecorded && !isDeliveryDeferred(error)) {
        const previous = this.store.get('publication', job.payload.publicationId, tenant.id);
        this.store.cleanupHistory?.record({
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          recipeId: job.payload.recipeId,
          buildId: previous?.buildId,
          version: previous?.version,
          appId: previous?.appId,
          kind: 'intune-assignment',
          outcome: error.status === 409 ? 'skipped' : 'failed',
          actor: 'worker',
          automatic: true,
          sourceId: job.id,
          rule: this.retirementRule(job.payload),
          reason: 'Remaining assignments retained: ' + error.message,
        });
      }
      throw error;
    }
  }
  retirementRule(payload) {
    return (
      'Previous-version assignment retirement' +
      (payload.sweep ? ' (catch-up)' : '') +
      '; inheritance policy ' +
      payload.policyId
    );
  }
  // Optional cleanup yields to policy work and edits. Rebuild local references before every write.
  sweepGuard(tenant, job) {
    const skip = (reason) => {
      throw Object.assign(Error(reason), { sweepSkipped: reason });
    };
    const sub = this.subscription(tenant, job.payload.recipeId),
      currentTenant = this.store.get('tenant', tenant.id);
    if (
      !sweepPolicyReady(sub, currentTenant) ||
      tenant.directoryId !== currentTenant?.directoryId ||
      job.payload.directoryId !== currentTenant?.directoryId ||
      job.payload.policyId !== sub.inheritancePolicyId
    )
      skip('policy or directory changed');
    const holderId = sub.inheritanceSources
      ? sub.inheritanceSources[job.payload.line]
      : sub.inheritFromPublicationId;
    if (holderId !== job.payload.successorPublicationId) skip('source changed');
    if (
      this.unresolved(
        tenant.id,
        job.payload.recipeId,
        job.payload.policyId,
        job.id,
        sub.inheritanceSources ? job.payload.line : undefined,
        { includeQueued: true },
      )
    )
      skip('policy line has unfinished work');
    if (this.worker.storage?.locked || this.worker.platformUpdates?.locked)
      skip('maintenance is running');
    const publications = this.store.all('publication', tenant.id),
      context = sweepSelectionContext(
        publications,
        this.store.all('subscription', tenant.id),
        this.store.all('appRemoval', tenant.id),
        this.store.all('deploymentLink', tenant.id),
      ),
      selected = assignmentSweepCandidates(
        sub,
        publications.filter((p) => p.recipeId === job.payload.recipeId),
        context,
      ).find((entry) => entry.line === job.payload.line);
    if (!selected?.candidates.some((p) => p.id === job.payload.publicationId))
      skip('publication is no longer eligible');
    try {
      this.available(tenant, job.payload.recipeId, [
        selected.holder.appId,
        this.store.get('publication', job.payload.publicationId, tenant.id).appId,
      ]);
    } catch {
      skip('application has unfinished work');
    }
  }
  // Read-only detection of configuration that a normal hand-over would change. A sweep never
  // transfers tags/categories/ESP membership or overwrites the holder's hand-over journal.
  /** @param {{list: Function, request: Function, publications?: any[]}} [reads] */
  async sweepReferenceReason(tenant, previous, holder, reads = this.graph) {
    const integration = this.worker.intuneConfiguration;
    if (!integration) return null;
    const binding = integration.binding(
        tenant,
        holder.recipeId,
        holder.updatesOnly ? 'update' : 'install',
      ),
      source = await reads.request(tenant, `${base}/${previous.appId}`),
      target = await reads.request(tenant, `${base}/${holder.appId}`),
      desiredTags = [
        ...new Set([...(source.roleScopeTagIds || []), ...binding.scopeTagIds]),
      ].sort();
    if (
      desiredTags.length &&
      revisionHash(desiredTags) !== revisionHash([...(target.roleScopeTagIds || [])].sort())
    )
      return 'Scope tags still need to be carried over to the current version.';
    const sourceCategories = await reads.list(tenant, `${base}/${previous.appId}/categories`),
      targetCategories = await reads.list(tenant, `${base}/${holder.appId}/categories`),
      desiredCategories = [...sourceCategories.map((r) => r.id), ...binding.categoryIds];
    if (desiredCategories.some((id) => !targetCategories.some((r) => r.id === id)))
      return 'Categories still need to be carried over to the current version.';
    if (!holder.updatesOnly) {
      const older = (reads.publications || this.store.all('publication', tenant.id))
          .filter(
            (p) =>
              p.recipeId === holder.recipeId &&
              bindingContext(p) === bindingContext(holder) &&
              !!p.updatesOnly === !!holder.updatesOnly &&
              p.appId !== holder.appId &&
              String(p.createdAt) < String(holder.createdAt),
          )
          .map((p) => p.appId),
        profiles = await reads.list(
          tenant,
          'https://graph.microsoft.com/beta/deviceManagement/deviceEnrollmentConfigurations',
        );
      if (
        profiles.some(
          (p) =>
            p['@odata.type'] ===
              '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration' &&
            p.showInstallationProgress !== false &&
            older.some((id) => p.selectedMobileAppIds?.includes(id)),
        )
      )
        return 'An Enrollment Status Page still waits for an older version.';
      if (
        binding.espProfileIds.some(
          (id) =>
            !profiles.some((p) => p.id === id && p.selectedMobileAppIds?.includes(holder.appId)),
        )
      )
        return 'Enrollment Status Page configuration for the current version is unfinished.';
    }
    return null;
  }
  async retireAssignments(tenant, job) {
    const { payload } = job,
      expected = new Set(payload.expectedRows || []),
      remainingSweepRows = [...(payload.expectedRows || [])];
    if (payload.sweep) this.sweepGuard(tenant, job);
    this.directory(tenant);
    const sub = this.subscription(tenant, payload.recipeId);
    this.directory(tenant, payload.directoryId || sub?.inheritanceDirectoryId);
    if (!payload.sweep && sub?.inheritancePolicyId === payload.policyId && sub.paused)
      throw deferredDelivery(
        'Automatic updates are paused. Retirement will continue after they resume.',
      );
    if (
      !sub?.enabled ||
      sub.paused ||
      !sub.autoPublish ||
      sub.assignmentMode !== 'inherit' ||
      sub.inheritancePolicyId !== payload.policyId
    )
      fail('The update policy changed. The previous version keeps its assignments.');
    const previous = this.store.get('publication', payload.publicationId, tenant.id);
    if (!previous || previous.recipeId !== payload.recipeId)
      fail('The previous version’s publication is unavailable.');
    if (companionProtectsAvailable(sub, previous.id))
      return { appId: previous.appId, removed: 0, companyPortalSource: true };
    if (previous.deletedAt || this.store.get('appRemoval', tenant.id + ':' + previous.appId))
      return { appId: previous.appId, removed: 0, previousRemoved: true };
    const successor = this.source(
      tenant,
      payload.recipeId,
      payload.successorPublicationId,
      'destination',
    );
    if (!successor.assignmentsInheritedAt)
      throw deferredDelivery(
        'The new version has not confirmed its inherited assignments. The previous version keeps its assignments.',
      );
    if (previous.appId === successor.appId || !!previous.updatesOnly !== !!successor.updatesOnly)
      fail('Assignment retirement requires different apps of the same deployment purpose.');
    const fixed = !payload.sweep && !!successor.companionFixedTargets;
    if (!sub.retirePreviousAssignments) {
      if (!successor.handedOverAt)
        await this.runHandover(tenant, {
          ...job,
          payload: { ...payload, publicationId: successor.id, previousPublicationId: previous.id },
        });
      return { appId: previous.appId, removed: 0, retirementDisabled: true };
    }
    const keys = [previous.appId, successor.appId].map((id) => tenant.id + ':' + id),
      locks = this.worker.deployment.locks;
    if (keys.some((key) => locks.has(key))) {
      if (payload.sweep)
        throw Object.assign(Error('application is being edited'), {
          sweepSkipped: 'application is being edited',
        });
      throw applicationLockConflict(
        locks,
        keys,
        'The previous or replacement version is being edited.',
      );
    }
    keys.forEach((key) => locks.add(key, jobLockHolder(job)));
    try {
      this.closeHandoverOperations(tenant, previous, successor);
      const guard = (configurationOperationId) => {
        if (payload.sweep) this.sweepGuard(tenant, job);
        this.worker.checkJobWrite(tenant, job, { publication: successor });
        const current = this.subscription(tenant, payload.recipeId);
        if (companionProtectsAvailable(current, previous.id))
          fail(
            'The previous app now supplies the Company Portal targets. Its assignments were kept.',
            'WRITE_POLICY_CANCELLED',
          );
        this.directory(tenant, payload.directoryId || current?.inheritanceDirectoryId);
        if (!payload.sweep && current?.inheritancePolicyId === payload.policyId && current.paused)
          throw deferredDelivery(
            'Automatic updates are paused. Retirement will continue after they resume.',
          );
        if (
          !current?.enabled ||
          current.paused ||
          !current.autoPublish ||
          current.assignmentMode !== 'inherit' ||
          current.inheritancePolicyId !== payload.policyId
        ) {
          if (payload.sweep)
            throw Object.assign(Error('policy changed'), { sweepSkipped: 'policy changed' });
          fail('The update policy changed. Remaining previous-version assignments were kept.');
        }
        if (
          !current.retirePreviousAssignments ||
          !!current.supersedePrevious !== !!sub.supersedePrevious
        )
          throw deferredDelivery(
            'The hand-over or retirement setting changed. Delivery will continue with the current setting.',
          );
        for (const pub of [previous, successor]) {
          const live = this.source(tenant, payload.recipeId, pub.id, 'destination');
          if (live.appId !== pub.appId || !!live.updatesOnly !== !!pub.updatesOnly)
            fail('Publication identity changed. Remaining assignments were kept.');
        }
        this.available(
          tenant,
          payload.recipeId,
          [previous.appId, successor.appId],
          configurationOperationId,
        );
        if (
          ['publication', 'deploymentLink'].some((kind) =>
            this.store
              .all(kind, tenant.id)
              .some(
                (p) =>
                  p.appId === previous.appId && !p.deletedAt && p.recipeId !== payload.recipeId,
              ),
          )
        )
          fail(
            'The previous app is shared by another deployment profile. Its assignments were kept.',
          );
      };
      const path = `${base}/${previous.appId}/assignments`,
        fingerprint = (row) =>
          revisionHash(inheritedAssignments(fixedCompanionRows([row], fixed))[0]),
        comparisonFingerprint = (row) =>
          revisionHash(comparisonAssignments(fixedCompanionRows([row], fixed))[0]),
        proofPlan = this.proofPlan(
          tenant,
          previous,
          successor,
          payload.expectedSuccessorDigest,
          true,
        ),
        savedSource =
          payload.expectedAssignments ||
          proofPlan?.sourceAssignments ||
          proofPlan?.assignments ||
          [],
        // The saved proof hashes the write rows, including the original exclusion settings.
        expectedAssignments = savedSource.filter(
          (row) => expected.has(fingerprint(row)) || (fixed && expected.has(revisionHash(row))),
        ),
        expectedComparisons = new Set(expectedAssignments.map(comparisonFingerprint)),
        remainingComparisons = expectedAssignments.map(comparisonFingerprint);
      const exclusion = (row) =>
        String(row.target?.['@odata.type']).replace(/^#/, '') ===
        'microsoft.graph.exclusionGroupAssignmentTarget';
      const sourceRows = async () => {
        const rows = await this.graph.list(tenant, path);
        if (
          payload.sweep &&
          revisionHash(rows.map(fingerprint).sort()) !==
            revisionHash([...remainingSweepRows].sort()) &&
          !(
            expectedAssignments.length === (payload.expectedRows || []).length &&
            revisionHash(rows.map(comparisonFingerprint).sort()) ===
              revisionHash([...remainingComparisons].sort())
          )
        )
          fail(
            'The older assignments changed since the sweep check. Remaining assignments were kept.',
          );
        if (
          rows.some(
            (row) =>
              !expected.has(fingerprint(row)) &&
              !expectedComparisons.has(comparisonFingerprint(row)),
          )
        )
          fail(
            'The previous version has assignments that were not copied to the new version. Remaining assignments were kept.',
          );
        return rows;
      };
      const proof = payload.expectedSuccessorDigest || proofPlan?.digest;
      const verifyReplacement = async (configurationOperationId) => {
        guard(configurationOperationId);
        const currentRequirements = await this.inheritedRequirements(tenant, previous, successor);
        if (currentRequirements)
          checkInstallRequirements(proofPlan?.installRequirements, currentRequirements.snapshot);
        const app = await this.worker.deployment.app(tenant, successor.appId);
        if (!app.committedContentVersion)
          fail('Replacement Intune content is not confirmed. Remaining assignments were kept.');
        const holderRows = await this.graph.list(tenant, `${base}/${successor.appId}/assignments`);
        if (
          !proof ||
          !matchesAssignments(
            holderRows,
            proof,
            proofPlan?.assignments,
            payload.expectedSuccessorComparisonDigest,
            fixed,
          )
        )
          fail('Replacement assignments changed. The previous version keeps its assignments.');
        const candidateRows = await sourceRows();
        if (payload.sweep && uncoveredAssignments(candidateRows, holderRows).length)
          fail(
            'The current version no longer covers the older assignments. Remaining assignments were kept.',
          );
        if (payload.sweep) {
          const reason = await this.sweepReferenceReason(tenant, previous, successor);
          if (reason) {
            recordSweepOutcome(this.store, previous, 'referenced', { reason });
            throw Object.assign(Error(reason), { sweepReferenced: true });
          }
        }
        guard(configurationOperationId);
      };
      // Verify live assignments before moving ESP, and again at every remote write after token waits.
      await verifyReplacement();
      const handover =
        payload.sweep ||
        (successor.handedOverAt && successor.handedOverFromAppId === previous.appId)
          ? null
          : await this.handover(tenant, previous, successor, {
              supersede: payload.sweep ? false : !!sub.supersedePrevious,
              owningJobId: job.id,
              beforeWrite: verifyReplacement,
            });
      guard();
      const rows = (await sourceRows()).sort((a, b) => Number(exclusion(a)) - Number(exclusion(b)));
      // Remove inclusions first. Partial failure must never widen targeting by dropping
      // an exclusion while an inclusion still exists. Recheck after token waits/retries.
      for (const row of rows) {
        if (typeof row.id !== 'string' || !row.id)
          fail('An assignment has no deletion identity. Remaining assignments were kept.');
        const beforeWrite = async () => {
          await verifyReplacement();
          const current = await sourceRows(),
            same = current.find((r) => r.id === row.id);
          if (
            same &&
            fingerprint(same) !== fingerprint(row) &&
            comparisonFingerprint(same) !== comparisonFingerprint(row)
          )
            fail('The previous assignment changed. Remaining assignments were kept.');
          if (exclusion(row) && current.some((r) => !exclusion(r)))
            throw Object.assign(
              Error('Intune still lists the previous inclusions. Their exclusions were kept.'),
              { retryDelivery: true },
            );
          guard();
        };
        try {
          await this.graph.request(
            tenant,
            `${path}/${encodeURIComponent(row.id)}`,
            'DELETE',
            undefined,
            { beforeWrite },
          );
        } catch (error) {
          if (error.status !== 404) {
            this.store.cleanupHistory?.record({
              tenantId: tenant.id,
              directoryId: tenant.directoryId,
              recipeId: payload.recipeId,
              buildId: previous.buildId,
              version: previous.version,
              appId: previous.appId,
              assignmentId: row.id,
              kind: 'intune-assignment',
              outcome: error.status === 409 ? 'skipped' : 'failed',
              actor: 'worker',
              automatic: true,
              sourceId: job.id,
              rule: this.retirementRule(payload),
              reason: 'Assignment deletion was not confirmed: ' + error.message,
            });
            error.cleanupHistoryRecorded = true;
            throw error;
          }
        }
        this.store.cleanupHistory?.record({
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          recipeId: payload.recipeId,
          buildId: previous.buildId,
          version: previous.version,
          appId: previous.appId,
          assignmentId: row.id,
          kind: 'intune-assignment',
          outcome: 'deleted',
          actor: 'worker',
          automatic: true,
          sourceId: job.id,
          rule: this.retirementRule(payload),
          reason: 'Assignment removed after successor verification; Intune app retained',
        });
        if (payload.sweep) {
          const legacyIndex = remainingSweepRows.indexOf(fingerprint(row));
          if (legacyIndex >= 0) remainingSweepRows.splice(legacyIndex, 1);
          const comparisonIndex = remainingComparisons.indexOf(comparisonFingerprint(row));
          if (comparisonIndex >= 0) remainingComparisons.splice(comparisonIndex, 1);
        }
      }
      const remaining = await verifyWithBackoff(
        () => this.graph.list(tenant, path),
        (rows) => rows.length === 0,
        { sleep: this.sleep, random: this.worker.random },
      );
      if (remaining.length)
        throw Object.assign(
          Error('Intune has not confirmed removal of the previous assignments.'),
          {
            retryDelivery: true,
          },
        );
      guard();
      const retiredAt = new Date(this.now()).toISOString();
      this.store.transaction(() => {
        this.store.put('publication', {
          ...this.store.get('publication', previous.id, tenant.id),
          assignmentsRetiredAt: retiredAt,
          retiredByPublicationId: successor.id,
        });
        this.store.audit('worker', tenant.id, 'assignments.retired', {
          jobId: job.id,
          appId: previous.appId,
          successorAppId: successor.appId,
          removed: rows.length,
          ...(payload.sweep ? { sweep: true } : {}),
        });
      });
      return {
        appId: previous.appId,
        successorAppId: successor.appId,
        removed: rows.length,
        ...(handover ? { handover } : {}),
      };
    } finally {
      keys.forEach((key) => locks.delete(key));
    }
  }
}
