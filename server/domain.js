import { systemNow } from './clock.js';
import { effectiveContext } from './installation-context.js';
import {
  scriptTemplateFieldIssues,
  scriptTemplateRecipeFields,
  scriptTemplateTextMessage,
} from './script-template-text.js';
import { validSignerPattern } from './signer-trust.js';
import { z } from 'zod';
import { vendorFeedSchema, vendorSelectionHash } from './vendor-feed.js';
import { githubShape, githubSelection } from './github-releases.js';
import { runningAppSchema } from './running-app.js';
import { psadtBrandingSchema } from './psadt-branding.js';
import {
  assignmentControlShape,
  applyAssignmentControls,
  installerPolicySchema,
  updaterSupport,
  storedUpdaterActionSchema,
  updaterPolicies,
} from './assignment-controls.js';
export const uuid = z.string().uuid();

const versionParts = (version) =>
  String(version || '')
    .split(/[^0-9A-Za-z]+/)
    .filter(Boolean);

function compareVersionParts(x, y) {
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i] ?? '0',
      q = y[i] ?? '0';
    if (/^\d+$/.test(p) && /^\d+$/.test(q)) {
      const d = BigInt(p) - BigInt(q);
      if (d) return d > 0n ? 1 : -1;
    } else {
      const c = p.localeCompare(q, undefined, { numeric: true, sensitivity: 'base' });
      if (c) return c < 0 ? -1 : 1;
    }
  }
  return 0;
}
const numericRelease = /^\s*v?(\d+(?:\.\d+)*)(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?\s*$/i;

/**
 * Compare dotted numeric bases with an optional v prefix and zero padding.
 * For the same base, a stable release sorts after a hyphen prerelease. Compare
 * dot-separated suffix identifiers left to right, with numbers before text,
 * numbers by value and text by case-insensitive natural order. A shorter
 * matching suffix comes first. Other version formats use alphanumeric tokens.
 */
export function compareVersions(a, b) {
  const x = String(a || '').match(numericRelease),
    y = String(b || '').match(numericRelease);
  const base = compareVersionParts(
    x ? x[1].split('.') : versionParts(a),
    y ? y[1].split('.') : versionParts(b),
  );
  const prereleaseA = x?.[2],
    prereleaseB = y?.[2];
  if (base || prereleaseA === prereleaseB) return base;
  if (!prereleaseA || !prereleaseB) return prereleaseA ? -1 : 1;
  const left = prereleaseA.split('.'),
    right = prereleaseB.split('.');
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const numericLeft = /^\d+$/.test(left[i]),
      numericRight = /^\d+$/.test(right[i]);
    if (numericLeft !== numericRight) return numericLeft ? -1 : 1;
    const order = compareVersionParts([left[i]], [right[i]]);
    if (order) return order;
  }
  return Math.sign(left.length - right.length);
}
export const directAssignmentSchema = z
  .object({
    ...assignmentControlShape,
    target: z.enum(['groups', 'allDevices', 'allUsers']),
    groupIds: z.array(uuid).max(1000).default([]),
    excludeGroupIds: z.array(uuid).max(1000).default([]),
    intent: z.enum(['required', 'available', 'uninstall']),
    deadlineDays: z.number().int().min(0).max(90).default(0),
  })
  .superRefine((v, c) => {
    if (v.target === 'groups' && !v.groupIds.length)
      c.addIssue({ code: 'custom', message: 'Select at least one included group' });
    if (v.target === 'allDevices' && (v.groupIds.length || v.intent === 'available'))
      c.addIssue({
        code: 'custom',
        message: 'All Devices uses Required or Uninstall intent and no included group IDs',
      });
    if (v.target === 'allUsers' && v.groupIds.length)
      c.addIssue({ code: 'custom', message: 'All Users does not use included group IDs' });
    if (
      new Set(v.groupIds).size !== v.groupIds.length ||
      new Set(v.excludeGroupIds).size !== v.excludeGroupIds.length ||
      v.groupIds.some((id) => v.excludeGroupIds.includes(id))
    )
      c.addIssue({ code: 'custom', message: 'Remove duplicate or conflicting group selections' });
    if (v.intent === 'uninstall' && (v.availabilityDays || v.restartGrace))
      c.addIssue({
        code: 'custom',
        message: 'Uninstall assignments use Intune’s default availability and restart settings',
      });
  });
// IntuneWin32App rejects information and privacy URLs containing whitespace or commas.
export const portalLinkSchema = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (v) => !v || (/^https?:\/\/[^\s,]+$/i.test(v) && URL.canParse(v)),
    'Use an http or https address without spaces or commas',
  );
export const companyPortalSchema = z
  .object({
    description: z.string().max(10000).default(''),
    informationUrl: portalLinkSchema.default(''),
    privacyUrl: portalLinkSchema.default(''),
    developer: z.string().trim().max(200).default(''),
    owner: z.string().trim().max(200).default(''),
    featured: z.boolean().default(false),
  })
  .strict();
// 0 means no minimum. Hardware minimums are Intune requirement properties, not package content.
export const requirementsSchema = z
  .object({
    minimumFreeDiskSpaceMB: z.number().int().min(0).max(10485760).default(0),
    minimumMemoryMB: z.number().int().min(0).max(4194304).default(0),
    minimumProcessors: z.number().int().min(0).max(1024).default(0),
    minimumCpuSpeedMHz: z.number().int().min(0).max(100000).default(0),
  })
  .strict();
// A patch updates installed products only, so everything built from one is published as update-only.
export const isPatchRecipe = (recipe) =>
  recipe?.patch === true || (recipe?.source === 'manual' && recipe?.manualType === 'msp');
export const isPatchBuild = (build) =>
  !!build && (build.patchOnly === true || build.release?.type === 'msp');
export const patchPurposeError =
  'A patch updates devices that already have the application, so it can only be published as an update-only app.';
export const discoveryKey = (r) =>
  JSON.stringify([
    r.source,
    r.evergreenName,
    r.wingetId,
    r.architecture,
    Object.entries(r.filters || {}).sort(([a], [b]) => a.localeCompare(b)),
    r.manualUrl,
    r.manualVersion,
    r.manualSha256,
    r.manualType,
    r.archiveInstaller,
    r.customSourceId,
    r.customSourceVersionId,
    ...(r.source === 'github' ? [githubSelection(r)] : []),
    ...(r.source === 'vendor' ? [vendorSelectionHash(r)] : []),
    ...(r.patch ? ['patch'] : []),
    ...(effectiveContext(r) === 'user' ? ['user'] : []),
  ]);
const path = z
  .string()
  .min(3)
  .max(240)
  .regex(
    /^(?:[A-Za-z]:\\|\$env(?:ProgramData|WinDir|Temp)\\)[^\r\n'`$]*$/,
    'Use an absolute Windows path or $envProgramData\\...',
  );
export const signingDefaults = {
  enabled: false,
  certificateThumbprint: '',
  timestampServer: 'http://timestamp.digicert.com',
};
export const signingSchema = z
  .object({
    enabled: z.boolean(),
    certificateThumbprint: z
      .string()
      .regex(/^(?:[A-Fa-f0-9]{40})?$/)
      .transform((v) => v.toUpperCase()),
    timestampServer: z
      .string()
      .max(2048)
      .url()
      .refine((v) => {
        const u = new URL(v);
        return u.protocol === 'http:' && !u.username && !u.password && !u.hash;
      }, 'PowerShell Authenticode requires an HTTP timestamp URL without credentials'),
  })
  .superRefine((v, c) => {
    if (v.enabled && !v.certificateThumbprint)
      c.addIssue({
        code: 'custom',
        message: 'Select a code signing certificate before enabling signing',
      });
  });
export const settingsSchema = z.object({
  companyName: z.string().min(1).max(100),
  logPath: path,
  msiLogPath: path,
  cachePath: path,
  logMaxHistory: z.number().int().min(1).max(100),
  logMaxSize: z.number().int().min(1).max(100),
  compressLogs: z.boolean(),
  deployMode: z.enum(['Silent', 'Auto', 'Interactive', 'NonInteractive']),
  uninstallDeployMode: z.enum(['Silent', 'Auto', 'Interactive', 'NonInteractive']).optional(),
  psadtBranding: psadtBrandingSchema.optional(),
  catalogIntervalHours: z.number().int().min(1).max(168),
  minimumWindowsRelease: z.enum(['W10_22H2', 'W11_21H2', 'W11_22H2']).default('W11_22H2'),
  codeSigning: signingSchema.default(signingDefaults),
});
export const defaults = {
  companyName: 'FLYTIMP',
  logPath: 'C:\\ProgramData\\FLYTIMP\\Logs',
  msiLogPath: 'C:\\ProgramData\\FLYTIMP\\Logs\\MSI',
  cachePath: 'C:\\ProgramData\\FLYTIMP\\Cache',
  logMaxHistory: 10,
  logMaxSize: 10,
  compressLogs: false,
  deployMode: 'Silent',
  catalogIntervalHours: 24,
  minimumWindowsRelease: 'W11_22H2',
  codeSigning: signingDefaults,
};
export const tenantSchema = z.object({
  name: z.string().min(1).max(100),
  directoryId: uuid,
  clientId: uuid,
  authType: z.enum(['secret', 'certificate']),
  clientSecret: z.string().max(4000).optional(),
  clientSecretExpiresAt: z
    .string()
    .max(64)
    .datetime({ offset: true })
    .refine((value) => Number.isFinite(Date.parse(value)), 'Enter a valid client secret expiry')
    .nullable()
    .optional(),
  certificateThumbprint: z
    .string()
    .regex(/^[A-Fa-f0-9]{40}$/)
    .optional(),
});
export const profileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((v) => !/[\x00-\x1f\x7f]/.test(v), 'Profile names cannot contain control characters');
const recipeFields = z.object({
  ...githubShape,
  vendorFeed: vendorFeedSchema.optional(),
  installContext: z.enum(['system', 'user']).optional(),
  updateResilience: z.enum(['off']).optional(),
  runningApp: runningAppSchema.default({}),
  runningAppDefault: z
    .enum(['off'])
    .nullable()
    .optional()
    .transform((v) => v ?? undefined),
  customSourceId: uuid.optional(),
  customSourceVersionId: uuid.optional(),
  installerPolicy: installerPolicySchema.nullable().optional(),
  companyPortal: companyPortalSchema.optional(),
  requirements: requirementsSchema.optional(),
  updaterControl: z.enum(['preserve', 'disable', 'enable']).default('preserve'),
  // A maintained policy chosen explicitly, for sources that do not identify one, and this profile's own settings.
  // null clears a saved value: an update merges the stored profile with the fields it is given.
  updaterPolicyId: z
    .string()
    .regex(/^[a-z0-9-]{1,60}$/)
    .nullable()
    .optional()
    .transform((v) => v ?? undefined),
  updaterActions: z
    .array(storedUpdaterActionSchema)
    .max(20)
    .nullable()
    .optional()
    .transform((v) => (v?.length ? v : undefined)),
  profileName: profileNameSchema.optional(),
  profileSettings: settingsSchema
    .omit({ codeSigning: true, catalogIntervalHours: true, psadtBranding: true })
    .partial()
    .strict()
    .nullable()
    .optional(),
  suppressDesktopShortcut: z.boolean().default(false),
  desktopShortcutMSIArgs: z.string().max(2000).default(''),
  desktopShortcutEXEArgs: z.string().max(2000).default(''),
  desktopShortcutTargets: z
    .array(
      z
        .string()
        .max(240)
        .regex(
          /^(?:[A-Za-z]:\\|%(?:ProgramFiles(?:\(x86\))?|ProgramW6432|LocalAppData|AppData|ProgramData)%\\)[^\r\n<>:"|?*%]+\.exe$/i,
          'Use an exact absolute executable path',
        )
        .refine((v) => !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(v), 'Parent traversal is not allowed'),
    )
    .max(20)
    .default([]),
  detectionMode: z.enum(['automatic', 'custom']).default('automatic'),
  detectionScript: z.string().max(50000).default(''),
  requirementScript: z.string().max(50000).default(''),
  preInstallScript: z.string().max(50000).default(''),
  postInstallScript: z.string().max(50000).default(''),
  preUninstallScript: z.string().max(50000).default(''),
  postUninstallScript: z.string().max(50000).default(''),
  preRepairScript: z.string().max(50000).default(''),
  postRepairScript: z.string().max(50000).default(''),
  installScript: z.string().max(50000).default(''),
  uninstallScript: z.string().max(50000).default(''),
  repairScript: z.string().max(50000).default(''),
  name: z.string().min(1).max(100),
  publisher: z.string().min(1).max(100),
  evergreenName: z
    .string()
    .regex(/^[A-Za-z0-9.]*$/)
    .max(100)
    .default(''),
  source: z
    .enum(['evergreen', 'winget', 'manual', 'custom', 'github', 'vendor'])
    .default('evergreen'),
  wingetId: z
    .string()
    .max(200)
    .regex(/^[A-Za-z0-9][A-Za-z0-9.+_-]+$/)
    .optional(),
  architecture: z.enum(['x64', 'x86', 'arm64']),
  installerArchitecture: z.enum(['x86', 'x64', 'arm64', 'neutral']).nullable().optional(),
  filters: z.record(z.string().max(100)).default({}),
  allowedHosts: z.array(z.string().regex(/^[a-zA-Z0-9.-]+$/)).max(30),
  downloadPolicy: z.enum(['source-verified', 'approved-hosts']).optional(),
  iconUrl: z.string().max(2048).default(''),
  iconSource: z.enum(['url', 'installer']).default('url'),
  iconBase64: z.string().max(1400000).optional(),
  installArgs: z.string().max(2000).default(''),
  installArgsMode: z.enum(['source', 'override']).optional(),
  upgradeBehaviorOverride: z.enum(['uninstallPrevious']).optional(),
  failedUpdateDays: z.number().int().min(1).max(365).optional(),
  uninstallFile: z.string().max(240).default(''),
  uninstallArgs: z.string().max(2000).default(''),
  uninstallMode: z.enum(['automatic', 'installer', 'executable', 'registry']).optional(),
  installMode: z.enum(['automatic', 'custom']).optional(),
  detectionPath: z.string().max(240).default(''),
  detectionFile: z.string().max(120).default(''),
  detectionRegistryKey: z
    .string()
    .max(300)
    .regex(
      /^SOFTWARE\\(?:WOW6432Node\\)?Microsoft\\Windows\\CurrentVersion\\Uninstall\\[^\\\r\n]+$/i,
    )
    .optional(),
  uninstallRegistryKey: z
    .string()
    .max(300)
    .regex(
      /^SOFTWARE\\(?:WOW6432Node\\)?Microsoft\\Windows\\CurrentVersion\\Uninstall\\[^\\\r\n]+$/i,
    )
    .optional(),
  signerPattern: z.string().min(1).max(200),
  signerIssuer: z.string().trim().max(2000).optional(),
  requireSignature: z.boolean().default(true),
  manualUrl: z.string().url().optional(),
  manualVersion: z
    .string()
    .regex(/^\d+(\.\d+){1,3}$/)
    .optional(),
  manualSha256: z
    .string()
    .regex(/^[a-fA-F0-9]{64}$/)
    .optional(),
  manualType: z.enum(['msi', 'exe', 'zip', 'msix', 'appx', 'msp']).optional(),
  // Standalone dependency packages are pinned by hash; custom sources may use relative payload paths.
  msixDependencies: z
    .array(
      z.union([
        z
          .object({
            uri: z
              .string()
              .url()
              .max(2048)
              .regex(/^https:\/\//),
            sha256: z.string().regex(/^[a-f\d]{64}$/i),
          })
          .strict(),
        z
          .object({
            path: z
              .string()
              .max(220)
              .regex(/^(?![\\/])(?!.*\.\.)[^:\r\n]*\.(msix|appx)$/i),
            sha256: z.string().regex(/^[a-f\d]{64}$/i),
          })
          .strict(),
      ]),
    )
    .max(20)
    .optional(),
  // An update patch (MSP) from Evergreen; a manual MSP download is a patch by its type. Absent on installer profiles.
  patch: z.boolean().optional(),
  archiveInstaller: z
    .string()
    .max(240)
    .regex(/^(?![\\/])(?!.*\.\.)[^:\r\n]*\.(msi|exe)$/i)
    .optional(),
});
// Saves and imports refuse the script-template prefix in text that reaches generated scripts.
// Stored recipes and build snapshots keep parsing on read; package generation refuses them.
const scriptTextFields = /** @type {typeof recipeFields} */ (
  recipeFields.extend(
    Object.fromEntries(
      scriptTemplateRecipeFields.map((field) => [
        field,
        recipeFields.shape[field].superRefine((value, c) => {
          for (const [path] of scriptTemplateFieldIssues(field, value))
            c.addIssue({ code: 'custom', path, message: scriptTemplateTextMessage });
        }),
      ]),
    ),
  )
);

const refineRecipe = (v, c) => {
  if (v.source === 'vendor') {
    if (!v.vendorFeed) c.addIssue({ code: 'custom', message: 'Configure a vendor feed.' });
    else if (!v.vendorFeed.checksum && !v.requireSignature)
      c.addIssue({ code: 'custom', message: 'Require a publisher signature without a checksum.' });
  }
  if (
    v.filters.packageFormat !== undefined &&
    !['bundle', 'standalone'].includes(v.filters.packageFormat)
  )
    c.addIssue({
      code: 'custom',
      path: ['filters', 'packageFormat'],
      message: 'Choose bundle or standalone.',
    });
  if (
    v.source === 'github' &&
    [
      'githubRepository',
      'githubChannel',
      'githubTagPattern',
      'githubAssetPattern',
      'githubInstallerType',
    ].some((k) => !v[k])
  )
    c.addIssue({
      code: 'custom',
      message: 'Configure the GitHub repository, channel and installer rule',
    });
  if (v.source === 'custom' && (!v.customSourceId || !v.customSourceVersionId))
    c.addIssue({ code: 'custom', message: 'Select a verified custom source version' });
  if (v.patch && !['evergreen', 'manual'].includes(v.source))
    c.addIssue({
      code: 'custom',
      message:
        'Update patches come from Evergreen or a manual download. Upload your own patch as a custom source instead.',
    });
  if (v.patch && v.source === 'manual' && v.manualType !== 'msp')
    c.addIssue({
      code: 'custom',
      message: 'Choose MSP as the installer type for a manual patch download.',
    });
  if (
    v.source !== 'custom' &&
    v.source !== 'vendor' &&
    !(v.source === 'winget' && v.downloadPolicy !== 'approved-hosts') &&
    !v.allowedHosts.length
  )
    c.addIssue({ code: 'custom', message: 'Select at least one approved download host' });
  if (v.updaterPolicyId && !updaterPolicies.some((p) => p.id === v.updaterPolicyId))
    c.addIssue({
      code: 'custom',
      message: 'Choose a maintained updater policy from the catalogue',
    });
  if (v.updaterPolicyId && v.updaterActions?.length)
    c.addIssue({
      code: 'custom',
      message: 'Use a maintained updater policy or custom updater settings, not both',
    });
  if (v.updaterControl !== 'preserve') {
    const support = updaterSupport(v);
    if (!support.supported) c.addIssue({ code: 'custom', message: support.reason });
    else if (!support.modes.includes(v.updaterControl))
      c.addIssue({
        code: 'custom',
        message:
          support.source === 'profile'
            ? 'Custom updater settings only turn built-in updates off'
            : `The ${support.name} updater policy cannot turn built-in updates ${v.updaterControl === 'enable' ? 'on' : 'off'}`,
      });
  }
  if (v.detectionMode === 'custom' && !v.detectionScript.trim())
    c.addIssue({ code: 'custom', message: 'Enter a custom detection script' });
  if (
    v.source === 'manual' &&
    (!v.manualUrl?.startsWith('https://') || !v.manualVersion || !v.manualType || !v.manualSha256)
  )
    c.addIssue({
      code: 'custom',
      message: 'Manual installers need HTTPS URL, version, MSI/EXE type and SHA256.',
    });
  if (v.source === 'winget' && !v.wingetId)
    c.addIssue({ code: 'custom', message: 'WinGet package ID is required' });
  if (v.source === 'evergreen' && !v.evergreenName)
    c.addIssue({ code: 'custom', message: 'Evergreen name is required' });
  if (!v.iconBase64 && v.iconSource !== 'installer' && !v.iconUrl.startsWith('https://'))
    c.addIssue({
      code: 'custom',
      path: ['iconUrl'],
      message: 'Choose installer icon extraction, a PNG upload, or an HTTPS PNG URL',
    });
};
// Saved snapshots retain their original signer and script text for build and validation identity.
// Read and execution paths parse recipeSchema; only save and import entry points parse recipeSaveSchema.
export const recipeSchema = recipeFields.superRefine(refineRecipe);
// A server-side rewrite of a stored recipe: the stored signer stays, new script text is checked.
export const recipeRewriteSchema = scriptTextFields.superRefine(refineRecipe);
// Optional recipe fields the editor can leave empty. The editor sends null for an emptied field, which
// removes the stored value; a field the request does not mention keeps its stored value. Derived from the
// schema: every plain optional field is clearable unless it is listed here with the reason it is not.
const notClearableRecipeFields = new Set([
  'vendorFeed', // Preserved until the source editor supports this object.
  'installContext', // a choice between two contexts, never empty
  'updateResilience', // an absent key already means "on"; the editor omits it to switch back
  'customSourceId', // set by selecting a verified custom source version, not by the form
  'customSourceVersionId',
  'companyPortal', // objects the form always sends in full
  'requirements',
  'profileName', // required in the form
  'downloadPolicy', // a select without an empty choice
  'uninstallMode',
  'installMode',
  'manualType',
  'signerIssuer', // sent as a string; an emptied value is stored as '' and keeps its build key
  'patch', // derived from the source, not an editor field
]);
export const clearableRecipeFields = Object.keys(recipeFields.shape).filter((key) => {
  const field = recipeFields.shape[key];
  return (
    field instanceof z.ZodOptional &&
    !(field.unwrap() instanceof z.ZodNullable) &&
    !notClearableRecipeFields.has(key)
  );
});
// The clearable fields a save request explicitly empties with null.
export const clearedRecipeFields = (body) =>
  clearableRecipeFields.filter((key) => body && body[key] === null);
// Each nullable variant wraps the field exactly as the strict save schema checks it (including the reserved-text
// refinement): null is read as "cleared", every other value goes through the checked field unchanged.
const clearableShape = /** @type {{}} */ (
  Object.fromEntries(
    clearableRecipeFields.map((key) => [
      key,
      z.preprocess((value) => (value === null ? undefined : value), scriptTextFields.shape[key]),
    ]),
  )
);
const saveSignerShape = {
  signerPattern: recipeFields.shape.signerPattern.refine(
    validSignerPattern,
    'Use * or a DN containing both CN and O, with no other attributes. Only CN and O are compared.',
  ),
};
const refineSave = (v, c) => {
  refineRecipe(v, c);
  if (v.requireSignature && v.signerPattern === '*')
    c.addIssue({
      code: 'custom',
      path: ['signerPattern'],
      message:
        'A required signature needs exact CN/O certificate values. The wildcard is only allowed with signature verification disabled and an independent SHA256.',
    });
};
export const recipeSaveSchema = scriptTextFields.extend(saveSignerShape).superRefine(refineSave);
// The application editor's save: the same rules, and an emptied optional field arrives as null. Imports,
// the automation API and portable profiles keep recipeSaveSchema, so their published contracts do not change.
export const recipeEditSaveSchema = /** @type {typeof recipeSaveSchema} */ (
  scriptTextFields.extend({ ...clearableShape, ...saveSignerShape }).superRefine(refineSave)
);
// Field-level checks and null handling only. An edit of a stored recipe parses its body with this, then applies
// recipeSaveSchema to the recipe as it will be stored, so cross-field rules see the stored fields too.
export const recipeEditBodySchema = /** @type {z.ZodType<z.output<typeof recipeSaveSchema>>} */ (
  /** @type {unknown} */ (scriptTextFields.extend({ ...clearableShape, ...saveSignerShape }))
);
export const ringSchema = z
  .object({
    ...assignmentControlShape,
    name: z.string().min(1).max(80),
    delayHours: z.number().min(0).max(2160),
    requireApproval: z.boolean(),
    target: z.enum(['groups', 'allDevices']).default('groups'),
    groupIds: z.array(uuid).max(1000).default([]),
    excludeGroupIds: z.array(uuid).max(1000).default([]),
    intent: z.enum(['required', 'available']),
    deadlineDays: z.number().int().min(0).max(90),
  })
  .superRefine((r, c) => {
    if (r.target === 'groups' && !r.groupIds.length)
      c.addIssue({ code: 'custom', message: 'Select at least one included group' });
    if (r.target === 'allDevices' && (r.groupIds.length || r.intent !== 'required'))
      c.addIssue({
        code: 'custom',
        message: 'All Devices uses Required intent and no included group IDs',
      });
  });
export const ringsSchema = z
  .array(ringSchema)
  .min(1)
  .max(10)
  .superRefine((rings, ctx) => {
    rings.forEach((r, i) => {
      if (r.target === 'allDevices' && i !== rings.length - 1)
        ctx.addIssue({
          code: 'custom',
          message: 'All Devices is only allowed in the final ring so pilot stages finish first',
        });
    });
    const seen = new Set();
    for (const ring of rings)
      for (const id of ring.groupIds) {
        if (seen.has(id) || ring.excludeGroupIds.includes(id))
          ctx.addIssue({
            code: 'custom',
            message:
              'A group may appear in only one ring and cannot also be excluded from that ring.',
          });
        seen.add(id);
      }
    for (const ring of rings)
      for (const id of ring.excludeGroupIds)
        if (seen.has(id))
          ctx.addIssue({
            code: 'custom',
            message:
              'Intune exclusions apply to the app, across rings. An excluded group cannot be included in any ring.',
          });
  });
export function nextRing(rollout, now) {
  if (rollout.status !== 'active') return null;
  const index = rollout.rings.findIndex((x) => x.status !== 'assigned');
  if (index < 0) return null;
  const ring = rollout.rings[index];
  const anchor = index === 0 ? rollout.createdAt : rollout.rings[index - 1].assignedAt;
  if (!anchor || now < Date.parse(anchor) + ring.delayHours * 3600000) return null;
  if (ring.requireApproval && !ring.approvedAt) return null;
  if (ring.status === 'error') return null;
  return index;
}
export function assignmentBody(groupId, ring, exclude = false, now = new Date(systemNow())) {
  const settings = {
    '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
    notifications: 'showAll',
  };
  // Availability counts from the stored assignment anchor; the deadline counts from availability, so retries write the same times.
  const availabilityDays = ring.intent === 'uninstall' ? 0 : ring.availabilityDays || 0,
    deadline = ring.intent === 'required' && ring.deadlineDays > 0,
    start = new Date(now.getTime() + availabilityDays * 86400000);
  if (deadline || availabilityDays)
    settings.installTimeSettings = {
      '@odata.type': '#microsoft.graph.mobileAppInstallTimeSettings',
      useLocalTime: !!ring.useLocalTime,
      startDateTime: start.toISOString(),
      ...(deadline
        ? {
            deadlineDateTime: new Date(
              start.getTime() + ring.deadlineDays * 86400000,
            ).toISOString(),
          }
        : {}),
    };
  const target =
    !exclude && ['allDevices', 'allUsers'].includes(ring.target)
      ? {
          '@odata.type':
            ring.target === 'allUsers'
              ? '#microsoft.graph.allLicensedUsersAssignmentTarget'
              : '#microsoft.graph.allDevicesAssignmentTarget',
        }
      : {
          '@odata.type': exclude
            ? '#microsoft.graph.exclusionGroupAssignmentTarget'
            : '#microsoft.graph.groupAssignmentTarget',
          groupId,
        };
  applyAssignmentControls(target, settings, ring, exclude);
  return {
    '@odata.type': '#microsoft.graph.mobileAppAssignment',
    intent: ring.intent,
    target,
    settings,
  };
}
