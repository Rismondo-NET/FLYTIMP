// A workflow checkpoint must be resumed through the workflow that reviewed it.
export function jobRetryWorkflow(job) {
  if (job.payload?.guidedId) return 'deployment workflow';
  if (job.payload?.managedCampaign || job.payload?.mspBulkTargetId) return 'Application sets';
  return null;
}
export const automaticProfileWork = (job) =>
  job.payload?.automatic &&
  !job.payload.campaignId &&
  !jobRetryWorkflow(job) &&
  !job.payload.replacement;
