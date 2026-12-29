// Execution identity and atomic settlement for durable jobs. Follow-ups run
// synchronously under the same lock and must not open another transaction.
export class JobAttempts {
  constructor(store, now) {
    this.store = store;
    this.now = now;
  }
  currentAttempt(job) {
    const current = this.store.get('job', job.id, job.tenantId);
    return current?.status === 'running' && job.attemptId && current.attemptId === job.attemptId
      ? current
      : null;
  }
  // Read and patch under one write lock. A timestamp cannot distinguish two
  // admissions in the same millisecond. Replacement success has its own journal.
  finishAttempt(job, patch, followUps = undefined) {
    return this.store.transaction(() => {
      const current = this.currentAttempt(job);
      if (!current) return null;
      if (typeof patch === 'function') patch = patch(current);
      if (
        patch.status === 'succeeded' &&
        current.payload.inheritance &&
        current.verification?.state === 'waiting' &&
        current.kind === 'assign'
      )
        return null;
      if (followUps) patch = { ...patch, result: { ...patch.result, ...followUps(current) } };
      return this.store.put('job', { ...current, ...patch });
    });
  }
  completeAttempt(
    job,
    result,
    finishedAt = new Date(this.now()).toISOString(),
    followUps = undefined,
  ) {
    return this.finishAttempt(
      job,
      (current) => ({
        status: 'succeeded',
        result,
        finishedAt,
        lifecycleWaitStartedAt: undefined,
        lifecycleAttentionStartedAt: undefined,
        lifecycleWaitKey: undefined,
        ...(job.kind === 'build' && job.retry?.state === 'recovered'
          ? {
              ...(current.retry ? { retry: { ...current.retry, state: 'recovered' } } : {}),
              recoveredAt: job.recoveredAt,
              error: undefined,
              sourceHold: undefined,
              notBefore: undefined,
              message: undefined,
            }
          : {}),
      }),
      followUps,
    );
  }
  completeDiscoverJob(job, result, finishedAt = new Date(this.now()).toISOString()) {
    return this.finishAttempt(job, (current) => {
      const recovered = job.retry?.state === 'recovered';
      let retry = current.retry;
      if (retry && recovered) retry = { ...retry, state: 'recovered' };
      if (current.sourceReadFailed === false) {
        if (retry) retry = { ...retry, lastError: undefined };
      } else if (current.error) retry = { ...retry, lastError: retry?.lastError ?? current.error };
      return {
        status: 'succeeded',
        error: undefined,
        sourceHold: undefined,
        retry,
        ...(recovered ? { notBefore: undefined, message: undefined } : {}),
        finishedAt,
        result,
      };
    });
  }
}
