// A review owns this snapshot. Rebuild it for each destructive validation; never cache it across requests.
import { isAssignmentSweep } from './assignment-sweep-selection.js';
export const assignmentInheritanceSourceReason =
  'Selected source for automatic assignment inheritance';
const protectionKinds = [
  'publication',
  'profileRetention',
  'profileDependencies',
  'tenant',
  'recipe',
  'subscription',
  'job',
  'contentRefreshOperation',
  'contentRefreshPlan',
  'intuneConfigurationOperation',
  'versionTransition',
  'lifecycleJob',
  'validationRun',
  'vmValidationRun',
  'recoveryCapability',
];
/** Policies removed in the same transaction may be omitted from a profile-removal review only.
 * All other callers retain every protection, including disabled inheritance subscriptions.
 * @param store
 * @param {string} [ignoreJobId]
 * @param {{kind: string, id: string, tenantId: string}[]} [ignoredPolicies]
 */
export function protectionIndex(store, ignoreJobId, ignoredPolicies = []) {
  const revision = store.revisions?.(protectionKinds) ?? store.revision,
    current = () => revision === (store.revisions?.(protectionKinds) ?? store.revision);
  const maps = { build: new Map(), app: new Map(), recipe: new Map() },
    pubs = store.all('publication'),
    byId = new Map(pubs.map((p) => [p.tenantId + ':' + p.id, p])),
    byBuild = new Map(),
    ignored = new Set(ignoredPolicies.map((p) => JSON.stringify([p.kind, p.tenantId, p.id]))),
    included = (kind, row) => !ignored.has(JSON.stringify([kind, row.tenantId, row.id])),
    policies = new Map(
      store
        .all('profileRetention')
        .filter((p) => included('profileRetention', p))
        .map((p) => [p.tenantId + ':' + p.recipeId, p]),
    );
  const put = (kind, tenant, id, rank, reason) => {
    if (!id) return;
    const key = tenant + ':' + id;
    let rows = maps[kind].get(key);
    if (!rows) maps[kind].set(key, (rows = []));
    rows.push([rank, reason]);
  };
  const pub = (tenant, id) => byId.get(tenant + ':' + id),
    reference = (p, rank, reason) => {
      if (p) {
        put('app', p.tenantId, p.appId, rank, reason);
        put('build', p.tenantId, p.buildId, rank, reason);
      }
    };
  for (const p of pubs)
    if (!p.deletedAt && p.buildId) {
      const key = p.tenantId + ':' + p.buildId;
      let rows = byBuild.get(key);
      if (!rows) byBuild.set(key, (rows = []));
      rows.push(p);
    }
  for (const p of store.all('profileDependencies'))
    if (
      included('profileDependencies', p) &&
      p.enabled &&
      p.directoryId === store.get('tenant', p.tenantId)?.directoryId &&
      store.get('recipe', p.recipeId, p.tenantId)
    )
      for (const d of p.dependencies)
        put(
          'app',
          p.tenantId,
          d.appId,
          0,
          'Selected prerequisite in application dependency settings',
        );
  for (const s of store.all('subscription'))
    if (included('subscription', s) && s.assignmentMode === 'inherit')
      for (const id of [
        s.updateCompanion?.sourcePublicationId,
        ...(s.inheritanceSources
          ? Object.values(s.inheritanceSources)
          : [s.inheritFromPublicationId]),
      ])
        reference(pub(s.tenantId, id), 1, assignmentInheritanceSourceReason);
  for (const j of store.overviews('job'))
    if (
      !isAssignmentSweep(j) &&
      !['succeeded', 'recovered', 'cancelled'].includes(j.status) &&
      (j.payload?.inheritance || ['retire', 'handover'].includes(j.kind)) &&
      !(
        j.kind === 'publish' &&
        j.uploadAttempted === false &&
        ['failed', 'interrupted'].includes(j.status)
      )
    ) {
      const p = j.payload,
        reason = 'Unresolved assignment inheritance or retirement';
      for (const id of [
        p.publicationId,
        p.publicationKey,
        p.successorPublicationId,
        p.previousPublicationId,
        p.inheritance?.sourcePublicationId,
      ])
        reference(pub(j.tenantId, id), 2, reason);
      put('build', j.tenantId, p.buildId, 2, reason);
      put('app', j.tenantId, p.inheritancePlan?.sourceAppId, 2, reason);
    }
  for (const o of store.all('intuneConfigurationOperation'))
    if (!['completed', 'cancelled'].includes(o.status)) {
      const reason = 'Unresolved Intune configuration operation';
      put('recipe', o.tenantId, o.recipeId, 3, reason);
      for (const id of [o.targetAppId, ...(o.steps || []).map((s) => s.sourceAppId)])
        put('app', o.tenantId, id, 3, reason);
    }
  for (const plan of store.all('contentRefreshPlan'))
    if (plan.status === 'building' && plan.buildJobId) {
      put('recipe', plan.tenantId, plan.recipeId, 3, 'Unfinished content refresh build');
      const job = store.get('job', plan.buildJobId, plan.tenantId);
      put('build', plan.tenantId, job?.result?.buildId, 3, 'Unfinished content refresh build');
    }
  for (const operation of store.all('contentRefreshOperation'))
    if (['queued', 'running', 'partial'].includes(operation.status)) {
      const reason = 'Unfinished published content refresh';
      put('recipe', operation.tenantId, operation.recipeId, 3, reason);
      put('build', operation.tenantId, operation.buildId, 3, reason);
      for (const row of operation.publications) {
        put('app', operation.tenantId, row.appId, 3, reason);
        reference(pub(operation.tenantId, row.publicationId), 3, reason);
      }
    }
  for (const p of pubs)
    if (!p.deletedAt && ['pending', 'failed'].includes(p.configurationStatus)) {
      put('recipe', p.tenantId, p.recipeId, 4, 'Unfinished publication configuration');
      put('app', p.tenantId, p.appId, 4, 'Unfinished publication configuration');
    }
  for (const t of store.all('versionTransition'))
    if (!['completed', 'cancelled', 'deleted'].includes(t.status)) {
      const reason = 'Unresolved version transition';
      put('recipe', t.tenantId, t.recipeId, 6, reason);
      for (const id of [t.sourceAppId, t.targetAppId, ...(t.steps || []).map((s) => s.appId)])
        put('app', t.tenantId, id, 6, reason);
    }
  for (const j of store.all('lifecycleJob'))
    if (j.id !== ignoreJobId && !['completed', 'cancelled', 'deleted'].includes(j.status)) {
      const reason = 'Active cleanup or recovery plan';
      put('recipe', j.tenantId, j.recipeId, 7, reason);
      put('app', j.tenantId, j.appId, 7, reason);
      for (const e of j.entries || []) {
        put('app', j.tenantId, e.appId, 7, reason);
        put('build', j.tenantId, e.buildId, 7, reason);
      }
    }
  for (const r of store.all('validationRun'))
    if (!['completed', 'failed', 'cancelled', 'results-received'].includes(r.status))
      put('build', r.tenantId, r.buildId, 8, 'Validation run awaits results');
  for (const r of store.all('vmValidationRun'))
    if (!['completed', 'failed', 'cancelled'].includes(r.status))
      for (const id of [r.buildId, r.previousBuildId, r.newerBuildId])
        put('build', r.tenantId, id, 9, 'Disposable VM validation needs this package');
  for (const r of store.all('recoveryCapability'))
    if (r.enabled) put('build', r.tenantId, r.buildId, 10, 'Tested recovery procedure package');
  return {
    current,
    policies,
    publications: byBuild,
    /** @param {string} tenant
     * @param {{buildId?: string, appId?: string, recipeId?: string, version?: string}} [refs] */
    reasons: (tenant, { buildId, appId, recipeId, version } = {}) => {
      const rows = [
        ...(maps.build.get(tenant + ':' + buildId) || []),
        ...(maps.recipe.get(tenant + ':' + recipeId) || []),
      ];
      for (const id of new Set(
        [appId, ...(byBuild.get(tenant + ':' + buildId) || []).map((p) => p.appId)].filter(Boolean),
      ))
        rows.push(...(maps.app.get(tenant + ':' + id) || []));
      if (version && policies.get(tenant + ':' + recipeId)?.protectedVersions?.includes(version))
        rows.push([5, 'Explicitly protected version']);
      return [...new Set(rows.sort((a, b) => a[0] - b[0]).map((r) => r[1]))];
    },
  };
}
