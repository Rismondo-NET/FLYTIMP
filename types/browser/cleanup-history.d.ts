interface BrowserCleanupHistoryItem {
  id: string;
  at: string;
  firstSeenAt: string;
  occurrences: number;
  kind: 'local-files' | 'intune-app' | 'intune-assignment' | 'application-profile';
  where: string;
  outcome: 'deleted' | 'skipped' | 'failed';
  recipeId: string;
  applicationName: string;
  profileName: string;
  version: string;
  buildId: string;
  appId: string;
  assignmentId: string;
  folderId: string;
  fileCount: number | null;
  files: string[];
  bytes: number | null;
  reason: string;
  rule: string;
  policy: { source: string; keepVersions: number | null; minAgeDays: number | null } | null;
  policyRevision: number | null;
  actor: string;
  automatic: boolean | null;
  approval: { actor: string; at: string | null; jobId: string } | null;
  legacy: boolean;
}
interface BrowserCleanupHistory {
  tenantId: string;
  entries: BrowserCleanupHistoryItem[];
  summary: {
    total: number;
    deleted: number;
    skipped: number;
    failed: number;
    occurrences: number;
    bytes: number;
    unknownBytes: number;
  };
  applications: { id: string; name: string }[];
  from: string;
  to: string;
  retentionDays: number;
  itemLimit: number;
  nonDeletedItemLimit: number;
  nextCursor: string | null;
  limitations: string;
}
