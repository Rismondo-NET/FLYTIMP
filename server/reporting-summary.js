import { createHash } from 'node:crypto';
import { classifyFailure, classifyFailureForIssue } from './update-failure-classes.js';
export const noUserId = '00000000-0000-0000-0000-000000000000';
const reportStates = { S1: 'installed', S2: 'failed', SN1: 'notApplicable' };

// Earlier collectors preserved verified report codes even when the interpreted state was unknown.
function reportedDeviceState(row) {
  return row.state === 'unknown' && !row.conflicting
    ? (Object.hasOwn(reportStates, row.rawReportState) && reportStates[row.rawReportState]) ||
        row.state
    : row.state;
}

// Keep the newest observation per device only when every row shows the same skip.
export function devicesWithoutSignedInUser(rows, installContext) {
  const devices = new Map();
  if (installContext !== 'user') return devices;
  const otherOutcomes = new Set();
  for (const row of rows) {
    const { deviceId } = row;
    if (!deviceId || otherOutcomes.has(deviceId)) continue;
    const userId = row.userId?.trim();
    if (
      reportedDeviceState(row) !== 'notApplicable' ||
      row.conflicting ||
      (userId && userId !== noUserId) ||
      row.userPrincipalName?.trim()
    ) {
      devices.delete(deviceId);
      otherOutcomes.add(deviceId);
      continue;
    }
    const previous = devices.get(deviceId);
    const previousAt = Date.parse(previous?.reportedAt);
    const reportedAt = Date.parse(row.reportedAt);
    if (
      !previous ||
      reportedAt > previousAt ||
      (Number.isNaN(previousAt) && !Number.isNaN(reportedAt))
    )
      devices.set(deviceId, row);
  }
  return devices;
}

export const reportEvidenceFreshnessMs = 24 * 3600000;
// Shared by raw Intune reports and health-script markers (which call the code exitCode).
export const isWaiting = (row) =>
  row.state === 'failed' &&
  !row.conflicting &&
  classifyFailureForIssue({ ...row, errorCode: row.errorCode ?? row.exitCode }).class === 'waiting';
const states = new Set([
  'installed',
  'failed',
  'notInstalled',
  'uninstallFailed',
  'pendingInstall',
  'unknown',
  'notApplicable',
]);
// Lists retain counts and grouped timestamp windows, never device/user rows. Windows let the
// historical freshness count age correctly without reading a snapshot's full device population.
export function historySummary(record) {
  const rows = (record.devices?.rows || []).map((r) =>
      fresh(r, Date.parse(record.collectedAt), 86400000),
    ),
    devices = new Map(),
    windows = new Map();
  for (const row of rows) {
    if (!row.deviceId) continue;
    const time = Date.parse(row.reportedAt),
      old = devices.get(row.deviceId) || [Infinity, -Infinity, false];
    if (Number.isFinite(time)) {
      old[0] = Math.min(old[0], time);
      old[1] = Math.max(old[1], time);
    } else old[2] = true;
    devices.set(row.deviceId, old);
  }
  let undated = 0;
  for (const [min, max, unknown] of devices.values()) {
    if (unknown || !Number.isFinite(min)) {
      undated++;
      continue;
    }
    const key = JSON.stringify([min, max]);
    windows.set(key, (windows.get(key) || 0) + 1);
  }
  return {
    id: record.id,
    tenantId: record.tenantId,
    directoryId: record.directoryId,
    appId: record.appId,
    sequence: record.sequence,
    collectedAt: record.collectedAt,
    updatedAt: record.updatedAt,
    name: record.name,
    installContext: record.installContext || 'unknown',
    contextSource: record.contextSource || 'unknown',
    requiredVersion: record.requiredVersion,
    complete: record.complete,
    appStatus: record.appStatus,
    summary: {
      ...summarizeDeviceStatuses(rows, {
        available: !!record.devices?.complete || record.devices?.pages > 0,
        complete: !!record.devices?.complete,
      }),
      noSignedInUserDevices:
        record.devices?.complete === true
          ? devicesWithoutSignedInUser(rows, record.installContext).size
          : 0,
    },
    users: {
      complete: !!record.users?.complete,
      independent: !!record.users?.independent,
      observedUsers: record.users?.rows?.length || 0,
    },
    undated,
    freshnessWindows: [...windows].map(([key, count]) => [...JSON.parse(key), count]),
  };
}
/** What the lists read about a report. Another field needs another number in report-index.js. */
export function reportOverview(record, columns) {
  const { devices, users } = record,
    { summary, undated, freshnessWindows } = historySummary(record);
  return {
    appId: record.appId,
    directoryId: record.directoryId,
    name: record.name,
    recipeId: record.recipeId,
    requiredVersion: record.requiredVersion,
    installContext: record.installContext,
    contextSource: record.contextSource,
    origin: record.origin,
    startedAt: record.startedAt,
    collectedAt: record.collectedAt,
    complete: record.complete,
    appStatus: record.appStatus,
    appError: record.appError,
    assignments: record.assignments,
    devices: { complete: devices?.complete, error: devices?.error },
    users: {
      error: users?.error,
      conflicts: (users?.rows || []).filter((row) => row.conflicting).length,
    },
    // An opened report shows a missing `complete` as complete, unlike the history.
    summary: { ...summary, complete: devices?.complete === undefined || devices.complete },
    undated,
    freshnessWindows: compactWindows(freshnessWindows, record.collectedAt),
    parts: deviceParts([columns]),
    // Figures that are merged from several reports stay valid as long as this is the same.
    fingerprint: columnsFingerprint(columns),
  };
}
export const columnsFingerprint = (columns) =>
  createHash('sha256').update(JSON.stringify(columns)).digest('hex');
/** One outcome for each reported device; a device with contradicting rows is unknown. */
export const reportDeviceOutcomes = (record) =>
  deviceOutcomes(record).map(({ code, ...outcome }) => outcome);
function deviceOutcomes(record) {
  const rows = (record.devices?.rows || []).map((row) =>
      fresh(row, Date.parse(record.collectedAt), reportEvidenceFreshnessMs),
    ),
    skipped =
      record.devices?.complete === true
        ? devicesWithoutSignedInUser(rows, record.installContext)
        : new Map(),
    codes = new Map(),
    devices = new Map();
  for (const row of rows)
    if (row.deviceId) {
      if (/^(?:failed|uninstallFailed|pendingInstall)$/.test(row.state) && Number(row.errorHex))
        codes.set(row.deviceId, codes.get(row.deviceId) || row.errorHex);
      const states = devices.get(row.deviceId) || new Set();
      // Deferred installation remains pending work for rollout health.
      states.add(isWaiting(row) ? 'pendingInstall' : row.state);
      devices.set(row.deviceId, states);
    }
  return [...devices].map(([deviceId, states]) => ({
    deviceId,
    state: states.size === 1 ? [...states][0] : 'unknown',
    code: (states.size === 1 && codes.get(deviceId)) || null,
    ...(skipped.has(deviceId) ? { noSignedInUser: true } : {}),
  }));
}
/** What one report says about each device: the devices of each outcome and code with all their
 * report dates. A reader of every application at once uses this, where the full reports of a large
 * customer are gigabytes. */
export function reportColumns(record) {
  const groups = new Map(),
    dates = new Map();
  for (const { deviceId, reportedAt } of record.devices?.rows || []) {
    const id = deviceId || null;
    if (!dates.has(id)) dates.set(id, []);
    dates.get(id).push(Date.parse(reportedAt));
  }
  for (const { deviceId, state, code, noSignedInUser = false } of deviceOutcomes(record)) {
    const key = JSON.stringify([state, code, noSignedInUser]);
    if (!groups.has(key)) groups.set(key, { state, code, noSignedInUser, ids: [], dates: [] });
    groups.get(key).ids.push(deviceId);
    groups.get(key).dates.push(dates.get(deviceId));
  }
  return {
    appId: record.appId,
    optional: isOptional(record.assignments),
    groups: [...groups.values()],
    unidentifiedDates: dates.get(null) || [],
  };
}
/** Every device of a report with its report dates; those of rows without a device come last. */
export const columnDates = ({ groups, unidentifiedDates }) => [
  ...groups.flatMap(({ ids, dates }) => ids.map((id, index) => [id, dates[index]])),
  [null, unidentifiedDates],
];
// Users choose an app for themselves when nothing requires or removes it.
const isOptional = (assignments) => {
  const intents = (assignments?.rows || [])
    .filter(
      (row) => !String(row.target?.['@odata.type']).endsWith('exclusionGroupAssignmentTarget'),
    )
    .map((row) => row.intent);
  return (
    assignments?.complete === true &&
    intents.length > 0 &&
    intents.every((intent) => /^available/.test(intent))
  );
};
// The result that decides when several deployments report on a device, and the figure it counts in.
const verdicts = {
  failed: 'failed',
  uninstallFailed: 'failed',
  pendingInstall: 'waiting',
  installed: 'installed',
  unknown: 'unknown',
  notInstalled: 'notInstalled',
  notChosen: 'notChosen',
  notApplicable: 'notApplicable',
};
const verdictOrder = Object.keys(verdicts);
/** Every device of the given columns once, with the result that decides about it. */
export function deviceVerdicts(reports) {
  const devices = new Map();
  for (const { appId, optional, groups } of reports)
    for (const { state: reported, code = null, noSignedInUser, ids } of groups) {
      const state = optional && reported === 'notInstalled' ? 'notChosen' : reported;
      for (const id of ids) {
        const old = devices.get(id);
        if (!old) devices.set(id, { appId, state, code, noSignedInUser });
        else {
          old.noSignedInUser &&= noSignedInUser;
          if (verdictOrder.indexOf(state) < verdictOrder.indexOf(old.state))
            Object.assign(old, { appId, state, code });
        }
      }
    }
  return devices;
}
/** How many devices have which result. Every figure and every reason of a page comes from these
 * parts, so they always describe the same devices. */
export function deviceParts(reports) {
  const parts = new Map();
  for (const verdict of deviceVerdicts(reports).values()) {
    const key = JSON.stringify(Object.values(verdict));
    if (!parts.has(key)) parts.set(key, { ...verdict, devices: 0 });
    parts.get(key).devices++;
  }
  return [...parts.values()];
}
/** The figures of one or more deployments. Each reporting device is in exactly one of them.
 * @param {ReturnType<typeof deviceParts>} parts */
export function deviceFigures(parts) {
  const figures = {
    reporting: 0,
    installed: 0,
    failed: 0,
    waiting: 0,
    unknown: 0,
    notInstalled: 0,
    notChosen: 0,
    notApplicable: 0,
    noSignedInUserDevices: 0,
  };
  for (const { state, noSignedInUser, devices } of parts) {
    figures.reporting += devices;
    figures[verdicts[state]] += devices;
    if (noSignedInUser) figures.noSignedInUserDevices += devices;
  }
  return figures;
}
const nextSteps = {
  wait: 'No action needed. Intune tries again by itself.',
  revision: 'Open the application and rebuild or update the package.',
  investigate: 'Open one affected device and read its install log.',
};
const reasonOf = ({ state, code }) => {
  if (!['failed', 'waiting'].includes(verdicts[state])) return null;
  const result = classifyFailure({ errorHex: code ?? undefined });
  return { ...result, id: `${state}:${result.entryId || code || 'none'}` };
};
/** The figure and the reason that count a device; the same ones its part is counted in. */
export const countedAs = (verdict) => ({
  result: verdicts[verdict.state],
  reason: reasonOf(verdict)?.id,
});
/** Why devices failed or still wait, in plain words, the most devices first.
 * @param {ReturnType<typeof deviceParts>} parts */
export function failureReasons(parts) {
  const reasons = new Map();
  for (const part of parts) {
    const { state, code, appId, devices } = part,
      result = reasonOf(part);
    if (!result) continue;
    const waiting = verdicts[state] === 'waiting',
      reason = reasons.get(result.id) || {
        id: result.id,
        waiting,
        title: result.entryId
          ? result.title
          : code
            ? `Intune reported code ${code}`
            : waiting
              ? 'Waiting for the device'
              : 'Intune gave no reason',
        // The catalogue continues with technical background; a report needs the first sentence.
        explanation:
          result.explanation?.split(/(?<=[.!?])\s+(?=[A-Z])/)[0] ||
          (code
            ? 'FLYTIMP does not know this code. The install log on the device tells what went wrong.'
            : waiting
              ? 'The device has the assignment and has not finished it.'
              : 'The device reported a failure without a code.'),
        nextStep: waiting && !code ? nextSteps.wait : nextSteps[result.remedy],
        remedy: result.remedy,
        appIds: [],
        devices: 0,
      };
    reason.devices += devices;
    if (!reason.appIds.includes(appId)) reason.appIds.push(appId);
    reasons.set(result.id, reason);
  }
  return [...reasons.values()].sort(
    (a, b) => Number(a.waiting) - Number(b.waiting) || b.devices - a.devices,
  );
}

// A result that is two days old when it is collected stays old, so its exact age does not matter.
// Joining those keeps the overview small. The later ones stay exact, and so does every count.
const settledAgeMs = 2 * 86400000;
function compactWindows(windows, collectedAt) {
  const at = Date.parse(collectedAt),
    settled = windows.filter(([min]) => at - min > settledAgeMs);
  if (settled.length < 2) return windows;
  const newest = settled.reduce((latest, [min]) => Math.max(latest, min), -Infinity);
  return [
    [newest, newest, settled.reduce((sum, [, , count]) => sum + count, 0)],
    ...windows.filter(([min]) => !(at - min > settledAgeMs)),
  ];
}
export function historyListEntry(record, now, staleAfterMs) {
  const { freshnessWindows, undated, tenantId, directoryId, appId, ...entry } = record;
  return { ...entry, summary: agedSummary(record, now, staleAfterMs) };
}
/** The stored counts with the freshness figure as of now. */
export function agedSummary(record, now, staleAfterMs) {
  return {
    ...record.summary,
    staleOrUndatedDevices:
      record.undated +
      (record.freshnessWindows || []).reduce(
        (n, [min, max, count]) => n + (now - min > staleAfterMs || max > now + 300000 ? count : 0),
        0,
      ),
  };
}
export function fresh(row, now, staleAfterMs) {
  const state = reportedDeviceState(row);
  if (state !== row.state) {
    row = {
      ...row,
      state,
      confirmedInstallation: state === 'installed',
      installedVersion: state === 'installed' ? row.reportedVersion : null,
      applicability: state === 'notApplicable' ? 'not-applicable' : 'unknown',
    };
  }
  const time = Date.parse(row.reportedAt);
  return {
    ...row,
    ...(isWaiting(row) ? { waiting: true } : {}),
    freshness:
      !Number.isFinite(time) || time > now + 300000
        ? 'unknown'
        : now - time > staleAfterMs
          ? 'stale'
          : 'fresh',
  };
}
export function summarizeDeviceStatuses(rows, { available = true, complete = true } = {}) {
  const counts = Object.fromEntries([...states].map((s) => [s, 0])),
    devices = new Map();
  let unidentified = 0;
  for (const row of rows) {
    if (!row.deviceId) {
      unidentified++;
      continue;
    }
    if (!devices.has(row.deviceId)) devices.set(row.deviceId, []);
    devices.get(row.deviceId).push(row);
  }
  let conflicts = 0,
    stale = 0;
  for (const values of devices.values()) {
    // The same reading as deviceOutcomes: postponed is pending work, so it contradicts a failure
    // of another user but not an installation that is still pending.
    const outcomes = new Set(values.map((r) => (isWaiting(r) ? 'pendingInstall' : r.state))),
      conflict = outcomes.size > 1 || values.some((r) => r.conflicting);
    const state = conflict ? 'unknown' : values.every(isWaiting) ? 'waiting' : [...outcomes][0];
    counts[state] = (counts[state] || 0) + 1;
    if (conflict) conflicts++;
    if (values.some((r) => r.freshness !== 'fresh')) stale++;
  }
  return {
    available,
    complete,
    population: 'Observed distinct devices; assignment eligibility is unknown',
    observedDevices: devices.size,
    observations: rows.length,
    unidentifiedObservations: unidentified,
    counts: available ? counts : null,
    conflictingDevices: conflicts,
    staleOrUndatedDevices: stale,
    eligibleDevices: null,
    successRate: null,
    gateEligible: false,
  };
}
