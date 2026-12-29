import { revisionHash } from './package-revisions.js';
import { comparableAssignments } from './assignment-comparison.js';
import { comparisonAssignments, inheritedAssignments } from './assignment-inheritance.js';
import { compareVersions } from './domain.js';
import { reviewedDirectory } from './write-gate.js';
import {
  deferredDelivery,
  deliveryRetryDelay,
  isDeliveryDeferred,
  maxDeliveryRetries,
  transientDeliveryError,
} from './delivery-outcome.js';
import { cleanupText } from './cleanup-history.js';
import { rolloutAssignmentStages } from './rollout-assignments.js';

const base = '/deviceAppManagement/mobileApps';
const beta = 'https://graph.microsoft.com/beta' + base;
const exclusion = '#microsoft.graph.exclusionGroupAssignmentTarget';
const zeroFilter = '00000000-0000-0000-0000-000000000000';
const confirmationWindowMs = 15 * 60_000;
const guardRetryMs = 60_000;
const snapshots = (rollout) => [
  ...new Map(
    rolloutAssignmentStages(rollout)
      .flatMap((ring) => ring.assignmentSnapshots || [])
      .filter((row) => row.id)
      .map((row) => [row.id, row]),
  ).values(),
];
const recordedIds = (rollout) =>
  rolloutAssignmentStages(rollout).flatMap((ring) => ring.assignmentIds || []);
const lostAssignmentResponse = (rollout) =>
  rolloutAssignmentStages(rollout).some(
    (ring) =>
      (ring.assignmentStartedAt || ring.status === 'assigned' || ring.status === 'partial') &&
      !ring.assignmentIds?.length &&
      !ring.assignmentSnapshots?.some((row) => row.id),
  );
const signature = ({ intent, target, settings }) =>
  revisionHash(comparisonAssignments([{ intent, target, settings }]));
const isExclusion = (row) =>
  '#' + String(row.target?.['@odata.type'] || '').replace(/^#/, '') === exclusion;
const fail = (message) => {
  throw Object.assign(Error(message), { status: 409, code: 'RING_RETIREMENT_REVIEW' });
};

function coverage(row) {
  const { intent, target: normalized } = inheritedAssignments([row])[0];
  const {
    deviceAndAppManagementAssignmentFilterId: id,
    deviceAndAppManagementAssignmentFilterType: type,
    groupId,
    ...target
  } = normalized;
  const filterId = typeof id === 'string' && id.toLowerCase();
  if (
    (type == null && id != null) ||
    (type != null && !['none', 'include', 'exclude'].includes(type)) ||
    (type === 'none' && id != null && id !== zeroFilter) ||
    (['include', 'exclude'].includes(type) &&
      (!filterId ||
        filterId === zeroFilter ||
        !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(filterId)))
  )
    fail('The replacement assignment filter is ambiguous. Previous assignments were kept.');
  const timing = row.settings?.installTimeSettings;
  const stamp = timing?.startDateTime;
  const start = stamp == null ? -Infinity : Date.parse(stamp);
  if (
    Number.isNaN(start) ||
    (stamp != null && !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(stamp)) ||
    (timing?.useLocalTime != null && typeof timing.useLocalTime !== 'boolean')
  )
    fail('The replacement assignment start time is ambiguous. Previous assignments were kept.');
  const latestLocalOffset = 12 * 3600000;
  return {
    key: signature({
      intent,
      target: { ...target, groupId: groupId?.toLowerCase() },
      settings: undefined,
    }),
    type: type ?? 'none',
    id: filterId,
    availableAt: start + (timing?.useLocalTime ? latestLocalOffset : 0),
  };
}

function coversAssignment(candidate, previous) {
  return (
    candidate.key === previous.key &&
    (candidate.type === 'none' ||
      (['include', 'exclude'].includes(candidate.type) &&
        candidate.type === previous.type &&
        !!candidate.id &&
        candidate.id === previous.id))
  );
}

const publishedRollout = (store, tenant, rollout) =>
  (rollout.publicationId
    ? [store.get('publication', rollout.publicationId, tenant.id)]
    : store.appRecords('publication', tenant.id, rollout.appId)
  ).find(
    (row) =>
      row?.appId === rollout.appId &&
      row.recipeId === rollout.recipeId &&
      row.version === rollout.version &&
      !row.deletedAt &&
      reviewedDirectory(tenant, row) === tenant.directoryId,
  );

const installerFamilies = new Map([
  ['exe', 'exe'],
  ['msi', 'msi'],
  ['msix', 'msix'],
  ['msixbundle', 'msix'],
  ['appx', 'appx'],
  ['appxbundle', 'appx'],
]);
function installerClassification(build) {
  const inspected = build?.installerFacts?.type;
  const discovered = build?.release?.type;
  const family = installerFamilies.get(inspected || discovered);
  const discoveredFamily = installerFamilies.get(discovered);
  const architecture = build?.recipe?.architecture;
  if (
    !family ||
    inspected === 'msp' ||
    discovered === 'msp' ||
    build.patchOnly === true ||
    build.patch ||
    (discoveredFamily && discoveredFamily !== family) ||
    !['x86', 'x64', 'arm64'].includes(architecture)
  )
    return null;
  return { family, architecture };
}

function coversInstaller(store, tenant, previous, replacement) {
  const buildFor = (rollout) => {
    const publication = publishedRollout(store, tenant, rollout);
    return publication?.buildId && store.get('build', publication.buildId, tenant.id);
  };
  const old = installerClassification(buildFor(previous));
  const next = installerClassification(buildFor(replacement));
  return old && next && old.family === next.family && old.architecture === next.architecture;
}

const minimums = [
  'minimumFreeDiskSpaceInMB',
  'minimumMemoryInMB',
  'minimumNumberOfProcessors',
  'minimumCpuSpeedInMHz',
];
function applicability(app) {
  if (
    !app ||
    !Object.hasOwn(app, 'minimumSupportedWindowsRelease') ||
    (app.minimumSupportedWindowsRelease !== null &&
      (typeof app.minimumSupportedWindowsRelease !== 'string' ||
        !app.minimumSupportedWindowsRelease.trim())) ||
    minimums.some(
      (key) =>
        !Object.hasOwn(app, key) ||
        (app[key] !== null && (!Number.isSafeInteger(app[key]) || app[key] < 0)),
    ) ||
    !Array.isArray(app.requirementRules)
  )
    return null;
  const architectures = app.allowedArchitectures ?? app.applicableArchitectures;
  if (typeof architectures !== 'string' || !architectures.trim()) return null;
  const flags = architectures
    .split(',')
    .map((flag) => flag.trim().toLowerCase())
    .sort();
  if (flags.some((flag) => !['none', 'x86', 'x64', 'arm', 'arm64', 'neutral'].includes(flag)))
    return null;
  const rules = [];
  for (const rule of app.requirementRules) {
    if (!rule || typeof rule['@odata.type'] !== 'string') return null;
    const type = rule['@odata.type'].replace(/^#/, '');
    if (
      type !== 'microsoft.graph.win32LobAppPowerShellScriptRequirement' ||
      typeof rule.scriptContent !== 'string' ||
      !rule.scriptContent ||
      Buffer.from(rule.scriptContent, 'base64').toString('base64') !== rule.scriptContent ||
      typeof rule.operator !== 'string' ||
      typeof rule.detectionType !== 'string' ||
      typeof rule.detectionValue !== 'string' ||
      !['user', 'system'].includes(rule.runAsAccount) ||
      typeof rule.runAs32Bit !== 'boolean' ||
      typeof rule.enforceSignatureCheck !== 'boolean'
    )
      return null;
    rules.push(revisionHash({ ...rule, '@odata.type': type }));
  }
  return revisionHash([
    app.minimumSupportedWindowsRelease,
    minimums.map((key) => app[key]),
    flags,
    rules.sort(),
  ]);
}
export function previousRingRollouts(store, tenant, rollout) {
  const updatesOnly = (row) =>
    row.updatesOnly ??
    (row.publicationId && store.get('publication', row.publicationId, tenant.id)?.updatesOnly);
  const scoped = store
    .all('rollout', tenant.id)
    .filter(
      (previous) =>
        previous.recipeId === rollout.recipeId &&
        reviewedDirectory(tenant, previous) === tenant.directoryId &&
        !!updatesOnly(previous) === !!updatesOnly(rollout),
    );
  const latestByPublication = new Map();
  for (const previous of scoped)
    if (
      previous.publicationId &&
      String(previous.createdAt) >=
        String(latestByPublication.get(previous.publicationId)?.createdAt || '')
    )
      latestByPublication.set(previous.publicationId, previous);
  const candidates = scoped.filter(
    (previous) =>
      ['completed', 'cancelled'].includes(previous.status) &&
      previous.appId !== rollout.appId &&
      compareVersions(previous.version, rollout.version) < 0,
  );
  const unknownApps = new Set(candidates.filter(lostAssignmentResponse).map((row) => row.appId));
  const apps = new Set();
  return candidates
    .filter((previous) =>
      unknownApps.has(previous.appId)
        ? lostAssignmentResponse(previous)
        : (previous.status !== 'cancelled' ||
            !previous.publicationId ||
            latestByPublication.get(previous.publicationId)?.id === previous.id) &&
          (snapshots(previous).length || recordedIds(previous).length),
    )
    .sort(
      (a, b) =>
        compareVersions(b.version, a.version) ||
        String(b.createdAt).localeCompare(String(a.createdAt)),
    )
    .filter((previous) => {
      if (apps.has(previous.appId)) return false;
      apps.add(previous.appId);
      return true;
    });
}

export async function retireRingAssignments(worker, tenant, rollout, previous) {
  const { store, graph, deployment } = worker;
  const keys = [previous.appId, rollout.appId].map((id) => `${tenant.id}:${id}`);
  const locks = deployment?.locks;
  if (keys.some((key) => locks?.has(key))) return false;
  keys.forEach((key) => locks?.add(key, { type: 'rollout', id: rollout.id }));
  try {
    const prior = snapshots(previous),
      confirmed = snapshots(rollout);
    if (lostAssignmentResponse(previous))
      fail('A previous assignment write has no saved response. Review its ownership in Intune.');
    const previousIds = new Set(prior.map((row) => row.id));
    if (recordedIds(previous).some((id) => !previousIds.has(id)))
      fail(
        'A recorded previous assignment has no snapshot. Review it before retiring the rollout.',
      );
    const oldPath = `${base}/${previous.appId}/assignments`;
    const expected = new Map(prior.map((row) => [row.id, signature(row)]));
    const deleted = new Set(rollout.retirement?.deletedAssignmentIds || []);
    const visibility = (message) =>
      Object.assign(Error(message), { code: 'RING_RETIREMENT_VISIBILITY' });
    const readPrevious = async () => {
      const current = await graph.list(tenant, oldPath);
      if (current.some((row) => !expected.has(row.id) || expected.get(row.id) !== signature(row)))
        fail('Previous assignments changed. Review them before retiring the rollout.');
      return current;
    };
    const guard = async (requiredRow = undefined) => {
      const latest = store.get('rollout', rollout.id, tenant.id);
      if (latest?.status !== 'completed') fail('The replacement rollout is no longer complete.');
      worker.checkRolloutWrite(tenant, latest);
      const existing = await readPrevious();
      worker.checkRolloutWrite(tenant, latest);
      if (requiredRow && !existing.some((row) => row.id === requiredRow.id))
        throw visibility('The previous assignment could not be confirmed before deletion.');
      if (!existing.length) return existing;
      if (!confirmed.length)
        fail('Review the previous and replacement ring assignments in Intune.');
      if (!coversInstaller(store, tenant, previous, latest))
        fail(
          'Replacement installer coverage could not be confirmed from the recorded builds. Previous assignments were kept.',
        );
      const publication = publishedRollout(store, tenant, latest);
      const [predecessor, successor] = await Promise.all([
        graph.request(tenant, `${beta}/${previous.appId}`),
        graph.request(tenant, `${beta}/${rollout.appId}`),
      ]);
      if (
        successor.publishingState !== 'published' ||
        !successor.committedContentVersion ||
        (publication?.contentVersion &&
          successor.committedContentVersion !== publication.contentVersion) ||
        (publication?.version && successor.displayVersion !== publication.version)
      )
        fail('Replacement Intune content is not confirmed. Previous assignments were kept.');
      const oldApplicability = applicability(predecessor);
      if (!oldApplicability || oldApplicability !== applicability(successor))
        fail(
          'Live Intune applicability is different or could not be read. Previous assignments were kept.',
        );
      const live = await graph.list(tenant, `${base}/${rollout.appId}/assignments`);
      const current = await readPrevious();
      if (requiredRow && !current.some((row) => row.id === requiredRow.id))
        throw visibility('The previous assignment could not be confirmed before deletion.');
      const replacement = new Map(live.map((row) => [row.id, row]));
      if (
        confirmed.some((row) => {
          const actual = replacement.get(row.id);
          return (
            actual &&
            signature(actual) !== signature(row) &&
            (isExclusion(row) ||
              !coversAssignment(coverage(actual), coverage(row)) ||
              revisionHash(comparableAssignments([{ settings: actual.settings }], revisionHash)) !==
                revisionHash(comparableAssignments([{ settings: row.settings }], revisionHash)))
          );
        })
      )
        fail('Replacement assignments changed. Previous assignments were kept.');
      if (confirmed.some((row) => !replacement.has(row.id))) {
        const lastAssignment = Date.parse(latest.rings.at(-1)?.assignedAt);
        if (worker.now() < lastAssignment + confirmationWindowMs)
          throw deferredDelivery('Waiting for Intune to confirm the final ring assignments.');
        fail(
          'Intune has not confirmed all replacement assignments. Previous assignments were kept.',
        );
      }
      const liveCoverage = live.map(coverage);
      const currentCoverage = current.map(coverage);
      if (
        currentCoverage.some(
          (row) => !liveCoverage.some((candidate) => coversAssignment(candidate, row)),
        )
      )
        fail(
          'Replacement rings do not cover all previous targets. Previous assignments were kept.',
        );
      if (
        currentCoverage.some(
          (row) =>
            !liveCoverage.some(
              (candidate) =>
                candidate.availableAt <= worker.now() && coversAssignment(candidate, row),
            ),
        )
      )
        throw deferredDelivery('Waiting for the replacement ring assignments to become available.');
      const previousExclusions = current.filter(isExclusion).map(coverage);
      const recordedExclusions = new Set(confirmed.filter(isExclusion).map(signature));
      const includedIntents = new Set(
        current.filter((row) => !isExclusion(row)).map((row) => row.intent),
      );
      // Distinct Graph groups can overlap. Without membership proof a replacement
      // exclusion of the same intent must already have applied on the predecessor.
      if (
        live.some(
          (row) =>
            isExclusion(row) &&
            includedIntents.has(row.intent) &&
            (!recordedExclusions.has(signature(row)) ||
              !previousExclusions.some((old) => coversAssignment(old, coverage(row)))),
        )
      )
        fail(
          'Replacement exclusions may narrow coverage of previous targets. Previous assignments were kept.',
        );
      if (worker.storage?.locked) throw deferredDelivery('Storage maintenance is running.');
      if (
        ['publication', 'deploymentLink'].some((kind) =>
          store
            .appRecords(kind, tenant.id, previous.appId)
            .some((record) => !record.deletedAt && record.recipeId !== rollout.recipeId),
        )
      )
        fail(
          'The previous app is shared by another deployment profile. Its assignments were kept.',
        );
      for (const id of [previous.appId, rollout.appId])
        deployment?.assertLifecycleAvailable?.(tenant.id, id, rollout.recipeId);
      worker.checkRolloutWrite(tenant, latest);
      return current;
    };
    const rows = await guard();
    rows.sort((a, b) => Number(isExclusion(a)) - Number(isExclusion(b)));
    for (const row of rows) {
      if (deleted.has(row.id)) continue;
      await graph
        .request(tenant, `${oldPath}/${encodeURIComponent(row.id)}`, 'DELETE', undefined, {
          beforeWrite: async () => {
            const current = await guard(row);
            if (isExclusion(row) && current.some((assignment) => !isExclusion(assignment)))
              throw Object.assign(
                Error('Intune still lists the previous inclusions. Their exclusions were kept.'),
                {
                  code: 'RING_RETIREMENT_VISIBILITY',
                },
              );
          },
        })
        .catch((error) => {
          if (error.status === 404)
            throw visibility(
              'The previous assignment disappeared during deletion. Checking again without a write.',
            );
          throw error;
        });
      deleted.add(row.id);
      const latest = store.get('rollout', rollout.id, tenant.id);
      store.put('rollout', {
        ...latest,
        retirement: { ...latest.retirement, deletedAssignmentIds: [...deleted] },
      });
    }
    const remaining = await readPrevious();
    if (remaining.length)
      throw visibility('Waiting for Intune to stop listing deleted ring assignments.');
    // A lone collection can omit a row. Reconcile unaccounted-for IDs by reading
    // each recorded resource before marking the predecessor retired.
    for (const id of expected.keys()) {
      if (deleted.has(id)) continue;
      try {
        await graph.request(tenant, `${oldPath}/${encodeURIComponent(id)}`);
      } catch (error) {
        if (error.status === 404) continue;
        throw error;
      }
      throw visibility('Intune still has an assignment missing from the collection.');
    }
    return true;
  } finally {
    keys.forEach((key) => locks?.delete(key));
  }
}

// Kept for the next release. The 0.53 rollout scheduler does not call this.
export async function retireCompletedRollout(worker, rollout) {
  const tenant = worker.store.get('tenant', rollout.tenantId);
  if (!tenant) return;
  for (const prior of previousRingRollouts(worker.store, tenant, rollout)) {
    rollout = worker.store.get('rollout', rollout.id, tenant.id);
    if (rollout?.status !== 'completed') return;
    const { retiredRolloutIds, reviews } = rollout.retirement || {};
    if (retiredRolloutIds?.includes(prior.id) || reviews?.[prior.id]) continue;
    if (rollout.retirement?.previousRolloutId !== prior.id)
      rollout = worker.store.put('rollout', {
        ...rollout,
        retirement: {
          state: 'running',
          previousRolloutId: prior.id,
          retiredRolloutIds,
          reviews,
        },
      });
    const retirement = await retireRolloutPredecessor(worker, tenant, rollout, prior);
    if (!retirement || ['waiting', 'cancelled'].includes(retirement.state)) return;
  }
  const latest = worker.store.get('rollout', rollout.id, tenant.id);
  if (latest?.status !== 'completed') return;
  const errors = Object.values(latest.retirement?.reviews || {}).filter(Boolean);
  worker.store.put('rollout', {
    ...latest,
    retirement: {
      ...latest.retirement,
      state: errors.length ? 'review' : 'completed',
      error: errors[0],
    },
  });
}
async function retireRolloutPredecessor(worker, tenant, rollout, prior) {
  let retirement;
  try {
    if (!(await retireRingAssignments(worker, tenant, rollout, prior))) return;
    retirement = {
      state: 'completed',
      previousRolloutId: prior.id,
      finishedAt: new Date(worker.now()).toISOString(),
    };
  } catch (error) {
    const deferred = isDeliveryDeferred(error);
    const attempts = (rollout.retirement?.attempts || 0) + Number(!deferred);
    const waiting =
      deferred ||
      ((error.code === 'RING_RETIREMENT_VISIBILITY' || transientDeliveryError(error)) &&
        attempts <= maxDeliveryRetries);
    retirement = {
      state: waiting ? 'waiting' : error.code === 'WRITE_POLICY_CANCELLED' ? 'cancelled' : 'review',
      previousRolloutId: prior.id,
      code: error.code,
      error: cleanupText(error.message),
      attempts,
      ...(waiting
        ? {
            notBefore: new Date(
              worker.now() +
                (deferred ? guardRetryMs : deliveryRetryDelay(attempts, worker.random)),
            ).toISOString(),
          }
        : {}),
    };
  }
  const latest = worker.store.get('rollout', rollout.id, tenant.id);
  if (latest?.status !== 'completed') return;
  worker.store.transaction(() => {
    const retired = new Set(latest.retirement?.retiredRolloutIds || []);
    const reviews = { ...latest.retirement?.reviews };
    if (retirement.state === 'completed' && 'finishedAt' in retirement) {
      retired.add(prior.id);
      const previous = prior.publicationId
        ? worker.store.get('publication', prior.publicationId, tenant.id)
        : worker.store
            .appRecords('publication', tenant.id, prior.appId)
            .find((p) => p.recipeId === prior.recipeId && p.version === prior.version);
      const successor = latest.publicationId
        ? worker.store.get('publication', latest.publicationId, tenant.id)
        : worker.store
            .appRecords('publication', tenant.id, latest.appId)
            .find((p) => p.recipeId === latest.recipeId && p.version === latest.version);
      if (previous?.appId === prior.appId && !previous.deletedAt && !previous.assignmentsRetiredAt)
        worker.store.put('publication', {
          ...previous,
          assignmentsRetiredAt: retirement.finishedAt,
          retiredByPublicationId: successor?.id,
        });
    } else if (retirement.state === 'review') reviews[prior.id] = retirement.error;
    worker.store.put('rollout', {
      ...latest,
      retirement: {
        ...retirement,
        // Intermediate completion must survive a restart before the next predecessor.
        state: ['completed', 'review'].includes(retirement.state) ? 'running' : retirement.state,
        retiredRolloutIds: [...retired],
        reviews,
        ...(retirement.state === 'waiting'
          ? { deletedAssignmentIds: latest.retirement?.deletedAssignmentIds }
          : {}),
      },
    });
  });
  return retirement;
}
