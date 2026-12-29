import type { JsonValue, JsonObject, JobLiveView } from '../wire.js';
declare global {
  interface BrowserSync {
    status?: string;
    error?: string;
    checkedAt?: string;
    syncedAt?: string;
    updatedAt?: string;
    count?: number;
  }
  interface BrowserLiveApp {
    id?: string;
    appId?: string;
    recipeId?: string;
    name?: string;
    displayName?: string;
    publisher?: string;
    version?: string;
    installContext?: string;
    contextSource?: string;
    updatesOnly?: boolean;
    assignments?: BrowserAssignment[];
    assignmentStatus?: string;
    assignmentSummary?: string;
    assignmentsCheckedAt?: string;
    assignmentCount?: number;
  }
  interface BrowserAssignment {
    id?: string;
    intent?: string;
    target?: {
      groupId?: string;
      deviceAndAppManagementAssignmentFilterId?: string;
      deviceAndAppManagementAssignmentFilterType?: string;
      '@odata.type'?: string;
    };
    settings?: BrowserAssignmentSettings;
  }
  interface BrowserInventory {
    apps?: BrowserLiveApp[];
    status?: string;
    error?: string;
    checkedAt?: string;
    readAt?: string;
    lastReadAt?: string;
    updatedAt?: string;
  }
  /** Each reporting device is in exactly one of the figures after the first. */
  interface BrowserReportFigures {
    reporting: number;
    installed: number;
    failed: number;
    waiting: number;
    unknown: number;
    notInstalled: number;
    notChosen: number;
    notApplicable: number;
    /** The part of notApplicable that waits for a work account. */
    noSignedInUserDevices: number;
  }
  interface BrowserFailureReason {
    id: string;
    waiting: boolean;
    title: string;
    explanation: string;
    nextStep: string;
    remedy: string;
    appIds: string[];
    devices: number;
  }
  /** An application over its current deployments. Without a readable report it has no figures. */
  interface BrowserReportedApplication {
    id: string;
    appIds: string[];
    collectedAt: string;
    figures: BrowserReportFigures | null;
    reasons?: BrowserFailureReason[];
  }
  interface BrowserAppReport {
    figures?: BrowserReportFigures | null;
    /** On the first deployment of an application; two profiles can share it. */
    applications?: BrowserReportedApplication[];
  }
  interface BrowserReportRow {
    id: string;
    name: string;
    deployments: BrowserReportingData[];
    figures: BrowserReportFigures | null;
    collectedAt: string;
    reasons?: BrowserFailureReason[];
    /** The heading for what the figures at the top leave out. */
    section: string;
  }
  /** The reports that Collect new reports has asked for. */
  interface BrowserReportBatch {
    appIds: string[];
    /** One sentence for every request that was not accepted. */
    refused: string[];
    /** When the requests were answered, 0 before that. */
    sentAt: number;
  }
  interface BrowserDeviceStatus extends BrowserAppReport {
    appId?: string;
    requiredVersion?: string;
    deploymentPurpose?: 'install' | 'update' | null;
    complete?: boolean;
    appStatus?: string;
    collectedAt?: string;
    observedDevices?: number;
    noSignedInUserDevices?: number;
    counts?: Record<string, number>;
  }
  interface BrowserStatusAutomation {
    enabled?: boolean;
    intervalMinutes?: number;
    maxApps?: number;
    reportingEnabled?: boolean;
    assignmentsEnabled?: boolean;
    lastCollectedAt?: string;
    nextRunAt?: string;
    assignmentsCheckedAt?: string;
    error?: string;
  }
  interface BrowserRetentionPolicy {
    minFreeGiB?: number;
    failedDays?: number;
    maxAgeDays?: number;
    localArtifacts?: boolean;
    enabled?: boolean;
    keepVersions?: number;
    minAgeDays?: number;
    intuneApps?: boolean;
    intervalHours?: number;
    maxDeletionsPerRun?: number;
    revision?: number;
    source?: string;
  }
  interface BrowserRing {
    name?: string;
    delayHours?: number;
    requireApproval?: boolean;
    approvedAt?: string;
    target?: string;
    groupIds?: string[];
    excludeGroupIds?: string[];
    intent?: string;
    deadlineDays?: number;
    availabilityDays?: number;
    status?: string;
    startedAt?: string;
    assignedAt?: string;
    eligibleAt?: string;
    error?: string;
    jobId?: string;
    notifications?: string;
    deliveryOptimizationPriority?: string;
    filter?: { id?: string; mode?: string };
  }
  interface BrowserUpdatePolicy {
    deployments?: {
      updatesOnly: boolean;
      label: string;
      version: string;
      appId: string;
      publicationId: string;
      covered: boolean;
      sourcePublicationId: string | null;
      sourceVersion: string | null;
      sourceAppId: string | null;
      sourceUpdatesOnly: boolean | null;
    }[];
    sourcePublicationId?: string;
    sourcePublicationIds?: string[];
    deploymentScope?: string;
    lineLeftBehind?: { label?: string; version?: string };
    behavior?: string;
    retirePrevious?: boolean;
    supersedePrevious?: boolean;
    keepTiming?: boolean;
    uploadChoice?: string;
    uploadsUpdateOnly?: boolean | null;
    mode?: string;
    label?: string;
    summary?: string;
    paused?: boolean;
    assignmentMode?: string;
  }
  interface BrowserPermissions {
    state?: string;
    status?: string;
    checkedAt?: string;
    error?: string;
    required?: string[];
    missing?: string[];
    scopes?: string[];
  }
  interface BrowserStorageStatus {
    available?: boolean;
    freeBytes?: number;
    minimumFreeBytes?: number;
    dataBytes?: number;
    artifactsBytes?: number;
    status?: string;
    error?: string;
  }
  interface BrowserState {
    inventory?: BrowserInventory;
    softwareDiscoverySync?: BrowserSync;
    groupSync?: BrowserSync;
    updatePolicies?: Record<string, BrowserUpdatePolicy>;
    deviceStatus?: BrowserDeviceStatus[];
    applicationFacts?: Record<string, BrowserApplicationFacts>;
    statusAutomation?: BrowserStatusAutomation;
    retention?: {
      defaults?: BrowserRetentionPolicy;
      applications?: Record<string, BrowserRetentionPolicy>;
    };
    groups?: BrowserGroup[];
    permissions?: BrowserPermissions;
    storageStatus?: BrowserStorageStatus;
    ringTemplate?: BrowserRing[];
  }
  interface BrowserApplicationFacts {
    intune?: {
      purpose: 'install' | 'update';
      assignedVersion?: string;
      uploadedVersion?: string;
      configurationStatus?: 'pending' | 'failed';
      configurationVersion?: string;
    }[];
    lastUploadAt?: string;
    assignments?: {
      status: 'assigned' | 'unassigned' | 'unknown';
      targets?: Record<
        string,
        {
          groups?: number;
          excluded?: number;
          allDevices?: number;
          allUsers?: number;
          other?: number;
        }
      >;
      partial?: boolean;
    };
    rollout?: { status: string; ring?: number; rings?: number };
    jobs?: { kind: string; status: string; count: number }[];
  }
  interface BrowserPublication {
    assignmentSweep?: import('../assignment-sweep.js').AssignmentSweepOutcome;
    assignmentsRetiredAt?: string;
    retiredByPublicationId?: string;
    configurationComplete?: boolean;
    publicationId?: string;
    deletedAt?: string;
    configurationStatus?: string;
  }
  interface BrowserSubscription {
    paused?: boolean;
    retirePreviousAssignments?: boolean;
    assignmentMode?: string;
    updatedAt?: string;
    inheritFromPublicationId?: string;
    inheritanceBehavior?: string;
    rings?: BrowserRing[];
  }
  interface BrowserRelease {
    checkedAt?: string;
  }
  interface BrowserJobPayload {
    inheritance?: boolean | JsonObject;
    campaignId?: string;
    managedCampaign?: boolean;
    mspBulkTargetId?: string;
    inheritancePlan?: { assignments?: { intent?: string }[] };
    /** Build jobs read from /jobs/:id only; summaries omit it. */
    release?: { sourceArchitecture?: string; uri?: string };

    sweep?: boolean;
    successorPublicationId?: string;
    policyId?: string;
    directoryId?: string;
    line?: 'install' | 'update';
    expectedRows?: string[];
    expectedSuccessorDigest?: string;
    recipeId?: string;
    publicationId?: string;
    buildId?: string;
    externalApp?: BrowserLiveApp;
    recipe?: BrowserRecipe;
    operationId?: string;
    appId?: string;
    origin?: string;
    purpose?: string;
    installContext?: string;
  }
  interface BrowserJobResult {
    removed?: number;
    sweepSkipped?: string;
    appId?: string;
    publicationId?: string;
    buildId?: string;
    path?: string;
    uploadAttempted?: boolean;
    configurationStatus?: string;
  }
  interface BrowserJob extends JobLiveView {
    restoreExpired?: boolean;
    dismissedBy?: string;
    cancellable?: boolean;
    cancelledBy?: string;
    needsAttention?: boolean;
    resolution?:
      | { reason?: never; jobId: string; version: string; finishedAt: string }
      | { reason: 'applicationRemoved' }
      | { reason: 'obsoleteCopy'; version: string; sourceVersion: string };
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
    };
    notBefore?: string;
    waitReason?: 'source-hold' | 'catalogue-refresh' | 'deliveryDeferred' | 'deliveryRetry';
    deliveryDeferred?: boolean;
    uploadAttempted?: boolean;
    retryWorkflow?: 'deployment workflow' | 'Application sets';
    deploymentWorkflow?: { status: string; stoppedError?: string; stoppedCode?: string };
    laterDelivery?: { application: string; version: string };
    verification?: import('../assignment-verification.js').AssignmentVerification;

    mode?: string;
    updatedAt?: string;
    payload?: BrowserJobPayload;
    result?: BrowserJobResult;
    recoveredAt?: string;
    recoveredBy?: string;
    stagedUpdate?: { appId?: string };
  }
  interface BrowserJobDismissal {
    dismissed: number;
    alreadyDismissed: number;
    jobs: {
      id: string;
      updatedAt: string;
      dismissedAt: string;
      dismissedBy?: string;
      resolution?: BrowserJob['resolution'];
      needsAttention: boolean;
      sourceIssueExists: boolean;
    }[];
    unchangedJobs?: {
      id: string;
      updatedAt: string;
      needsAttention: boolean;
      sourceIssueExists: boolean;
      resolution?: BrowserJob['resolution'];
    }[];
    alreadyDismissedJobs?: {
      id: string;
      updatedAt: string;
      dismissedAt: string;
      dismissedBy?: string;
      resolution?: BrowserJob['resolution'];
      needsAttention: boolean;
      sourceIssueExists: boolean;
    }[];
  }
  interface BrowserJobRestore {
    restored: boolean;
    job?: {
      id: string;
      updatedAt: string;
      needsAttention: boolean;
      sourceIssueExists: boolean;
      resolution?: BrowserJob['resolution'];
    };
    currentJob?: BrowserJob;
  }
  interface BrowserGroup {
    groupId?: string;
  }
  interface BrowserDirectAssignment {
    target?: string;
    groupIds?: string[];
    excludeGroupIds?: string[];
    intent?: string;
    availabilityDays?: number;
    deadlineDays?: number;
    useLocalTime?: boolean;
    filter?: { id?: string; mode?: string };
    notifications?: string;
    deliveryOptimizationPriority?: string;
    restartGrace?: {
      gracePeriodMinutes?: number;
      countdownMinutes?: number;
      snoozeMinutes?: number;
    };
  }
  interface BrowserFlow extends BrowserGuidedPreview {
    assignment?: BrowserDirectAssignment;
    jobs?: BrowserJob[];
    tasks?: JsonObject[];
    recovery?: string;
    waitingFor?: JobLiveView['waitingFor'];
    appId?: string;
    buildId?: string;
    jobId?: string;
    recipeName?: string;
    purpose?: string;
    step?: string;
  }
  interface BrowserBuild {
    name?: string;
    assignments?: number;
    revision?: string;
    recipe?: BrowserRecipe;
    pinned?: boolean;
    signerIdentity?: { subject?: string; issuer?: string; thumbprint?: string };
    sourceManifestFiles?: string[];
  }
  interface BrowserUser extends BrowserSession {
    id?: string;
  }
  interface BrowserRollout {
    deletedAt?: string;
    version?: string;
    rings?: BrowserRing[];
  }
  interface BrowserRecoveryInfo {
    title: string;
    explanation: string;
    action: 'policy' | 'clone' | 'recipe' | 'variants' | 'reread' | null;
  }
  interface BrowserErrorDetails extends JsonObject {
    expected?: string;
    expectedContext?: string;
    live?: string;
    liveContext?: string;
    actual?: string;
    deniedDestinations?: { tenantId: string; reason: string }[];
    alternatives?: { key: string; type?: string; installerType: string; scope: string }[];
    replacementFormat?: 'bundle' | 'standalone' | 'unknown';
    replacementType?: string;
    replacementUri?: string;
  }
  interface BrowserInstallationError {
    code?: string;
    message?: string;
    details?: BrowserErrorDetails;
  }
  interface BrowserCapability {
    enabled?: boolean;
    revision?: number;
  }
}

declare global {
  interface BrowserInventory {
    missing?: BrowserPublication[];
    pending?: BrowserPublication[];
    unverified?: BrowserPublication[];
    historical?: BrowserPublication[];
    directoryId?: string;
    complete?: boolean;
  }
  interface BrowserLiveApp {
    state?: string;
    architecture?: string;
    origin?: string;
    matches?: BrowserRecipe[];
    customerName?: string;
    tenantId?: string;
    bindingKind?: string;
    bindingId?: string;
    directoryId?: string;
    missing?: boolean;
    isFeatured?: boolean;
    assignmentKnown?: boolean;
    assigned?: boolean;
    otherContextMatches?: BrowserLiveApp[];
  }
  interface BrowserSync {
    complete?: boolean;
    pages?: number;
    stale?: boolean;
    syncing?: boolean;
  }
  interface BrowserStatusAutomation {
    intervalHours?: number;
    automaticSchedules?: number;
    apps?: number;
    overdueCount?: number;
    failing?: { lastError?: string }[];
    installedSoftware?: { permitted?: boolean; checkedAt?: string };
  }
  interface BrowserDeviceStatus {
    freshness?: string;
  }
  interface BrowserJobPayload {
    guidedId?: string;
    replacement?: { appId?: string };
  }
  interface BrowserJobResult {
    assignmentJobId?: string;
    buildJobId?: string;
  }
  interface BrowserStorageStatus {
    policy?: { maxBytes?: number; enabled?: boolean; minFreeGiB?: number };
  }
  interface BrowserPermissions {
    consentUrl?: string;
    results?: { permission?: string; status?: string }[];
  }
  interface BrowserShortcutProfile {
    ids: string[];
    msi?: string;
    exe?: string;
  }
  interface BrowserUpdaterPolicy {
    id?: string;
    name?: string;
    enable?: NonNullable<BrowserRecipe['updaterActions']>;
    disable?: NonNullable<BrowserRecipe['updaterActions']>;
  }
}
