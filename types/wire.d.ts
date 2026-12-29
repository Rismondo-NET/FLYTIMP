/** JSON and public DTO contracts shared by Node and browser annotations. No runtime imports. */
import type { JsonObject } from './shared.js';
export type { ServiceError, JsonValue, JsonObject } from './shared.js';
// Matches server/domain.js recipeSchema; persisted summaries may omit optional fields.
export type RecipeDto = {
  name: string;
  runningAppDefault?: 'off';
  runningApp: {
    enabled: boolean;
    discoverFromInstallLocation?: boolean;
    closeAfterDeferrals?: boolean;
    deferIntervalHours?: number;
    silentDays?: number;
    processes: { name: string; description: string }[];
    language:
      | 'auto'
      | 'ar'
      | 'bg'
      | 'cs'
      | 'da'
      | 'de'
      | 'en'
      | 'el'
      | 'es'
      | 'fi'
      | 'fr'
      | 'he'
      | 'hu'
      | 'it'
      | 'ja'
      | 'ko'
      | 'lv'
      | 'nl'
      | 'nb'
      | 'pl'
      | 'pt'
      | 'pt-BR'
      | 'ru'
      | 'sk'
      | 'sv'
      | 'tr'
      | 'zh-CN'
      | 'zh-HK';
    install: {
      message: string;
      behavior: 'proceed' | 'skip' | 'close' | 'prompt';
      noUserBehavior: 'proceed' | 'skip' | 'close';
      deferTimes: number;
      deferDeadline: string;
      timeoutSeconds: number;
      timeoutAction: 'close' | 'retry';
      blockRelaunch: boolean;
    };
    update: {
      message: string;
      behavior: 'proceed' | 'skip' | 'close' | 'prompt';
      noUserBehavior: 'proceed' | 'skip' | 'close';
      deferTimes: number;
      deferDeadline: string;
      timeoutSeconds: number;
      timeoutAction: 'close' | 'retry';
      blockRelaunch: boolean;
    };
    uninstall: {
      message: string;
      behavior: 'proceed' | 'skip' | 'close' | 'prompt';
      noUserBehavior: 'proceed' | 'skip' | 'close';
      deferTimes: number;
      deferDeadline: string;
      timeoutSeconds: number;
      timeoutAction: 'close' | 'retry';
      blockRelaunch: boolean;
    };
  };
  updaterControl: 'preserve' | 'disable' | 'enable';
  suppressDesktopShortcut: boolean;
  desktopShortcutMSIArgs: string;
  desktopShortcutEXEArgs: string;
  desktopShortcutTargets: string[];
  detectionMode: 'custom' | 'automatic';
  detectionScript: string;
  requirementScript: string;
  preInstallScript: string;
  postInstallScript: string;
  preUninstallScript: string;
  postUninstallScript: string;
  preRepairScript: string;
  postRepairScript: string;
  installScript: string;
  uninstallScript: string;
  repairScript: string;
  publisher: string;
  evergreenName: string;
  source: 'custom' | 'evergreen' | 'winget' | 'manual' | 'github' | 'vendor';
  vendorFeed?: {
    url: string;
    releases: string;
    where?: { field: string; pattern: string }[];
    version: string;
    files?: string;
    fileWhere?: { field: string; pattern: string }[];
    download: string;
    checksum?: { field: string; kind: 'value' | 'url'; algorithm: 'sha256' | 'sha512' };
    installerType: 'msi' | 'exe';
    downloadHosts: string[];
  };
  architecture: 'x64' | 'x86' | 'arm64';
  filters: Record<string, string>;
  allowedHosts: string[];
  downloadPolicy?: 'source-verified' | 'approved-hosts';
  iconUrl: string;
  iconSource: 'url' | 'installer';
  installArgs: string;
  uninstallFile: string;
  uninstallArgs: string;
  detectionPath: string;
  detectionFile: string;
  signerPattern: string;
  requireSignature: boolean;
  msixDependencies?: ({ uri: string; sha256: string } | { path: string; sha256: string })[];
  installContext?: 'system' | 'user' | undefined;
  updateResilience?: 'off' | undefined;
  customSourceId?: string | undefined;
  customSourceVersionId?: string | undefined;
  installerPolicy?:
    | {
        restartBehavior: 'basedOnReturnCode' | 'allow' | 'suppress' | 'force';
        allowAvailableUninstall: boolean;
        returnCodes: {
          type: 'retry' | 'success' | 'failed' | 'softReboot' | 'hardReboot';
          returnCode: number;
        }[];
        maxRunTimeMinutes?: number | undefined;
      }
    | null
    | undefined;
  companyPortal?:
    | {
        description: string;
        informationUrl: string;
        privacyUrl: string;
        developer: string;
        owner: string;
        featured: boolean;
      }
    | undefined;
  requirements?:
    | {
        minimumFreeDiskSpaceMB: number;
        minimumMemoryMB: number;
        minimumProcessors: number;
        minimumCpuSpeedMHz: number;
      }
    | undefined;
  updaterPolicyId?: string | undefined;
  updaterActions?:
    | (
        | {
            name: string;
            value: string | number;
            type: 'registry';
            key: string;
            kind: 'DWord' | 'String';
          }
        | {
            value: string;
            type: 'installArgument';
            installerTypes?: ('msi' | 'exe')[] | undefined;
            property?: string | undefined;
          }
      )[]
    | undefined;
  profileName?: string | undefined;
  profileSettings?:
    | {
        companyName?: string | undefined;
        logPath?: string | undefined;
        msiLogPath?: string | undefined;
        cachePath?: string | undefined;
        logMaxHistory?: number | undefined;
        logMaxSize?: number | undefined;
        compressLogs?: boolean | undefined;
        deployMode?: 'Silent' | 'Auto' | 'Interactive' | 'NonInteractive' | undefined;
        uninstallDeployMode?: 'Silent' | 'Auto' | 'Interactive' | 'NonInteractive' | undefined;
        minimumWindowsRelease?: 'W10_22H2' | 'W11_21H2' | 'W11_22H2' | undefined;
      }
    | null
    | undefined;
  wingetId?: string | undefined;
  installerArchitecture?: 'x64' | 'x86' | 'arm64' | 'neutral' | null | undefined;
  iconBase64?: string | undefined;
  uninstallMode?: 'registry' | 'automatic' | 'installer' | 'executable' | undefined;
  installMode?: 'custom' | 'automatic' | undefined;
  detectionRegistryKey?: string | undefined;
  uninstallRegistryKey?: string | undefined;
  signerIssuer?: string | undefined;
  manualUrl?: string | undefined;
  manualVersion?: string | undefined;
  manualSha256?: string | undefined;
  manualType?: 'msi' | 'exe' | 'zip' | 'msix' | 'appx' | 'msp' | undefined;
  patch?: boolean | undefined;
  archiveInstaller?: string | undefined;
  githubRepository?: string | undefined;
  githubChannel?: 'stable' | 'prerelease' | undefined;
  githubTagPattern?: string | undefined;
  githubAssetPattern?: string | undefined;
  githubInstallerType?: 'msi' | 'exe' | undefined;
  githubConnectionId?: string | undefined;
};
// Matches server/domain.js settingsSchema; persisted summaries may omit optional fields.
export type PackageSettings = {
  companyName: string;
  logPath: string;
  msiLogPath: string;
  cachePath: string;
  logMaxHistory: number;
  logMaxSize: number;
  compressLogs: boolean;
  deployMode: 'Silent' | 'Auto' | 'Interactive' | 'NonInteractive';
  catalogIntervalHours: number;
  minimumWindowsRelease: 'W10_22H2' | 'W11_21H2' | 'W11_22H2';
  codeSigning: { enabled: boolean; certificateThumbprint: string; timestampServer: string };
  uninstallDeployMode?: 'Silent' | 'Auto' | 'Interactive' | 'NonInteractive' | undefined;
  psadtBranding?:
    | {
        logoBase64?: string | undefined;
        logoDarkBase64?: string | undefined;
        bannerBase64?: string | undefined;
        dialogStyle?: 'Fluent' | 'Classic' | undefined;
        accentColor?: string | undefined;
      }
    | undefined;
};
// Matches server/domain.js tenantSchema; persisted summaries may omit optional fields.
export type TenantDto = {
  name: string;
  directoryId: string;
  clientId: string;
  authType: 'secret' | 'certificate';
  certificateThumbprint?: string | undefined;
  clientSecret?: string | undefined;
  clientSecretExpiresAt?: string | null | undefined;
};
/** Fields of a job that is running or queued now. They are read from memory, never stored. */
export interface JobLiveView {
  progress?: {
    step: string;
    /** The steps that ran, the current one and, once they are known, those ahead of it. */
    steps: string[];
    /** What is finished: parts in the upload, bytes elsewhere. Without a total the whole is unknown. */
    done?: number;
    total?: number;
    since: string;
  };
  /** Median run time of the last jobs of this kind for the application; absent below two runs. */
  usualMs?: number;
  /** What the packaging worker does first; empty when the reader may not see that customer. */
  waitingFor?: { application?: string; customer?: string };
}
