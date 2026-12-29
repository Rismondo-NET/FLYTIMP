export interface RunningAppPolicyPreview {
  enabled: boolean;
  processes: string[];
  language: import('./wire.js').RecipeDto['runningApp']['language'];
  /** Waiting is unmapped in Intune and retried at its next evaluation. */
  retryExitCode: 1602;
  warnings: string[];
  actions: (import('./wire.js').RecipeDto['runningApp']['install'] & {
    action: string;
    warning: string;
  })[];
  message: string;
}

export interface RunningAppSetting {
  mode: 'off' | 'wait' | 'prompt' | 'prompt-close';
  deferTimes: number;
  deferIntervalHours: number;
  timeoutSeconds: number;
  silentDays: number;
  alertAfterDays: number;
}
export interface RunningAppSettingsView {
  setting: RunningAppSetting;
  directoryId: string;
  revision: number;
  source: 'customer' | 'code';
  notice: boolean;
  closeChosenBy: string | null;
  closeChosenName: string | null;
  closeChosenAt: string | null;
  problem: string | null;
}
export interface RunningAppEffectivePreview {
  recipe: { runningApp: import('./wire.js').RecipeDto['runningApp'] };
  settings: { deployMode: string };
  applied: boolean;
  reason: string;
  warnings: string[];
  setting: RunningAppSetting;
}
