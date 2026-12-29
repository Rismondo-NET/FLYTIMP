// Whether a risk finding needs a person, or automatic updates are already dealing with it.
import { compareVersions } from './domain.js';
import { sourceIssueVisible } from './source-issues.js';
import { policyDeployments } from './update-policy.js';

const day = 86400000;
// Devices get this long after the first newer version before an old copy counts as left behind.
export const RISK_DELIVERY_DAYS = 14;
// An inventory that missed two more collections cannot show that a version is gone.
const inventoryMaxAge = (intervalHours) => 2 * day + Math.max(24, intervalHours || 0) * 3600000;

// Dismissing a source issue hides it, but the source still finds no newer version.
export const unresolvedSourceRecipes = (issues, now) =>
  new Set(
    issues
      .filter((issue) => sourceIssueVisible({ ...issue, dismissedAt: null }, now))
      .map((issue) => issue.recipeId),
  );

/**
 * Evidence for "no device has this version", read only when a finding depends on it.
 * @param {any} store @param {any} tenant @param {number} now
 */
export function deliveryEvidence(store, tenant, now) {
  let inventory;
  return {
    directoryId: tenant.directoryId,
    /** The last software collection was complete, belongs to this directory and is recent. */
    inventoryCurrent() {
      if (inventory === undefined) {
        const sync = store.get('softwareDiscoverySync', tenant.id, tenant.id);
        const config = store.get('softwareDiscoveryConfig', tenant.id, tenant.id);
        inventory =
          !!tenant.directoryId &&
          sync?.directoryId === tenant.directoryId &&
          sync.complete === true &&
          sync.count > 0 &&
          now - Date.parse(sync.checkedAt) <= inventoryMaxAge(config?.intervalHours);
      }
      return inventory;
    },
    /** Intune's own complete report for this app shows no device with it installed.
     * @param {string} appId */
    reportedAbsent(appId) {
      const report = store.get(
        'deploymentTelemetry',
        JSON.stringify([tenant.id, appId]),
        tenant.id,
      );
      return (
        report?.directoryId === tenant.directoryId &&
        report.devices?.complete === true &&
        !report.devices.error &&
        !report.devices.rows.some((row) => row.state === 'installed')
      );
    },
  };
}

/**
 * Returns a lookup from one finding to `{ handled, overdue? }`. The Risk page keeps listing every
 * finding; only alerts use this. Exploited vulnerabilities and pending ring approvals always
 * need a person, as does an application without a working automatic update policy.
 * @param {{findings: any[], subscriptions: any[], publications: any[], blockedRecipes?: Set<string>, stalls: () => {stalls: any[], evaluated: Set<string>}, evidence: {directoryId?: string, inventoryCurrent: () => boolean, reportedAbsent: (appId: string) => boolean}, now: number}} facts
 */
export function riskDelivery({
  findings,
  subscriptions,
  publications,
  blockedRecipes = new Set(),
  stalls,
  evidence,
  now,
}) {
  const subs = new Map(subscriptions.map((sub) => [sub.recipeId, sub]));
  const owned = new Map(),
    known = new Map();
  for (const row of publications) {
    if (!owned.has(row.recipeId)) owned.set(row.recipeId, []);
    owned.get(row.recipeId).push(row);
  }
  for (const row of findings) {
    if (!row.recipeId) continue;
    if (!known.has(row.recipeId)) known.set(row.recipeId, []);
    known.get(row.recipeId).push(row);
  }
  const newer = (a, b) => compareVersions(a, b) > 0;
  let pending;
  return (finding) => {
    const { recipeId, version, vendorVersion } = finding;
    const sub = subs.get(recipeId);
    const own = owned.get(recipeId) || [];
    if (
      finding.exploited?.length ||
      finding.pendingRingApprovals > 0 ||
      !version ||
      !vendorVersion ||
      !sub?.enabled ||
      !sub.autoBuild ||
      !sub.autoPublish ||
      sub.paused ||
      blockedRecipes.has(recipeId)
    )
      return { handled: false };
    const covered = policyDeployments(sub, own).filter((line) => line.covered);
    if (!covered.length) return { handled: false };
    // Already the newest version. The next one follows automatically, unless support has ended or
    // newer versions have been known for a while and the source still does not offer them.
    if (!finding.behind)
      return { handled: !finding.support?.ended && !finding.affectedBeyondSource?.overdue };

    const published = covered.some((line) => !newer(vendorVersion, line.version));
    const assigned = known
      .get(recipeId)
      ?.some((row) => row.assigned === true && row.version && !newer(vendorVersion, row.version));
    if (!published || !assigned) {
      // A new version on its way has its own alert once it stalls.
      pending ??= stalls();
      return {
        handled:
          pending.evaluated.has(recipeId) &&
          !pending.stalls.some((stall) => stall.recipeId === recipeId),
      };
    }
    const reported = !!finding.sources?.includes('Installed software');
    // The older package is gone only when a complete, current inventory does not contain it and
    // Intune's reports for every app with that version agree. Missing evidence proves nothing.
    const apps = new Set([
      ...(finding.appIds || []),
      ...own
        .filter(
          (row) =>
            row.appId &&
            !row.deletedAt &&
            (!row.directoryId || row.directoryId === evidence.directoryId) &&
            compareVersions(row.version, version) === 0,
        )
        .map((row) => row.appId),
    ]);
    if (
      !reported &&
      apps.size &&
      evidence.inventoryCurrent() &&
      [...apps].every((appId) => evidence.reportedAbsent(appId))
    )
      return { handled: true };
    // Count from the first newer version, so that frequent releases cannot restart the period.
    const since = own
      .filter((row) => row.createdAt && row.version && newer(row.version, version))
      .map((row) => row.createdAt)
      .sort()[0];
    const days = Math.floor((now - Date.parse(since)) / day);
    if (!(days >= 0)) return { handled: false };
    return days < RISK_DELIVERY_DAYS
      ? { handled: true }
      : { handled: false, overdue: { days, reported } };
  };
}

/** Explains why a finding still needs a person although updates are automatic. */
export function riskDeliveryDetail(finding, overdue) {
  if (overdue)
    return (
      ` The first newer version was published ${overdue.days} days ago, but ` +
      (overdue.reported
        ? 'a device still reports this one. It may be offline, or its copy does not accept the package.'
        : 'no current software inventory or device report shows that it is gone.')
    );
  if (!finding.behind && finding.affectedBeyondSource?.overdue)
    return ` The NVD match reaches up to ${finding.affectedBeyondSource.version}, beyond the newest version the update source offers. Check the source.`;
  return '';
}
