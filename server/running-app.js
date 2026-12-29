import { z } from 'zod';
import { readFileSync } from 'node:fs';

/** @type {['auto', 'ar', 'bg', 'cs', 'da', 'de', 'en', 'el', 'es', 'fi', 'fr', 'he', 'hu', 'it', 'ja', 'ko', 'lv', 'nl', 'nb', 'pl', 'pt', 'pt-BR', 'ru', 'sk', 'sv', 'tr', 'zh-CN', 'zh-HK']} */
export const runningAppLanguages = [
  'auto',
  'ar',
  'bg',
  'cs',
  'da',
  'de',
  'en',
  'el',
  'es',
  'fi',
  'fr',
  'he',
  'hu',
  'it',
  'ja',
  'ko',
  'lv',
  'nl',
  'nb',
  'pl',
  'pt',
  'pt-BR',
  'ru',
  'sk',
  'sv',
  'tr',
  'zh-CN',
  'zh-HK',
];
const processRule = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'Use an executable name without paths or wildcards')
    .transform((v) => v.replace(/\.exe$/i, '')),
  description: z.string().trim().max(100).default(''),
});
const catalogueProfile = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().trim().min(1),
    reviewedAt: z.string().date(),
    matches: z
      .array(
        z
          .object({
            source: z.enum(['evergreen', 'winget']),
            id: z.string().trim().min(1),
            filters: z.record(z.string().min(1)).default({}),
          })
          .strict(),
      )
      .min(1),
    processes: z
      .array(processRule)
      .min(1)
      .max(50)
      .refine(
        (p) => new Set(p.map((x) => x.name.toLowerCase())).size === p.length,
        'Remove duplicate executable names',
      ),
    notes: z.string().trim().min(1),
    references: z
      .array(
        z
          .string()
          .url()
          .refine((s) => s.startsWith('https://'), 'References must use HTTPS'),
      )
      .min(1),
  })
  .strict();
export const runningAppCatalogueSchema = z.array(catalogueProfile).superRefine((profiles, ctx) => {
  const ids = new Set();
  for (const p of profiles) {
    if (ids.has(p.id))
      ctx.addIssue({ code: 'custom', message: 'Duplicate running-app catalogue ID' });
    ids.add(p.id);
  }
});
export const runningAppProfiles = runningAppCatalogueSchema.parse(
  JSON.parse(readFileSync(new URL('../catalog/running-apps.json', import.meta.url), 'utf8')),
);
const actionRule = z.object({
  behavior: z.enum(['proceed', 'skip', 'close', 'prompt']).default('proceed'),
  noUserBehavior: z.enum(['proceed', 'skip', 'close']).default('skip'),
  deferTimes: z.number().int().min(0).max(100).default(3),
  deferDeadline: z.string().datetime({ offset: true }).or(z.literal('')).default(''),
  timeoutSeconds: z.number().int().min(30).max(3300).default(600),
  timeoutAction: z.enum(['retry', 'close']).default('retry'),
  blockRelaunch: z.boolean().default(false),
  message: z.string().max(1000).default(''),
});
export const runningAppSchema = z
  .object({
    enabled: z.boolean().default(false),
    processes: z.array(processRule).max(50).default([]),
    language: z.enum(runningAppLanguages).default('auto'),
    discoverFromInstallLocation: z.boolean().optional(),
    // Restricts timeout closing to the vendor after-deferrals mechanism.
    closeAfterDeferrals: z.boolean().optional(),
    deferIntervalHours: z.number().int().min(1).max(168).optional(),
    silentDays: z.number().int().min(0).max(100).optional(),
    install: actionRule.default({}),
    update: actionRule.default({}),
    uninstall: actionRule.default({}),
  })
  .superRefine((v, c) => {
    if (v.enabled && !v.processes.length && !v.discoverFromInstallLocation)
      c.addIssue({
        code: 'custom',
        path: ['processes'],
        message: 'Enable discovery or add at least one conflicting executable',
      });
    if (new Set(v.processes.map((p) => p.name.toLowerCase())).size !== v.processes.length)
      c.addIssue({
        code: 'custom',
        path: ['processes'],
        message: 'Remove duplicate executable names',
      });
    for (const action of ['install', 'update', 'uninstall'])
      if (v[action].blockRelaunch && !['close', 'prompt'].includes(v[action].behavior))
        c.addIssue({
          code: 'custom',
          path: [action, 'blockRelaunch'],
          message: 'Relaunch blocking requires close or prompt behavior',
        });
  });
/** @returns {import('../types/running-app.js').RunningAppPolicyPreview} */
export function runningAppPreview(value, deployMode = 'Silent') {
  const p = runningAppSchema.parse(value || {});
  return {
    enabled: p.enabled,
    processes: p.processes.map((x) => x.description || x.name),
    language: p.language,
    retryExitCode: 1602,
    warnings:
      p.enabled &&
      ['Silent', 'NonInteractive'].includes(deployMode) &&
      ['install', 'update'].some((a) => p[a].behavior === 'prompt')
        ? [
            `${deployMode} never prompts. Select Auto install UI mode to allow prompts when a user is available.`,
          ]
        : [],
    actions: ['install', 'update', 'uninstall'].map((action) => ({
      action,
      ...p[action],
      warning: [
        [p[action].behavior, p[action].noUserBehavior, p[action].timeoutAction].includes('close')
          ? 'Closing processes can lose unsaved work.'
          : '',
        p.discoverFromInstallLocation &&
        (p[action].behavior === 'proceed' ||
          (p[action].behavior === 'prompt' && p[action].noUserBehavior === 'proceed'))
          ? 'Installing while the application is running can make the installer fail and roll back; some installers then remove the existing installation.'
          : '',
      ]
        .filter(Boolean)
        .join(' '),
    })),
    message: p.enabled
      ? 'Skip, deferral and unattended retry return 1602. Intune shows "user cancelled" and retries at the next evaluation, about a day later. They never confirm installation. Exit 1618 remains a genuine concurrent installation code. Multiple logged-on sessions use the unattended behavior. A prompt with retry never asks the toolkit to close applications; in a rare race an application that starts in another session while a prompt is open can be ended when the prompt ends.'
      : 'Existing PSADT behavior is unchanged.',
  };
}
