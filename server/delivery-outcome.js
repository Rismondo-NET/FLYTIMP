import { isTransientGraphError } from './graph.js';
import { isLifecycleConflict } from './lifecycle-conflicts.js';

export const maxDeliveryRetries = 5;
export const deliveryRetryDelay = (attempt, random) => {
  const base = Math.min(30 * 60_000, 60_000 * 2 ** Math.max(0, attempt - 1));
  return base + Math.floor((random() * base) / 4);
};

export const deferredDelivery = (message) =>
  Object.assign(Error(message), { status: 409, code: 'DELIVERY_DEFERRED' });

const deferralCodes = new Set([
  'ASSIGNMENT_APP_LOCKED',
  'COMPANION_SOURCE_REVIEW',
  'CONFIGURATION_OPERATION_PENDING',
  'INTUNE_CONFIGURATION_BUSY',
  'DELIVERY_DEFERRED',
  'PUBLICATION_CONFIGURATION_PENDING',
  'RETENTION_PLAN_PROTECTED',
  'STORAGE_CLEANUP_DEFERRED',
  'WRITE_DIRECTORY_REVIEW',
  'WRITE_CONNECTION_WAIT',
  'WRITE_POLICY_PAUSED',
]);

export const legacyDeliveryDeferred = (error) =>
  deferralCodes.has(error?.code) ||
  (error?.status === 409 &&
    /^(?:A version transition protects|A reviewed desired configuration plan owns|Another Intune configuration operation is running|An Intune configuration operation is already running|Publication configuration is already running|This app(?:lication)? is being (?:edited|updated))/i.test(
      error.message || '',
    ));

export const isDeliveryDeferred = (error) =>
  isLifecycleConflict(error) || legacyDeliveryDeferred(error);

export function transientDeliveryError(error) {
  if (error?.code === 'GRAPH_AUTHENTICATION_FAILED') return false;
  const status = error?.status ?? error?.httpStatus;
  if (Number.isInteger(status)) return status === 401 || isTransientGraphError({ status });
  return (
    isTransientGraphError(error) ||
    /\b(?:timed? out|timeout|socket hang up|connection (?:reset|closed)|Graph (?:5\d\d|401|408|429))\b/i.test(
      error?.message || '',
    ) ||
    isTransientGraphError(error?.cause)
  );
}

const permanentPublishCodes = new Set([
  'PUBLISH_PACKAGE_INTEGRITY',
  'PUBLISH_ICON_REQUIRED',
  'PUBLISH_SCRIPT_SIGNATURE',
  'PUBLISH_UPDATE_PROBE_REQUIRED',
  'PUBLISH_PATCH_PURPOSE',
  'PUBLISH_RECIPE_INCOMPLETE',
  'PUBLISH_DUPLICATE',
  'PUBLISH_LOCAL_FILES_REMOVED',
  'INSTALLER_VERSION_MISMATCH',
  'USER_INSTALLATIONS_DISABLED',
  'INHERITANCE_POLICY_CHANGED',
  'INHERITANCE_VERSION_NOT_NEWER',
  'GRAPH_AUTHENTICATION_FAILED',
  'PUBLICATION_DRIFT',
]);

// Persisted failures can predate the bridge's typed errors.
const permanentPublishMessages = [
  'Package integrity check failed',
  'Package icon is required',
  'Package or generated script integrity failed',
  'Intune script integrity check failed',
  'Intune script signature verification failed',
  'Signed build is missing its script integrity evidence',
  'This custom detection package needs a version probe',
  'Configure a version probe',
  'This version already exists in Intune',
  'Multiple matching publications found',
  'Local files were removed',
  'Build not found in this deployment profile',
  'Recipe no longer exists',
  'Tenant no longer exists',
  'Publication blocked:',
  'Publication validation blocked:',
  'Deployment is no longer active',
  'Assignment inheritance policy or source changed.',
  'The source application purpose changed',
  'The assignment source is unavailable',
  'Campaign target was cancelled',
  'Customer directory changed; create a new preview',
  'Shared source policy was revoked',
  'Shared revision integrity changed',
  'Customer profile, mappings, settings or content binding changed',
  'Shared content or redistribution rights changed',
  'Customer content or source policy changed',
  'Deployment ownership or customer directory changed',
  'Bulk target was cancelled',
  'Previously reviewed assignments changed',
  'Additional live assignments appeared',
  'The package has no supported application architecture',
  'Release architecture differs from the packaged application profile',
  'Architecture evidence differs from the packaged application profile',
];

export const permanentPreWritePublishError = ({
  code,
  message,
  status = undefined,
  httpStatus = undefined,
  details = undefined,
}) =>
  permanentPublishCodes.has(code) ||
  (code === 'GRAPH_HTTP_ERROR' &&
    ((httpStatus ?? status ?? details?.httpStatus) === undefined ||
      [httpStatus, status, details?.httpStatus].some(
        (value) => value >= 400 && value < 500 && ![408, 429].includes(value),
      ))) ||
  (typeof code === 'string' && code.startsWith('INSTALL_CONTEXT_')) ||
  permanentPublishMessages.some((prefix) => message?.startsWith(prefix));

export const unresolvedAssignmentWrite = (job) =>
  job?.kind === 'assign' &&
  job.payload?.inheritancePlan?.writeAttempted === true &&
  !job.verification?.settled &&
  job.verification?.state !== 'confirmed' &&
  ['queued', 'failed', 'interrupted'].includes(job.status);
