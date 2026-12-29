import {
  assertUserInstallDestinations,
  assertUserInstallPlatformAllowed,
} from './installation-context.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { cp, rm, lstat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { recipeSchema, recipeSaveSchema } from './domain.js';
import { hash, existingRecipe, recipeIdentity } from './reuse.js';
import { evidenceArtifact } from './readiness.js';
import { profileRemovalPreview, removeProfile } from './management-removal.js';
import { customFingerprint } from './custom-sources.js';
import { runningAppBuildPolicySource } from './running-app-settings.js';
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const request = z
  .object({
    revision: z.string().min(1),
    confirmName: z.string(),
    targetTenantId: z.string().min(1).optional(),
  })
  .strict();
export class PackageTransfer {
  constructor(store, worker, storage) {
    this.store = store;
    this.worker = worker;
    this.storage = storage;
  }
  find(kind, id, tenantId) {
    const row = this.store.get(kind, id, tenantId);
    if (!row) fail('Package not found in this context', 404);
    return row;
  }
  preview(tenantId, id, targetTenantId) {
    const outgoing = tenantId !== null,
      s = this.store,
      origin = this.find(outgoing ? 'recipe' : 'library', id, outgoing ? tenantId : undefined);
    const tenant = this.find('tenant', outgoing ? tenantId : targetTenantId),
      recipe = outgoing ? origin : origin.recipe;
    const builds = s
      .all('build', outgoing ? tenantId : '')
      .filter((b) => !b.artifactsDeletedAt && (outgoing ? b.recipeId === id : b.libraryId === id));
    const reasons = [],
      removal = outgoing ? profileRemovalPreview(s, tenant, id) : null;
    if (removal) reasons.push(...removal.reasons);
    // A move has no consent to change another profile's assignment policy. The
    // dedicated removal dialog owns that explicit resolution, never a transfer.
    if (removal?.inheritanceDependents.length)
      reasons.push(
        'Other profiles inherit assignments from this application: ' +
          removal.inheritanceDependents.map((d) => d.name).join(', ') +
          '. Review and change their update policies before moving this package.',
      );
    if (
      recipe.githubConnectionId ||
      builds.some((b) => b.recipe?.githubConnectionId || b.release?.github?.private)
    )
      reasons.push(
        'Private GitHub recipes and packages stay in their original customer workspace.',
      );
    if (
      builds.some((build) => {
        const policy = build.recipe?.runningApp;
        const closes =
          policy?.enabled &&
          ['install', 'update', 'uninstall'].some(
            (action) =>
              policy[action]?.behavior === 'close' ||
              policy[action]?.noUserBehavior === 'close' ||
              policy[action]?.timeoutAction === 'close',
          );
        return closes && runningAppBuildPolicySource(s, build) !== 'recipe';
      })
    )
      reasons.push(
        "This package was resolved under this customer's platform setting, or its closing authority cannot be established. " +
          (outgoing
            ? 'Remove the retained closing builds before moving the recipe to the shared library. Rebuilding under prompt-close still captures customer-specific closing authority.'
            : 'Remove the retained closing builds before moving the shared recipe, then rebuild for the target customer.') +
          ' Closing authorization cannot move between customers.',
      );
    const dependents = outgoing
      ? []
      : ['appSet', 'enrollment', 'campaignTarget', 'campaignPlan'].flatMap((kind) =>
          s
            .all(kind)
            .filter(
              (r) =>
                r.libraryId === id ||
                r.libraryIds?.includes(id) ||
                r.entries?.some((e) => e.libraryId === id) ||
                r.targets?.some((e) => e.libraryId === id),
            )
            .map((r) => ({ kind, id: r.id, updatedAt: r.updatedAt })),
        );
    if (dependents.length)
      reasons.push(
        'This shared recipe is referenced by app sets or customer enrollments. Remove those references before moving it.',
      );
    const duplicate = outgoing
      ? s
          .all('library')
          .find(
            (l) =>
              recipeIdentity(l.recipe) === recipeIdentity(recipe) &&
              l.recipe.profileName === recipe.profileName,
          )
      : existingRecipe(s, targetTenantId, recipe);
    if (duplicate)
      reasons.push(
        'The destination already has this application profile. Rename the source profile or resolve the duplicate first.',
      );
    let source = null,
      version = null;
    if (recipe.source === 'custom') {
      const sourceId = outgoing ? recipe.customSourceId : origin.sharedSource?.sourceId,
        versionId = outgoing ? recipe.customSourceVersionId : origin.sharedSource?.versionId;
      source = sourceId && s.get('customSource', sourceId, outgoing ? tenantId : '');
      version = versionId && s.get('customSourceVersion', versionId, outgoing ? tenantId : '');
      if (!source || !version)
        reasons.push('Select verified source content for this recipe before moving it.');
      else if (
        source.sharingRights !== 'redistributable' ||
        !source.rightsStatement?.trim() ||
        source.mode === 'licensed'
      )
        reasons.push(
          'This custom source is customer-only or licensed. Record redistribution rights in Custom sources before sharing it; licensed customer binaries stay private.',
        );
    }
    const buildSources = builds
      .filter((b) => b.recipe?.source === 'custom')
      .map((b) => s.get('customSource', b.recipe.customSourceId));
    if (
      buildSources.some(
        (source) =>
          !source ||
          source.sharingRights !== 'redistributable' ||
          !source.rightsStatement?.trim() ||
          source.mode === 'licensed',
      )
    )
      reasons.push(
        'A historical build contains private or licensed custom content. Its redistribution rights must allow sharing before this package can move.',
      );
    const publications = outgoing
      ? s.all('publication', tenantId).filter((p) => p.recipeId === id && !p.deletedAt)
      : [];
    for (const build of builds)
      reasons.push(
        ...this.storage
          .reasons(build)
          .filter((r) => r !== 'Pinned for recovery' || !build.sharedPackage),
      );
    const summary = {
      name:
        recipe.profileName && recipe.profileName !== 'Default' ? recipe.profileName : recipe.name,
      customerName: tenant.name,
      targetTenantId: outgoing ? null : targetTenantId,
      builds: builds.map((b) => ({
        id: b.id,
        version: b.release?.version,
        architecture: b.release?.architecture,
        packageSha256: b.packageSha256,
        companyName: b.settings?.companyName,
        logPath: b.settings?.logPath,
        signed: !!b.codeSigning?.enabled,
        settings: b.settings,
        recipe: b.recipe,
        retainedForPublication: publications.some((p) => p.buildId === b.id),
      })),
      publications: publications.length,
      reasons: [...new Set(reasons)],
      recipe: recipeSchema
        .innerType()
        .omit({ customSourceId: true, customSourceVersionId: true })
        .parse(recipe),
    };
    return {
      ...summary,
      revision: hash({
        origin,
        tenant,
        builds,
        buildSources,
        source,
        version,
        dependents,
        duplicate,
        removal,
        summary,
      }),
    };
  }
  async copySource(tenantId, recipe, targetTenantId, created) {
    const custom = this.worker.customSources,
      source = custom.source(tenantId, recipe.customSourceId),
      release = custom.discover(tenantId, recipe);
    await custom.resolveBuild(tenantId, recipe, release);
    const old = this.find('customSourceVersion', recipe.customSourceVersionId, tenantId),
      sourceId = randomUUID(),
      versionId = randomUUID(),
      from = join(custom.base, old.id),
      to = join(custom.base, versionId);
    if ((await lstat(custom.base)).isSymbolicLink() || (await lstat(from)).isSymbolicLink())
      fail('Custom content directory is redirected.');
    if (!resolve(to).startsWith(resolve(custom.base) + sep))
      fail('Invalid custom content destination');
    created.push(to);
    await cp(from, to, { recursive: true, errorOnExist: true, force: false });
    const nextSource = { ...source, id: sourceId, tenantId: targetTenantId },
      nextVersion = { ...old, id: versionId, sourceId, tenantId: targetTenantId };
    nextVersion.fingerprint = customFingerprint(nextVersion);
    return {
      source: nextSource,
      version: nextVersion,
      upload: { ...nextVersion, status: 'complete' },
      recipe: { ...recipe, customSourceId: sourceId, customSourceVersionId: versionId },
    };
  }
  async move(tenantId, id, input, actor) {
    const body = request.parse(input),
      outgoing = tenantId !== null;
    if ((outgoing && body.targetTenantId) || (!outgoing && !body.targetTenantId))
      fail('Choose the destination customer.');
    if (
      this.storage.locked ||
      this.worker.busy ||
      this.worker.controlBusy ||
      this.storage.mutations > 1
    )
      fail('Wait for the current job or edit to finish, then move the package.');
    this.storage.locked = true;
    const created = [];
    let committed = false;
    try {
      const preview = this.preview(tenantId, id, body.targetTenantId);
      if (preview.revision !== body.revision)
        fail('Package or destination changed. Review the move again.');
      if (body.confirmName !== preview.name)
        fail('Enter the exact profile name to confirm the move.');
      if (preview.reasons.length) fail(preview.reasons.join(' '));
      const origin = this.find(
          outgoing ? 'recipe' : 'library',
          id,
          outgoing ? tenantId : undefined,
        ),
        recipe = outgoing ? origin : origin.recipe;
      const guardDestination = () => {
        if (outgoing) assertUserInstallPlatformAllowed(this.store, recipe);
        else
          assertUserInstallDestinations(this.store, [
            { tenantId: body.targetTenantId, recipe },
            ...preview.builds.map((b) => ({ tenantId: body.targetTenantId, recipe: b.recipe })),
          ]);
      };
      guardDestination();
      const builds = preview.builds.map((b) => this.find('build', b.id, outgoing ? tenantId : ''));
      for (const b of builds) {
        await this.storage.inspect(this.storage.directory(b.packagePath));
        if (!(await evidenceArtifact(b)))
          fail(
            'Package integrity check failed for ' +
              (b.release?.version || b.id) +
              '. Rebuild before moving it.',
          );
      }
      const customRecipe =
        recipe.source === 'custom'
          ? {
              ...recipe,
              ...(!outgoing
                ? {
                    customSourceId: origin.sharedSource.sourceId,
                    customSourceVersionId: origin.sharedSource.versionId,
                  }
                : {}),
            }
          : null;
      const content = customRecipe
        ? await this.copySource(
            outgoing ? tenantId : '',
            customRecipe,
            outgoing ? '' : body.targetTenantId,
            created,
          )
        : null;
      const result = this.store.transaction(() => {
        if (this.preview(tenantId, id, body.targetTenantId).revision !== body.revision)
          fail('Package changed while files were verified. Review the move again.');
        guardDestination();
        const s = this.store,
          destinationId = randomUUID(),
          movedAt = new Date(s.now()).toISOString();
        let saved;
        if (content) {
          s.put('customSource', content.source);
          s.put('customSourceVersion', content.version);
          s.put('customUpload', content.upload);
        }
        if (outgoing) {
          const clean = recipeSaveSchema.parse(recipe);
          delete clean.customSourceId;
          delete clean.customSourceVersionId;
          saved = s.put('library', {
            id: destinationId,
            name: recipe.name,
            recipe: clean,
            revision: 1,
            createdBy: actor,
            ...(content
              ? {
                  sourcePolicy: {
                    kind: 'customer-content',
                    mode: content.source.mode,
                    enabled: true,
                  },
                  sharedSource: { sourceId: content.source.id, versionId: content.version.id },
                }
              : {}),
            mappingIntent: { groupKeys: [], filterKeys: [], dependencies: [] },
          });
          this.worker.mspManagement.snapshot('library', saved);
          // The enclosing transaction also covers removal and automation shutdown.
          const nested = Object.create(s);
          nested.transaction = (fn) => fn();
          const removal = profileRemovalPreview(s, this.find('tenant', tenantId), id);
          removeProfile(
            nested,
            this.find('tenant', tenantId),
            id,
            { revision: removal.revision, confirmName: removal.name },
            actor,
          );
        } else {
          saved = s.put('recipe', {
            ...recipeSaveSchema.parse(content?.recipe || recipe),
            id: destinationId,
            tenantId: body.targetTenantId,
            isDefaultProfile: (recipe.profileName || 'Default') === 'Default',
          });
          s.remove('library', id);
        }
        for (const b of builds) {
          const {
            id: oldId,
            tenantId: oldTenant,
            recipeId,
            libraryId,
            updatedAt,
            movedAt: previousMove,
            movedTo,
            artifactsDeletedAt,
            artifactsDeletedBy,
            ...artifact
          } = b;
          // Share immutable artifact references. Storage counts every live build reference.
          const next = s.put('build', {
            ...artifact,
            runningAppPolicySource: runningAppBuildPolicySource(s, b),
            id: randomUUID(),
            tenantId: outgoing ? '' : body.targetTenantId,
            recipeId: destinationId,
            ...(outgoing
              ? { libraryId: destinationId, sharedPackage: true, pinned: true }
              : { sharedPackage: false, pinned: false }),
            transferredFromBuildId: oldId,
            transferredAt: movedAt,
          });
          const retained = preview.builds.find((x) => x.id === oldId).retainedForPublication;
          s.put('build', {
            ...b,
            movedAt,
            movedTo: next.id,
            ...(!retained ? { artifactsDeletedAt: movedAt, artifactsDeletedBy: actor } : {}),
          });
        }
        s.audit(actor, outgoing ? tenantId : body.targetTenantId, 'package.moved', {
          direction: outgoing ? 'to-shared' : 'to-customer',
          sourceId: id,
          destinationId,
          builds: builds.map((b) => b.id),
          retainedPublications: preview.publications,
        });
        return {
          moved: true,
          id: saved.id,
          builds: builds.length,
          targetTenantId: outgoing ? null : body.targetTenantId,
        };
      });
      committed = true;
      return result;
    } finally {
      try {
        if (!committed)
          for (const path of created) await rm(path, { recursive: true, force: true });
      } finally {
        this.storage.locked = false;
      }
    }
  }
}
export function registerPackageTransfer(app, { store, worker, storage, adminOnly }) {
  const service = new PackageTransfer(store, worker, storage);
  app.get('/api/tenants/:tenantId/recipes/:id/transfer', adminOnly, (req, res) =>
    res.json(service.preview(req.params.tenantId, req.params.id)),
  );
  app.post('/api/tenants/:tenantId/recipes/:id/transfer', adminOnly, async (req, res) =>
    res.json(await service.move(req.params.tenantId, req.params.id, req.body, req.user.id)),
  );
  app.post('/api/library/:id/transfer-preview', adminOnly, (req, res) => {
    const { targetTenantId } = z
      .object({ targetTenantId: z.string().min(1) })
      .strict()
      .parse(req.body);
    res.json(service.preview(null, req.params.id, targetTenantId));
  });
  app.post('/api/library/:id/transfer', adminOnly, async (req, res) =>
    res.json(await service.move(null, req.params.id, req.body, req.user.id)),
  );
  app.get('/api/library/:id/packages/:buildId/download', adminOnly, async (req, res) => {
    service.find('library', req.params.id);
    const build = service.find('build', req.params.buildId, '');
    if (build.libraryId !== req.params.id) fail('Shared package not found', 404);
    await storage.inspect(storage.directory(build.packagePath));
    storage.lease(build, res);
    res.download(build.packagePath);
  });
}
