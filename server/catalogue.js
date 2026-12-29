import { assertDiscoveryReady } from './winget-check.js';
import { systemNow } from './clock.js';
import {
  readFileSync,
  existsSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
} from 'node:fs';
import { join, basename } from 'node:path';
import { isScalar, parseDocument } from 'yaml';
import { bridge } from './bridge.js';
import { wingetIndex } from '../tools/index-catalogue.mjs';
import { proposedSignerPattern } from './signer-trust.js';
import { effectiveContext, sourceScope, compatibility } from './installation-context.js';
import { discoveryEvidence, recordSourceIssue, resolveSourceIssue } from './source-issues.js';
import { hash, sameInstallerRelease } from './reuse.js';
import { UpstreamClient } from './upstream.js';
import { SourceFailureError } from './source-failures.js';
import { loadEvergreenRenames } from './evergreen-renames.js';
import { packageFormatOf } from '../public/recipe-validation.js';
import { discoveryKey } from './domain.js';

const read = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const registeredProducts = read(new URL('../catalog/registered-products.json', import.meta.url));
const providerKey = (entry) => entry.provider + ':' + entry.id;

// Every load reads the name, website and publisher of each runtime manifest. Opening several
// hundred files dominates the load, so the three values are kept per file for as long as the
// file is the same one: same identity, size, creation and modification time. A file written
// in the last few seconds is never kept, because a second write of the same size could carry
// the same timestamp. A kept file that later becomes unreadable still yields its known values.
const manifestSettleMs = 5000;
const manifestFacts = new Map();
// File times are wall-clock times, so the age of a file is measured against the system clock
// and never against the injected business clock.
function manifestFact(file, fileClock = systemNow) {
  const s = statSync(file, { bigint: true }),
    stamp = [s.ino, s.size, s.birthtimeNs, s.mtimeNs].join(':'),
    known = manifestFacts.get(file);
  if (known?.stamp === stamp) return known.fact;
  const m = read(file),
    fact = Object.freeze({ name: m.Name, source: m.Source, publisher: m.Publisher });
  if (Math.abs(fileClock() - Number(s.mtimeMs)) < manifestSettleMs) {
    manifestFacts.delete(file);
    return fact;
  }
  if (manifestFacts.size >= 5000) manifestFacts.clear();
  manifestFacts.set(file, { stamp, fact });
  return fact;
}
// The first item wins, as a linear search from the start would find it.
const firstBy = (items, key) => {
  const map = new Map();
  for (const item of items) if (!map.has(key(item))) map.set(key(item), item);
  return map;
};

function catalogueProductGroups(entries, reviewedProfiles) {
  const groups = new Map(),
    byId = new Map(entries.map((entry) => [providerKey(entry), entry])),
    byNormalizedId = new Map(),
    aliases = new Map();
  for (const entry of entries) {
    const normalized = entry.id.replaceAll('.', '').toLowerCase();
    const matches = byNormalizedId.get(normalized) || [];
    matches.push(entry);
    byNormalizedId.set(normalized, matches);
  }
  for (const profile of reviewedProfiles) {
    const keys = [...new Set(profile.matches.map(({ source, id }) => source + ':' + id))];
    if (keys.length !== 2 || !keys.every((key) => byId.has(key))) continue;
    const [a, b] = keys.map((key) => byId.get(key));
    if (a.provider === b.provider) continue;
    for (const [entry, other] of [
      [a, b],
      [b, a],
    ]) {
      const options = aliases.get(entry) || new Set();
      options.add(other);
      aliases.set(entry, options);
    }
  }
  const pair = (a, b) => {
    const variants = a.provider === 'evergreen' ? [a, b] : [b, a];
    for (const entry of variants) groups.set(entry, variants);
  };
  for (const [entry, options] of aliases) {
    const [other] = options;
    if (options.size === 1 && aliases.get(other)?.size === 1) pair(entry, other);
  }
  // Dots separate the components of a WinGet package ID. Only an unambiguous full-ID
  // match can pair two otherwise unmapped definitions. Display names are never identities.
  for (const matches of byNormalizedId.values()) {
    const [a, b] = matches;
    if (matches.length === 2 && a.provider !== b.provider && !aliases.has(a) && !aliases.has(b))
      pair(a, b);
  }
  return [...new Set(entries.map((entry) => groups.get(entry) || [entry]))];
}
function installedArchitectures(manifest, variant) {
  const profile = registeredProducts.find(
    (p) =>
      p.installer?.wingetId === manifest.PackageIdentifier && p.registryKey === variant.productCode,
  );
  if (!profile) return variant;
  if (!URL.canParse(variant.uri)) return variant;
  const rule = profile.installer,
    url = new URL(variant.uri);
  if (
    variant.installerType !== rule.type ||
    !rule.sourceArchitectures.includes(variant.architecture) ||
    url.protocol !== 'https:' ||
    url.hostname !== rule.host ||
    url.username ||
    url.password ||
    url.search ||
    !new RegExp(rule.pathPattern).test(url.pathname)
  )
    return variant;
  return { ...variant, applicationArchitectures: rule.applicationArchitectures };
}
/**
 * Re-applies the reviewed installer rule of the CURRENT catalogue to a release that was discovered
 * earlier. The rule decides which architectures the installed application has, and detection is
 * generated from it, so a catalogue change must reach a rebuild of a stored release and the
 * comparison of published content without waiting for the next source check.
 * @param {{ source?: string, wingetId?: string } | null | undefined} recipe
 * @param {any} release
 * @param {string} [fallbackSha256]
 */
export function applyInstallerRule(recipe, release, fallbackSha256) {
  if (!release || recipe?.source !== 'winget') return release;
  let variant;
  try {
    variant = normalizeWinget({
      PackageIdentifier: recipe.wingetId,
      PackageVersion: release.version,
      Installers: [
        {
          Architecture: release.sourceArchitecture || release.architecture,
          InstallerType: release.installerType,
          InstallerUrl: release.uri,
          InstallerSha256: release.sha256 || fallbackSha256,
          ProductCode: release.productCode,
        },
      ],
    })[0];
  } catch {
    return release;
  }
  if (!variant) return release;
  const { applicationArchitectures: stored, ...rest } = release;
  return variant.applicationArchitectures
    ? { ...rest, applicationArchitectures: variant.applicationArchitectures }
    : rest;
}
const fail = (message) => {
  throw new SourceFailureError(message, { code: 'SOURCE_CONFIGURATION' });
};
const rank = (type) =>
  ({ msix: 1, appx: 1, msi: 0, wix: 0, exe: 1, inno: 1, nullsoft: 1, burn: 1, zip: 2 })[type] ?? 9;
const safeArchiveInstaller = (path) =>
  typeof path === 'string' && /^(?![\\/])(?!.*\.\.)[^:\r\n]*\.(msi|exe)$/i.test(path);
const bundleRank = (variant) =>
  ({ standalone: 0, bundle: 1, unknown: 2 })[packageFormatOf(variant)] ?? 0;
const formatFields = (variant) => {
  const packageFormat = packageFormatOf(variant);
  return packageFormat ? { packageFormat } : {};
};
const isAppx = (type) => ['msix', 'appx'].includes(type);

function latestPublishedInstaller(store, recipe) {
  if (!store || !recipe.id || !recipe.tenantId) return { publication: undefined, build: undefined };
  const publication = store
    .all('publication', recipe.tenantId)
    .filter((p) => p.recipeId === recipe.id && p.appId && !p.obsoleteCopy)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];
  return {
    publication,
    build: publication?.buildId
      ? store.get('build', publication.buildId, recipe.tenantId)
      : undefined,
  };
}

function recordedPackageFormat(build) {
  if (!isAppx(build?.release?.type)) return undefined;
  if (typeof build.msix?.isBundle === 'boolean')
    return build.msix.isBundle ? 'bundle' : 'standalone';
  return ['bundle', 'standalone'].includes(build.packageFormat) ? build.packageFormat : undefined;
}

function publishedBuildFormat(build) {
  // Published MSIX and APPX packages without format evidence predate bundle support.
  return recordedPackageFormat(build) || (isAppx(build?.release?.type) ? 'standalone' : undefined);
}

const knownPackageFormat = (value) =>
  value === 'bundle' || value === 'standalone' ? value : undefined;
const knownReleasePackageFormat = (release) =>
  typeof release?.type === 'string' ? knownPackageFormat(packageFormatOf(release)) : undefined;

function publicationPackageFormat({ publication, build }) {
  if (!publication || publication.buildId) return publishedBuildFormat(build);
  return knownPackageFormat(
    publication.packageFormat ?? knownReleasePackageFormat(publication.release),
  );
}

export function settleImportedPackageFormats(store) {
  const migration = 'imported-appx-package-format-v1';
  if (store.get('migration', migration)) return;
  store.transaction(() => {
    if (store.get('migration', migration)) return;
    for (const publication of store.all('publication')) {
      const { tenantId, recipeId, buildId, packageFormat, version } = publication;
      if (!tenantId || !recipeId || buildId || packageFormat != null) continue;
      const snapshot = knownReleasePackageFormat(publication.release);
      const cached = snapshot ? null : store.get('release', `${tenantId}:${recipeId}`, tenantId);
      const format =
        snapshot ||
        (version && cached?.version === version ? knownReleasePackageFormat(cached) : undefined);
      if (!format) continue;
      store.put('publication', { ...publication, packageFormat: format });
      store.audit('system', tenantId, 'publication.package-format.settled', {
        publicationId: publication.id,
        recipeId,
        packageFormat: format,
      });
    }
    store.put('migration', { id: migration, completed: true });
  });
}

export function publishedPackageFormat(store, recipe) {
  return publicationPackageFormat(latestPublishedInstaller(store, recipe));
}

export const packageFormatChangedCode = 'PACKAGE_FORMAT_CHANGED';

function formatDecision(recipe, candidate, message) {
  const format = packageFormatOf(candidate);
  const address = candidate?.originalUri || candidate?.uri;
  const details = candidate
    ? {
        replacementType: candidate.type,
        ...(format ? { replacementFormat: format } : {}),
        ...(typeof address === 'string' && address.length <= 1024
          ? { replacementUri: address }
          : {}),
      }
    : undefined;
  const offered =
    format === 'bundle'
      ? 'a bundle'
      : format === 'standalone'
        ? 'a standalone package'
        : 'a different installer';
  return new SourceFailureError(
    message ||
      `This application now only offers ${offered}. Create a new application profile from that installer, then remove this one.`,
    {
      code: packageFormatChangedCode,
      status: 409,
      details,
      sourceEvidence: discoveryEvidence(recipe, candidate?.version, candidate ? [candidate] : []),
    },
  );
}

function storedPackageRecipe(store, recipe) {
  const saved = recipe.tenantId && recipe.id && store?.get('recipe', recipe.id, recipe.tenantId);
  return saved && saved.id === recipe.id ? saved : recipe;
}

function packageFormatBinding(store, recipe, candidate, building = false) {
  if (!isAppx(candidate?.type)) return undefined;
  const explicit = recipe.filters?.packageFormat;
  const published = latestPublishedInstaller(store, recipe);
  const previous = publicationPackageFormat(published);
  if (explicit && previous && explicit !== previous)
    throw formatDecision(
      recipe,
      {
        type: candidate.type,
        packageFormat: explicit,
        ...(candidate && packageFormatOf(candidate) === explicit
          ? { uri: candidate.originalUri || candidate.uri }
          : {}),
      },
      `The saved ${explicit} package format conflicts with this profile’s published ${previous} format. Create a new application profile to use the ${explicit} installer, then remove this one.`,
    );
  if (explicit || previous) return explicit || previous;
  if (building && published.publication?.buildId && !published.build?.release?.type)
    throw formatDecision(
      recipe,
      candidate,
      'The published package format is unavailable. Create a new application profile from the installer, then remove this one.',
    );
}

export function bindBuildPackageFormat(store, tenantId, payload) {
  if (!payload.release) return payload;
  if (!isAppx(payload.release.type) && payload.release.expectedPackageFormat === undefined)
    return payload;
  const recipe = storedPackageRecipe(store, {
    ...payload.recipe,
    id: payload.recipeId || payload.recipe.id,
    tenantId,
  });
  const expectedPackageFormat = packageFormatBinding(store, recipe, payload.release, true);
  if (payload.release.expectedPackageFormat === expectedPackageFormat) return payload;
  return { ...payload, release: { ...payload.release, expectedPackageFormat } };
}

export function buildMatchesPackageFormat(release, build) {
  const expected = release?.expectedPackageFormat;
  if (!expected && !isAppx(build?.release?.type)) return true;
  const recorded = recordedPackageFormat(build);
  return !!recorded && (!expected || expected === recorded);
}

function assertArtifactPackageFormat(recipe, build, expected) {
  if (buildMatchesPackageFormat({ expectedPackageFormat: expected }, build)) return;
  const recorded = recordedPackageFormat(build);
  const candidate = { ...build.release, packageFormat: recorded || 'unknown' };
  const message =
    !recorded && isAppx(build.release?.type)
      ? 'The package has no verified format. Rebuild the package to inspect its installer before continuing.'
      : undefined;
  throw formatDecision(recipe, candidate, message);
}

export function assertPublishPackageFormat(store, tenantId, build) {
  const recipe = storedPackageRecipe(store, { ...build.recipe, id: build.recipeId, tenantId });
  const expected = packageFormatBinding(store, recipe, build.release, true);
  assertArtifactPackageFormat(recipe, build, expected);
}

export function assertReplacementPackageFormat(recipe, build, previous) {
  // Imported publications without a retained installer cannot establish an MSIX/APPX replacement target.
  if (!previous?.release?.type && isAppx(build.release?.type))
    throw formatDecision(
      recipe,
      { ...build.release, packageFormat: recordedPackageFormat(build) || 'unknown' },
      'The target publication’s package format is unavailable. Create a new application profile from the installer, then remove this one.',
    );
  const expected = publishedBuildFormat(previous);
  if (!expected && isAppx(build.release?.type))
    throw formatDecision(recipe, {
      ...build.release,
      packageFormat: recordedPackageFormat(build) || 'unknown',
    });
  assertArtifactPackageFormat(recipe, build, expected);
  if (isAppx(build.release?.type) && recipe.filters?.packageFormat)
    assertArtifactPackageFormat(recipe, build, recipe.filters.packageFormat);
}

export function recordPackageFormatDecision(store, job, error) {
  if (error.code !== packageFormatChangedCode) return undefined;
  if (job.sourceIssueId) return {};
  const recipe = store.get('recipe', job.payload.recipeId, job.tenantId);
  if (!recipe) return {};
  const release = job.payload.release;
  // The PowerShell bridge reports a mismatch only after inspecting the opposite format.
  const expected = release?.expectedPackageFormat || recipe.filters?.packageFormat;
  const failure =
    error.sourceEvidence || !expected || !release
      ? error
      : formatDecision(
          recipe,
          { ...release, packageFormat: expected === 'bundle' ? 'standalone' : 'bundle' },
          error.message,
        );
  if (failure !== error && job.kind === 'build')
    failure.details = { ...failure.details, packageFormatInspected: true };
  if (failure.details && !error.details) error.details = failure.details;
  const recorded = recordSourceIssue(store, job.tenantId, recipe.id, failure, {
    job,
    exhausted: true,
  });
  return recorded
    ? {
        sourceIssueId: recorded.issue.id,
        sourceIssueFingerprint: recorded.issue.fingerprint,
        sourceIssueCountedFingerprint: recorded.issue.fingerprint,
      }
    : {};
}

export function settlePackageFormatDecision(store, build) {
  const issue = store.get('sourceIssue', `${build.tenantId}:${build.recipeId}`, build.tenantId);
  if (
    issue?.code !== packageFormatChangedCode ||
    !build.release?.expectedPackageFormat ||
    !buildMatchesPackageFormat(build.release, build)
  )
    return;
  const release = store.get('release', issue.id, build.tenantId);
  if (release && sameInstallerRelease({ release }, build))
    resolveSourceIssue(store, build.tenantId, build.recipeId, { packageFormatChecked: true });
}

function matchesPackageFormat(variant, expected) {
  if (!isAppx(variant.type)) return true;
  const format = packageFormatOf(variant);
  return !expected || format === expected || format === 'unknown';
}

function preferPackageFormat(variants) {
  const first = variants[0];
  if (!first || !['msix', 'appx'].includes(first.type)) return first;
  return (
    variants.find(
      (variant) =>
        variant.type === first.type &&
        normalizeArchitecture(variant.sourceArchitecture ?? variant.architecture) ===
          normalizeArchitecture(first.sourceArchitecture ?? first.architecture) &&
        variant.version === first.version &&
        packageFormatOf(variant) === 'standalone',
    ) || first
  );
}
function evergreenArchive(variant, archiveInstaller) {
  if (variant.type !== 'zip') return variant;
  const known = safeArchiveInstaller(archiveInstaller);
  return {
    ...variant,
    // A reviewed path makes the archive usable; it never overrides the format and architecture checks.
    supported: variant.supported !== false && known,
    archiveInstaller: known ? archiveInstaller : undefined,
    unsupportedReason: known ? undefined : 'Archive contents are not described by this source',
  };
}
// Prefer single packages when installer ranks tie, then keep the legacy scope preference.
// Archives rank by their own type, after direct installers, so a nested installer never displaces one.
const preferLegacyScope = (scope) => (a, b) =>
  rank(a.type) - rank(b.type) ||
  bundleRank(a) - bundleRank(b) ||
  Number(sourceScope(b) === scope) - Number(sourceScope(a) === scope);
// The settings of a new profile that depend on the installer it starts with. Approved hosts are not
// among them: discovery can prefer the recommended installer over the chosen one, so both stay.
const installerSettings = [
  'requireSignature',
  'signerPattern',
  'iconSource',
  'detectionRegistryKey',
  'filters',
];
/** The build runs an EXE only with silent arguments of the profile or its source, or with a script. */
function hasSilentCommand(recipe, variant) {
  const file = variant.type === 'zip' ? variant.archiveInstaller : '.' + variant.type;
  if (!/\.exe$/i.test(file) || recipe.installScript?.trim()) return true;
  const { installArgsMode, installArgs } = resolveInstallArguments(recipe);
  return !!String((installArgsMode === 'source' ? variant.installArgs : installArgs) || '').trim();
}
const enrichmentFields = ({
  installArgs,
  msiCustomInstallArgs,
  installerType,
  productCode,
  appsAndFeaturesEntries,
  upgradeBehavior,
  upgradeBlocker,
  installerSuccessCodes,
  expectedReturnCodes,
  dependencies,
  readinessWarnings,
}) => ({
  installArgs,
  msiCustomInstallArgs,
  installerType,
  productCode,
  appsAndFeaturesEntries,
  upgradeBehavior,
  upgradeBlocker,
  installerSuccessCodes,
  expectedReturnCodes,
  dependencies,
  readinessWarnings,
});

/** Resolve legacy settings only against release metadata recorded when the profile was saved. */
export function resolveInstallArguments(recipe, historicalRelease) {
  const saved = String(recipe.installArgs || '');
  const installArgsMode =
    recipe.installArgsMode ||
    (!saved.trim() || saved === historicalRelease?.installArgs ? 'source' : 'override');
  return {
    installArgsMode,
    installArgs: installArgsMode === 'source' ? '' : saved,
    installArgsNeedsReview: !recipe.installArgsMode && installArgsMode === 'override',
  };
}

/** Require successful publication evidence for this customer and the exact saved recipe revision. */
export function historicalInstallArgumentsRelease(
  recipe,
  publications,
  getBuild = (pub) => pub.build,
) {
  if (recipe.installArgsMode || !recipe.installArgs?.trim() || !recipe.updatedAt || !recipe.id)
    return;
  const candidates = publications.flatMap((pub) => {
    if (pub.recipeId !== recipe.id || pub.tenantId !== recipe.tenantId || !pub.appId) return [];
    const build = getBuild(pub);
    return build?.recipe?.updatedAt === recipe.updatedAt &&
      build.recipeId === recipe.id &&
      build.tenantId === recipe.tenantId &&
      discoveryKey(build.recipe) === discoveryKey(recipe) &&
      build.recipe.installArgs === recipe.installArgs &&
      typeof build.release?.installArgs === 'string'
      ? [build.release]
      : [];
  });
  if (
    candidates.length &&
    candidates.every((release) => release.installArgs === candidates[0].installArgs)
  )
    return candidates[0];
}
// Publishers add and drop the installer locale between manifest revisions. A saved locale cannot
// choose between installers when none of them declares one. It still excludes another language.
const localeUndeclared = (variants) => variants.every((v) => !v.metadata?.locale);
// WiX produces Windows Installer packages, and manifests use both names for the same file.
const windowsInstallerTypes = ['msi', 'wix'];
// Installer-family review preserves every filter unrelated to the family and its scope.
export const matchesInstallerFamilyFilters = (filters, variant, variants) =>
  Object.entries(filters || {}).every(
    ([key, value]) =>
      ['installerType', 'scope', 'packageFormat'].includes(key) ||
      String(variant.metadata?.[key] ?? '') === value ||
      (key === 'locale' && localeUndeclared(variants)),
  );

/**
 * @param {(variant: any) => string} [otherReason]
 * @param {(variant: any) => boolean} [canSwitch]
 * @param {(variant: any) => {key: string, expected: any, actual: any}[]} [mismatches]
 */
function noCompatibleVariant(
  variants,
  context,
  otherReason = () => '',
  canSwitch = () => false,
  mismatches = () => [],
) {
  const alternatives = variants
    .filter((v) => v.supported !== false && compatibility(v, context).compatible && canSwitch(v))
    .slice(0, 6);
  const familyKeys = new Map(alternatives.map((v) => [v, hash(v)]));
  const rejected = variants.map(
    (v) =>
      `${String(v.type || 'installer').toUpperCase()} (scope ${sourceScope(v)}): ${compatibility(v, context).compatible ? otherReason(v) || compatibility(v, context).reason : compatibility(v, context).reason}`,
  );
  const [alternate] = alternatives;
  const hint = alternate
    ? ` A ${sourceScope(alternate)} ${alternate.type.toUpperCase()} is available. Review a switch of this profile's installer family.`
    : '';
  return Object.assign(
    new SourceFailureError(
      `No ${context === 'system' ? 'machine' : 'user'}-compatible installer variant: ${rejected.join('; ') || 'the source returned no candidates'}.${hint}`,
      { code: 'NO_COMPATIBLE_VARIANT', candidateCount: variants.length },
    ),
    {
      status: 409,
      code: 'NO_COMPATIBLE_VARIANT',
      details: {
        rejectedVariants: variants.map((v) => {
          const fits = compatibility(v, context);
          const differences = mismatches(v);
          if (!fits.compatible)
            differences.unshift({
              key: 'installContext',
              expected: context,
              actual: sourceScope(v),
            });
          return {
            type: v.type,
            ...formatFields(v),
            scope: sourceScope(v),
            architecture: v.architecture,
            reason: fits.compatible ? otherReason(v) || fits.reason : fits.reason,
            mismatches: differences,
            ...(v.supported === false ? { unsupported: true } : {}),
            ...(familyKeys.has(v) ? { familyKey: familyKeys.get(v) } : {}),
          };
        }),
        alternatives: alternatives.map((v) => ({
          key: familyKeys.get(v),
          type: v.type,
          installerType: v.installerType || v.type,
          scope: sourceScope(v),
        })),
      },
    },
  );
}
export function assertPackageFormatAvailable(store, recipe, candidate) {
  if (!isAppx(candidate?.type)) return;
  const saved = storedPackageRecipe(store, recipe);
  const expected = packageFormatBinding(store, saved, candidate);
  if (!matchesPackageFormat(candidate, expected)) throw formatDecision(saved, candidate);
}
export const normalizeArchitecture = (value) =>
  ({
    amd64: 'x64',
    x64: 'x64',
    x86: 'x86',
    i386: 'x86',
    i686: 'x86',
    arm64: 'arm64',
    aarch64: 'arm64',
    neutral: 'neutral',
    '32-bit': 'x86',
    '64-bit': 'x64',
  })[String(value || '').toLowerCase()] || String(value || '').toLowerCase();
export function normalizeWinget(manifest) {
  return (manifest.Installers || [])
    .map((i) => {
      const v = { ...manifest, ...i },
        archive = v.InstallerType === 'zip',
        installerType = archive ? v.NestedInstallerType : v.InstallerType,
        nestedType = ['wix', 'msi'].includes(installerType)
          ? 'msi'
          : ['inno', 'nullsoft', 'burn', 'exe'].includes(installerType)
            ? 'exe'
            : installerType,
        type = archive ? 'zip' : nestedType,
        files = v.NestedInstallerFiles,
        path = files?.length === 1 ? files[0].RelativeFilePath : '',
        archiveInstaller =
          archive &&
          ['msi', 'exe'].includes(nestedType) &&
          typeof path === 'string' &&
          safeArchiveInstaller(path) &&
          path.toLowerCase().endsWith('.' + nestedType)
            ? path
            : undefined,
        unsupportedReason =
          archive && !archiveInstaller
            ? installerType === 'portable'
              ? 'Portable archive: no installer to run'
              : 'Archive does not name exactly one installer'
            : undefined;
      const switches = { ...manifest.InstallerSwitches, ...i.InstallerSwitches };
      const dependencies = v.Dependencies;
      const hasDependencies = Object.values(dependencies || {}).some(
        (entries) => Array.isArray(entries) && entries.length,
      );
      const silent =
        switches.Silent ||
        switches.SilentWithProgress ||
        {
          inno: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
          nullsoft: '/S',
          burn: '/quiet /norestart',
        }[installerType] ||
        '';
      return {
        version: manifest.PackageVersion,
        uri: v.InstallerUrl,
        type,
        architecture: normalizeArchitecture(v.Architecture),
        sha256: v.InstallerSha256,
        source: 'winget',
        installerType,
        ...(archive
          ? { nestedInstallerType: installerType, archiveInstaller, unsupportedReason }
          : {}),
        scope: v.Scope || 'unknown',
        elevationRequirement: v.ElevationRequirement,
        locale: v.InstallerLocale || '',
        installArgs:
          nestedType === 'msi'
            ? switches.Custom || ''
            : silent
              ? [silent, switches.Custom].filter(Boolean).join(' ')
              : '',
        msiCustomInstallArgs: nestedType === 'msi' ? switches.Custom || '' : undefined,
        upgradeBlocker:
          v.UpgradeBehavior === 'deny'
            ? 'The selected installer forbids in-place upgrades. Choose Uninstall previous or select a different installer.'
            : undefined,
        upgradeBehavior: v.UpgradeBehavior,
        installerSuccessCodes: v.InstallerSuccessCodes,
        expectedReturnCodes: v.ExpectedReturnCodes,
        dependencies,
        readinessWarnings: hasDependencies
          ? ['WinGet declares dependencies. Make them available before deploying this installer.']
          : undefined,
        appsAndFeaturesEntries: (v.AppsAndFeaturesEntries || []).map((e) => ({
          ...e,
          DisplayName: e.DisplayName || '',
          Publisher: e.Publisher || manifest.Publisher || '',
          UpgradeCode: e.UpgradeCode || '',
          ...(e.ProductCode ? { ProductCode: e.ProductCode } : {}),
        })),
        productCode: v.ProductCode || v.AppsAndFeaturesEntries?.[0]?.ProductCode || '',
        supported:
          ['msi', 'exe', 'zip', 'msix', 'appx'].includes(type) &&
          (!archive || !!archiveInstaller) &&
          !!v.InstallerUrl?.startsWith('https://') &&
          /^[a-f\d]{64}$/i.test(v.InstallerSha256 || ''),
        metadata: {
          scope: v.Scope || 'unknown',
          locale: v.InstallerLocale || '',
          installerType,
          ...(v.RequiresStoreLicense === undefined
            ? {}
            : { RequiresStoreLicense: String(v.RequiresStoreLicense) }),
        },
      };
    })
    .map((v) => installedArchitectures(manifest, v))
    .sort((a, b) => rank(a.installerType) - rank(b.installerType) || bundleRank(a) - bundleRank(b));
}
// Only plain web addresses that Intune and IntuneWin32App accept become Company Portal links.
const portalUrl = (value) => {
  try {
    const url = new URL(String(value || '').trim());
    return ['https:', 'http:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !/[\s,]/.test(url.href) &&
      url.href.length <= 2048
      ? url.href
      : '';
  } catch {
    return '';
  }
};
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
// WinGet locale manifests describe the product; Evergreen only supplies its website.
export function portalDefaults(entry, details = {}, provider) {
  return {
    description:
      text(details.Description, 10000) ||
      text(details.ShortDescription, 10000) ||
      text(entry.description, 10000),
    informationUrl: portalUrl(
      details.PackageUrl || details.PublisherUrl || (provider === 'evergreen' ? entry.source : ''),
    ),
    privacyUrl: portalUrl(details.PrivacyUrl),
    developer:
      text(details.Author, 200) ||
      text(details.Publisher, 200) ||
      text(entry.displayPublisher, 200),
    owner: '',
    featured: false,
  };
}
function checkedWinget(data) {
  if (
    typeof data?.updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(data.updatedAt)) ||
    !Array.isArray(data.items) ||
    !data.items.length ||
    !data.items.every((item) =>
      [item?.id, item?.name, item?.version].every((v) => typeof v === 'string' && v.trim()),
    )
  )
    throw Error('The WinGet list is empty or damaged.');
  return data;
}
export class Catalogue {
  wingetRetryAt = 0;
  wingetDelay = 60000;
  wingetDamaged = false;
  get wingetPending() {
    return this.sources?.winget?.updatedAt === null;
  }
  constructor(
    root,
    dataDir,
    runner = bridge,
    { now = systemNow, upstream = new UpstreamClient({ now }), store = undefined } = {},
  ) {
    this.upstream = upstream;
    this.store = store;
    this.now = now;
    this.root = root;
    this.dir = join(dataDir, 'catalogue');
    mkdirSync(this.dir, { recursive: true });
    this.runner = runner;
    this.syncing = false;
    /** @type {Promise<void> | undefined} */
    this.syncInFlight = undefined;
    this.load();
  }
  load() {
    // An unreadable rename map fails loading: silently ignoring it would break renamed applications.
    const renames = loadEvergreenRenames(this.root);
    this.syncError = null;
    const evergreen = join(this.dir, 'evergreen.json');
    const bundled = join(this.root, 'catalog', 'evergreen.json');
    this.sources = { evergreen: undefined, winget: { updatedAt: null, items: [] } };
    try {
      this.sources.evergreen = read(existsSync(evergreen) ? evergreen : bundled);
    } catch {
      this.sources.evergreen = read(bundled);
      this.syncError =
        'Cached Evergreen definitions were unreadable. Using the bundled definitions.';
    }
    const local = join(this.dir, 'winget.json');
    this.wingetDamaged = false;
    if (existsSync(local)) {
      try {
        this.sources.winget = checkedWinget(read(local));
      } catch {
        this.wingetDamaged = true;
      }
    }
    const path = join(this.root, 'runtime', 'EvergreenApps', 'Manifests');
    if (existsSync(path)) {
      const files = readdirSync(path).filter((x) => x.endsWith('.json')),
        live = new Set(files.map((file) => basename(file, '.json'))),
        bundled = firstBy(this.sources.evergreen.items, (x) => x.id);
      const extras = files.map((file) => {
        const m = manifestFact(join(path, file)),
          upstream = basename(file, '.json'),
          // A renamed application keeps the bundled template of the id it is known by here.
          id = renames.identityId(upstream, live);
        return {
          name: m.name || upstream,
          source: m.source,
          ...bundled.get(id),
          id: upstream,
          manifestPublisher: m.publisher,
        };
      });
      this.sources.evergreen.items = extras;
    }
    // The id that profiles and catalogue keys already carry stays the identity of a renamed
    // application; only the name sent to upstream follows the rename.
    const available = new Set(this.sources.evergreen.items.map((x) => x.id));
    this.sources.evergreen.items = this.sources.evergreen.items.map((item) => {
      const id = renames.identityId(item.id, available);
      return id === item.id ? item : { ...item, id, upstreamId: item.id };
    });
    this.evergreenRenames = renames;
    this.evergreenAvailable = available;
    this.starters = read(join(this.root, 'catalog', 'recipes.json'));
    this.overrides = read(join(this.root, 'catalog', 'overrides.json'));
    const starterByName = firstBy(this.starters, (r) => r.evergreenName);
    this.entries = Object.entries(this.sources).flatMap(([provider, source]) =>
      source.items.map((i) => ({
        ...i,
        provider,
        template: provider === 'evergreen' && !!i.provenance,
        configured: provider === 'evergreen' && starterByName.has(i.id),
      })),
    );
    // Browse metadata is separate from the publisher used to construct signer defaults.
    // Evergreen normally supplies a product website, not a publisher identity.
    for (const entry of this.entries) {
      const override = this.overrides[entry.provider + ':' + entry.id];
      const starter = entry.provider === 'evergreen' && starterByName.get(entry.id);
      entry.displayPublisher =
        [override?.recipe?.publisher, starter?.publisher, entry.publisher, entry.manifestPublisher]
          .find((value) => typeof value === 'string' && value.trim())
          ?.trim() || '';
      if (entry.provider === 'evergreen')
        try {
          const url = new URL(entry.source);
          if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password)
            entry.websiteLabel =
              url.hostname.replace(/^www\./, '') +
              (['github.com', 'sourceforge.net'].includes(url.hostname)
                ? url.pathname.replace(/\/$/, '')
                : '');
        } catch {
          /* An absent or invalid website does not establish a publisher. */
        }
    }
    const normalize = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const icons = read(join(this.root, 'catalog', 'icons.json'));
    // The earliest icon in the list that matches the name or the id wins.
    const iconAt = new Map();
    icons.forEach((p, index) => {
      const key = normalize(basename(p, '.png'));
      if (!iconAt.has(key)) iconAt.set(key, index);
    });
    for (const entry of this.entries)
      if (!entry.iconUrl) {
        const found = [normalize(entry.name), normalize(entry.id)]
          .map((key) => iconAt.get(key))
          .filter((index) => index !== undefined);
        const path = found.length ? icons[Math.min(...found)] : undefined;
        if (path)
          entry.iconUrl = 'https://raw.githubusercontent.com/aaronparker/icons/main/' + path;
      }
    for (const entry of this.entries) {
      const override = this.overrides[entry.provider + ':' + entry.id];
      if (override?.iconUrl) entry.iconUrl = override.iconUrl;
      entry.iconStatus = entry.iconUrl ? 'source' : 'missing';
    }
    this.products = catalogueProductGroups(
      this.entries,
      read(join(this.root, 'catalog', 'running-apps.json')),
    );
    // Reads started against the previous definition set cannot repopulate the new cache.
    this.cache = new Map();
    this.variantReads = new Map();
  }
  status() {
    return {
      syncing: this.syncing,
      error: this.syncError,
      winget: this.wingetPending
        ? {
            damaged: this.wingetDamaged,
            retryAt:
              !this.syncing && this.wingetRetryAt
                ? new Date(this.wingetRetryAt).toISOString()
                : null,
          }
        : undefined,
      counts: {
        evergreen: this.sources.evergreen.items.length,
        winget: this.wingetPending ? null : this.sources.winget.items.length,
      },
      sources: Object.fromEntries(
        Object.entries(this.sources).map(([p, s]) => [
          p,
          { updatedAt: s.updatedAt, source: s.source },
        ]),
      ),
      templates: this.entries.filter((x) => x.template).length,
    };
  }
  search({
    q = '',
    provider = 'all',
    readiness = 'all',
    sort = 'recommended',
    offset = 0,
    limit = 48,
    grouped = false,
  } = {}) {
    const words = String(q).toLowerCase().trim().split(/\s+/).filter(Boolean);
    const matchesProvider = (x) => provider === 'all' || x.provider === provider;
    const matchesQuery = (x) =>
      (readiness === 'all' || (readiness === 'configured' ? x.configured : x.template)) &&
      words.every((w) =>
        `${x.id} ${x.name} ${x.displayPublisher || x.publisher || ''} ${x.websiteLabel || ''}`
          .toLowerCase()
          .includes(w),
      );
    const items = grouped
      ? this.products.flatMap((product) => {
          const variants = product.filter(matchesProvider);
          const matching = variants.filter(matchesQuery);
          if (!matching.length) return [];
          const primary = matching.find((entry) => entry.configured) || matching[0];
          return [
            {
              ...primary,
              configured: variants.some((entry) => entry.configured),
              template: variants.some((entry) => entry.template),
              productKey: providerKey(product[0]),
              variants,
            },
          ];
        })
      : this.entries.filter((entry) => matchesProvider(entry) && matchesQuery(entry));
    const compare = (a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) ||
      a.provider.localeCompare(b.provider) ||
      a.id.localeCompare(b.id);
    items.sort((a, b) =>
      sort === 'name-desc'
        ? -compare(a, b)
        : sort === 'name'
          ? compare(a, b)
          : Number(b.configured) - Number(a.configured) ||
            Number(b.template) - Number(a.template) ||
            compare(a, b),
    );
    return {
      items: items.slice(offset, offset + limit),
      total: items.length,
      offset,
      limit,
      ...this.status(),
    };
  }
  /** The name upstream knows an Evergreen application by; the stored id unless it was renamed. */
  upstreamId(id) {
    return this.evergreenRenames.upstreamId(id, this.evergreenAvailable);
  }
  get(provider, id) {
    // Any id of a renamed application, former or successor, names the one entry listed for it.
    const listed =
      provider === 'evergreen'
        ? this.evergreenRenames.identityId(this.upstreamId(id), this.evergreenAvailable)
        : id;
    return (
      this.entries.find((x) => x.provider === provider && x.id === listed) ||
      fail(
        provider === 'winget' && this.wingetPending
          ? 'The WinGet list has not loaded yet. Try again later.'
          : 'Application is not present in this catalogue',
      )
    );
  }
  async yaml(url) {
    let response;
    try {
      response = await this.upstream.read(url, {
        representation: 'yaml',
        context: { operation: 'manifest' },
      });
    } catch (error) {
      if (error.code === 'UPSTREAM_TOO_LARGE') error.message = 'Manifest exceeds 2 MB';
      else if (error.httpStatus >= 400)
        // A moved version answers 404; an outage or a request limit is not helped by a catalogue refresh.
        error.message = `Manifest source returned HTTP ${error.httpStatus}.${['transient', 'rate-limited'].includes(error.class) ? '' : ' Refresh the catalogue if this version moved.'}`;
      throw error;
    }
    try {
      const document = parseDocument(response.body);
      if (document.errors.length) throw document.errors[0];
      // WinGet versions are identifiers. A plain 1.20 must match 1.20 exactly.
      const version = document.get('PackageVersion', true);
      if (isScalar(version) && typeof version.value === 'number') version.value = version.source;
      return document.toJS({ maxAliasCount: 0 });
    } catch (cause) {
      throw new SourceFailureError(cause.message, {
        code: 'MANIFEST_INVALID',
        host: new URL(url).hostname,
        cause,
      });
    }
  }
  async variants(
    provider,
    id,
    architecture = 'auto',
    { context = 'system', allowStale = false, fresh = false } = {},
  ) {
    if (provider === 'winget' && !allowStale && this.syncInFlight) await this.syncInFlight;
    const entry = this.get(provider, id);
    // Browsing under any id of a renamed application proposes the profile under its identity.
    id = entry.id;
    const key = provider + ':' + id;
    const cache = this.cache,
      reads = this.variantReads;
    let cached = cache.get(key),
      staleError;
    if (
      fresh ||
      !cached ||
      cached.refreshRequired ||
      reads.has(key) ||
      this.now() - cached.at > 900000
    ) {
      const reading = reads.get(key) || this.readVariants(provider, id, entry);
      reads.set(key, reading);
      try {
        cached = await reading;
        cache.set(key, cached);
      } catch (error) {
        if (cache !== this.cache)
          return this.variants(provider, id, architecture, { context, allowStale, fresh });
        // Keep the last success for inspection only. A deployment must retry even if the
        // earlier success was recent enough for its original 15-minute cache lifetime.
        if (cached) cache.set(key, { ...cached, refreshRequired: true });
        if (!allowStale || !cached || !['transient', 'rate-limited'].includes(error.class))
          throw error;
        staleError = error;
      } finally {
        if (reads.get(key) === reading) reads.delete(key);
      }
    }
    if (cache === this.cache) {
      const result = await this.describeVariants(
        provider,
        id,
        entry,
        cached,
        architecture,
        context,
        staleError,
      );
      // A scheduled index download can run alongside this lookup. Do not mark the old
      // version as the result of a successful discovery just before its replacement arrives.
      if (provider === 'winget' && !allowStale && this.syncInFlight) await this.syncInFlight;
      if (cache === this.cache) return result;
    }
    return this.variants(provider, id, architecture, { context, allowStale, fresh });
  }
  async readWingetInstallerManifest(id, version) {
    const path = [id[0].toLowerCase(), ...id.split('.'), version].map(encodeURIComponent).join('/'),
      prefix = `https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/${path}/${encodeURIComponent(id)}`;
    let manifest;
    try {
      manifest = await this.yaml(prefix + '.installer.yaml');
    } catch (error) {
      if (error.httpStatus !== 404) throw error;
      try {
        manifest = await this.yaml(prefix + '.yaml');
      } catch (alternate) {
        throw alternate.httpStatus === 404 ? error : alternate;
      }
    }
    if (manifest?.PackageIdentifier !== id || String(manifest?.PackageVersion) !== version)
      throw new SourceFailureError(
        'Manifest identity/version does not match the requested release',
        {
          code: 'MANIFEST_IDENTITY_MISMATCH',
          host: new URL(prefix).hostname,
        },
      );
    return { manifest, prefix };
  }
  async readVariants(provider, id, entry) {
    let variants,
      details = {};
    if (provider === 'evergreen') {
      // An update patch (MSP) is packaged too, as an update-only app for devices that have the product.
      const result = await this.runner(this.root, 'Variants', { name: this.upstreamId(id) });
      variants = result.items.map((x) =>
        evergreenArchive(
          {
            ...x,
            architecture: normalizeArchitecture(x.architecture),
            patch: x.type === 'msp',
            supported:
              ['msi', 'exe', 'zip', 'msix', 'appx', 'msp'].includes(x.type) &&
              ['', 'neutral', 'x86', 'x64', 'arm64'].includes(
                normalizeArchitecture(x.architecture),
              ),
          },
          this.overrides['evergreen:' + id]?.recipeVariants?.find(
            (rule) =>
              rule.architecture === normalizeArchitecture(x.architecture) &&
              Object.entries(rule.filters || {}).every(
                ([key, value]) => String(x.metadata?.[key] ?? '') === value,
              ),
          )?.recipe?.archiveInstaller ||
            this.overrides['evergreen:' + id]?.recipe?.archiveInstaller,
        ),
      );
    } else {
      const { manifest, prefix } = await this.readWingetInstallerManifest(id, entry.version);
      variants = normalizeWinget(manifest);
      try {
        details = await this.yaml(prefix + '.locale.en-US.yaml');
      } catch {
        details = manifest;
      }
    }
    variants = variants.map((v) => ({
      ...v,
      appsAndFeaturesEntries: v.appsAndFeaturesEntries?.map((e) => ({
        ...e,
        Publisher: e.Publisher || details.Publisher || '',
      })),
    }));
    return { at: this.now(), variants, details };
  }
  async describeVariants(provider, id, entry, cached, architecture, context, staleError) {
    const annotated = cached.variants.map((v) => {
      const variant = {
        ...v,
        ...formatFields(v),
        source: provider,
        ...(provider === 'evergreen' ? { evergreenName: id } : {}),
      };
      return {
        ...variant,
        scope: sourceScope(variant),
        ...compatibility(variant, context),
        ...(!variant.supported && variant.unsupportedReason
          ? { reason: variant.unsupportedReason }
          : {}),
      };
    });
    const architecturesFor = (v) =>
      v.applicationArchitectures ||
      (!v.architecture || v.architecture === 'neutral'
        ? [
            'x64',
            'x86',
            ...(provider === 'winget' &&
            v.architecture === 'neutral' &&
            packageFormatOf(v) === 'bundle'
              ? ['arm64']
              : []),
          ]
        : [v.architecture]);
    const availableArchitectures = [
      ...new Set(annotated.filter((v) => v.supported && v.compatible).flatMap(architecturesFor)),
    ];
    if (architecture === 'auto')
      architecture =
        [entry.architecture, 'x64', 'x86', 'arm64'].find((a) =>
          availableArchitectures.includes(a),
        ) || 'x64';
    let variants = annotated.filter((v) => architecturesFor(v).includes(architecture));
    if (provider === 'evergreen')
      variants = await Promise.all(variants.map((v) => this.pinnedDownload(id, v, { context })));
    const details = cached.details;
    const override = this.overrides[provider + ':' + id];
    // Installer-specific commands must follow the variant selected in the catalogue UI.
    if (override?.recipeVariants)
      variants = variants.map((v) => ({
        ...v,
        recipeDefaults: (() => {
          const recipe =
            override.recipeVariants.find(
              (rule) =>
                rule.architecture === architecture &&
                Object.entries(rule.filters || {}).every(
                  ([key, value]) => String(v.metadata?.[key] ?? '') === value,
                ),
            )?.recipe || {};
          return recipe.installArgs && !recipe.installArgsMode
            ? { ...recipe, installArgsMode: 'override' }
            : recipe;
        })(),
      }));
    const propose = (v) =>
      this.proposeDraft(provider, id, entry, details, architecture, context, v);
    const preferred = variants
      .filter((v) => v.supported && v.compatible)
      .sort(preferLegacyScope())[0];
    return {
      entry: preferred?.readinessWarnings?.length
        ? {
            ...entry,
            dependencies: preferred.dependencies,
            readinessWarnings: preferred.readinessWarnings,
          }
        : entry,
      variants,
      // Beside the variants, because a build stores the chosen variant as its release.
      defaults: variants.map((v) => {
        const { draft, notes } = propose(v);
        return {
          draft: Object.fromEntries(installerSettings.map((key) => [key, draft[key]])),
          notes,
          silentCommand: hasSilentCommand({ ...draft, ...v.recipeDefaults }, v),
        };
      }),
      ...propose(preferred),
      architecture,
      availableArchitectures,
      ...(staleError ? { stale: { readAt: cached.at, error: staleError.message } } : {}),
      description: entry.description || details.ShortDescription || '',
      provenance:
        entry.provenance ||
        (provider === 'evergreen'
          ? this.sources.evergreen.source
          : 'https://github.com/microsoft/winget-pkgs'),
    };
  }
  /** The settings a profile starts with when it takes this installer. */
  proposeDraft(provider, id, entry, details, architecture, context, preferred) {
    const clean = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
    const starter = this.starters.find(
      (r) =>
        r.evergreenName === id || (provider === 'winget' && clean(r.evergreenName) === clean(id)),
    );
    const override = this.overrides[provider + ':' + id];
    const host = URL.canParse(preferred?.uri) ? new URL(preferred.uri).hostname : '';
    const draft = {
      name: entry.name.slice(0, 100),
      publisher: (details.Publisher || entry.publisher || id.split('.')[0]).slice(0, 100),
      architecture,
      filters: entry.filters || {},
      allowedHosts: [
        host,
        ...(host === 'github.com'
          ? ['release-assets.githubusercontent.com', 'objects.githubusercontent.com']
          : []),
      ].filter(Boolean),
      iconUrl: entry.iconUrl || '',
      iconSource: entry.iconUrl ? 'url' : 'installer',
      installArgs: '',
      ...(preferred?.archiveInstaller ? { archiveInstaller: preferred.archiveInstaller } : {}),
      uninstallFile: '',
      uninstallArgs: '',
      detectionPath: entry.detectionPath || '',
      detectionFile: entry.detectionFile || '',
      signerPattern:
        provider === 'winget' ? '*' : entry.publisher ? proposedSignerPattern(entry.publisher) : '',
      requireSignature: provider === 'evergreen',
      ...starter,
      installArgsMode: starter?.installArgs?.trim() ? 'override' : 'source',
      source: provider,
      evergreenName: provider === 'evergreen' ? id : '',
      wingetId: provider === 'winget' ? id : undefined,
    };
    const needsPackageSignature = ['msix', 'appx'].includes(preferred?.type);
    if (needsPackageSignature) {
      draft.requireSignature = true;
      draft.signerPattern = entry.publisher ? proposedSignerPattern(entry.publisher) : '';
    }
    // A patch carries no icon, so a patch profile starts from the catalogue icon when there is one.
    if (preferred?.patch) {
      draft.patch = true;
      draft.iconSource = 'url';
    }
    if (starter?.iconUrl) draft.iconSource = 'url';
    if (provider === 'winget') draft.filters = {};
    if (provider === 'winget')
      draft.allowedHosts = [
        ...new Set([
          ...draft.allowedHosts,
          'github.com',
          'release-assets.githubusercontent.com',
          'objects.githubusercontent.com',
        ]),
      ];
    if (provider === 'winget' && preferred?.productCode) {
      const key = `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${preferred.productCode}`;
      draft.detectionRegistryKey = key;
    }
    draft.companyPortal = portalDefaults(entry, details, provider);
    Object.assign(draft, override?.recipe || {});
    if (override?.recipe?.installArgs && !override.recipe.installArgsMode)
      draft.installArgsMode = 'override';
    if (override?.iconUrl) {
      draft.iconUrl = override.iconUrl;
      draft.iconSource = 'url';
    }

    draft.installMode = 'automatic';
    draft.uninstallMode =
      draft.uninstallMode ||
      (draft.uninstallRegistryKey ? 'registry' : draft.uninstallFile ? 'executable' : 'automatic');
    draft.architecture = architecture;
    if (context === 'user') draft.installContext = 'user';
    if (
      provider === 'evergreen' &&
      starter?.architecture &&
      starter.architecture !== architecture
    ) {
      draft.filters = { ...draft.filters };
      if (Object.hasOwn(draft.filters, 'Architecture')) draft.filters.Architecture = architecture;
      if (Object.hasOwn(draft.filters, 'Platform') && preferred?.metadata?.Platform)
        draft.filters.Platform = String(preferred.metadata.Platform);
    }
    const { requireSignature, signerPattern } = { ...draft, ...preferred?.recipeDefaults };
    return {
      draft,
      notes:
        requireSignature &&
        signerPattern &&
        (needsPackageSignature || !starter?.signerPattern) &&
        !override?.recipe?.signerPattern &&
        !preferred?.recipeDefaults?.signerPattern
          ? 'Unverified publisher certificate proposal. Confirm the certificate CN and O before building.'
          : requireSignature && !signerPattern
            ? 'This source does not provide a publisher certificate identity. Enter a verified signer pattern in the recipe before saving; the application name cannot establish the signer.'
            : override?.note ||
              'Catalogue membership is source coverage. Review the recipe and validate installation before production deployment.',
    };
  }
  async pinnedDownload(id, release, { context = 'system' } = {}) {
    const alternate = this.overrides['evergreen:' + id]?.pinnedDownloadSource;
    if (!alternate || !release.sha256 || this.wingetPending) return release;
    try {
      const { variants } = await this.variants(
        'winget',
        alternate,
        normalizeArchitecture(release.architecture),
        { context },
      );
      const scope = sourceScope(release);
      const candidate = variants.find(
        (v) =>
          v.supported &&
          compatibility(v, context).compatible &&
          (scope === 'unknown' || sourceScope(v) === 'unknown' || sourceScope(v) === scope) &&
          normalizeArchitecture(v.architecture) === normalizeArchitecture(release.architecture) &&
          v.type === release.type &&
          v.version === release.version &&
          v.sha256.toLowerCase() === release.sha256.toLowerCase() &&
          new URL(v.uri).hostname === new URL(release.uri).hostname,
      );
      if (candidate)
        return {
          ...release,
          uri: candidate.uri,
          originalUri: release.uri,
          downloadSource: 'winget:' + alternate,
        };
    } catch {
      /* Keep the original source and its integrity checks when secondary metadata is unavailable. */
    }
    return release;
  }
  // Use before deriving the build key for a stored release. Keep its approved download identity.
  async resolveStoredMsiInstallArguments(recipe, release) {
    const id = recipe.wingetId;
    const archivePath = String(recipe.archiveInstaller || release?.archiveInstaller || '');
    const isMsi =
      release?.type === 'msi' || (release?.type === 'zip' && /\.msi$/i.test(archivePath));
    const mode =
      recipe.installArgsMode ||
      (release?.installArgsProfile?.installArgsMode === 'source'
        ? 'source'
        : resolveInstallArguments(recipe).installArgsMode);
    if (
      recipe.source !== 'winget' ||
      !isMsi ||
      typeof release.msiCustomInstallArgs === 'string' ||
      mode !== 'source'
    )
      return release;

    const version = String(release.version || '');
    const sha256 = String(release.sha256 || '').toLowerCase();
    const archiveMember = (path) =>
      String(path || '')
        .replaceAll('\\', '/')
        .toLowerCase();
    const match = (variants) => {
      const candidates = variants.filter(
        (v) =>
          String(v.version) === version &&
          v.type === release.type &&
          typeof v.msiCustomInstallArgs === 'string' &&
          v.uri === (release.originalUri || release.uri) &&
          String(v.sha256 || '').toLowerCase() === sha256 &&
          (!release.sourceArchitecture ||
            v.architecture === normalizeArchitecture(release.sourceArchitecture)) &&
          (!release.scope ||
            release.scope === 'unknown' ||
            sourceScope(v) === sourceScope(release)) &&
          (!release.installerType || v.installerType === release.installerType) &&
          (!release.locale || v.locale === release.locale) &&
          (release.type !== 'zip' ||
            !v.archiveInstaller ||
            archiveMember(v.archiveInstaller) === archiveMember(archivePath)),
      );
      const values = new Set(candidates.map((v) => v.msiCustomInstallArgs));
      return values.size === 1 ? [...values][0] : undefined;
    };
    if (id && version && /^[a-f0-9]{64}$/.test(sha256)) {
      let custom = match(this.cache.get('winget:' + id)?.variants || []);
      if (custom === undefined) {
        const { manifest } = await this.readWingetInstallerManifest(id, version);
        custom = match(normalizeWinget(manifest));
      }
      if (custom !== undefined)
        return { ...release, installArgs: custom, msiCustomInstallArgs: custom };
    }
    throw new SourceFailureError(
      'The exact stored WinGet installer could not be matched to verified MSI custom arguments.',
      { code: 'STORED_MSI_MANIFEST_MISMATCH' },
    );
  }
  async discover(recipe, { fresh = false, historicalRelease = undefined } = {}) {
    assertDiscoveryReady(this, recipe);
    const context = effectiveContext(recipe);

    const saved = storedPackageRecipe(this.store, recipe);
    const selectInstaller = (candidates) => {
      const appx = candidates.find((candidate) => isAppx(candidate.type));
      const expected = packageFormatBinding(this.store, saved, appx);
      const selected = preferPackageFormat(
        candidates.filter((candidate) => matchesPackageFormat(candidate, expected)),
      );
      if (!selected && expected) throw formatDecision(saved, appx);
      return selected;
    };
    const { installArgsMode, installArgsNeedsReview } = resolveInstallArguments(
      recipe,
      historicalRelease,
    );
    const installArgsProfile = { installArgsMode, installArgsNeedsReview };
    if (recipe.source !== 'winget') {
      // Only the request carries the upstream name; the release keeps the profile's own id.
      let release = await this.runner(this.root, 'Discover', {
        recipe:
          recipe.source === 'evergreen'
            ? { ...recipe, evergreenName: this.upstreamId(recipe.evergreenName) }
            : recipe,
      });
      if (recipe.source === 'evergreen') {
        const { candidates: ordered, ...first } = release;
        const candidates = (Array.isArray(ordered) ? ordered : [first]).map((v) =>
          evergreenArchive(
            {
              ...v,
              source: 'evergreen',
              evergreenName: recipe.evergreenName,
            },
            recipe.archiveInstaller ||
              this.overrides['evergreen:' + recipe.evergreenName]?.recipe?.archiveInstaller,
          ),
        );

        const eligible = candidates.filter(
          (v) => v.supported !== false && compatibility(v, context).compatible,
        );
        const selected = selectInstaller(eligible);
        if (!selected)
          throw Object.assign(
            noCompatibleVariant(candidates, context, undefined, undefined, (v) =>
              v.type === 'zip' && !v.archiveInstaller
                ? [{ key: 'archiveInstaller', expected: null, actual: 'zip' }]
                : [],
            ),
            {
              sourceEvidence: discoveryEvidence(recipe, candidates[0]?.version, candidates),
            },
          );
        release = { ...selected, scope: sourceScope(selected) };
      }
      if (
        recipe.architecture === 'arm64' &&
        normalizeArchitecture(release.sourceArchitecture || release.architecture) !== 'arm64'
      )
        throw new SourceFailureError(
          'Provider did not identify a native ARM64 installer; no incompatible fallback is allowed',
          { code: 'NO_NATIVE_ARM64' },
        );
      // An optional explicit package identity can enrich a manual/Evergreen download,
      // but only a matching payload hash establishes that its commands apply.
      if (recipe.wingetId && release.sha256) {
        const { variants } = await this.variants('winget', recipe.wingetId, recipe.architecture, {
          context,
        });
        const preference = preferLegacyScope(recipe.filters?.scope);
        const matches = variants
          .filter(
            (v) =>
              v.supported &&
              compatibility(v, context).compatible &&
              v.type === release.type &&
              v.version === release.version &&
              v.sha256.toLowerCase() === release.sha256.toLowerCase(),
          )
          .sort(preference);
        if (matches.length) {
          const preferred = matches.filter((v) => preference(v, matches[0]) === 0);
          if (preferred.length === 1) release = { ...release, ...enrichmentFields(preferred[0]) };
        }
      }
      if (recipe.source === 'manual') assertPackageFormatAvailable(this.store, recipe, release);
      const resolved =
        recipe.source === 'evergreen'
          ? await this.pinnedDownload(recipe.evergreenName, release, { context })
          : release;
      return { ...resolved, ...formatFields(resolved), installArgsProfile };
    }
    const scopeFilter = recipe.filters?.scope;
    const { variants, entry } = await this.variants(
      'winget',
      recipe.wingetId,
      recipe.architecture,
      {
        context,
        fresh,
      },
    );
    const manifestVariants = this.cache.get('winget:' + recipe.wingetId)?.variants || variants;
    const sourceEvidence = discoveryEvidence(
      recipe,
      entry?.version || variants[0]?.version,
      manifestVariants,
    );
    if (
      !['msix', 'appx'].includes(recipe.filters?.installerType) &&
      ((scopeFilter === 'machine' && context !== 'system') ||
        (scopeFilter === 'user' && context !== 'user'))
    )
      throw Object.assign(
        new SourceFailureError(
          'The legacy scope filter contradicts the recipe installation context',
          { code: 'INSTALL_CONTEXT_CONTRADICTION' },
        ),
        {
          status: 409,
          code: 'INSTALL_CONTEXT_CONTRADICTION',
          details: {
            mismatches: [{ key: 'installContext', expected: context, actual: scopeFilter }],
          },
          sourceEvidence,
        },
      );
    const anyLocale = localeUndeclared(variants);
    const filters = Object.entries(recipe.filters || {}).filter(
      ([key]) => !['scope', 'packageFormat'].includes(key) && !(key === 'locale' && anyLocale),
    );
    // The exact name wins while the source still uses it; otherwise its other name is the same type.
    const renamedMsi =
      windowsInstallerTypes.includes(recipe.filters?.installerType) &&
      !variants.some((v) => v.metadata?.installerType === recipe.filters.installerType);
    const matchesFilter = (v, key, value) =>
      String(v.metadata?.[key] ?? '') === value ||
      (key === 'installerType' &&
        renamedMsi &&
        windowsInstallerTypes.includes(v.metadata?.installerType)) ||
      (key === 'installerType' && value === 'zip' && recipe.archiveInstaller && v.type === 'zip');
    // Builds extract the profile's path, so only a profile that has one can select an archive.
    const needsArchivePath = (v) => v.type === 'zip' && !recipe.archiveInstaller;
    const eligible = (v) =>
      filters.every(([key, value]) => matchesFilter(v, key, value)) && !needsArchivePath(v);
    const mismatches = (v) => {
      const differences = filters
        .filter(([key, value]) => !matchesFilter(v, key, value))
        .map(([key, expected]) => ({ key, expected, actual: v.metadata?.[key] ?? null }));
      if (!variants.length)
        differences.unshift({
          key: 'architecture',
          expected: recipe.architecture,
          actual: v.architecture ?? null,
        });
      if (needsArchivePath(v))
        differences.push({ key: 'archiveInstaller', expected: null, actual: 'zip' });
      return differences;
    };
    // Profiles with an explicitly reviewed archive path retain their existing discovery behavior.
    const supported = (v) =>
      v.supported ||
      (v.type === 'zip' &&
        v.unsupportedReason &&
        safeArchiveInstaller(recipe.archiveInstaller) &&
        v.uri?.startsWith('https://') &&
        /^[a-f\d]{64}$/i.test(v.sha256 || ''));
    const compatible = variants.filter((v) => supported(v) && compatibility(v, context).compatible);
    const selected = selectInstaller(
      compatible.filter(eligible).sort(preferLegacyScope(scopeFilter)),
    );
    if (!selected)
      throw Object.assign(
        noCompatibleVariant(
          variants.length ? variants : manifestVariants,
          context,
          (v) =>
            !variants.length
              ? `Source architecture ${v.architecture || 'unknown'} does not provide an installer for the selected ${recipe.architecture} target`
              : !supported(v)
                ? v.unsupportedReason || 'Installer format, URL or hash is unsupported'
                : !eligible(v)
                  ? 'Does not match the recipe filters or archive installer path'
                  : '',
          (v) =>
            !!variants.length &&
            !!recipe.filters?.installerType &&
            (v.installerType || v.type) !== recipe.filters.installerType &&
            matchesInstallerFamilyFilters(recipe.filters, v, variants),
          mismatches,
        ),
        { sourceEvidence },
      );
    const parts = String(selected.version)
      .match(/^\s*v?([0-9]+(?:\.[0-9]+){1,3})\s*$/i)?.[1]
      .split('.');
    if (
      recipe.detectionMode !== 'custom' &&
      (!parts || parts.some((part) => Number(part) > 2147483647))
    )
      throw new SourceFailureError(
        'This release version needs custom detection or a different installer source.',
        {
          code: 'CUSTOM_DETECTION_REQUIRED',
        },
      );
    return {
      ...selected,
      ...formatFields(selected),
      upgradeBlocker:
        recipe.upgradeBehaviorOverride === 'uninstallPrevious' && recipe.detectionMode !== 'custom'
          ? undefined
          : selected.upgradeBlocker,
      installArgsProfile,
      sourceArchitecture: selected.architecture,
      architecture: recipe.architecture,
    };
  }
  sync() {
    if (this.syncing) return this.syncInFlight;
    this.syncing = true;
    this.syncInFlight = this.refreshSources().finally(() => {
      this.syncing = false;
      this.syncInFlight = undefined;
    });
    return this.syncInFlight;
  }
  async refreshSources() {
    this.syncError = null;
    try {
      const result = await this.runner(this.root, 'SyncCatalogue', { outputRoot: this.dir });
      const data = checkedWinget(wingetIndex(result.indexPath));
      data.updatedAt = new Date(this.now()).toISOString();
      writeFileSync(join(this.dir, 'winget.next.json'), JSON.stringify(data));
      renameSync(join(this.dir, 'winget.next.json'), join(this.dir, 'winget.json'));
      this.load();
      this.wingetRetryAt = 0;
      this.wingetDelay = 60000;
      if (result.evergreenError)
        this.syncError =
          'Evergreen definitions were not updated; the installed definitions remain in use. ' +
          result.evergreenError;
    } catch (error) {
      if (this.wingetPending) {
        this.wingetRetryAt = this.now() + this.wingetDelay;
        this.wingetDelay = Math.min(this.wingetDelay * 2, 3600000);
      } else this.syncError = error.message;
      throw error;
    }
  }
}
