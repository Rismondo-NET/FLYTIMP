import { runningAppBuildPayload } from './running-app-settings.js';
import { isAssignmentSweep } from './assignment-sweep-selection.js';
import {
  assertUserInstallDestinations,
  buildContext,
  bindingContext,
  effectiveContext,
  assertLiveContext,
  liveContext,
  contextError,
} from './installation-context.js';
import { createHash, randomUUID } from 'node:crypto';
import { revisionHash } from './revision-hash.js';
import { readWin32Requirements } from './install-requirements.js';
import {
  confirmPublishedScripts,
  detectionRuleDigest,
  exactStagedPatch,
} from './publication-scripts.js';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { effectiveSettings } from './profiles.js';
import { queueOwnJob } from './job-cancel.js';
import { isCurrentBuild, recipeIdentity, validArtifact } from './reuse.js';
import { compareVersions, discoveryKey, uuid } from './domain.js';
import {
  applyInstallerRule,
  assertReplacementPackageFormat,
  bindBuildPackageFormat,
  packageFormatChangedCode,
} from './catalogue.js';
import { assertJobOrigin } from './job-origin.js';
import { assertIntuneWrite, deliveryLineKey } from './write-gate.js';
import { uploadConnectionUnavailable } from './upload-state.js';
import { deferredDelivery } from './delivery-outcome.js';
import { definitiveWriteRejection } from './graph.js';
import {
  applicationLockConflict,
  blocksLifecycle,
  currentLifecycleRequester,
  lifecycleJobHasWritten,
  lifecycleRequesterKeys,
  lifecycleJobWriting,
  lifecycleConflict,
  pendingReplacementMessage,
  replacementPendingCode,
  rolloutHasWritten,
  rolloutLifecycleOrder,
  rolloutWaitDetails,
  waitNamesRequester,
} from './lifecycle-conflicts.js';
import {
  activationVerificationDeadline,
  activationVerificationStartedAt,
  activationVerificationPending,
  verificationConfirmationMs,
  PackageRevisionRecovery,
} from './package-revision-recovery.js';

const beta = 'https://graph.microsoft.com/beta/deviceAppManagement/mobileApps';
export { revisionHash };
export const liveVersionMismatchCode = 'LIVE_VERSION_MISMATCH';
const fail = (message, code) => {
  throw Object.assign(Error(message), { status: 409, ...(code ? { code } : {}) });
};
const terminal = ['succeeded', 'recovered', 'cancelled'];
const differentContent = {
  reason: 'different-content',
  message:
    'Intune shows different content than this update staged. Review the current publication before replacing it again.',
};
const differentFields = {
  reason: 'different-fields',
  message: "Intune shows this package's content, but some package fields differ from the update.",
};
const invalidIdentity = {
  reason: 'identity-unverified',
  message:
    'Intune shows the staged content, but its reviewed package identity cannot be verified. The previous publication binding was kept.',
  notice: true,
};
const reviewUnavailable = {
  reason: 'review-unavailable',
  message:
    "Intune shows this package's content, but its saved publication review could not be verified.",
};
const missingApp = {
  reason: 'app-missing',
  message: 'The Intune app no longer exists.',
};
const operatorCancel = {
  reason: 'operator-cancelled',
  message: 'The operator cancelled the package update.',
};
const owned = [
  'displayVersion',
  'committedContentVersion',
  'fileName',
  'setupFilePath',
  'installCommandLine',
  'uninstallCommandLine',
  'activeInstallScript',
  'activeUninstallScript',
  'detectionRules',
  'requirementRules',
  'allowedArchitectures',
  'applicableArchitectures',
  'minimumSupportedWindowsRelease',
  'installExperience',
  'returnCodes',
  'allowAvailableUninstall',
  'largeIcon',
];
const fields = (app) => Object.fromEntries(owned.map((k) => [k, app[k] ?? null]));
const comparisonField = (rule, key) =>
  key === 'detectionValue' && rule?.detectionType === 'boolean' && typeof rule[key] === 'string'
    ? rule[key].trim().toLowerCase()
    : rule?.[key];
const includes = (actual, wanted, key) => {
  if (['allowedArchitectures', 'applicableArchitectures'].includes(key)) {
    const flags = (v) =>
      String(v || '')
        .split(',')
        .map((s) => s.trim())
        .sort()
        .join(',');
    return flags(actual) === flags(wanted);
  }
  if (key === '@odata.type')
    return String(actual || '').replace(/^#/, '') === String(wanted || '').replace(/^#/, '');
  if (key === 'returnCodes' && Array.isArray(actual))
    actual = actual.slice().sort((a, b) => a.returnCode - b.returnCode);
  if (key === 'returnCodes' && Array.isArray(wanted))
    wanted = wanted.slice().sort((a, b) => a.returnCode - b.returnCode);
  return Array.isArray(wanted)
    ? Array.isArray(actual) &&
        actual.length === wanted.length &&
        wanted.every((v, i) => includes(actual[i], v))
    : wanted && typeof wanted === 'object'
      ? Object.keys(wanted).every((k) =>
          includes(comparisonField(actual, k), comparisonField(wanted, k), k),
        )
      : actual === wanted;
};
const requirementRevision = (rules) =>
  revisionHash(
    rules
      .map((r) =>
        revisionHash(
          r.detectionType === 'boolean'
            ? { ...r, detectionValue: comparisonField(r, 'detectionValue') }
            : r,
        ),
      )
      .sort(),
  );

// Only replace the applicability script supplied by the previous package. Other requirements
// belong to this Intune app and still constrain the same assignments after a refresh.
function retainedUpdateRequirements(app, newRule, previousBuild) {
  const rules = readWin32Requirements(app);
  const candidates = rules.filter(
    (rule) =>
      rule['@odata.type'] === newRule['@odata.type'] && rule.displayName === newRule.displayName,
  );
  if (!candidates.length) return rules;
  const previous = candidates.filter((rule) => {
    if (includes(rule, newRule)) return true;
    const encoded = rule.scriptContent.replace(/\s/g, '');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) return false;
    const scriptHash = createHash('sha256').update(bytes).digest('hex');
    return (
      scriptHash === previousBuild?.requirementSha256?.toLowerCase() &&
      includes(rule, {
        ...newRule,
        enforceSignatureCheck: !!previousBuild.codeSigning?.enabled,
        scriptContent: rule.scriptContent,
      })
    );
  });
  if (previous.length !== 1)
    fail(
      'The existing update applicability requirement differs from the recorded package or is ambiguous. Review the app requirements before refreshing its content.',
    );
  return rules.filter((rule) => rule !== previous[0]);
}

const normalizeCompared = (actual, wanted, key) => {
  if (['allowedArchitectures', 'applicableArchitectures'].includes(key))
    return String(actual || '')
      .split(',')
      .map((s) => s.trim())
      .sort()
      .join(',');
  if (key === '@odata.type') return String(actual || '').replace(/^#/, '');
  if (key === 'returnCodes' && Array.isArray(actual))
    actual = actual.slice().sort((a, b) => (a?.returnCode ?? 0) - (b?.returnCode ?? 0));
  if (key === 'returnCodes' && Array.isArray(wanted))
    wanted = wanted.slice().sort((a, b) => (a?.returnCode ?? 0) - (b?.returnCode ?? 0));
  if (Array.isArray(wanted))
    return Array.isArray(actual)
      ? actual.map((v, i) =>
          i < wanted.length
            ? normalizeCompared(v, wanted[i])
            : v === undefined
              ? { undefined: true }
              : v,
        )
      : { mismatchedType: true, value: actual ?? null };
  if (wanted && typeof wanted === 'object')
    return actual && typeof actual === 'object' && !Array.isArray(actual)
      ? Object.fromEntries(
          Object.keys(wanted)
            .sort()
            .map((k) => [
              k,
              normalizeCompared(comparisonField(actual, k), comparisonField(wanted, k), k),
            ]),
        )
      : { mismatchedType: true, value: actual ?? null };
  return actual === undefined ? { undefined: true } : actual;
};
const verifiedFieldsDigest = (remote, staged) =>
  revisionHash({
    displayVersion: remote?.displayVersion ?? null,
    publishingState: remote?.publishingState ?? null,
    installContext: liveContext(remote),
    committedContentVersion: remote?.committedContentVersion ?? null,
    patch: staged?.patch ? normalizeCompared(remote, staged.patch) : null,
  });

export class PackageRevisions {
  constructor(store, worker) {
    this.store = store;
    this.worker = worker;
    this.graph = worker.graph;
    this.now = worker.now || store.now;
    this.running = new Set();
    this.cancelling = new Map();
    this.recovery = new PackageRevisionRecovery(this);
  }
  find(kind, id, tenantId) {
    const value = this.store.get(kind, id, tenantId);
    if (!value) throw Object.assign(Error('Record not found in this customer.'), { status: 404 });
    return value;
  }
  /**
   * The release a rebuild builds: the latest discovery, or, when a published version is named,
   * the release retained by that version's own build (so a stale older publication can be
   * refreshed with a package of its own version rather than the newest one).
   */
  rebuildRelease(tenant, recipeId, recipe, version) {
    const latest = this.store.get('release', tenant.id + ':' + recipeId, tenant.id);
    const bind = (release) =>
      bindBuildPackageFormat(this.store, tenant.id, { recipeId, recipe, release }).release;
    if (!version || version === latest?.version)
      return { release: bind(applyInstallerRule(recipe, latest)), retained: false };
    const retained = this.store
      .all('build', tenant.id)
      .filter((b) => b.recipeId === recipeId && b.release?.version === version)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (!retained?.release)
      fail(
        'No retained package exists for version ' +
          version +
          '. Publish the current version instead.',
      );
    if (retained.release.discoveryKey !== discoveryKey(recipe))
      fail(
        'The application source settings changed after version ' +
          version +
          ' was built. Publish the current version instead.',
      );
    return {
      release: bind(
        applyInstallerRule(recipe, structuredClone(retained.release), retained.installerSha256),
      ),
      retained: true,
    };
  }
  /**
   * @param {any} tenant
   * @param {string} recipeId
   * @param {{ version?: string }} [options]
   */
  rebuildPreview(tenant, recipeId, { version } = {}) {
    const authored = this.find('recipe', recipeId, tenant.id),
      { recipe, settings } = runningAppBuildPayload(this.store, tenant, {
        recipe: authored,
        settings: effectiveSettings(tenant, authored),
      }),
      { release, retained } = this.rebuildRelease(tenant, recipeId, recipe, version);
    const previous = this.store
      .buildsForRecipe(tenant.id, recipeId)
      .filter((b) => !release?.version || b.release?.version === release.version)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    const changed = [];
    if (previous) {
      for (const key of new Set([
        ...Object.keys(previous.settings || {}),
        ...Object.keys(settings),
      ]))
        if (revisionHash(previous.settings?.[key] ?? null) !== revisionHash(settings[key] ?? null))
          changed.push('Packaging: ' + key);
      for (const key of new Set([...Object.keys(previous.recipe || {}), ...Object.keys(recipe)]))
        if (
          !['id', 'tenantId', 'createdAt', 'updatedAt', 'profileSettings', 'profileName'].includes(
            key,
          ) &&
          revisionHash(previous.recipe?.[key] ?? null) !== revisionHash(recipe[key] ?? null)
        )
          changed.push('Application: ' + key);
    }
    return {
      recipeId,
      version: release?.version || null,
      previousBuildId: previous?.id,
      changed,
      revision: revisionHash(
        runningAppBuildPayload(this.store, tenant, { recipe, settings, release }),
      ),
      hasBuild: !!previous,
      requiresDiscovery: !retained && (!release || release.discoveryKey !== discoveryKey(recipe)),
      current: !!(
        previous &&
        release &&
        isCurrentBuild(
          this.worker.root,
          runningAppBuildPayload(this.store, tenant, { recipe, settings, release }),
          previous,
        )
      ),
    };
  }
  /** @param {import('../types/contracts.js').JobOrigin} origin */
  rebuild(tenant, recipeId, input, actor, origin) {
    assertJobOrigin(origin);
    const data = z
        .object({
          revision: z.string().length(64),
          force: z.boolean().default(false),
          version: z.string().min(1).max(100).optional(),
        })
        .parse(input),
      preview = this.rebuildPreview(tenant, recipeId, { version: data.version });
    if (data.revision !== preview.revision)
      fail('Application settings or release changed. Review the rebuild again.');
    const authored = this.find('recipe', recipeId, tenant.id),
      { recipe, settings } = runningAppBuildPayload(this.store, tenant, {
        recipe: authored,
        settings: effectiveSettings(tenant, authored),
      }),
      { release } = this.rebuildRelease(tenant, recipeId, recipe, data.version);
    assertUserInstallDestinations(this.store, [{ tenantId: tenant.id, recipeId, recipe }]);
    this.store.audit(actor, tenant.id, 'package.rebuild.requested', {
      recipeId,
      version: preview.version,
      force: data.force,
      changed: preview.changed,
    });
    // Capture the reviewed inputs, including when discovery must happen first.
    if (preview.requiresDiscovery)
      return this.worker.queueDiscovery(
        tenant.id,
        recipeId,
        {
          buildAfterDiscovery: true,
          forceBuild: data.force,
          rebuildRevision: revisionHash(
            runningAppBuildPayload(this.store, tenant, { recipe, settings }),
          ),
        },
        origin,
      );
    return this.worker.enqueue(
      'build',
      tenant.id,
      {
        recipeId,
        recipe: authored,
        release,
        settings: effectiveSettings(tenant, authored),
        forceBuild: data.force,
      },
      origin,
    );
  }
  assertAvailable(
    tenantId,
    appId,
    recipeId,
    {
      newPublication = false,
      version = undefined,
      requester = currentLifecycleRequester(),
      updatesOnly = undefined,
      activationOnly = false,
      exceptJob = undefined,
    } = {},
  ) {
    // Ring dispatch uses the existing app guard without supplying a job. Its
    // durable rollout (or parent campaign target) owns the same place in line.
    let requesterRollout;
    if (!requester && appId) {
      requesterRollout = this.store
        .all('rollout', tenantId)
        .find((row) => row.appId === appId && row.recipeId === recipeId && row.status === 'active');
      if (requesterRollout) requester = this.rolloutOrder(requesterRollout);
    }
    // A queued update that has not written and waits for the requester, directly or behind other
    // waiting work, never holds the requester back, so one side of a mutual wait always proceeds.
    const keys = lifecycleRequesterKeys(requester, requesterRollout?.id);
    const waitsForRequester = (j) =>
      !lifecycleJobHasWritten(j) && waitNamesRequester(this.store, tenantId, 'job', j, keys);
    const job = this.store
      .overviews('job', tenantId)
      .find(
        (j) =>
          j.payload?.replacement &&
          j.id !== exceptJob &&
          !waitsForRequester(j) &&
          !terminal.includes(j.status) &&
          (activationVerificationPending(j) ||
            (!activationOnly && !['failed', 'interrupted'].includes(j.status))) &&
          blocksLifecycle(
            requester,
            j.payload.lifecycleOrder || j,
            lifecycleJobWriting(j) || activationVerificationPending(j),
          ) &&
          (appId ? j.payload.replacement.appId === appId : j.payload.recipeId === recipeId) &&
          (!newPublication ||
            updatesOnly === undefined ||
            !!j.payload.updatesOnly === updatesOnly) &&
          !(
            newPublication &&
            version &&
            (activationVerificationPending(j) || (!j.stagedUpdate && !j.uploadAttempted)) &&
            this.replacementPrecedes(j, version)
          ),
      );
    if (job)
      throw lifecycleConflict(
        this.store,
        tenantId,
        replacementPendingCode,
        pendingReplacementMessage,
        {
          job,
          recipeId,
        },
      );
  }
  // A rollout has one place in line: its campaign target's, its creating job's, or its own.
  rolloutOrder(rollout) {
    return rolloutLifecycleOrder(this.store, rollout);
  }
  replacementPrecedes(job, version) {
    const r = job.payload.replacement;
    const reviewed =
      r.version ||
      this.store.get('build', job.payload.buildId, job.tenantId)?.release?.version ||
      this.publicationBinding({ id: job.tenantId }, r.publicationId)?.version;
    return !!reviewed && compareVersions(version, reviewed) > 0;
  }
  publication(tenant, id) {
    const binding = this.publicationBinding(tenant, id);
    if (binding) return binding;
    throw Object.assign(Error('Deployment binding not found in this customer.'), { status: 404 });
  }
  publicationBinding(tenant, id) {
    for (const bindingKind of ['publication', 'deploymentLink']) {
      const record = this.store.get(bindingKind, id, tenant.id);
      if (record) return { ...record, bindingKind };
    }
    return null;
  }
  reviewRevision(tenant, build, publication, remote) {
    return revisionHash({
      remote,
      publication,
      buildKey: build.buildKey,
      packageSha256: build.packageSha256,
      directoryId: tenant.directoryId,
    });
  }
  pair(tenant, buildId, publicationId) {
    const build = this.find('build', buildId, tenant.id),
      publication = this.publication(tenant, publicationId);
    if (publication.bindingKind === 'deploymentLink' && bindingContext(publication) === 'unknown')
      throw contextError(
        'LIVE_CONTEXT_UNKNOWN',
        'This adoption is inventory-only until a matching live context is observed.',
      );
    const old = publication.buildId ? this.find('build', publication.buildId, tenant.id) : null;
    if (!tenant.directoryId) fail('Connect this customer to Intune first.');
    if (publication.deletedAt) fail('This app was removed from Intune.');
    if (publication.recipeId !== build.recipeId)
      fail('This Intune app belongs to another application profile.');
    if (old && recipeIdentity(old.recipe) !== recipeIdentity(build.recipe)) {
      const [own, wanted] = [old.recipe.architecture, build.recipe.architecture],
        apart =
          !own !== !wanted
            ? `The architecture of ${own ? 'the package' : 'this Intune app'} is not recorded.`
            : own && own !== wanted
              ? `This Intune app is ${own} and the package is ${wanted}.`
              : effectiveContext(old.recipe) !== effectiveContext(build.recipe)
                ? 'This Intune app and the package have different installation contexts.'
                : 'This Intune app and the package have different source settings.',
        reason = `${apart} The ${own && wanted && own !== wanted ? wanted + ' ' : ''}package needs its own Intune app, through Deploy to Intune.`;
      throw Object.assign(Error(reason), { status: 409, needsOwnApp: true });
    }
    const recipe = this.store.get('recipe', build.recipeId, tenant.id) || build.recipe;
    assertReplacementPackageFormat(recipe, build, old);
    if ((old?.release.version || publication.version) !== build.release.version)
      fail(
        'Package replacement is for a rebuild of the same application version. Deploy a new version through Deploy to Intune.',
      );
    if (publication.buildId === build.id)
      fail('This publication already uses the selected package.');
    if (this.store.get('appRemoval', tenant.id + ':' + publication.appId))
      fail('This Intune app has been removed or needs removal recovery.');
    return { build, publication };
  }
  async snapshot(tenant, appId, build, publication) {
    uuid.parse(appId);
    const app = await this.graph.request(tenant, `${beta}/${appId}`),
      assignments = await this.graph.list(tenant, `${beta}/${appId}/assignments`);
    if (build) assertLiveContext(app, buildContext(build));
    if (publication) assertLiveContext(app, bindingContext(publication));
    if (build && app.displayVersion !== build.release.version)
      fail(
        'The live application version differs from the reviewed package. Review the current publication again before replacing its content.',
        liveVersionMismatchCode,
      );
    if (
      app['@odata.type'] !== '#microsoft.graph.win32LobApp' ||
      app.publishingState !== 'published' ||
      !app.committedContentVersion
    )
      fail('The Intune app must have fully published content before replacing its package.');
    if (app.activeInstallScript || app.activeUninstallScript)
      fail(
        'This app uses Intune-hosted install or uninstall scripts. Review those scripts in Intune before replacing a command-based package.',
      );
    return {
      app,
      installContext: liveContext(app),
      assignments,
      revision: revisionHash({
        fields: fields(app),
        assignments: assignments.sort((a, b) => String(a.id).localeCompare(String(b.id))),
      }),
    };
  }
  guard(tenant, pub, exceptJob, { verificationOnly = false, requester = undefined } = {}) {
    const ownJob = exceptJob && this.store.get('job', exceptJob, tenant.id);
    requester ??= ownJob?.payload.lifecycleOrder || ownJob || currentLifecycleRequester();
    this.worker.packageRevisionBaseGuard?.(tenant.id, pub.appId, pub.recipeId, undefined, {
      verificationOnly,
      requester,
      exceptJob,
    });
    // Work that has not written and waits for this update, directly or behind other waiting work,
    // never holds it back.
    const keys = lifecycleRequesterKeys(requester, exceptJob);
    const waitsForUpdate = (type, row, written) =>
      !written && waitNamesRequester(this.store, tenant.id, type, row, keys);
    const rollout = this.store.all('rollout', tenant.id).find((r) => {
      const written = rolloutHasWritten(r);
      return (
        r.recipeId === pub.recipeId &&
        ['active', 'paused'].includes(r.status) &&
        blocksLifecycle(requester, this.rolloutOrder(r), r.status === 'paused' || written) &&
        !waitsForUpdate('rollout', r, written)
      );
    });
    const flow = this.store.all('deploymentFlow', tenant.id).find((p) => {
      const flowJob = p.jobId && this.store.get('job', p.jobId, tenant.id);
      return (
        p.recipeId === pub.recipeId &&
        ['active', 'attention'].includes(p.status) &&
        blocksLifecycle(requester, p) &&
        !waitsForUpdate('deploymentFlow', p, !!flowJob && lifecycleJobHasWritten(flowJob))
      );
    });
    if (rollout || flow)
      throw lifecycleConflict(
        this.store,
        tenant.id,
        'PACKAGE_REVISION_ROLLOUT_PENDING',
        'Finish the current deployment or rollout before updating this package.',
        {
          job: flow?.jobId ? this.store.get('job', flow.jobId, tenant.id) : undefined,
          details: rollout ? rolloutWaitDetails(rollout) : { flowId: flow.id, status: flow.status },
        },
      );
    const job = this.store
      .jobOverviewsForRecipe(tenant.id, pub.recipeId)
      .find(
        (j) =>
          j.kind !== 'discover' &&
          !isAssignmentSweep(j) &&
          j.id !== exceptJob &&
          ((['running', 'queued'].includes(j.status) &&
            blocksLifecycle(requester, j.payload.lifecycleOrder || j, lifecycleJobWriting(j)) &&
            !waitsForUpdate('job', j, lifecycleJobHasWritten(j))) ||
            (j.payload.replacement?.appId === pub.appId &&
              !terminal.includes(j.status) &&
              activationVerificationPending(j))),
      );
    if (job)
      throw lifecycleConflict(
        this.store,
        tenant.id,
        'PACKAGE_REVISION_JOB_PENDING',
        'Another task for this application needs to finish first.',
        { job },
      );
  }
  async preview(tenant, buildId, publicationId, requester = undefined) {
    this.worker.assertInstallationContext('publish', tenant.id, { buildId });
    const { build, publication } = this.pair(tenant, buildId, publicationId);
    this.guard(tenant, publication, undefined, { requester });
    this.worker.storage.requireAvailable(build);
    this.worker.readiness.assertPublish(build, { updatesOnly: publication.updatesOnly });
    const snapshot = await this.snapshot(tenant, publication.appId, build, publication);
    return {
      publicationId,
      appId: publication.appId,
      name: snapshot.app.displayName,
      version: build.release.version,
      assignments: snapshot.assignments.map((a) => ({
        id: a.id,
        intent: a.intent,
        target: a.target,
      })),
      revision: this.reviewRevision(tenant, build, publication, snapshot.revision),
    };
  }
  /** @param {import('../types/contracts.js').JobOrigin} origin */
  async queue(tenant, buildId, input, actor, origin, requester = undefined) {
    assertJobOrigin(origin);
    this.worker.assertInstallationContext('publish', tenant.id, { buildId });
    const data = z
      .object({
        publicationId: z.string().min(1).max(200),
        revision: z.string().length(64),
        requestId: uuid,
      })
      .parse(input);
    const pending = this.store
      .all('job', tenant.id)
      .find((j) => j.payload.replacement?.requestId === data.requestId);
    if (pending) {
      if (
        pending.payload.buildId !== buildId ||
        pending.payload.replacement.publicationId !== data.publicationId ||
        pending.payload.replacement.reviewRevision !== data.revision
      )
        fail('This request was already used for another review.');
      return pending;
    }
    assertUserInstallDestinations(this.store, [{ tenantId: tenant.id, buildId }]);
    const preview = await this.preview(tenant, buildId, data.publicationId, requester);
    if (preview.revision !== data.revision)
      fail('The publication or its assignments changed. Review the update again.');
    const { build, publication } = this.pair(tenant, buildId, data.publicationId),
      snapshot = await this.snapshot(tenant, publication.appId, build, publication);
    if (this.reviewRevision(tenant, build, publication, snapshot.revision) !== data.revision)
      fail('Intune changed during review. Reload the update.');
    this.guard(tenant, publication, undefined, { requester });
    this.worker.contentRefreshRevisions?.assertQueueAllowed(tenant, build, data.requestId);
    const line = deliveryLineKey(build.recipeId, publication.updatesOnly);
    const reviewedPublicationIds = this.store
      .all('publication', tenant.id)
      .filter((entry) => deliveryLineKey(entry.recipeId, entry.updatesOnly) === line)
      .map((entry) => entry.id);
    const job = this.worker.enqueue(
      'publish',
      tenant.id,
      {
        recipeId: build.recipeId,
        directoryId: tenant.directoryId,
        buildId,
        updatesOnly: publication.updatesOnly,
        ...(requester
          ? { lifecycleOrder: { id: requester.id, createdAt: requester.createdAt } }
          : {}),
        publicationKey: randomUUID(),
        replacement: {
          requestId: data.requestId,
          publicationId: publication.id,
          appId: publication.appId,
          oldBuildId: publication.buildId || null,
          oldContentVersion: snapshot.app.committedContentVersion,
          version: build.release.version,
          buildKey: build.buildKey,
          packageSha256: build.packageSha256,
          directoryId: tenant.directoryId,
          remoteRevision: snapshot.revision,
          reviewRevision: data.revision,
          reviewedPublicationIds,
        },
      },
      origin,
    );
    this.store.audit(actor, tenant.id, 'publication.update.requested', {
      jobId: job.id,
      buildId,
      publicationId: publication.id,
      appId: publication.appId,
    });
    return job;
  }
  /** @param {import('../types/contracts.js').JobOrigin} origin */
  retry(tenant, jobId, origin) {
    assertJobOrigin(origin);
    const job = this.find('job', jobId, tenant.id);
    this.worker.assertInstallationContext('publish', tenant.id, job.payload);
    if (
      !job.payload.replacement ||
      job.cancelRequestedAt ||
      !['failed', 'interrupted'].includes(job.status)
    )
      fail('Only a stopped package update can be continued.');
    if (
      job.payload.replacement.directoryId !== tenant.directoryId ||
      this.store.get('tenant', tenant.id)?.directoryId !== tenant.directoryId
    )
      fail('Reconnect the original customer before verifying this update.');
    const verifyingActivation = activationVerificationPending(job);
    const expired = !verifyingActivation && this.recovery.closeReason(job);
    if (expired) {
      this.close(tenant, job, expired);
      fail('This package update is older than 14 days. Review the update again.');
    }
    const verificationObservation = verifyingActivation
      ? job.replacementRecovery?.verificationObservation
      : undefined;
    const firstObservedAt =
      job.activationVerificationFirstObservedAt ||
      (verifyingActivation && Number.isFinite(verificationObservation?.firstAt)
        ? new Date(verificationObservation.firstAt).toISOString()
        : undefined);
    if (!verifyingActivation)
      this.guard(tenant, this.publication(tenant, job.payload.replacement.publicationId), job.id, {
        verificationOnly: !!job.stagedUpdate,
      });
    const fix =
      !verifyingActivation && this.worker.updateHealthFixes?.replacementToRetry(tenant, job);
    if (fix?.wait) throw fix.wait;
    if (fix?.stop) fail('Review the linked update-health fix before continuing.');
    const queued = this.store.put('job', {
      ...job,
      origin,
      activationVerificationStartedAt: activationVerificationStartedAt(job),
      ...(firstObservedAt ? { activationVerificationFirstObservedAt: firstObservedAt } : {}),
      status: 'queued',
      code: undefined,
      error: undefined,
      finishedAt: undefined,
      details: undefined,
      lifecycleWaitStartedAt: undefined,
      lifecycleAttentionStartedAt: undefined,
      lifecycleWaitKey: undefined,
      message: undefined,
      notBefore: undefined,
      replacementFailure: undefined,
      replacementRecovery: verificationObservation ? { verificationObservation } : undefined,
      waitReason: undefined,
    });
    if (fix?.fix) this.worker.updateHealthFixes.resumeReplacement(fix.fix, queued.id);
    return queued;
  }
  stopForReview(tenant, job, recovery, { allowRunning = false } = {}) {
    const allowedStatuses = allowRunning
      ? ['queued', 'running', 'failed', 'interrupted']
      : ['queued', 'failed', 'interrupted'];
    if (
      !job?.payload?.replacement ||
      job.cancelRequestedAt ||
      !allowedStatuses.includes(job.status)
    )
      return;
    const verifyingActivation = activationVerificationPending(job);
    const verificationObservation = verifyingActivation
      ? job.replacementRecovery?.verificationObservation
      : undefined;
    const firstObservedAt =
      job.activationVerificationFirstObservedAt ||
      (verifyingActivation && Number.isFinite(verificationObservation?.firstAt)
        ? new Date(verificationObservation.firstAt).toISOString()
        : undefined);
    const waitReset = {
      lifecycleWaitStartedAt: undefined,
      lifecycleAttentionStartedAt: undefined,
      lifecycleWaitKey: undefined,
      waitReason: undefined,
      message: undefined,
      notBefore: undefined,
    };
    const next = job.stagedUpdate
      ? this.store.put('job', {
          ...job,
          ...waitReset,
          // A stopped replacement stays stopped while the recovery sweep observes it.
          activationVerificationStartedAt: activationVerificationStartedAt(job),
          ...(firstObservedAt ? { activationVerificationFirstObservedAt: firstObservedAt } : {}),
          status: ['queued', 'running'].includes(job.status) ? 'interrupted' : job.status,
          error: job.error || recovery.message,
          finishedAt: job.finishedAt || new Date(this.now()).toISOString(),
          replacementRecovery: {
            verificationOnly: true,
            decision: recovery,
            ...(verificationObservation ? { verificationObservation } : {}),
          },
        })
      : this.store.put('job', {
          ...job,
          ...waitReset,
          status: 'cancelled',
          error: recovery.message,
          finishedAt: new Date(this.now()).toISOString(),
          replacementRecovery: {
            outcome: recovery.reason,
            notice: !!recovery.notice || job.origin === 'operator',
          },
        });
    this.store.audit('worker', tenant.id, 'publication.update.recovered', {
      jobId: job.id,
      reason: recovery.reason,
      outcome: next.status === 'cancelled' ? 'cancelled' : 'verify-activation',
    });
    return next;
  }
  async runWorkerJob(job, run) {
    if (this.running.has(job.id)) return;
    this.running.add(job.id);
    try {
      if (!this.find('job', job.id, job.tenantId).cancelRequestedAt) await run();
    } finally {
      this.running.delete(job.id);
      const current = this.find('job', job.id, job.tenantId);
      if (current.cancelRequestedAt && !terminal.includes(current.status))
        await this.finishCancellation(job.tenantId, job.id);
    }
  }
  async cancel(tenant, jobId) {
    let job = this.find('job', jobId, tenant.id);
    if (!job.payload.replacement) fail('Only package updates can be cancelled here.');
    if (job.cancelRequestedAt && terminal.includes(job.status)) return job;
    if (terminal.includes(job.status)) fail('This package update has already finished.');
    if (!job.cancelRequestedAt)
      job = this.store.put('job', {
        ...job,
        cancelRequestedAt: new Date(this.now()).toISOString(),
        message: 'Cancellation requested. The package update will stop at its next check.',
      });
    if (this.running.has(job.id)) return job;
    return this.finishCancellation(tenant.id, job.id);
  }
  async finishCancellation(tenantId, jobId) {
    const pending = this.cancelling.get(jobId);
    if (pending) return pending;
    const finish = async () => {
      const job = this.find('job', jobId, tenantId);
      if (terminal.includes(job.status)) return job;
      const tenant = this.store.get('tenant', tenantId) || { id: tenantId };
      const observed = await this.observe(tenant, job);
      const current = this.find('job', jobId, tenantId);
      if (terminal.includes(current.status)) return current;
      if (observed.verified) {
        this.recordVerified(tenant, current, observed.verified, true);
        return this.find('job', jobId, tenantId);
      }
      const activationUncertain = activationVerificationPending(current);
      const observedAt = new Date(this.now()).toISOString();
      // Cancel always closes, but a closure reason taken from Intune is a stated fact: it needs the
      // same two matching reads at least the settle window apart as the recovery sweep.
      const earlier = current.replacementRecovery?.verificationObservation;
      const confirmed =
        !!observed.decision &&
        !(activationUncertain && [missingApp, differentFields].includes(observed.decision)) &&
        earlier?.key ===
          JSON.stringify([
            observed.decision.reason,
            observed.activeContentVersion,
            observed.fieldsHash,
          ]) &&
        Number.isFinite(earlier.since) &&
        this.now() - earlier.since >= verificationConfirmationMs;
      if (confirmed)
        return this.close(tenant, current, observed.decision, observed.activeContentVersion);
      const unconfirmed = observed.decision
        ? ` One read at ${observedAt} showed: ${observed.decision.message} This was not confirmed by a second read.`
        : '';
      const decision = {
        ...operatorCancel,
        ...(observed.decision ? { notice: true } : {}),
        message: observed.activeContentVersion
          ? activationUncertain
            ? `${operatorCancel.message} Intune showed version ${observed.activeContentVersion} at ${observedAt}.${unconfirmed}`
            : `${operatorCancel.message}${unconfirmed}`
          : `Intune state unknown at cancel. The package update was closed.${unconfirmed}`,
      };
      return this.close(
        tenant,
        current,
        decision,
        // Without a decision and without a sent activation, "the previous package remains active"
        // rests on our own records (no activation was ever sent), as in verify(); after a sent
        // activation close() states no active package. An unconfirmed decision is one Intune
        // read, so it never states which package remains active.
        observed.decision ? undefined : observed.activeContentVersion,
      );
    };
    const task = finish().finally(() => this.cancelling.delete(jobId));
    this.cancelling.set(jobId, task);
    return task;
  }
  async observe(tenant, job) {
    const { appId, directoryId } = job.payload.replacement;
    if (directoryId !== tenant.directoryId || uploadConnectionUnavailable(tenant)) return {};
    let remote;
    try {
      remote = await this.graph.request(tenant, `${beta}/${uuid.parse(appId)}`, 'GET', undefined, {
        throttleBudget: { remaining: 10_000 },
      });
    } catch (error) {
      if (this.store.get('tenant', tenant.id)?.directoryId !== directoryId) return {};
      return (error.status ?? error.httpStatus) === 404 &&
        error.code !== 'GRAPH_AUTHENTICATION_FAILED'
        ? { decision: missingApp }
        : {};
    }
    if (this.store.get('tenant', tenant.id)?.directoryId !== directoryId) return {};
    const activeContentVersion = remote?.committedContentVersion;
    const fieldsHash = verifiedFieldsDigest(remote, job.stagedUpdate);
    if (!activeContentVersion || activeContentVersion !== job.stagedUpdate?.contentVersion)
      return { activeContentVersion, fieldsHash };
    let context;
    try {
      context = this.checkpointContext(tenant, job);
    } catch {
      return { activeContentVersion, fieldsHash, decision: reviewUnavailable };
    }
    try {
      await this.assertVerified(remote, job.stagedUpdate, context);
    } catch {
      return { activeContentVersion, fieldsHash, decision: differentFields };
    }
    try {
      return {
        activeContentVersion,
        fieldsHash,
        verified: await this.checkedIdentity(tenant, job),
      };
    } catch (error) {
      if (!['REPLACEMENT_IDENTITY_UNVERIFIED', packageFormatChangedCode].includes(error.code))
        throw error;
      return { activeContentVersion, fieldsHash, decision: invalidIdentity };
    }
  }
  async verify(tenant, job, recovery) {
    const observed = await this.observe(tenant, job);
    const fresh = this.find('job', job.id, tenant.id);
    if (
      fresh.status !== job.status ||
      fresh.updatedAt !== job.updatedAt ||
      fresh.cancelRequestedAt ||
      fresh.dismissedAt !== job.dismissedAt
    )
      return fresh;
    if (observed.verified) {
      // One matching read may record recovered: the staged committedContentVersion ID is unique
      // and only our activation PATCH sets it, and all package-field and identity checks passed.
      this.recordVerified(tenant, fresh, observed.verified, true, recovery);
      return this.find('job', job.id, tenant.id);
    }
    const attempted = activationVerificationPending(fresh);
    const unavailable = {
      reason: recovery?.reason || 'verification-unavailable',
      notice: true,
      message: `${recovery ? recovery.message + ' ' : ''}Intune state unknown. Check the current package in Intune before retrying.`,
    };
    if (!attempted && !observed.decision) {
      if (!recovery) return null;
      return this.close(
        tenant,
        fresh,
        observed.activeContentVersion ? recovery : unavailable,
        observed.activeContentVersion,
      );
    }
    const decision =
      observed.decision ||
      (observed.activeContentVersion
        ? differentContent
        : { ...unavailable, reason: 'verification-unavailable' });
    const now = this.now();
    // Historic checkpoints contain no trustworthy pair of observations.
    const previous = fresh.replacementRecovery?.verificationObservation;
    const anchoredFirstAt = Date.parse(fresh.activationVerificationFirstObservedAt);
    const firstAt =
      attempted && Number.isFinite(anchoredFirstAt) ? anchoredFirstAt : (previous?.firstAt ?? now);
    const key = JSON.stringify([
      decision.reason,
      observed.activeContentVersion,
      observed.fieldsHash,
    ]);
    const observation = {
      firstAt,
      key,
      since: previous?.key === key ? previous.since : now,
    };
    const confirmationOnly = !attempted || decision === missingApp || decision === invalidIdentity;
    const verifyAt = Math.max(
      observation.since + verificationConfirmationMs,
      confirmationOnly ? 0 : activationVerificationDeadline(fresh, observation.firstAt),
    );
    if (now >= verifyAt) return this.close(tenant, fresh, decision, observed.activeContentVersion);
    throw Object.assign(
      deferredDelivery(
        decision === missingApp
          ? 'Waiting for Intune to confirm whether the application still exists.'
          : observed.decision?.message || 'Waiting for Intune to confirm which package is active.',
      ),
      { verificationObservation: observation, verifyAt, confirmationOnly },
    );
  }
  assertNotCancelled(job) {
    if (this.find('job', job.id, job.tenantId).cancelRequestedAt)
      fail('Cancellation was requested for this package update.');
  }
  assertUnlocked(tenant, appId) {
    const locks = this.worker.deployment.locks;
    const key = tenant.id + ':' + appId;
    if (locks.has(key))
      throw applicationLockConflict(
        locks,
        key,
        'The Intune application lock is held while this app is being edited. This update will recheck automatically.',
      );
  }
  close(tenant, job, recovery, activeContentVersion = undefined) {
    const lateActivation =
      recovery &&
      recovery !== missingApp &&
      activationVerificationPending(job) &&
      (!activeContentVersion || activeContentVersion !== job.stagedUpdate?.contentVersion);
    if (lateActivation)
      recovery = {
        ...recovery,
        notice: true,
        message: `${recovery.message} ${job.activationAcceptedAt ? 'Intune had accepted the activation.' : 'Intune may have received the activation.'} The live package may change to the staged package. Check the app in Intune.`,
      };
    const cancelled = this.store.transaction(() => {
      const previousPackageActive =
        !lateActivation &&
        !!activeContentVersion &&
        activeContentVersion === job.payload.replacement.oldContentVersion;
      const cancelled = this.store.put('job', {
        ...job,
        status: 'cancelled',
        lifecycleWaitStartedAt: undefined,
        lifecycleAttentionStartedAt: undefined,
        lifecycleWaitKey: undefined,
        waitReason: undefined,
        message: undefined,
        notBefore: undefined,
        finishedAt: new Date(this.now()).toISOString(),
        ...(recovery
          ? {
              error:
                activeContentVersion && !lateActivation
                  ? `${recovery.message} ${previousPackageActive ? 'The previous package remains active.' : 'The current Intune package remains active.'}`
                  : recovery.message,
              replacementRecovery: {
                ...job.replacementRecovery,
                notBefore: undefined,
                outcome: recovery.reason,
                notice:
                  recovery.notice ||
                  job.origin === 'operator' ||
                  [
                    'different-content',
                    'different-fields',
                    'review-unavailable',
                    'directory-unavailable',
                    'app-missing',
                    'verification-unavailable',
                  ].includes(recovery.reason),
              },
            }
          : {}),
      });
      if (recovery) {
        this.store.audit('worker', tenant.id, 'publication.update.recovered', {
          jobId: job.id,
          reason: recovery.reason,
          outcome: 'cancelled',
          previousPackageActive,
        });
      }
      return cancelled;
    });
    if (recovery) this.notifyCancellation(tenant, cancelled, recovery.reason);
    return this.find('job', cancelled.id, tenant.id);
  }
  notifyCancellation(tenant, job, reason) {
    this.finalisationEffect(tenant, job, 'fix-cancellation', () =>
      this.worker.updateHealthFixes?.publicationCancelled(tenant, job, reason),
    );
  }
  finalisationEffect(tenant, job, phase, run) {
    try {
      run();
    } catch (error) {
      this.recovery.recordFailure(tenant.id, job.id, error, phase);
    }
  }
  checkpointContext(tenant, job) {
    const r = job.payload.replacement;
    const pub = this.publication(tenant, r.publicationId);
    const build = this.find('build', job.payload.buildId, tenant.id);
    if (
      pub.appId !== r.appId ||
      pub.recipeId !== job.payload.recipeId ||
      !!pub.updatesOnly !== !!job.payload.updatesOnly ||
      this.store.get('tenant', tenant.id)?.directoryId !== r.directoryId ||
      pub.version !== build.release.version ||
      (r.version && r.version !== build.release.version) ||
      (pub.directoryId && pub.directoryId !== r.directoryId) ||
      ![r.oldBuildId, build.id].includes(pub.buildId || null) ||
      pub.deletedAt ||
      (pub.buildId !== build.id &&
        pub.contentVersion &&
        r.oldContentVersion &&
        pub.contentVersion !== r.oldContentVersion)
    )
      fail('The publication changed. Review its current state.');
    assertReplacementPackageFormat(
      this.store.get('recipe', build.recipeId, tenant.id) || build.recipe,
      build,
      r.oldBuildId ? this.store.get('build', r.oldBuildId, tenant.id) : undefined,
    );
    return { pub, build };
  }
  identity(tenant, job, expected = undefined) {
    let context;
    let artifact;
    const r = job.payload.replacement;
    try {
      context = this.checkpointContext(tenant, job);
      const { pub, build } = context;
      const legacy = r.buildKey === undefined && r.packageSha256 === undefined;
      const identityMatches = legacy
        ? !!build.buildKey &&
          !!build.packageSha256 &&
          !!r.remoteRevision &&
          !!r.reviewRevision &&
          this.reviewRevision(tenant, build, pub, r.remoteRevision) === r.reviewRevision
        : !!r.buildKey &&
          !!r.packageSha256 &&
          build.buildKey === r.buildKey &&
          build.packageSha256 === r.packageSha256;
      if (
        !identityMatches ||
        build.artifactsDeletedAt ||
        this.recovery.newerPublication(tenant, job)
      )
        throw Error('Review changed');
      artifact = revisionHash(
        ['package', 'detection', 'requirement', 'icon'].map((kind) => {
          const path = build[kind + 'Path'];
          const stat = statSync(path, { bigint: true });
          return [
            path,
            build[kind + 'Sha256'],
            ...[stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String),
          ];
        }),
      );
      if (expected && expected !== artifact) throw Error('Artifact changed');
    } catch (error) {
      if (error.code === packageFormatChangedCode) throw error;
      fail(
        'The reviewed package identity or integrity could not be verified. Review the current package again.',
        'REPLACEMENT_IDENTITY_UNVERIFIED',
      );
    }
    return { ...context, artifact };
  }
  async checkedIdentity(tenant, job) {
    const { build, artifact } = this.identity(tenant, job);
    if (!(await validArtifact(build)))
      fail(
        'The reviewed package failed its integrity check. Rebuild and review it again.',
        'REPLACEMENT_IDENTITY_UNVERIFIED',
      );
    return this.identity(tenant, job, artifact);
  }
  async assertVerified(remote, staged, { pub, build }) {
    assertLiveContext(remote, buildContext(build));
    assertLiveContext(remote, bindingContext(pub));
    if (remote.displayVersion !== build.release.version)
      fail(
        'The live application version differs from the reviewed package. Review the current publication again before replacing its content.',
      );
    // The full beta app is already present. A resumed historical stage still needs evidence
    // of the detector and update requirement before the publication can bind to the new build.
    await confirmPublishedScripts(() => remote, remote, build, pub.updatesOnly, 'recover');
    if (staged?.retainedRequirementRevision) {
      const actual = readWin32Requirements(remote);
      const index = actual.findIndex((rule) => includes(rule, staged.patch.requirementRules[0]));
      const retained = actual.filter((_, i) => i !== index);
      if (
        index < 0 ||
        (requirementRevision(retained) !== staged.retainedRequirementRevision &&
          revisionHash(retained.map(revisionHash).sort()) !== staged.retainedRequirementRevision)
      )
        fail(
          'Intune has not confirmed the reviewed update applicability and additional requirements.',
        );
      remote = { ...remote, requirementRules: [actual[index]] };
    }
    if (
      remote.publishingState !== 'published' ||
      !staged?.patch ||
      staged.patch.committedContentVersion !== staged.contentVersion ||
      !includes(remote, staged.patch)
    )
      fail(
        'Intune has not confirmed all package fields. Continue this update to verify the existing content; another app will not be created.',
      );
  }
  async run(job, tenant) {
    this.assertNotCancelled(job);
    this.worker.assertInstallationContext('publish', tenant.id, job.payload);
    const r = job.payload.replacement;
    const { pub, build } = this.checkpointContext(tenant, job);
    const key = tenant.id + ':' + r.appId,
      locks = this.worker.deployment.locks;
    this.assertUnlocked(tenant, r.appId);
    locks.add(key);
    try {
      const { artifact } = await this.checkedIdentity(tenant, job);
      const guard = (verify = false) => {
        this.assertNotCancelled(job);
        this.worker.assertInstallationContext('publish', tenant.id, job.payload);
        if (!verify) this.worker.checkJobWrite(tenant, job, { build });
        else assertIntuneWrite(this.store, tenant, { directoryId: r.directoryId });
        this.guard(tenant, pub, job.id, {
          verificationOnly: verify,
        });
        this.identity(tenant, job, artifact);
      };
      // Inspect a durable checkpoint without requiring another activation decision.
      // A stopped terminal fix may still own content that is already live.
      guard(true);
      this.worker.storage.requireAvailable(build);
      let staged = job.stagedUpdate;
      if (!staged) {
        guard();
        this.worker.readiness.assertPublish(build, { updatesOnly: pub.updatesOnly });
        const before = await this.snapshot(tenant, r.appId, build, pub);
        if (before.revision !== r.remoteRevision)
          fail(
            'Intune content or assignments changed after review. The package was not activated.',
          );
        guard();
        job = this.store.put('job', {
          ...job,
          uploadAttempted: true,
          lifecycleWaitStartedAt: undefined,
          lifecycleAttentionStartedAt: undefined,
          lifecycleWaitKey: undefined,
        });
        // An in-flight PowerShell stage may finish after Cancel. Staging does not change
        // live content, and the next guard prevents activation of that staged package.
        staged = await this.worker.runner(
          this.worker.root,
          'StageUpdate',
          {
            build,
            appId: r.appId,
            operationId: job.id,
            updatesOnly: pub.updatesOnly,
            credentials: this.graph.credentials(tenant),
            runtimeRoot: join(this.worker.root, 'runtime'),
          },
          undefined,
          this.worker.progress.reporter(job),
        );
        if (
          !staged?.contentVersion ||
          !staged.patch ||
          staged.patch.committedContentVersion !== staged.contentVersion
        )
          fail('Content staging did not return a verified package version.');
        // Preserve app-level install experience fields that packaging does not own.
        if (build.recipe.installerPolicy) {
          staged.patch.installExperience = {
            ...before.app.installExperience,
            deviceRestartBehavior: build.recipe.installerPolicy.restartBehavior,
            ...(build.recipe.installerPolicy.maxRunTimeMinutes
              ? { maxRunTimeInMinutes: build.recipe.installerPolicy.maxRunTimeMinutes }
              : {}),
          };
          staged.patch.returnCodes = build.recipe.installerPolicy.returnCodes;
          staged.patch.allowAvailableUninstall = pub.updatesOnly
            ? false
            : build.recipe.installerPolicy.allowAvailableUninstall;
        }
        job = this.store.put('job', {
          ...this.find('job', job.id, tenant.id),
          stagedUpdate: staged,
          stagingCompletedAt: new Date(this.now()).toISOString(),
          uploadAttempted: true,
          lifecycleWaitStartedAt: undefined,
          lifecycleAttentionStartedAt: undefined,
          lifecycleWaitKey: undefined,
        });
      }
      this.worker.progress.report(job, { step: 'confirm' });
      if (staged.patch.installExperience)
        assertLiveContext(
          { installExperience: staged.patch.installExperience },
          buildContext(build),
        );
      if (
        !staged.contentVersion ||
        !staged.patch ||
        staged.patch.committedContentVersion !== staged.contentVersion
      )
        fail('Content staging did not return a verified package version.');
      guard(true);
      const fresh = await this.snapshot(tenant, r.appId, build, pub);
      if (fresh.app.committedContentVersion !== staged.contentVersion) {
        guard();
        if (fresh.revision !== r.remoteRevision)
          fail(
            'Intune content or assignments changed during upload. The old package remains active; review the app before continuing.',
          );
        this.worker.readiness.assertPublish(build, { updatesOnly: pub.updatesOnly });
        guard();
        // Older staged installation patches included an empty requirementRules collection.
        // Leave the app's Intune-authored requirements in place when activating that content.
        let patch = await exactStagedPatch(staged.patch, build, pub.updatesOnly);
        if (!pub.updatesOnly && Object.hasOwn(patch, 'requirementRules')) {
          patch = { ...patch };
          delete patch.requirementRules;
        }
        if (patch !== staged.patch) {
          staged = { ...staged, patch };
          job = this.store.put('job', {
            ...this.find('job', job.id, tenant.id),
            stagedUpdate: staged,
          });
        }
        let activationPatch = staged.patch;
        if (pub.updatesOnly) {
          const generated = staged.patch.requirementRules;
          if (!Array.isArray(generated) || generated.length !== 1)
            fail(
              'The staged update is missing its applicability requirement. Review the package before refreshing its content.',
            );
          const retained = retainedUpdateRequirements(
            fresh.app,
            generated[0],
            this.store.get('build', r.oldBuildId, tenant.id),
          );
          if (retained.length) {
            activationPatch = { ...staged.patch, requirementRules: [...generated, ...retained] };
            // Store only the hash of the retained rules, including operator-authored scripts.
            staged = { ...staged, retainedRequirementRevision: requirementRevision(retained) };
            job = this.store.put('job', {
              ...this.find('job', job.id, tenant.id),
              stagedUpdate: staged,
            });
          }
        }
        // Graph may omit an ETag: the read/write race cannot then be eliminated. Re-read
        // on every attempt (including throttling retries), and verify context after activation.
        // This PATCH changes package-owned fields only. It never posts /assign or /relationships.
        await this.graph.request(tenant, `${beta}/${r.appId}`, 'PATCH', activationPatch, {
          beforeWrite: async () => {
            guard();
            const current = await this.snapshot(tenant, r.appId, build, pub);
            guard();
            if (current.revision !== fresh.revision)
              fail('Intune changed immediately before content activation.');
            // Refresh policy is rechecked after the last live review, including retries.
            await this.worker.contentRefreshPolicy?.beforeActivation(tenant, job, current.revision);
            guard();
          },
          finalGuard: () => {
            this.assertNotCancelled(job);
            this.identity(tenant, job, artifact);
          },
          onDispatch: () => {
            const attemptedAt = new Date(this.now()).toISOString();
            job = this.store.put('job', {
              ...this.find('job', job.id, tenant.id),
              activationAttemptedAt: attemptedAt,
              activationVerificationFirstObservedAt: undefined,
              activationRejectedAt: undefined,
              activationRejectedStatus: undefined,
            });
            return (status) => {
              if (!definitiveWriteRejection(status)) return;
              const current = this.find('job', job.id, tenant.id);
              if (current.activationAttemptedAt !== attemptedAt || current.activationAcceptedAt)
                return;
              job = this.store.put('job', {
                ...current,
                activationAttemptedAt: undefined,
                activationRejectedAt: new Date(this.now()).toISOString(),
                activationRejectedStatus: status,
              });
            };
          },
          headers: fresh.app['@odata.etag'] ? { 'If-Match': fresh.app['@odata.etag'] } : undefined,
        });
        job = this.store.put('job', {
          ...this.find('job', job.id, tenant.id),
          activationAcceptedAt: new Date(this.now()).toISOString(),
        });
      }
      const verified = await this.graph.request(tenant, `${beta}/${r.appId}`);
      await this.assertVerified(verified, staged, { pub, build });
      guard(true);
      const identity = await this.checkedIdentity(tenant, job);
      this.assertNotCancelled(job);
      const currentJob = this.find('job', job.id, tenant.id);
      if (currentJob.status !== job.status || currentJob.updatedAt !== job.updatedAt)
        fail('The update changed. Reload its current state.');
      return this.recordVerified(tenant, currentJob, identity, false);
    } finally {
      locks.delete(key);
    }
  }
  recordVerified(tenant, currentJob, { artifact }, verificationOnly, recovery = undefined) {
    let identity;
    try {
      identity = this.identity(tenant, currentJob, artifact);
    } catch (error) {
      if (!['REPLACEMENT_IDENTITY_UNVERIFIED', packageFormatChangedCode].includes(error.code))
        throw error;
      this.close(tenant, currentJob, invalidIdentity, currentJob.stagedUpdate.contentVersion);
      return null;
    }
    const { pub, build } = identity;
    const r = currentJob.payload.replacement;
    const result = {
      appId: r.appId,
      publicationId: pub.id,
      buildId: build.id,
      updatedExisting: true,
      contentVersion: currentJob.stagedUpdate.contentVersion,
    };
    const finished = this.store.transaction(() => {
      const latest = this.publication(tenant, pub.id);
      if (latest.buildId !== build.id) {
        const { bindingKind, ...record } = latest;
        this.store.put(bindingKind, {
          ...record,
          buildId: build.id,
          buildKey: build.buildKey,
          version: build.release.version,
          publishedDetectionSha256: detectionRuleDigest(
            currentJob.stagedUpdate.patch.detectionRules,
          ),
          contentUpdatedAt: new Date(this.now()).toISOString(),
          contentVersion: result.contentVersion,
          buildHistory: [
            ...(latest.buildHistory || []),
            {
              buildId: latest.buildId,
              buildKey: latest.buildKey,
              contentVersion: r.oldContentVersion,
              changedAt: new Date(this.now()).toISOString(),
              jobId: currentJob.id,
            },
          ],
        });
      }
      const finished = this.store.put('job', {
        ...currentJob,
        status: verificationOnly ? 'recovered' : 'succeeded',
        error: undefined,
        code: undefined,
        message: undefined,
        waitReason: undefined,
        notBefore: undefined,
        lifecycleWaitStartedAt: undefined,
        lifecycleAttentionStartedAt: undefined,
        lifecycleWaitKey: undefined,
        replacementRecovery: undefined,
        finishedAt: new Date(this.now()).toISOString(),
        result,
      });
      if (recovery)
        this.store.audit('worker', tenant.id, 'publication.update.recovered', {
          jobId: currentJob.id,
          reason: recovery.reason,
          outcome: 'activation-verified',
        });
      return finished;
    });
    this.finalisationEffect(tenant, finished, 'fix-verification', () =>
      this.worker.updateHealthFixes?.publicationApplied(tenant, finished),
    );
    return result;
  }
}

export function registerPackageRevisions(router, service) {
  router.get('/recipes/:id/rebuild-preview', (req, res) =>
    res.json(
      service.rebuildPreview(req.tenant, req.params.id, {
        version:
          typeof req.query.version === 'string' ? req.query.version.slice(0, 100) : undefined,
      }),
    ),
  );
  router.post('/recipes/:id/rebuild', (req, res) =>
    res
      .status(202)
      .json(
        queueOwnJob(service.store, req.tenant.id, () =>
          service.rebuild(req.tenant, req.params.id, req.body, req.user.id, 'operator'),
        ),
      ),
  );
  router.get('/builds/:id/update-preview/:publicationId', async (req, res) =>
    res.json(await service.preview(req.tenant, req.params.id, req.params.publicationId)),
  );
  router.post('/builds/:id/update-publication', async (req, res) =>
    res
      .status(202)
      .json(await service.queue(req.tenant, req.params.id, req.body, req.user.id, 'operator')),
  );
  router.post('/jobs/:id/continue-update', (req, res) => {
    const job = service.retry(req.tenant, req.params.id, 'operator');
    service.store.audit(req.user.id, req.tenant.id, 'publication.update.continued', {
      jobId: job.id,
    });
    res.status(202).json(job);
  });
  router.post('/jobs/:id/cancel-update', async (req, res) => {
    const job = await service.cancel(req.tenant, req.params.id);
    service.store.audit(
      req.user.id,
      req.tenant.id,
      job.status === 'recovered'
        ? 'publication.update.recovered'
        : job.status === 'cancelled'
          ? 'publication.update.cancelled'
          : 'publication.update.cancel.requested',
      {
        jobId: job.id,
      },
    );
    if (!terminal.includes(job.status)) res.status(202);
    res.json(job);
  });
}
