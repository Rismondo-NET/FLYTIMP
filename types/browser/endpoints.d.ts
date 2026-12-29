import type { JsonValue, JsonObject } from '../wire.js';
declare global {
  interface BrowserSourceIssue extends BrowserInstallationError {
    checksContinue?: boolean;
    class?: string;
    host?: string;
    occurrences?: number;
    lastSuccessAt?: string;
    lastGoodVersion?: string;
    fingerprint: string;
    message: string;
    firstSeenAt: string;
    lastCheckedAt: string;
    evidence: JsonObject;
  }
  interface BrowserInstallerFamilyReview {
    variantKey: string;
    reviewToken: string;
    before: Record<string, string>;
    after: Record<string, string>;
    deviceEffect: string;
  }
  interface BrowserAppSet {
    description?: string;
    revision?: number;
    libraryIds?: string[];
    entries?: {
      profileName?: string;
      entryId?: string;
      libraryId?: string;
      libraryRevision?: number;
    }[];
    id?: string;
    name?: string;
    recipeIds?: string[];
    items?: JsonObject[];
  }
  interface BrowserAuthPolicy {
    mode?: string;
    providerId?: string;
    localEnabled?: boolean;
    revision?: number;
    publicUrl?: string;
    absoluteMinutes?: number;
    idleMinutes?: number;
  }
  interface BrowserAuthProvider {
    id?: string;
    name?: string;
    enabled?: boolean;
    type?: string;
    tenantId?: string;
    verifiedAt?: string;
    lastFailure?: { code?: string };
    accessTenantIds?: string[];
    defaultRole?: string;
    rules?: { kind?: string; value?: string; role?: string }[];
    oidc?: {
      groupsClaim?: string;
      issuer?: string;
      clientId?: string;
      clientAuth?: string;
      scopes?: string[];
      nameClaim?: string;
    };
    saml?: {
      groupsClaim?: string;
      issuer?: string;
      entryPoint?: string;
      entityId?: string;
      certificates?: string[];
      nameClaim?: string;
      spCertificate?: string;
    };
    ldap?: {
      groupAttribute?: string;
      url?: string;
      bindDn?: string;
      baseDn?: string;
      userFilter?: string;
      idAttribute?: string;
      nameAttribute?: string;
      caCertificate?: string;
    };
    rejectedIdentity?: JsonObject;
    testIdentity?: JsonObject;
    clientSecretConfigured?: boolean;
    spPrivateKeyConfigured?: boolean;
    bindPasswordConfigured?: boolean;
    revision?: number;
  }
  interface BrowserAuthSettings {
    policy: BrowserAuthPolicy;
    providers: BrowserAuthProvider[];
  }
  interface BrowserCuratedApp {
    id?: string;
    records?: BrowserCatalogueItem[];
    publisherIdentity?: string;
    switches?: string;
    limitations?: string;
    revision?: number;
    recipeDefaults?: BrowserRecipe;
    defaultsRevision?: string;
    history?: {
      level?: string;
      validationMode?: string;
      testedOn?: string;
      version?: string;
      architecture?: string;
      summary?: string;
    }[];
    sourceDocument?: string;
    documentation?: string[];
  }
  interface BrowserDirectoryCheck {
    ok?: boolean;
    steps?: { ok?: boolean; name?: string; detail?: string }[];
  }
  interface BrowserDeploymentDetail {
    id?: string;
    app?: BrowserLiveApp;
    name?: string;
    version?: string;
    installContext?: string;
    binding?: {
      recipeId?: string;
      profileName?: string;
      inventoryOnly?: boolean;
      updatesOnly?: boolean;
    };
    assignments?: BrowserAssignment[];
    dependencies?: { appId?: string; name?: string; version?: string; mode?: string }[];
    rules?: JsonObject[];
    metadataRevision?: string;
    revision?: string;
  }
  interface BrowserInheritancePreview {
    revision?: string;
    publicationId?: string;
    name?: string;
    version?: string;
    updatesOnly?: boolean;
    assignments?: BrowserAssignment[];
    sources?: BrowserInheritancePreview[];
  }
  interface BrowserUpdatePolicyView {
    checkDeferred?: boolean;
    deploymentBlocker?: { flowId: string; message: string };
    olderAssigned?: import('../assignment-sweep.js').OlderAssignedVersion[];
    policy?: BrowserUpdatePolicy;
    sources?: BrowserPublication[];
    recommendedSourceId?: string;
    connected?: boolean;
    rings?: {
      configured?: boolean;
      requiredOnly?: boolean;
      count?: number;
      profileRings?: BrowserRing[];
    };
    intervalHours?: number;
    updatedAt?: string;
  }
  interface BrowserUploadSession {
    id?: string;
    files?: {
      path?: string;
      sha256?: string;
      bytes?: number;
      size?: number;
      received?: number;
      status?: string;
    }[];
  }
  interface BrowserDeletionPreview {
    id?: string;
    name?: string;
    version?: string;
    bytes?: number;
    reclaimBytes?: number;
    shared?: boolean;
    reasons?: string[];
    blockers?: { kind?: string; id?: string; name?: string; error?: string }[];
    removed?: boolean;
    revision?: string;
    missing?: boolean;
    assignments?: JsonObject[];
    relationships?: JsonObject[];
    automaticPublishing?: boolean;
    inheritanceDependents?: {
      subscriptionId: string;
      recipeId: string;
      name: string;
      sources: { id: string; appId?: string; recipeId: string; name: string }[];
      publications: { id: string; appId?: string; recipeId: string; name: string }[];
    }[];
    assignmentInheritance?: boolean;
    builds?: number;
    publications?: number;
    customerName?: string;
    recipe?: BrowserRecipe;
  }
  interface BrowserReportManagement {
    applications?: BrowserCustomerReport['apps'];
    policy?: {
      directoryId?: string;
      revision?: number;
      brand?: string;
      accent?: string;
      timezone?: string;
      freshHours?: number;
      targets?: { name?: string; days?: number }[];
      classes?: { appId?: string; className?: string }[];
      schedule?: {
        enabled?: boolean;
        time?: string;
        periodDays?: number;
        destinationIds?: string[];
      };
      lastScheduleError?: string;
    };
    destinations?: BrowserNotificationDestination[];
    exceptions?: { id?: string; owner?: string; reason?: string; revokedAt?: string }[];
  }
  interface BrowserDirectoryPreview {
    directoryId?: string;
    previousDirectoryId?: string;
    areas?: { name?: string; label?: string; count?: number }[];
  }
  interface BrowserIntuneAppChoices {
    apps?: BrowserLiveApp[];
  }
  interface BrowserAssignmentResult {
    id?: string;
    warnings?: string[];
  }
  interface BrowserDesiredSnapshot {
    id?: string;
    desired?: { source?: { recipeId?: string }; revision?: number };
    fields?: Record<
      string,
      { status?: string; managed?: boolean; live?: JsonValue; desired?: JsonValue }
    >;
  }
  interface BrowserDesiredPlan {
    status?: string;
    createdAt?: string;
    error?: string;
    id?: string;
    revision?: number;
    reason?: string;
    steps?: {
      key?: string;
      action?: string;
      before?: JsonValue;
      value?: JsonValue;
      kind?: string;
      status?: string;
      message?: string;
    }[];
  }
  interface BrowserDesiredData {
    snapshot?: BrowserDesiredSnapshot;
    desired?: { source?: { recipeId?: string }; revision?: number };
    plans?: BrowserDesiredPlan[];
  }
  interface BrowserGitHubConnection {
    id?: string;
    repository?: string;
  }
  interface BrowserGithubPreview {
    repository?: string;
    matches?: { type?: string; id?: number; name?: string; sha256?: string }[];
    tag?: string;
    prerelease?: boolean;
    version?: string;
    private?: boolean;
    assets?: { id?: number; type?: string; name?: string; size?: number; matches?: boolean }[];
  }
  interface BrowserGuidedPreview {
    deploymentBlocker?: string | null;
    name?: string;
    publisher?: string;
    architecture?: string;
    version?: string;
    patch?: boolean;
    subscription?: BrowserSubscription;
    branding?: JsonObject;
    revision?: string;
    packageAction?: string;
  }
  interface BrowserIntuneLookup {
    nextOffset?: number;
    items?: { id?: string; displayName?: string; selectedMode?: boolean; appCount?: number }[];
  }
  interface BrowserStorageEntry {
    appId?: string;
    kind?: string;
    shared?: boolean;
    buildIds?: string[];
    path?: string;
    eligibleAt?: string;
    id?: string;
    name?: string;
    bytes?: number;
    reclaimBytes?: number;
    eligible?: boolean;
    selected?: boolean;
    reasons?: string[];
    version?: string;
    updatesOnly?: boolean;
  }
  interface BrowserStorageData {
    policy?: BrowserRetentionPolicy & {
      keepBackups?: number;
      backupDays?: number;
      stagingDays?: number;
    };
    entries?: BrowserStorageEntry[];
    freeBytes?: number;
    totalBytes?: number;
    pressure?: boolean;
    reclaimBytes?: number;
    projectedFreeBytes?: number;
    lastRun?: {
      at?: string;
      createdAt?: string;
      reclaimedBytes?: number;
      errors?: { id?: string; error?: string }[];
    };
    revision?: string;
  }
  interface BrowserCleanupResult {
    reclaimedBytes?: number;
    errors?: string[];
  }
  interface BrowserTransferPreview {
    targetTenantId?: string;
    name?: string;
    customerName?: string;
    publications?: number;
    recipe?: BrowserRecipe;
    reasons?: string[];
    revision?: string;
    builds?: (BrowserBuild & {
      companyName?: string;
      logPath?: string;
      signed?: boolean;
      retainedForPublication?: boolean;
      settings?: import('../wire.js').PackageSettings;
    })[];
  }
  interface BrowserCampaignTarget {
    bindingId?: string;
    currentAssignments?: BrowserAssignment[];
    id?: string;
    tenantId?: string;
    recipeId?: string;
    status?: string;
    name?: string;
    customerName?: string;
    error?: string;
    errors?: string[];
    skip?: boolean;
    recipe?: BrowserRecipe;
    action?: string;
    libraryRevision?: number;
    sourceEvidence?: { version?: string };
    profileName?: string;
    diff?: { path?: string; before?: JsonValue; after?: JsonValue }[];
    overrides?: { path?: string }[];
    settings?: Partial<import('../wire.js').PackageSettings>;
    rings?: BrowserRing[];
    step?: string;
    checkpoints?: Record<string, { status?: string }>;
    jobId?: string;
    rolloutId?: string;
  }
  interface BrowserCampaignPreview {
    ready?: number;
    targets?: BrowserCampaignTarget[];
    planId?: string;
    revision?: string;
  }
  interface BrowserMspBinding {
    binding?: {
      revision?: number;
      intuneConfiguration?: JsonObject;
      recipeId?: string;
      customSourceVersionId?: string;
      groups?: Record<string, string[]>;
      filters?: Record<string, string>;
      dependencies?: Record<string, string>;
    };
    content?: {
      sources?: { id?: string; name?: string }[];
      versions?: {
        id?: string;
        sourceId?: string;
        version?: string;
        mode?: string;
        status?: string;
      }[];
    };
    directoryId?: string;
  }
  interface BrowserLibraryRevision {
    intuneConfigurationIntent?: JsonObject;
    id?: string;
    name?: string;
    recipe?: BrowserRecipe;
    mappingIntent?: {
      groupKeys?: string[];
      filterKeys?: string[];
      dependencies?: { entryId?: string; key?: string }[];
    };
    sourcePolicy?: { mode?: string };
    revision?: number;
  }
  interface BrowserCampaignRetry {
    completed?: string[];
    step?: string;
    id?: string;
    revision?: string;
    targets?: BrowserCampaignTarget[];
  }
  interface BrowserMspBulk {
    id?: string;
    name?: string;
    status?: string;
    createdAt?: string;
    targets?: BrowserCampaignTarget[];
  }
  interface BrowserCatalogueDetail {
    provenance?: string;
    architecture?: string;
    variants?: BrowserCatalogueVariant[];
    /** What each variant changes in the draft, its caution and whether it can install silently. */
    defaults?: { draft: Partial<BrowserRecipe>; notes: string; silentCommand: boolean }[];
    entry?: BrowserCatalogueItem;
    description?: string;
    availableArchitectures?: string[];
    /** Set when the source did not answer and an earlier read is shown. */
    stale?: { readAt: number; error: string };
    notes?: string[];
    draft?: BrowserRecipe;
  }
  interface BrowserRebuildPreview {
    hasBuild?: boolean;
    version?: string;
    changed?: string[];
    current?: BrowserBuild;
    revision?: string;
    name?: string;
    assignments?: number;
  }
  interface BrowserRetentionApplication {
    recipeId?: string;
    name?: string;
    profileName?: string;
    source?: string;
    entries?: BrowserStorageEntry[];
  }
  interface BrowserRetentionResponse {
    policyKey?: string;
    directoryId?: string;
    policy?: BrowserRetentionPolicy;
    automation?: BrowserRetentionAutomation;
    defaults?: BrowserRetentionPolicy;
    policies?: BrowserRetentionApplicationPolicy[];
    jobs?: BrowserJob[];
    limitations?: string[];
    applications?: BrowserRetentionApplication[];
    revision?: string;
    entries?: BrowserStorageEntry[];
    execution?: JsonObject;
    rollouts?: BrowserRollout[];
    reasons?: string[];
    snapshot?: JsonObject;
    current?: JsonObject;
    capability?: JsonObject;
    enabled?: boolean;
    totalBytes?: number;
    reclaimBytes?: number;
  }
  interface BrowserRiskProduct {
    mappingUpdatedAt?: string;
    identity?: BrowserRiskChoice;
    mappingSource?: string;
    mapped?: boolean;
    key?: string;
    name?: string;
    publisher?: string;
    cpe?: string;
  }
  interface BrowserRiskData {
    lastRun?: { at?: string; errors?: string[] };
    feeds?: { label?: string; fetchedAt?: string; error?: string; entries?: number }[];
    enabled?: boolean;
    intervalHours?: number;
    nvdApiKey?: string;
    products?: BrowserRiskProduct[];
    unmapped?: number;
    refreshing?: boolean;
    directoryId?: string;
    findings?: BrowserRiskFinding[];
  }
  interface BrowserSigningData {
    certificates?: {
      thumbprint?: string;
      subject?: string;
      validNow?: boolean;
      hasPrivateKey?: boolean;
      notAfter?: string;
    }[];
  }
  interface BrowserSoftwareDevice {
    operatingSystem?: string;
    ownership?: string;
    lastSyncDateTime?: string;
    id?: string;
    name?: string;
    user?: string;
    version?: string;
  }
  interface BrowserSoftwareDevices {
    devices?: BrowserSoftwareDevice[];
    checkedAt?: string;
    stale?: boolean;
    error?: string;
  }
  interface BrowserSupportPreview {
    redaction?: JsonObject;
    bundle?: { id?: string };
  }
  interface BrowserTroubleshootingData {
    supportRequests?: { id?: string; createdAt?: string; status?: string }[];
  }
  interface BrowserTransitionPlan {
    recipeId?: string;
    id?: string;
    status?: string;
    purpose?: string;
    sourceVersion?: string;
    targetVersion?: string;
    steps?: { kind?: string; appId?: string; phase?: number; name?: string; status?: string }[];
    sourceAppId?: string;
    targetAppId?: string;
    error?: string;
    warnings?: string[];
    rings?: BrowserRing[];
    configurationSnapshot?: JsonObject;
    assignmentSnapshots?: JsonObject[];
  }
  interface BrowserVmConfig {
    enabled?: boolean;
    url?: string;
    tokenId?: string;
    hasToken?: boolean;
    caPem?: string;
    allowedBridges?: string[];
    protectedVmIds?: number[];
    vmIdStart?: number;
    vmIdEnd?: number;
    timeoutMinutes?: number;
    maxPayloadMiB?: number;
  }
  interface BrowserHealthDecision {
    rolloutId?: string;
    ringIndex?: number;
    checkedAt?: string;
    status?: string;
    reasons?: string[];
    kind?: string;
    index?: number;
    reason?: string;
    covered?: number;
    counts?: { installed?: number; failed?: number };
  }
  interface BrowserHealthPopulation {
    rolloutId?: string;
    ringIndex?: number;
    count?: number;
    kind?: string;
    index?: number;
    deviceIds?: string[];
    semantics?: string;
  }
  interface BrowserHealthData {
    decisions?: BrowserHealthDecision[];
    populations?: BrowserHealthPopulation[];
  }
  interface BrowserHealthPolicy {
    timeoutAction?: string;
    requireValidation?: boolean;
    timezone?: string;
    windows?: { days?: number[]; start?: string; end?: string }[];
    blackouts?: { start?: string; end?: string }[];
  }
  interface BrowserSetupData {
    passwordPending?: boolean;
    fresh?: boolean;
    checks?: { name?: string; ok?: boolean; ready?: boolean }[];
    httpsConfigured?: boolean;
    workspaceName?: string;
    brandingConfigured?: boolean;
    loginPolicy?: BrowserAuthPolicy;
    skipped?: number[];
    steps?: string[];
    completed?: number[];
  }
  interface BrowserAutomationData {
    actions?: string[];
  }
  interface BrowserPlatformOperation {
    operationId?: string;
  }
  interface BrowserPlatformCandidate {
    key?: string;
  }
  interface BrowserIntuneBinding {
    id?: string;
  }
  interface BrowserVmScenario {
    scenario?: string;
    result?: string;
    status?: string;
    phase?: string;
    vmid?: number;
    cleanedAt?: string;
    report?: JsonObject;
  }
  interface BrowserCatalogueItem {
    catalogueKey?: string;
    existingRecipeId?: string;
    effect?: string;
    architecture?: string;
  }
  interface BrowserAssignmentSettings {
    notifications?: string;
    deliveryOptimizationPriority?: string;
    installTimeSettings?: {
      startDateTime?: string;
      deadlineDateTime?: string;
      useLocalTime?: boolean;
    };
    restartSettings?: {
      gracePeriodInMinutes?: number;
      countdownDisplayBeforeRestartInMinutes?: number;
      restartNotificationSnoozeDurationInMinutes?: number;
    };
  }
  interface BrowserContextPolicy {
    userInstallationsEnabled?: boolean;
    localPackagingEnabled?: boolean;
    revision?: number;
    enabledCustomers?: { tenantId: string; directoryId: string }[];
  }
  interface BrowserBuildReadiness {
    level?: string;
    builtAt?: string;
    invalidation?: string[];
    matrix?: { scenario?: string; result?: string; testedAt?: string; observations?: number }[];
    identity?: { digest?: string };
    evidence?: {
      id?: string;
      scenario?: string;
      result?: string;
      level?: string;
      testedAt?: string;
      stale?: boolean;
      recordedAt?: string;
      actor?: string;
      origin?: string;
      sharedFrom?: string;
      environment?: string;
      notes?: string;
      attachment?: { name?: string; text?: string };
    }[];
  }
  interface BrowserRiskChoice {
    label?: string;
    cpe?: string;
    eol?: string;
    kev?: string[][];
  }
  interface BrowserRetentionAutomation {
    enabled?: boolean;
    status?: string;
    lastError?: string;
  }
  interface BrowserRetentionApplicationPolicy extends BrowserRetentionPolicy {
    recipeId?: string;
    name?: string;
    profileName?: string;
    automation?: BrowserRetentionAutomation;
    localAutomation?: { detail?: string };
    protectedVersions?: string[];
  }
  interface BrowserCatalogueVariant {
    archiveInstaller?: string;
    id?: string;
    architecture?: string;
    type?: string;
    url?: string;
    name?: string;
    version?: string;
    sha256?: string;
    installerArchitecture?: string;
    supported?: boolean;
    compatible?: boolean;
    patch?: boolean;
    scope?: string;
    reason?: string;
    uri?: string;
    recipeDefaults?: BrowserRecipe;
    installerType?: string;
    packageFormat?: 'bundle' | 'standalone' | 'unknown';
    originalUri?: string;
    locale?: string;
    metadata?: JsonObject;
    installArgs?: string;
    productCode?: string;
  }
  interface BrowserReportingUser {
    id?: string;
    userPrincipalName?: string;
    userName?: string;
    conflicting?: boolean;
    counts?: Record<string, number>;
  }
  interface BrowserReportingDevice {
    deviceId?: string;
    deviceName?: string;
    userName?: string;
    installedVersion?: string;
    reportedVersion?: string;
    requiredVersion?: string;
    errorCode?: number | string;
    waiting?: boolean;
    /** The figure that counts this device, and why it failed or waits. */
    result?: string;
    reason?: string;
    noSignedInUser?: boolean;
    conflicting?: boolean;
    state?: string;
    userPrincipalName?: string;
    reportedAt?: string;
    freshness?: string;
    detail?: string;
    errorHex?: string;
  }
  interface BrowserReportingData {
    devices?: { rows?: BrowserReportingDevice[] };
  }
  interface BrowserReportingHistory {
    limitation?: string;
    snapshots?: {
      collectedAt?: string;
      complete?: boolean;
      appStatus?: string;
      rows?: (BrowserReportingDevice & BrowserReportingUser)[];
    }[];
  }
  interface BrowserLoginOptions {
    providers?: { id?: string; name?: string; type?: string }[];
    local?: boolean;
    firstPasswordAvailable?: boolean;
    localEnabled?: boolean;
  }
  interface BrowserPackageUpdatePreview {
    revision?: string;
    name?: string;
    version?: string;
    assignments?: BrowserAssignment[];
  }
  interface BrowserRiskFinding {
    recipeId?: string;
    key?: string;
    name?: string;
    publisher?: string;
    version?: string;
    assessed?: boolean;
    reason?: string;
    severity?: string;
    incomplete?: boolean;
    checkedAt?: string;
    softwareObservedAt?: string | null;
    softwareInventoryStale?: boolean | null;
    kev?: JsonObject[];
    cves?: JsonObject[];
    eol?: JsonObject;
    sources?: string[];
  }
  interface BrowserRetentionStatus extends BrowserRetentionPolicy {
    attention?: boolean;
    detail?: string;
    status?: string;
    lastRunAt?: string;
    nextRunAt?: string;
  }
  interface BrowserStorageOverview {
    tenantId?: string;
    directoryId?: string;
    host?: string;
    customer?: string;
    checkedAt?: string;
    local?: BrowserStorageData & { nextRunAt?: string };
    maintenance?: BrowserStorageData & {
      backupInformation?: {
        dataDirectory?: string;
        privateDirectory?: string;
        databasePath?: string;
        artifactsDirectory?: string;
        runtimeDirectory?: string;
        databaseBackupsDirectory?: string;
        updateBackupsDirectory?: string;
        lastDatabaseBackupAt?: string;
        lastPlatformBackupAt?: string;
      };
      lastScan?: { totalBytes?: number; folders?: number; review?: number };
      roots?: Record<string, string>;
      nextRunAt?: string;
    };
    applications?: {
      id?: string;
      name?: string;
      profileName?: string;
      policy?: BrowserRetentionPolicy;
      automation?: BrowserRetentionAutomation;
      local?: BrowserRetentionStatus;
      intune?: BrowserRetentionStatus;
    }[];
    intuneDefault?: BrowserRetentionResponse;
  }
  interface BrowserTransitionDashboard {
    transitions?: BrowserTransitionPlan[];
    policies?: {
      recipeId?: string;
      purpose?: string;
      enabled?: boolean;
      error?: string;
      rings?: BrowserRing[];
    }[];
  }
  interface BrowserCustomSource {
    sharingRights?: string;
    rightsStatement?: string;
    id?: string;
    name?: string;
    mode?: string;
    maintainedRecipeId?: string;
    notes?: string;
  }
  interface BrowserCustomVersion {
    verification?: { installerIconVerified?: boolean };
    fingerprint?: string;
    id?: string;
    sourceId?: string;
    version?: string;
    mode?: string;
    primaryPath?: string;
    status?: string;
    createdAt?: string;
    entryPoints?: { install?: string; uninstall?: string; repair?: string };
    transforms?: string[];
    patches?: string[];
    files?: { path?: string; size?: number; sha256?: string }[];
    metadata?: JsonObject;
  }
  interface BrowserCustomSources {
    licensedReadiness?: { sourceId?: string; status?: string }[];
    directoryId?: string;
    sources?: BrowserCustomSource[];
    versions?: BrowserCustomVersion[];
    uploads?: (BrowserUploadSession & BrowserCustomVersion)[];
  }
  interface BrowserSoftwareApp {
    waitingForWinget?: boolean;
    fingerprint?: string;
    candidates?: BrowserSoftwareCandidate[];
    resolution?: { reason?: string };
    selected?: BrowserSoftwareCandidate;
    id?: string;
    name?: string;
    publisher?: string;
    version?: string;
    platform?: string;
    architecture?: string;
    status?: string;
    deviceCount?: number;
    confidence?: string;
    evidence?: string[];
  }
  interface BrowserSoftwareInventory {
    directoryId?: string;
    apps?: BrowserSoftwareApp[];
    sync?: BrowserSync & {
      permissionStatus?: string;
      permissionError?: string;
      coverage?: string;
      config?: { enabled?: boolean; intervalHours?: number };
    };
  }
  interface BrowserDeviceLookupMatch {
    id: string;
    name: string;
    userPrincipalName?: string;
    operatingSystem?: string;
    lastSyncDateTime?: string;
  }
  interface BrowserDeviceLookupResults {
    directoryRevision: string;
    device?: BrowserDeviceLookupMatch;
    matches?: BrowserDeviceLookupMatch[];
    matchesTruncated?: boolean;
    appOutcomes?: (BrowserReportingRetention & {
      appId: string;
      name: string;
      version?: string;
      complete?: boolean;
      collectedAt?: string;
      rows: BrowserReportingDevice[];
      waiting?: { durationMs?: number; since?: string; reason?: string };
    })[];
    previousAppOutcomes?: BrowserDeviceLookupResults['appOutcomes'];
    remediationEvidence?: any;
    software?: {
      available: boolean;
      items: { name?: string; version?: string; publisher?: string; platform?: string }[];
      error?: string;
    };
  }
  interface BrowserReportingDashboard {
    limitation?: string;
    retentionHold?: boolean;
    schedules?: BrowserReportingSchedule[];
    apps?: (BrowserReportingData & BrowserLiveApp)[];
  }
  interface BrowserLocalView {
    query: string;
    filter: string;
    status: string;
    sort: string;
    direction: string;
    page: number;
    size: number;
  }
  interface BrowserApplicationListView {
    query: string;
    source: string;
    update: string;
    assigned: string;
    automation: string;
    sort: string;
    page: number;
    size: number;
  }

  interface BrowserSoftwareCandidate {
    kind?: string;
    id?: string;
    name?: string;
    publisher?: string;
    architecture?: string;
    profileName?: string;
    provider?: string;
    catalogueKey?: string;
  }
  interface BrowserReportingLineReference {
    appId?: string;
    version?: string | null;
    name?: string | null;
  }
  interface BrowserReportingRetention {
    assignmentDisposition?: 'replaced' | 'not-assigned' | 'removed-from-intune';
    versionStatus?: 'current' | 'superseded' | 'unassigned' | 'removed';
    isCurrent?: boolean;
    removedFromIntune?: boolean;
    deploymentPurpose?: 'install' | 'update' | null;
    supersededBy?: BrowserReportingLineReference | null;
    lineCurrent?: BrowserReportingLineReference | null;
    reportKeptUntil?: string;
    reportRemovedAt?: string;
    reportCollectionPaused?: boolean;
    reportRetentionBlocker?:
      | 'collection'
      | 'rollout'
      | 'version-transition'
      | 'update-health'
      | 'awaiting-confirmation'
      | 'inventory-untrusted'
      | 'removal-failed'
      | 'pending-removal';
  }
  interface BrowserReportingSchedule extends BrowserReportingRetention {
    appId?: string;
    name?: string;
    enabled?: boolean;
    intervalHours?: number;
    optedOut?: boolean;
    nextRunAt?: string;
    lastStatus?: string;
    lastError?: { message?: string };
  }
  interface BrowserReportingSummary {
    counts?: Record<string, number>;
    available?: boolean;
    observedDevices?: number;
    noSignedInUserDevices?: number;
    conflictingDevices?: number;
    unidentifiedObservations?: number;
    staleOrUndatedDevices?: number;
  }
  interface BrowserReportingUsers {
    independent?: boolean;
    complete?: boolean;
    error?: { message?: string };
    scope?: string;
    rows?: BrowserReportingUser[];
  }
  interface BrowserReportingData extends BrowserReportingRetention, BrowserAppReport {
    failureReasons?: BrowserFailureReason[];
    recipeId?: string;
    appId?: string;
    name?: string;
    requiredVersion?: string;
    origin?: string;
    collectedAt?: string;
    complete?: boolean;
    appStatus?: string;
    latestRunStatus?: string;
    collectionFreshness?: string;
    collectionTimedOut?: boolean;
    userConflicts?: number;
    summary?: BrowserReportingSummary;
    users?: BrowserReportingUsers;
    derivedUsers?: BrowserReportingUsers;
    schedule?: BrowserReportingSchedule;
    runs?: {
      startedAt?: string;
      status?: string;
      resumedAt?: string;
      leaseUntil?: number;
      error?: { message?: string };
    }[];
    history?: { collectedAt?: string; complete?: boolean; summary?: BrowserReportingSummary }[];
    source?: { limitation?: string };
    membership?: JsonObject;
    assignments?: { error?: { message?: string } };
    appError?: { message?: string };
  }
}
