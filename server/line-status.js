import { compareVersions, discoveryKey, ringsSchema } from './domain.js';
import { policyDeployments } from './update-policy.js';
import { unresolvedUpload, uploadDirectory } from './upload-state.js';
import { unresolvedAssignmentWrite } from './delivery-outcome.js';
import { assignedPublications, deliveryLineKey, publicationInDirectory } from './write-gate.js';
import { companionProtectsAvailable } from './assignment-sweep-selection.js';
import { approvalDue, currentResults, refreshReport } from './stage-check.js';

export const unexplainedLine = 'FLYTIMP has no recorded reason for the delay.';
const workKinds = new Set(['discover', 'build', 'publish', 'assign', 'handover', 'retire']);
const terminal = new Set(['completed', 'cancelled', 'skipped', 'disabled']);
const jobTime = (job) => Date.parse(job.finishedAt || job.startedAt || job.createdAt);
const numeric = (version) => typeof version === 'string' && /^\d+(?:\.\d+)*$/.test(version);
const newer = (a, b) => numeric(a) && numeric(b) && compareVersions(a, b) > 0;
const liveArtifact = (a, b) =>
  (!a?.uri || !b?.uri || a.uri === b.uri) &&
  (!a?.sha256 || !b?.sha256 || a.sha256.toUpperCase() === b.sha256.toUpperCase());
const applicationAction = (id, tab, label) => ({
  type: 'application',
  id,
  tab,
  label,
  href: '#application/' + encodeURIComponent(id) + '/' + tab,
});
const policyAction = (id) => ({
  ...applicationAction(id, 'settings', 'Review update policy'),
  type: 'update-policy',
});
const jobAction = (id, label = 'Open job') => ({
  type: 'job',
  id,
  label,
  href: '#builds/jobs',
});
const ringsAction = (id = '') => ({
  type: 'page',
  page: id ? 'rings?rollout=' + encodeURIComponent(id) : 'rings',
  label: 'Review update rings',
  href: '#rings' + (id ? '?rollout=' + encodeURIComponent(id) : ''),
});
const sourceAction = (issue) => ({
  type: 'source-issue',
  id: issue.recipeId,
  label: 'Review source issue',
  href: '#application/' + encodeURIComponent(issue.recipeId) + '/settings',
});
const validRelease = (recipe, release, now) =>
  typeof release?.version === 'string' &&
  !!release.version &&
  Number.isFinite(Date.parse(release.checkedAt)) &&
  Date.parse(release.checkedAt) <= now &&
  (release.discoveryKey
    ? release.discoveryKey === discoveryKey(recipe)
    : Date.parse(recipe.updatedAt) <= Date.parse(release.checkedAt));

function discoveries(recipe, release, jobs, now) {
  if (!release || !validRelease(recipe, release, now)) return [];
  const key = discoveryKey(recipe),
    checked = Date.parse(release.checkedAt);
  const rows = jobs.flatMap((job) => {
    if (job.kind !== 'discover' || job.status !== 'succeeded') return [];
    const jobKey =
      job.payload?.discoveryKey || (job.payload?.recipe && discoveryKey(job.payload.recipe));
    const at = Date.parse(job.sourceVerifiedAt || job.finishedAt);
    return jobKey === key &&
      typeof job.result?.version === 'string' &&
      job.result.version &&
      Number.isFinite(at) &&
      at <= now
      ? [{ at, version: job.result.version }]
      : [];
  });
  if (rows.some((row) => row.at > checked && compareVersions(row.version, release.version) !== 0))
    return [];
  return [...rows, { at: checked, version: release.version }];
}

function latest(rows) {
  return rows.reduce(
    (latest, row) =>
      !latest || String(row.createdAt).localeCompare(String(latest.createdAt)) > 0 ? row : latest,
    null,
  );
}

function lagSince(release, observations, baseline, saved) {
  if (!observations.length || !newer(release.version, baseline?.version)) return null;
  const lastCurrent = observations.reduce(
    (at, item) => (newer(item.version, baseline.version) ? at : Math.max(at, item.at)),
    -Infinity,
  );
  const firstBehind = observations.reduce(
    (at, item) =>
      item.at >= lastCurrent && newer(item.version, baseline.version) ? Math.min(at, item.at) : at,
    Infinity,
  );
  const priorAt = Date.parse(saved?.since);
  return new Date(
    Number.isFinite(priorAt) &&
      priorAt > lastCurrent &&
      newer(saved.vendorVersion, baseline.version)
      ? Math.min(firstBehind, priorAt)
      : firstBehind,
  ).toISOString();
}

function versions(tenant, group, assigned, now) {
  const { recipe, release, publications, jobs, subscription } = group;
  const directory = tenant.directoryId;
  const scoped = directory
    ? publications.filter(
        (pub) =>
          pub.appId && !pub.deletedAt && !pub.obsoleteCopy && publicationInDirectory(tenant, pub),
      )
    : [];
  const policyLines = policyDeployments(subscription, scoped);
  const observations = discoveries(recipe, release, jobs, now);
  const saved =
    observations.length &&
    group.observation &&
    group.observation.directoryId === directory &&
    group.observation.discoveryKey === release.discoveryKey &&
    compareVersions(group.observation.vendorVersion, release.version) === 0
      ? group.observation
      : null;
  const savedVendorSeenAt = Date.parse(saved?.vendorSeenAt);
  const vendorSeenAt = observations.length
    ? new Date(
        observations.reduce(
          (at, item) =>
            compareVersions(item.version, release.version) === 0 ? Math.min(at, item.at) : at,
          Number.isFinite(savedVendorSeenAt) ? savedVendorSeenAt : Infinity,
        ),
      ).toISOString()
    : null;
  return ['install', 'update'].map((purpose) => {
    const updatesOnly = purpose === 'update';
    const rows = scoped.filter((pub) => !!pub.updatesOnly === updatesOnly);
    const configured = rows.filter(
      (pub) => !pub.configurationStatus || pub.configurationStatus === 'completed',
    );
    const newest = latest(rows);
    const uploaded = latest(configured);
    const holder = assigned.get(deliveryLineKey(recipe.id, updatesOnly));
    const line = policyLines.find((item) => item.updatesOnly === updatesOnly);
    const mode = subscription?.assignmentMode || 'rings';
    // Upload-only automation has a publication target, even when no assignments are managed.
    const baseline = holder || (mode === 'none' && line?.covered ? uploaded : null);
    const companion = assigned.get(deliveryLineKey(recipe.id, true));
    const companionAvailable =
      !updatesOnly &&
      subscription?.enabled &&
      subscription.autoPublish &&
      mode === 'inherit' &&
      companionProtectsAvailable(subscription, holder?.id) &&
      companion?.companionSourcePublicationId === holder.id;
    const known =
      newest &&
      rows.every((pub) => Number.isFinite(Date.parse(pub.createdAt))) &&
      !rows.some((pub) => pub.createdAt === newest.createdAt && pub.version !== newest.version);
    const tracked = recipe.source !== 'manual' && numeric(release?.version) && !!vendorSeenAt;
    const behindSince =
      tracked && known && !companionAvailable
        ? lagSince(release, observations, baseline, saved?.[purpose])
        : null;
    const uploadBehindSince =
      tracked && known && mode === 'none'
        ? lagSince(release, observations, uploaded, saved?.upload?.[purpose])
        : null;
    return {
      purpose,
      companionAvailable,
      tracked,
      uploadBehindSince,
      vendorVersion: release?.version || null,
      vendorSeenAt,
      intuneVersion: uploaded?.version || null,
      assignedVersion: holder?.version || null,
      behindSince,
      newest,
      baseline,
      line,
      mode,
    };
  });
}

function reasonFor(tenant, group, fact, now) {
  const {
    recipe,
    release,
    subscription: sub,
    publications,
    builds,
    jobs,
    workflows,
    sourceIssue,
    signals,
    companionReview,
    permissionError,
    customerRings,
  } = group;
  const { purpose, newest, baseline, line, mode } = fact;
  const updatesOnly = purpose === 'update';
  const settings = policyAction(recipe.id);
  const configuration = applicationAction(recipe.id, 'versions', 'Review configuration');
  const relevantScope = (row) => {
    const pub = publications.find((p) => p.id === (row.publicationId || row.targetPublicationId));
    // A publication without the flag is an installation. Only a missing one can be either.
    const scope = row.updatesOnly ?? (pub && !!pub.updatesOnly);
    return (
      (!row.directoryId || row.directoryId === tenant.directoryId) &&
      (row.purpose ? row.purpose === purpose : scope === undefined || !!scope === updatesOnly)
    );
  };
  const rollout = latest(
    workflows.rollout.filter(
      (row) =>
        relevantScope(row) &&
        (!terminal.has(row.status) || row.deliveryRetry?.error || row.retirement?.error) &&
        (!numeric(row.version) || !newer(fact.assignedVersion, row.version)),
    ),
  );
  const buildById = new Map(builds.map((build) => [build.id, build]));
  const publicationById = new Map(publications.map((pub) => [pub.id, pub]));
  const jobPublication = (job) =>
    publicationById.get(
      job.payload?.successorPublicationId ||
        job.payload?.targetPublicationId ||
        job.result?.publicationId ||
        job.payload?.publicationId ||
        job.payload?.publicationKey,
    );
  const jobVersion = (job) =>
    job.payload?.release?.version ||
    buildById.get(job.payload?.buildId)?.release?.version ||
    jobPublication(job)?.version;
  const relevant = jobs.filter((job) => {
    const payload = job.payload || {};
    const build = buildById.get(payload.buildId);
    const target = payload.release || build?.release;
    const version = jobVersion(job);
    const directory = uploadDirectory(job) || payload.directoryId || build?.directoryId;
    const snapshot = payload.recipe || build?.recipe;
    return (
      workKinds.has(job.kind) &&
      (!directory || directory === tenant.directoryId) &&
      (['discover', 'build'].includes(job.kind) ||
        !!(payload.updatesOnly ?? jobPublication(job)?.updatesOnly) === updatesOnly) &&
      (['assign', 'handover', 'retire'].includes(job.kind) ||
        ((!snapshot || discoveryKey(snapshot) === discoveryKey(recipe)) &&
          liveArtifact(target, release) &&
          (!numeric(version) ||
            !numeric(release?.version) ||
            compareVersions(version, release.version) === 0)))
    );
  });
  const jobScope = (job) => JSON.stringify([job.kind, jobVersion(job), !!job.payload?.updatesOnly]);
  const successes = new Map();
  for (const job of relevant) {
    if (job.status !== 'succeeded' || !Number.isFinite(jobTime(job))) continue;
    const key = jobScope(job);
    if (jobTime(job) > (successes.get(key) ?? -Infinity)) successes.set(key, jobTime(job));
  }
  const currentJobs = relevant.filter((job) => !(successes.get(jobScope(job)) > jobTime(job)));
  const unresolved = currentJobs.find(
    (job) =>
      unresolvedAssignmentWrite(job) ||
      (unresolvedUpload(job) &&
        (job.uploadAttempted === true || job.payload?.publicationKey) &&
        (job.uploadReconciliation?.state !== 'operator' ||
          (!!release?.version &&
            !!jobVersion(job) &&
            compareVersions(jobVersion(job), release.version) === 0))),
  );
  if (unresolved)
    return {
      reason:
        unresolved.kind === 'publish'
          ? 'The Intune upload outcome is uncertain.'
          : 'The Intune assignment outcome is uncertain.',
      action: jobAction(unresolved.id, 'Review job'),
      held: true,
    };
  const actionableJobs = currentJobs.filter((job) => {
    if (!(job.errorCode || job.code)?.startsWith('WRITE_')) return true;
    const since = Date.parse(fact.behindSince || release?.checkedAt);
    const version = jobVersion(job);
    return (
      Number.isFinite(since) &&
      jobTime(job) >= since &&
      !(
        numeric(version) &&
        numeric(fact.assignedVersion) &&
        compareVersions(fact.assignedVersion, version) >= 0
      )
    );
  });
  if (newest?.configurationStatus && newest.configurationStatus !== 'completed')
    return {
      reason:
        newest.configurationError ||
        (newest.configurationStatus === 'failed'
          ? 'Intune configuration failed.'
          : 'Intune configuration is pending.'),
      action: configuration,
      held: newest.configurationStatus === 'failed',
    };
  if (rollout?.stageStop)
    return {
      reason: `${rollout.stageStop.title}. Decide whether the update continues.`,
      action: {
        ...ringsAction(rollout.id),
        type: 'stopped-update',
        id: rollout.id,
        label: 'Review update',
      },
      held: true,
    };
  const stage = rollout?.rings?.find((ring) => ring.status !== 'assigned');
  if (stage?.status === 'error')
    return {
      reason: `Stage ${stage.name} failed.${stage.error ? ' ' + stage.error : ''}`,
      action: ringsAction(rollout.id),
      held: true,
    };
  if (rollout?.stageWait)
    return {
      reason: rollout.stageWait.detail,
      action: {
        ...refreshReport(rollout.appId),
        href: '#application/' + encodeURIComponent(recipe.id) + '/devices',
      },
    };
  if (rollout && approvalDue(rollout, now) !== null)
    return {
      reason: `Stage ${stage.name} is waiting for operator approval.`,
      action: ringsAction(rollout.id),
      held: true,
    };
  if (rollout?.status === 'paused' || rollout?.deliveryRetry?.error || rollout?.retirement?.error)
    return {
      reason:
        rollout.pauseReason === 'failure breaker'
          ? 'The failure breaker paused the remaining rings.'
          : rollout.deliveryRetry?.error ||
            rollout.retirement?.error ||
            rollout.healthPause?.reason ||
            rollout.rings?.find((ring) => ring.error)?.error ||
            'Update rings are paused.',
      action: ringsAction(rollout.id),
      held: rollout.status === 'paused',
    };
  const refusal = actionableJobs.find(
    (job) =>
      (job.errorCode || job.code)?.startsWith('WRITE_') &&
      (job.errorCode || job.code) !== 'WRITE_VERSION_OBSOLETE' &&
      !(
        job.waitReason === 'deliveryDeferred' &&
        (job.errorCode || job.code) === 'WRITE_POLICY_PAUSED' &&
        !sub?.paused
      ),
  );
  if (refusal?.error || refusal?.message)
    return {
      reason: refusal.error || refusal.message,
      action: jobAction(refusal.id),
      held: true,
    };
  if (sub?.paused) return { reason: 'Automatic updates are paused.', action: settings, held: true };
  if (permissionError || (tenant.connectionStatus && tenant.connectionStatus !== 'connected'))
    return {
      reason: permissionError || 'The Intune connection needs attention.',
      action: { type: 'page', page: 'customers', href: '#customers', label: 'Review connection' },
      held: true,
    };
  if (sub?.installationContextBlock)
    return {
      reason: 'The installation context blocks automatic delivery.',
      action: settings,
      held: true,
    };
  const signal = signals.find(
    (row) =>
      !!row.updatesOnly === updatesOnly &&
      row.version === release?.version &&
      (!row.policyId ||
        (row.policyId === sub?.inheritancePolicyId &&
          row.sourceId === (sub?.inheritanceSources?.[purpose] || sub?.inheritFromPublicationId))),
  );
  if (signal)
    return {
      reason: `Version ${signal.version} was skipped. This line already has version ${signal.sourceVersion}.`,
      action: settings,
      held: true,
    };
  if (companionReview && companionReview.directoryId === tenant.directoryId && purpose === 'update')
    return {
      reason: companionReview.reason,
      action: applicationAction(recipe.id, 'assignments', 'Review deployment'),
      held: true,
    };
  if (sourceIssue)
    return {
      reason: sourceIssue.message || 'A source check needs attention.',
      action: sourceAction(sourceIssue),
      held: true,
    };
  const guide = workflows.deploymentFlow.find(
    (row) => relevantScope(row) && !terminal.has(row.status),
  );
  if (guide)
    return {
      reason: 'Automatic build and upload are on hold until the guided deployment finishes.',
      action: { type: 'flow', id: guide.id, href: '#builds/jobs', label: 'Open deployment' },
      held: true,
    };
  if (workflows.campaignTarget.some((row) => relevantScope(row) && !terminal.has(row.status)))
    return {
      reason: 'Automatic build and upload are on hold until the campaign target finishes.',
      action: {
        type: 'page',
        page: 'customers/app-sets',
        href: '#customers/app-sets',
        label: 'Review campaigns',
      },
      held: true,
    };
  const transition = workflows.versionTransition.find(
    (row) => relevantScope(row) && !terminal.has(row.status),
  );
  if (transition)
    return {
      reason: transition.error || 'A version transition is still open.',
      action: {
        type: 'page',
        page: 'transitions',
        href: '#transitions',
        label: 'Review transition',
      },
      held: ['paused', 'failed'].includes(transition.status),
    };
  if (workflows.lifecycleJob.some((row) => relevantScope(row) && !terminal.has(row.status)))
    return {
      reason: 'A retention or recovery plan is still open.',
      action: {
        type: 'page',
        page: 'recovery',
        href: '#catalog/retention',
        label: 'Review retention',
      },
      held: true,
    };
  const needsDelivery = line?.covered && (!baseline || fact.behindSince);
  if (
    needsDelivery &&
    mode === 'rings' &&
    !ringsSchema.safeParse(sub.rings || customerRings).success
  )
    return {
      reason: 'Automatic Required rings need to be configured.',
      action: settings,
      held: true,
    };
  if (needsDelivery && mode === 'direct' && !sub.directAssignment)
    return {
      reason: 'The automatic assignment targets are missing.',
      action: settings,
      held: true,
    };
  if (needsDelivery && mode === 'inherit') {
    if (sub.inheritanceDirectoryId && sub.inheritanceDirectoryId !== tenant.directoryId)
      return {
        reason: 'The assignment policy belongs to another directory.',
        action: settings,
        held: true,
      };
    const sourceId = line.sourcePublicationId;
    if (
      !sub.inheritancePolicyId ||
      !sourceId ||
      !publications.some((pub) => pub.id === sourceId && !pub.deletedAt)
    )
      return {
        reason: 'The reviewed assignment source needs attention.',
        action: settings,
        held: true,
      };
  }
  const matchingBuilds = builds.filter(
    (build) =>
      (!numeric(build.release?.version) ||
        !numeric(release?.version) ||
        compareVersions(build.release.version, release.version) === 0) &&
      liveArtifact(build.release, release),
  );
  const verdict = latest(matchingBuilds.filter((build) => build.installerVersionEvidence?.verdict));
  if (verdict?.installerVersionEvidence?.verdict === 'mismatch')
    return {
      reason: 'The installer version could not be confirmed.',
      action: applicationAction(recipe.id, 'history', 'Review build'),
      held: true,
    };
  const sourceHold = actionableJobs.find(
    (job) =>
      job.kind === 'discover' &&
      !['succeeded', 'recovered', 'cancelled'].includes(job.status) &&
      Date.parse(job.sourceHold?.until) > now,
  );
  if (sourceHold)
    return {
      reason: sourceHold.message || 'A source check is waiting to retry.',
      action: jobAction(sourceHold.id),
      held: true,
    };
  const job =
    actionableJobs.find(
      (job) =>
        ['deliveryDeferred', 'deliveryRetry'].includes(job.waitReason) && job.status === 'queued',
    ) ||
    actionableJobs.find((job) => ['queued', 'running'].includes(job.status)) ||
    actionableJobs.find(
      (job) =>
        ['failed', 'interrupted'].includes(job.status) &&
        !(job.kind === 'publish' && job.uploadAttempted === false) &&
        (!Number.isFinite(jobTime(job)) ||
          jobTime(job) >=
            Date.parse(
              job.kind === 'discover' ? release?.checkedAt : fact.behindSince || release?.checkedAt,
            )),
    );
  if (job)
    return {
      reason:
        job.waitReason === 'deliveryDeferred' || job.waitReason === 'deliveryRetry'
          ? job.message || job.error || 'Delivery is waiting to retry.'
          : ['queued', 'running'].includes(job.status)
            ? 'Delivery work is queued or running.'
            : job.error || 'A delivery job needs attention.',
      action: jobAction(job.id),
      held: job.waitReason === 'deliveryDeferred',
    };
  if (rollout)
    return { reason: 'An update rollout is still open.', action: ringsAction(rollout.id) };
  if (
    mode === 'none' &&
    fact.assignedVersion &&
    fact.behindSince &&
    compareVersions(fact.intuneVersion, fact.vendorVersion) >= 0
  )
    return {
      reason: 'The update policy uploads new versions without moving assignments.',
      action: settings,
    };
  if (baseline && !line?.covered && fact.behindSince)
    return { reason: 'The update policy does not cover this line.', action: settings };
  return {};
}

/**
 * Derive all operator-facing facts for one application from already-read records.
 * The caller supplies assignment holders selected by the write gate.
 */
export function deploymentLineStatus(tenant, group, assigned, now) {
  return versions(tenant, group, assigned, now).map((fact) => {
    const {
      purpose,
      vendorVersion,
      vendorSeenAt,
      intuneVersion,
      assignedVersion,
      behindSince,
      uploadBehindSince,
      baseline,
      newest,
      tracked,
    } = fact;
    const { reason, action, held } = fact.companionAvailable
      ? {
          reason: 'Available in Company Portal; installed copies are updated by the companion.',
          action: undefined,
          held: false,
        }
      : reasonFor(tenant, group, fact, now);
    return {
      purpose,
      vendorVersion,
      vendorSeenAt,
      intuneVersion,
      assignedVersion,
      behindSince,
      ...(fact.mode === 'none' ? { uploadBehindSince } : {}),
      state: held ? 'held' : behindSince ? 'behind' : baseline ? 'current' : 'not-deployed',
      reason:
        reason ||
        (behindSince
          ? unexplainedLine
          : baseline
            ? tracked
              ? 'This line is current.'
              : 'Vendor version not tracked for this source.'
            : newest
              ? 'No assignment holder is confirmed.'
              : 'No app is published to this line.'),
      ...(action ? { action } : {}),
    };
  });
}

function collectLineEvidence(
  store,
  tenant,
  {
    recipes = store.all('recipe', tenant.id),
    publications = store.all('publication', tenant.id),
    jobs = store.overviews('job', tenant.id),
    rollouts = store.all('rollout', tenant.id),
    subscriptions = store.all('subscription', tenant.id),
    builds = store.overviews('build', tenant.id),
    releases = store.all('release', tenant.id),
    sourceIssues = store.all('sourceIssue', tenant.id),
    signals = store.all('deliveryVersionSignal', tenant.id),
    workflows = {},
    permissionError = undefined,
    assignmentStatus = undefined,
    now = store.now(),
  } = {},
) {
  const customerRings = store.get('ringTemplate', tenant.id)?.rings;
  const subscriptionRecipes = new Map(subscriptions.map((sub) => [sub.id, sub.recipeId]));
  const groups = new Map(
    recipes.map((recipe) => [
      recipe.id,
      {
        recipe,
        customerRings,
        permissionError,
        release: undefined,
        observation: undefined,
        subscription: undefined,
        sourceIssue: undefined,
        companionReview: undefined,
        signals: [],
        builds: [],
        jobs: [],
        publications: [],
        workflows: {
          rollout: [],
          deploymentFlow: [],
          campaignTarget: [],
          versionTransition: [],
          lifecycleJob: [],
        },
      },
    ]),
  );
  const groupFor = (row, recipeId = row.recipeId) =>
    row.tenantId === tenant.id ? groups.get(recipeId) : undefined;
  for (const [rows, field] of [
    [releases, 'release'],
    [store.all('deploymentLineObservation', tenant.id), 'observation'],
    [subscriptions, 'subscription'],
    [sourceIssues, 'sourceIssue'],
    [store.all('companionSourceReview', tenant.id), 'companionReview'],
  ])
    for (const row of rows) {
      const group = groupFor(row, row.recipeId || subscriptionRecipes.get(row.id));
      if (group) group[field] = row;
    }
  for (const [rows, field] of [
    [publications, 'publications'],
    [builds, 'builds'],
    [signals, 'signals'],
  ])
    for (const row of rows) groupFor(row)?.[field].push(row);
  for (const job of jobs) groupFor(job, job.payload?.recipeId)?.jobs.push(job);
  for (const kind of [
    'rollout',
    'deploymentFlow',
    'campaignTarget',
    'versionTransition',
    'lifecycleJob',
  ])
    for (const row of kind === 'rollout'
      ? rollouts.map((rollout) => currentResults(rollout, tenant.directoryId))
      : workflows[kind] || store.all(kind, tenant.id))
      groupFor(row)?.workflows[kind].push(row);
  const assigned = tenant.directoryId
    ? assignedPublications(store, tenant, { publications, rollouts, jobs, now, assignmentStatus })
    : new Map();
  return { groups, assigned, now };
}

/** Read one tenant's line statuses without network requests or persistence. */
export function readLineStatuses(store, tenant, options = {}) {
  const { groups, assigned, now } = collectLineEvidence(store, tenant, options);
  return Object.fromEntries(
    [...groups].map(([id, group]) => [id, deploymentLineStatus(tenant, group, assigned, now)]),
  );
}

/** Save delivery observations alongside discovery without changing the installer payload. */
export function recordLineObservations(
  store,
  tenant,
  release,
  existing = store.get('release', release.id, tenant.id),
) {
  const recipe = store.get('recipe', release.recipeId, tenant.id);
  if (!recipe || !tenant.directoryId) return;
  const previous =
    existing && (existing.discoveryKey || discoveryKey(recipe)) === release.discoveryKey
      ? existing
      : null;
  const now = store.now();
  const publications = store
    .all('publication', tenant.id)
    .filter((pub) => pub.recipeId === recipe.id);
  const jobs = store.jobOverviewsForRecipe(tenant.id, recipe.id);
  const assigned = assignedPublications(store, tenant, { publications, jobs, now });
  const group = {
    recipe,
    publications,
    jobs,
    release: previous,
    observation: store.get('deploymentLineObservation', release.id, tenant.id),
    subscription: store.get('subscription', release.id, tenant.id),
  };
  const previousLines = previous ? versions(tenant, group, assigned, now) : [];
  const current = versions(tenant, { ...group, release }, assigned, now);
  const lineObservations = {
    id: release.id,
    tenantId: tenant.id,
    recipeId: recipe.id,
    directoryId: tenant.directoryId,
    discoveryKey: release.discoveryKey,
    vendorVersion: release.version,
    vendorSeenAt: current[0].vendorSeenAt,
    upload: {},
  };
  for (const line of current) {
    const before = previousLines.find((item) => item.purpose === line.purpose);
    if (line.behindSince)
      lineObservations[line.purpose] = {
        since:
          before?.behindSince && before.behindSince < line.behindSince
            ? before.behindSince
            : line.behindSince,
        vendorVersion: release.version,
      };
    if (line.uploadBehindSince)
      lineObservations.upload[line.purpose] = {
        since:
          before?.uploadBehindSince && before.uploadBehindSince < line.uploadBehindSince
            ? before.uploadBehindSince
            : line.uploadBehindSince,
        vendorVersion: release.version,
      };
  }
  if (lineObservations.vendorSeenAt) store.put('deploymentLineObservation', lineObservations);
}
