import { isAssignmentSweep } from './assignment-sweep-selection.js';
import { z } from 'zod';
import { hash } from './reuse.js';
import {
  intunePolicyKey,
  nextIntunePolicyRevision,
  retentionAuthorizationMatches,
  pendingCustomerIntuneStatus,
} from './intune-retention-policy.js';
const hour = 3600000,
  base = 'https://graph.microsoft.com/beta/deviceAppManagement/mobileApps';
const fail = (message) => {
  throw Object.assign(Error(message), { status: 409 });
};
const done = (s) => ['completed', 'cancelled', 'deleted'].includes(s);
const temporaryReasons = new Set([
  'Profile has queued or running work',
  'Profile jobs or rollout rings are unfinished',
  'Finish all profile rollout rings before automatic retention',
  'Finish profile version transitions before automatic retention',
  'Replacement publication configuration is unfinished',
  'Replacement version transition has not completed',
  'Replacement automatic rollout has not completed',
  'Replacement assignment inheritance has not completed',
  'Profile work changed during replacement verification',
  'Replacement publication changed during cleanup review',
  'Wait for active work before resuming lifecycle work',
]);
export function isActiveAutomaticCleanupRefusal(error) {
  return (
    error?.code === 'RETENTION_PLAN_PROTECTED' &&
    error.details?.automatic &&
    ['approved', 'running'].includes(error.details.status)
  );
}
export function retentionJobAppIds(store, job) {
  const { payload = {} } = job;
  return [
    payload.externalApp?.appId,
    payload.replacement?.appId,
    ...[
      payload.publicationId,
      payload.successorPublicationId,
      payload.previousPublicationId,
      payload.inheritance?.sourcePublicationId,
    ]
      .filter(Boolean)
      .map((id) => store.get('publication', id, job.tenantId)?.appId),
  ].filter(Boolean);
}
const appIdentity = (a) =>
  hash({
    id: a.id,
    version: a.displayVersion,
    content: a.committedContentVersion,
    rules: a.rules,
    requirements: a.requirementRules,
    install: a.installCommandLine,
    uninstall: a.uninstallCommandLine,
    allowedArchitectures: a.allowedArchitectures,
    applicableArchitectures: a.applicableArchitectures,
  });
export class AutomaticRetention {
  constructor(retention, { intuneOnly = false } = {}) {
    this.retention = retention;
    this.store = retention.store;
    this.running = false;
    this.intuneOnly = intuneOnly;
    this.kind = intuneOnly ? 'intuneRetentionAutomation' : 'retentionAutomation';
  }
  policy(tenant, recipeId) {
    return this.intuneOnly
      ? this.retention.intunePolicy(tenant, recipeId)
      : this.retention.policy(tenant, recipeId);
  }
  now() {
    return this.retention.now();
  }
  record(tenant, recipeId) {
    return this.store.get(this.kind, tenant.id + ':' + recipeId, tenant.id);
  }
  rescheduleAfterClosure(job, error) {
    const current = this.record({ id: job.tenantId }, job.recipeId);
    // A cancelled plan cannot change a schedule that was revoked or reauthorized.
    if (
      !current?.enabled ||
      current.generation !== job.automationGeneration ||
      current.directoryId !== job.directoryId ||
      (current.lastJobId && current.lastJobId !== job.id)
    )
      return;
    const temporary =
      error.code === 'LIFECYCLE_LOCKED' ||
      error.message.split('; ').every((reason) => temporaryReasons.has(reason));
    this.store.put(this.kind, {
      ...current,
      status: temporary ? 'scheduled' : 'blocked',
      lastJobId: job.id,
      lastError: temporary ? undefined : error.message,
      nextRunAt: this.now() + (temporary ? 1 : current.intervalHours) * hour,
    });
  }
  retryAfterTemporaryBlock(schedule) {
    this.store.put(this.kind, {
      ...schedule,
      status: 'scheduled',
      lastError: undefined,
      nextRunAt: this.now() + hour,
    });
  }
  hasProfileWork(tenant, recipeId, appId) {
    return this.store
      .all('job', tenant.id)
      .some(
        (j) =>
          !isAssignmentSweep(j) &&
          ['queued', 'running'].includes(j.status) &&
          (j.payload?.recipeId === recipeId ||
            (appId && retentionJobAppIds(this.store, j).includes(appId))),
      );
  }
  assertNoProfileWork(tenant, recipeId, appId) {
    if (this.hasProfileWork(tenant, recipeId, appId)) fail('Profile has queued or running work');
  }
  matches(tenant, recipeId, r) {
    return retentionAuthorizationMatches(this.store, tenant, this.policy(tenant, recipeId), r, {
      intune: this.intuneOnly,
    });
  }
  status(tenant, recipeId) {
    const r = this.record(tenant, recipeId),
      policy = this.policy(tenant, recipeId),
      matches = retentionAuthorizationMatches(this.store, tenant, policy, r, {
        intune: this.intuneOnly,
      });
    const pending = pendingCustomerIntuneStatus(this.store, tenant, policy, r, {
      intune: this.intuneOnly,
    });
    if (pending) return pending;
    if (!r) return { enabled: false };
    if (r.directoryId !== (tenant.directoryId || ''))
      return { enabled: false, status: 'different-directory' };
    return {
      ...r,
      source: policy.source,
      enabled: matches,
      status: r.enabled && !matches ? 'policy-changed' : r.status,
      nextRunAt: matches ? r.nextRunAt : undefined,
    };
  }
  assert(tenant, recipeId, generation) {
    const r = this.record(tenant, recipeId);
    this.retention.assertDirectory(tenant);
    if (
      !this.matches(tenant, recipeId, r) ||
      (generation !== undefined && r.generation !== generation)
    )
      fail(
        'Automatic retention authorization changed. Review and enable the current policy again.',
      );
    return r;
  }
  async enable(tenant, recipeId, input, actor) {
    const data = z
      .object({
        revision: z.string(),
        intervalHours: z.number().int().min(1).max(168).default(24),
        maxDeletionsPerRun: z.number().int().min(1).max(100).default(20),
        confirm: z.literal(true),
      })
      .strict()
      .parse(input);
    const generation = this.record(tenant, recipeId)?.generation || 0;
    const plan = await this.retention.preview(tenant, recipeId, {
      automatic: true,
      intuneOnly: this.intuneOnly,
    });
    if (!plan.policy.enabled) fail('Enable and review a retention policy first');
    if (this.intuneOnly && plan.policy.source === 'customer')
      fail('Review the customer Intune default, or save an application override first.');
    // Unattended deletion is authorized against this application's own reviewed policy, never an inherited default.
    if (!this.intuneOnly && plan.policy.source === 'default')
      fail('Save this application’s own retention policy before enabling automatic retention.');
    if (plan.revision !== data.revision) fail('Retention preview changed. Review it again.');
    this.retention.assertDirectory(tenant);
    this.retention.assertAvailable(tenant.id, null, recipeId);
    const old = this.record(tenant, recipeId);
    if ((old?.generation || 0) !== generation)
      fail('Automatic retention authorization changed during review. Review and enable it again.');
    if (
      this.policy(tenant, recipeId).revision !== plan.policy.revision ||
      (this.intuneOnly &&
        intunePolicyKey(this.policy(tenant, recipeId)) !== intunePolicyKey(plan.policy))
    )
      fail('Retention policy changed during review. Review it again.');
    const value = this.store.put(this.kind, {
      id: tenant.id + ':' + recipeId,
      tenantId: tenant.id,
      recipeId,
      directoryId: tenant.directoryId || '',
      enabled: true,
      generation: generation + 1,
      policyRevision: plan.policy.revision,
      ...(this.intuneOnly ? { policyKey: intunePolicyKey(plan.policy) } : {}),
      intervalHours: data.intervalHours,
      maxDeletionsPerRun: data.maxDeletionsPerRun,
      actor,
      status: 'scheduled',
      authorizedAt: new Date(this.now()).toISOString(),
      nextRunAt: this.now() + data.intervalHours * hour,
    });
    this.store.audit(actor, tenant.id, 'retention.automation.enabled', {
      recipeId,
      generation: value.generation,
      policy: plan.policy,
      intervalHours: value.intervalHours,
      maxDeletionsPerRun: value.maxDeletionsPerRun,
      previewRevision: plan.revision,
    });
    return value;
  }
  disable(tenant, recipeId, actor) {
    this.retention.recipe(tenant, recipeId);
    this.retention.assertDirectory(tenant);
    const old = this.record(tenant, recipeId),
      policy = this.policy(tenant, recipeId);
    // Revoking an inherited app must survive the next customer schedule reconciliation.
    if (this.intuneOnly && policy.source === 'customer')
      this.store.put('intuneRetention', {
        id: tenant.id + ':' + recipeId,
        tenantId: tenant.id,
        recipeId,
        directoryId: tenant.directoryId,
        enabled: false,
        keepVersions: policy.keepVersions,
        minAgeDays: policy.minAgeDays,
        revision: nextIntunePolicyRevision(this.store, tenant, recipeId, policy),
      });
    const value = this.store.put(this.kind, {
      id: tenant.id + ':' + recipeId,
      tenantId: tenant.id,
      recipeId,
      directoryId: tenant.directoryId || '',
      ...old,
      enabled: false,
      generation: (old?.generation || 0) + 1,
      status: 'disabled',
    });
    this.store.audit(actor, tenant.id, 'retention.automation.disabled', { recipeId });
    return value;
  }
  async replacement(tenant, recipeId, appId, reads) {
    const r = this.retention,
      publications = this.store
        .all('publication', tenant.id)
        .filter((p) => p.recipeId === recipeId && !p.deletedAt),
      old = publications.find((p) => p.appId === appId);
    if (!old) fail('Cleanup app is no longer a managed publication');
    const newer = publications
      .filter(
        (p) =>
          p.appId !== appId &&
          !!p.updatesOnly === !!old.updatesOnly &&
          p.version !== old.version &&
          Date.parse(p.createdAt) > Date.parse(old.createdAt),
      )
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (!newer) fail('Retain the latest publication of each install/update purpose');
    if (['pending', 'failed'].includes(newer.configurationStatus))
      fail('Replacement publication configuration is unfinished');
    this.assertNoProfileWork(tenant, recipeId, appId);
    if (
      this.store.all('rollout', tenant.id).some((j) => j.recipeId === recipeId && !done(j.status))
    )
      fail('Finish all profile rollout rings before automatic retention');
    if (
      this.store
        .all('versionTransition', tenant.id)
        .some((j) => j.recipeId === recipeId && !done(j.status))
    )
      fail('Finish profile version transitions before automatic retention');
    if (
      this.store
        .all('rollout', tenant.id)
        .some((j) => j.publicationId === newer.id && j.status !== 'completed') ||
      this.store
        .all('versionTransition', tenant.id)
        .some((j) => j.targetPublicationId === newer.id && j.status !== 'completed')
    )
      fail('Replacement rollout or transition did not complete');
    const sub = this.store.all('subscription', tenant.id).find((s) => s.recipeId === recipeId),
      trans = this.store
        .all('transitionPolicy', tenant.id)
        .find(
          (p) =>
            p.recipeId === recipeId &&
            p.purpose === (newer.updatesOnly ? 'update' : 'install') &&
            p.enabled,
        );
    if (
      trans &&
      !this.store
        .all('versionTransition', tenant.id)
        .some((t) => t.targetPublicationId === newer.id && t.status === 'completed')
    )
      fail('Replacement version transition has not completed');
    if (
      !trans &&
      newer.automatic &&
      (newer.assignmentMode || sub?.assignmentMode || 'rings') === 'rings' &&
      !this.store
        .all('rollout', tenant.id)
        .some((t) => t.publicationId === newer.id && t.status === 'completed')
    )
      fail('Replacement automatic rollout has not completed');
    // Like rings, an inheriting replacement counts once its assignments were copied or it was reviewed as the source.
    if (
      !trans &&
      newer.automatic &&
      (newer.assignmentMode || sub?.assignmentMode || 'rings') === 'inherit' &&
      !newer.assignmentsInheritedAt &&
      !(
        sub?.assignmentMode === 'inherit' &&
        (sub.inheritFromPublicationId === newer.id ||
          Object.values(sub.inheritanceSources || {}).includes(newer.id))
      )
    )
      fail('Replacement assignment inheritance has not completed');
    const profileRevision = () =>
      hash(
        [
          'publication',
          'job',
          'rollout',
          'versionTransition',
          'transitionPolicy',
          'subscription',
          'intuneConfigurationOperation',
        ].map((kind) =>
          this.store
            .all(kind, tenant.id)
            .filter((row) => (row.recipeId || row.payload?.recipeId) === recipeId),
        ),
      );
    const revision = profileRevision(),
      app = await (reads
        ? reads.request(base + '/' + newer.appId)
        : r.graph.request(tenant, base + '/' + newer.appId));
    r.assertDirectory(tenant);
    if (profileRevision() !== revision) {
      this.assertNoProfileWork(tenant, recipeId, appId);
      fail('Profile work changed during replacement verification');
    }
    if (
      app['@odata.type'] !== '#microsoft.graph.win32LobApp' ||
      app.publishingState !== 'published' ||
      !app.committedContentVersion ||
      String(app.displayVersion) !== String(newer.version)
    )
      fail('Replacement Intune content is not confirmed');
    // Recheck local state after the remote read, including a concurrent new publication.
    const latest = this.store
      .all('publication', tenant.id)
      .filter(
        (p) => p.recipeId === recipeId && !p.deletedAt && !!p.updatesOnly === !!old.updatesOnly,
      )
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (latest?.id !== newer.id || ['pending', 'failed'].includes(latest.configurationStatus))
      fail('Replacement publication changed during cleanup review');
    return {
      publicationId: newer.id,
      appId: newer.appId,
      createdAt: newer.createdAt,
      identity: appIdentity(app),
    };
  }
  async checkEntry(tenant, job, entry) {
    this.assert(tenant, job.recipeId, job.automationGeneration);
    if (!entry.replacements?.length) this.assertNoProfileWork(tenant, job.recipeId);
    for (const proof of entry.replacements || []) {
      const { sourceAppId, ...expected } = proof,
        current = await this.replacement(tenant, job.recipeId, sourceAppId);
      if (hash(current) !== hash(expected))
        fail('Replacement application content changed after cleanup approval');
      this.assert(tenant, job.recipeId, job.automationGeneration);
    }
    if (entry.kind === 'intune' && !entry.replacements?.length)
      fail('Automatic deletion is missing its replacement evidence');
  }

  async assertRemoval(tenant, appId, jobId) {
    const r = this.retention,
      job = this.store.get('lifecycleJob', jobId, tenant.id);
    if (!!job?.intuneOnly !== this.intuneOnly)
      return (job?.intuneOnly ? r.intuneAutomatic : r.automatic).assertRemoval(
        tenant,
        appId,
        jobId,
      );
    const entry = job?.entries?.find((e) => e.kind === 'intune' && e.appId === appId);
    if (
      !r.running ||
      r.ignoredJobId !== jobId ||
      !job?.automatic ||
      job.status !== 'running' ||
      !entry
    )
      fail('Automatic removal requires its active approved retention job');
    await this.checkEntry(tenant, job, entry);
  }
  async tick() {
    const r = this.retention;
    if (this.running || r.running || r.worker.busy || r.storage.locked) return;
    this.running = true;
    try {
      const readsByTenant = new Map();
      for (const candidate of this.store
        .all(this.kind)
        .filter((a) => a.enabled && a.nextRunAt <= this.now())
        .sort((a, b) => a.nextRunAt - b.nextRunAt)
        .slice(0, 10)) {
        // Earlier previews await Graph; a later schedule may have been revoked meanwhile.
        const schedule = this.store.get(this.kind, candidate.id, candidate.tenantId);
        if (!schedule?.enabled || schedule.nextRunAt > this.now()) continue;
        const tenant = this.store.get('tenant', schedule.tenantId);
        if (!tenant) continue;
        if (
          schedule.customerGeneration &&
          (!this.store.get('recipe', schedule.recipeId, tenant.id) ||
            !this.matches(tenant, schedule.recipeId, schedule))
        ) {
          this.store.put(this.kind, {
            ...schedule,
            enabled: false,
            generation: schedule.generation + 1,
            status: 'disabled',
          });
          continue;
        }
        const key = tenant.id + ':' + tenant.directoryId;
        if (!readsByTenant.has(key))
          readsByTenant.set(key, r.previewReads(tenant, { cacheFailures: false }));
        const previousJob =
          schedule.lastJobId && this.store.get('lifecycleJob', schedule.lastJobId, tenant.id);
        const lastReviewedAt =
          (previousJob?.status === 'completed' &&
            (previousJob.reviewedAt || previousJob.createdAt)) ||
          schedule.lastReviewedAt ||
          schedule.lastAttemptAt ||
          schedule.authorizedAt;
        const attemptAt = this.now(),
          reviewedAt = new Date(attemptAt).toISOString();
        // Claim the interval before any asynchronous read so restarts cannot repeatedly queue it.
        this.store.put(this.kind, {
          ...schedule,
          nextRunAt: attemptAt + schedule.intervalHours * hour,
          lastAttemptAt: reviewedAt,
          lastReviewedAt,
        });
        try {
          this.assert(tenant, schedule.recipeId, schedule.generation);
          r.assertAvailable(tenant.id, null, schedule.recipeId);
          const plan = await r.preview(tenant, schedule.recipeId, {
            automatic: true,
            intuneOnly: this.intuneOnly,
            reads: r.previewReads(tenant, { shared: readsByTenant.get(key) }),
          });
          this.assert(tenant, schedule.recipeId, schedule.generation);
          // The worker can start while the preview is waiting for Graph.
          if (r.worker.busy || r.running || r.storage.locked) {
            this.retryAfterTemporaryBlock(this.record(tenant, schedule.recipeId));
            continue;
          }
          r.assertAvailable(tenant.id, null, schedule.recipeId);
          // A short retry must still respect the full interval, including for legacy schedules.
          const reviewedBefore = Math.min(
            Date.parse(lastReviewedAt),
            attemptAt - schedule.intervalHours * hour,
          );
          const entries = plan.entries
            .filter(
              (e) =>
                e.eligible &&
                (e.replacements || []).every((p) => Date.parse(p.createdAt) <= reviewedBefore),
            )
            .slice(0, schedule.maxDeletionsPerRun);
          for (const entry of plan.entries.filter((e) => !e.eligible))
            this.store.cleanupHistory?.record({
              tenantId: tenant.id,
              directoryId: tenant.directoryId,
              recipeId: schedule.recipeId,
              buildId: entry.buildId,
              appId: entry.appId,
              version: entry.version,
              kind: entry.kind === 'local' ? 'local-files' : 'intune-app',
              outcome: 'skipped',
              sourceId: schedule.id,
              actor: schedule.actor,
              automatic: true,
              policy: plan.policy,
              rule: 'Outside retained versions and minimum retention age; live protections rechecked',
              reason: entry.reasons.join('; '),
              approval: {
                actor: schedule.actor,
                at: schedule.authorizedAt,
                generation: schedule.generation,
              },
            });
          let job;
          if (entries.length) {
            job = this.store.put('lifecycleJob', {
              tenantId: tenant.id,
              directoryId: tenant.directoryId || '',
              kind: 'cleanup',
              recipeId: schedule.recipeId,
              status: 'approved',
              actor: schedule.actor,
              automatic: true,
              intuneOnly: this.intuneOnly,
              automationGeneration: schedule.generation,
              createdAt: new Date(this.now()).toISOString(),
              reviewedAt,
              policyRevision: plan.policy.revision,
              cleanupPolicy: plan.policy,
              approvedAt: schedule.authorizedAt,
              entries: entries.map((e) => ({ ...e, status: 'pending' })),
            });
            this.store.audit(schedule.actor, tenant.id, 'retention.cleanup.scheduled', {
              jobId: job.id,
              policyRevision: plan.policy.revision,
              entries: entries.map((e) => ({ kind: e.kind, id: e.id, version: e.version })),
            });
          }
          const unknown =
            !plan.entries.some((e) => e.eligible) &&
            plan.entries.find(
              (e) =>
                e.reasons.length &&
                e.reasons.every((reason) =>
                  /^(Live reference state unknown|App state unknown):/.test(reason),
                ),
            )?.reasons[0];
          this.store.put(this.kind, {
            ...this.record(tenant, schedule.recipeId),
            status: entries.length ? 'queued' : unknown ? 'blocked' : 'no-eligible-targets',
            lastJobId: job?.id,
            lastError: unknown || undefined,
            lastEligibleCount: entries.length,
            lastReviewedAt: job || unknown ? lastReviewedAt : reviewedAt,
            ...(unknown
              ? { nextRunAt: this.now() + Math.min(schedule.intervalHours, 1) * hour }
              : {}),
          });
          if (unknown)
            this.store.audit(schedule.actor, tenant.id, 'retention.automation.blocked', {
              recipeId: schedule.recipeId,
              error: unknown,
            });
        } catch (error) {
          const current = this.record(tenant, schedule.recipeId);
          if (current?.generation === schedule.generation) {
            if (isActiveAutomaticCleanupRefusal(error)) {
              this.retryAfterTemporaryBlock(current);
              continue;
            }
            this.store.put(this.kind, { ...current, status: 'blocked', lastError: error.message });
            this.store.audit(schedule.actor, tenant.id, 'retention.automation.blocked', {
              recipeId: schedule.recipeId,
              error: error.message,
            });
          }
        }
      }
    } finally {
      this.running = false;
    }
  }
}
