import { waitingForWinget, wingetWait } from './winget-check.js';
import { runningAppBuildPayload } from './running-app-settings.js';
import { isAssignmentSweep } from './assignment-sweep-selection.js';
import { assertUserInstallAllowed } from './installation-context.js';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  compareVersions,
  directAssignmentSchema,
  discoveryKey,
  uuid,
  isPatchRecipe,
  isPatchBuild,
} from './domain.js';
import { effectiveSettings } from './profiles.js';
import { buildKeyInputs, isReusableBuild, validArtifact } from './reuse.js';
import { assertRecipePreflight } from '../public/recipe-validation.js';
import { missingUploadMessage } from './deployment.js';
import { jobOrigin } from './job-origin.js';
import { isActiveAutomaticCleanupRefusal } from './automatic-retention.js';
import {
  assertNoTransitionPolicy,
  inheritanceBehaviorFor,
  transitionPolicyConflict,
} from './update-policy.js';
import { fixedCompanionTargets, orderedDeploymentLine } from './assignment-inheritance.js';
import {
  deliveryRecoveryAgeMs,
  unresolvedUpload,
  uploadInCurrentDirectory,
} from './upload-state.js';
import {
  isLifecycleConflict,
  lifecycleRetryDelay,
  lifecycleWait,
  lifecycleWaitEndedCode,
  systemOwnedLifecycleBlocker,
  waitsForRollout,
} from './lifecycle-conflicts.js';
import { captureUpdatePolicy, publicationInDirectory } from './write-gate.js';
import { openDeploymentFlow, reviewedSubscription } from './deployment-flow-policy.js';

const active = (j) => ['queued', 'running'].includes(j.status);
// A guided deployment keeps its place in line from its start; its jobs share it, so work that
// waits for the deployment never holds the deployment's own jobs back.
const flowOrder = (plan) => ({ id: plan.id, createdAt: plan.createdAt });
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message, code = undefined, status = 409) => {
  throw Object.assign(Error(message), { status, code });
};
const purposeSchema = z.enum(['required', 'available', 'update', 'upload', 'uploadUpdate']);
const unassignedPurpose = (purpose) => purpose === 'upload' || purpose === 'uploadUpdate';
const releaseChanged = 'The source release changed. Review the current release before deploying.';
const reviewPolicyVersion = 2;
// A 64-digit review token binds both the operator settings and the displayed release.
// A follow-latest start checks only the settings segment.
const reviewSegmentLength = 32;
const unknownRelease = '0'.repeat(reviewSegmentLength);
const releaseSegment = (release) =>
  release?.sourceIdentity.slice(0, reviewSegmentLength) || unknownRelease;
const settingsSegment = (revision) => revision.slice(0, reviewSegmentLength);
const followAvailable = /** @type {const} */ ({ mode: 'available' });
const companionModeSchema = z.enum(['available', 'allDevices', 'allUsers', 'groups']);
const canonicalGroupIds = (ids) => [...new Set(ids.map((id) => id.toLowerCase()))].sort();
const companionExclusionsSchema = z
  .array(uuid)
  .max(50)
  .transform((ids) => (ids.length ? canonicalGroupIds(ids) : undefined))
  .optional();
const companionTargetsSchema = z.union([
  z.strictObject({ mode: z.literal('available') }),
  z.strictObject({
    mode: z.enum(['allDevices', 'allUsers']),
    excludeGroupIds: companionExclusionsSchema,
  }),
  z
    .strictObject({
      mode: z.literal('groups'),
      groupIds: z.array(uuid).min(1).max(50).transform(canonicalGroupIds),
      excludeGroupIds: companionExclusionsSchema,
    })
    .refine(
      ({ groupIds, excludeGroupIds }) => !excludeGroupIds?.some((id) => groupIds.includes(id)),
      {
        path: ['excludeGroupIds'],
        message: 'A companion group cannot be both included and excluded.',
      },
    ),
]);
function companionTargetsFromQuery(query) {
  const mode = companionModeSchema.optional().parse(query.targetMode);
  const groupIds = z.string().optional().parse(query.groupIds)?.split(',');
  const excluded = z.string().optional().parse(query.excludeGroupIds);
  if (mode === undefined && groupIds === undefined && excluded === undefined) return undefined;
  return companionTargetsSchema.parse({
    mode,
    ...(groupIds ? { groupIds } : {}),
    ...(excluded === undefined ? {} : { excludeGroupIds: excluded ? excluded.split(',') : [] }),
  });
}
/** @param {z.infer<typeof companionTargetsSchema> | undefined} targets */
const companionGroupIds = (targets) =>
  !targets || targets.mode === 'available'
    ? []
    : [...(targets.mode === 'groups' ? targets.groupIds : []), ...(targets.excludeGroupIds || [])];
const reviewedSettingsSegment = (revision, targets) =>
  settingsSegment(targets && targets.mode !== 'available' ? digest([revision, targets]) : revision);
const lines = /** @type {const} */ (['install', 'update']);
const deploymentLine = (recipe, release, purpose) =>
  purpose === 'update' ||
  purpose === 'uploadUpdate' ||
  (purpose === 'upload' && (isPatchRecipe(recipe) || release?.type === 'msp'))
    ? 'update'
    : 'install';
const currentTargetTypes = {
  groupAssignmentTarget: 'group',
  exclusionGroupAssignmentTarget: 'excludeGroup',
  allDevicesAssignmentTarget: 'allDevices',
  allLicensedUsersAssignmentTarget: 'allUsers',
};
const sourceSummary = (p) =>
  p ? { publicationId: p.id, appId: p.appId, version: p.version || null } : null;
const assignmentTargets = (rows) =>
  rows.flatMap((row) => {
    const target = currentTargetTypes[row.target?.['@odata.type']?.split('.').at(-1)];
    return target ? [{ target, groupId: row.target.groupId || null, intent: row.intent }] : [];
  });
const companionEffect =
  'Keep the Available app in Company Portal and assign the update-only app as Required.';
const keepsAvailableUpdated = (sub) =>
  sub?.enabled && sub.autoPublish && sub.assignmentMode === 'inherit';

function releaseSummary(release) {
  if (!release?.version) return undefined;
  return {
    version: release.version,
    sourceIdentity: digest({
      version: release.version,
      type: release.type,
      architecture: release.architecture,
      identity:
        release.customSourceVersionId ||
        release.sourceFingerprint ||
        release.sha256?.toUpperCase() ||
        release.uri,
    }),
  };
}

function reviewRecord(record, keys) {
  return (
    record && Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)))
  );
}
const futureSchema = z.enum(['keep', 'manual', 'same', 'upload', 'inherit', 'inheritUpdate']);
const inputSchema = z
  .object({
    recipeId: uuid,
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    requestId: uuid,
    purpose: purposeSchema,
    releaseVersion: z.string().trim().min(1).max(256).optional(),
    companion: z.boolean().optional(),
    companionTargets: companionTargetsSchema.optional(),
    replaceOtherLines: z.boolean().optional(),
    assignment: directAssignmentSchema.optional(),
    future: futureSchema.default('keep'),
  })
  .strict()
  .superRefine((v, c) => {
    if (!unassignedPurpose(v.purpose) && !v.assignment)
      c.addIssue({ code: 'custom', message: 'Select assignment targets' });
    if (
      v.assignment &&
      v.assignment.intent !== (v.purpose === 'available' ? 'available' : 'required')
    )
      c.addIssue({
        code: 'custom',
        message: 'Assignment intent does not match deployment purpose',
      });
    if (unassignedPurpose(v.purpose) && v.assignment)
      c.addIssue({ code: 'custom', message: 'Upload only must not include assignments' });
    if (v.future === 'same' && v.purpose === 'available')
      c.addIssue({
        code: 'custom',
        message:
          'Available deployments cannot use the same targets for automatic Required assignments. Choose Keep or another future policy.',
      });
    if (v.future === 'same' && !v.assignment)
      c.addIssue({
        code: 'custom',
        message: 'Choose targets before enabling automatic assignment',
      });
    if (v.companion && (v.purpose !== 'available' || v.future === 'manual'))
      c.addIssue({
        code: 'custom',
        message:
          'The update-only companion requires an Available deployment with automatic updates.',
      });
    if (v.companionTargets && !v.companion)
      c.addIssue({
        code: 'custom',
        message: 'Select the update-only companion to choose its targets.',
      });
  });

// Durable orchestration uses the existing worker, artifact validation and Graph guards.
// A transaction saves a child job and its checkpoint together, preventing replay on restart.
export class GuidedDeployment {
  constructor(store, worker) {
    this.store = store;
    this.worker = worker;
  }
  recovery(plan) {
    if (plan.status !== 'attention') return null;
    if (['RELEASE_CHANGED', 'REVIEW_STALE'].includes(plan.code)) return 'review';
    try {
      this.guard(plan);
    } catch {
      return 'review';
    }
    const job = plan.jobId && this.store.get('job', plan.jobId, plan.tenantId);
    if (
      job?.kind === 'publish' &&
      job.uploadAttempted === false &&
      /version already exists in Intune/i.test(job.error || '') &&
      plan.buildId
    )
      return 'package';
    return unresolvedUpload(job) ? 'verify' : 'resume';
  }
  context(tenantId, recipeId) {
    const tenant = this.store.get('tenant', tenantId),
      recipe = this.store.get('recipe', recipeId, tenantId);
    if (!tenant?.directoryId || !recipe) fail('Select an application in a connected customer.');
    if (tenant.connectionStatus === 'disconnected')
      fail('Reconnect this customer before deploying.', 'DEPLOYMENT_BLOCKED');
    const settings = effectiveSettings(tenant, recipe),
      subscription = this.store.get('subscription', `${tenantId}:${recipeId}`);
    return {
      tenant,
      recipe,
      settings,
      subscription,
      legacyRevision: digest({ directoryId: tenant.directoryId, recipe, settings, subscription }),
      revision: digest({
        directoryId: tenant.directoryId,
        connectionStatus: tenant.connectionStatus,
        recipe: reviewRecord(recipe, ['updatedAt']),
        settings,
        subscription: reviewedSubscription(subscription),
      }),
    };
  }
  // While its own upload is being configured, that publication is pending; the configuration guard still stops conflicting lifecycle work.
  guard(plan, { configuration = false } = {}) {
    const c = this.context(plan.tenantId, plan.recipeId),
      d = this.worker.deployment;
    assertUserInstallAllowed(this.store, c.tenant, c.recipe);
    if (plan.buildId)
      this.worker.assertInstallationContext('publish', c.tenant.id, {
        recipe: c.recipe,
        buildId: plan.buildId,
      });
    if (
      settingsSegment(c.revision) !== settingsSegment(plan.revision) &&
      (plan.reviewPolicyVersion || c.legacyRevision !== plan.revision)
    )
      fail(
        'Application, branding, customer or automation settings changed. Cancel remaining work and review a new deployment. Completed work is retained.',
        'REVIEW_STALE',
      );
    const requester = plan.createdAt ? flowOrder(plan) : undefined;
    if (configuration) d?.configurationGuard?.(plan.tenantId, null, plan.recipeId, { requester });
    else
      d?.assertLifecycleAvailable?.(plan.tenantId, null, plan.recipeId, undefined, { requester });
    return c;
  }
  inProgress(tenantId, recipeId) {
    const flow = openDeploymentFlow(this.store, tenantId, recipeId);
    if (flow)
      return {
        message:
          'This application already has a deployment in progress. Open its progress or cancel its remaining work first.',
        details: { flowId: flow.id },
      };
    const job = this.store
      .overviews('job', tenantId)
      .find(
        (j) =>
          !isAssignmentSweep(j) &&
          j.payload?.recipeId === recipeId &&
          active(j) &&
          j.kind !== 'discover',
      );
    if (job)
      return {
        message: 'This application already has a job in progress. Wait for it to finish.',
        details: { jobId: job.id },
      };
    return null;
  }
  lifecycleBlocker(tenant, recipeId) {
    try {
      this.worker.deployment?.assertLifecycleAvailable?.(tenant.id, null, recipeId);
    } catch (error) {
      if (error.status !== 409) throw error;
      const details = error.details;
      return {
        message: error.message,
        details:
          details?.planId && error.code === 'RETENTION_PLAN_PROTECTED'
            ? { ...details, jobId: details.planId }
            : details,
      };
    }
    return null;
  }
  flowBlocker(tenant, recipeId, future) {
    return (
      this.rolloutBlocker(tenant.id, recipeId) ||
      (future?.startsWith('inherit')
        ? transitionPolicyConflict(this.store, tenant, recipeId)
        : null)
    );
  }
  rollout(tenantId, recipeId) {
    return this.store
      .all('rollout', tenantId)
      .find((r) => r.recipeId === recipeId && ['active', 'paused'].includes(r.status));
  }
  rolloutBlocker(tenantId, recipeId) {
    return this.rollout(tenantId, recipeId)
      ? 'Finish or cancel the existing update-ring rollout before deploying directly.'
      : null;
  }
  release({ tenant, recipe }) {
    const release = this.store.get('release', tenant.id + ':' + recipe.id, tenant.id);
    return release && (!release.discoveryKey || release.discoveryKey === discoveryKey(recipe))
      ? release
      : undefined;
  }
  publications({ tenant, recipe }) {
    return this.store
      .all('publication', tenant.id)
      .filter(
        (p) =>
          p.recipeId === recipe.id &&
          p.appId &&
          !p.deletedAt &&
          publicationInDirectory(tenant, p) &&
          !['pending', 'failed'].includes(p.configurationStatus) &&
          !this.store.get('appRemoval', tenant.id + ':' + p.appId),
      );
  }
  savedSources(c, publications) {
    const sub = c.subscription;
    if (
      sub?.assignmentMode !== 'inherit' ||
      (sub.inheritanceDirectoryId && sub.inheritanceDirectoryId !== c.tenant.directoryId)
    )
      return {};
    if (sub.inheritanceSources) return { ...sub.inheritanceSources };
    if (!sub.inheritFromPublicationId) return {};
    const source = publications.find((p) => p.id === sub.inheritFromPublicationId);
    return {
      [sub.inheritanceBehavior === 'updateOnly' || source?.updatesOnly ? 'update' : 'install']:
        sub.inheritFromPublicationId,
    };
  }
  async assignmentHolder(c, publications, line) {
    for (const pub of orderedDeploymentLine(publications, line === 'update')) {
      try {
        const assignments = await this.worker.graph.list(
          c.tenant,
          `/deviceAppManagement/mobileApps/${pub.appId}/assignments`,
        );
        if (assignments.length) return { pub, assignments };
      } catch (error) {
        if (error.status !== 404)
          return {
            reason:
              'Could not read current Intune assignments. Check the targets before deploying.',
          };
      }
    }
    return null;
  }
  // A reviewed Update-only source that is not this policy's companion: an independent line.
  independentUpdateLine(c, present) {
    const publications = this.publications(c);
    const sources = this.savedSources(c, publications);
    return !!(
      sources.update &&
      !present &&
      publications.some((p) => p.id === sources.update && p.updatesOnly)
    );
  }
  companionPreview(c, future, availableRows = [], targets = undefined) {
    const present = !!(keepsAvailableUpdated(c.subscription) && c.subscription.updateCompanion);
    const eligible =
      future === undefined ||
      future?.startsWith('inherit') ||
      (future === 'keep' && keepsAvailableUpdated(c.subscription));
    const independentUpdate = this.independentUpdateLine(c, present);
    return {
      recommended: !!(eligible && !independentUpdate),
      present,
      targets: assignmentTargets(
        fixedCompanionTargets(targets) ||
          availableRows
            .filter((row) => row.intent === 'available')
            .map((row) => ({ ...row, intent: 'required' })),
      ),
      ...(independentUpdate
        ? { reason: 'An independent Update-only deployment already has a reviewed source.' }
        : !eligible
          ? { reason: 'Choose Keep up to date to maintain a companion.' }
          : {}),
    };
  }
  async reviewCompanion(tenantId, recipeId, targets = undefined) {
    const c = this.context(tenantId, recipeId);
    const holder = await this.assignmentHolder(c, this.publications(c), 'install');
    const choice = targets || c.subscription?.updateCompanion?.targets || followAvailable;
    const rendered = this.companionPreview(c, 'keep', holder?.assignments, choice);
    // An independent Update-only line already updates installed devices; a companion would
    // duplicate it, so the companion is not offered.
    const applicable = !!(
      keepsAvailableUpdated(c.subscription) &&
      !this.independentUpdateLine(c, rendered.present) &&
      holder?.assignments?.some((row) => row.intent === 'available')
    );
    const source = applicable ? holder.pub : null;
    const build = source?.buildId && this.store.get('build', source.buildId, tenantId);
    let blocker = holder?.reason;
    let snapshot;
    if (source) {
      try {
        snapshot = await this.worker.assignmentInheritance.snapshot(c.tenant, recipeId, source.id);
      } catch (error) {
        if (error.status !== 409) throw error;
        blocker = error.message;
      }
    }
    if (applicable && !rendered.present) {
      blocker ||=
        rendered.reason ||
        this.lifecycleBlocker(c.tenant, recipeId)?.message ||
        this.flowBlocker(c.tenant, recipeId, 'inherit') ||
        this.inProgress(tenantId, recipeId)?.message;
      if (!blocker && c.subscription.paused)
        blocker = 'Resume the update policy before adding its companion.';
      if (!blocker && !(build && (await validArtifact(build))))
        blocker = 'The Available version has no verified package to publish as its companion.';
    }
    if (this.context(tenantId, recipeId).revision !== c.revision)
      fail('Settings changed. Review the companion again.', 'REVIEW_STALE');
    return {
      c,
      source,
      build,
      snapshot,
      review: {
        applicable,
        present: rendered.present,
        revision: digest([
          c.revision,
          snapshot?.revision,
          source?.id,
          build?.id,
          ...(choice.mode === 'available' ? [] : [choice]),
        ]),
        targets: rendered.targets,
        effect: companionEffect,
        ...(blocker ? { blocker } : {}),
      },
    };
  }
  async startCompanion(tenantId, recipeId, body, actor) {
    const { revision, targets } = z
      .object({
        revision: z.string().regex(/^[a-f0-9]{64}$/),
        targets: companionTargetsSchema.optional(),
      })
      .strict()
      .parse(body);
    const choice = targets || followAvailable;
    const replay = () => {
      const flow = this.store
        .all('deploymentFlow', tenantId)
        .find((p) => p.recipeId === recipeId && p.companionRequestRevision === revision);
      if (!flow) return null;
      if (digest(flow.companionTargets || followAvailable) !== digest(choice))
        fail('Targets changed. Review the companion again.', 'REVIEW_STALE');
      return { flowId: flow.id, jobIds: flow.jobs.slice(0, 1) };
    };
    const existing = replay();
    if (existing) return existing;
    const groups = companionGroupIds(choice);
    let prepared;
    try {
      prepared = await this.reviewCompanion(tenantId, recipeId, choice);
      if (
        prepared.review.revision === revision &&
        prepared.review.applicable &&
        !prepared.review.present &&
        !prepared.review.blocker &&
        groups.length
      ) {
        await this.worker.graph.validateGroups(prepared.c.tenant, groups);
      }
    } catch (error) {
      const accepted = replay();
      if (accepted) return accepted;
      throw error;
    }
    const accepted = replay();
    if (accepted) return accepted;
    const { c, review, source, build, snapshot } = prepared;
    if (review.revision !== revision || this.context(tenantId, recipeId).revision !== c.revision)
      fail('Assignments or policy changed. Review the companion again.', 'REVIEW_STALE');
    if (!review.applicable || review.present || review.blocker)
      fail(
        review.blocker || 'This Available deployment cannot add a companion.',
        'DEPLOYMENT_BLOCKED',
      );
    const inProgress = this.inProgress(tenantId, recipeId);
    if (inProgress) fail(inProgress.message, 'IN_PROGRESS');
    const plan = this.beginCompanion(
      {
        id: randomUUID(),
        tenantId,
        recipeId,
        recipeName: c.recipe.name,
        directoryId: c.tenant.directoryId,
        purpose: 'available',
        future: 'keep',
        status: 'active',
        jobs: [],
        actor,
        createdAt: new Date(this.store.now()).toISOString(),
        reviewPolicyVersion,
        companionRequestRevision: revision,
        companionTargets: choice,
        companionTargetRevision: snapshot.revision,
        publicationId: source.id,
        appId: source.appId,
      },
      c,
      source,
      build,
      'operator',
    );
    return { flowId: plan.id, jobIds: plan.jobs };
  }
  async preview(
    tenantId,
    recipeId,
    future = undefined,
    purpose = 'required',
    replaceOtherLines = false,
    companionTargets = undefined,
  ) {
    const c = this.context(tenantId, recipeId),
      release = this.release(c);
    let reusable = false;
    if (release) {
      const payload = runningAppBuildPayload(this.store, c.tenant, {
          recipe: c.recipe,
          release,
          settings: c.settings,
        }),
        inputs = buildKeyInputs(this.worker.root);
      for (const b of this.store
        .all('build', tenantId)
        .filter(
          (b) => b.recipeId === recipeId && isReusableBuild(this.worker.root, payload, b, inputs),
        ))
        if (await validArtifact(b)) {
          reusable = true;
          break;
        }
    }
    const publications = this.publications(c),
      sources = this.savedSources(c, publications),
      selected = deploymentLine(c.recipe, release, purpose),
      futureLine = future === 'inheritUpdate' ? 'update' : selected,
      holders = await Promise.all(
        lines.map((line) => this.assignmentHolder(c, publications, line)),
      ),
      coverage = Object.fromEntries(
        lines.map((line, i) => {
          const holder = holders[i];
          const currentSource =
            !holder?.reason && (publications.find((p) => p.id === sources[line]) || holder?.pub);
          const effect =
            future?.startsWith('inherit') && line === futureLine
              ? 'replace-source'
              : future?.startsWith('inherit') && replaceOtherLines && sources[line]
                ? 'remove-source'
                : future === 'same'
                  ? line === selected
                    ? 'direct-assignment'
                    : 'off'
                  : future === 'manual'
                    ? 'off'
                    : future === 'upload' &&
                        (line === selected ||
                          publications.some((p) => Boolean(p.updatesOnly) === (line === 'update')))
                      ? 'automatic'
                      : 'unchanged';
          return [
            line,
            {
              currentSource: sourceSummary(currentSource),
              effect,
              ...(holder?.reason && { reason: holder.reason }),
            },
          ];
        }),
      ),
      selectedHolder = holders[lines.indexOf(selected)],
      currentTargets = selectedHolder?.reason
        ? null
        : (selectedHolder?.assignments || []).flatMap((a) => {
            const target = currentTargetTypes[a.target?.['@odata.type']?.split('.').at(-1)];
            return target ? [{ target, groupId: a.target.groupId || null, intent: a.intent }] : [];
          });
    const { tenant, revision } = this.context(tenantId, recipeId);
    if (revision !== c.revision)
      fail('Settings changed. Review the deployment again.', 'REVIEW_STALE');
    const lifecycle = this.lifecycleBlocker(tenant, recipeId),
      rollout = this.rollout(tenantId, recipeId);
    const blocker = this.flowBlocker(tenant, recipeId, future),
      inProgress = !lifecycle && !blocker && this.inProgress(tenantId, recipeId),
      blockerDetails = lifecycle
        ? lifecycle.details
        : rollout
          ? { rolloutId: rollout.id }
          : inProgress?.details;
    const conflict =
      future === undefined ? transitionPolicyConflict(this.store, tenant, recipeId) : undefined;
    const companion =
      purpose === 'available'
        ? this.companionPreview(c, future, selectedHolder?.assignments, companionTargets)
        : undefined;
    const reviewedTargets =
      companion?.recommended && !companion.present ? companionTargets : undefined;
    return {
      recipeId,
      deploymentBlocker: lifecycle?.message || blocker || inProgress?.message || null,
      ...(blockerDetails ? { blockerDetails } : {}),
      ...(future === undefined
        ? { futureConflicts: { inherit: conflict, inheritUpdate: conflict } }
        : {}),
      revision:
        reviewedSettingsSegment(c.revision, reviewedTargets) +
        releaseSegment(releaseSummary(release)),
      patch: isPatchRecipe(c.recipe) || release?.type === 'msp',
      name: c.recipe.name,
      publisher: c.recipe.publisher,
      architecture: c.recipe.architecture,
      version: release?.version,
      release: releaseSummary(release),
      coverage,
      currentTargets,
      ...(companion ? { companion } : {}),
      ...(selectedHolder?.reason && { currentTargetsReason: selectedHolder.reason }),
      ...(c.subscription ? {} : { defaultFuture: 'keep-up-to-date' }),
      packageAction: reusable ? 'reuse' : 'build',
      branding: c.settings.companyName,
      subscription: this.store.get('subscription', `${tenantId}:${recipeId}`),
    };
  }
  async start(tenantId, body, actor) {
    const value = inputSchema.parse(body),
      prior = this.store.get('deploymentFlow', value.requestId, tenantId);
    if (prior) {
      if (prior.requestHash !== digest(value))
        fail('This request ID was already used with different choices.');
      return prior;
    }
    if (this.store.get('deploymentFlow', value.requestId)) fail('This request ID is unavailable.');
    const c = this.context(tenantId, value.recipeId);
    if (
      reviewedSettingsSegment(c.revision, value.companionTargets) !==
      settingsSegment(value.revision)
    )
      fail('Settings changed. Review the deployment again.', 'REVIEW_STALE');
    assertUserInstallAllowed(this.store, c.tenant, c.recipe);
    assertRecipePreflight(c.recipe);
    if (
      (isPatchRecipe(c.recipe) ||
        this.store.get('release', `${tenantId}:${value.recipeId}`, tenantId)?.type === 'msp') &&
      ['required', 'available'].includes(value.purpose)
    )
      fail(
        'A patch updates devices that already have the application. Choose Update devices that have it, or Upload only.',
      );
    if (value.assignment) {
      await this.worker.graph.validateGroups(c.tenant, [
        ...value.assignment.groupIds,
        ...value.assignment.excludeGroupIds,
        ...companionGroupIds(value.companionTargets),
      ]);
      await this.worker.assignmentControls?.validate(c.tenant, [value.assignment]);
    }
    const raced = this.store.get('deploymentFlow', value.requestId);
    if (raced) {
      if (raced.tenantId === tenantId && raced.requestHash === digest(value)) return raced;
      fail('This request ID is unavailable.');
    }
    const live = this.context(tenantId, value.recipeId);
    if (
      reviewedSettingsSegment(live.revision, value.companionTargets) !==
      settingsSegment(value.revision)
    )
      fail('Settings changed. Review the deployment again.', 'REVIEW_STALE');
    assertUserInstallAllowed(this.store, live.tenant, live.recipe);
    const knownRelease = releaseSummary(this.release(live));
    if (value.future === 'manual') {
      const reviewed = value.revision.slice(reviewSegmentLength);
      if (
        releaseSegment(knownRelease) !== reviewed ||
        (value.releaseVersion && value.releaseVersion !== knownRelease?.version)
      )
        fail(releaseChanged, 'RELEASE_CHANGED');
    }
    const lifecycle = this.lifecycleBlocker(live.tenant, value.recipeId);
    const blocker =
      lifecycle?.message || this.flowBlocker(live.tenant, value.recipeId, value.future);
    if (blocker) fail(blocker, 'DEPLOYMENT_BLOCKED');
    const inProgress = this.inProgress(tenantId, value.recipeId);
    if (inProgress) fail(inProgress.message, 'IN_PROGRESS');
    this.inheritanceSelection(live, value);
    const companion =
      value.purpose === 'available' ? this.companionPreview(live, value.future) : null;
    const savedTargets = live.subscription?.updateCompanion?.targets;
    if (value.companion && companion?.present && savedTargets && savedTargets.mode !== 'available')
      fail('This deployment already has an update-only companion.', 'DEPLOYMENT_BLOCKED');
    if (value.companion && companion?.reason && !companion.present)
      fail(companion.reason, 'DEPLOYMENT_BLOCKED');
    return this.store.transaction(() => {
      const plan = this.store.put('deploymentFlow', {
        id: value.requestId,
        tenantId,
        recipeId: value.recipeId,
        recipeName: c.recipe.name,
        revision: settingsSegment(live.revision) + value.revision.slice(reviewSegmentLength),
        requestHash: digest(value),
        reviewPolicyVersion,
        reviewedRelease: value.future === 'manual' ? knownRelease : undefined,
        replaceOtherLines: value.replaceOtherLines,
        purpose: value.purpose,
        assignment: value.assignment,
        companion: value.companion ?? false,
        companionTargets: value.companionTargets,
        future: value.future,
        directoryId: c.tenant.directoryId,
        status: 'active',
        step: 'discover',
        jobs: [],
        createdAt: new Date(this.store.now()).toISOString(),
        actor,
      });
      this.store.audit(actor, tenantId, 'deployment.started', {
        id: plan.id,
        recipeId: plan.recipeId,
        purpose: plan.purpose,
        assignment: plan.assignment,
        future: plan.future,
      });
      return plan;
    });
  }
  /** @param {import('../types/contracts.js').JobOrigin} origin */
  enqueue(plan, kind, payload, origin) {
    const queue = () => {
      const job = this.worker.enqueue(
        kind,
        plan.tenantId,
        {
          ...payload,
          guidedId: plan.id,
          directoryId: plan.directoryId,
          ...(plan.createdAt ? { lifecycleOrder: flowOrder(plan) } : {}),
        },
        origin,
      );
      return this.store.put('deploymentFlow', {
        ...plan,
        step: kind,
        jobId: job.id,
        jobs: [...plan.jobs, job.id],
        error: undefined,
        code: undefined,
      });
    };
    return this.store.db.isTransaction ? queue() : this.store.transaction(queue);
  }
  async advance(plan) {
    const job = plan.jobId && this.store.get('job', plan.jobId, plan.tenantId);
    if (plan.companionPhase && plan.step === 'assign' && job?.status === 'succeeded')
      return this.finish(plan);
    const c = this.guard(plan);
    // The work it waited for is gone: the wait ends here, before any later step can fail.
    if (plan.lifecycleWait)
      plan = this.store.put('deploymentFlow', {
        ...plan,
        lifecycleWait: undefined,
        waitNotBefore: undefined,
        error: undefined,
        code: undefined,
      });
    if (
      plan.step === 'discover' &&
      (!job || job.status === 'queued') &&
      waitingForWinget(this.worker.catalogue, c.recipe)
    ) {
      if (plan.code !== 'WINGET_LOADING')
        this.store.put('deploymentFlow', { ...plan, error: wingetWait, code: 'WINGET_LOADING' });
      return;
    }
    if (plan.code === 'WINGET_LOADING')
      plan = this.store.put('deploymentFlow', { ...plan, error: undefined, code: undefined });
    if (job && active(job)) return;
    if (job && !['succeeded', 'recovered'].includes(job.status))
      fail(job.error || 'A deployment task stopped. Review its details before continuing.');
    if (plan.companionPhase) {
      if (plan.step === 'publish') {
        const assigned = job.result?.assignmentJobId;
        if (!assigned)
          fail('The companion did not receive a verified assignment. Review the deployment.');
        return this.store.put('deploymentFlow', {
          ...plan,
          step: 'assign',
          jobId: assigned,
          jobs: [...plan.jobs, assigned],
        });
      }
      fail('The companion assignment needs review before this deployment can finish.');
    }
    if (!job)
      return this.enqueue(
        plan,
        'discover',
        { recipeId: plan.recipeId, recipe: c.recipe },
        'operator',
      );
    if (plan.step === 'discover') {
      const release = this.store.get('release', `${plan.tenantId}:${plan.recipeId}`, plan.tenantId);
      if (!release || release.discoveryKey !== discoveryKey(c.recipe))
        fail('The discovered installer no longer matches this application.');
      if (
        plan.reviewedRelease &&
        ((job.result?.version &&
          releaseSummary(job.result)?.sourceIdentity !== plan.reviewedRelease.sourceIdentity) ||
          releaseSummary(release)?.sourceIdentity !== plan.reviewedRelease.sourceIdentity)
      )
        fail(releaseChanged, 'RELEASE_CHANGED');
      assertRecipePreflight(c.recipe, release);
      return this.enqueue(
        plan,
        'build',
        {
          recipeId: plan.recipeId,
          recipe: c.recipe,
          release,
          settings: c.settings,
        },
        jobOrigin(job),
      );
    }
    if (plan.step === 'build') {
      const build = this.store.get('build', job.result?.buildId || job.id, plan.tenantId);
      if (!build) fail('The package is unavailable.');
      this.worker.assertInstallationContext('publish', plan.tenantId, {
        recipeId: plan.recipeId,
        buildId: build.id,
      });
      // A patch uploaded without assignments is still an update-only app.
      const updatesOnly =
        plan.purpose === 'update' ||
        plan.purpose === 'uploadUpdate' ||
        (plan.purpose === 'upload' && isPatchBuild(build));
      const attempts = this.store
        .all('job', plan.tenantId)
        .filter(
          (j) =>
            j.kind === 'publish' &&
            !j.payload.replacement &&
            j.payload.buildId === build.id &&
            !!j.payload.updatesOnly === updatesOnly,
        );
      for (const linked of attempts.filter(
        (j) => j.result?.publicationId && ['failed', 'interrupted'].includes(j.status),
      )) {
        const missing = await this.worker.deployment?.missingUpload?.(c.tenant, linked);
        if (missing) fail(missingUploadMessage(missing));
      }
      const unresolved = attempts.find(
        (j) => unresolvedUpload(j) && uploadInCurrentDirectory(j, c.tenant),
      );
      if (unresolved) {
        const missing = await this.worker.deployment?.missingUpload?.(c.tenant, unresolved);
        fail(
          missing
            ? missingUploadMessage(missing)
            : 'An earlier upload is unresolved. Open its job and find the existing Intune upload before continuing.',
        );
      }
      this.worker.storage?.requireAvailable(build);
      this.worker.readiness?.assertPublish(build, { updatesOnly });
      return this.enqueue(
        { ...plan, buildId: build.id },
        'publish',
        {
          recipeId: plan.recipeId,
          buildId: build.id,
          updatesOnly,
          publicationKey: randomUUID(),
        },
        jobOrigin(job),
      );
    }
    if (plan.step === 'publish') {
      const pub = this.store.get(
        'publication',
        job.result?.publicationId || job.payload.publicationKey,
        plan.tenantId,
      );
      if (!pub) fail('The verified Intune publication is unavailable.');
      const next = { ...plan, publicationId: pub.id, appId: pub.appId };
      if (plan.assignment) {
        this.worker.deployment.checkDirect(pub, plan.assignment);
        return this.enqueue(
          next,
          'assign',
          {
            recipeId: plan.recipeId,
            publicationId: pub.id,
            assignment: plan.assignment,
          },
          jobOrigin(job),
        );
      }
      return this.complete(next, c);
    }
    if (plan.step === 'assign' && plan.companion) {
      const source = this.store.get('publication', plan.publicationId, plan.tenantId);
      const build = this.store.get('build', plan.buildId, plan.tenantId);
      return this.beginCompanion(plan, c, source, build, jobOrigin(job));
    }
    if (plan.step === 'assign') return this.complete(plan, c);
  }
  beginCompanion(plan, c, source, build, origin) {
    if (!source || !build)
      fail('The Available publication or package is unavailable.', 'DEPLOYMENT_BLOCKED');
    assertNoTransitionPolicy(this.store, c.tenant, plan.recipeId);
    const old = c.subscription || {};
    const publications = this.publications(c);
    const sources = plan.replaceOtherLines ? {} : this.savedSources(c, publications);
    // Only a live Update-only line can carry the companion forward; a deleted, removed or
    // unconfigured one is replaced by the Available source, as the companion review assumed.
    const previous = sources.update && publications.find((p) => p.id === sources.update);
    const targets = plan.companionTargets || followAvailable;
    const beforeTargets = old.updateCompanion
      ? old.updateCompanion.targets || followAvailable
      : null;
    if (targets.mode !== 'available' && previous?.updatesOnly)
      fail('This deployment already has an Update-only source.', 'DEPLOYMENT_BLOCKED');
    const order = previous?.updatesOnly
      ? compareVersions(build.release.version, previous.version)
      : 1;
    if (order < 0)
      fail(
        'The companion already has a newer package. Review its version and targets.',
        'DEPLOYMENT_BLOCKED',
      );
    const keepInstall =
      !!sources.install && sources.install !== source.id && plan.future === 'keep';
    return this.store.transaction(() => {
      this.store.put('subscription', {
        ...old,
        id: `${plan.tenantId}:${plan.recipeId}`,
        tenantId: plan.tenantId,
        recipeId: plan.recipeId,
        enabled: true,
        autoBuild: true,
        autoPublish: true,
        paused: false,
        assignmentMode: 'inherit',
        inheritFromPublicationId: null,
        inheritanceBehavior: 'preserve',
        inheritanceBehaviors: {
          ...(keepInstall ? { install: inheritanceBehaviorFor(old, 'install') } : {}),
          update: 'updateOnly',
        },
        inheritanceSources: {
          ...(keepInstall ? { install: sources.install } : {}),
          update: previous?.updatesOnly ? previous.id : source.id,
        },
        updateCompanion: { sourcePublicationId: source.id, targets },
        inheritanceDirectoryId: plan.directoryId,
        inheritancePolicyId: randomUUID(),
        retirePreviousAssignments: old.retirePreviousAssignments ?? true,
      });
      if (digest(beforeTargets) !== digest(targets))
        this.store.audit(plan.actor, plan.tenantId, 'updateCompanion.targetsChosen', {
          recipeId: plan.recipeId,
          sourcePublicationId: source.id,
          before: beforeTargets,
          after: targets,
        });
      const updated = this.context(plan.tenantId, plan.recipeId);
      const companionPlan = {
        ...plan,
        companionPhase: true,
        revision: updated.revision,
        buildId: build.id,
        companionPreviousPolicy: old.id ? old : null,
        companionPolicyId: updated.subscription.inheritancePolicyId,
      };
      const writePolicy = captureUpdatePolicy(updated.subscription);
      if (order === 0 && previous.companionSourcePublicationId) {
        return this.enqueue(
          companionPlan,
          'assign',
          {
            recipeId: plan.recipeId,
            publicationId: previous.id,
            automatic: true,
            writePolicy,
            companionRefresh: { sourceId: source.id },
          },
          origin,
        );
      }
      return this.enqueue(
        companionPlan,
        'publish',
        {
          recipeId: plan.recipeId,
          buildId: build.id,
          updatesOnly: true,
          automatic: true,
          writePolicy,
          companionTargetRevision: plan.companionTargetRevision,
          publicationKey: randomUUID(),
        },
        origin,
      );
    });
  }
  inheritanceSelection(c, plan) {
    if (!plan.future.startsWith('inherit')) return {};
    const publications = this.publications(c);
    const selected = deploymentLine(c.recipe, this.release(c), plan.purpose);
    const line = plan.future === 'inheritUpdate' ? 'update' : selected;
    const sources = this.savedSources(c, publications);
    const other = line === 'install' ? 'update' : 'install';
    const behavior = plan.future === 'inheritUpdate' ? 'updateOnly' : 'preserve';
    if (plan.replaceOtherLines || (!sources[other] && !c.subscription?.inheritanceSources))
      return {
        inheritanceSources: null,
        inheritFromPublicationId: plan.publicationId,
        inheritanceBehavior: behavior,
        inheritanceBehaviors: undefined,
        updateCompanion: undefined,
      };

    return {
      inheritanceSources: { ...sources, [line]: plan.publicationId },
      inheritFromPublicationId: null,
      inheritanceBehavior: 'preserve',
      inheritanceBehaviors: {
        [line]: behavior,
        ...(sources[other] ? { [other]: inheritanceBehaviorFor(c.subscription, other) } : {}),
      },
      ...(line === 'update' ? { updateCompanion: undefined } : {}),
    };
  }
  complete(plan, c) {
    this.guard(plan);
    if (plan.future.startsWith('inherit'))
      assertNoTransitionPolicy(this.store, c.tenant, plan.recipeId);
    this.store.transaction(() => {
      if (plan.future !== 'keep') {
        const old = this.store.get('subscription', `${plan.tenantId}:${plan.recipeId}`) || {},
          enabled = plan.future !== 'manual',
          inheritance = this.inheritanceSelection(c, plan);
        this.store.put('subscription', {
          ...old,
          id: `${plan.tenantId}:${plan.recipeId}`,
          tenantId: plan.tenantId,
          recipeId: plan.recipeId,
          enabled,
          autoBuild: enabled,
          autoPublish: enabled,
          assignmentMode: plan.future.startsWith('inherit')
            ? 'inherit'
            : plan.future === 'same'
              ? 'direct'
              : 'none',
          ...(plan.future.startsWith('inherit')
            ? {
                ...inheritance,
                inheritancePolicyId: randomUUID(),
                inheritanceDirectoryId: c.tenant.directoryId,
                retirePreviousAssignments: inheritance.inheritanceSources
                  ? old.retirePreviousAssignments
                  : true,
                paused: false,
              }
            : { paused: false }),
          ...(plan.future === 'upload' ? { updatePurpose: 'follow' } : {}),
          ...(plan.future === 'same'
            ? { updatePurpose: plan.purpose === 'update' ? 'update' : 'install' }
            : {}),
          directAssignment: plan.future === 'same' ? plan.assignment : undefined,
          lastCheckedAt: new Date(this.store.now()).toISOString(),
        });
      }
      this.finish(plan);
    });
  }
  finish(plan) {
    this.store.put('deploymentFlow', {
      ...plan,
      status: 'completed',
      finishedAt: new Date(this.store.now()).toISOString(),
      error: undefined,
    });
    this.store.audit(plan.actor, plan.tenantId, 'deployment.completed', {
      id: plan.id,
      appId: plan.appId,
      future: plan.future,
    });
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const plan of this.store.all('deploymentFlow').filter((p) => p.status === 'active'))
        try {
          if (plan.lifecycleWait && Date.parse(plan.waitNotBefore) > this.store.now()) continue;
          await this.advance(plan);
        } catch (error) {
          if (isActiveAutomaticCleanupRefusal(error)) continue;
          const current = this.store.get('deploymentFlow', plan.id);
          // Platform-run work goes first and the deployment waits for it. Work only a person can
          // move on, such as the deployment's own failed configuration, stops it for attention.
          if (
            current?.status === 'active' &&
            isLifecycleConflict(error) &&
            systemOwnedLifecycleBlocker(this.store, current.tenantId, error)
          ) {
            this.waitBehind(current, error);
            continue;
          }
          // A stop ends the wait: a resumed deployment starts a new clock if it has to wait again.
          const stopped = {
            ...this.store.get('deploymentFlow', plan.id),
            status: 'attention',
            error: error.message,
            code: error.code,
            lifecycleWait: undefined,
            waitNotBefore: undefined,
          };
          this.store.put('deploymentFlow', { ...stopped, recovery: this.recovery(stopped) });
        }
    } finally {
      this.busy = false;
    }
  }
  // Earlier platform-run work on this application goes first. The deployment waits with the
  // standard back-off and its reason, and stops for review after 14 days. Its guard runs before
  // every step, so a wait never follows a write and stopping changes nothing.
  waitBehind(plan, error) {
    const at = this.store.now();
    const wait = lifecycleWait(error, plan.lifecycleWait, at, this.store, plan.tenantId);
    const reason = String(error.message || 'Another operation is using this application.');
    // A wait for a rollout has no 14-day limit: the rollout itself is the exit.
    if (
      at - wait.startedAt >= deliveryRecoveryAgeMs &&
      !waitsForRollout(this.store, plan.tenantId, error)
    ) {
      const stopped = {
        ...plan,
        status: 'attention',
        code: lifecycleWaitEndedCode,
        error: `This waited 14 days for other work on this application. ${reason} Nothing was changed. Review the deployment before continuing.`,
        lifecycleWait: undefined,
        waitNotBefore: undefined,
      };
      this.store.put('deploymentFlow', { ...stopped, recovery: this.recovery(stopped) });
      this.store.audit('worker', plan.tenantId, 'deployment.wait.ended', {
        id: plan.id,
        code: error.code,
      });
      return;
    }
    this.store.put('deploymentFlow', {
      ...plan,
      code: error.code,
      error: reason,
      lifecycleWait: wait,
      waitNotBefore: new Date(at + lifecycleRetryDelay(wait.startedAt, at)).toISOString(),
    });
  }
  // Publisher approval calls this inside the same transaction that saves the recipe.
  resume(tenantId, id, approval = undefined) {
    if (this.busy) fail('A deployment checkpoint is being saved. Try again shortly.');
    let plan = this.store.get('deploymentFlow', id, tenantId);
    if (!plan || plan.status !== 'attention')
      fail(
        approval
          ? 'Open the guided deployment in Deployment progress and review its current checkpoint.'
          : 'Only a deployment needing attention can be resumed.',
      );
    if (plan.code === 'RELEASE_CHANGED') fail(releaseChanged, 'RELEASE_CHANGED');
    let context = this.guard(plan);
    const old = plan.jobId && this.store.get('job', plan.jobId, tenantId);
    if (approval) {
      if (
        plan.step !== 'build' ||
        old?.id !== approval.jobId ||
        old.kind !== 'build' ||
        old.status !== 'failed' ||
        old.payload?.guidedId !== plan.id ||
        old.payload.recipeId !== plan.recipeId
      )
        fail('The guided deployment checkpoint changed. Review it in Deployment progress.');
      if (
        approval.release &&
        plan.reviewedRelease &&
        releaseSummary(approval.release)?.sourceIdentity !== plan.reviewedRelease.sourceIdentity
      )
        fail(releaseChanged, 'RELEASE_CHANGED');
      approval.saveRecipe();
      context = this.context(tenantId, plan.recipeId);
      plan = { ...plan, revision: context.revision, reviewPolicyVersion };
      this.guard(plan);
    }
    if (old && ['failed', 'interrupted'].includes(old.status)) {
      if (unresolvedUpload(old))
        fail('Find and verify the existing upload in job details before continuing.');
      const retry = () => {
        const job = this.worker.enqueue(
          old.kind,
          tenantId,
          {
            ...old.payload,
            ...(plan.createdAt && old.payload?.guidedId === plan.id
              ? { lifecycleOrder: flowOrder(plan) }
              : {}),
            ...(old.kind === 'build'
              ? {
                  recipe: context.recipe,
                  settings: context.settings,
                  runningAppDefaultInputs: undefined,
                  ...(approval ? { release: approval.release } : {}),
                }
              : {}),
            retryOf: old.id,
          },
          'operator',
        );
        return this.store.put('deploymentFlow', {
          ...plan,
          status: 'active',
          jobId: job.id,
          jobs: [...plan.jobs, job.id],
          error: undefined,
          code: undefined,
          recovery: undefined,
          lifecycleWait: undefined,
          waitNotBefore: undefined,
        });
      };
      return approval ? retry() : this.store.transaction(retry);
    }
    // A resumed deployment never continues an earlier wait's clock.
    return this.store.put('deploymentFlow', {
      ...plan,
      status: 'active',
      error: undefined,
      code: undefined,
      recovery: undefined,
      lifecycleWait: undefined,
      waitNotBefore: undefined,
    });
  }
  cancel(tenantId, id) {
    const plan = this.store.get('deploymentFlow', id, tenantId);
    if (!plan || !['active', 'attention'].includes(plan.status))
      fail('This deployment has already finished.');
    if (this.busy) fail('A deployment checkpoint is being saved. Try again shortly.');
    return this.store.transaction(() => {
      const job = plan.jobId && this.store.get('job', plan.jobId, tenantId),
        finishedAt = new Date(this.store.now()).toISOString();
      if (job?.status === 'queued')
        this.store.put('job', {
          ...job,
          status: 'cancelled',
          finishedAt,
          error: 'Remaining deployment work cancelled.',
        });
      const subId = `${tenantId}:${plan.recipeId}`;
      const sub = this.store.get('subscription', subId, tenantId);
      const destinationId = sub?.inheritanceSources?.update;
      const destination = destinationId && this.store.get('publication', destinationId, tenantId);
      if (
        plan.companionPolicyId &&
        sub?.inheritancePolicyId === plan.companionPolicyId &&
        destination?.companionSourcePublicationId !== sub.updateCompanion?.sourcePublicationId
      ) {
        if (plan.companionPreviousPolicy)
          this.store.put('subscription', plan.companionPreviousPolicy);
        else this.store.remove('subscription', subId);
      }
      return this.store.put('deploymentFlow', {
        ...plan,
        status: 'cancelled',
        ...(plan.status === 'attention'
          ? { stoppedError: plan.error, stoppedCode: plan.code }
          : {}),
        code: undefined,
        finishedAt,
        error:
          'Remaining steps cancelled. Work already running may finish; completed uploads and assignments are retained.',
      });
    });
  }
}
function refusal(body, fallback = 'VALIDATION_FAILED') {
  const code = [
    'DEPLOYMENT_BLOCKED',
    'REVIEW_STALE',
    'VALIDATION_FAILED',
    'IN_PROGRESS',
    'RELEASE_CHANGED',
    'SESSION_INVALID',
  ].includes(body?.code)
    ? body.code
    : fallback;
  return { error: body?.error || 'The deployment request was refused.', code, created: false };
}

// Register on the application before body parsing and authentication. The scoped router
// handles its own refusals, while this adapter covers responses that never reach it.
export function guidedDeploymentRefusals(req, res, next) {
  const companion = /^\/api\/tenants\/[^/]+\/update-companion\/[^/]+\/?$/i.test(req.path);
  if (
    (req.method === 'POST' && /^\/api\/tenants\/[^/]+\/deployment-flows\/?$/i.test(req.path)) ||
    companion
  ) {
    const json = res.json.bind(res);
    res.json = (body) =>
      json(
        res.statusCode >= 400 && res.statusCode < 500
          ? refusal(body, res.statusCode === 409 ? 'DEPLOYMENT_BLOCKED' : 'VALIDATION_FAILED')
          : body,
      );
  }
  next();
}

function flowSummary({
  jobs = [],
  requestHash,
  reviewedRelease,
  reviewPolicyVersion,
  companionPreviousPolicy,
  companionRequestRevision,
  ...summary
}) {
  const recovery =
    summary.status === 'attention'
      ? (summary.recovery ??
        (['RELEASE_CHANGED', 'REVIEW_STALE'].includes(summary.code) ? 'review' : 'resume'))
      : null;
  return { ...summary, jobs, recovery };
}

const flowPageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  before: uuid.optional(),
});

export function registerGuidedDeployment(
  router,
  { store, worker, canAccess = (_user, _tenantId) => false },
) {
  const guided = new GuidedDeployment(store, worker);
  worker.guidedDeployment = guided;
  router.get('/update-companion/:recipeId', async (req, res) => {
    const recipeId = uuid.parse(req.params.recipeId);
    res.json(
      (await guided.reviewCompanion(req.tenant.id, recipeId, companionTargetsFromQuery(req.query)))
        .review,
    );
  });
  router.post('/update-companion/:recipeId', async (req, res) => {
    const recipeId = uuid.parse(req.params.recipeId);
    res
      .status(202)
      .json(await guided.startCompanion(req.tenant.id, recipeId, req.body, req.user.id));
  });
  router.get('/deployment-flows', (req, res) => {
    const { limit, before } = flowPageSchema.parse(req.query);
    const ordered = store
      .all('deploymentFlow', req.tenant.id)
      .sort(
        (a, b) =>
          String(b.createdAt || '').localeCompare(String(a.createdAt || '')) ||
          b.id.localeCompare(a.id),
      );
    const start = before ? ordered.findIndex((p) => p.id === before) + 1 : 0;
    res.json(
      (before && !start
        ? []
        : ordered.slice(start, limit === undefined ? undefined : start + limit)
      ).map(flowSummary),
    );
  });
  router.get('/deployment-flows/preview/:recipeId', async (req, res) =>
    res.json(
      await guided.preview(
        req.tenant.id,
        req.params.recipeId,
        futureSchema.optional().parse(req.query.future),
        purposeSchema.optional().parse(req.query.purpose),
        z.enum(['true', 'false']).optional().parse(req.query.replaceOtherLines) === 'true',
        companionTargetsFromQuery(req.query),
      ),
    ),
  );
  router.get('/deployment-flows/:id', (req, res) => {
    const plan = store.get('deploymentFlow', req.params.id, req.tenant.id);
    if (!plan) return res.status(404).json({ error: 'Deployment not found in this customer.' });
    const job = plan.jobId && store.get('job', plan.jobId, req.tenant.id);
    // The scheduler creates the next job only when the worker is free, so a flow can wait without one.
    const waits = plan.status === 'active' && !['queued', 'running'].includes(job?.status);
    res.json({
      ...flowSummary(plan),
      ...(waits &&
        worker.waitingFor(
          { tenantId: req.tenant.id, kind: 'build', status: 'queued' },
          (tenantId) => canAccess(req.user, tenantId),
        )),
      recovery: guided.recovery(plan),
      tasks: (plan.jobs || []).map((id) => {
        const job = store.get('job', id, req.tenant.id);
        return { id, kind: job?.kind, status: job?.status };
      }),
    });
  });
  router.post('/deployment-flows', async (req, res) => {
    let flow;
    try {
      flow = await guided.start(req.tenant.id, req.body, req.user.id);
    } catch (error) {
      const status = error instanceof z.ZodError ? 400 : (error.status ?? error.statusCode);
      if (!Number.isInteger(status) || status < 400 || status >= 500) throw error;
      const message =
        error instanceof z.ZodError
          ? error.issues
              .map((issue) =>
                issue.path.length ? issue.path.join('.') + ': ' + issue.message : issue.message,
              )
              .join(' ')
          : error.message;
      return res.status(status).json(refusal({ error: message, code: error.code }));
    }
    res.status(202).json(flow);
  });
  router.post('/deployment-flows/:id/resume', (req, res) =>
    res.json(guided.resume(req.tenant.id, req.params.id)),
  );
  router.post('/deployment-flows/:id/cancel', (req, res) =>
    res.json(guided.cancel(req.tenant.id, req.params.id)),
  );
}
