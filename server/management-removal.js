import { z } from 'zod';
import { isAssignmentSweep } from './assignment-sweep-selection.js';
import { hash } from './reuse.js';
import { profileLabel } from './profiles.js';
import { protectionReasons } from './retention-recovery.js';
import { protectionIndex } from './protection-index.js';

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
export function fullAdministrator(store, user) {
  if (!user || user.role !== 'admin' || user.disabled || user.portalOnly) return false;
  const providerId = user.providerId || 'local',
    policy = store.get('authPolicy', 'console');
  if (policy?.mode === 'single' && policy.providerId !== providerId) return false;
  if (providerId === 'local')
    return (policy?.mode === 'single' || policy?.localEnabled !== false) && !!user.passwordHash;
  return !!store.get('authProvider', providerId)?.enabled;
}
export function protectLastAdministrator(store, old, replacement) {
  if (
    fullAdministrator(store, old) &&
    !fullAdministrator(store, replacement) &&
    !store.all('user').some((u) => u.id !== old.id && fullAdministrator(store, u))
  )
    fail(
      'The last enabled full administrator cannot be deleted, disabled or demoted. Add another administrator with a working sign-in method first.',
    );
}

const policies = [
  'subscription',
  'transitionPolicy',
  'profileRetention',
  'retentionAutomation',
  'intuneRetention',
  'intuneRetentionAutomation',
  'profileDependencies',
];
// Operator-facing wording for each kind of blocking work, naming where it is resolved.
const blockingWork = {
  deploymentFlow:
    'A guided deployment of this application is still running or needs attention. Continue it or cancel its remaining steps first.',
  job: 'A job for this application is queued or running. Wait until it has finished.',
  rollout:
    'An update-ring rollout of this application is unfinished. Finish or cancel it in Update rings first.',
  versionTransition:
    'A version transition of this application is unfinished. Finish or cancel it in Version transitions first.',
  campaignTarget:
    'An application set campaign still includes this application. Finish or cancel it in App sets & campaigns first.',
  mspBulkTarget:
    'An MSP bulk operation still includes this application. Finish or cancel it in the MSP dashboard first.',
  automationJob:
    'An automation API job for this application is queued or running. Wait until it has finished.',
  desiredPlan:
    'A desired-configuration change for this application is unfinished. Finish or cancel it in Deployments first.',
  intuneConfigurationOperation:
    'An Intune configuration change for this application is unfinished. Retry or cancel it in Intune configuration first.',
};
const inheritanceSourceIds = (subscription) =>
  Object.values(
    subscription.inheritanceSources || { selected: subscription.inheritFromPublicationId },
  ).filter(Boolean);

function removalReferences(store, tenant, id) {
  const automation = policies.flatMap((kind) =>
    store
      .all(kind, tenant.id)
      .filter((r) => r.recipeId === id)
      .map((record) => ({ kind, record })),
  );
  const publications = store.all('publication', tenant.id),
    sourceIds = new Set(publications.filter((p) => p.recipeId === id).map((p) => p.id)),
    dependents = store
      .all('subscription', tenant.id)
      .filter(
        (s) =>
          s.recipeId &&
          s.recipeId !== id &&
          s.assignmentMode === 'inherit' &&
          inheritanceSourceIds(s).some((sourceId) => sourceIds.has(sourceId)),
      )
      .map((subscription) => ({
        subscription,
        recipe:
          store.get('recipe', subscription.recipeId, tenant.id) ||
          store.get('removedRecipe', subscription.recipeId, tenant.id),
        sources: publications.filter((p) => inheritanceSourceIds(subscription).includes(p.id)),
        publications: publications.filter(
          (p) => p.recipeId === subscription.recipeId && !p.deletedAt,
        ),
      }));
  return {
    automation,
    dependents,
    publications: publications.filter((p) => p.recipeId === id && !p.deletedAt),
  };
}

export function profileRemovalPreview(store, tenant, id, { now = store.now } = {}) {
  const recipe = store.get('recipe', id, tenant.id);
  if (!recipe) fail('Application profile not found in this customer', 404);
  const builds = store.buildsForRecipe(tenant.id, id),
    buildIds = new Set(builds.map((b) => b.id));
  const { automation, dependents, publications } = removalReferences(store, tenant, id),
    profileIds = new Set([id, ...dependents.map((d) => d.subscription.recipeId)]),
    reasons = [],
    // These references disappear only with this reviewed transaction. They still protect
    // local files and Intune deletion everywhere else. External subscriptions need consent below.
    protection = protectionIndex(store, undefined, [
      ...automation.map(({ kind, record }) => ({ kind, id: record.id, tenantId: tenant.id })),
      ...dependents.map(({ subscription }) => ({
        kind: 'subscription',
        id: subscription.id,
        tenantId: tenant.id,
      })),
    ]);
  const active = {
    deploymentFlow: ['active', 'attention'],
    job: ['queued', 'running'],
    rollout: ['active', 'paused', 'failed'],
    versionTransition: ['planned', 'active', 'paused', 'failed'],
    campaignTarget: ['pending', 'running', 'waiting', 'failed'],
    mspBulkTarget: ['pending', 'running', 'failed'],
    automationJob: ['queued', 'running'],
    desiredPlan: ['planned', 'queued', 'running', 'partial'],
    intuneConfigurationOperation: ['pending', 'running', 'failed'],
  };
  const work = [];
  for (const [kind, statuses] of Object.entries(active))
    for (const row of kind === 'job'
      ? store.overviews('job', tenant.id)
      : store.all(kind, tenant.id)) {
      if (
        !(kind === 'job' && isAssignmentSweep(row)) &&
        [row.recipeId, row.profileId, row.payload?.recipeId].some((recipeId) =>
          profileIds.has(recipeId),
        ) &&
        statuses.includes(row.status)
      ) {
        if (
          kind === 'desiredPlan' &&
          row.status === 'planned' &&
          Date.parse(row.expiresAt) <= now()
        )
          continue;
        work.push([kind, row.id, row.updatedAt, row.status]);
        reasons.push(blockingWork[kind]);
      }
    }
  for (const build of builds)
    reasons.push(
      ...protectionReasons(
        store,
        tenant.id,
        { recipeId: id, buildId: build.id, version: build.release?.version },
        protection,
      ),
    );
  reasons.push(...protectionReasons(store, tenant.id, { recipeId: id }, protection));
  for (const publication of publications)
    reasons.push(...protectionReasons(store, tenant.id, { appId: publication.appId }, protection));
  const unresolved = store
    .overviews('job', tenant.id)
    .filter(
      (j) =>
        profileIds.has(j.payload?.recipeId) &&
        j.kind === 'publish' &&
        ['failed', 'interrupted'].includes(j.status) &&
        j.uploadAttempted !== false,
    );
  if (unresolved.length) {
    reasons.push('Reconcile or delete the unresolved Intune upload first.');
    for (const row of unresolved) work.push(['job', row.id, row.updatedAt, row.status]);
  }
  const publicationView = (p) => ({
    id: p.id,
    appId: p.appId,
    recipeId: p.recipeId,
    name: `${p.name || p.displayName || profileLabel(store.get('recipe', p.recipeId, tenant.id) || store.get('removedRecipe', p.recipeId, tenant.id) || { name: p.recipeId || 'Unknown application' })} · ${p.updatesOnly ? 'Update' : 'Install'} · ${p.version || 'Unknown version'}`,
  });
  const preview = {
    id,
    name: profileLabel(recipe),
    reasons: [...new Set(reasons)],
    blockers: work.map(([kind, workId, , status]) => ({ kind, id: workId, status })),
    builds: buildIds.size,
    publications: publications.length,
    automaticPolicies: automation.filter((x) => x.record.enabled).length,
    inheritanceDependents: dependents.map(
      ({ subscription, recipe: dependent, sources, publications: apps }) => ({
        subscriptionId: subscription.id,
        recipeId: subscription.recipeId,
        name: dependent ? profileLabel(dependent) : subscription.recipeId,
        sources: sources.map(publicationView),
        publications: apps.map(publicationView),
      }),
    ),
  };
  return {
    ...preview,
    revision: hash({
      recipe,
      directoryId: tenant.directoryId || null,
      automation,
      dependents,
      work,
      preview,
      builds,
      publications,
    }),
  };
}
export function removeProfile(store, tenant, id, input, actor, { now = store.now } = {}) {
  const data = z
    .object({
      revision: z.string().min(1),
      // Accept the previous console's payload; profile removal no longer requires typing.
      confirmName: z.string().optional(),
      stopAutomaticInheritance: z.boolean().default(false),
    })
    .strict()
    .parse(input);
  try {
    return store.transaction(() => {
      const removed = store.get('removedRecipe', id, tenant.id);
      if (
        !store.get('recipe', id, tenant.id) &&
        removed?.removalRequest &&
        removed.removalDirectoryId === (tenant.directoryId || null) &&
        removed.removalRequest.revision === data.revision &&
        removed.removalRequest.stopAutomaticInheritance === data.stopAutomaticInheritance &&
        (data.confirmName === undefined || data.confirmName === profileLabel(removed))
      )
        return { removed: true, id };
      const preview = profileRemovalPreview(store, tenant, id, { now });
      if (preview.revision !== data.revision)
        fail('Application changed. Reload the removal preview.');
      if (data.confirmName !== undefined && preview.name !== data.confirmName)
        fail('Enter the exact application profile name to confirm removal.');
      if (preview.reasons.length) fail(preview.reasons.join(' '));
      if (preview.inheritanceDependents.length && !data.stopAutomaticInheritance)
        fail(
          'Review the dependent profiles and explicitly choose to stop automatic inheritance before removing this application.',
        );
      const recipe = store.get('recipe', id, tenant.id),
        removedAt = new Date(now()).toISOString();
      for (const dependent of preview.inheritanceDependents) {
        const subscription = store.get('subscription', dependent.subscriptionId, tenant.id);
        // Upload-only is the existing explicit state with no assignment follow-ups. Never
        // snapshot or rewrite live targets: current Intune assignments stay exactly as they are.
        store.put('subscription', {
          ...subscription,
          assignmentMode: 'none',
          inheritFromPublicationId: null,
          inheritanceSources: null,
          inheritancePolicyId: null,
          inheritanceDirectoryId: null,
          inheritanceBehavior: null,
          inheritanceTiming: 'copy',
          retirePreviousAssignments: false,
          supersedePrevious: false,
        });
        store.audit(actor, tenant.id, 'automation.inheritance.stopped', {
          recipeId: dependent.recipeId,
          name: dependent.name,
          subscriptionId: dependent.subscriptionId,
          previousAssignmentMode: 'inherit',
          assignmentMode: 'none',
          previousSources: dependent.sources,
          previousInheritance: {
            sourcePublicationId: subscription.inheritFromPublicationId || null,
            sources: subscription.inheritanceSources || null,
            policyId: subscription.inheritancePolicyId || null,
            behavior: subscription.inheritanceBehavior || 'preserve',
            timing: subscription.inheritanceTiming || 'copy',
            retirePreviousAssignments: !!subscription.retirePreviousAssignments,
            supersedePrevious: !!subscription.supersedePrevious,
          },
          publications: dependent.publications,
          removedRecipeId: id,
          removedName: preview.name,
          reason:
            'Operator explicitly stopped automatic assignment inheritance to remove its source profile. Existing Intune assignments are unchanged; future automatic uploads are unassigned.',
          revision: data.revision,
        });
      }
      store.put('removedRecipe', {
        ...recipe,
        removedAt,
        removedBy: actor,
        removalDirectoryId: tenant.directoryId || null,
        removalRequest: {
          revision: data.revision,
          stopAutomaticInheritance: data.stopAutomaticInheritance,
        },
      });
      for (const kind of policies)
        for (const row of store.all(kind, tenant.id).filter((r) => r.recipeId === id))
          store.put(kind, {
            ...row,
            enabled: false,
            autoBuild: false,
            autoPublish: false,
            ...(['retentionAutomation', 'intuneRetentionAutomation'].includes(kind)
              ? { generation: (row.generation || 0) + 1, status: 'disabled' }
              : {}),
            ...(kind === 'intuneRetention' ? { revision: (row.revision || 0) + 1 } : {}),
          });
      store.remove('recipe', id);
      store.remove('release', tenant.id + ':' + id);
      store.remove('deploymentLineObservation', tenant.id + ':' + id, tenant.id);
      store.remove('sourceIssue', tenant.id + ':' + id);
      store.audit(actor, tenant.id, 'application.removed', {
        recipeId: id,
        name: preview.name,
        buildsRetained: preview.builds,
        publicationsRetained: preview.publications,
        inheritanceStopped: preview.inheritanceDependents.map((d) => d.subscriptionId),
      });
      store.cleanupHistory?.record({
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        recipeId: id,
        applicationName: preview.name,
        kind: 'application-profile',
        outcome: 'deleted',
        at: removedAt,
        actor,
        automatic: false,
        bytes: 0,
        rule: 'Manual',
        reason: 'Application profile removed; package files and Intune apps retained',
        approval: { actor, at: removedAt },
      });
      return { removed: true, id };
    });
  } catch (error) {
    if (store.get('recipe', id, tenant.id))
      store.cleanupHistory?.record({
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        recipeId: id,
        kind: 'application-profile',
        outcome: error.status === 409 ? 'skipped' : 'failed',
        actor,
        automatic: false,
        rule: 'Manual',
        reason: error.message,
      });
    throw error;
  }
}
export function registerManagementRemoval(scoped, { store, now = store.now }) {
  scoped.get('/recipes/:id/deletion', (req, res) =>
    res.json(profileRemovalPreview(store, req.tenant, req.params.id, { now })),
  );
  scoped.delete('/recipes/:id', (req, res) =>
    res.json(removeProfile(store, req.tenant, req.params.id, req.body, req.user.id, { now })),
  );
}
