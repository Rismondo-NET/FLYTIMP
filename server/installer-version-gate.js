import {
  inspectInstallerVersion,
  installerVersionMessage,
  assertInstallerVersion,
  installerVersionPolicyVersion,
  reassessInstallerVersionEvidence,
} from './installer-version.js';
import { recordSourceIssue, resolveSourceIssue } from './source-issues.js';
import { hash, recipeIdentity } from './reuse.js';
import { appBinding } from './installation-context.js';

const releaseIdentity = (release) =>
  hash({
    version: release?.version,
    uri: release?.uri,
    sha256: release?.sha256?.toUpperCase(),
    sourceFingerprint: release?.sourceFingerprint,
    customSourceVersionId: release?.customSourceVersionId,
  });

// Identify the inspected media, not mutable operator metadata such as pinning.
const inspectionIdentity = (build) =>
  hash({
    createdAt: build.createdAt,
    buildKey: build.buildKey,
    recipeId: build.recipeId,
    recipe: build.recipe,
    release: build.release,
    sourcePath: build.sourcePath,
    installerPrimaryPath: build.installerPrimaryPath,
    msix: build.msix,
    installerSha256: build.installerSha256,
    packageSha256: build.packageSha256,
    packagePath: build.packagePath,
    artifactsDeletedAt: build.artifactsDeletedAt,
  });

// Only local evidence is recorded here. Publications, reviewed sources and existing
// assignments are retained; future writes use the shared recorded-verdict assertion.
export class InstallerVersionGate {
  constructor(store, root, { now = store.now, inspect = inspectInstallerVersion } = {}) {
    this.store = store;
    this.root = root;
    this.now = now;
    this.inspect = inspect;
    this.backfillRevision = null;
  }
  current(build) {
    if (!build?.recipeId || !build?.tenantId) return false;
    const recipe = this.store.get('recipe', build.recipeId, build.tenantId);
    const release = this.store.get(
      'release',
      `${build.tenantId}:${build.recipeId}`,
      build.tenantId,
    );
    return !!(
      recipe &&
      build.recipe &&
      recipeIdentity(recipe) === recipeIdentity(build.recipe) &&
      release &&
      releaseIdentity(release) === releaseIdentity(build.release)
    );
  }
  latestCurrent(build) {
    return (
      this.current(build) &&
      !this.store
        .all('build', build.tenantId)
        .some(
          (b) =>
            b.recipeId === build.recipeId &&
            Date.parse(b.createdAt) > Date.parse(build.createdAt) &&
            this.current(b),
        )
    );
  }
  async check(build, active = () => true) {
    const identity = inspectionIdentity(build);
    if (build.installerVersionEvidence) {
      const latest = this.store.get('build', build.id, build.tenantId);
      return latest && active() && inspectionIdentity(latest) === identity ? latest : null;
    }
    let evidence;
    try {
      evidence = await this.inspect(this.root, build, { now: this.now });
      if (!evidence || !['ok', 'suspect', 'mismatch', 'unavailable'].includes(evidence.verdict))
        evidence = null;
    } catch {
      // Inspection failure is absence of evidence, never a publishing failure.
    }
    evidence = evidence
      ? { ...evidence, policyVersion: installerVersionPolicyVersion }
      : this.unavailable(build);
    return this.store.transaction(() => {
      const latest = this.store.get('build', build.id, build.tenantId);
      if (!latest || !active() || inspectionIdentity(latest) !== identity) return null;
      if (latest.installerVersionEvidence) return latest;
      return this.store.put('build', { ...latest, installerVersionEvidence: evidence });
    });
  }
  unavailable(build) {
    return {
      declared: build.release?.version || '',
      embedded: {},
      fileName: '',
      verdict: 'unavailable',
      policyVersion: installerVersionPolicyVersion,
      checkedAt: new Date(this.now()).toISOString(),
    };
  }
  settle(build, job) {
    const evidence = build.installerVersionEvidence;
    if (!evidence) return null;
    if (evidence.verdict === 'mismatch') {
      // Only the newest build of the current release owns a source issue. Older
      // media stays blocked without describing the current source as broken.
      if (!this.latestCurrent(build)) return null;
      const recorded = recordSourceIssue(
        this.store,
        build.tenantId,
        build.recipeId,
        { code: 'INSTALLER_VERSION_MISMATCH', message: installerVersionMessage(evidence) },
        { ...(job ? { job: { ...job, status: 'failed' } } : {}), exhausted: true },
      );
      if (!recorded) return null;
      if (recorded.issue.installerBuildId !== build.id)
        recorded.issue = this.store.put('sourceIssue', {
          ...recorded.issue,
          installerBuildId: build.id,
        });
      return recorded.issue;
    }
    return this.recover(build);
  }
  recover(build) {
    if (!['ok', 'suspect', 'unavailable'].includes(build.installerVersionEvidence?.verdict))
      return null;
    const issue = this.store.get(
      'sourceIssue',
      `${build.tenantId}:${build.recipeId}`,
      build.tenantId,
    );
    // Inspection order and issue timestamps do not decide recovery. A passing
    // current build can predate the issue; older copies cannot erase a newer one.
    if (issue?.code !== 'INSTALLER_VERSION_MISMATCH' || !this.latestCurrent(build)) return null;
    resolveSourceIssue(this.store, build.tenantId, build.recipeId, { installerChecked: true });
    for (const old of this.store.all('job', build.tenantId))
      if (
        old.payload?.recipeId === build.recipeId &&
        old.code === 'INSTALLER_VERSION_MISMATCH' &&
        ['failed', 'interrupted'].includes(old.status)
      )
        this.store.put('job', {
          ...old,
          status: 'recovered',
          recoveredAt: new Date(this.now()).toISOString(),
          recoveredBy: build.id,
          recoveryReason: 'laterBuild',
        });
    return null;
  }
  async backfill() {
    // Store kind revisions are O(1), independent of job/source-issue writes. A new
    // build or a write dropping evidence invalidates completion; restart scans once.
    const revision = this.store.revisions(['build']);
    if (this.backfillRevision === revision) return;
    const builds = this.store.all('build');
    if (
      builds.some(
        (b) =>
          b.installerVersionEvidence &&
          (b.installerVersionEvidence.policyVersion ?? 1) < installerVersionPolicyVersion,
      )
    ) {
      reassessInstallerVersionVerdicts(this.store, {
        settle: (build) => this.settle(build),
        report: (change) =>
          this.store.audit('worker', change.tenantId, 'installerVersion.reassessed', change),
      });
    }
    const build = builds.find((b) => !b.installerVersionEvidence);
    if (!build) {
      this.backfillRevision = this.store.revisions(['build']);
      return;
    }
    try {
      const checked = await this.check(build);
      if (!checked) return;
      // Roll back partial source-issue/job recovery writes if settlement fails.
      this.store.transaction(() => this.settle(checked));
    } catch (error) {
      const latest = this.store.get('build', build.id, build.tenantId);
      if (!latest || inspectionIdentity(latest) !== inspectionIdentity(build)) return;
      const unavailable = this.store.put('build', {
        ...latest,
        installerVersionEvidence: this.unavailable(latest),
      });
      // Fail-open evidence must also reconcile a prior issue. It will not be
      // selected again, so do this independently of the failed settlement path.
      let recoveryError;
      try {
        if (unavailable) this.store.transaction(() => this.recover(unavailable));
      } catch (caught) {
        recoveryError = String(caught.message || caught).slice(0, 500);
      }
      this.store.audit('worker', build.tenantId, 'installerVersion.backfill.unavailable', {
        buildId: build.id,
        message: String(error.message || error).slice(0, 500),
        ...(recoveryError ? { recoveryError } : {}),
      });
    }
  }
}

// Reassess stored evidence without rereading media or altering publications or assignments.
/** @param {import('./store.js').Store} store
 * @param {{settle?: (build: any) => unknown, report?: (publication: {tenantId: string, publicationId: string, appId: string, buildId: string, previousVerdict: string, verdict: string}) => void}} [options]
 */
export function reassessInstallerVersionVerdicts(store, { settle, report } = {}) {
  return store.transaction(() => {
    const changes = new Map();
    for (const build of store.all('build')) {
      const previous = build.installerVersionEvidence;
      const evidence = reassessInstallerVersionEvidence(previous);
      if (evidence === previous) continue;
      const updated = store.put('build', { ...build, installerVersionEvidence: evidence });
      if (previous.verdict !== evidence.verdict)
        changes.set(build.tenantId + ':' + build.id, {
          buildId: build.id,
          previousVerdict: previous.verdict,
          verdict: evidence.verdict,
          updated,
        });
    }
    for (const { updated } of changes.values()) settle?.(updated);
    const publications = store.all('publication').flatMap((publication) => {
      if (publication.deletedAt || !publication.appId) return [];
      const change = changes.get(publication.tenantId + ':' + publication.buildId);
      if (!change) return [];
      return [
        {
          tenantId: publication.tenantId,
          publicationId: publication.id,
          appId: publication.appId,
          buildId: change.buildId,
          previousVerdict: change.previousVerdict,
          verdict: change.verdict,
        },
      ];
    });
    for (const publication of publications) report?.(publication);
    return publications;
  });
}

export function assertPublicationInstallerVersion(store, publication) {
  // Inventory and legacy queued assignments may carry only the remote app ID.
  // Resolve within this customer on every check, including immediately before a write.
  if (publication?.tenantId && publication?.appId)
    publication = appBinding(store, publication.tenantId, publication.appId) || publication;
  if (!publication?.buildId) return;
  assertInstallerVersion(store.get('build', publication.buildId, publication.tenantId));
}
