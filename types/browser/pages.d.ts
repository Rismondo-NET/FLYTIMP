import type { JsonValue, JsonObject, ServiceError } from '../wire.js';
import type { ApiError } from '../shared.js';
declare global {
  type BrowserHttpErrorBody = Partial<ApiError> & JsonObject;
  /** `message` is for people, `original` is the server's exact text. `about` is the customer who was
   * selected when the request started, or `true` for the installation. */
  type BrowserServiceError = ServiceError & {
    original?: string;
    about?: string | true;
    details?: BrowserErrorDetails;
  };
  interface BrowserHttpsData {
    configured?: boolean;
    supported?: boolean;
    publicUrl?: string;
    port?: number;
    certificate?: {
      daysRemaining: number;
      subject: string;
      issuer: string;
      names: string[];
      validTo: string;
      fingerprint: string;
    };
    operation?: { phase: string; message?: string; rollback?: string };
  }
  interface BrowserSetupData {
    status?: string;
    tenantId?: string;
    permissionGuide?: JsonObject;
    revision?: number;
    step?: number;
  }
  interface BrowserPlatformCandidate {
    version?: string;
    name?: string;
    bytes?: number;
    publishedAt?: string;
    url?: string;
    notes?: string;
    sha256?: string;
  }
  interface BrowserPlatformOperation {
    id?: string;
    version?: string;
    phase?: string;
    step?: 'download' | 'verify' | 'backup' | 'install' | 'health' | 'restart' | 'recover';
    message?: string;
    updatedAt?: string;
    recovering?: boolean;
    monitoringAvailable?: boolean;
    outcomeVersion?: string;
    taskState?: 'running' | 'stopped' | 'unknown';
    failure?: {
      code?: string;
      message?: string;
      stage?: string;
      phase?: string;
      rollback?: string;
      logExcerpt?: string;
    };
    recoveryAvailable?: boolean;
  }
  interface BrowserPlatformData {
    maintenance?: {
      active: boolean;
      observedAt?: string;
      outcomeVersion?: string;
      lastStatusAt?: string;
      statusUnavailable?: boolean;
    };
    version?: string;
    supported?: boolean;
    credentialConfigured?: boolean;
    credentialSource?: string;
    checking?: boolean;
    check?: {
      candidate?: BrowserPlatformCandidate;
      message?: string;
      checkedAt?: string;
      status?: string;
    };
    operation?: BrowserPlatformOperation;
    blockers?: string[];
    jobs?: BrowserJob[];
  }
  interface BrowserAutomationIdentity {
    id?: string;
    name?: string;
    customers?: { tenantId: string }[];
    actions?: string[];
    expiresAt?: string | null;
    revokedAt?: string;
    createdAt?: string;
    lastUsedAt?: string | null;
  }
  interface BrowserAutomationRequest {
    id: string;
    tenantId: string;
    operation: string;
    resourceName: string;
    requestedBy: string;
    createdAt: string;
    expiresAt: string;
  }
  interface BrowserAutomationData {
    identities?: BrowserAutomationIdentity[];
  }
  interface BrowserNotificationDestination {
    id?: string;
    name?: string;
    type?: string;
    enabled?: boolean;
    configured?: boolean;
    host?: string;
    sender?: string;
    recipients?: string[];
    customerTags?: string[];
    events?: string[];
    severities?: string[];
    payloadVersion?: number;
    signingEnabled?: boolean;
    authHeaderNames?: string[];
  }
  interface BrowserMailServer {
    configured: boolean;
    passwordSet: boolean;
    /** Names the settings that were read; a save or removal sends it back. */
    version: string;
    host?: string;
    port?: number;
    security?: 'starttls' | 'tls' | 'none';
    username?: string;
    senderAddress?: string;
    senderName?: string;
    /** Who uses it; no customer means the hub. */
    destinations: { customer: string | null; name: string }[];
  }
  interface BrowserNotificationData {
    mailServer?: { configured: boolean; sender: string | null };
    /** Names the settings that were read; a save sends it back. */
    version?: string;
    /** When an event is critical, in words, by event type. */
    criticalEvents?: Record<string, string>;
    severities?: string[];
    directoryId?: string;
    timezones?: string[];
    subject?: string;
    semantics?: string;
    eventTypes?: string[];
    pendingDigest?: number;
    config?: {
      enabled?: boolean;
      timezone?: string;
      digest?: { enabled?: boolean; time?: string };
      quietHours?: { enabled?: boolean; start?: string; end?: string };
      criticalOverride?: boolean;
      events?: string[];
      destinations?: BrowserNotificationDestination[];
    };
    history?: {
      id?: string;
      /** Tells about the destination as it is set up now. */
      current?: boolean;
      createdAt?: string;
      eventType?: string;
      waiting?: boolean;
      noSignedInUser?: boolean;
      reachesNoDevice?: boolean;
      eventId?: string;
      tenantId?: string;
      destinationId?: string;
      destinationName?: string;
      destinationType?: string;
      status?: string;
      attempts?: number;
      error?: string;
      /** What went wrong although the message was accepted. */
      detail?: string;
      acceptedAt?: string;
      finalizedAt?: string;
      nextAttemptAt?: number;
    }[];
  }
  interface BrowserIntuneBinding {
    recipeId?: string;
    purpose?: string;
    intent?: { espProfiles?: string[]; scopeTags?: string[]; categories?: string[] };
  }
  interface BrowserIntuneData {
    bindings?: BrowserIntuneBinding[];
    operations?: {
      id?: string;
      targetAppId?: string;
      status?: string;
      error?: string;
      publicationId?: string;
      /** False when the publication no longer exists, so the operation can only be cancelled. */
      resumable?: boolean;
      steps?: { status?: string }[];
    }[];
  }
  interface BrowserVmRun {
    definitionDigest?: string;
    id?: string;
    buildId?: string;
    identityDigest?: string;
    createdAt?: string;
    status?: string;
    simulated?: boolean;
    error?: string;
    scenarios?: BrowserVmScenario[];
  }
  interface BrowserVmDashboard {
    enabled?: boolean;
    runs?: BrowserVmRun[];
    templates?: { id?: string; name?: string; displayName?: string; architecture?: string }[];
    scenarios?: string[];
  }
  interface BrowserHealthPolicy {
    enabled?: boolean;
    minDevices?: number;
    minimumSuccessPercent?: number;
    maxFailurePercent?: number;
    observationHours?: number;
  }
  interface BrowserStoppedUpdate {
    title: string;
    detail: string;
    update: string;
    next: {
      name: string;
      part?: 'sent' | 'unconfirmed';
      approval: boolean;
      due?: string;
    } | null;
    last: boolean;
    canContinue: boolean;
    note?: string;
    revision: string;
    rows: { device: string; user: string; title: string; explanation: string; code?: string }[];
  }
  interface BrowserRollout {
    stageCheck?: boolean;
    approvalDue?: number;
    stageStop?: { index: number; title: string; detail: string };
    stageWait?: { index: number; title: string; detail: string };
    stoppedElsewhere?: boolean;
    error?: string;
    appId?: string;
  }
  interface BrowserHealthData {
    saved?: boolean;
    policy?: BrowserHealthPolicy;
    rollouts?: (BrowserRollout & { kind?: string; targetVersion?: string })[];
  }
  interface BrowserAttentionItem {
    kind?: string;
    customerId?: string;
    customerName?: string;
    since?: string;
    evidenceStale?: boolean;
    sourceIssue?: Partial<BrowserSourceIssue>;
    id?: string;
    recipeId?: string;
    tenantId?: string;
    severity?: string;
    title?: string;
    detail?: string;
    reason?: string;
    age?: string;
    createdAt?: string;
    route?: string;
    action?: {
      type?: string;
      id?: string;
      label?: string;
      page?: string;
      tab?: string;
      dialog?: string;
      collect?: boolean;
    };
  }
  interface BrowserAttentionData {
    scope?: string;
    checkedAt?: string;
    items?: BrowserAttentionItem[];
    summary?: { total?: number; critical?: number; warning?: number; info?: number };
  }
  interface BrowserReportPeriod {
    startDate?: string;
    endDate?: string;
    timezone?: string;
  }
  interface BrowserCustomerReport {
    brand?: string;
    customer?: BrowserTenant;
    period?: BrowserReportPeriod;
    totals?: Record<string, number>;
    asOf?: string;
    semantics?: Record<string, string>;
    configurationApplied?: string;
    inventory?: { collectedAt?: string; fresh?: boolean; applicationVersionRows?: number };
    apps?: {
      appId?: string;
      name?: string;
      requiredVersion?: string;
      deploymentPurpose?: 'install' | 'update' | null;
      observedDevices?: number;
      className?: string;
      targetDays?: number;
      ageDays?: number;
      ageOriginAt?: string;
      collectedAt?: string;
      complete?: boolean;
      counts?: Record<string, number>;
    }[];
    devices?: { application?: string; device?: string; status?: string; reportedAt?: string }[];
    exclusions?: {
      id?: string;
      owner?: string;
      active?: boolean;
      revoked?: boolean;
      reason?: string;
      expiresAt?: string;
    }[];
    completedChanges?: {
      fromVersion?: string;
      toVersion?: string;
      completedAt?: string;
      outcome?: string;
    }[];
    completed?: JsonValue[];
  }
  interface BrowserCustomerReportData {
    report?: BrowserCustomerReport;
    reports?: {
      id?: string;
      period?: BrowserReportPeriod;
      createdAt?: string;
      expiresAt?: string;
    }[];
  }
  interface BrowserReadinessData {
    recipes: {
      recipeId?: string;
      sourceDiscovered?: boolean;
      recipeComplete?: boolean;
      issues?: string[];
      level?: string;
      staleBuilds?: number;
      packageSummary?: { state?: string; version?: string };
    }[];
    scenarios?: string[];
    policy: { enabled?: boolean; requiredScenarios?: string[]; revision?: number };
  }
  interface BrowserFleet {
    customers: (BrowserTenant & {
      apps?: number;
      published?: number;
      automated?: number;
      ringCount?: number;
      failed?: number;
      enrollments?: { libraryId?: string }[];
    })[];
    campaigns: {
      id?: string;
      status?: string;
      appSetName?: string;
      stage?: string;
      createdAt?: string;
      targets?: BrowserCampaignTarget[];
    }[];
    jobs: BrowserJob[];
    rollouts: BrowserRollout[];
    counts: Record<string, number>;
    catalogue: { counts: Record<string, number> };
  }
  interface BrowserCatalogueItem {
    id?: string;
    name?: string;
    publisher?: string;
    provider?: string;
    readiness?: string;
    description?: string;
    iconUrl?: string;
    iconBase64?: string;
    supportedArchitectures?: string[];
    profiles?: BrowserRecipe[];
    matches?: BrowserRecipe[];
  }
  interface BrowserCatalogueResult {
    winget?: { damaged: boolean; retryAt: string | null };
    total?: number;
    offset?: number;
    limit?: number;
    syncing?: boolean;
    error?: string;
    items?: BrowserCatalogueItem[];
  }
  interface BrowserSavedView {
    id?: string;
    name?: string;
    view?: BrowserApplicationView;
  }
  interface BrowserApplicationView {
    columns?: string[];
    search?: string;
    q?: string;
    provider?: string;
    state?: string;
    update?: string;
    assignment?: string;
    automation?: string;
    status?: string;
    sort?: string;
    page?: number;
    pageSize?: number;
  }
  interface BrowserBulkResult {
    changed?: number;
    results?: {
      ok?: boolean;
      name?: string;
      recipeId?: string;
      error?: string;
      message?: string;
      jobId?: string;
      notBefore?: string;
      waitReason?: 'source-hold' | 'catalogue-refresh';
    }[];
  }
}
