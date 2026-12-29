import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { hash, recipeIdentity, canonical } from './reuse.js';
import { discoveryKey } from './domain.js';

import {
  classifySourceFailure,
  deterministicSourceCodes,
  sourceFailureCatalogue,
} from './source-failures.js';
export { deterministicSourceCodes } from './source-failures.js';
export function discoveryEvidence(recipe, manifestVersion, variants) {
  const { updatedAt, createdAt, ...revision } = recipe;
  return {
    sourceIdentity: recipeIdentity(recipe),
    manifestVersion,
    recipeRevision: hash(revision),
    variants: variants
      .map((v) => ({
        version: v.version,
        type: v.type,
        scope: v.scope || 'unknown',
        architecture: v.architecture,
        sha256: v.sha256?.toUpperCase(),
        installerType: v.installerType,
        ...(v.packageFormat ? { packageFormat: v.packageFormat } : {}),
        nestedInstallerType: v.nestedInstallerType,
        archiveInstaller: v.archiveInstaller,
        uri: v.uri,
        metadata: v.metadata,
        supported: v.supported,
      }))
      .sort((a, b) => canonical(a).localeCompare(canonical(b))),
  };
}
const timestamp = (value) => (typeof value === 'number' ? value : Date.parse(value));
const iso = (value) => new Date(value).toISOString();
const earlier = (a, b) => (Number.isFinite(timestamp(a)) && timestamp(a) < timestamp(b) ? a : b);
const later = (a, b) => (Number.isFinite(timestamp(a)) && timestamp(a) > timestamp(b) ? a : b);
export const sourceJobReference = (job) => job?.finishedAt || job?.startedAt || job?.createdAt;
export const laterReadClasses = new Set([
  'transient',
  'rate-limited',
  'upstream-content',
  'unclassified',
]);
const sourceCodes = new Set(
  sourceFailureCatalogue.entries.flatMap((entry) => entry.match.codes || []),
);
export function hasSourceFailureFacts(row) {
  return !!(
    row?.sourceEvidence ||
    row?.sourceFailure ||
    sourceCodes.has(row?.code) ||
    /^(SOURCE_|UPSTREAM_|MANIFEST_|GITHUB_)/.test(row?.code || '') ||
    row?.name === 'SourceFailureError' ||
    row?.name === 'UpstreamError' ||
    row?.httpStatus ||
    row?.upstreamHost ||
    row?.retryAfterMs !== undefined
  );
}
function putChanged(store, kind, row) {
  const old = store.get(kind, row.id, row.tenantId);
  return old && hash(old) === hash(row) ? old : store.put(kind, row);
}
export function sourceIssueClass(issue) {
  if (issue?.class) return issue.class;
  const evidence = issue?.evidence;
  const variants = evidence?.variants || issue?.variants || issue?.details?.alternatives;
  return classifySourceFailure({
    code: issue?.code,
    message: issue?.message,
    details: issue?.details,
    sourceEvidence: Array.isArray(variants) ? { ...evidence, variants } : evidence,
  }).class;
}
const issueClass = sourceIssueClass;
const decisionIssue = (issue) => issue && ['decision', 'configuration'].includes(issueClass(issue));
// Later passes, five minutes apart, queue the rest.
const versionChecksPerPass = 20;
const applicationVersion = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;
const shortDate = new Intl.DateTimeFormat('en', {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});

export function sourceIssuePresentation(
  issue,
  { application = 'this application', updatesEnabled = false, checksContinue = true } = {},
) {
  const hasInstallers = [
    issue.details?.rejectedVariants,
    issue.evidence?.variants,
    issue.details?.alternatives,
  ].some((rows) => Array.isArray(rows) && rows.length);
  const known = {
    NO_COMPATIBLE_VARIANT: hasInstallers
      ? [
          'Choose an installer',
          'The publisher offers installers, but none matches the settings saved in this profile.',
          'Compare the installers and review the profile settings.',
        ]
      : [
          'Check installer availability',
          'The last check found no installers for this profile.',
          'Check again for an installer.',
        ],
    INSTALL_CONTEXT_CONTRADICTION: [
      'Review who the app installs for',
      'The profile’s installation setting and its saved source settings disagree about who the app should install for.',
      'Edit the profile to review these settings.',
    ],
    PACKAGE_FORMAT_CHANGED: [
      'Review the new package format',
      'The publisher changed the package format. This profile cannot use the new package.',
      'Create a profile for the new package.',
    ],
    INSTALLER_VERSION_MISMATCH: [
      'Check the installer version',
      'The installer reports a different version from the one the publisher lists, so it was blocked from publishing.',
      'A package built from a matching installer clears this alert.',
    ],
    CUSTOM_DETECTION_REQUIRED: [
      'Review how the app is detected',
      'The published version needs a custom rule that tells Intune how to detect the installed app.',
      'Edit the profile to review detection.',
    ],
    CUSTOM_SOURCE_SCRIPT_SETUP: [
      'Review the script setup',
      'Script packages need a custom detection rule and a PNG icon.',
      'Edit the profile to review detection and the icon.',
    ],
    NO_NATIVE_ARM64: [
      'Review the processor architecture',
      'The source did not identify a native ARM64 installer for this profile.',
      'Edit the profile to review Architecture.',
    ],
    GITHUB_SELECTION_REQUIRED: [
      'Choose a download',
      'The release offers downloads that the saved settings cannot distinguish.',
      'Edit the profile to choose the download.',
    ],
    CUSTOM_SOURCE_NOT_FOUND: [
      'Review the source setup',
      'The configured custom source is unavailable for this customer.',
      'Edit the profile to select a source.',
    ],
    CUSTOM_SOURCE_VERSION_REQUIRED: [
      'Review the source setup',
      'The custom source is missing a verified version for this customer.',
      'Edit the profile to select a verified version.',
    ],
    SOURCE_HOST_NOT_APPROVED: [
      'Review approved download hosts',
      'The installer download uses a host this profile has not approved.',
      'Edit the profile to review Approved download hosts.',
    ],
    UPSTREAM_TLS_TRUST: [
      'Review the source connection',
      'The source’s certificate could not be verified.',
      'Review certificate trust and the source address.',
    ],
  };
  const labels = {
    decision: [
      'Review installer settings',
      'The source check could not select an installer using this profile’s settings.',
      'Edit the profile to review its installer settings.',
    ],
    configuration: [
      'Review the source setup',
      'The source could not be checked with the current setup.',
      'Edit the profile to review its source settings.',
    ],
    transient: [
      'Review delayed source checks',
      'The last attempt to check for a new installer was interrupted.',
    ],
    'rate-limited': [
      'Review delayed source checks',
      'The source temporarily limited how often it can be checked.',
    ],
    'upstream-content': [
      'Review source availability',
      'The last check could not verify an installer from the source.',
    ],
    unclassified: ['Review the source check', 'The last check for a new installer failed.'],
  };
  const [title, problem, next] =
    (Object.hasOwn(known, issue.code) ? known[issue.code] : undefined) ||
    labels[issueClass(issue)] ||
    labels.unclassified;
  const since = timestamp(issue.firstSeenAt);
  const started = Number.isFinite(since) ? shortDate.format(since) : '';
  const hold = updatesEnabled
    ? 'Automatic updates for ' +
      application +
      ' are on hold' +
      (issue.lastGoodVersion ? ' at ' + issue.lastGoodVersion : '') +
      (started ? ' since ' + started : '') +
      '.'
    : '';
  return {
    title,
    summary: [hold, problem, !hold && started && 'This started on ' + started + '.']
      .filter(Boolean)
      .join(' '),
    guidance:
      next ||
      (checksContinue
        ? 'Source checks will continue.'
        : 'Check again when the source is available.'),
  };
}

export const sourceUpdatesEnabled = (subscriptions, recipeId) =>
  subscriptions.some(
    (row) =>
      row.recipeId === recipeId && row.enabled && !row.paused && (row.autoBuild || row.autoPublish),
  );

export function sourceIssueOwnsJob(job, issue) {
  return !!(
    issue &&
    job?.tenantId === issue.tenantId &&
    job?.payload?.recipeId === issue.recipeId &&
    (job.sourceIssueId === issue.id || job.sourceIssueFingerprint === issue.fingerprint)
  );
}
export function laterReadEligible(job, issue, source) {
  const owned = sourceIssueOwnsJob(job, issue);
  if (deterministicSourceCodes.has(job.code) || (owned && decisionIssue(issue))) return false;
  const failure = classifySourceFailure(
    {
      ...job.sourceFailure,
      ...job,
      sourceEvidence: job.sourceEvidence || (owned ? issue.evidence : undefined),
    },
    { source },
  );
  return laterReadClasses.has(failure.class);
}
function normalizedCause(error) {
  return String(error.message || error.error || error.code || 'Source check failed')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?\b/g, '[time]')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '[time]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[id]')
    .replace(/\b((?:request|correlation|trace|job)[-_ ]?id\s*[:=]\s*)\S+/gi, '$1[id]')
    .replace(/\s+/g, ' ')
    .trim();
}
const conditionClasses = new Set(['transient', 'rate-limited', 'unclassified']);
function profileSourceHost(recipe) {
  // Metadata origins used by the source clients, not the installer download allow-list.
  if (recipe?.source === 'winget') return 'raw.githubusercontent.com';
  if (recipe?.source === 'vendor' && recipe.vendorFeed?.url)
    return new URL(recipe.vendorFeed.url).hostname;
  if (recipe?.source === 'github') return 'api.github.com';
  if (recipe?.source === 'manual' && recipe.manualUrl) {
    try {
      return new URL(recipe.manualUrl).hostname;
    } catch {}
  }
}
function excluded(job) {
  return [
    'guidedId',
    'campaignId',
    'managedCampaign',
    'mspBulkTargetId',
    'bulkId',
    'bulkTargetId',
  ].some((field) => job[field] || job.payload?.[field]);
}
export function plainDiscovery(job) {
  return job?.kind === 'discover' && !excluded(job) && !discoveryBuildIntent(job);
}
export function discoveryBuildIntent(job) {
  // These are the persisted intents from Build now, Retry build and package-revision Rebuild.
  return (
    job?.kind === 'discover' &&
    ['buildAfterDiscovery', 'forceBuild', 'rebuildRevision'].some(
      (field) => job[field] || job.payload?.[field],
    )
  );
}
function legacyOperatorOwnership(job) {
  return (
    job?.kind === 'discover' &&
    (discoveryBuildIntent(job) || excluded(job)) &&
    ['failed', 'interrupted'].includes(job.status) &&
    !job.dismissedAt &&
    !!(job.sourceIssueId || job.sourceIssueFingerprint || job.sourceIssueCountedFingerprint)
  );
}
export function legacyPlainDiscoveryFailure(job) {
  return (
    plainDiscovery(job) &&
    ['failed', 'interrupted'].includes(job.status) &&
    job.sourceReadFailed === undefined &&
    !job.sourceVerifiedAt &&
    !hasSourceFailureFacts(job)
  );
}
function legacySuccessProof(row, job, release) {
  const start = timestamp(row.startedAt);
  const finish = timestamp(row.finishedAt);
  const checked = timestamp(release?.checkedAt);
  const failed = timestamp(sourceJobReference(job));
  return (
    plainDiscovery(row) &&
    row.status === 'succeeded' &&
    !!row.result &&
    row.tenantId === job.tenantId &&
    row.payload?.recipeId === job.payload?.recipeId &&
    row.payload?.discoveryKey === job.payload?.discoveryKey &&
    finish > failed &&
    (release?.checkedBy === row.id ||
      (start <= checked && checked <= finish + 5000) ||
      start > failed)
  );
}
export function completedDecisionRead(job) {
  return (
    plainDiscovery(job) &&
    job.sourceReadFailed !== false &&
    Array.isArray(job.sourceEvidence?.variants) &&
    job.sourceEvidence.variants.length > 0 &&
    classifySourceFailure({ ...job.sourceFailure, ...job }).class === 'decision'
  );
}
export function sourceFailureJob(job) {
  return (
    plainDiscovery(job) &&
    ['failed', 'interrupted'].includes(job.status) &&
    !job.sourceVerifiedAt &&
    (job.sourceReadFailed !== false ||
      (job.sourceDeferred === true && job.retry?.state === 'exhausted')) &&
    hasSourceFailureFacts(job)
  );
}
const terminal = sourceFailureJob;
const scheduled = (job) => job?.scheduledCheck || job?.payload?.scheduled;
export function sourceChecksContinue(store, tenantId, recipeId, context = null) {
  if (context)
    return context.enabledRecipes.has(recipeId) || context.discoveringRecipes.has(recipeId);
  return (
    sourceScheduleEnabled(store, tenantId, recipeId) ||
    store
      .all('job', tenantId)
      .some(
        (job) =>
          job.kind === 'discover' &&
          job.payload?.recipeId === recipeId &&
          ['queued', 'running'].includes(job.status),
      )
  );
}
export function sourceScheduleEnabled(store, tenantId, recipeId) {
  return store
    .all('subscription', tenantId)
    .some((row) => row.recipeId === recipeId && row.enabled);
}
export function sourceIssueVisible(issue, now) {
  if (!issue || issue.dismissedAt) return false;
  if (issue.code === 'INSTALLER_VERSION_MISMATCH') return true;
  if (['decision', 'configuration'].includes(issueClass(issue))) return true;
  const start = timestamp(issue.lastSuccessAt || issue.firstSeenAt);
  if (!Number.isFinite(start)) return false;
  const age = now - start;
  return age >= 72 * 3600000 || (age >= 24 * 3600000 && (issue.scheduledOccurrences || 0) >= 2);
}
const sourceFingerprint = (code, evidence) => hash({ code, evidence });
/** Shows what a later check found for the same open issue, without counting or alerting.
 * Details, evidence and fingerprint change together: a dismissal covers what was shown. */
export function recordSourceObservation(store, issue, { details, sourceEvidence }) {
  if (!sourceEvidence && issue.evidence) return;
  store.put('sourceIssue', {
    ...issue,
    details,
    ...(sourceEvidence
      ? {
          evidence: sourceEvidence,
          fingerprint: sourceFingerprint(issue.code, sourceEvidence),
        }
      : {}),
  });
}
export function recordSourceIssue(store, tenantId, recipeId, error, options = {}) {
  const { job, exhausted = false } = options;
  // A deferral-only crash loop is a service failure, not an exhausted source check.
  if (
    job?.code === 'SERVICE_RESTARTED' &&
    job.retry?.restartRequeues >= 3 &&
    job.sourceReadFailed === false &&
    job.sourceHold
  )
    return null;
  if (
    error.requestSent === false &&
    !(plainDiscovery(job) && job.sourceDeferred === true && job.retry?.state === 'exhausted')
  )
    return null;
  if (
    job &&
    ((discoveryBuildIntent(job) && error.code !== 'PACKAGE_FORMAT_CHANGED') ||
      job.dismissedAt ||
      ['succeeded', 'recovered'].includes(job.status))
  )
    return null;
  const recipe = store.get('recipe', recipeId, tenantId);
  let failure = options.failure || classifySourceFailure(error, { source: recipe?.source });
  if (failure.retryable && !exhausted && job?.retry?.state !== 'exhausted') return null;
  const condition =
    conditionClasses.has(failure.class) &&
    !(failure.class === 'unclassified' && deterministicSourceCodes.has(failure.code));
  const host = (failure.host || profileSourceHost(recipe))?.toLowerCase();
  const key = job?.payload?.discoveryKey || (recipe && discoveryKey(recipe));
  const underlyingCode =
    failure.heldBy?.code ||
    error.heldBy?.code ||
    job?.sourceHold?.failure?.heldBy?.code ||
    failure.code;
  const id = `${tenantId}:${recipeId}`,
    old = store.get('sourceIssue', id, tenantId),
    oldHost = (old?.host || profileSourceHost(recipe))?.toLowerCase(),
    newCause = condition
      ? hash({
          class: failure.class,
          discoveryKey: key,
          ...(host ? { host } : { code: underlyingCode }),
        })
      : hash({ code: failure.code, message: normalizedCause(error) }),
    sameKind =
      old &&
      (condition
        ? issueClass(old) === failure.class &&
          (!old.discoveryKey || old.discoveryKey === key) &&
          (!host || !oldHost || oldHost === host)
        : old.code === failure.code &&
          (issueClass(old) === failure.class ||
            (failure.class === 'unclassified' && !error.sourceEvidence))),
    sameCause =
      sameKind &&
      (condition ||
        old.cause === newCause ||
        ((error.sourceEvidence || old.evidence) && old.code === failure.code) ||
        (!old.cause && old.code === failure.code)),
    cause = sameCause ? old.cause || newCause : newCause,
    fingerprint =
      sameCause && (condition || (!error.sourceEvidence && old.evidence))
        ? old.fingerprint
        : sourceFingerprint(failure.code, error.sourceEvidence || { cause }),
    unchanged = old?.fingerprint === fingerprint,
    now = iso(store.now()),
    observedAt = job ? sourceJobReference(job) : now,
    firstFailedAt = Number.isFinite(timestamp(job?.retry?.firstFailedAt))
      ? earlier(job.retry.firstFailedAt, observedAt)
      : observedAt,
    checkIds = sameCause ? [...(old.checkIds || [])] : [],
    scheduledCheckIds = sameCause ? [...(old.scheduledCheckIds || [])] : [],
    counted =
      job?.id &&
      (checkIds.includes(job.id) ||
        (sameCause && job.sourceIssueCountedFingerprint === old.fingerprint)),
    storedRelease = store.get('release', id, tenantId),
    release =
      !storedRelease?.discoveryKey ||
      (recipe && storedRelease.discoveryKey === discoveryKey(recipe))
        ? storedRelease
        : undefined;
  // Metadata reads cannot disprove an observed installer contradiction. Retain it
  // until a current staged installer passes, including while the source is offline.
  if (old?.code === 'INSTALLER_VERSION_MISMATCH' && failure.code !== old.code) return null;
  if (!Number.isFinite(timestamp(observedAt))) return null;
  // A network episode cannot erase an operator's decision or its dismissed evidence.
  if (
    old &&
    !sameCause &&
    decisionIssue(old) &&
    !['decision', 'configuration'].includes(failure.class)
  )
    return null;
  // Already-owned history for another cause retains its original ownership and outcome.
  if (
    options.healing &&
    old &&
    !sameCause &&
    job.sourceIssueFingerprint &&
    job.sourceIssueFingerprint !== old.fingerprint
  )
    return { issue: old, unchanged: true, unowned: true };
  if (
    options.healing &&
    old &&
    fingerprint !== old.fingerprint &&
    timestamp(observedAt) < timestamp(old.lastSeenAt || old.lastCheckedAt || old.firstSeenAt)
  ) {
    if (!sameKind) return null;
    putChanged(store, 'job', {
      ...job,
      sourceIssueId: id,
      sourceIssueFingerprint: fingerprint,
      status: 'recovered',
      recoveryReason: 'evidenceChanged',
      recoveredAt: now,
    });
    return { issue: old, unchanged: true };
  }
  if (sameCause && !error.sourceEvidence && failure.class === 'unclassified')
    failure = { ...failure, class: issueClass(old) };
  if (job?.id && !counted) checkIds.push(job.id);
  if (job?.id && !counted && scheduled(job) && !scheduledCheckIds.includes(job.id))
    scheduledCheckIds.push(job.id);
  const base = sameCause ? { ...old } : {};
  if (!unchanged) {
    delete base.dismissedAt;
    delete base.dismissedBy;
  }
  const issue = putChanged(store, 'sourceIssue', {
    ...base,
    id,
    tenantId,
    recipeId,
    fingerprint,
    code: failure.code,
    class: failure.class,
    recheckVersion: old ? old.recheckVersion : options.healing ? undefined : applicationVersion,
    ...(condition ? { discoveryKey: key } : {}),
    cause,
    host: condition ? base.host || host : failure.host || base.host,
    evidence: error.sourceEvidence || base.evidence,
    message: error.message || base.message,
    details: condition ? error.details : (error.details ?? base.details),
    firstSeenAt: sameCause ? earlier(old.firstSeenAt, firstFailedAt) : firstFailedAt,
    lastSeenAt: sameCause ? later(old.lastSeenAt || old.lastCheckedAt, observedAt) : observedAt,
    lastCheckedAt: sameCause ? later(old.lastCheckedAt, observedAt) : observedAt,
    occurrences: (sameCause ? old.occurrences || 0 : 0) + (counted ? 0 : 1),
    scheduledOccurrences:
      (sameCause ? old.scheduledOccurrences || 0 : 0) + (!counted && scheduled(job) ? 1 : 0),
    checkIds: checkIds.slice(-50),
    scheduledCheckIds: scheduledCheckIds.slice(-50),
    retryAfterUntil:
      job?.retry?.retryAfterUntil ||
      (failure.retryAfterMs !== undefined
        ? iso(timestamp(observedAt) + failure.retryAfterMs)
        : base.retryAfterUntil),
    lastSuccessAt: release?.checkedAt || base.lastSuccessAt,
    lastGoodVersion: release?.version || base.lastGoodVersion,
  });
  if (job?.id) {
    const current = store.get('job', job.id, tenantId);
    if (current && terminal(current))
      putChanged(store, 'job', {
        ...current,
        sourceIssueId: id,
        sourceIssueFingerprint: fingerprint,
        sourceIssueCountedFingerprint: fingerprint,
      });
  }
  if (!unchanged) {
    // Existing daily failures remain in history, while this issue owns their attention action.
    for (const job of options.healing ? [] : store.all('job', tenantId))
      if (terminal(job) && job.payload?.recipeId === recipeId && job.id !== options.job?.id) {
        if (
          old &&
          sameKind &&
          (job.sourceIssueFingerprint === old.fingerprint ||
            (job.sourceIssueId === id && !job.sourceIssueFingerprint))
        )
          store.put('job', {
            ...job,
            status: 'recovered',
            recoveredAt: now,
            recoveryReason: 'evidenceChanged',
          });
        else if (
          !job.sourceIssueId &&
          !options.job &&
          job.code === failure.code &&
          deterministicSourceCodes.has(failure.code)
        )
          store.put('job', { ...job, sourceIssueId: id });
      }
    store.audit('worker', tenantId, 'source.issue.raised', {
      recipeId,
      code: failure.code,
      fingerprint,
    });
  }
  return { issue, unchanged };
}
export function resolveSourceIssue(
  store,
  tenantId,
  recipeId,
  { installerChecked = false, packageFormatChecked = false } = {},
) {
  const id = `${tenantId}:${recipeId}`;
  const issue = store.get('sourceIssue', id, tenantId);
  if (
    !issue ||
    (issue.code === 'INSTALLER_VERSION_MISMATCH' && !installerChecked) ||
    (issue.code === 'PACKAGE_FORMAT_CHANGED' &&
      issue.details?.packageFormatInspected &&
      !packageFormatChecked)
  )
    return;
  store.remove('sourceIssue', id);
  store.audit('worker', tenantId, 'source.issue.resolved', { recipeId });
}

export function removedApplication(store, tenantId, recipeId) {
  // Asked on every console poll: check keys only, never decode the removed recipe's body.
  return (
    store.exists('removedRecipe', recipeId, tenantId) && !store.exists('recipe', recipeId, tenantId)
  );
}
/** Removes source issues of applications that were removed from the platform for their customer.
 * Throttled like healSourceFailures, skipped while locked, and silent when nothing changes.
 * @param {any} store
 * @param {{now?: () => number, state: {lastRunAt?: number}, locked?: boolean | (() => boolean)}} options */
export function removeOrphanedSourceIssues(store, { now = store.now, state, locked = false }) {
  const clock = now(),
    summary = { removed: 0 };
  if (
    (typeof locked === 'function' ? locked() : locked) ||
    (state.lastRunAt !== undefined && clock - state.lastRunAt < 5 * 60000)
  )
    return summary;
  state.lastRunAt = clock;
  for (const issue of store.all('sourceIssue')) {
    // Same evidence as for jobs: a removal record and no recipe. Absence alone is not enough.
    if (
      !issue.tenantId ||
      !issue.recipeId ||
      !removedApplication(store, issue.tenantId, issue.recipeId)
    )
      continue;
    store.remove('sourceIssue', issue.id);
    store.audit('worker', issue.tenantId, 'source.issue.orphan.removed', {
      recipeId: issue.recipeId,
    });
    summary.removed++;
  }
  return summary;
}

const healStates = new WeakMap();
const discoveryScope = (job) =>
  JSON.stringify([job.tenantId, job.payload?.recipeId, job.payload?.discoveryKey]);
function healJobIndex(jobs) {
  const groups = new Map();
  const byId = new Map();
  for (const job of jobs) {
    byId.set(job.id, job);
    if (job.kind !== 'discover') continue;
    const scope = discoveryScope(job);
    let group = groups.get(scope);
    if (!group) {
      group = { jobs: [], successes: [], reads: [], intervals: new Map() };
      groups.set(scope, group);
    }
    group.jobs.push(job);
    if (
      plainDiscovery(job) &&
      job.status === 'succeeded' &&
      job.result &&
      Number.isFinite(timestamp(job.finishedAt))
    )
      group.successes.push(job);
    if (
      ['failed', 'succeeded'].includes(job.status) &&
      completedDecisionRead(job) &&
      Number.isFinite(timestamp(sourceJobReference(job)))
    )
      group.reads.push(job);
  }
  for (const group of groups.values()) {
    group.successes.sort((a, b) => timestamp(a.finishedAt) - timestamp(b.finishedAt));
    group.starts = group.successes
      .filter((row) => Number.isFinite(timestamp(row.startedAt)))
      .sort((a, b) => timestamp(a.startedAt) - timestamp(b.startedAt));
    group.reads.sort((a, b) => timestamp(sourceJobReference(a)) - timestamp(sourceJobReference(b)));
  }
  return { groups, byId };
}
function indexedPlainSuccess(index, job, release) {
  const group = index.groups.get(discoveryScope(job));
  if (!group) return;
  const checked = timestamp(release?.checkedAt);
  // All failures of this configuration share the same release check interval query.
  // Cache its latest completed success once, rather than walking history for each failure.
  if (!group.intervals.has(checked))
    group.intervals.set(
      checked,
      group.successes.findLast(
        (row) => timestamp(row.startedAt) <= checked && checked <= timestamp(row.finishedAt) + 5000,
      ),
    );
  return [
    index.byId.get(release?.checkedBy),
    group.intervals.get(checked),
    group.starts.at(-1),
  ].find((row) => row && legacySuccessProof(row, job, release));
}
function healOrder(job) {
  const at = timestamp(sourceJobReference(job));
  return `${iso(Number.isFinite(at) ? at : 0)}:${job.id}`;
}
/** Local migration only. No upstream reads and no age-based recovery.
 * @param {any} store
 * @param {{now?: number | (() => number), state?: {cursor?: string, issueCursor?: string, lastRunAt?: number}, locked?: boolean | (() => boolean), beforeWrite?: (snapshot: {job: any, issue: any}) => Promise<any>, version?: string, queueVersionCheck?: (issue: any, version: string, pendingDiscoveries: any[]) => boolean}} [options]
 */
export async function healSourceFailures(
  store,
  {
    now = store.now,
    state,
    locked = false,
    beforeWrite,
    version = applicationVersion,
    queueVersionCheck,
  } = {},
) {
  state ||= healStates.get(store);
  if (!state) {
    state = {};
    healStates.set(store, state);
  }
  const clock = typeof now === 'function' ? now() : now;
  const isLocked = () => (typeof locked === 'function' ? locked() : locked);
  const summary = { scanned: 0, recovered: 0, owned: 0, skipped: 0 };
  if (isLocked() || (state.lastRunAt !== undefined && clock - state.lastRunAt < 5 * 60000))
    return summary;
  state.lastRunAt = clock;
  // Reconstruct 0.45.1 facts for the same classifier, including dismissed issues without jobs.
  // This bounded migration preserves every original field, including timestamps.
  const legacyIssues = store
    .all('sourceIssue')
    .filter((row) => !row.class)
    .sort((a, b) => a.id.localeCompare(b.id));
  const pendingIssues = legacyIssues.filter(
    (row) => !state.issueCursor || row.id.localeCompare(state.issueCursor) > 0,
  );
  const issueBatch = (pendingIssues.length ? pendingIssues : legacyIssues).slice(0, 100);
  for (const issue of issueBatch) {
    if (isLocked()) break;
    store.rewrite('sourceIssue', issue.id, JSON.stringify({ ...issue, class: issueClass(issue) }));
    store.changed('sourceIssue', issue.tenantId);
    state.issueCursor = issue.id;
  }
  if (issueBatch.length < 100) state.issueCursor = undefined;
  const keyedPlainFailure = (job) =>
    plainDiscovery(job) &&
    ['failed', 'interrupted'].includes(job.status) &&
    !!job.payload?.discoveryKey;
  const eligibleJob = (job) =>
    !job?.payload?.platformSourceRecheck &&
    (terminal(job) ||
      legacyPlainDiscoveryFailure(job) ||
      legacyOperatorOwnership(job) ||
      keyedPlainFailure(job));
  const jobs = store.all('job');
  const index = healJobIndex(jobs);
  const eligible = jobs
    .filter(eligibleJob)
    .sort((a, b) => healOrder(a).localeCompare(healOrder(b)));
  const remaining = eligible.filter(
    (job) => !state.cursor || healOrder(job).localeCompare(state.cursor) > 0,
  );
  const batch = (remaining.length ? remaining : eligible).slice(0, 100);
  for (const snapshot of batch) {
    if (isLocked()) break;
    state.cursor = healOrder(snapshot);
    summary.scanned++;
    const issueId = `${snapshot.tenantId}:${snapshot.payload?.recipeId}`;
    const issueSnapshot = store.get('sourceIssue', issueId, snapshot.tenantId);
    if (beforeWrite) await beforeWrite({ job: snapshot, issue: issueSnapshot });
    // Await permits dismissal, deletion, a new cause, or a lock. Never restore stale evidence.
    const job = store.get('job', snapshot.id, snapshot.tenantId);
    const issue = store.get('sourceIssue', issueId, snapshot.tenantId);
    if (isLocked()) break;
    if (!eligibleJob(job) || hash(job) !== hash(snapshot) || hash(issue) !== hash(issueSnapshot)) {
      summary.skipped++;
      continue;
    }
    if (legacyOperatorOwnership(job)) {
      const {
        sourceIssueId,
        sourceIssueFingerprint,
        sourceIssueCountedFingerprint,
        ...operatorJob
      } = job;
      store.rewrite('job', job.id, JSON.stringify(operatorJob));
      store.changed('job', job.tenantId);
      continue;
    }
    const recipeId = job.payload?.recipeId;
    const recipe = store.get('recipe', recipeId, job.tenantId);
    if (!recipe) {
      summary.skipped++;
      continue;
    }
    const release = store.get('release', issueId, job.tenantId);
    const currentKey = discoveryKey(recipe);
    if (job.payload.discoveryKey && job.payload.discoveryKey !== currentKey) {
      store.put('job', {
        ...job,
        status: 'recovered',
        recoveryReason: 'configurationChanged',
        recoveredAt: iso(clock),
      });
      summary.recovered++;
      continue;
    }
    if (!terminal(job) && !legacyPlainDiscoveryFailure(job)) {
      summary.skipped++;
      continue;
    }
    const currentRelease =
      !release?.discoveryKey || release.discoveryKey === currentKey ? release : undefined;
    const jobKey = job.payload.discoveryKey;
    const recoveryEvidence =
      job.sourceEvidence ||
      (!job.sourceIssueId && job.sourceIssueFingerprint === issue?.fingerprint
        ? issue?.evidence
        : undefined);
    // S1 attached condition IDs to older jobs without storing their original recipe revision.
    // Those condition candidates can explain the failure, but cannot prove its configuration.
    const classificationEvidence =
      recoveryEvidence ||
      (job.sourceIssueId === issueId && job.code === issue?.code ? issue?.evidence : undefined);
    // Legacy equality requires recipe-revision evidence as well as a keyed release.
    const revisionMatches =
      recoveryEvidence?.recipeRevision === discoveryEvidence(recipe, '', []).recipeRevision;
    const sameConfiguration = jobKey
      ? release?.discoveryKey === jobKey && jobKey === currentKey
      : revisionMatches && release?.discoveryKey === currentKey;
    const legacy = legacyPlainDiscoveryFailure(job);
    const successSnapshot = indexedPlainSuccess(index, job, release);
    const success = successSnapshot && store.get('job', successSnapshot.id, job.tenantId);
    const plainSuccess = success && hash(success) === hash(successSnapshot) ? success : undefined;
    if (
      sameConfiguration &&
      (legacy ? plainSuccess : timestamp(release?.checkedAt) > timestamp(sourceJobReference(job)))
    ) {
      const recoveredBy =
        plainSuccess?.id ||
        release.checkedBy ||
        release.checkJobId ||
        release.discoveryJobId ||
        release.jobId;
      store.put('job', {
        ...job,
        status: 'recovered',
        recoveryReason: 'laterSuccess',
        recoveredAt: iso(clock),
        ...(recoveredBy ? { recoveredBy } : {}),
        ...(job.retry ? { retry: { ...job.retry, state: 'recovered' } } : {}),
      });
      if (
        issue &&
        (job.sourceIssueId === issueId || job.sourceIssueFingerprint === issue.fingerprint) &&
        timestamp(release.checkedAt) >
          timestamp(issue.lastSeenAt || issue.lastCheckedAt || issue.firstSeenAt)
      )
        resolveSourceIssue(store, job.tenantId, recipeId);
      summary.recovered++;
      continue;
    }
    // Uncoded 0.45.1 plain jobs are recovery-only; never classify or own them.
    if (legacy) {
      summary.skipped++;
      continue;
    }
    const readSnapshot = index.groups.get(discoveryScope(job))?.reads.at(-1);
    const read = readSnapshot && store.get('job', readSnapshot.id, job.tenantId);
    const laterRead =
      jobKey &&
      laterReadEligible(job, issue, recipe.source) &&
      read &&
      hash(read) === hash(readSnapshot) &&
      timestamp(sourceJobReference(read)) > timestamp(sourceJobReference(job)) &&
      read;
    if (laterRead) {
      store.put('job', {
        ...job,
        status: 'recovered',
        recoveryReason: 'laterRead',
        recoveredAt: iso(clock),
        recoveredBy: laterRead.id,
        ...(job.retry ? { retry: { ...job.retry, state: 'recovered' } } : {}),
      });
      summary.recovered++;
      continue;
    }
    // Evidence dismissal is preserved; it does not block proof of recovery or a key change.
    if (job.dismissedAt || issue?.dismissedAt) {
      summary.skipped++;
      continue;
    }
    const supersededEvidence =
      issue &&
      job.code === issue.code &&
      classifySourceFailure(
        { ...job.sourceFailure, ...job, sourceEvidence: classificationEvidence },
        { source: recipe.source },
      ).class === issueClass(issue) &&
      job.sourceIssueFingerprint &&
      job.sourceIssueFingerprint !== issue.fingerprint &&
      timestamp(issue.lastSeenAt || issue.lastCheckedAt || issue.firstSeenAt) >=
        timestamp(sourceJobReference(job));
    if (supersededEvidence) {
      store.put('job', {
        ...job,
        status: 'recovered',
        recoveryReason: 'evidenceChanged',
        recoveredAt: iso(clock),
      });
      summary.recovered++;
      continue;
    }
    const error = {
      ...job.sourceFailure,
      ...job,
      code: job.status === 'interrupted' ? 'SERVICE_RESTARTED' : job.code,
      message: job.error || (job.status === 'interrupted' ? 'Source check interrupted' : undefined),
      sourceEvidence: recoveryEvidence,
    };
    const failure =
      job.status === 'interrupted'
        ? { class: 'transient', code: 'SERVICE_RESTARTED', retryable: true }
        : classifySourceFailure(error, {
            source: recipe.source,
            candidateCount: Array.isArray(classificationEvidence?.variants)
              ? classificationEvidence.variants.length
              : undefined,
          });
    if (issue && job.sourceIssueFingerprint === issue.fingerprint) {
      const checkIds = [...(issue.checkIds || [])];
      const scheduledCheckIds = [...(issue.scheduledCheckIds || [])];
      const counted =
        checkIds.includes(job.id) || job.sourceIssueCountedFingerprint === issue.fingerprint;
      if (!counted) checkIds.push(job.id);
      if (!counted && scheduled(job) && !scheduledCheckIds.includes(job.id))
        scheduledCheckIds.push(job.id);
      putChanged(store, 'sourceIssue', {
        ...issue,
        class: issueClass(issue),
        cause: issue.cause || hash({ code: failure.code, message: normalizedCause(error) }),
        firstSeenAt: earlier(issue.firstSeenAt, sourceJobReference(job)),
        lastSeenAt: later(issue.lastSeenAt || issue.lastCheckedAt, sourceJobReference(job)),
        occurrences: (issue.occurrences || 0) + (counted ? 0 : 1),
        scheduledOccurrences:
          (issue.scheduledOccurrences || 0) + (!counted && scheduled(job) ? 1 : 0),
        checkIds: checkIds.slice(-50),
        scheduledCheckIds: scheduledCheckIds.slice(-50),
        lastSuccessAt: currentRelease?.checkedAt || issue.lastSuccessAt,
        lastGoodVersion: currentRelease?.version || issue.lastGoodVersion,
      });
      putChanged(store, 'job', {
        ...job,
        sourceIssueId: issueId,
        sourceIssueCountedFingerprint: issue.fingerprint,
        ...(recoveryEvidence && !job.sourceEvidence ? { sourceEvidence: recoveryEvidence } : {}),
      });
    } else {
      recordSourceIssue(store, job.tenantId, recipeId, error, {
        job,
        failure,
        exhausted: true,
        healing: true,
      });
    }
    if (store.get('job', job.id, job.tenantId)?.status === 'recovered') summary.recovered++;
    else summary.owned++;
  }
  if (batch.length < 100) state.cursor = undefined;
  if (queueVersionCheck) {
    let pendingDiscoveries,
      queued = 0;
    for (const issue of store.all('sourceIssue')) {
      if (isLocked() || queued >= versionChecksPerPass) break;
      if (
        issue.recheckVersion === version ||
        !sourceIssueVisible(issue, clock) ||
        !decisionIssue(issue) ||
        !store.get('recipe', issue.recipeId, issue.tenantId) ||
        !sourceScheduleEnabled(store, issue.tenantId, issue.recipeId) ||
        !store
          .all('subscription', issue.tenantId)
          .some((row) => row.recipeId === issue.recipeId && row.enabled && !row.paused)
      )
        continue;
      // Customers can have thousands of jobs, so read them once per pass.
      pendingDiscoveries ??= store
        .all('job')
        .filter((job) => job.kind === 'discover' && ['queued', 'running'].includes(job.status));
      store.transaction(() => {
        if (!queueVersionCheck(issue, version, pendingDiscoveries)) return;
        store.put('sourceIssue', { ...issue, recheckVersion: version });
        queued++;
      });
    }
  }
  return summary;
}
export function dismissSourceIssue(store, tenantId, recipeId, input, actor) {
  const { fingerprint } = z
    .object({ fingerprint: z.string().length(64) })
    .strict()
    .parse(input);
  return store.transaction(() => {
    const issue = store.get('sourceIssue', `${tenantId}:${recipeId}`, tenantId);
    if (!issue) throw Object.assign(Error('Source issue no longer exists'), { status: 404 });
    if (issue.fingerprint !== fingerprint)
      throw Object.assign(Error('The source changed. Review the current issue.'), { status: 409 });
    const dismissed = store.put('sourceIssue', {
      ...issue,
      dismissedAt: iso(store.now()),
      dismissedBy: actor,
    });
    store.audit(actor, tenantId, 'source.issue.dismissed', { recipeId, fingerprint });
    return dismissed;
  });
}
export function registerSourceIssues(scoped, { store }) {
  scoped.get('/recipes/:id/source-issue', (req, res) => {
    const issue = store.get('sourceIssue', `${req.tenant.id}:${req.params.id}`, req.tenant.id);
    const recipe = store.get('recipe', req.params.id, req.tenant.id);
    if (!issue || !recipe) return res.json(null);
    const application =
      recipe.name +
      (recipe.profileName && recipe.profileName !== 'Default' ? ' · ' + recipe.profileName : '');
    const checksContinue = sourceChecksContinue(store, req.tenant.id, req.params.id);
    const presentation = sourceIssuePresentation(issue, {
      application,
      checksContinue,
      updatesEnabled: sourceUpdatesEnabled(store.all('subscription', req.tenant.id), req.params.id),
    });
    res.json({ ...issue, class: issueClass(issue), checksContinue, application, ...presentation });
  });
  scoped.post('/recipes/:id/source-issue/dismiss', (req, res) =>
    res.json(dismissSourceIssue(store, req.tenant.id, req.params.id, req.body, req.user.id)),
  );
}
