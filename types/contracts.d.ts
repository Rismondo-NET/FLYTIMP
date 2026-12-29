import type { AssignmentVerification } from './assignment-verification.js';
import type { InstallationPlan } from './installation-context.js';
export type {
  StaticInstallerBlocker,
  PeManifestInspection,
  MsiPropertyUsage,
  MsiScopeProperty,
  MsiScopeScanRow,
  InstallationEvidence,
  InstallationPlan,
} from './installation-context.js';
import type { ServiceError, JsonObject, RecordIdentity } from './shared.js';
export type {
  UpdateHealthFix,
  UpdateHealthFixPlan,
  FixEligibility,
  UpdateHealthIssue,
  UpdateHealthIssueDetail,
  UpdateHealthDefaults,
  UpdateHealthPolicy,
  EffectiveUpdateHealthSettings,
} from './update-health.js';
export type { ServiceError, JsonValue, JsonObject, RecordIdentity, ApiError } from './shared.js';
export type Tenant = RecordIdentity &
  Partial<import('zod').output<typeof import('../server/domain.js').tenantSchema>> & {
    secretEncrypted?: string;
    settings?: import('zod').output<typeof import('../server/domain.js').settingsSchema>;
    local?: boolean;
    connectedAt?: string;
    connectedDirectoryId?: string;
  };
export interface ConsoleUser extends RecordIdentity {
  portalOnly?: boolean;
  name?: string;
  role?: string;
  tenantIds?: string[];
  customerIds?: string[];
  permissions?: string[];
  passwordHash?: string;
  passwordChangedAt?: string;
  /** Who chose the password whose hash has this digest. `temporary`: FLYTIMP generated it. */
  passwordOrigin?: { of: string; temporary: boolean };
  providerId?: string;
  subject?: string;
  identity?: JsonObject;
}
export interface Session extends RecordIdentity {
  userId?: string;
  csrf?: string;
  expires?: number;
  createdAt?: number;
  providerId?: string;
  authType?: string;
}
export type ConfigurationGuard = (
  tenantId: string,
  appId: string,
  recipeId?: string,
  options?: { origin?: string; operationId?: string },
  queueOptions?: {
    queueDeployment?: boolean;
    /** Ring dispatch: the rollout whose place in line is compared with a transition. */
    rollout?: { id: string; tenantId: string; createdAt?: string; campaignTargetId?: string };
  },
) => void;
export interface AutomationContext {
  identityId?: string;
  identity: RecordIdentity & { name?: string; scopes?: string[]; tenantIds?: string[] };
}
export interface StorageEntry {
  cleanupRule?: string;
  id: string;
  bytes: number;
  reasons: string[];
  eligible: boolean;
  selected?: boolean;
  fingerprint?: string;
  records?: string;
  ageDays?: number;
  eligibleAt?: string;
  buildIds?: string[];
  aged?: boolean;
}
export interface MaintenanceEntry {
  id: string;
  kind: string;
  path: string;
  name?: string;
  bytes: number;
  reasons: string[];
  eligible: boolean;
  verified?: boolean;
  completedAt?: string;
  fingerprint?: string;
  version?: string;
  eligibleAt?: string;
  files?: number;
  modifiedAt?: number;
}
export interface RetentionEntry {
  kind: 'local' | 'intune';
  id: string;
  buildId?: string;
  appId?: string;
  version?: string;
  bytes?: number;
  shared?: boolean;
  artifactRevision?: string;
  artifactBinding?: string;
  updatesOnly?: boolean;
  missing?: boolean;
  liveRevision?: string;
  removalRevision?: string;
  reasons: string[];
  eligible: boolean;
  replacements?: object[];
  replacement?: object;
  removalPreview?: Awaited<ReturnType<import('../server/removal.js').Removal['preview']>>;
}
export interface GraphCredentials {
  directoryId?: string;
  clientId?: string;
  authType?: string;
  certificateThumbprint?: string;
  clientSecret?: string;
}
export interface SamlAssertion {
  Issuer?: { _?: string }[];
  Subject?: {
    NameID?: { _?: string }[];
    SubjectConfirmation?: {
      $?: { Method?: string };
      SubjectConfirmationData?: {
        $?: { Recipient?: string; InResponseTo?: string; NotOnOrAfter?: string };
      }[];
    }[];
  }[];
}
export type RecipeInput = import('zod').input<
  typeof import('../server/domain.js').recipeSaveSchema
>;
export type Recipe = import('zod').output<typeof import('../server/domain.js').recipeSchema>;
export type RecipeRecord = Recipe &
  RecordIdentity & { applicationId?: string; isDefaultProfile?: boolean; createdAt?: string };
export interface ReleaseRecord {
  id?: string;
  tenantId?: string;
  recipeId?: string;
  version: string;
  type: string;
  uri: string;
  architecture?: string;
  sourceArchitecture?: string;
  packageFormat?: 'bundle' | 'standalone' | 'unknown';
  expectedPackageFormat?: 'bundle' | 'standalone';
  source?: string;
  scope?: string;
  sha256?: string;
  supported?: boolean;
  metadata?: JsonObject;
  discoveryKey?: string;
  installArgs?: string;
  installerType?: string;
  candidates?: ReleaseRecord[];
  productCode?: string;
  appsAndFeaturesEntries?: object[];
  applicationArchitectures?: string[];
}
export interface BuildArtifacts {
  detectionTransport?: 'file-bytes';
  downloadEvidence?: {
    policy: string;
    source: string;
    wingetId: string;
    version: string;
    architecture: string;
    sha256: string;
    bytes: number;
    redirects: string[];
  };
  contentFingerprints?: import('./content-refresh.js').ContentFingerprints;
  installerVersionEvidence?: InstallerVersionEvidence;
  installerPrimaryPath?: string;
  contentFingerprintsRetryAt?: string;
  packagePath: string;
  packageSha256?: string;
  detectionPath?: string;
  detectionSha256?: string;
  requirementPath?: string;
  requirementSha256?: string;
  iconPath?: string;
  iconSha256?: string;
  installationPlan?: InstallationPlan;
  installationPlanHash?: string;
  buildKey?: string;
  buildKeyVersion?: number;
  installerSha256?: string;
  installerBytes?: number;
  installerFacts?: {
    type: string;
    engine?: string;
    msi?: object | null;
    modules: string[];
    desktopShortcut?: boolean;
    updaterPolicy?: boolean;
    registeredIdentities?: object[][];
    failureEngine?: string;
  };
  buildId?: string;
  assignJobIds?: string[];
  publishJobIds?: string[];
}
export interface InstallerVersionEvidence {
  declared: string;
  embedded: {
    FileVersion?: string;
    ProductVersion?: string;
    ProductName?: string;
    IdentityVersion?: string;
  };
  fileName: string;
  verdict: 'ok' | 'suspect' | 'mismatch' | 'unavailable';
  checkedAt: string;
}
export type BuildRecord = BuildArtifacts &
  RecordIdentity & {
    recipeId: string;
    recipe: Recipe;
    release: ReleaseRecord;
    settings?: import('zod').output<typeof import('../server/domain.js').settingsSchema>;
    createdAt: string;
  };
export type JobOrigin = 'operator' | 'automatic';
export interface JobRecord extends RecordIdentity {
  attemptId?: string;
  /** Set only while a job that a person queued directly has not been picked up or joined. */
  cancellable?: boolean;
  origin?: JobOrigin;
  sourceHold?: { host: string; until: string };
  retry?: {
    state: 'waiting' | 'exhausted' | 'recovered';
    attempts: number;
    class: string;
    code: string;
    host?: string;
    retryAfterUntil?: string;
    firstFailedAt: string;
    lastFailedAt: string;
    deadline: string;
    lastError: string;
    refreshCatalogue?: boolean;
    catalogueSyncedAt?: string;
  };
  notBefore?: string;
  verification?: AssignmentVerification;
  verificationPasses?: number;

  kind: string;
  status: string;
  payload: Record<string, unknown>;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  errorCode?: string;
  errorDetails?: JsonObject;
  uploadAttempted?: boolean;
  result?: unknown;
}
export interface BridgeResults {
  Token: { access_token: string; expires_in: number; error?: string };
  Variants: { items: ReleaseRecord[] };
  Discover: ReleaseRecord;
  Build: BuildArtifacts;
  Publish: {
    appId: string;
    reused?: boolean;
    publicationId?: string;
    detectionTransport?: 'file-bytes' | 'recover';
  };
  SyncCatalogue: {
    indexPath: string;
    evergreenError?: string;
    evergreen?: number;
    winget?: number;
  };
  InspectCustomSource: {
    kind: string;
    signature: string;
    sha256?: string;
    version?: string;
    publisherMatches?: boolean;
  };
  ImportCustomerCertificate: { thumbprint: string };
  ValidateRecipe: unknown;
  StageUpdate: {
    contentVersion: string;
    patch: {
      committedContentVersion: string;
      installExperience?: object;
      returnCodes?: object[];
      allowAvailableUninstall?: boolean;
    };
  };
}
