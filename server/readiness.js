import { runningAppBuildPayload, runningAppSettings } from './running-app-settings.js';
import { assertPublishContext } from './installation-context.js';
import { assertInstallerVersion } from './installer-version.js';
import { buildMatchesPackageFormat, packageFormatChangedCode } from './catalogue.js';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { hash, currentBuildKey, buildKeyInputs, validArtifact, fileHash } from './reuse.js';
import {
  recipeSchema,
  settingsSchema,
  defaults,
  discoveryKey,
  isPatchBuild,
  patchPurposeError,
} from './domain.js';
import { signerComparisonRecipe } from './signer-trust.js';
import { canAccess } from './msp.js';
import { effectiveSettings } from './profiles.js';
import { recipePreflight } from '../public/recipe-validation.js';
import { recipeTemplateTextIssues, releaseTemplateTextIssues } from './script-template-text.js';

/** @type {['clean-install', 'upgrade', 'uninstall', 'repair', 'detection', 'update-absent', 'update-older', 'update-equal', 'update-newer', 'running-app', 'reboot', 'desktop-shortcuts', 'signed-execution']} */
export const scenarios = [
  'clean-install',
  'upgrade',
  'uninstall',
  'repair',
  'detection',
  'update-absent',
  'update-older',
  'update-equal',
  'update-newer',
  'running-app',
  'reboot',
  'desktop-shortcuts',
  'signed-execution',
];
export const lifecycleScenarios = [
  'clean-install',
  'upgrade',
  'uninstall',
  'detection',
  'update-absent',
  'update-older',
  'update-equal',
  'update-newer',
];
const sha = z
  .string()
  .regex(/^[a-f\d]{64}$/i)
  .transform((s) => s.toLowerCase());
export const endpointEnvironmentSchema = z
  .object({
    osArchitecture: z.enum(['x86', 'x64', 'arm64']),
    processArchitecture: z.enum(['x86', 'x64', 'arm64']),
    osBuild: z.string().min(1).max(100),
    osVersion: z.string().max(200).optional(),
    systemSid: z.literal('S-1-5-18'),
    computerName: z.string().max(150).optional(),
    installedArchitecture: z.enum([
      'x86',
      'x64',
      'arm64',
      'arm64ec',
      'arm64x',
      'neutral',
      'unknown',
    ]),
    installedBinarySha256: sha.optional(),
    detectedVersion: z.string().max(150).optional(),
  })
  .strict();
const fail = (message, status = 409) => {
  throw Object.assign(new Error(message), { status });
};
// A build from an earlier release may hold script text that is now reserved; it is stale, never current.
const templateTextInvalidation =
  'Recipe text contains ##, which is reserved for script template markers. Edit the recipe and build again.';
const releaseTextInvalidation =
  'The application source supplied text containing ##, which is reserved for script template markers. No package can be generated from this release; check the source again once it is corrected.';
const releaseTextBuild = (b) => releaseTemplateTextIssues(b.release).length > 0;
const templateTextBuild = (b) =>
  recipeTemplateTextIssues(b.recipe).length > 0 || releaseTextBuild(b);
// The recipe wording tells the operator to edit the recipe; a source value cannot be fixed there.
const templateTextReason = (b) =>
  recipeTemplateTextIssues(b.recipe).length ? templateTextInvalidation : releaseTextInvalidation;
// Company Portal details and hardware minimums do not change the package, so they do not invalidate its evidence.
const recipeRevision = (recipe) => {
  const { profileName, profileSettings, companyPortal, requirements, ...parsed } =
    recipeSchema.parse(recipe);
  return hash(parsed);
};
const policySchema = z
  .object({
    enabled: z.boolean(),
    requiredScenarios: z.array(z.enum(scenarios)).max(scenarios.length),
  })
  .strict()
  .superRefine((v, c) => {
    if (
      (v.enabled && !v.requiredScenarios.length) ||
      new Set(v.requiredScenarios).size !== v.requiredScenarios.length
    )
      c.addIssue({
        code: 'custom',
        message: 'Select unique required scenarios; enabled policies need at least one',
      });
  });
const evidenceSchema = z
  .object({
    identityDigest: sha,
    scenario: z.enum(scenarios),
    result: z.enum(['passed', 'failed', 'blocked', 'not-tested']),
    level: z.enum(['simulated', 'local', 'endpoint']),
    testedAt: z.string().datetime({ offset: true }),
    environment: z.string().trim().min(3).max(1000),
    endpointEnvironment: endpointEnvironmentSchema.optional(),
    notes: z.string().trim().min(1).max(20000),
    attachment: z
      .object({ name: z.string().min(1).max(150), text: z.string().min(1).max(200000) })
      .strict()
      .optional(),
    origin: z.enum(['manual', 'historical']).default('manual'),
  })
  .strict();

// Content revisions cover all parsed fields, including hooks, branding and signing.
// No identity is manufactured for an old build with missing provenance.
export function buildIdentity(b) {
  if (!b.buildKey || !b.runtime || !b.generatedScripts?.length || !b.recipe || !b.settings)
    return null;
  if (b.release?.type === 'zip' && !b.payloadInstallerSha256) return null;
  const hashes = [
    b.installerSha256,
    b.packageSha256,
    b.detectionSha256,
    b.requirementSha256,
    ...(b.payloadInstallerSha256 ? [b.payloadInstallerSha256] : []),
    ...b.generatedScripts.map((s) => s.sha256),
  ];
  if (
    hashes.some((h) => !sha.safeParse(h).success) ||
    !b.generatedScripts.some((s) => s.path === 'Invoke-AppDeployToolkit.ps1')
  )
    return null;
  const value = {
    schemaVersion: 1,
    buildKey: b.buildKey,
    installerSha256: b.installerSha256.toUpperCase(),
    packageSha256: b.packageSha256.toUpperCase(),
    recipeRevision: recipeRevision(b.recipe),
    profileRevision: hash(settingsSchema.parse({ ...defaults, ...b.settings })),
    architecture: b.release.architecture || b.recipe.architecture,
    version: b.release.version,
    generatedScripts: b.generatedScripts,
    detectionSha256: b.detectionSha256.toUpperCase(),
    requirementSha256: b.requirementSha256.toUpperCase(),
    runtime: b.runtime,
    signing: b.codeSigning || { enabled: false },
  };
  value.payloadInstallerSha256 = b.payloadInstallerSha256?.toUpperCase() || value.installerSha256;
  if (b.architectureEvidence) value.architectureEvidence = b.architectureEvidence;
  if (b.sourceManifest) value.sourceManifest = b.sourceManifest;
  return { ...value, digest: hash(value) };
}
export async function evidenceArtifact(b) {
  if (!(await validArtifact(b))) return false;
  try {
    for (const s of b.generatedScripts || []) {
      const p = resolve(b.sourcePath, s.path),
        rel = relative(resolve(b.sourcePath), p);
      if (isAbsolute(rel) || rel.startsWith('..') || (await fileHash(p)) !== s.sha256.toUpperCase())
        return false;
    }
    return true;
  } catch {
    return false;
  }
}
export class Readiness {
  constructor(store, root, catalogue) {
    this.store = store;
    this.root = root;
    this.catalogue = catalogue;
    this.migrate();
  }
  migrate() {
    if (this.store.get('migration', 'readiness-v1')) return;
    const entries = JSON.parse(readFileSync(join(this.root, 'catalog', 'curated.json'), 'utf8'));
    this.store.transaction(() => {
      for (const entry of entries)
        if (!this.store.get('curated', entry.id))
          this.store.put('curated', {
            ...entry,
            revision: 1,
            maintainedBy: 'repository',
            sourceDocument: 'catalog/curated.json',
          });
      this.store.put('migration', {
        id: 'readiness-v1',
        description:
          'Curated historical reports only. Existing policy defaults off; no evidence levels promoted.',
      });
    });
  }
  curated() {
    return this.store.all('curated').map((c) => {
      const records = c.sources
        .map((s) => this.catalogue.entries?.find((e) => e.provider === s.provider && e.id === s.id))
        .filter(Boolean);
      const starter =
        this.catalogue.starters?.find((r) => r.evergreenName === c.sources[0].id) || {};
      const recipeDefaults = {
        ...starter,
        ...this.catalogue.overrides?.['evergreen:' + c.sources[0].id]?.recipe,
      };
      return {
        ...c,
        records,
        recipeDefaults,
        defaultsRevision: hash(recipeDefaults),
        endpointLifecycleTested: false,
      };
    });
  }
  policy(tenantId) {
    const p = this.store.get('validationPolicy', tenantId);
    return p || { id: tenantId, tenantId, enabled: false, requiredScenarios: [], revision: 0 };
  }
  savePolicy(tenantId, input, actor) {
    const { revision, ...body } = input,
      p = this.policy(tenantId);
    if (revision !== p.revision) fail('Publication policy changed; reload it');
    const value = policySchema.parse(body),
      saved = this.store.put('validationPolicy', {
        ...value,
        id: tenantId,
        tenantId,
        revision: p.revision + 1,
        actor,
      });
    this.store.audit(actor, tenantId, 'validation.policy.updated', saved);
    return saved;
  }
  status(b, context) {
    const identity = buildIdentity(b),
      tenant = context?.tenant || this.store.get('tenant', b.tenantId),
      recipe = context?.recipe || this.store.get('recipe', b.recipeId, b.tenantId),
      release =
        context?.release || this.store.get('release', `${b.tenantId}:${b.recipeId}`, b.tenantId);
    const invalidation = [];
    if (!identity)
      invalidation.push(
        'Exact provenance unavailable; rebuild before attaching qualifying evidence',
      );
    if (b.artifactsDeletedAt) invalidation.push('Local artifacts removed');
    if (templateTextBuild(b)) invalidation.push(templateTextReason(b));
    if (identity) {
      const comparison = signerComparisonRecipe(this.store, recipe, b);
      const setting =
        tenant?.id === b.tenantId && context?.runningAppSetting
          ? context.runningAppSetting
          : runningAppSettings(this.store, tenant || { id: b.tenantId }).setting;
      const profile = context?.profile?.recipe === recipe ? context.profile : null;
      const resolved =
        comparison &&
        runningAppBuildPayload(
          this.store,
          tenant || { id: b.tenantId },
          comparison === recipe && profile
            ? profile.resolved
            : {
                recipe: comparison,
                settings: profile?.settings || effectiveSettings(tenant || {}, recipe || b.recipe),
              },
          setting,
        );
      if (!resolved || recipeRevision(resolved.recipe) !== identity.recipeRevision)
        invalidation.push('Recipe revision changed');
      const settings = resolved?.settings || effectiveSettings(tenant || {}, recipe || b.recipe);
      if (
        (comparison === recipe && profile ? profile.settingsHash : hash(settings)) !==
        identity.profileRevision
      )
        invalidation.push('Customer profile or signing policy changed');
      if (recipe) {
        try {
          const payload = runningAppBuildPayload(
            this.store,
            tenant || { id: b.tenantId },
            { recipe: comparison, settings, release: release || b.release },
            setting,
          );
          if (!buildMatchesPackageFormat(payload.release, b))
            invalidation.push('Package format changed or has not been inspected');
          if (
            ((comparison === recipe ? context?.currentKey : undefined) ??
              currentBuildKey(this.root, payload, b, context?.inputs)) !== b.buildKey
          )
            invalidation.push('Source, runtime or build implementation changed');
        } catch (error) {
          if (error.code !== packageFormatChangedCode) throw error;
          invalidation.push(error.message);
        }
      }
    }
    const evidence = (
      context?.evidence
        ? context.evidence.get(b.id) || []
        : this.store.all('validationEvidence', b.tenantId).filter((e) => e.buildId === b.id)
    ).map((e) => ({
      ...e,
      stale: !identity || e.identityDigest !== identity.digest || invalidation.length > 0,
    }));
    const matrix = scenarios.map((s) => {
      const entries = evidence.filter((e) => e.scenario === s);
      // A later endpoint failure supersedes earlier endpoint passes. Local tests never qualify.
      const latest = entries
        .filter((e) => !e.stale && e.level === 'endpoint')
        .sort(
          (a, b) => Date.parse(b.testedAt) - Date.parse(a.testedAt) || b.sequence - a.sequence,
        )[0];
      return {
        scenario: s,
        result: latest?.result || 'missing',
        testedAt: latest?.testedAt || null,
        evidenceId: latest?.id || null,
        observations: entries.length,
      };
    });
    const endpointLifecycleTested =
      !invalidation.length &&
      lifecycleScenarios.every((s) => matrix.find((m) => m.scenario === s).result === 'passed');
    return {
      buildId: b.id,
      identity,
      invalidation,
      evidence,
      matrix,
      endpointLifecycleTested,
      level: endpointLifecycleTested ? 'endpoint-lifecycle-tested' : 'package-built',
      builtAt: b.createdAt,
      policy: this.policy(b.tenantId),
    };
  }
  // The caller may pass the customer's builds grouped by recipe. Without it this read the
  // whole build table once per recipe, which dominated the readiness response.
  recipeStatus(recipe, context) {
    const release = this.store.get('release', `${recipe.tenantId}:${recipe.id}`, recipe.tenantId),
      issues = [];
    if (!recipeSchema.safeParse(recipe).success) issues.push('Recipe fields are incomplete');
    const discovered =
      !!release && (!release.discoveryKey || release.discoveryKey === discoveryKey(recipe));
    if (!discovered) issues.push('Discover an installer variant before assessing completeness');
    issues.push(
      ...recipePreflight(recipe, discovered ? release : undefined).issues.map((i) => i.message),
      ...recipeTemplateTextIssues(recipe).map((i) => i.message),
    );
    const builds = context?.builds
      ? context.builds.get(recipe.id) || []
      : this.store
          .all('build', recipe.tenantId)
          .filter((b) => b.recipeId === recipe.id)
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const tenant = context?.tenant || this.store.get('tenant', recipe.tenantId),
      inputs = context?.inputs || buildKeyInputs(this.root);
    const setting =
      tenant?.id === recipe.tenantId && context?.runningAppSetting
        ? context.runningAppSetting
        : runningAppSettings(this.store, tenant || { id: recipe.tenantId }).setting;
    const currentKeys = new Map();
    let profile, formatConflict;
    try {
      const settings = effectiveSettings(tenant, recipe);
      const resolved = runningAppBuildPayload(this.store, tenant, { recipe, settings }, setting);
      profile = { recipe, settings, resolved, settingsHash: hash(resolved.settings) };
      const packageRelease = release || builds[0]?.release;
      if (packageRelease) {
        const payload = runningAppBuildPayload(
          this.store,
          tenant,
          { ...resolved, release: packageRelease },
          setting,
        );
        if (release)
          for (const build of builds)
            if (buildMatchesPackageFormat(payload.release, build))
              currentKeys.set(build.id, currentBuildKey(this.root, payload, build, inputs));
      }
    } catch (error) {
      if (error.code === packageFormatChangedCode) {
        formatConflict = { code: error.code, message: error.message, details: error.details };
        issues.push(error.message);
      }
    }
    const assessment = {
      tenant,
      recipe,
      release,
      inputs,
      profile,
      runningAppSetting: setting,
      evidence: context?.evidence,
    };
    const statuses = builds.map((b) =>
        this.status(b, { ...assessment, currentKey: currentKeys.get(b.id) }),
      ),
      current = statuses.find((s) => !s.invalidation.length);
    const available = builds.filter((b) => !b.artifactsDeletedAt),
      latest = available[0];
    const matching = available.find(
      (b) =>
        currentKeys.get(b.id) &&
        !templateTextBuild(b) &&
        (b.buildKey === currentKeys.get(b.id) || current?.buildId === b.id),
    );
    const packageSummary = {
      count: available.length,
      state: matching ? 'current' : latest ? 'outdated' : 'none',
      buildId: matching?.id || latest?.id || null,
      version: matching?.release?.version || latest?.release?.version || null,
    };
    return {
      recipeId: recipe.id,
      sourceDiscovered: discovered,
      discoveredAt: release?.checkedAt || null,
      recipeComplete: issues.length === 0,
      ...(formatConflict ? { formatConflict } : {}),
      issues,
      level:
        current?.level ||
        (!discovered ? 'not-discovered' : issues.length ? 'source-discovered' : 'recipe-complete'),
      buildId: current?.buildId || null,
      packageSummary,
      staleBuilds: statuses.filter((s) => s.invalidation.length).length,
    };
  }
  async attach(b, input, actor, runId, guard) {
    const body = evidenceSchema.parse(input),
      identity = buildIdentity(b);
    if (!identity || identity.digest !== body.identityDigest)
      fail(
        'Evidence identity does not match this exact build; historical reports without provenance cannot approve it',
      );
    if (
      body.scenario === 'signed-execution' &&
      body.level === 'endpoint' &&
      body.result === 'passed' &&
      !b.codeSigning?.enabled
    )
      fail('An unsigned build cannot pass signed-execution validation');
    if (
      identity.architecture === 'arm64' &&
      body.level === 'endpoint' &&
      body.result === 'passed'
    ) {
      const environment = body.endpointEnvironment;
      if (!environment || environment.osArchitecture !== 'arm64')
        fail('ARM64 passing evidence requires a native ARM64 Windows guest');
      if (
        body.scenario !== 'update-absent' &&
        ((!['arm64', 'arm64ec', 'arm64x'].includes(environment.installedArchitecture) &&
          !(
            environment.installedArchitecture === 'neutral' &&
            b.architectureEvidence?.installerKind === 'script'
          )) ||
          (environment.installedArchitecture !== 'neutral' && !environment.installedBinarySha256))
      )
        fail('ARM64 passing evidence requires an installed architecture probe and hash');
    }
    if (Date.parse(body.testedAt) > this.store.now() + 60000)
      fail('Evidence timestamp is in the future');
    if (body.origin !== 'historical' && Date.parse(body.testedAt) < Date.parse(b.createdAt))
      fail('Test timestamp precedes this build');
    if (!(await evidenceArtifact(b))) fail('Package or generated script integrity failed');
    guard?.();
    const existing = this.store.all('validationEvidence', b.tenantId);
    const evidence = this.store.put('validationEvidence', {
      ...body,
      tenantId: b.tenantId,
      buildId: b.id,
      identity,
      actor,
      runId,
      recordedAt: new Date(this.store.now()).toISOString(),
      sequence: Math.max(0, ...existing.map((e) => e.sequence || 0)) + 1,
      ...(body.attachment
        ? {
            attachment: {
              ...body.attachment,
              sha256: createHash('sha256').update(body.attachment.text, 'utf8').digest('hex'),
            },
          }
        : {}),
    });
    this.store.audit(actor, b.tenantId, 'validation.evidence.attached', {
      evidenceId: evidence.id,
      buildId: b.id,
      scenario: body.scenario,
      level: body.level,
      origin: body.origin,
      runId,
    });
    return evidence;
  }
  async attachVmResult(build, run, input) {
    const result = z
      .object({
        schemaVersion: z.literal(1),
        runId: z.string(),
        scenario: z.enum(scenarios),
        identityDigest: sha,
        definitionDigest: sha,
        nonce: z.string(),
        environment: endpointEnvironmentSchema,
        result: z.enum(['passed', 'failed', 'blocked']),
        testedAt: z.string().datetime({ offset: true }),
        elapsedMs: z.number().nonnegative(),
        actions: z.array(z.record(z.unknown())).max(30),
        logs: z
          .array(z.object({ name: z.string().max(200), text: z.string().max(150000) }))
          .max(60),
        rebootRequested: z.boolean(),
        error: z.string().max(2000).optional(),
      })
      .strict()
      .parse(input);
    if (
      run.id !== result.runId ||
      run.nonce !== result.nonce ||
      run.identityDigest !== result.identityDigest ||
      run.definitionDigest !== result.definitionDigest ||
      run.buildId !== build.id ||
      run.tenantId !== build.tenantId ||
      result.rebootRequested
    )
      fail('VM result differs from its exact run identity or is incomplete');
    const guard = () => {
      const current = this.store.get('vmValidationRun', run.id, build.tenantId),
        fresh = this.store.get('build', build.id, build.tenantId);
      if (
        !current ||
        current.cancelRequested ||
        current.status !== 'running' ||
        current.scenarios[current.scenarioIndex]?.phase !== 'executing' ||
        current.scenarios[current.scenarioIndex]?.scenario !== result.scenario
      )
        fail('VM run was cancelled or moved before evidence attachment');
      if (
        (this.store.get('tenant', build.tenantId)?.directoryId || null) !== current.directoryId ||
        buildIdentity(fresh)?.digest !== run.identityDigest ||
        this.status(fresh).invalidation.length
      )
        fail('VM evidence inputs changed during execution');
    };
    guard();
    const persisted = this.store.get('vmValidationRun', run.id, build.tenantId);
    if (
      !persisted ||
      persisted.identityDigest !== run.identityDigest ||
      !persisted.scenarios.some((s) => s.scenario === result.scenario)
    )
      fail('VM evidence must originate from a recorded disposable run');
    const existing = this.store
      .all('validationEvidence', build.tenantId)
      .find((e) => e.runId === run.id && e.scenario === result.scenario && e.runner === 'proxmox');
    if (existing) return existing;
    if (
      result.environment.osArchitecture !== run.template.architecture ||
      Date.parse(result.testedAt) < Date.parse(run.createdAt)
    )
      fail('Guest environment or test time differs from its registered run');
    const simulated = !!(
      run.simulated ||
      persisted.simulated ||
      this.vmValidation?.options.transport
    );
    const safe = { ...result, nonce: undefined },
      text = JSON.stringify(safe);
    if (text.length > 200000) fail('VM result exceeds the bounded evidence attachment size');
    const attached = await this.attach(
      build,
      {
        identityDigest: run.identityDigest,
        scenario: result.scenario,
        result: result.result,
        level: simulated ? 'simulated' : 'endpoint',
        testedAt: result.testedAt,
        environment: `Proxmox disposable ${run.template.node}/${run.scenarios[run.scenarioIndex].vmid}; ${result.environment.osArchitecture}; SYSTEM`,
        endpointEnvironment: result.environment,
        notes:
          result.error || `Disposable lifecycle execution completed in ${result.elapsedMs} ms.`,
        attachment: { name: 'vm-validation-result.json', text },
      },
      'vm-validation-runner',
      run.id,
      guard,
    );
    return this.store.put('validationEvidence', {
      ...attached,
      runner: 'proxmox',
      definitionDigest: run.definitionDigest,
      simulated,
    });
  }
  decision(b) {
    const s = this.status(b),
      p = s.policy,
      missing = p.requiredScenarios.filter(
        (x) => s.matrix.find((m) => m.scenario === x)?.result !== 'passed',
      );
    return {
      enabled: p.enabled,
      policyRevision: p.revision,
      identityDigest: s.identity?.digest || null,
      scenarioEvidence: s.matrix.filter((m) => p.requiredScenarios.includes(m.scenario)),
      missing,
      invalidation: s.invalidation,
      allowed: !p.enabled || (!s.invalidation.length && !missing.length),
    };
  }
  override(b, updatesOnly, reason, actor) {
    reason = z.string().trim().min(10).max(2000).parse(reason);
    const decision = this.decision(b);
    if (!decision.identityDigest || decision.invalidation.length)
      fail('Rebuild changed or legacy inputs before requesting a validation override');
    const record = this.store.put('validationOverride', {
      tenantId: b.tenantId,
      buildId: b.id,
      updatesOnly,
      reason,
      actor,
      decisionDigest: hash(decision),
      decision,
      createdAt: new Date(this.store.now()).toISOString(),
    });
    this.store.audit(actor, b.tenantId, 'validation.override.created', record);
    return record;
  }
  activeOverrides(build, purpose) {
    const decision = this.decision(build);
    if (decision.allowed || !decision.identityDigest || decision.invalidation.length) return [];
    const digest = hash(decision);
    return this.store
      .all('validationOverride', build.tenantId)
      .filter(
        (row) =>
          row.buildId === build.id &&
          !row.publicationKey &&
          row.decisionDigest === digest &&
          (!purpose || row.updatesOnly === (purpose === 'update')),
      )
      .map(({ id, buildId, updatesOnly, reason, createdAt }) => ({
        id,
        buildId,
        updatesOnly,
        reason,
        createdAt,
      }));
  }
  assertPublish(b, payload) {
    if (templateTextBuild(b))
      fail('Publication blocked: ' + templateTextReason(b) + ' Then publish the new package.');
    assertInstallerVersion(this.store.get('build', b.id, b.tenantId) || b);
    assertPublishContext(this.store, b);
    if (isPatchBuild(b) && !payload.updatesOnly) fail(patchPurposeError);
    const decision = this.decision(b);
    if (decision.allowed) return decision;
    const o =
      payload.overrideId && this.store.get('validationOverride', payload.overrideId, b.tenantId);
    if (
      !o ||
      o.buildId !== b.id ||
      o.updatesOnly !== payload.updatesOnly ||
      o.decisionDigest !== hash(decision) ||
      (o.publicationKey && o.publicationKey !== payload.publicationKey)
    )
      fail(
        'Publication validation blocked: ' +
          [
            ...decision.invalidation,
            ...decision.missing.map((s) => s + ' requires passing endpoint evidence'),
          ].join('; '),
      );
    return { ...decision, allowed: true, overrideId: o.id };
  }
  claimOverride(b, payload) {
    const decision = this.assertPublish(b, payload);
    if (decision.overrideId) {
      const o = this.store.get('validationOverride', decision.overrideId, b.tenantId);
      this.store.put('validationOverride', { ...o, publicationKey: payload.publicationKey });
    }
    return decision;
  }
}

export function registerReadiness(app, scoped, { readiness, store, find, adminOnly }) {
  app.get('/api/curated', (_req, res) => res.json(readiness.curated()));
  scoped.get('/readiness', (req, res) => {
    const builds = new Map();
    for (const build of store.all('build', req.tenant.id)) {
      const list = builds.get(build.recipeId);
      if (list) list.push(build);
      else builds.set(build.recipeId, [build]);
    }
    for (const list of builds.values())
      list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const evidence = new Map();
    for (const row of store.all('validationEvidence', req.tenant.id)) {
      const list = evidence.get(row.buildId);
      if (list) list.push(row);
      else evidence.set(row.buildId, [row]);
    }
    const context = {
      builds,
      tenant: req.tenant,
      evidence,
      inputs: buildKeyInputs(readiness.root),
      runningAppSetting: runningAppSettings(store, req.tenant).setting,
    };
    res.json({
      scenarios,
      lifecycleScenarios,
      policy: readiness.policy(req.tenant.id),
      recipes: store.all('recipe', req.tenant.id).map((r) => readiness.recipeStatus(r, context)),
    });
  });
  scoped.put('/readiness/policy', adminOnly, (req, res) =>
    res.json(readiness.savePolicy(req.tenant.id, req.body, req.user.id)),
  );
  scoped.get('/builds/:id/readiness', (req, res) =>
    res.json(readiness.status(find('build', req.params.id, req.tenant.id))),
  );
  scoped.get('/builds/:id/validation-overrides', (req, res) => {
    if (req.user.role === 'viewer') fail('Viewers cannot use publication overrides', 403);
    const { purpose } = z
      .object({ purpose: z.enum(['install', 'update']).optional() })
      .strict()
      .parse(req.query);
    res.json({
      overrides: readiness.activeOverrides(find('build', req.params.id, req.tenant.id), purpose),
    });
  });
  scoped.get('/builds/:id/validation-request', async (req, res) => {
    const b = find('build', req.params.id, req.tenant.id),
      identity = buildIdentity(b);
    if (!identity || !(await evidenceArtifact(b)))
      fail('Rebuild to establish exact, intact provenance');
    res.json({
      schemaVersion: 1,
      tenantId: b.tenantId,
      buildId: b.id,
      identity,
      scenarios,
      packageDownload: `/api/tenants/${encodeURIComponent(b.tenantId)}/builds/${encodeURIComponent(b.id)}/download`,
      instructions:
        'Verify these hashes on an isolated endpoint before testing. Submit one result per scenario. This request does not execute anything.',
    });
  });
  scoped.post('/builds/:id/evidence', async (req, res) =>
    res
      .status(201)
      .json(
        await readiness.attach(find('build', req.params.id, req.tenant.id), req.body, req.user.id),
      ),
  );
  scoped.post('/builds/:id/validation-runs', async (req, res) => {
    const b = find('build', req.params.id, req.tenant.id),
      identity = buildIdentity(b);
    if (!identity || !(await evidenceArtifact(b)))
      fail('Rebuild to establish exact, intact provenance');
    const run = store.put('validationRun', {
      tenantId: b.tenantId,
      buildId: b.id,
      identityDigest: identity.digest,
      actor: req.user.id,
      status: 'awaiting-results',
      createdAt: new Date(store.now()).toISOString(),
    });
    store.audit(req.user.id, b.tenantId, 'validation.run.requested', {
      runId: run.id,
      buildId: b.id,
    });
    res.status(201).json({ ...run, identity, scenarios });
  });
  scoped.post('/validation-runs/:id/results', async (req, res) => {
    const run = find('validationRun', req.params.id, req.tenant.id),
      b = find('build', run.buildId, req.tenant.id);
    if (req.body.identityDigest !== run.identityDigest)
      fail('Runner result identity differs from requested build');
    const e = await readiness.attach(b, req.body, req.user.id, run.id);
    store.put('validationRun', { ...run, status: 'results-received', lastResultAt: e.recordedAt });
    res.status(201).json(e);
  });
  scoped.post('/builds/:id/validation-overrides', adminOnly, (req, res) => {
    const input = z
      .object({ updatesOnly: z.boolean(), reason: z.string() })
      .strict()
      .parse(req.body);
    res
      .status(201)
      .json(
        readiness.override(
          find('build', req.params.id, req.tenant.id),
          input.updatesOnly,
          input.reason,
          req.user.id,
        ),
      );
  });
  scoped.post('/evidence/:id/share', adminOnly, async (req, res) => {
    const e = find('validationEvidence', req.params.id, req.tenant.id),
      input = z
        .object({
          tenantId: z.string(),
          buildId: z.string(),
          reason: z.string().trim().min(10).max(2000),
        })
        .strict()
        .parse(req.body);
    if (!canAccess(req.user, input.tenantId))
      throw Object.assign(new Error('Customer not found'), { status: 404 });
    const target = find('build', input.buildId, input.tenantId),
      identity = buildIdentity(target);
    if (!identity || identity.digest !== e.identityDigest)
      fail(
        'Sharing requires the identical installer, recipe, profile, scripts, runtime and package',
      );
    const { id, updatedAt, sequence, ...copy } = e;
    const shared = store.put('validationEvidence', {
      ...copy,
      tenantId: target.tenantId,
      buildId: target.id,
      actor: req.user.id,
      sharedFrom: { tenantId: e.tenantId, evidenceId: e.id, actor: e.actor },
      shareReason: input.reason,
      recordedAt: new Date(store.now()).toISOString(),
      sequence:
        Math.max(
          0,
          ...store.all('validationEvidence', target.tenantId).map((e) => e.sequence || 0),
        ) + 1,
    });
    for (const t of new Set([e.tenantId, target.tenantId]))
      store.audit(req.user.id, t, 'validation.evidence.shared', {
        evidenceId: e.id,
        sharedId: shared.id,
        targetTenantId: target.tenantId,
        reason: input.reason,
      });
    res.status(201).json(shared);
  });
}
