import { createHash } from 'node:crypto';
import { z } from 'zod';
import { requiredRolloutRings, usesAutomaticRings } from './automatic-rings.js';
import { cleanupText } from './cleanup-history.js';
import { compareVersions, nextRing } from './domain.js';
import { isWaiting } from './reporting-summary.js';
import { failureLimit, firstWrite, publicRollout, rolloutReport } from './ring-failure-breaker.js';
import { classifyFailure, failureCatalogue, failureHex } from './update-failure-classes.js';

const hour = 3600000;
const askAfterMs = 7 * 24 * hour;
const problem = (message, status) => {
  throw Object.assign(Error(message), { status });
};

/** Something of this stage was intended or written. Preparation alone does not begin a stage. */
export const begun = (ring) =>
  !!(
    ring.status === 'assigned' ||
    ring.assignmentPending ||
    ring.assignmentIntendedAt ||
    ring.assignmentFirstWrittenAt ||
    ring.assignmentIds?.length
  );

// A stop marks what it is about: the trip of the breaker, or the stage that the check held back. Every
// version removes both marks when it resumes, also FLYTIMP 0.58.0, which does not know a stop.
export const stopped = (rollout, stop) => ({
  ...rollout,
  status: 'paused',
  stageStop: stop,
  ...(rollout.breakerEvidence?.state === 'tripped'
    ? { breakerEvidence: { ...rollout.breakerEvidence, stoppedAt: stop.at } }
    : {
        rings: rollout.rings.map((ring, index) =>
          index === stop.index
            ? { ...ring, status: 'error', error: stop.title, code: 'STAGE_STOPPED' }
            : ring,
        ),
      }),
});
function isStopped({ status, stageStop, rings, breakerEvidence }) {
  const { status: held, code } = rings[stageStop.index] || {};
  return (
    status === 'paused' &&
    (breakerEvidence?.state === 'tripped'
      ? breakerEvidence.stoppedAt === stageStop.at
      : held === 'error' && code === 'STAGE_STOPPED')
  );
}
const withoutErrors = (rings, code) =>
  rings?.map((ring) =>
    ring.status === 'error' && ring.code?.startsWith(code)
      ? { ...ring, status: 'pending', error: undefined }
      : ring,
  );
// A stage that began without a device list and that another one follows cannot be checked: Intune
// cannot list its devices, it was the last stage then, or a version without the check sent it. The
// check ends with it. An empty list is a list.
function checkEnded({ rings = [] }) {
  const last = rings.findLastIndex(begun);
  return last >= 0 && last < rings.length - 1 && !rings[last].members;
}
// Without its mark a stop is over. Only an active rollout waits for reports, and only before a stage
// that has not begun. Both hold for every
// reader, not only for the next write, and so does the end of the check.
export const resultsOfStatus = (rollout) => ({
  ...rollout,
  ...(rollout.stageCheck && checkEnded(rollout) ? { stageCheck: undefined } : {}),
  ...(rollout.stageStop && !isStopped(rollout)
    ? { stageStop: undefined, rings: withoutErrors(rollout.rings, 'STAGE_STOPPED') }
    : {}),
  ...(rollout.stageWait &&
  (rollout.status !== 'active' ||
    checkEnded(rollout) ||
    begun(rollout.rings[rollout.stageWait.index] || {}))
    ? { stageWait: undefined }
    : {}),
});

/** What a rollout says now about the results of its stages. That belongs to the directory they come
 * from. */
export function currentResults(stored, directoryId) {
  const rollout = resultsOfStatus(stored);
  if ((rollout.healthDirectoryId ?? rollout.directoryId ?? directoryId) === directoryId)
    return rollout;
  const { stageStop, stageWait, stagePassed, breakerEvidence, pauseReason, deliveryRetry, ...row } =
    rollout;
  return {
    ...row,
    ...(pauseReason && pauseReason !== 'failure breaker' ? { pauseReason } : {}),
    ...(deliveryRetry && !deliveryRetry.code?.startsWith('STAGE_') ? { deliveryRetry } : {}),
    rings: withoutErrors(row.rings, 'STAGE_'),
    // Its results stay out of view, so nobody can accept them here. A trip of the breaker can come
    // from a version without the review.
    ...(stageStop || (rollout.status === 'paused' && breakerEvidence?.state === 'tripped')
      ? { stoppedElsewhere: true }
      : {}),
  };
}
/** A rollout without device lists, for responses that carry every rollout. */
export function shownRollout(rollout, directoryId) {
  const row = publicRollout(currentResults(rollout, directoryId));
  return {
    ...row,
    ...(row.rings ? { rings: row.rings.map(({ members, ...ring }) => ring) } : {}),
    ...(row.stageStop ? { stageStop: { ...row.stageStop, devices: undefined } } : {}),
  };
}

/** What the check keeps in a stored rollout. */
export function stagesForStorage(stored) {
  const rollout = resultsOfStatus(stored),
    { status, code, rings = [] } = rollout,
    // The devices of a stage decide about the next one only. A rollout its update policy cancelled
    // can start again and still needs them.
    decided = status === 'completed' || (status === 'cancelled' && !code?.startsWith('WRITE_'));
  return {
    ...rollout,
    ...(rings.some((ring) => ring.members)
      ? {
          rings: rings.map((ring, index) =>
            decided || rings[index + 1]?.status === 'assigned'
              ? { ...ring, members: undefined }
              : ring,
          ),
        }
      : {}),
  };
}

// The stage that is due now, whether or not it still needs an approval.
const dueStage = (rollout, now) =>
  nextRing(
    {
      ...rollout,
      rings: (rollout.rings || []).map((ring) => ({ ...ring, approvedAt: 'preview' })),
    },
    now,
  );

// The stage that is due now and still needs the results of the stage before it. An approval the
// stage requires is a separate decision and does not delay the check.
export function stageToCheck(rollout, now) {
  if (!resultsOfStatus(rollout).stageCheck) return null;
  const index = dueStage(rollout, now),
    ring = rollout.rings[index];
  return index > 0 && !ring.continuedAt && !begun(ring) ? index : null;
}

/** The stage that waits for nothing but its approval: it has no check, or the ring pass stored that
 * its check passed. */
export function approvalDue(rollout, now) {
  const index = dueStage(rollout, now),
    ring = rollout.rings?.[index];
  return ring?.requireApproval &&
    !ring.approvedAt &&
    (rollout.stagePassed === index || stageToCheck(rollout, now) === null)
    ? index
    : null;
}

// Whether the devices of a stage will be read. A stage no other follows is never judged, and a
// filter is evaluated on the device, so such a stage cannot be counted.
const readsDevices = (rings, index) =>
  index >= 0 &&
  index < rings.length - 1 &&
  !begun(rings[index]) &&
  rings[index].intent === 'required' &&
  !rings[index].filter?.id;
// Only the stage that begins next counts: if it cannot be counted, the check ends with it.
const nextReadsDevices = (rings) =>
  !!rings &&
  readsDevices(
    rings,
    rings.findIndex((ring) => !begun(ring)),
  );

/** Whether an open rollout, or one that automatic updates will create, reads devices of a stage. */
export function stagesReadDevices(store, tenantId, directoryId) {
  const saved = store.get('healthPolicy', tenantId, tenantId),
    template = store.get('ringTemplate', tenantId)?.rings;
  return (
    store
      .all('rollout', tenantId)
      .map(resultsOfStatus)
      .some(
        ({ stageCheck, status, healthDirectoryId, rings }) =>
          stageCheck &&
          healthDirectoryId === directoryId &&
          ['active', 'paused'].includes(status) &&
          nextReadsDevices(rings),
      ) ||
    (!(saved && saved.directoryId === directoryId) &&
      store
        .all('subscription', tenantId)
        .some(
          (sub) =>
            usesAutomaticRings(sub) &&
            nextReadsDevices(requiredRolloutRings(sub.rings || template)),
        ))
  );
}

const deviceType = '#microsoft.graph.device',
  mostDevices = 100000,
  isText = (value) => typeof value === 'string' && value !== '';
const need = (valid) => {
  if (!valid) throw Error('Graph returned an incomplete answer.');
};
// The device IDs of a group, or null if a valid answer says that they cannot be counted.
async function groupDevices(graph, tenant, id) {
  const path = `/groups/${encodeURIComponent(id)}`,
    meta = await graph.request(tenant, `${path}?$select=id,securityEnabled,groupTypes,visibility`);
  need(typeof meta?.securityEnabled === 'boolean' && Array.isArray(meta.groupTypes));
  if (
    !meta.securityEnabled ||
    meta.groupTypes.includes('DynamicMembership') ||
    meta.visibility === 'HiddenMembership'
  )
    return null;
  const members = await graph.list(tenant, `${path}/members`);
  need(members.every((member) => isText(member?.['@odata.type'])));
  if (members.some((member) => member['@odata.type'] !== deviceType)) return null;
  need(members.every((member) => isText(member.deviceId)));
  return members.map((member) => member.deviceId.toLowerCase());
}
// The managed devices of a stage, or undefined if they cannot be counted. The groups are read
// first: most stages that cannot be counted need no further permission.
async function stageDevices(graph, tenant, rings, index) {
  const [included, excluded] = await Promise.all(
    [rings[index].groupIds, rings.flatMap((ring) => ring.excludeGroupIds || [])].map((ids) =>
      Promise.all([...new Set(ids)].map((id) => groupDevices(graph, tenant, id))),
    ),
  );
  if ([...included, ...excluded].includes(null)) return undefined;
  const without = new Set(excluded.flat()),
    ids = [...new Set(included.flat())].filter((id) => !without.has(id));
  if (!ids.length) return [];
  if (ids.length > mostDevices) return undefined;
  const managed = await graph.list(
      tenant,
      '/deviceManagement/managedDevices?$select=id,azureADDeviceId,operatingSystem&$top=999',
    ),
    wanted = new Map(ids.map((id) => [id, []]));
  let readable = true;
  for (const device of managed) {
    need(isText(device?.id));
    const { azureADDeviceId: id } = device;
    if (typeof id === 'string') wanted.get(id.toLowerCase())?.push(device);
    else readable &&= id === null;
  }
  const found = [...wanted.values()];
  need(found.flat().every((device) => typeof device.operatingSystem === 'string'));
  need(readable || found.every((devices) => devices.length));
  return found.every((devices) => devices.length === 1 && devices[0].operatingSystem === 'Windows')
    ? found.map(([device]) => device.id).sort()
    : undefined;
}

// Taken before the first write of a stage: its devices, or nothing if a valid answer says that they
// cannot be counted. Any other failure is retried like a server error. An exclusion of any stage
// applies to the whole app.
export async function stageMembers(graph, tenant, rollout, index) {
  const { id, stageCheck, rings } = resultsOfStatus(rollout);
  if (!stageCheck || !readsDevices(rings, index)) return undefined;
  try {
    return await stageDevices(graph, tenant, rings, index);
  } catch (error) {
    // What Graph says can name things of the directory, so it stays in the server log.
    console.error('ring.devices.unread', id, cleanupText(error.message));
    throw Object.assign(
      Error(
        `Intune did not list the devices of “${rings[index].name}”. Check that this customer granted Group.Read.All, Device.Read.All and DeviceManagementManagedDevices.Read.All, then choose “Resume rollout”.`,
      ),
      { status: 503, code: 'STAGE_DEVICES_UNREAD' },
    );
  }
}

/** The latest report of the application, with its device times as this rollout reads them. */
export const latestReport = (store, rollout) =>
  rolloutReport(
    rollout,
    store.get(
      'deploymentTelemetry',
      JSON.stringify([rollout.tenantId, rollout.appId]),
      rollout.tenantId,
    ),
  );
const usableReport = (rollout, report, now) =>
  report?.appId === rollout.appId &&
  report.directoryId === (rollout.healthDirectoryId ?? rollout.directoryId) &&
  !!report.requiredVersion &&
  compareVersions(report.requiredVersion, rollout.version) === 0 &&
  report.devices?.complete === true &&
  Date.parse(report.collectedAt) <= now;

function outcome(row, version) {
  if (row.conflicting || isWaiting(row)) return null;
  if (row.state === 'installed')
    return !row.installedVersion || compareVersions(row.installedVersion, version) === 0
      ? 'installed'
      : null;
  return ['failed', 'notApplicable'].includes(row.state) ? row.state : null;
}

// One result per device, from reports after the stage began, with its newest row. Different results
// of one device count as none and are unclear.
function deviceResults(rollout, ring, report, now) {
  const devices = new Map();
  if (!usableReport(rollout, report, now)) return devices;
  const start = stageStart(ring),
    collected = Date.parse(report.collectedAt);
  for (const row of report.devices.rows) {
    if (!row.deviceId) continue;
    const at = Date.parse(row.reportedAt),
      result = at > start && at <= collected ? outcome(row, rollout.version) : undefined,
      unclear = result === null && !!row.conflicting,
      previous = devices.get(row.deviceId);
    if (!previous || previous.result === undefined)
      devices.set(row.deviceId, { result, unclear, row, at });
    else if (result !== undefined) {
      if (result !== previous.result) Object.assign(previous, { result: null, unclear: true });
      if (at > previous.at) Object.assign(previous, { row, at });
    }
  }
  return devices;
}
// A stage whose assignments all existed in Intune before counts from the moment it was taken up.
const stageStart = (ring) => Date.parse(firstWrite(ring) ?? ring.assignmentStartedAt);

/** Judge the stage before `index` by its devices. Pure: the same arguments give the same result. */
export function judgeStage(rollout, index, report, now) {
  const ring = rollout.rings[index - 1],
    members = new Set(ring.members),
    total = members.size,
    devices = [...deviceResults(rollout, ring, report, now)].filter(([id]) => members.has(id)),
    reported = devices.filter(([, { result }]) => result).length,
    failures = devices.filter(([, { result }]) => result === 'failed').map(([, { row }]) => row),
    tooMany = failures.length * 10 > total,
    // The limit of the failure breaker too, for all results since the stage began: its window can
    // end while the next stage waits for reports.
    atLimit = failures.length >= failureLimit(reported),
    needed = Math.max(1, Math.ceil(total * 0.8)),
    enough = reported >= needed,
    current =
      usableReport(rollout, report, now) &&
      report.complete === true &&
      now - Date.parse(report.collectedAt) <= 48 * hour,
    elapsed = now - stageStart(ring);
  return {
    result:
      tooMany || atLimit
        ? 'failed'
        : enough && current
          ? 'passed'
          : elapsed >= askAfterMs
            ? 'silent'
            : 'waiting',
    days: Math.floor(elapsed / (24 * hour)),
    asksAt: new Date(stageStart(ring) + askAfterMs).toISOString(),
    needed,
    reported,
    total,
    enough,
    failures,
    ...(atLimit && !tooMany ? { total: reported, counted } : {}),
  };
}

const counted = ' that reported';
/** What the failure breaker found, in the terms of the check. It counts the devices that reported. */
export function breakerCheck({ reported, failedDeviceIds, windowByDevice }, report) {
  const failure = (deviceId) => {
    const { at } = windowByDevice[deviceId];
    return (
      report?.devices?.rows?.find(
        (row) =>
          row.deviceId === deviceId && row.state === 'failed' && Date.parse(row.reportedAt) === at,
      ) ?? { deviceId, reportedAt: new Date(at).toISOString() }
    );
  };
  return {
    result: 'failed',
    failures: failedDeviceIds.map(failure),
    total: reported,
    counted,
  };
}

function reasonOf(row) {
  const code = failureHex(row.errorHex ?? row.errorCode),
    known = classifyFailure(row);
  if (known.entryId)
    return {
      title: known.title,
      explanation:
        known.class === 'unknown'
          ? known.explanation
          : failureCatalogue.classes[known.class].meaning,
      code,
    };
  return {
    title: code ? 'Error ' + code : 'No reason reported',
    explanation: code
      ? 'FLYTIMP does not know this error. The package log on the device has the details.'
      : 'Intune reported no reason. The package log on the device has the details.',
    code,
  };
}
function commonReason(rows) {
  const titles = new Map();
  for (const row of rows) {
    const { title } = reasonOf(row);
    titles.set(title, (titles.get(title) || 0) + 1);
  }
  const [title] = [...titles].sort((a, b) => b[1] - a[1])[0] || [];
  return title ? `${titles.size > 1 ? 'Most common reason' : 'Reason'}: ${title}. ` : '';
}

const plural = (count) => (count === 1 ? 'device' : 'devices');
const updateName = (store, rollout) =>
  `${(rollout.recipeId && store.get('recipe', rollout.recipeId, rollout.tenantId)?.name) || 'Application'} ${rollout.version}`;
function evidence(stage, update, check, when) {
  const { result, reported, total, enough, failures, counted = '' } = check;
  if (result === 'failed')
    return `${update} fails on ${failures.length} of ${total} ${plural(total)}${counted}`;
  if (!total) return `“${stage}” has no devices that can report ${update}`;
  if (enough) return `Intune sent no current, complete report for ${update} ${when}`;
  if (!reported) return `No device reported ${update} ${when}`;
  return `Only ${reported} of ${total} ${plural(total)} reported ${update} ${when}`;
}

export const refreshReport = (appId) => ({
  type: 'device-report',
  id: appId,
  label: 'Refresh report',
  collect: true,
});
/** What Overview, the application and the rollout say while a stage waits for device results. */
export function stageWait(store, rollout, index, check) {
  const [stage, next] = rollout.rings.slice(index - 1),
    { total, enough, needed, asksAt } = check,
    update = updateName(store, rollout),
    [until, otherwise] = !total
      ? ['', 'nothing changes']
      : enough
        ? [' for one', 'none arrives']
        : [` until at least ${needed} report`, 'they do not'];
  return {
    index,
    title: `${update} waits for device reports`,
    detail: `${evidence(stage.name, update, check, 'so far')}. “${next.name}” waits${until}. If ${otherwise}, FLYTIMP asks you on ${asksAt.slice(0, 10)}.`,
  };
}

// What Overview, the notification, the rollout and the dialog say about a stop.
export function stageStop(store, rollout, index, check, now) {
  const { days, failures } = check,
    stage = rollout.rings[index - 1].name;
  return {
    index,
    at: new Date(now).toISOString(),
    failed: failures.length,
    title: evidence(stage, updateName(store, rollout), check, `in ${days} days`),
    detail: `${commonReason(failures)}Assignments already sent stay in effect. FLYTIMP sends no others until you decide.`,
    devices: failures.map(
      ({ deviceId, reportedAt, deviceName, userName, userPrincipalName, errorCode, errorHex }) => ({
        deviceId,
        reportedAt,
        deviceName,
        userName,
        userPrincipalName,
        errorCode,
        errorHex,
      }),
    ),
  };
}

/** The audit entry of a stop, or of its end. Its sentence is also the one notification. */
export const stopEntry = (store, rollout, sentence) => ({
  rolloutId: rollout.id,
  directoryId:
    rollout.healthDirectoryId ??
    rollout.directoryId ??
    store.get('tenant', rollout.tenantId).directoryId,
  message: sentence(updateName(store, rollout)),
});
const staysStopped = (update) =>
  `The update to ${update} stays stopped. FLYTIMP sends no further assignments. Those already sent stay in effect, and their devices can still install it.`;
/** Call in a transaction, together with what the cancellation belongs to. */
export function cancelRollout(store, rollout, actor) {
  store.put('rollout', { ...rollout, status: 'cancelled' });
  if (resultsOfStatus(rollout).stageStop)
    store.audit(actor, rollout.tenantId, 'rollout.cancel', stopEntry(store, rollout, staysStopped));
}

const later = {
  installed: {
    title: 'Installed since',
    explanation: 'The latest report shows a successful installation.',
  },
  notApplicable: {
    title: 'Not applicable since',
    explanation: 'The latest report says that this device does not need the update.',
  },
  unclear: {
    title: 'No clear result yet',
    explanation: 'The latest report has different results for this device.',
  },
};

// The stored failure of a device, or what the newest stored report says about it since.
function reviewRow(stored, latest) {
  const newer = latest?.result && latest.at > Date.parse(stored.reportedAt),
    row = newer ? latest.row : stored;
  return {
    device: stored.deviceName || 'Name unavailable',
    user: row.userPrincipalName || row.userName || '—',
    ...(later[latest?.unclear ? 'unclear' : newer && latest.result] || reasonOf(row)),
  };
}

// The stage after the stopped one can have some of its assignments already, or one that Intune did not
// confirm yet.
const partOf = (ring) =>
  !ring || !begun(ring)
    ? undefined
    : ring.assignmentIds?.length && !ring.assignmentPending
      ? 'sent'
      : 'unconfirmed';
const partNote = {
  sent: (name) => ` Part of “${name}” already has the update.`,
  unconfirmed: (name) => ` Part of “${name}” may already have the update.`,
};
// What the dialog shows, with a revision of the rollout, its stop and the stages as configured now.
function review(store, worker, tenant, id) {
  const rollout = store.get('rollout', id, tenant.id),
    stop = rollout && currentResults(rollout, tenant.directoryId).stageStop;
  if (!stop) problem('This update no longer needs a decision. Refresh the page.', 409);
  const { canContinue, note, rings } = worker.continuation(tenant, rollout),
    next = rings[stop.index],
    due = Date.parse(rings[stop.index - 1]?.assignedAt) + next?.delayHours * hour,
    latest = deviceResults(
      rollout,
      rollout.rings[stop.index - 1],
      latestReport(store, rollout),
      store.now(),
    );
  const held = rollout.rings[stop.index],
    part = held?.assignmentIds?.length ? 'sent' : partOf(held);
  const view = {
    title: stop.title,
    detail: stop.detail + (part ? partNote[part](held.name) : ''),
    update: updateName(store, rollout),
    canContinue,
    note,
    next: next
      ? {
          name: next.name,
          part: partOf(next),
          approval: !!next.requireApproval && !next.approvedAt,
          due: due > store.now() ? new Date(due).toISOString() : undefined,
        }
      : null,
    last: stop.index === rings.length - 1,
    rows: stop.devices
      .map((stored) => reviewRow(stored, latest.get(stored.deviceId)))
      .sort((a, b) => a.device.localeCompare(b.device)),
    revision: createHash('sha256')
      .update(JSON.stringify([rollout, canContinue, note, rings]))
      .digest('hex'),
  };
  return { rollout, rings, view };
}

/** A stop is decided with its results in view, never by a general action. */
export function assertNoStop(store, tenant, rollout, action) {
  const { stageStop, stoppedElsewhere } = currentResults(rollout, tenant.directoryId);
  if (stoppedElsewhere && action !== 'cancel')
    problem(
      'This rollout belongs to another Intune directory. Connect that directory again to review it, or cancel its future stages.',
      409,
    );
  if (stageStop && action !== 'approve')
    problem(
      `${updateName(store, rollout)} stopped and needs a decision. Choose “Review update” on Overview.`,
      409,
    );
}

export function registerStoppedUpdates(scoped, { store, worker, changeRollout }) {
  const operator = (req, res, next) =>
    ['operator', 'admin'].includes(req.user.role)
      ? next()
      : res.status(403).json({ error: 'An operator or administrator can decide this update.' });
  scoped.get('/stopped-updates/:id', operator, (req, res) =>
    res.json(review(store, worker, req.tenant, req.params.id).view),
  );
  scoped.post('/stopped-updates/:id', operator, (req, res) => {
    const { action, revision } = z
      .object({ action: z.enum(['continue', 'stop']), revision: z.string() })
      .strict()
      .parse(req.body);
    // No await between the check and the write: the first decision wins.
    const { rollout, rings, view } = review(store, worker, req.tenant, req.params.id);
    if (revision !== view.revision)
      problem('This update changed. Open it again to review it.', 409);
    if (action === 'stop')
      changeRollout(req.tenant, rollout.id, 'cancel', {}, req.user.id, {
        audit: stopEntry(store, rollout, staysStopped),
      });
    else if (!view.canContinue) problem(`This update cannot continue. ${view.note}`, 409);
    else {
      if (view.next)
        rings[rollout.stageStop.index] = {
          ...rings[rollout.stageStop.index],
          continuedAt: new Date(store.now()).toISOString(),
          continuedBy: req.user.id,
        };
      changeRollout(req.tenant, rollout.id, 'resume', {}, req.user.id, {
        rings,
        audit: stopEntry(store, rollout, (update) =>
          view.next
            ? `The update to ${update} continues with “${view.next.name}”${view.next.approval ? ' after its approval' : view.next.due ? ' after its delay' : ''}.`
            : `The update to ${update} is complete. No further stage follows.`,
        ),
      });
    }
    res.json({ ok: true });
  });
}
