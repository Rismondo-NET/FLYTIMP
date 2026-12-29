import { CustomerObservationCache } from './customer-observation-cache.js';

const caches = new WeakMap();

/** Read customer findings using stored evidence. Recheck time-based feed and EOL status every minute.
 * @param {import('./risk-insight.js').RiskInsight} risk
 * @param {string} tenantId
 */
export function cachedRiskFindings(risk, tenantId, scopeSize = 1) {
  let cache = caches.get(risk);
  if (!cache) caches.set(risk, (cache = new CustomerObservationCache()));
  const { store } = risk;
  const revision = [
    store.revisions(['riskConfig', 'riskFeed', 'riskMapping']),
    store.tenantConsoleRevisions.get(tenantId) || 0,
    Math.floor(risk.now() / 60000),
  ].join('.');
  const build = () =>
    risk.findings(tenantId).map((row) => ({
      key: row.key,
      product: row.product,
      application: row.application,
      version: row.version,
      severity: row.severity,
      deviceCount: row.deviceCount,
      cves: row.cves.map((cve) => cve.id),
      cveCount: row.cveCount ?? row.cves.length,
      maxCvss: row.maxCvss ?? null,
      exploited: row.exploited.map((cve) => cve.cve),
      eol: !!row.support?.ended,
      endingSoon: !!row.support?.endingWithin,
      incomplete: !!row.incomplete,
      checkedAt: row.checkedAt,
      assessed: row.assessed,
    }));
  return store.db.isTransaction ? build() : cache.read(tenantId, revision, scopeSize, build);
}
