import type { RecipeDto, PackageSettings, TenantDto, JsonObject } from '../wire.js';
import type { InstallationPlan } from '../installation-context.js';
declare global {
  type BrowserRecipe = Partial<RecipeDto> & {
    id?: string;
    tenantId?: string;
    createdAt?: string;
    updatedAt?: string;
    disabled?: boolean;
    removedAt?: string;
    removal?: { status?: string };
    appId?: string;
    applicationId?: string;
    origin?: string;
    libraryRecipeId?: string;
    installContextLocked?: boolean;
    unappliedSettings?: string[];
  };
  type BrowserTenant = Partial<TenantDto> & {
    id?: string;
    settings?: Partial<PackageSettings>;
    local?: boolean;
    brandingImages?: string[];
    connectionStatus?: string;
    connectionError?: string;
    connectionRevision?: string;
    connectedDirectoryId?: string;
    connectedAt?: string;
  };
  interface BrowserSession {
    disabled?: boolean;
    updatedAt?: string;
    csrf?: string;
    user?: string;
    name?: string;
    role?: string;
    portalOnly?: boolean;
    tenantIds?: string[];
    providerId?: string;
    firstPasswordProven?: boolean;
  }
  interface BrowserRelease {
    id?: string;
    recipeId?: string;
    version?: string;
    type?: string;
    architecture?: string;
    installerArchitecture?: string;
    url?: string;
    sha256?: string;
    name?: string;
    publisher?: string;
    createdAt?: string;
  }
  interface BrowserInstallerVersionEvidence {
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
  interface BrowserBuild {
    id?: string;
    tenantId?: string;
    recipeId?: string;
    version?: string;
    architecture?: string;
    installerArchitecture?: string;
    installContext?: 'system' | 'user';
    status?: string;
    createdAt?: string;
    finishedAt?: string;
    hasIcon?: boolean;
    hasPackage?: boolean;
    artifactsDeletedAt?: string;
    release?: BrowserRelease;
    patchOnly?: boolean;
    installationPlan?: InstallationPlan;
    installationPlanHash?: string;
    installerVersionEvidence?: BrowserInstallerVersionEvidence;
  }
  interface BrowserPublication {
    id?: string;
    recipeId?: string;
    buildId?: string;
    appId?: string;
    tenantId?: string;
    directoryId?: string;
    version?: string;
    updatesOnly?: boolean;
    status?: string;
    createdAt?: string;
    updatedAt?: string;
    installContext?: 'system' | 'user';
  }
  interface BrowserJob {
    id?: string;
    tenantId?: string;
    recipeId?: string;
    buildId?: string;
    publicationId?: string;
    appId?: string;
    kind?: string;
    status?: string;
    application?: string;
    message?: string;
    activityId?: string;
    detail?: string;
    scheduled?: boolean;
    packageJobId?: string;
    createdAt?: string;
    startedAt?: string;
    finishedAt?: string;
    error?: string;
    code?: string;
    details?: JsonObject;
    sourceIssueId?: string;
    sourceIssueFingerprint?: string;
    sourceIssueExists?: boolean;
    sourceHold?: { host: string; until: string };
    dismissedAt?: string;
  }
  interface BrowserGroup {
    id?: string;
    displayName?: string;
    name?: string;
  }
  interface BrowserSubscription {
    id?: string;
    recipeId?: string;
    enabled?: boolean;
    autoBuild?: boolean;
    autoPublish?: boolean;
    autoUpload?: boolean;
  }
  interface BrowserRollout {
    id?: string;
    recipeId?: string;
    publicationId?: string;
    status?: string;
    stage?: string;
    createdAt?: string;
  }
  interface BrowserFlow {
    id?: string;
    recipeId?: string;
    status?: string;
    createdAt?: string;
  }
  interface BrowserState {
    runningAppSettings?: import('../running-app.js').RunningAppSettingsView;
    contentRefresh?: import('../content-refresh.js').ContentRefreshView;
    contentRefreshOperations?: import('../content-refresh.js').ContentRefreshOperation[];
    tenant?: BrowserTenant;
    recipe?: BrowserRecipe[];
    removedRecipe?: BrowserRecipe[];
    release?: BrowserRelease[];
    build?: BrowserBuild[];
    job?: BrowserJob[];
    jobHistoryDays?: number;
    hasJobHistoryByRecipe?: Record<string, true>;
    publication?: BrowserPublication[];
    rollout?: BrowserRollout[];
    subscription?: BrowserSubscription[];
    group?: BrowserGroup[];
    deploymentFlow?: BrowserFlow[];
  }
  interface BrowserConfirmOptions {
    heading: string;
    description: string;
    detailsHtml?: string;
    confirmValue?: string;
    confirmLabel?: string;
  }
  interface BrowserContextOptions {
    recipeId?: string;
    appId?: string;
    scope?: string;
  }
  interface BrowserCapability {
    allowUserInstallations?: boolean;
    allowed?: boolean;
    reason?: string;
    policyRevision?: number;
  }
  interface BrowserContextFieldOptions {
    id?: string;
    capability?: BrowserCapability;
    locked?: boolean;
    shortcutProfiles?: BrowserShortcutProfile[];
    sourceType?: string;
  }
}
