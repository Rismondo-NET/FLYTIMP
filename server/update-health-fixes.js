import { runningAppBuildPayload, runningAppSettings } from './running-app-settings.js';
import { effectiveRunningApp, runningAppCodeDefaults } from './running-app-defaults.js';
import { effectiveSettings } from './profiles.js';
import { applyInstallerRule } from './catalogue.js';
import { currentBuildKey, buildKeyInputs } from './reuse.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { effectiveUpdateHealthSettings, fixWorkflowValues } from './update-health-settings.js';
import { describePolicy, deploymentLines, uploadPurposes } from './update-policy.js';
import { revisionHash } from './package-revisions.js';
import { renewIncident } from './update-health.js';
import { isDeliveryDeferred, transientDeliveryError } from './delivery-outcome.js';
import { isFinishedJob } from './job-dismissal.js';

const day = 86400000;
const runningAppNoticeReason =
  'Review the Running applications during updates notice before automatically applying a platform-default-only package change.';
const outsideScope =
  'This publication is outside the application’s automatic publishing scope. Review and approve the fix.';
const latestOrder = (a, b) =>
  Number(activeFixStatuses.includes(b.status)) - Number(activeFixStatuses.includes(a.status)) ||
  String(b.createdAt).localeCompare(String(a.createdAt)) ||
  b.id.localeCompare(a.id);
const sameIncident = (fix, issue) => {
  if (!issue?.incidentId) return true;
  if (fix.issueIncidentId) return fix.issueIncidentId === issue.incidentId;
  // Records from 0.41.0 predate incident IDs. A proposal cannot predate the incident.
  return (
    !issue.incidentStartedAt || Date.parse(fix.createdAt) >= Date.parse(issue.incidentStartedAt)
  );
};
export const updateHealthFixKinds = Object.freeze({
  'rebuild-republish': Object.freeze({
    classes: Object.freeze(['detection', 'installer', 'timeout', 'unknown']),
    changes:
      'Replace the existing application’s package content with a current package of the same version.',
    preserves:
      'Keep the app ID, assignments, targeting, rings, dependencies and supersedence unchanged.',
  }),
});
export const activeFixStatuses = Object.freeze([
  'proposed',
  'approved',
  'waiting',
  'building',
  'publishing',
]);
// Waits that only an operator can end: the approval clock does not run during them.
const operatorWaitReasons = new Set(['updates-paused', 'customer-disconnected']);
// The paused clock gives a fix at most 14 days in total, the limit of every lifecycle wait.
const operatorWaitCreditCapMs = 14 * day;
const operatorWaitStart = (fix) =>
  fix.status === 'waiting' && operatorWaitReasons.has(fix.blockedReason)
    ? Date.parse(fix.operatorWaitStartedAt)
    : NaN;
const fail = (message, status = 409, code = undefined) => {
  throw Object.assign(Error(message), { status, ...(code ? { code } : {}) });
};
const publishingMessages = {
  'directory-changed':
    'The Intune directory changed. Reconnect the original customer or review a new fix.',
  'issue-changed':
    'The update health evidence changed. Review the current issue before applying a fix.',
  'published-detection-behind':
    'The published detection is behind the catalogue. Review the published content refresh for this application.',
  'approval-expired': 'The fix approval expired. Review and approve a new proposal.',
  'workflow-off':
    'Update health fixes are disabled. Review the customer settings before proposing another fix.',
  'workflow-requires-approval':
    'The update health workflow now requires approval. Review the fix before publishing.',
  'policy-requires-approval':
    'The deployment policy requires approval for this fix. Review the current scope before publishing.',
  'updates-paused':
    'Automatic updates are paused. Publication can continue when the update policy resumes.',
  'fix-ineffective':
    'The previous fix did not resolve this issue. Review the current evidence before applying another fix.',
  'package-inputs-changed':
    'The package inputs changed. Review and rebuild the package before applying a new fix.',
};
function stopPublishing(reason) {
  const code = 'UPDATE_HEALTH_' + reason.toUpperCase().replaceAll('-', '_');
  throw Object.assign(Error(publishingMessages[reason]), { status: 409, code });
}
const decisionSchema = z
  .object({
    expectedFingerprint: z.string().min(1).max(200),
    expectedDirectoryId: z.string().min(1).max(200),
    expectedRevision: z.number().int().positive().optional(),
  })
  .strict();

/** Pure planning: all reads and deployment locks are supplied by the caller.
 * @param {import('../types/contracts.js').Tenant} tenant
 * @param {import('../types/update-health.js').UpdateHealthIssue} issue
 * @param {import('../types/update-health.js').FixEligibilityContext} context
 * @returns {import('../types/update-health.js').FixEligibility} */
export function fixEligibility(tenant, issue, context) {
  const {
    settings,
    publication,
    recipe,
    latestBuild,
    publishedBuild,
    rebuildPreview,
    policy,
    now,
  } = context;
  const no = (reason) => ({
    eligible: false,
    reason,
    plan: null,
    autoEligible: false,
    autoReason: reason,
  });
  if (
    !tenant.directoryId ||
    settings.directoryId !== tenant.directoryId ||
    issue.directoryId !== tenant.directoryId
  )
    return no('directory-changed');
  if (settings.fixWorkflow === 'off') return no('workflow-off');
  if (issue.status !== 'open') return no('issue-not-open');
  if (!(issue.deviceCount > 0)) return no('no-current-failures');
  const age = now - Date.parse(issue.evidenceAt);
  if (issue.evidenceStale || !Number.isFinite(age) || age < -300000 || age >= day)
    return no('evidence-stale');
  if (!updateHealthFixKinds['rebuild-republish'].classes.includes(issue.class))
    return no('class-not-repairable');
  if (
    !publication ||
    publication.deletedAt ||
    !publication.appId ||
    !publication.buildId ||
    publication.appId !== issue.appId ||
    publication.recipeId !== issue.recipeId ||
    (publication.directoryId && publication.directoryId !== tenant.directoryId)
  )
    return no('publication-unavailable');
  if (!recipe) return no('recipe-unavailable');
  if (!publishedBuild?.buildKey) return no('published-build-unavailable');
  // An Intune app keeps its architecture, so no package of the changed profile can repair it.
  const published = publishedBuild.recipe?.architecture;
  if (published && published !== recipe.architecture) return no('architecture-changed');
  if (!rebuildPreview?.version) return no('release-unavailable');
  if (rebuildPreview.version !== publication.version) return no('newer-version-available');
  if (issue.version !== publication.version) return no('issue-version-changed');
  // Discovery could change the version. A repair waits for a normal release check instead.
  if (rebuildPreview.requiresDiscovery) return no('release-check-required');
  const buildKeyChanged =
    !!latestBuild?.buildKey && latestBuild.buildKey !== publishedBuild.buildKey;
  if (rebuildPreview.current && !buildKeyChanged) return no('package-current');
  /** @type {import('../types/update-health.js').UpdateHealthFixPlan} */
  const plan = {
    steps: rebuildPreview.current ? ['publish'] : ['rebuild', 'publish'],
    version: publication.version,
    buildKeyChanged,
    changes: updateHealthFixKinds['rebuild-republish'].changes,
    preserves: updateHealthFixKinds['rebuild-republish'].preserves,
    rebuildRevision: rebuildPreview.revision,
    publishedBuildId: publishedBuild.id,
    publishedBuildKey: publishedBuild.buildKey,
    ...(rebuildPreview.current ? { buildId: latestBuild.id, buildKey: latestBuild.buildKey } : {}),
  };
  const autoReason = context.runningAppNoticeHold
    ? runningAppNoticeReason
    : issue.class !== 'detection'
      ? 'class-requires-review'
      : !['current', 'rings'].includes(policy.mode)
        ? 'policy-requires-approval'
        : policy.paused
          ? 'updates-paused'
          : policy.targetInScope !== true
            ? outsideScope
            : context.blockedReason
              ? context.blockedReason
              : issue.fixIneffective
                ? 'fix-ineffective'
                : context.appliedFixes.some(
                      (fix) =>
                        fix.appId === issue.appId &&
                        fix.issueFingerprint === issue.fingerprint &&
                        fix.directoryId === tenant.directoryId &&
                        fix.status === 'applied' &&
                        now - Date.parse(fix.appliedAt) < 7 * day,
                    )
                  ? 'recent-fix-applied'
                  : null;
  return { eligible: true, reason: null, plan, autoEligible: !autoReason, autoReason };
}

export class UpdateHealthFixes {
  /** @param {import('./store.js').Store} store
   * @param {{updateHealth: import('./update-health.js').UpdateHealth, packageRevisions: import('./package-revisions.js').PackageRevisions, worker: import('./worker.js').Worker, now?: () => number}} options */
  constructor(store, { updateHealth, packageRevisions, worker, now = store.now }) {
    this.store = store;
    this.updateHealth = updateHealth;
    this.packageRevisions = packageRevisions;
    this.worker = worker;
    this.now = now;
    this.busy = false;
    this.cycle = null;
  }
  directory(tenant) {
    const live = this.store.get('tenant', tenant.id);
    if (!live?.directoryId || live.directoryId !== tenant.directoryId)
      fail('Customer directory changed. Reload Update health.');
    return live;
  }
  issue(tenant, id) {
    if (this.busy) return this.index(tenant).issuesById.get(id);
    return this.updateHealth
      .issues(tenant)
      .find((issue) => issue.id === id || issue.previousId === id);
  }
  fixes(tenant) {
    if (this.busy)
      return [...this.index(tenant).fixesById.values()].filter(
        (fix) => fix.directoryId === tenant.directoryId,
      );
    return this.store
      .all('updateHealthFix', tenant.id)
      .filter((fix) => fix.directoryId === tenant.directoryId);
  }
  latest(tenant, issue) {
    if (this.busy) return this.index(tenant).latestByIssue.get(issue.id) || null;
    return (
      this.fixes(tenant)
        .filter(
          (fix) =>
            (fix.issueId === issue.id || fix.issueId === issue.previousId) &&
            sameIncident(fix, issue),
        )
        .sort(latestOrder)[0] || null
    );
  }
  index(tenant) {
    const revision = this.store.revisions(['updateHealthIssue', 'updateHealthFix']);
    if (
      this.cycle?.tenantId === tenant.id &&
      this.cycle.directoryId === tenant.directoryId &&
      this.cycle.revision === revision
    )
      return this.cycle;
    const issues = this.updateHealth.issues(tenant);
    const issuesById = new Map(),
      issuePositions = new Map();
    for (const [position, issue] of issues.entries()) {
      issuePositions.set(issue.id, position);
      issuesById.set(issue.id, issue);
      if (issue.previousId) issuesById.set(issue.previousId, issue);
    }
    const fixesById = new Map(
      this.store.all('updateHealthFix', tenant.id).map((fix) => [fix.id, fix]),
    );
    const byIssue = new Map(),
      latestByIssue = new Map(),
      appliedByFailure = new Map();
    for (const fix of fixesById.values()) {
      if (fix.directoryId !== tenant.directoryId) continue;
      const issueId = issuesById.get(fix.issueId)?.id || fix.issueId;
      if (!byIssue.has(issueId)) byIssue.set(issueId, new Map());
      byIssue.get(issueId).set(fix.id, fix);
      const latest = latestByIssue.get(issueId);
      if (sameIncident(fix, issuesById.get(issueId)) && (!latest || latestOrder(fix, latest) < 0))
        latestByIssue.set(issueId, fix);
      if (fix.status === 'applied' && this.now() - Date.parse(fix.appliedAt) < 7 * day) {
        const key = revisionHash([fix.appId, fix.issueFingerprint]);
        if (!appliedByFailure.has(key)) appliedByFailure.set(key, []);
        appliedByFailure.get(key).push(fix);
      }
    }
    return (this.cycle = {
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      revision,
      issues,
      issuesById,
      issuePositions,
      fixesById,
      byIssue,
      latestByIssue,
      appliedByFailure,
    });
  }
  history(tenant) {
    return this.busy
      ? [...this.index(tenant).fixesById.values()]
      : this.store.all('updateHealthFix', tenant.id);
  }
  issues(tenant) {
    return this.busy ? this.index(tenant).issues : this.updateHealth.issues(tenant);
  }
  // Keep the cycle's indexes current for our own writes. A concurrent external write
  // changes the kind revision and forces a fresh load before the next guarded read.
  putIssue(issue) {
    const revision = this.store.revisions(['updateHealthIssue', 'updateHealthFix']);
    const stored = this.store.get('updateHealthIssue', issue.id, issue.tenantId);
    const { classLabel: _classLabel, ...record } = issue;
    // A caller may have used a presentation read. Only stored evidence owns these fields.
    for (const key of ['classTitle', 'classification']) {
      delete record[key];
      if (stored && Object.hasOwn(stored, key)) record[key] = stored[key];
    }
    const saved = this.store.put('updateHealthIssue', record);
    const cycle = this.cycle;
    if (cycle?.tenantId === issue.tenantId && cycle.revision === revision) {
      const position = cycle.issuePositions.get(issue.id);
      if (position !== undefined) cycle.issues[position] = saved;
      cycle.issuesById.set(saved.id, saved);
      if (saved.previousId) cycle.issuesById.set(saved.previousId, saved);
      cycle.revision = this.store.revisions(['updateHealthIssue', 'updateHealthFix']);
    }
    return saved;
  }
  blocked(tenant, publication, exceptJob, requester = undefined) {
    try {
      this.packageRevisions.guard(tenant, publication, exceptJob, { requester });
      if (this.worker.deployment?.locks.has(tenant.id + ':' + publication.appId))
        return 'Application content is being edited.';
      return null;
    } catch (error) {
      if (error.status !== 409) throw error;
      return String(error.message);
    }
  }
  publishingPolicy(tenant, recipeId, publication) {
    const sub = this.store.get('subscription', tenant.id + ':' + recipeId, tenant.id);
    const publications = this.store
      .all('publication', tenant.id)
      .filter(
        (p) =>
          p.recipeId === recipeId &&
          !p.deletedAt &&
          p.appId &&
          (!p.directoryId || p.directoryId === tenant.directoryId) &&
          !this.store.get('appRemoval', tenant.id + ':' + p.appId),
      );
    const policy = describePolicy(sub, { publications });
    const target = publications.find((p) => p.id === publication?.id);
    let targetInScope = false;
    if (target && policy.mode === 'current') {
      const sources =
        'sourcePublicationIds' in policy
          ? policy.sourcePublicationIds
          : [policy.sourcePublicationId];
      // updateOnly inheritance deliberately leaves an Installation source untouched.
      targetInScope =
        sources.includes(target.id) && (policy.behavior !== 'updateOnly' || !!target.updatesOnly);
      if (
        policy.behavior === 'updateOnly' &&
        policy.sourcePublicationId &&
        publications.some((p) => p.id === policy.sourcePublicationId)
      )
        targetInScope = deploymentLines(publications).some(
          (line) => line.updatesOnly && line.publicationId === target.id,
        );
    } else if (target && policy.mode === 'rings') {
      const purposes = uploadPurposes(sub, publications);
      targetInScope = deploymentLines(publications).some(
        (line) => line.publicationId === target.id && purposes.includes(line.updatesOnly),
      );
    }
    return { ...policy, targetInScope };
  }
  // Prove the counterfactual with today's complete build-key inputs. Comparing only recipe
  // fields would incorrectly hold real generator/detection fixes shipped in the same update.
  runningAppNoticeHold(tenant, recipe, publishedBuild) {
    if (!recipe || !publishedBuild?.buildKey || !runningAppSettings(this.store, tenant).notice)
      return false;
    const settings = effectiveSettings(tenant, recipe);
    if (
      !effectiveRunningApp(recipe, runningAppSettings(this.store, tenant).setting, settings).applied
    )
      return false;
    const release = applyInstallerRule(
      recipe,
      this.store.get('release', tenant.id + ':' + recipe.id, tenant.id),
    );
    if (!release) return false;
    const payload = { recipe, settings, release };
    const inputs = buildKeyInputs(this.worker.root);
    const legacyKey = currentBuildKey(
      this.worker.root,
      runningAppBuildPayload(this.store, tenant, payload, {
        ...runningAppCodeDefaults,
        mode: 'off',
      }),
      publishedBuild,
      inputs,
    );
    const currentKey = currentBuildKey(
      this.worker.root,
      runningAppBuildPayload(this.store, tenant, payload),
      publishedBuild,
      inputs,
    );
    return legacyKey === publishedBuild.buildKey && currentKey !== publishedBuild.buildKey;
  }
  context(tenant, issue, exceptJob) {
    const publication = issue.publicationId
      ? this.store.get('publication', issue.publicationId, tenant.id)
      : null;
    const recipe = issue.recipeId ? this.store.get('recipe', issue.recipeId, tenant.id) : null;
    const rebuildPreview = recipe
      ? this.packageRevisions.rebuildPreview(tenant, issue.recipeId)
      : null;
    return {
      settings: /** @type {import('../types/update-health.js').EffectiveUpdateHealthSettings} */ (
        effectiveUpdateHealthSettings(this.store, tenant)
      ),
      publication,
      recipe,
      rebuildPreview,
      latestBuild: rebuildPreview?.previousBuildId
        ? this.store.get('build', rebuildPreview.previousBuildId, tenant.id)
        : null,
      publishedBuild: publication?.buildId
        ? this.store.get('build', publication.buildId, tenant.id)
        : null,
      runningAppNoticeHold: this.runningAppNoticeHold(
        tenant,
        recipe,
        publication?.buildId ? this.store.get('build', publication.buildId, tenant.id) : null,
      ),
      policy: this.publishingPolicy(tenant, issue.recipeId, publication),
      blockedReason: publication ? this.blocked(tenant, publication, exceptJob) : null,
      appliedFixes: this.busy
        ? this.index(tenant).appliedByFailure.get(revisionHash([issue.appId, issue.fingerprint])) ||
          []
        : this.fixes(tenant),
      now: this.now(),
    };
  }
  eligibility(tenant, issue) {
    if (issue.class === 'waiting')
      return {
        eligible: false,
        reason: 'application-waiting',
        plan: null,
        autoEligible: false,
        autoReason: 'application-waiting',
      };
    // Obsolete published detection uses the shared multi-publication content refresh.
    if (this.worker.contentRefreshPolicy?.issueNeedsRefresh(tenant, issue))
      return {
        eligible: false,
        reason: 'published-detection-behind',
        plan: null,
        autoEligible: false,
        autoReason: 'published-detection-behind',
      };
    return fixEligibility(tenant, issue, this.context(tenant, issue));
  }
  review(tenant, issue) {
    const fix = this.latest(tenant, issue);
    return { fix: fix && this.present(fix), eligibility: this.eligibility(tenant, issue) };
  }
  /** All fix writes compare the durable revision and share their transaction with the audit. */
  save(fix, changes, actor, action) {
    const old = this.store.get('updateHealthFix', fix.id, fix.tenantId);
    if ((old?.revision || 0) !== (fix.revision || 0))
      fail('Fix changed. Reload and review it again.');
    const revision = this.store.revisions(['updateHealthIssue', 'updateHealthFix']);
    // Every exit from an operator-owned wait returns the waited time to the approval.
    const next = { ...fix, ...changes };
    if (
      Number.isFinite(operatorWaitStart(fix)) &&
      !(next.status === 'waiting' && operatorWaitReasons.has(next.blockedReason))
    )
      changes = {
        ...('expiresAt' in changes ? {} : this.operatorWaitCredit(fix)),
        ...changes,
        operatorWaitStartedAt: undefined,
      };
    const value = this.store.put('updateHealthFix', {
      ...fix,
      ...changes,
      revision: (fix.revision || 0) + 1,
      updatedBy: actor,
      statusChangedAt:
        !old || (changes.status !== undefined && changes.status !== old.status)
          ? new Date(this.now()).toISOString()
          : old.statusChangedAt,
    });
    this.store.audit(actor, fix.tenantId, 'updateHealth.fix.' + action, {
      fixId: fix.id,
      issueId: fix.issueId,
      directoryId: fix.directoryId,
      revision: value.revision,
      status: value.status,
      workflow: value.workflow,
      autoApproved: value.autoApproved,
      blockedReason: value.blockedReason,
      error: value.error,
      buildJobId: value.buildJobId,
      buildId: value.buildId,
      publishJobId: value.publishJobId,
      requestId: value.requestId,
      settingsRevision: value.settingsRevision,
      evidenceAt: value.evidenceAt,
      plan: value.plan,
    });
    const cycle = this.cycle;
    if (cycle?.tenantId === fix.tenantId && cycle.revision === revision) {
      cycle.fixesById.set(value.id, value);
      if (value.directoryId === cycle.directoryId) {
        const issueId = cycle.issuesById.get(value.issueId)?.id || value.issueId;
        if (!cycle.byIssue.has(issueId)) cycle.byIssue.set(issueId, new Map());
        const group = cycle.byIssue.get(issueId);
        group.set(value.id, value);
        const current = [...group.values()].filter((row) =>
          sameIncident(row, cycle.issuesById.get(issueId)),
        );
        if (current.length)
          cycle.latestByIssue.set(
            issueId,
            current.reduce((a, b) => (latestOrder(a, b) <= 0 ? a : b)),
          );
        else cycle.latestByIssue.set(issueId, null);
        if (value.status === 'applied') {
          const key = revisionHash([value.appId, value.issueFingerprint]);
          const applied = cycle.appliedByFailure.get(key) || [];
          cycle.appliedByFailure.set(key, [...applied.filter((row) => row.id !== value.id), value]);
        }
      }
      cycle.revision = this.store.revisions(['updateHealthIssue', 'updateHealthFix']);
    }
    return value;
  }
  propose(tenant, issueId, actor, expected) {
    return this.store.transaction(() => {
      this.directory(tenant);
      const issue = this.issue(tenant, issueId);
      if (!issue) fail('Update health issue not found', 404);
      if (expected) this.assertExpected(tenant, issue, expected);
      // A recurring incident must not inherit a pending decision from its predecessor.
      // End that decision in this transaction; any saved job remains guarded/tracked.
      for (const prior of this.fixes(tenant))
        if (
          (prior.issueId === issue.id || prior.issueId === issue.previousId) &&
          activeFixStatuses.includes(prior.status) &&
          !sameIncident(prior, issue)
        )
          this.save(
            prior,
            {
              status: 'superseded',
              blockedReason: 'issue-changed',
              finishedAt: new Date(this.now()).toISOString(),
            },
            actor,
            'superseded',
          );
      const existing = this.latest(tenant, issue);
      if (existing && activeFixStatuses.includes(existing.status)) return existing;
      const eligibility = this.eligibility(tenant, issue);
      if (!eligibility.eligible) fail('Fix not applicable: ' + eligibility.reason);
      const settings = effectiveUpdateHealthSettings(this.store, tenant);
      const autoApproved =
        settings.fixWorkflow === fixWorkflowValues.autoApply && eligibility.autoEligible;
      const at = new Date(this.now()).toISOString();
      return this.save(
        {
          id: randomUUID(),
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          issueId: issue.id,
          issueFingerprint: issue.fingerprint,
          issueIncidentId: issue.incidentId,
          recipeId: issue.recipeId,
          appId: issue.appId,
          publicationId: issue.publicationId,
          kind: 'rebuild-republish',
          status: autoApproved ? 'approved' : 'proposed',
          workflow: settings.fixWorkflow,
          autoApproved,
          runningAppNoticeHeld:
            settings.fixWorkflow === fixWorkflowValues.autoApply &&
            eligibility.autoReason === runningAppNoticeReason,
          settingsRevision: { customer: settings.revision, platform: settings.platformRevision },
          evidenceAt: issue.evidenceAt,
          evidenceLabel: 'intune-reported',
          plan: eligibility.plan,
          requestId: randomUUID(),
          autoReason: autoApproved ? null : eligibility.autoReason,
          blockedReason: null,
          error: null,
          createdAt: at,
          createdBy: actor,
          ...(autoApproved ? { approvedAt: at, approvedBy: 'scheduler' } : {}),
          expiresAt: new Date(this.now() + (autoApproved ? 7 : 14) * day).toISOString(),
        },
        {},
        actor,
        'proposed',
      );
    });
  }
  assertExpected(tenant, issue, expected, fix = null) {
    const data = decisionSchema.parse(expected);
    this.directory(tenant);
    if (
      data.expectedDirectoryId !== tenant.directoryId ||
      (fix && fix.directoryId !== tenant.directoryId)
    )
      fail('Customer directory changed. Reload Update health.');
    if (
      !issue ||
      data.expectedFingerprint !== issue.fingerprint ||
      (fix && (fix.issueFingerprint !== issue.fingerprint || !sameIncident(fix, issue)))
    )
      fail('Failure changed. Review the current issue.');
    if (fix && data.expectedRevision !== undefined && data.expectedRevision !== fix.revision)
      fail('Fix changed. Reload and review it again.');
  }
  resumeNoticeHeld(tenant, issue, fix) {
    if (fix?.status !== 'proposed' || fix.runningAppNoticeHeld !== true) return false;
    return this.store.transaction(() => {
      if (
        this.store.get('tenant', tenant.id)?.directoryId !== tenant.directoryId ||
        fix.directoryId !== tenant.directoryId ||
        fix.issueFingerprint !== issue.fingerprint ||
        !sameIncident(fix, issue) ||
        !Number.isFinite(Date.parse(fix.expiresAt)) ||
        this.approvalExpired(fix) ||
        runningAppSettings(this.store, tenant).notice
      )
        return false;
      const settings = effectiveUpdateHealthSettings(this.store, tenant);
      const eligibility = this.eligibility(tenant, issue);
      if (
        settings.fixWorkflow !== fixWorkflowValues.autoApply ||
        !eligibility.autoEligible ||
        revisionHash(eligibility.plan) !== revisionHash(fix.plan)
      )
        return false;
      const at = new Date(this.now()).toISOString();
      this.save(
        fix,
        {
          status: 'approved',
          autoApproved: true,
          runningAppNoticeHeld: false,
          autoReason: null,
          approvedAt: at,
          approvedBy: 'scheduler',
          evidenceAt: issue.evidenceAt,
          settingsRevision: { customer: settings.revision, platform: settings.platformRevision },
          expiresAt: new Date(this.now() + 7 * day).toISOString(),
        },
        'scheduler',
        'approved',
      );
      return true;
    });
  }
  decide(tenant, id, actor, expected, action) {
    return this.store.transaction(() => {
      const fix = this.store.get('updateHealthFix', id, tenant.id);
      if (!fix) fail('Update health fix not found', 404);
      const issue = this.issue(tenant, fix.issueId);
      this.assertExpected(tenant, issue, expected, fix);
      // A fix whose publish succeeded is applied; no decision can record anything else.
      const publishJob = this.succeededPublish(tenant, fix);
      const published = publishJob && this.recordApplied(tenant, fix, publishJob);
      if (published)
        return {
          ...published,
          message: 'This fix was already applied. It is recorded as Fix applied.',
        };
      // Cancel is refused only while the fix's own build or publish job can still run.
      const running = [fix.buildJobId, fix.publishJobId]
        .map((jobId) => jobId && this.store.get('job', jobId, tenant.id))
        .some((job) => job && !isFinishedJob(job));
      if (
        action === 'cancelled'
          ? !['proposed', 'approved', 'waiting'].includes(fix.status) || running
          : fix.status !== 'proposed'
      )
        fail(
          action === 'cancelled' && running
            ? "This fix's package update is queued or running. Cancel it from the package update in Job history."
            : 'This fix can no longer be ' + action + '.',
          409,
          action === 'cancelled' && running ? 'FIX_JOB_RUNNING' : undefined,
        );
      // Cancel ends the fix in every state it is offered, also after its approval expired.
      if (action !== 'cancelled' && this.approvalExpired(fix))
        fail('This fix has expired. Propose it again.');
      const at = new Date(this.now()).toISOString();
      if (action === 'approved') {
        const eligibility = this.eligibility(tenant, issue);
        if (!eligibility.eligible) fail('Fix not applicable: ' + eligibility.reason);
        if (
          !(fix.buildJobId || fix.publishJobId)
            ? revisionHash(eligibility.plan) !== revisionHash(fix.plan)
            : eligibility.plan.rebuildRevision !== fix.plan.rebuildRevision ||
              eligibility.plan.publishedBuildId !== fix.plan.publishedBuildId
        )
          fail('Package inputs changed. Review a new proposal.');
        const settings = effectiveUpdateHealthSettings(this.store, tenant);
        const approved = this.save(
          fix,
          {
            status: fix.publishJobId ? 'publishing' : fix.buildJobId ? 'building' : action,
            autoApproved: false,
            runningAppNoticeHeld: false,
            approvedAt: at,
            approvedBy: actor,
            evidenceAt: issue.evidenceAt,
            settingsRevision: { customer: settings.revision, platform: settings.platformRevision },
            expiresAt: new Date(this.now() + 7 * day).toISOString(),
          },
          actor,
          action,
        );
        const jobId = fix.publishJobId || fix.buildJobId,
          job = jobId && this.store.get('job', jobId, tenant.id),
          origin = approved.autoApproved ? 'automatic' : 'operator';
        if (job?.kind === 'publish' && ['failed', 'interrupted'].includes(job.status))
          this.packageRevisions.retry(tenant, job.id, origin);
        // An approval can raise a queued job to operator priority; it never lowers one an operator queued.
        else if (job?.status === 'queued' && origin === 'operator' && job.origin !== 'operator')
          this.store.put('job', { ...job, origin });
        return approved;
      }
      const stopped = this.save(
        fix,
        { status: action, [action + 'At']: at, [action + 'By']: actor },
        actor,
        action,
      );
      this.stopReplacement(tenant, stopped, `The update health fix was ${action}.`);
      return stopped;
    });
  }
  approve(tenant, id, actor, expected) {
    return this.decide(tenant, id, actor, expected, 'approved');
  }
  reject(tenant, id, actor, expected) {
    return this.decide(tenant, id, actor, expected, 'rejected');
  }
  cancel(tenant, id, actor, expected) {
    return this.decide(tenant, id, actor, expected, 'cancelled');
  }
  transition(fix, changes, action, actor = 'scheduler') {
    return this.store.transaction(() => this.save(fix, changes, actor, action));
  }
  stopReplacement(tenant, fix, message) {
    const job = fix.publishRevision && this.queuedPublish(tenant, fix);
    if (job) this.packageRevisions.stopForReview(tenant, job, { reason: 'fix-ended', message });
  }
  stop(fix, status, reason, keepReplacement = false) {
    return this.store.transaction(() => {
      const stopped = this.save(
        fix,
        {
          status,
          error: status === 'failed' ? reason : null,
          blockedReason: status === 'failed' ? null : reason,
          finishedAt: new Date(this.now()).toISOString(),
        },
        'scheduler',
        status,
      );
      if (!keepReplacement)
        this.stopReplacement(
          { id: fix.tenantId },
          stopped,
          publishingMessages[reason] ||
            'The update health fix ended. Review the current issue before applying a new fix.',
        );
      return stopped;
    });
  }
  waiting(fix, stage, reason) {
    if (fix.status === 'waiting' && fix.blockedReason === reason && fix.resumeStatus === stage) {
      // A wait recorded before the paused approval clock existed starts that clock now.
      if (!operatorWaitReasons.has(reason) || Number.isFinite(operatorWaitStart(fix))) return fix;
      return this.transition(
        fix,
        { operatorWaitStartedAt: new Date(this.now()).toISOString() },
        'waiting',
      );
    }
    const operatorWait = operatorWaitReasons.has(reason)
      ? {
          operatorWaitStartedAt: Number.isFinite(operatorWaitStart(fix))
            ? fix.operatorWaitStartedAt
            : new Date(this.now()).toISOString(),
        }
      : {};
    return this.transition(
      fix,
      { status: 'waiting', resumeStatus: stage, blockedReason: reason, ...operatorWait },
      'waiting',
    );
  }
  /** Adds the time a fix waited for an operator back to its approval when that wait ends. */
  operatorWaitCredit(fix) {
    const started = operatorWaitStart(fix);
    if (!Number.isFinite(started) || !Number.isFinite(Date.parse(fix.expiresAt))) return {};
    const credit = this.pendingWaitCredit(fix);
    return {
      expiresAt: new Date(Date.parse(fix.expiresAt) + credit).toISOString(),
      operatorWaitCreditMs: (Number(fix.operatorWaitCreditMs) || 0) + credit,
      operatorWaitStartedAt: undefined,
    };
  }
  /** Credit the current operator wait has earned, within what is left of the 14-day cap. */
  pendingWaitCredit(fix) {
    const started = operatorWaitStart(fix);
    if (!Number.isFinite(started)) return 0;
    const left = Math.max(0, operatorWaitCreditCapMs - (Number(fix.operatorWaitCreditMs) || 0));
    return Math.min(Math.max(0, this.now() - started), left);
  }
  /** The approval deadline, paused while the fix waits for an operator, for 14 days at most. */
  effectiveExpiresAt(fix) {
    return Date.parse(fix.expiresAt) + this.pendingWaitCredit(fix);
  }
  approvalExpired(fix) {
    return this.effectiveExpiresAt(fix) <= this.now();
  }
  /** API view of a fix: the stored record plus its effective approval deadline. */
  present(fix) {
    const at = this.effectiveExpiresAt(fix);
    return { ...fix, effectiveExpiresAt: Number.isFinite(at) ? new Date(at).toISOString() : null };
  }
  withdrawApproval(fix, reason) {
    return this.transition(
      fix,
      {
        status: 'proposed',
        autoApproved: false,
        autoReason: reason,
        runningAppNoticeHeld: reason === runningAppNoticeReason && fix.autoApproved,
        approvedAt: undefined,
        approvedBy: undefined,
        expiresAt: new Date(this.now() + 14 * day).toISOString(),
        blockedReason: null,
      },
      'approval.withdrawn',
    );
  }
  executionGuard(tenant, fix, stage) {
    if (
      fix.kind !== 'rebuild-republish' ||
      !['approved', 'building', 'publishing'].includes(stage) ||
      !['rebuild,publish', 'publish'].includes(fix.plan?.steps?.join(','))
    )
      return { status: 'failed', reason: 'unsupported-fix-plan' };
    const live = this.store.get('tenant', tenant.id);
    if (!live?.directoryId || live.directoryId !== fix.directoryId)
      return { status: 'failed', reason: 'directory-changed' };
    const issue = this.issue(live, fix.issueId);
    if (
      !issue ||
      issue.status !== 'open' ||
      issue.fingerprint !== fix.issueFingerprint ||
      !sameIncident(fix, issue)
    )
      return { status: 'superseded', reason: 'issue-changed' };
    // Confirmed catalogue lag belongs to the reviewed content refresh, including a fix that was
    // proposed, approved or queued before the content assessment caught up. A publish job that
    // already finished is recorded as applied, never relabelled.
    const publishJob = fix.publishJobId && this.store.get('job', fix.publishJobId, live.id);
    if (
      !['succeeded', 'recovered'].includes(publishJob?.status) &&
      this.worker.contentRefreshPolicy?.issueNeedsRefresh(live, issue)
    )
      return { status: 'superseded', reason: 'published-detection-behind' };
    const started = !!(fix.buildJobId || fix.publishJobId);
    if (!started && !(issue.deviceCount > 0))
      return { status: 'failed', reason: 'no-current-failures' };
    const settings = effectiveUpdateHealthSettings(this.store, live);
    if (!started && settings.fixWorkflow === 'off')
      return { status: 'cancelled', reason: 'workflow-off' };
    if (!started && fix.autoApproved && settings.fixWorkflow !== fixWorkflowValues.autoApply)
      return { status: 'proposed', reason: 'workflow-requires-approval' };
    if (
      this.approvalExpired(fix) &&
      (fix.status === 'waiting' || (!fix.publishJobId && (!fix.buildJobId || fix.buildId)))
    )
      return { status: 'expired', reason: 'approval-expired' };
    if (!started) {
      const age = this.now() - Date.parse(issue.evidenceAt);
      if (issue.evidenceStale || !Number.isFinite(age) || age < -300000 || age >= day)
        return { status: 'failed', reason: 'evidence-stale' };
    }
    const previousJobRunning = this.history(live).some(
      (other) =>
        other.id !== fix.id &&
        [other.buildJobId, other.publishJobId]
          .filter(Boolean)
          .some((id) => ['queued', 'running'].includes(this.store.get('job', id, live.id)?.status)),
    );
    if (previousJobRunning)
      return {
        status: 'waiting',
        reason: 'Another fix job for this customer needs to finish first.',
      };
    const publication = this.store.get('publication', fix.publicationId, live.id);
    if (
      !publication ||
      publication.deletedAt ||
      publication.appId !== fix.appId ||
      publication.recipeId !== fix.recipeId ||
      publication.version !== fix.plan.version ||
      (publication.directoryId && publication.directoryId !== fix.directoryId)
    )
      return { status: 'failed', reason: 'publication-changed' };
    if (!fix.publishJobId && publication.buildId !== fix.plan.publishedBuildId)
      return { status: 'failed', reason: 'published-build-changed' };
    const publishFinished =
      fix.publishJobId &&
      ['succeeded', 'recovered'].includes(this.store.get('job', fix.publishJobId, live.id)?.status);
    if (publishFinished) return { status: null, reason: null, issue, settings };
    if (fix.autoApproved) {
      if (
        this.runningAppNoticeHold(
          live,
          this.store.get('recipe', fix.recipeId, live.id),
          this.store.get('build', publication.buildId, live.id),
        )
      )
        return { status: 'proposed', reason: runningAppNoticeReason };
      const policy = this.publishingPolicy(live, fix.recipeId, publication);
      if (!['current', 'rings'].includes(policy.mode))
        return { status: 'failed', reason: 'policy-requires-approval' };
      if (policy.paused) return { status: 'waiting', reason: 'updates-paused' };
      if (!policy.targetInScope) return { status: 'proposed', reason: outsideScope };
      if (issue.fixIneffective) return { status: 'failed', reason: 'fix-ineffective' };
      if (
        this.fixes(live).some(
          (other) =>
            other.status === 'applied' &&
            other.appId === fix.appId &&
            other.issueFingerprint === fix.issueFingerprint &&
            this.now() - Date.parse(other.appliedAt) < 7 * day,
        )
      )
        return { status: 'failed', reason: 'recent-fix-applied' };
    }
    if (live.connectionStatus !== 'connected')
      return { status: 'waiting', reason: 'customer-disconnected' };
    const blocked = this.blocked(
      live,
      publication,
      stage === 'publishing' ? fix.publishJobId : fix.buildJobId,
      fix,
    );
    if (blocked) return { status: 'waiting', reason: blocked };
    if (!fix.publishJobId) {
      if (!this.store.get('recipe', fix.recipeId, live.id))
        return { status: 'failed', reason: 'recipe-unavailable' };
      const preview = this.packageRevisions.rebuildPreview(live, fix.recipeId);
      if (
        preview.version !== fix.plan.version ||
        preview.requiresDiscovery ||
        preview.revision !== fix.plan.rebuildRevision
      )
        return { status: 'failed', reason: 'package-inputs-changed' };
    }
    return { status: null, reason: null, issue, settings };
  }
  /** Read-only scheduler hold; the revision service still owns the job and all writes. */
  publishJobBlocked(job) {
    if (
      job.kind !== 'publish' ||
      job.status !== 'queued' ||
      !job.payload?.replacement ||
      job.replacementRecovery?.verificationOnly
    )
      return false;
    const fix = this.store
      .all('updateHealthFix', job.tenantId)
      .find((fix) => fix.requestId === job.payload.replacement.requestId);
    if (!fix || !activeFixStatuses.includes(fix.status)) return false;
    if (fix.status === 'proposed') return true;
    const tenant = this.store.get('tenant', job.tenantId);
    if (!tenant) return false;
    return ['waiting', 'proposed'].includes(
      this.executionGuard(tenant, { ...fix, publishJobId: job.id }, 'publishing').status,
    );
  }
  /** The existing package guard calls this again on each content activation attempt. */
  assertPublishingAllowed(tenantId, appId, recipeId, exceptJob = undefined, requester = undefined) {
    for (const fix of this.history({
      id: tenantId,
      directoryId: this.store.get('tenant', tenantId)?.directoryId,
    })) {
      if (!fix.publishRevision || fix.appId !== appId || fix.recipeId !== recipeId) continue;
      const job = this.queuedPublish({ id: tenantId }, fix);
      if (exceptJob ? job?.id !== exceptJob : requester && fix.id !== requester.id) continue;
      if (job && !['queued', 'running'].includes(job.status)) continue;
      if (!job && !activeFixStatuses.includes(fix.status)) continue;
      if (!activeFixStatuses.includes(fix.status)) fail('This fix is no longer active.');
      if (fix.status === 'proposed')
        fail('This fix needs an operator decision before publication.');
      const tenant = this.store.get('tenant', tenantId);
      if (!tenant?.directoryId || tenant.directoryId !== fix.directoryId)
        stopPublishing('directory-changed');
      const issue = this.issue(tenant, fix.issueId);
      if (
        !issue ||
        issue.status !== 'open' ||
        issue.fingerprint !== fix.issueFingerprint ||
        !sameIncident(fix, issue)
      )
        stopPublishing('issue-changed');
      // Checked again on every activation attempt: a queued fix must not replace content that
      // the reviewed refresh path owns.
      if (this.worker.contentRefreshPolicy?.issueNeedsRefresh(tenant, issue))
        stopPublishing('published-detection-behind');
      if (this.approvalExpired(fix)) stopPublishing('approval-expired');
      if (!job && !fix.buildJobId) {
        const settings = effectiveUpdateHealthSettings(this.store, tenant);
        if (settings.fixWorkflow === 'off') stopPublishing('workflow-off');
        if (fix.autoApproved && settings.fixWorkflow !== fixWorkflowValues.autoApply)
          stopPublishing('workflow-requires-approval');
      }
      if (fix.autoApproved) {
        const publication = this.store.get('publication', fix.publicationId, tenantId);
        if (
          this.runningAppNoticeHold(
            tenant,
            this.store.get('recipe', recipeId, tenantId),
            publication?.buildId ? this.store.get('build', publication.buildId, tenantId) : null,
          )
        )
          fail(runningAppNoticeReason);
        const policy = this.publishingPolicy(
          tenant,
          recipeId,
          this.store.get('publication', fix.publicationId, tenantId),
        );
        if (!['current', 'rings'].includes(policy.mode)) stopPublishing('policy-requires-approval');
        if (policy.paused) stopPublishing('updates-paused');
        if (!policy.targetInScope) fail(outsideScope);
        if (issue.fixIneffective) stopPublishing('fix-ineffective');
      }
      const preview = this.packageRevisions.rebuildPreview(tenant, recipeId);
      const build = this.store.get('build', fix.buildId, tenantId);
      const latest =
        preview.previousBuildId && this.store.get('build', preview.previousBuildId, tenantId);
      if (
        !build?.buildKey ||
        !preview.current ||
        preview.requiresDiscovery ||
        preview.version !== fix.plan.version ||
        preview.revision !== fix.plan.rebuildRevision ||
        latest?.buildKey !== build.buildKey
      )
        stopPublishing('package-inputs-changed');
    }
  }
  queuedPublish(tenant, fix) {
    const job = this.store
      .all('job', tenant.id)
      .find((job) => job.payload?.replacement?.requestId === fix.requestId);
    if (!job) return null;
    const replacement = job.payload.replacement;
    if (
      job.kind !== 'publish' ||
      job.payload.buildId !== fix.buildId ||
      replacement.publicationId !== fix.publicationId ||
      replacement.directoryId !== fix.directoryId ||
      replacement.reviewRevision !== fix.publishRevision
    )
      fail('Fix request refers to a different publication review.');
    return job;
  }
  replacementFix(tenant, job) {
    const fix = this.fixes(tenant).find(
      (fix) => fix.publishJobId === job.id || fix.requestId === job.payload.replacement.requestId,
    );
    if (fix && this.queuedPublish(tenant, fix)?.id !== job.id)
      fail('Fix request refers to a different publication review.');
    return fix;
  }
  /** @returns {{stop?: boolean, wait?: Error, fix?: any} | undefined} */
  replacementToRetry(tenant, job) {
    const fix = this.replacementFix(tenant, job);
    if (!fix) return;
    const retryingOwnFailure =
      fix.status === 'failed' && fix.error === (job.error || 'Publish job ' + job.status);
    if (!activeFixStatuses.includes(fix.status) && !retryingOwnFailure) return { stop: true };
    if (fix.status === 'proposed') return { stop: true };
    if (this.approvalExpired(fix)) return { stop: true };
    const guard = this.executionGuard(tenant, { ...fix, publishJobId: job.id }, 'publishing');
    if (guard.status === 'waiting')
      return { wait: Object.assign(Error(guard.reason), { code: 'DELIVERY_DEFERRED' }) };
    return guard.status ? { stop: true } : { fix };
  }
  resumeReplacement(fix, jobId) {
    this.save(
      fix,
      {
        status: 'publishing',
        publishJobId: jobId,
        error: null,
        blockedReason: null,
        resumeStatus: undefined,
        finishedAt: undefined,
      },
      'scheduler',
      'publish-retry',
    );
  }
  publicationCancelled(tenant, job, reason) {
    const fix = this.replacementFix(tenant, job);
    if (!fix || (!activeFixStatuses.includes(fix.status) && fix.status !== 'failed')) return;
    if (fix.status === 'proposed' && !['superseded', 'directory-unavailable'].includes(reason)) {
      this.save(
        fix,
        { requestId: randomUUID(), publishRevision: undefined, publishJobId: undefined },
        'scheduler',
        'publish.review.required',
      );
      return;
    }
    const status = reason === 'superseded' ? 'superseded' : 'failed';
    this.save(
      fix,
      {
        status,
        publishJobId: job.id,
        finishedAt: job.finishedAt,
        resumeStatus: undefined,
        error: status === 'failed' ? job.error : null,
        blockedReason: status === 'superseded' ? job.error : null,
      },
      'scheduler',
      status,
    );
  }
  /** Called inside package-revision finalisation, including recovery of terminal fixes. */
  publicationApplied(tenant, job) {
    const fix = this.fixes(tenant).find(
      (fix) => fix.requestId === job.payload.replacement.requestId,
    );
    if (!fix) return;
    if (this.queuedPublish(tenant, fix)?.id !== job.id)
      fail('Fix request refers to a different publication review.');
    if (job.result?.buildId !== fix.buildId || job.result?.publicationId !== fix.publicationId)
      fail('Fix result refers to a different publication review.');
    return this.recordApplied(tenant, fix, job);
  }
  recordApplied(tenant, fix, job) {
    if (fix.status === 'applied') return fix;
    this.directory(tenant);
    const at = job.finishedAt || new Date(this.now()).toISOString();
    const issue = this.issue(tenant, fix.issueId);
    if (issue && issue.fingerprint === fix.issueFingerprint && sameIncident(fix, issue))
      this.putIssue({
        ...issue,
        fixAppliedAt: at,
        fixId: fix.id,
        fixIneffective: false,
        resolvedAfterFix: false,
      });
    return this.save(
      fix,
      {
        status: 'applied',
        publishJobId: job.id,
        appliedAt: at,
        finishedAt: at,
        error: null,
        blockedReason: null,
        resumeStatus: undefined,
      },
      fix.autoApproved ? 'scheduler' : fix.approvedBy || 'operator',
      'applied',
    );
  }
  /** The fix's own publish job when it succeeded: the fix is then applied, whatever happens next. */
  succeededPublish(tenant, fix) {
    if (!activeFixStatuses.includes(fix.status) || !fix.publishJobId) return null;
    const job = this.store.get('job', fix.publishJobId, tenant.id);
    return ['succeeded', 'recovered'].includes(job?.status) ? job : null;
  }
  settlePublished(tenant, fix) {
    const job = this.succeededPublish(tenant, fix);
    return job && this.store.transaction(() => this.recordApplied(tenant, fix, job));
  }
  /** Settles a fix whose own build or publish job ended, with the same outcome as advance(). */
  endedJob(tenant, fix, stage) {
    if (stage === 'publishing') {
      const job = fix.publishJobId && this.store.get('job', fix.publishJobId, tenant.id);
      if (job && ['failed', 'interrupted', 'cancelled'].includes(job.status))
        return this.stop(fix, 'failed', job.error || 'Publish job ' + job.status, true);
    }
    if (stage === 'building' && !fix.buildId) {
      const job = fix.buildJobId && this.store.get('job', fix.buildJobId, tenant.id);
      if (job && ['failed', 'interrupted', 'cancelled', 'recovered'].includes(job.status))
        return this.stop(fix, 'failed', job.error || 'Build job ' + job.status);
    }
    return null;
  }
  async advance(tenant, fix) {
    if (Date.parse(fix.preQueueRetryAt) > this.now()) return fix;
    // A durable job can exist after queue accepted the request but its response was lost.
    if (fix.publishRevision && !fix.publishJobId) {
      const pending = this.queuedPublish(tenant, fix);
      if (pending)
        fix = this.transition(
          fix,
          { status: 'publishing', publishJobId: pending.id, blockedReason: null },
          'publishing',
        );
    }
    // Its own publish succeeded: applied, before any expiry, wait or other fix is considered.
    const published = this.settlePublished(tenant, fix);
    if (published) return published;
    const stage = fix.status === 'waiting' ? fix.resumeStatus : fix.status;
    const guard = this.executionGuard(tenant, fix, stage);
    if (guard.status === 'waiting') {
      // A fix whose own job already ended settles now, as below; it never waits for anyone.
      const ended = this.endedJob(tenant, fix, stage);
      if (ended) return ended;
      return this.waiting(fix, stage, guard.reason);
    }
    if (guard.status === 'proposed') return this.withdrawApproval(fix, guard.reason);
    if (guard.status) return this.stop(fix, guard.status, guard.reason);
    if (!fix.buildJobId && !fix.publishJobId && fix.evidenceAt !== guard.issue.evidenceAt)
      fix = this.transition(fix, { evidenceAt: guard.issue.evidenceAt }, 'evidence.checked');
    const settingsRevision = {
      customer: guard.settings.revision,
      platform: guard.settings.platformRevision,
    };
    if (revisionHash(settingsRevision) !== revisionHash(fix.settingsRevision))
      fix = this.transition(fix, { settingsRevision }, 'settings.checked');
    if (fix.status === 'waiting' && !fix.preQueueRetryAt)
      fix = this.transition(
        fix,
        {
          status: stage,
          resumeStatus: undefined,
          blockedReason: null,
          preQueueRetryAt: undefined,
        },
        'resumed',
      );
    const actor = fix.autoApproved ? 'scheduler' : fix.approvedBy;
    if (stage === 'publishing') {
      const job = this.store.get('job', fix.publishJobId, tenant.id);
      if (!job) return this.stop(fix, 'failed', 'publish-job-unavailable');
      if (['succeeded', 'recovered'].includes(job.status)) {
        return this.store.transaction(() => this.recordApplied(tenant, fix, job));
      }
      if (['failed', 'interrupted', 'cancelled'].includes(job.status))
        return this.stop(fix, 'failed', job.error || 'Publish job ' + job.status, true);
      return fix;
    }
    if (stage === 'building' && !fix.buildId) {
      const job = this.store.get('job', fix.buildJobId, tenant.id);
      if (!job) return this.stop(fix, 'failed', 'build-job-unavailable');
      if (['failed', 'interrupted', 'cancelled', 'recovered'].includes(job.status))
        return this.stop(fix, 'failed', job.error || 'Build job ' + job.status);
      if (job.status !== 'succeeded') return fix;
      const build = job.result?.buildId && this.store.get('build', job.result.buildId, tenant.id);
      if (!build || build.recipeId !== fix.recipeId || build.release?.version !== fix.plan.version)
        return this.stop(fix, 'failed', 'build-result-unavailable');
      if (build.buildKey === fix.plan.publishedBuildKey)
        return this.stop(fix, 'failed', 'rebuild-produced-no-change');
      return this.transition(fix, { buildId: build.id }, 'built', actor);
    }
    if (stage === 'approved' && fix.plan.steps.includes('rebuild')) {
      const eligibility = this.eligibility(tenant, guard.issue);
      if (!eligibility.eligible || revisionHash(eligibility.plan) !== revisionHash(fix.plan))
        return this.stop(fix, 'failed', eligibility.reason || 'package-plan-changed');
      // Rebuild queues synchronously: the job, fix transition and audits commit together.
      return this.store.transaction(() => {
        this.directory(tenant);
        const preview = this.packageRevisions.rebuildPreview(tenant, fix.recipeId);
        if (preview.revision !== fix.plan.rebuildRevision)
          fail('Package inputs changed before rebuilding.');
        const job = this.packageRevisions.rebuild(
          tenant,
          fix.recipeId,
          { revision: preview.revision },
          actor,
          fix.autoApproved ? 'automatic' : 'operator',
        );
        return this.save(
          fix,
          { status: 'building', buildJobId: job.id, blockedReason: null },
          actor,
          'building',
        );
      });
    }
    if (!fix.buildId)
      fix = this.transition(fix, { buildId: fix.plan.buildId }, 'build.selected', actor);
    const build = fix.buildId && this.store.get('build', fix.buildId, tenant.id);
    const rebuildPreview = this.packageRevisions.rebuildPreview(tenant, fix.recipeId);
    const latest =
      rebuildPreview.previousBuildId &&
      this.store.get('build', rebuildPreview.previousBuildId, tenant.id);
    if (
      !build?.buildKey ||
      build.recipeId !== fix.recipeId ||
      build.release?.version !== fix.plan.version ||
      !rebuildPreview.current ||
      latest?.buildKey !== build.buildKey
    )
      return this.stop(fix, 'failed', 'package-inputs-changed');
    if (build.buildKey === fix.plan.publishedBuildKey)
      return this.stop(fix, 'failed', 'rebuild-produced-no-change');
    const preview = await this.packageRevisions.preview(
      tenant,
      fix.buildId,
      fix.publicationId,
      fix,
    );
    // The asynchronous review may outlive an operator decision or directory/settings change.
    const after = this.executionGuard(tenant, fix, stage);
    if (after.status === 'waiting') return this.waiting(fix, stage, after.reason);
    if (after.status === 'proposed') return this.withdrawApproval(fix, after.reason);
    if (after.status) return this.stop(fix, after.status, after.reason);
    const fresh = this.store.get('updateHealthFix', fix.id, tenant.id);
    if (fresh.revision !== fix.revision) return fresh;
    const checkedRevision = {
      customer: after.settings.revision,
      platform: after.settings.platformRevision,
    };
    if (revisionHash(checkedRevision) !== revisionHash(fix.settingsRevision))
      fix = this.transition(fix, { settingsRevision: checkedRevision }, 'settings.checked');
    if (fix.publishRevision && fix.publishRevision !== preview.revision)
      return this.stop(fix, 'failed', 'publication-review-changed');
    if (!fix.publishRevision)
      fix = this.transition(fix, { publishRevision: preview.revision }, 'publish.reviewed', actor);
    const job = await this.packageRevisions.queue(
      tenant,
      fix.buildId,
      {
        publicationId: fix.publicationId,
        revision: fix.publishRevision,
        requestId: fix.requestId,
      },
      actor,
      fix.autoApproved ? 'automatic' : 'operator',
      fix,
    );
    return this.transition(
      fix,
      {
        status: 'publishing',
        publishJobId: job.id,
        blockedReason: null,
        preQueueRetryAt: undefined,
        resumeStatus: undefined,
      },
      'publishing',
      actor,
    );
  }
  measure(tenant) {
    for (const issue of this.issues(tenant)) {
      // Cheap, idempotent recovery of recurrence records already written by 0.41.0.
      if (issue.status === 'open' && issue.resolvedAfterFix && issue.fixId) {
        this.store.transaction(() => {
          this.directory(tenant);
          this.putIssue({
            ...issue,
            ...renewIncident(
              this.store,
              issue,
              issue.statusChangedAt || new Date(this.now()).toISOString(),
            ),
          });
        });
        continue;
      }
      if (!issue.fixAppliedAt || !issue.fixId) continue;
      const fix = this.store.get('updateHealthFix', issue.fixId, tenant.id);
      if (
        !fix ||
        fix.directoryId !== tenant.directoryId ||
        fix.status !== 'applied' ||
        fix.issueFingerprint !== issue.fingerprint ||
        !sameIncident(fix, issue)
      )
        continue;
      const resolved =
        issue.status === 'resolved' &&
        issue.resolutionReason === 'recovered' &&
        Date.parse(issue.resolvedAt) >= Date.parse(issue.fixAppliedAt);
      const ineffective =
        issue.status === 'open' && this.now() - Date.parse(issue.fixAppliedAt) >= 7 * day;
      if ((resolved && !issue.resolvedAfterFix) || (ineffective && !issue.fixIneffective))
        this.store.transaction(() => {
          this.directory(tenant);
          const current = this.store.get('updateHealthIssue', issue.id, tenant.id);
          if (current.fingerprint !== issue.fingerprint || current.status !== issue.status) return;
          this.putIssue({
            ...current,
            ...(resolved ? { resolvedAfterFix: true } : { fixIneffective: true }),
          });
          this.save(
            fix,
            {
              measurement: {
                outcome: resolved ? 'resolved-after-fix' : 'ineffective',
                observedAt: resolved ? issue.resolvedAt : new Date(this.now()).toISOString(),
                issueIncidentId: issue.incidentId,
                issueFingerprint: issue.fingerprint,
              },
            },
            'scheduler',
            resolved ? 'resolved' : 'ineffective',
          );
        });
    }
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    const auditError = (tenantId, error) => {
      try {
        this.store.audit('scheduler', tenantId, 'updateHealth.fix.tick.failed', {
          message: String(error.message || error).slice(0, 2000),
        });
      } catch {
        /* Store may close during shutdown. */
      }
    };
    let proposals = 0;
    try {
      for (const tenant of this.store.all('tenant')) {
        try {
          this.cycle = null;
          for (const fix of this.history(tenant).filter((fix) =>
            activeFixStatuses.includes(fix.status),
          )) {
            const issue = fix.directoryId === tenant.directoryId && this.issue(tenant, fix.issueId);
            const end =
              fix.directoryId !== tenant.directoryId
                ? ['failed', 'directory-changed']
                : !issue ||
                    issue.status !== 'open' ||
                    issue.fingerprint !== fix.issueFingerprint ||
                    !sameIncident(fix, issue)
                  ? ['superseded', 'issue-changed']
                  : fix.status === 'proposed' && this.approvalExpired(fix)
                    ? ['expired', 'proposal-expired']
                    : fix.status === 'proposed' &&
                        effectiveUpdateHealthSettings(this.store, tenant).fixWorkflow === 'off'
                      ? ['cancelled', 'workflow-off']
                      : null;
            // A fix whose own publish succeeded is applied, never ended otherwise. Here only when
            // it would end or advance() never sees it; advance() records the rest, one per tick.
            if ((end || fix.status === 'proposed') && this.settlePublished(tenant, fix)) continue;
            if (end) this.stop(fix, end[0], end[1]);
          }
          if (!tenant.directoryId) continue;
          this.measure(tenant);
          const settings = effectiveUpdateHealthSettings(this.store, tenant);
          if (
            tenant.connectionStatus === 'connected' &&
            (settings.fixWorkflow === fixWorkflowValues.approveFirst ||
              settings.fixWorkflow === fixWorkflowValues.autoApply)
          )
            for (const issue of this.issues(tenant)) {
              if (proposals >= 3) break;
              if (issue.status !== 'open') continue;
              // Do not silently retry rejected or failed plans for the same evidence.
              const latest = this.latest(tenant, issue);
              if (this.resumeNoticeHeld(tenant, issue, latest)) {
                proposals++;
                continue;
              }
              if (
                issue.status !== 'open' ||
                (latest && latest.issueFingerprint === issue.fingerprint) ||
                !this.eligibility(tenant, issue).eligible ||
                // The plan depends on the package that this build makes.
                this.store
                  .jobOverviewsForRecipe(tenant.id, issue.recipeId)
                  .some((job) => job.kind === 'build' && !isFinishedJob(job))
              )
                continue;
              this.propose(tenant, issue.id, 'scheduler');
              proposals++;
            }
          const fixes = this.fixes(tenant)
            .filter((fix) => ['approved', 'waiting', 'building', 'publishing'].includes(fix.status))
            .sort(
              (a, b) =>
                Number(!!(b.buildJobId || b.publishJobId || b.status === 'waiting')) -
                  Number(!!(a.buildJobId || a.publishJobId || a.status === 'waiting')) ||
                a.approvedAt.localeCompare(b.approvedAt) ||
                a.createdAt.localeCompare(b.createdAt) ||
                a.id.localeCompare(b.id),
            );
          // The execution guard still permits only one queued or running fix job per customer.
          for (const fix of fixes) {
            try {
              if ((await this.advance(tenant, fix)).status === 'waiting') continue;
            } catch (error) {
              const current = this.store.get('updateHealthFix', fix.id, tenant.id);
              if (!current || !activeFixStatuses.includes(current.status)) continue;
              const queued = current.publishRevision && this.queuedPublish(tenant, current);
              if (queued)
                this.transition(
                  current,
                  { status: 'publishing', publishJobId: queued.id, blockedReason: null },
                  'publishing',
                );
              else {
                if (isDeliveryDeferred(error) || transientDeliveryError(error)) {
                  const waiting = {
                    status: 'waiting',
                    resumeStatus:
                      current.status === 'waiting' ? current.resumeStatus : current.status,
                    blockedReason: String(error.message || error).slice(0, 1000),
                    preQueueRetryAt: new Date(this.now() + 60_000).toISOString(),
                  };
                  if (current.status === 'waiting' && current.preQueueRetryAt)
                    this.store.put('updateHealthFix', { ...current, ...waiting });
                  else this.transition(current, waiting, 'waiting');
                  continue;
                }
                auditError(tenant.id, error);
                const publication = this.store.get('publication', current.publicationId, tenant.id);
                const blocked =
                  publication && this.blocked(tenant, publication, current.buildJobId);
                if (blocked) {
                  this.waiting(
                    current,
                    current.status === 'waiting' ? current.resumeStatus : current.status,
                    blocked,
                  );
                  continue;
                }
                this.stop(current, 'failed', String(error.message || error).slice(0, 2000));
              }
            }
            break;
          }
        } catch (error) {
          auditError(tenant.id, error);
        }
      }
    } catch (error) {
      auditError('', error);
    } finally {
      this.cycle = null;
      this.busy = false;
    }
  }
}

export function registerUpdateHealthFixes(scoped, { updateHealthFixes }) {
  const operator = (req, res, next) =>
    ['admin', 'operator'].includes(req.user.role)
      ? next()
      : res.status(403).json({ error: 'Only operators and administrators can decide fixes' });
  scoped.post('/update-health/issues/:id/fixes', operator, (req, res) =>
    res
      .status(201)
      .json(
        updateHealthFixes.propose(
          req.tenant,
          req.params.id,
          req.user.id,
          decisionSchema.parse(req.body),
        ),
      ),
  );
  for (const action of ['approve', 'reject', 'cancel'])
    scoped.post('/update-health/fixes/:id/' + action, operator, (req, res) =>
      res.json(
        updateHealthFixes.present(
          updateHealthFixes[action](req.tenant, req.params.id, req.user.id, req.body),
        ),
      ),
    );
}
