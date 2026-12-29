import { createHash } from 'node:crypto';
import { compareVersions } from './domain.js';
import { assertInstallerVersion } from './installer-version.js';
import { assertPublicationInstallerVersion } from './installer-version-gate.js';
import {
  assignmentAppKey as appKey,
  readPendingRingTarget,
  recordedRingWrites,
  storedAssignmentStatus,
} from './assignment-evidence.js';
import { ASSIGNMENT_SETTLE_MS } from './inventory-settle.js';

const reject = (code, message) => {
  throw Object.assign(Error(message), { code, status: 409 });
};

// Polling timestamps, pause and automatic source advancement do not change operator intent.
export function captureUpdatePolicy(sub, kind = 'subscription') {
  if (!sub) return null;
  const settings =
    kind === 'transitionPolicy'
      ? [sub.directoryId, sub.purpose]
      : [sub.assignmentMode || 'rings', sub.updatePurpose || 'follow'];
  return {
    id: sub.id,
    kind,
    revision: createHash('sha256').update(JSON.stringify(settings)).digest('hex'),
  };
}

export const deliveryLineKey = (recipeId, updatesOnly) => JSON.stringify([recipeId, !!updatesOnly]);
export const publicationInDirectory = (tenant, publication) =>
  publication.directoryId || tenant.directoryChangedAt
    ? reviewedDirectory(tenant, publication) === tenant.directoryId
    : true;

export const appRemovalInDirectory = (tenant, removal) =>
  publicationInDirectory(tenant, {
    directoryId: removal.directoryId,
    createdAt: removal.createdAt || removal.requestedAt || removal.deletedAt,
  });

export function assignedPublications(
  store,
  tenant,
  {
    publications = store.all('publication', tenant.id),
    rollouts = store.all('rollout', tenant.id),
    jobs = store.overviews?.('job', tenant.id) || [],
    now = store.now?.(),
    assignmentStatus = undefined,
  } = {},
) {
  const rolloutApps = recordedRingWrites(tenant, rollouts, publications, now);
  const assignedApps = new Set(
    jobs
      .filter(
        (job) =>
          job.kind === 'assign' &&
          job.status === 'succeeded' &&
          job.tenantId === tenant.id &&
          job.result?.appId &&
          job.result.assignmentIds?.length,
      )
      .map((job) => appKey(job.payload?.recipeId, job.result.appId)),
  );
  const observed =
    assignmentStatus ||
    (store.db
      ? storedAssignmentStatus(store, tenant, now, { jobs, publications, ringWrites: rolloutApps })
      : () => null);
  const assigned = new Map();
  for (const pub of publications) {
    if (
      pub.tenantId === tenant.id &&
      pub.appId &&
      pub.version &&
      !pub.deletedAt &&
      !pub.obsoleteCopy &&
      (!pub.configurationStatus || pub.configurationStatus === 'completed') &&
      publicationInDirectory(tenant, pub) &&
      !pub.assignmentsRetiredAt
    ) {
      const knownApp = appKey(pub.recipeId, pub.appId);
      const evidence = observed.holder ? observed.holder(pub) : observed(pub);
      if (
        evidence === false ||
        (evidence !== true &&
          !rolloutApps.get(knownApp)?.includes &&
          !assignedApps.has(knownApp) &&
          !(pub.assignmentsInheritedAt && pub.inheritedAssignmentCount !== 0))
      )
        continue;
      const key = deliveryLineKey(pub.recipeId, pub.updatesOnly),
        highest = assigned.get(key);
      if (!highest || compareVersions(pub.version, highest.version) > 0) assigned.set(key, pub);
    }
  }
  return assigned;
}

export function highestPublishedVersion(store, tenant, recipeId, updatesOnly) {
  return assignedPublications(store, tenant).get(deliveryLineKey(recipeId, updatesOnly));
}

const stageLists = ['rings', 'supersededRings'];
const inclusionToCheck = (ring) =>
  ring?.assignmentPending?.includes ? ring.assignmentPending : ring?.assignmentReconciled;

export async function assertNewerRingAssignments(
  store,
  graph,
  tenant,
  appId,
  versionTransitionId = undefined,
) {
  if (versionTransitionId) {
    const plan = store.get('versionTransition', versionTransitionId, tenant.id);
    // The transition still runs its own write gate at this same transport boundary.
    if (
      plan?.status === 'active' &&
      plan.startedAt &&
      plan.targetAppId === appId &&
      plan.directoryId === tenant.directoryId &&
      !plan.writePolicy &&
      plan.createdBy !== 'transition-scheduler' &&
      plan.targetVersion &&
      plan.sourceVersion &&
      compareVersions(plan.targetVersion, plan.sourceVersion) < 0
    )
      return;
  }
  const rollouts = store
    .all('rollout', tenant.id)
    .filter((rollout) => reviewedDirectory(tenant, rollout) === tenant.directoryId);
  const unresolved = rollouts.filter(
    (rollout) =>
      rollout.appId !== appId &&
      stageLists.some((stages) => rollout[stages]?.some(inclusionToCheck)),
  );
  if (!unresolved.length) return;
  const publications = store.all('publication', tenant.id);
  const binding = (rollout) =>
    publications.find(
      (publication) =>
        publication.appId === rollout.appId &&
        publication.recipeId === rollout.recipeId &&
        publicationInDirectory(tenant, publication),
    );
  const destinations = [
    ...publications.filter(
      (publication) =>
        publication.appId === appId &&
        !publication.deletedAt &&
        publicationInDirectory(tenant, publication),
    ),
    ...rollouts
      .filter((rollout) => rollout.appId === appId && rollout.status === 'active')
      .map((rollout) => ({
        ...rollout,
        version: rollout.version || binding(rollout)?.version,
        updatesOnly: rollout.updatesOnly ?? binding(rollout)?.updatesOnly,
      })),
  ];
  const waiting =
    'A newer ring assignment is awaiting confirmation. Delivery will continue after reconciliation.';
  for (const rollout of unresolved) {
    const publication = binding(rollout);
    const version = rollout.version || publication?.version;
    const updatesOnly = rollout.updatesOnly ?? publication?.updatesOnly;
    if (!version || publication?.deletedAt) continue;
    const lower = destinations.find(
      (destination) =>
        destination.recipeId === rollout.recipeId &&
        destination.version &&
        !!destination.updatesOnly === !!updatesOnly &&
        compareVersions(destination.version, version) < 0,
    );
    if (!lower) continue;
    for (const stages of stageLists)
      for (const [index, ring] of (rollout[stages] || []).entries()) {
        const attempt = inclusionToCheck(ring);
        if (!attempt) continue;
        const readStarted = store.now();
        let read;
        try {
          read = await readPendingRingTarget(graph, tenant, rollout, index, stages);
        } catch {
          reject('DELIVERY_DEFERRED', waiting);
        }
        const current = store.get('tenant', tenant.id);
        if (current?.directoryId !== tenant.directoryId)
          reject(
            'WRITE_DIRECTORY_REVIEW',
            'The Intune directory changed during assignment reconciliation.',
          );
        if (current.connectionStatus === 'disconnected')
          reject(
            'WRITE_CONNECTION_WAIT',
            'The Intune connection needs attention. Check the connection before delivery continues.',
          );
        const row = read.matches[0];
        const settled = readStarted >= Date.parse(attempt.at) + ASSIGNMENT_SETTLE_MS;
        if (!row && !settled) reject('DELIVERY_DEFERRED', waiting);

        const latest = store.get('rollout', rollout.id, tenant.id);
        const currentStage = latest?.[stages]?.[index];
        const currentAttempt = inclusionToCheck(currentStage);
        if (
          currentAttempt?.at === attempt.at &&
          currentAttempt.target === attempt.target &&
          (latest.status === 'cancelled' || stages === 'supersededRings')
        ) {
          // Recheck a known row from a stopped stage at the next lower write as well.
          latest[stages][index] = {
            ...currentStage,
            assignmentPending: undefined,
            assignmentReconciled: row ? { ...attempt, body: read.body, row } : undefined,
            assignmentConfirmedAbsentAt: row ? undefined : new Date(store.now()).toISOString(),
          };
          store.put('rollout', latest);
        }
        if (row)
          reject(
            'WRITE_VERSION_OBSOLETE',
            `Version ${lower.version} was superseded on this deployment line by ${version}.`,
          );
      }
  }
}

export function versionSignalId(tenantId, recipeId, updatesOnly, reason) {
  return `${tenantId}:${recipeId}:${updatesOnly ? 'update' : 'install'}:${reason}`;
}

export function recordVersionSignal(
  store,
  source,
  { updatesOnly, version, reason, policyId = undefined },
) {
  const { tenantId, recipeId } = source;
  const id = versionSignalId(tenantId, recipeId, updatesOnly, reason);
  const previous = store.get('deliveryVersionSignal', id, tenantId);
  if (
    previous?.version === version &&
    previous.sourceId === source.id &&
    previous.sourceVersion === source.version &&
    previous.policyId === policyId
  )
    return;
  store.put('deliveryVersionSignal', {
    id,
    tenantId,
    recipeId,
    reason,
    updatesOnly,
    version,
    policyId,
    sourceId: source.id,
    sourceVersion: source.version,
    since: new Date(store.now()).toISOString(),
  });
}

export function reviewedDirectory(tenant, scope) {
  const changedAt = Date.parse(tenant?.directoryChangedAt);
  const createdAt = Date.parse(scope.createdAt);
  return (
    scope.directoryId ||
    (scope.directoryId === undefined &&
    Number.isFinite(createdAt) &&
    (!tenant?.directoryChangedAt || changedAt < createdAt)
      ? tenant?.directoryId
      : null)
  );
}

export function assertIntuneWrite(store, tenant, scope) {
  const current = store.get('tenant', tenant.id);
  const directoryId = reviewedDirectory(current, scope);
  if (
    !directoryId ||
    current?.directoryId !== directoryId ||
    tenant.directoryId !== directoryId ||
    (scope.publication?.directoryId && scope.publication.directoryId !== directoryId)
  )
    reject(
      'WRITE_DIRECTORY_REVIEW',
      'The Intune directory could not be verified against this job. Review the deployment again.',
    );
  if (current.connectionStatus === 'disconnected')
    reject(
      'WRITE_CONNECTION_WAIT',
      'The Intune connection needs attention. Check the connection before delivery continues.',
    );

  if (scope.policy) {
    const { id, kind, revision } = scope.policy;
    const live = store.get(kind, id, tenant.id);
    if (
      !live?.enabled ||
      (kind === 'subscription' && !live.autoPublish) ||
      (revision && captureUpdatePolicy(live, kind).revision !== revision)
    )
      reject(
        'WRITE_POLICY_CANCELLED',
        'The automatic update policy was turned off or changed. Review the current policy to start new work.',
      );
    if (live.paused)
      reject(
        'WRITE_POLICY_PAUSED',
        'Automatic updates are paused. Delivery will continue after they resume.',
      );
  }

  const { version, recipeId, updatesOnly, publication, build } = scope;
  if (version && recipeId) {
    const highest = highestPublishedVersion(store, tenant, recipeId, updatesOnly);
    if (highest && compareVersions(version, highest.version) < 0)
      reject(
        'WRITE_VERSION_OBSOLETE',
        `Version ${version} was superseded on this deployment line by ${highest.version}.`,
      );
  }
  if (build) assertInstallerVersion((build.id && store.get('build', build.id, tenant.id)) || build);
  if (publication) assertPublicationInstallerVersion(store, publication);
  return directoryId;
}
