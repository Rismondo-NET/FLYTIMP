// Shared by the API, worker and recipe editor. Presence checks cannot prove
// that vendor commands work; endpoint lifecycle testing remains separate.
const present = (value) => typeof value === 'string' && value.trim().length > 0;
const normalize = (value) =>
  ({ wix: 'msi', inno: 'exe', nullsoft: 'exe', burn: 'exe' })[String(value || '').toLowerCase()] ||
  String(value || '').toLowerCase();
/**
 * A URL can identify a bundle in catalogue metadata. Packaging checks the downloaded bytes.
 * @param {unknown} address
 */
export function packageBundleAddress(address) {
  try {
    return /\.(msix|appx)bundle$/i.test(new URL(String(address)).pathname);
  } catch {
    return false;
  }
}

/** @param {{type?: string, uri?: string, originalUri?: string, packageFormat?: string}} [variant] */
export function packageFormatOf(variant) {
  if (!['msix', 'appx'].includes(variant?.type?.toLowerCase())) return undefined;
  if (
    variant.packageFormat === 'bundle' ||
    variant.packageFormat === 'standalone' ||
    variant.packageFormat === 'unknown'
  )
    return variant.packageFormat;

  const address = variant.originalUri || variant.uri;
  if (packageBundleAddress(address)) return 'bundle';
  try {
    if (/\.(msix|appx)$/i.test(new URL(String(address)).pathname)) return 'standalone';
  } catch {
    // The address does not establish a package format.
  }
  return 'unknown';
}
/** @param {Partial<import('../types/wire.js').RecipeDto> & {customSourceType?: string, installerIconVerified?: boolean}} [recipe] @param {{type?: string, uri?: string, signature?: string, requiresStoreLicense?: boolean, bundleOnlyDependencies?: boolean, metadata?: Record<string, unknown>}} [release] */
export function recipePreflight(recipe = {}, release, pendingIconUpload = false) {
  // A patch profile is known to be one before its first discovery.
  const selected =
    release?.type ||
    (recipe.patch === true
      ? 'msp'
      : recipe.source === 'vendor'
        ? recipe.vendorFeed?.installerType
        : recipe.source === 'github'
          ? recipe.githubInstallerType
          : recipe.source === 'manual'
            ? recipe.manualType
            : recipe.source === 'winget'
              ? recipe.filters?.installerType
              : recipe.filters?.Type);
  const type = normalize(selected),
    issues = [];
  if (recipe.updateResilience !== undefined && recipe.updateResilience !== 'off')
    issues.push({
      field: 'updateResilience',
      message: 'Update resilience must be omitted or off.',
    });
  let installerType = type;
  if (type === 'zip') {
    const inner = String(recipe.archiveInstaller || '').match(/\.(msi|exe)$/i);
    if (!inner)
      issues.push({
        field: 'archiveInstaller',
        message: 'Choose the MSI or EXE inside the ZIP archive.',
      });
    installerType = inner?.[1].toLowerCase();
  }
  if (installerType === 'exe') {
    if (
      recipe.installMode !== 'automatic' &&
      !present(recipe.installArgs) &&
      !present(recipe.installScript)
    )
      issues.push({
        field: 'installArgs',
        message: 'Enter silent install arguments or an install script.',
      });
    if (!present(recipe.uninstallScript)) {
      if (recipe.uninstallMode === 'installer' && !present(recipe.uninstallArgs))
        issues.push({
          field: 'uninstallArgs',
          message: 'Enter the packaged installer’s documented silent removal arguments.',
        });
      else if (
        recipe.uninstallMode === 'automatic' &&
        !(present(recipe.name) && present(recipe.publisher))
      )
        issues.push({
          field: 'name',
          message: 'Automatic removal needs the exact installed application name and publisher.',
        });
      else if (recipe.uninstallMode === 'executable' && !present(recipe.uninstallFile))
        issues.push({
          field: 'uninstallFile',
          message: 'Enter the installed uninstall executable path.',
        });
      else if (recipe.uninstallMode === 'registry' && !present(recipe.uninstallRegistryKey))
        issues.push({
          field: 'uninstallRegistryKey',
          message: 'Enter the quiet uninstall registry key.',
        });
      else if (
        !recipe.uninstallMode &&
        !present(recipe.uninstallFile) &&
        !present(recipe.uninstallRegistryKey)
      )
        issues.push({
          field: 'uninstallFile',
          message:
            'Enter an uninstall executable, quiet uninstall registry key or uninstall script.',
        });
    }
    if (recipe.detectionMode === 'custom') {
      if (!present(recipe.detectionScript))
        issues.push({ field: 'detectionScript', message: 'Enter the custom detection script.' });
    } else if (
      !(recipe.uninstallMode && present(recipe.name) && present(recipe.publisher)) &&
      !present(recipe.detectionRegistryKey) &&
      !(present(recipe.detectionPath) && present(recipe.detectionFile))
    )
      issues.push({
        field: 'detectionPath',
        message: 'Enter a detection folder and filename, or a version registry key.',
      });
  }
  const iconType = type || (recipe.source === 'custom' && recipe.customSourceType);
  const uploadedIcon = pendingIconUpload || present(recipe.iconBase64);
  if (recipe.iconSource === 'installer' && iconType === 'script')
    issues.push({
      field: 'iconSource',
      message: 'A script has no installer icon. Select PNG URL / upload and supply a PNG.',
    });
  else if (recipe.iconSource === 'installer' && iconType === 'msp' && !uploadedIcon)
    issues.push({
      field: 'iconUrl',
      message:
        'A patch has no icon of its own. Select PNG URL / upload and enter an HTTPS PNG URL, or upload a PNG.',
    });
  else if (
    recipe.source === 'custom' &&
    recipe.installerIconVerified === false &&
    !uploadedIcon &&
    (recipe.iconSource === 'installer' || !recipe.iconUrl?.startsWith('https://'))
  )
    issues.push({
      field: recipe.iconSource === 'installer' ? 'iconSource' : 'iconUrl',
      message:
        'No usable installer icon was found. Select PNG URL / upload and enter an HTTPS PNG URL or upload a PNG.',
    });
  else if (recipe.iconSource === 'url' && !uploadedIcon && !recipe.iconUrl?.startsWith('https://'))
    issues.push({
      field: 'iconUrl',
      message: ['script', 'msp'].includes(iconType)
        ? 'Enter an HTTPS PNG URL or upload a PNG for the application icon.'
        : 'Enter an HTTPS PNG URL or upload a PNG. If the installer has an embedded icon, select Extract from installer.',
    });
  if (type === 'msp') {
    if (recipe.detectionMode === 'custom' && !present(recipe.detectionScript))
      issues.push({ field: 'detectionScript', message: 'Enter the custom detection script.' });
    if (recipe.detectionMode === 'custom' && !present(recipe.requirementScript))
      issues.push({
        field: 'requirementScript',
        message:
          'A patch is published as an update-only app, so custom detection needs a custom update requirement script as well.',
      });
  }
  let code;
  if (recipe.installContext === 'user') {
    const reason = ['msp', 'script'].includes(type)
      ? 'MSP and script-only packages require All users (SYSTEM).'
      : ['msix', 'appx'].includes(type)
        ? recipe.requireSignature === false || release?.signature === 'NotSigned'
          ? 'Current-user MSIX/APPX requires a signed package.'
          : release?.requiresStoreLicense ||
              String(release?.metadata?.RequiresStoreLicense).toLowerCase() === 'true'
            ? 'Current-user MSIX/APPX cannot use a separate Store license.'
            : release?.bundleOnlyDependencies ||
                String(release?.metadata?.BundleOnlyDependencies).toLowerCase() === 'true'
              ? 'Current-user MSIX/APPX requires standalone dependency packages; bundle-only dependencies are unsupported.'
              : ''
        : '';
    if (reason) {
      issues.push({ field: 'installContext', message: reason });
      code = 'USER_CONTEXT_UNSUPPORTED_OPTION';
    }
  }
  return {
    ...(code ? { code } : {}),
    type: type || null,
    installerType: installerType || null,
    issues,
    ready: ['exe', 'msi', 'zip', 'script', 'msix', 'appx', 'msp'].includes(type) && !issues.length,
  };
}

const selection = (r) =>
  JSON.stringify([
    r.source,
    r.evergreenName || '',
    r.wingetId || '',
    r.architecture,
    r.manualUrl || '',
    r.manualVersion || '',
    r.manualType || '',
    ...(r.source === 'vendor' ? [r.vendorFeed] : []),
    ...(r.source === 'github'
      ? [
          r.githubRepository,
          r.githubChannel,
          r.githubTagPattern,
          r.githubAssetPattern,
          r.githubInstallerType,
          r.githubConnectionId,
        ]
      : []),
    Object.entries(r.filters || {}).sort(([a], [b]) => a.localeCompare(b)),
  ]);
// Optional recipe fields the editor sends as null when they are empty, so a save removes the stored value.
// test/recipe-clearing.test.js keeps this list equal to the optional fields of the server's save schema.
export const clearableRecipeFields = [
  'githubRepository',
  'githubChannel',
  'githubTagPattern',
  'githubAssetPattern',
  'githubInstallerType',
  'githubConnectionId',
  'wingetId',
  'iconBase64',
  'detectionRegistryKey',
  'uninstallRegistryKey',
  'manualUrl',
  'manualVersion',
  'manualSha256',
  'msixDependencies',
  'archiveInstaller',
  'installArgsMode',
  'upgradeBehaviorOverride',
  'failedUpdateDays',
];

// Keep these in step with recipeSchema and buildKey in server/reuse.js. The editor
// compares what it will save, including the effective package settings of this profile.
export const recipeBuildFields = [
  'vendorFeed',
  'installArgsMode',
  'upgradeBehaviorOverride',
  'failedUpdateDays',
  'githubRepository',
  'githubChannel',
  'githubTagPattern',
  'githubAssetPattern',
  'githubInstallerType',
  'githubConnectionId',
  'installContext',
  'updateResilience',
  'runningApp',
  'runningAppDefault',
  'customSourceId',
  'customSourceVersionId',
  'installerPolicy',
  'updaterControl',
  'updaterPolicyId',
  'updaterActions',
  'suppressDesktopShortcut',
  'desktopShortcutMSIArgs',
  'desktopShortcutEXEArgs',
  'desktopShortcutTargets',
  'detectionMode',
  'detectionScript',
  'requirementScript',
  'preInstallScript',
  'postInstallScript',
  'preUninstallScript',
  'postUninstallScript',
  'preRepairScript',
  'postRepairScript',
  'installScript',
  'uninstallScript',
  'repairScript',
  'name',
  'publisher',
  'evergreenName',
  'source',
  'wingetId',
  'architecture',
  'installerArchitecture',
  'filters',
  'allowedHosts',
  'downloadPolicy',
  'iconUrl',
  'iconSource',
  'iconBase64',
  'installArgs',
  'uninstallFile',
  'uninstallArgs',
  'uninstallMode',
  'installMode',
  'detectionPath',
  'detectionFile',
  'detectionRegistryKey',
  'uninstallRegistryKey',
  'signerPattern',
  'signerIssuer',
  'requireSignature',
  'manualUrl',
  'manualVersion',
  'manualSha256',
  'manualType',
  'msixDependencies',
  'patch',
  'archiveInstaller',
];
export function recipeBuildInputSnapshot(recipe, customerSettings, runningAppMode) {
  const data = Object.fromEntries(recipeBuildFields.map((key) => [key, recipe[key]]));
  if (data.installContext !== 'user') delete data.installContext;
  if (typeof data.signerIssuer === 'string') data.signerIssuer = data.signerIssuer.trim();
  if (typeof data.githubRepository === 'string')
    data.githubRepository = data.githubRepository
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\/$/, '')
      .replace(/\.git$/, '')
      .toLowerCase();
  const settings = { ...customerSettings, ...recipe.profileSettings };
  // The build replaces dormant rules with the same customer default for both snapshots.
  if (
    !data.installContext &&
    !data.runningApp?.enabled &&
    data.runningAppDefault !== 'off' &&
    runningAppMode !== 'off'
  ) {
    data.runningApp = null;
    if (['prompt', 'prompt-close'].includes(runningAppMode) && settings.deployMode === 'Silent')
      settings.deployMode = 'Auto';
  }
  return JSON.stringify([data, settings], (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value,
  );
}
export function bindRecipePreflight(form, base, release, signal) {
  const output = /** @type {HTMLElement} */ (form.querySelector('#recipe-preflight'));
  const iconFile = /** @type {HTMLInputElement | null} */ (form.querySelector('#icon-file'));
  function update() {
    let check;
    try {
      const recipe = {
        ...base,
        .../** @type {import('../types/wire.js').JsonObject} */ (
          /** @type {unknown} */ (Object.fromEntries(new FormData(form)))
        ),
      };
      const resilience = /** @type {HTMLInputElement | null | undefined} */ (
        form.elements?.namedItem('updateResilience')
      );
      if (resilience) {
        if (resilience.checked) delete recipe.updateResilience;
        else recipe.updateResilience = 'off';
      }
      // Removing the uploaded icon is a form choice; the stored icon is not a form field.
      if (recipe.removeIcon) delete recipe.iconBase64;
      delete recipe.removeIcon;
      recipe.filters = JSON.parse(recipe.filters || '{}');
      const upload = iconFile?.files?.[0];
      check = recipePreflight(
        recipe,
        selection(recipe) === selection(base) ? release : undefined,
        !!upload,
      );
      if (upload?.size > 1048576)
        check.issues.push({ field: 'iconFile', message: 'Icon must be no larger than 1 MB.' });
    } catch {
      check = {
        issues: [{ field: 'filters', message: 'Enter valid JSON for the source filters.' }],
      };
    }
    for (const [field, input] of [
      ['iconSource', form.querySelector('[name="iconSource"]')],
      ['iconUrl', form.querySelector('[name="iconUrl"]')],
      ['iconFile', iconFile],
    ]) {
      input?.setCustomValidity?.(
        check.issues.find((issue) => issue.field === field)?.message || '',
      );
    }
    output.replaceChildren();
    if (check.issues.length) {
      const lead = document.createElement('strong');
      lead.textContent = 'Complete these settings before saving:';
      output.append(lead);
      const list = document.createElement('ul');
      for (const issue of check.issues) {
        const item = document.createElement('li');
        item.textContent = issue.message;
        list.append(item);
      }
      output.append(list);
    } else
      output.textContent = check.type
        ? 'Required packaging settings are present. Installation and removal still need endpoint validation.'
        : 'The installer type will be checked during source discovery. Building is blocked if required settings are missing.';
    return check;
  }
  form.addEventListener('input', update, { signal });
  form.addEventListener('change', update, { signal });
  form.addEventListener(
    'submit',
    (event) => {
      if (update().issues.length) {
        event.preventDefault();
        event.stopImmediatePropagation();
        output.focus();
      }
    },
    { signal },
  );
  update();
  return update;
}
export { matchUpdaterPolicy } from './build-updater-policy.js';
export function assertRecipePreflight(recipe, release) {
  const check = recipePreflight(recipe, release);
  if (check.issues.length)
    throw Object.assign(
      new Error('Recipe needs configuration: ' + check.issues.map((i) => i.message).join(' ')),
      { status: 422, code: check.code || 'RECIPE_INCOMPLETE', issues: check.issues },
    );
  return check;
}
