import { hash } from './reuse.js';

export function customerIntunePolicy(store, tenant) {
  const saved = store.get('customerIntuneRetention', tenant.id, tenant.id);
  return saved?.directoryId === (tenant.directoryId || '')
    ? saved
    : {
        id: tenant.id,
        tenantId: tenant.id,
        directoryId: tenant.directoryId || '',
        enabled: false,
        keepVersions: 2,
        minAgeDays: 7,
        intervalHours: 24,
        maxDeletionsPerRun: 20,
        revision: 0,
      };
}
export function intunePolicyContext(store, tenant, recipeId) {
  const id = tenant.id + ':' + recipeId,
    row = store.get('intuneRetention', id, tenant.id);
  const own = row?.directoryId === (tenant.directoryId || '') ? row : null;
  const combined = !own && store.get('profileRetention', id, tenant.id);
  const inherits = own?.mode === 'inherit' || (!own && !combined?.intuneApps);
  const customer = customerIntunePolicy(store, tenant);
  const policy =
    own && own.mode !== 'inherit'
      ? { ...own, source: 'intune' }
      : inherits
        ? { ...customer, id, recipeId, source: 'customer', inheritRevision: own?.revision || 0 }
        : {
            id,
            tenantId: tenant.id,
            recipeId,
            directoryId: tenant.directoryId || '',
            enabled: false,
            keepVersions: 2,
            minAgeDays: 7,
            revision: 0,
            source: 'intune',
          };
  return {
    policy: {
      ...policy,
      localArtifacts: false,
      intuneApps: true,
      protectedVersions: policy.protectedVersions || [],
    },
    combined: !inherits && !own ? combined : null,
    override: !!own && own.mode !== 'inherit',
    customer,
  };
}
export const intunePolicyKey = (policy) =>
  hash({
    source: policy.source,
    revision: policy.revision,
    inheritRevision: policy.inheritRevision || 0,
    directoryId: policy.directoryId,
  });
export const nextIntunePolicyRevision = (store, tenant, recipeId, policy) =>
  Math.max(
    store.get('intuneRetention', tenant.id + ':' + recipeId, tenant.id)?.revision || 0,
    policy.revision || 0,
  ) + 1;
export function retentionAuthorizationMatches(store, tenant, policy, row, { intune = false } = {}) {
  if (
    !policy.enabled ||
    !row?.enabled ||
    row.directoryId !== (tenant.directoryId || '') ||
    row.policyRevision !== (policy.revision || 0)
  )
    return false;
  if (!intune) return true;
  if (policy.source === 'customer') {
    const authorization = customerIntuneAuthorization(store, tenant);
    return (
      authorization.enabled &&
      row.customerGeneration === authorization.generation &&
      row.policyKey === intunePolicyKey(policy)
    );
  }
  return !row.customerGeneration && (!row.policyKey || row.policyKey === intunePolicyKey(policy));
}
// Display only: pending inheritance cannot stand in for a durable job authorization.
export function pendingCustomerIntuneStatus(store, tenant, policy, row, { intune = false } = {}) {
  if (!intune || row || policy.source !== 'customer') return null;
  const authorization = customerIntuneAuthorization(store, tenant);
  if (!authorization.enabled) return null;
  return {
    source: 'customer',
    enabled: true,
    status: 'scheduled',
    detail: 'Follows the customer default; first check pending',
    attention: false,
    nextRunAt: authorization.nextRunAt,
  };
}
export function customerIntuneAuthorization(store, tenant) {
  const policy = customerIntunePolicy(store, tenant),
    row = store.get('customerIntuneRetentionAutomation', tenant.id, tenant.id);
  return {
    ...row,
    enabled: !!(
      policy.enabled &&
      row?.enabled &&
      row.directoryId === tenant.directoryId &&
      row.policyRevision === policy.revision
    ),
  };
}
