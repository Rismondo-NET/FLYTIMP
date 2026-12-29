/** @typedef {import('../types/contracts.js').JobOrigin} JobOrigin */

/** @returns {JobOrigin} */
export function jobOrigin(job) {
  if (job.origin === 'operator' || job.origin === 'automatic') return job.origin;
  // These checkpoints only exist after an operator commits a reviewed workflow.
  const payload = job.payload;
  return payload?.guidedId || payload?.managedCampaign || payload?.mspBulkTargetId
    ? 'operator'
    : 'automatic';
}

export function assertJobOrigin(origin) {
  if (origin !== 'operator' && origin !== 'automatic') throw Error('Invalid job origin');
}

/** @param {JobOrigin} origin */
export function newQueuedJob(origin, job) {
  assertJobOrigin(origin);
  return { ...job, origin, status: 'queued' };
}
