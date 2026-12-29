import { effectiveContext } from './installation-context.js';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { recipeSchema, settingsSchema, defaults } from './domain.js';
import { buildCatalogueSelectors } from '../powershell/BuildCatalogue.mjs';

export const canonical = (v) => JSON.stringify(sort(v));
function sort(v) {
  if (Array.isArray(v)) return v.map(sort);
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .filter((k) => v[k] !== undefined)
        .map((k) => [k, sort(v[k])]),
    );
  return v;
}
export const hash = (v) => createHash('sha256').update(canonical(v)).digest('hex');
export function recipeIdentity(r) {
  const source = r.source || 'evergreen',
    identity =
      source === 'custom'
        ? r.customSourceId || ''
        : source === 'vendor'
          ? canonical(r.vendorFeed)
          : source === 'github'
            ? JSON.stringify([
                r.githubRepository,
                r.githubChannel,
                r.githubTagPattern,
                r.githubAssetPattern,
                r.githubInstallerType,
                r.githubConnectionId || '',
              ])
            : source === 'manual'
              ? r.manualUrl || ''
              : source === 'winget'
                ? r.wingetId || ''
                : r.evergreenName || '';
  return hash([
    source,
    ['manual', 'github', 'vendor'].includes(source) ? identity : identity.toLowerCase(),
    r.architecture,
    r.filters || {},
    r.archiveInstaller || '',
    ...(effectiveContext(r) === 'user' ? ['user'] : []),
  ]);
}
export function updateMarkerId(recipe) {
  const bytes = createHash('sha256')
    .update('flytimp.update-marker.v1:' + recipeIdentity(recipe))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export function normalizeMarkerVersion(version) {
  return (String(version ?? '').replace(/[^A-Za-z0-9._+-]/g, '_') || '_').slice(0, 32);
}
export function existingRecipe(store, tenantId, recipe) {
  return store.all('recipe', tenantId).find(
    (r) =>
      recipeIdentity(r) === recipeIdentity(recipe) &&
      (recipe.profileName && recipe.profileName.normalize('NFKC').trim().toLowerCase() !== 'default'
        ? String(r.profileName || 'Default')
            .normalize('NFKC')
            .trim()
            .toLowerCase() === recipe.profileName.normalize('NFKC').trim().toLowerCase()
        : r.isDefaultProfile !== false),
  );
}
export const buildKeySourceFiles = [
  'powershell/Factory.Core.ps1',
  'powershell/BuildCatalogue.ps1',
  'powershell/BuildCatalogue.mjs',
  'public/build-updater-policy.js',
  'powershell/Architecture.ps1',
  'powershell/Msix.ps1',
  'powershell/Detection.ps1',
  'powershell/AutomaticUninstall.ps1',
  'powershell/Customization.ps1',
  'powershell/CodeSigning.ps1',
  'powershell/DesktopShortcuts.ps1',
  'powershell/ShortcutCleanup.ps1',
  'powershell/RunningAppPolicy.ps1',
  'powershell/RunningAppDiscovery.ps1',
  'powershell/RunningAppRollback.ps1',
  'powershell/UpdateResilience.ps1',
  'powershell/InstallerControls.ps1',
  'powershell/CustomSources.ps1',
  'powershell/Patch.ps1',
  'powershell/Branding.ps1',
  'catalog/desktop-shortcuts.json',
  'catalog/updater-policies.json',
  'powershell/InstallerLogging.ps1',
  'powershell/InstallationContext.ps1',
  'powershell/StaticInstallerChecks.ps1',
  'powershell/SignerTrust.ps1',
  'powershell/runtime-lock.json',
  'powershell/InstallerIcon.ps1',
  'catalog/registered-products.json',
  'catalog/installer-failure-signatures.json',
];

export const scopedBuildKeyVersion = 2;
class BuildKeySourceError extends Error {}
const catalogueFile = (name) => 'catalog/' + name;
/** @param {string | Buffer} content */
const parseCatalogue = (content) => JSON.parse(String(content).replace(/^\uFEFF/, ''));

// Reuse only within one synchronous assessment, never across requests or build operations.
export function buildKeyInputs(root) {
  const lock = join(root, 'runtime', 'runtime-lock.json');
  let runtime = existsSync(lock)
    ? JSON.parse(readFileSync(lock, 'utf8').replace(/^\uFEFF/, ''))
    : {};
  delete runtime.initializedAt;
  const sources = buildKeySourceFiles.map((f) => {
    const p = join(root, f);
    return existsSync(p) ? readFileSync(p) : '';
  });
  return { runtime, sources };
}
export function buildKey(root, payload, inputs = buildKeyInputs(root)) {
  // Company Portal details and hardware minimums are Intune app properties, read at publication; they never change package content.
  const { profileName, profileSettings, companyPortal, requirements, ...recipe } =
      recipeSchema.parse(payload.recipe),
    settings = settingsSchema.parse({ ...defaults, ...payload.settings }),
    r = payload.release;
  if (effectiveContext(recipe) === 'system') delete recipe.installContext;
  const { runtime, sources } = inputs;
  const facts = payload.installerFacts;
  const embedsProfile = recipe.requirementScript && recipe.updateResilience !== 'off';
  const raw = (file) => sources[buildKeySourceFiles.indexOf(file)] ?? '';
  if (facts) {
    if (!Array.isArray(facts.modules))
      throw new BuildKeySourceError('Missing installer module list');
    for (const module of facts.modules) {
      if (
        typeof module !== 'string' ||
        !module.endsWith('.ps1') ||
        !buildKeySourceFiles.includes(module)
      )
        throw new BuildKeySourceError('Unknown module in installer facts: ' + String(module));
    }
  }
  const selected = (name, context) => {
    const content = raw(catalogueFile(name));
    return content.length ? buildCatalogueSelectors[name](parseCatalogue(content), context) : null;
  };
  const scoped = facts && {
    'desktop-shortcuts.json': facts.desktopShortcut
      ? selected('desktop-shortcuts.json', { recipe, type: facts.type })
      : null,
    'updater-policies.json': facts.updaterPolicy
      ? selected('updater-policies.json', { recipe })
      : null,
    'registered-products.json': facts.registeredIdentities?.map((identities) =>
      selected('registered-products.json', { identities }),
    ),
    'installer-failure-signatures.json': facts.failureEngine
      ? selected('installer-failure-signatures.json', { engine: facts.failureEngine })
      : null,
  };
  const files = facts
    ? [
        ...new Set([
          'powershell/Factory.Core.ps1',
          'powershell/BuildCatalogue.ps1',
          'powershell/BuildCatalogue.mjs',
          'public/build-updater-policy.js',
          'powershell/runtime-lock.json',
          ...facts.modules,
        ]),
      ].sort()
    : buildKeySourceFiles;
  return hash({
    schema: facts ? scopedBuildKeyVersion : 'build-request-v1',
    recipe,
    ...(embedsProfile && payload.recipe.id ? { previousRemovalProfileId: payload.recipe.id } : {}),
    settings,
    release: {
      version: r.version,
      architecture: r.architecture,
      applicationArchitectures: r.applicationArchitectures,
      type: r.type,
      installerType: r.installerType,
      installArgs: r.installArgs,
      msiCustomInstallArgs: r.msiCustomInstallArgs,
      installArgsMode: r.installArgsProfile?.installArgsMode,
      upgradeBehavior: r.upgradeBehavior,
      installerSuccessCodes: r.installerSuccessCodes,
      expectedReturnCodes: r.expectedReturnCodes,
      productCode: r.productCode,
      uri: r.uri,
      sha256: r.sha256?.toUpperCase(),
      sourceFingerprint: r.sourceFingerprint,
      appsAndFeaturesEntries: r.appsAndFeaturesEntries,
      customSourceVersionId: r.customSourceVersionId,
    },
    runtime,
    installer: facts && {
      sha256: payload.installerSha256?.toUpperCase(),
      bytes: payload.installerBytes,
    },
    sources: Object.fromEntries(
      files.map((file) => {
        const bytes = raw(file);
        if (facts && bytes === '')
          throw new BuildKeySourceError('Missing module or build input: ' + file);
        return [file, createHash('sha256').update(bytes).digest('hex')];
      }),
    ),
    catalogue: scoped,
  });
}

/** Tells whether a package was tried. Some sources give another download address at every check, so
 * the address does not count; otherwise every check would build that package again. */
export const packageRequestKey = (root, payload, inputs) =>
  buildKey(root, { ...payload, release: { ...payload.release, uri: undefined } }, inputs);

/** A source digest or reviewed immutable asset ID binds recorded facts to the selected bytes. */
export function sameInstallerRelease(payload, build, requireVerified = false) {
  const release = payload.release,
    recorded = build.release;
  if (!release || !recorded) return false;
  const identity = (value) => [
    value.version,
    value.type,
    value.uri,
    value.sha256?.toUpperCase(),
    value.sourceFingerprint,
    value.customSourceVersionId,
    value.github?.asset?.size,
  ];
  if (hash(identity(release)) !== hash(identity(recorded))) return false;
  if (!requireVerified) return true;
  const actual = build.installerSha256?.toUpperCase();
  if (!/^[A-F0-9]{64}$/.test(actual || '')) return false;
  // Custom-source SHA256 is the immutable manifest fingerprint; GitHub without an advertised
  // digest identifies the asset by immutable ID, size and update timestamp.
  if (release.sha256) return actual === release.sha256.toUpperCase();
  return Boolean(
    payload.recipe.source === 'github' &&
    release.sourceFingerprint &&
    Number.isSafeInteger(release.github?.asset?.size) &&
    release.github.asset.size === build.installerBytes,
  );
}

/** Whether the source now offers another file under the version of this package. Without a published
 * digest the packaged one is the measured one; a custom source publishes the hash of its manifest. */
export function installerReplaced(release, build) {
  const packaged = build.release,
    offered = release.sha256?.toUpperCase(),
    known = packaged.sha256 || (!release.customSourceVersionId && build.installerSha256);
  return (
    (!!offered && !!known && offered !== known.toUpperCase()) ||
    // The same evidence decides later whether this GitHub release is already published.
    (['github', 'vendor'].includes(release.source) &&
      release.sourceFingerprint !== packaged.sourceFingerprint)
  );
}

export function currentBuildKey(root, payload, build, inputs = buildKeyInputs(root)) {
  if (!build?.installerFacts) return buildKey(root, payload, inputs);
  if (build.buildKeyVersion !== scopedBuildKeyVersion || !sameInstallerRelease(payload, build))
    return null;
  try {
    return buildKey(
      root,
      {
        ...payload,
        installerFacts: build.installerFacts,
        installerSha256: build.installerSha256,
        installerBytes: build.installerBytes,
      },
      inputs,
    );
  } catch (error) {
    // An older build can refer to a generator module retired by the current version.
    if (error instanceof BuildKeySourceError) return null;
    throw error;
  }
}

export function isCurrentBuild(root, payload, build, inputs = buildKeyInputs(root)) {
  return Boolean(
    build?.buildKey && currentBuildKey(root, payload, build, inputs) === build.buildKey,
  );
}
function reusablePackageFormat(release, build) {
  const expected = release?.expectedPackageFormat;
  if (!expected) return true;
  const actual =
    typeof build.msix?.isBundle === 'boolean'
      ? build.msix.isBundle
        ? 'bundle'
        : 'standalone'
      : build.packageFormat;
  return actual === expected;
}
export function isReusableBuild(root, payload, build, inputs = buildKeyInputs(root)) {
  return Boolean(
    build?.buildKeyVersion === scopedBuildKeyVersion &&
    build.installerFacts &&
    sameInstallerRelease(payload, build, true) &&
    reusablePackageFormat(payload.release, build) &&
    isCurrentBuild(root, payload, build, inputs),
  );
}
export async function fileHash(path) {
  const h = createHash('sha256');
  for await (const data of createReadStream(path)) h.update(data);
  return h.digest('hex').toUpperCase();
}
export async function validArtifact(build) {
  if (build.artifactsDeletedAt) return false;
  try {
    for (const [path, expected] of [
      [build.packagePath, build.packageSha256],
      [build.detectionPath, build.detectionSha256],
      [build.requirementPath, build.requirementSha256],
      [build.iconPath, build.iconSha256],
    ])
      if (!path || !expected || (await fileHash(path)) !== expected.toUpperCase()) return false;
    return true;
  } catch {
    return false;
  }
}
