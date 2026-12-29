import { compareVersions } from './attention.js';
import { revisionHash } from './package-revisions.js';

const key = (tenantId, id) => tenantId + ':' + id;
export const isAssignmentSweep = (job) => job.kind === 'retire' && !!job.payload?.sweep;
export const companionProtectsAvailable = (sub, publicationId) =>
  !!publicationId && sub?.updateCompanion?.sourcePublicationId === publicationId;

// Build once per pass; neither selection nor the policy view reads Graph.
export function sweepSelectionContext(publications, subscriptions, removals, links = []) {
  const groups = new Map(),
    byId = new Map(),
    owners = new Map(),
    sourceIds = new Set(),
    sourceAppIds = new Set(),
    removedAppIds = new Set(removals.map((r) => r.id));
  for (const p of publications) {
    byId.set(key(p.tenantId, p.id), p);
    const group = key(p.tenantId, p.recipeId);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(p);
  }
  for (const p of [...publications, ...links]) {
    if (p.deletedAt || !p.appId) continue;
    const app = key(p.tenantId, p.appId);
    if (!owners.has(app)) owners.set(app, new Set());
    owners.get(app).add(p.recipeId);
  }
  for (const s of subscriptions)
    for (const id of [
      s.inheritFromPublicationId,
      s.updateCompanion?.sourcePublicationId,
      ...Object.values(s.inheritanceSources || {}),
    ]) {
      if (!id) continue;
      sourceIds.add(key(s.tenantId, id));
      const p = byId.get(key(s.tenantId, id));
      if (p) sourceAppIds.add(key(p.tenantId, p.appId));
    }
  return { groups, sourceIds, sourceAppIds, removedAppIds, owners };
}

export function inheritancePurposes(sub, publications) {
  if (sub.inheritanceSources)
    return Object.entries(sub.inheritanceSources)
      .filter(([line, sourceId]) => line === 'update' || !companionProtectsAvailable(sub, sourceId))
      .map(([line]) => line === 'update');
  if (companionProtectsAvailable(sub, sub.inheritFromPublicationId)) return [];
  const source = publications.find((p) => p.id === sub.inheritFromPublicationId);
  return [sub.inheritanceBehavior === 'updateOnly' || !!source?.updatesOnly];
}

export function sweepPolicyReady(sub, tenant) {
  return !!(
    tenant?.directoryId &&
    tenant.connectionStatus !== 'disconnected' &&
    sub?.enabled &&
    !sub.paused &&
    sub.autoPublish &&
    sub.assignmentMode === 'inherit' &&
    sub.retirePreviousAssignments &&
    sub.inheritancePolicyId &&
    sub.inheritanceDirectoryId === tenant.directoryId
  );
}

// Same timestamp ordering as deploymentLines/lineSource, with an additional version safety check.
// A source of another purpose can feed an Update line but must never be retired by that line.
export function assignmentSweepCandidates(sub, publications, context) {
  if (sub?.assignmentMode !== 'inherit') return [];
  const live = (p) =>
    p?.appId &&
    !p.deletedAt &&
    !p.assignmentsRetiredAt &&
    (!p.configurationStatus || p.configurationStatus === 'completed') &&
    !context.removedAppIds.has(key(p.tenantId, p.appId));
  return inheritancePurposes(sub, publications).flatMap((updatesOnly) => {
    const line = updatesOnly ? 'update' : 'install',
      id = sub.inheritanceSources ? sub.inheritanceSources[line] : sub.inheritFromPublicationId,
      holder = publications.find((p) => p.id === id);
    if (!live(holder) || !holder.assignmentsInheritedAt || !!holder.updatesOnly !== updatesOnly)
      return [];
    const candidates = publications
      .filter(
        (p) =>
          p.id !== holder.id &&
          p.recipeId === holder.recipeId &&
          p.appId !== holder.appId &&
          !!p.updatesOnly === updatesOnly &&
          live(p) &&
          String(p.createdAt) < String(holder.createdAt) &&
          compareVersions(p.version, holder.version) <= 0 &&
          !context.sourceIds.has(key(p.tenantId, p.id)) &&
          !context.sourceAppIds.has(key(p.tenantId, p.appId)) &&
          ![...(context.owners.get(key(p.tenantId, p.appId)) || [])].some(
            (recipeId) => recipeId !== holder.recipeId,
          ),
      )
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return [{ line, holder, candidates }];
  });
}

// Settings intentionally do not participate: inherited timing can move dates and deadlines.
export function uncoveredAssignments(candidateRows, holderRows) {
  const identity = (row) =>
    revisionHash({
      intent: row.intent,
      type: String(row.target?.['@odata.type'] || '').replace(/^#/, ''),
      groupId: row.target?.groupId || null,
      filterId: row.target?.deviceAndAppManagementAssignmentFilterId || null,
      filterType: row.target?.deviceAndAppManagementAssignmentFilterType || 'none',
    });
  const covered = new Set(holderRows.map(identity));
  return candidateRows.filter((row) => !covered.has(identity(row)));
}

/** @param {{reason?: string, uncovered?: number}} [details] */
export function recordSweepOutcome(store, publication, outcome, details = {}) {
  const { reason, uncovered } = details;
  store.transaction(() => {
    const current = store.get('publication', publication.id, publication.tenantId);
    if (!current) return;
    const old = current.assignmentSweep;
    if (old?.outcome === outcome && old.reason === reason && old.uncovered === uncovered) return;
    store.put('publication', {
      ...current,
      assignmentSweep: {
        at: new Date(store.now()).toISOString(),
        outcome,
        ...(reason ? { reason } : {}),
        ...(uncovered !== undefined ? { uncovered } : {}),
      },
    });
  });
}
