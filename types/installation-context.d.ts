import type { JsonObject } from './shared.js';

export interface StaticInstallerBlocker {
  rule: string;
  count: number;
  sample: string[];
}
export interface PeManifestInspection {
  level?: 'asInvoker' | 'highestAvailable' | 'requireAdministrator' | 'none' | 'unknown';
  uiAccess?: boolean;
  source?: 'manifest' | 'none' | 'unreadable';
}
export interface MsiPropertyUsage {
  name: string;
  kind: 'engine' | 'defined' | 'referenced' | 'unrecognized' | 'private' | 'unknown';
  private: boolean;
  evidence: string[];
}
export interface MsiScopeProperty {
  value: string | null;
  provenance: string;
}
export interface MsiScopeScanRow {
  recipeId: string;
  name: string;
  profileName: string;
  installContext: string;
  status: 'unresolved' | 'not-evaluated' | 'machine' | 'user';
  mismatch: boolean;
  authored: Record<string, MsiScopeProperty>;
  effectiveArguments: { value: string | null; source: 'recorded' | 'reconstructed' };
  resolved?: Record<string, MsiScopeProperty>;
  buildId: string | null;
  reason: string;
  static?: {
    perUser: 'plausible' | 'blocked' | 'unknown';
    blockers: StaticInstallerBlocker[];
    unrecognizedProperties: string[];
  };
  peManifest?: PeManifestInspection;
}
export interface InstallationEvidence extends PeManifestInspection {
  kind: string;
  scope?: string;
  origin?: string;
  authored?: JsonObject;
  effectiveArguments?: string | { value: string | null; source?: string };
  resolved?: JsonObject;
  perUser?: {
    eligible: 'plausible' | 'blocked' | 'unknown';
    blockers: StaticInstallerBlocker[];
  };
  properties?: MsiPropertyUsage[];
  scanTruncated?: boolean;
  hooks?: string[];
  engine?: string;
}
export interface InstallationPlan {
  schemaVersion: number;
  resolverVersion: string;
  context: string;
  registrationScope: string;
  variant: {
    source: string;
    sourceIdentity: string;
    version: string;
    architecture: string;
    scope: string;
    artifactSha256: string | null;
  };
  engine: string;
  evidence: InstallationEvidence[];
}
