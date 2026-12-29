export const deploymentHistoryLimit = 30;
export const versionObservationKind = 'deploymentVersionObservation';

export const versionObservationId = ({ tenantId, directoryId, appId, requiredVersion }) =>
  JSON.stringify([tenantId, directoryId, appId, requiredVersion]);

export function rememberVersionObservation(store, snapshot, incomplete = false) {
  const { tenantId, directoryId, appId, requiredVersion, collectedAt } = snapshot;
  if (!directoryId || !appId || !requiredVersion || !Number.isFinite(Date.parse(collectedAt)))
    return null;
  const id = versionObservationId(snapshot),
    old = store.get(versionObservationKind, id, tenantId);
  if (old && Date.parse(old.firstObservedAt) <= Date.parse(collectedAt)) return old;
  return store.put(versionObservationKind, {
    id,
    tenantId,
    directoryId,
    appId,
    requiredVersion,
    firstObservedAt: collectedAt,
    incomplete: old ? old.incomplete : incomplete,
  });
}

// Call inside the reporting transaction, while the legacy history is still available.
export function seedVersionObservations(store, history, latest, limit = deploymentHistoryLimit) {
  const stats = new Map(),
    earliest = new Map();
  for (const row of history) {
    const stat = stats.get(row.appId) || { count: 0, firstSequence: Infinity };
    stat.count++;
    if (Number.isInteger(row.sequence))
      stat.firstSequence = Math.min(stat.firstSequence, row.sequence);
    stats.set(row.appId, stat);
  }
  for (const row of [...history, ...latest]) {
    if (!row.requiredVersion || !Number.isFinite(Date.parse(row.collectedAt))) continue;
    const id = versionObservationId(row),
      old = earliest.get(id);
    if (!old || Date.parse(row.collectedAt) < Date.parse(old.collectedAt)) earliest.set(id, row);
  }
  const observations = new Map();
  for (const [id, row] of earliest) {
    const stat = stats.get(row.appId),
      firstSequence = stat?.firstSequence ?? row.sequence,
      incomplete = stat?.count >= limit || (Number.isFinite(firstSequence) && firstSequence > 1);
    const record = rememberVersionObservation(store, row, incomplete);
    if (record) observations.set(id, record);
  }
  return observations;
}
