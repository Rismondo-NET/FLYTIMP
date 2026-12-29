export interface ContentFingerprints {
  schema: 1;
  normalizationVersion?: number;
  detection: string | null;
  requirement: string | null;
  requirementProperties?: string | null;
  commands: string | null;
  updateCommands?: string | null;
  payload: string | null;
  payloadExceptDetection?: string | null;
  cosmetic: string | null;
}
export type ContentReason = 'detection' | 'requirement' | 'commands' | 'payload' | 'cosmetic';
export interface ContentAssessment {
  publicationId: string;
  recipeId: string;
  appId: string;
  application: string;
  version: string;
  kind: 'Install' | 'Update-only';
  updatesOnly: boolean;
  state: 'behind' | 'unknown' | 'current';
  reasons: ContentReason[];
  unknown: string[];
  changed: string;
  since: string;
  checkedAt: string;
  expectedBuildId: string | null;
  expectedBuildKey: string | null;
  automaticSafe?: boolean;
  delivering?: boolean;
  requestKeys?: string[];
  rebuild?: 'ready' | 'scheduled' | 'manual';
  rebuildJobId?: string;
  filesRemoved?: boolean;
}
export interface ContentRefreshView {
  rows: ContentAssessment[];
  coverage?: {
    recipeId: string;
    publications: number;
    assessed: number;
    awaitingAssessment: number;
  }[];
  mode?: 'off' | 'approve-first' | 'automatic';
  policy?: {
    id: string;
    recipeId: string;
    application: string;
    version: string;
    status: string;
    reason?: string | null;
    buildJobId?: string;
  }[];
  counts: {
    publications: number;
    assessed?: number;
    awaitingAssessment?: number;
    behind: number;
    applications: number;
    attention: number;
    unknown: number;
  };
}
export interface ContentPublicationReview {
  publicationId: string;
  delivering?: boolean;
  appId: string;
  kind: 'Install' | 'Update-only';
  updatesOnly: boolean;
  revision: string | null;
  assignments: number;
  automaticSafe?: boolean;
  needsReview?: boolean;
  /** The app is another edition than the package and can never receive it. */
  needsOwnApp?: boolean;
  assignmentTargets?: { id: string; intent: string; target: unknown }[];
  reasons: string[];
  changed: string;
  error: string | null;
}
export interface ContentRefreshPreview {
  buildId: string;
  recipeId: string;
  application: string;
  version: string;
  directoryId: string;
  sourceRevision: string;
  fingerprint: string;
  publications: ContentPublicationReview[];
}
export interface ContentRefreshOperation {
  id: string;
  revision: number;
  recipeId: string;
  application: string;
  version: string;
  buildId: string;
  directoryId: string;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'cancelled';
  createdAt: string;
  finishedAt?: string;
  automatic: boolean;
  publications: (ContentPublicationReview & {
    status: 'pending' | 'publishing' | 'succeeded' | 'failed' | 'needs-review';
    requestId: string;
    jobId: string | null;
  })[];
}
