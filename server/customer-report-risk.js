import { cachedRiskFindings } from './cached-risk-findings.js';

const kind = 'customerReportRiskHistory';
const retention = 368 * 86400000;

export function reportRiskSummary(rows) {
  const counts = {
    totalFindings: 0,
    critical: 0,
    warning: 0,
    info: 0,
    kev: 0,
    eol: 0,
    incomplete: 0,
    assessed: 0,
    unassessed: 0,
  };
  for (const row of rows) {
    if (row.superseded) continue;
    if (['critical', 'warning', 'info'].includes(row.severity)) {
      counts.totalFindings++;
      counts[row.severity]++;
    }
    if (row.exploited.length) counts.kev++;
    if (row.eol) counts.eol++;
    if (row.incomplete) counts.incomplete++;
    if (row.assessed) counts.assessed++;
    else counts.unassessed++;
  }
  return counts;
}

function history(store, tenant) {
  const saved = store.get(kind, tenant.id, tenant.id);
  return saved?.directoryId === tenant.directoryId ? saved : null;
}

export function captureReportRisk(store, risk, tenant, now) {
  if (!tenant.directoryId) return;
  const prior = history(store, tenant);
  const at = new Date(now).toISOString();
  if (prior?.samples.at(-1)?.at.slice(0, 10) === at.slice(0, 10)) return;
  store.put(kind, {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    samples: [
      ...(prior?.samples || []).filter((point) => {
        const recorded = Date.parse(point.at);
        return recorded > now - retention && recorded < now;
      }),
      { at, ...reportRiskSummary(cachedRiskFindings(risk, tenant.id)) },
    ].slice(-368),
  });
}

export function reportRiskTrend(store, tenant, current, inPeriod) {
  const retained = history(store, tenant)?.samples || [];
  const points = retained.filter(
    (point) => point.at.slice(0, 10) < current.at.slice(0, 10) && inPeriod(point.at),
  );
  if (inPeriod(current.at)) points.push(current);
  else {
    const sameDay = retained.at(-1);
    if (
      sameDay?.at.slice(0, 10) === current.at.slice(0, 10) &&
      sameDay.at <= current.at &&
      inPeriod(sameDay.at)
    )
      points.push(sameDay);
  }
  return points;
}
