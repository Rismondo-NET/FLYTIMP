import {
  isDeliveryDeferred,
  legacyDeliveryDeferred,
  transientDeliveryError,
} from './delivery-outcome.js';
import {
  activationVerificationPending,
  activationVerificationStartedAt,
  lifecycleAttentionMs,
} from './lifecycle-conflicts.js';
import { deliveryRecoveryAgeMs } from './upload-state.js';
import { deliveryLineKey, publicationInDirectory } from './write-gate.js';
import { cleanupText } from './cleanup-history.js';
import { boundedErrorDetails } from './error-details.js';

export { activationVerificationPending, activationVerificationStartedAt };

const minute = 60_000;
export const verificationConfirmationMs = 5 * minute;
export const activationVerificationDeadline = (job, firstObservedAt) =>
  Math.max(Date.parse(activationVerificationStartedAt(job)), firstObservedAt) +
  lifecycleAttentionMs;
const retryDelays = [minute, 5 * minute, 15 * minute];
const verificationDelay = 5 * minute;
const stopped = (job) => ['failed', 'interrupted'].includes(job?.status);
export const replacementWriteStarted = (job) =>
  !!(
    job.uploadAttempted ||
    job.stagedUpdate ||
    job.activationAttemptedAt ||
    job.activationAcceptedAt
  );
const supersededDecision = (message) => ({
  reason: 'superseded',
  message: `${message} The stopped package update was closed.`,
});

export class PackageRevisionRecovery {
  /** @param {import('./package-revisions.js').PackageRevisions} revisions */
  constructor(revisions) {
    this.revisions = revisions;
    this.store = revisions.store;
    this.worker = revisions.worker;
    this.now = revisions.now;
    this.running = false;
    this.nextSweepAt = 0;
  }
  async tick() {
    if (this.now() < this.nextSweepAt || this.locked()) return;
    this.nextSweepAt = this.now() + minute;
    await this.sweep();
  }
  async sweep() {
    if (this.running || this.locked()) return;
    this.running = true;
    try {
      const candidates = this.store
        .prepare(
          `SELECT id, tenant FROM records WHERE kind='job'
         AND json_extract(body,'$.kind')='publish'
         AND json_extract(body,'$.payload.replacement') IS NOT NULL
         AND (json_extract(body,'$.status') IN ('failed','interrupted','queued')
           OR (json_extract(body,'$.cancelRequestedAt') IS NOT NULL
             AND json_extract(body,'$.status') NOT IN ('succeeded','recovered','cancelled')))`,
        )
        .all();
      for (const row of candidates) {
        if (this.locked()) return;
        try {
          await this.recoverCandidate(row);
        } catch (error) {
          this.recordFailure(row.tenant, row.id, error, 'sweep');
        }
      }
    } finally {
      this.running = false;
    }
  }
  async recoverCandidate(row) {
    let job = this.store.get('job', row.id, row.tenant);
    if (!job) return;
    if (job.cancelRequestedAt) {
      if (!this.revisions.running.has(job.id))
        await this.revisions.finishCancellation(job.tenantId, job.id);
      return;
    }
    job = this.stopLegacyRetry(job);
    if (
      Date.parse(job.replacementRecovery?.notBefore) > this.now() &&
      !(this.closeReason(job) && !activationVerificationPending(job))
    )
      return;
    const tenant = this.store.get('tenant', job.tenantId);
    if (!tenant || this.worker.contentRefreshRevisions?.ownsReplacement?.(tenant, job)) return;
    if (job.status === 'queued') {
      this.cancelQueuedIfSuperseded(tenant, job);
    } else if (stopped(job)) {
      await this.resolve(tenant, job);
    }
  }
  recordFailure(tenantId, jobId, error, phase) {
    const message = cleanupText(error?.message || String(error));
    try {
      const current = this.store.get('job', jobId, tenantId);
      const previous = current?.replacementRecovery?.failure;
      if (previous?.message === message && previous.phase === phase) return;
      if (current)
        this.store.put('job', {
          ...current,
          replacementRecovery: {
            ...current.replacementRecovery,
            failure: { message, phase, at: new Date(this.now()).toISOString() },
          },
        });
      this.store.audit('worker', tenantId, 'publication.update.recovery.failed', {
        jobId,
        phase,
        error: message,
      });
    } catch (reportError) {
      console.error(
        'Package update recovery failed',
        jobId,
        phase,
        message,
        cleanupText(reportError?.message || String(reportError)),
      );
    }
  }
  stopLegacyRetry(job) {
    const automaticRetry =
      job.replacementRecovery?.attempts && !job.replacementRecovery.verificationOnly;
    // Older queued jobs lack a lifecycle key. A keyed wait can still match a legacy 409.
    const postWriteWait =
      job.waitReason === 'deliveryDeferred' &&
      job.lifecycleWaitKey &&
      replacementWriteStarted(job) &&
      !legacyDeliveryDeferred({ code: job.code, status: 409, message: job.message });
    if (job.status !== 'queued' || (!automaticRetry && !postWriteWait)) return job;
    return this.store.put('job', {
      ...job,
      status: 'interrupted',
      error:
        job.error ||
        job.message ||
        'Automatic package retries ended. Continue this update to authorize another attempt.',
      finishedAt: job.finishedAt || job.updatedAt,
      activationVerificationStartedAt: activationVerificationStartedAt(job),
      replacementRecovery: postWriteWait ? job.replacementRecovery : undefined,
      waitReason: undefined,
      message: undefined,
      lifecycleWaitKey: undefined,
      lifecycleWaitStartedAt: undefined,
      lifecycleAttentionStartedAt: undefined,
      notBefore: undefined,
    });
  }
  locked() {
    return (
      this.worker.stopping || this.worker.storage?.locked || this.worker.platformUpdates?.locked
    );
  }
  cancelQueuedIfSuperseded(tenant, job) {
    if (
      job.status !== 'queued' ||
      activationVerificationPending(job) ||
      tenant.directoryId !== job.payload.replacement.directoryId
    )
      return false;
    const newer = this.newerPublication(tenant, job);
    if (!newer) return false;
    const decision = supersededDecision(`Version ${newer.version} is already published.`);
    const cancelled = this.revisions.stopForReview(tenant, job, decision);
    if (cancelled) this.revisions.notifyCancellation(tenant, cancelled, decision.reason);
    return !!cancelled;
  }
  newerPublication(tenant, job) {
    if (
      activationVerificationPending(job) ||
      tenant.directoryId !== job.payload.replacement.directoryId
    )
      return null;
    const queuedAt = Date.parse(job.createdAt);
    const reviewed = job.payload.replacement.reviewedPublicationIds;
    const line = deliveryLineKey(job.payload.recipeId, job.payload.updatesOnly);
    return this.store
      .all('publication', tenant.id)
      .find(
        (publication) =>
          !publication.deletedAt &&
          !!publication.appId &&
          !!publication.version &&
          !publication.obsoleteCopy &&
          (Array.isArray(reviewed)
            ? !reviewed.includes(publication.id)
            : Date.parse(publication.createdAt) > queuedAt) &&
          deliveryLineKey(publication.recipeId, publication.updatesOnly) === line &&
          publicationInDirectory(tenant, publication) &&
          this.revisions.replacementPrecedes(job, publication.version),
      );
  }
  wait(tenant, job, error, decision, runningVerification = false) {
    const current = this.store.get('job', job.id, tenant.id);
    if (
      !(stopped(current) || (runningVerification && current?.status === 'running')) ||
      current.updatedAt !== job.updatedAt ||
      current.cancelRequestedAt ||
      current.dismissedAt !== job.dismissedAt ||
      current.status !== job.status
    )
      return;
    const state = current.replacementRecovery;
    const waitingSince = state?.waitingSince ?? this.now();
    const observation = error.verificationObservation ?? state?.verificationObservation;
    const checkingSince = observation?.firstAt ?? state?.checkingSince ?? this.now();
    const verificationChecks = (state?.verificationChecks || 0) + 1;
    const delay = activationVerificationPending(job)
      ? retryDelays[Math.min(verificationChecks - 1, retryDelays.length - 1)]
      : this.now() - waitingSince >= 60 * minute
        ? 15 * minute
        : verificationDelay;
    const now = this.now();
    const nextCheck = error.confirmationOnly
      ? error.verifyAt
      : Math.min(now + delay, error.verifyAt ?? Infinity);
    const notBefore = new Date(nextCheck).toISOString();
    const message = cleanupText(error.message);
    this.store.put('job', {
      ...current,
      activationVerificationStartedAt: activationVerificationStartedAt(current),
      ...(activationVerificationPending(current) && Number.isFinite(observation?.firstAt)
        ? {
            activationVerificationFirstObservedAt:
              current.activationVerificationFirstObservedAt ||
              new Date(observation.firstAt).toISOString(),
          }
        : {}),
      ...(runningVerification
        ? {
            status: 'failed',
            finishedAt: new Date(now).toISOString(),
            notBefore: undefined,
            waitReason: undefined,
            error: message,
          }
        : {}),
      replacementRecovery: {
        ...state,
        waitingSince,
        checkingSince,
        checkingActivation: true,
        notBefore,
        verificationChecks,
        verificationObservation: observation,
        decision,
        lastError: message,
        details: boundedErrorDetails(error.details),
      },
    });
  }
  async verify(tenant, job, decision, { runningVerification = false } = {}) {
    try {
      return await this.revisions.verify(tenant, job, decision);
    } catch (error) {
      if (!isDeliveryDeferred(error) && !transientDeliveryError(error)) throw error;
      this.wait(tenant, job, error, decision, runningVerification);
      return this.store.get('job', job.id, tenant.id);
    }
  }
  closeReason(job) {
    const stoppedAt = Date.parse(job.finishedAt || job.startedAt || job.createdAt || job.updatedAt);
    if (this.now() - stoppedAt >= deliveryRecoveryAgeMs)
      return {
        reason: 'recovery-expired',
        message: 'Closed the stopped package update because its 14-day recovery window elapsed.',
        notice: true,
      };
    return null;
  }
  async resolve(tenant, job) {
    const newer = this.newerPublication(tenant, job);
    // Stopped jobs are only observed and settled. Continue is the operator's authority to retry.
    const closed = await this.verify(
      tenant,
      job,
      (newer && supersededDecision('Version ' + newer.version + ' is already published.')) ||
        this.closeReason(job) ||
        (job.replacementRecovery?.verificationOnly && job.replacementRecovery.decision) ||
        undefined,
    );
    if (!closed) {
      const current = this.store.get('job', job.id, tenant.id);
      if (
        current &&
        stopped(current) &&
        current.updatedAt === job.updatedAt &&
        !current.cancelRequestedAt &&
        current.dismissedAt === job.dismissedAt
      )
        this.store.put('job', {
          ...current,
          replacementRecovery: {
            ...current.replacementRecovery,
            checkingActivation: undefined,
            verificationObservation: undefined,
            notBefore: new Date(this.now() + verificationDelay).toISOString(),
          },
        });
    }
  }
}
