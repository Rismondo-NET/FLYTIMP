import { assertRecipeWriteAllowed } from './installation-context.js';
import { assertRecipePreflight } from '../public/recipe-validation.js';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  revision,
  parsePortable,
  parsePortableInline,
  portableForReview,
  portableValidationResult,
  hasLegacyCredentialedUrl,
  exportProfile,
  resolveProfile,
  portableDiff,
  serializePortable,
} from './portable-profiles.js';
import { encrypt, decrypt } from './security.js';
import { recipeSaveSchema, discoveryKey } from './domain.js';
import { recipeIdentity } from './reuse.js';
import { signerTrustChange } from './signer-trust.js';
import { backgroundActivities } from './background-activity.js';
import { profileNameKey } from './profiles.js';
import { bridge } from './bridge.js';
import { AutomationDrift, registerAutomationDrift } from './automation-drift.js';
import { newQueuedJob } from './job-origin.js';
import { certificateDeploymentRequest } from './console-certificate.js';

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const reference = z.string().min(1).max(150);
const directory = z.string().nullable();
const planInput = z
  .object({
    document: z.union([z.string(), z.record(z.unknown())]),
    bindings: z.record(z.unknown()).default({}),
    profileId: reference.optional(),
    expectedRevision: z.string().regex(/^(absent|[a-f0-9]{64})$/),
    expectedDirectoryId: directory,
  })
  .strict();
const executeInput = z
  .object({
    reviewDigest: z.string().regex(/^[a-f0-9]{64}$/),
    expectedRevision: z.string(),
    expectedDirectoryId: directory,
  })
  .strict();
// Package jobs carry recipes, settings and results. Automation clients receive progress only.
const cleanPackageJob = (job, recipe) => ({
  id: job.id,
  tenantId: job.tenantId,
  kind: job.kind,
  status: job.status,
  origin: job.origin,
  recipeId: job.payload?.recipeId,
  application: recipe?.name || job.payload?.recipe?.name,
  buildId: job.payload?.buildId,
  createdAt: job.createdAt,
  startedAt: job.startedAt,
  finishedAt: job.finishedAt,
  updatedAt: job.updatedAt,
  message: job.message,
  error: job.error,
  code: job.code,
  waitReason: job.waitReason,
});
const packageJobQuery = z
  .object({
    status: z.string().min(1).max(40).optional(),
    kind: z.string().min(1).max(60).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    after: z.string().min(1).max(150).optional(),
  })
  .strict();
const cleanJob = (j) => ({
  id: j.id,
  tenantId: j.tenantId,
  planId: j.planId,
  status: j.status,
  createdAt: j.createdAt,
  finishedAt: j.finishedAt,
  result: j.result,
  error: j.error,
});
export class AutomationApi {
  /**
   * @param {import('./store.js').Store} store
   * @param {import('./automation-identities.js').AutomationIdentities} identities
   * @param {{key?: Buffer, root?: string, worker?: import('./worker.js').Worker, customSources?: import('./custom-sources.js').CustomSources, now?: () => number, runner?: typeof import('./bridge.js').bridge, desiredState?: import('./desired-configuration.js').DesiredConfiguration}} [options]
   */
  constructor(
    store,
    identities,
    { key, root, worker, customSources, now = store.now, runner = bridge, desiredState } = {},
  ) {
    this.store = store;
    this.identities = identities;
    this.key = key;
    this.root = root;
    this.worker = worker;
    this.customSources = customSources;
    this.now = now;
    this.runner = runner;
    this.desiredState = desiredState;
    this.requests = new Set();
    this.drift = new AutomationDrift(this);
  }
  tenant(context, id, action) {
    return this.identities.authorize(context, id, action);
  }
  profile(tenant, id) {
    const row = this.store.get('recipe', id, tenant.id);
    if (!row) fail('Profile not found', 404);
    return row;
  }
  validateRecipe(tenantId, recipe, old) {
    assertRecipeWriteAllowed(this.store, this.store.get('tenant', tenantId), recipe, old);
    if (recipe.source === 'github') this.worker.github.credentials(tenantId, recipe);
    const release =
      recipe.source === 'custom'
        ? this.customSources.discover(tenantId, recipe)
        : old && discoveryKey(old) === discoveryKey(recipe)
          ? this.store.get('release', tenantId + ':' + old.id, tenantId)
          : undefined;
    assertRecipePreflight(recipe, release);
  }
  profileRules(tenantId, recipe, old) {
    const peers = this.store
        .all('recipe', tenantId)
        .filter((r) => r.id !== old?.id && recipeIdentity(r) === recipeIdentity(recipe)),
      name = profileNameKey(recipe.profileName),
      isDefaultProfile =
        old?.isDefaultProfile ?? (!peers.some((r) => r.isDefaultProfile) && name === 'default');
    if (!isDefaultProfile && name === 'default')
      fail('Default is reserved for the original deployment profile');
    if (
      peers.some(
        (r) => profileNameKey(r.profileName) === name || (r.isDefaultProfile && isDefaultProfile),
      )
    )
      fail('This deployment profile already exists for this application variant');
    return isDefaultProfile;
  }
  export(context, tenantId, id, inline = undefined) {
    const tenant = this.tenant(context, tenantId, 'profiles:read'),
      row = this.profile(tenant, id),
      inlineWarnings = [];
    const document = exportProfile(row, {
      inline: parsePortableInline(inline),
      warnings: inlineWarnings,
    });
    return {
      profileId: row.id,
      revision: revision(row),
      document,
      ...(inlineWarnings.length ? { inlineWarnings } : {}),
    };
  }
  list(context, tenantId, query) {
    const tenant = this.tenant(context, tenantId, 'profiles:read'),
      { limit, after } = z
        .object({
          limit: z.coerce.number().int().min(1).max(100).default(50),
          after: z.string().max(150).default(''),
        })
        .parse(query);
    const rows = this.store
        .all('recipe', tenant.id)
        .sort((a, b) => a.id.localeCompare(b.id))
        .filter((r) => r.id.localeCompare(after) > 0),
      page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({
        id: r.id,
        name: r.name,
        profileName: r.profileName,
        revision: revision(r),
      })),
      nextCursor: rows.length > limit ? page.at(-1).id : null,
    };
  }
  idempotent(context, tenantId, operation, key, body, commit) {
    if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(key))
      fail('Supply an Idempotency-Key of 1–128 safe characters', 400);
    const id = revision([context.identityId, tenantId, key]),
      requestHash = revision([operation, body]),
      old = this.store.get('automationRequest', id, tenantId);
    if (old) {
      if (old.requestHash !== requestHash)
        fail('Idempotency key was already used with a different request');
      return old.response;
    }
    return this.store.transaction(() => {
      const response = commit();
      this.store.put('automationRequest', {
        id,
        tenantId,
        identityId: context.identityId,
        requestHash,
        response,
      });
      return response;
    });
  }
  async planProfile(context, tenantId, input, key) {
    const body = planInput.parse(input),
      tenant = this.tenant(context, tenantId, 'profiles:plan');
    const prior = this.store.get(
      'automationRequest',
      revision([context.identityId, tenantId, key]),
      tenantId,
    );
    if (prior)
      return this.publicPlan(
        this.idempotent(context, tenantId, 'profile-plan', key, body, () =>
          fail('Unexpected replay'),
        ),
      );
    if ((tenant.directoryId || null) !== body.expectedDirectoryId)
      fail('Customer directory changed');
    const old = body.profileId ? this.profile(tenant, body.profileId) : null;
    if ((old ? revision(old) : 'absent') !== body.expectedRevision)
      fail('Profile revision changed');
    const inputDocument = parsePortable(body.document),
      recipe = resolveProfile(inputDocument, body.bindings),
      inlineWarnings = [],
      document = portableForReview(inputDocument, inlineWarnings);
    this.profileRules(tenantId, recipe, old);
    this.validateRecipe(tenantId, recipe, old);
    if (Object.entries(recipe).some(([k, v]) => k.endsWith('Script') && v))
      await this.runner(this.root, 'ValidateRecipe', { recipe }, 60000);
    this.tenant(context, tenantId, 'profiles:plan');
    if (old && revision(this.profile(tenant, old.id)) !== body.expectedRevision)
      fail('Profile changed during validation');
    this.validateRecipe(tenantId, recipe, old);
    return this.idempotent(context, tenantId, 'profile-plan', key, body, () => {
      if (
        this.store
          .all('automationPlan', tenantId)
          .filter(
            (p) => ['planned', 'queued'].includes(p.status) && Date.parse(p.expiresAt) > this.now(),
          ).length >= 200
      )
        fail('This customer already has 200 active automation plans');
      const id = randomUUID(),
        profileId = old?.id || randomUUID(),
        createdAt = new Date(this.now()).toISOString(),
        expiresAt = new Date(this.now() + 3600000).toISOString(),
        resolvedHash = revision(recipe),
        reviewDigest = revision([
          id,
          tenantId,
          body.expectedDirectoryId,
          profileId,
          body.expectedRevision,
          document,
          resolvedHash,
          expiresAt,
        ]);
      const plan = {
        id,
        tenantId,
        identityId: context.identityId,
        generation: context.generation,
        actor: context.actor,
        kind: 'profile-import',
        profileId,
        expectedDirectoryId: body.expectedDirectoryId,
        expectedRevision: body.expectedRevision,
        createdAt,
        expiresAt,
        status: 'planned',
        reviewDigest,
        document,
        ...(inlineWarnings.length ? { inlineWarnings } : {}),
        changes: portableDiff(old ? exportProfile(old) : null, inputDocument),
        bindingFingerprints: Object.fromEntries(
          Object.entries(body.bindings).map(([k, v]) => [k, revision(v)]),
        ),
        resolvedHash,
        recipeEncrypted: encrypt(JSON.stringify(recipe), this.key),
      };
      this.store.put('automationPlan', plan);
      this.store.audit(context.actor, tenantId, 'automation.profile.planned', {
        planId: id,
        profileId,
        reviewDigest: plan.reviewDigest,
      });
      return this.publicPlan(plan);
    });
  }
  publicPlan(plan) {
    const { recipeEncrypted, identityId, generation, actor, ...safe } = plan;
    const inlineWarnings = [...(safe.inlineWarnings || [])];
    const document = portableForReview(safe.document, inlineWarnings);
    const protectValue = (field, value) => {
      if (!hasLegacyCredentialedUrl(field, value)) return value;
      if (!inlineWarnings.some((warning) => warning.field === field))
        inlineWarnings.push({ field, reason: 'credential-like-content' });
      return { redacted: true };
    };
    const changes = safe.changes.map(({ field, before, after }) => ({
      field,
      before: protectValue(field, before),
      after: protectValue(field, after),
    }));
    return { ...safe, document, changes, ...(inlineWarnings.length ? { inlineWarnings } : {}) };
  }
  plan(context, tenantId, id) {
    this.tenant(context, tenantId, 'profiles:read');
    const plan = this.store.get('automationPlan', id, tenantId);
    if (plan?.kind !== 'profile-import' || plan.identityId !== context.identityId)
      fail('Plan not found', 404);
    return this.publicPlan(plan);
  }
  guard(context, plan, action = 'profiles:apply') {
    const tenant = this.tenant(context, plan.tenantId, action);
    assertRecipeWriteAllowed(
      this.store,
      tenant,
      JSON.parse(decrypt(plan.recipeEncrypted, this.key)),
      this.store.get('recipe', plan.profileId, tenant.id),
    );
    if (plan.identityId !== context.identityId || plan.generation !== context.generation)
      fail('Plan belongs to a different credential', 403);
    if ((tenant.directoryId || null) !== plan.expectedDirectoryId)
      fail('Customer directory changed');
    if (Date.parse(plan.expiresAt) <= this.now()) fail('Reviewed plan expired');
    const old = this.store.get('recipe', plan.profileId, plan.tenantId);
    if ((old ? revision(old) : 'absent') !== plan.expectedRevision)
      fail('Profile revision changed; create a new plan');
    if (this.worker?.storage?.locked) fail('Storage maintenance is active');
    this.worker?.deployment?.assertLifecycleAvailable?.(plan.tenantId, undefined, plan.profileId);
    this.worker?.desiredConfiguration?.assertAvailable?.(plan.tenantId, undefined, plan.profileId);
    if (
      this.store
        .all('campaignTarget', plan.tenantId)
        .some(
          (target) =>
            target.recipeId === plan.profileId &&
            ['pending', 'running', 'waiting'].includes(target.status),
        )
    )
      fail('A customer campaign owns this profile; complete or cancel it before importing changes');
    return tenant;
  }
  execute(context, tenantId, id, input, key) {
    const body = executeInput.parse(input);
    this.tenant(context, tenantId, 'profiles:apply');
    const plan = this.store.get('automationPlan', id, tenantId);
    if (plan?.kind !== 'profile-import' || plan.identityId !== context.identityId)
      fail('Plan not found', 404);
    if (
      body.reviewDigest !== plan.reviewDigest ||
      body.expectedRevision !== plan.expectedRevision ||
      body.expectedDirectoryId !== plan.expectedDirectoryId
    )
      fail('The reviewed plan or revision does not match');
    return this.idempotent(context, tenantId, 'profile-execute:' + id, key, body, () => {
      if (plan.executionJobId)
        return cleanJob(this.store.get('automationJob', plan.executionJobId, tenantId));
      this.guard(context, plan);
      const job = this.store.put(
        'automationJob',
        newQueuedJob('operator', {
          tenantId,
          planId: id,
          identityId: context.identityId,
          generation: context.generation,
          actor: context.actor,
          createdAt: new Date(this.now()).toISOString(),
        }),
      );
      this.store.put('automationPlan', { ...plan, status: 'queued', executionJobId: job.id });
      this.store.audit(context.actor, tenantId, 'automation.profile.execution.requested', {
        planId: id,
        jobId: job.id,
      });
      return cleanJob(job);
    });
  }
  job(context, tenantId, id) {
    this.tenant(context, tenantId, 'jobs:read');
    const job = this.store.get('automationJob', id, tenantId);
    if (!job || job.identityId !== context.identityId) fail('Job not found', 404);
    return cleanJob(job);
  }
  packageJobs(context, tenantId, query, present) {
    const tenant = this.tenant(context, tenantId, 'package-jobs:read'),
      { status, kind, limit, after } = packageJobQuery.parse(query);
    // Newest first. The cursor is resolved before filtering because its status can change.
    const rows = this.store.overviews('job', tenant.id).reverse(),
      start = after ? rows.findIndex((job) => job.id === after) + 1 : 0;
    if (after && !start) fail('Unknown cursor; list the jobs again from the start', 400);
    const matches = rows
        .slice(start)
        .filter((job) => (!status || job.status === status) && (!kind || job.kind === kind)),
      page = matches.slice(0, limit);
    return {
      items: page.map((job) => this.presentPackageJob(tenant, job, present)),
      nextCursor: matches.length > limit ? page.at(-1).id : null,
    };
  }
  packageJob(context, tenantId, id, present) {
    const tenant = this.tenant(context, tenantId, 'package-jobs:read'),
      job = this.store.get('job', id, tenant.id);
    if (!job) fail('Job not found', 404);
    return this.presentPackageJob(tenant, job, present);
  }
  presentPackageJob(tenant, job, present) {
    const recipe = job.payload?.recipeId
      ? this.store.get('recipe', job.payload.recipeId, tenant.id)
      : null;
    return cleanPackageJob(present(job), recipe);
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const job of this.store.all('automationJob').filter((j) => j.status === 'queued')) {
        const plan = this.store.get('automationPlan', job.planId, job.tenantId),
          context = { identityId: job.identityId, generation: job.generation, actor: job.actor };
        try {
          const tenant = this.guard(context, plan),
            recipe = recipeSaveSchema.parse(JSON.parse(decrypt(plan.recipeEncrypted, this.key)));
          if (revision(recipe) !== plan.resolvedHash) fail('Saved recipe integrity changed');
          this.validateRecipe(
            job.tenantId,
            recipe,
            this.store.get('recipe', plan.profileId, job.tenantId),
          );
          this.guard(context, plan);
          this.store.transaction(() => {
            const old = this.store.get('recipe', plan.profileId, job.tenantId),
              isDefaultProfile = this.profileRules(job.tenantId, recipe, old);
            const metadata = { ...old };
            for (const key of Object.keys(recipeSaveSchema.innerType().shape)) delete metadata[key];
            const saved = this.store.put('recipe', {
              ...metadata,
              ...recipe,
              id: plan.profileId,
              tenantId: tenant.id,
              isDefaultProfile,
            });
            if (old && discoveryKey(old) !== discoveryKey(saved))
              this.store.remove('release', `${tenant.id}:${saved.id}`);
            const finishedAt = new Date(this.now()).toISOString();
            this.store.put('automationJob', {
              ...job,
              status: 'completed',
              finishedAt,
              result: { profileId: saved.id, revision: revision(saved), externalWrites: 0 },
            });
            this.store.put('automationPlan', {
              ...plan,
              status: 'completed',
              completedAt: finishedAt,
            });
            this.store.audit(job.actor, job.tenantId, 'automation.profile.applied', {
              planId: plan.id,
              jobId: job.id,
              profileId: saved.id,
              revision: revision(saved),
              ...signerTrustChange(old, saved),
            });
          });
        } catch (error) {
          const contextFailure = [
              'USER_INSTALLATIONS_DISABLED',
              'INSTALL_CONTEXT_IMMUTABLE',
            ].includes(error.code),
            code = contextFailure
              ? error.code
              : error.status === 401
                ? 'AUTHORIZATION_REVOKED'
                : 'PLAN_REVALIDATION_FAILED';
          this.store.put('automationJob', {
            ...job,
            status: error.status === 401 ? 'cancelled' : 'failed',
            finishedAt: new Date(this.now()).toISOString(),
            error: {
              code,
              message: contextFailure
                ? error.message
                : 'Execution stopped. Review credential authorization, profile revision, custom content, lifecycle conflicts and plan expiry before creating a new plan.',
            },
          });
          this.store.audit(job.actor, job.tenantId, 'automation.profile.execution.failed', {
            jobId: job.id,
            planId: job.planId,
            code,
          });
        }
      }
    } finally {
      this.busy = false;
    }
  }
}
const platformRequests = {
  check: z.object({}).strict(),
  prepare: z.object({ key: z.string().min(1).max(64) }).strict(),
  install: z
    .object({ operationId: z.string().min(1).max(64), version: z.string().min(1).max(64) })
    .strict(),
  recover: z
    .object({
      operationId: z.string().min(1).max(64),
      version: z.string().min(1).max(64),
      confirm: z.boolean(),
    })
    .strict(),
};
/**
 * The platform update service keeps its own state machine and safety rules; these routes
 * only authorize the credential and name it as the actor.
 * @param {import('express').Router} router
 * @param {import('./automation-identities.js').AutomationIdentities} identities
 * @param {import('./platform-updates.js').PlatformUpdates} updates
 */
function registerAutomationPlatform(router, identities, updates) {
  const base = '/platform-updates';
  // A credential sees no customer and no host path: running package work gets a generic name,
  // and the backup location stays in the console. Browser progress monitoring needs a session
  // cookie, so it never applies to a credential.
  const known = new Set(Object.values(backgroundActivities).map((activity) => activity.label)),
    packageWork = 'In progress · Package job. Wait for this work to finish.';
  const generic = (text) => {
    if (typeof text !== 'string') return text;
    // Replace the running job's exact label first; names can hold any character.
    const label = updates.worker?.queueActivity?.jobLabel,
      exact = label
        ? text.split(`In progress · ${label}. Wait for this work to finish.`).join(packageWork)
        : text;
    return exact.replace(
      /In progress · ([\s\S]+?)\. Wait for this work to finish\./g,
      (match, name) => (known.has(name) ? match : packageWork),
    );
  };
  const view = (status) => {
    const jobs = status.jobs?.map((job) => {
        if (!job.packageJobId) return job;
        const { packageJobId, ...rest } = job;
        return { ...rest, application: 'Package job', message: packageWork };
      }),
      blockers = status.blockers?.map(generic);
    const result = { ...status, ...(jobs ? { jobs } : {}), ...(blockers ? { blockers } : {}) };
    if (!status.operation) return result;
    const { monitoringAvailable, backup, ...operation } = status.operation;
    return { ...result, operation };
  };
  router.get(base, async (req, res) => {
    identities.authorizePlatform(req.automation, 'platform:read');
    await updates.reconcile();
    identities.authorizePlatform(req.automation, 'platform:read');
    res.json(view(updates.status()));
  });
  const write = (name, status, run) =>
    router.post(base + '/' + name, async (req, res) => {
      identities.authorizePlatform(req.automation, 'platform-updates:write');
      const body = platformRequests[name].parse(req.body ?? {});
      const { actor } = /** @type {{ actor: string }} */ (/** @type {unknown} */ (req.automation));
      let result;
      try {
        result = await run(actor, body);
      } catch (error) {
        // Refusals list the blocking work; keep customer applications out of them too.
        if (error instanceof Error) error.message = generic(error.message);
        throw error;
      }
      res.status(status).json(view(result));
    });
  write('check', 200, (actor) => updates.check(actor));
  write('prepare', 202, (actor, body) => updates.prepare(actor, body.key));
  write('install', 202, (actor, body) => updates.install(actor, body.operationId, body.version));
  write('recover', 202, (actor, body) => updates.recover(actor, body));
}
/**
 * @param {import('express').Router} router
 * @param {import('./automation-identities.js').AutomationIdentities} identities
 * @param {import('./console-certificate.js').ConsoleCertificate} certificates
 */
function registerAutomationCertificate(router, identities, certificates) {
  const base = '/platform-certificate',
    reader = (req) => identities.authorizePlatform(req.automation, 'platform-certificate:read');
  router.get(base, async (req, res) => {
    reader(req);
    const status = await certificates.status();
    const { expiresAt, actions } = reader(req);
    res.json({
      ...status,
      credential: {
        expiresAt,
        actions: actions.filter((action) => action.startsWith('platform-certificate:')),
      },
    });
  });
  router.get(base + '/deployments/:deploymentId', async (req, res) => {
    reader(req);
    const deployment = await certificates.deployment(String(req.params.deploymentId).toLowerCase());
    reader(req);
    if (!deployment)
      return res.status(404).json({
        error: 'Certificate deployment not found',
        code: 'DEPLOYMENT_NOT_FOUND',
      });
    res.json(deployment);
  });
  router.post(base + '/deployments', async (req, res) => {
    const authorize = () =>
      identities.authorizePlatform(req.automation, 'platform-certificate:write');
    authorize();
    const input =
      /** @type {{deploymentId: string, fingerprint: string, expectedFingerprint: string, pfx: string, password: string}} */ (
        certificateDeploymentRequest.parse(req.body ?? {})
      );
    const { actor } = /** @type {{ actor: string }} */ (/** @type {unknown} */ (req.automation));
    const deployment = await certificates.deploy(actor, input, authorize);
    res.status(deployment.state === 'installing' ? 202 : 200).json(deployment);
  });
}
export function registerAutomationApi(
  app,
  service,
  { openapi, reads, operations, platformUpdates, consoleCertificate, presentJob },
) {
  const router = express.Router();
  router.use((req, res, next) => {
    try {
      req.automation = service.identities.authenticate(req);
      next();
    } catch (error) {
      if (error.status === 429) res.set('Retry-After', '60');
      next(error);
    }
  });
  router.get('/openapi.json', (_req, res) => res.json(openapi));
  router.get('/customers', (req, res) => {
    res.json({
      items: service.identities.customers(req.automation).map((tenant) => ({
        id: tenant.id,
        name: tenant.name,
        directoryId: tenant.directoryId || null,
      })),
    });
  });
  router.get('/customers/:tenantId/profiles', (req, res) =>
    res.json(service.list(req.automation, req.params.tenantId, req.query)),
  );
  router.get('/customers/:tenantId/profiles/:id/export', (req, res) => {
    const result = service.export(
      req.automation,
      req.params.tenantId,
      req.params.id,
      req.query.inline,
    );
    res.set('ETag', '"' + result.revision + '"');
    if (req.query.format === 'yaml') {
      if (result.inlineWarnings)
        res.set('X-FLYTIMP-Inline-Warnings', JSON.stringify(result.inlineWarnings));
      return res.type('application/yaml').send(serializePortable(result.document, 'yaml'));
    }
    res.json(result);
  });
  router.post('/customers/:tenantId/profiles/validate', (req, res) => {
    service.tenant(req.automation, req.params.tenantId, 'profiles:read');
    const input = z
      .object({ document: z.union([z.string(), z.record(z.unknown())]) })
      .strict()
      .parse(req.body);
    res.json({
      valid: true,
      ...portableValidationResult(parsePortable(input.document)),
      externalWrites: 0,
    });
  });
  router.post('/customers/:tenantId/profile-plans', async (req, res) =>
    res
      .status(201)
      .json(
        await service.planProfile(
          req.automation,
          req.params.tenantId,
          req.body,
          req.get('Idempotency-Key'),
        ),
      ),
  );
  router.get('/customers/:tenantId/profile-plans/:id', (req, res) =>
    res.json(service.plan(req.automation, req.params.tenantId, req.params.id)),
  );
  router.post('/customers/:tenantId/profile-plans/:id/execute', (req, res) =>
    res
      .status(202)
      .json(
        service.execute(
          req.automation,
          req.params.tenantId,
          req.params.id,
          req.body,
          req.get('Idempotency-Key'),
        ),
      ),
  );
  router.get('/customers/:tenantId/jobs/:id', (req, res) =>
    res.json(service.job(req.automation, req.params.tenantId, req.params.id)),
  );
  router.get('/customers/:tenantId/package-jobs', (req, res) =>
    res.json(service.packageJobs(req.automation, req.params.tenantId, req.query, presentJob)),
  );
  router.get('/customers/:tenantId/package-jobs/:id', (req, res) =>
    res.json(service.packageJob(req.automation, req.params.tenantId, req.params.id, presentJob)),
  );
  registerAutomationPlatform(router, service.identities, platformUpdates);
  registerAutomationCertificate(router, service.identities, consoleCertificate);
  registerAutomationDrift(router, service.drift);
  for (const [name, read] of Object.entries(reads))
    router.get('/customers/:tenantId/' + name, (req, res) =>
      res.json(read(service.tenant(req.automation, req.params.tenantId, name + ':read'))),
    );
  operations.register(router);
  router.use((_req, res) => res.status(404).json({ error: 'Unknown automation API operation' }));
  app.use('/api/automation/v1', router);
}
