// "Needs attention" items for Home: what is wrong or waiting, how long it has waited and the one action that resolves it.
import { retentionStatus } from './retention-status.js';
import { licensedSourceReadiness } from './custom-sources.js';
import { credentialLabels } from './credential-expiry.js';
import { isAssignmentSweep } from './assignment-sweep-selection.js';
import { automaticProfileWork } from './job-retry.js';
import { compareVersions } from './domain.js';
import { canAccess } from './msp.js';
import { deploymentLines, policyDeployments } from './update-policy.js';
import {
  sourceIssueVisible,
  sourceChecksContinue,
  sourceIssueClass,
  sourceIssuePresentation,
  sourceUpdatesEnabled,
  removedApplication,
} from './source-issues.js';
import { failureGroupTitle, failureGroupClassification } from './update-failure-classes.js';
import { updateHealthEvidenceStale } from './update-health.js';
import { reachAfterProfileChange } from './update-reach.js';
import { inactiveReportingApps, storedAssignmentStatus } from './assignment-evidence.js';
import { reportRetentionFailure, storedRetentionContext } from './report-retention.js';
import { profileLabel } from './profiles.js';
import { cleanText, clipText as clip } from './text-presentation.js';
import { runningAppSettings } from './running-app-settings.js';
import {
  cataloguedSignerPattern,
  needsLegacySignerReview,
  publisherMismatchCode,
} from './signer-trust.js';
import { updateStalls } from './update-stalls.js';
import {
  deliveryEvidence,
  riskDelivery,
  riskDeliveryDetail,
  unresolvedSourceRecipes,
} from './risk-delivery.js';
import { repeatedSkips } from './skipped-app-condition.js';
import { assignmentsUnsettled, latestAssignmentChanges } from './inventory-settle.js';
import { acknowledgedUpload, unresolvedUpload } from './upload-state.js';
import { unresolvedAssignmentWrite } from './delivery-outcome.js';
import { approvalDue, currentResults, refreshReport } from './stage-check.js';
import { reviewedDirectory, versionSignalId } from './write-gate.js';
import {
  configurationResumable,
  lifecycleAttentionMs,
  packageClosureNotice,
  operatorWaitEnd,
  storedWaitSystemOwned,
  automaticUpdatesPaused,
} from './lifecycle-conflicts.js';
import { redactStoredText } from './bridge.js';
import { contentItem } from './stale-rebuilds.js';
import {
  automaticRolloutBlockers,
  automaticRolloutGuardBlocker,
  automaticRolloutState,
  requiredRolloutRings,
  usesAutomaticRings,
} from './automatic-rings.js';

export { compareVersions } from './domain.js';

// The holder of a per-app lock, named and linked like the blocker of a wait.
function lockHolderReference(store, tenantId, holder, recipeId) {
  if (!holder?.id) return { name: 'an operation without a recorded job or plan' };
  const wait = {
    job: () => ({ details: { blockingJobId: holder.id } }),
    transition: () => ({ details: { transitionId: holder.id, status: 'active' } }),
    rollout: () => ({ details: { rolloutId: holder.id } }),
    flow: () => ({ details: { flowId: holder.id } }),
    campaign: () => ({ details: { campaignId: holder.id } }),
    retention: () => ({ code: 'RETENTION_PLAN_PROTECTED', details: { planId: holder.id } }),
    publication: () => ({ details: { publicationId: holder.id } }),
    plan: () => ({ code: 'DESIRED_CONFIGURATION_PENDING', details: { planId: holder.id } }),
  }[holder.type]?.();
  const linked = wait && selfHealBlocker(store, tenantId, wait, recipeId);
  if (holder.type === 'operator') {
    const user = store.get('user', holder.id);
    return { name: `a console request by ${user?.name || holder.id}` };
  }
  if (holder.type === 'job') {
    const job = store.get('job', holder.id, tenantId);
    const kind = job?.kind || holder.kind;
    return {
      name: `the ${kind ? kind + ' ' : ''}job ${holder.id}`,
      action: { type: 'job', id: holder.id, label: 'Review holding job' },
    };
  }
  const names = {
    transition: 'the version transition',
    rollout: 'the rollout',
    flow: 'the guided deployment',
    campaign: 'the deployment campaign',
    retention: 'the retention plan',
    removal: 'the application removal',
    publication: 'the configuration retry of publication',
    plan: 'the desired configuration plan',
  };
  return {
    name: `${names[holder.type] || 'the operation'} ${holder.id}`,
    ...(linked?.action ? { action: { ...linked.action, label: 'Review holder' } } : {}),
  };
}
function selfHealBlocker(store, tenantId, wait, recipeId) {
  const d = wait.details || {};
  const page = (href, label, id) => ({ type: 'page', href, label, id });
  if (d.rolloutId) {
    const rollout = store.get('rollout', d.rolloutId, tenantId);
    if (!rollout || !['active', 'paused'].includes(rollout.status)) return;
    return {
      name: `the ${rollout.status} rollout${rollout.version ? ' for version ' + rollout.version : ''}`,
      action: page(
        '#rings?rollout=' + encodeURIComponent(rollout.id),
        'Open blocking rollout',
        rollout.id,
      ),
    };
  }
  const campaignId =
    d.campaignId ||
    (d.workflowId && store.get('campaignTarget', d.workflowId, tenantId)?.campaignId);
  if (campaignId) {
    const campaign = store.get('campaign', campaignId);
    return {
      name: campaign?.appSetName
        ? `the ${campaign.appSetName} campaign`
        : 'the deployment campaign',
      action: page(
        '#customers/app-sets?campaign=' + encodeURIComponent(campaignId),
        'Open blocking campaign',
        campaignId,
      ),
    };
  }
  const flow = d.flowId || (d.workflowId && !d.campaignId && d.workflowId);
  if (flow && store.get('deploymentFlow', flow, tenantId))
    return {
      name: 'the open deployment workflow',
      action: { type: 'flow', id: flow, label: 'Open blocking deployment workflow' },
    };
  if (d.operationId)
    return {
      name: 'the Intune configuration operation',
      action: page(
        '#intune-configuration?operation=' + encodeURIComponent(d.operationId),
        'Open blocking configuration',
        d.operationId,
      ),
    };
  if (d.planId && wait.code === 'DESIRED_CONFIGURATION_PENDING')
    return {
      name: 'the desired-configuration plan',
      action: page(
        '#deployments?desired-plan=' +
          encodeURIComponent(d.planId) +
          '&app=' +
          encodeURIComponent(d.appId),
        'Open blocking desired-configuration plan',
        d.planId,
      ),
    };
  if (d.transitionId)
    return {
      name: `the ${d.status || 'open'} version transition`,
      action: page(
        '#transitions?transition=' + encodeURIComponent(d.transitionId),
        'Open blocking version transition',
        d.transitionId,
      ),
    };
  if (d.planId && wait.code === 'RETENTION_PLAN_PROTECTED')
    return {
      name: 'the retention plan',
      action: page(
        '#catalog/retention?plan=' + encodeURIComponent(d.planId),
        'Open blocking retention plan',
        d.planId,
      ),
    };
  if (d.publicationId && recipeId)
    return {
      name: 'the pending publication configuration',
      action: page(
        '#application/' +
          encodeURIComponent(recipeId) +
          '/versions?publication=' +
          encodeURIComponent(d.publicationId),
        'Open blocking publication',
        d.publicationId,
      ),
    };
  if (d.companionReviewId && recipeId)
    return {
      name: 'the review of the Available app targets',
      action: { type: 'application', id: recipeId, label: 'Review deployment' },
    };
  const jobId = d.blockingJobId || d.owningJobId;
  if (jobId)
    return {
      name: 'the blocking job',
      action: { type: 'job', id: jobId, label: 'Open blocking job' },
    };
  if (recipeId)
    return {
      name: 'the application operation',
      action: { type: 'application', id: recipeId, label: 'Open application' },
    };
}

// What a person must do to end a wait the platform cannot end on its own.
function operatorStep(store, tenantId, wait, blocker) {
  const d = wait.details || {};
  const ringStep = (record, noun) => {
    if (!record) return;
    if (record.status === 'paused') return `Resume or cancel the paused ${noun}.`;
    const next = record.rings?.find((ring) => ring.status !== 'assigned');
    if (next?.requireApproval && !next.approvedAt)
      return `Approve the next ring of the ${noun}, or cancel it.`;
    if (next?.status === 'error') return `Retry or cancel the failed ring of the ${noun}.`;
  };
  return (
    (d.rolloutId && ringStep(store.get('rollout', d.rolloutId, tenantId), 'rollout')) ||
    (d.transitionId &&
      ringStep(store.get('versionTransition', d.transitionId, tenantId), 'version transition')) ||
    `Review ${blocker.name}, then finish or cancel it.`
  );
}
// Severity and wording of a long wait follow its blocker's live owner: work the platform runs
// continues automatically; a blocker only a person can end is high and names the step.
// The step and the link name the record that needs a person: the end of the chain of waits.
function waitPresentation(store, tenantId, wait, blocker, recipeId) {
  if (storedWaitSystemOwned(store, tenantId, wait))
    return {
      severity: 'warning',
      operatorOwned: false,
      tail: 'It continues automatically.',
      action: blocker.action,
    };
  const end = operatorWaitEnd(store, tenantId, wait);
  const owner = (end !== wait && selfHealBlocker(store, tenantId, end, recipeId)) || blocker;
  return {
    severity: 'critical',
    operatorOwned: true,
    tail: `It does not continue on its own. ${operatorStep(store, tenantId, end, owner)}`,
    action: owner.action,
  };
}

export const blocksDelivery = (job) => unresolvedUpload(job) || unresolvedAssignmentWrite(job);

export function jobNeedsAttention(job, resolutions = undefined, tenant = undefined) {
  if (
    acknowledgedUpload(job, tenant) ||
    (unresolvedUpload(job) &&
      job.uploadReconciliation?.historical &&
      job.uploadReconciliation.state !== 'operator')
  )
    return false;
  if (blocksDelivery(job) && ['failed', 'interrupted'].includes(job.status)) return true;
  return (
    ['failed', 'interrupted'].includes(job.status) &&
    !job.dismissedAt &&
    !resolutions?.has?.(job.id) &&
    !job.sourceIssueId &&
    !job.sourceIssueFingerprint &&
    !isAssignmentSweep(job) &&
    !(job.status === 'queued' && job.retry?.state === 'waiting') &&
    !(
      ['queued', 'running'].includes(job.status) &&
      ['waiting', 'checking'].includes(job.verification?.state)
    )
  );
}

export function sourceIssueDetail(issue, checksContinue = true, options = {}) {
  const { summary, guidance } = sourceIssuePresentation(issue, { ...options, checksContinue });
  return summary + ' ' + guidance;
}

const severityRank = { critical: 0, warning: 1, info: 2 };
const compareAttentionItems = (a, b) =>
  severityRank[a.severity] - severityRank[b.severity] ||
  Number(!!a.evidenceStale) - Number(!!b.evidenceStale) ||
  (a.evidenceStale
    ? String(a.id).localeCompare(String(b.id))
    : String(a.since || '').localeCompare(String(b.since || '')));

function confirmedObsolete({ version, sourceVersion }) {
  return (
    [version, sourceVersion].every(
      (v) => typeof v === 'string' && /^v?\d[\da-z]*(?:[._+-][\da-z]+)*$/i.test(v.trim()),
    ) &&
    compareVersions(version, sourceVersion) <= 0 &&
    // Token comparison of suffixed releases can mistake a v prefix for a higher version.
    compareVersions(version.trim().replace(/^v/i, ''), sourceVersion.trim().replace(/^v/i, '')) <= 0
  );
}

// A line signal may be replaced by another check. Resolve only the specific refusal,
// never other work sharing its line or an upload whose dispatch is uncertain.
export function obsoleteInheritanceCopy(job, store) {
  const payload = job.payload,
    sourceId = payload?.inheritance?.sourcePublicationId;
  if (
    !['publish', 'assign'].includes(job.kind) ||
    job.code !== 'INHERITANCE_VERSION_NOT_NEWER' ||
    !job.tenantId ||
    !payload?.recipeId ||
    !sourceId ||
    !automaticProfileWork(job) ||
    job.result?.publicationId ||
    job.result?.uploadAttempted ||
    job.result?.appId
  )
    return;
  const assigning = job.kind === 'assign';
  // A saved plan may include requirement changes even before the assignment POST.
  if (
    assigning
      ? !payload.publicationId ||
        payload.inheritancePlan ||
        job.verification ||
        payload.retryOf ||
        job.result
      : !payload.buildId || job.uploadAttempted !== false
  )
    return;
  let block = job.versionBlock;
  if (!block && job.status === 'failed' && store) {
    // Before structured refusals, the diagnostic froze the source version at preflight.
    const sourceVersion = job.error?.match(
      /^Assignment inheritance requires a version newer than the current source \(([^()]+)\)\. This copy needs no assignments\.$/,
    )?.[1];
    if (!sourceVersion) return;
    if (assigning) {
      const destination = store.get('publication', payload.publicationId, job.tenantId);
      const signal = store.get(
        'deliveryVersionSignal',
        versionSignalId(
          job.tenantId,
          payload.recipeId,
          payload.inheritance.updatesOnly,
          'obsolete-copy',
        ),
        job.tenantId,
      );
      if (
        destination?.recipeId !== payload.recipeId ||
        signal?.sourceId !== sourceId ||
        signal.policyId !== payload.inheritance.policyId ||
        signal.sourceVersion !== sourceVersion ||
        signal.version !== destination.version
      )
        return;
      block = signal;
    } else {
      const build = store.get('build', payload.buildId, job.tenantId);
      if (!build || build.recipeId !== payload.recipeId) return;
      block = { version: build.release?.version, sourceVersion, sourceId };
    }
  }
  if (block?.sourceId === sourceId && confirmedObsolete(block))
    return { reason: 'obsoleteCopy', version: block.version, sourceVersion: block.sourceVersion };
}

// Derived only: never rewrite historical outcomes or mark a resolution as a dismissal.
// Group first, then sweep newest finishes with the highest successful version seen.
// Equal finishes cannot resolve each other, regardless of stored row order.
// With a store, failed work of a removed application is resolved too. The job record stays as it was.
export function jobAttentionResolutions(jobs, store = undefined, isRemoved = undefined) {
  const groups = new Map(),
    resolutions = new Map();
  for (const job of jobs) {
    if (job.status === 'failed' || job.status === 'cancelled') {
      const skip = obsoleteInheritanceCopy(job, store);
      if (skip) resolutions.set(job.id, skip);
    }
    const version = job.payload?.release?.version,
      finished = Date.parse(job.finishedAt);
    if (
      job.kind !== 'build' ||
      !['failed', 'interrupted', 'succeeded', 'recovered'].includes(job.status) ||
      !job.tenantId ||
      !job.payload?.recipeId ||
      typeof version !== 'string' ||
      !version.trim() ||
      !Number.isFinite(finished)
    )
      continue;
    const key = JSON.stringify([job.tenantId, job.payload.recipeId, job.kind]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ job, version, finished });
  }
  for (const rows of groups.values()) {
    if (
      !rows.some(({ job }) => ['failed', 'interrupted'].includes(job.status)) ||
      !rows.some(({ job }) => ['succeeded', 'recovered'].includes(job.status))
    )
      continue;
    rows.sort((a, b) => b.finished - a.finished);
    let best;
    for (let start = 0; start < rows.length;) {
      let end = start + 1;
      while (end < rows.length && rows[end].finished === rows[start].finished) end++;
      for (let i = start; i < end; i++) {
        const { job, version } = rows[i];
        if (
          ['failed', 'interrupted'].includes(job.status) &&
          best &&
          compareVersions(best.version, version) >= 0
        )
          resolutions.set(job.id, {
            jobId: best.job.id,
            version: best.version,
            finishedAt: best.job.finishedAt,
          });
      }
      for (let i = start; i < end; i++) {
        const row = rows[i];
        if (
          ['succeeded', 'recovered'].includes(row.job.status) &&
          (!best || compareVersions(row.version, best.version) > 0)
        )
          best = row;
      }
      start = end;
    }
  }
  if (store || isRemoved)
    addRemovedApplicationResolutions(
      jobs,
      isRemoved || ((tenantId, recipeId) => removedApplication(store, tenantId, recipeId)),
      resolutions,
    );
  return resolutions;
}
// Positive evidence only: the removal record of that customer and no recipe now. A recipe id that never had a
// recipe (an unlinked Intune app, "intune:<appId>") is not a removed application. A recipe of another customer
// never counts, and a recreated recipe makes its jobs count again. Cost: one keyed read per distinct application
// of a failed or interrupted job, none when there is no such job; recipe bodies are read only for removal records.
function addRemovedApplicationResolutions(jobs, isRemoved, resolutions) {
  const known = new Map();
  for (const job of jobs) {
    const recipeId = job.payload?.recipeId;
    if (
      !['failed', 'interrupted'].includes(job.status) ||
      !job.tenantId ||
      typeof recipeId !== 'string' ||
      !recipeId ||
      resolutions.has(job.id)
    )
      continue;
    const key = JSON.stringify([job.tenantId, recipeId]);
    if (!known.has(key)) known.set(key, isRemoved(job.tenantId, recipeId));
    if (known.get(key)) resolutions.set(job.id, { reason: 'applicationRemoved' });
  }
}

export function jobAttentionState(job, resolutions = undefined, tenant = undefined) {
  const resolution = resolutions?.get(job.id);
  return {
    needsAttention: jobNeedsAttention(job, resolutions, tenant),
    ...(blocksDelivery(job) && !acknowledgedUpload(job, tenant)
      ? { dismissedAt: undefined, dismissedBy: undefined }
      : {}),
    ...(resolution ? { resolution } : {}),
  };
}
const jobTitles = {
  discover: 'Source check failed',
  build: 'Package build failed',
  assign: 'Assignment failed',
  retire: 'Previous version still assigned',
  handover: 'New version not handed over',
};

function removedDeploymentProfileName(store, tenantId, recipeId) {
  const removed = store.get('removedRecipe', recipeId, tenantId);
  const archivedName = removed && cleanText(profileLabel(removed));
  if (archivedName) return archivedName;
  const audit = store.db
    .prepare(
      `SELECT nullif(trim(json_extract(detail,'$.name')),'') AS name FROM audit
     WHERE tenant=? AND action='application.removed' AND json_extract(detail,'$.recipeId')=?
       AND name IS NOT NULL ORDER BY seq DESC LIMIT 1`,
    )
    .get(tenantId, recipeId);
  if (audit?.name) return audit.name;
  const publication = store.db
    .prepare(
      `SELECT coalesce(nullif(trim(json_extract(body,'$.name')),''),
                     nullif(trim(json_extract(body,'$.displayName')),'')) AS name
     FROM records WHERE kind='publication' AND tenant=? AND json_extract(body,'$.recipeId')=?
       AND name IS NOT NULL ORDER BY rowid DESC LIMIT 1`,
    )
    .get(tenantId, recipeId);
  if (publication?.name) return publication.name;
  const snapshotName = store
    .buildsForRecipe(tenantId, recipeId)
    .map((build) => build.recipe && cleanText(profileLabel(build.recipe)))
    .find(Boolean);
  return snapshotName || null;
}

function credentialAttention(row) {
  const label = credentialLabels[row.type];
  const expiry = row.band === 0 ? 'expired' : `expires within ${row.band} days`;
  return {
    id: 'credential:' + row.id,
    kind: 'credential-expiry',
    severity: row.band === 0 ? 'critical' : 'warning',
    title: `${label} ${expiry}`,
    detail: `${label} validity ends ${row.notAfter.slice(0, 10)} UTC. Renew the credential and verify the replacement.`,
    since: new Date(Date.parse(row.notAfter) - row.band * 86400000).toISOString(),
    credential: { type: row.type, band: row.band, notAfter: row.notAfter },
    action: {
      type: 'page',
      page: row.type.startsWith('entra-') ? 'customers' : 'settings',
      label: 'Review credential',
    },
  };
}

export class Attention {
  /**
   * @param {import('./store.js').Store} store
   * @param {{permissions?: import('./permissions.js').PermissionCheck, statusAutomation?: import('./status-automation.js').StatusAutomation, riskInsight?: import('./risk-insight.js').RiskInsight, contentRefresh?: import('./content-refresh.js').ContentRefresh, deployment?: import('./deployment.js').Deployment, credentialExpiry?: import('./credential-expiry.js').CredentialExpiry, applicationLocks?: Array<Set<string> & { holders?: () => Array<{key: string, token?: string, since?: number, holder?: {type: string, id: string, kind?: string}}> }>, now?: () => number}} [options]
   */
  constructor(
    store,
    {
      permissions,
      statusAutomation,
      riskInsight,
      contentRefresh,
      deployment,
      credentialExpiry,
      applicationLocks = [],
      now = store.now,
    } = {},
  ) {
    this.applicationLocks = applicationLocks;
    this.store = store;
    this.permissions = permissions;
    this.statusAutomation = statusAutomation;
    this.riskInsight = riskInsight;
    this.now = now;
    this.contentRefresh = contentRefresh;
    this.deployment = deployment;
    this.credentialExpiry = credentialExpiry;
  }
  forTenant(tenantId, includePlatform = false) {
    const store = this.store,
      tenant = store.get('tenant', tenantId);
    if (!tenant) return [];
    const items = [],
      lineNow = this.now(),
      recipes = new Map(store.all('recipe', tenantId).map((r) => [r.id, r])),
      releases = store.all('release', tenantId),
      releasesById = new Map(releases.map((r) => [r.id, r])),
      releaseFor = (id) => releasesById.get(`${tenantId}:${id}`),
      label = (id) => {
        const r = recipes.get(id);
        return r
          ? r.name + (r.profileName && r.profileName !== 'Default' ? ' · ' + r.profileName : '')
          : null;
      };
    // Details quote stored error text, which can predate redaction at the source. Every presented
    // string is redacted by the stored-record rules, nested ones included: signed URLs and loose
    // signatures everywhere, every URL query in fields named for an error or failure. Only the
    // detail is shortened.
    const add = (item) => {
      const shown = redactStoredText(item);
      items.push({
        customerId: tenant.id,
        customerName: tenant.name,
        ...shown,
        detail:
          shown.detail == null
            ? shown.detail
            : item.kind === 'update-stalled'
              ? shown.detail
              : clip(
                  shown.detail,
                  item.kind === 'source-issue' ||
                    (item.kind === 'updateHealth' && item.action.type === 'application') ||
                    item.id.startsWith('delivery-wait:') ||
                    item.id.startsWith('rollout-rings:') ||
                    item.id === 'report-retention-hold'
                    ? 600
                    : 240,
                ),
      });
    };
    for (const row of this.credentialExpiry?.forTenant(tenant) || []) add(credentialAttention(row));
    if (includePlatform) items.push(...this.platformCredentials());
    const flows = store.all('deploymentFlow', tenantId),
      jobs = store.overviews('job', tenantId),
      resolutions = jobAttentionResolutions(jobs, store),
      jobsById = new Map(jobs.map((job) => [job.id, job])),
      subscriptions = store.all('subscription', tenantId),
      allPublications = store.all('publication', tenantId),
      sourceIssues = store.all('sourceIssue', tenantId),
      signals = store.all('deliveryVersionSignal', tenantId),
      subscriptionsByRecipe = new Map(subscriptions.map((sub) => [sub.recipeId, sub])),
      subscription = (recipeId) => subscriptionsByRecipe.get(recipeId);

    const inheritanceVersionItems = new Set();
    // Prefer the actionable job over a second warning for the same unresolved line.
    const versionFailures = new Set(
      jobs
        .filter(
          (j) =>
            j.code === 'INHERITANCE_VERSION_NOT_NEWER' &&
            j.payload?.inheritance &&
            jobNeedsAttention(j, resolutions, tenant),
        )
        .map((j) =>
          JSON.stringify([
            j.payload.recipeId,
            j.payload.inheritance.sourcePublicationId,
            !!j.payload.inheritance.updatesOnly,
          ]),
        ),
    );
    const needsVersionReview = (block, recipeId, updatesOnly) =>
      !confirmedObsolete(block) &&
      !versionFailures.has(JSON.stringify([recipeId, block.sourceId, !!updatesOnly]));
    for (const signal of signals) {
      const sub = subscription(signal.recipeId);
      if (!sub?.enabled || !sub.autoPublish || !recipes.has(signal.recipeId)) continue;
      const line = signal.updatesOnly ? 'update' : 'install';
      const vendor = signal.reason === 'vendor-regression';
      if (
        signal.policyId &&
        (signal.policyId !== sub.inheritancePolicyId ||
          signal.sourceId !== (sub.inheritanceSources?.[line] || sub.inheritFromPublicationId))
      )
        continue;
      const id = `inheritance-version:${signal.recipeId}:${line}`;
      if (!vendor) {
        inheritanceVersionItems.add(id);
        if (!needsVersionReview(signal, signal.recipeId, signal.updatesOnly)) continue;
      }
      add({
        id: vendor ? `vendor-version:${signal.recipeId}:${line}` : id,
        kind: vendor ? 'vendor-version-regression' : 'inheritance-version',
        severity: 'warning',
        title: vendor
          ? 'Vendor rollback or numbering restart, review the source'
          : 'Review the assignment source and package versions',
        application: label(signal.recipeId),
        recipeId: signal.recipeId,
        detail: `Version ${signal.version || 'unknown'} was skipped. This line already has version ${signal.sourceVersion || 'unknown'}.`,
        since: signal.since,
        action: { type: 'update-policy', id: signal.recipeId, label: 'Review the source' },
      });
    }
    let assignmentStatus;
    const readAssignmentStatus = () =>
      tenant.directoryId
        ? (assignmentStatus ??= storedAssignmentStatus(store, tenant, lineNow, {
            jobs,
            includeTargets: true,
          }))
        : undefined;
    for (const sub of subscriptions) {
      if (
        !sub.enabled ||
        !sub.autoPublish ||
        sub.assignmentMode !== 'inherit' ||
        !recipes.has(sub.recipeId)
      )
        continue;
      for (const [line, block] of Object.entries(sub.inheritanceVersionBlocks || {})) {
        const sourceId = sub.inheritanceSources?.[line] || sub.inheritFromPublicationId;
        if (block.policyId !== sub.inheritancePolicyId || block.sourceId !== sourceId) continue;
        const id = `inheritance-version:${sub.recipeId}:${line}`;
        if (
          inheritanceVersionItems.has(id) ||
          !needsVersionReview(block, sub.recipeId, line === 'update')
        )
          continue;
        inheritanceVersionItems.add(id);
        add({
          id,
          kind: 'inheritance-version',
          severity: 'warning',
          title: 'Review the assignment source and package versions',
          application: label(sub.recipeId),
          recipeId: sub.recipeId,
          detail: `Version ${block.version || 'unknown'} was skipped. The assignment source already has version ${block.sourceVersion || 'unknown'}.`,
          since: block.since,
          action: { type: 'update-policy', id: sub.recipeId, label: 'Review the source' },
        });
      }
      const sourceId =
        sub.updateCompanion?.sourcePublicationId ||
        sub.inheritanceSources?.install ||
        sub.inheritFromPublicationId ||
        sub.inheritanceSources?.update;
      const source = sourceId && store.get('publication', sourceId, tenantId);
      if (sub.updateCompanion) {
        const review = store.get('companionSourceReview', sub.id, tenantId);
        if (review?.sourceId === sourceId && review.directoryId === tenant.directoryId)
          add({
            id: `companion-source-review:${sub.recipeId}`,
            kind: 'companion-source-review',
            severity: 'warning',
            title: 'Review the Available app targets',
            application: label(sub.recipeId),
            recipeId: sub.recipeId,
            detail: review.reason,
            since: review.updatedAt,
            action: { type: 'application', id: sub.recipeId, label: 'Review deployment' },
          });
        const destinationId = sub.inheritanceSources?.update;
        const destination = destinationId && store.get('publication', destinationId, tenantId);
        if (
          destination?.updatesOnly &&
          !destination.deletedAt &&
          !destination.obsoleteCopy &&
          (!destination.configurationStatus || destination.configurationStatus === 'completed') &&
          (!destination.directoryId || destination.directoryId === tenant.directoryId) &&
          destination.companionSourcePublicationId === sourceId &&
          !store.get('appRemoval', `${tenantId}:${destination.appId}`)
        ) {
          const observed = readAssignmentStatus()?.evidence(destination) || { assigned: null };
          const assigned = observed.targets
            ? observed.targets.some(
                (row) =>
                  row.intent === 'required' &&
                  !row.target?.['@odata.type']?.toLowerCase().includes('exclusion'),
              )
            : (observed.assigned ??
              !!(
                destination.assignmentsInheritedAt &&
                destination.inheritedAssignmentCount > 0 &&
                !destination.assignmentsRetiredAt
              ));
          if (assigned) continue;
        }
      }
      if (
        !source ||
        source.deletedAt ||
        source.updatesOnly ||
        (source.directoryId && source.directoryId !== tenant.directoryId)
      )
        continue;
      // An independent Update-only line with a reviewed source already updates installed
      // copies; the companion review refuses to add a second one, so do not suggest it.
      const independentUpdate =
        !sub.updateCompanion &&
        (!sub.inheritanceDirectoryId || sub.inheritanceDirectoryId === tenant.directoryId) &&
        sub.inheritanceSources?.update &&
        store.get('publication', sub.inheritanceSources.update, tenantId);
      if (
        independentUpdate?.updatesOnly &&
        independentUpdate.recipeId === sub.recipeId &&
        independentUpdate.appId &&
        !independentUpdate.deletedAt &&
        !['pending', 'failed'].includes(independentUpdate.configurationStatus) &&
        (!independentUpdate.directoryId || independentUpdate.directoryId === tenant.directoryId) &&
        !store.get('appRemoval', `${tenantId}:${independentUpdate.appId}`)
      )
        continue;
      const evidence = store.get('assignmentTiming', `${tenantId}:${sourceId}`, tenantId);
      const available =
        evidence?.directoryId === tenant.directoryId && evidence.available !== undefined
          ? evidence.available
          : flows.some(
              (flow) =>
                flow.status === 'completed' &&
                flow.directoryId === tenant.directoryId &&
                flow.publicationId === source.id &&
                flow.purpose === 'available',
            ) ||
            jobs.some(
              (job) =>
                job.kind === 'assign' &&
                job.status === 'succeeded' &&
                job.payload?.publicationId === source.id &&
                job.payload?.assignment?.intent === 'available',
            );
      if (available)
        add({
          id: `company-portal-not-updated:${sub.recipeId}`,
          kind: 'company-portal-not-updated',
          severity: 'warning',
          title: 'Company Portal installs need an update-only companion',
          application: label(sub.recipeId),
          recipeId: sub.recipeId,
          detail: 'Add a Required update-only app on the same targets to update installed copies.',
          action: {
            type: 'application',
            id: sub.recipeId,
            label: 'Add update-only companion',
            href: `#application/${encodeURIComponent(sub.recipeId)}?companion=review`,
          },
        });
    }

    if (tenant.directoryId && tenant.connectionStatus === 'error')
      add({
        id: 'connection',
        kind: 'connection',
        severity: 'critical',
        title: 'Intune connection failed',
        detail: tenant.connectionError || 'The last connection test failed.',
        since: tenant.connectionCheckedAt || tenant.updatedAt,
        action: { type: 'page', page: 'customers', label: 'Check connection' },
      });

    const permissionView = tenant.directoryId ? this.permissions?.view(tenantId) : null;
    if (permissionView) {
      const view = permissionView;
      if (view.error)
        add({
          id: 'permissions-check',
          kind: 'permissions',
          severity: 'warning',
          title: 'Permission check failed',
          detail: view.error,
          since: view.checkedAt,
          action: { type: 'permissions', label: 'Review permissions' },
        });
      const missing = view.results.filter((r) => r.status === 'missing');
      if (missing.length)
        add({
          id: 'permissions',
          kind: 'permissions',
          severity: missing.some((r) => r.required) ? 'critical' : 'warning',
          title:
            missing.length === 1
              ? `Intune permission missing: ${missing[0].permission}`
              : `${missing.length} Intune permissions missing`,
          detail: missing
            .map((r) => `${r.permission} (${r.required ? 'required' : r.featureLabel})`)
            .join(', '),
          since: view.checkedAt,
          action: { type: 'permissions', label: 'Review permissions' },
        });
    }

    const runningApp = runningAppSettings(store, tenant);
    if (runningApp.problem)
      add({
        id: 'running-app-setting',
        kind: 'configuration',
        severity: 'warning',
        title: 'Running-application setting needs repair',
        detail: runningApp.problem,
        action: { type: 'page', page: 'settings/package-defaults', label: 'Repair setting' },
      });
    const remediation = store.get('remediationState', tenantId, tenantId);
    if (
      tenant.directoryId &&
      remediation?.directoryId === tenant.directoryId &&
      ['blocked', 'error'].includes(remediation.state) &&
      this.now() - Date.parse(remediation.statusChangedAt) > 3600000
    )
      add({
        id: 'remediation',
        kind: 'remediation',
        severity: 'warning',
        title: 'Update health scripts need attention',
        detail:
          'The update health scripts could not be published or verified. Open Update health Settings to review the cause and next step.',
        since: remediation.statusChangedAt,
        action: {
          type: 'page',
          page: 'update-health',
          tab: 'settings',
          label: 'Review script settings',
        },
      });
    const content = contentItem(
      (tenant.directoryId && this.contentRefresh?.deliveryRows(tenant)) || [],
    );
    if (content) add(content);
    const updateHealthIssues = store.all('updateHealthIssue', tenantId);
    const inactiveApps = updateHealthIssues.some(
      (issue) => issue.directoryId === tenant.directoryId && issue.status === 'open',
    )
      ? inactiveReportingApps(store, tenant, lineNow, allPublications, readAssignmentStatus())
      : new Map();
    const repeated = repeatedSkips(
      updateHealthIssues.filter(
        (issue) =>
          !!tenant.directoryId &&
          issue.directoryId === tenant.directoryId &&
          issue.status === 'open' &&
          !inactiveApps.has(issue.appId),
      ),
      (issue) => issue.deviceCount > 0 && !updateHealthEvidenceStale(issue, lineNow),
    );
    for (const issue of updateHealthIssues) {
      if (
        issue.directoryId !== tenant.directoryId ||
        !tenant.directoryId ||
        issue.status !== 'open' ||
        inactiveApps.has(issue.appId)
      )
        continue;
      const awaitingRecovery = issue.deviceCount === 0;
      const noSignedInUser = issue.class === 'no-signed-in-user';
      if (issue.class === 'waiting' && awaitingRecovery) continue;
      // Another version already shows the same skip; Update health lists every version.
      if (repeated.has(issue.id)) continue;
      const now = this.now();
      const evidenceStale = updateHealthEvidenceStale(issue, now);
      if (issue.class === 'reaches-no-device') {
        if (
          evidenceStale ||
          awaitingRecovery ||
          automaticUpdatesPaused(subscription(issue.recipeId))
        )
          continue;
        const changed = reachAfterProfileChange(store, tenant, issue);
        add({
          id: 'update-health:' + issue.id,
          kind: 'updateHealth',
          severity: 'warning',
          title: failureGroupTitle(issue),
          application: issue.application || label(issue.recipeId),
          recipeId: issue.recipeId,
          detail: [failureGroupClassification(issue)?.explanation, (changed || issue).profileRemedy]
            .filter(Boolean)
            .join(' '),
          since: issue.firstSeenAt,
          action: changed
            ? { type: 'application', id: issue.recipeId, label: 'Open application' }
            : {
                type: 'edit-profile',
                id: issue.recipeId,
                href: '#application/' + issue.recipeId + '/settings',
                label: 'Edit profile',
              },
        });
        continue;
      }
      if (evidenceStale) {
        const elapsed = now - Date.parse(issue.evidenceAt);
        const days = Math.floor(elapsed / 86400000);
        const age =
          !Number.isFinite(days) || elapsed < -300000
            ? 'The last report time is unavailable.'
            : days < 1
              ? 'The last usable report is less than a day old.'
              : `The last report is ${days} ${days === 1 ? 'day' : 'days'} old.`;
        const schedule = store.get(
          'deploymentReportSchedule',
          JSON.stringify([tenantId, issue.appId]),
          tenantId,
        );
        add({
          id: 'update-health:' + issue.id,
          kind: 'updateHealth',
          severity: 'warning',
          title: awaitingRecovery
            ? 'Update recovery needs fresh evidence'
            : 'Update health needs a fresh report',
          application: issue.application || label(issue.recipeId),
          recipeId: issue.recipeId,
          detail: `${age} ${schedule?.enabled && schedule.directoryId === tenant.directoryId ? 'A collection is scheduled. ' : ''}Open the device report to collect from Intune.`,
          since: issue.evidenceAt,
          evidenceStale: true,
          action: { type: 'device-report', id: issue.appId, label: 'Open device report' },
        });
      } else
        add({
          id: 'update-health:' + issue.id,
          kind: 'updateHealth',
          // A skipped per-user app is not a failure, and only a sign-in on that device changes it.
          severity:
            awaitingRecovery || noSignedInUser
              ? 'info'
              : issue.class === 'detection' && issue.deviceCount > issue.reportingDeviceCount * 0.25
                ? 'critical'
                : 'warning',
          title:
            issue.class === 'waiting'
              ? `Updates waiting on ${issue.deviceCount} ${issue.deviceCount === 1 ? 'device' : 'devices'}`
              : awaitingRecovery
                ? 'Updates awaiting recovery confirmation'
                : noSignedInUser
                  ? `No signed-in work account on ${issue.deviceCount} ${issue.deviceCount === 1 ? 'device' : 'devices'}`
                  : `Updates failing on ${issue.deviceCount} ${issue.deviceCount === 1 ? 'device' : 'devices'}`,
          application: issue.application || label(issue.recipeId),
          recipeId: issue.recipeId,
          detail:
            issue.class === 'waiting'
              ? `${issue.application || label(issue.recipeId)}: ${issue.deviceCount} devices waiting for up to ${issue.waitingDays || 0} days. The application is open, or a protective condition is not met; the package log on the device names the reason. Asking again is automatic. Review running-application settings; allowing closing requires confirmation.`
              : awaitingRecovery
                ? noSignedInUser
                  ? 'The latest report has no devices skipped for this reason. Recovery is confirmed 24 hours after the last observation.'
                  : 'No current failures in the latest report. Waiting for 24 hours since the last failure sighting before confirming recovery.'
                : noSignedInUser
                  ? failureGroupClassification(issue)?.explanation
                  : [
                      failureGroupTitle(issue),
                      issue.class === 'unknown'
                        ? failureGroupClassification(issue)?.explanation
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' · '),
          since: awaitingRecovery ? issue.lastSeenAt || issue.firstSeenAt : issue.firstSeenAt,
          action: {
            type: 'page',
            page: 'update-health',
            ...(issue.class === 'waiting'
              ? { tab: 'issues', label: 'Review waiting devices' }
              : { label: 'Review' }),
          },
        });
      if (issue.fixIneffective)
        add({
          id: 'update-health-ineffective:' + issue.id,
          kind: 'updateHealth',
          severity: 'warning',
          title: 'The fix did not resolve the failures',
          application: issue.application || label(issue.recipeId),
          recipeId: issue.recipeId,
          detail: evidenceStale
            ? 'The issue remained open seven days after the fix. Review fresh device reports before proposing another fix.'
            : 'The same failure is still open seven days after the fix. Review the device reports before proposing another fix.',
          since: issue.fixAppliedAt,
          action: { type: 'page', page: 'update-health', label: 'Review fix' },
        });
    }
    const issuesById = new Map();
    for (const issue of updateHealthIssues) {
      if (
        issue.directoryId !== tenant.directoryId ||
        issue.status !== 'open' ||
        inactiveApps.has(issue.appId)
      )
        continue;
      if (!issuesById.has(issue.id)) issuesById.set(issue.id, issue);
      if (issue.previousId && !issuesById.has(issue.previousId))
        issuesById.set(issue.previousId, issue);
    }
    const latestFixes = new Map();
    for (const fix of store.all('updateHealthFix', tenantId)) {
      if (!tenant.directoryId || fix.directoryId !== tenant.directoryId) continue;
      const issue = issuesById.get(fix.issueId);
      if (!issue || issue.fingerprint !== fix.issueFingerprint) continue;
      const old = latestFixes.get(issue.id);
      if (!old || String(fix.createdAt || '').localeCompare(String(old.createdAt || '')) >= 0)
        latestFixes.set(issue.id, fix);
    }
    for (const fix of latestFixes.values()) {
      const issue = issuesById.get(fix.issueId);
      const since = fix.statusChangedAt || fix.updatedAt || fix.createdAt;
      const proposed = fix.status === 'proposed';
      const failed = fix.status === 'failed';
      const overdue = fix.status === 'waiting' && this.now() - Date.parse(since) >= 86400000;
      if (
        (!proposed && !failed && !overdue) ||
        (failed && packageClosureNotice(jobsById.get(fix.publishJobId))) ||
        (proposed && Date.parse(fix.expiresAt) <= this.now()) ||
        (!proposed && fix.recipeId && !recipes.has(fix.recipeId))
      )
        continue;
      add({
        id: 'update-health-fix:' + fix.id,
        kind: 'updateHealth',
        severity: 'warning',
        title: failed
          ? 'Update health fix failed'
          : overdue
            ? 'Update health fix is still waiting'
            : 'Fix needs approval',
        application: issue?.application || label(fix.recipeId),
        recipeId: fix.recipeId,
        detail: failed
          ? fix.error || 'Review the failed package fix.'
          : overdue
            ? fix.blockedReason || 'Review what is blocking the package fix.'
            : 'Review the same-version package fix and what stays unchanged.',
        since: proposed ? fix.createdAt : since,
        action: {
          type: 'page',
          page: 'update-health',
          ...(proposed ? {} : { tab: 'issues' }),
          label: 'Review fix',
        },
      });
    }
    for (const plan of store.all('desiredPlan', tenantId))
      if (
        tenant.directoryId &&
        plan.directoryId === tenant.directoryId &&
        plan.status === 'partial'
      )
        add({
          id: 'desired-plan:' + plan.id,
          kind: 'desired-configuration',
          severity: 'warning',
          title: 'Desired configuration partially applied',
          application: label(plan.recipeId),
          recipeId: plan.recipeId,
          detail: plan.error || 'Review the applied steps and resume or cancel the plan.',
          since: plan.updatedAt || plan.startedAt,
          action: { type: 'page', page: 'deployments', label: 'Review desired configuration' },
        });
    for (const operation of store.all('intuneConfigurationOperation', tenantId))
      if (
        operation.status === 'partial' &&
        ['ownerless', 'operator'].includes(operation.failureClass) &&
        (!tenant.directoryId || operation.directoryId === tenant.directoryId)
      ) {
        // Resumability is decided now: a publication deleted after the hand-back leaves cancel only.
        const resumable = configurationResumable(store, tenantId, operation);
        add({
          id: 'configuration-operation:' + operation.id,
          kind: 'configuration',
          severity: 'critical',
          title:
            operation.failureClass === 'operator'
              ? 'Intune configuration needs attention'
              : 'Intune configuration operation has no owner',
          application: label(operation.recipeId),
          recipeId: operation.recipeId,
          detail: resumable
            ? operation.error || 'Review the operation, then resume or cancel it.'
            : operation.publicationId
              ? 'Its publication no longer exists, so it cannot be resumed. Review the changes it applied, then cancel it.'
              : operation.error || 'Review the operation, then cancel it.',
          since: operation.handedBackAt || operation.updatedAt,
          action: {
            type: 'page',
            href: '#intune-configuration?operation=' + encodeURIComponent(operation.id),
            label: resumable ? 'Review configuration operation' : 'Review and cancel operation',
            id: operation.id,
          },
        });
      }
    // A per-app lock held by one holder for more than 6 hours. Nothing releases it here: the holder
    // finishes or a person stops it. The item clears when that lock token is released.
    let publicationsByApp;
    for (const locks of this.applicationLocks)
      for (const held of typeof locks?.holders === 'function' ? locks.holders() : []) {
        if (
          !held.key.startsWith(tenantId + ':') ||
          !held.token ||
          !Number.isFinite(held.since) ||
          lineNow - held.since <= lifecycleAttentionMs
        )
          continue;
        const appId = held.key.slice(tenantId.length + 1);
        publicationsByApp ||= new Map(
          store
            .all('publication', tenantId)
            .filter((p) => p.appId && !p.deletedAt)
            .map((p) => [p.appId, p]),
        );
        const recipeId = publicationsByApp.get(appId)?.recipeId;
        const name =
          appId === 'configuration'
            ? 'Intune configuration'
            : label(recipeId) || `Intune app ${appId}`;
        const holding = lockHolderReference(store, tenantId, held.holder, recipeId);
        add({
          id: 'application-lock:' + held.token,
          kind: 'job',
          severity: 'critical',
          title: 'Application has been locked for more than 6 hours',
          application: recipeId ? label(recipeId) : name,
          recipeId,
          detail: `${name} is locked by ${holding.name}. The lock is never released automatically; waiting work stays queued. Review the holder.`,
          since: new Date(held.since).toISOString(),
          ...(holding.action ? { action: holding.action } : {}),
        });
      }
    for (const run of store.all('vmValidationRun', tenantId))
      if (run.directoryId === (tenant.directoryId || null) && run.status === 'cleanup-blocked')
        add({
          id: 'vm-validation:' + run.id,
          kind: 'vm-validation',
          severity: 'warning',
          title: 'VM validation cleanup blocked',
          detail: run.error || 'Review the blocked cleanup in VM validation.',
          since: run.updatedAt || run.createdAt,
          action: { type: 'page', page: 'vm-validation', label: 'Review cleanup' },
        });
    const licensed = store.all('customSource', tenantId).filter((s) => s.mode === 'licensed');
    if (licensed.length) {
      const sourcesById = new Map(licensed.map((s) => [s.id, s]));
      for (const row of licensedSourceReadiness(
        licensed,
        store.all('customSourceVersion', tenantId),
        releaseFor,
      )) {
        if (row.status !== 'awaiting-customer-binary') continue;
        const source = sourcesById.get(row.sourceId);
        add({
          id: 'licensed-source:' + source.id,
          kind: 'licensed-source',
          severity: 'warning',
          title: 'Licensed app needs a customer binary',
          application: source.name || label(source.maintainedRecipeId),
          recipeId: source.maintainedRecipeId,
          detail: `Upload verified customer media for vendor version ${row.vendorVersion}.`,
          since: source.updatedAt,
          action: { type: 'page', page: 'custom-sources', label: 'Open custom sources' },
        });
      }
    }
    const sourceChecks = {
      enabledRecipes: new Set(
        subscriptions.filter((row) => row.enabled).map((row) => row.recipeId),
      ),
      discoveringRecipes: new Set(
        jobs
          .filter((job) => job.kind === 'discover' && ['queued', 'running'].includes(job.status))
          .map((job) => job.payload?.recipeId),
      ),
    };
    for (const issue of sourceIssues) {
      if (!recipes.has(issue.recipeId) || !sourceIssueVisible(issue, this.now())) continue;
      const checksContinue = sourceChecksContinue(store, tenantId, issue.recipeId, sourceChecks);
      const application = label(issue.recipeId);
      const options = {
        application,
        updatesEnabled: sourceUpdatesEnabled(subscriptions, issue.recipeId),
      };
      const { title } = sourceIssuePresentation(issue, options);
      add({
        id: 'source-issue:' + issue.recipeId,
        kind: 'source-issue',
        severity: 'warning',
        title: application + ': ' + title.charAt(0).toLowerCase() + title.slice(1),
        application,
        recipeId: issue.recipeId,
        detail: sourceIssueDetail(issue, checksContinue, options),
        sourceIssue: {
          code: issue.code,
          message: issue.message,
          class: sourceIssueClass(issue),
          host: issue.host,
          firstSeenAt: issue.firstSeenAt,
          occurrences: issue.occurrences || 1,
          lastGoodVersion: issue.lastGoodVersion,
          lastSuccessAt: issue.lastSuccessAt,
          checksContinue,
        },
        since: issue.firstSeenAt,
        action: { type: 'source-issue', id: issue.recipeId, label: 'Review source check' },
      });
    }
    // Failed work, grouped per application and task so repeated failures read as one item.
    const groups = new Map();
    const gateWaits = new Set();
    for (const job of jobs) {
      const recipeId = job.payload?.recipeId;
      if (
        !recipes.has(recipeId) ||
        !['queued', 'cancelled'].includes(job.status) ||
        !String(job.code).startsWith('WRITE_')
      )
        continue;
      const id = `write-gate:${recipeId}:${job.code}`;
      if (job.code === 'WRITE_POLICY_PAUSED' && !subscription(recipeId)?.paused) continue;
      if (
        job.status === 'cancelled' &&
        jobs.some(
          (next) =>
            next.id !== job.id &&
            next.kind === job.kind &&
            next.payload?.recipeId === recipeId &&
            (next.payload?.inheritance?.line || !!next.payload?.updatesOnly) ===
              (job.payload?.inheritance?.line || !!job.payload?.updatesOnly) &&
            ['queued', 'running', 'succeeded', 'recovered'].includes(next.status) &&
            String(next.updatedAt || next.createdAt) >=
              String(job.finishedAt || job.updatedAt || job.createdAt),
        )
      )
        continue;
      if (gateWaits.has(id)) continue;
      gateWaits.add(id);
      const directory = job.code === 'WRITE_DIRECTORY_REVIEW',
        connection = job.code === 'WRITE_CONNECTION_WAIT';
      add({
        id,
        kind: 'write-gate',
        severity: directory || connection ? 'warning' : 'info',
        title: directory
          ? 'Deployment needs a fresh directory review'
          : connection
            ? 'Delivery waits for the Intune connection'
            : job.code === 'WRITE_POLICY_PAUSED'
              ? 'Automatic delivery is paused'
              : 'Automatic delivery was cancelled',
        application: label(recipeId),
        recipeId,
        detail: job.message || job.error,
        since: job.createdAt,
        action: connection
          ? { type: 'page', page: 'settings', label: 'Check Intune connection' }
          : directory
            ? { type: 'application', id: recipeId, label: 'Review deployment' }
            : { type: 'update-policy', id: recipeId, label: 'Review update policy' },
      });
    }
    const lastPublishByPublication = new Map();
    for (const job of jobs) {
      const id = job.result?.publicationId;
      const finishedAt = Date.parse(job.finishedAt);
      if (
        job.kind === 'publish' &&
        ['succeeded', 'recovered'].includes(job.status) &&
        id &&
        Number.isFinite(finishedAt)
      )
        lastPublishByPublication.set(
          id,
          Math.max(finishedAt, lastPublishByPublication.get(id) || 0),
        );
    }
    for (const job of jobs) {
      const since = Number.isFinite(job.lifecycleWaitStartedAt)
        ? Math.min(job.lifecycleAttentionStartedAt ?? Infinity, job.lifecycleWaitStartedAt)
        : undefined;
      if (
        job.status === 'queued' &&
        job.waitReason === 'deliveryDeferred' &&
        Number.isFinite(since) &&
        lineNow - since >= lifecycleAttentionMs
      ) {
        const recipeId = job.payload?.recipeId;
        const d = job.details || {};
        const reference =
          d.operationId ||
          d.planId ||
          d.transitionId ||
          d.workflowId ||
          d.flowId ||
          d.rolloutId ||
          d.publicationId;
        const blocker = d.blockingJobId || d.owningJobId;
        const waitingJob = job.payload?.replacement
          ? 'Package update'
          : {
              publish: 'Upload',
              assign: 'Assignment',
              retire: 'Retirement',
              handover: 'Hand-over',
            }[job.kind] || 'Delivery job';
        const blockingOperation = selfHealBlocker(store, tenantId, job, recipeId);
        // Like every other wait, a delivery wait follows its blocker's live owner.
        const shown = waitPresentation(
          store,
          tenantId,
          { code: job.code, details: d },
          blockingOperation || { name: 'the blocking operation' },
          recipeId,
        );
        add({
          id: 'delivery-wait:' + job.id,
          kind: 'job',
          severity: shown.severity,
          title: shown.operatorOwned
            ? 'Delivery is waiting for a person'
            : 'Delivery is still waiting',
          application: label(recipeId),
          recipeId,
          detail: `${waitingJob} for ${label(recipeId) || 'this application'}. ${job.message || 'Another operation owns this application.'}${!blocker && reference ? ` Reference ${reference}${d.status ? ` (${d.status})` : ''}.` : ''} ${shown.operatorOwned ? shown.tail : 'Review the blocking operation. Delivery rechecks automatically.'}`,
          since: new Date(since).toISOString(),
          action: shown.action || {
            type: 'job',
            id: job.id,
            label: 'Open waiting job',
          },
        });
      }
      if (
        packageClosureNotice(job) &&
        !job.dismissedAt &&
        !(
          lastPublishByPublication.get(job.payload.replacement?.publicationId) >
          Date.parse(job.finishedAt)
        )
      ) {
        const recipeId = job.payload.recipeId;
        if (recipes.has(recipeId))
          add({
            id: 'package-update:' + job.id,
            kind: 'job',
            severity: 'warning',
            title:
              job.replacementRecovery?.outcome === 'retry-exhausted'
                ? 'Automatic package update retries ended'
                : 'Package update closed',
            application: label(recipeId),
            recipeId,
            detail: `${job.error} The application’s update policy still governs delivery of future versions.`,
            since: job.finishedAt,
            action: { type: 'job', id: job.id, label: 'Open job' },
          });
      }
      const recoveryWait = job.replacementRecovery?.lifecycleWait;
      const checkingSince = recoveryWait?.startedAt ?? job.replacementRecovery?.checkingSince;
      if (
        !job.dismissedAt &&
        (['failed', 'interrupted'].includes(job.status) ||
          (job.status === 'queued' && job.replacementRecovery?.verificationOnly)) &&
        Number.isFinite(checkingSince) &&
        lineNow - checkingSince >= lifecycleAttentionMs
      ) {
        const recipeId = job.payload?.recipeId;
        const checking = job.replacementRecovery;
        const blocker = checking.details?.blockingJobId;
        add({
          id: 'package-verification:' + job.id,
          kind: 'job',
          severity: 'warning',
          title: checking.checkingActivation
            ? 'Package update verification is still waiting'
            : 'Package update retry is still waiting',
          application: label(recipeId),
          recipeId,
          detail: `${checking.checkingActivation ? 'Check the original Intune connection and the current package.' : 'Review the blocking operation. The retry rechecks automatically.'} ${checking.lastError || ''}`,
          since: new Date(checkingSince).toISOString(),
          action:
            (recoveryWait && selfHealBlocker(store, tenantId, recoveryWait)?.action) ||
            (blocker
              ? { type: 'job', id: blocker, label: 'Open blocking job' }
              : { type: 'job', id: job.id, label: 'Open package update' }),
        });
        continue;
      }
      if (!jobNeedsAttention(job, resolutions, tenant)) continue;
      const recipeId = job.payload?.recipeId;
      if (!recipes.has(recipeId)) continue;
      if (
        job.payload?.guidedId &&
        flows.some((f) => f.id === job.payload.guidedId && f.status === 'attention')
      )
        continue;
      const groupKey = [
          recipeId,
          job.kind,
          blocksDelivery(job)
            ? job.id
            : job.kind === 'publish'
              ? String(unresolvedUpload(job))
              : '',
        ].join(':'),
        old = groups.get(groupKey);
      const at = job.finishedAt || job.createdAt;
      if (!old || String(at).localeCompare(String(old.at)) > 0)
        groups.set(groupKey, {
          job,
          at,
          count: (old?.count || 0) + 1,
          first: old?.first && old.first < at ? old.first : at,
        });
      else {
        old.count++;
        if (at < old.first) old.first = at;
      }
    }
    const publisherFailures = new Set();
    for (const { job, count, first } of groups.values()) {
      const uncertain = unresolvedUpload(job),
        critical = uncertain || ['assign', 'retire', 'handover'].includes(job.kind),
        publisherMismatch = job.code === publisherMismatchCode && !!job.details;
      if (publisherMismatch) publisherFailures.add(job.payload.recipeId);
      const title =
        job.kind === 'publish'
          ? uncertain
            ? 'Upload needs verification'
            : job.result?.publicationId
              ? 'Publication needs configuration'
              : 'Upload didn’t start'
          : job.kind === 'assign' && job.payload?.inheritance
            ? 'Assignment inheritance failed'
            : publisherMismatch
              ? 'Installer publisher mismatch'
              : jobTitles[job.kind] || 'Job failed';
      add({
        id: 'job:' + job.id,
        kind: 'job',
        severity: critical ? 'critical' : 'warning',
        title,
        application: label(job.payload.recipeId),
        recipeId: job.payload.recipeId,
        detail:
          (count > 1 ? `${count} failed attempts. ` : '') +
          (job.error || 'Open the job for details.'),
        since: first,
        action: {
          type: 'job',
          id: job.id,
          label: publisherMismatch ? 'Review publisher' : 'Open job',
        },
      });
    }
    for (const flow of flows.filter((f) => f.status === 'attention' && recipes.has(f.recipeId))) {
      const job = jobsById.get(flow.jobId),
        failed = job?.payload?.guidedId === flow.id ? job : undefined,
        publisherMismatch =
          failed?.code === publisherMismatchCode &&
          failed.details &&
          jobNeedsAttention(failed, resolutions, tenant);
      if (publisherMismatch) publisherFailures.add(flow.recipeId);
      add({
        id: 'flow:' + flow.id,
        kind: 'flow',
        severity: 'warning',
        title: publisherMismatch ? 'Installer publisher mismatch' : 'Deployment needs attention',
        application: label(flow.recipeId),
        recipeId: flow.recipeId,
        detail:
          'Automatic build and upload are on hold. Source checks continue. ' +
          (flow.error || 'Continue the deployment or cancel its remaining steps.'),
        since: flow.updatedAt || flow.createdAt,
        action: publisherMismatch
          ? { type: 'job', id: failed.id, label: 'Review publisher' }
          : { type: 'flow', id: flow.id, label: 'Open deployment' },
      });
    }
    const campaignTargets = store.all('campaignTarget', tenantId);
    for (const target of campaignTargets) {
      const wait = target.lifecycleWait;
      const waitingSince = wait && (wait.attentionStartedAt ?? wait.startedAt);
      if (target.status !== 'waiting' || !wait || lineNow - waitingSince < lifecycleAttentionMs)
        continue;
      const blocker = selfHealBlocker(store, tenantId, wait, target.recipeId);
      if (!blocker) continue;
      const campaign = store.get('campaign', target.campaignId);
      const shown = waitPresentation(store, tenantId, wait, blocker, target.recipeId);
      add({
        id: 'campaign-wait:' + target.id,
        kind: 'campaign',
        severity: shown.severity,
        title: shown.operatorOwned
          ? 'Campaign target is waiting for a person'
          : 'Campaign target is still waiting',
        application: label(target.recipeId),
        recipeId: target.recipeId,
        detail: `${campaign?.appSetName || 'This campaign'} is waiting for ${blocker.name}. ${target.error || ''}${shown.operatorOwned ? ' ' + shown.tail : ''}`,
        since: new Date(waitingSince).toISOString(),
        action: shown.action,
      });
    }
    // One read of each per pass: the waits here and the write and review rows below share it.
    const rollouts = store
        .all('rollout', tenantId)
        .map((rollout) => currentResults(rollout, tenant.directoryId)),
      transitions = store.all('versionTransition', tenantId);
    for (const rollout of rollouts) {
      const wait = rollout.lifecycleWait;
      const waitingSince = wait && (wait.attentionStartedAt ?? wait.startedAt);
      if (
        rollout.status !== 'active' ||
        !wait ||
        !Number.isFinite(waitingSince) ||
        lineNow - waitingSince < lifecycleAttentionMs
      )
        continue;
      const blocker = selfHealBlocker(store, tenantId, wait, rollout.recipeId);
      if (!blocker) continue;
      const shown = waitPresentation(store, tenantId, wait, blocker, rollout.recipeId);
      add({
        id: 'rollout-wait:' + rollout.id,
        kind: 'rollout',
        severity: shown.severity,
        title: shown.operatorOwned ? 'Rollout is waiting for a person' : 'Rollout is still waiting',
        application: label(rollout.recipeId),
        recipeId: rollout.recipeId,
        detail: `The rollout${rollout.version ? ' for version ' + rollout.version : ''} is waiting for ${blocker.name}. ${rollout.deliveryRetry?.error || ''} ${shown.tail}`,
        since: new Date(waitingSince).toISOString(),
        action: shown.action,
      });
    }
    for (const transition of transitions) {
      const wait = transition.lifecycleWait;
      const waitingSince = wait && (wait.attentionStartedAt ?? wait.startedAt);
      if (
        transition.status !== 'active' ||
        !wait ||
        !Number.isFinite(waitingSince) ||
        lineNow - waitingSince < lifecycleAttentionMs
      )
        continue;
      const blocker = selfHealBlocker(store, tenantId, wait, transition.recipeId);
      if (!blocker) continue;
      const shown = waitPresentation(store, tenantId, wait, blocker, transition.recipeId);
      add({
        id: 'transition-wait:' + transition.id,
        kind: 'transition',
        severity: shown.severity,
        title: shown.operatorOwned
          ? 'Version transition is waiting for a person'
          : 'Version transition is still waiting',
        application: label(transition.recipeId),
        recipeId: transition.recipeId,
        detail: `The version transition${transition.targetVersion ? ' to version ' + transition.targetVersion : ''} is waiting for ${blocker.name}. ${transition.error || ''} ${shown.tail}`,
        since: new Date(waitingSince).toISOString(),
        action: shown.action,
      });
    }
    for (const flow of store.all('deploymentFlow', tenantId)) {
      const wait = flow.lifecycleWait;
      const waitingSince = wait && (wait.attentionStartedAt ?? wait.startedAt);
      if (
        flow.status !== 'active' ||
        !wait ||
        !Number.isFinite(waitingSince) ||
        lineNow - waitingSince < lifecycleAttentionMs
      )
        continue;
      const blocker = selfHealBlocker(store, tenantId, wait, flow.recipeId);
      if (!blocker) continue;
      const shown = waitPresentation(store, tenantId, wait, blocker, flow.recipeId);
      add({
        id: 'deployment-wait:' + flow.id,
        kind: 'job',
        severity: shown.severity,
        title: shown.operatorOwned
          ? 'Guided deployment is waiting for a person'
          : 'Guided deployment is still waiting',
        application: label(flow.recipeId),
        recipeId: flow.recipeId,
        detail: `The guided deployment is waiting for ${blocker.name}. ${flow.error || ''} ${shown.tail}`,
        since: new Date(waitingSince).toISOString(),
        action: shown.action,
      });
    }
    for (const refresh of store.all('contentRefreshOperation', tenantId)) {
      if (
        refresh.directoryId !== tenant.directoryId ||
        !['queued', 'running'].includes(refresh.status)
      )
        continue;
      const row = refresh.publications.find(
        (item) => item.status === 'waiting' && item.lifecycleWait,
      );
      const wait = row?.lifecycleWait;
      const waitingSince = wait && (wait.attentionStartedAt ?? wait.startedAt);
      if (!wait || lineNow - waitingSince < lifecycleAttentionMs) continue;
      const blocker = selfHealBlocker(store, tenantId, wait, refresh.recipeId);
      if (!blocker) continue;
      add({
        id: 'content-refresh-wait:' + refresh.id,
        kind: 'contentRefresh',
        severity: 'warning',
        title: 'Published content refresh is still waiting',
        application: label(refresh.recipeId),
        recipeId: refresh.recipeId,
        detail: `Published content refresh for ${refresh.application || label(refresh.recipeId) || 'this application'} ${refresh.version} is waiting for ${blocker.name}. ${row.error || ''}`,
        since: new Date(waitingSince).toISOString(),
        action: blocker.action,
      });
    }
    for (const recipeId of new Set(
      campaignTargets
        .filter((target) => !['completed', 'cancelled', 'skipped'].includes(target.status))
        .map((target) => target.recipeId),
    )) {
      const sub = subscription(recipeId);
      if (!recipes.has(recipeId) || !sub?.enabled || !sub.autoBuild || !sub.autoPublish) continue;
      add({
        id: 'campaign-hold:' + recipeId,
        kind: 'campaign',
        severity: 'info',
        title: 'Automatic updates on hold',
        application: label(recipeId),
        recipeId,
        detail:
          'Source checks continue. Automatic build and upload resume after the campaign target finishes.',
        action: { type: 'application', id: recipeId, label: 'Open application' },
      });
    }
    for (const recipe of recipes.values())
      if (needsLegacySignerReview(recipe) && !publisherFailures.has(recipe.id))
        add({
          id: 'signer:' + recipe.id,
          kind: 'signer',
          severity: 'warning',
          title: 'Confirm the publisher certificate identity',
          application: label(recipe.id),
          recipeId: recipe.id,
          detail:
            'New builds stop at the certificate check until the profile has the exact name (CN) and organization (O) of the publisher certificate.',
          since: recipe.updatedAt,
          action: {
            type: 'edit-profile',
            id: recipe.id,
            signer: {
              publisher: recipe.publisher,
              current: recipe.signerPattern,
              suggestion: cataloguedSignerPattern(recipe.publisher),
            },
            href: '#application/' + encodeURIComponent(recipe.id) + '/settings',
            label: 'Review publisher',
          },
        });

    const transitionPolicies = store.all('transitionPolicy', tenantId);
    for (const plan of transitions) {
      if ((!plan.code?.startsWith('WRITE_') && !plan.reviewRequiredAt) || !plan.error) continue;
      const policyId = plan.writePolicy?.id || `${tenantId}:${plan.recipeId}:${plan.purpose}`;
      if (
        plan.code === 'WRITE_POLICY_PAUSED' &&
        !transitionPolicies.find((policy) => policy.id === policyId)?.paused
      )
        continue;
      if (
        plan.status === 'cancelled' &&
        transitions.some(
          (next) =>
            next.id !== plan.id &&
            next.recipeId === plan.recipeId &&
            next.purpose === plan.purpose &&
            next.directoryId === plan.directoryId &&
            next.sourceAppId === plan.sourceAppId &&
            next.targetAppId === plan.targetAppId &&
            (plan.reviewRequiredAt
              ? next.status === 'completed' && String(next.createdAt) > plan.reviewRequiredAt
              : ['active', 'paused', 'completed'].includes(next.status) &&
                String(next.createdAt) >= String(plan.createdAt)),
        )
      )
        continue;
      add({
        id: `transition-delivery:${plan.id}`,
        kind: 'transition',
        severity: plan.reviewSeverity === 'critical' ? 'critical' : 'warning',
        title: 'Version transition needs attention',
        application: label(plan.recipeId),
        recipeId: plan.recipeId,
        detail: plan.error,
        since: plan.reviewRequiredAt || plan.updatedAt,
        action: { type: 'page', page: 'transitions', label: 'Review version transition' },
      });
    }
    for (const policy of transitionPolicies)
      if (
        tenant.directoryId &&
        policy.directoryId === tenant.directoryId &&
        policy.enabled &&
        policy.error &&
        recipes.has(policy.recipeId)
      )
        add({
          id: 'transition-policy:' + policy.id,
          kind: 'transition',
          severity: 'warning',
          title: 'Version transition policy could not plan a transition',
          application: label(policy.recipeId),
          recipeId: policy.recipeId,
          detail: policy.error,
          since: policy.lastAttemptAt || policy.updatedAt,
          action: { type: 'page', page: 'transitions', label: 'Review transition policy' },
        });
    const scopedRollouts = rollouts.filter(
      (rollout) => tenant.directoryId && reviewedDirectory(tenant, rollout) === tenant.directoryId,
    );
    const rolloutsById = new Map(scopedRollouts.map((rollout) => [rollout.id, rollout]));
    const retirementByApp = new Map();
    for (const rollout of scopedRollouts.sort(
      (a, b) =>
        compareVersions(a.version, b.version) ||
        String(a.createdAt || '').localeCompare(String(b.createdAt || '')),
    )) {
      const retirement = rollout.retirement;
      if (!retirement) continue;
      const reviews =
        retirement.reviews ||
        (retirement.state === 'review' && retirement.previousRolloutId
          ? { [retirement.previousRolloutId]: retirement.error }
          : {});
      for (const [id, error] of Object.entries(reviews)) {
        const previous = rolloutsById.get(id);
        if (previous?.appId && error) retirementByApp.set(previous.appId, { rollout, error });
      }
      const previous = rolloutsById.get(retirement.previousRolloutId);
      if (
        previous?.appId &&
        retirement.state !== 'review' &&
        retirement.error &&
        (retirement.code !== 'WRITE_POLICY_PAUSED' || subscription(rollout.recipeId)?.paused)
      )
        retirementByApp.set(previous.appId, { rollout, error: retirement.error });
      for (const id of retirement.retiredRolloutIds || []) {
        const previous = rolloutsById.get(id);
        if (previous?.appId) retirementByApp.delete(previous.appId);
      }
    }
    for (const [appId, { rollout, error }] of retirementByApp)
      add({
        id: `rollout-delivery:retirement:${appId}`,
        kind: 'rollout',
        severity: 'warning',
        title: 'Previous ring assignments need attention',
        application: label(rollout.recipeId),
        recipeId: rollout.recipeId,
        detail: error,
        since: rollout.updatedAt,
        action: { type: 'page', page: 'rings', label: 'Review update rings' },
      });
    for (const rollout of rollouts) {
      const retirementWaiting =
        rollout.retirement?.state !== 'review' &&
        rollout.retirement?.error &&
        !rolloutsById.has(rollout.retirement.previousRolloutId);
      const refusal = retirementWaiting
        ? rollout.retirement
        : rollout.deliveryRetry?.code?.startsWith('WRITE_')
          ? rollout.deliveryRetry
          : rollout.code?.startsWith('WRITE_')
            ? rollout
            : null;
      const superseded =
        rollout.status === 'cancelled' &&
        rollouts.some(
          (next) =>
            next.id !== rollout.id &&
            next.recipeId === rollout.recipeId &&
            !!next.updatesOnly === !!rollout.updatesOnly &&
            ['active', 'paused', 'completed'].includes(next.status) &&
            compareVersions(next.version, rollout.version) >= 0,
        );
      if (
        refusal?.error &&
        !superseded &&
        (refusal.code !== 'WRITE_POLICY_PAUSED' || subscription(rollout.recipeId)?.paused)
      )
        add({
          id: 'rollout-delivery:' + rollout.id,
          kind: 'rollout',
          severity: 'warning',
          title: retirementWaiting
            ? 'Previous ring assignments need attention'
            : 'Ring delivery needs attention',
          application: label(rollout.recipeId),
          recipeId: rollout.recipeId,
          detail: refusal.error,
          since: rollout.updatedAt,
          action: { type: 'page', page: 'rings', label: 'Review update rings' },
        });
      const { stageStop, stageWait } = rollout;
      if (stageStop || stageWait) {
        const { title, detail, at, failed } = stageStop || stageWait;
        add({
          id: 'stage-check:' + rollout.id,
          kind: 'rollout',
          severity: !stageStop ? 'info' : failed ? 'critical' : 'warning',
          title,
          application: label(rollout.recipeId),
          recipeId: rollout.recipeId,
          detail,
          since: at,
          action: stageStop
            ? { type: 'stopped-update', id: rollout.id, label: 'Review update' }
            : refreshReport(rollout.appId),
        });
      }
      // The row of a stop stands for the pause it made, not for a coverage review.
      if ((rollout.status === 'paused' && !stageStop) || rollout.reviewRequiredAt) {
        const failed = rollout.rings.find((r) => r.status === 'error');
        add({
          id: 'rollout:' + rollout.id,
          kind: 'rollout',
          severity: rollout.reviewSeverity === 'critical' ? 'critical' : 'warning',
          title:
            rollout.reviewSeverity === 'critical'
              ? 'Update rings need coverage review'
              : rollout.pauseReason === 'failure breaker'
                ? 'Failure breaker paused update rings'
                : 'Update rings paused',
          application: label(rollout.recipeId),
          recipeId: rollout.recipeId,
          detail:
            rollout.pauseReason === 'failure breaker'
              ? `${rollout.breakerEvidence.failed} of ${rollout.breakerEvidence.reported} reporting devices failed to install version ${rollout.version}. Open the rollout to resume rings or stop it.`
              : (rollout.reviewSeverity === 'critical' ? rollout.pauseReason : undefined) ||
                rollout.healthPause?.reason ||
                failed?.error ||
                rollout.pauseReason ||
                `Version ${rollout.version} is paused.`,
          since: rollout.updatedAt,
          action: {
            type: 'page',
            page:
              rollout.pauseReason === 'failure breaker'
                ? 'rings?rollout=' + encodeURIComponent(rollout.id)
                : 'rings',
            label: 'Open update rings',
          },
        });
        continue;
      }
      const index = approvalDue(rollout, this.now()),
        ring = rollout.rings[index];
      if (ring) {
        const anchor = index === 0 ? rollout.createdAt : rollout.rings[index - 1].assignedAt;
        add({
          id: 'approval:' + rollout.id + ':' + index,
          kind: 'approval',
          severity: 'info',
          title: `Ring waiting for approval: ${ring.name}`,
          application: label(rollout.recipeId),
          recipeId: rollout.recipeId,
          detail: `Version ${rollout.version} is ready for the next ring.`,
          since: new Date(Date.parse(anchor) + ring.delayHours * 3600000).toISOString(),
          action: { type: 'page', page: 'rings', label: 'Review ring' },
        });
      }
    }

    for (const transition of transitions.filter((t) => ['paused', 'failed'].includes(t.status)))
      add({
        id: 'transition:' + transition.id,
        kind: 'transition',
        severity: 'warning',
        title:
          transition.status === 'failed'
            ? 'Version transition failed'
            : 'Version transition paused',
        application: label(transition.recipeId),
        recipeId: transition.recipeId,
        detail: transition.error || 'Resume or cancel the transition.',
        since: transition.updatedAt,
        action: { type: 'page', page: 'transitions', label: 'Open transitions' },
      });

    const publications = allPublications.filter(
        (p) => !p.deletedAt && !p.obsoleteCopy && recipes.has(p.recipeId),
      ),
      publicationsById = new Map(),
      publicationsByRecipe = new Map();
    for (const pub of publications) {
      publicationsById.set(pub.id, pub);
      if (!publicationsByRecipe.has(pub.recipeId)) publicationsByRecipe.set(pub.recipeId, []);
      publicationsByRecipe.get(pub.recipeId).push(pub);
    }
    const recipePublications = (recipeId) => publicationsByRecipe.get(recipeId) || [];
    const ringBlocks = publications.filter((p) => p.automatic && p.rolloutRingsBlockedAt);
    if (ringBlocks.length) {
      const subscriptionsByRecipe = new Map(),
        rolloutState = automaticRolloutState(
          store,
          tenantId,
          allPublications,
          rollouts,
          transitions,
        ),
        customerRings = store.get('ringTemplate', tenantId)?.rings;
      for (const sub of subscriptions)
        if (!subscriptionsByRecipe.has(sub.recipeId)) subscriptionsByRecipe.set(sub.recipeId, sub);
      for (const pub of ringBlocks) {
        if (rolloutState.assigned.has(pub.id)) continue;
        const sub = subscriptionsByRecipe.get(pub.recipeId);
        if (!usesAutomaticRings(sub, pub) || requiredRolloutRings(sub.rings || customerRings))
          continue;
        const blockers = automaticRolloutBlockers(sub, pub, rolloutState);
        const otherBlock = blockers.length
          ? `The rollout also waits because ${blockers.join(', ')}.`
          : automaticRolloutGuardBlocker(store, this.deployment, pub);
        add({
          id: 'rollout-rings:' + pub.id,
          kind: 'rollout',
          severity: 'warning',
          title: 'Automatic rollout blocked by update rings',
          application: label(pub.recipeId),
          recipeId: pub.recipeId,
          detail: `Version ${pub.version} is uploaded. Configure valid rings in ${sub.rings ? 'the application update policy' : 'the customer template'} and set every ring to Required.${otherBlock ? ` ${otherBlock}` : ''}`,
          since: pub.rolloutRingsBlockedAt,
          action: sub.rings
            ? { type: 'update-policy', id: pub.recipeId, label: 'Review update policy' }
            : { type: 'page', page: 'rings', label: 'Open update rings' },
        });
      }
    }
    for (const p of publications.filter((p) => p.configurationStatus === 'failed'))
      add({
        id: 'configuration:' + p.id,
        kind: 'configuration',
        // A configuration handed back because nothing automatic can finish it is high.
        severity:
          p.configurationRetry?.state === 'operator' && !p.configurationRetry.handedBackAt
            ? 'warning'
            : 'critical',
        title: p.configurationRetry?.handedBackAt
          ? 'Intune app configuration has no automatic owner'
          : p.configurationRetry?.state === 'operator'
            ? 'Recovered Intune app needs configuration review'
            : 'Intune app configuration failed',
        application: label(p.recipeId),
        recipeId: p.recipeId,
        detail: p.configurationError || `Version ${p.version} needs its configuration retried.`,
        since: p.updatedAt,
        action: { type: 'application', id: p.recipeId, tab: 'versions', label: 'Review version' },
      });
    for (const p of publications) {
      const targetChangeId = p.companionBroadTargetNoticeId || p.companionTargetRevision;
      const sub = subscription(p.recipeId);
      if (
        targetChangeId &&
        p.companionBroadTargets?.length &&
        sub?.enabled &&
        sub.inheritanceSources?.update === p.id &&
        (sub.updateCompanion?.targets?.mode || 'available') === 'available' &&
        store.get('companionTargetNotice', p.id, tenantId)?.targetChangeId !== targetChangeId
      ) {
        const audiences = p.companionBroadTargets.map((type) =>
          type.endsWith('allDevicesAssignmentTarget') ? 'All devices' : 'All users',
        );
        add({
          id: `companion-broad-targets:${p.id}`,
          kind: 'companion-broad-targets',
          severity: 'info',
          title: 'Update-only companion followed broader targets',
          application: label(p.recipeId),
          recipeId: p.recipeId,
          publicationId: p.id,
          targetChangeId,
          detail: `The Available line now includes ${audiences.join(' and ')}. The companion followed that targeting.`,
          since: p.updatedAt,
          action: { type: 'application', id: p.recipeId, label: 'Review deployment' },
        });
      }
      const warning = p.handover?.warnings?.find((message) =>
        message.includes('could not be attributed'),
      );
      if (!warning) continue;
      add({
        id: `supersedence-review:${p.id}`,
        kind: 'supersedence-review',
        severity: 'warning',
        title: 'Review Intune supersedence',
        application: label(p.recipeId),
        recipeId: p.recipeId,
        detail: warning,
        since: p.handedOverAt,
        action: { type: 'application', id: p.recipeId, label: 'Review relationships' },
      });
    }

    // Either deployment can fall behind when the saved policy only covers the other purpose.
    for (const recipe of recipes.values()) {
      const own = recipePublications(recipe.id).filter((p) => p.appId);
      const sub = subscription(recipe.id);
      const lines = policyDeployments(sub, own);
      if (!lines.some((line) => line.covered)) continue;
      for (const behind of lines.filter((line) => !line.covered)) {
        const ahead = lines.find(
          (line) => line.covered && compareVersions(line.version, behind.version) > 0,
        );
        if (!ahead) continue;
        // The companion was added to bring copies of this Available app up to date.
        if (
          !behind.updatesOnly &&
          sub.updateCompanion?.sourcePublicationId === behind.publicationId
        )
          continue;
        const kind = behind.updatesOnly ? 'update-behind' : 'install-behind';
        add({
          id: kind + ':' + recipe.id,
          kind,
          severity: 'warning',
          title: behind.updatesOnly
            ? `Update-only app stays at ${behind.version}`
            : `New devices still get ${behind.version}`,
          application: label(recipe.id),
          recipeId: recipe.id,
          detail: `The ${ahead.label.toLowerCase()} is at ${ahead.version}, while the ${behind.label.toLowerCase()} stays at ${behind.version} because the saved policy does not update it. Review the policy to include both Install and Update deployments, or deploy ${ahead.version} as ${behind.updatesOnly ? 'an update-only' : 'an installation'} app.`,
          since: ahead.createdAt,
          action: { type: 'update-policy', id: recipe.id, label: 'Review update policy' },
        });
      }
    }

    // Keep up to date copies assignments as they are, fixed dates included. Once the current version's
    // deadline has passed, every new version copies that past deadline and installs at the next check-in
    // without the grace period users had. The deadline is the one last read from Intune.
    for (const recipe of recipes.values()) {
      const sub = subscription(recipe.id);
      if (
        !sub?.enabled ||
        !sub.autoPublish ||
        sub.paused ||
        sub.assignmentMode !== 'inherit' ||
        sub.inheritanceTiming === 'shift'
      )
        continue;
      const passed = [
        ...new Set(
          [...Object.values(sub.inheritanceSources || {}), sub.inheritFromPublicationId].filter(
            Boolean,
          ),
        ),
      ]
        .map((id) => {
          const source = publicationsById.get(id),
            deadline =
              source &&
              store.get('assignmentTiming', `${tenantId}:${source.id}`, tenantId)?.deadline;
          return deadline && Date.parse(deadline) < this.now() ? { source, deadline } : null;
        })
        .filter(Boolean)
        .sort((a, b) => a.deadline.localeCompare(b.deadline));
      if (!passed.length) continue;
      const apps = passed.map(
        ({ source, deadline }) =>
          `the ${source.updatesOnly ? 'update-only' : 'installation'} app ${source.version} (${deadline.slice(0, 10)})`,
      );
      add({
        id: 'inherited-deadline:' + recipe.id,
        kind: 'inherited-deadline',
        severity: 'warning',
        title: 'New versions will install without a grace period',
        application: label(recipe.id),
        recipeId: recipe.id,
        detail: `The ${passed.length > 1 ? 'deadlines' : 'deadline'} of ${apps.join(' and ')} ${passed.length > 1 ? 'have' : 'has'} passed. New versions copy ${passed.length > 1 ? 'them' : 'it'} and install at the next check-in. Choose Keep the same timing in the update policy.`,
        since: passed[0].deadline,
        action: { type: 'update-policy', id: recipe.id, label: 'Review update policy' },
      });
    }

    const schedules = tenant.directoryId
        ? store.scoped('deploymentReportSchedule', tenantId, tenant.directoryId)
        : [],
      overdue = schedules.filter(
        (r) =>
          r.enabled &&
          r.nextRunAt &&
          this.now() - Date.parse(r.nextRunAt) > r.intervalHours * 3600000,
      );
    if (overdue.length)
      add({
        id: 'reporting-overdue',
        kind: 'reporting',
        severity: 'warning',
        title: 'Report collections are overdue',
        detail:
          overdue.length +
          ' application schedules are overdue by more than their collection interval.',
        since: overdue.map((r) => r.nextRunAt).sort()[0],
        action: { type: 'page', page: 'reporting', label: 'Review report schedules' },
      });

    // Microsoft's Enterprise App Catalog may already deliver a product this customer also packages here.
    const snapshot = tenant.directoryId && store.get('inventory', tenantId),
      inventory = snapshot && snapshot.directoryId === tenant.directoryId ? snapshot : null,
      appsById = new Map();
    for (const app of inventory?.apps || []) if (!appsById.has(app.id)) appsById.set(app.id, app);
    const app = (id) => appsById.get(id);
    if (inventory)
      for (const app of inventory.catalogApps || []) {
        for (const match of app.matches || []) {
          if (!recipes.has(match.recipeId)) continue;
          const own = recipePublications(match.recipeId).some((p) => p.appId);
          add({
            id: 'catalog-app:' + app.id,
            kind: 'catalog-app',
            severity: 'info',
            title: own
              ? `Also delivered by Intune’s app catalogue: ${app.name}`
              : `Intune’s app catalogue already has ${app.name}`,
            application: label(match.recipeId),
            recipeId: match.recipeId,
            detail: own
              ? `Microsoft’s catalogue app is version ${app.version || 'unknown'}${app.assigned ? ' and is assigned' : ''}. Two apps for the same product can install over each other; keep one of them.`
              : `Microsoft maintains this app (version ${app.version || 'unknown'}). Use it, or deploy this package and retire the catalogue app.`,
            since: inventory.checkedAt,
            action: {
              type: 'application',
              id: match.recipeId,
              tab: 'versions',
              label: 'Compare versions',
            },
          });
        }
      }

    // One pass over the jobs for both assignment items below.
    const assignmentChanges = inventory ? latestAssignmentChanges(jobs) : new Map();
    // Uploading without assignments is a real choice, but it is also what an automation record saved before
    // update policies existed says. Devices only move when the new app is assigned, so a new version that
    // Intune shows as unassigned while an older one of the same deployment is assigned is a dead end.
    if (inventory)
      for (const recipe of recipes.values()) {
        const sub = subscription(recipe.id);
        if (!sub?.enabled || !sub.autoPublish || sub.assignmentMode !== 'none') continue;
        // A snapshot taken while an assignment change settles shows the state before it.
        if (assignmentsUnsettled(inventory, assignmentChanges, recipe.id)) continue;
        for (const line of deploymentLines(recipePublications(recipe.id))) {
          const own = recipePublications(recipe.id)
            .filter((p) => p.appId && !!p.updatesOnly === line.updatesOnly)
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
          const current = app(own[0]?.appId);
          if (!current || current.assignmentKnown === false || current.assigned) continue;
          const assigned = own.slice(1).find((p) => app(p.appId)?.assigned);
          if (!assigned) continue;
          add({
            id: 'unassigned:' + recipe.id + ':' + (line.updatesOnly ? 'update' : 'install'),
            kind: 'unassigned',
            severity: 'warning',
            title: `Version ${own[0].version} is uploaded but not assigned`,
            application: label(recipe.id),
            recipeId: recipe.id,
            detail: `This policy uploads new versions without assignments, so the ${line.label.toLowerCase()} still delivers ${assigned.version}. Choose Keep up to date to copy the current assignments to each new version, or assign ${own[0].version} yourself.`,
            since: own[0].createdAt,
            action: { type: 'update-policy', id: recipe.id, label: 'Review update policy' },
          });
        }
      }

    // Keep up to date copies each deployment's assignments from its source app. When that source has none
    // while an older app of the same deployment still does, every new version arrives unassigned and the
    // app that really delivers is never replaced. Reviewing the policy chooses the app that has them.
    if (inventory)
      for (const recipe of recipes.values()) {
        const sub = subscription(recipe.id);
        if (!sub?.enabled || !sub.autoPublish || sub.assignmentMode !== 'inherit') continue;
        if (assignmentsUnsettled(inventory, assignmentChanges, recipe.id)) continue;
        for (const sourceId of (sub.inheritanceSources
          ? Object.values(sub.inheritanceSources)
          : [sub.inheritFromPublicationId]
        ).filter(Boolean)) {
          const source = publicationsById.get(sourceId),
            live = source && app(source.appId);
          if (!live || live.assignmentKnown === false || live.assigned) continue;
          const holder = recipePublications(recipe.id)
            .filter(
              (p) =>
                p.appId &&
                !!p.updatesOnly === !!source.updatesOnly &&
                String(p.createdAt) < String(source.createdAt) &&
                app(p.appId)?.assigned,
            )
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
          if (!holder) continue;
          add({
            id:
              'source-unassigned:' + recipe.id + ':' + (source.updatesOnly ? 'update' : 'install'),
            kind: 'source-unassigned',
            severity: 'warning',
            title: `New ${source.updatesOnly ? 'update-only' : 'installation'} versions arrive without assignments`,
            application: label(recipe.id),
            recipeId: recipe.id,
            detail: `The update policy copies assignments from ${source.version}, which has none, while ${holder.version} still carries them. Review the update policy: it copies from ${holder.version} instead, gives the current version its assignments and retires ${holder.version}.`,
            since: source.createdAt,
            action: { type: 'update-policy', id: recipe.id, label: 'Review update policy' },
          });
        }
      }

    const retention = tenant.directoryId ? storedRetentionContext(store, tenant, this.now()) : null;
    if (retention?.invisibleProfiles.length) {
      const profiles = retention.invisibleProfiles
        .map(({ recipeId, version }) => {
          const active = label(recipeId);
          if (active) return clip(active, 62);
          const removed = removedDeploymentProfileName(store, tenantId, recipeId);
          if (removed) return `${clip(removed, 44)} (removed profile)`;
          return version
            ? `a removed deployment profile, version ${clip(version, 22)}`
            : 'a removed deployment profile';
        })
        .sort((a, b) => a.localeCompare(b));
      const names = profiles.slice(0, 5).join(', ');
      const more = profiles.length > 5 ? ` …and ${profiles.length - 5} more` : '';
      add({
        id: 'report-retention-hold',
        kind: 'status',
        severity: 'warning',
        title: 'Report clean-up is on hold. Intune app list is missing apps',
        detail: `Affected deployment profiles include ${names}${more}. Clean-up resumes if the apps reappear in the next Intune app list. If you deleted them in Intune on purpose, remove every remaining missing version of each affected line in FLYTIMP to clean up their reports.`,
        since: retention.inventory.checkedAt,
        action: {
          type: 'page',
          page: 'deployments?missing=1',
          label: 'Review missing Intune apps',
        },
      });
    }
    const removalFailedAt = tenant.directoryId && reportRetentionFailure(store, tenant);
    if (removalFailedAt)
      add({
        id: 'report-retention-failure',
        kind: 'status',
        severity: 'warning',
        title: 'Saved report removal keeps failing',
        detail: 'Report clean-up will retry automatically.',
        since: removalFailedAt,
        action: { type: 'page', page: 'reporting', label: 'Open device status' },
      });
    if (tenant.directoryId && this.statusAutomation) {
      const targets = new Map(this.statusAutomation.targets(tenantId).map((t) => [t.appId, t]));
      for (const summary of this.statusAutomation.summaries(tenantId)) {
        const target = targets.get(summary.appId);
        if (!target || !summary.figures) continue;
        const { failed, reporting } = summary.figures;
        if (failed < 1 || !reporting || failed / reporting < 0.05) continue;
        add({
          id: 'failures:' + summary.appId,
          kind: 'failures',
          severity: failed / reporting >= 0.2 ? 'critical' : 'warning',
          title: `${target.updatesOnly ? 'Update' : 'Installation'} failing on ${failed} device${failed === 1 ? '' : 's'}`,
          application: label(target.recipeId),
          recipeId: target.recipeId,
          detail: `${Math.round((failed / reporting) * 100)}% of ${reporting} reporting devices for version ${target.version}.`,
          since: summary.collectedAt,
          action: {
            type: 'application',
            id: target.recipeId,
            tab: 'devices',
            label: 'Review devices',
          },
        });
      }
      const view = this.statusAutomation.view(tenantId);
      if (view.enabled && view.failing.length)
        add({
          id: 'status-collection',
          kind: 'status',
          severity: 'warning',
          title: `Device status collection failing for ${view.failing.length} app${view.failing.length === 1 ? '' : 's'}`,
          detail: view.failing[0].lastError || 'Intune report exports keep failing.',
          since:
            view.failing
              .map((f) => f.lastRunAt)
              .filter(Boolean)
              .sort()[0] || null,
          action: { type: 'page', page: 'reporting', label: 'Open device status' },
        });
    }

    for (const recipe of recipes.values())
      for (const intune of [false, true]) {
        const status = retentionStatus(store, tenant, recipe, { intune, now: this.now() });
        if (status.attention)
          add({
            id: 'retention:' + recipe.id + ':' + (intune ? 'intune' : 'local'),
            kind: 'retention',
            severity: 'warning',
            title:
              (intune ? 'Intune retirement' : 'Local cleanup') +
              (status.status === 'blocked' ? ' blocked' : ' needs review'),
            application: label(recipe.id),
            recipeId: recipe.id,
            detail: status.detail,
            since: null,
            action: { type: 'page', page: 'recovery', label: 'Review retention' },
          });
      }

    const { stalls, evaluated } = updateStalls(store, tenant, {
      recipes: [...recipes.values()],
      jobs,
      publications: allPublications,
      subscriptions,
      rollouts,
      releases,
      sourceIssues,
      signals,
      workflows: {
        deploymentFlow: flows,
        versionTransition: transitions,
        campaignTarget: campaignTargets,
      },
      permissionError: permissionView?.error,
      assignmentStatus: readAssignmentStatus(),
      now: lineNow,
    });
    // Public risk feeds: only versions this customer has, and only when a feed actually matched them.
    // Findings that automatic updates are already resolving stay on the Risk page.
    const riskFindings =
        this.riskInsight?.findings(tenantId, { recipeLinked: true, current: true }) || [],
      delivery = riskDelivery({
        findings: riskFindings,
        subscriptions,
        publications: allPublications,
        blockedRecipes: unresolvedSourceRecipes(sourceIssues, lineNow),
        stalls: () => ({ stalls, evaluated }),
        evidence: deliveryEvidence(store, tenant, lineNow),
        now: lineNow,
      }),
      riskByRecipe = new Map();
    for (const row of riskFindings) {
      if (!row.severity) continue;
      const { handled, overdue } = delivery(row);
      if (handled) continue;
      const finding = { ...row, delivery: riskDeliveryDetail(row, overdue) };
      const old = riskByRecipe.get(finding.recipeId);
      if (finding.severity && (!old || severityRank[finding.severity] < severityRank[old.severity]))
        riskByRecipe.set(finding.recipeId, finding);
    }
    for (const finding of riskByRecipe.values()) {
      if (!finding.severity || !recipes.has(finding.recipeId)) continue;
      const reasons = [];
      if (finding.exploited.length)
        reasons.push(
          `${finding.exploited.length} exploited vulnerabilit${finding.exploited.length === 1 ? 'y' : 'ies'} listed by CISA and matched by NVD to ${finding.product} ${finding.version}`,
        );
      if (finding.cves.length)
        reasons.push(
          `${finding.cves.length} CVE${finding.cves.length === 1 ? '' : 's'} in the NVD match version ${finding.version}`,
        );
      if (finding.support?.ended)
        reasons.push(`version line ${finding.support.cycle} is out of support`);
      else if (finding.support?.endingWithin)
        reasons.push(
          `version line ${finding.support.cycle} loses support on ${finding.support.endingWithin}`,
        );
      add({
        id: 'risk:' + finding.recipeId,
        kind: 'risk',
        severity: finding.severity,
        title: finding.support?.ended
          ? `Out of support: ${finding.product} ${finding.version}`
          : `Known vulnerabilities: ${finding.product} ${finding.version || ''}`.trim(),
        application: label(finding.recipeId),
        recipeId: finding.recipeId,
        detail:
          reasons.join('; ') +
          (finding.behind
            ? `. The vendor has ${finding.vendorVersion}.`
            : '. No newer version has been found yet.') +
          finding.delivery,
        since: finding.checkedAt,
        action: { type: 'page', page: 'risk', label: 'Review risk details' },
      });
    }

    const busyRecipes = new Set(
      jobs
        .filter((job) => ['queued', 'running'].includes(job.status))
        .map((job) => job.payload?.recipeId),
    );
    // Updates the policy is not already handling.
    for (const recipe of recipes.values()) {
      const release = releaseFor(recipe.id),
        own = recipePublications(recipe.id);
      if (!release?.version || !own.length) continue;
      const latest = own
        .map((p) => p.version)
        .sort(compareVersions)
        .at(-1);
      if (compareVersions(release.version, latest) <= 0) continue;
      const sub = subscription(recipe.id),
        automatic = sub?.enabled && sub.autoBuild && sub.autoPublish && !sub.paused;
      if (evaluated.has(recipe.id)) continue;
      if (automatic) {
        const busy = busyRecipes.has(recipe.id);
        if (busy || this.now() - Date.parse(release.checkedAt) < 24 * 3600000) continue;
      }
      add({
        id: 'update:' + recipe.id,
        kind: 'update',
        severity: 'info',
        title: sub?.paused
          ? `Update waiting (updates paused): ${release.version}`
          : `Update available: ${release.version}`,
        application: label(recipe.id),
        recipeId: recipe.id,
        detail: `Intune has ${latest}. ${sub?.paused ? 'Resume updates to release it.' : automatic ? 'Automatic updates have not released it yet.' : 'Deploy it, or turn on automatic updates.'}`,
        since: release.checkedAt,
        action: {
          type: 'application',
          id: recipe.id,
          label: sub?.paused ? 'Review update policy' : 'Open application',
        },
      });
    }

    const linesBehind = (lines = []) =>
      lines.length
        ? ' to the ' +
          lines
            .map((line) => `${line.label.toLowerCase()} (still at ${line.version})`)
            .join(' and the ')
        : '';
    for (const stalled of stalls)
      add({
        id: 'update-stalled:' + stalled.recipeId,
        kind: 'update-stalled',
        severity: 'warning',
        title: stalled.delivery ? 'Deployment is behind' : 'Update has not been published',
        application: label(stalled.recipeId),
        recipeId: stalled.recipeId,
        detail: `${label(stalled.recipeId)}: version ${stalled.version} was found ${stalled.days} days ago but has not been ${stalled.delivery ? 'delivered' : 'published'}${linesBehind(stalled.lines)}${stalled.cause ? '. ' + stalled.cause.detail : ', and nothing in FLYTIMP explains why.'}`,
        since: stalled.since,
        action: stalled.cause?.action || {
          type: 'application',
          id: stalled.recipeId,
          label: 'Open application',
        },
      });

    return items.sort(compareAttentionItems);
  }
  platformCredentials() {
    return (this.credentialExpiry?.platform() || []).map((row) => ({
      customerId: 'local',
      customerName: 'Console',
      ...credentialAttention(row),
    }));
  }
  summary(items) {
    return {
      total: items.length,
      critical: items.filter((i) => i.severity === 'critical').length,
      warning: items.filter((i) => i.severity === 'warning').length,
      info: items.filter((i) => i.severity === 'info').length,
    };
  }
  forUser(user) {
    const tenants = this.store
        .all('tenant')
        .filter((t) => t.id !== 'local' && canAccess(user, t.id)),
      items = tenants.flatMap((t) => this.forTenant(t.id));
    if (user.role === 'admin') items.push(...this.platformCredentials());
    return {
      items: items.sort(compareAttentionItems),
      summary: this.summary(items),
      checkedAt: new Date(this.now()).toISOString(),
    };
  }
}

export function registerAttention(app, scoped, { attention }) {
  const send = (res, response) => {
    const notices = response.items.filter((item) => item.kind === 'companion-broad-targets');
    if (notices.length)
      res.once('finish', () => {
        if (res.statusCode !== 200) return;
        try {
          for (const { customerId, publicationId, targetChangeId } of notices) {
            const current = attention.store.get('publication', publicationId, customerId);
            if (
              (current?.companionBroadTargetNoticeId || current?.companionTargetRevision) ===
              targetChangeId
            )
              attention.store.put('companionTargetNotice', {
                id: publicationId,
                tenantId: customerId,
                targetChangeId,
              });
          }
        } catch (error) {
          console.error('attention.companionNotice.failed', error.code || error.name);
        }
      });
    res.json(response);
  };
  scoped.get('/attention', (req, res) => {
    const items = attention.forTenant(req.tenant.id, req.user?.role === 'admin');
    send(res, {
      items,
      summary: attention.summary(items),
      checkedAt: new Date(attention.now()).toISOString(),
    });
  });
  app.get('/api/attention', (req, res) => send(res, attention.forUser(req.user)));
}
