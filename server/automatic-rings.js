import { compareVersions, ringsSchema } from './domain.js';
import { assertPublicationInstallerVersion } from './installer-version-gate.js';

/** Resolve a legacy automatic policy, retaining any recorded mode for an existing upload. */
export function effectiveAssignmentMode(subscription, publication = undefined) {
  return subscription?.assignmentMode || publication?.assignmentMode || 'rings';
}

export function usesAutomaticRings(subscription, publication = undefined) {
  return (
    !!subscription?.enabled &&
    !!subscription.autoPublish &&
    (!publication ||
      !['install', 'update'].includes(subscription.updatePurpose) ||
      !!publication.updatesOnly === (subscription.updatePurpose === 'update')) &&
    effectiveAssignmentMode(subscription, publication) === 'rings'
  );
}

/** @param {unknown} rings */
export function requiredRolloutRings(rings) {
  const parsed = ringsSchema.safeParse(rings);
  return parsed.success && parsed.data.every((ring) => ring.intent === 'required')
    ? parsed.data
    : null;
}

export const activeVersionTransition = (transition) =>
  !['completed', 'cancelled'].includes(transition.status);

const line = (recipeId, updatesOnly) => `${recipeId}:${!!updatesOnly}`;
export const rolloutLine = (publication) => line(publication.recipeId, publication.updatesOnly);

export function automaticRolloutState(store, tenantId, publications, rollouts, transitions) {
  const publicationIds = new Map(publications.map((p) => [p.id, p])),
    assigned = new Set(),
    active = new Set(),
    highest = new Map(),
    removals = new Set(store.all('appRemoval', tenantId).map((r) => r.id)),
    transitionRecipes = new Set(transitions.filter(activeVersionTransition).map((p) => p.recipeId)),
    policies = new Set(
      store
        .all('transitionPolicy', tenantId)
        .filter((p) => p.enabled)
        .map((p) => `${p.recipeId}:${p.purpose}`),
    );
  const recordRollout = (rollout) => {
    if (rollout.status === 'cancelled' && rollout.code?.startsWith('WRITE_')) return;
    assigned.add(rollout.publicationId);
    if (['active', 'paused'].includes(rollout.status)) active.add(rollout.recipeId);
    const key = line(
      rollout.recipeId,
      rollout.updatesOnly ?? publicationIds.get(rollout.publicationId)?.updatesOnly,
    );
    const previous = highest.get(key);
    if (!previous || compareVersions(rollout.version, previous.version) > 0)
      highest.set(key, rollout);
  };
  rollouts.forEach(recordRollout);
  return { assigned, active, highest, removals, transitionRecipes, policies, recordRollout };
}

export function automaticRolloutBlockers(sub, pub, state) {
  const key = rolloutLine(pub),
    previous = state.highest.get(key),
    blockers = [];
  if (sub.paused) blockers.push('the update policy is paused');
  if (pub.configurationStatus === 'pending') blockers.push('Intune configuration is pending');
  if (pub.configurationStatus === 'failed') blockers.push('Intune configuration failed');
  if (state.assigned.has(pub.id)) blockers.push('this upload already has a rollout');
  if (state.active.has(pub.recipeId)) blockers.push('another rollout is active or paused');
  if (previous && compareVersions(previous.version, pub.version) >= 0)
    blockers.push(
      `version ${previous.version} ${previous.status === 'completed' ? 'already rolled out' : 'already has a rollout'}`,
    );
  if (state.removals.has(`${pub.tenantId}:${pub.appId}`))
    blockers.push('app removal is in progress');
  if (state.transitionRecipes.has(pub.recipeId)) blockers.push('a version transition is active');
  if (state.policies.has(`${pub.recipeId}:${pub.updatesOnly ? 'update' : 'install'}`))
    blockers.push('a version transition policy handles this deployment');
  return blockers;
}

export function automaticRolloutGuardBlocker(store, deployment, pub) {
  try {
    assertPublicationInstallerVersion(store, pub);
    deployment?.assertLifecycleAvailable?.(pub.tenantId, pub.appId, pub.recipeId);
  } catch (error) {
    if (error?.code === 'INSTALLER_VERSION_MISMATCH') return 'The installer version needs review.';
    if (error?.code === 'CONFIGURATION_OPERATION_PENDING')
      return 'Intune configuration is pending.';
    if (error?.status === 409) return error.message;
    return 'A deployment safety check also blocks this publication.';
  }
  return null;
}
