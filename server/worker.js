import {
  assertDiscoveryReady,
  leaveCheckDue,
  queueFollowupCheck,
  waitingForWinget,
  wingetWait,
} from './winget-check.js';
import { JobAttempts } from './job-attempts.js';
import { runningAppBuildPayload, runningAppBuildPolicySource } from './running-app-settings.js';
import { assertInstallerVersion, inspectInstallerVersion } from './installer-version.js';
import {
  InstallerVersionGate,
  assertPublicationInstallerVersion,
} from './installer-version-gate.js';
import { boundedErrorDetails } from './error-details.js';
import {
  ApplicationLocks,
  applicationLockConflict,
  blocksLifecycle,
  compareLifecycleOrder,
  withLifecycleIdentity,
  withLifecycleRequester,
  withLockHolder,
  jobLockHolder,
  lifecycleJobHasWritten,
  lifecycleRequesterKeys,
  waitNamesRequester,
  campaignOrder,
  campaignTargetRollout,
  isLifecycleConflict,
  lifecycleConflict,
  lifecycleJobWriting,
  lifecycleRetryDelay,
  lifecycleTimeoutCode,
  lifecycleWaitEndedCode,
  lifecycleWaitExpired,
  lifecycleWait,
  lifecycleWaitKey,
  lifecycleAttentionStart,
  wasLifecycleConflict,
  automaticUpdatesPaused,
} from './lifecycle-conflicts.js';
import {
  activationVerificationPending,
  activationVerificationStartedAt,
  replacementWriteStarted,
} from './package-revision-recovery.js';
import { parsePublisherMismatch, publisherMismatchCode } from './signer-trust.js';
import { joinJob } from './job-cancel.js';
import { automaticProfileWork, jobRetryWorkflow } from './job-retry.js';
import {
  assertUserInstallDestinations,
  assertBuildContextUnchanged,
  assertPublishContext,
  assertCreatedContext,
  buildContext,
  installationPlan,
} from './installation-context.js';
import { compareVersions, obsoleteInheritanceCopy } from './attention.js';
import { confirmPublishedScripts } from './publication-scripts.js';
import { effectiveSettings, profileLabel, profileWarnings } from './profiles.js';
import {
  buildKey,
  buildKeyInputs,
  isCurrentBuild,
  installerReplaced,
  isReusableBuild,
  sameInstallerRelease,
  scopedBuildKeyVersion,
  validArtifact,
  fileHash,
  recipeIdentity,
  updateMarkerId,
  packageRequestKey,
  hash,
} from './reuse.js';
import { evidenceArtifact } from './readiness.js';
import { bridge } from './bridge.js';
import { JobProgress } from './job-progress.js';
import { UpstreamClient, parseRetryAfter } from './upstream.js';
import { requestIdentity } from './upstream-request-identity.js';
import {
  defaults,
  nextRing,
  ringSchema,
  ringsSchema,
  discoveryKey,
  directAssignmentSchema,
  isPatchRecipe,
  isPatchBuild,
  patchPurposeError,
} from './domain.js';
import { rebuildAfterCheck } from './stale-rebuilds.js';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertRecipePreflight } from '../public/recipe-validation.js';
import {
  assertRecipeTemplateText,
  assertReleaseTemplateText,
  recipeTemplateTextIssues,
  releaseTemplateTextIssues,
  releaseTemplateTextMessage,
} from './script-template-text.js';
import { approvedReleaseDownload } from './download-source.js';
import { InstallerDownloads } from './installer-download.js';
import { revisionHash } from './package-revisions.js';
import { uploadPurposes } from './update-policy.js';
import {
  recordSourceIssue,
  recordSourceObservation,
  resolveSourceIssue,
  healSourceFailures,
  removeOrphanedSourceIssues,
  sourceJobReference,
  sourceFailureJob,
  discoveryBuildIntent,
  laterReadEligible,
  legacyPlainDiscoveryFailure,
  plainDiscovery,
  completedDecisionRead,
  sourceScheduleEnabled,
} from './source-issues.js';
import { classifySourceFailure, SourceFailureError } from './source-failures.js';
import { cleanupText } from './cleanup-history.js';
import {
  applyInstallerRule,
  assertPackageFormatAvailable,
  assertPublishPackageFormat,
  buildMatchesPackageFormat,
  historicalInstallArgumentsRelease,
  packageFormatChangedCode,
  recordPackageFormatDecision,
  settlePackageFormatDecision,
} from './catalogue.js';
import { recoverRetryChain, healRetryChains } from './retry-chains.js';
import {
  assertRolloutAssignmentTargets,
  rolloutAssignmentBodies,
  rolloutAssignmentStages,
} from './rollout-assignments.js';
import {
  pendingRingAssignmentAt,
  readPendingRingTarget,
  ringAssignmentConfirmationMs,
} from './assignment-evidence.js';
import { ASSIGNMENT_SETTLE_MS } from './inventory-settle.js';
import {
  automaticRolloutBlockers,
  automaticRolloutGuardBlocker,
  automaticRolloutState,
  effectiveAssignmentMode,
  requiredRolloutRings,
  rolloutLine,
  usesAutomaticRings,
} from './automatic-rings.js';
import {
  begun,
  breakerCheck,
  judgeStage,
  latestReport,
  stageMembers,
  stageStop,
  stageToCheck,
  stageWait,
  stopEntry,
  stopped,
} from './stage-check.js';
import { assertJobOrigin, jobOrigin, newQueuedJob } from './job-origin.js';
import { comparableAssignmentTarget, sameAssignmentTarget, verifyWithBackoff } from './graph.js';
import { comparableAssignments } from './assignment-comparison.js';
import {
  deferredDelivery,
  deliveryRetryDelay,
  isDeliveryDeferred,
  legacyDeliveryDeferred,
  maxDeliveryRetries,
  permanentPreWritePublishError,
  transientDeliveryError,
} from './delivery-outcome.js';
import {
  committedUpload,
  findUploadMatches,
  unresolvedUpload,
  uploadAppPath,
  uploadAttemptTime,
  uploadConnectionUnavailable,
  uploadDirectory,
  uploadDirectoryWaitMs,
  uploadInCurrentDirectory,
  uploadVisibilityMs,
  uploadVisibilityDeadline,
  deliveryRecoveryAgeMs,
} from './upload-state.js';
import { matchesPublication } from './brand.js';
import {
  assertIntuneWrite,
  assertNewerRingAssignments,
  captureUpdatePolicy,
  highestPublishedVersion,
  recordVersionSignal,
  publicationInDirectory,
  reviewedDirectory,
  versionSignalId,
} from './write-gate.js';
import { recordLineObservations } from './line-status.js';
import { newReportReading, ringBreakerEvidence, rolloutReport } from './ring-failure-breaker.js';

/** @typedef {import('../types/contracts.js').JobOrigin} JobOrigin */

// Give console work a short head start within the 24-hour discovery cadence.
const maxAutomaticWaitMs = 30 * 60_000;
const repeatedTickFailureAuditMs = 60 * 60_000;
const maxDispatchWindowMs = 5 * 60_000;
const guardRetryMs = 60_000;
// A successful pre-lock group and filter validation is reused for the same targets this long; the
// write itself is still guarded under the lock.
const ringValidationReuseMs = 15 * 60_000;
const ringAssignmentUnconfirmed = () =>
  Object.assign(Error('Intune could not confirm the assignment target within two hours.'), {
    code: 'RING_ASSIGNMENT_UNCONFIRMED',
  });
const uploadThrottleLimitMs = 24 * 60 * 60_000;
const writeJobs = new Set(['publish', 'assign', 'handover', 'retire']);
const supersededUploadCode = 'AUTOMATIC_UPLOAD_SUPERSEDED';
const unstartedLifecycleUpload = (job) =>
  job?.kind === 'publish' &&
  automaticProfileWork(job) &&
  job.status === 'failed' &&
  job.uploadAttempted === false &&
  !job.result?.publicationId &&
  wasLifecycleConflict(job);
const recoveryTime = (job) =>
  Date.parse(job.finishedAt || job.startedAt || job.createdAt || job.updatedAt);
const publicationRecordedAt = (publication, job = undefined) => {
  const recorded = Date.parse(publication?.createdAt);
  if (Number.isFinite(recorded)) return recorded;
  const attempted = Date.parse(job?.uploadAttemptedAt);
  return Number.isFinite(attempted) ? attempted : -Infinity;
};
const staleConfigurationMs = 2 * 60_000;
const finishedFailure = (job) => ['failed', 'interrupted'].includes(job.status);
const inFlight = (job) => ['queued', 'running'].includes(job.status);
function legacyAutomaticRollout(store, rollout) {
  if (rollout.writePolicy !== undefined || rollout.campaignId || rollout.campaignTargetId)
    return false;
  // In 0.52.3 only the automatic scheduler saved the boolean on a rollout.
  if (typeof rollout.updatesOnly === 'boolean') return true;
  return !!store
    .prepare(
      `SELECT 1 FROM audit
     WHERE tenant=? AND action='rollout.started.automatically'
       AND (json_extract(detail,'$.rolloutId')=? OR
         (json_extract(detail,'$.rolloutId') IS NULL AND json_extract(detail,'$.publicationId')=? AND at=?
          AND NOT EXISTS (SELECT 1 FROM audit AS operator
            WHERE operator.tenant=audit.tenant AND operator.action='rollout.started'
              AND json_extract(operator.detail,'$.rolloutId')=?)))
     LIMIT 1`,
    )
    .get(
      rollout.tenantId,
      rollout.id,
      rollout.publicationId ?? null,
      rollout.createdAt ?? null,
      rollout.id,
    );
}

const unresolvedPublishRows = `kind='job' AND json_extract(body,'$.status') IN ('failed','interrupted')
  AND json_extract(body,'$.kind')='publish' AND json_extract(body,'$.uploadAttempted') IS NOT 0
  AND coalesce(json_extract(body,'$.payload.replacement'),0)=0
  AND json_extract(body,'$.result.publicationId') IS NULL`;

const ringIdentity = (ring) =>
  revisionHash([
    ring.name,
    ring.target || 'groups',
    [...(ring.groupIds || [])].sort(),
    [...(ring.excludeGroupIds || [])].sort(),
    ring.filter,
  ]);

function sameRingDefinition(left, right) {
  if (left === right) return true;
  // Strip approval and assignment metadata before comparing policy definitions.
  const a = ringSchema.safeParse(left),
    b = ringSchema.safeParse(right);
  return a.success && b.success && revisionHash(a.data) === revisionHash(b.data);
}

const ringAssignmentScope = (rows) =>
  comparableAssignments(
    rows.map(({ id, intent, target, settings }) => ({
      id,
      intent,
      target: comparableAssignmentTarget(target),
      settings: {
        '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
        notifications: 'showAll',
        deliveryOptimizationPriority: 'notConfigured',
        ...settings,
      },
    })),
    revisionHash,
  );
const sameRingAssignment = (a, b) =>
  revisionHash(ringAssignmentScope([{ ...a, id: null }])) ===
  revisionHash(ringAssignmentScope([{ ...b, id: null }]));
const ringScopeRows = (rollout) =>
  rollout.assignmentScope?.appId === rollout.appId ? rollout.assignmentScope.rows : undefined;
const ringAssignmentFromDispatch = (row, body, pending) =>
  row?.id &&
  sameRingAssignment(row, body) &&
  (pending?.acceptedId === row.id ||
    (pending?.destinationIds && !pending.acceptedId && !pending.destinationIds.includes(row.id)));
const missingRingCoverage = (appId, body) =>
  `Intune app ${appId} is missing the ${body.intent} assignment for target ${body.target.groupId || body.target['@odata.type']} after the write. Review coverage and exclusions in Intune before continuing.`;

function assertRingAssignmentScope(rollout, rows, body, pending) {
  const baseline = ringScopeRows(rollout);
  if (!baseline) {
    // Some historical stages recorded completion without storing the assignment bodies.
    for (const [index, stage] of rollout.rings.entries()) {
      if (stage.status !== 'assigned') continue;
      const anchor = stage.assignmentStartedAt || stage.assignedAt;
      const verifiedTime = Number.isFinite(Date.parse(anchor));
      for (const expected of rolloutAssignmentBodies(rollout, index, verifiedTime ? anchor : 0)) {
        if (expected.target['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget')
          continue;
        const receipt = stage.assignmentSnapshots?.find(
          (row) => row.intent === expected.intent && sameAssignmentTarget(row, expected),
        );
        const required = receipt || expected;
        const matches = rows.filter(
          (row) => row.intent === required.intent && sameAssignmentTarget(row, required),
        );
        if (
          (!receipt && !verifiedTime && (stage.deadlineDays || stage.availabilityDays)) ||
          matches.length !== 1 ||
          !sameRingAssignment(matches[0], required)
        )
          throw Object.assign(Error(missingRingCoverage(rollout.appId, required)), {
            status: 409,
            code: 'RING_ASSIGNMENT_SCOPE_CHANGED',
            reviewSeverity: 'critical',
          });
      }
    }
    // Older releases stored individual receipts before the full assignment snapshot existed.
    for (const stage of rolloutAssignmentStages(rollout)) {
      for (const record of stage.assignmentSnapshots || []) {
        const present = rows.some(
          (row) => (!record.id || row.id === record.id) && sameRingAssignment(row, record),
        );
        if (!present)
          throw Object.assign(Error(missingRingCoverage(rollout.appId, record)), {
            status: 409,
            code: 'RING_ASSIGNMENT_SCOPE_CHANGED',
            reviewSeverity: 'critical',
          });
      }
      for (const id of stage.assignmentIds || [])
        if (!rows.some((row) => row.id === id))
          throw Object.assign(
            Error(
              `Intune app ${rollout.appId} is missing the previously confirmed assignment ${id}. Review coverage before continuing.`,
            ),
            {
              status: 409,
              code: 'RING_ASSIGNMENT_SCOPE_CHANGED',
              reviewSeverity: 'critical',
            },
          );
    }
    return;
  }
  const expected = [...baseline];
  const matches = rows.filter((row) => sameAssignmentTarget(row, body));
  const row = matches.length === 1 ? matches[0] : undefined;
  if (
    ringAssignmentFromDispatch(row, body, pending) &&
    !expected.some((record) => record.id === row.id) &&
    !expected.some((record) => sameAssignmentTarget(record, body))
  )
    expected.push(row);
  if (revisionHash(ringAssignmentScope(expected)) !== revisionHash(ringAssignmentScope(rows))) {
    const lostCoverage = baseline.find(
      (row) => !rows.some((live) => live.id === row.id && sameRingAssignment(live, row)),
    );
    const changed =
      lostCoverage || rows.find((row) => !expected.some((known) => known.id === row.id));
    throw Object.assign(
      Error(
        `Assignments or exclusions are missing or changed on Intune app ${rollout.appId} for ${changed?.intent || 'unknown intent'} target ${changed?.target?.groupId || changed?.target?.['@odata.type'] || 'unknown'}. Review the complete targeting before continuing this rollout.`,
      ),
      {
        status: 409,
        code: 'RING_ASSIGNMENT_SCOPE_CHANGED',
        reviewSeverity: lostCoverage ? 'critical' : undefined,
      },
    );
  }
}

function mergeRolloutRings(configured, previous = undefined) {
  const existing = previous?.rings || [];
  const candidates = new Set(configured.map(ringIdentity));
  // Keep the journal of completed writes, including stages since removed from the policy.
  const started = existing.filter(
    (ring) =>
      ring.status === 'assigned' ||
      (ring.assignmentStartedAt && candidates.has(ringIdentity(ring))),
  );
  const used = new Set(started.map(ringIdentity));
  // Retain writes from replaced partial stages outside the promotion sequence.
  const supersededRings = [
    ...(previous?.supersededRings || []),
    ...existing
      .filter((ring) => ring.assignmentStartedAt && !started.includes(ring))
      .map((ring) => ({ ...ring, status: 'superseded' })),
  ];
  const rings = [...started];
  for (const ring of configured) {
    const identity = ringIdentity(ring);
    if (used.has(identity)) continue;
    const index = rings.length;
    const old = existing.find((row) => ringIdentity(row) === identity);
    if (!old || previous?.status === 'cancelled' || !sameRingDefinition(old, ring)) {
      rings.push({ ...ring, status: 'pending' });
      continue;
    }
    // Approving a stage includes reviewing the preceding stage in this position.
    const samePosition = old === existing[index];
    const samePredecessor = sameRingDefinition(existing[index - 1], rings[index - 1]);
    rings.push(
      samePosition && samePredecessor
        ? old
        : {
            ...old,
            approvedAt: undefined,
            approvedBy: undefined,
            continuedAt: undefined,
            continuedBy: undefined,
          },
    );
  }
  const configuredOrder = configured.map(ringIdentity);
  const exclusions = (rings) =>
    [...new Set(rings.flatMap((ring) => ring.excludeGroupIds || []))].sort();
  const hasStarted = existing.some(
    (ring) => ring.assignmentStartedAt || ring.status === 'assigned' || ring.assignmentPending,
  );
  if (
    (hasStarted && revisionHash(exclusions(existing)) !== revisionHash(exclusions(configured))) ||
    revisionHash(rings.map(ringIdentity).filter((id) => candidates.has(id))) !==
      revisionHash(configuredOrder) ||
    existing
      .filter(
        (ring) => ring.assignmentStartedAt || ring.status === 'assigned' || ring.assignmentPending,
      )
      .some((ring) => {
        const current = configured[configuredOrder.indexOf(ringIdentity(ring))];
        return !current || !sameRingDefinition(ring, current);
      })
  )
    return {
      rings: existing,
      supersededRings: previous?.supersededRings,
      status: 'paused',
      code: 'RING_SEQUENCE_REVIEW',
      pauseReason:
        'The ring order or definition changed after delivery started. Review the rollout before continuing.',
    };
  return {
    rings,
    supersededRings: supersededRings.length ? supersededRings : undefined,
  };
}

// A publication whose package build record is missing cannot have its configuration retried.
export const missingBuildConfigurationMessage =
  'The package build of this version no longer exists, so its configuration cannot be retried. Remove this version, or publish the application again.';
export const workerJobLanes = Object.freeze({
  discover: 'light',
  build: 'heavy',
  publish: 'heavy',
  assign: 'heavy',
  handover: 'heavy',
  retire: 'heavy',
});
const jobLabels = {
  discover: 'Source check',
  build: 'Package build',
  publish: 'Intune upload',
  assign: 'Assignment',
};

/**
 * Select by priority, then by least recently served customer and arrival.
 * @param {import('../types/contracts.js').JobRecord[]} jobs
 * @param {number} now
 * @param {(job: import('../types/contracts.js').JobRecord) => boolean} [isBlocked]
 * @param {ReadonlyMap<string, number>} [lastStarts] Start times retained when retries clear startedAt.
 * @param {number} [automaticWaitMs]
 * @param {{lastBlocked?: Map<string, number | null>, firstSeen?: Map<string, number>, sourceChecks?: import('../types/contracts.js').JobRecord[], canStart?: (job: import('../types/contracts.js').JobRecord, higherPriorityHead?: import('../types/contracts.js').JobRecord) => boolean}} [timing]
 */
export function selectQueuedJob(
  jobs,
  now,
  isBlocked = () => false,
  lastStarts,
  automaticWaitMs = maxAutomaticWaitMs,
  { lastBlocked = new Map(), firstSeen = new Map(), sourceChecks = [], canStart = () => true } = {},
) {
  const latest = new Map(lastStarts),
    never = Number.NEGATIVE_INFINITY;
  for (const job of jobs) {
    const started = Date.parse(job.startedAt);
    if (started > (latest.get(job.tenantId) ?? never)) latest.set(job.tenantId, started);
  }
  const lastStart = (job) => latest.get(job.tenantId) ?? never;
  const byChain = (a, b) =>
    a.priority - b.priority ||
    lastStart(a.head) - lastStart(b.head) ||
    a.priorityAt - b.priorityAt ||
    compareLifecycleOrder(a.head, b.head);
  const queued = new Set(),
    independent = new Set(sourceChecks),
    chains = new Map();
  for (const job of [...jobs, ...sourceChecks]) {
    if (job.status !== 'queued') continue;
    queued.add(job.id);
    const created = Date.parse(job.createdAt);
    if (!Number.isFinite(created) && !firstSeen.has(job.id)) firstSeen.set(job.id, now);
    const createdAt = Number.isFinite(created) ? created : firstSeen.get(job.id);
    const due = job.notBefore ? Date.parse(job.notBefore) : never;
    // A deferred member cannot prevent a later eligible member from running, as before.
    if (!(due <= now)) continue;
    if (isBlocked(job)) {
      lastBlocked.set(job.id, null);
      continue;
    }
    // This clock is process-local. After restart a just-unblocked job can promote earlier,
    // but the persisted arrival order of eligible jobs within a recipe still applies.
    if (lastBlocked.get(job.id) === null) lastBlocked.set(job.id, now);
    const unblockedAt = lastBlocked.get(job.id) ?? never;
    const promotionAt = Math.max(createdAt, due, unblockedAt) + automaticWaitMs,
      operator = jobOrigin(job) === 'operator',
      promoted = !operator && now >= promotionAt,
      priority = operator || promoted ? 0 : 1,
      priorityAt = promoted ? promotionAt : createdAt,
      recipeId = job.payload?.recipeId,
      // A source-issue probe is independent of the durable deployment chain.
      key = recipeId && !independent.has(job) ? JSON.stringify([job.tenantId, recipeId]) : job;
    const chain = chains.get(key);
    if (!chain) {
      chains.set(key, { head: job, priority, priorityAt });
      continue;
    }
    if (compareLifecycleOrder(job, chain.head) < 0) chain.head = job;
    if (
      priority < chain.priority ||
      (priority === chain.priority && priorityAt < chain.priorityAt)
    ) {
      chain.priority = priority;
      chain.priorityAt = priorityAt;
    }
  }
  const bestByTenant = new Map();
  for (const chain of chains.values()) {
    const tenantId = chain.head.tenantId,
      best = bestByTenant.get(tenantId);
    if (!best || byChain(chain, best) < 0) bestByTenant.set(tenantId, chain);
  }
  let next;
  // A full lane must still leave its eligible chain head in place.
  for (const chain of chains.values()) {
    const best = bestByTenant.get(chain.head.tenantId);
    const higherPriorityHead = best.priority < chain.priority ? best.head : undefined;
    if (canStart(chain.head, higherPriorityHead) && (!next || byChain(chain, next) < 0))
      next = chain;
  }
  for (const id of lastBlocked.keys())
    if (!queued.has(id) || id === next?.head.id) lastBlocked.delete(id);
  for (const id of firstSeen.keys()) if (!queued.has(id)) firstSeen.delete(id);
  return next?.head;
}

// Error details are dropped above 2 KB, so trim the duplicate list to a byte budget.
export function duplicateDetails(requestedLine, matches) {
  const details = {
    requestedLine,
    duplicates: matches
      .slice(0, 3)
      .map((m) => ({ ...m, name: m.name.slice(0, 80), version: m.version.slice(0, 40) })),
  };
  const size = () => Buffer.byteLength(JSON.stringify(details), 'utf8');
  while (size() > 1800 && details.duplicates.length > 1) details.duplicates.pop();
  if (size() > 1800)
    details.duplicates = details.duplicates.map((m) => ({
      ...m,
      name: m.name.slice(0, 20),
      version: m.version.slice(0, 20),
    }));
  return details;
}
export class Worker {
  constructor(
    store,
    graph,
    root,
    dataDir,
    runner = bridge,
    {
      now = store.now,
      random = Math.random,
      sleep = graph.sleep,
      upstream = new UpstreamClient({ now, random }),
      installerVersionInspector = inspectInstallerVersion,
      automaticWaitMs = maxAutomaticWaitMs,
      lightConcurrency = Number(process.env.FACTORY_LIGHT_CONCURRENCY?.trim() || 3),
    } = {},
  ) {
    this.store = store;
    this.attempts = new JobAttempts(store, now);
    this.progress = new JobProgress(store, now);
    this.graph = graph;
    this.graph.assignmentWriteGuard = (tenant, appId, versionTransitionId) =>
      assertNewerRingAssignments(this.store, this.graph, tenant, appId, versionTransitionId);
    this.root = root;
    this.dataDir = dataDir;
    this.runner = runner;
    this.now = now;
    this.random = random;
    /** @type {Map<string, {targets: string, at: number}>} */
    this.ringValidations = new Map();
    this.verifyOptions = { sleep, random };
    this.upstream = upstream;
    this.installerDownloads = new InstallerDownloads(store, dataDir, { now });
    this.installerVersionGate = new InstallerVersionGate(store, root, {
      now,
      inspect: installerVersionInspector,
    });
    this.busy = false;
    this.tickBusy = false;
    this.dispatchUntil = 0;
    const requestedLightConcurrency = Number.isInteger(lightConcurrency) ? lightConcurrency : 3;
    this.lightConcurrency = Math.min(4, Math.max(1, requestedLightConcurrency));
    if (this.lightConcurrency !== requestedLightConcurrency)
      console.warn(`FACTORY_LIGHT_CONCURRENCY is outside 1–4. Using ${this.lightConcurrency}.`);
    /** @type {Map<string, {lane: string, directoryId?: string, jobId: string, jobLabel: string, application: string, task: Promise<void>}>} */
    this.activeJobs = new Map();
    this.stopping = false;
    this.vendorAttempts = new Map();
    store.onRecordsChanged?.(['job'], () => {
      for (const [job, controller] of this.vendorAttempts) {
        try {
          if (!this.attempts.currentAttempt(job)) controller.abort();
        } catch {
          controller.abort();
        }
      }
    });
    this.backgroundWork = new Set();
    this.tickFailureAudits = new Map();
    /** @type {import('./background-activity.js').WorkerActivity | null} */
    this.queueActivity = null;
    /** @type {import('./background-activity.js').WorkerActivity | null} */
    this.controlActivity = null;
    this.sourceChecks = [];
    this.probeSubscriptions = new WeakMap();
    /** @type {Map<string, number>} */
    this.lastJobStarts = new Map();
    /** @type {import('./credential-expiry.js').CredentialExpiry | undefined} */
    this.credentialExpiry = undefined;
    this.queueTiming = { lastBlocked: new Map(), firstSeen: new Map() };
    this.automaticWaitMs = automaticWaitMs;
    this.sourceHealState = {};
    this.retryHealState = {};
    this.orphanIssueState = {};
    this.uploadRecoveryRunning = new Set();
  }
  assertInstallationContext(kind, tenantId, payload) {
    if (['discover', 'build', 'publish'].includes(kind))
      assertUserInstallDestinations(this.store, [{ ...payload, tenantId }]);
    if (kind === 'publish') {
      const build = payload.buildId && this.store.get('build', payload.buildId, tenantId);
      assertInstallerVersion(build);
      if (build) assertPublishContext(this.store, build);
    }
  }
  currentBuildPayload(payload, inputs, tenantId = payload.recipe?.tenantId || 'local') {
    // All build entry points use the current catalogue, including jobs retained across an upgrade.
    const origin = payload.runningAppDefaultInputs;
    const authored = origin
      ? {
          ...payload,
          recipe: {
            ...payload.recipe,
            runningApp: origin.runningApp,
            ...(origin.runningAppDefault !== undefined
              ? { runningAppDefault: origin.runningAppDefault }
              : {}),
          },
          settings: { ...payload.settings, deployMode: origin.deployMode },
        }
      : payload;
    const current = runningAppBuildPayload(
      this.store,
      { id: tenantId },
      {
        ...authored,
        settings: {
          ...authored.settings,
          // Omitted settings still inherit Silent, which platform prompts resolve to Auto.
          deployMode:
            authored.settings?.deployMode === undefined
              ? defaults.deployMode
              : authored.settings.deployMode,
        },
        release: applyInstallerRule(authored.recipe, authored.release),
      },
    );
    if (!authored.recipe.runningApp?.enabled && current.recipe.runningApp?.enabled)
      current.runningAppDefaultInputs = origin || {
        runningApp: authored.recipe.runningApp,
        runningAppDefault: authored.recipe.runningAppDefault,
        deployMode: authored.settings.deployMode,
      };
    else delete current.runningAppDefaultInputs;
    delete current.installerFacts;
    // In the run of a job its first request counts: the stored installer can add properties later.
    current.requestKey ??= packageRequestKey(this.root, current, inputs);
    return { ...current, buildKey: buildKey(this.root, current, inputs) };
  }
  /**
   * Queue a customer-scoped operation after checking installation context.
   * @param {string} kind
   * @param {string} tenantId
   * @param {Record<string, unknown>} payload
   * @param {JobOrigin} origin
   * @param [inputs] Precomputed build-key inputs, when already available.
   * @returns {import('../types/contracts.js').JobRecord}
   */
  enqueue(kind, tenantId, payload, origin, inputs) {
    assertJobOrigin(origin);
    this.assertInstallationContext(kind, tenantId, payload);
    if (writeJobs.has(kind)) {
      const tenant = this.store.get('tenant', tenantId);
      const sub =
        this.store.get('subscription', `${tenantId}:${payload.recipeId}`, tenantId) ||
        this.store
          .all('subscription', tenantId)
          .find((entry) => entry.recipeId === payload.recipeId);
      const inheritance = /** @type {{directoryId?: string} | undefined} */ (payload.inheritance);
      const boundPolicy =
        (payload.automatic && !payload.guidedId && !payload.campaignId) ||
        payload.inheritance ||
        payload.policyId;
      payload = {
        ...payload,
        directoryId:
          payload.directoryId === undefined
            ? (inheritance?.directoryId ?? tenant?.directoryId ?? null)
            : payload.directoryId,
        writePolicy:
          payload.writePolicy === undefined
            ? boundPolicy
              ? captureUpdatePolicy(sub)
              : null
            : payload.writePolicy,
      };
    }
    if (kind === 'assign' && !payload.assignmentAt)
      payload = { ...payload, assignmentAt: new Date(this.now()).toISOString() };
    if (kind === 'build') assertRecipePreflight(payload.recipe, payload.release);
    if (kind === 'build') {
      payload = this.currentBuildPayload({ ...payload, requestKey: undefined }, inputs, tenantId);
      if (!payload.campaignId && !payload.retryOf) {
        // A rebuild answers no other request: that gets its own job and reuses the package.
        const pending = this.store
          .all('job', tenantId)
          .find(
            (j) =>
              j.kind === 'build' &&
              j.payload.buildKey === payload.buildKey &&
              j.payload.recipeId === payload.recipeId &&
              !!j.payload.forceBuild === !!payload.forceBuild &&
              j.payload.guidedId === payload.guidedId &&
              !j.payload.campaignId &&
              (payload.staleRebuild || !j.payload.staleRebuild) &&
              ['queued', 'running'].includes(j.status),
          );
        if (pending) return this.prioritizeQueuedJob(pending, origin);
      }
    }
    return this.store.put(
      'job',
      newQueuedJob(origin, {
        tenantId,
        kind,
        payload,
        ...(kind === 'publish' ? { uploadAttempted: false } : {}),
        ...(kind === 'discover' && payload.scheduled ? { scheduledCheck: true } : {}),
        createdAt: new Date(this.now()).toISOString(),
      }),
    );
  }
  /** @param {JobOrigin} origin */
  prioritizeQueuedJob(job, origin) {
    job = joinJob(this.store, job);
    return origin === 'operator' && job.status === 'queued' && jobOrigin(job) !== 'operator'
      ? this.store.put('job', { ...job, origin })
      : job;
  }
  /** @param {JobOrigin} origin */
  queueDiscovery(tenantId, recipeId, options = {}, origin, jobs = this.store.all('job', tenantId)) {
    assertJobOrigin(origin);
    this.assertInstallationContext('discover', tenantId, { recipeId, ...options });
    const recipe = this.store.get('recipe', recipeId, tenantId);
    assertDiscoveryReady(this.catalogue, recipe);
    const key = discoveryKey(recipe);
    let pending = jobs.find(
      (j) =>
        j.kind === 'discover' &&
        !j.payload.campaignId &&
        j.payload.recipeId === recipeId &&
        j.payload.discoveryKey === key &&
        (j.status === 'queued' || (!options.buildAfterDiscovery && j.status === 'running')),
    );
    if (pending) {
      this.assertInstallationContext('discover', tenantId, { ...pending.payload, ...options });
      pending = this.prioritizeQueuedJob(pending, origin);
      const payload = { ...pending.payload, ...options };
      // A real request takes the recheck over, queued or running, and gets an ordinary check.
      if (!options.scheduled || options.buildAfterDiscovery) delete payload.platformSourceRecheck;
      if (pending.status === 'queued' && discoveryBuildIntent({ ...pending, payload })) {
        const hold = this.discoveryHold(tenantId, recipeId, pending);
        const guard = this.discoveryCatalogueGuard(pending);
        const until = Math.max(hold?.until || 0, guard || 0);
        const held = hold && hold.until >= (guard || 0);
        return this.store.put('job', {
          ...pending,
          payload: { ...payload, scheduled: false },
          scheduledCheck: undefined,
          retry: undefined,
          sourceFailure: undefined,
          sourceReadFailed: undefined,
          sourceIssueId: undefined,
          sourceIssueFingerprint: undefined,
          sourceIssueCountedFingerprint: undefined,
          notBefore: until ? new Date(until).toISOString() : undefined,
          waitReason: held ? 'source-hold' : guard ? 'catalogue-refresh' : undefined,
          message: held
            ? this.discoveryHoldMessage(hold)
            : guard
              ? 'Waiting for the catalogue refresh guard.'
              : undefined,
        });
      }
      if (!options.scheduled && pending.status === 'queued') {
        const hold = this.discoveryHold(tenantId, recipeId, pending);
        const guard = this.discoveryCatalogueGuard(pending);
        const until = Math.max(hold?.until || 0, guard || 0);
        const held = hold && hold.until >= (guard || 0);
        return this.store.put('job', {
          ...pending,
          payload: { ...payload, scheduled: false },
          ...(pending.retry?.state === 'waiting'
            ? { retry: { ...pending.retry, slotAt: null } }
            : {}),
          notBefore: until ? new Date(until).toISOString() : undefined,
          waitReason: held ? 'source-hold' : guard ? 'catalogue-refresh' : undefined,
          message: held
            ? this.discoveryHoldMessage(hold)
            : guard
              ? 'Waiting for the catalogue refresh guard.'
              : undefined,
        });
      }
      if (!options.scheduled && pending.payload.scheduled)
        return this.store.put('job', {
          ...pending,
          payload: { ...payload, scheduled: false },
        });
      if (pending.status === 'queued' && options.buildAfterDiscovery)
        return this.store.put('job', { ...pending, payload });
      return pending;
    }
    if (
      origin === 'automatic' &&
      options.scheduled &&
      !options.platformSourceRecheck &&
      this.store.get('sourceIssue', `${tenantId}:${recipeId}`, tenantId)
    ) {
      const pendingCheck = this.sourceChecks.find(
        (j) => j.tenantId === tenantId && j.payload.recipeId === recipeId,
      );
      if (pendingCheck) return pendingCheck;
      const check = newQueuedJob('automatic', {
        id: randomUUID(),
        tenantId,
        kind: 'discover',
        createdAt: new Date(this.now()).toISOString(),
        scheduledCheck: true,
        payload: { recipeId, discoveryKey: key, ...options },
      });
      this.probeSubscriptions.set(check, null);
      this.sourceChecks.push(check);
      return check;
    }
    const fresh = this.enqueue(
      'discover',
      tenantId,
      { recipeId, discoveryKey: key, ...options },
      origin,
    );
    const hold =
      !options.scheduled &&
      this.automaticDiscoveryRetry(fresh) &&
      this.discoveryHold(tenantId, recipeId, fresh);
    if (!hold) return fresh;
    return this.store.put('job', {
      ...fresh,
      notBefore: new Date(hold.until).toISOString(),
      message: this.discoveryHoldMessage(hold),
      waitReason: 'source-hold',
      sourceReadFailed: false,
      sourceHold: {
        host: hold.host,
        until: new Date(hold.until).toISOString(),
        failure: { ...hold.failure, requestSent: false },
      },
      retry: {
        state: 'waiting',
        slotAt: new Date(hold.until).toISOString(),
        attempts: 0,
        class: hold.class,
        code: 'UPSTREAM_ON_HOLD',
        host: hold.host,
        retryAfterUntil: new Date(hold.until).toISOString(),
        firstFailedAt: new Date(this.now()).toISOString(),
        lastFailedAt: new Date(this.now()).toISOString(),
        deadline: new Date(this.now() + 6 * 3600000).toISOString(),
        lastError: this.discoveryHoldMessage(hold),
      },
    });
  }
  sourceUpstream(tenantId, recipe, host) {
    return recipe?.source === 'vendor' ? this.vendor.client(tenantId, host) : this.upstream;
  }
  discoveryHold(tenantId, recipeId, job) {
    const prior = this.store
      .all('job', tenantId)
      .filter((j) => j.kind === 'discover' && j.payload?.recipeId === recipeId && j.retry?.host)
      .at(-1);
    const host =
      job.retry?.host ||
      this.store.get('sourceIssue', `${tenantId}:${recipeId}`, tenantId)?.host ||
      prior?.retry.host;
    if (!host) return null;
    const recipe = this.store.get('recipe', recipeId, tenantId);
    let options;
    try {
      options =
        recipe?.source === 'github'
          ? this.github?.discoveryReadOptions?.(tenantId, recipe)
          : ['vendor', 'winget'].includes(recipe?.source)
            ? {}
            : undefined;
    } catch {
      // A missing/unreadable connection is diagnosed by the source client, not the precheck.
    }
    const upstream = this.sourceUpstream(tenantId, job.payload?.recipe ?? recipe, host);
    const state = upstream.state(host);
    const scope = options ? requestIdentity(options).quotaScope : '*';
    const paused = upstream.deferred(`https://${host}`, state, scope);
    const until = options ? upstream.holdUntil(host, options) : paused?.heldBy.until;
    const failure = paused && {
      ...classifySourceFailure(paused),
      ...(paused.heldBy ? { heldBy: paused.heldBy } : {}),
      requestSent: false,
    };
    return until
      ? {
          host,
          until,
          failure: failure || job.sourceHold?.failure || prior?.sourceFailure,
          class: failure?.class || job.retry?.class || prior?.retry.class || 'unclassified',
        }
      : null;
  }
  discoveryHoldMessage(hold, job) {
    if (job && !this.automaticDiscoveryRetry(job)) {
      const workflow = jobRetryWorkflow(job);
      return `${hold.host} is paused. ${
        workflow
          ? `Run that step again from ${workflow === 'deployment workflow' ? 'its deployment workflow' : workflow} once it has passed.`
          : 'Retry from Jobs when it has passed.'
      }`;
    }
    return `${hold.host}: source checks are paused. Waiting to retry.`;
  }
  discoveryHoldEndedMessage(hold, job) {
    if (job.sourceReadFailed !== false) {
      const real = String(job.retry?.lastError || job.error).trimEnd();
      return `${real}${/[.!?]$/.test(real) ? '' : '.'} The host was then paused until the retry window ended.`;
    }
    const next = sourceScheduleEnabled(this.store, job.tenantId, job.payload.recipeId)
      ? 'it will run at the next scheduled check.'
      : 'it can be checked again with Check now.';
    return `${hold.host || 'The source host'} stayed paused for the whole retry window. The check could not run; ${next}`;
  }
  discoveryCatalogueGuard(job) {
    if (!job.retry?.refreshCatalogue) return null;
    const guard = (this.lastSyncAttempt || 0) + 3600000;
    return this.catalogue?.syncing
      ? Math.max(guard, this.now() + 60000)
      : this.now() < guard
        ? guard
        : null;
  }
  discoveryRetrySlot(job) {
    // Absence means a legacy slot; null means an operator explicitly cleared it.
    return job.retry && Object.hasOwn(job.retry, 'slotAt') ? job.retry.slotAt : job.notBefore;
  }
  automaticDiscoveryRetry(job) {
    return plainDiscovery(job);
  }
  deferDiscoveryRetry(job, until, waitReason, message) {
    return this.store.put('job', {
      ...job,
      status: 'queued',
      startedAt: undefined,
      // Materialise a legacy entitlement only before changing its fallback.
      ...(!Object.hasOwn(job.retry, 'slotAt') && job.notBefore
        ? { retry: { ...job.retry, slotAt: job.notBefore } }
        : {}),
      notBefore: new Date(
        Math.max(Date.parse(this.discoveryRetrySlot(job)) || 0, until),
      ).toISOString(),
      waitReason,
      message,
    });
  }
  async prepareDiscoveryRetry(job) {
    if (!job.retry?.refreshCatalogue) return job;
    const guard = this.discoveryCatalogueGuard(job);
    if (guard) {
      this.deferDiscoveryRetry(
        job,
        guard,
        'catalogue-refresh',
        'Waiting for the catalogue refresh guard.',
      );
      return null;
    }
    this.lastSyncAttempt = this.now();
    job = this.store.put('job', { ...job, retry: { ...job.retry, refreshCatalogue: false } });
    if (this.catalogue) await this.catalogue.sync();
    else await this.runner(this.root, 'SyncCatalogue', {});
    const latest = this.attempts.currentAttempt(job);
    if (!latest) return null;
    return this.store.put('job', {
      ...latest,
      retry: {
        ...latest.retry,
        refreshCatalogue: false,
        catalogueSyncedAt: new Date(this.now()).toISOString(),
      },
    });
  }
  discoveryFailure(job, error) {
    const recipe = this.store.get('recipe', job.payload.recipeId, job.tenantId);
    const deferred = error.requestSent === false;
    const observedFailure = {
      ...classifySourceFailure(error, { source: recipe?.source }),
      ...(deferred ? { requestSent: false } : {}),
      ...(error.heldBy ? { heldBy: error.heldBy } : {}),
      // The candidate count is classification evidence; keep it so a later re-read classifies the same way.
      ...(Number.isInteger(error.candidateCount) && error.candidateCount >= 0
        ? { candidateCount: error.candidateCount }
        : {}),
    };
    // Pauses describe why an attempt could not run; they never replace a real read's facts.
    const failure = deferred
      ? job.sourceReadFailed && job.sourceFailure
        ? job.sourceFailure
        : job.sourceHold?.failure || observedFailure
      : observedFailure;
    const at = this.now(),
      old = job.retry;
    const first = old?.firstFailedAt || new Date(at).toISOString();
    const deadline = old?.deadline || new Date(Date.parse(first) + 6 * 3600000).toISOString();
    const attempts = (old?.attempts || 0) + (error.retryExhausted || error.preflightHold ? 0 : 1);
    // Only bridge reports reach here without the client's scoped hold already recorded.
    if (
      failure.host &&
      failure.retryAfterMs !== undefined &&
      !deferred &&
      !error.upstreamHeld &&
      !error.credentialSpecific
    )
      this.sourceUpstream(job.tenantId, recipe, failure.host).hold(
        failure.host,
        failure.retryAfterMs,
      );
    const hold = failure.host
      ? this.discoveryHold(job.tenantId, job.payload.recipeId, {
          ...job,
          retry: { ...job.retry, host: failure.host },
        })?.until
      : null;
    const content = failure.class === 'upstream-content';
    const refreshCatalogue = content && recipe?.source !== 'vendor';
    const retryable = failure.retryable && this.automaticDiscoveryRetry(job);
    const budget = content ? 1 : 3;
    const lowerBound = Math.max(observedFailure.retryAfterMs || 0, hold ? hold - at : 0);
    const delay =
      Math.max(
        [5, 15, 45][Math.max(0, Math.min(attempts - 1, 2))] * 60000,
        observedFailure.retryAfterMs || 0,
        hold ? hold - at : 0,
        refreshCatalogue && !old?.catalogueSyncedAt
          ? Math.max(0, (this.lastSyncAttempt || 0) + 3600000 - at)
          : 0,
      ) *
      (1 + Math.max(0, Math.min(1, this.random())) * 0.2);
    const waiting =
      !error.retryExhausted &&
      retryable &&
      attempts <= budget &&
      at < Date.parse(deadline) &&
      at + lowerBound <= Date.parse(deadline);
    const nextAttempt = Math.min(at + delay, Date.parse(deadline));
    const retry = {
      ...old,
      state: waiting ? 'waiting' : 'exhausted',
      ...(waiting ? { slotAt: new Date(nextAttempt).toISOString() } : {}),
      attempts,
      class: failure.class,
      code: failure.code,
      ...(failure.host ? { host: failure.host } : {}),
      ...(hold || failure.retryAfterMs
        ? {
            retryAfterUntil: new Date(
              Math.max(hold || 0, at + (failure.retryAfterMs || 0)),
            ).toISOString(),
          }
        : {}),
      firstFailedAt: first,
      lastFailedAt: new Date(at).toISOString(),
      deadline,
      lastError:
        deferred && job.sourceReadFailed
          ? old?.lastError || cleanupText(job.error).slice(0, 300)
          : cleanupText(error.message).slice(0, 300),
      ...(refreshCatalogue && waiting ? { refreshCatalogue: true } : {}),
    };
    const guard = waiting && refreshCatalogue ? this.discoveryCatalogueGuard({ retry }) : null;
    return {
      failure,
      job: {
        ...job,
        ...(failure.retryable || old ? { retry } : {}),
        code: failure.code,
        sourceReadFailed: deferred ? (job.sourceReadFailed ?? false) : true,
        sourceFailure: deferred && waiting ? job.sourceFailure : failure,
        sourceDeferred:
          deferred && !waiting && this.automaticDiscoveryRetry(job) ? true : undefined,
        sourceHold: deferred
          ? job.sourceHold || {
              host: observedFailure.host,
              until: new Date(
                error.heldBy?.until || at + (observedFailure.retryAfterMs || 0),
              ).toISOString(),
              failure: observedFailure,
            }
          : undefined,
        ...(error.sourceEvidence ? { sourceEvidence: error.sourceEvidence } : {}),
        notBefore: waiting ? new Date(Math.max(nextAttempt, guard || 0)).toISOString() : undefined,
        message: undefined,
        waitReason: guard > nextAttempt ? 'catalogue-refresh' : undefined,
      },
      waiting,
    };
  }
  buildRetryHold(job) {
    let host = job.retry?.host;
    if (!host)
      try {
        host = new URL(job.payload.release.uri).hostname;
      } catch {
        return null;
      }
    const active = this.discoveryHold(job.tenantId, job.payload.recipeId, {
      ...job,
      retry: { ...job.retry, host },
    });
    const until = Math.max(active?.until || 0, Date.parse(job.retry?.retryAfterUntil) || 0);
    return until > this.now() ? { host, until } : null;
  }
  buildRetryMessage(until, failure) {
    const minutes = Math.max(1, Math.ceil((until - this.now()) / 60000));
    const reason =
      failure.class === 'rate-limited'
        ? 'because the source asked us to wait'
        : failure.code === 'SERVICE_RESTARTED'
          ? 'after the service restarted'
          : ['UPSTREAM_HTTP', 'UPSTREAM_CIRCUIT_OPEN', 'UPSTREAM_ON_HOLD'].includes(failure.code)
            ? 'because the source is temporarily unavailable'
            : 'after a network interruption';
    return `Retrying in ${minutes} minute${minutes === 1 ? '' : 's'} ${reason}.`;
  }
  prepareBuildRetry(job) {
    const hold = this.buildRetryHold(job);
    if (job.retry?.state === 'waiting') {
      const deadline = Date.parse(job.retry.deadline);
      if (
        this.now() >= deadline ||
        Date.parse(job.retry.slotAt || job.notBefore) >= deadline ||
        (hold && hold.until >= deadline)
      )
        throw Object.assign(Error(job.retry.lastError), {
          code: job.retry.code,
          retryExhausted: true,
        });
      if (hold) {
        const until = Math.max(hold.until, Date.parse(job.retry.slotAt || job.notBefore) || 0);
        this.store.put('job', {
          ...job,
          status: 'queued',
          startedAt: undefined,
          notBefore: new Date(until).toISOString(),
          waitReason: 'source-hold',
          sourceHold: { host: hold.host, until: new Date(hold.until).toISOString() },
          message: this.buildRetryMessage(until, { ...job.retry, code: 'UPSTREAM_ON_HOLD' }),
        });
        return false;
      }
    } else if (hold)
      throw Object.assign(
        new SourceFailureError('The download host is paused; no request was sent.', {
          code: 'UPSTREAM_HOLD',
          host: hold.host,
          retryAfterMs: hold.until - this.now(),
        }),
        { requestSent: false },
      );
    return true;
  }
  buildFailure(job, error, transportActive) {
    // Only structured facts from the download/build operation authorize a retry.
    // Message-only legacy PowerShell failures and post-build publication errors stay terminal.
    // HTTP clients attach httpStatus (and UPSTREAM_HTTP); status alone is a
    // local service response, including SourceStorage's disk-policy rejection.
    const httpStatus = error.httpStatus;
    const facts =
      !error.code && Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599
        ? Object.assign(Object.create(error), { code: 'UPSTREAM_HTTP', httpStatus })
        : error;
    const failure = classifySourceFailure(facts);
    if (failure.retryAfterMs === undefined && facts.headers)
      try {
        failure.retryAfterMs = parseRetryAfter(
          new Headers(facts.headers),
          this.now(),
          [403, 429].includes(failure.httpStatus),
          Infinity,
        );
      } catch {
        // Malformed headers do not establish an upstream retry time.
      }
    const retryable =
      transportActive && failure.retryable && ['transient', 'rate-limited'].includes(failure.class);
    if (!retryable && !job.retry) return { job, waiting: false };
    const at = this.now(),
      old = job.retry;
    const first = old?.firstFailedAt || new Date(at).toISOString();
    const deadline = old?.deadline || new Date(Date.parse(first) + 6 * 3600000).toISOString();
    const attempts =
      (old?.attempts || 0) + (error.retryExhausted || error.requestSent === false ? 0 : 1);
    if (
      failure.host &&
      failure.retryAfterMs !== undefined &&
      !error.upstreamHeld &&
      !error.credentialSpecific
    )
      this.sourceUpstream(job.tenantId, job.payload.recipe, failure.host).hold(
        failure.host,
        failure.retryAfterMs,
        {
          code: failure.code,
          httpStatus: failure.httpStatus,
        },
      );
    const hold = failure.host
      ? this.buildRetryHold({ ...job, retry: { ...old, host: failure.host } })
      : null;
    const lowerBound = Math.max(failure.retryAfterMs || 0, (hold?.until || 0) - at);
    const delay =
      Math.max([5, 15, 45][Math.max(0, Math.min(attempts - 1, 2))] * 60000, lowerBound) *
      (1 + Math.max(0, Math.min(1, this.random())) * 0.2);
    // Failure and restart recovery share this rule: the full backoff must end before expiry.
    const until = at + delay;
    const waiting =
      !error.retryExhausted && retryable && attempts <= 3 && until < Date.parse(deadline);
    return {
      waiting,
      job: {
        ...job,
        retry: {
          ...old,
          state: waiting ? 'waiting' : 'exhausted',
          attempts,
          class: failure.class,
          code: failure.code,
          ...(waiting ? { slotAt: new Date(until).toISOString() } : {}),
          ...(failure.host ? { host: failure.host } : {}),
          ...(lowerBound > 0 ? { retryAfterUntil: new Date(at + lowerBound).toISOString() } : {}),
          firstFailedAt: first,
          lastFailedAt: error.retryExhausted ? old.lastFailedAt : new Date(at).toISOString(),
          deadline,
          lastError: error.retryExhausted
            ? old.lastError
            : cleanupText(error.message).slice(0, 300),
        },
        notBefore: waiting ? new Date(until).toISOString() : undefined,
        sourceHold: undefined,
        waitReason: undefined,
        message: waiting ? this.buildRetryMessage(until, failure) : undefined,
      },
    };
  }
  recoverDiscoveries(job, key, checkedAt, reason = 'laterSuccess') {
    const recoveredAt = new Date(this.now()).toISOString();
    for (const old of this.store.all('job', job.tenantId)) {
      if (
        old.id === job.id ||
        !(
          sourceFailureJob(old) ||
          (plainDiscovery(old) && old.payload?.discoveryKey && old.payload.discoveryKey !== key) ||
          (reason === 'laterSuccess' &&
            legacyPlainDiscoveryFailure(old) &&
            plainDiscovery(job) &&
            job.status === 'succeeded')
        ) ||
        old.payload?.recipeId !== job.payload.recipeId ||
        !['failed', 'interrupted'].includes(old.status)
      )
        continue;
      const oldKey = old.payload.discoveryKey;
      if (!oldKey) continue;
      const same = oldKey === key;
      if (
        same &&
        reason === 'laterRead' &&
        !laterReadEligible(
          old,
          this.store.get('sourceIssue', `${old.tenantId}:${old.payload.recipeId}`, old.tenantId),
          this.store.get('recipe', old.payload.recipeId, old.tenantId)?.source,
        )
      )
        continue;
      if (same && !(Date.parse(sourceJobReference(old)) < Date.parse(checkedAt))) continue;
      this.store.put('job', {
        ...old,
        status: 'recovered',
        recoveredAt,
        recoveredBy: job.id,
        recoveryReason: same ? reason : 'configurationChanged',
        ...(old.retry ? { retry: { ...old.retry, state: 'recovered' } } : {}),
      });
    }
  }
  discoveryWaitingForWinget(job) {
    if (job.kind !== 'discover' || !this.catalogue?.wingetPending) return false;
    const recipe = this.store.get('recipe', job.payload.recipeId, job.tenantId);
    if (!waitingForWinget(this.catalogue, recipe ?? job.payload.recipe)) return false;
    // Work that no longer fits its deployment or campaign ends at once. Held back, it would stay
    // queued and block platform updates.
    try {
      this.guardGuided(job);
      this.mspManagement?.jobGuard(job);
      return true;
    } catch {
      return false;
    }
  }
  skipUnloadedDiscovery(job, probe = false) {
    if (!this.discoveryWaitingForWinget(job)) return false;
    // A probe is still due until admission. Do not write a job or touch its subscription.
    if (probe) return true;
    if (job.payload.guidedId || job.payload.campaignId) {
      this.store.put('job', {
        ...job,
        status: 'queued',
        startedAt: undefined,
        message: wingetWait,
      });
      return true;
    }
    this.store.transaction(() => {
      this.store.put('job', {
        ...job,
        status: 'cancelled',
        finishedAt: new Date(this.now()).toISOString(),
        message: 'Check not run because the WinGet list is still loading.',
        error: undefined,
        code: undefined,
        retry: undefined,
        notBefore: undefined,
        waitReason: undefined,
      });
      leaveCheckDue(this.store, job.tenantId, job.payload.recipeId);
    });
    return true;
  }
  recover() {
    const cutoff = this.now() - deliveryRecoveryAgeMs;
    for (const job of this.store.jobsWithStatus('failed')) {
      if (
        job.code !== lifecycleTimeoutCode ||
        job.payload?.replacement ||
        job.dismissedAt ||
        Date.parse(job.finishedAt || job.startedAt || job.createdAt || job.updatedAt) <= cutoff
      )
        continue;
      this.store.put('job', {
        ...job,
        status: 'queued',
        error: undefined,
        finishedAt: undefined,
        startedAt: undefined,
        notBefore: undefined,
        waitReason: undefined,
        code: undefined,
        details: undefined,
        deliveryRetry: undefined,
        lifecycleWaitStartedAt: undefined,
        lifecycleAttentionStartedAt: undefined,
        lifecycleWaitKey: undefined,
      });
    }
    if (this.catalogue?.wingetPending)
      for (const job of this.store.jobsWithStatus('queued')) this.skipUnloadedDiscovery(job);
    for (const job of this.store.jobsWithStatus('running')) {
      if (this.skipUnloadedDiscovery(job)) continue;
      if (job.kind === 'build' && job.retry?.state === 'waiting') {
        // A running continuation spent this attempt even if the process stopped
        // before it could record the outcome. Reuse the bounded retry scheduler.
        const error = new SourceFailureError('Service stopped during the build retry.', {
          code: 'SERVICE_RESTARTED',
          host: job.retry.host,
        });
        const outcome = this.buildFailure(job, error, true);
        this.store.put('job', {
          ...outcome.job,
          status: outcome.waiting ? 'queued' : 'interrupted',
          startedAt: undefined,
          finishedAt: outcome.waiting ? undefined : new Date(this.now()).toISOString(),
          error: error.message,
          code: 'SERVICE_RESTARTED',
        });
        continue;
      }
      if (job.kind === 'discover' && !discoveryBuildIntent(job)) {
        const restartRequeues = job.retry?.restartRequeues || 0;
        if (job.payload.platformSourceRecheck && restartRequeues >= 3) {
          this.finishSourceVersionCheck(job);
          continue;
        }
        const error = new SourceFailureError('Service stopped during the source check.', {
          code: 'SERVICE_RESTARTED',
        });
        if (restartRequeues >= 3) {
          // Recovery is local: exhaustion cannot earn a slot or invent a read.
          const outcome = this.discoveryFailure(
            job,
            Object.assign(error, {
              requestSent: false,
              retryExhausted: true,
            }),
          );
          const failed = {
            ...outcome.job,
            status: 'failed',
            finishedAt: new Date(this.now()).toISOString(),
            error: error.message,
            code: 'SERVICE_RESTARTED',
            sourceHold: job.sourceHold,
            sourceVerifiedAt: undefined,
            notBefore: undefined,
            retry: {
              ...outcome.job.retry,
              class: 'transient',
              code: 'SERVICE_RESTARTED',
              state: 'exhausted',
              restartRequeues,
            },
          };
          const recorded =
            job.sourceReadFailed === false && job.sourceHold
              ? null
              : recordSourceIssue(
                  this.store,
                  job.tenantId,
                  job.payload.recipeId,
                  // Ordinary F13 service failures keep their existing occurrence policy.
                  new SourceFailureError(error.message, { code: 'SERVICE_RESTARTED' }),
                  { job: failed, failure: outcome.failure, exhausted: true },
                );
          this.store.put('job', {
            ...failed,
            ...(recorded && plainDiscovery(failed)
              ? {
                  sourceIssueId: recorded.issue.id,
                  sourceIssueFingerprint: recorded.issue.fingerprint,
                  sourceIssueCountedFingerprint: recorded.issue.fingerprint,
                }
              : {}),
          });
          this.store.audit('worker', job.tenantId, 'discover.failed', {
            jobId: job.id,
            code: 'SERVICE_RESTARTED',
            error: error.message,
          });
        } else {
          const at = new Date(this.now()).toISOString();
          this.store.put('job', {
            ...job,
            status: 'queued',
            startedAt: undefined,
            error: undefined,
            sourceVerifiedAt: undefined,
            retry: {
              state: 'waiting',
              attempts: 0,
              class: 'transient',
              code: 'SERVICE_RESTARTED',
              firstFailedAt: at,
              lastFailedAt: at,
              deadline: new Date(this.now() + 6 * 3600000).toISOString(),
              lastError: error.message,
              ...job.retry,
              restartRequeues: restartRequeues + 1,
            },
          });
        }
        continue;
      }
      if (job.kind === 'assign' && job.payload?.inheritancePlan?.verificationDeadline) {
        this.store.put('job', {
          ...job,
          status: 'queued',
          startedAt: undefined,
          error: undefined,
        });
        continue;
      }
      if (
        (['retire', 'handover'].includes(job.kind) && recoveryTime(job) >= cutoff) ||
        (job.kind === 'assign' && job.payload?.automatic && !jobRetryWorkflow(job)) ||
        (job.kind === 'publish' &&
          !job.payload?.replacement &&
          (job.result?.publicationId
            ? publicationRecordedAt(
                this.store.get('publication', job.result.publicationId, job.tenantId),
                job,
              ) >= cutoff
            : job.uploadAttempted === false && uploadAttemptTime(job) >= cutoff)) ||
        (job.kind === 'build' && job.payload?.automatic && !jobRetryWorkflow(job))
      ) {
        if (
          this.deferJob(
            job,
            Object.assign(Error('Service stopped during this job.'), { code: 'SERVICE_RESTARTED' }),
            true,
          )
        )
          continue;
      }
      this.store.put('job', {
        ...job,
        ...(discoveryBuildIntent(job)
          ? {
              retry: undefined,
              notBefore: undefined,
              waitReason: undefined,
              message: undefined,
              sourceIssueId: undefined,
              sourceIssueFingerprint: undefined,
              sourceIssueCountedFingerprint: undefined,
            }
          : {}),
        status: 'interrupted',
        error: 'Service stopped during this job. Inspect artifacts/Intune and explicitly retry.',
      });
    }
    this.store.transaction(() => {
      const attemptForPublication = this.store.prepare(
        `SELECT json_extract(body,'$.uploadAttemptedAt') AS uploadAttemptedAt FROM records
         WHERE kind='job' AND tenant=? AND json_extract(body,'$.kind')='publish'
           AND coalesce(json_extract(body,'$.payload.replacement'),0)=0
           AND coalesce(json_extract(body,'$.result.publicationId'),json_extract(body,'$.payload.publicationKey'))=?
           AND julianday(json_extract(body,'$.uploadAttemptedAt')) IS NOT NULL
         ORDER BY julianday(json_extract(body,'$.uploadAttemptedAt')) LIMIT 1`,
      );
      for (const publication of this.store.all('publication')) {
        if (
          publication.deletedAt ||
          !['pending', 'failed'].includes(publication.configurationStatus) ||
          publication.configurationRetry?.state === 'operator'
        )
          continue;
        // Undated publications can still have a known upload attempt on their owning job.
        const attempt = Number.isFinite(Date.parse(publication.createdAt))
          ? undefined
          : attemptForPublication.get(publication.tenantId, publication.id);
        if (publicationRecordedAt(publication, attempt) < cutoff) {
          this.requireConfigurationReview(
            publication,
            'The automatic configuration recovery period ended. Review this publication.',
          );
          continue;
        }
        if (
          publication.configurationStatus !== 'pending' ||
          (publication.automatic &&
            this.configurationPaused(publication.tenantId, publication.recipeId))
        )
          continue;
        this.store.put('publication', {
          ...publication,
          configurationRetry: {
            ...publication.configurationRetry,
            notBefore: new Date(this.now()).toISOString(),
          },
        });
      }
      this.historicalUploadIds ??= [];
      const historical = this.store
        .prepare(
          `SELECT id, tenant, body FROM records WHERE ${unresolvedPublishRows}
         AND json_extract(body,'$.uploadReconciliation.state') IS NOT 'operator'
         AND (json_extract(body,'$.uploadReconciliation.historical') IS NOT 1 OR
           (json_extract(body,'$.uploadReconciliation.state')='checking' AND
            json_extract(body,'$.uploadReconciliation.notBefore') IS NULL))
         AND julianday(coalesce(nullif(json_extract(body,'$.uploadAttemptedAt'),''),
           nullif(json_extract(body,'$.startedAt'),''), nullif(json_extract(body,'$.finishedAt'),''),
           nullif(json_extract(body,'$.createdAt'),''), json_extract(body,'$.updatedAt'))) < julianday(?)`,
        )
        .all(new Date(cutoff).toISOString());
      for (const row of historical) {
        const job = this.store.decode('job', row);
        const tenant = this.store.get('tenant', job.tenantId);
        if (
          !uploadConnectionUnavailable(tenant) &&
          (!job.uploadReconciliation?.historical ||
            (!job.uploadReconciliation.notBefore && job.uploadReconciliation.state === 'checking'))
        )
          this.historicalUploadIds.push(job.id);
        if (job.uploadReconciliation?.historical) continue;
        this.store.put('job', {
          ...job,
          uploadReconciliation: {
            ...job.uploadReconciliation,
            historical: true,
            state: 'checking',
            notBefore: undefined,
          },
        });
      }
    });
    this.assignmentInheritance?.backfillManagedSupersedence?.();
    this.installerDownloads.recover();
    try {
      this.assignmentInheritance?.healHandoverOperations();
    } catch (error) {
      this.store.audit('worker', '', 'intune.configuration.handover.heal.failed', {
        error: String(error.message)
          .replace(/(Bearer\s+)\S+/gi, '$1[redacted]')
          .slice(0, 500),
      });
    }
  }
  // A successful retry resolves every failed attempt in its whole retry chain, not only its ancestors.
  // Uploads are only resolved this way when they never started; uncertain uploads need reconciliation.
  recoverRetries(job) {
    recoverRetryChain(this.store, job, this.now());
  }
  failExpiredLifecycleWait(job, error) {
    const now = this.now();
    const detail = cleanupText(error?.message || '');
    const message = detail
      ? `Stopped waiting after 14 days: ${detail}`
      : 'Stopped waiting after 14 days for a blocking operation.';
    const failed = this.store.put('job', {
      ...job,
      status: 'failed',
      startedAt: job.startedAt,
      finishedAt: new Date(now).toISOString(),
      notBefore: undefined,
      waitReason: undefined,
      message: undefined,
      lifecycleWaitStartedAt: undefined,
      lifecycleAttentionStartedAt: undefined,
      lifecycleWaitKey: undefined,
      deliveryRetry: { attempts: 0, state: 'ineligible' },
      code: lifecycleWaitEndedCode,
      error: message,
      details: boundedErrorDetails(error?.details),
    });
    this.store.audit('worker', job.tenantId, `${job.kind}.failed`, {
      jobId: job.id,
      error: message,
      code: lifecycleWaitEndedCode,
      details: failed.details,
    });
    return failed;
  }
  deferJob(job, error, retry = false) {
    if (job.payload?.replacement && replacementWriteStarted(job) && !legacyDeliveryDeferred(error))
      return false;
    const attempt = (job.deliveryRetry?.attempts || 0) + Number(retry);
    if (retry && attempt > maxDeliveryRetries) return false;
    const now = this.now();
    if (!retry && lifecycleWaitExpired(this.store, job, error, now, deliveryRecoveryAgeMs)) {
      if (job.payload?.replacement) {
        if (!activationVerificationPending(job)) {
          const tenant = this.store.get('tenant', job.tenantId);
          if (tenant && this.packageRevisions) {
            const decision = {
              reason: 'lifecycle-wait-ended',
              message:
                'Closed the package update after 14 days waiting for another operation. Review the blocking operation before trying again.',
              notice: true,
            };
            const next = this.store.transaction(() =>
              this.packageRevisions.stopForReview(tenant, job, decision, {
                allowRunning: true,
              }),
            );
            if (next) this.packageRevisions.notifyCancellation(tenant, next, decision.reason);
            return true;
          }
        }
      } else {
        this.failExpiredLifecycleWait(job, error);
        return true;
      }
    }
    const key = isLifecycleConflict(error)
      ? lifecycleWaitKey(error, this.store, job.tenantId)
      : undefined;
    const lifecycleWaitStartedAt = key
      ? ((key === job.lifecycleWaitKey ? job.lifecycleWaitStartedAt : undefined) ?? now)
      : undefined;
    const lifecycleAttentionStartedAt = key
      ? lifecycleAttentionStart(
          key,
          job.lifecycleWaitKey,
          job.lifecycleAttentionStartedAt ?? job.lifecycleWaitStartedAt,
          lifecycleWaitStartedAt,
        )
      : undefined;
    const guardDelay = lifecycleRetryDelay(lifecycleWaitStartedAt, now);
    const notBefore = new Date(
      now + (retry ? deliveryRetryDelay(attempt, this.random) : guardDelay),
    ).toISOString();
    this.store.put('job', {
      ...job,
      status: 'queued',
      startedAt: undefined,
      finishedAt: undefined,
      notBefore,
      lifecycleWaitStartedAt,
      lifecycleAttentionStartedAt,
      lifecycleWaitKey: key,
      waitReason: retry ? 'deliveryRetry' : 'deliveryDeferred',
      message: cleanupText(error.message),
      error: undefined,
      code: error.code,
      details: boundedErrorDetails(error.details),
      ...(retry ? { deliveryRetry: { attempts: attempt } } : {}),
    });
    if (retry)
      this.store.audit('worker', job.tenantId, `${job.kind}.retry.waiting`, {
        jobId: job.id,
        notBefore,
        code: error.code,
      });
    return true;
  }
  /** @param {{build?: any, publication?: any, resumingUpload?: boolean}} [options] */
  checkJobWrite(tenant, job, options = {}) {
    if (
      job.status === 'running' &&
      job.attemptId &&
      !job.payload.replacement &&
      !this.attempts.currentAttempt(job)
    )
      throw Error('Job attempt is no longer active.');
    let { build, publication } = options;
    const p = job.payload;
    const publicationId = p.successorPublicationId || p.publicationId || job.result?.publicationId;
    publication ??=
      p.externalApp || (publicationId && this.store.get('publication', publicationId, tenant.id));
    if (publication?.id && !p.externalApp)
      publication = this.store.get('publication', publication.id, tenant.id) || publication;
    if (job.kind === 'publish' && !build && p.buildId) {
      build = this.store.get('build', p.buildId, tenant.id);
      if (!build || build.recipeId !== p.recipeId)
        throw Error('Build not found in this deployment profile');
    }
    const resumingUpload =
      job.kind === 'publish' && !!job.result?.publicationId && options.resumingUpload !== false;
    if (resumingUpload && publication && publication.configurationStatus !== 'completed')
      this.checkConfigurationRecovery(tenant, publication, job);
    if (resumingUpload && automaticProfileWork(job))
      this.assertCurrentUploadRelease(tenant.id, job, build);
    const policy =
      p.writePolicy === undefined &&
      !p.guidedId &&
      !p.campaignId &&
      (p.automatic || p.inheritance || p.policyId)
        ? { id: `${tenant.id}:${p.recipeId}`, kind: 'subscription' }
        : p.writePolicy;
    return assertIntuneWrite(this.store, tenant, {
      directoryId:
        job.uploadDirectoryId ||
        (p.directoryId === undefined
          ? p.inheritance?.directoryId || p.replacement?.directoryId
          : p.directoryId),
      createdAt: job.createdAt || job.uploadAttemptedAt || job.startedAt,
      policy,
      recipeId: p.recipeId,
      updatesOnly: publication?.updatesOnly ?? p.updatesOnly,
      version:
        !p.replacement &&
        !p.companionRefresh &&
        ['assign', 'publish'].includes(job.kind) &&
        !p.inheritancePlan?.writeAttempted &&
        (policy || p.automatic)
          ? publication?.version || build?.release?.version
          : undefined,
      build,
      publication,
    });
  }
  deliveryHold(tenantId, recipeId, requester = undefined) {
    const keys = lifecycleRequesterKeys(requester);
    // A deployment or campaign target that has not written never holds back the upload it waits for.
    const ownsTurn = (type, record, item, jobId) => {
      const active = jobId && this.store.get('job', jobId, tenantId);
      const written = !!active && lifecycleJobHasWritten(active);
      if (!written && waitNamesRequester(this.store, tenantId, type, record, keys)) return false;
      if (!requester) return true;
      return blocksLifecycle(requester, item, !!active && lifecycleJobWriting(active));
    };
    return (
      this.store
        .all('deploymentFlow', tenantId)
        .find(
          (flow) =>
            flow.recipeId === recipeId &&
            ['active', 'attention'].includes(flow.status) &&
            ownsTurn('deploymentFlow', flow, flow, flow.jobId),
        ) ||
      this.store
        .all('campaignTarget', tenantId)
        .find(
          (target) =>
            target.recipeId === recipeId &&
            this.campaignOwnsDelivery(target) &&
            ownsTurn(
              'campaignTarget',
              target,
              campaignOrder(target),
              target.checkpoints?.publish?.jobId,
            ),
        )
    );
  }
  campaignOwnsDelivery(target) {
    if (['completed', 'cancelled', 'skipped'].includes(target.status)) return false;
    const checkpoints = target.checkpoints || {};
    const retry = target.stageRetry;
    const failedJob =
      retry?.jobId &&
      retry.step === target.step &&
      checkpoints[target.step]?.jobId === retry.jobId &&
      this.store.get('job', retry.jobId, target.tenantId);
    const waitingOnRetry =
      target.status === 'waiting' && ['failed', 'interrupted'].includes(failedJob?.status);
    if (!waitingOnRetry && !['failed', 'blocked'].includes(target.status)) return true;
    const job =
      checkpoints.publish?.jobId &&
      this.store.get('job', checkpoints.publish.jobId, target.tenantId);
    if (
      checkpoints.publish?.status === 'completed' ||
      checkpoints.publish?.result?.appId ||
      checkpoints.publish?.result?.publicationId ||
      job?.result?.publicationId ||
      (job && (inFlight(job) || unresolvedUpload(job) || job.uploadAttempted)) ||
      (target.publicationKey &&
        this.store.get('publication', target.publicationKey, target.tenantId))
    )
      return true;
    return !!campaignTargetRollout(this.store, target.tenantId, target);
  }
  uploadGuard(tenant, job) {
    const { recipeId, updatesOnly } = job.payload;
    const blockingUpload = this.store
      .jobOverviewsForRecipe(tenant.id, recipeId)
      .find(
        (other) =>
          other.id !== job.id &&
          unresolvedUpload(other) &&
          uploadInCurrentDirectory(other, tenant) &&
          !!other.payload.updatesOnly === !!updatesOnly &&
          (other.uploadReconciliation?.state !== 'operator' ||
            (!!other.payload.buildId && other.payload.buildId === job.payload.buildId) ||
            (!!other.payload.publicationKey &&
              other.payload.publicationKey === job.payload.publicationKey)),
      );
    if (blockingUpload)
      throw lifecycleConflict(
        this.store,
        tenant.id,
        'UPLOAD_OPERATION_PENDING',
        'Waiting for Intune to confirm the earlier upload on this deployment line.',
        { job: blockingUpload },
      );
    this.guardAutomaticDelivery(tenant, job);
    if (!job.payload.automatic || job.payload.campaignId || job.payload.guidedId) return;
    if (this.store.get('subscription', tenant.id + ':' + recipeId)?.paused)
      throw deferredDelivery(
        'Automatic updates are paused. The upload will continue after they resume.',
      );
  }
  guardAutomaticDelivery(tenant, job) {
    if (!job.payload.automatic || job.payload.campaignId || job.payload.guidedId) return;
    const workflow = this.deliveryHold(
      tenant.id,
      job.payload.recipeId,
      job.payload.lifecycleOrder || job,
    );
    if (workflow)
      throw lifecycleConflict(
        this.store,
        tenant.id,
        'DEPLOYMENT_WORKFLOW_PENDING',
        'Automatic updates are on hold while this deployment workflow is open.',
        {
          job: workflow.jobId ? this.store.get('job', workflow.jobId, tenant.id) : undefined,
          details: {
            workflowId: workflow.id,
            campaignId: workflow.campaignId,
            status: workflow.status,
            operatorOwned: workflow.campaignId ? workflow.status === 'paused' : undefined,
          },
        },
      );
  }
  assertCurrentUploadRelease(tenantId, job, build) {
    const release = this.store.get('release', `${tenantId}:${job.payload.recipeId}`, tenantId),
      recipe = this.store.get('recipe', job.payload.recipeId, tenantId),
      sameVersion = !!release?.version && release.version === build.release?.version,
      // The installer can change without a new version number: at its source, or because the profile
      // now selects another one. An app that already has its content is finished as it is.
      replaced =
        sameVersion &&
        !job.result?.publicationId &&
        (installerReplaced(release, build) ||
          (!!recipe && !!build.recipe && recipeIdentity(recipe) !== recipeIdentity(build.recipe)));
    if (!sameVersion || replaced)
      throw Object.assign(
        Error(
          replaced
            ? 'The installer of this version changed at its source or in the application profile. This upload was skipped; the update policy decides about the new installer.'
            : 'Another version is now current for this application. Automation publishes that version instead of an older upload.',
        ),
        { status: 409, code: supersededUploadCode },
      );
  }
  recoverSupersededUpload(job, error) {
    this.store.put('job', {
      ...job,
      status: 'recovered',
      recoveryReason: 'superseded',
      recoveredAt: new Date(this.now()).toISOString(),
      finishedAt: new Date(this.now()).toISOString(),
      notBefore: undefined,
      error: error.message,
      code: error.code,
    });
  }
  publishedScripts(tenant, app, build, updatesOnly, proof = 'observe', publicationKey = undefined) {
    return confirmPublishedScripts(
      () =>
        this.graph.request(
          tenant,
          'https://graph.microsoft.com/beta/deviceAppManagement/mobileApps/' +
            encodeURIComponent(app.id),
        ),
      app,
      build,
      updatesOnly,
      proof,
      publicationKey,
    );
  }
  recordCommittedUpload(
    tenant,
    job,
    build,
    appId,
    contentVersion,
    previous = undefined,
    {
      validationDecision = undefined,
      linkOnly = false,
      linkedLate = false,
      publishedDetectionSha256 = undefined,
    } = {},
  ) {
    return this.store.transaction(() => {
      const sub = this.store.get('subscription', tenant.id + ':' + build.recipeId);
      const updatesOnly = !!(job.payload.updatesOnly ?? previous?.updatesOnly);
      const highest =
        linkedLate &&
        job.payload.automatic &&
        highestPublishedVersion(this.store, tenant, build.recipeId, updatesOnly);
      const obsolete =
        highest &&
        highest.appId !== appId &&
        compareVersions(build.release.version, highest.version) <= 0;
      if (obsolete)
        recordVersionSignal(this.store, highest, {
          updatesOnly,
          version: build.release.version,
          reason: 'obsolete-copy',
        });
      const publication =
        linkOnly && previous
          ? previous
          : this.store.put('publication', {
              ...previous,
              id: previous?.id || job.payload.publicationKey,
              tenantId: tenant.id,
              validationDecision:
                previous?.validationDecision || validationDecision || job.validationDecision,
              buildId: build.id,
              buildKey: build.buildKey,
              publishedDetectionSha256:
                publishedDetectionSha256 ?? previous?.publishedDetectionSha256,
              installContext: buildContext(build),
              recipeId: build.recipeId,
              directoryId: previous?.directoryId || job.payload.directoryId || tenant.directoryId,
              version: build.release.version,
              updatesOnly,
              automatic: !!(job.payload.automatic ?? previous?.automatic),
              configurationStatus: previous?.configurationStatus || 'pending',
              ...(linkOnly && previous?.configurationStatus !== 'completed'
                ? {
                    configurationStatus: 'failed',
                    configurationError:
                      'Intune confirmed this historical upload. Review and retry configuration from the publication.',
                    configurationRetry: { attempts: 0, state: 'operator' },
                  }
                : {}),
              ...(obsolete
                ? {
                    obsoleteCopy: true,
                    configurationStatus:
                      previous?.configurationStatus === 'completed' ? 'completed' : 'skipped',
                  }
                : {}),
              assignmentMode: job.payload.inheritance
                ? 'inherit'
                : previous?.assignmentMode || sub?.assignmentMode || 'rings',
              appId,
              contentVersion,
              createdAt: previous?.createdAt || new Date(this.now()).toISOString(),
            });
      this.store.put('job', {
        ...job,
        result: { ...job.result, appId, publicationId: publication.id },
        lifecycleWaitStartedAt: undefined,
        lifecycleAttentionStartedAt: undefined,
        lifecycleWaitKey: undefined,
        ...(linkOnly || obsolete
          ? {
              status: 'recovered',
              recoveryReason: 'uploadLinked',
              recoveredAt: new Date(this.now()).toISOString(),
              notBefore: undefined,
              error: undefined,
              uploadReconciliation: undefined,
            }
          : {}),
      });
      return publication;
    });
  }
  markUploadNotStarted(job) {
    const latest = this.store.get('job', job.id, job.tenantId);
    if (!unresolvedUpload(latest)) return latest;
    if (this.now() < uploadVisibilityDeadline(latest)) return latest;
    const recent = uploadAttemptTime(latest) >= this.now() - deliveryRecoveryAgeMs;
    const settled = this.store.put('job', {
      ...latest,
      uploadAttempted: false,
      uploadReconciliation: undefined,
      uploadAttemptedAt: undefined,
      deliveryRetry: recent ? latest.deliveryRetry : { attempts: 0, state: 'ineligible' },
      error: 'Intune confirmed there is no matching upload. The package can be retried.',
    });
    if (automaticProfileWork(settled) && settled.payload.buildId && recent) {
      const build = this.store.get('build', settled.payload.buildId, settled.tenantId);
      if (build?.recipeId === settled.payload.recipeId) {
        try {
          this.assertCurrentUploadRelease(settled.tenantId, settled, build);
          this.deferJob(settled, Error(settled.error), true);
        } catch (error) {
          if (error.code !== supersededUploadCode) throw error;
          this.recoverSupersededUpload(settled, error);
        }
      }
    }
    return this.store.get('job', job.id, job.tenantId);
  }
  scheduleUploadReconciliation(job, deadline) {
    const latest = this.store.get('job', job.id, job.tenantId);
    if (!unresolvedUpload(latest)) return;
    this.store.put('job', {
      ...latest,
      uploadReconciliation: {
        attempts: latest.uploadReconciliation?.attempts || 0,
        notBefore: new Date(deadline).toISOString(),
      },
    });
  }
  uploadNeedsOperator(job, error) {
    this.store.put('job', {
      ...job,
      error: `Upload needs operator review. ${error} Use Find upload to check Intune.`,
      uploadReconciliation: {
        ...job.uploadReconciliation,
        attempts: job.uploadReconciliation?.attempts || 0,
        state: 'operator',
        notBefore: undefined,
      },
    });
  }
  deferUploadDirectory(job) {
    const episode = job.uploadReconciliation;
    const now = this.now();
    const startedAt = episode?.directoryWaitStartedAt ?? now;
    const pausedAt =
      episode?.directoryPausedAt === undefined ? startedAt : (episode.directoryPausedAt ?? now);
    const deadline = Math.min(
      pausedAt + uploadDirectoryWaitMs - (episode?.directoryPausedMs ?? 0),
      startedAt + uploadDirectoryWaitMs + uploadThrottleLimitMs,
    );
    if (now >= deadline) {
      this.uploadNeedsOperator(
        job,
        'The original Intune directory was unavailable for seven days.',
      );
      return;
    }
    this.store.put('job', {
      ...job,
      uploadReconciliation: {
        ...job.uploadReconciliation,
        attempts: job.uploadReconciliation?.attempts || 0,
        directoryWaitStartedAt: startedAt,
        directoryPausedAt: pausedAt,
        notBefore: new Date(Math.min(now + guardRetryMs, deadline)).toISOString(),
        error: 'Waiting for the original Intune directory to reconnect.',
      },
    });
  }
  async reconcileUploads() {
    const candidates = this.store
      .prepare(
        `SELECT id, tenant, body FROM records
       WHERE ${unresolvedPublishRows}
       AND json_extract(body,'$.uploadReconciliation.state') IS NOT 'operator'
       AND coalesce(json_extract(body,'$.uploadReconciliation.notBefore'),'') <= ?
       ORDER BY json_extract(body,'$.uploadReconciliation.notBefore'), rowid LIMIT 3`,
      )
      .all(new Date(this.now()).toISOString());
    const historical = new Set(this.historicalUploadIds);
    this.historicalUploadIds = [];
    const listings = new Map();
    const jobs = [
      ...[...historical].map((id) => this.store.get('job', id)),
      ...candidates
        .filter((row) => !historical.has(row.id))
        .map((row) => this.store.decode('job', row)),
    ];
    for (const job of jobs) {
      if (!unresolvedUpload(job) || this.uploadRecoveryRunning.has(job.id)) continue;
      const tenant = this.store.get('tenant', job.tenantId);
      if (uploadConnectionUnavailable(tenant) || !uploadInCurrentDirectory(job, tenant)) {
        this.deferUploadDirectory(job);
        continue;
      }
      const readAttemptAt = this.now();
      const priorRead = job.uploadReconciliation;
      const directoryEpisode = priorRead?.directoryWaitStartedAt;
      const reconnect =
        priorRead?.directoryPausedAt === undefined ? directoryEpisode : priorRead.directoryPausedAt;
      const needsFreshRead = reconnect != null || priorRead?.resumeReadPending === true;
      const resumedPause = reconnect == null ? 0 : Math.max(0, readAttemptAt - reconnect);
      const directoryPausedMs = (priorRead?.directoryPausedMs ?? 0) + resumedPause;
      const episodeDeadline =
        directoryEpisode === undefined
          ? Infinity
          : directoryEpisode + uploadDirectoryWaitMs + uploadThrottleLimitMs;
      const readWaitStartedAt =
        (priorRead?.readWaitStartedAt ?? priorRead?.throttleStartedAt ?? readAttemptAt) +
        ((priorRead?.readWaitStartedAt ?? priorRead?.throttleStartedAt) === undefined
          ? 0
          : resumedPause);
      if (
        readAttemptAt >= episodeDeadline ||
        (!needsFreshRead && readAttemptAt >= readWaitStartedAt + uploadThrottleLimitMs)
      ) {
        this.uploadNeedsOperator(job, 'Automatic reads could not confirm the upload for 24 hours.');
        continue;
      }
      if (!job.payload?.publicationKey) {
        this.uploadNeedsOperator(job, 'The upload has no recorded publication marker.');
        continue;
      }
      const previous = this.store.get('publication', job.payload.publicationKey, job.tenantId);
      const deadline = uploadVisibilityDeadline(job);
      const recent = uploadAttemptTime(job) >= this.now() - deliveryRecoveryAgeMs;
      const directoryUnavailable = () => {
        const current = this.store.get('tenant', tenant.id);
        return uploadConnectionUnavailable(current) || current.directoryId !== tenant.directoryId;
      };
      this.uploadRecoveryRunning.add(job.id);
      let failure,
        readProgress = 0;
      try {
        this.store.put('job', {
          ...job,
          uploadReconciliation: {
            ...priorRead,
            directoryPausedAt: directoryEpisode === undefined ? undefined : null,
            directoryPausedMs: directoryEpisode === undefined ? undefined : directoryPausedMs,
            throttleStartedAt: undefined,
            readWaitStartedAt,
            resumeReadPending: needsFreshRead || undefined,
          },
        });
        const matches = await findUploadMatches(
          this.graph,
          tenant,
          job,
          historical.has(job.id) ? listings : undefined,
        );
        if (!matches.length) readProgress = 1;
        if (directoryUnavailable())
          throw deferredDelivery('Waiting for the original Intune directory to reconnect.');
        if (!unresolvedUpload(this.store.get('job', job.id, job.tenantId))) continue;
        if (!matches.length && deadline <= this.now()) {
          if (!previous) this.markUploadNotStarted(job);
          else if (previous.appId && !previous.deletedAt) {
            readProgress = 0;
            try {
              await this.graph.request(
                tenant,
                uploadAppPath + '/' + encodeURIComponent(previous.appId),
              );
              readProgress = 2;
            } catch (error) {
              if (error.status !== 404) throw error;
              const latest = this.store.get('job', job.id, tenant.id);
              if (
                unresolvedUpload(latest) &&
                this.store.get('tenant', tenant.id)?.directoryId === tenant.directoryId
              )
                this.store.put('job', {
                  ...latest,
                  result: { appId: previous.appId, publicationId: previous.id },
                  uploadReconciliation: undefined,
                  error:
                    'The recorded Intune app is missing. Review its publication before uploading this package again.',
                });
            }
          }
          continue;
        }
        if (matches.length === 1) {
          const path = uploadAppPath + '/' + encodeURIComponent(matches[0].id);
          const app = await this.graph.request(tenant, path);
          if (!matchesPublication(app.notes, job.payload.publicationKey)) continue;
          readProgress = 2;
          if (committedUpload(app)) {
            const latest = this.store.get('job', job.id, job.tenantId);
            if (!unresolvedUpload(latest)) continue;
            if (directoryUnavailable())
              throw deferredDelivery('Waiting for the original Intune directory to reconnect.');
            const linkedPublication = this.store.get(
              'publication',
              job.payload.publicationKey,
              job.tenantId,
            );
            if (
              linkedPublication &&
              (linkedPublication.deletedAt || linkedPublication.appId !== matches[0].id)
            )
              throw Error('The matching Intune app differs from the recorded publication.');
            const build =
              job.payload.buildId && this.store.get('build', job.payload.buildId, tenant.id);
            if (!build || build.recipeId !== job.payload.recipeId)
              throw Error('The matching upload exists, but its build record is unavailable.');
            const publishedDetectionSha256 = await this.publishedScripts(
              tenant,
              app,
              build,
              !!(job.payload.updatesOnly ?? linkedPublication?.updatesOnly),
              job.uploadedDetectionTransport || 'recover',
              job.payload.publicationKey,
            );
            const current = this.store.get('job', job.id, tenant.id);
            if (
              current?.updatedAt !== latest.updatedAt ||
              !unresolvedUpload(current) ||
              directoryUnavailable()
            )
              continue;
            if (recent) this.assertInstallationContext('publish', tenant.id, job.payload);
            assertCreatedContext(app, buildContext(build));
            const publication = this.recordCommittedUpload(
              tenant,
              latest,
              build,
              matches[0].id,
              app.committedContentVersion,
              linkedPublication,
              { linkOnly: !recent, linkedLate: true, publishedDetectionSha256 },
            );
            if (recent && !publication.obsoleteCopy)
              this.store.put('job', {
                ...this.store.get('job', job.id, tenant.id),
                status: 'queued',
                notBefore: undefined,
                startedAt: undefined,
                finishedAt: undefined,
                error: undefined,
                uploadReconciliation: undefined,
              });
            this.store.audit('worker', tenant.id, 'publication.reconciled', {
              jobId: job.id,
              appId: app.id,
            });
            continue;
          }
          const eligible = (remote) =>
            matchesPublication(remote.notes, job.payload.publicationKey) &&
            !committedUpload(remote) &&
            remote.isAssigned !== true &&
            Date.parse(remote.createdDateTime) <= this.now() - uploadVisibilityMs;
          if (!previous && recent && eligible(app) && deadline <= this.now()) {
            readProgress = 0;
            if ((await this.graph.list(tenant, path + '/assignments')).length) {
              readProgress = 3;
              continue;
            }
            try {
              await this.graph.request(tenant, path, 'DELETE', undefined, {
                beforeWrite: async () => {
                  const assertCurrent = () => {
                    const current = this.store.get('job', job.id, tenant.id);
                    if (
                      !unresolvedUpload(current) ||
                      uploadAttemptTime(current) < this.now() - deliveryRecoveryAgeMs ||
                      directoryUnavailable() ||
                      this.store.get('publication', job.payload.publicationKey, tenant.id)
                    )
                      throw deferredDelivery(
                        'The upload changed while its cleanup was being verified.',
                      );
                    this.checkJobWrite(tenant, current);
                  };
                  assertCurrent();
                  const live = await this.graph.request(tenant, path);
                  if (
                    !eligible(live) ||
                    (await this.graph.list(tenant, path + '/assignments')).length
                  )
                    throw deferredDelivery(
                      'Intune changed the upload while its cleanup was being verified.',
                    );
                  assertCurrent();
                },
              });
            } catch (error) {
              if (error.status !== 404) throw error;
            }
            const remaining = await verifyWithBackoff(
              () => findUploadMatches(this.graph, tenant, job),
              (rows) => rows.length === 0,
              this.verifyOptions,
            );
            if (!remaining.length) {
              this.markUploadNotStarted(job);
              continue;
            }
          }
        }
      } catch (error) {
        failure = error;
      } finally {
        this.uploadRecoveryRunning.delete(job.id);
        const latest = this.store.get('job', job.id, job.tenantId);
        if (unresolvedUpload(latest)) {
          if (directoryUnavailable()) {
            this.deferUploadDirectory(latest);
            continue;
          }
          const status = failure?.status ?? failure?.httpStatus;
          const throttled =
            [429, 503].includes(status) || failure?.code === 'GRAPH_THROTTLE_TIMEOUT';
          const previousProgress = latest.uploadReconciliation?.readProgress || 0;
          const advanced = !failure && readProgress > previousProgress;
          // An empty listing before the visibility deadline cannot establish that
          // the upload is absent. A verified app detail can end the episode.
          const conclusive = !failure && readProgress >= 2;
          const readDeadline = Math.min(
            advanced ? Infinity : readWaitStartedAt + uploadThrottleLimitMs,
            conclusive ? Infinity : episodeDeadline,
          );
          const waiting = deadline > this.now() || isDeliveryDeferred(failure) || throttled;
          const attempts = (latest.uploadReconciliation?.attempts || 0) + Number(!waiting);
          const detail = failure ? cleanupText(failure.message) : undefined;
          if (this.now() >= readDeadline || attempts > maxDeliveryRetries) {
            this.uploadNeedsOperator(
              { ...latest, uploadReconciliation: { ...latest.uploadReconciliation, attempts } },
              this.now() >= readDeadline
                ? 'Automatic reads could not confirm the upload for 24 hours.'
                : detail || 'Automatic checks could not confirm the upload.',
            );
            continue;
          }
          const next =
            this.now() + (waiting ? guardRetryMs : deliveryRetryDelay(attempts, this.random));
          this.store.put('job', {
            ...latest,
            uploadReconciliation: {
              ...latest.uploadReconciliation,
              attempts,
              directoryWaitStartedAt: conclusive ? undefined : directoryEpisode,
              directoryPausedAt: conclusive || directoryEpisode === undefined ? undefined : null,
              directoryPausedMs:
                conclusive || directoryEpisode === undefined ? undefined : directoryPausedMs,
              readWaitStartedAt: advanced ? undefined : readWaitStartedAt,
              readProgress: advanced ? readProgress : previousProgress,
              throttleStartedAt: undefined,
              resumeReadPending: undefined,
              notBefore: new Date(
                Math.min(readDeadline, deadline > this.now() ? Math.min(next, deadline) : next),
              ).toISOString(),
              error: detail,
            },
          });
        }
      }
    }
  }
  retryPreWriteJobs() {
    const candidates = this.store
      .prepare(
        `SELECT original.id, original.tenant, original.body FROM records AS original
       WHERE original.kind='job' AND json_extract(original.body,'$.status') IN ('failed','interrupted')
       AND (json_extract(original.body,'$.deliveryRetry') IS NULL
            OR (json_extract(original.body,'$.kind')='publish'
                AND json_extract(original.body,'$.deliveryRetry.attempts')=0
                AND json_extract(original.body,'$.deliveryRetry.state') IS NULL))
       AND coalesce(json_extract(original.body,'$.finishedAt'),json_extract(original.body,'$.startedAt'),
                    json_extract(original.body,'$.createdAt'),json_extract(original.body,'$.updatedAt')) >= ?
       AND (json_extract(original.body,'$.kind') IN ('handover','retire')
            OR (json_extract(original.body,'$.kind')='publish' AND json_extract(original.body,'$.uploadAttempted')=0
                AND json_extract(original.body,'$.payload.automatic')=1))
       AND NOT EXISTS (
         SELECT 1 FROM records AS pending
          WHERE pending.kind='job' AND pending.tenant=original.tenant
            AND json_extract(pending.body,'$.payload.retryOf')=original.id
            AND json_extract(pending.body,'$.status') IN ('queued','running')
       )
       ORDER BY original.rowid LIMIT 12`,
      )
      .all(new Date(this.now() - deliveryRecoveryAgeMs).toISOString());
    const retryStatus = this.store.prepare(
      `SELECT json_extract(body,'$.status') AS status FROM records
       WHERE kind='job' AND tenant=? AND json_extract(body,'$.payload.retryOf')=?
         AND json_extract(body,'$.status') IN ('queued','running','succeeded')
       ORDER BY json_extract(body,'$.status')='succeeded' DESC LIMIT 1`,
    );
    for (const row of candidates) {
      const job = this.store.decode('job', row);
      const skip = () =>
        this.store.put('job', { ...job, deliveryRetry: { attempts: 0, state: 'ineligible' } });
      if (
        !job.payload?.recipeId ||
        jobRetryWorkflow(job) ||
        job.payload.sweep ||
        unstartedLifecycleUpload(job) ||
        (job.kind === 'publish' && uploadAttemptTime(job) < this.now() - deliveryRecoveryAgeMs)
      ) {
        skip();
        continue;
      }
      const error = Object.assign(Error(job.error || 'Retrying previously interrupted delivery.'), {
        code: job.code,
      });
      if (job.kind === 'publish') {
        if (!automaticProfileWork(job) || permanentPreWritePublishError(error)) {
          skip();
          continue;
        }
        const policy = this.store.get('subscription', job.tenantId + ':' + job.payload.recipeId);
        const build =
          job.payload.buildId && this.store.get('build', job.payload.buildId, job.tenantId);
        if (!policy?.enabled || !policy.autoPublish || !build || build.artifactsDeletedAt) {
          skip();
          continue;
        }
        try {
          this.assertCurrentUploadRelease(job.tenantId, job, build);
        } catch (error) {
          if (error.code !== supersededUploadCode) throw error;
          this.recoverSupersededUpload(job, error);
          continue;
        }
      } else if (!(
        job.status === 'interrupted' ||
        transientDeliveryError(error) ||
        isDeliveryDeferred(error)
      )) {
        skip();
        continue;
      }
      const retry = retryStatus.get(job.tenantId, job.id);
      if (retry?.status === 'succeeded') skip();
      else if (!retry) this.deferJob(job, error, true);
    }
  }
  // Nothing reached Intune, so the same package can be queued again under the current automation policy.
  /** @param {JobOrigin} origin */
  automaticPublishRetry(tenant, job, origin) {
    this.assertInstallationContext('publish', tenant.id, job.payload);
    const conflict = (message, code = undefined) => {
      throw Object.assign(Error(message), { status: 409, ...(code ? { code } : {}) });
    };
    if (
      job.kind !== 'publish' ||
      job.uploadAttempted !== false ||
      !job.payload.automatic ||
      job.payload.campaignId ||
      job.payload.replacement ||
      job.payload.guidedId ||
      !['failed', 'interrupted'].includes(job.status)
    )
      conflict('Only an automatic upload that did not start can be retried.');
    const recipeId = job.payload.recipeId,
      sub = this.store.all('subscription', tenant.id).find((s) => s.recipeId === recipeId);
    if (!tenant.directoryId || !sub?.enabled || !sub.autoPublish)
      conflict(
        'Automatic publishing is off for this application. Publish the package from Built packages instead.',
      );
    const build = this.store.get('build', job.payload.buildId, tenant.id);
    if (!build || build.recipeId !== recipeId)
      conflict(
        'The package for this upload is unavailable. Automation publishes the next discovered version.',
      );
    this.storage?.requireAvailable(build);
    this.assertCurrentUploadRelease(tenant.id, job, build);
    if (
      this.store
        .all('job', tenant.id)
        .some(
          (j) =>
            j.kind === 'publish' &&
            j.payload?.recipeId === recipeId &&
            ['queued', 'running'].includes(j.status),
        )
    )
      conflict(
        'An upload for this application is already queued or running.',
        'AUTOMATIC_PUBLISH_PENDING',
      );
    const purposes = this.purposes(tenant, recipeId),
      updatesOnly = !!job.payload.updatesOnly;
    if (!purposes.includes(updatesOnly))
      conflict('This deployment purpose is no longer included in the update policy.');
    if (
      this.store
        .all('job', tenant.id)
        .some(
          (j) =>
            unresolvedUpload(j) &&
            uploadInCurrentDirectory(j, tenant) &&
            j.payload.buildId === build.id &&
            !!j.payload.updatesOnly === updatesOnly,
        )
    )
      conflict(
        'An earlier upload of this package is unresolved. Find that upload in Intune before retrying.',
      );
    return this.enqueue(
      'publish',
      tenant.id,
      {
        recipeId,
        buildId: build.id,
        updatesOnly,
        publicationKey: job.payload.publicationKey || randomUUID(),
        automatic: true,
        retryOf: job.id,
      },
      origin,
    );
  }
  // Assignment follow-ups shared by verified and reconciled uploads, so recovery keeps the automation policy.
  /** @param {JobOrigin} origin */
  publicationFollowUps(tenant, job, publication, origin) {
    assertJobOrigin(origin);
    if (publication.obsoleteCopy) return {};
    assertPublicationInstallerVersion(this.store, publication);
    const result = {},
      inherited = this.assignmentInheritance?.enqueue(job, publication, origin);
    if (inherited) result.assignmentJobId = inherited.id;
    if (job.payload.inheritance) return result;
    const sub = this.store
      .all('subscription', tenant.id)
      .find((s) => s.recipeId === publication.recipeId);
    if (
      job.payload.automatic &&
      !job.payload.campaignId &&
      sub?.enabled &&
      sub.autoPublish &&
      sub.assignmentMode === 'direct' &&
      sub.directAssignment
    ) {
      const assignment = { ...sub.directAssignment, intent: 'required' };
      this.deployment.checkDirect(
        this.store.get('publication', publication.id, tenant.id),
        assignment,
      );
      if (
        !this.store
          .all('job', tenant.id)
          .some(
            (j) =>
              j.kind === 'assign' &&
              j.payload.automatic &&
              !j.payload.inheritance &&
              j.payload.publicationId === publication.id,
          )
      )
        this.enqueue(
          'assign',
          tenant.id,
          {
            recipeId: publication.recipeId,
            publicationId: publication.id,
            assignment,
            automatic: true,
            directoryId: job.payload.directoryId || publication.directoryId || tenant.directoryId,
            writePolicy: job.payload.writePolicy,
          },
          origin,
        );
    }
    return result;
  }
  completeAutomaticUpdate(job, publications, result = {}, followUps = undefined) {
    const finishedAt = new Date(this.now()).toISOString();
    const [publication] = publications;
    const publicationOutcome = (current) => ({
      ...result,
      alreadyUpToDate: true,
      version: current.version,
      appId: current.appId,
      publicationId: current.id,
    });
    const outcome = publicationOutcome(publication);
    const completed =
      job.kind === 'discover'
        ? this.attempts.completeDiscoverJob(job, outcome, finishedAt)
        : this.attempts.completeAttempt(job, outcome, finishedAt, followUps);
    if (!completed) return;
    this.recoverRetries(job);
    this.store.audit('worker', job.tenantId, `${job.kind}.succeeded`, {
      jobId: job.id,
      recipeId: job.payload.recipeId,
      alreadyUpToDate: true,
      publicationId: publication.id,
    });
    this.reconcileCurrentPublications(job, publications, completed.result, finishedAt);
  }
  reconcileCurrentPublications(
    job,
    publications,
    result = {},
    finishedAt = new Date(this.now()).toISOString(),
  ) {
    for (const current of publications)
      this.reconcileCurrentPublication(
        job,
        current,
        {
          ...result,
          alreadyUpToDate: true,
          version: current.version,
          appId: current.appId,
          publicationId: current.id,
        },
        finishedAt,
      );
  }
  reconcileCurrentPublication(job, publication, outcome, finishedAt) {
    this.recoverLifecycleUploads(job, publication);
    // Retain the original failure, but resolve duplicate-only alerts after live verification.
    for (const old of this.store.all('job', job.tenantId)) {
      if (
        old.status !== 'failed' ||
        old.kind !== 'publish' ||
        !old.payload.automatic ||
        old.payload.campaignId ||
        old.payload.recipeId !== job.payload.recipeId ||
        old.payload.updatesOnly !== publication.updatesOnly ||
        old.uploadAttempted !== false ||
        old.error !==
          'This version already exists in Intune. Review Deployments before creating another publication.'
      )
        continue;
      const build = this.store.get('build', old.payload.buildId, job.tenantId);
      const publishedBuild = this.store.get('build', publication.buildId, job.tenantId);
      if (
        build?.release?.version !== publication.version ||
        !build.recipe ||
        !publishedBuild?.recipe ||
        recipeIdentity(build.recipe) !== recipeIdentity(publishedBuild.recipe)
      )
        continue;
      this.store.put('job', {
        ...old,
        status: 'recovered',
        recoveredBy: job.id,
        recoveredAt: finishedAt,
        recoveryReason: 'alreadyUpToDate',
        result: outcome,
      });
      this.store.audit('worker', job.tenantId, 'publish.recovered', {
        jobId: old.id,
        recoveredBy: job.id,
        publicationId: publication.id,
        reason: 'alreadyUpToDate',
      });
    }
  }
  recoverLifecycleUploads(job, publication) {
    const tenant = this.store.get('tenant', job.tenantId);
    for (const old of this.store.jobOverviewsForRecipe(job.tenantId, job.payload.recipeId)) {
      if (
        !unstartedLifecycleUpload(old) ||
        !uploadInCurrentDirectory(old, tenant) ||
        !!old.payload.updatesOnly !== !!publication.updatesOnly ||
        this.store.get('build', old.payload.buildId, job.tenantId)?.release?.version !==
          publication.version
      )
        continue;
      const current = this.store.get('job', old.id, job.tenantId);
      if (!unstartedLifecycleUpload(current)) continue;
      const finishedAt = new Date(this.now()).toISOString();
      this.store.put('job', {
        ...current,
        status: 'recovered',
        recoveredBy: job.id,
        recoveredAt: finishedAt,
        recoveryReason: 'alreadyUpToDate',
        result: {
          publicationId: publication.id,
          appId: publication.appId,
          version: publication.version,
        },
      });
      this.store.audit('worker', job.tenantId, 'publish.recovered', {
        jobId: old.id,
        recoveredBy: job.id,
        publicationId: publication.id,
        reason: 'lifecycleConflict',
      });
    }
  }
  // Which deployments a new version is uploaded to. Inheritance answers it from its reviewed sources;
  // otherwise the policy's own rule answers it, so both paths reach every deployment the application has.
  purposes(tenant, recipeId) {
    // A patch only updates installations, so it never becomes an installation app.
    if (
      isPatchRecipe(this.store.get('recipe', recipeId, tenant.id)) ||
      this.store.get('release', `${tenant.id}:${recipeId}`, tenant.id)?.type === 'msp'
    )
      return [true];
    if (this.assignmentInheritance) return this.assignmentInheritance.purposes(tenant, recipeId);
    return uploadPurposes(
      this.store.all('subscription', tenant.id).find((s) => s.recipeId === recipeId),
      this.store
        .all('publication', tenant.id)
        .filter((p) => p.recipeId === recipeId && publicationInDirectory(tenant, p)),
    );
  }
  // A deployment whose current version is already in Intune without its assignments gets them now, and
  // one that has them but was never handed over moves its ESP membership and supersedence now.
  /** @param {JobOrigin} origin */
  catchUpAssignments(tenant, recipe, targets, origin) {
    return targets
      .filter(
        (t) =>
          t.published &&
          (!t.published.configurationStatus || t.published.configurationStatus === 'completed'),
      )
      .filter((t) => {
        try {
          assertPublicationInstallerVersion(this.store, t.published);
          return true;
        } catch {
          return false;
        }
      })
      .map((t) => {
        try {
          return (
            this.assignmentInheritance?.catchUp(tenant, recipe.id, t.published, origin) ||
            this.assignmentInheritance?.catchUpHandover(tenant, recipe.id, t.published, origin)
          );
        } catch (error) {
          this.logTickFailure('assignments.catch-up.failed', error, {
            tenantId: tenant.id,
            recipeId: recipe.id,
            publicationId: t.published.id,
          });
          return null;
        }
      })
      .filter(Boolean)
      .map((j) => j.id);
  }
  async automaticTargets(tenant, recipe, release) {
    this.assertInstallationContext('publish', tenant.id, { recipeId: recipe.id, recipe });
    const targets = [];
    for (const updatesOnly of this.purposes(tenant, recipe.id))
      targets.push({
        updatesOnly,
        published: await this.inventory?.publishedRelease?.(tenant, recipe, release, updatesOnly),
      });
    return targets;
  }
  sourceVersionRegressed(tenant, recipeId, version) {
    const regressed = new Set();
    if (!version || !tenant.directoryId) return regressed;
    for (const updatesOnly of this.purposes(tenant, recipeId)) {
      const highest = highestPublishedVersion(this.store, tenant, recipeId, updatesOnly);
      const obsoleteId = versionSignalId(tenant.id, recipeId, updatesOnly, 'obsolete-copy');
      const obsolete = this.store.get('deliveryVersionSignal', obsoleteId, tenant.id);
      if (
        obsolete &&
        (this.store.get('publication', obsolete.sourceId, tenant.id)?.deletedAt ||
          (highest &&
            highest.id !== obsolete.sourceId &&
            compareVersions(highest.version, obsolete.sourceVersion) > 0))
      )
        this.store.remove('deliveryVersionSignal', obsoleteId);
      if (highest && compareVersions(version, highest.version) < 0) {
        recordVersionSignal(this.store, highest, {
          updatesOnly,
          version,
          reason: 'vendor-regression',
        });
        regressed.add(updatesOnly);
      } else {
        const id = versionSignalId(tenant.id, recipeId, updatesOnly, 'vendor-regression');
        if (this.store.get('deliveryVersionSignal', id, tenant.id))
          this.store.remove('deliveryVersionSignal', id);
      }
    }
    return regressed;
  }
  /** @param {JobOrigin} origin */
  queueAutomaticUploads(tenant, recipe, build, targets, origin) {
    // A build from an earlier release with reserved script text is stale; readiness asks for an edit.
    if (
      recipeTemplateTextIssues(build.recipe).length ||
      releaseTemplateTextIssues(build.release).length
    )
      return [];
    assertInstallerVersion(this.store.get('build', build.id, tenant.id) || build);
    this.assertInstallationContext('publish', tenant.id, {
      recipeId: recipe.id,
      recipe,
      buildId: build.id,
    });
    const sub = this.store.all('subscription', tenant.id).find((s) => s.recipeId === recipe.id);
    if (!sub?.enabled || !sub.autoBuild || !sub.autoPublish || sub.paused) return [];
    const queued = [];
    for (const { updatesOnly, published } of targets) {
      if (published) continue;
      const highest = highestPublishedVersion(this.store, tenant, recipe.id, updatesOnly);
      if (highest && compareVersions(build.release?.version, highest.version) < 0) continue;
      // Customer + profile + purpose identifies the deployment line. Separate build provenance
      // records can name the same package; uncertain uploads still need reconciliation.
      if (
        this.store.all('job', tenant.id).some((j) => {
          if (
            j.kind !== 'publish' ||
            !!j.payload.updatesOnly !== updatesOnly ||
            (unresolvedUpload(j) && !uploadInCurrentDirectory(j, tenant))
          )
            return false;
          if (
            j.status === 'cancelled' ||
            (j.status === 'failed' && j.code === 'INHERITANCE_VERSION_NOT_NEWER')
          ) {
            if (j.payload.recipeId !== recipe.id) return false;
            const skip = obsoleteInheritanceCopy(j, this.store);
            if (skip) {
              const ctx = j.payload.inheritance;
              const sourceId =
                sub.inheritanceSources?.[updatesOnly ? 'update' : 'install'] ||
                sub.inheritFromPublicationId;
              return (
                sub.assignmentMode === 'inherit' &&
                ctx.directoryId === tenant.directoryId &&
                ctx.companionSourceId ===
                  (updatesOnly ? sub.updateCompanion?.sourcePublicationId : undefined) &&
                sub.inheritancePolicyId === ctx.policyId &&
                sourceId === ctx.sourcePublicationId &&
                skip.version === build.release.version &&
                this.store.get('publication', sourceId, tenant.id)?.version === skip.sourceVersion
              );
            }
            if (j.status === 'cancelled') return false;
          }
          if (!(
            inFlight(j) ||
            unresolvedUpload(j) ||
            j.status === 'succeeded' ||
            (j.payload.automatic && finishedFailure(j) && !unstartedLifecycleUpload(j))
          ))
            return false;
          if (j.payload.buildId === build.id) return true;
          if (
            !j.payload.buildId ||
            !build.buildKey ||
            !build.release?.version ||
            j.payload.recipeId !== recipe.id
          )
            return false;
          const prior = this.store.get('build', j.payload.buildId, tenant.id);
          return (
            prior?.recipeId === recipe.id &&
            prior.release?.version === build.release.version &&
            prior.buildKey === build.buildKey
          );
        })
      )
        continue;
      queued.push(
        this.enqueue(
          'publish',
          tenant.id,
          {
            recipeId: recipe.id,
            buildId: build.id,
            directoryId: tenant.directoryId,
            updatesOnly,
            publicationKey: randomUUID(),
            automatic: true,
          },
          origin,
        ),
      );
    }
    return queued;
  }
  stop() {
    this.stopping = true;
    for (const controller of this.vendorAttempts.values()) controller.abort();
    this.remediations?.stop();
  }
  async waitForBackground() {
    await Promise.all(this.backgroundWork);
  }
  logTickFailure(action, error, details = {}, actor = 'scheduler') {
    const message = String(error?.message || error)
      .replace(/(Bearer\s+)\S+/gi, '$1[redacted]')
      .slice(0, 500);
    console.error(action, message);
    const now = this.now();
    const last = this.tickFailureAudits.get(action);
    if (last?.message === message && now - last.at < repeatedTickFailureAuditMs) return;
    try {
      this.store.audit(actor, '', action, { error: message, ...details });
      this.tickFailureAudits.set(action, { message, at: now });
    } catch {
      // Console logging still records the failure if the store is unavailable.
    }
  }
  async runSubsystem(action, run, actor = 'scheduler') {
    if (this.stopping) return;
    try {
      await run();
      this.tickFailureAudits.delete(action);
    } catch (error) {
      this.logTickFailure(action, error, {}, actor);
    }
  }
  backgroundTick(action, run) {
    if (this.stopping) return;
    const task = Promise.resolve()
      .then(() => {
        if (!this.stopping) return run();
      })
      .then(() => this.tickFailureAudits.delete(action))
      .catch((error) => this.logTickFailure(action, error));
    this.trackBackground(task);
  }
  trackBackground(task) {
    this.backgroundWork.add(task);
    void task.then(() => this.backgroundWork.delete(task));
  }
  /** @param {import('./background-activity.js').WorkerActivity['activityId']} activityId */
  startActivity(activityId) {
    return { activityId, startedAt: new Date(this.now()).toISOString() };
  }
  assertRuntimeServices() {
    const required = [
      'statusAutomation.tick',
      'riskInsight.tick',
      'notifications.tick',
      'credentialExpiry.tick',
      'maintenance.automaticDatabase',
      'maintenance.automatic',
      'desiredConfiguration.tick',
      'deviceReporting.schedule',
      'deviceReporting.recover',
      'healthGates.scheduleReports',
      'transitions.tick',
      'automationApi.tick',
      'customerReports.tick',
      'remediations.tick',
      'updateHealth.tick',
      'updateHealthFixes.tick',
      'contentRefresh.tick',
      'contentRefreshPolicy.tick',
      'assignmentSweep.tick',
      'contentRefreshRevisions.tick',
      'vmValidation.tick',
      'vmValidation.recover',
      'retentionRecovery.schedule',
      'customSources.cleanup',
      'storage.automatic',
      'mspManagement.tick',
      'mspBulk.tick',
      'guidedDeployment.tick',
      'assignmentInheritance.healHandoverOperations',
      'assignmentInheritance.heal',
      'packageRevisions.recovery.tick',
      'softwareDiscovery.schedule',
      'deployment.assign',
      'inventory.publication',
      'inventory.publishedRelease',
      'catalogue.discover',
      'github.discover',
      'vendor.discover',
      'customSources.discover',
      'packageRevisions.run',
      'packageRevisionBaseGuard',
      'platformUpdates.refreshMonitorGrants',
    ];
    for (const path of required) {
      const member = path.split('.').reduce((target, key) => target?.[key], this);
      if (typeof member !== 'function') throw Error(`Missing worker service: ${path}`);
    }
  }
  async controlTick() {
    if (this.stopping || this.controlBusy || this.storage?.locked) return;
    this.controlBusy = true;
    this.controlActivity = this.startActivity('desired-configuration');
    // Status collection runs on its own guard, so slow Graph reads never hold up rings or notifications.
    this.backgroundTick('status.automation.failed', () => this.statusAutomation?.tick());
    // Public risk feeds are read on their own schedule; a slow or unreachable feed never delays deployments.
    this.backgroundTick('risk.refresh.failed', () => this.riskInsight?.tick());
    this.backgroundTick('notifications.tick.failed', () => this.notifications?.tick());
    this.backgroundTick('credentials.expiry.failed', () =>
      this.credentialExpiry?.tick(this.notifications),
    );
    this.backgroundTick('database.maintenance.failed', () =>
      this.maintenance?.automaticDatabase?.(this.notifications),
    );
    try {
      await this.runSubsystem('desired.configuration.tick.failed', () =>
        this.desiredConfiguration?.tick(),
      );
      this.controlActivity = this.startActivity('device-reports');
      await this.runSubsystem('device.reporting.schedule.failed', () =>
        this.deviceReporting?.schedule(),
      );
      await this.runSubsystem('health.gates.schedule.failed', () =>
        this.healthGates?.scheduleReports(),
      );
      this.controlActivity = this.startActivity('rollouts');
      await this.runSubsystem('rollout.tick.failed', () => this.rings());
      this.controlActivity = this.startActivity('version-transitions');
      await this.runSubsystem('version.transition.tick.failed', () => this.transitions?.tick());
      this.controlActivity = this.startActivity('automation-jobs');
      await this.runSubsystem('automation.tick.failed', () => this.automationApi?.tick());
      this.controlActivity = this.startActivity('customer-reports');
      await this.runSubsystem('customer.reports.tick.failed', () => this.customerReports?.tick());
      this.controlActivity = this.startActivity('update-health-script');
      await this.runSubsystem('remediation.tick.failed', () => this.remediations?.tick());
      this.controlActivity = this.startActivity('update-health');
      await this.runSubsystem('updateHealth.tick.failed', () => this.updateHealth?.tick());
      this.controlActivity = this.startActivity('detection-fixes');
      await this.runSubsystem('updateHealth.fix.tick.failed', () => this.updateHealthFixes?.tick());
      this.controlActivity = this.startActivity('published-content');
      await this.runSubsystem('content.refresh.tick.failed', () => this.contentRefresh?.tick());
      this.controlActivity = this.startActivity('content-refresh-policy');
      await this.runSubsystem('content.refresh.policy.failed', () =>
        this.contentRefreshPolicy?.tick(),
      );
      this.backgroundTick('assignments.sweep.failed', () => this.assignmentSweep?.tick());
      this.controlActivity = this.startActivity('package-revisions');
      await this.runSubsystem('content.refresh.revisions.failed', () =>
        this.contentRefreshRevisions?.tick(),
      );
    } finally {
      this.controlBusy = false;
      this.controlActivity = null;
    }
  }
  startControlWork() {
    if (!this.controlBusy && !this.maintenance?.waitingForControl)
      this.trackBackground(
        this.controlTick().catch((error) => this.logTickFailure('control.failed', error)),
      );
  }
  async tick() {
    if (this.stopping || this.platformUpdates?.locked) return;
    // VM validation has its own single-flight guard and deadlines, even during folder scans.
    const validate = () =>
      this.runSubsystem('vm.validation.tick.failed', () => this.vmValidation?.tick());
    if (this.maintenance?.running) return validate();
    if (this.tickBusy || this.busy) {
      this.startControlWork();
      const validation = validate();
      if (this.dispatchUntil > this.now())
        await this.runSubsystem('job.dispatch.failed', () => this.fillQueue());
      return validation;
    }
    this.tickBusy = true;
    try {
      const validation = validate();
      // Give due folder cleanup the idle slot before starting another control cycle.
      if (this.maintenance) {
        this.queueActivity = this.startActivity('retention-maintenance');
        await this.runSubsystem('maintenance.automatic.failed', () => this.maintenance.automatic());
        if (
          this.stopping ||
          this.platformUpdates?.locked ||
          this.maintenance.running ||
          this.maintenance.holdingQueue
        ) {
          await validation;
          return;
        }
      }
      this.startControlWork();
      this.queueActivity = this.startActivity('vm-validation');
      await validation;
      if (this.stopping || this.storage?.locked || this.platformUpdates?.locked) return;
      this.queueActivity = this.startActivity('retention-maintenance');
      await this.runSubsystem('retention.schedule.failed', () =>
        this.retentionRecovery?.schedule(),
      );
      await this.runSubsystem('sources.cleanup.failed', () => this.customSources?.cleanup());
      if (this.stopping || this.storage?.locked || this.platformUpdates?.locked) return;
      // Maintenance checks worker.busy before acquiring its own lock.
      this.busy = true;
      this.queueActivity = this.startActivity('storage-cleanup');
      await this.runSubsystem('installer.version.backfill.failed', () =>
        this.installerVersionGate.backfill(),
      );
      if (!this.stopping && this.now() >= (this.storageRetryAt || 0))
        try {
          await this.storage?.automatic();
          this.storageRetryAt = 0;
          this.tickFailureAudits.delete('storage.cleanup.failed');
        } catch (error) {
          this.storageRetryAt = this.now() + 900000;
          this.logTickFailure('storage.cleanup.failed', error, {
            retryAt: new Date(this.storageRetryAt).toISOString(),
          });
        }
      this.queueActivity = this.startActivity('campaigns');
      await this.runSubsystem('campaign.tick.failed', () => this.mspManagement?.tick());
      await this.runSubsystem('campaign.bulk.tick.failed', () => this.mspBulk?.tick());
      this.queueActivity = this.startActivity('guided-deployments');
      await this.runSubsystem('deployment.tick.failed', () => this.guidedDeployment?.tick());
      await this.runSubsystem(
        'intune.configuration.handover.heal.failed',
        () => this.assignmentInheritance?.healHandoverOperations(),
        'worker',
      );
      await this.runSubsystem('assignment.inheritance.heal.failed', () =>
        this.assignmentInheritance?.heal(),
      );
      this.queueActivity = this.startActivity('intune-recovery');
      await this.runSubsystem('uploads.reconcile.failed', () => this.reconcileUploads());
      await this.runSubsystem('publication.configuration.retry.failed', () =>
        this.retryPublicationConfiguration(),
      );
      await this.runSubsystem('publication.update.recovery.failed', () =>
        this.packageRevisions?.recovery?.tick(),
      );
      await this.runSubsystem('delivery.retry.failed', () => this.retryPreWriteJobs());
      const healLocked = () =>
        !!(
          this.stopping ||
          this.storage?.locked ||
          this.platformUpdates?.locked ||
          this.maintenance?.running ||
          this.maintenance?.holdingQueue
        );
      await this.runSubsystem('sources.heal.failed', () =>
        healSourceFailures(this.store, {
          now: this.now,
          state: this.sourceHealState,
          locked: healLocked,
          queueVersionCheck: (issue, version, pending) =>
            this.queueSourceVersionCheck(issue, version, pending),
        }),
      );
      await this.runSubsystem('retry.chains.heal.failed', () =>
        healRetryChains(this.store, {
          now: this.now,
          state: this.retryHealState,
          locked: healLocked,
        }),
      );
      await this.runSubsystem('sources.orphans.cleanup.failed', () =>
        removeOrphanedSourceIssues(this.store, {
          now: this.now,
          state: this.orphanIssueState,
          locked: healLocked,
        }),
      );
      this.queueActivity = this.startActivity('package-jobs');
      await this.runSubsystem('job.dispatch.failed', () => this.dispatch());
      this.queueActivity = this.startActivity('guided-deployments');
      await this.runSubsystem('deployment.tick.failed', () => this.guidedDeployment?.tick());
      this.queueActivity = this.startActivity('campaigns');
      await this.runSubsystem('campaign.tick.failed', () => this.mspManagement?.tick());
      await this.runSubsystem('campaign.bulk.tick.failed', () => this.mspBulk?.tick());
      this.queueActivity = this.startActivity('source-schedules');
      await this.runSubsystem('sources.schedule.failed', () => this.schedule());
    } finally {
      this.busy = false;
      this.tickBusy = false;
      this.queueActivity = null;
    }
  }
  async dispatch() {
    this.dispatchUntil = this.now() + maxDispatchWindowMs;
    try {
      this.fillQueue();
      // Other ticks can refill either lane. Close admission periodically so
      // continuous work in alternating lanes cannot starve maintenance.
      while (this.activeJobs.size)
        await Promise.all([...this.activeJobs.values()].map(({ task }) => task));
    } finally {
      this.dispatchUntil = 0;
      await Promise.all([...this.activeJobs.values()].map(({ task }) => task));
    }
  }
  jobLane(job) {
    if (!Object.hasOwn(workerJobLanes, job.kind) || workerJobLanes[job.kind] !== 'light')
      return 'heavy';
    const recipe =
      job.payload?.recipe ??
      (job.payload?.recipeId &&
        job.tenantId &&
        this.store.get('recipe', job.payload.recipeId, job.tenantId));
    // Custom discovery can access local content. Other providers can use PowerShell,
    // and catalogue recovery can refresh the shared on-disk catalogue.
    if (
      job.retry?.refreshCatalogue ||
      job.payload?.guidedId ||
      job.payload?.campaignId ||
      job.payload?.mspBulkTargetId
    )
      return 'heavy';
    return (recipe?.source === 'vendor' && this.vendor) ||
      (recipe?.source === 'github' && this.github) ||
      (recipe?.source === 'winget' && this.catalogue)
      ? 'light'
      : 'heavy';
  }
  /**
   * What keeps a queued job from starting, by the rules of fillQueue. The application is named only
   * to someone who may read its customer; anyone else learns that the worker is busy, not with what.
   * @param {any} job @param {(tenantId: string) => boolean} readable
   * @returns {{waitingFor?: {application?: string, customer?: string}}}
   */
  waitingFor(job, readable) {
    if (job.status !== 'queued' || Date.parse(job.notBefore) > this.now()) return {};
    const heavy = this.jobLane(job) === 'heavy',
      directory = this.store.get('tenant', job.tenantId)?.directoryId?.toLowerCase(),
      jobs = [...this.activeJobs],
      active =
        jobs.find(
          ([tenantId, { directoryId }]) =>
            tenantId === job.tenantId || (directory && directory === directoryId),
        ) || jobs.find(([, { lane }]) => heavy && lane === 'heavy');
    if (!active) return {};
    const [tenantId, { application }] = active;
    if (!readable(tenantId)) return { waitingFor: {} };
    return {
      waitingFor: {
        application,
        ...(tenantId === job.tenantId
          ? {}
          : { customer: this.store.get('tenant', tenantId)?.name }),
      },
    };
  }
  fillQueue() {
    if (this.stopping || this.storage?.locked || this.platformUpdates?.locked) return;
    const active = [...this.activeJobs.values()];
    let heavyActive = active.some(({ lane }) => lane === 'heavy'),
      lightActive = active.filter(({ lane }) => lane === 'light').length;
    if (heavyActive && lightActive >= this.lightConcurrency) return;
    const deferForCleanup = this.retentionRecovery?.deferQueuedWork();
    const now = this.now();
    if (
      !this.sourceChecks.length &&
      !this.queueTiming.firstSeen.size &&
      !this.queueTiming.lastBlocked.size &&
      !this.store.hasDispatchCandidate(now)
    )
      return;
    const lanes = new Map(),
      directories = new Map(),
      activeDirectories = new Set(active.map(({ directoryId }) => directoryId).filter(Boolean));
    const jobs = this.store.all('job'),
      laneFor = (job) => {
        if (!lanes.has(job)) lanes.set(job, this.jobLane(job));
        return lanes.get(job);
      },
      directoryId = (job) => {
        if (!job.tenantId) return undefined;
        if (!directories.has(job.tenantId))
          directories.set(
            job.tenantId,
            this.store.get('tenant', job.tenantId)?.directoryId?.toLowerCase(),
          );
        return directories.get(job.tenantId);
      },
      isBlocked = (job) =>
        ((job.payload?.guidedId || job.payload?.campaignId) &&
          this.discoveryWaitingForWinget(job)) ||
        deferForCleanup?.(job) ||
        this.updateHealthFixes?.publishJobBlocked(job) ||
        (job.kind === 'publish' &&
          job.result?.publicationId &&
          job.payload?.automatic &&
          this.configurationPaused(job.tenantId, job.payload.recipeId));
    while (!heavyActive || lightActive < this.lightConcurrency) {
      const canStart = (job, higherPriorityHead) => {
        // Profile IDs alone miss external app aliases and customer-wide policy
        // reads during discovery. Reserve the whole customer/directory.
        if (this.activeJobs.has(job.tenantId) || activeDirectories.has(directoryId(job)))
          return false;
        if (laneFor(job) === 'heavy') return !heavyActive;
        // A light job would reserve the customer and extend a higher-priority heavy job's wait.
        return (
          lightActive < this.lightConcurrency &&
          !(heavyActive && higherPriorityHead && laneFor(higherPriorityHead) === 'heavy')
        );
      };
      const job = selectQueuedJob(jobs, now, isBlocked, this.lastJobStarts, this.automaticWaitMs, {
        ...this.queueTiming,
        sourceChecks: this.sourceChecks,
        canStart,
      });
      if (!job) break;
      const lane = laneFor(job);
      if (lane === 'heavy') heavyActive = true;
      else lightActive++;
      const sourceIndex = this.sourceChecks.indexOf(job);
      if (sourceIndex !== -1) this.sourceChecks.splice(sourceIndex, 1);
      const recipe =
          (job.payload?.recipeId && this.store.get('recipe', job.payload.recipeId, job.tenantId)) ||
          job.payload?.recipe,
        tenant = job.tenantId ? this.store.get('tenant', job.tenantId) : null,
        externalName = job.payload?.externalApp?.name,
        name = externalName || recipe?.name || 'Application',
        profile = !externalName && recipe && profileLabel(recipe),
        application = profile && profile !== name ? `${name} (${profile})` : name,
        jobLabel = `${jobLabels[job.kind] || 'Package job'} · ${application} · ${tenant?.name || 'Customer'}`;
      if (this.queueActivity && (!this.queueActivity.jobId || lane === 'heavy'))
        Object.assign(this.queueActivity, { jobId: job.id, jobLabel });
      const task = Promise.resolve()
        .then(() => this.runSubsystem('job.dispatch.failed', () => this.run(job)))
        .finally(() => {
          this.activeJobs.delete(job.tenantId);
          if (this.queueActivity?.jobId === job.id) {
            const next = this.activeJobs.values().next().value;
            this.queueActivity.jobId = next?.jobId;
            this.queueActivity.jobLabel = next?.jobLabel;
          }
        });
      const directory = directoryId(job);
      if (directory) activeDirectories.add(directory);
      this.activeJobs.set(job.tenantId, {
        lane,
        directoryId: directory,
        jobId: job.id,
        jobLabel,
        application,
        task,
      });
      this.trackBackground(task);
    }
  }
  /** True once this version has nothing more to queue for the issue. */
  queueSourceVersionCheck({ tenantId, recipeId, fingerprint }, version, pendingDiscoveries) {
    if (
      [...pendingDiscoveries, ...this.sourceChecks].some(
        (job) => job.tenantId === tenantId && job.payload?.recipeId === recipeId,
      )
    )
      return false;
    try {
      this.queueDiscovery(
        tenantId,
        recipeId,
        { scheduled: true, platformSourceRecheck: { version, fingerprint } },
        'automatic',
        [],
      );
    } catch (error) {
      if (error.code === 'WINGET_LOADING') return false;
      if (error.code !== 'USER_INSTALLATIONS_DISABLED') throw error;
    }
    return true;
  }
  finishSourceVersionCheck(job) {
    this.store.put('job', {
      ...job,
      status: 'cancelled',
      finishedAt: new Date(this.now()).toISOString(),
    });
  }
  cancelSourceVersionCheck(job) {
    if (!job.payload.platformSourceRecheck || this.sourceVersionCheckIssue(job)) return false;
    this.finishSourceVersionCheck(job);
    return true;
  }
  sourceVersionCheckIssue(job) {
    const { recipeId, platformSourceRecheck } = job.payload;
    const issue = this.store.get('sourceIssue', job.tenantId + ':' + recipeId, job.tenantId);
    return issue &&
      !issue.dismissedAt &&
      issue.fingerprint === platformSourceRecheck?.fingerprint &&
      this.store
        .all('subscription', job.tenantId)
        .some((sub) => sub.recipeId === recipeId && sub.enabled && !sub.paused)
      ? issue
      : null;
  }
  schedule() {
    void this.runSubsystem('troubleshooting.purge.failed', () => this.troubleshooting?.purge());
    void this.runSubsystem('software.discovery.schedule.failed', () =>
      this.softwareDiscovery?.schedule(),
    );
    void this.runSubsystem('device.reporting.schedule.failed', () =>
      this.deviceReporting?.schedule(),
    );
    if (
      this.catalogue &&
      !this.catalogue.syncing &&
      (this.catalogue.wingetPending
        ? this.now() >= this.catalogue.wingetRetryAt
        : this.now() - Date.parse(this.catalogue.sources.winget.updatedAt) > 86400000 &&
          this.now() - (this.lastSyncAttempt || 0) > 3600000)
    ) {
      this.lastSyncAttempt = this.now();
      this.backgroundTick('catalogue.failed', () => this.catalogue.sync());
    }
    for (const tenant of this.store.all('tenant')) {
      if (tenant.directoryId && tenant.connectionStatus === 'connected')
        this.backgroundTick('group.directory.refresh.failed', () =>
          this.groupDirectory?.refresh(tenant),
        );
      const cache = new Map(),
        rows = (kind) => {
          if (!cache.has(kind)) cache.set(kind, this.store.all(kind, tenant.id));
          return cache.get(kind);
        },
        subscriptions = rows('subscription'),
        byRecipe = new Map();
      for (const sub of subscriptions)
        if (!byRecipe.has(sub.recipeId)) byRecipe.set(sub.recipeId, sub);
      const now = this.now(),
        hours = tenant.settings?.catalogIntervalHours || 24,
        due = subscriptions.filter(
          (s) =>
            s.enabled && !(now - Date.parse(s.lastCheckedAt || '2000-01-01') < hours * 3600000),
        );
      if (due.length) {
        const pending = new Set(
          rows('job')
            .filter((j) => j.kind === 'discover' && ['queued', 'running'].includes(j.status))
            .map((j) => j.payload?.recipeId),
        );
        // An operator may resolve the issue while its scheduled probe still awaits dispatch.
        for (const probe of this.sourceChecks)
          if (probe.tenantId === tenant.id) pending.add(probe.payload.recipeId);
        const blocked = new Set(
          subscriptions.filter((s) => s.installationContextBlock).map((s) => s.recipeId),
        );
        for (const sub of due) {
          if (pending.has(sub.recipeId)) continue;
          try {
            const job = this.queueDiscovery(
              tenant.id,
              sub.recipeId,
              { scheduled: true },
              'automatic',
              [],
            );
            // A transient probe can vanish at restart. Leave it due until durable admission.
            if (this.sourceChecks.includes(job)) {
              this.probeSubscriptions.set(job, sub.id);
              pending.add(sub.recipeId);
              continue;
            }
          } catch (error) {
            if (error.code === 'WINGET_LOADING') continue;
            if (error.code !== 'USER_INSTALLATIONS_DISABLED') throw error;
            if (!blocked.has(sub.recipeId)) {
              this.store.transaction(() => {
                this.store.put('subscription', {
                  ...sub,
                  installationContextBlock: {
                    reason: error.message,
                    blockedAt: new Date(now).toISOString(),
                  },
                });
                this.store.audit('scheduler', tenant.id, 'subscription.blocked', {
                  recipeId: sub.recipeId,
                  reason: error.message,
                  code: error.code,
                });
              });
              blocked.add(sub.recipeId);
            }
            continue;
          }
          pending.add(sub.recipeId);
          for (const current of subscriptions.filter(
            (s) => s.id === sub.id || (s.recipeId === sub.recipeId && s.installationContextBlock),
          ))
            this.store.put('subscription', {
              ...current,
              installationContextBlock: undefined,
              lastCheckedAt: new Date(now).toISOString(),
            });
        }
      }
      const publications = rows('publication'),
        latest = new Map();
      for (const pub of publications.filter(
        (p) =>
          p.automatic &&
          !p.deletedAt &&
          !p.obsoleteCopy &&
          (!p.configurationStatus || p.configurationStatus === 'completed'),
      )) {
        const key = rolloutLine(pub),
          previous = latest.get(key);
        if (
          !previous ||
          compareVersions(pub.version, previous.version) > 0 ||
          (compareVersions(pub.version, previous.version) === 0 &&
            String(pub.createdAt || '') > String(previous.createdAt || ''))
        )
          latest.set(key, pub);
      }
      let rolloutState, customerRings;
      for (const pub of publications) {
        if (!pub.automatic || pub.deletedAt || pub.obsoleteCopy) continue;
        const sub = byRecipe.get(pub.recipeId);
        if (!usesAutomaticRings(sub, pub)) continue;
        const newest = latest.get(rolloutLine(pub));
        if (!newest && !pub.rolloutRingsBlockedAt) continue;
        if (newest && newest.id !== pub.id) {
          if (pub.rolloutSupersededBy !== newest.id || pub.rolloutRingsBlockedAt)
            this.store.put('publication', {
              ...pub,
              rolloutSupersededBy: newest.id,
              rolloutRingsBlockedAt: undefined,
            });
          continue;
        }
        const rings = requiredRolloutRings(
          sub.rings || (customerRings ??= this.store.get('ringTemplate', tenant.id)?.rings || []),
        );
        if (rings && pub.rolloutRingsBlockedAt)
          this.store.put('publication', { ...pub, rolloutRingsBlockedAt: undefined });
        if (!newest) continue;
        rolloutState ??= automaticRolloutState(
          this.store,
          tenant.id,
          publications,
          rows('rollout'),
          rows('versionTransition'),
        );
        const waiting = automaticRolloutBlockers(sub, pub, rolloutState).length > 0;
        if (waiting) continue;
        if (automaticRolloutGuardBlocker(this.store, this.deployment, pub)) continue;
        if (!rings) {
          if (!pub.rolloutRingsBlockedAt)
            this.store.put('publication', {
              ...pub,
              rolloutRingsBlockedAt: new Date(now).toISOString(),
            });
          continue;
        }
        const restart = rows('rollout')
          .filter(
            (r) =>
              r.publicationId === pub.id &&
              r.status === 'cancelled' &&
              r.code?.startsWith('WRITE_'),
          )
          .at(-1);
        if (restart?.code === 'WRITE_VERSION_OBSOLETE') {
          const holder = highestPublishedVersion(this.store, tenant, pub.recipeId, pub.updatesOnly);
          if (holder && compareVersions(holder.version, pub.version) > 0) continue;
        }
        const rollout = this.store.put('rollout', {
          tenantId: tenant.id,
          directoryId: pub.directoryId || tenant.directoryId,
          writePolicy: captureUpdatePolicy(sub),
          recipeId: pub.recipeId,
          publicationId: pub.id,
          appId: pub.appId,
          version: pub.version,
          updatesOnly: !!pub.updatesOnly,
          status: 'active',
          createdAt: restart?.createdAt || new Date(now).toISOString(),
          failureBreaker: restart ? restart.failureBreaker === true : true,
          // Once a stage has begun, its check goes on in its directory, or stays ended.
          ...(restart?.rings.some(begun)
            ? {
                stageCheck: restart.stageCheck,
                healthDirectoryId: restart.healthDirectoryId,
              }
            : !restart || restart.stageCheck
              ? this.healthGates?.newStageCheck(tenant)
              : {}),
          // A restart continues the stages of the cancelled rollout, so it keeps their reading.
          reportTimes: restart
            ? restart.reportTimes
            : newReportReading(this.store, tenant, pub.appId),
          breakerAcknowledgedThrough: restart?.breakerAcknowledgedThrough,
          breakerEvidence: restart?.breakerEvidence,
          assignmentScope: restart?.assignmentScope,
          ringPolicyReviewed: true,
          ...mergeRolloutRings(rings, restart),
        });
        rolloutState.recordRollout(rollout);
        this.store.audit('scheduler', tenant.id, 'rollout.started.automatically', {
          publicationId: pub.id,
        });
      }
    }
  }
  skipUnchangedBuild(tenantId, recipeId, key, scheduledRelease = undefined) {
    const latest = this.store
      .all('job', tenantId)
      // A build that a person cancelled never ran, so it says nothing about the package.
      .filter((j) => j.kind === 'build' && j.payload?.recipeId === recipeId && !j.cancelledBy)
      .filter((j) => !j.payload.staleRebuild)
      .sort((a, b) =>
        String(b.createdAt || b.updatedAt || '').localeCompare(
          String(a.createdAt || a.updatedAt || ''),
        ),
      )[0];
    if (latest?.status !== 'failed' || latest.payload.buildKey !== key) return false;
    if (latest.code === packageFormatChangedCode) {
      const issue = this.store.get('sourceIssue', `${tenantId}:${recipeId}`, tenantId);
      if (
        !scheduledRelease ||
        issue?.code !== latest.code ||
        issue.dismissedAt ||
        issue.fingerprint !== latest.sourceIssueFingerprint ||
        latest.payload.release?.expectedPackageFormat !== scheduledRelease.expectedPackageFormat ||
        latest.payload.release?.packageFormat !== scheduledRelease.packageFormat
      )
        return false;
    } else if (
      ![
        'MSI_SCOPE_MISMATCH',
        'USER_CONTEXT_UNSUPPORTED_OPTION',
        'USER_CONTEXT_EXE_REQUIRES_ADMIN',
        'USER_CONTEXT_MSI_NOT_PER_USER',
        'INSTALL_CONTEXT_CONTRADICTION',
        'PSADT_TEMPLATE_INCOMPATIBLE',
        'INSTALLER_VERSION_MISMATCH',
        'RECIPE_TEMPLATE_TEXT',
        'RELEASE_TEMPLATE_TEXT',
        'MSI_PROPERTY_INVALID',
      ].includes(latest.code)
    )
      return false;
    // Persist the deduplication in the audit itself, so restarts and more than 150 events do not repeat it.
    this.store.transaction(() => {
      const logged = this.store
        .prepare(
          "SELECT 1 FROM audit WHERE tenant=? AND action='build.skipped.unchanged' AND json_extract(detail,'$.recipeId')=? AND json_extract(detail,'$.buildKey')=? LIMIT 1",
        )
        .get(tenantId, recipeId, key);
      if (!logged)
        this.store.audit('worker', tenantId, 'build.skipped.unchanged', {
          recipeId,
          buildKey: key,
          code: latest.code,
          jobId: latest.id,
        });
    });
    return true;
  }
  async run(job) {
    // Nested coordinators use the same requester, including in their final write guards.
    // Per-app locks taken while it runs name this job, also when it carries a flow's place in line,
    // and so does work waiting for this job: it never holds the job back before it has written.
    return withLockHolder(jobLockHolder(job), () =>
      withLifecycleIdentity({ jobId: job.id }, () =>
        withLifecycleRequester(job.payload?.lifecycleOrder || job, () => {
          if (job.kind === 'publish' && job.payload?.replacement && this.packageRevisions)
            return this.packageRevisions.runWorkerJob(job, () => this.runJob(job));
          return this.runJob(job);
        }),
      ),
    );
  }
  async runJob(job) {
    // Dispatch yields before admission. Only a newly created, in-memory probe
    // may start without a queued record; consume that exception once.
    const subscriptionId = this.probeSubscriptions.get(job);
    const probe = this.probeSubscriptions.delete(job);
    if (probe) {
      // Direct admission bypasses the dispatcher’s removal from the pending list.
      const index = this.sourceChecks.indexOf(job);
      if (index !== -1) this.sourceChecks.splice(index, 1);
    }
    const queued = this.store.get('job', job.id, job.tenantId);
    if (probe ? queued : queued?.status !== 'queued') return;
    if (queued) job = queued;
    if (this.skipUnloadedDiscovery(job, probe)) return;
    if (job.kind === 'publish' && job.payload?.replacement) {
      let current = this.store.get('job', job.id, job.tenantId);
      if (current) current = this.packageRevisions?.recovery?.stopLegacyRetry(current) || current;
      if (current?.status !== 'queued') return;
      const tenant = this.store.get('tenant', current.tenantId);
      if (tenant) {
        const refresh = this.contentRefreshRevisions;
        const superseded = refresh?.ownsReplacement?.(tenant, current)
          ? refresh.cancelSupersededReplacement(tenant, current)
          : this.packageRevisions?.recovery?.cancelQueuedIfSuperseded(tenant, current);
        if (superseded) return;
      }
      job = current;
    }
    if (job.kind === 'build') {
      const current = this.store.get('job', job.id, job.tenantId);
      if (current && current.status !== 'queued') return;
      job = current || job;
      if (job.retry?.state === 'waiting' && Date.parse(job.notBefore) > this.now()) return;
      if (
        this.store
          .all('job', job.tenantId)
          .some(
            (other) =>
              other.id !== job.id &&
              other.kind === 'build' &&
              other.status === 'running' &&
              other.payload?.recipeId === job.payload.recipeId &&
              other.payload.buildKey === job.payload.buildKey,
          )
      )
        return;
    }
    let sourceVerified = false;
    let sourceReadActive = false;
    let sourceReadKey;
    let buildTransportActive = false;
    const running = {
      ...job,
      attemptId: randomUUID(),
      status: 'running',
      cancellable: undefined,
      lifecycleWaitKey:
        job.lifecycleWaitKey ||
        (job.lifecycleWaitStartedAt !== undefined
          ? lifecycleWaitKey(job, this.store, job.tenantId)
          : undefined),
      waitReason: undefined,
      message: undefined,
      code: undefined,
      details: undefined,
      startedAt: new Date(this.now()).toISOString(),
      ...(job.payload.replacement
        ? { activationVerificationStartedAt: activationVerificationStartedAt(job) }
        : {}),
      ...(job.kind === 'discover'
        ? {
            sourceVerifiedAt: undefined,
            sourceHold:
              plainDiscovery(job) && job.retry?.state === 'waiting' ? job.sourceHold : undefined,
          }
        : {}),
    };
    // Read again under the lock a cancellation needs as well, so only one of them happens.
    const started = this.store.transaction(() => {
      const current = this.store.get('job', running.id, running.tenantId);
      if (current && current.status !== 'queued') return null;
      const sub =
        subscriptionId && this.store.get('subscription', subscriptionId, running.tenantId);
      if (sub?.enabled && sub.recipeId === running.payload.recipeId)
        this.store.put('subscription', {
          ...sub,
          installationContextBlock: undefined,
          lastCheckedAt: running.startedAt,
        });
      return this.store.put('job', running);
    });
    if (!started) return;
    job = started;
    const vendorSignal = () => {
      const controller = new AbortController();
      this.vendorAttempts.set(started, controller);
      if (this.stopping || !this.attempts.currentAttempt(started)) controller.abort();
      return controller.signal;
    };
    this.progress.start(job);
    this.lastJobStarts.set(job.tenantId, Date.parse(running.startedAt));
    try {
      const tenant = this.store.get('tenant', job.tenantId);
      if (!tenant) throw new Error('Tenant no longer exists');
      if (
        job.payload.replacement &&
        (job.replacementRecovery?.verificationOnly || activationVerificationPending(job))
      ) {
        this.progress.report(job, { step: 'confirm' });
        await this.packageRevisions.recovery.verify(
          tenant,
          job,
          job.replacementRecovery?.decision,
          {
            runningVerification: true,
          },
        );
        return;
      }
      this.assertInstallationContext(job.kind, job.tenantId, job.payload);
      if (job.kind === 'build') assertBuildContextUnchanged(this.store, job.tenantId, job.payload);
      if (writeJobs.has(job.kind) && !job.payload.sweep) {
        const verifyingAssignments =
          job.kind === 'assign' && job.payload.inheritancePlan?.writeAttempted;
        const directoryId = verifyingAssignments
          ? assertIntuneWrite(this.store, tenant, {
              directoryId: job.payload.directoryId ?? job.payload.inheritance?.directoryId,
              createdAt: job.createdAt,
            })
          : this.checkJobWrite(tenant, job);
        if (job.payload.directoryId === undefined)
          job = this.store.put('job', { ...job, payload: { ...job.payload, directoryId } });
      }
      this.guardGuided(job);
      this.mspManagement?.jobGuard(job);
      await this.mspBulk?.verifyJob(job);
      const admitted = this.attempts.currentAttempt(job);
      if (!admitted) return;
      job = admitted;
      if (this.activeJobs.get(job.tenantId)?.lane === 'light' && this.jobLane(job) !== 'light') {
        // The source changed after selection. Return it to the queue so the
        // next pickup gets the storage-exclusive lane before invoking a provider.
        this.store.put('job', { ...job, status: 'queued', startedAt: undefined });
        return;
      }
      const currentRecipe = this.store.get('recipe', job.payload.recipeId, tenant.id);
      if (!currentRecipe && !job.payload.externalApp) throw new Error('Recipe no longer exists');
      const recipe = {
        ...(job.payload.recipe || currentRecipe),
        id: currentRecipe?.id || job.payload.recipeId,
        tenantId: tenant.id,
      };
      let result;
      if (job.kind === 'discover') {
        if (this.cancelSourceVersionCheck(job)) return;
        sourceReadKey = discoveryKey(recipe);
        sourceReadActive = true;
        const hold = this.discoveryHold(job.tenantId, recipe.id, job);
        // Entitlement survives latency, guards and restarts. An operator clears
        // it explicitly; only a new failed read can earn another slot.
        if (
          job.retry?.state === 'waiting' &&
          (Date.parse(this.discoveryRetrySlot(job)) > Date.parse(job.retry.deadline) ||
            (hold && hold.until > Date.parse(job.retry.deadline)))
        ) {
          const facts = job.sourceFailure ||
            job.sourceHold?.failure ||
            hold?.failure || {
              code: job.retry.code,
            };
          throw Object.assign(Error(job.retry.lastError), facts, {
            sourceEvidence: job.sourceEvidence,
            requestSent: false,
            retryExhausted: true,
            holdActive: !!hold,
          });
        }
        if (hold) {
          if (!this.automaticDiscoveryRetry(job)) {
            sourceReadActive = false;
            job = {
              ...job,
              sourceHold: { host: hold.host, until: new Date(hold.until).toISOString() },
            };
            throw Object.assign(Error(this.discoveryHoldMessage(hold, job)), hold.failure || {}, {
              code: 'UPSTREAM_ON_HOLD',
              host: hold.host,
              retryAfterMs: hold.until - this.now(),
              ...(hold.failure ? { heldBy: { ...hold.failure, until: hold.until } } : {}),
            });
          }
          if (job.retry?.state !== 'waiting') {
            // First preflight deferral earns a slot through the same scheduler
            // as a client deferral, rather than rewriting a slot at pickup.
            throw Object.assign(Error(this.discoveryHoldMessage(hold)), hold.failure || {}, {
              code: 'UPSTREAM_ON_HOLD',
              host: hold.host,
              requestSent: false,
              preflightHold: true,
              retryAfterMs: hold.until - this.now(),
              heldBy: { ...(hold.failure?.heldBy || hold.failure), until: hold.until },
            });
          }
          const guard = this.discoveryCatalogueGuard(job);
          this.deferDiscoveryRetry(
            job,
            Math.max(hold.until, guard || 0),
            guard > hold.until ? 'catalogue-refresh' : 'source-hold',
            guard > hold.until
              ? 'Waiting for the catalogue refresh guard.'
              : this.discoveryHoldMessage(hold),
          );
          return;
        }
        const prepared = await this.prepareDiscoveryRetry(job);
        if (!prepared) return;
        const ready = this.attempts.currentAttempt(prepared);
        if (!ready) return;
        job = ready;
        // Entering the client does not prove that it sent a request. Retain hold
        // evidence across a crash; a real failure or success replaces it below.
        if (job.sourceDeferred) job = this.store.put('job', { ...job, sourceDeferred: undefined });
        result =
          recipe.source === 'vendor'
            ? await this.vendor.discover(tenant.id, recipe, vendorSignal())
            : recipe.source === 'github'
              ? await this.github.discover(tenant.id, recipe)
              : recipe.source === 'custom'
                ? this.customSources.discover(tenant.id, recipe)
                : this.catalogue
                  ? await this.catalogue.discover(recipe, {
                      fresh:
                        !job.payload.scheduled ||
                        !!job.payload.retryOf ||
                        !!job.payload.platformSourceRecheck,
                      // Saved arguments that equal a published release's own switches follow the source.
                      historicalRelease: historicalInstallArgumentsRelease(
                        recipe,
                        this.store.all('publication', tenant.id),
                        ({ buildId }) => this.store.get('build', buildId, tenant.id),
                      ),
                    })
                  : await this.runner(this.root, 'Discover', { recipe });
        if (recipe.source === 'vendor') this.vendorAttempts.delete(started);
        const checked = this.attempts.currentAttempt(job);
        if (!checked) return;
        job = checked;
        if (this.cancelSourceVersionCheck(job)) return;
        assertPackageFormatAvailable(this.store, recipe, result);
        // An unusable release is a source failure: nothing is stored, and scheduled checks keep looking.
        const reservedText = releaseTemplateTextIssues(result);
        if (reservedText.length)
          throw new SourceFailureError(
            releaseTemplateTextMessage(reservedText),
            { code: 'RELEASE_TEMPLATE_TEXT', status: 422 },
            { source: recipe.source },
          );
        sourceReadActive = false;
        if (
          job.payload.rebuildRevision &&
          job.payload.rebuildRevision !==
            revisionHash(
              runningAppBuildPayload(this.store, tenant, {
                recipe: this.store.get('recipe', recipe.id, tenant.id),
                settings: effectiveSettings(
                  this.store.get('tenant', tenant.id),
                  this.store.get('recipe', recipe.id, tenant.id),
                ),
              }),
            )
        )
          throw Error('Settings changed during discovery. Review the rebuild again.');
        if (
          !job.payload.campaignId &&
          discoveryKey(this.store.get('recipe', recipe.id, tenant.id)) !== discoveryKey(recipe)
        ) {
          const queued = queueFollowupCheck(
            this,
            tenant.id,
            recipe.id,
            {
              ...(job.payload.buildAfterDiscovery
                ? {
                    buildAfterDiscovery: true,
                    retryOf: job.payload.retryOf,
                    forceBuild: job.payload.forceBuild,
                    rebuildRevision: job.payload.rebuildRevision,
                    automatic: job.payload.automatic,
                  }
                : {}),
            },
            jobOrigin(job),
          );
          this.store.put('job', {
            ...job,
            status: 'cancelled',
            finishedAt: new Date(this.now()).toISOString(),
            error: queued
              ? 'Recipe source changed during discovery; a fresh check was queued.'
              : undefined,
            message: queued ? undefined : wingetWait,
          });
          return;
        }
        result = { ...approvedReleaseDownload(this.store, tenant.id, recipe, result) };
        const liveKey = discoveryKey(this.store.get('recipe', recipe.id, tenant.id));
        const releaseValue = {
          id: `${tenant.id}:${recipe.id}`,
          tenantId: tenant.id,
          recipeId: recipe.id,
          ...result,
          discoveryKey: discoveryKey(recipe),
          checkedAt: new Date(this.now()).toISOString(),
          checkedBy: job.id,
        };
        const previousRelease =
          releaseValue.discoveryKey === liveKey
            ? (this.store.get('release', releaseValue.id, tenant.id) ?? null)
            : null;
        if (
          recipe.source === 'vendor' &&
          (this.sourceVersionRegressed(tenant, recipe.id, result.version).size ||
            (previousRelease?.discoveryKey === liveKey &&
              compareVersions(result.version, previousRelease.version) < 0))
        ) {
          sourceReadActive = true;
          throw new SourceFailureError(
            'The vendor feed offers an older version. The last release was kept.',
            { code: 'VENDOR_METADATA_INVALID', status: 422 },
            { source: 'vendor' },
          );
        }
        const release =
          releaseValue.discoveryKey === liveKey
            ? this.store.put('release', releaseValue)
            : releaseValue;
        sourceVerified = true;
        job = this.store.put('job', { ...job, sourceVerifiedAt: release.checkedAt });
        if (release.discoveryKey === liveKey) {
          try {
            recordLineObservations(this.store, tenant, release, previousRelease);
          } catch (error) {
            this.logTickFailure('delivery.line-observation.failed', error, {
              tenantId: tenant.id,
              recipeId: recipe.id,
            });
          }
          resolveSourceIssue(this.store, tenant.id, recipe.id);
          this.recoverDiscoveries(job, liveKey, release.checkedAt);
        }
        if (job.retry)
          job = {
            ...job,
            retry: { ...job.retry, state: 'recovered' },
            notBefore: undefined,
            message: undefined,
          };
        if (job.payload.platformSourceRecheck) {
          const latest = this.attempts.currentAttempt(job);
          if (!latest) return;
          job = { ...job, payload: latest.payload };
          if (job.payload.platformSourceRecheck) {
            this.attempts.completeDiscoverJob(job, result);
            return;
          }
        }
        const sub = this.store
          .all('subscription', tenant.id)
          .find((s) => s.recipeId === recipe.id && s.enabled && s.autoBuild && !s.paused);
        let cachedBuildKey,
          cachedInputs,
          missingAutomaticTarget = false,
          missingPackage = false;
        const discoveryPayload = runningAppBuildPayload(this.store, tenant, {
          recipe,
          release,
          settings: effectiveSettings(tenant, recipe),
        });
        const discoveryInputs = () => (cachedInputs ??= buildKeyInputs(this.root)),
          discoveryBuildKey = () =>
            (cachedBuildKey ??= buildKey(this.root, discoveryPayload, discoveryInputs())),
          currentDiscoveryBuild = (build) =>
            buildMatchesPackageFormat(discoveryPayload.release, build) &&
            isCurrentBuild(this.root, discoveryPayload, build, discoveryInputs());
        if (
          !job.payload.guidedId &&
          !job.payload.buildAfterDiscovery &&
          !job.payload.campaignId &&
          sub?.autoPublish &&
          tenant.directoryId
        ) {
          const targets = await this.automaticTargets(tenant, recipe, release);
          if (!this.attempts.currentAttempt(job)) return;
          const assignJobIds = this.deliveryHold(tenant.id, recipe.id)
            ? []
            : this.catchUpAssignments(tenant, recipe, targets, jobOrigin(job));
          if (assignJobIds.length) result.assignJobIds = assignJobIds;
          await this.assignmentInheritance?.observeTiming?.(tenant, recipe.id);
          if (!this.attempts.currentAttempt(job)) return;
          if (!this.deliveryHold(tenant.id, recipe.id)) {
            try {
              const refresh = await this.assignmentInheritance?.queueCompanionRefresh(
                tenant,
                recipe.id,
                jobOrigin(job),
                () => !!this.attempts.currentAttempt(job),
              );
              if (refresh) result.assignJobIds = [...(result.assignJobIds || []), refresh.id];
            } catch (error) {
              this.logTickFailure('assignments.companion.read.failed', error, {
                tenantId: tenant.id,
                recipeId: recipe.id,
              });
            }
          }
          if (!this.attempts.currentAttempt(job)) return;
          const regressed = this.sourceVersionRegressed(tenant, recipe.id, release.version);
          const eligibleTargets = targets.filter((target) => !regressed.has(target.updatesOnly));
          if (!eligibleTargets.length) {
            this.attempts.completeDiscoverJob(job, result);
            return;
          }
          // A published label cannot prove corrected source bytes were checked.
          // Keep the existing app/assignments; allow the local build below to heal
          // an installer issue when the source URL/hash changes its build key.
          missingAutomaticTarget = eligibleTargets.some((target) => !target.published);
          const issue = this.store.get('sourceIssue', `${tenant.id}:${recipe.id}`, tenant.id);
          const installerIssue = ['INSTALLER_VERSION_MISMATCH', packageFormatChangedCode].includes(
            issue?.code,
          );
          const currentPublications = eligibleTargets
            .map((target) => target.published)
            .filter(Boolean);
          if (!missingAutomaticTarget && !installerIssue) {
            Object.assign(result, rebuildAfterCheck(this, job));
            this.completeAutomaticUpdate(job, currentPublications, result);
            return;
          }
          if (!installerIssue && currentPublications.length)
            this.reconcileCurrentPublications(job, currentPublications, result);
          // A valid build of the current release reaches every covered line that lacks it: one built while
          // updates were paused, or one built by an operator or another workflow. Lines with any upload attempt or publication of the same package
          // (other than a pause cancellation) are left alone.
          const jobs = this.store.all('job', tenant.id),
            current = this.store
              .all('build', tenant.id)
              .find(
                (b) =>
                  !b.artifactsDeletedAt &&
                  b.installerVersionEvidence?.verdict !== 'mismatch' &&
                  b.recipeId === recipe.id &&
                  b.release?.version === release.version &&
                  currentDiscoveryBuild(b) &&
                  jobs.some(
                    (j) =>
                      j.kind === 'build' && j.status === 'succeeded' && j.result?.buildId === b.id,
                  ),
              );
          // A rebuild can stop after it saved its package. The update then builds its own.
          missingPackage = missingAutomaticTarget && !current;
          if (current) {
            const next = this.queueAutomaticUploads(
              tenant,
              recipe,
              current,
              eligibleTargets,
              jobOrigin(job),
            );
            result.publishJobIds = next.map((j) => j.id);
            if (next.length) result.publishJobId = next[0].id;
          }
        }
        if (job.payload.buildAfterDiscovery) {
          const settings = effectiveSettings(this.store.get('tenant', tenant.id), recipe);
          if (
            job.payload.rebuildRevision &&
            job.payload.rebuildRevision !==
              revisionHash(runningAppBuildPayload(this.store, tenant, { recipe, settings }))
          )
            throw Error('Settings changed during discovery. Review the rebuild again.');
          const next = this.enqueue(
            'build',
            tenant.id,
            {
              recipeId: recipe.id,
              recipe,
              release,
              settings,
              retryOf: job.payload.retryOf,
              forceBuild: job.payload.forceBuild,
              ...(job.payload.automatic ? { automatic: true } : {}),
            },
            jobOrigin(job),
            discoveryInputs(),
          );
          result.buildJobId = next.id;
        } else if (
          !job.payload.guidedId &&
          !job.payload.campaignId &&
          sub &&
          !this.store
            .all('build', tenant.id)
            .some(
              (b) =>
                (!b.artifactsDeletedAt || b.installerVersionEvidence?.verdict === 'mismatch') &&
                b.recipeId === recipe.id &&
                !(missingPackage && this.store.get('job', b.id, tenant.id)?.payload.staleRebuild) &&
                (currentDiscoveryBuild(b) ||
                  (!missingAutomaticTarget &&
                    b.buildKeyVersion !== scopedBuildKeyVersion &&
                    sameInstallerRelease(discoveryPayload, b) &&
                    this.store
                      .all('publication', tenant.id)
                      .some((p) => !p.deletedAt && p.buildId === b.id))),
            ) &&
          // A rebuild uploads nothing, so it only counts where nothing is uploaded.
          !this.store
            .all('job', tenant.id)
            .some(
              (j) =>
                j.kind === 'build' &&
                j.payload.recipeId === recipe.id &&
                ['queued', 'running'].includes(j.status) &&
                (!j.payload.staleRebuild ||
                  (!sub.autoPublish && j.payload.buildKey === discoveryBuildKey())) &&
                joinJob(this.store, j),
            ) &&
          !this.skipUnchangedBuild(
            tenant.id,
            recipe.id,
            discoveryBuildKey(),
            job.payload.scheduled ? discoveryPayload.release : undefined,
          )
        )
          this.enqueue(
            'build',
            tenant.id,
            {
              recipeId: recipe.id,
              release,
              recipe,
              settings: effectiveSettings(tenant, recipe),
              automatic: true,
            },
            jobOrigin(job),
            discoveryInputs(),
          );
        else Object.assign(result, rebuildAfterCheck(this, job));
        if (this.campaignActive(job) && job.payload.stage !== 'configure')
          this.enqueue(
            'build',
            tenant.id,
            { ...job.payload, recipe, release },
            jobOrigin(job),
            discoveryInputs(),
          );
      } else if (job.kind === 'build') {
        this.guardAutomaticDelivery(tenant, job);
        const previousKey = job.payload.buildKey,
          inputs = buildKeyInputs(this.root);
        // Releases stored before MSI Custom properties were recorded get them from the
        // exact stored installer before the key is derived; keep the result for retries.
        const enrichedRelease = this.catalogue?.resolveStoredMsiInstallArguments
          ? await this.catalogue.resolveStoredMsiInstallArguments(
              job.payload.recipe,
              job.payload.release,
            )
          : job.payload.release;
        const releaseEnriched = enrichedRelease !== job.payload.release;
        const preparing = this.attempts.currentAttempt(job);
        if (!preparing) return;
        job = preparing;
        if (releaseEnriched)
          job = this.store.put('job', {
            ...job,
            payload: { ...job.payload, release: enrichedRelease },
          });
        const currentPayload = this.currentBuildPayload(job.payload, inputs, tenant.id);
        // Recovering the stored release's own MSI properties is not an input change.
        if (job.retry && !releaseEnriched && currentPayload.buildKey !== previousKey)
          throw Object.assign(
            Error(
              'Build inputs changed during the retry window. Check the source and build again.',
            ),
            {
              code: 'BUILD_RETRY_INPUTS_CHANGED',
            },
          );
        job = { ...job, payload: currentPayload };
        if (job.payload.buildKey !== previousKey) job = this.store.put('job', job);
        this.assertInstallationContext('build', tenant.id, job.payload);
        assertBuildContextUnchanged(this.store, tenant.id, job.payload);
        assertRecipePreflight(recipe, job.payload.release);
        // Before reuse and generation: a stored recipe from an earlier release may carry marker text.
        assertRecipeTemplateText(job.payload.recipe);
        // The source's own text reaches the same substitutions; no recipe edit can change it.
        assertReleaseTemplateText(job.payload.release);
        // The builder owns immutable output directories. Keep failed-attempt evidence
        // under this job's artifact root and give each continuation a fresh child.
        const attempt = job.retry?.attempts;
        const target =
          Number.isInteger(attempt) && attempt > 0
            ? join(this.dataDir, 'artifacts', job.id, `retry-${attempt}`)
            : join(this.dataDir, 'artifacts', job.id);
        const customSource =
          recipe.source === 'custom'
            ? await this.customSources.resolveBuild(tenant.id, recipe, job.payload.release)
            : undefined;
        let reused;
        const plan = installationPlan(recipe, job.payload.release),
          candidates = this.store
            .buildsForInstallerRelease(
              job.payload.release,
              customSource || ['github', 'vendor'].includes(recipe.source) ? tenant.id : undefined,
            )
            .filter((build) => sameInstallerRelease(job.payload, build));
        for (const candidate of (job.payload.forceBuild ? [] : candidates).filter(
          (b) =>
            isReusableBuild(this.root, currentPayload, b, inputs) &&
            (recipe.updateResilience === 'off'
              ? b.updateResilience?.enabled !== true
              : b.updateResilience?.enabled === true &&
                b.updateResilience.markerId === updateMarkerId(job.payload.recipe)),
        ))
          if (
            (await validArtifact(candidate)) &&
            (!candidate.generatedScripts || (await evidenceArtifact(candidate)))
          ) {
            reused = candidate;
            break;
          }
        if (reused) {
          const {
            id,
            tenantId,
            recipeId,
            recipe,
            release,
            settings,
            createdAt,
            updatedAt,
            pinned,
            artifactsDeletedAt,
            artifactsDeletedBy,
            ...artifact
          } = reused;
          result = { ...artifact, reused: true, reusedFromBuildId: reused.id };
        } else {
          await this.storage?.beforeBuild();
          const writable = this.attempts.currentAttempt(job);
          if (!writable) return;
          job = { ...writable, payload: currentPayload };
          this.assertInstallationContext('build', tenant.id, job.payload);
          assertBuildContextUnchanged(this.store, tenant.id, job.payload);
          buildTransportActive = true;
          if (!this.prepareBuildRetry(job)) return;
          // Downloaders create staging exclusively. A stopped attempt may still
          // own its media directory; a continuation must not overwrite it.
          const stagingId = job.retry || job.deliveryRetry ? randomUUID() : job.id;
          this.progress.expectBuild(job);
          const showProgress = this.progress.reporter(job),
            downloading = (done, total) => showProgress({ step: 'download', done, total });
          let sourceDownload =
            recipe.source === 'github'
              ? await this.github.download(
                  tenant.id,
                  recipe,
                  job.payload.release,
                  stagingId,
                  downloading,
                )
              : null;
          if (recipe.source === 'vendor') {
            const signal = vendorSignal();
            const release = job.payload.release;
            const vendorUrl = await this.vendor.recheck(tenant.id, recipe, release, signal);
            sourceDownload = await this.installerDownloads.download(
              tenant.id,
              recipe,
              release,
              stagingId,
              downloading,
              { vendorUrl, signal },
            );
            this.vendorAttempts.delete(started);
          }
          const verifiedDownload =
            recipe.source === 'winget'
              ? await this.installerDownloads.download(
                  tenant.id,
                  recipe,
                  job.payload.release,
                  stagingId,
                  downloading,
                )
              : null;
          let packagingInstaller = false;
          try {
            if (!this.attempts.currentAttempt(job)) return;
            this.guardGuided(job);
            // Recheck the exact generator inputs after refreshing the attempt and staging media.
            assertRecipeTemplateText(job.payload.recipe);
            assertReleaseTemplateText(job.payload.release);
            packagingInstaller = true;
            result = await this.runner(
              this.root,
              'Build',
              {
                markerId: updateMarkerId(job.payload.recipe),
                recipe: job.payload.recipe,
                release: job.payload.release,
                settings: job.payload.settings,
                installationPlan: plan,
                outputRoot: target,
                customSource: sourceDownload?.plan || customSource,
                verifiedInstaller: verifiedDownload?.plan,
                runtimeRoot: join(this.root, 'runtime'),
              },
              undefined,
              showProgress,
            );
            packagingInstaller = false;
            buildTransportActive = false;
            if (result.iconPath) result.iconSha256 = await fileHash(result.iconPath);
            if (verifiedDownload) result.downloadEvidence = verifiedDownload.evidence;
            const primaryPath = (sourceDownload?.plan || customSource)?.primaryPath;
            if (primaryPath) result.installerPrimaryPath = primaryPath;
          } catch (error) {
            if (packagingInstaller) {
              const message = String(error.message).replace(/(Bearer\s+)\S+/gi, '$1[redacted]');
              const details = parsePublisherMismatch(message, job.payload.recipe);
              if (details) Object.assign(error, { code: publisherMismatchCode, details });
            }
            throw error;
          } finally {
            await sourceDownload?.cleanup();
            await verifiedDownload?.cleanup();
          }
        }
        if (!reused) {
          result.installationPlan = structuredClone(result.installationPlan || plan);
          result.installationPlanHash = hash(result.installationPlan);
          if (result.installerFacts) {
            const physicalFacts = ({ type, engine, msi }) => hash({ type, engine, msi });
            for (const candidate of candidates) {
              const bytesChanged = candidate.installerSha256 !== result.installerSha256;
              if (
                candidate.installerFacts &&
                (bytesChanged ||
                  physicalFacts(candidate.installerFacts) !== physicalFacts(result.installerFacts))
              )
                this.store.audit('worker', tenant.id, 'build.reuse.installer-facts-changed', {
                  ...(candidate.tenantId === tenant.id ? { buildId: candidate.id } : {}),
                  jobId: job.id,
                  reason: bytesChanged ? 'installer-sha256-changed' : 'installer-metadata-changed',
                });
            }
            const currentInputs = buildKeyInputs(this.root);
            if (buildKey(this.root, currentPayload, currentInputs) !== currentPayload.buildKey)
              throw Error('Build inputs changed while generating the package. Start a new build.');
            result.buildKeyVersion = scopedBuildKeyVersion;
            result.buildKey = buildKey(
              this.root,
              {
                ...currentPayload,
                installerFacts: result.installerFacts,
                installerSha256: result.installerSha256,
                installerBytes: result.installerBytes,
              },
              inputs,
            );
          }
        }
        result.buildKey ??= job.payload.buildKey;
        if (!result.contentFingerprints && this.contentRefresh)
          try {
            result.contentFingerprints = await this.contentRefresh.measure(this.root, {
              mode: 'measure',
              build: { ...result, recipe: job.payload.recipe, settings: job.payload.settings },
            });
          } catch (error) {
            this.store.audit('worker', tenant.id, 'contentRefresh.fingerprints.unavailable', {
              buildId: job.id,
              message: String(error.message || error).slice(0, 500),
            });
          }
        if (!this.attempts.currentAttempt(job)) return;
        const policySource = job.payload.runningAppDefaultInputs
          ? 'platform'
          : job.payload.recipe.runningApp?.enabled
            ? 'recipe'
            : 'none';
        let built =
          reused &&
          reused.tenantId === tenant.id &&
          reused.recipeId === recipe.id &&
          runningAppBuildPolicySource(this.store, reused) === policySource
            ? reused
            : this.store.put('build', {
                id: job.id,
                tenantId: tenant.id,
                recipeId: recipe.id,
                recipe: job.payload.recipe,
                release: job.payload.release,
                settings: job.payload.settings,
                ...result,
                runningAppDefaultInputs: job.payload.runningAppDefaultInputs
                  ? structuredClone(job.payload.runningAppDefaultInputs)
                  : undefined,
                runningAppPolicySource: policySource,
                createdAt: new Date(this.now()).toISOString(),
              });
        built = await this.installerVersionGate.check(
          built,
          () => !!this.attempts.currentAttempt(job),
        );
        if (!this.attempts.currentAttempt(job)) return;
        if (!built) throw Error('Build changed during installer inspection.');
        this.installerVersionGate.settle(built, job);
        assertInstallerVersion(built);
        settlePackageFormatDecision(this.store, built);
        result.buildId = built.id;
        if (job.retry)
          job = {
            ...job,
            retry: { ...job.retry, state: 'recovered' },
            recoveredAt: new Date(this.now()).toISOString(),
            error: undefined,
            sourceHold: undefined,
            notBefore: undefined,
            message: undefined,
          };
        // A new build can make published content comparable; assess on the next control tick.
        if (this.contentRefresh) this.contentRefresh.nextScan = 0;
        const sub = this.store.all('subscription', tenant.id).find((s) => s.recipeId === recipe.id);
        if (
          job.payload.automatic &&
          sub?.enabled &&
          sub.autoPublish &&
          !sub.paused &&
          tenant.directoryId
        ) {
          if (!job.payload.campaignId) {
            let targets;
            try {
              targets = await this.automaticTargets(tenant, recipe, job.payload.release);
            } catch (error) {
              if (!transientDeliveryError(error)) throw error;
              // The package is durable. Each publish job rechecks its specific target before writing.
              targets = this.purposes(tenant, recipe.id).map((updatesOnly) => ({
                updatesOnly,
                published: undefined,
              }));
            }
            if (!this.attempts.currentAttempt(job)) return;
            const assignJobIds = this.catchUpAssignments(tenant, recipe, targets, jobOrigin(job));
            if (assignJobIds.length) result.assignJobIds = assignJobIds;
            const currentPublications = targets.map((target) => target.published).filter(Boolean);
            if (targets.length && targets.every((t) => t.published)) {
              this.completeAutomaticUpdate(job, currentPublications, result);
              return;
            }
            if (currentPublications.length)
              this.reconcileCurrentPublications(job, currentPublications, result);
            result.publishJobIds = this.queueAutomaticUploads(
              tenant,
              recipe,
              built,
              targets,
              jobOrigin(job),
            ).map((j) => j.id);
          }
        }
        if (this.campaignActive(job) && ['publish', 'rollout'].includes(job.payload.stage))
          this.enqueue(
            'publish',
            tenant.id,
            {
              ...job.payload,
              buildId: built.id,
              publicationKey: randomUUID(),
            },
            jobOrigin(job),
          );
      } else if (job.kind === 'assign') {
        if (
          job.payload.automatic &&
          !job.payload.inheritance &&
          !job.payload.campaignId &&
          !job.payload.companionRefresh
        ) {
          const sub = this.store
            .all('subscription', tenant.id)
            .find((entry) => entry.recipeId === job.payload.recipeId);
          if (sub?.assignmentMode === 'direct' && sub.directAssignment)
            job = this.store.put('job', {
              ...job,
              payload: {
                ...job.payload,
                assignment: directAssignmentSchema.parse({
                  ...sub.directAssignment,
                  intent: 'required',
                }),
              },
            });
        }
        if (!job.payload.companionRefresh) this.guardAutomaticAssignment(job);
        if (!job.payload.assignmentAt)
          job = this.store.put('job', {
            ...job,
            payload: { ...job.payload, assignmentAt: new Date(this.now()).toISOString() },
          });
        const pub =
          job.payload.externalApp ||
          this.store.get('publication', job.payload.publicationId, tenant.id);
        if (!pub) throw new Error('Publication not found in this customer');
        if (pub.recipeId !== recipe.id)
          throw new Error('Publication not found in this deployment profile');
        const lifecycleOptions = {
          queueDeployment: false,
          requester: job.payload.lifecycleOrder || job,
        };
        if (!job.payload.inheritance)
          this.deployment.assertLifecycleAvailable?.(
            tenant.id,
            pub.appId,
            recipe.id,
            undefined,
            lifecycleOptions,
          );
        result = job.payload.companionRefresh
          ? await this.assignmentInheritance.refreshCompanion(tenant, job)
          : job.payload.inheritance
            ? await this.assignmentInheritance.assign(tenant, job)
            : await this.deployment.assign(
                tenant,
                pub,
                job.payload.assignment,
                job.payload.assignmentAt,
                {
                  requester: lifecycleOptions.requester,
                  beforeWrite: () => {
                    this.checkJobWrite(tenant, job, { publication: pub });
                    this.guardGuided(job);
                    this.guardAutomaticAssignment(job);
                    this.mspBulk?.jobGuard(job);
                  },
                  beforeStep: () => this.mspBulk?.verifyJob(job),
                },
              );
      } else if (job.kind === 'publish' && job.payload.replacement) {
        result = await this.packageRevisions.run(job, tenant);
        if (!result) return;
      } else if (job.kind === 'handover') {
        result = await this.assignmentInheritance.runHandover(tenant, job);
      } else if (job.kind === 'retire') {
        result = await this.assignmentInheritance.retire(tenant, job);
      } else if (job.kind === 'publish') {
        const build = this.store.get('build', job.payload.buildId, tenant.id);
        if (!build || build.recipeId !== recipe.id)
          throw new Error('Build not found in this deployment profile');
        let resumingUpload = !!job.result?.publicationId;
        const currentReleaseGuard = () => {
          if (automaticProfileWork(job)) this.assertCurrentUploadRelease(tenant.id, job, build);
        };
        let publication = job.result?.publicationId
          ? this.store.get('publication', job.result.publicationId, tenant.id)
          : null;
        if (job.result?.publicationId && (!publication?.appId || publication.deletedAt))
          throw Error('The recorded Intune publication is unavailable.');
        if (job.uploadDirectoryId && job.uploadDirectoryId !== tenant.directoryId)
          throw deferredDelivery('Waiting for the original Intune directory to reconnect.');
        if (!publication) {
          currentReleaseGuard();
          this.uploadGuard(tenant, job);
          const lifecycleOptions = {
            queueDeployment: false,
            newPublication: true,
            version: build.release?.version,
            updatesOnly: !!job.payload.updatesOnly,
            requester: job.payload.lifecycleOrder || job,
          };
          const uploadLifecycleGuard = () =>
            this.deployment?.assertLifecycleAvailable?.(
              tenant.id,
              null,
              recipe.id,
              undefined,
              lifecycleOptions,
            );
          uploadLifecycleGuard();
          if (job.payload.automatic && !job.payload.campaignId && this.assignmentInheritance)
            job = await this.assignmentInheritance.prepare(job, tenant, build);
          lifecycleOptions.updatesOnly = !!job.payload.updatesOnly;
          if (job.payload.automatic && !job.payload.campaignId && job.uploadAttempted === false) {
            const published = await this.inventory?.publishedRelease?.(
              tenant,
              recipe,
              build.release,
              job.payload.updatesOnly,
            );
            if (published) {
              const existingOptions = {
                queueDeployment: false,
                requester: lifecycleOptions.requester,
              };
              this.deployment?.assertLifecycleAvailable?.(
                tenant.id,
                published.appId,
                recipe.id,
                undefined,
                existingOptions,
              );
              this.completeAutomaticUpdate(job, [published], {}, (current) =>
                this.publicationFollowUps(tenant, current, published, jobOrigin(current)),
              );
              return;
            }
          }
          this.storage?.requireAvailable(build);
          if (build.updatesSupported === false && job.payload.updatesOnly)
            throw Object.assign(
              Error(
                'Configure a version probe or custom update requirement before Update publishing',
              ),
              { code: 'PUBLISH_UPDATE_PROBE_REQUIRED' },
            );
          if (isPatchBuild(build) && !job.payload.updatesOnly)
            throw Object.assign(Error(patchPurposeError), { code: 'PUBLISH_PATCH_PURPOSE' });
          let validationDecision = this.readiness?.claimOverride(build, job.payload);
          if (validationDecision?.enabled && !(await evidenceArtifact(build)))
            throw Object.assign(
              Error('Package or generated script integrity failed before publication'),
              {
                code: 'PUBLISH_PACKAGE_INTEGRITY',
              },
            );
          const previous = await this.inventory?.publication(
            tenant,
            build,
            job.payload.updatesOnly,
          );
          resumingUpload ||= !!previous;
          if (!previous && this.inventory && !job.payload.allowDuplicate) {
            const duplicates = await this.inventory.duplicates(
              tenant,
              build,
              job.payload.updatesOnly,
            );
            if (duplicates.length)
              throw Object.assign(
                Error(
                  'This version already exists in Intune. Review Deployments before creating another publication.',
                ),
                {
                  code: 'PUBLISH_DUPLICATE',
                  // Name the matching Intune apps so the operator can see what blocked the upload.
                  details: duplicateDetails(
                    job.payload.updatesOnly ? 'update' : 'install',
                    duplicates.map((app) => {
                      const bound = this.inventory.binding?.(tenant, app.id);
                      return {
                        appId: app.id,
                        name: String(app.name || ''),
                        version: String(app.version || ''),
                        line: !bound
                          ? 'unlinked'
                          : bound.recipeId !== job.payload.recipeId
                            ? 'other'
                            : bound.updatesOnly
                              ? 'update'
                              : 'install',
                      };
                    }),
                  ),
                },
              );
          }
          if (this.readiness) validationDecision = this.readiness.assertPublish(build, job.payload);
          uploadLifecycleGuard();
          this.mspManagement?.jobGuard(job);
          await this.mspBulk?.verifyJob(job);
          const companionSourceId = job.payload.inheritance?.companionSourceId;
          if (!previous && companionSourceId) {
            const available = await this.assignmentInheritance.companionSnapshot(
              tenant,
              recipe.id,
              companionSourceId,
              lifecycleOptions,
            );
            if (
              job.payload.companionTargetRevision &&
              available.revision !== job.payload.companionTargetRevision
            )
              throw Object.assign(Error('Available targets changed. Review the companion again.'), {
                code: 'REVIEW_STALE',
                status: 409,
              });
          }
          this.checkJobWrite(tenant, job, { build });
          this.guardGuided(job);
          this.uploadGuard(tenant, job);
          if (job.payload.inheritance)
            this.assignmentInheritance.guard(tenant, job.payload, lifecycleOptions);
          this.assertInstallationContext('publish', tenant.id, job.payload);
          currentReleaseGuard();
          if (!previous) {
            const uploading = this.attempts.currentAttempt(job);
            if (!uploading) return;
            job = uploading;
            const credentials = this.graph.credentials(tenant);
            this.checkJobWrite(tenant, job, { build });
            assertPublishPackageFormat(this.store, tenant.id, build);
            job = this.store.put('job', {
              ...job,
              uploadAttempted: true,
              uploadAttemptedAt: new Date(this.now()).toISOString(),
              uploadDirectoryId: tenant.directoryId,
              validationDecision,
            });
            result = await this.runner(
              this.root,
              'Publish',
              {
                build,
                displayName: profileLabel(currentRecipe),
                companyPortal: currentRecipe?.companyPortal,
                requirements: currentRecipe?.requirements,
                credentials,
                runtimeRoot: join(this.root, 'runtime'),
                publicationKey: job.payload.publicationKey,
                updatesOnly: job.payload.updatesOnly,
              },
              undefined,
              this.progress.reporter(job),
            );
            if (!this.attempts.currentAttempt(job)) return;
            if (result.detectionTransport && job.uploadedDetectionTransport !== 'file-bytes')
              job = this.store.put('job', {
                ...this.store.get('job', job.id, tenant.id),
                uploadedDetectionTransport: result.detectionTransport,
              });
          } else result = { appId: previous.appId, reused: true };
          this.progress.report(job, { step: 'confirm' });
          // The committed content property belongs to win32LobApp, so omit a base-type projection.
          const verified = await verifyWithBackoff(
            () => this.graph.request(tenant, uploadAppPath + '/' + result.appId),
            committedUpload,
            { ...this.verifyOptions, retryNotFound: true },
          );
          if (!committedUpload(verified))
            throw Error(
              `Upload returned ${result.appId}, but Intune has not confirmed committed content. FLYTIMP will check Intune again. You can also use Find upload.`,
            );
          const publishedDetectionSha256 = await this.publishedScripts(
            tenant,
            verified,
            build,
            !!(job.payload.updatesOnly ?? previous?.updatesOnly),
            job.uploadedDetectionTransport ||
              (previous?.publishedDetectionSha256 ? 'recover' : 'observe'),
            job.payload.publicationKey,
          );
          assertCreatedContext(verified, buildContext(build));
          const committing = this.attempts.currentAttempt(job);
          if (!committing) return;
          job = committing;
          publication = this.recordCommittedUpload(
            tenant,
            job,
            build,
            result.appId,
            verified.committedContentVersion,
            previous,
            { validationDecision, publishedDetectionSha256 },
          );
          job = this.store.get('job', job.id, tenant.id);
        } else result = { ...job.result };
        result.publicationId = publication.id;
        const publicationGuard = () =>
          this.checkJobWrite(tenant, job, { build, publication, resumingUpload });
        publicationGuard();
        if (publication.configurationStatus !== 'completed') {
          this.progress.report(job, { step: 'configure' });
          publication = await this.configurePublication(tenant, publication, build, () => {
            this.mspManagement?.jobGuard(job);
            this.guardGuided(job, { configuration: true });
            publicationGuard();
          });
        }
        if (!this.attempts.currentAttempt(job)) return;
        publicationGuard();
        Object.assign(result, this.publicationFollowUps(tenant, job, publication, jobOrigin(job)));
        this.recoverLifecycleUploads(job, publication);
        if (this.campaignActive(job) && job.payload.stage === 'rollout') {
          const lifecycleOptions = {
            queueDeployment: false,
            requester: job.payload.lifecycleOrder || job,
          };
          this.deployment?.assertLifecycleAvailable?.(
            tenant.id,
            result.appId,
            recipe.id,
            undefined,
            lifecycleOptions,
          );
          const rollout = this.store
            .all('rollout', tenant.id)
            .find((r) => r.recipeId === recipe.id && ['active', 'paused'].includes(r.status));
          if (rollout)
            throw Error(
              'Upload succeeded; finish the existing application rollout before starting another. The publication is available under Packages.',
            );
          const rings = ringsSchema.parse(job.payload.rings);
          const lifecycleOrder = {
            id: job.payload.lifecycleOrder?.id || job.id,
            createdAt: job.payload.lifecycleOrder?.createdAt || job.createdAt,
          };
          this.store.put('rollout', {
            tenantId: tenant.id,
            directoryId: job.payload.directoryId,
            writePolicy: null,
            recipeId: recipe.id,
            publicationId: publication.id,
            appId: result.appId,
            version: build.release.version,
            status: 'active',
            failureBreaker: true,
            reportTimes: newReportReading(this.store, tenant, result.appId),
            createdAt: new Date(this.now()).toISOString(),
            ...this.healthGates?.newStageCheck(tenant),
            // The rollout keeps the place in line of the job that created it.
            lifecycleOrder: lifecycleOrder.createdAt ? lifecycleOrder : undefined,
            campaignId: job.payload.campaignId,
            rings: rings.map((r) => ({ ...r, status: 'pending' })),
          });
        }
      } else throw new Error('Unknown job kind');
      if (!job.payload.replacement) {
        // Inheritance commits its own job together with the assignment source.
        const settled =
          job.kind === 'assign' && job.payload.inheritance && result
            ? this.store.get('job', job.id, job.tenantId)
            : null;
        const completed =
          settled?.status === 'succeeded' && settled.attemptId === job.attemptId
            ? settled
            : job.kind === 'discover'
              ? this.attempts.completeDiscoverJob(job, result)
              : this.attempts.completeAttempt(job, result);
        if (!completed) return;
        if (job.kind !== 'discover') this.recoverRetries(completed);
      }
      if (
        job.kind === 'discover' &&
        discoveryKey(recipe) === discoveryKey(this.store.get('recipe', recipe.id, tenant.id))
      ) {
        this.recoverDiscoveries(
          this.store.get('job', job.id, tenant.id),
          discoveryKey(recipe),
          new Date(this.now()).toISOString(),
        );
        this.recoverRetries(job);
      }
      this.store.audit('worker', tenant.id, `${job.kind}.succeeded`, {
        jobId: job.id,
        recipeId: recipe.id,
      });
    } catch (error) {
      // Leave shutdown-interrupted vendor transfers for the normal startup recovery.
      if (this.stopping && this.vendorAttempts.get(started)?.signal.aborted) return;
      const atFailure = this.attempts.currentAttempt(job);
      if (!job.payload.replacement) {
        if (!atFailure) return;
        // A preflight hold is computed locally, before any provider call.
        job =
          job.kind === 'discover' && job.sourceHold && !atFailure.sourceHold
            ? { ...atFailure, sourceHold: job.sourceHold }
            : atFailure;
      }
      if (
        error.versionBlock &&
        obsoleteInheritanceCopy(
          { ...job, code: error.code, versionBlock: error.versionBlock },
          this.store,
        )
      ) {
        this.attempts.finishAttempt(job, {
          status: 'cancelled',
          code: error.code,
          versionBlock: error.versionBlock,
          finishedAt: new Date(this.now()).toISOString(),
          notBefore: undefined,
          lifecycleWaitStartedAt: undefined,
          lifecycleAttentionStartedAt: undefined,
          lifecycleWaitKey: undefined,
        });
        return;
      }
      const failureBase = atFailure || job;
      if (job.kind === 'discover' && job.payload.platformSourceRecheck) {
        // The recheck never retries or reports: the open issue and its regular checks own the failure.
        const issue = this.sourceVersionCheckIssue(job);
        if (issue && issue.code === error.code && error.details)
          recordSourceObservation(this.store, issue, error);
        this.finishSourceVersionCheck(job);
        return;
      }
      if (
        job.payload?.replacement &&
        this.store.get('job', job.id, job.tenantId)?.cancelRequestedAt
      )
        return;
      if (job.kind === 'discover' && error.requestSent === false && error.host) {
        const until = error.heldBy?.until || this.now() + error.retryAfterMs;
        if (Number.isFinite(until)) {
          if (!this.automaticDiscoveryRetry(job))
            job = {
              ...job,
              sourceHold: { host: error.host, until: new Date(until).toISOString() },
            };
          error.message = this.discoveryHoldMessage({ host: error.host, until }, job);
        }
      }
      if (
        job.kind === 'discover' &&
        !sourceVerified &&
        sourceReadActive &&
        !discoveryBuildIntent(job)
      ) {
        const current = this.store.get('recipe', job.payload.recipeId, job.tenantId);
        if (
          !job.payload.campaignId &&
          current &&
          job.payload.discoveryKey &&
          job.payload.discoveryKey !== discoveryKey(current)
        ) {
          this.store.put('job', {
            ...job,
            status: 'recovered',
            recoveryReason: 'configurationChanged',
            recoveredAt: new Date(this.now()).toISOString(),
            finishedAt: new Date(this.now()).toISOString(),
            error: cleanupText(error.message),
          });
          queueFollowupCheck(this, job.tenantId, current.id, {}, jobOrigin(job));
          return;
        }
        const status = error.status ?? error.httpStatus;
        if (
          status === 401 &&
          error.code !== 'UPSTREAM_HTTP' &&
          this.automaticDiscoveryRetry(job) &&
          !job.deliveryRetry?.attempts
        ) {
          this.deferJob(job, error, true);
          return;
        }
        const classified =
          !error.code && status >= 500 && status <= 599
            ? new SourceFailureError(error.message, {
                code: 'UPSTREAM_HTTP',
                httpStatus: status,
                cause: error,
              })
            : error;
        const outcome = this.discoveryFailure(job, classified);
        job = outcome.job;
        if (outcome.waiting) {
          this.store.put('job', {
            ...job,
            status: 'queued',
            startedAt: undefined,
            error: job.retry.lastError,
          });
          this.store.audit('worker', job.tenantId, 'discover.retry.waiting', {
            jobId: job.id,
            notBefore: job.notBefore,
            code: job.code,
          });
          return;
        }
        if (job.sourceDeferred) {
          error.message =
            error.retryExhausted && !error.holdActive
              ? job.sourceReadFailed
                ? job.retry.lastError
                : 'The retry slot was after the retry window. The source check could not run; use Check now to check again.'
              : this.discoveryHoldEndedMessage(job.sourceHold || outcome.failure, job);
          error.code = outcome.failure.code;
        }
        const checkedKey = sourceReadKey;
        if (current && checkedKey === discoveryKey(current) && completedDecisionRead(job))
          this.recoverDiscoveries(job, checkedKey, new Date(this.now()).toISOString(), 'laterRead');
        const recorded =
          current && checkedKey !== discoveryKey(current)
            ? null
            : recordSourceIssue(this.store, job.tenantId, job.payload.recipeId, error, {
                job,
                failure: outcome.failure,
                exhausted: true,
              });
        if (recorded?.unchanged && plainDiscovery(job) && job.payload.scheduled) {
          this.store.remove('job', job.id);
          return;
        }
        if (recorded && plainDiscovery(job))
          job = {
            ...job,
            sourceIssueId: recorded.issue.id,
            sourceIssueFingerprint: recorded.issue.fingerprint,
            sourceIssueCountedFingerprint: recorded.issue.fingerprint,
          };
      } else if (job.kind === 'discover') {
        job = {
          ...job,
          sourceReadFailed: false,
          sourceFailure: undefined,
          sourceIssueId: undefined,
          sourceIssueFingerprint: undefined,
          sourceIssueCountedFingerprint: undefined,
          retry: undefined,
          notBefore: undefined,
          waitReason: undefined,
          message: undefined,
        };
      }
      if (job.kind === 'build' && error.code === 'STORAGE_CLEANUP_DEFERRED') {
        this.deferJob(job, error);
        return;
      }
      if (job.kind === 'build') {
        const outcome = this.buildFailure(job, error, buildTransportActive);
        job = outcome.job;
        if (outcome.waiting) {
          this.store.put('job', {
            ...job,
            status: 'queued',
            startedAt: undefined,
            error: job.retry.lastError,
          });
          this.store.audit('worker', job.tenantId, 'build.retry.waiting', {
            jobId: job.id,
            notBefore: job.notBefore,
            code: job.retry.code,
          });
          return;
        }
      }
      const replacementDirectoryChanged =
        job.payload.replacement && error.code === 'WRITE_DIRECTORY_REVIEW';
      const message = replacementDirectoryChanged
        ? 'The customer directory changed after this replacement was reviewed. Review the deployment again.'
        : String(error.message).replace(/(Bearer\s+)\S+/gi, '$1[redacted]');
      const stored = this.store.get('job', job.id, job.tenantId);
      // Replacement finalisation commits the publication and job together.
      // A subsequent audit failure must not undo that durable success.
      if (
        (job.payload.replacement || job.payload.inheritance) &&
        ['succeeded', 'recovered'].includes(stored?.status)
      )
        return;
      // Keep durable checkpoints written during the job, but let the bridge's "upload did not start" outcome win.
      const formatDecision = recordPackageFormatDecision(this.store, job, error);
      const failed = {
        ...job,
        ...(job.payload.replacement || stored?.payload.inheritance ? stored : {}),
        ...formatDecision,
      };
      if (error.code === 'INSTALLER_VERSION_MISMATCH') {
        const issue = this.store.get(
          'sourceIssue',
          `${job.tenantId}:${job.payload.recipeId}`,
          job.tenantId,
        );
        if (issue?.code === error.code)
          Object.assign(failed, {
            sourceIssueId: issue.id,
            sourceIssueFingerprint: issue.fingerprint,
            sourceIssueCountedFingerprint: issue.fingerprint,
          });
      }
      if (
        job.kind === 'publish' &&
        [supersededUploadCode, 'WRITE_VERSION_OBSOLETE'].includes(error.code) &&
        !job.uploadAttempted &&
        !job.result?.publicationId
      ) {
        this.recoverSupersededUpload(failed, error);
        return;
      }
      if (
        job.result?.publicationId &&
        [supersededUploadCode, 'WRITE_VERSION_OBSOLETE', 'WRITE_POLICY_CANCELLED'].includes(
          error.code,
        )
      ) {
        const publication = this.store.get('publication', job.result.publicationId, job.tenantId);
        if (publication && ['pending', 'failed'].includes(publication.configurationStatus))
          this.requireConfigurationReview(publication, message);
      }
      if (error.code === 'WRITE_POLICY_CANCELLED' || error.code === 'WRITE_VERSION_OBSOLETE') {
        this.store.put('job', {
          ...failed,
          status: 'cancelled',
          notBefore: undefined,
          finishedAt: new Date(this.now()).toISOString(),
          error: message,
          code: error.code,
        });
        return;
      }
      const bridgeSpawnFailed = error.syscall?.startsWith('spawn ');
      const bridgeDidNotStart = error.uploadAttempted === false || bridgeSpawnFailed;
      if (job.kind === 'publish' && !job.payload.replacement && bridgeDidNotStart) {
        failed.uploadAttempted = false;
        failed.uploadAttemptedAt = undefined;
      }
      if (isDeliveryDeferred(error) && !replacementDirectoryChanged) {
        if (this.deferJob(failed, error)) return;
      }
      const preWritePublish =
        job.kind === 'publish' &&
        !job.payload.replacement &&
        failed.uploadAttempted === false &&
        !failed.result?.publicationId;
      const permanentPublish =
        preWritePublish && (formatDecision || permanentPreWritePublishError(error));
      const retryable =
        ['assign', 'retire', 'handover'].includes(job.kind) ||
        (job.kind === 'publish' && !job.payload.replacement && failed.result?.publicationId) ||
        (job.kind === 'build' && buildTransportActive) ||
        (job.kind === 'discover' && sourceVerified);
      if (
        ((preWritePublish && !permanentPublish) ||
          (retryable &&
            (transientDeliveryError(error) || error.retryDelivery) &&
            (job.payload.automatic ||
              jobOrigin(job) === 'automatic' ||
              ['retire', 'handover'].includes(job.kind)))) &&
        this.deferJob(failed, error, true)
      )
        return;
      // Only apply fields changed by synchronous failure classification.
      const changes = Object.fromEntries(
        Object.entries(failed).filter(([key, value]) => value !== failureBase[key]),
      );
      const failure = {
        ...changes,
        status: 'failed',
        lifecycleWaitStartedAt: undefined,
        lifecycleAttentionStartedAt: undefined,
        lifecycleWaitKey: undefined,
        finishedAt: new Date(this.now()).toISOString(),
        notBefore: undefined,
        deliveryRetry:
          failed.deliveryRetry ||
          (permanentPublish ? { attempts: 0, state: 'ineligible' } : { attempts: 0 }),
        error: message,
        details: boundedErrorDetails(error.details),
        ...(failed.payload.replacement && transientDeliveryError(error)
          ? { replacementFailure: 'transient' }
          : { replacementFailure: undefined }),
        ...(typeof error.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code)
          ? { code: error.code }
          : {}),
      };
      if (job.payload.replacement) this.store.put('job', { ...failed, ...failure });
      else if (!this.attempts.finishAttempt(job, failure)) return;

      this.store.audit('worker', job.tenantId, `${job.kind}.failed`, {
        jobId: job.id,
        error: message,
      });
    } finally {
      this.vendorAttempts.delete(started);
      this.progress.end(started);
    }
  }
  guardGuided(job, options) {
    if (!job.payload.guidedId) return;
    const plan = this.store.get('deploymentFlow', job.payload.guidedId, job.tenantId);
    if (!plan || plan.status !== 'active') throw Error('Deployment is no longer active.');
    this.guidedDeployment.guard(plan, options);
  }
  guardAutomaticAssignment(job) {
    if (job.payload.inheritance) return;
    assertPublicationInstallerVersion(
      this.store,
      job.payload.publicationId &&
        this.store.get('publication', job.payload.publicationId, job.tenantId),
    );
    if (!job.payload.automatic || job.kind !== 'assign' || job.payload.campaignId) return;
    const sub = this.store
      .all('subscription', job.tenantId)
      .find((s) => s.recipeId === job.payload.recipeId);
    if (sub?.paused)
      throw deferredDelivery(
        'Automatic updates are paused. Assignment will continue after they resume.',
      );
    if (
      !sub?.enabled ||
      !sub.autoPublish ||
      sub.assignmentMode !== 'direct' ||
      !sub.directAssignment ||
      JSON.stringify(
        directAssignmentSchema.parse({ ...sub.directAssignment, intent: 'required' }),
      ) !== JSON.stringify(directAssignmentSchema.parse(job.payload.assignment))
    )
      throw deferredDelivery('Waiting for the current automatic assignment targets.');
  }
  campaignActive(job) {
    return (
      !job.payload.managedCampaign &&
      !!job.payload.campaignId &&
      this.store.get('campaign', job.payload.campaignId)?.status === 'active'
    );
  }
  /**
   * @param {object} tenant
   * @param {object} publication
   * @param {object} build
   * @param {() => void} [beforeWrite]
   * @param {{origin?: 'publication' | 'operator'}} [options] Who starts it: the automatic
   *   configuration, or an operator's retry, which may resume a handed-back operation.
   */
  // Work waiting for this publication's configuration never holds the configuration back before
  // it has written: every guard inside acts for the publication and its Intune configuration
  // operation, which this configuration resumes.
  configurePublication(tenant, publication, build, beforeWrite = () => {}, options = {}) {
    const operation = this.intuneConfiguration?.publicationOperation?.(tenant, publication);
    const identity = {
      publicationId: publication.id,
      ...(operation?.id ? { operationId: operation.id } : {}),
    };
    return withLifecycleIdentity(identity, () =>
      this.configurePublicationFor(tenant, publication, build, beforeWrite, options),
    );
  }
  async configurePublicationFor(tenant, publication, build, beforeWrite, options) {
    const { origin } = options;
    this.assertInstallationContext('publish', tenant.id, {
      recipeId: publication.recipeId,
      buildId: build?.id || publication.buildId,
    });
    const key = tenant.id + ':' + publication.id;
    this.configurationRunning ??= new ApplicationLocks(() => this.now());
    if (this.configurationRunning.has(key))
      throw applicationLockConflict(
        this.configurationRunning,
        key,
        'Publication configuration is already running.',
      );
    this.configurationRunning.add(key);
    // The lock is released on every exit, also when the local store fails before configuration starts.
    try {
      const policy = publication.automatic
        ? captureUpdatePolicy(
            this.store
              .all('subscription', tenant.id)
              .find((sub) => sub.recipeId === publication.recipeId),
          )
        : null;
      const guard = () => {
        this.assertInstallationContext('publish', tenant.id, {
          recipeId: publication.recipeId,
          buildId: build?.id || publication.buildId,
        });
        beforeWrite();
        assertIntuneWrite(this.store, tenant, {
          directoryId: publication.directoryId,
          createdAt: publication.createdAt,
          policy,
          recipeId: publication.recipeId,
          updatesOnly: publication.updatesOnly,
          build,
        });
      };
      let current = this.store.get('publication', publication.id, tenant.id);
      let started = false;
      try {
        // The configuration becomes pending only once its guard lets it start: a retry refused
        // here (another writer, a transition that has written) leaves a completed publication as
        // it was, so nothing starts to wait for a configuration that never ran. The lifecycle
        // guard every configuration stage meets decides here first.
        guard();
        this.deployment?.configurationGuard?.(tenant.id, publication.appId, publication.recipeId);
        current = this.store.put('publication', { ...current, configurationStatus: 'pending' });
        started = true;
        await this.profileDependencies?.applyPublication(tenant, current, { beforeWrite: guard });
        guard();
        await this.installerFamilies?.applyPublication(tenant, current, build, guard);
        guard();
        await this.assignmentControls?.applyPublication(tenant, current, build, {
          beforeWrite: guard,
        });
        guard();
        await this.intuneConfiguration?.applyPublication(tenant, current, {
          beforeWrite: guard,
          origin,
        });
        guard();
        return this.store.put('publication', {
          ...this.store.get('publication', current.id, tenant.id),
          configurationStatus: 'completed',
          configurationError: undefined,
          configurationRetry: undefined,
        });
      } catch (error) {
        // A retry refused before it started leaves a completed publication, or one handed to an
        // operator, exactly as it was: the retry loop never picks up what only the operator retries.
        if (
          !started &&
          (current?.configurationStatus === 'completed' ||
            current?.configurationRetry?.state === 'operator')
        )
          throw error;
        const deferred = isDeliveryDeferred(error),
          cancelled = [
            'WRITE_POLICY_CANCELLED',
            'WRITE_VERSION_OBSOLETE',
            'WRITE_CONFIGURATION_REVIEW',
            supersededUploadCode,
          ].includes(error.code),
          attempts = (current.configurationRetry?.attempts || 0) + Number(!deferred);
        this.store.put('publication', {
          ...this.store.get('publication', current.id, tenant.id),
          configurationStatus: deferred ? 'pending' : 'failed',
          configurationError: cleanupText(error.message),
          configurationRetry: {
            attempts,
            ...(cancelled ? { state: 'operator' } : {}),
            notBefore: new Date(
              this.now() + (deferred ? guardRetryMs : deliveryRetryDelay(attempts, this.random)),
            ).toISOString(),
          },
        });
        if (deferred || cancelled) throw error;
        throw Object.assign(
          Error(
            'Upload is committed, but publication configuration needs recovery: ' + error.message,
            { cause: error },
          ),
          { code: error.code, retryDelivery: attempts <= maxDeliveryRetries },
        );
      }
    } finally {
      this.configurationRunning.delete(key);
    }
  }
  configurationPaused(tenantId, recipeId) {
    return automaticUpdatesPaused(
      this.store.get('subscription', `${tenantId}:${recipeId}`, tenantId),
    );
  }
  requireConfigurationReview(publication, message, { handedBack = false } = {}) {
    if (publication.configurationRetry?.state === 'operator') return;
    this.store.put('publication', {
      ...publication,
      configurationStatus: 'failed',
      configurationError: message,
      configurationRetry: {
        attempts: publication.configurationRetry?.attempts || 0,
        state: 'operator',
        ...(handedBack ? { handedBackAt: new Date(this.now()).toISOString() } : {}),
      },
    });
  }
  checkConfigurationRecovery(tenant, publication, job = undefined) {
    const cutoff = this.now() - deliveryRecoveryAgeMs;
    let message;
    if (publication.configurationRetry?.state === 'operator') {
      message =
        publication.configurationError || 'Review the publication before retrying configuration.';
    } else if (publicationRecordedAt(publication, job) < cutoff) {
      message = 'The automatic configuration recovery period ended. Review this publication.';
    } else if (
      !tenant?.directoryId ||
      reviewedDirectory(tenant, publication) !== tenant.directoryId ||
      (job && uploadDirectory(job) && uploadDirectory(job) !== tenant.directoryId)
    ) {
      message =
        'The Intune directory changed. Review this publication before retrying configuration.';
    } else if (job ? job.payload?.automatic || job.payload?.writePolicy : publication.automatic) {
      const holder = highestPublishedVersion(
        this.store,
        tenant,
        publication.recipeId,
        publication.updatesOnly,
      );
      if (holder && compareVersions(holder.version, publication.version) > 0)
        message = `Version ${holder.version} already holds this deployment line. Review the older publication before configuring it.`;
    }
    if (message) {
      this.requireConfigurationReview(publication, message);
      throw Object.assign(Error(message), { code: 'WRITE_CONFIGURATION_REVIEW', status: 409 });
    }
  }
  // A pending configuration that neither its upload job nor this retry loop can finish (no package to
  // configure from, or its automatic attempts are used up) would hold its app until every waiting job
  // timed out. It goes to an operator with an attention item; nothing is undone.
  handBackOwnerlessConfiguration() {
    const pending = this.store
      .all('publication')
      .filter(
        (p) =>
          !p.deletedAt &&
          p.appId &&
          p.configurationStatus === 'pending' &&
          p.configurationRetry?.state !== 'operator' &&
          !this.configurationRunning?.has(p.tenantId + ':' + p.id) &&
          ((p.configurationRetry?.attempts || 0) > maxDeliveryRetries ||
            !p.buildId ||
            !this.store.get('build', p.buildId, p.tenantId)),
      );
    if (!pending.length) return;
    const jobs = this.store
      .overviews('job')
      .filter((job) => job.kind === 'publish' && !job.payload?.replacement);
    for (const publication of pending) {
      const owned = jobs.some(
        (j) =>
          j.tenantId === publication.tenantId &&
          (j.result?.publicationId === publication.id ||
            j.payload?.publicationKey === publication.id) &&
          (inFlight(j) || jobRetryWorkflow(this.store.get('job', j.id, j.tenantId) || j)),
      );
      if (owned) continue;
      this.requireConfigurationReview(
        publication,
        !publication.buildId || !this.store.get('build', publication.buildId, publication.tenantId)
          ? missingBuildConfigurationMessage
          : 'No automatic step can finish this publication configuration. Review the publication, then retry its configuration.',
        { handedBack: true },
      );
    }
  }
  async retryPublicationConfiguration() {
    this.handBackOwnerlessConfiguration();
    const publications = this.store
      .all('publication')
      .filter(
        (p) =>
          !p.deletedAt &&
          p.appId &&
          ['failed', 'pending'].includes(p.configurationStatus) &&
          p.configurationRetry?.state !== 'operator' &&
          (p.configurationRetry?.attempts || 0) <= maxDeliveryRetries &&
          this.now() >=
            (p.configurationRetry?.notBefore
              ? Date.parse(p.configurationRetry.notBefore)
              : p.configurationStatus === 'pending'
                ? Date.parse(p.updatedAt) + staleConfigurationMs
                : 0),
      );
    if (!publications.length) return;
    const jobs = this.store
      .overviews('job')
      .filter((job) => job.kind === 'publish' && !job.payload?.replacement);
    let processed = 0;
    for (const publication of publications) {
      if (processed >= 3) break;
      const tenant = this.store.get('tenant', publication.tenantId);
      const key = publication.tenantId + ':' + publication.id;
      if (!tenant || this.configurationRunning?.has(key)) continue;
      const matches = jobs.filter(
        (j) =>
          j.tenantId === tenant.id &&
          (j.result?.publicationId === publication.id ||
            j.payload?.publicationKey === publication.id) &&
          (inFlight(j) ||
            (finishedFailure(j) &&
              (j.result?.publicationId === publication.id || unresolvedUpload(j)))),
      );
      const owner =
        matches.find(inFlight) ||
        matches.find((j) => j.result?.publicationId === publication.id) ||
        matches.find(unresolvedUpload);
      const job = owner && this.store.get('job', owner.id, tenant.id);
      if (job && (inFlight(job) || jobRetryWorkflow(job))) continue;
      try {
        this.checkConfigurationRecovery(tenant, publication, job);
      } catch (error) {
        if (error.code === 'WRITE_CONFIGURATION_REVIEW') continue;
        throw error;
      }
      if (publication.automatic && this.configurationPaused(tenant.id, publication.recipeId))
        continue;
      if (uploadConnectionUnavailable(tenant)) continue;
      const build = this.store.get('build', publication.buildId, tenant.id);
      if (!build) continue;
      processed++;
      if (job) {
        this.store.put('job', {
          ...job,
          result: { ...job.result, appId: publication.appId, publicationId: publication.id },
          status: 'queued',
          notBefore: undefined,
          startedAt: undefined,
          finishedAt: undefined,
          error: undefined,
        });
      } else {
        try {
          // Outside any job, the locks this retry takes belong to the publication.
          await withLockHolder({ type: 'publication', id: publication.id }, () =>
            this.configurePublication(tenant, publication, build, () => {
              const current = this.store.get('tenant', tenant.id);
              this.checkConfigurationRecovery(current, publication);
            }),
          );
        } catch (error) {
          this.logTickFailure('publication.configuration.retry.failed', error, {
            publicationId: publication.id,
          });
        }
      }
    }
  }
  // A transient failure of the read-only validation before the ring lock retries on the delivery
  // back-off with its own count of consecutive failures, which a successful validation resets. It
  // never counts as a delivery attempt and keeps the ring's lifecycle wait clock. The same limit as
  // delivery retries pauses the ring, with the same message.
  validationRetry(rolloutId, index, error) {
    const status = error?.status ?? error?.httpStatus;
    if (status === 401 || isDeliveryDeferred(error) || !transientDeliveryError(error)) return false;
    const rollout = this.store.get('rollout', rolloutId);
    if (rollout?.status !== 'active') return true;
    const retry = rollout.deliveryRetry?.index === index ? rollout.deliveryRetry : undefined;
    // While a write waits for confirmation the failure never counts: the ring retries after the
    // guard interval, so expiry reconciliation can still settle that write.
    if (rollout.rings?.[index]?.assignmentPending) {
      const notBefore = new Date(this.now() + guardRetryMs).toISOString();
      this.store.put('rollout', {
        ...rollout,
        deliveryRetry: {
          ...retry,
          index,
          attempts: retry?.attempts || 0,
          notBefore,
          code: error.code,
          error: cleanupText(error.message),
        },
      });
      this.logTickFailure('ring.retry.waiting', error, { rolloutId, notBefore });
      return true;
    }
    const validationFailures = (retry?.validationFailures || 0) + 1;
    if (validationFailures > maxDeliveryRetries) {
      this.handleRolloutError(rollout, index, error, false, { exhausted: true });
      return true;
    }
    const notBefore = new Date(
      this.now() + deliveryRetryDelay(validationFailures, this.random),
    ).toISOString();
    this.store.put('rollout', {
      ...rollout,
      deliveryRetry: {
        ...retry,
        index,
        attempts: retry?.attempts || 0,
        validationFailures,
        notBefore,
        code: error.code,
        error: cleanupText(error.message),
      },
    });
    this.logTickFailure('ring.retry.waiting', error, { rolloutId, notBefore });
    return true;
  }
  handleRolloutError(rollout, index, error, pendingRead = false, { exhausted = false } = {}) {
    if (['WRITE_POLICY_CANCELLED', 'WRITE_VERSION_OBSOLETE'].includes(error.code)) {
      this.store.put('rollout', {
        ...rollout,
        lifecycleWait: undefined,
        status: 'cancelled',
        code: error.code,
        error: cleanupText(error.message),
        deliveryRetry: undefined,
      });
      return;
    }
    const retry = rollout.deliveryRetry?.index === index ? rollout.deliveryRetry : undefined;
    const status = error.status ?? error.httpStatus;
    const credentials =
      error.code === 'GRAPH_AUTHENTICATION_FAILED' || (status === 401 && retry?.authRetried);
    const transient = !credentials && transientDeliveryError(error);
    const deferred = isDeliveryDeferred(error) || (pendingRead && transient);
    const attempts = (retry?.attempts || 0) + Number(!deferred);
    if (!exhausted && (deferred || (transient && attempts <= maxDeliveryRetries))) {
      // A lifecycle wait keeps one clock: back-off, and a six-hour attention item.
      const wait = isLifecycleConflict(error)
        ? lifecycleWait(error, rollout.lifecycleWait, this.now(), this.store, rollout.tenantId)
        : undefined;
      const notBefore = new Date(
        this.now() +
          (wait
            ? lifecycleRetryDelay(wait.startedAt, this.now())
            : deferred
              ? guardRetryMs
              : deliveryRetryDelay(attempts, this.random)),
      ).toISOString();
      this.store.put('rollout', {
        ...rollout,
        lifecycleWait: wait,
        deliveryRetry: {
          index,
          attempts,
          notBefore,
          code: error.code,
          error: cleanupText(error.message),
          authRetried: retry?.authRetried || status === 401,
          // Only a successful validation ends a run of validation failures.
          ...(retry?.validationFailures ? { validationFailures: retry.validationFailures } : {}),
        },
      });
      this.logTickFailure('ring.retry.waiting', error, { rolloutId: rollout.id, notBefore });
      return;
    }
    const detail = cleanupText(error.message);
    const reason = credentials
      ? 'Intune rejected the customer credentials after a token refresh. Review the Intune connection.'
      : transient
        ? `Delivery retries were exhausted. ${detail}`
        : detail;
    const rings = rollout.rings;
    if (index < rings.length)
      rings[index] = {
        ...rings[index],
        status: 'error',
        error: reason,
        code: error.code,
      };
    this.store.put('rollout', {
      ...rollout,
      rings,
      status: 'paused',
      deliveryRetry: undefined,
      lifecycleWait: undefined,
      ...(index === rings.length ? { healthPause: { index, reason } } : {}),
    });
    this.store.audit('scheduler', rollout.tenantId, 'ring.failed', {
      rolloutId: rollout.id,
      ...(rollout.stageCheck ? { directoryId: rollout.healthDirectoryId } : {}),
      error: reason,
    });
  }
  checkRolloutWrite(tenant, rollout) {
    const publication =
      rollout.publicationId && this.store.get('publication', rollout.publicationId, tenant.id);
    const policy = legacyAutomaticRollout(this.store, rollout)
      ? { id: `${tenant.id}:${rollout.recipeId}`, kind: 'subscription' }
      : rollout.writePolicy;
    return assertIntuneWrite(this.store, tenant, {
      directoryId: rollout.directoryId ?? publication?.directoryId,
      createdAt: rollout.createdAt,
      policy,
      recipeId: rollout.recipeId,
      updatesOnly: rollout.updatesOnly ?? publication?.updatesOnly,
      version:
        policy && rollout.status === 'active' ? rollout.version || publication?.version : undefined,
      publication,
    });
  }
  assertCampaignTarget(tenant, { campaignTargetId }) {
    if (campaignTargetId)
      this.mspManagement?.jobGuard({
        tenantId: tenant.id,
        payload: { managedCampaign: true, campaignTargetId },
      });
  }
  // Another operation works with this app, so the worker leaves it alone for now.
  appBusy({ tenantId, appId, recipeId }) {
    return !!(
      this.deployment?.locks?.has(tenantId + ':' + appId) ||
      this.storage?.locked ||
      this.retentionRecovery?.activeAutomaticCleanup(tenantId, appId, recipeId)
    );
  }
  // The stages a stopped rollout goes on with now, or a note on what stands in the way and what to
  // do about it. Nothing is stored.
  continuation(tenant, rollout) {
    const refused = (
        note,
        advice = 'To continue, resolve this first, then open this review again.',
      ) => ({ canContinue: false, note: `${note} ${advice}`, rings: rollout.rings }),
      plan = /** @type {{ rings?: any[], pauseReason?: string }} */ (
        this.plannedRings(rollout) || { rings: rollout.rings }
      ),
      active = /** @type {typeof rollout} */ ({ ...rollout, status: 'active' });
    if (plan.pauseReason) return refused(plan.pauseReason);
    try {
      this.assertCampaignTarget(tenant, active);
      this.checkRolloutWrite(tenant, active);
      this.deployment?.assertLifecycleAvailable?.(
        tenant.id,
        active.appId,
        active.recipeId,
        undefined,
        { rollout: active },
      );
    } catch (error) {
      if (error.code === 'WRITE_VERSION_OBSOLETE')
        return refused(error.message, 'Keep this update stopped and review the newer version.');
      // The usual text promises that delivery goes on by itself afterwards. A stopped one does not.
      return refused(
        error.code === 'WRITE_POLICY_PAUSED'
          ? 'Automatic updates are paused.'
          : cleanupText(error.message),
      );
    }
    if (this.store.get('tenant', tenant.id).connectionStatus === 'error')
      return refused('The last connection to Intune failed. Check the connection.');
    if (this.appBusy(active))
      return refused(
        'Another operation is working with this application.',
        'Wait until it has finished, then open this review again.',
      );
    return { canContinue: true, note: undefined, rings: plan.rings };
  }
  automaticRingPolicyId(rollout) {
    if (rollout.writePolicy?.kind === 'subscription') return rollout.writePolicy.id;
    if (legacyAutomaticRollout(this.store, rollout))
      return `${rollout.tenantId}:${rollout.recipeId}`;
  }
  automaticRingConfiguration(rollout) {
    const id = this.automaticRingPolicyId(rollout);
    if (!id) return;
    return (
      this.store.get('subscription', id, rollout.tenantId)?.rings ||
      this.store.get('ringTemplate', rollout.tenantId)?.rings
    );
  }
  automaticRingModeChanged(rollout) {
    const id = this.automaticRingPolicyId(rollout);
    const policy = id && this.store.get('subscription', id, rollout.tenantId);
    if (!policy?.enabled || !policy.autoPublish) return false;
    const publication =
      rollout.publicationId &&
      this.store.get('publication', rollout.publicationId, rollout.tenantId);
    return effectiveAssignmentMode(policy, publication) !== 'rings';
  }
  pauseRolloutForRingReview(rollout, code, reason) {
    const paused = this.store.put('rollout', {
      ...rollout,
      status: rollout.status === 'cancelled' ? 'cancelled' : 'paused',
      code,
      pauseReason: reason,
      reviewRequiredAt:
        rollout.reviewSeverity === 'critical'
          ? rollout.reviewRequiredAt || new Date(this.now()).toISOString()
          : rollout.reviewRequiredAt,
      deliveryRetry: undefined,
    });
    this.store.audit('scheduler', rollout.tenantId, 'ring.failed', {
      rolloutId: rollout.id,
      error: reason,
    });
    return paused;
  }
  reviewCancelledRingWrite(rollout) {
    if (rollout.reviewSeverity === 'critical' && rollout.reviewRequiredAt) return;
    const pending = rollout.rings?.find(
      (ring) => ring.assignmentPending?.acceptedId,
    )?.assignmentPending;
    if (!pending) return;
    const target = pending.body?.target;
    this.pauseRolloutForRingReview(
      { ...rollout, reviewSeverity: 'critical' },
      'RING_ASSIGNMENT_SCOPE_CHANGED',
      `Intune app ${rollout.appId} has an acknowledged assignment for target ${target?.groupId || target?.['@odata.type'] || pending.acceptedId} that was not verified before cancellation. Review coverage in Intune.`,
    );
  }
  // The stages a rollout goes on with under its update policy now, or why it cannot. Undefined
  // without such a policy.
  plannedRings(rollout, reviewed = rollout.ringPolicyReviewed) {
    if (this.automaticRingModeChanged(rollout))
      return {
        code: 'RING_ASSIGNMENT_MODE_CHANGED',
        pauseReason:
          'The automatic assignment mode changed. Review the rollout and its update policy.',
      };
    const live = this.automaticRingConfiguration(rollout);
    const configured = requiredRolloutRings(live);
    if (configured) return mergeRolloutRings(configured, rollout);
    if (live !== undefined || reviewed)
      return {
        code: 'RING_SEQUENCE_REVIEW',
        pauseReason:
          'The automatic policy has no valid Required rings. Review the rollout and its update policy.',
      };
  }
  refreshPendingRings(rollout) {
    if (rollout.status !== 'active') return rollout;
    const planned = this.plannedRings(rollout);
    if (!planned) return rollout;
    if (planned.pauseReason)
      return this.pauseRolloutForRingReview(rollout, planned.code, planned.pauseReason);
    return rollout.ringPolicyReviewed &&
      revisionHash(planned) ===
        revisionHash({ rings: rollout.rings, supersededRings: rollout.supersededRings })
      ? rollout
      : this.store.put('rollout', { ...rollout, ...planned, ringPolicyReviewed: true });
  }
  // One more question after everything else allows a stage: do the results of the stage before it
  // allow it too? Returns the stored rollout: with a `stageWait` it waits for more of them, and null
  // is a stop for a decision, as for the breaker. This only holds a stage back. An error is never an
  // answer, so the caller writes nothing and asks again.
  askStage(rollout) {
    try {
      const now = this.now(),
        index = stageToCheck(rollout, now);
      if (index === null)
        return rollout.stageWait
          ? this.store.put('rollout', { ...rollout, stageWait: undefined })
          : rollout;
      const check = judgeStage(rollout, index, latestReport(this.store, rollout), now);
      // An approval of this stage is announced on this evidence only.
      if (check.result === 'passed')
        return rollout.stagePassed === index
          ? rollout
          : this.store.put('rollout', { ...rollout, stagePassed: index, stageWait: undefined });
      // Like the breaker: only an update that may be written now waits or stops.
      this.checkRolloutWrite(this.store.get('tenant', rollout.tenantId), rollout);
      if (check.result === 'waiting') {
        const wait = stageWait(this.store, rollout, index, check);
        return rollout.stageWait?.detail === wait.detail
          ? rollout
          : this.store.put('rollout', { ...rollout, stageWait: wait, stagePassed: undefined });
      }
      this.stopRollout(rollout, stageStop(this.store, rollout, index, check, now), {
        action: 'rollout.stopped',
        index,
      });
      return null;
    } catch (error) {
      // A refusal of the write gate says itself what to do.
      if (error.status) throw error;
      console.error('ring.check.failed', rollout.id, cleanupText(error.message));
      throw Object.assign(
        Error(
          'The device results of the previous stage could not be checked. The server log has the cause. Choose “Resume rollout” to check them again.',
        ),
        { status: 503, code: 'STAGE_CHECK_FAILED' },
      );
    }
  }
  // Every stop for a decision, by the breaker or by the check between two stages.
  stopRollout(rollout, stop, { action, ...detail }) {
    this.store.transaction(() => {
      this.store.put('rollout', stopped(rollout, stop));
      this.store.audit('scheduler', rollout.tenantId, action, {
        ...stopEntry(this.store, rollout, () => `${stop.title}. ${stop.detail}`),
        ...detail,
      });
    });
  }
  checkRingBreaker(tenant, rollout) {
    if (rollout.failureBreaker !== true) return rollout;
    const report = this.deviceReporting?.latestReport?.(tenant, rollout.appId),
      now = this.now(),
      breakerEvidence = ringBreakerEvidence(rollout, tenant, report, now);
    if (breakerEvidence?.state === 'tripped') {
      this.checkRolloutWrite(tenant, rollout);
      const { index, failed, reported, threshold } = breakerEvidence,
        check = breakerCheck(breakerEvidence, rolloutReport(rollout, report));
      this.stopRollout(
        {
          ...rollout,
          // A coverage review stays open beside the stop, with its own reason.
          pauseReason: rollout.reviewRequiredAt ? rollout.pauseReason : 'failure breaker',
          breakerEvidence,
        },
        stageStop(this.store, rollout, index + 1, check, now),
        { action: 'ring.breaker.paused', index, failed, reported, threshold },
      );
      return null;
    }
    return JSON.stringify(breakerEvidence) === JSON.stringify(rollout.breakerEvidence)
      ? rollout
      : this.store.put('rollout', { ...rollout, breakerEvidence });
  }
  recordRingAssignment(rollout, index, body, accepted, target) {
    const writtenAt = new Date(this.now()).toISOString();
    const ring = rollout.rings[index];
    const pending = ring.assignmentPending;
    const matchesPending = pending?.target === target;
    rollout.rings[index] = {
      ...ring,
      status: 'partial',
      assignmentPending: matchesPending ? undefined : pending,
      assignmentFirstWrittenAt:
        ring.assignmentFirstWrittenAt ??
        (matchesPending && pending.includes ? (ring.assignmentIntendedAt ?? pending.at) : null),
      assignmentWrittenAt: ring.assignmentIds?.includes(accepted.id)
        ? (ring.assignmentWrittenAt ?? writtenAt)
        : matchesPending
          ? pending.at
          : writtenAt,
      assignmentIds: [...new Set([...(ring.assignmentIds || []), accepted.id])],
      assignmentSnapshots: [
        ...(ring.assignmentSnapshots || []).filter((row) => row.id !== accepted.id),
        { ...body, ...accepted },
      ],
    };
    const baseline = ringScopeRows(rollout);
    if (baseline)
      rollout.assignmentScope = {
        appId: rollout.appId,
        rows: ringAssignmentScope([...baseline.filter((row) => row.id !== accepted.id), accepted]),
      };
    return this.store.put('rollout', rollout);
  }
  recordRingAssignmentAbsence(rollout, index, readStarted) {
    const ring = rollout.rings[index];
    const pending = ring.assignmentPending;
    if (
      pending.acceptedId ||
      !(readStarted >= pendingRingAssignmentAt(ring) + ASSIGNMENT_SETTLE_MS) ||
      readStarted <= (pending.absentReadAt ?? -Infinity)
    )
      return null;
    const confirmed = pending.absentReadAt >= pendingRingAssignmentAt(ring) + ASSIGNMENT_SETTLE_MS;
    rollout.rings[index] = {
      ...ring,
      assignmentPending: confirmed ? undefined : { ...pending, absentReadAt: readStarted },
      ...(confirmed ? { assignmentConfirmedAbsentAt: new Date(this.now()).toISOString() } : {}),
    };
    const saved = this.store.put('rollout', rollout);
    return confirmed ? saved : null;
  }
  async reconcileExpiredRingAssignment(rollout, index) {
    const tenant = this.store.get('tenant', rollout.tenantId);
    const pending = rollout.rings[index].assignmentPending;
    const started = this.now();
    let read, scopeError;
    if (
      tenant?.directoryId &&
      reviewedDirectory(tenant, rollout) === tenant.directoryId &&
      tenant.connectionStatus !== 'disconnected'
    ) {
      try {
        read = await readPendingRingTarget(this.graph, tenant, rollout, index);
        if (ringScopeRows(rollout)) {
          const rows = await this.graph.list(
            tenant,
            `/deviceAppManagement/mobileApps/${rollout.appId}/assignments`,
          );
          assertRingAssignmentScope(rollout, rows, read.body, pending);
          read.matches = rows.filter((row) => row.id && sameAssignmentTarget(row, read.body));
        }
      } catch (error) {
        if (error.code === 'RING_ASSIGNMENT_SCOPE_CHANGED') scopeError = error;
        read = undefined;
        // The visible stage error retains the uncertain dispatch for other write guards.
      }
    }
    const current = this.store.get('rollout', rollout.id);
    const ring = current?.rings[index];
    if (
      !['active', 'paused'].includes(current?.status) ||
      ring?.assignmentPending?.at !== pending.at ||
      ring.assignmentPending.target !== pending.target
    )
      return null;
    if (scopeError) {
      this.pauseRolloutForRingReview(
        { ...current, reviewSeverity: 'critical' },
        scopeError.code,
        scopeError.message,
      );
      return null;
    }
    if (
      read?.matches.length === 1 &&
      ringAssignmentFromDispatch(read.matches[0], read.body, pending)
    )
      return this.recordRingAssignment(current, index, read.body, read.matches[0], pending.target);
    if (read?.matches.length === 0 && !pending.acceptedId)
      return this.recordRingAssignmentAbsence(current, index, started);
    if (read && pending.acceptedId) {
      this.pauseRolloutForRingReview(
        { ...current, reviewSeverity: 'critical' },
        'RING_ASSIGNMENT_SCOPE_CHANGED',
        missingRingCoverage(current.appId, read.body),
      );
      return null;
    }
    this.handleRolloutError(current, index, ringAssignmentUnconfirmed());
    return null;
  }
  async rings() {
    if (this.ringsBusy) return;
    this.ringsBusy = true;
    try {
      rollouts: for (const { id } of this.store.all('rollout')) {
        // Earlier rollouts may have awaited Graph while the operator edited this one.
        const stored = this.store.get('rollout', id);
        if (!stored) continue;
        if (stored.status === 'cancelled') {
          this.reviewCancelledRingWrite(stored);
          continue;
        }
        let original = this.refreshPendingRings(stored);
        if (original.status === 'completed') {
          // 0.53 keeps predecessor assignments. Discard old pending retirement state.
          if (original.retirement)
            this.store.put('rollout', { ...original, retirement: undefined });
          continue;
        }
        if (['active', 'paused'].includes(original.status)) {
          const expired = original.rings.findIndex(
            (ring) =>
              ring.status !== 'error' &&
              this.now() >= pendingRingAssignmentAt(ring) + ringAssignmentConfirmationMs,
          );
          if (expired >= 0) {
            original = await this.reconcileExpiredRingAssignment(original, expired);
            if (!original) continue;
          }
        }
        let waiting = false;
        if (original.status === 'active' && original.failureBreaker === true) {
          const tenant = this.store.get('tenant', original.tenantId);
          if (tenant?.directoryId && reviewedDirectory(tenant, original) === tenant.directoryId) {
            try {
              const checked = this.checkRingBreaker(tenant, original);
              if (!checked) continue;
              original = checked;
              // A stop is final: this pass reads and writes nothing more of the rollout.
              const asked = this.askStage(original);
              if (!asked) continue;
              original = asked;
              waiting = !!asked.stageWait;
            } catch (error) {
              if (!(Date.parse(original.deliveryRetry?.notBefore) > this.now()))
                this.handleRolloutError(
                  { ...original, stageWait: undefined },
                  original.rings.findIndex((ring) => ring.status !== 'assigned'),
                  error,
                );
              continue;
            }
          }
        }
        const index = waiting ? null : nextRing(original, this.now());
        // A lifecycle wait belongs to a due ring. Without one, nothing is waiting any more.
        if (index === null && original.lifecycleWait)
          original = this.store.put('rollout', { ...original, lifecycleWait: undefined });
        const retryIndex = index ?? original.rings?.length ?? 0;
        const waitingToRetry = () =>
          original.deliveryRetry?.index === retryIndex &&
          Date.parse(original.deliveryRetry.notBefore) > this.now();
        if (
          index === null &&
          original.status === 'active' &&
          (original.writePolicy || legacyAutomaticRollout(this.store, original))
        ) {
          try {
            const tenant = this.store.get('tenant', original.tenantId);
            this.checkRolloutWrite(tenant || { id: original.tenantId }, original);
            if (original.deliveryRetry?.code?.startsWith('WRITE_'))
              original = this.store.put('rollout', { ...original, deliveryRetry: undefined });
          } catch (error) {
            if (!waitingToRetry()) this.handleRolloutError(original, retryIndex, error);
            continue;
          }
        }
        if (waitingToRetry()) continue;
        if (
          index === null &&
          original.status === 'active' &&
          !original.healthPolicy?.enabled &&
          original.rings.length &&
          original.rings.every((ring) => ring.status === 'assigned')
        ) {
          this.store.put('rollout', { ...original, status: 'completed', deliveryRetry: undefined });
          continue;
        }
        if (
          index === null &&
          original.status === 'active' &&
          original.healthPolicy?.enabled &&
          original.rings.every((r) => r.status === 'assigned')
        ) {
          try {
            const tenant = this.store.get('tenant', original.tenantId);
            this.checkRolloutWrite(tenant || { id: original.tenantId }, original);
            if (await this.healthGates?.before('rollout', original.id, original.rings.length)) {
              const latest = this.store.get('rollout', original.id);
              if (
                latest?.status === 'active' &&
                latest.rings.length === original.rings.length &&
                latest.rings.every((ring) => ring.status === 'assigned')
              ) {
                this.checkRolloutWrite(tenant, latest);
                this.store.put('rollout', {
                  ...latest,
                  status: 'completed',
                  deliveryRetry: undefined,
                });
              }
            }
          } catch (error) {
            const latest = this.store.get('rollout', original.id);
            if (latest?.status === 'active')
              this.handleRolloutError(latest, original.rings.length, error);
          }
          continue;
        }
        if (index === null) continue;
        let rollout = original;
        const tenant = this.store.get('tenant', rollout.tenantId),
          lock = rollout.tenantId + ':' + rollout.appId,
          locks = this.deployment?.locks;
        if (this.appBusy(rollout)) continue;
        let dispatchedAssignment = false;
        let lockHeld = false;
        try {
          // Group and filter validation reads Graph before the per-app lock; everything else runs
          // under it. Targets changed meanwhile are validated again on the next pass. A ring with
          // an unconfirmed write was validated before that write; it goes straight to the locked
          // path, whose final guard still runs.
          const ringExcludes = (stages) => [
            ...new Set(stages.flatMap((r) => r.excludeGroupIds || [])),
          ];
          const validatedTargets = (stages, stage) =>
            JSON.stringify([stage.groupIds, ringExcludes(stages), stage.filter?.id ?? null]);
          const validated = validatedTargets(rollout.rings, rollout.rings[index]);
          // A non-mutating probe of the write gate (connection, directory, write policy): when it
          // would defer or refuse, nothing is read from Graph here. The locked path runs the real
          // check, which waits, asks for review or cancels as before.
          let gateOpen = true;
          try {
            this.checkRolloutWrite(tenant || { id: rollout.tenantId }, rollout);
          } catch {
            gateOpen = false;
          }
          const validationKey = rollout.id + ':' + index;
          const validations = (this.ringValidations ||= new Map());
          const reused = validations.get(validationKey);
          if (
            gateOpen &&
            !rollout.rings[index].assignmentPending &&
            !(reused?.targets === validated && this.now() - reused.at < ringValidationReuseMs)
          ) {
            try {
              await this.graph.validateGroups(tenant, [
                ...rollout.rings[index].groupIds,
                ...ringExcludes(rollout.rings),
              ]);
              await this.assignmentControls?.validate(tenant, [rollout.rings[index]]);
            } catch (error) {
              if (!this.validationRetry(rollout.id, index, error)) throw error;
              continue;
            }
            for (const [key, entry] of validations)
              if (this.now() - entry.at >= ringValidationReuseMs) validations.delete(key);
            validations.set(validationKey, { targets: validated, at: this.now() });
            // A successful validation ends a run of consecutive validation failures.
            const latest = this.store.get('rollout', id);
            if (latest?.deliveryRetry?.validationFailures)
              this.store.put('rollout', {
                ...latest,
                deliveryRetry: { ...latest.deliveryRetry, validationFailures: undefined },
              });
          }
          rollout = this.store.get('rollout', id);
          if (
            !rollout ||
            nextRing(rollout, this.now()) !== index ||
            validatedTargets(rollout.rings, rollout.rings[index]) !== validated ||
            this.appBusy(rollout)
          )
            continue;
          locks?.add(lock, { type: 'rollout', id: rollout.id });
          lockHeld = true;
          const directoryId = this.checkRolloutWrite(tenant || { id: rollout.tenantId }, rollout);
          // Never write unvalidated targets: a gate that opened meanwhile is validated next pass.
          if (!gateOpen) continue;
          if (rollout.directoryId === undefined)
            rollout = this.store.put('rollout', { ...rollout, directoryId });
          if (
            this.healthGates &&
            !(await this.healthGates.before('rollout', rollout.id, index, {
              revalidatePopulation: true,
            }))
          )
            continue;
          rollout = this.store.get('rollout', id);
          if (!rollout || nextRing(rollout, this.now()) !== index) continue;
          // The rollout's place in line decides against a transition, as on the transition's side.
          this.deployment?.assertLifecycleAvailable?.(
            tenant.id,
            rollout.appId,
            rollout.recipeId,
            undefined,
            { rollout },
          );
          // The blocker is gone: the wait ends here, before any later step can fail.
          if (rollout.lifecycleWait)
            rollout = this.store.put('rollout', { ...rollout, lifecycleWait: undefined });
          this.assertCampaignTarget(tenant, rollout);
          const members = await stageMembers(this.graph, tenant, rollout, index);
          const state = await this.graph.request(
            tenant,
            `/deviceAppManagement/mobileApps/${rollout.appId}?$select=id,publishingState`,
          );
          rollout = this.store.get('rollout', id);
          if (!rollout || nextRing(rollout, this.now()) !== index) continue;
          if (state.publishingState !== 'published') throw new Error('Intune app is not published');
          // Every write below checks the ring revision prepared here, from validated targets.
          if (validatedTargets(rollout.rings, rollout.rings[index]) !== validated) continue;
          const previouslyStarted = rollout.rings.some(
            (stage) =>
              stage.assignmentStartedAt || stage.status === 'assigned' || stage.assignmentPending,
          );
          let ring = rollout.rings[index];
          // The times of a checked stage count from the attempt that begins it.
          if (!ring.assignmentStartedAt || (rollout.stageCheck && !begun(ring))) {
            rollout.rings[index] = {
              ...ring,
              assignmentStartedAt: new Date(this.now()).toISOString(),
              assignmentFirstWrittenAt: ring.assignmentFirstWrittenAt ?? null,
              members,
            };
            rollout = this.store.put('rollout', rollout);
          }
          ring = rollout.rings[index];
          const policyId = this.automaticRingPolicyId(rollout);
          const definitionKeys = Object.keys(ringSchema.innerType().shape);
          const ringRevision = (rings) =>
            revisionHash(rings.map((stage) => definitionKeys.map((key) => stage[key])));
          const preparedRevision = ringRevision(rollout.rings);
          const policyRevision = revisionHash([this.automaticRingConfiguration(rollout)]);
          const assertCurrentRing = (latest) => {
            if (ringRevision(latest.rings) !== preparedRevision) {
              const reason =
                'A started ring definition changed. Review the rollout before continuing.';
              this.pauseRolloutForRingReview(latest, 'RING_SEQUENCE_REVIEW', reason);
              throw deferredDelivery(reason);
            }
            if (!policyId) return;
            const planned = this.plannedRings(
              latest,
              latest.ringPolicyReviewed || previouslyStarted,
            );
            if (planned?.pauseReason) {
              this.pauseRolloutForRingReview(latest, planned.code, planned.pauseReason);
              throw deferredDelivery(planned.pauseReason);
            }
            if (
              this.automaticRingPolicyId(latest) !== policyId ||
              nextRing(latest, this.now()) !== index ||
              revisionHash([this.automaticRingConfiguration(latest)]) !== policyRevision ||
              (planned && ringRevision(planned.rings) !== preparedRevision)
            )
              throw deferredDelivery(
                'The automatic ring changed. Delivery will rebuild its targeting.',
              );
          };
          const bodies = rolloutAssignmentBodies(rollout, index).map((body) => ({
            body,
            target: revisionHash([body.intent, body.target]),
          }));
          if (ring.assignmentPending) {
            const pendingIndex = bodies.findIndex(
              ({ target }) => target === ring.assignmentPending.target,
            );
            if (pendingIndex === -1) {
              this.pauseRolloutForRingReview(
                rollout,
                'RING_SEQUENCE_REVIEW',
                'An unresolved assignment belongs to a different ring definition. Review the rollout before continuing.',
              );
              continue rollouts;
            } else if (pendingIndex > 0) {
              // Reconcile the uncertain target before considering other writes. An inclusion
              // still needs all exclusions to be present in the live collection.
              bodies.unshift(...bodies.splice(pendingIndex, 1));
            }
          }
          // Exclusions first for new work. Never replace assignments made elsewhere.
          for (const { body, target } of bodies) {
            if (this.store.get('rollout', id)?.status !== 'active') continue rollouts;
            this.deployment?.assertLifecycleAvailable?.(
              tenant.id,
              rollout.appId,
              rollout.recipeId,
              undefined,
              { rollout },
            );
            const includes =
              body.target['@odata.type'] !== '#microsoft.graph.exclusionGroupAssignmentTarget';
            let dispatchedAt;
            const accepted = await this.graph.ensureAssignment(
              tenant,
              rollout.appId,
              structuredClone(body),
              () => {
                if (this.storage?.locked) throw deferredDelivery('Storage maintenance started.');
                const latest = this.store.get('rollout', rollout.id);
                if (latest?.status !== 'active') throw Error('Rollout is no longer active');
                this.healthGates?.beforeWrite('rollout', rollout.id, index);
                this.assignmentControls?.directory(tenant);
                this.assertCampaignTarget(tenant, rollout);
                this.deployment?.assertLifecycleAvailable?.(
                  tenant.id,
                  rollout.appId,
                  rollout.recipeId,
                  undefined,
                  { rollout: latest },
                );
                assertCurrentRing(latest);
                this.checkRolloutWrite(tenant, latest);
                const checked = this.checkRingBreaker(tenant, latest);
                if (!checked) throw deferredDelivery('The failure breaker paused this rollout.');
              },
              (current, readStarted, targetPresent) => {
                const latest = this.store.get('rollout', id);
                const stage = latest?.rings[index];
                const pending = stage?.assignmentPending;
                if (latest?.status === 'active') {
                  try {
                    assertRingAssignmentScope(
                      latest,
                      current,
                      body,
                      pending?.target === target ? pending : undefined,
                    );
                  } catch (error) {
                    if (error.reviewSeverity === 'critical' || pending?.target === target)
                      this.pauseRolloutForRingReview(
                        { ...latest, reviewSeverity: 'critical' },
                        error.code,
                        error.message,
                      );
                    throw error;
                  }
                }
                assertRolloutAssignmentTargets(current, rollout.rings, index, {
                  supersededAssignments: rollout.supersededRings?.flatMap(
                    (stage) => stage.assignmentSnapshots || [],
                  ),
                  requireExclusions: includes,
                });
                if (latest?.status === 'active') {
                  const sameTarget = current.find((row) => sameAssignmentTarget(row, body));
                  if (sameTarget && !sameRingAssignment(sameTarget, body))
                    throw Object.assign(
                      Error(
                        'An assignment already targets this group with different settings. Review the current assignments in Intune.',
                      ),
                      { status: 409 },
                    );
                  if (!ringScopeRows(latest)) {
                    latest.assignmentScope = {
                      appId: latest.appId,
                      rows: ringAssignmentScope(current),
                    };
                    this.store.put('rollout', latest);
                  }
                }
                if (latest?.status !== 'active' || pending?.target !== target || targetPresent)
                  return;
                if (pending.acceptedId && latest.reviewSeverity === 'critical')
                  throw Object.assign(
                    Error(
                      `Intune app ${latest.appId} still lacks the acknowledged assignment. Review coverage before continuing.`,
                    ),
                    { status: 409, code: 'RING_ASSIGNMENT_SCOPE_CHANGED' },
                  );
                if (this.recordRingAssignmentAbsence(latest, index, readStarted)) return;
                throw deferredDelivery(
                  'Waiting for Intune to confirm the previous assignment target.',
                );
              },
              (destinationRows) => {
                let latest = this.store.get('rollout', id);
                if (latest?.status !== 'active') throw Error('Rollout is no longer active');
                assertCurrentRing(latest);
                this.checkRolloutWrite(tenant, latest);
                // Reports and the health policy can change while Intune is read. Check and first
                // write are one step.
                if (latest.stageCheck && this.healthGates.init('rollout', latest) !== latest)
                  throw deferredDelivery(
                    'The health policy changed. Delivery will check it first.',
                  );
                latest = this.askStage(latest);
                if (!latest || latest.stageWait)
                  throw deferredDelivery('Waiting for the device results of the previous stage.');
                const stage = latest.rings[index];
                if (stage.assignmentPending)
                  throw deferredDelivery(
                    'Waiting for Intune to confirm the previous assignment target.',
                  );
                const at = new Date(this.now()).toISOString();
                latest.rings[index] = {
                  ...stage,
                  assignmentIntendedAt: stage.assignmentIntendedAt ?? (includes ? at : undefined),
                  assignmentPending: {
                    at,
                    target,
                    includes,
                    body,
                    destinationIds: destinationRows?.map((row) => row.id),
                  },
                };
                this.store.put('rollout', latest);
                dispatchedAssignment = true;
                dispatchedAt = at;
                return () => {
                  const current = this.store.get('rollout', id);
                  const ring = current?.rings[index];
                  if (
                    ring?.assignmentPending?.at !== at ||
                    ring.assignmentPending.target !== target
                  )
                    return;
                  current.rings[index] = {
                    ...ring,
                    assignmentPending: undefined,
                    assignmentIntendedAt: stage.assignmentIntendedAt,
                  };
                  // Nothing of the stage was written, so the stage before it is still checked.
                  current.stageCheck = latest.stageCheck;
                  this.store.put('rollout', current);
                };
              },
              (receipt) => {
                const current = this.store.get('rollout', id);
                const stage = current?.rings[index];
                const pending = stage?.assignmentPending;
                if (
                  !receipt?.id ||
                  !dispatchedAt ||
                  pending?.at !== dispatchedAt ||
                  pending.target !== target
                )
                  return;
                current.rings[index] = {
                  ...stage,
                  assignmentPending: { ...pending, acceptedId: receipt.id },
                };
                this.store.put('rollout', current);
              },
            );
            dispatchedAssignment = false;
            let current = this.store.get('rollout', id);
            if (!current?.rings[index]) continue rollouts;
            const readBack = await this.graph.list(
              tenant,
              `/deviceAppManagement/mobileApps/${rollout.appId}/assignments`,
            );
            current = this.store.get('rollout', id);
            if (!current?.rings[index]) continue rollouts;
            const stage = current.rings[index];
            const pending =
              stage.assignmentPending?.target === target ? stage.assignmentPending : undefined;
            try {
              assertRingAssignmentScope(current, readBack, body, pending);
            } catch (error) {
              if (current.status === 'active' || pending || error.reviewSeverity === 'critical')
                this.pauseRolloutForRingReview(
                  { ...current, reviewSeverity: 'critical' },
                  error.code,
                  error.message,
                );
              continue rollouts;
            }
            const confirmed = readBack.find(
              (row) => row.id === accepted.id && sameRingAssignment(row, accepted),
            );
            if (!confirmed) {
              if (current.status === 'active' || pending)
                this.pauseRolloutForRingReview(
                  { ...current, reviewSeverity: 'critical' },
                  'RING_ASSIGNMENT_SCOPE_CHANGED',
                  missingRingCoverage(rollout.appId, body),
                );
              continue rollouts;
            }
            if (stage.assignmentIds?.includes(confirmed.id)) continue;
            if (
              readBack.filter((row) => sameAssignmentTarget(row, body)).length === 1 &&
              ringAssignmentFromDispatch(confirmed, body, pending)
            ) {
              this.recordRingAssignment(current, index, body, confirmed, target);
              continue;
            }
            if (
              !pending &&
              ringScopeRows(current)?.some(
                (row) => row.id === confirmed.id && sameRingAssignment(row, body),
              )
            ) {
              // Preserve reviewed coverage without recording someone else's row ID as ours.
              const snapshots = stage.assignmentSnapshots || [];
              if (!snapshots.some((row) => sameRingAssignment(row, body))) {
                current.rings[index] = { ...stage, assignmentSnapshots: [...snapshots, body] };
                this.store.put('rollout', current);
              }
              continue;
            }
            this.pauseRolloutForRingReview(
              current,
              'RING_ASSIGNMENT_SCOPE_CHANGED',
              `Intune app ${rollout.appId} has an assignment for target ${body.target.groupId || body.target['@odata.type']} without a verified rollout write. Review its ownership and coverage before continuing.`,
            );
            continue rollouts;
          }
          const warnings = await profileWarnings(
            this.store,
            tenant,
            rollout.recipeId,
            [ring],
            this.graph,
          );
          // Targeting reads yield to operator edits. Preserve cancellations, pauses and
          // approvals made while they run, and only record this ring's assignment.
          rollout = this.store.get('rollout', id);
          if (!rollout?.rings[index]) continue;
          if (rollout.status === 'active') {
            assertCurrentRing(rollout);
            this.checkRolloutWrite(tenant, rollout);
            if (rollout.reviewRequiredAt && rollout.code === 'RING_ASSIGNMENT_SCOPE_CHANGED') {
              rollout.reviewRequiredAt = undefined;
              rollout.reviewSeverity = undefined;
              rollout.pauseReason = undefined;
              rollout.code = undefined;
            }
          }
          rollout.warnings = warnings;
          if (warnings.length)
            this.store.audit('scheduler', tenant.id, 'profile.targeting.warning', {
              recipeId: rollout.recipeId,
              rolloutId: rollout.id,
              warnings,
            });
          rollout.rings[index] = {
            ...rollout.rings[index],
            status: 'assigned',
            assignedAt: new Date(this.now()).toISOString(),
            assignmentIds: rollout.rings[index].assignmentIds || [],
          };
          rollout.deliveryRetry = undefined;
          rollout.lifecycleWait = undefined;
          if (
            rollout.rings.every((r) => r.status === 'assigned') &&
            rollout.status === 'active' &&
            !rollout.healthPolicy?.enabled
          )
            rollout.status = 'completed';
          this.store.put('rollout', rollout);
          this.store.audit('scheduler', tenant.id, 'ring.assigned', {
            rolloutId: rollout.id,
            ring: ring.name,
          });
        } catch (error) {
          rollout = this.store.get('rollout', original.id);
          if (rollout?.status === 'cancelled') this.reviewCancelledRingWrite(rollout);
          if (rollout?.status !== 'active') continue;
          this.handleRolloutError(
            rollout,
            index,
            error,
            !dispatchedAssignment && Boolean(rollout.rings[index]?.assignmentPending),
          );
        } finally {
          if (lockHeld) locks?.delete(lock);
        }
      }
    } finally {
      this.ringsBusy = false;
    }
  }
}
