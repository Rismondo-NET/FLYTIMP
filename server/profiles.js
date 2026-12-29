import { recipeIdentity } from './reuse.js';
import { defaults, settingsSchema, profileNameSchema } from './domain.js';
export { profileNameSchema };

export const profileNameKey = (name) =>
  String(name || 'Default')
    .normalize('NFKC')
    .trim()
    .toLowerCase();
export const profileLabel = (r) =>
  r.profileName && r.profileName !== 'Default' ? r.profileName : r.name;
export const effectiveSettings = (tenant, recipe) =>
  settingsSchema.parse({
    ...defaults,
    ...tenant.settings,
    ...recipe.profileSettings,
    codeSigning: tenant.settings?.codeSigning || defaults.codeSigning,
  });

// Recipe IDs remain the durable deployment profile IDs. Never rewrite dependent records.
export function profileRecord(value) {
  return {
    ...value,
    applicationId: recipeIdentity(value),
    profileName: profileNameSchema.parse(value.profileName || 'Default'),
    isDefaultProfile: value.isDefaultProfile ?? true,
  };
}
export function migrateProfiles(store) {
  store.transaction(() => {
    for (const old of store.all('recipe'))
      if (!old.applicationId || !old.profileName || old.isDefaultProfile === undefined) {
        const peers = store
          .all('recipe', old.tenantId)
          .filter((r) => r.id !== old.id && recipeIdentity(r) === recipeIdentity(old));
        const hasDefault = peers.some((r) => r.isDefaultProfile === true);
        let importedName = 'Default',
          suffix = 1;
        if (hasDefault) {
          do {
            importedName = `Imported profile ${suffix++}`;
          } while (
            peers.some((r) => profileNameKey(r.profileName) === profileNameKey(importedName))
          );
        }
        const value = profileRecord({
          ...old,
          profileName: old.profileName || importedName,
          isDefaultProfile: old.isDefaultProfile ?? !hasDefault,
        });
        // Preserve timestamps as well as all original fields during migration.
        store.rewrite('recipe', old.id, JSON.stringify(value));
      }
    if (!store.get('migration', 'deployment-profiles-v1'))
      store.put('migration', { id: 'deployment-profiles-v1' });
  });
}

function localTargets(store, tenantId, recipeId) {
  const subscription = store
    .all('subscription', tenantId)
    .find(
      (s) =>
        s.recipeId === recipeId &&
        s.enabled &&
        s.autoPublish &&
        (s.assignmentMode || 'rings') === 'rings',
    );
  return [
    ...(subscription ? subscription.rings || store.get('ringTemplate', tenantId)?.rings || [] : []),
    ...store
      .all('rollout', tenantId)
      .filter((r) => r.recipeId === recipeId)
      .flatMap((r) =>
        (r.rings || []).filter(
          (x) => x.status === 'assigned' || ['active', 'paused'].includes(r.status),
        ),
      ),
    ...store
      .all('job', tenantId)
      .filter(
        (j) =>
          j.kind === 'assign' &&
          j.payload.recipeId === recipeId &&
          ['queued', 'running', 'succeeded', 'failed', 'interrupted', 'recovered'].includes(
            j.status,
          ),
      )
      .map((j) => j.payload.assignment)
      .filter(Boolean),
  ];
}
function remoteTargets(rows) {
  return rows
    .filter((a) => !a.target?.['@odata.type']?.includes('exclusion'))
    .map((a) => ({
      target: a.target?.groupId
        ? 'groups'
        : a.target?.['@odata.type']?.includes('allDevices')
          ? 'allDevices'
          : 'allUsers',
      groupIds: a.target?.groupId ? [a.target.groupId] : [],
      excludeGroupIds: [],
    }));
}
export function targetsOverlap(a, b) {
  if (a.target !== 'groups' || b.target !== 'groups') return true;
  return (a.groupIds || []).some(
    (id) =>
      (b.groupIds || []).includes(id) &&
      !(a.excludeGroupIds || []).includes(id) &&
      !(b.excludeGroupIds || []).includes(id),
  );
}
export async function profileWarnings(store, tenant, recipeId, proposed = [], graph) {
  if (!recipeId) return []; // Legacy rollout records may not carry a profile reference.
  const recipe = store.get('recipe', recipeId, tenant.id);
  if (!recipe) return [];
  const peers = store
    .all('recipe', tenant.id)
    .filter((r) => r.id !== recipeId && recipeIdentity(r) === recipeIdentity(recipe));
  if (!peers.length) return [];
  const warnings = [],
    targets = new Map([recipe, ...peers].map((r) => [r.id, localTargets(store, tenant.id, r.id)]));
  targets.get(recipeId).push(...proposed);
  if (graph && tenant.directoryId) {
    const bindings = [
      ...store.all('publication', tenant.id),
      ...store.all('deploymentLink', tenant.id),
    ].filter((p) => !p.deletedAt && targets.has(p.recipeId));
    for (const p of bindings) {
      try {
        targets
          .get(p.recipeId)
          .push(
            ...remoteTargets(
              await graph.list(tenant, `/deviceAppManagement/mobileApps/${p.appId}/assignments`),
            ),
          );
      } catch (e) {
        warnings.push({
          profileId: p.recipeId,
          profileName: profileLabel(store.get('recipe', p.recipeId, tenant.id)),
          message: 'Live targeting could not be verified. Review Intune before assigning.',
        });
      }
    }
  }
  for (const peer of peers)
    if (targets.get(recipeId).some((a) => targets.get(peer.id).some((b) => targetsOverlap(a, b))))
      warnings.push({
        profileId: peer.id,
        profileName: profileLabel(peer),
        message:
          'Potential overlapping targeting with another configuration. Review groups, exclusions and assignment filters; configurations may compete on the same device.',
      });
  return warnings;
}
