import type { JsonObject } from '../wire.js';
import type { MsiScopeScanRow } from '../installation-context.js';
declare global {
  // First matching route wins. Keep specific subresources before their parent resource.
  type BrowserRouteResult<P extends string, Routes extends [string, unknown][]> = Routes extends [
    infer First extends [string, unknown],
    ...infer Rest extends [string, unknown][],
  ]
    ? P extends First[0]
      ? First[1]
      : BrowserRouteResult<P, Rest>
    : unknown;
  type BrowserApiResult<P extends string> = BrowserRouteResult<
    P,
    [
      ['/session', BrowserSession],
      [
        `${string}/running-app/settings` | `${string}/running-app/notice/dismiss`,
        import('../running-app.js').RunningAppSettingsView,
      ],
      [`${string}/running-app/preview`, import('../running-app.js').RunningAppEffectivePreview],
      [`${string}/content-refresh/operations`, BrowserContentRefreshOperation[]],
      [`${string}/content-refresh/operations/${string}`, BrowserContentRefreshOperation],
      [`${string}/content-refresh-preview`, BrowserContentRefreshPreview],
      [`${string}/builds/${string}/content-refresh`, BrowserContentRefreshOperation],
      [
        `${string}/content-refresh/bulk-preview`,
        {
          results: {
            buildId: string;
            preview: BrowserContentRefreshPreview | null;
            error: string | null;
          }[];
        },
      ],
      [
        `${string}/content-refresh/bulk`,
        {
          results: {
            buildId: string;
            operation: BrowserContentRefreshOperation | null;
            error: string | null;
          }[];
        },
      ],
      [`${string}/cleanup-history${string}`, BrowserCleanupHistory],
      ['/update-health/defaults', BrowserUpdateHealthPlatformSettings],
      [`${string}/content-refresh`, import('../content-refresh.js').ContentRefreshView],
      [`${string}/update-health/settings`, BrowserUpdateHealthEffectiveSettings],
      [
        (
          | `${string}/update-health/issues/${string}/fixes`
          | `${string}/update-health/fixes/${string}`
        ),
        BrowserUpdateHealthFix,
      ],
      [`${string}/update-health/issues/${string}`, BrowserUpdateHealthIssueDetail],
      [`${string}/update-health`, BrowserUpdateHealthView],
      [`${string}/remediations/scripts`, { scripts: BrowserRemediationScript[] }],
      [`${string}/remediations/${'status' | 'reconcile' | 'remove'}`, BrowserRemediationStatus],
      ['/tenants', BrowserTenant[]],
      ['/msp', BrowserFleet],
      ['/health', { version: string }],
      ['/setup', BrowserSetupData],
      ['/setup/optional', string[]],
      ['/https-settings' | '/https-settings/renew', BrowserHttpsData],
      [
        (
          | '/platform-updates'
          | '/platform-updates/check'
          | '/platform-updates/prepare'
          | '/platform-updates/install'
        ),
        BrowserPlatformData,
      ],
      ['/automation-identities', BrowserAutomationData & { token?: string }],
      ['/automation-requests', { items: BrowserAutomationRequest[] }],
      ['/library', BrowserLibraryRevision[]],
      ['/users', BrowserUser[]],
      ['/msp/deployments', BrowserLiveApp[]],
      ['/msp/bulk/preview', BrowserCampaignPreview & { id?: string }],
      [`/storage/overview?tenantId=${string}`, BrowserStorageOverview],
      ['/storage/maintenance/preview', BrowserStorageData],
      [`/storage/maintenance/${string}`, BrowserCleanupResult],
      [`${string}/risk/mappings`, { choices: BrowserRiskChoice[] }],
      [`/catalogue/${string}`, BrowserCatalogueDetail],
      [`${string}/deployment-flows/preview/${string}`, BrowserGuidedPreview],
      [`${string}retention${string}`, BrowserRetentionResponse],
      [`${string}/recovery-${string}`, BrowserRetentionResponse],
      [`${string}/rings`, BrowserAssignmentResult],
      [`${string}/version-transitions/${string}`, BrowserTransitionPlan],
      [`${string}/builds/${string}/readiness`, BrowserBuildReadiness],
      [`${string}/auth-providers${string}`, BrowserAuthProvider & { policy: BrowserAuthPolicy }],
      [`/auth/providers/${string}/test`, { identity?: JsonObject; url?: string }],
      [`${string}/scripts/validate` | `${string}/signing/validate`, { message: string }],
      [`${string}/software-discovery/${string}/preview`, BrowserCatalogueItem],
      [`${string}/builds/${string}/update-preview/${string}`, BrowserPackageUpdatePreview],
      [
        (
          | `${string}/deployments/${string}/reporting/users/${string}`
          | `${string}/deployments/${string}/reporting/devices/${string}`
        ),
        BrowserReportingHistory,
      ],
      [`${string}/deployments/${string}/reporting${string}`, BrowserReportingData],
      [`${string}/desired-plans/${string}`, BrowserDesiredPlan],
      ['/attention' | `${string}/attention`, BrowserAttentionData],
      [`${string}/recipes/${string}/source-issue`, BrowserSourceIssue | null],
      [`${string}/recipes/${string}/installer-family/review`, BrowserInstallerFamilyReview],
      [`${string}/state${'' | '?applicationFacts=1'}`, BrowserState],
      [`${string}/groups`, { groups: BrowserGroup[]; sync?: BrowserSync }],
      [`${string}/groups/sync`, { count: number; groups: BrowserGroup[]; sync: BrowserSync }],
      [`${string}/deployments`, BrowserInventory],
      [`${string}/deployments?view=inventory`, BrowserInventory],
      [`${string}/readiness`, BrowserReadinessData],
      [`${string}/starter-recipes`, BrowserRecipe[]],
      [`${string}/installation-context/capability`, BrowserCapability],
      [`${string}/installation-context/msi-scan`, MsiScopeScanRow[]],
      [`${string}/notifications`, BrowserNotificationData],
      [
        `${string}/customer-reports` | `${string}/customer-reports?${string}`,
        BrowserCustomerReportData,
      ],
      [`${string}/intune-configuration`, BrowserIntuneData],
      [`${string}/health-gates`, BrowserHealthData],
      [`${string}/vm-validation`, BrowserVmDashboard],
      [`${string}/applications/bulk`, BrowserBulkResult],
      [`${string}/applications/views`, { views?: BrowserSavedView[]; id?: string }],
      [`/catalogue?${string}`, BrowserCatalogueResult],
      ['/app-sets', BrowserAppSet[]],
      ['/curated', BrowserCuratedApp[]],
      ['/auth/settings', BrowserAuthSettings & BrowserAuthPolicy],
      ['/desktop-shortcut-profiles', BrowserShortcutProfile[]],
      ['/updater-policies', BrowserUpdaterPolicy[]],
      ['/running-app-profiles', JsonObject[]],
      ['/customer-certificates', { thumbprint: string }],
      ['/installation-context/policy', { policy: BrowserContextPolicy }],
      ['/storage', BrowserStorageData],
      ['/storage/cleanup', BrowserCleanupResult],
      ['/risk', BrowserRiskData],
      ['/risk/refresh', { started: boolean }],
      ['/vm-validation/config', BrowserVmConfig],
      ['/msp/bulk', BrowserMspBulk[]],
      [`${string}/directory-check`, BrowserDirectoryCheck],
      [`${string}/directory-change-preview?${string}`, BrowserDirectoryPreview],
      [`${string}/connection-test`, { permissions: BrowserPermissions }],
      [`${string}/client-secret`, BrowserTenant & { permissions: BrowserPermissions }],
      [
        `${string}/assignment-filters`,
        { filters: { id: string; name: string; supported?: boolean }[] },
      ],
      [`${string}/intune-apps`, BrowserIntuneAppChoices],
      [
        `${string}/installer-settings`,
        { policy: BrowserRecipe['installerPolicy']; revision: string },
      ],
      [`${string}/inheritance-preview${string}`, BrowserInheritancePreview],
      [`${string}/update-policy`, BrowserUpdatePolicyView],
      [`${string}/update-policy/pause`, BrowserUpdatePolicyView],
      [`${string}/customer-reports/manage`, BrowserReportManagement],
      [`${string}/customer-reports${string}`, BrowserCustomerReportData],
      [`${string}/custom-uploads/${string}`, BrowserUploadSession],
      [`${string}/uploads`, BrowserUploadSession],
      [`${string}/deletion-preview`, BrowserDeletionPreview],
      [`${string}/deletion`, BrowserDeletionPreview],
      [`${string}/custom-source-versions/${string}`, { message: string }],
      [`${string}/deployments/${string}/desired/inspect`, BrowserDesiredSnapshot],
      [`${string}/deployments/${string}/desired/preview`, BrowserDesiredPlan],
      [`${string}/deployments/${string}/desired${string}`, BrowserDesiredData],
      [`${string}/deployments/${string}`, BrowserDeploymentDetail],
      [`${string}/intune-configuration/lookup/${string}`, BrowserIntuneLookup],
      [`${string}/publish`, BrowserJob & { reused?: boolean }],
      [`${string}/assignments`, BrowserAssignmentResult],
      [
        `${string}/dependencies`,
        {
          assignments: BrowserAssignment[];
          dependencies: { appId?: string; name?: string; version?: string; mode?: string }[];
          revision: string;
        },
      ],
      [`${string}/desired-configuration`, BrowserDesiredData],
      [`${string}/desired-configuration/preview`, BrowserDesiredPlan],
      [`${string}/github/connections${string}`, BrowserGitHubConnection],
      [`${string}/github/preview`, BrowserGithubPreview],
      [`${string}/deployment-flows`, BrowserFlow[]],
      [`${string}/deployment-flows/${string}`, BrowserFlow],
      [`${string}/deployment-preview`, BrowserGuidedPreview],
      [`${string}/console-revision`, { revision: string }],
      [`${string}/jobs/activity`, { jobs: BrowserJob[]; jobHistoryDays: number }],
      ['/job-history/policy', { days: number }],
      [`${string}/jobs/dismiss`, BrowserJobDismissal],
      [`${string}/jobs/${string}/restore`, BrowserJobRestore],
      [`${string}/jobs/${string}/trust-publisher`, BrowserJob],
      [`${string}/jobs/${string}`, BrowserJob],
      [`${string}/builds/${string}`, BrowserBuild],
      [`${string}/transfer${string}`, BrowserTransferPreview],
      ['/campaigns/preview', BrowserCampaignPreview],
      [`${string}/targets`, BrowserCampaignTarget[]],
      [`${string}/retry-preview`, BrowserCampaignRetry],
      [`${string}/msp-bindings/${string}`, BrowserMspBinding],
      [`/library/${string}/revisions/${string}`, BrowserLibraryRevision],
      ['/library/revision-options', { libraryId: string; revision: number; profileName: string }[]],
      [`/library/${string}/revisions`, BrowserLibraryRevision[]],
      [`${string}/rebuild-preview`, BrowserRebuildPreview],
      [`${string}/rebuild-preview?version=${string}`, BrowserRebuildPreview],
      [`${string}/rebuild`, BrowserJob],
      [`${string}/targeting-preview`, { limitation: string }],
      [`${string}/validation-overrides`, { id: string }],
      [`${string}/signing/certificates`, BrowserSigningData],
      [`${string}/software-discovery/${string}/devices`, BrowserSoftwareDevices],
      [`${string}/troubleshooting/support/${string}/preview`, BrowserSupportPreview],
      [`${string}/troubleshooting${string}`, BrowserTroubleshootingData],
      [`${string}/version-transitions/preview`, BrowserTransitionPlan],
      [`/library${string}` | `${string}/recipes${string}`, BrowserRecipe & { reused?: boolean }],
      [`${string}/recipes`, BrowserRecipe & { reused?: boolean }],
      [`${string}/recipes/${string}`, BrowserRecipe & { reused?: boolean }],
      [`/library/${string}`, BrowserRecipe & { reused?: boolean }],
      [`${string}/permissions/check`, BrowserPermissions],
      [`${string}/risk`, BrowserRiskData],
      [`${string}/custom-sources`, BrowserCustomSources],
      [`${string}/software-discovery${string}`, BrowserSoftwareInventory],
      [`${string}/version-transitions`, BrowserTransitionDashboard],
      [`${string}/stopped-updates/${string}`, BrowserStoppedUpdate],
      [`${string}/device-reporting`, BrowserReportingDashboard],
      [`${string}/reporting`, BrowserReportingDashboard],
      [`/tenants${string}`, BrowserTenant],
    ]
  >;
}
