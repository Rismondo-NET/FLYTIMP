import { z } from 'zod';
import { hash } from './reuse.js';
import {
  customerIntunePolicy,
  customerIntuneAuthorization,
  intunePolicyContext,
  intunePolicyKey,
  nextIntunePolicyRevision,
} from './intune-retention-policy.js';

const fail = (message) => {
  throw Object.assign(Error(message), { status: 409 });
};
const policySchema = z
  .object({
    enabled: z.boolean(),
    keepVersions: z.number().int().min(1).max(50),
    minAgeDays: z.number().int().min(0).max(3650),
    intervalHours: z.number().int().min(1).max(168),
    maxDeletionsPerRun: z.number().int().min(1).max(100),
    revision: z.number().int().nonnegative(),
  })
  .strict();
export class CustomerIntuneRetention {
  constructor(retention) {
    this.retention = retention;
    this.store = retention.store;
  }
  policy(tenant) {
    return customerIntunePolicy(this.store, tenant);
  }
  authorization(tenant) {
    return customerIntuneAuthorization(this.store, tenant);
  }
  state(tenant) {
    return {
      policy: this.policy(tenant),
      automation: this.authorization(tenant),
      directoryId: tenant.directoryId || '',
    };
  }
  binding(tenant) {
    return hash(
      [
        'customerIntuneRetention',
        'customerIntuneRetentionAutomation',
        'recipe',
        'intuneRetention',
        'profileRetention',
      ].map((kind) => this.store.all(kind, tenant.id)),
    );
  }
  async preview(tenant, input) {
    const proposed = policySchema.parse(input),
      old = this.policy(tenant),
      binding = this.binding(tenant);
    this.retention.assertDirectory(tenant);
    if (!tenant.directoryId) fail('Connect this customer before configuring Intune retention.');
    if (old.revision !== proposed.revision)
      fail('Customer Intune policy changed. Review it again.');
    const policy = {
        ...old,
        ...proposed,
        revision:
          Math.max(
            old.revision,
            this.store.get('customerIntuneRetention', tenant.id, tenant.id)?.revision || 0,
          ) + 1,
      },
      applications = [],
      reads = this.retention.previewReads(tenant);
    for (const recipe of this.store.all('recipe', tenant.id)) {
      const context = intunePolicyContext(this.store, tenant, recipe.id);
      if (context.policy.source !== 'customer') {
        applications.push({
          id: recipe.id,
          name: recipe.name,
          profileName: recipe.profileName,
          source: context.combined ? 'combined' : 'intune',
          entries: [],
        });
        continue;
      }
      const plan = await this.retention.preview(tenant, recipe.id, {
        automatic: true,
        intuneOnly: true,
        reads,
        policyOverride: {
          ...context.policy,
          ...policy,
          id: tenant.id + ':' + recipe.id,
          recipeId: recipe.id,
          source: 'customer',
        },
      });
      applications.push({
        id: recipe.id,
        name: recipe.name,
        profileName: recipe.profileName,
        source: 'customer',
        entries: plan.entries,
      });
    }
    this.retention.assertDirectory(tenant);
    if (binding !== this.binding(tenant))
      fail('Customer retention settings or applications changed during review. Review again.');
    return {
      policy,
      applications,
      directoryId: tenant.directoryId,
      revision: hash({ binding, policy, applications }),
    };
  }
  async save(tenant, input, actor) {
    const data = z
      .object({ policy: policySchema, revision: z.string(), confirm: z.literal(true) })
      .strict()
      .parse(input);
    const plan = await this.preview(tenant, data.policy);
    if (plan.revision !== data.revision)
      fail('Customer retention preview changed. Review it again.');
    const generation =
        (this.store.get('customerIntuneRetentionAutomation', tenant.id, tenant.id)?.generation ||
          0) + 1,
      now = this.retention.intuneAutomatic.now();
    this.store.transaction(() => {
      this.store.put('customerIntuneRetention', plan.policy);
      this.store.put('customerIntuneRetentionAutomation', {
        id: tenant.id,
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        enabled: plan.policy.enabled,
        policyRevision: plan.policy.revision,
        generation,
        actor,
        authorizedAt: new Date(now).toISOString(),
        nextRunAt: now + plan.policy.intervalHours * 3600000,
      });
      this.store.audit(actor, tenant.id, 'intune.retention.customer.saved', {
        policy: plan.policy,
        previewRevision: plan.revision,
        applications: plan.applications.map((a) => ({ id: a.id, source: a.source })),
        includesFutureApplications: true,
      });
    });
    this.sync(tenant);
    return this.state(tenant);
  }
  disable(tenant, actor) {
    this.retention.assertDirectory(tenant);
    const old = this.store.get('customerIntuneRetentionAutomation', tenant.id, tenant.id);
    this.store.put('customerIntuneRetentionAutomation', {
      ...old,
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId || '',
      enabled: false,
      generation: (old?.generation || 0) + 1,
    });
    this.sync(tenant);
    this.store.audit(actor, tenant.id, 'intune.retention.customer.disabled', {});
    return this.state(tenant);
  }
  sync(tenant) {
    const authorization = this.authorization(tenant),
      recipes = this.store.all('recipe', tenant.id),
      inheriting = new Set(
        recipes
          .filter((r) => intunePolicyContext(this.store, tenant, r.id).policy.source === 'customer')
          .map((r) => r.id),
      );
    for (const row of this.store
      .all('intuneRetentionAutomation', tenant.id)
      .filter((r) => r.customerGeneration && r.enabled))
      if (!authorization.enabled || !inheriting.has(row.recipeId))
        this.store.put('intuneRetentionAutomation', {
          ...row,
          enabled: false,
          generation: (row.generation || 0) + 1,
          status: 'disabled',
        });
    if (!authorization.enabled) return;
    const automatic = this.retention.intuneAutomatic,
      policy = this.policy(tenant);
    for (const recipe of recipes) {
      const effective = this.retention.intunePolicy(tenant, recipe.id);
      if (effective.source !== 'customer') continue;
      const old = automatic.record(tenant, recipe.id),
        policyKey = intunePolicyKey(effective);
      if (automatic.matches(tenant, recipe.id, old)) continue;
      this.store.put(automatic.kind, {
        id: tenant.id + ':' + recipe.id,
        tenantId: tenant.id,
        recipeId: recipe.id,
        directoryId: tenant.directoryId,
        enabled: true,
        generation: (old?.generation || 0) + 1,
        policyRevision: effective.revision,
        policyKey,
        customerGeneration: authorization.generation,
        intervalHours: policy.intervalHours,
        maxDeletionsPerRun: policy.maxDeletionsPerRun,
        actor: authorization.actor,
        status: 'scheduled',
        authorizedAt: authorization.authorizedAt,
        nextRunAt: Math.max(
          authorization.nextRunAt,
          automatic.now() + policy.intervalHours * 3600000,
        ),
      });
    }
  }
  async inheritPreview(tenant, recipeId) {
    if (!tenant.directoryId) fail('Connect this customer before configuring Intune retention.');
    this.retention.recipe(tenant, recipeId);
    const binding = this.binding(tenant);
    const marker = {
      id: tenant.id + ':' + recipeId,
      tenantId: tenant.id,
      recipeId,
      directoryId: tenant.directoryId,
      mode: 'inherit',
      revision: nextIntunePolicyRevision(this.store, tenant, recipeId, this.policy(tenant)),
    };
    const policy = {
      ...this.policy(tenant),
      ...marker,
      source: 'customer',
      inheritRevision: marker.revision,
      revision: this.policy(tenant).revision,
      localArtifacts: false,
      intuneApps: true,
      protectedVersions: [],
    };
    const plan = await this.retention.preview(tenant, recipeId, {
      automatic: true,
      intuneOnly: true,
      policyOverride: policy,
    });
    if (binding !== this.binding(tenant))
      fail('Retention settings changed during review. Review again.');
    return {
      ...plan,
      marker,
      automation: this.authorization(tenant),
      revision: hash({ binding, plan }),
    };
  }
  async inherit(tenant, recipeId, input, actor) {
    const data = z
        .object({ revision: z.string(), confirm: z.literal(true) })
        .strict()
        .parse(input),
      plan = await this.inheritPreview(tenant, recipeId);
    if (data.revision !== plan.revision) fail('Customer retention preview changed. Review again.');
    this.retention.assertAvailable(tenant.id, null, recipeId);
    this.store.transaction(() => {
      this.store.put('intuneRetention', plan.marker);
      const old = this.retention.intuneAutomatic.record(tenant, recipeId);
      if (old)
        this.store.put('intuneRetentionAutomation', {
          ...old,
          enabled: false,
          generation: (old.generation || 0) + 1,
          status: 'disabled',
        });
      this.store.audit(actor, tenant.id, 'intune.retention.inherited', {
        recipeId,
        policy: plan.policy,
      });
    });
    this.sync(tenant);
    return this.retention.intunePolicy(tenant, recipeId);
  }
}
