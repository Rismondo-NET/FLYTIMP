export type UpdateFailureClass =
  | 'waiting'
  | 'no-signed-in-user'
  | 'reaches-no-device'
  | 'transient'
  | 'detection'
  | 'installer'
  | 'environment'
  | 'timeout'
  | 'reboot'
  | 'unknown';
export interface FailureClassification {
  class: UpdateFailureClass;
  confidence: 'confirmed' | 'probable' | 'unknown';
  entryId: string | null;
  title: string;
  explanation: string | null;
  remedy: 'wait' | 'revision' | 'investigate';
  basis: 'official' | 'support-answer' | 'factory' | 'client' | null;
  sources: string[];
  clientEvidence?: {
    imeVersion: string;
  };
  rawValue?: string | number | null;
}
export interface UpdateHealthIssue {
  id: string;
  incidentId?: string;
  incidentStartedAt?: string;
  previousId?: string;
  contentRefresh?: import('./content-refresh.js').ContentAssessment | null;
  tenantId: string;
  directoryId: string;
  recipeId: string;
  appId: string;
  publicationId: string;
  application: string;
  class: UpdateFailureClass;
  classTitle: string;
  classLabel?: string;
  version: string;
  codes: string[];
  waitingDays?: number;
  waitingSince?: string;
  profileRemedy?: string;
  /** The profile already builds the architecture of the skipped devices. */
  profileChanged?: boolean;
  reachDifference?: [field: string, previous: string, current: string][];
  deviceCount: number;
  dormantFailedDevices: number;
  reportingDeviceCount: number;
  sampleDevices: string[];
  firstSeenAt: string;
  lastSeenAt: string;
  lastEvaluatedAt: string;
  evidenceAt: string;
  evidenceLabel: 'intune-reported';
  evidenceLabels?: ('intune-reported' | 'device-reported')[];
  deviceReported?: {
    devices: number;
    classes: Partial<Record<UpdateFailureClass, number>>;
    latestAt: string;
  } | null;
  evidenceStale: boolean;
  fingerprint: string;
  installContext?: 'system' | 'user' | 'unknown';
  packageMarkerExitCodes?: number[];
  recommendation: FailureClassification['remedy'];
  classification: FailureClassification;
  status: 'open' | 'resolved' | 'dismissed';
  statusChangedAt: string;
  resolvedAt?: string | null;
  assignmentResolvedAt?: string;
  dismissedAt?: string | null;
  dismissedBy?: string | null;
  updatedAt?: string;
  fixAppliedAt?: string;
  fixId?: string;
  fixIneffective?: boolean;
  resolvedAfterFix?: boolean;
  resolutionReason?: 'recovered' | 'unpublished' | 'replaced' | 'not-assigned' | 'updates-paused';
  fixStatus?: UpdateHealthFixStatus;
}
export interface UpdateHealthIssueDetail extends UpdateHealthIssue {
  samples: { deviceId: string; deviceName: string; reportedAt: string | null }[];
  fix?: UpdateHealthFix | null;
  eligibility?: FixEligibility;
}
export type UpdateHealthFixStatus =
  | 'proposed'
  | 'approved'
  | 'rejected'
  | 'waiting'
  | 'building'
  | 'publishing'
  | 'applied'
  | 'failed'
  | 'cancelled'
  | 'expired'
  | 'superseded';
export interface UpdateHealthFixPlan {
  steps: ['rebuild', 'publish'] | ['publish'];
  version: string;
  buildKeyChanged: boolean;
  changes: string;
  preserves: string;
  rebuildRevision: string;
  publishedBuildId: string;
  publishedBuildKey: string;
  buildId?: string;
  buildKey?: string;
}
export interface UpdateHealthFix {
  id: string;
  tenantId: string;
  directoryId: string;
  revision: number;
  issueId: string;
  issueFingerprint: string;
  issueIncidentId?: string;
  measurement?: {
    outcome: 'resolved-after-fix' | 'ineffective';
    observedAt?: string;
    issueIncidentId?: string;
    issueFingerprint: string;
  };
  recipeId: string;
  appId: string;
  publicationId: string;
  kind: 'rebuild-republish';
  status: UpdateHealthFixStatus;
  workflow: 'approve-first' | 'auto-apply';
  autoApproved: boolean;
  runningAppNoticeHeld?: boolean;
  settingsRevision: { customer: number; platform: number };
  evidenceAt: string;
  evidenceLabel: 'intune-reported';
  plan: UpdateHealthFixPlan;
  buildJobId?: string;
  buildId?: string;
  publishJobId?: string;
  publishRevision?: string;
  requestId: string;
  autoReason: string | null;
  blockedReason: string | null;
  error: string | null;
  resumeStatus?: 'approved' | 'building' | 'publishing';
  createdAt: string;
  createdBy: string;
  approvedAt?: string;
  approvedBy?: string;
  rejectedAt?: string;
  rejectedBy?: string;
  cancelledAt?: string;
  cancelledBy?: string;
  appliedAt?: string;
  finishedAt?: string;
  updatedAt?: string;
  expiresAt: string;
  /** Approval deadline with time spent waiting for an operator or the customer added back; null when unparseable. */
  effectiveExpiresAt?: string | null;
  /** Approval-clock credit already granted for operator waits, capped at 14 days per fix. */
  operatorWaitCreditMs?: number;
  /** Start of the current operator wait while the approval clock is paused. */
  operatorWaitStartedAt?: string;
  /** Set by approve, reject and cancel when the fix was already applied. */
  message?: string;
  statusChangedAt: string;
  updatedBy: string;
}
export interface FixEligibility {
  eligible: boolean;
  reason: string | null;
  plan: UpdateHealthFixPlan | null;
  autoEligible: boolean;
  autoReason: string | null;
}
export interface FixEligibilityContext {
  runningAppNoticeHold?: boolean;
  settings: EffectiveUpdateHealthSettings;
  publication: {
    id: string;
    appId: string;
    recipeId: string;
    buildId: string;
    version: string;
    directoryId?: string;
    deletedAt?: string;
  } | null;
  recipe: { id: string; architecture?: string } | null;
  latestBuild: { id: string; buildKey: string } | null;
  publishedBuild: {
    id: string;
    buildKey: string;
    recipe?: { architecture?: string };
  } | null;
  rebuildPreview: {
    version: string | null;
    revision: string;
    previousBuildId?: string;
    current: boolean;
    requiresDiscovery: boolean;
  } | null;
  policy: { mode: string; paused: boolean; targetInScope: boolean };
  blockedReason: string | null;
  appliedFixes: Pick<
    UpdateHealthFix,
    'appId' | 'issueFingerprint' | 'directoryId' | 'status' | 'appliedAt'
  >[];
  now: number;
}
export interface UpdateHealthSettings {
  remediation: {
    mode: 'off' | 'report' | 'repair';
    scope: 'targeted' | 'all' | 'groups';
    groupIds: string[];
    schedule: { kind: 'hourly' | 'daily'; interval: number };
  };
  fixWorkflow: 'off' | 'approve-first' | 'auto-apply';
  contentRefresh?: 'off' | 'approve-first';
  staleRebuilds?: 'automatic' | 'manual';
}
export interface UpdateHealthDefaults extends Partial<UpdateHealthSettings> {
  id: 'platform';
  revision: number;
  updatedAt?: string;
}
export interface UpdateHealthPolicy extends Partial<UpdateHealthSettings> {
  id: string;
  tenantId: string;
  directoryId: string;
  revision: number;
  updatedAt?: string;
}
export interface EffectiveUpdateHealthSettings extends UpdateHealthSettings {
  source: {
    remediation: 'platform' | 'customer';
    fixWorkflow: 'platform' | 'customer';
    contentRefresh?: 'platform' | 'customer';
    staleRebuilds?: 'platform' | 'customer';
  };
  directoryId: string;
  revision: number;
  platformRevision: number;
}
export interface RemediationScript {
  name: string;
  sha256: string;
  text: string;
}
export interface RemediationMarker {
  markerId: string;
  state: 'failed' | 'ok';
  phase: 'install' | 'verify';
  version: string;
  attempts: number;
  exitCode: number;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
}
export interface RemediationStatus {
  state: 'inactive' | 'needs-permission' | 'blocked' | 'pending' | 'active' | 'error';
  detail: string;
  mode: UpdateHealthSettings['remediation']['mode'];
  contentVerified: boolean | null;
  permission: { granted: boolean; missing: string[]; feature: 'remediations' };
  script: {
    id: string;
    contentHash: string | null;
    scripts: Pick<RemediationScript, 'name' | 'sha256'>[];
    updatedAt: string;
  } | null;
  assignments: {
    count: number;
    scope: string;
    schedule: UpdateHealthSettings['remediation']['schedule'];
  };
  lastReconciledAt: string | null;
  nextReconcileAt: string | null;
  backoffUntil: string | null;
  blockedReason: string | null;
  summary: {
    collectedAt: string;
    states: number;
    pages: number;
    parsed: number;
    unparseable: number;
    markerless: number;
    failedMarkerDevices: number;
    truncated: boolean;
    identityAvailable: boolean;
  } | null;
  effectiveness: {
    windowDays: number;
    attempted: number;
    recovered: number;
    rate: number | null;
    updatedAt: string;
    truncated?: boolean;
  } | null;
}
export interface UpdateHealthView {
  waiting?: {
    appId: string;
    application: string;
    deviceCount: number;
    waitingDays: number;
    evidenceStale: boolean;
  }[];
  settings: EffectiveUpdateHealthSettings;
  remediation: RemediationStatus | null;
  issues: UpdateHealthIssue[];
  counts: { open: number; decision: number; dismissed: number; resolved: number };
}
