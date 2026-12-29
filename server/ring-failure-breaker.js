import { fresh, isWaiting } from './reporting-summary.js';
import { compareVersions } from './domain.js';

const windowMs = 48 * 3600000;
const outcomeState = (row) =>
  row.conflicting ? 'unknown' : isWaiting(row) ? 'waiting' : row.state || 'unknown';
const savedState = (outcome) => outcome?.state ?? (outcome?.failed ? 'failed' : 'unknown');

function rememberOutcome(outcomes, deviceId, at, state, collectedAt) {
  const previous = outcomes.get(deviceId);
  const previousCollection = previous?.collectedAt ?? 0;
  if (
    !previous ||
    at > previous.at ||
    (at === previous.at && (!previous.state || collectedAt > previousCollection))
  )
    outcomes.set(deviceId, { at, state, collectedAt });
  else if (at === previous.at && collectedAt === previousCollection && state !== previous.state)
    outcomes.set(deviceId, { at, state: 'unknown', collectedAt });
}
/** So many failures stop a rollout, by the number of devices that reported. */
export const failureLimit = (reported) => Math.max(3, Math.ceil(reported / 10));

export function firstWrite(stage) {
  if (!stage) return undefined;
  if (Object.hasOwn(stage, 'assignmentFirstWrittenAt'))
    return stage.assignmentFirstWrittenAt ?? stage.assignmentIntendedAt;
  return stage.assignmentWrittenAt ?? stage.assignmentIntendedAt ?? stage.assignedAt;
}

/**
 * How a new rollout reads device times. Earlier versions read Intune's UTC times in the time zone of
 * the server. Which zone that was is not stored, so such a report cannot be corrected, and a rollout
 * is judged with one reading from its start to its end. It reads UTC unless the latest report of its
 * application is such an old one: then it is judged as those versions did.
 */
export function newReportReading(store, tenant, appId) {
  const report = store.get('deploymentTelemetry', JSON.stringify([tenant.id, appId]), tenant.id);
  return report && report.directoryId === tenant.directoryId && report.reportTimes !== 'utc'
    ? undefined
    : 'utc';
}
/** Whether a rollout or transition of the application is still judged as earlier versions did. */
export const readsEarlierTimes = (store, tenantId, appId) =>
  ['rollout', 'versionTransition'].some((kind) =>
    store
      .all(kind, tenantId)
      .some(
        (row) =>
          (row.appId ?? row.targetAppId) === appId &&
          !row.reportTimes &&
          row.status !== 'completed',
      ),
  );
/** The report as this rollout reads it. The collection stored both readings. */
export const rolloutReport = (rollout, report) =>
  report?.earlierDeviceRows && !rollout.reportTimes
    ? { ...report, devices: { ...report.devices, rows: report.earlierDeviceRows } }
    : report;

export function ringBreakerEvidence(rollout, tenant, latestReport, now) {
  if (rollout.failureBreaker !== true) return undefined;
  const report = rolloutReport(rollout, latestReport);
  const pending = rollout.rings.findIndex((ring) => ring.status !== 'assigned');
  if (pending < 0) return rollout.breakerEvidence;
  const index = pending - 1;
  const collected = Date.parse(report?.collectedAt);
  const inScope =
    report?.appId === rollout.appId &&
    report?.directoryId === tenant.directoryId &&
    collected <= now &&
    (!report.requiredVersion || compareVersions(report.requiredVersion, rollout.version) === 0);
  const previous = rollout.breakerEvidence;
  const stage = rollout.rings[index];
  const assigned = Date.parse(firstWrite(stage));
  const partialWrite = Date.parse(firstWrite(rollout.rings[pending]));
  const ends = assigned + windowMs;
  const observed = new Map(Object.entries(previous?.lastObservedByDevice || {}));
  const partial = previous?.partialStageBaseline;
  const baseline = new Map(
    Object.entries(
      (previous?.index === index
        ? previous.baselineByDevice
        : partial?.index === index
          ? partial.byDevice
          : undefined) || {},
    ),
  );
  const partialBaseline = new Map(
    Object.entries(partial?.index === pending ? partial.byDevice || {} : {}),
  );
  const window = new Map(
    Object.entries(
      (previous?.index === index
        ? previous.windowByDevice
        : partial?.index === index
          ? partial.windowByDevice
          : undefined) || {},
    ),
  );
  const partialWindow = new Map(
    Object.entries(
      partial?.index === pending && partial.at === partialWrite ? partial.windowByDevice || {} : {},
    ),
  );
  const captureBaseline = (id, at, state, collection) => {
    if (at <= assigned) rememberOutcome(baseline, id, at, state, collection);
    if (at <= partialWrite) rememberOutcome(partialBaseline, id, at, state, collection);
    if (at > assigned && at <= ends) rememberOutcome(window, id, at, state, collection);
    if (at > partialWrite && at <= partialWrite + windowMs)
      rememberOutcome(partialWindow, id, at, state, collection);
  };
  for (const [deviceId, outcome] of observed)
    captureBaseline(deviceId, outcome.at, savedState(outcome), outcome.collectedAt ?? 0);
  const complete = inScope && report.devices?.complete === true;
  const lastCompleteCollectionAt = complete
    ? Math.max(collected, previous?.lastCompleteCollectionAt ?? 0)
    : previous?.lastCompleteCollectionAt;
  const dated = (complete ? report.devices.rows || [] : [])
    .filter(
      (row) =>
        row.deviceId &&
        Date.parse(row.reportedAt) <= collected &&
        !!(row.requiredVersion || report.requiredVersion) &&
        compareVersions(row.requiredVersion || report.requiredVersion, rollout.version) === 0,
    )
    .map((row) => fresh(row, now, windowMs));
  for (const row of dated) {
    const at = Date.parse(row.reportedAt);
    const state = outcomeState(row);
    rememberOutcome(observed, row.deviceId, at, state, collected);
    captureBaseline(row.deviceId, at, state, collected);
  }
  const observation = {
    lastObservedByDevice: Object.fromEntries(observed),
    baselineByDevice: Object.fromEntries(baseline),
    ...(Number.isFinite(assigned) ? { windowByDevice: Object.fromEntries(window) } : {}),
    ...(Number.isFinite(lastCompleteCollectionAt) ? { lastCompleteCollectionAt } : {}),
    ...(Number.isFinite(partialWrite)
      ? {
          partialStageBaseline: {
            index: pending,
            at: partialWrite,
            byDevice: Object.fromEntries(partialBaseline),
            windowByDevice: Object.fromEntries(partialWindow),
          },
        }
      : {}),
  };
  if (pending === 0) return { state: 'waiting', ...observation };
  if (index <= (rollout.breakerAcknowledgedThrough ?? -1))
    return { ...rollout.breakerEvidence, state: 'acknowledged', index, ...observation };
  const failedDeviceIds = [];
  let reported = 0,
    known = 0;
  if (Number.isFinite(lastCompleteCollectionAt) && Number.isFinite(assigned)) {
    for (const [id, latest] of window) {
      if (latest.at <= assigned || latest.at > ends) continue;
      const state = savedState(latest);
      const before = savedState(baseline.get(id));
      if (baseline.has(id) && before === state) continue;
      reported++;
      if (state !== 'unknown') known++;
      if (state === 'failed' && before !== 'failed') failedDeviceIds.push(id);
    }
  }
  const failed = failedDeviceIds.length;
  const threshold = failureLimit(reported);
  const state =
    known < 3
      ? 'no-data'
      : failed >= threshold
        ? 'tripped'
        : now >= ends
          ? 'complete'
          : 'monitoring';
  const evidence = { state, index, failed, reported, threshold, ...observation };
  if (state !== 'tripped') return evidence;
  return { ...evidence, failedDeviceIds };
}

export function resumeRingBreaker(rollout) {
  if (rollout.breakerEvidence?.state !== 'tripped') return rollout;
  const { failedDeviceIds, stoppedAt, ...evidence } = rollout.breakerEvidence;
  return {
    ...rollout,
    pauseReason: undefined,
    breakerAcknowledgedThrough: evidence.index,
    breakerAcknowledgedDeviceIds: [
      ...new Set([...(rollout.breakerAcknowledgedDeviceIds || []), ...(failedDeviceIds || [])]),
    ],
    breakerEvidence: { ...evidence, state: 'acknowledged' },
  };
}

/** @returns {any} */
export function publicRollout({
  breakerEvidence,
  breakerAcknowledgedDeviceIds,
  reportTimes,
  ...rollout
}) {
  if (!breakerEvidence) return rollout;
  const {
    firstSeenByDevice,
    lastObservedByDevice,
    baselineByDevice,
    windowByDevice,
    lastCompleteCollectionAt,
    partialStageBaseline,
    failedDeviceIds,
    ...summary
  } = breakerEvidence;
  return { ...rollout, breakerEvidence: summary };
}

export function rolloutForStorage(rollout) {
  const terminal = ['completed', 'cancelled'].includes(rollout.status);
  const clearPending = (ring) =>
    ring.assignmentPending && !ring.assignmentPending.includes
      ? {
          ...ring,
          assignmentPending: undefined,
          assignmentIntendedAt: ring.assignmentFirstWrittenAt
            ? ring.assignmentIntendedAt
            : undefined,
        }
      : ring;
  return {
    ...(terminal ? publicRollout(rollout) : rollout),
    ...(rollout.reportTimes ? { reportTimes: rollout.reportTimes } : {}),
    ...(terminal && rollout.rings ? { rings: rollout.rings.map(clearPending) } : {}),
    ...(rollout.supersededRings
      ? { supersededRings: rollout.supersededRings.map(clearPending) }
      : {}),
  };
}
