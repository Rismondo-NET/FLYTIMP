import {
  effectiveContext,
  liveContext,
  assertRelationshipContext,
} from './installation-context.js';
import { z } from 'zod';
import { uuid } from './domain.js';
import { dependenciesSchema } from './deployment.js';

const fail = (message) => {
  throw Object.assign(Error(message), { status: 409 });
};
const inputSchema = z
  .object({
    expectedDirectoryId: uuid,
    revision: z.number().int().min(0),
    enabled: z.boolean(),
    dependencies: dependenciesSchema,
  })
  .strict();
const same = (a, b) =>
  JSON.stringify(a.map((d) => [d.appId, d.mode]).sort()) ===
  JSON.stringify(b.map((d) => [d.appId, d.mode]).sort());

// Tenant-local Intune IDs stay outside portable recipes and shared library exports.
export class ProfileDependencies {
  constructor(store, deployment) {
    this.store = store;
    this.deployment = deployment;
  }
  record(tenant, recipeId) {
    return this.store.get('profileDependencies', tenant.id + ':' + recipeId, tenant.id);
  }
  directory(tenant) {
    if (
      !tenant.directoryId ||
      this.store.get('tenant', tenant.id)?.directoryId !== tenant.directoryId
    )
      fail('Customer directory changed. Reload dependency settings.');
  }
  view(tenant, recipeId) {
    const p = this.record(tenant, recipeId),
      stale = !!p && p.directoryId !== tenant.directoryId;
    return {
      directoryId: tenant.directoryId,
      revision: p?.revision || 0,
      enabled: !stale && !!p?.enabled,
      dependencies: stale ? [] : p?.dependencies || [],
      stale,
    };
  }
  async prepare(tenant, recipeId, input, recipe = this.store.get('recipe', recipeId, tenant.id)) {
    if (input === undefined) return null;
    const data = inputSchema.parse(input);
    this.directory(tenant);
    if (data.expectedDirectoryId !== tenant.directoryId)
      fail('Customer directory changed. Reload dependency settings.');
    const guard = () => {
      this.directory(tenant);
      if ((this.record(tenant, recipeId)?.revision || 0) !== data.revision)
        fail('Dependency settings changed. Reload the application before saving.');
      this.deployment.assertLifecycleAvailable?.(tenant.id, undefined, recipeId);
    };
    guard();
    const dependencies = [];
    for (const d of data.dependencies) {
      if (!data.enabled) {
        dependencies.push({
          ...d,
          name:
            this.record(tenant, recipeId)?.dependencies.find((p) => p.appId === d.appId)?.name ||
            d.appId,
        });
        continue;
      }
      this.deployment.assertLifecycleAvailable?.(tenant.id, d.appId);
      if (
        this.store
          .all('publication', tenant.id)
          .some((p) => !p.deletedAt && p.recipeId === recipeId && p.appId === d.appId)
      )
        fail('An application cannot depend on its own published versions.');
      if (
        d.mode === 'autoInstall' &&
        this.store.all('publication', tenant.id).some((p) => p.appId === d.appId && p.updatesOnly)
      )
        fail(
          'An update-only app cannot install a missing prerequisite. Choose its installation app or Require already installed.',
        );
      const app = await this.deployment.app(tenant, d.appId);
      guard();
      // https://learn.microsoft.com/en-us/intune/app-management/deployment/add-win32#step-5-dependencies
      assertRelationshipContext(effectiveContext(recipe), liveContext(app), { dependency: true });
      dependencies.push({
        ...d,
        name: app.displayName || d.appId,
        version: app.displayVersion || '',
      });
    }
    return {
      guard,
      value: {
        enabled: data.enabled,
        dependencies,
        revision: data.revision + 1,
        directoryId: tenant.directoryId,
      },
    };
  }
  save(tenant, recipeId, prepared, actor) {
    if (!prepared) return;
    prepared.guard();
    const saved = this.store.put('profileDependencies', {
      ...prepared.value,
      id: tenant.id + ':' + recipeId,
      tenantId: tenant.id,
      recipeId,
    });
    this.store.audit(actor, tenant.id, 'profile.dependencies.saved', {
      recipeId,
      enabled: saved.enabled,
      dependencies: saved.dependencies,
    });
    return saved;
  }
  clone(tenant, from, to) {
    const p = this.record(tenant, from);
    if (p?.directoryId === tenant.directoryId)
      this.store.put('profileDependencies', {
        ...p,
        id: tenant.id + ':' + to,
        recipeId: to,
        revision: 1,
      });
  }
  async applyPublication(tenant, publication, { beforeWrite = () => {} } = {}) {
    let current = this.store.get('publication', publication.id, tenant.id),
      snapshot = current?.dependencyConfiguration;
    const guard = () => {
      beforeWrite();
      this.directory(tenant);
      const p = this.store.get('publication', publication.id, tenant.id);
      if (!p || p.deletedAt || p.appId !== publication.appId || p.configurationStatus !== 'pending')
        fail('Publication changed during dependency configuration.');
      this.deployment.configurationGuard?.(tenant.id, publication.appId, publication.recipeId);
    };
    if (!snapshot) {
      const policy = this.record(tenant, publication.recipeId);
      if (policy && policy.directoryId !== tenant.directoryId)
        fail('Review dependency settings after reconnecting this customer.');
      snapshot = {
        directoryId: tenant.directoryId,
        enabled: !!policy?.enabled,
        revision: policy?.revision || 0,
        dependencies: policy?.dependencies || [],
      };
      // Preserve an unmanaged publication without requiring a connected directory.
      if (!snapshot.enabled) {
        this.store.put('publication', { ...current, dependencyConfiguration: snapshot });
        return;
      }
      guard();
      const live = await this.deployment.dependencies(tenant, publication.appId);
      guard();
      snapshot.beforeRevision = live.revision;
      current = this.store.get('publication', publication.id, tenant.id);
      this.store.put('publication', { ...current, dependencyConfiguration: snapshot });
    }
    if (!snapshot.enabled) return;
    if (snapshot.directoryId !== tenant.directoryId)
      fail('Dependencies were reviewed for another customer directory.');
    guard();
    const live = await this.deployment.dependencies(tenant, publication.appId);
    guard();
    if (same(live.dependencies, snapshot.dependencies)) return;
    if (live.revision !== snapshot.beforeRevision)
      fail(
        'Intune dependencies changed during publication configuration. Review the existing app before retrying.',
      );
    await this.deployment.setDependencies(
      tenant,
      publication.appId,
      {
        revision: live.revision,
        dependencies: snapshot.dependencies.map(({ appId, mode }) => ({ appId, mode })),
      },
      'worker',
      { beforeWrite: guard, configuration: true },
    );
    guard();
  }
}
