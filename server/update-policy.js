import { queueFollowupCheck } from './winget-check.js';
import { publicationInDirectory } from './write-gate.js';
import { retentionStatus } from './retention-status.js';
import { storedAssignmentStatus } from './assignment-evidence.js';
import {
  assertDeploymentPolicyAvailable,
  assertReviewedSubscriptionChange,
  deploymentPolicyBlocker,
} from './deployment-flow-policy.js';
// One update policy per application profile. It is a view over the existing automation record
// (subscription), inheritance, rings and retention, so existing customers keep their behaviour.
import { z } from 'zod';
import { ringsSchema } from './domain.js';
import {
  assignmentSweepCandidates,
  companionProtectsAvailable,
  inheritancePurposes,
  sweepSelectionContext,
} from './assignment-sweep-selection.js';

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
/** @type {['current', 'rings', 'upload', 'build', 'check', 'off']} */
export const policyModes = ['current', 'rings', 'upload', 'build', 'check', 'off'];
/** @type {['follow', 'install', 'update']} */
export const uploadChoices = ['follow', 'install', 'update'];

export function automaticallyAssignsUpdates(subscription) {
  return (
    subscription?.enabled &&
    subscription.autoPublish &&
    ['inherit', 'rings'].includes(subscription.assignmentMode || 'rings')
  );
}

export function transitionPolicyConflict(store, tenant, recipeId) {
  return tenant?.directoryId &&
    ['install', 'update'].some((purpose) => {
      const row = store.get('transitionPolicy', `${tenant.id}:${recipeId}:${purpose}`, tenant.id);
      return row?.enabled && row.directoryId === tenant.directoryId;
    })
    ? 'Disable the Version Transition policy for this profile before enabling Keep up to date or Update rings.'
    : null;
}

export function assertNoTransitionPolicy(store, tenant, recipeId) {
  const problem = transitionPolicyConflict(store, tenant, recipeId);
  if (problem) fail(problem);
}

// Each deployment of an application is its own line of versions: an installation app that new devices
// receive, or an update-only app that only updates existing installations. A new version belongs to the
// line it replaces, so the upload purpose follows the newest deployment unless the policy pins it. A policy
// saved before this choice existed follows the deployments as well: a default nobody chose must not leave a
// deployment line behind at an old version.
export const purposePinned = (sub) =>
  sub?.updatePurpose === 'install' || sub?.updatePurpose === 'update';
export const inheritanceBehaviorFor = (sub, line) =>
  (line && sub?.inheritanceBehaviors?.[line]) || sub?.inheritanceBehavior || 'preserve';
export function uploadPurpose(sub, publications = []) {
  if (sub?.updatePurpose === 'install') return false;
  if (sub?.updatePurpose === 'update') return true;
  const newest = publications
    .filter((p) => !p.deletedAt && !p.obsoleteCopy && p.appId)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  return newest ? !!newest.updatesOnly : false;
}
// The lines an application has in Intune, newest version first, so the console can say what each one gets.
export function deploymentLines(publications = []) {
  const lines = [];
  for (const purpose of [false, true]) {
    const rows = publications
      .filter((p) => !p.deletedAt && !p.obsoleteCopy && p.appId && !!p.updatesOnly === purpose)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    if (rows.length)
      lines.push({
        updatesOnly: purpose,
        label: purpose ? 'Update-only app' : 'Installation app',
        version: rows[0].version || '',
        appId: rows[0].appId,
        publicationId: rows[0].id,
        createdAt: rows[0].createdAt,
        versions: rows.length,
      });
  }
  return lines;
}
// Every deployment the application already has receives the new version, so an update-only app never
// succeeds an installation app on its own. A pinned choice still uploads exactly one kind of app.
export function uploadPurposes(sub, publications = []) {
  if (purposePinned(sub)) return [uploadPurpose(sub, publications)];
  const lines = deploymentLines(publications);
  return lines.length ? lines.map((l) => l.updatesOnly) : [false];
}

// Use the same coverage for the overview and attention items. Inheritance follows its reviewed
// sources, which may cover just one purpose even when the upload choice says to follow deployments.
export function policyDeployments(sub, publications = []) {
  const inheriting = sub?.assignmentMode === 'inherit',
    purposes = inheriting
      ? inheritancePurposes(sub, publications)
      : uploadPurposes(sub, publications);
  return deploymentLines(publications).map((line) => {
    const covered =
        !!(sub?.enabled && sub.autoBuild && sub.autoPublish) && purposes.includes(line.updatesOnly),
      sourceId =
        covered && inheriting
          ? sub.inheritanceSources
            ? sub.inheritanceSources[line.updatesOnly ? 'update' : 'install']
            : sub.inheritFromPublicationId
          : null,
      source = sourceId && publications.find((p) => p.id === sourceId && !p.deletedAt);
    return {
      ...line,
      covered,
      sourcePublicationId: sourceId || null,
      sourceVersion: source?.version || null,
      sourceAppId: source?.appId || null,
      sourceUpdatesOnly: source ? !!source.updatesOnly : null,
      ...(covered && inheriting
        ? { behavior: inheritanceBehaviorFor(sub, line.updatesOnly ? 'update' : 'install') }
        : {}),
    };
  });
}

export function describePolicy(sub, { publications = [] } = {}) {
  const uploadsUpdateOnly = uploadPurpose(sub, publications);
  const uploadLine = uploadsUpdateOnly
    ? 'They update existing installations only.'
    : 'New devices receive them as well.';
  const base = {
    deployments: policyDeployments(sub, publications),
    paused: !!sub?.paused,
    retirePrevious: false,
    supersedePrevious: false,
    keepTiming: false,
    behavior: null,
    sourcePublicationId: null,
    custom: false,
    uploadChoice:
      sub?.updatePurpose && uploadChoices.includes(sub.updatePurpose) ? sub.updatePurpose : null,
    uploadsUpdateOnly: null,
  };
  if (!sub?.enabled)
    return {
      ...base,
      paused: false,
      mode: 'off',
      label: 'Don’t update automatically',
      summary: 'New versions are not checked automatically.',
    };
  if (!sub.autoBuild)
    return {
      ...base,
      mode: 'check',
      label: 'Check for new versions only',
      summary: 'New versions are checked, but not built or uploaded.',
    };
  if (!sub.autoPublish)
    return {
      ...base,
      mode: 'build',
      label: 'Build new versions only',
      summary: 'New versions are packaged, but not uploaded to Intune.',
    };
  const mode = sub.assignmentMode || 'rings';
  if (mode === 'inherit') {
    const superseding =
        (sub.supersedePrevious ? ' Each new version supersedes the one it replaces.' : '') +
        (sub.inheritanceTiming === 'shift'
          ? ' Availability and deadlines keep the same timing for each new version.'
          : ''),
      keepTiming = sub.inheritanceTiming === 'shift';
    if (sub.inheritanceSources) {
      const behind = base.deployments.find((line) => !line.covered);
      return {
        ...base,
        mode: 'current',
        deploymentScope: 'all',
        lineLeftBehind: behind ? { label: behind.label, version: behind.version || null } : null,
        label: 'Keep up to date',
        behavior: 'preserve',
        retirePrevious: !!sub.retirePreviousAssignments,
        supersedePrevious: !!sub.supersedePrevious,
        keepTiming,
        sourcePublicationIds: Object.values(sub.inheritanceSources),
        summary:
          (behind
            ? `Each deployment included in this policy gets the new version with its own assignments and purpose. The ${behind.label.toLowerCase()} is excluded and stays at ${behind.version}.`
            : 'Each existing Install and Update deployment gets the new version with its own assignments and purpose.') +
          (sub.retirePreviousAssignments
            ? ' Previous assignments are removed after the replacement is confirmed.'
            : ' Previous assignments are kept.') +
          superseding,
      };
    }
    const source = publications.find((p) => p.id === sub.inheritFromPublicationId),
      updateOnly = inheritanceBehaviorFor(sub) === 'updateOnly';
    const purpose = updateOnly || !!source?.updatesOnly;
    // One reviewed source covers one deployment. Name the deployment this policy never touches, because
    // it stays at its old version silently until the operator reviews all deployments instead.
    const behind = deploymentLines(publications).find((l) => l.updatesOnly !== purpose);
    return {
      ...base,
      mode: 'current',
      label: 'Keep up to date',
      behavior: updateOnly ? 'updateOnly' : 'preserve',
      retirePrevious: !!sub.retirePreviousAssignments,
      sourcePublicationId: sub.inheritFromPublicationId || null,
      sourceVersion: source?.version || null,
      uploadsUpdateOnly: purpose,
      supersedePrevious: !!sub.supersedePrevious,
      keepTiming,
      deploymentScope: 'selected',
      lineLeftBehind: behind ? { label: behind.label, version: behind.version || null } : null,
      summary:
        (updateOnly
          ? 'Each new version only updates devices that already have the app; Available becomes Required.'
          : 'Each new version gets the current version’s assignments.') +
        (sub.retirePreviousAssignments
          ? updateOnly && source && !source.updatesOnly
            ? ' The installation app keeps its assignments, so new devices still get the app.'
            : ' The previous version’s assignments are removed once the new ones are confirmed.'
          : ' The previous version keeps its assignments.') +
        (behind
          ? ` The ${behind.label.toLowerCase()} is not updated by this policy and stays at ${behind.version || 'its current version'}; choose to update all deployments to include it.`
          : '') +
        superseding,
    };
  }
  if (
    !purposePinned(sub) &&
    deploymentLines(publications).length > 1 &&
    ['rings', 'none'].includes(mode)
  )
    return {
      ...base,
      mode: mode === 'rings' ? 'rings' : 'upload',
      label: mode === 'rings' ? 'Keep up to date with update rings' : 'Upload new versions only',
      uploadsUpdateOnly,
      summary:
        mode === 'rings'
          ? 'Each existing Install and Update deployment gets the new version through its update rings.'
          : 'Each existing Install and Update deployment gets the new version in Intune, without assignments.',
    };
  if (mode === 'rings')
    return {
      ...base,
      mode: 'rings',
      uploadsUpdateOnly,
      label: 'Keep up to date with update rings',
      summary: `Each new version is uploaded as ${uploadsUpdateOnly ? 'an update-only app' : 'an installation app'} and released through the update rings. ${uploadLine}`,
    };
  if (mode === 'none')
    return {
      ...base,
      mode: 'upload',
      uploadsUpdateOnly,
      label: 'Upload new versions only',
      summary: `Each new version is uploaded to Intune as ${uploadsUpdateOnly ? 'an update-only app' : 'an installation app'}, without assignments. ${uploadLine}`,
    };
  return {
    ...base,
    mode: 'custom',
    custom: true,
    label: 'Custom: fixed targets',
    summary:
      'New update apps are assigned to the targets saved in an earlier deployment. Later changes in Intune are not copied. Choose another policy to replace it.',
  };
}

export class UpdatePolicies {
  constructor(store, { worker, assignmentInheritance, retention = null }) {
    this.store = store;
    this.worker = worker;
    this.assignmentInheritance = assignmentInheritance;
    this.retention = retention;
  }
  subscription(tenantId, recipeId) {
    return this.store.get('subscription', `${tenantId}:${recipeId}`);
  }
  sources(tenantId, recipeId) {
    const tenant = this.store.get('tenant', tenantId);
    return this.store
      .all('publication', tenantId)
      .filter(
        (p) =>
          p.recipeId === recipeId &&
          p.appId &&
          !p.deletedAt &&
          tenant &&
          publicationInDirectory(tenant, p) &&
          !this.store.get('appRemoval', tenantId + ':' + p.appId),
      )
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((p) => ({
        publicationId: p.id,
        appId: p.appId,
        version: p.version,
        updatesOnly: !!p.updatesOnly,
        createdAt: p.createdAt,
        configurationComplete: !p.configurationStatus || p.configurationStatus === 'completed',
        assignmentsInheritedAt: p.assignmentsInheritedAt || null,
        assignmentsRetiredAt: p.assignmentsRetiredAt || null,
      }));
  }
  view(tenant, recipeId) {
    const recipe = this.store.get('recipe', recipeId, tenant.id);
    if (!recipe) fail('Application not found in this customer', 404);
    const sub = this.subscription(tenant.id, recipeId),
      allPublications = this.store.all('publication', tenant.id),
      publications = allPublications.filter((p) => p.recipeId === recipeId),
      sources = this.sources(tenant.id, recipeId);
    const olderAssigned = assignmentSweepCandidates(
      sub,
      publications,
      sweepSelectionContext(
        allPublications,
        this.store.all('subscription', tenant.id),
        this.store.all('appRemoval', tenant.id),
        this.store.all('deploymentLink', tenant.id),
      ),
    ).flatMap(({ candidates }) =>
      candidates.map((p) => ({
        publicationId: p.id,
        version: p.version,
        kind: p.updatesOnly ? 'Update-only' : 'Install',
        state: !sub.retirePreviousAssignments
          ? 'kept'
          : p.assignmentSweep && p.assignmentSweep.outcome !== 'queued'
            ? p.assignmentSweep.outcome
            : 'pending',
        ...(p.assignmentSweep?.reason ? { reason: p.assignmentSweep.reason } : {}),
      })),
    );
    const policy = describePolicy(sub, { publications });
    const assignmentStatus = storedAssignmentStatus(this.store, tenant, this.store.now());
    const byId = new Map(publications.map((p) => [p.id, p]));
    const recommended = sources.find(
      (s) => s.configurationComplete && assignmentStatus(byId.get(s.publicationId)) === true,
    );
    const rings = ringsSchema.safeParse(
      sub?.rings || this.store.get('ringTemplate', tenant.id)?.rings,
    );
    const retention =
        this.retention?.policy(tenant, recipeId) ||
        this.store.get('profileRetention', `${tenant.id}:${recipeId}`, tenant.id),
      automaticRetention = this.store.get(
        'retentionAutomation',
        `${tenant.id}:${recipeId}`,
        tenant.id,
      );
    const intune = retentionStatus(this.store, tenant, recipe, { intune: true });
    const deploymentBlocker = deploymentPolicyBlocker(this.store, tenant.id, recipeId);
    return {
      recipeId,
      ...(deploymentBlocker ? { deploymentBlocker } : {}),
      ...(olderAssigned.length ? { olderAssigned } : {}),
      connected: !!tenant.directoryId,
      policy,
      sources,
      lines: deploymentLines(publications),
      recommendedSourceId: recommended?.publicationId || null,
      rings: {
        configured: rings.success,
        count: rings.success ? rings.data.length : 0,
        requiredOnly: rings.success && rings.data.every((r) => r.intent === 'required'),
        profileRings: !!sub?.rings,
      },
      retention: {
        enabled: !!retention?.enabled,
        keepVersions: retention?.keepVersions || null,
        minAgeDays: retention?.minAgeDays ?? null,
        intuneApps: intune.enabled,
        intune,
        localArtifacts: retention?.localArtifacts !== false,
        source: retention?.source || 'application',
        automatic: !!automaticRetention?.enabled,
      },
      intervalHours: tenant.settings?.catalogIntervalHours || 24,
      lastCheckedAt: sub?.lastCheckedAt || null,
      updatedAt: sub?.updatedAt || null,
    };
  }
  // Validates and saves the automation record. Shared by the update-policy and legacy automation routes.
  async saveSubscription(tenant, recipeId, body, actor, onSave = undefined) {
    if (!this.store.get('recipe', recipeId, tenant.id))
      fail('recipe not found in this customer', 404);
    const old = this.subscription(tenant.id, recipeId);
    const data = z
      .object({
        enabled: z.boolean(),
        autoBuild: z.boolean(),
        autoPublish: z.boolean().default(false),
        assignmentMode: z
          .enum(['none', 'rings', 'direct', 'inherit'])
          .default(old?.assignmentMode || (old?.autoPublish ? 'rings' : 'none')),
      })
      .parse(body);
    const extra = z
      .object({
        paused: z.boolean().optional(),
        retirePreviousAssignments: z.boolean().optional(),
        supersedePrevious: z.boolean().optional(),
        inheritanceTiming: z.enum(['copy', 'shift']).optional(),
        updatePurpose: z.enum(['follow', 'install', 'update']).optional(),
      })
      .parse({
        paused: body.paused,
        retirePreviousAssignments: body.retirePreviousAssignments,
        supersedePrevious: body.supersedePrevious,
        inheritanceTiming: body.inheritanceTiming,
        updatePurpose: body.updatePurpose,
      });
    if (automaticallyAssignsUpdates(data)) assertNoTransitionPolicy(this.store, tenant, recipeId);
    if (data.autoPublish) {
      if (!data.enabled || !data.autoBuild || !tenant.directoryId)
        fail(
          'Automatic publishing needs a connected customer, scheduled discovery and automatic builds',
          400,
        );
      if (data.assignmentMode === 'rings') {
        const rings = ringsSchema.safeParse(
          old?.rings || this.store.get('ringTemplate', tenant.id)?.rings,
        );
        if (!rings.success)
          fail(
            'Set up update rings first. Automatic update rollouts need Required assignment rings.',
            400,
          );
        if (rings.data.some((r) => r.intent !== 'required'))
          fail('Automatic update rollouts need Required assignment rings', 400);
      }
    }
    if (data.assignmentMode === 'direct' && !old?.directAssignment)
      fail('Configure saved assignment targets through Deploy to Intune first', 400);
    let inheritance = {};
    if (data.assignmentMode === 'inherit') {
      // Reviewing either set of sources creates a new inheritance policy ID.
      if (body.sourcesRevision || body.inheritanceRevision)
        assertDeploymentPolicyAvailable(this.store, tenant.id, recipeId);
      if (body.sourcesRevision)
        inheritance = await this.assignmentInheritance.configureAll(
          tenant,
          recipeId,
          body.sourcesRevision,
        );
      else if (body.inheritanceRevision)
        inheritance = {
          ...(await this.assignmentInheritance.configure(tenant, recipeId, body)),
          inheritanceSources: null,
        };
      else if (
        old?.assignmentMode !== 'inherit' ||
        (!old.inheritFromPublicationId && !Object.keys(old.inheritanceSources || {}).length) ||
        !old.inheritancePolicyId
      )
        fail('Select and review an assignment source first.', 400);
      this.assignmentInheritance.directory(tenant);
    }
    if (automaticallyAssignsUpdates(data)) assertNoTransitionPolicy(this.store, tenant, recipeId);
    /** @type {Record<string, unknown>} */
    let companion = body.updateCompanion === false ? { updateCompanion: undefined } : {};
    if (old?.updateCompanion && body.updateCompanion !== false && inheritance.inheritancePolicyId) {
      const previous = old.inheritanceSources?.update || old.updateCompanion.sourcePublicationId;
      const selected =
        inheritance.inheritFromPublicationId &&
        this.store.get('publication', inheritance.inheritFromPublicationId, tenant.id);
      const selectedForUpdate =
        selected && (selected.updatesOnly || inheritance.inheritanceBehavior === 'updateOnly');
      if (selectedForUpdate && selected.id !== previous)
        fail('Turn off the update-only companion before selecting a different Update source.', 409);
      const install =
        inheritance.inheritanceSources?.install || (selected && !selectedForUpdate && selected.id);
      const followInstall = install && !companionProtectsAvailable(old, install);
      companion = {
        inheritanceSources: {
          ...(followInstall ? { install } : {}),
          update: previous,
        },
        inheritFromPublicationId: null,
        inheritanceBehaviors: {
          ...(followInstall ? { install: 'preserve' } : {}),
          update: 'updateOnly',
        },
      };
    }
    const next = {
      ...old,
      id: `${tenant.id}:${recipeId}`,
      tenantId: tenant.id,
      recipeId,
      ...data,
      ...inheritance,
      ...(inheritance.inheritancePolicyId ? { inheritanceBehaviors: undefined } : {}),
      ...companion,
      ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined)),
      ...(data.enabled ? {} : { paused: false }),
    };
    const current = this.subscription(tenant.id, recipeId);
    const write = assertReviewedSubscriptionChange(this.store, current, next);
    if (current?.updatedAt !== old?.updatedAt)
      fail('Automation changed while reviewing. Reload and try again.', 400);
    if (
      body.expectedUpdatedAt !== undefined &&
      (body.expectedUpdatedAt || null) !== (old?.updatedAt || null)
    )
      throw Object.assign(
        Error(
          'The update policy changed since you opened it. Review its current settings before saving.',
        ),
        { status: 409, code: 'UPDATE_POLICY_CHANGED' },
      );
    return this.store.transaction(() => {
      const value = write ? this.store.put('subscription', next) : current;
      this.store.audit(actor, tenant.id, 'automation.configured', {
        ...data,
        ...inheritance,
        ...extra,
      });
      onSave?.(value);
      return value;
    });
  }
  async save(tenant, recipeId, input, actor) {
    const body = z
      .object({
        mode: z.enum(policyModes),
        deploymentScope: z.enum(['all', 'selected']).default('selected'),
        sourcesRevision: z.string().optional(),
        behavior: z.enum(['preserve', 'updateOnly']).default('preserve'),
        sourcePublicationId: z.string().min(1).max(200).optional(),
        inheritanceRevision: z.string().min(1).max(200).optional(),
        retirePrevious: z.boolean().default(true),
        supersedePrevious: z.boolean().default(false),
        keepTiming: z.boolean().optional(),
        updateCompanion: z.literal(false).optional(),
        uploadAs: z.enum(uploadChoices).default('follow'),
        expectedUpdatedAt: z.string().nullable(),
      })
      .strict()
      .parse(input);
    if (['current', 'rings'].includes(body.mode))
      assertNoTransitionPolicy(this.store, tenant, recipeId);
    const old = this.subscription(tenant.id, recipeId);
    const flags = {
      off: [false, false, false],
      check: [true, false, false],
      build: [true, true, false],
      upload: [true, true, true],
      rings: [true, true, true],
      current: [true, true, true],
    }[body.mode];
    const request = {
      enabled: flags[0],
      autoBuild: flags[1],
      autoPublish: flags[2],
      expectedUpdatedAt: body.expectedUpdatedAt,
      paused: old?.paused && flags[0] ? old.paused : false,
      updatePurpose: body.uploadAs,
      updateCompanion: body.updateCompanion,
    };
    if (body.mode === 'upload') request.assignmentMode = 'none';
    else if (body.mode === 'rings') request.assignmentMode = 'rings';
    else if (body.mode === 'current') {
      request.assignmentMode = 'inherit';
      request.retirePreviousAssignments = body.retirePrevious;
      request.supersedePrevious = body.supersedePrevious;
      // Omitted by clients that predate the choice, which then leave it as saved.
      if (body.keepTiming !== undefined)
        request.inheritanceTiming = body.keepTiming ? 'shift' : 'copy';
      if (body.deploymentScope === 'all') {
        if (body.behavior !== 'preserve')
          fail('Each deployment keeps its own purpose and assignment intents.', 400);
        if (!body.sourcesRevision)
          fail('Review assignments for all current deployments first.', 400);
        request.sourcesRevision = body.sourcesRevision;
      } else {
        const unchanged =
          old?.assignmentMode === 'inherit' &&
          old.inheritFromPublicationId &&
          old.inheritancePolicyId &&
          (!body.sourcePublicationId ||
            body.sourcePublicationId === old.inheritFromPublicationId) &&
          inheritanceBehaviorFor(old) === body.behavior;
        if (!unchanged) {
          if (!body.sourcePublicationId || !body.inheritanceRevision)
            fail('Review the current version’s assignments before saving this policy.', 400);
          Object.assign(request, {
            inheritFromPublicationId: body.sourcePublicationId,
            inheritanceRevision: body.inheritanceRevision,
            inheritanceBehavior: body.behavior,
          });
        }
      }
    } else
      request.assignmentMode =
        old?.assignmentMode && old.assignmentMode !== 'direct' ? old.assignmentMode : 'none';
    let checkDeferred = false;
    const saved = await this.saveSubscription(tenant, recipeId, request, actor, (subscription) => {
      this.store.audit(actor, tenant.id, 'update.policy.saved', {
        recipeId,
        mode: body.mode,
        uploadAs: body.uploadAs,
        behavior: body.mode === 'current' ? body.behavior : undefined,
        retirePrevious: body.mode === 'current' ? body.retirePrevious : undefined,
        supersedePrevious: body.mode === 'current' ? body.supersedePrevious : undefined,
        keepTiming: body.mode === 'current' ? body.keepTiming : undefined,
      });
      // A policy that publishes applies to the current version straight away, as resuming does, rather
      // than at the next scheduled check: a version already in Intune gets the deployments and
      // assignments the policy now describes without waiting up to a day.
      if (
        subscription.enabled &&
        subscription.autoBuild &&
        subscription.autoPublish &&
        !subscription.paused
      )
        checkDeferred = !queueFollowupCheck(this.worker, tenant.id, recipeId);
    });
    return {
      ...this.view(tenant, recipeId),
      saved: checkDeferred ? this.subscription(tenant.id, recipeId).updatedAt : saved.updatedAt,
      ...(checkDeferred ? { checkDeferred } : {}),
    };
  }
  pause(tenant, recipeId, input, actor) {
    const { paused, expectedUpdatedAt } = z
      .object({ paused: z.boolean(), expectedUpdatedAt: z.string().nullable() })
      .strict()
      .parse(input);
    const old = this.subscription(tenant.id, recipeId);
    if (!this.store.get('recipe', recipeId, tenant.id))
      fail('Application not found in this customer', 404);
    if (!old?.enabled) fail('Automatic updates are off for this application.');
    const next = { ...old, paused };
    const write = assertReviewedSubscriptionChange(this.store, old, next);
    if ((old.updatedAt || null) !== (expectedUpdatedAt || null))
      fail('The update policy changed since you opened it. Reload and review it again.');
    let checkDeferred = false;
    this.store.transaction(() => {
      if (write) this.store.put('subscription', next);
      this.store.audit(actor, tenant.id, paused ? 'updates.paused' : 'updates.resumed', {
        recipeId,
      });
      // Resuming checks for the current version straight away, so a version found while paused continues.
      if (!paused) checkDeferred = !queueFollowupCheck(this.worker, tenant.id, recipeId);
    });
    return { ...this.view(tenant, recipeId), ...(checkDeferred ? { checkDeferred } : {}) };
  }
}

export function registerUpdatePolicies(scoped, { updatePolicies }) {
  scoped.get('/recipes/:id/update-policy', (req, res) =>
    res.json(updatePolicies.view(req.tenant, req.params.id)),
  );
  scoped.put('/recipes/:id/update-policy', async (req, res) =>
    res.json(await updatePolicies.save(req.tenant, req.params.id, req.body, req.user.id)),
  );
  scoped.post('/recipes/:id/update-policy/pause', (req, res) =>
    res.json(updatePolicies.pause(req.tenant, req.params.id, req.body, req.user.id)),
  );
}
