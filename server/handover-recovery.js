import { jobRetryWorkflow } from './job-retry.js';
import { retryChains } from './retry-chains.js';
import { unresolvedUpload } from './upload-state.js';
import {
  configurationResumable,
  pendingConfigurationMessage,
  withLifecycleIdentity,
} from './lifecycle-conflicts.js';

export { pendingConfigurationMessage };
const legacyRuntimeTimeoutMessage = 'The operation was aborted due to timeout';
const active = (job) => ['queued', 'running'].includes(job.status);
const terminal = (operation) => ['completed', 'cancelled'].includes(operation.status);

// Only journals created by an unplanned hand-over can be replaced by a fresh live preview.
export class HandoverRecovery {
  constructor(store, worker, { now = store.now, minimumAgeMs = 5 * 60000 } = {}) {
    this.store = store;
    this.worker = worker;
    this.now = now;
    this.minimumAgeMs = minimumAgeMs;
  }
  handover(tenant, operation) {
    return (
      operation &&
      operation.tenantId === tenant.id &&
      operation.directoryId === tenant.directoryId &&
      (!operation.origin || operation.origin === 'handover') &&
      !operation.publicationId
    );
  }
  transitionOperationIds(tenant) {
    return new Set(
      this.store
        .all('versionTransition', tenant.id)
        .flatMap((t) => (t.steps || []).map((s) => s.snapshot?.id))
        .filter(Boolean),
    );
  }
  unowned(tenant, operation, transitionIds) {
    return (
      this.handover(tenant, operation) &&
      !(transitionIds || this.transitionOperationIds(tenant)).has(operation.id)
    );
  }
  pair(tenant, job) {
    const payload = job.payload || {};
    const source = this.store.get(
      'publication',
      job.kind === 'handover' ? payload.previousPublicationId : payload.publicationId,
      tenant.id,
    );
    const target = this.store.get(
      'publication',
      job.kind === 'handover' ? payload.publicationId : payload.successorPublicationId,
      tenant.id,
    );
    return { source, target };
  }
  // Used by orphan recovery and by an attempt that has already released its configuration lock.
  // No Graph writes are undone: the next preview reads live state and applies idempotent steps.
  close(tenant, operationId, reason, healReason, transitionIds) {
    const operation = this.store.get('intuneConfigurationOperation', operationId, tenant.id);
    if (!operation || terminal(operation) || !this.unowned(tenant, operation, transitionIds))
      return null;
    return this.store.transaction(() => {
      const closed = this.store.put('intuneConfigurationOperation', {
        ...operation,
        status: 'cancelled',
        cancelledAt: new Date(this.now()).toISOString(),
        cancelledBy: 'worker',
        closureReason: reason,
        handoverHealReason: healReason,
      });
      this.store.audit('worker', tenant.id, 'intune.configuration.handover.closed', {
        operationId,
        owningJobId: operation.owningJobId,
        reason,
        retainedAppliedChanges: true,
      });
      return closed;
    });
  }
  heal() {
    if (this.worker.storage?.locked || this.worker.platformUpdates?.locked) return;
    for (const tenant of this.store.all('tenant')) {
      if (!tenant.directoryId) continue;
      let transitionIds;
      for (const operation of this.store.all('intuneConfigurationOperation', tenant.id)) {
        if (
          terminal(operation) ||
          !this.handover(tenant, operation) ||
          (operation.failureClass !== undefined && operation.failureClass !== 'transient')
        )
          continue;
        const idleSince = Date.parse(operation.updatedAt);
        if (!Number.isFinite(idleSince) || this.now() - idleSince < this.minimumAgeMs) continue;
        transitionIds ||= this.transitionOperationIds(tenant);
        if (transitionIds.has(operation.id)) continue;
        if (this.locked(tenant, operation)) continue;
        if (
          this.store.all('job', tenant.id).some((job) => {
            if (!['retire', 'handover'].includes(job.kind) || !active(job)) return false;
            const { source, target } = this.pair(tenant, job);
            return (
              source?.appId === operation.sourceAppId && target?.appId === operation.targetAppId
            );
          })
        )
          continue;
        this.close(
          tenant,
          operation.id,
          'Closed an idle orphaned hand-over; the next attempt previews live Intune state.',
          'orphan',
          transitionIds,
        );
      }
      this.healOwnerless(tenant, () => (transitionIds ||= this.transitionOperationIds(tenant)));
      this.retryClosed(tenant, transitionIds);
    }
  }
  locked(tenant, operation, appIds = []) {
    const keys = [
      tenant.id + ':configuration',
      ...[operation.sourceAppId, operation.targetAppId, ...appIds]
        .filter(Boolean)
        .map((id) => tenant.id + ':' + id),
    ];
    return keys.some(
      (key) =>
        this.worker.deployment?.locks.has(key) || this.worker.intuneConfiguration?.locks.has(key),
    );
  }
  // The record that resumes a platform-started publication configuration: its publication.
  owner(tenant, operation) {
    const publication =
      operation.publicationId && this.store.get('publication', operation.publicationId, tenant.id);
    if (!publication || publication.deletedAt)
      return { state: 'gone', reason: 'Its publication no longer exists.' };
    if (!['pending', 'failed'].includes(publication.configurationStatus))
      return { state: 'gone', reason: 'Its publication configuration has finished.' };
    // A publication configuration handed to an operator is never retried by the platform, so it
    // never resumes the operation either: the operation goes to the operator too.
    return publication.configurationRetry?.state === 'operator'
      ? { state: 'operator', reason: 'Its publication configuration was handed to an operator.' }
      : { state: 'active' };
  }
  // A running or transiently stopped operation that nothing will resume would hold its apps until
  // every waiting job timed out. Hand-over journals are recovered by heal() above and a version
  // transition closes its own operations. A platform-started publication configuration whose
  // publication has finished is closed with its applied changes kept; one whose publication's
  // configuration was handed to an operator goes back to that operator. An operation an operator
  // started, or one whose starter is not recorded (earlier releases), goes back to an operator with
  // a critical attention item and is never closed here; an unrecorded one that its publication's
  // configuration still owns is left to that work. Nothing is undone.
  healOwnerless(tenant, transitionIds) {
    for (const operation of this.store.all('intuneConfigurationOperation', tenant.id)) {
      if (
        terminal(operation) ||
        operation.directoryId !== tenant.directoryId ||
        operation.origin === 'handover' ||
        this.handover(tenant, operation) ||
        !(
          operation.status === 'running' ||
          (operation.status === 'partial' && operation.failureClass === 'transient')
        )
      )
        continue;
      const idleSince = Date.parse(operation.updatedAt);
      if (!Number.isFinite(idleSince) || this.now() - idleSince < this.minimumAgeMs) continue;
      if (
        this.locked(
          tenant,
          operation,
          (operation.steps || []).map((s) => s.sourceAppId),
        )
      )
        continue;
      // Operator and publication operations are never transition steps; any other origin is checked.
      if (
        !['operator', 'publication'].includes(operation.origin) &&
        transitionIds().has(operation.id)
      )
        continue;
      // An operation from an earlier release without an origin that its publication's platform work
      // still owns is left to that work; once the publication finished, its unknown starter decides.
      const legacyPublication = !operation.origin && !!operation.publicationId;
      let owner =
        operation.origin === 'publication' || legacyPublication
          ? this.owner(tenant, operation)
          : { state: 'operator' };
      if (owner.state === 'active') continue;
      if (operation.origin !== 'publication') owner = { state: 'operator' };
      const at = new Date(this.now()).toISOString();
      this.store.transaction(() => {
        if (owner.state === 'gone') {
          this.store.put('intuneConfigurationOperation', {
            ...operation,
            status: 'cancelled',
            cancelledAt: at,
            cancelledBy: 'worker',
            closureReason: `Closed an operation without an owner. ${owner.reason} Applied changes were kept.`,
          });
          this.store.audit('worker', tenant.id, 'intune.configuration.ownerless.closed', {
            operationId: operation.id,
            reason: owner.reason,
            retainedAppliedChanges: true,
          });
          return;
        }
        const started = operation.origin === 'operator';
        // Only an existing publication's configuration can be applied again; any other operation,
        // or one whose publication was deleted, can only be cancelled.
        const next = configurationResumable(this.store, tenant.id, operation)
          ? 'Review it, then resume or cancel it.'
          : 'It cannot be resumed. Review the changes it applied, then cancel it.';
        this.store.put('intuneConfigurationOperation', {
          ...operation,
          status: 'partial',
          failureClass: started ? 'operator' : 'ownerless',
          handedBackAt: at,
          error: started
            ? `This Intune configuration operation, started by an operator, stopped before it finished. ${next}`
            : `No owner can finish this Intune configuration operation.${owner.reason ? ' ' + owner.reason : ''} ${next}`,
        });
        this.store.audit('worker', tenant.id, 'intune.configuration.ownerless.review', {
          operationId: operation.id,
          origin: operation.origin || 'unknown',
        });
      });
    }
  }
  // A blocked job is retried however its blocker was closed: by this recovery, by an operator
  // or by an earlier release. The owner of a hand-over is retried only after a recovery closure.
  retryClosed(tenant, transitionIds) {
    const since = this.now() - 14 * 86400000;
    const candidates = this.store
      .all('intuneConfigurationOperation', tenant.id)
      .filter(
        (o) =>
          o.status === 'cancelled' &&
          Date.parse(o.cancelledAt) >= since &&
          this.handover(tenant, o),
      );
    if (!candidates.length) return;
    transitionIds ||= this.transitionOperationIds(tenant);
    const closed = candidates.filter((o) => !transitionIds.has(o.id));
    if (!closed.length) return;
    const jobs = this.store.all('job', tenant.id),
      chains = this.retryChains(jobs);
    for (const job of jobs) {
      if (
        job.status !== 'failed' ||
        !job.payload?.automatic ||
        job.configurationHeal ||
        jobRetryWorkflow(job) ||
        job.payload.sweep ||
        !(Date.parse(job.finishedAt || job.createdAt) >= since)
      )
        continue;
      const blocked =
        job.code === 'CONFIGURATION_OPERATION_PENDING' ||
        (!job.code && job.error === pendingConfigurationMessage);
      const operation = closed.find(
        (o) =>
          o.recipeId === job.payload.recipeId &&
          Date.parse(job.createdAt) <= Date.parse(o.cancelledAt) &&
          (blocked
            ? !job.details?.operationId || job.details.operationId === o.id
            : ['transient', 'orphan'].includes(o.handoverHealReason) &&
              ((o.failureClass === 'transient' && o.owningJobId === job.id) ||
                (o.failureClass === undefined &&
                  !o.owningJobId &&
                  !job.code &&
                  job.error === legacyRuntimeTimeoutMessage &&
                  job.error === o.error &&
                  (() => {
                    const { source, target } = this.pair(tenant, job);
                    return source?.appId === o.sourceAppId && target?.appId === o.targetAppId;
                  })()))),
      );
      if (
        !operation ||
        !['retire', 'handover', 'publish'].includes(job.kind) ||
        (job.kind === 'publish' &&
          (!blocked || unresolvedUpload(job) || job.result?.publicationId)) ||
        (job.kind === 'handover' && blocked)
      )
        continue;
      const chain = chains.get(job.id);
      if (chain.some((j) => j.configurationHeal || active(j))) {
        this.markSkipped(job, operation, 'retryChain');
        continue;
      }
      // Every current operator-retry guard still applies. A refused retry remains reviewable.
      try {
        this.store.transaction(() => {
          let fresh;
          if (job.kind === 'publish') {
            this.worker.assertInstallationContext('publish', tenant.id, job.payload);
            // The retry acts for the closed job: work waiting for it never holds it back.
            withLifecycleIdentity({ jobId: job.id }, () =>
              this.worker.deployment.assertLifecycleAvailable?.(
                tenant.id,
                undefined,
                job.payload.recipeId,
              ),
            );
            fresh = this.worker.automaticPublishRetry(tenant, job, 'automatic');
          } else {
            // The retry acts for the closed job: work waiting for it never holds it back.
            withLifecycleIdentity({ jobId: job.id }, () =>
              this.worker.deployment.assertLifecycleAvailable?.(
                tenant.id,
                undefined,
                job.payload.recipeId,
              ),
            );
            if (
              this.store
                .all('job', tenant.id)
                .some(
                  (j) =>
                    j.kind === job.kind &&
                    !j.payload?.sweep &&
                    j.payload?.publicationId === job.payload.publicationId &&
                    active(j),
                )
            )
              return;
            fresh = this.worker.enqueue(
              job.kind,
              tenant.id,
              { ...job.payload, retryOf: job.id },
              'automatic',
            );
          }
          const configurationHeal = {
            operationId: operation.id,
            newJobId: fresh.id,
            at: new Date(this.now()).toISOString(),
          };
          this.store.put('job', { ...job, configurationHeal });
          job.configurationHeal = configurationHeal;
          this.store.audit('worker', tenant.id, 'job.configuration.healed', {
            oldId: job.id,
            newId: fresh.id,
            operationId: operation.id,
          });
        });
      } catch (error) {
        if (
          error.code === 'AUTOMATIC_PUBLISH_PENDING' &&
          this.store
            .all('job', tenant.id)
            .some(
              (j) =>
                j.kind === 'publish' &&
                j.payload?.recipeId === job.payload.recipeId &&
                active(j) &&
                (chain.some((member) => member.id === j.id || member.id === j.payload.retryOf) ||
                  (j.payload.buildId === job.payload.buildId &&
                    !!j.payload.updatesOnly === !!job.payload.updatesOnly)),
            )
        )
          this.markSkipped(job, operation, 'activePublish');
        // Policy, installation context, storage, version and lifecycle refusals are not bypassed.
      }
    }
  }
  markSkipped(job, operation, reason) {
    const configurationHeal = {
      operationId: operation.id,
      skipped: reason,
      at: new Date(this.now()).toISOString(),
    };
    this.store.put('job', { ...job, configurationHeal });
    job.configurationHeal = configurationHeal;
  }
  retryChains(jobs) {
    return retryChains(jobs);
  }
}
