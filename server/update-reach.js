import { newestPublicationFirst } from './assignment-inheritance.js';
import { compareVersions } from './domain.js';
import { fresh } from './reporting-summary.js';
import { deliveryLineKey, publicationInDirectory } from './write-gate.js';
import { failureCatalogue } from './update-failure-classes.js';

export const updateReachClass = 'reaches-no-device';
const day = 86400000;
const architecture = (value) => known(value, ['x86', 'x64', 'arm64', 'neutral']);
const known = (value, choices) => (choices.includes(value) ? value : undefined);
const identityPart = (value) =>
  typeof value === 'string' && value.trim() && value.trim().toLowerCase() !== 'unknown'
    ? value.trim().toLowerCase()
    : undefined;
const installerTypes = ['exe', 'msi', 'msp', 'script', 'msix', 'appx'];

function buildTarget(build) {
  const msix = build?.msix;
  const sourceType = build?.release?.type;
  const installerType =
    known(build?.installerFacts?.type, installerTypes) ||
    known(sourceType, installerTypes) ||
    (sourceType === 'zip' &&
      known(build.recipe?.archiveInstaller?.split('.').at(-1)?.toLowerCase(), ['msi', 'exe'])) ||
    undefined;
  const format =
    typeof msix?.isBundle === 'boolean'
      ? msix.isBundle
        ? 'bundle'
        : 'standalone'
      : known(build?.packageFormat, ['bundle', 'standalone']);
  // Get-FactoryBundleQuery matches the bundle identity and scope, irrespective of inner architecture.
  // Standalone MSIX queries use the manifest architecture. Win32 queries use the built recipe.
  const targetArchitecture = msix
    ? format === 'bundle'
      ? undefined
      : architecture(msix.architecture)
    : architecture(build?.architectureEvidence?.applicationArchitecture) ||
      architecture(build?.recipe?.architecture) ||
      architecture(build?.release?.architecture);
  return {
    architecture: targetArchitecture,
    installerType: installerType === 'appx' || installerType === 'msix' ? 'appx' : installerType,
    format,
    context:
      known(build?.installationPlan?.context, ['system', 'user']) ||
      known(build?.recipe?.installContext, ['system', 'user']),
    name: identityPart(msix?.name),
    publisherId: identityPart(msix?.publisherId),
  };
}

const contextLabel = { system: 'All users (SYSTEM)', user: 'Current user' };
/** @type {[keyof ReturnType<typeof buildTarget>, string, (value: string) => string][]} */
const targetFields = [
  ['architecture', 'Architecture', (value) => value],
  [
    'installerType',
    'Installer type',
    (value) => (value === 'appx' ? 'MSIX/APPX' : value.toUpperCase()),
  ],
  ['format', 'Installer type', (value) => value + ' package'],
  ['context', 'Installation context', (value) => contextLabel[value]],
  ['name', 'Source', (value) => value],
  ['publisherId', 'Source', (value) => value],
];

// Device times come from Intune's clock, publishing and collecting use this server's clock. Reports
// without the UTC mark hold times that were read in the zone of the server: up to 14 hours off.
const clockToleranceMs = 5 * 60000;
const zoneToleranceMs = 14 * 3600000;
const timeTolerance = (snapshot) =>
  snapshot.reportTimes === 'utc' ? clockToleranceMs : zoneToleranceMs;
const publishedAt = (publication) => Date.parse(publication.createdAt);
const contentAnchor = (publication) =>
  Math.max(publishedAt(publication), Date.parse(publication.contentUpdatedAt) || 0);
/**
 * The builds that were live in a period, latest first. Refreshing content replaces the build of a
 * publication. The build of an imported publication can be unknown.
 */
const buildIdsBetween = (publication, { from, to }) => {
  const changes = (publication.buildHistory || [])
    .map(({ buildId, changedAt }) => ({ buildId, changedAt: Date.parse(changedAt) }))
    .filter(({ changedAt }) => changedAt > from)
    .sort((a, b) => a.changedAt - b.changedAt);
  const last = (changes.find(({ changedAt }) => changedAt > to) || publication).buildId;
  const replaced = changes.filter(({ changedAt }) => changedAt <= to).map((row) => row.buildId);
  return [...new Set([last, ...replaced.reverse()])];
};
const targetsPublication = (snapshot, publication) =>
  !snapshot.requiredVersion || snapshot.requiredVersion === publication.version;

export function updateReachLines(publications) {
  const lines = new Map();
  for (const publication of publications) {
    if (!publication.updatesOnly || !publication.recipeId || !publication.appId) continue;
    const line = deliveryLineKey(publication.recipeId, true);
    if (!lines.has(line)) lines.set(line, []);
    lines.get(line).push(publication);
  }
  for (const line of lines.values()) line.sort(newestPublicationFirst);
  return lines;
}

function installedDevices(snapshot, publication) {
  const devices = new Map();
  const tolerance = timeTolerance(snapshot);
  for (const row of snapshot.devices.rows) {
    if (!row.deviceId) continue;
    const installed = fresh(row, Date.parse(snapshot.collectedAt), day).state === 'installed';
    const reportedAt = Date.parse(row.reportedAt);
    // The status-change time can be old, but must belong to this app.
    devices.set(
      row.deviceId,
      devices.get(row.deviceId) !== null &&
        installed &&
        !row.conflicting &&
        reportedAt >= publishedAt(publication) - tolerance &&
        reportedAt <= Date.parse(snapshot.collectedAt) + tolerance
        ? Math.max(reportedAt, devices.get(row.deviceId) || 0)
        : null,
    );
  }
  // A device installed after publishing and before the collection, whatever the zone of its time.
  return [...devices]
    .filter(([, installedAt]) => installedAt !== null)
    .sort((a, b) => b[1] - a[1])
    .map(([id, installedAt]) => ({
      id,
      from: Math.max(installedAt - tolerance, publishedAt(publication)),
      to: Math.min(installedAt + tolerance, Date.parse(snapshot.collectedAt)),
    }));
}

/**
 * The recorded advice asks for a profile change. Once the profile builds the architecture that the
 * skipped devices use, this says what is left. It claims nothing about any other app and never
 * asks to remove assignments: later versions may still copy them.
 */
export function reachAfterProfileChange(store, tenant, issue) {
  const [cause, ...others] = issue.reachDifference || [];
  if (cause?.[0] !== 'architecture' || others.length) return;
  const wanted = store.get('recipe', issue.recipeId || '', tenant.id)?.architecture;
  if (wanted !== cause[1]) return;
  const publication = store.get('publication', issue.publicationId || '', tenant.id);
  if (!publication || publication.deletedAt || !publicationInDirectory(tenant, publication)) return;
  // An installer or manifest of another architecture than its profile is not a profile change.
  const packaged = store.get('build', publication.buildId || '', tenant.id)?.recipe?.architecture;
  if (packaged === wanted || packaged !== cause[2]) return;
  return {
    profileChanged: true,
    profileRemedy: `The profile now builds ${wanted}. This Intune app stays ${cause[2]}, and the ${wanted} package needs its own Intune app. If there is none yet, deploy it to the same groups with the purpose Update existing installations. The ${cause[2]} app can stay assigned.`,
  };
}

/** A group is a finding, null is usable evidence of recovery, and undefined is insufficient evidence. */
export function updateReachGroup({
  store,
  tenant,
  publication,
  report,
  build,
  line,
  currentReport,
  history,
  collectionUsable,
  previousDifference,
}) {
  const collectedAt = Date.parse(report.collectedAt);
  const anchor = contentAnchor(publication);
  if (!(collectedAt >= anchor) || !targetsPublication(report, publication)) return;
  const rows = report.devices.rows;
  const tolerance = timeTolerance(report);
  const otherOutcomes = [
    'installed',
    'pendingInstall',
    'failed',
    'notInstalled',
    'uninstallFailed',
  ];
  // A row's time is its last status change. A skip that persists keeps its old time, even when
  // the content is refreshed, so the row only has to belong to this app. The collection proves
  // that the state is current: devices had a day to evaluate the present content.
  const currentRow = (row) =>
    row.deviceId &&
    !row.conflicting &&
    Date.parse(row.reportedAt) >= publishedAt(publication) - tolerance &&
    Date.parse(row.reportedAt) <= collectedAt + tolerance;
  if (rows.some((row) => currentRow(row) && otherOutcomes.includes(row.state))) return null;
  if (
    collectedAt < anchor + day ||
    !rows.length ||
    rows.some((row) => !currentRow(row) || row.state !== 'notApplicable')
  )
    return;
  const devices = new Map(rows.map((row) => [row.deviceId, row]));
  for (const predecessor of line) {
    if (
      predecessor.appId === publication.appId ||
      !(publishedAt(predecessor) < publishedAt(publication))
    )
      continue;
    // Devices that installed the predecessor and report on this update now, latest first.
    const observedInstallation = (snapshot) => {
      if (!snapshot) return;
      const snapshotAt = Date.parse(snapshot.collectedAt);
      if (
        snapshot.directoryId !== tenant.directoryId ||
        !(snapshotAt >= publishedAt(predecessor) && snapshotAt <= collectedAt) ||
        !targetsPublication(snapshot, predecessor) ||
        !collectionUsable(snapshot, snapshotAt)
      )
        return;
      const reporting = installedDevices(snapshot, predecessor).filter(({ id }) => devices.has(id));
      if (reporting.length) return reporting;
    };
    let reporting = observedInstallation(currentReport(predecessor.appId));
    if (!reporting)
      for (const snapshot of history(tenant.id, predecessor.appId)) {
        reporting = observedInstallation(snapshot);
        if (reporting) break;
      }
    // A deleted app's reports are purged after seven days. Without retained installation
    // evidence we cannot raise a finding or confirm recovery from an existing one.
    if (!reporting) continue;
    if (!build || !predecessor.buildId) return;
    // Compare with the build these devices received, not one that replaced it later. If it is
    // unknown, or one of several with different targets, a device is no evidence.
    const targets = new Map();
    const received = reporting.map((device) => {
      const builds = buildIdsBetween(predecessor, device).map((id) => {
        if (!targets.has(id)) {
          const row = id && store.get('build', id, tenant.id);
          targets.set(id, row && { build: row, key: JSON.stringify(buildTarget(row)) });
        }
        return targets.get(id);
      });
      const certain = builds.every((row) => row && row.key === builds[0].key);
      return { row: devices.get(device.id), ...(certain ? builds[0] : {}) };
    });
    const { build: prior, key: priorKey } = received[0];
    if (!prior) return;
    const samples = received.filter(({ key }) => key === priorKey).map(({ row }) => row);
    const uncertain = received.filter(({ key }) => !key).map(({ row }) => row);
    const previous = buildTarget(prior);
    const current = buildTarget(build);
    const differences = targetFields.filter(
      ([key]) => current[key] && previous[key] && current[key] !== previous[key],
    );
    if (!differences.length) {
      // Only a known matching target can establish recovery. Older builds can lack some fields.
      return previousDifference?.some(([key]) => !current[key] || !previous[key])
        ? undefined
        : null;
    }
    const alreadyNewer = (row) =>
      /^\d+(?:\.\d+)*$/.test(row.reportedVersion || '') &&
      /^\d+(?:\.\d+)*$/.test(publication.version) &&
      compareVersions(row.reportedVersion, publication.version) > 0;
    if (samples.every(alreadyNewer)) return uncertain.every(alreadyNewer) ? null : undefined;
    const summary = (target) => differences.map(([key, , label]) => label(target[key])).join(', ');
    const settings = [...new Set(differences.map(([, setting]) => setting))];
    // Intune's display name repeats the version and architecture.
    const application =
      store.get('recipe', publication.recipeId, tenant.id)?.name ||
      report.name ||
      publication.recipeId;
    const { title } = failureCatalogue.classes[updateReachClass];
    return {
      difference: differences.map(([key]) => [key, previous[key], current[key]]),
      rows: [...devices.values()],
      samples,
      codes: new Set(),
      dormantFailedDevices: 0,
      deviceReported: { devices: 0 },
      profileRemedy: 'Review ' + settings.join(' and ') + ' in the application profile.',
      classification: {
        class: updateReachClass,
        confidence: 'probable',
        entryId: null,
        title,
        explanation:
          application +
          ' ' +
          publication.version +
          ' targets ' +
          summary(current) +
          '. Devices that installed ' +
          (prior.release?.version || predecessor.version) +
          ' used ' +
          summary(previous) +
          '. Intune reports this update is not applicable on every reporting device.',
        remedy: 'investigate',
        basis: null,
        sources: [],
      },
    };
  }
}
