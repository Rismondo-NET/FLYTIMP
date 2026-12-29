import { z } from 'zod';
import {
  blocksDelivery,
  jobNeedsAttention,
  jobAttentionState,
  jobAttentionResolutions,
} from './attention.js';
import { sourceIssueOwnsJob } from './source-issues.js';
import { acknowledgedUpload, uploadAcknowledgementAllowed } from './upload-state.js';
import { packageClosureNotice } from './lifecycle-conflicts.js';

const visibility = (store, tenantId, job, resolutions, tenant) => ({
  id: job.id,
  updatedAt: job.updatedAt,
  ...jobAttentionState(job, resolutions, tenant),
  sourceIssueExists: !!(
    (job.sourceIssueId || job.sourceIssueFingerprint) &&
    sourceIssueOwnsJob(
      job,
      store.get('sourceIssue', `${tenantId}:${job.payload?.recipeId}`, tenantId),
    )
  ),
});
const dismissedVisibility = (store, tenantId, job, resolutions, tenant) => ({
  ...visibility(store, tenantId, job, resolutions, tenant),
  dismissedAt: job.dismissedAt,
  dismissedBy: job.dismissedBy,
});

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const finishedJobStatuses = new Set([
  'succeeded',
  'failed',
  'interrupted',
  'recovered',
  'cancelled',
]);
export const isFinishedJob = (job) => finishedJobStatuses.has(job.status);
export const canDismissFinishedJob = (job, needsAttention) =>
  isFinishedJob(job) && !needsAttention && !blocksDelivery(job);

export function dismissJobs(store, tenantId, input, actor) {
  const { jobs, attentionOnly, finished } = z
    .object({
      attentionOnly: z.boolean().default(false),
      finished: z.boolean().default(false),
      jobs: z
        .array(z.object({ id: z.string().min(1), expectedUpdatedAt: z.string().min(1) }).strict())
        .min(1)
        .max(1000),
    })
    .strict()
    .parse(input);
  if (new Set(jobs.map((j) => j.id)).size !== jobs.length) fail('Select each job only once.');
  return store.transaction(() => {
    const resolutions = jobAttentionResolutions(store.all('job', tenantId), store);
    const tenant = store.get('tenant', tenantId);
    const canAcknowledge = (job) => uploadAcknowledgementAllowed(job, tenant);
    const currentlyDismissed = (job) =>
      job.dismissedAt && (!blocksDelivery(job) || acknowledgedUpload(job, tenant));
    const rows = jobs.map((request) => {
      const job = store.get('job', request.id, tenantId);
      if (!job) fail('Job not found in this customer', 404);
      if (blocksDelivery(job) && isFinishedJob(job) && !canAcknowledge(job)) return job;
      if (
        currentlyDismissed(job) ||
        (finished &&
          isFinishedJob(job) &&
          !canDismissFinishedJob(job, jobNeedsAttention(job, resolutions, tenant)) &&
          !canAcknowledge(job))
      )
        return job;
      if (job.updatedAt !== request.expectedUpdatedAt)
        fail('A selected job changed. Reload the jobs list and try again.');
      if (
        !(finished
          ? isFinishedJob(job)
          : ['failed', 'interrupted'].includes(job.status) || packageClosureNotice(job))
      )
        fail(
          finished
            ? 'Only finished jobs can be dismissed. Running and queued jobs must finish first.'
            : 'Only failed or interrupted jobs can be cleared. Running and queued jobs must finish first.',
        );
      return job;
    });
    const dismissedAt = new Date(store.now()).toISOString(),
      changed = [],
      unchangedJobs = [];
    for (const job of rows) {
      if (currentlyDismissed(job)) continue;
      if (blocksDelivery(job) && isFinishedJob(job) && !canAcknowledge(job)) {
        unchangedJobs.push(visibility(store, tenantId, job, resolutions, tenant));
        continue;
      }
      const needsAttention = jobNeedsAttention(job, resolutions, tenant);
      if (
        (finished && !canDismissFinishedJob(job, needsAttention) && !canAcknowledge(job)) ||
        (attentionOnly && !needsAttention && !packageClosureNotice(job))
      )
        unchangedJobs.push(visibility(store, tenantId, job, resolutions, tenant));
      else changed.push(job);
    }
    // Visibility only: original status, errors, payload and upload recovery identity remain intact.
    const saved = changed.map((job) => {
      const saved = store.put('job', {
        ...job,
        dismissedAt,
        dismissedBy: actor,
        ...(canAcknowledge(job)
          ? {
              uploadReconciliation: { ...job.uploadReconciliation, directoryAcknowledged: true },
            }
          : {}),
      });
      return dismissedVisibility(store, tenantId, saved, resolutions, tenant);
    });
    if (changed.length)
      store.audit(actor, tenantId, 'jobs.dismissed', { jobIds: changed.map((j) => j.id) });
    const unchanged = rows
      .filter(currentlyDismissed)
      .map((job) => dismissedVisibility(store, tenantId, job, resolutions, tenant));
    return {
      dismissed: changed.length,
      alreadyDismissed: unchanged.length,
      jobs: saved,
      ...(unchanged.length ? { alreadyDismissedJobs: unchanged } : {}),
      ...(unchangedJobs.length ? { unchangedJobs } : {}),
    };
  });
}
export function restoreJob(store, tenantId, id, input, actor, jobHistory = undefined) {
  const { expectedUpdatedAt } = z
    .object({ expectedUpdatedAt: z.string().min(1) })
    .strict()
    .parse(input);
  return store.transaction(() => {
    const resolutions = jobAttentionResolutions(store.all('job', tenantId), store);
    const tenant = store.get('tenant', tenantId);
    const job = store.get('job', id, tenantId);
    if (!job) fail('Job not found in this customer', 404);
    if (jobHistory?.expiredManualDismissal(job)) fail('This job is outside the history period.');
    if (!job.dismissedAt)
      return {
        restored: false,
        job: visibility(store, tenantId, job, resolutions, tenant),
        ...(job.updatedAt !== expectedUpdatedAt ? { currentJob: job } : {}),
      };
    if (job.updatedAt !== expectedUpdatedAt)
      fail('Job changed. Reload the jobs list and try again.');
    const { dismissedAt, dismissedBy, ...rest } = job;
    const saved = store.put('job', rest);
    store.audit(actor, tenantId, 'job.restored', { jobId: id });
    return { restored: true, job: visibility(store, tenantId, saved, resolutions, tenant) };
  });
}
export function registerJobDismissal(scoped, { store, buildResponses, jobHistory }) {
  scoped.post('/jobs/dismiss', (req, res) =>
    res.json(dismissJobs(store, req.tenant.id, req.body, req.user.id)),
  );
  scoped.post('/jobs/:id/restore', (req, res) => {
    const result = restoreJob(
      store,
      req.tenant.id,
      req.params.id,
      req.body,
      req.user.id,
      jobHistory,
    );
    res.json({
      ...result,
      ...('currentJob' in result ? { currentJob: buildResponses.job(result.currentJob) } : {}),
    });
  });
}
