import { queueFollowupCheck } from './winget-check.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import {
  effectiveContext,
  compatibility,
  sourceScope,
  assertRecipeWriteAllowed,
} from './installation-context.js';
import { recipeRewriteSchema } from './domain.js';
import { matchesInstallerFamilyFilters } from './catalogue.js';
import { hash, recipeIdentity } from './reuse.js';
import { assertRecipePreflight } from '../public/recipe-validation.js';

const fail = (message) => {
  throw Object.assign(Error(message), { status: 409 });
};
const fields = (r) => ({
  installerType: r.filters?.installerType,
  installArgs: r.installArgs || '',
  installArgsMode: r.installArgsMode,
  archiveInstaller: r.archiveInstaller || '',
  detection:
    r.detectionMode === 'custom'
      ? r.detectionScript
      : r.detectionRegistryKey ||
        (r.detectionPath
          ? r.detectionPath + '\\' + r.detectionFile
          : 'Automatic installed application identity'),
  uninstall:
    r.uninstallScript ||
    r.uninstallRegistryKey ||
    r.uninstallFile ||
    r.uninstallMode ||
    'Automatic',
  uninstallArgs: r.uninstallArgs || '',
});

export class InstallerFamilies {
  constructor(store, catalogue, worker) {
    this.store = store;
    this.catalogue = catalogue;
    this.worker = worker;
  }
  guard(tenant, recipeId) {
    this.worker.deployment?.assertLifecycleAvailable?.(tenant.id, undefined, recipeId);
    if (
      this.store
        .all('job', tenant.id)
        .some(
          (j) =>
            j.payload.recipeId === recipeId &&
            ['build', 'publish'].includes(j.kind) &&
            ['queued', 'running'].includes(j.status),
        )
    )
      fail(
        'Wait for this profile’s package build or publication before switching installer family.',
      );
  }
  async review(tenant, recipeId, input) {
    const { variantKey } = z
      .object({ variantKey: z.string().length(64) })
      .strict()
      .parse(input);
    const current = this.store.get('recipe', recipeId, tenant.id);
    if (!current) throw Object.assign(Error('Profile not found'), { status: 404 });
    if (current.source !== 'winget')
      fail('This source does not describe a reviewed installer-family alternative.');
    this.guard(tenant, recipeId);
    const { variants } = await this.catalogue.variants(
      'winget',
      current.wingetId,
      current.architecture,
      { context: effectiveContext(current), fresh: true },
    );
    const variant = variants.find((v) => hash(v) === variantKey);
    if (!variant?.supported || !compatibility(variant, effectiveContext(current)).compatible)
      fail('The selected installer changed or is incompatible. Check the source and review again.');
    if (!current.filters?.installerType || variant.installerType === current.filters.installerType)
      fail('Choose a different installer family.');
    if (!matchesInstallerFamilyFilters(current.filters, variant, variants))
      fail('The alternative does not match this profile’s other source filters.');
    const keepOverride = current.installArgsMode === 'override';
    const filters = {
      ...current.filters,
      installerType: variant.installerType,
      scope: sourceScope(variant),
    };
    if (!['msix', 'appx'].includes(variant.type)) delete filters.packageFormat;
    const proposed = recipeRewriteSchema.parse({
      ...current,
      filters,
      installMode: 'automatic',
      archiveInstaller: variant.archiveInstaller,
      installScript: '',
      uninstallScript: '',
      repairScript: '',
      uninstallMode: 'automatic',
      uninstallFile: '',
      uninstallArgs: '',
      uninstallRegistryKey: undefined,
      detectionMode: 'automatic',
      detectionScript: '',
      requirementScript: '',
      detectionPath: '',
      detectionFile: '',
      detectionRegistryKey: undefined,
      ...variant.recipeDefaults,
      installArgs: keepOverride ? current.installArgs : '',
      installArgsMode: keepOverride ? 'override' : 'source',
      upgradeBehaviorOverride: undefined,
      // Context is immutable even when a reviewed catalogue default supplies other settings.
      installContext: current.installContext,
    });
    assertRecipeWriteAllowed(this.store, tenant, proposed, current);
    assertRecipePreflight(proposed, variant);
    this.guard(tenant, recipeId);
    if (this.store.get('recipe', recipeId, tenant.id)?.updatedAt !== current.updatedAt)
      fail('This profile changed. Review the switch again.');
    const previousPublicationIds = this.store
      .all('publication', tenant.id)
      .filter((p) => p.recipeId === recipeId && p.appId && !p.deletedAt)
      .map((p) => p.id)
      .sort();
    if (previousPublicationIds.length > 10)
      fail('Retire older apps before switching: Intune permits at most ten superseded apps.');
    return {
      variantKey,
      reviewToken: hash({ current, variant, previousPublicationIds }),
      before: fields(current),
      after: fields(proposed),
      proposed,
      previousPublicationIds,
      scope: sourceScope(variant),
      deviceEffect:
        'The next published app supersedes this profile’s previous apps and uninstalls the superseded app before installing the new family. Devices keep the old family until the new app reaches their assignments. ' +
        (keepOverride
          ? 'The saved custom install arguments will be kept. Check that they work with the new installer family.'
          : 'The profile will use the selected release’s install arguments.'),
    };
  }
  async confirm(tenant, recipeId, input, actor) {
    const { variantKey, reviewToken } = z
      .object({ variantKey: z.string().length(64), reviewToken: z.string().length(64) })
      .strict()
      .parse(input);
    const review = await this.review(tenant, recipeId, { variantKey });
    if (review.reviewToken !== reviewToken)
      fail('The source, profile or publication history changed. Review the switch again.');
    return this.store.transaction(() => {
      const current = this.store.get('recipe', recipeId, tenant.id);
      const change = {
        id: randomUUID(),
        at: new Date(this.store.now()).toISOString(),
        before: review.before,
        after: review.after,
        previousPublicationIds: review.previousPublicationIds,
      };
      const recipe = this.store.put('recipe', {
        ...current,
        ...review.proposed,
        installerFamilyChange: change,
      });
      this.store.remove('release', `${tenant.id}:${recipeId}`);
      this.store.remove('sourceIssue', `${tenant.id}:${recipeId}`);
      this.store.audit(actor, tenant.id, 'recipe.installerFamily.changed', {
        recipeId,
        before: review.before,
        after: review.after,
        changeId: change.id,
      });
      queueFollowupCheck(this.worker, tenant.id, recipeId);
      return recipe;
    });
  }
  async applyPublication(tenant, publication, build, beforeWrite) {
    const change = build?.recipe?.installerFamilyChange;
    if (!change || change.appliedPublicationId) return;
    const current = this.store.get('recipe', publication.recipeId, tenant.id);
    if (
      current?.installerFamilyChange?.id !== change.id ||
      recipeIdentity(current) !== recipeIdentity(build.recipe)
    )
      fail(
        'This package predates the current installer-family review. Build the current profile again.',
      );
    if (
      current.installerFamilyChange.appliedPublicationId &&
      current.installerFamilyChange.appliedPublicationId !== publication.id
    )
      return;
    const superseded = [];
    for (const id of change.previousPublicationIds) {
      const previous = this.store.get('publication', id, tenant.id);
      if (!previous || previous.deletedAt || previous.appId === publication.appId) continue;
      await beforeWrite();
      await this.worker.assignmentInheritance.supersede(
        tenant,
        previous,
        publication,
        beforeWrite,
        { uninstallPrevious: true, preserveOlder: true },
      );
      superseded.push(id);
    }
    this.store.put('publication', {
      ...this.store.get('publication', publication.id, tenant.id),
      installerFamilyChangeId: change.id,
      installerFamilySupersedes: superseded,
    });
    const latest = this.store.get('recipe', publication.recipeId, tenant.id);
    if (latest?.installerFamilyChange?.id !== change.id)
      fail('This profile changed during publication. Review its installer-family recovery.');
    this.store.put('recipe', {
      ...latest,
      installerFamilyChange: {
        ...latest.installerFamilyChange,
        appliedPublicationId: publication.id,
      },
    });
  }
}
export function registerInstallerFamilies(scoped, { installerFamilies }) {
  scoped.post('/recipes/:id/installer-family/review', async (req, res) =>
    res.json(await installerFamilies.review(req.tenant, req.params.id, req.body)),
  );
  scoped.post('/recipes/:id/installer-family/confirm', async (req, res) =>
    res.json(await installerFamilies.confirm(req.tenant, req.params.id, req.body, req.user.id)),
  );
}
