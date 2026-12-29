import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { boundedErrorDetails } from './error-details.js';
import { unresolvedUpload } from './upload-state.js';

export const automaticUpdatesPaused = (subscription) =>
  !!(subscription?.enabled && subscription.autoPublish && subscription.paused);

/** @type {AsyncLocalStorage<{id: string, createdAt: string}>} */
const requesterContext = new AsyncLocalStorage();
export const withLifecycleRequester = (requester, run) => requesterContext.run(requester, run);
export const currentLifecycleRequester = () => requesterContext.getStore();
/** @type {AsyncLocalStorage<{type: string, id: string, kind?: string}>} */
const lockHolderContext = new AsyncLocalStorage();
/** Runs work whose per-app locks belong to this holder: a job, transition, rollout, operator request or other owner. */
export const withLockHolder = (holder, run) => lockHolderContext.run(holder, run);
/** The holder of the work running now: an operator request, a job, a transition or another owner. */
export const currentLockHolder = () => lockHolderContext.getStore();
export const jobLockHolder = (job) => ({ type: 'job', id: job.id, kind: job.kind });

export const replacementPendingCode = 'PACKAGE_REVISION_PENDING';
export const configurationPendingCode = 'CONFIGURATION_OPERATION_PENDING';
export const publicationConfigurationPendingCode = 'PUBLICATION_CONFIGURATION_PENDING';
export const desiredConfigurationPendingCode = 'DESIRED_CONFIGURATION_PENDING';
export const versionTransitionPendingCode = 'VERSION_TRANSITION_PENDING';
export const lifecycleTimeoutCode = 'LIFECYCLE_CONFLICT_TIMEOUT';
export const lifecycleWaitEndedCode = 'LIFECYCLE_WAIT_ENDED';

export const pendingReplacementMessage =
  'Finish the package update in Job history before changing this application.';
export const pendingConfigurationMessage =
  'Resume the pending Intune configuration operation before editing this application.';
export const pendingPublicationConfigurationMessage =
  'Finish or retry publication configuration before changing this application or profile.';
export const pendingDesiredConfigurationMessage =
  'A reviewed desired configuration plan owns this deployment';
export const pendingVersionTransitionMessage =
  'A version transition protects this app/profile. Complete or cancel it before another deployment change.';

// A handed-back Intune configuration operation can be resumed only through its publication, and
// only while that publication still exists. Otherwise it can only be cancelled.
export const configurationResumable = (store, tenantId, operation) => {
  const publication =
    operation?.publicationId && store.get('publication', operation.publicationId, tenantId);
  return !!publication && !publication.deletedAt;
};

const legacyMessages = new Set([
  pendingReplacementMessage,
  pendingConfigurationMessage,
  pendingPublicationConfigurationMessage,
  pendingDesiredConfigurationMessage,
  pendingVersionTransitionMessage,
]);
const codes = new Set([
  replacementPendingCode,
  configurationPendingCode,
  publicationConfigurationPendingCode,
  desiredConfigurationPendingCode,
  versionTransitionPendingCode,
  'PACKAGE_REVISION_JOB_PENDING',
  'PACKAGE_REVISION_ROLLOUT_PENDING',
  'RETENTION_PLAN_PROTECTED',
  'ASSIGNMENT_APP_LOCKED',
  'INHERITANCE_ROLLOUT_PENDING',
  'DEPLOYMENT_WORKFLOW_PENDING',
  'INTUNE_CONFIGURATION_BUSY',
  'UPLOAD_OPERATION_PENDING',
]);
// The holder recorded with a lock: the explicit holder, the job the worker is running, or the
// requesting job. A place in line without a kind names no holder rather than a wrong one.
function lockHolder(holder) {
  if (!holder?.id) return undefined;
  if (holder.type)
    return { type: holder.type, id: holder.id, ...(holder.kind ? { kind: holder.kind } : {}) };
  return holder.kind ? jobLockHolder(holder) : undefined;
}
export class ApplicationLocks extends Set {
  #tokens = new Map();
  #held = new Map();
  #now;

  /**
   * @param {() => number | undefined} [now] The owning service's injected clock; the time only makes
   *   a long hold visible, and a set without a clock records none.
   */
  constructor(now = undefined) {
    super();
    this.#now = now;
  }
  /**
   * @param {string} key
   * @param {{ type?: string, id?: string, kind?: string }} [holder]
   */
  add(key, holder = undefined) {
    if (!this.has(key)) {
      this.#tokens.set(key, randomUUID());
      // A lock is never released, stolen or expired here; the time only makes a long hold visible.
      this.#held.set(key, {
        since: this.#now?.(),
        holder: lockHolder(holder ?? lockHolderContext.getStore() ?? currentLifecycleRequester()),
      });
    }
    return super.add(key);
  }
  delete(key) {
    this.#tokens.delete(key);
    this.#held.delete(key);
    return super.delete(key);
  }
  clear() {
    this.#tokens.clear();
    this.#held.clear();
    super.clear();
  }
  token(key) {
    return this.#tokens.get(key);
  }
  /** Every held lock with its token, the time it was taken and its holder. */
  holders() {
    return [...this].map((key) => ({
      key,
      token: this.#tokens.get(key),
      since: this.#held.get(key)?.since,
      holder: this.#held.get(key)?.holder,
    }));
  }
}

export const isLifecycleConflict = (error) =>
  error?.lifecycleLock === true || codes.has(error?.code);
export const deferredLifecycleLock = (message, details = undefined) =>
  Object.assign(Error(message), {
    status: 409,
    code: 'DELIVERY_DEFERRED',
    lifecycleLock: true,
    details,
  });
export function applicationLockConflict(locks, keys, message, { code = undefined } = {}) {
  const list = Array.isArray(keys) ? keys : [keys];
  const held = list.filter((key) => locks?.has?.(key));
  const tokens = [...new Set(held.map((key) => locks.token?.(key)).filter(Boolean))].sort();
  const lockToken = tokens.length ? tokens.join(',') : undefined;
  // The lock key lets the attention clock follow one lock across successive holders.
  const lockKey = held.length ? [...held].sort().join(',') : undefined;
  const error = deferredLifecycleLock(message, lockToken ? { lockToken, lockKey } : undefined);
  if (code) error.code = code;
  return error;
}
export const wasLifecycleConflict = (job) =>
  isLifecycleConflict(job) ||
  job.code === lifecycleTimeoutCode ||
  job.code === lifecycleWaitEndedCode ||
  ((!job.code || job.code === 'DELIVERY_DEFERRED') && legacyMessages.has(job.error));

export const lifecycleAttentionMs = 6 * 60 * 60_000;
export function lifecycleRetryDelay(startedAt, now) {
  const age = now - startedAt;
  return (age >= 3 * 60 * 60_000 ? 15 : age >= 60 * 60_000 ? 5 : 1) * 60_000;
}

export function compareLifecycleOrder(a, b) {
  return (
    (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0) ||
    (a.id === b.id ? 0 : String(a.id) < String(b.id) ? -1 : 1)
  );
}

export function blocksLifecycle(requester, blocker, writing = false) {
  if (!requester) return true;
  if (requester.id === blocker.id) return false;
  if (writing) return true;
  if (!requester.createdAt || !blocker.createdAt) return true;
  return compareLifecycleOrder(blocker, requester) < 0;
}

export const lifecycleJobWriting = (job) =>
  job.status === 'running' &&
  !!(
    job.uploadAttempted ||
    job.activationAttemptedAt ||
    job.payload?.inheritancePlan?.writeAttempted
  );

export function activationVerificationStartedAt(job) {
  // 0.54.1 saved the staged content and then sent the PATCH without a dispatch marker.
  const legacyAttempt =
    job.stagedUpdate && job.uploadAttempted && !job.stagingCompletedAt && !job.activationRejectedAt;
  return (
    job.activationAttemptedAt ||
    job.activationAcceptedAt ||
    (legacyAttempt
      ? job.activationVerificationStartedAt || job.finishedAt || job.updatedAt
      : undefined)
  );
}
export const activationVerificationPending = (job) =>
  Number.isFinite(Date.parse(activationVerificationStartedAt(job)));

export const transitionHasStartedWriting = (transition) =>
  transition.steps?.some((step) => ['running', 'completed'].includes(step.status)) ||
  transition.rings?.some((ring) => ring.status === 'assigned');

/**
 * A rollout has written once any ring's assignment write started, was recorded as written, landed
 * partly or fully, or awaits confirmation. Every guard decides it with this one rule.
 */
export const rolloutHasWritten = (rollout) =>
  !!rollout?.rings?.some(
    (ring) =>
      ['assigned', 'partial'].includes(ring.status) ||
      !!ring.assignmentStartedAt ||
      !!ring.assignmentFirstWrittenAt ||
      !!ring.assignmentPending,
  );

export const campaignOrder = (target) => ({
  id: target.id,
  createdAt: target.createdAt || target.checkpoints?.configure?.completedAt,
});

/** A rollout's place in line: its campaign target's, the job's that created it, or its own. */
export function rolloutLifecycleOrder(store, rollout) {
  const target =
    rollout.campaignTargetId &&
    store.get('campaignTarget', rollout.campaignTargetId, rollout.tenantId);
  if (target) return campaignOrder(target);
  if (rollout.lifecycleOrder?.id && rollout.lifecycleOrder.createdAt)
    return { id: rollout.lifecycleOrder.id, createdAt: rollout.lifecycleOrder.createdAt };
  return { id: rollout.id, createdAt: rollout.createdAt };
}

export const packageClosureNotice = (job) =>
  job?.status === 'cancelled' &&
  (job.replacementRecovery?.notice || job.replacementRecovery?.outcome === 'retry-exhausted');
const lifecycleBlockerJob = (details) => details.blockingJobId || details.owningJobId;
const lifecycleBlockerOperation = (details) =>
  details.lockToken ||
  details.operationId ||
  details.planId ||
  details.transitionId ||
  details.workflowId ||
  details.flowId ||
  details.targetId ||
  details.campaignId ||
  details.rolloutId ||
  details.publicationId;
export const lifecycleBlockerIdentity = (details = {}) =>
  lifecycleBlockerOperation(details) || lifecycleBlockerJob(details);

/** @type {AsyncLocalStorage<{jobId?: string, publicationId?: string, operationId?: string, settlesJobId?: string}>} */
const identityContext = new AsyncLocalStorage();
/**
 * Runs work that acts for these records besides its place in line: the job that runs it, the
 * publication and Intune configuration operation that a configuration retry or an operator's
 * resume finishes, or the assignment job whose already-sent write is being read back and settled.
 * Guards use it only to let a waiting record's own blocker pass, never to order work.
 */
export const withLifecycleIdentity = (identity, run) =>
  identityContext.run({ ...identityContext.getStore(), ...identity }, run);

/** The records the running work acts for, set by `withLifecycleIdentity`. */
export const currentLifecycleIdentity = () => identityContext.getStore() || {};

/** Everything the work asking a guard answers to: its place in line and the records it acts for. */
export function lifecycleRequesterKeys(requester, ...more) {
  const identity = identityContext.getStore() || {};
  return new Set(
    [requester?.id, identity.jobId, identity.publicationId, identity.operationId, ...more].filter(
      (key) => typeof key === 'string' && key.length > 0,
    ),
  );
}

/** A job has written once it is writing, its activation may still land, or a write is unresolved. */
export const lifecycleJobHasWritten = (job) =>
  lifecycleJobWriting(job) ||
  activationVerificationPending(job) ||
  unresolvedUpload(job) ||
  job.payload?.inheritancePlan?.writeAttempted === true;

const waitNamedIds = (details) => [
  details.blockingJobId,
  details.owningJobId,
  details.jobId,
  details.operationId,
  details.publicationId,
  details.planId,
  details.transitionId,
  details.rolloutId,
  details.flowId,
  details.workflowId,
  details.targetId,
];

// The wait a waiting record keeps: its lifecycle wait, or a deferred job's code and reason.
function keptWait(type, record) {
  if (!record) return undefined;
  if (type === 'job')
    return record.status === 'queued' && record.waitReason === 'deliveryDeferred'
      ? { code: record.code, details: record.details }
      : undefined;
  if (['completed', 'cancelled', 'failed', 'partial', 'skipped'].includes(record.status)) return;
  return record.lifecycleWait;
}

// The waiting record that a wait names, to follow the chain it waits behind.
function namedWaiter(store, tenantId, details) {
  const flowId = details.flowId || (!details.campaignId && details.workflowId);
  const targetId = details.targetId || (details.campaignId && details.workflowId);
  const jobId = details.blockingJobId || details.owningJobId;
  if (flowId) return ['deploymentFlow', store.get('deploymentFlow', flowId, tenantId)];
  if (targetId) return ['campaignTarget', store.get('campaignTarget', targetId, tenantId)];
  if (details.rolloutId) return ['rollout', store.get('rollout', details.rolloutId, tenantId)];
  if (details.transitionId)
    return ['versionTransition', store.get('versionTransition', details.transitionId, tenantId)];
  if (details.planId) return ['desiredPlan', store.get('desiredPlan', details.planId, tenantId)];
  if (jobId) return ['job', store.get('job', jobId, tenantId)];
  return [];
}

/**
 * Whether a waiting record waits, directly or through the records it waits behind, for the work
 * asking the guard (`keys` from lifecycleRequesterKeys). A record that has not written never
 * blocks the work its own wait names: every guard asks this before it refuses, so one side of a
 * mutual wait always proceeds. The caller decides whether the waiting record has written.
 */
export function waitNamesRequester(store, tenantId, type, waiter, keys) {
  if (!keys?.size || !waiter) return false;
  const seen = new Set([type + ':' + waiter.id]);
  let wait = keptWait(type, waiter);
  while (wait) {
    const details = wait.details || {};
    if (waitNamedIds(details).some((id) => keys.has(id))) return true;
    const [nextType, next] = namedWaiter(store, tenantId, details);
    if (!next || seen.has(nextType + ':' + next.id)) return false;
    seen.add(nextType + ':' + next.id);
    wait = keptWait(nextType, next);
  }
  return false;
}

/**
 * Live owner of a stored wait. Every stored lifecycleWait was recorded from a lifecycle conflict, but
 * keeps only its code and details, so it is classified as that conflict: the same rule for the
 * attention items and for work waiting behind a waiting rollout, transition or campaign target.
 */
export function storedWaitSystemOwned(store, tenantId, wait, seen = new Set()) {
  return (
    !!wait &&
    systemOwnedLifecycleBlocker(
      store,
      tenantId,
      { code: wait.code, details: wait.details, lifecycleLock: true },
      seen,
    )
  );
}

/**
 * A blocker that has finished or no longer exists holds nothing. Every wait that names it is
 * re-checked by its waiting record on that record's own retry, so until then the wait stays platform
 * work: the same owner, wait key and clock as before, and no attention item that asks for a person.
 */
const finishedRingWork = (record) => !record || ['completed', 'cancelled'].includes(record.status);

/** A campaign target's own rollout step, while that rollout still runs or is paused. */
export function campaignTargetRollout(store, tenantId, target) {
  const rolloutId = target?.checkpoints?.rollout?.rolloutId;
  const rollout = rolloutId && store.get('rollout', rolloutId, tenantId || target.tenantId);
  return rollout && ['active', 'paused'].includes(rollout.status) ? rollout : undefined;
}

// An active rollout or version transition is platform work unless its next ring needs a person.
// One that is itself waiting is only as platform-owned as what it waits for: the wait is followed,
// as a campaign target's is, and a blocker reached twice counts as operator-owned.
function systemOwnedRingWork(store, tenantId, kind, record, seen) {
  if (finishedRingWork(record)) return true;
  if (record.status !== 'active') return false;
  const nextRing = record.rings?.find((ring) => ring.status !== 'assigned');
  if ((nextRing?.requireApproval && !nextRing.approvedAt) || nextRing?.status === 'error')
    return false;
  if (!record.lifecycleWait) return true;
  const visitKey = `${kind}:${record.id}`;
  if (seen.has(visitKey)) return false;
  seen.add(visitKey);
  return storedWaitSystemOwned(store, tenantId, record.lifecycleWait, seen);
}

const systemOwnedRollout = (store, tenantId, rollout, seen) =>
  systemOwnedRingWork(store, tenantId, 'rollout', rollout, seen);

const systemOwnedTransition = (store, tenantId, transition, seen) =>
  systemOwnedRingWork(store, tenantId, 'transition', transition, seen);

const isPersistedLifecycleLock = (error) =>
  error?.code === 'DELIVERY_DEFERRED' &&
  typeof error?.details?.lockToken === 'string' &&
  error.details.lockToken.length > 0;

// Fix records that hold their queued package update for a person: a proposal still needs
// approval, and a waiting fix is resumed only after its guard is reviewed again.
const operatorHeldFixStatuses = new Set(['proposed', 'waiting']);

/** A queued job the scheduler holds back for an operator decision, without a lifecycle wait. */
function operatorHeldJob(store, tenantId, job) {
  const requestId = job.payload?.replacement?.requestId;
  if (
    requestId &&
    !job.replacementRecovery?.verificationOnly &&
    store
      .all('updateHealthFix', tenantId)
      .some((fix) => fix.requestId === requestId && operatorHeldFixStatuses.has(fix.status))
  )
    return true;
  const recipeId = job.payload?.recipeId;
  if (job.kind === 'publish' && job.payload?.automatic && job.result?.publicationId && recipeId) {
    if (automaticUpdatesPaused(store.get('subscription', `${tenantId}:${recipeId}`, tenantId)))
      return true;
  }
  return false;
}

const finishedJobStatuses = new Set(['succeeded', 'recovered', 'cancelled']);

/**
 * Owner of a failed or interrupted job that a guard still counts as a blocker: an unresolved
 * upload, an assignment that attempted a write, or a package update Intune may still activate.
 * Undefined when no guard counts it any more: it holds nothing, like a finished job.
 */
function failedJobOwner(job) {
  if (unresolvedUpload(job)) {
    const state = job.uploadReconciliation?.state;
    return !state || state === 'checking';
  }
  if (job.kind === 'assign' && job.payload?.inheritancePlan?.writeAttempted === true)
    return ['waiting', 'checking'].includes(job.verification?.state);
  if (job.payload?.replacement && activationVerificationPending(job)) return true;
  return undefined;
}

function systemOwnedJob(store, tenantId, jobId, seen) {
  const blocking = store.get('job', jobId, tenantId);
  if (!blocking || finishedJobStatuses.has(blocking.status)) return true;
  const visitKey = `job:${blocking.id}`;
  if (seen.has(visitKey)) return false;
  seen.add(visitKey);
  if (blocking.status === 'running') return true;
  if (blocking.status === 'queued') {
    // A hold for an operator decision outranks any wait the job recorded earlier.
    if (operatorHeldJob(store, tenantId, blocking)) return false;
    if (blocking.waitReason !== 'deliveryDeferred') return true;
    return systemOwnedLifecycleBlocker(store, tenantId, blocking, seen);
  }
  // A failed or interrupted job that no guard counts any more has finished: the waiting work
  // passes it on its next check.
  if (['failed', 'interrupted'].includes(blocking.status)) return failedJobOwner(blocking) ?? true;
  return false;
}

/** Fail-safe live classification from store records: returns true only for positively system-owned blockers. */
export function systemOwnedLifecycleBlocker(store, tenantId, error, seen = new Set()) {
  if (
    !store ||
    !tenantId ||
    !error ||
    (!isLifecycleConflict(error) && !isPersistedLifecycleLock(error))
  )
    return false;
  const d = error.details || {};
  // Automatic delivery names an open guided deployment as its workflow.
  const flowId = d.flowId || (!d.campaignId && d.workflowId);
  if (flowId) {
    // A guided deployment is platform work while it advances by itself or waits for platform work;
    // it is operator-owned once it stopped for attention or waits for a person.
    const visitKey = `flow:${flowId}`;
    if (seen.has(visitKey)) return false;
    seen.add(visitKey);
    const flow = store.get('deploymentFlow', flowId, tenantId);
    if (!flow || ['completed', 'cancelled'].includes(flow.status)) return true;
    if (flow.status !== 'active') return false;
    return !flow.lifecycleWait || storedWaitSystemOwned(store, tenantId, flow.lifecycleWait, seen);
  }
  if (d.campaignId || d.targetId) {
    const targetId = d.targetId || d.workflowId;
    if (!targetId) return false;
    const visitKey = `campaignTarget:${targetId}`;
    if (seen.has(visitKey)) return false;
    seen.add(visitKey);
    const target = store.get('campaignTarget', targetId, tenantId);
    const campaign = target && store.get('campaign', target.campaignId || d.campaignId);
    if (
      !target ||
      ['completed', 'cancelled', 'skipped'].includes(target.status) ||
      !campaign ||
      ['completed', 'cancelled'].includes(campaign.status)
    )
      return true;
    if (campaign.status !== 'active') return false;
    if (!['pending', 'queued', 'running', 'waiting'].includes(target.status)) return false;
    if (target.lifecycleWait && !storedWaitSystemOwned(store, tenantId, target.lifecycleWait, seen))
      return false;
    const rollout = campaignTargetRollout(store, tenantId, target);
    if (rollout && !systemOwnedRollout(store, tenantId, rollout, seen)) return false;
    const blockingJobId = d.blockingJobId || d.owningJobId;
    if (blockingJobId) return systemOwnedJob(store, tenantId, blockingJobId, seen);
    const retryingStep = target.stageRetry?.step === target.step && !!target.stageRetry?.at;
    const stepJobId =
      target.status === 'waiting' && !retryingStep
        ? target.checkpoints?.[target.step]?.jobId
        : undefined;
    const stepJob = stepJobId && store.get('job', stepJobId, tenantId);
    // A target whose current step job failed or was cancelled, and is not retrying that step,
    // stops for a person on its next pass, unless a guard still counts the job.
    if (stepJob && ['failed', 'interrupted', 'cancelled'].includes(stepJob.status))
      return failedJobOwner(stepJob) ?? false;
    return !stepJobId || systemOwnedJob(store, tenantId, stepJobId, seen);
  }
  if (d.rolloutId)
    return systemOwnedRollout(store, tenantId, store.get('rollout', d.rolloutId, tenantId), seen);
  if (d.transitionId)
    return systemOwnedTransition(
      store,
      tenantId,
      store.get('versionTransition', d.transitionId, tenantId),
      seen,
    );
  if (d.planId) {
    if (error.code === desiredConfigurationPendingCode) {
      // A queued or running desired plan is platform work with an exit: its execution lease ends
      // it, after which it is partial. A queued plan waiting with its own lifecycle wait is
      // followed through that wait, as flows and transitions are. A plan in review (planned) or
      // partial waits for an operator.
      const plan = store.get('desiredPlan', d.planId, tenantId);
      if (!plan || ['completed', 'cancelled', 'expired'].includes(plan.status)) return true;
      if (plan.status === 'running') return true;
      if (plan.status !== 'queued') return false;
      if (!plan.lifecycleWait) return true;
      const visitKey = `plan:${plan.id}`;
      if (seen.has(visitKey)) return false;
      seen.add(visitKey);
      return storedWaitSystemOwned(store, tenantId, plan.lifecycleWait, seen);
    }
    if (error.code !== 'RETENTION_PLAN_PROTECTED') return false;
    const plan = store.get('lifecycleJob', d.planId, tenantId);
    if (!plan || ['completed', 'cancelled', 'deleted'].includes(plan.status)) return true;
    return (
      plan.kind === 'cleanup' &&
      plan.automatic === true &&
      ['approved', 'running'].includes(plan.status)
    );
  }
  if (d.operationId) {
    const op = store.get('intuneConfigurationOperation', d.operationId, tenantId);
    if (!op || ['completed', 'cancelled'].includes(op.status)) return true;
    return (
      ['running', 'active'].includes(op.status) ||
      (op.status === 'partial' && op.failureClass === 'transient')
    );
  }
  if (d.publicationId) {
    const pub = store.get('publication', d.publicationId, tenantId);
    if (!pub || pub.deletedAt || !['pending', 'failed'].includes(pub.configurationStatus))
      return true;
    // Paused automatic updates hold an automatic publication's configuration for an operator.
    const subscription =
      pub.automatic && store.get('subscription', `${tenantId}:${pub.recipeId}`, tenantId);
    return (
      pub.configurationStatus === 'pending' &&
      pub.configurationRetry?.state !== 'operator' &&
      !automaticUpdatesPaused(subscription)
    );
  }
  const jobId = lifecycleBlockerJob(d);
  if (jobId) return systemOwnedJob(store, tenantId, jobId, seen);
  if (typeof d.lockToken === 'string' && d.lockToken.length > 0) return true;
  return false;
}

/**
 * The wait at the end of a chain that only a person can end. The classifier follows a waiting
 * rollout, transition, guided deployment, campaign target or deferred job into what it waits for;
 * the first record on that chain that needs a person by itself is the one to name and link.
 */
export function operatorWaitEnd(store, tenantId, wait, seen = new Set()) {
  let at = wait;
  for (;;) {
    const next = followedWait(store, tenantId, at, seen);
    if (!next || storedWaitSystemOwned(store, tenantId, next)) return at;
    at = next;
  }
}

// What a waiting record waits for, when the record itself does not need a person.
function followedWait(store, tenantId, wait, seen) {
  const d = wait?.details || {};
  const visit = (key) => !seen.has(key) && !!seen.add(key);
  const ring = (kind, record) => {
    if (record?.status !== 'active' || !record.lifecycleWait) return;
    const next = record.rings?.find((r) => r.status !== 'assigned');
    if ((next?.requireApproval && !next.approvedAt) || next?.status === 'error') return;
    return visit(`${kind}:${record.id}`) ? record.lifecycleWait : undefined;
  };
  const flowId = d.flowId || (!d.campaignId && d.workflowId);
  if (flowId) {
    const flow = store.get('deploymentFlow', flowId, tenantId);
    return flow?.status === 'active' && flow.lifecycleWait && visit(`flow:${flowId}`)
      ? flow.lifecycleWait
      : undefined;
  }
  if (d.campaignId || d.targetId) {
    const targetId = d.targetId || d.workflowId;
    const target = targetId && store.get('campaignTarget', targetId, tenantId);
    if (!target || !visit(`campaignTarget:${targetId}`)) return;
    if (target.lifecycleWait && !storedWaitSystemOwned(store, tenantId, target.lifecycleWait))
      return target.lifecycleWait;
    const rollout = campaignTargetRollout(store, tenantId, target);
    if (rollout && !systemOwnedRollout(store, tenantId, rollout, new Set()))
      return { code: 'PACKAGE_REVISION_ROLLOUT_PENDING', details: rolloutWaitDetails(rollout) };
    return;
  }
  if (d.rolloutId) return ring('rollout', store.get('rollout', d.rolloutId, tenantId));
  if (d.transitionId)
    return ring('transition', store.get('versionTransition', d.transitionId, tenantId));
  // A queued desired plan is followed through its own wait (a retention plan has none).
  if (d.planId && wait.code === desiredConfigurationPendingCode) {
    const plan = store.get('desiredPlan', d.planId, tenantId);
    return plan?.status === 'queued' && plan.lifecycleWait && visit(`plan:${plan.id}`)
      ? plan.lifecycleWait
      : undefined;
  }
  if (lifecycleBlockerOperation(d)) return;
  const jobId = lifecycleBlockerJob(d);
  const job = jobId && store.get('job', jobId, tenantId);
  return job?.status === 'queued' &&
    job.waitReason === 'deliveryDeferred' &&
    !operatorHeldJob(store, tenantId, job) &&
    visit(`job:${job.id}`)
    ? { code: job.code, details: job.details }
    : undefined;
}

/**
 * Whether a wait is, directly or through the waits of what it waits for, a wait for a rollout. A
 * rollout has its own exits (it completes, is cancelled, or turns operator-owned), so nothing
 * closes at 14 days only because it waits for one.
 */
export function waitsForRollout(store, tenantId, error, seen = new Set()) {
  const d = error?.details || {};
  if (d.rolloutId) return true;
  const follow = (kind, id, wait) => {
    const visitKey = `${kind}:${id}`;
    if (!wait || seen.has(visitKey)) return false;
    seen.add(visitKey);
    return waitsForRollout(store, tenantId, wait, seen);
  };
  if (d.transitionId)
    return follow(
      'transition',
      d.transitionId,
      store.get('versionTransition', d.transitionId, tenantId)?.lifecycleWait,
    );
  const flowId = d.flowId || (!d.campaignId && d.workflowId);
  if (flowId)
    return follow('flow', flowId, store.get('deploymentFlow', flowId, tenantId)?.lifecycleWait);
  const targetId = d.targetId || (d.campaignId && d.workflowId);
  if (targetId) {
    // A campaign target in its rollout step waits for that rollout as much as for a stored one.
    const target = store.get('campaignTarget', targetId, tenantId);
    return (
      !!campaignTargetRollout(store, tenantId, target) ||
      follow('campaignTarget', targetId, target?.lifecycleWait)
    );
  }
  if (d.planId && error.code === desiredConfigurationPendingCode)
    return follow('plan', d.planId, store.get('desiredPlan', d.planId, tenantId)?.lifecycleWait);
  const jobId = lifecycleBlockerJob(d);
  const job = jobId && store.get('job', jobId, tenantId);
  return (
    !!job &&
    job.waitReason === 'deliveryDeferred' &&
    follow('job', jobId, job.code ? { code: job.code, details: job.details } : undefined)
  );
}

/** A wait that ends after 14 days: one for platform-run work that is not a rollout. */
export const lifecycleWaitCloses = (store, tenantId, error) =>
  systemOwnedLifecycleBlocker(store, tenantId, error) && !waitsForRollout(store, tenantId, error);

export function lifecycleWaitKey(error, store = undefined, tenantId = undefined) {
  const details = error.details || {};
  const blocker = lifecycleBlockerJob(details);
  const operation = lifecycleBlockerOperation(details);
  const owner =
    store && tenantId && (isLifecycleConflict(error) || isPersistedLifecycleLock(error))
      ? systemOwnedLifecycleBlocker(store, tenantId, error)
        ? 'system'
        : 'operator'
      : operatorOwnsLifecycleWait(error)
        ? 'operator'
        : 'system';
  const lockKey =
    typeof details.lockToken === 'string' && typeof details.lockKey === 'string'
      ? details.lockKey
      : undefined;
  return JSON.stringify([
    error.code,
    blocker,
    operation || (!blocker ? error.message : undefined),
    owner,
    ...(lockKey ? [lockKey] : []),
  ]);
}

/**
 * The blocker part of a wait key, without its owner: the attention clock survives an ownership flip.
 * A per-app lock is one blocker across its successive holders; each holder keeps its own wait key.
 */
export function sameLifecycleBlocker(key, previousKey) {
  const blocker = (value) => {
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed)) return undefined;
      return JSON.stringify(
        typeof parsed[4] === 'string' ? [parsed[0], 'lock', parsed[4]] : parsed.slice(0, 3),
      );
    } catch {
      return undefined;
    }
  };
  const current = typeof key === 'string' ? blocker(key) : undefined;
  return (
    !!current && current === (typeof previousKey === 'string' ? blocker(previousKey) : undefined)
  );
}

/** Start of the visible wait: kept while the same blocker holds, whoever owns it now. */
export function lifecycleAttentionStart(key, previousKey, previousStartedAt, now) {
  return sameLifecycleBlocker(key, previousKey) && Number.isFinite(previousStartedAt)
    ? Math.min(previousStartedAt, now)
    : now;
}

export function operatorOwnsLifecycleWait({ code, details }) {
  const blocker = details || {};
  if (blocker.rolloutId) return blocker.status === 'paused' || blocker.operatorOwned === true;
  if (blocker.campaignId) return blocker.operatorOwned === true;
  if (blocker.flowId || blocker.workflowId) return true;
  if (blocker.planId) return blocker.automatic !== true;
  if (blocker.transitionId)
    return (
      blocker.operatorOwned === true ||
      blocker.awaitingApproval === true ||
      ['planned', 'paused', 'failed', 'partial', 'review'].includes(blocker.status)
    );
  if (code === publicationConfigurationPendingCode) return blocker.status === 'failed';
  return (
    code === configurationPendingCode &&
    blocker.failureClass !== 'transient' &&
    !['running', 'active'].includes(blocker.status)
  );
}

export function lifecycleWait(error, previous, now, store = undefined, tenantId = undefined) {
  const key = lifecycleWaitKey(error, store, tenantId);
  const startedAt = previous?.key === key ? previous.startedAt : now;
  const operatorOwned =
    store && tenantId && (isLifecycleConflict(error) || isPersistedLifecycleLock(error))
      ? !systemOwnedLifecycleBlocker(store, tenantId, error)
      : operatorOwnsLifecycleWait(error);
  return {
    key,
    startedAt,
    attentionStartedAt: lifecycleAttentionStart(
      key,
      previous?.key,
      previous?.attentionStartedAt ?? previous?.startedAt,
      startedAt,
    ),
    systemStartedAt: operatorOwned ? undefined : startedAt,
    code: error.code,
    details: boundedErrorDetails(error.details),
  };
}

export function rolloutWaitDetails(rollout) {
  const nextRing = rollout.rings?.find((ring) => ring.status !== 'assigned');
  return {
    rolloutId: rollout.id,
    status: rollout.status,
    ...(nextRing?.requireApproval && !nextRing.approvedAt ? { operatorOwned: true } : {}),
  };
}

export function versionTransitionWaitDetails(transition) {
  const nextRing = transition.rings?.find((ring) => ring.status !== 'assigned');
  const awaitingApproval = !!(nextRing?.requireApproval && !nextRing.approvedAt);
  const operatorOwned =
    ['planned', 'paused', 'failed', 'partial', 'review'].includes(transition.status) ||
    awaitingApproval ||
    nextRing?.status === 'error';
  return {
    transitionId: transition.id,
    status: transition.status,
    ...(awaitingApproval ? { awaitingApproval: true } : {}),
    ...(operatorOwned ? { operatorOwned: true } : {}),
  };
}

export function lifecycleWaitExpired(store, job, error, now, maxAgeMs) {
  if (
    !store ||
    !job?.tenantId ||
    !Number.isFinite(job.lifecycleWaitStartedAt) ||
    now - job.lifecycleWaitStartedAt < maxAgeMs ||
    !isLifecycleConflict(error) ||
    !lifecycleBlockerIdentity(error.details) ||
    !lifecycleWaitCloses(store, job.tenantId, error)
  )
    return false;
  return (
    lifecycleWaitKey(error, store, job.tenantId) ===
    (job.lifecycleWaitKey || lifecycleWaitKey(job, store, job.tenantId))
  );
}

const jobLabels = {
  assign: 'assignment',
  build: 'build',
  discover: 'source check',
  handover: 'hand-over',
  publish: 'upload',
  retire: 'retirement',
};

export function lifecycleConflict(
  store,
  tenantId,
  code,
  message,
  { job = undefined, details = {}, recipeId = undefined } = {},
) {
  if (job) {
    const recipe = store.get('recipe', job.payload?.recipeId || recipeId, tenantId);
    const name = recipe?.name || job.application || job.payload?.recipe?.name || 'this application';
    const application =
      recipe?.profileName && recipe.profileName !== 'Default'
        ? `${name} (${recipe.profileName})`
        : name;
    const kind = job.payload?.replacement ? 'package update' : jobLabels[job.kind] || job.kind;
    message += ` Blocking job: ${kind} for ${application} (${job.status}).`;
    details = { ...details, blockingJobId: job.id };
  }
  return Object.assign(Error(message), { status: 409, code, details });
}
