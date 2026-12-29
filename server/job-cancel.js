import { lifecycleTimeoutCode } from './lifecycle-conflicts.js';

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
/** Only a waiting job that one person's own request created and that was never picked up. */
export const isCancellable = (job) =>
  job.status === 'queued' && job.cancellable === true && !job.attemptId;

/**
 * A failed check or build of the same application that recovery may queue again after a restart. Its
 * age does not matter, because the clock can be set back. Stored jobs are kept, so such a failure
 * keeps later checks and builds of the application from being cancelled for good.
 */
const mayComeBack = (old, job) =>
  old.status === 'failed' &&
  old.code === lifecycleTimeoutCode &&
  ['discover', 'build'].includes(old.kind) &&
  old.payload?.recipeId === job.payload.recipeId;
// Some requests join a job inside their own transaction.
const locked = (store, work) => (store.db.isTransaction ? work() : store.transaction(work));

/**
 * Queues the source check or build that a person asked for directly. The mark that allows cancelling
 * is set here and nowhere else, and is lost at pick-up or when any other request joins the job.
 * Uploads and assignments never get one: they write to Intune, and recovery may repeat them.
 * @template {{id: string, status: string, payload: any}} T
 * @param {() => T} queue
 * @returns {T}
 */
export function queueOwnJob(store, tenantId, queue) {
  // Not one transaction with the request, so a refused request keeps its audit entry. A job that
  // misses its mark is only not cancellable.
  const before = store.overviews('job', tenantId),
    job = queue(),
    joined = before.find((old) => old.id === job.id);
  if ((joined && !isCancellable(joined)) || before.some((old) => mayComeBack(old, job))) return job;
  try {
    return store.transaction(() => {
      const current = store.get('job', job.id, tenantId);
      return current?.status === 'queued' && !current.attemptId
        ? store.put('job', { ...current, cancellable: true })
        : job;
    });
  } catch {
    // The job is queued and will run, so the request must not fail because of its mark.
    return job;
  }
}

/** Another request relies on this waiting job from now on, so one person can no longer cancel it. */
export const joinJob = (store, job) =>
  isCancellable(job)
    ? locked(store, () => {
        const current = store.get('job', job.id, job.tenantId) || job;
        return isCancellable(current)
          ? store.put('job', { ...current, cancellable: undefined })
          : current;
      })
    : job;

/** Cancels a waiting job. It is read again under the lock that a pick-up needs as well. */
export function cancelJob(store, tenantId, id, actor) {
  return store.transaction(() => {
    const job = store.get('job', id, tenantId);
    if (!job) fail('Job not found in this customer', 404);
    if (job.status === 'running') fail('This job has already started, so it can’t be cancelled.');
    if (job.status !== 'queued') fail('This job has already finished, so it can’t be cancelled.');
    if (!isCancellable(job) || !job.payload?.recipeId) fail('This job can’t be cancelled here.');
    const { id: jobId, kind, payload } = job;
    store.audit(actor, tenantId, 'job.cancelled', { jobId, kind, recipeId: payload.recipeId });
    return store.put('job', {
      ...job,
      status: 'cancelled',
      cancelledBy: actor,
      finishedAt: new Date(store.now()).toISOString(),
      error: `Cancelled by ${store.get('user', actor)?.name || actor}.`,
      cancellable: undefined,
      notBefore: undefined,
      waitReason: undefined,
      message: undefined,
      retry: undefined,
    });
  });
}

export const registerJobCancel = (scoped, { store, buildResponses }) =>
  scoped.post('/jobs/:id/cancel', (req, res) =>
    res.json(buildResponses.job(cancelJob(store, req.tenant.id, req.params.id, req.user.id))),
  );
