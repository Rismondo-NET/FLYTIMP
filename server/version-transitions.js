import {
  assertBoundContext,
  assertRelationshipApps,
  assertRelationshipContext,
  liveContext,
} from './installation-context.js';
import { installRequirements, checkInstallRequirements } from './install-requirements.js';
import { createHash } from 'node:crypto';
import { comparableAssignments, withoutNullProperties } from './assignment-comparison.js';
import { z } from 'zod';
import { compareVersions, ringsSchema, nextRing, uuid } from './domain.js';
import { orderedDeploymentLine } from './assignment-inheritance.js';
import { storedAssignmentStatus } from './assignment-evidence.js';
import { activeVersionTransition } from './automatic-rings.js';
import { automaticallyAssignsUpdates } from './update-policy.js';
import { comparableAssignmentTarget, mapGraphReads, sameAssignmentTarget } from './graph.js';
import { assertPublicationInstallerVersion } from './installer-version-gate.js';
import { assertIntuneWrite, captureUpdatePolicy, publicationInDirectory } from './write-gate.js';
import {
  deferredDelivery,
  deliveryRetryDelay,
  isDeliveryDeferred,
  maxDeliveryRetries,
  transientDeliveryError,
} from './delivery-outcome.js';
import { ASSIGNMENT_SETTLE_MS } from './inventory-settle.js';
import {
  rolloutHasWritten,
  rolloutLifecycleOrder,
  compareLifecycleOrder,
  desiredConfigurationPendingCode,
  isLifecycleConflict,
  lifecycleConflict,
  lifecycleJobHasWritten,
  lifecycleRequesterKeys,
  lifecycleRetryDelay,
  lifecycleWait,
  lifecycleWaitCloses,
  lifecycleWaitEndedCode,
  pendingVersionTransitionMessage,
  rolloutWaitDetails,
  transitionHasStartedWriting,
  waitNamesRequester,
  versionTransitionPendingCode,
  versionTransitionWaitDetails,
  withLockHolder,
} from './lifecycle-conflicts.js';
import { deliveryRecoveryAgeMs } from './upload-state.js';
import { newReportReading, publicRollout } from './ring-failure-breaker.js';

const apps = '/deviceAppManagement/mobileApps',
  beta = 'https://graph.microsoft.com/beta' + apps;
const dependency = '#microsoft.graph.mobileAppDependency',
  supersedence = '#microsoft.graph.mobileAppSupersedence';
// A started transition waits for earlier work with the standard clock instead of failing.
const transitionWait = (message, details) =>
  Object.assign(deferredDelivery(message), { lifecycleLock: true, details });
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
/**
 * The one rule between a transition that has written and publication configuration, used by the
 * transition's own wait and by the guard alike, so the two never wait for each other: the
 * configuration of the transition's own source and target publications (and their Intune
 * configuration operations) goes ahead and the transition waits for it; any other publication
 * configuration waits for the transition.
 * @param {{sourcePublicationId?: string, targetPublicationId?: string} | null | undefined} transition
 * @param {string | undefined} publicationId
 */
export const transitionAdmitsConfiguration = (transition, publicationId) =>
  !!publicationId &&
  [transition?.sourcePublicationId, transition?.targetPublicationId].includes(publicationId);
/**
 * An assignment job whose write was sent and is not settled yet: its read-back and settlement are
 * not a new write. By the same rule as publication configuration, a transition that has written
 * waits for such a job in its own wait, and its guard lets the job's read-back and settlement
 * through, so the two never wait for each other. Once the read-back shows the write did not land,
 * the job no longer has an unsettled write: a new write of it waits for the transition, and the
 * transition no longer waits for it.
 * @param {any} job
 */
export const settlesAssignmentWrite = (job) =>
  job?.kind === 'assign' &&
  ['queued', 'running'].includes(job.status) &&
  job.payload?.inheritancePlan?.writeAttempted === true &&
  !job.verification?.settled;
/**
 * What a transition that has written lets through its guard: the configuration of its own
 * publications, and the settlement of an assignment write already sent for its application line.
 * Everything else waits for it.
 * @param {any} transition
 * @param {{publicationId?: string, settling?: any}} work
 */
export const transitionAdmits = (transition, { publicationId, settling } = {}) =>
  transitionAdmitsConfiguration(transition, publicationId) ||
  (settlesAssignmentWrite(settling) && settling.payload.recipeId === transition?.recipeId);
const canonical = (value) =>
  JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v)
            .filter(([k]) => !k.startsWith('@odata.') || k === '@odata.type')
            .sort(([a], [b]) => a.localeCompare(b)),
        )
      : v,
  );
const same = (a, b) => canonical(a) === canonical(b);
const hash = (value) => createHash('sha256').update(canonical(value)).digest('hex');
const assignment = (row) => ({
  '@odata.type': '#microsoft.graph.mobileAppAssignment',
  intent: row.intent,
  target: row.target,
  ...(row.settings ? { settings: row.settings } : {}),
});
const comparableAssignment = (row) =>
  comparableAssignments(
    [{ ...assignment(row), target: comparableAssignmentTarget(row.target) }],
    hash,
  );
const sameAssignment = (a, b) => same(comparableAssignment(a), comparableAssignment(b));
const isExclusion = (row) =>
  row.target?.['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget';
const unconfirmed = (operation, settleUntil = undefined) =>
  Object.assign(Error(`Waiting for Intune to confirm ${operation}.`), {
    code: 'TRANSITION_WRITE_UNCONFIRMED',
    settleUntil,
  });
const scopeChangedCode = 'TRANSITION_SOURCE_SCOPE_CHANGED';
const cleanupWaitMs = 60_000;
const dispatchTime = (dispatch) => Date.parse(dispatch?.writeStartedAt || dispatch?.at);
const assignmentScopeError = (appId, row, change, afterWrite, scope) =>
  Object.assign(
    Error(
      `${scope} assignment ${change} on app ${appId} for ${row?.intent || 'unknown intent'} target ${row?.target?.groupId || row?.target?.['@odata.type'] || 'unknown'}. Review coverage and exclusions in Intune before planning a new transition.`,
    ),
    {
      code: scope === 'Source' ? scopeChangedCode : 'TRANSITION_DESTINATION_SCOPE_CHANGED',
      status: 409,
      reviewSeverity: afterWrite ? 'critical' : 'warning',
    },
  );
const assignmentUnconfirmed = (p, step) => {
  const pending = step.writeDispatch;
  const error = unconfirmed('the copied assignment', dispatchTime(pending) + ASSIGNMENT_SETTLE_MS);
  if (pending?.accepted) {
    const coverage = assignmentScopeError(
      p.targetAppId,
      step.body,
      'is still missing after Intune acknowledged the copy',
      true,
      'Destination',
    );
    error.message += ' ' + coverage.message;
    return Object.assign(error, { reviewSeverity: coverage.reviewSeverity });
  }
  return error;
};
/** @typedef {{id: string, side: 'source' | 'target', coverageId?: string}} AssignmentRemoval */
const unexpectedGraphSuccess = (error) =>
  error.code === 'GRAPH_NON_JSON' && error.httpStatus >= 200 && error.httpStatus < 300;
const identity = (row) =>
  canonical([row.intent, withoutNullProperties(comparableAssignmentTarget(row.target))]);
const outgoing = (rows, id) =>
  rows.filter((r) => r.targetType !== 'parent' && (!r.sourceId || r.sourceId === id));
const relationships = (rows, id) =>
  outgoing(rows, id)
    .map((r) => {
      if (![dependency, supersedence].includes(r['@odata.type']))
        fail('An unsupported relationship exists. Review it in Intune before transitioning.');
      return {
        '@odata.type': r['@odata.type'],
        targetId: r.targetId,
        ...(r['@odata.type'] === dependency
          ? { dependencyType: r.dependencyType }
          : { supersedenceType: r.supersedenceType }),
      };
    })
    .sort((a, b) => canonical(a).localeCompare(canonical(b)));
const metadataKeys = [
  'description',
  'publisher',
  'developer',
  'owner',
  'informationUrl',
  'privacyInformationUrl',
  'isFeatured',
  'roleScopeTagIds',
];
const metadata = (app) =>
  Object.fromEntries(metadataKeys.filter((k) => app[k] !== undefined).map((k) => [k, app[k]]));
const copyMetadata = (target, source) => ({
  ...target,
  ...Object.fromEntries(
    Object.entries(source).filter(
      ([, value]) =>
        value != null &&
        (typeof value !== 'string' || value.trim()) &&
        (!Array.isArray(value) || value.length),
    ),
  ),
});
const previewLifetimeMs = 24 * 60 * 60 * 1000;
const profileJobConflict = 'Wait for the existing profile assignment or publication job to finish.';
const legacyRetryable = (plan) =>
  plan.status === 'failed' &&
  plan.startedAt &&
  (plan.error === profileJobConflict ||
    /^Intune has not confirmed (?:the copied assignment|assignment removal|the dependency migration|metadata);/.test(
      plan.error || '',
    ) ||
    transientDeliveryError({ code: plan.code, message: plan.error }));
const purpose = (p) => (p.updatesOnly ? 'update' : 'install');
const policySchema = z.object({
  recipeId: z.string().min(1),
  purpose: z.enum(['install', 'update']),
  enabled: z.boolean().default(false),
  rings: ringsSchema,
});
const planSchema = z.object({
  sourcePublicationId: z.string().min(1),
  targetPublicationId: z.string().min(1),
  rings: ringsSchema,
});
const candidateQuery = z
  .object({
    recipeId: z.string().min(1).max(200).optional(),
    purpose: z.enum(['install', 'update']).optional(),
    sourcePublicationId: z.string().min(1).max(200).optional(),
  })
  .strict();

export class VersionTransitions {
  constructor(store, graph, worker, options = {}) {
    this.store = store;
    this.graph = graph;
    this.worker = worker;
    this.options = options;
    this.now = () => this.options.now?.() ?? store.now();
    this.running = new Set();
    this.planning = new Set();
  }
  expired(plan) {
    return (
      plan.status === 'planned' &&
      this.now() >=
        (Date.parse(plan.expiresAt) || Date.parse(plan.createdAt) + previewLifetimeMs || 0)
    );
  }
  expire(plan) {
    if (!this.expired(plan)) return plan;
    const expire = () => {
      const expiredAt = new Date(this.now()).toISOString();
      const record = this.store.put('versionTransition', {
        ...plan,
        status: 'cancelled',
        expiredAt,
        error: 'The transition preview expired. Review a new transition before starting.',
        reviewRequiredAt: expiredAt,
        reviewSeverity: 'warning',
      });
      this.store.audit('transition-worker', plan.tenantId, 'transition.expired', {
        transitionId: plan.id,
        recipeId: plan.recipeId,
        expiredAt,
      });
      return record;
    };
    return this.store.db.isTransaction ? expire() : this.store.transaction(expire);
  }
  activeReferences(tenantId) {
    return this.store
      .all('versionTransition', tenantId)
      .map((plan) => this.expire(this.endDirectoryTransition(plan)))
      .filter(activeVersionTransition);
  }
  endDirectoryTransition(plan) {
    const tenant = this.store.get('tenant', plan.tenantId);
    if (
      !activeVersionTransition(plan) ||
      !plan.directoryId ||
      !tenant ||
      tenant.directoryId === plan.directoryId
    )
      return plan;
    const at = new Date(this.now()).toISOString();
    const error =
      'The customer directory changed. Review a new transition in the current directory. This transition has stopped changing assignments.';
    const stopped = this.store.put('versionTransition', {
      ...plan,
      status: 'cancelled',
      code: 'WRITE_DIRECTORY_REVIEW',
      error,
      failedAt: at,
      reviewRequiredAt: at,
      reviewSeverity: 'warning',
      writeNotBefore: undefined,
    });
    this.store.audit('transition-worker', plan.tenantId, 'transition.failed', {
      transitionId: plan.id,
      error,
    });
    return stopped;
  }
  assertSource(tenant, publicationId, appId, plan = undefined) {
    const source = this.store.get('publication', publicationId, tenant.id);
    if (
      !source ||
      !appId ||
      source.appId !== appId ||
      source.deletedAt ||
      !publicationInDirectory(tenant, source) ||
      (plan && (source.recipeId !== plan.recipeId || purpose(source) !== plan.purpose))
    )
      fail(
        'The source publication changed or belongs to a different directory. Review a new transition.',
      );
  }
  assertDestination(tenant, targetPublicationId, targetAppId, plan = undefined) {
    const target = this.store.get('publication', targetPublicationId, tenant.id);
    if (
      !target ||
      target.appId !== targetAppId ||
      target.deletedAt ||
      !publicationInDirectory(tenant, target) ||
      (plan && (target.recipeId !== plan.recipeId || purpose(target) !== plan.purpose))
    )
      fail('The target publication changed. Review a new transition.');
    assertPublicationInstallerVersion(this.store, target);
    return target;
  }
  assertAvailable(tenantId, appId, recipeId, except) {
    const transition = this.activeReferences(tenantId).find(
      (p) =>
        p.id !== except &&
        (p.recipeId === recipeId ||
          (appId &&
            [p.sourceAppId, p.targetAppId, ...p.steps.map((s) => s.appId)].includes(appId))),
    );
    if (transition)
      throw lifecycleConflict(
        this.store,
        tenantId,
        versionTransitionPendingCode,
        pendingVersionTransitionMessage,
        { details: versionTransitionWaitDetails(transition) },
      );
  }
  connected(tenant, directoryId) {
    if (
      !tenant?.directoryId ||
      tenant.connectionStatus === 'disconnected' ||
      (directoryId && tenant.directoryId !== directoryId)
    )
      fail('Reconnect the original customer directory before resuming this transition.');
  }
  get(tenant, id) {
    const p = this.store.get('versionTransition', id, tenant.id);
    if (!p || p.directoryId !== tenant.directoryId)
      fail('Transition not found in this customer directory', 404);
    return p;
  }
  available(tenant, recipeId, appIds, except) {
    const own = except ? this.store.get('versionTransition', except, tenant.id) : null;
    const ownKeys = lifecycleRequesterKeys(own);
    // A transition that has written waits only for configuration its guard lets through.
    const written = !!own && transitionHasStartedWriting(own);
    const waitsFor = (publicationId) =>
      !written || transitionAdmitsConfiguration(own, publicationId);
    const configuring = this.store
      .all('publication', tenant.id)
      .find(
        (publication) =>
          appIds.includes(publication.appId) &&
          !publication.deletedAt &&
          ['pending', 'failed'].includes(publication.configurationStatus) &&
          waitsFor(publication.id),
      );
    if (configuring) {
      const message = 'Finish publication configuration before transitioning these applications.';
      // A reviewed transition waits for the publication's configuration with a clock.
      if (!own) fail(message);
      throw transitionWait(message, {
        publicationId: configuring.id,
        status: configuring.configurationStatus,
      });
    }
    const operation = (this.options.integration?.activeReferences?.(tenant.id) || []).find(
      (o) =>
        o.directoryId === tenant.directoryId &&
        (o.recipeId === recipeId || appIds.includes(o.targetAppId)) &&
        !own?.steps.some((step) => step.snapshot?.id === o.id) &&
        waitsFor(o.publicationId),
    );
    if (operation) {
      const message =
        'A pending Intune configuration operation protects this app/profile. Resume or cancel it first.';
      // A reviewed transition waits for it with a clock: platform work while the operation runs or
      // stopped transiently, a person's once it is handed back. Creating a transition is refused.
      if (!own) fail(message);
      throw transitionWait(message, {
        operationId: operation.id,
        status: operation.status,
        failureClass: operation.failureClass,
      });
    }
    try {
      this.worker.desiredConfiguration?.assertTransitionAvailable(
        tenant.id,
        recipeId,
        appIds,
        own || undefined,
      );
    } catch (error) {
      // A reviewed transition waits for the plan with a clock; a new review is refused.
      if (!own)
        fail(
          'Finish or cancel the desired configuration plan of this application before transitioning versions.',
        );
      throw error;
    }
    this.connected(tenant);
    this.assertAvailable(tenant.id, appIds[0], recipeId, except);
    this.assertAvailable(tenant.id, appIds[1], recipeId, except);
    if (this.worker.storage?.locked)
      fail('Storage maintenance is running. Try again after it completes.');
    const rollouts = this.store
      .all('rollout', tenant.id)
      .filter(
        (r) =>
          (r.recipeId === recipeId || appIds.includes(r.appId)) &&
          ['active', 'paused'].includes(r.status),
      );
    if (rollouts.length) {
      if (!own)
        fail('Finish or cancel the existing profile rollout before transitioning versions.');
      // A rollout never stops a reviewed transition by itself. The earlier place in line goes
      // first (a campaign target's or the creating job's for the rollout), and a transition that
      // has started writing always does; a later rollout waits in its ring dispatch guard. Only the
      // assignment scope check (assignmentScope) stops a transition for review, when a rollout has
      // actually changed assignments in its scope.
      // A rollout that has not written never holds back the transition it waits for.
      const earlier =
        !transitionHasStartedWriting(own) &&
        rollouts.find(
          (r) =>
            compareLifecycleOrder(this.rolloutOrder(r), own) < 0 &&
            (rolloutHasWritten(r) ||
              !waitNamesRequester(this.store, tenant.id, 'rollout', r, ownKeys)),
        );
      // A reviewed transition waits with a clock, on its first start as on resume.
      if (earlier)
        throw transitionWait(
          'Waiting for the earlier rollout of this application to finish.',
          rolloutWaitDetails(earlier),
        );
    }
    const blockingJob = this.store.all('job', tenant.id).find(
      (j) =>
        ['assign', 'publish'].includes(j.kind) &&
        j.payload.recipeId === recipeId &&
        ['queued', 'running'].includes(j.status) &&
        // Later queued work waits for the transition, including at a tied timestamp, and queued
        // work that has not written never holds back a transition that has written and that it
        // waits for. Earlier work that waited while the transition was paused keeps its place in
        // line on resume: the transition waits for it with a clock (it goes first by order).
        !(
          own &&
          j.status === 'queued' &&
          // A job settling a write it already sent goes ahead and is waited for (one rule).
          !settlesAssignmentWrite(j) &&
          (compareLifecycleOrder(j.payload.lifecycleOrder || j, own) > 0 ||
            ((!j.createdAt || transitionHasStartedWriting(own)) &&
              !lifecycleJobHasWritten(j) &&
              waitNamesRequester(this.store, tenant.id, 'job', j, ownKeys)))
        ),
    );
    if (blockingJob) {
      // A reviewed transition waits for earlier work instead of failing, on its first start too.
      if (own)
        throw transitionWait('Waiting for an earlier profile assignment or publication job.', {
          blockingJobId: blockingJob.id,
        });
      fail(profileJobConflict);
    }
    for (const id of appIds) {
      this.worker.retentionRecovery?.assertAvailable(tenant.id, id, recipeId);
      if (this.store.get('appRemoval', tenant.id + ':' + id))
        fail('An app has a deletion record; reconcile removal before transitioning.');
    }
  }
  rolloutOrder(rollout) {
    return rolloutLifecycleOrder(this.store, rollout);
  }
  async beforeWrite(tenant, p, requireCopied = false) {
    const { source, targets } = await assertRelationshipApps(
      this.store,
      this.graph,
      tenant,
      p.sourceAppId,
      [p.targetAppId],
    );
    if (p.purpose === 'install') {
      const current = installRequirements(source, targets.get(p.targetAppId));
      checkInstallRequirements(p.configurationSnapshot?.installRequirements, current.snapshot, {
        allowCopy: !requireCopied,
      });
    }
    this.assertWriteActive(tenant, p);
  }
  assertWriteActive(tenant, p) {
    if (Number.isInteger(p.healthExecutionIndex) && p.healthExecutionIndex >= 0)
      this.worker.healthGates?.beforeWrite('versionTransition', p.id, p.healthExecutionIndex);
    const latest = this.store.get('tenant', tenant.id) || tenant;
    this.writeGate(tenant, p);
    this.connected(latest, p.directoryId);
    if (this.get(tenant, p.id).status !== 'active') fail('Transition stopped by an operator.');
    if (this.worker.storage?.locked)
      throw deferredDelivery('Storage maintenance started. The transition will retry.');
  }
  writeGate(tenant, p) {
    const policy =
      p.writePolicy ||
      (p.createdBy === 'transition-scheduler'
        ? { id: `${p.tenantId}:${p.recipeId}:${p.purpose}`, kind: 'transitionPolicy' }
        : null);
    const publication = this.store.get('publication', p.targetPublicationId, tenant.id);
    assertIntuneWrite(this.store, tenant, {
      directoryId: p.directoryId,
      policy,
      recipeId: p.recipeId,
      updatesOnly: p.purpose === 'update',
      version: policy ? p.targetVersion || publication?.version : undefined,
      publication,
    });
    this.assertSource(tenant, p.sourcePublicationId, p.sourceAppId, p);
    this.assertDestination(tenant, p.targetPublicationId, p.targetAppId, p);
  }
  async committed(tenant, id) {
    const app = await this.graph.request(tenant, `${beta}/${uuid.parse(id)}`);
    assertBoundContext(this.store, tenant.id, id, app);
    if (
      app['@odata.type'] !== '#microsoft.graph.win32LobApp' ||
      app.publishingState !== 'published' ||
      !app.committedContentVersion
    )
      fail('Both versions must have published, committed Win32 content.');
    return app;
  }
  list(tenant) {
    return {
      transitions: this.store
        .all('versionTransition', tenant.id)
        .filter((p) => p.directoryId === tenant.directoryId)
        .map((p) => publicRollout(this.expire(p))),
      policies: this.store
        .all('transitionPolicy', tenant.id)
        .filter((p) => p.directoryId === tenant.directoryId),
      integrationAvailable: !!this.options.integration,
      automationDefault: 'disabled',
    };
  }
  candidates(tenant, input) {
    const filter = candidateQuery.parse(input);
    const available = (p) =>
      p &&
      p.appId &&
      !p.deletedAt &&
      publicationInDirectory(tenant, p) &&
      !['pending', 'failed'].includes(p.configurationStatus);
    const source =
      filter.sourcePublicationId &&
      this.store.get('publication', filter.sourcePublicationId, tenant.id);
    if (filter.sourcePublicationId && (!tenant.directoryId || !available(source)))
      fail('Source publication not found in this customer directory', 404);
    if (filter.recipeId && !this.store.get('recipe', filter.recipeId, tenant.id))
      fail('Deployment profile not found', 404);
    const recipeId = filter.recipeId || source?.recipeId;
    const requestedPurpose = filter.purpose || (source && purpose(source));
    const publications = tenant.directoryId
      ? this.store
          .all('publication', tenant.id)
          .filter(
            (p) =>
              available(p) &&
              (!recipeId || p.recipeId === recipeId) &&
              (!requestedPurpose || purpose(p) === requestedPurpose) &&
              (!source ||
                (p.recipeId === source.recipeId &&
                  purpose(p) === purpose(source) &&
                  p.appId !== source.appId &&
                  compareVersions(p.version, source.version) !== 0)),
          )
      : [];
    return {
      publications: publications.map((p) => ({
        id: p.id,
        appId: p.appId,
        recipeId: p.recipeId,
        version: p.version,
        purpose: purpose(p),
      })),
    };
  }
  savePolicy(tenant, input, actor) {
    const p = policySchema.parse(input);
    if (!this.store.get('recipe', p.recipeId, tenant.id)) fail('Deployment profile not found', 404);
    if (
      p.enabled &&
      automaticallyAssignsUpdates(
        this.store.get('subscription', `${tenant.id}:${p.recipeId}`, tenant.id),
      )
    )
      fail(
        'Change Update Policy from Keep up to date or Update rings before enabling the Version Transition policy.',
      );
    if (p.purpose === 'update' && p.rings.some((r) => r.intent !== 'required'))
      fail('Update-only transitions require Required rings.');
    const saved = this.store.put('transitionPolicy', {
      ...p,
      id: tenant.id + ':' + p.recipeId + ':' + p.purpose,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
    });
    this.store.audit(actor, tenant.id, 'transition.policy.saved', {
      recipeId: p.recipeId,
      purpose: p.purpose,
      enabled: p.enabled,
    });
    return saved;
  }
  async preview(
    tenant,
    input,
    actor = 'operator',
    { requireAssignedSource = false, writePolicy = null } = {},
  ) {
    const p = planSchema.parse(input),
      source = this.store.get('publication', p.sourcePublicationId, tenant.id),
      target = this.store.get('publication', p.targetPublicationId, tenant.id);
    if (!source || !target) fail('Select historical publications belonging to this customer.', 404);
    if (
      source.recipeId !== target.recipeId ||
      purpose(source) !== purpose(target) ||
      source.appId === target.appId ||
      source.deletedAt ||
      target.deletedAt
    )
      fail(
        'Select distinct, retained versions of the same deployment profile and install/update purpose.',
      );
    if (
      this.store
        .all('publication', tenant.id)
        .some(
          (other) =>
            [source.appId, target.appId].includes(other.appId) &&
            publicationInDirectory(tenant, other) &&
            (other.recipeId !== source.recipeId || purpose(other) !== purpose(source)),
        )
    )
      fail(
        'The selected app has ambiguous ownership across deployment profiles or install/update purposes. Resolve publication ownership first.',
      );
    if (compareVersions(source.version, target.version) === 0)
      fail('Select a different target version.');
    this.assertSource(tenant, source.id, source.appId);
    if (purpose(target) === 'update' && p.rings.some((r) => r.intent !== 'required'))
      fail('Update-only transitions require Required rings.');
    this.assertDestination(tenant, target.id, target.appId);
    const key = tenant.id + ':' + source.recipeId;
    if (this.planning.has(key)) fail('A transition preview is already being prepared.');
    this.planning.add(key);
    try {
      this.available(tenant, source.recipeId, [source.appId, target.appId]);
      const [oldApp, newApp] = await Promise.all([
        this.committed(tenant, source.appId),
        this.committed(tenant, target.appId),
      ]);
      assertRelationshipContext(liveContext(oldApp), liveContext(newApp));
      const [oldAssignments, newAssignments] = await Promise.all([
        this.graph.list(tenant, `${apps}/${source.appId}/assignments`),
        this.graph.list(tenant, `${apps}/${target.appId}/assignments`),
      ]);
      if (requireAssignedSource && !oldAssignments.length) return null;
      const historicalCopies = this.store
        .all('versionTransition', tenant.id)
        .filter(
          (prior) =>
            prior.startedAt &&
            prior.directoryId === tenant.directoryId &&
            prior.sourcePublicationId === source.id &&
            prior.targetPublicationId === target.id &&
            prior.sourceAppId === source.appId &&
            prior.targetAppId === target.appId,
        )
        .flatMap((prior) =>
          prior.steps.filter(
            (step) =>
              step.kind === 'assignment-add' &&
              (step.outcome?.assignmentId ||
                (step.writeDispatch?.accepted && step.writeDispatch.assignmentId)),
          ),
        );
      const retainedCopies = new Map(
        newAssignments.flatMap((row) => {
          const copy = historicalCopies.find(
            (step) =>
              (step.outcome?.assignmentId || step.writeDispatch?.assignmentId) === row.id &&
              sameAssignment(row, step.body),
          );
          return copy ? [[row.id, copy]] : [];
        }),
      );
      if (oldAssignments.some((a) => !['required', 'available', 'uninstall'].includes(a.intent)))
        fail('The source has an unsupported assignment intent. Review it before a transition.');
      if (purpose(target) === 'update' && oldAssignments.some((a) => a.intent !== 'required'))
        fail('Update-only source has non-Required assignments. Resolve them before transitioning.');
      if (
        oldAssignments.some(
          (a) =>
            ![
              '#microsoft.graph.groupAssignmentTarget',
              '#microsoft.graph.exclusionGroupAssignmentTarget',
              '#microsoft.graph.allDevicesAssignmentTarget',
              '#microsoft.graph.allLicensedUsersAssignmentTarget',
            ].includes(a.target?.['@odata.type']),
        )
      )
        fail('An unsupported assignment target needs explicit review in Intune.');
      if (
        p.rings.length > 1 &&
        oldAssignments.some(
          (a) => a.target['@odata.type'] === '#microsoft.graph.allLicensedUsersAssignmentTarget',
        )
      )
        fail(
          'All Users source targeting cannot be staged as device pilot groups. Use one reviewed ring or change the source targeting.',
        );
      const excluded = new Set(
        oldAssignments
          .filter(
            (a) => a.target['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget',
          )
          .map((a) => a.target.groupId),
      );
      if (p.rings.some((r) => r.excludeGroupIds.some((id) => !excluded.has(id))))
        fail(
          'Ring exclusions must already exist on the source app. Add them there before previewing so targeting can be preserved exactly.',
        );
      if (
        p.rings.length > 1 &&
        newAssignments.some(
          (a) =>
            a.target['@odata.type'] !== '#microsoft.graph.exclusionGroupAssignmentTarget' &&
            !retainedCopies.has(a.id) &&
            !p.rings[0].groupIds.includes(a.target.groupId),
        )
      )
        fail(
          'The target already has assignments outside the pilot. Review or remove that targeting before staging a transition.',
        );
      if (
        newAssignments.some(
          (a) => !retainedCopies.has(a.id) && !oldAssignments.some((old) => sameAssignment(old, a)),
        )
      )
        fail(
          'The target has assignments with independent ownership or different settings. Resolve that targeting explicitly before transitioning.',
        );
      const excludesPilotGroup = (assignment, groupId) =>
        oldAssignments.some(
          (row) =>
            isExclusion(row) &&
            row.intent === assignment.intent &&
            row.target.groupId === groupId &&
            (!row.target.deviceAndAppManagementAssignmentFilterId ||
              row.target.deviceAndAppManagementAssignmentFilterType === 'none' ||
              (row.target.deviceAndAppManagementAssignmentFilterId ===
                assignment.target.deviceAndAppManagementAssignmentFilterId &&
                row.target.deviceAndAppManagementAssignmentFilterType ===
                  assignment.target.deviceAndAppManagementAssignmentFilterType)),
        );
      for (const ring of p.rings.slice(0, -1))
        if (
          ![...oldAssignments, ...newAssignments.filter((row) => retainedCopies.has(row.id))].some(
            (a) =>
              a.intent !== 'uninstall' &&
              !isExclusion(a) &&
              ring.groupIds.some(
                (groupId) =>
                  !excludesPilotGroup(a, groupId) &&
                  (a.target['@odata.type'] === '#microsoft.graph.allDevicesAssignmentTarget' ||
                    a.target.groupId === groupId),
              ),
          )
        )
          fail(
            'Each pilot ring must match source assignments or stage an All Devices source. An empty pilot cannot establish progression.',
          );
      const graphApps = await this.graph.list(
        tenant,
        `${beta}?$filter=isof('microsoft.graph.win32LobApp')&$top=100`,
      );
      if (graphApps.length > 1000)
        fail('Dependency discovery exceeds 1,000 apps. Narrow the tenant graph before planning.');
      const graphIds = [
        ...new Set([...graphApps.map((app) => app.id), source.appId, target.appId]),
      ];
      const relationshipRows = await mapGraphReads(graphIds, async (id) =>
        relationships(await this.graph.list(tenant, `${beta}/${id}/relationships`), id),
      );
      const matrix = new Map(graphIds.map((id, index) => [id, relationshipRows[index]]));
      const before = new Map([...matrix].map(([id, rows]) => [id, structuredClone(rows)]));
      const targetRelations = matrix.get(target.appId);
      for (const rel of matrix.get(source.appId).filter((r) => r['@odata.type'] === dependency)) {
        const existing = targetRelations.find(
          (r) => r['@odata.type'] === dependency && r.targetId === rel.targetId,
        );
        if (existing && !same(existing, rel))
          fail('The target has a conflicting dependency configuration.');
        if (!existing) targetRelations.push(rel);
      }
      for (const [id, rows] of matrix) {
        if ([source.appId, target.appId].includes(id)) continue;
        for (const r of rows)
          if (r['@odata.type'] === dependency && r.targetId === source.appId) {
            if (purpose(target) === 'update' && r.dependencyType === 'autoInstall')
              fail(
                'A dependent uses auto-install on an update-only app. Correct its dependency first.',
              );
            const existing = rows.find(
              (other) =>
                other !== r &&
                other['@odata.type'] === dependency &&
                other.targetId === target.appId,
            );
            if (existing && existing.dependencyType !== r.dependencyType)
              fail('A dependent already references the target with a conflicting dependency mode.');
            r.targetId = target.appId;
          }
        matrix.set(
          id,
          rows.filter((r, i) => rows.findIndex((other) => same(other, r)) === i),
        );
      }
      this.validateCycles(matrix);
      const steps = [],
        add = (kind, appId, data, phase = -1) =>
          steps.push({ id: String(steps.length), kind, appId, phase, status: 'pending', ...data });
      const requirements =
        purpose(target) === 'install' ? installRequirements(oldApp, newApp).snapshot : null;
      if (requirements && requirements.before !== requirements.desired)
        add('requirements', target.appId, {});
      const targetMetadata = metadata(newApp),
        desiredMetadata = copyMetadata(targetMetadata, metadata(oldApp));
      if (this.options.integration) {
        delete targetMetadata.roleScopeTagIds;
        delete desiredMetadata.roleScopeTagIds;
      }
      if (!same(targetMetadata, desiredMetadata))
        add('metadata', target.appId, { before: targetMetadata, desired: desiredMetadata });
      const integration = this.options.integration
        ? await this.options.integration.previewTransition(tenant, source.appId, target.appId, {
            publication: target,
          })
        : null;
      if (integration?.steps.some((s) => s.kind !== 'esp'))
        add('integration', target.appId, {
          snapshot: { ...integration, steps: integration.steps.filter((s) => s.kind !== 'esp') },
        });
      const newRelationships = matrix
        .get(target.appId)
        .sort((a, b) => canonical(a).localeCompare(canonical(b)));
      if (!same(before.get(target.appId), newRelationships))
        add('relationships', target.appId, {
          before: before.get(target.appId),
          desired: newRelationships,
        });
      const exclusions = oldAssignments.filter(
        (a) => a.target['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget',
      );
      const planAssignmentCopy = (row, phase = -1) => {
        const copyStepId = String(steps.length);
        const body = assignment(row);
        add('assignment-add', target.appId, { body, sourceAssignmentId: row.id }, phase);
        return { body, assignmentId: row.id, copyStepId };
      };
      const exclusionCopies = exclusions.map((row) => planAssignmentCopy(row));
      const final = p.rings.length - 1,
        staged = [];
      for (let index = 0; index < p.rings.length; index++) {
        const ring = p.rings[index];
        for (const row of newAssignments) {
          const copy = retainedCopies.get(row.id);
          if (
            !copy ||
            isExclusion(row) ||
            !ring.groupIds.includes(row.target.groupId) ||
            oldAssignments.some((old) => sameAssignment(old, row))
          )
            continue;
          add(
            'assignment-add',
            target.appId,
            { body: assignment(row), existingAssignmentId: row.id, temporary: copy.temporary },
            index,
          );
          if (copy.temporary) staged.push({ body: assignment(row) });
        }
        for (const a of oldAssignments.filter((a) => !exclusions.includes(a))) {
          const group = a.target.groupId,
            broad = [
              '#microsoft.graph.allDevicesAssignmentTarget',
              '#microsoft.graph.allLicensedUsersAssignmentTarget',
            ].includes(a.target['@odata.type']);
          // Removal intent moves intact at final hand-over and never creates temporary pilot targets.
          const assignedRing =
            group && a.intent !== 'uninstall'
              ? p.rings.findIndex((r) => r.groupIds.includes(group))
              : -1;
          if (
            broad &&
            a.intent !== 'uninstall' &&
            index < final &&
            ring.target === 'groups' &&
            a.target['@odata.type'] === '#microsoft.graph.allDevicesAssignmentTarget'
          )
            for (const groupId of ring.groupIds) {
              if (excludesPilotGroup(a, groupId)) continue;
              const body = assignment(a);
              body.target = {
                ...body.target,
                '@odata.type': '#microsoft.graph.groupAssignmentTarget',
                groupId,
              };
              if (!staged.some((prior) => sameAssignment(prior.body, body))) {
                const copyStepId = String(steps.length);
                add(
                  'assignment-add',
                  target.appId,
                  { body, sourceAssignmentId: a.id, sourceBody: assignment(a), temporary: true },
                  index,
                );
                staged.push({ body, copyStepId });
              }
            }
          if ((assignedRing < 0 ? final : assignedRing) !== index) continue;
          const copy = planAssignmentCopy(a, index);
          add('assignment-remove', source.appId, copy, index);
        }
      }
      for (const [id, rows] of matrix) {
        if ([source.appId, target.appId].includes(id)) continue;
        rows.sort((a, b) => canonical(a).localeCompare(canonical(b)));
        if (!same(before.get(id), rows))
          add('relationships', id, { before: before.get(id), desired: rows }, final);
      }
      for (const { body, copyStepId } of staged)
        if (
          copyStepId &&
          !oldAssignments.some((a) => identity(a) === identity(body)) &&
          !newAssignments.some((a) => identity(a) === identity(body))
        )
          add('assignment-remove-temporary', target.appId, { body, copyStepId }, final);
      if (integration?.steps.some((s) => s.kind === 'esp'))
        add(
          'integration',
          target.appId,
          {
            snapshot: {
              ...integration,
              id: integration.id + ':esp',
              steps: integration.steps.filter((s) => s.kind === 'esp'),
            },
          },
          final,
        );
      // Keep every source exclusion until the last source inclusion has been retired.
      for (const copy of exclusionCopies) add('assignment-remove', source.appId, copy, final);
      this.connected(this.store.get('tenant', tenant.id) || tenant, tenant.directoryId);
      this.available(this.store.get('tenant', tenant.id) || tenant, source.recipeId, [
        source.appId,
        target.appId,
      ]);
      for (const appId of new Set(steps.map((s) => s.appId))) {
        this.assertAvailable(tenant.id, appId);
        this.worker.retentionRecovery?.assertAvailable(tenant.id, appId, source.recipeId);
      }
      await mapGraphReads(
        steps.filter((step) => step.kind === 'relationships'),
        (step) => this.relationshipContext(tenant, step),
      );
      const live = this.store.get('tenant', tenant.id);
      this.connected(live, tenant.directoryId);
      this.assertSource(live, source.id, source.appId);
      this.assertDestination(live, target.id, target.appId);
      this.available(live, source.recipeId, [source.appId, target.appId]);
      const plan = this.store.put('versionTransition', {
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        writePolicy,
        recipeId: source.recipeId,
        purpose: purpose(source),
        sourceAppId: source.appId,
        targetAppId: target.appId,
        sourcePublicationId: source.id,
        targetPublicationId: target.id,
        sourceVersion: source.version,
        targetVersion: target.version,
        createdAt: new Date(this.now()).toISOString(),
        expiresAt: new Date(this.now() + previewLifetimeMs).toISOString(),
        createdBy: actor,
        status: 'planned',
        reportTimes: newReportReading(this.store, tenant, target.appId),
        assignmentSnapshots: { source: oldAssignments, target: newAssignments },
        configurationSnapshot: {
          ...(requirements ? { installRequirements: requirements } : {}),
          source: metadata(oldApp),
          target: metadata(newApp),
          targetContentVersion: newApp.committedContentVersion,
          sourceRelationships: before.get(source.appId),
        },
        rings: p.rings.map((r) => ({ ...r, status: 'pending' })),
        steps,
        warnings: this.options.integration
          ? []
          : [
              'ESP and categories require the Intune configuration integration module; they are not migrated by this module. Review those bindings before starting.',
            ],
      });
      this.store.audit(actor, tenant.id, 'transition.planned', {
        transitionId: plan.id,
        sourceAppId: source.appId,
        targetAppId: target.appId,
        steps: steps.length,
      });
      return plan;
    } finally {
      this.planning.delete(key);
    }
  }
  validateCycles(matrix) {
    const visiting = new Set(),
      done = new Set();
    const walk = (id) => {
      if (visiting.has(id)) fail('The resulting dependency graph contains a cycle.');
      if (done.has(id)) return;
      visiting.add(id);
      for (const r of matrix.get(id) || []) if (r['@odata.type'] === dependency) walk(r.targetId);
      visiting.delete(id);
      done.add(id);
    };
    for (const id of matrix.keys()) walk(id);
    for (const id of matrix.keys()) {
      const reachable = new Set(),
        queue = [id];
      while (queue.length) {
        for (const r of matrix.get(queue.shift()) || [])
          if (r['@odata.type'] === dependency && !reachable.has(r.targetId)) {
            reachable.add(r.targetId);
            queue.push(r.targetId);
            if (reachable.size > 100)
              fail("A resulting dependency chain exceeds Intune's limit of 100 dependencies.");
          }
      }
    }
  }
  control(tenant, id, action, actor, index) {
    let p = this.expire(this.get(tenant, id));
    if (p.expiredAt)
      fail('The transition preview expired. Review a new transition before starting.');
    if (!activeVersionTransition(p)) fail('This transition has finished.');
    if (action === 'approve') {
      if (
        !Number.isInteger(index) ||
        !p.rings[index] ||
        (index > 0 && p.rings[index - 1].status !== 'assigned')
      )
        fail('Approve the next ring after reviewing the preceding ring.');
      p.rings[index] = {
        ...p.rings[index],
        approvedAt: new Date(this.now()).toISOString(),
        approvedBy: actor,
      };
    } else if (action === 'start' || action === 'resume') {
      this.connected(tenant, p.directoryId);
      this.assertSource(tenant, p.sourcePublicationId, p.sourceAppId, p);
      this.assertDestination(tenant, p.targetPublicationId, p.targetAppId, p);
      // Start and resume are the operator's decision: earlier work makes the transition wait with
      // a clock and a visible reason, and work that waits for this transition can then proceed.
      // A retention plan protecting one of its apps makes it wait the same way.
      let waitingFor;
      try {
        this.available(tenant, p.recipeId, [p.sourceAppId, p.targetAppId], p.id);
        for (const appId of new Set([p.sourceAppId, p.targetAppId, ...p.steps.map((s) => s.appId)]))
          this.worker.retentionRecovery?.assertAvailable(tenant.id, appId, p.recipeId);
      } catch (error) {
        if (!(
          (error.code === 'DELIVERY_DEFERRED' && error.lifecycleLock) ||
          error.code === desiredConfigurationPendingCode ||
          error.code === 'RETENTION_PLAN_PROTECTED'
        ))
          throw error;
        waitingFor = error;
      }
      p = {
        ...p,
        status: 'active',
        error: null,
        startedAt: p.startedAt || new Date(this.now()).toISOString(),
        lifecycleWait: undefined,
      };
      if (waitingFor) {
        const at = this.now();
        const wait = lifecycleWait(waitingFor, undefined, at, this.store, tenant.id);
        p = {
          ...p,
          code: waitingFor.code,
          error: waitingFor.message,
          lifecycleWait: wait,
          writeNotBefore: new Date(at + lifecycleRetryDelay(wait.startedAt, at)).toISOString(),
        };
      }
    } else if (action === 'pause') p.status = 'paused';
    else if (action === 'cancel') {
      p = { ...p, status: 'cancelled', ...this.unverifiedCancellation(p) };
    } else fail('Unknown transition action', 400);
    p = this.store.put('versionTransition', p);
    this.store.audit(actor, tenant.id, 'transition.' + action, {
      transitionId: id,
      index,
      completedSteps: p.steps.filter((s) => s.status === 'completed').length,
    });
    return p;
  }
  unverifiedCancellation(plan) {
    if (plan.reviewSeverity === 'critical' && plan.reviewRequiredAt) return;
    const pending = plan.steps.find(
      (step) =>
        step.status === 'running' &&
        (step.writeDispatch?.accepted || step.writeDispatch?.observedAssignmentId),
    );
    let error;
    if (pending?.kind.startsWith('assignment-')) {
      error = assignmentScopeError(
        pending.appId,
        pending.body,
        'could not be verified before cancellation',
        true,
        pending.appId === plan.sourceAppId ? 'Source' : 'Destination',
      ).message;
    } else {
      let kind = pending?.kind;
      if (!kind) {
        const pendingConfiguration = plan.steps
          .filter(
            (step) => step.kind === 'integration' && step.status === 'running' && step.snapshot?.id,
          )
          .flatMap((step) => {
            const operation = this.store.get(
              'intuneConfigurationOperation',
              step.snapshot.id,
              plan.tenantId,
            );
            return operation?.directoryId === plan.directoryId &&
              operation?.targetAppId === plan.targetAppId
              ? operation.steps
              : [];
          })
          .find(
            (step) =>
              step.status !== 'completed' &&
              (step.categoryDispatch?.accepted ||
                (step.patchDispatch?.writeStartedAt && step.writeAcceptedAt)),
          );
        if (pendingConfiguration?.kind === 'tags') kind = 'scope tags';
        if (pendingConfiguration?.kind === 'category')
          kind = `category ${pendingConfiguration.categoryId}`;
        if (pendingConfiguration?.kind === 'esp')
          kind = `ESP profile ${pendingConfiguration.profileId}`;
      }
      if (!kind) return;
      error = `The ${kind} write on Intune app ${pending?.appId || plan.targetAppId} was not verified before cancellation. Review the current configuration in Intune.`;
    }
    return {
      code: 'WRITE_CANCELLED_UNVERIFIED',
      error,
      reviewRequiredAt: new Date(this.now()).toISOString(),
      reviewSeverity: 'critical',
    };
  }
  saveStep(planId, stepId, patch) {
    const p = this.store.get('versionTransition', planId);
    p.steps = p.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s));
    return this.store.put('versionTransition', p);
  }
  storedStep(p, s) {
    return this.store
      .get('versionTransition', p.id, p.tenantId)
      .steps.find((step) => step.id === s.id);
  }
  closeFailedConfiguration(tenant, plan) {
    const integration = this.options.integration;
    if (
      !integration?.cancel ||
      plan.configurationCleanupDone ||
      Date.parse(plan.configurationCleanupNotBefore) > this.now()
    )
      return plan;
    const steps = plan.steps.filter((step) => step.kind === 'integration' && step.snapshot?.id);
    if (!steps.length) return plan;
    for (const step of steps) {
      const operation = this.store.get('intuneConfigurationOperation', step.snapshot.id, tenant.id);
      if (
        !operation ||
        operation.directoryId !== plan.directoryId ||
        operation.targetAppId !== plan.targetAppId ||
        !['running', 'partial'].includes(operation.status)
      )
        continue;
      try {
        integration.cancel(tenant, operation.id, 'transition-worker', { transitionId: plan.id });
      } catch (error) {
        if (![404, 409].includes(error.status)) throw error;
        return this.store.put('versionTransition', {
          ...plan,
          configurationCleanupNotBefore: new Date(this.now() + cleanupWaitMs).toISOString(),
        });
      }
    }
    return this.store.put('versionTransition', {
      ...plan,
      configurationCleanupNotBefore: undefined,
      configurationCleanupDone: true,
      error: plan.error?.replace(/ Review the pending Intune configuration operation\.$/, ''),
    });
  }
  async relationshipContext(tenant, step) {
    const added = step.desired.filter((r) => !step.before.some((old) => same(old, r)));
    await assertRelationshipApps(
      this.store,
      this.graph,
      tenant,
      step.appId,
      added.map((r) => r.targetId),
      { dependency: true },
    );
  }
  expectedAssignments(p) {
    const source = new Map(p.assignmentSnapshots.source.map((row) => [row.id, row]));
    const target = new Map(p.assignmentSnapshots.target.map((row) => [row.id, row]));
    for (const step of p.steps) {
      if (step.status !== 'completed') continue;
      const outcome = step.outcome;
      if (step.kind === 'assignment-add' && outcome?.assignmentId)
        target.set(outcome.assignmentId, { ...step.body, id: outcome.assignmentId });
      if (
        step.kind === 'assignment-remove' &&
        (outcome?.removedAssignmentId || outcome?.alreadyAbsent)
      )
        source.delete(step.assignmentId);
      if (step.kind === 'assignment-remove-temporary' && outcome?.removedAssignmentId)
        target.delete(outcome.removedAssignmentId);
    }
    return { source, target };
  }
  /** @param {{step?: any, removal?: AssignmentRemoval, afterWrite?: boolean}} [options] */
  async assignmentScope(tenant, p, options = {}) {
    const { step, removal, afterWrite = false } = options;
    const expected = this.expectedAssignments(p);
    const source = await this.graph.list(tenant, `${apps}/${p.sourceAppId}/assignments`);
    // Sample destination coverage last before DELETE. Graph cannot atomically check both
    // apps and delete the source row. The post-write read reports coverage loss in that window.
    const target = await this.graph.list(tenant, `${apps}/${p.targetAppId}/assignments`);
    const retiredSourceInclusion = p.steps.some(
      (prior) =>
        prior.kind === 'assignment-remove' &&
        prior.status === 'completed' &&
        prior.outcome?.removedAssignmentId &&
        !isExclusion(prior.body),
    );
    let copy;
    if (step?.kind === 'assignment-add') {
      const dispatch = step.writeDispatch;
      const observedId = dispatch?.observedAssignmentId;
      if (observedId) expected.target.set(observedId, { ...step.body, id: observedId });
      const matching = target.filter((row) => sameAssignmentTarget(row, step.body));
      const row = matching[0];
      if (matching.length > 1 || (row && !sameAssignment(row, step.body)))
        throw assignmentScopeError(
          p.targetAppId,
          row,
          'is ambiguous or differs from the reviewed body',
          afterWrite || retiredSourceInclusion,
          'Destination',
        );
      if (row?.id && (!step.existingAssignmentId || row.id === step.existingAssignmentId)) {
        const recorded = dispatch?.assignmentId === row.id || observedId === row.id;
        const appeared =
          dispatch?.destinationIds &&
          !dispatch.assignmentId &&
          !observedId &&
          !dispatch.destinationIds.includes(row.id);
        if (expected.target.has(row.id) || recorded || appeared) {
          copy = {
            assignmentId: row.id,
            owned: dispatch?.assignmentId === row.id && !!dispatch.accepted,
          };
          if (!expected.target.has(row.id))
            expected.target.set(row.id, { ...step.body, id: row.id });
        }
      }
    }
    let removalPending = false;
    if (removal) {
      const { id, side, coverageId } = removal;
      const live = side === 'source' ? source : target;
      removalPending = live.some((row) => row.id === id);
      if (!removalPending && step?.writeDispatch?.writeStartedAt) expected[side].delete(id);
      if (side === 'source') {
        const replacement = expected.target.get(coverageId);
        if (!replacement || !sameAssignment(replacement, step.body))
          throw assignmentScopeError(
            p.targetAppId,
            step.body,
            'has no recorded replacement',
            afterWrite,
            'Destination',
          );
        if (isExclusion(step.body) && source.some((row) => !isExclusion(row)))
          throw assignmentScopeError(
            p.sourceAppId,
            step.body,
            'cannot be retired while source inclusions remain',
            afterWrite,
            'Source',
          );
      }
    }
    const differences = [];
    for (const [label, appId, live, reviewed] of [
      ['Source', p.sourceAppId, source, expected.source],
      ['Destination', p.targetAppId, target, expected.target],
    ]) {
      const current = new Map(live.map((row) => [row.id, row]));
      const critical = afterWrite || (label === 'Destination' && retiredSourceInclusion);
      for (const [id, row] of reviewed) {
        const actual = current.get(id);
        if (!actual || !sameAssignment(actual, row)) {
          differences.push(
            assignmentScopeError(appId, row, actual ? 'changed' : 'is missing', critical, label),
          );
          break;
        }
      }
      const extra = live.find((row) => !reviewed.has(row.id));
      if (extra || current.size !== live.length)
        differences.push(
          assignmentScopeError(
            appId,
            extra,
            'was added or duplicated',
            critical ||
              (retiredSourceInclusion &&
                extra &&
                isExclusion(extra) &&
                target.some(
                  (assigned) =>
                    !isExclusion(assigned) &&
                    assigned.intent === extra.intent &&
                    (!assigned.target.groupId || assigned.target.groupId === extra.target.groupId),
                )),
            label,
          ),
        );
    }
    if (differences.length) {
      const review = 'Review coverage and exclusions in Intune before planning a new transition.';
      const retirementReview =
        afterWrite &&
        removal?.side === 'source' &&
        differences.some((error) => error.code === 'TRANSITION_DESTINATION_SCOPE_CHANGED');
      if (retirementReview)
        differences.unshift(
          assignmentScopeError(
            p.targetAppId,
            step.body,
            'coverage could not be verified after source retirement began',
            true,
            'Destination',
          ),
        );
      const error =
        differences.find((difference) => difference.reviewSeverity === 'critical') ||
        differences[0];
      error.message =
        differences.map((error) => error.message.replace(review, '').trimEnd()).join(' ') +
        (retirementReview
          ? ' Verify the intended coverage for this target in Intune and restore it if missing before planning a new transition.'
          : ' ' + review);
      throw error;
    }
    return { copy, target, removalPending };
  }
  reconcileBeforeRepeat(p, s, readStarted, operation) {
    const dispatch = s.writeDispatch;
    if (!dispatch) return;
    const settleUntil = dispatchTime(dispatch) + ASSIGNMENT_SETTLE_MS;
    if (!dispatch.accepted && readStarted >= settleUntil) {
      if (dispatch.unconfirmedReadAt >= settleUntil && dispatch.unconfirmedReadAt < readStarted)
        return;
      this.saveStep(p.id, s.id, { writeDispatch: { ...dispatch, unconfirmedReadAt: readStarted } });
    }
    throw s.kind === 'assignment-add'
      ? assignmentUnconfirmed(p, s)
      : unconfirmed(operation, settleUntil);
  }
  async dispatchStep(tenant, p, s, path, method, body, options = {}) {
    const { removal, recheck, ...requestOptions } = options;
    let destinationIds, result;
    /** @type {{writeStartedAt: string, destinationIds?: string[]}} */
    let journal;
    const isAssignment = s.kind.startsWith('assignment-');
    try {
      result = await this.graph.request(tenant, path, method, body, {
        ...requestOptions,
        beforeWrite: () => this.beforeWrite(tenant, p, isAssignment),
        afterAssignmentGuard: async () => {
          if (recheck) await recheck();
          const scoped = await this.assignmentScope(tenant, p, {
            step: s,
            removal,
            afterWrite: removal?.side === 'source' && Boolean(s.writeDispatch),
          });
          if (isAssignment && p.purpose === 'install') await this.beforeWrite(tenant, p, true);
          else this.assertWriteActive(tenant, p);
          if (s.kind === 'assignment-add' && scoped.copy)
            throw Object.assign(unconfirmed('the destination copy'), { observedCopy: scoped.copy });
          if (removal && !scoped.removalPending)
            throw Object.assign(unconfirmed('the assignment removal'), { observedRemoval: true });
          destinationIds = scoped.target.map((row) => row.id);
        },
        onDispatch: () => {
          this.assertWriteActive(tenant, p);
          journal = { writeStartedAt: new Date(this.now()).toISOString(), destinationIds };
          this.saveStep(p.id, s.id, { writeDispatch: journal });
          return () => this.saveStep(p.id, s.id, { writeDispatch: null });
        },
      });
    } catch (error) {
      if (error.observedCopy) return { copy: error.observedCopy };
      if (error.observedRemoval) return { removalPending: false };
      if (
        journal &&
        this.storedStep(p, s).writeDispatch &&
        (transientDeliveryError(error) || unexpectedGraphSuccess(error))
      ) {
        const { copy } = await this.assignmentScope(tenant, p, {
          step: { ...s, writeDispatch: journal },
          removal,
          afterWrite: true,
        });
        if (copy?.assignmentId)
          this.saveStep(p.id, s.id, {
            writeDispatch: { ...journal, observedAssignmentId: copy.assignmentId },
          });
      }
      throw error;
    }
    const writeDispatch = journal && {
      ...journal,
      accepted: true,
      assignmentId: s.kind === 'assignment-add' ? result?.id : undefined,
    };
    if (writeDispatch) this.saveStep(p.id, s.id, { writeDispatch });
    const checked = await this.assignmentScope(tenant, p, {
      step: { ...s, writeDispatch },
      removal,
      afterWrite: true,
    });
    if (isAssignment && s.kind === 'assignment-add' && !checked.copy)
      throw assignmentUnconfirmed(p, { ...s, writeDispatch });
    if (removal && checked.removalPending)
      throw unconfirmed(
        'the assignment removal',
        dispatchTime(writeDispatch) + ASSIGNMENT_SETTLE_MS,
      );
    return checked;
  }
  sourceRetirementCopy(plan, step) {
    const reviewed = plan.assignmentSnapshots.source.find((row) => row.id === step.assignmentId);
    const index = plan.steps.findIndex((candidate) => candidate.id === step.id);
    if (
      step.appId !== plan.sourceAppId ||
      !step.assignmentId ||
      !reviewed ||
      index < 0 ||
      !step.body ||
      !sameAssignment(reviewed, step.body)
    )
      return;
    const copies = plan.steps
      .slice(0, index)
      .filter(
        (candidate) =>
          (!step.copyStepId || candidate.id === step.copyStepId) &&
          candidate.kind === 'assignment-add' &&
          candidate.appId === plan.targetAppId &&
          candidate.phase <= step.phase &&
          candidate.sourceAssignmentId === reviewed.id &&
          !candidate.temporary &&
          sameAssignment(candidate.body, reviewed),
      );
    return copies.length === 1 ? copies[0] : undefined;
  }
  legacyRemovalReview(step) {
    return assignmentScopeError(
      step.appId,
      step.body,
      'has an unverified legacy removal',
      true,
      'Source',
    );
  }
  checkLegacyRetirements(plan) {
    for (const step of plan.steps) {
      if (step.kind !== 'assignment-remove' || step.status === 'completed' || step.copyStepId)
        continue;
      const copy = this.sourceRetirementCopy(plan, step);
      if (
        !copy ||
        (copy.status === 'completed' && !copy.outcome?.assignmentId) ||
        (copy.status === 'running' &&
          copy.writeDispatch !== null &&
          !copy.writeDispatch?.writeStartedAt)
      )
        throw this.legacyRemovalReview(step);
    }
  }
  async step(tenant, p, s) {
    await this.beforeWrite(tenant, p, s.kind.startsWith('assignment-'));
    if (s.assignmentRecovery) {
      await this.assignmentScope(tenant, p, { afterWrite: true });
      throw Object.assign(
        Error(
          `${s.assignmentRecovery.reason} Review the assignments in Intune before planning a new transition.`,
        ),
        { status: 409, code: s.assignmentRecovery.code, reviewSeverity: 'critical' },
      );
    }
    if (s.kind === 'assignment-add') {
      const readStarted = this.now();
      const { copy } = await this.assignmentScope(tenant, p, {
        step: s,
        afterWrite: Boolean(s.writeDispatch),
      });
      if (copy) return copy;
      if (s.existingAssignmentId)
        throw assignmentScopeError(p.targetAppId, s.body, 'is missing', false, 'Destination');
      this.reconcileBeforeRepeat(p, s, readStarted, 'the copied assignment');
      const written = await this.dispatchStep(
        tenant,
        p,
        s,
        `${apps}/${s.appId}/assignments`,
        'POST',
        s.body,
        { versionTransitionId: p.id },
      );
      return written.copy;
    }
    if (s.kind === 'assignment-remove' || s.kind === 'assignment-remove-temporary') {
      const copy =
        s.kind === 'assignment-remove'
          ? this.sourceRetirementCopy(p, s)
          : p.steps.find((step) => step.id === s.copyStepId);
      /** @type {AssignmentRemoval | undefined} */
      let removal;
      if (s.kind === 'assignment-remove') {
        if (copy?.status !== 'completed' || !copy.outcome?.assignmentId)
          throw this.legacyRemovalReview(s);
        removal = { id: s.assignmentId, side: 'source', coverageId: copy.outcome.assignmentId };
      } else if (copy?.outcome?.owned) {
        removal = { id: copy.outcome.assignmentId, side: 'target' };
      }
      const readStarted = this.now();
      const { removalPending } = await this.assignmentScope(tenant, p, {
        step: s,
        removal,
        afterWrite: removal?.side === 'source' || Boolean(s.writeDispatch),
      });
      if (!removal) {
        if (s.writeDispatch) {
          throw assignmentScopeError(
            s.appId,
            s.body,
            'has an unverified legacy removal',
            true,
            s.appId === p.sourceAppId ? 'Source' : 'Destination',
          );
        }
        return { preservedForOwnership: true };
      }
      if (!removalPending) return { removedAssignmentId: removal.id };
      this.reconcileBeforeRepeat(p, s, readStarted, 'the assignment removal');
      await this.dispatchStep(
        tenant,
        p,
        s,
        `${apps}/${s.appId}/assignments/${encodeURIComponent(removal.id)}`,
        'DELETE',
        undefined,
        { removal, versionTransitionId: p.id },
      );
      return { removedAssignmentId: removal.id };
    }
    if (s.kind === 'relationships') await this.relationshipContext(tenant, s);
    if (s.kind === 'relationships') {
      const read = async () =>
        relationships(await this.graph.list(tenant, `${beta}/${s.appId}/relationships`), s.appId);
      const readStarted = this.now();
      let current = await read();
      if (same(current, s.desired)) return { reconciled: true };
      if (!same(current, s.before))
        fail(
          'Intune dependencies changed after preview. Review the current dependencies before planning a new transition.',
        );
      if (
        s.appId === p.targetAppId &&
        !same(
          relationships(
            await this.graph.list(tenant, `${beta}/${p.sourceAppId}/relationships`),
            p.sourceAppId,
          ),
          p.configurationSnapshot.sourceRelationships,
        )
      )
        fail('Source dependencies changed after preview. Review a new plan before copying them.');
      this.reconcileBeforeRepeat(p, s, readStarted, 'the dependency migration');
      const allApps = await this.graph.list(
        tenant,
        `${beta}?$filter=isof('microsoft.graph.win32LobApp')&$top=100`,
      );
      if (allApps.length > 1000) fail('Dependency graph exceeds the 1,000 app validation bound.');
      const matrix = new Map();
      for (const app of allApps)
        matrix.set(
          app.id,
          app.id === s.appId
            ? s.desired
            : relationships(
                await this.graph.list(tenant, `${beta}/${app.id}/relationships`),
                app.id,
              ),
        );
      matrix.set(s.appId, s.desired);
      this.validateCycles(matrix);
      await this.dispatchStep(
        tenant,
        p,
        s,
        `${beta}/${s.appId}/updateRelationships`,
        'POST',
        { relationships: s.desired },
        {
          recheck: async () => {
            await this.relationshipContext(tenant, s);
            // Read the validated set before sampling assignments. An assignment edit
            // during this read must be visible to the last guard before dispatch.
            if (!same(await read(), current))
              throw Object.assign(
                Error('Dependencies changed during validation. Review a new transition.'),
                {
                  status: 409,
                  code: 'TRANSITION_RELATIONSHIP_SCOPE_CHANGED',
                  reviewSeverity: 'warning',
                },
              );
          },
        },
      );
      await this.relationshipContext(tenant, s);
      if (!same(await read(), s.desired)) throw unconfirmed('the dependency migration');
      return { revision: hash(s.desired) };
    }
    if (s.kind === 'requirements') {
      const read = async () => {
        const [source, target] = await Promise.all([
          this.committed(tenant, p.sourceAppId),
          this.committed(tenant, s.appId),
        ]);
        const { requirementRules, snapshot } = installRequirements(source, target);
        checkInstallRequirements(p.configurationSnapshot.installRequirements, snapshot, {
          allowCopy: true,
        });
        return { target, requirementRules, snapshot };
      };
      const readStarted = this.now();
      const { target, requirementRules, snapshot } = await read();
      if (snapshot.before === snapshot.desired) return { reconciled: true };
      this.reconcileBeforeRepeat(p, s, readStarted, 'the installation requirements');
      await this.dispatchStep(
        tenant,
        p,
        s,
        `${beta}/${s.appId}`,
        'PATCH',
        { '@odata.type': target['@odata.type'], requirementRules },
        {
          headers: target['@odata.etag'] ? { 'If-Match': target['@odata.etag'] } : {},
          recheck: async () => {
            if ((await read()).snapshot.before !== snapshot.before)
              throw unconfirmed('the installation requirements');
          },
        },
      );
      if ((await read()).snapshot.before !== snapshot.desired)
        throw unconfirmed('the installation requirements');
      return { revision: snapshot.desired };
    }
    if (s.kind === 'metadata') {
      const desired = copyMetadata(s.before, s.desired);
      /** @type {{'@odata.type'?: string, '@odata.etag'?: string}} */
      let app;
      const read = async () => {
        app = await this.committed(tenant, s.appId);
        const value = metadata(app);
        if (!Object.hasOwn(desired, 'roleScopeTagIds')) delete value.roleScopeTagIds;
        return value;
      };
      const readStarted = this.now();
      const current = await read();
      if (same(current, desired)) return { reconciled: true };
      if (!same(current, s.before))
        fail('Target application metadata changed after preview. Restore it or review a new plan.');
      if (
        !same(metadata(await this.committed(tenant, p.sourceAppId)), p.configurationSnapshot.source)
      )
        fail('Source metadata changed after preview. Review a new plan before copying it.');
      this.reconcileBeforeRepeat(p, s, readStarted, 'the copied metadata');
      await this.dispatchStep(
        tenant,
        p,
        s,
        `${beta}/${s.appId}`,
        'PATCH',
        { '@odata.type': app['@odata.type'] || '#microsoft.graph.win32LobApp', ...desired },
        { headers: app['@odata.etag'] ? { 'If-Match': app['@odata.etag'] } : {} },
      );
      if (!same(await read(), desired)) throw unconfirmed('the copied metadata');
      return { revision: hash(desired) };
    }
    if (s.kind === 'integration') {
      if (!this.options.integration)
        fail('The Intune integration module is required to resume this saved transition.');
      await this.beforeWrite(tenant, p);
      return this.options.integration.applyTransition(tenant, s.snapshot, {
        origin: 'transition',
        beforeWrite: () => this.beforeWrite(tenant, p),
        afterAssignmentGuard: async () => {
          await this.assignmentScope(tenant, p);
          this.assertWriteActive(tenant, p);
        },
        assertDispatch: () => this.assertWriteActive(tenant, p),
        afterWrite: () => this.assignmentScope(tenant, p, { afterWrite: true }),
      });
    }
    fail('Unknown persisted transition step.');
  }
  // Every lock taken while a transition advances, its configuration lock included, is the transition's.
  advance(tenant, id) {
    return withLockHolder({ type: 'transition', id }, () => this.advanceTransition(tenant, id));
  }
  async advanceTransition(tenant, id) {
    let p = this.store.get('versionTransition', id, tenant.id);
    if (p) p = this.endDirectoryTransition(p);
    if (
      !p ||
      p.status !== 'active' ||
      this.running.has(id) ||
      this.worker.storage?.locked ||
      Date.parse(p.writeNotBefore) > this.now()
    )
      return p;
    const keys = [...new Set([p.sourceAppId, p.targetAppId, ...p.steps.map((s) => s.appId)])].map(
        (appId) => tenant.id + ':' + appId,
      ),
      locks = this.worker.deployment?.locks || new Set();
    if (keys.some((k) => locks.has(k))) return p;
    keys.forEach((k) => locks.add(k, { type: 'transition', id }));
    this.running.add(id);
    try {
      this.writeGate(tenant, p);
      if (p.writeNotBefore)
        p = this.store.put('versionTransition', {
          ...p,
          code: undefined,
          error: undefined,
          writeNotBefore: undefined,
        });
      this.connected(tenant, p.directoryId);
      const assertActivationClear = (appIds) => {
        for (const appId of new Set(appIds.filter(Boolean)))
          this.worker.packageRevisions?.assertAvailable(tenant.id, appId, p.recipeId, {
            activationOnly: true,
          });
      };
      this.available(tenant, p.recipeId, [p.sourceAppId, p.targetAppId], p.id);
      assertActivationClear([p.sourceAppId, p.targetAppId]);
      if (p.lifecycleWait)
        p = this.store.put('versionTransition', { ...p, lifecycleWait: undefined });
      this.checkLegacyRetirements(p);
      const target = await this.committed(tenant, p.targetAppId);
      if (target.committedContentVersion !== p.configurationSnapshot.targetContentVersion)
        fail('Target content changed after preview. Cancel and review a new transition.');
      const execute = async (phase) => {
        const pending = p.steps.filter((s) => s.phase === phase && s.status !== 'completed');
        if (pending.length)
          assertActivationClear([p.sourceAppId, p.targetAppId, ...pending.map((s) => s.appId)]);
        for (const original of p.steps.filter((s) => s.phase === phase)) {
          p = this.get(tenant, id);
          if (p.status !== 'active') return false;
          const s = p.steps.find((v) => v.id === original.id);
          if (s.status === 'completed') continue;
          // A pre-upgrade running step may have dispatched before the process stopped.
          const writeDispatch =
            s.writeDispatch === undefined && s.status === 'running'
              ? { at: s.lastAttemptAt || p.startedAt }
              : (s.writeDispatch ?? null);
          p = this.saveStep(id, s.id, {
            status: 'running',
            attempts: (s.attempts || 0) + 1,
            lastAttemptAt: new Date(this.now()).toISOString(),
            writeDispatch,
          });
          const outcome = await this.step(
            tenant,
            { ...p, healthExecutionIndex: phase },
            {
              ...s,
              writeDispatch,
            },
          );
          p = this.saveStep(id, s.id, {
            status: 'completed',
            outcome,
            completedAt: new Date(this.now()).toISOString(),
            writeDispatch: undefined,
            targetMissingAt: undefined,
          });
          if (p.retryAttempts)
            p = this.store.put('versionTransition', { ...p, retryAttempts: undefined });
          this.store.audit('transition-worker', tenant.id, 'transition.step.completed', {
            transitionId: id,
            stepId: s.id,
            kind: s.kind,
            appId: s.appId,
          });
        }
        return true;
      };
      p = this.worker.healthGates?.init('versionTransition', p) || p;
      if (p.healthPolicy?.enabled) this.worker.healthGates.populationRings(p);
      if (!(await execute(-1))) return this.get(tenant, id);
      p = this.get(tenant, id);
      const index = nextRing({ ...p, createdAt: p.startedAt || p.createdAt }, this.now());
      if (index === null) {
        if (
          p.healthPolicy?.enabled &&
          p.rings.every((r) => r.status === 'assigned') &&
          (await this.worker.healthGates.before('versionTransition', p.id, p.rings.length))
        ) {
          p = this.get(tenant, id);
          if (p.status === 'active')
            p = this.store.put('versionTransition', {
              ...p,
              status: 'completed',
              completedAt: new Date(this.now()).toISOString(),
            });
        }
        return p;
      }
      if (
        this.worker.healthGates &&
        !(await this.worker.healthGates.before('versionTransition', p.id, index, {
          revalidatePopulation: true,
        }))
      )
        return this.get(tenant, id);
      if (!(await execute(index))) return this.get(tenant, id);
      p = this.get(tenant, id);
      await this.assignmentScope(tenant, p, { afterWrite: true });
      p = this.get(tenant, id);
      if (p.status !== 'active') return p;
      p.rings[index] = {
        ...p.rings[index],
        status: 'assigned',
        assignedAt: new Date(this.now()).toISOString(),
      };
      if (
        p.rings.every((r) => r.status === 'assigned') &&
        p.status === 'active' &&
        !p.healthPolicy?.enabled
      ) {
        p.status = 'completed';
        p.completedAt = new Date(this.now()).toISOString();
      }
      p = this.store.put('versionTransition', p);
      if (p.status === 'completed')
        this.store.audit('transition-worker', tenant.id, 'transition.completed', {
          transitionId: id,
          recipeId: p.recipeId,
          sourceAppId: p.sourceAppId,
          targetAppId: p.targetAppId,
        });
      return p;
    } catch (error) {
      p = this.store.get('versionTransition', id, tenant.id);
      if (p && error.code === 'WRITE_DIRECTORY_REVIEW') p = this.endDirectoryTransition(p);
      if (p?.status === 'cancelled' && error.reviewSeverity !== 'critical') {
        const review = this.unverifiedCancellation(p);
        if (review) p = this.store.put('versionTransition', { ...p, ...review });
      }
      if (
        p?.status === 'active' ||
        (p && error.reviewSeverity === 'critical' && p.reviewSeverity !== 'critical')
      ) {
        const deferred = isDeliveryDeferred(error) || this.now() < error.settleUntil;
        const transient =
          error.code === 'TRANSITION_WRITE_UNCONFIRMED' ||
          transientDeliveryError(error) ||
          unexpectedGraphSuccess(error);
        const attempts = (p.retryAttempts || 0) + Number(transient && !deferred);
        const waiting =
          p.status === 'active' && (deferred || (transient && attempts <= maxDeliveryRetries));
        const reason = String(error.message).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
        if (waiting && isLifecycleConflict(error)) {
          // A wait for other work keeps one clock with the standard back-off, and ends at the
          // 14-day limit with a review. Nothing is undone. A wait for an earlier rollout has no
          // such limit: rings with long delays legitimately run longer, and the rollout itself is
          // the exit (it finishes, is cancelled, or turns operator-owned and raises attention).
          const at = this.now();
          const wait = lifecycleWait(error, p.lifecycleWait, at, this.store, tenant.id);
          if (
            at - wait.startedAt >= deliveryRecoveryAgeMs &&
            lifecycleWaitCloses(this.store, tenant.id, error)
          ) {
            p = this.store.put('versionTransition', {
              ...p,
              status: 'cancelled',
              code: lifecycleWaitEndedCode,
              error: `This waited 14 days for other work on this application. ${reason} Review a new transition before moving assignments.`,
              retryAttempts: undefined,
              writeNotBefore: undefined,
              lifecycleWait: undefined,
              failedAt: new Date(at).toISOString(),
              reviewRequiredAt: new Date(at).toISOString(),
              reviewSeverity: 'warning',
            });
            p = this.closeFailedConfiguration(tenant, p);
            this.store.audit('transition-worker', tenant.id, 'transition.failed', {
              transitionId: id,
              error: p.error,
            });
            return p;
          }
          return this.store.put('versionTransition', {
            ...p,
            status: 'active',
            code: error.code,
            writeNotBefore: new Date(at + lifecycleRetryDelay(wait.startedAt, at)).toISOString(),
            error: reason,
            lifecycleWait: wait,
            failedAt: undefined,
            reviewRequiredAt: undefined,
            reviewSeverity: undefined,
          });
        }
        p = this.store.put('versionTransition', {
          ...p,
          status: waiting ? 'active' : 'cancelled',
          code: error.code,
          retryAttempts: waiting && attempts ? attempts : undefined,
          writeNotBefore: waiting
            ? new Date(
                this.now() + (deferred ? cleanupWaitMs : deliveryRetryDelay(attempts, Math.random)),
              ).toISOString()
            : undefined,
          error: !waiting && transient ? `Transition retries were exhausted. ${reason}` : reason,
          failedAt: waiting ? undefined : new Date(this.now()).toISOString(),
          reviewRequiredAt: waiting ? undefined : new Date(this.now()).toISOString(),
          reviewSeverity: waiting ? undefined : error.reviewSeverity || 'warning',
        });
        if (waiting) return p;
        p = this.closeFailedConfiguration(tenant, p);
        this.store.audit('transition-worker', tenant.id, 'transition.failed', {
          transitionId: id,
          error: p.error,
        });
      }
      return p;
    } finally {
      keys.forEach((k) => locks.delete(k));
      this.running.delete(id);
    }
  }
  async tick() {
    if (this.worker.storage?.locked) return;
    for (const original of this.store.all('versionTransition')) {
      let p = this.store.get('versionTransition', original.id, original.tenantId);
      if (!p) continue;
      p = this.endDirectoryTransition(p);
      if (p.status === 'planned') {
        this.expire(p);
        continue;
      }
      if (
        !['active', 'failed'].includes(p.status) &&
        !(p.status === 'cancelled' && !p.expiredAt && !p.configurationCleanupDone)
      )
        continue;
      const tenant = this.store.get('tenant', p.tenantId);
      if (p.status === 'cancelled' && tenant) {
        const review = this.unverifiedCancellation(p);
        if (review) p = this.store.put('versionTransition', { ...p, ...review });
        this.closeFailedConfiguration(tenant, p);
      }
      if (p.status === 'failed') {
        if (tenant && legacyRetryable(p)) {
          this.store.put('versionTransition', {
            ...p,
            status: 'active',
            failedAt: undefined,
            writeNotBefore: undefined,
          });
        } else {
          const error = `${p.error ? p.error + ' ' : ''} Review a new transition before moving assignments.`;
          const stopped = this.store.put('versionTransition', {
            ...p,
            status: 'cancelled',
            code: 'WRITE_TRANSITION_REVIEW',
            error,
            failedAt: p.failedAt || new Date(this.now()).toISOString(),
            reviewRequiredAt: new Date(this.now()).toISOString(),
            reviewSeverity: 'warning',
            writeNotBefore: undefined,
          });
          if (tenant) this.closeFailedConfiguration(tenant, stopped);
          this.store.audit('transition-worker', p.tenantId, 'transition.failed', {
            transitionId: p.id,
            error,
          });
          continue;
        }
      }
      if (tenant && ['active', 'failed'].includes(p.status)) await this.advance(tenant, p.id);
    }
    await this.automatic();
  }
  async automatic() {
    const assignmentsByTenant = new Map();
    for (const row of this.store.all('transitionPolicy').filter((p) => p.enabled)) {
      // Another policy's preview can await Graph while this policy is edited.
      const policy = this.store.get('transitionPolicy', row.id, row.tenantId);
      if (!policy?.enabled || policy.paused) continue;
      const tenant = this.store.get('tenant', policy.tenantId);
      if (
        !tenant?.directoryId ||
        tenant.directoryId !== policy.directoryId ||
        tenant.connectionStatus === 'disconnected'
      )
        continue;
      const clearError = () => {
        if (policy.error) this.store.put('transitionPolicy', { ...policy, error: undefined });
      };
      const transitions = this.store.all('versionTransition', tenant.id);
      if (transitions.some((p) => p.recipeId === policy.recipeId && activeVersionTransition(p))) {
        clearError();
        continue;
      }
      const now = this.now();
      const coolingDown = now - Date.parse(policy.lastAttemptAt) < 300000;
      if (coolingDown && !policy.error) continue;
      const [target, ...older] = orderedDeploymentLine(
        this.store
          .all('publication', tenant.id)
          .filter((p) => p.recipeId === policy.recipeId && publicationInDirectory(tenant, p)),
        policy.purpose === 'update',
      ).sort((a, b) => compareVersions(b.version, a.version));
      const candidates = older.filter(
        (p) =>
          p.appId !== target.appId &&
          compareVersions(p.version, target.version) < 0 &&
          !['pending', 'failed'].includes(p.configurationStatus) &&
          !this.store.get('appRemoval', tenant.id + ':' + p.appId),
      );
      if (!target || !candidates.length) {
        clearError();
        continue;
      }
      const assignmentKey = JSON.stringify([tenant.id, tenant.directoryId]);
      if (!assignmentsByTenant.has(assignmentKey))
        assignmentsByTenant.set(assignmentKey, storedAssignmentStatus(this.store, tenant, now));
      const assignmentStatus = assignmentsByTenant.get(assignmentKey);
      // An unknown app ahead of the first known holder might be the actual source.
      const source = candidates.find((p) => assignmentStatus(p) !== false);
      if (
        !source ||
        assignmentStatus(source) !== true ||
        transitions.some(
          (p) => !p.expiredAt && p.targetAppId === target.appId && p.sourceAppId === source.appId,
        )
      ) {
        clearError();
        continue;
      }
      if (coolingDown) continue;
      const lastAttemptAt = new Date(now).toISOString();
      this.store.put('transitionPolicy', { ...policy, lastAttemptAt });
      try {
        const p = await this.preview(
          tenant,
          { sourcePublicationId: source.id, targetPublicationId: target.id, rings: policy.rings },
          'transition-scheduler',
          {
            requireAssignedSource: true,
            writePolicy: captureUpdatePolicy(policy, 'transitionPolicy'),
          },
        );
        if (p) this.control(tenant, p.id, 'start', 'transition-scheduler');
        const latest = this.store.get('transitionPolicy', policy.id, tenant.id);
        if (latest?.lastAttemptAt === lastAttemptAt && latest.error)
          this.store.put('transitionPolicy', { ...latest, error: undefined });
      } catch (error) {
        const latest = this.store.get('transitionPolicy', policy.id, tenant.id);
        if (latest?.lastAttemptAt === lastAttemptAt)
          this.store.put('transitionPolicy', { ...latest, error: error.message });
        this.store.audit('transition-scheduler', tenant.id, 'transition.planning.failed', {
          recipeId: policy.recipeId,
          error: error.message,
        });
      }
    }
  }
}

export function registerVersionTransitions(scoped, { transitions }) {
  const answer = (res, plan) => res.json(publicRollout(plan));
  scoped.get('/version-transitions', (req, res) => res.json(transitions.list(req.tenant)));
  scoped.get('/version-transitions/candidates', (req, res) =>
    res.json(transitions.candidates(req.tenant, req.query)),
  );
  scoped.put('/version-transitions/policy', (req, res) =>
    res.json(transitions.savePolicy(req.tenant, req.body, req.user.id)),
  );
  scoped.post('/version-transitions/preview', async (req, res) =>
    answer(res.status(201), await transitions.preview(req.tenant, req.body, req.user.id)),
  );
  scoped.get('/version-transitions/:id', (req, res) =>
    answer(res, transitions.get(req.tenant, req.params.id)),
  );
  scoped.post('/version-transitions/:id/:action', (req, res) =>
    answer(
      res,
      transitions.control(
        req.tenant,
        req.params.id,
        req.params.action,
        req.user.id,
        req.body.index,
      ),
    ),
  );
}
