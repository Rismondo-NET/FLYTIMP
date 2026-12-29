// Intune's app list reports assignments with a delay: an app whose assignments were just copied or removed
// can still show its old state for a while. A stored inventory snapshot taken shortly before or after such a
// change cannot be trusted for that application until the change has settled and the snapshot is refreshed.

// How long Intune's app list may lag behind an assignment change.
export const ASSIGNMENT_SETTLE_MS = 30 * 60000;

// Job kinds that write app assignments: assign copies or sets them (inheritance copies, direct and ring
// assignments), retire removes them from the previous version (including catch-up sweeps). A hand-over only
// moves ESP membership, scope tags, categories and supersedence, so it does not change what the inventory
// reports as assigned.
const assignmentKinds = new Set(['assign', 'retire']);
const changed = (job) => assignmentKinds.has(job.kind) && job.status === 'succeeded';

/**
 * One pass over a customer's jobs: the latest finish time of a succeeded assignment change per application.
 * @param {any[]} jobs
 * @returns {Map<string, number>}
 */
export function latestAssignmentChanges(jobs) {
  const latest = new Map();
  for (const job of jobs) {
    if (!changed(job)) continue;
    const at = Date.parse(job.finishedAt),
      recipeId = job.payload?.recipeId;
    if (!recipeId || !Number.isFinite(at)) continue;
    if (!(latest.get(recipeId) >= at)) latest.set(recipeId, at);
  }
  return latest;
}

/**
 * True when an assignment change for this application finished after the snapshot, or so shortly before it
 * that Intune may not have shown it yet.
 * @param {{startedAt?: string, checkedAt?: string} | null | undefined} inventory
 * @param {Map<string, number>} latest from latestAssignmentChanges
 * @param {string} recipeId
 */
export function assignmentsUnsettled(inventory, latest, recipeId) {
  const checked = Date.parse(inventory?.startedAt ?? inventory?.checkedAt),
    at = latest.get(recipeId);
  return Number.isFinite(checked) && at !== undefined && at > checked - ASSIGNMENT_SETTLE_MS;
}

/**
 * True when the snapshot predates a settled assignment change for this customer: one refresh then shows
 * the settled state, and its newer checkedAt ends the condition.
 * @param {{startedAt?: string, checkedAt?: string} | null | undefined} inventory
 * @param {any[]} jobs
 * @param {number} now
 */
export function settledRefreshDue(inventory, jobs, now) {
  const checked = Date.parse(inventory?.startedAt ?? inventory?.checkedAt);
  if (!Number.isFinite(checked) || !Number.isFinite(now)) return false;
  for (const job of jobs) {
    if (!changed(job)) continue;
    const at = Date.parse(job.finishedAt);
    if (at > checked - ASSIGNMENT_SETTLE_MS && now - at >= ASSIGNMENT_SETTLE_MS) return true;
  }
  return false;
}
