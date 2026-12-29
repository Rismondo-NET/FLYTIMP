import { matchesPublication } from './brand.js';

export const uploadAppPath = '/deviceAppManagement/mobileApps';
export const uploadVisibilityMs = 15 * 60_000;
export const deliveryRecoveryAgeMs = 14 * 24 * 60 * 60_000;
export const uploadDirectoryWaitMs = 7 * 24 * 60 * 60_000;
const win32Apps =
  "https://graph.microsoft.com/beta/deviceAppManagement/mobileApps?$filter=isof('microsoft.graph.win32LobApp')&$top=100";

export const unresolvedUpload = (job) =>
  job?.kind === 'publish' &&
  !job.payload?.replacement &&
  job.uploadAttempted !== false &&
  !job.result?.publicationId &&
  ['failed', 'interrupted'].includes(job.status);

export const committedUpload = (app) =>
  app?.publishingState === 'published' && !!app.committedContentVersion;
export const uploadDirectory = (job) =>
  job.uploadDirectoryId ||
  (job.payload?.directoryId === undefined
    ? job.payload?.inheritance?.directoryId
    : job.payload.directoryId);

export const uploadConnectionUnavailable = (tenant) =>
  !tenant?.directoryId ||
  ['disconnected', 'reconnecting', 'offline'].includes(tenant.connectionStatus);

export const uploadInCurrentDirectory = (job, tenant) => {
  const directory = uploadDirectory(job);
  return !directory || tenant?.directoryId === directory;
};

export const uploadAcknowledgementAllowed = (job, tenant) =>
  !!tenant &&
  unresolvedUpload(job) &&
  job.uploadReconciliation?.state === 'operator' &&
  (uploadConnectionUnavailable(tenant) || !uploadInCurrentDirectory(job, tenant));

export const acknowledgedUpload = (job, tenant) =>
  uploadAcknowledgementAllowed(job, tenant) &&
  !!job.uploadReconciliation.directoryAcknowledged &&
  !!job.dismissedAt;

export const uploadAttemptTime = (job) =>
  Date.parse(
    job.uploadAttemptedAt || job.startedAt || job.finishedAt || job.createdAt || job.updatedAt,
  );

export const uploadVisibilityDeadline = (job) =>
  uploadAttemptTime(job) + (job.status === 'interrupted' ? 3 : 1) * uploadVisibilityMs;

export async function findUploadMatches(graph, tenant, job, listings = undefined) {
  const key = job.payload?.publicationKey;
  if (!key) return [];
  const directory = JSON.stringify([tenant.id, tenant.directoryId]);
  let listing = listings?.get(directory);
  if (!listing) {
    listing = graph.list(tenant, win32Apps);
    listings?.set(directory, listing);
  }
  return (await listing).filter((app) => matchesPublication(app.notes, key));
}
