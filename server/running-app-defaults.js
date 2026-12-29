import { z } from 'zod';
import { runningAppSchema } from './running-app.js';
import { effectiveContext } from './installation-context.js';

export const runningAppCodeDefaults = Object.freeze({
  mode: 'prompt',
  deferTimes: 3,
  deferIntervalHours: 24,
  timeoutSeconds: 600,
  silentDays: 0,
  alertAfterDays: 7,
});
export const runningAppSettingSchema = z
  .object({
    mode: z.enum(['off', 'wait', 'prompt', 'prompt-close']),
    deferTimes: z.number().int().min(0).max(100),
    deferIntervalHours: z.number().int().min(1).max(168),
    timeoutSeconds: z.number().int().min(30).max(3300),
    silentDays: z.number().int().min(0).max(100),
    alertAfterDays: z.number().int().min(1).max(100),
  })
  .strict();

// Pure: authored recipes/settings are never changed or used to persist a default.
/** @param {any} recipe @param {any} setting @param {Record<string, any>} [context] */
export function effectiveRunningApp(recipe, setting, context = {}) {
  const policy = runningAppSettingSchema.parse({ ...runningAppCodeDefaults, ...setting });
  const settings = { ...context };
  const excluded =
    recipe.runningApp?.enabled === true
      ? 'Explicit recipe policy wins.'
      : recipe.runningAppDefault === 'off'
        ? 'This recipe opts out of the platform default.'
        : effectiveContext(recipe) === 'user'
          ? 'Current user installations do not support shared conflict policy.'
          : policy.mode === 'off'
            ? 'Platform default is off; no platform or learned-conflict gate.'
            : null;
  if (excluded) {
    const warnings = [];
    if (
      effectiveContext(recipe) !== 'user' &&
      recipe.runningApp?.enabled &&
      ['install', 'update'].some((a) => recipe.runningApp[a]?.behavior === 'prompt')
    ) {
      if (['Silent', 'NonInteractive'].includes(settings.deployMode))
        warnings.push(
          `${settings.deployMode} never prompts; the explicit unattended recipe policy applies.`,
        );
    }
    return {
      recipe: structuredClone(recipe),
      settings,
      applied: false,
      reason: excluded,
      warnings,
    };
  }
  const prompt = ['prompt', 'prompt-close'].includes(policy.mode);
  const action = {
    behavior: prompt ? 'prompt' : 'skip',
    noUserBehavior: 'skip',
    ...(prompt ? { deferTimes: policy.deferTimes, timeoutSeconds: policy.timeoutSeconds } : {}),
    timeoutAction: policy.mode === 'prompt-close' ? 'close' : 'retry',
  };
  const runningApp = runningAppSchema.parse({
    enabled: true,
    processes: [],
    discoverFromInstallLocation: true,
    ...(prompt
      ? {
          ...(policy.deferTimes > 0 ? { deferIntervalHours: policy.deferIntervalHours } : {}),
          silentDays: policy.silentDays,
        }
      : {}),
    install: action,
    update: action,
    // A disabled recipe's dormant uninstall rules must not become active through inheritance.
    uninstall: {},
  });
  if (policy.mode === 'prompt-close') runningApp.closeAfterDeferrals = true;
  const warnings = [];
  if (prompt && settings.deployMode === 'Silent') {
    settings.deployMode = 'Auto';
    warnings.push('Silent becomes Auto for install and update prompts.');
  }
  if (prompt && settings.deployMode === 'NonInteractive')
    warnings.push('NonInteractive never prompts; conflicts wait until closed.');
  return {
    recipe: { ...structuredClone(recipe), runningApp },
    settings,
    applied: true,
    reason: `Platform default: ${policy.mode}. Discovery protects install and update; uninstall proceeds unchanged.`,
    warnings,
  };
}
