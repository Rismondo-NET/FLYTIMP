import { z } from 'zod';
import {
  msiArgumentInputs,
  reconstructMsiArguments,
  msiPropertyAssignments,
} from './msi-arguments.js';

export const effectiveContext = (recipe) => recipe?.installContext ?? 'system';
export const buildContext = (build) =>
  build?.installationPlan?.context === 'user' ? 'user' : 'system';
export const contextError = (code, message, details) =>
  Object.assign(Error(message), { status: 409, code, ...(details ? { details } : {}) });
export function assertPublishContext(store, build) {
  if (!build?.recipeId) return;
  const recipe = store.get('recipe', build.recipeId, build.tenantId);
  if (recipe && buildContext(build) !== effectiveContext(recipe))
    throw contextError(
      'INSTALL_CONTEXT_CHANGED',
      'The build installation context differs from the current recipe. Build the intended profile again.',
    );
}
export function assertCreatedContext(app, expected) {
  if (app?.installExperience?.runAsAccount !== expected)
    throw contextError(
      'INSTALL_CONTEXT_MISMATCH',
      'Intune did not confirm the planned installation context. Reconcile the created app; its context was not changed.',
      { expected, live: app?.installExperience?.runAsAccount || 'unknown' },
    );
}
export const liveContext = (app) =>
  ['system', 'user'].includes(app?.installExperience?.runAsAccount)
    ? app.installExperience.runAsAccount
    : 'unknown';
export const bindingContext = (binding) =>
  binding?.bindingKind === 'deploymentLink' || Object.hasOwn(binding || {}, 'observedContext')
    ? binding.observedContext?.value || 'unknown'
    : binding?.installContext || 'system';
export function appBinding(store, tenantId, appId) {
  for (const kind of /** @type {const} */ (['publication', 'deploymentLink'])) {
    const row = store.appRecords(kind, tenantId, appId).find((p) => !p.deletedAt);
    if (row) return { ...row, bindingKind: kind };
  }
  return null;
}
export function assertLiveContext(app, expected) {
  const actual = liveContext(app),
    details = { expected, live: app?.installExperience?.runAsAccount || 'unknown' };
  if (actual === 'unknown' || !['system', 'user'].includes(expected))
    throw contextError(
      'LIVE_CONTEXT_UNKNOWN',
      'The live installation context or its recorded observation is unknown. Read the app successfully before managing its content.',
      details,
    );
  if (actual !== expected)
    throw contextError(
      'INSTALL_CONTEXT_MISMATCH',
      'The live app installation context differs from the planned or bound context. Its context was not changed.',
      details,
    );
  return actual;
}
export function assertBoundContext(
  store,
  tenantId,
  appId,
  app,
  binding = appBinding(store, tenantId, appId),
) {
  if (binding) assertLiveContext(app, bindingContext(binding));
}
export function assertRelationshipContext(source, target, { dependency = false } = {}) {
  if (!['system', 'user'].includes(source) || !['system', 'user'].includes(target))
    throw contextError(
      'LIVE_CONTEXT_UNKNOWN',
      'Both relationship endpoints need an observed installation context.',
    );
  // Cross-context Win32 dependencies are not documented as supported:
  // https://learn.microsoft.com/en-us/intune/app-management/deployment/add-win32#step-5-dependencies
  if (source !== target)
    throw contextError(
      dependency ? 'INSTALL_CONTEXT_UNSUPPORTED_RELATIONSHIP' : 'INSTALL_CONTEXT_MISMATCH',
      dependency
        ? 'Cross-context Win32 dependencies are not documented as supported. Choose a prerequisite in the same context.'
        : 'Factory version relationships require the same installation context.',
    );
}
export async function assertRelationshipApps(
  store,
  graph,
  tenant,
  sourceId,
  targetIds,
  options = {},
) {
  const read = async (id) => {
    const app = await graph.request(
      tenant,
      'https://graph.microsoft.com/beta/deviceAppManagement/mobileApps/' + id,
    );
    assertBoundContext(store, tenant.id, id, app);
    return app;
  };
  const source = await read(sourceId);
  const targets = new Map();
  for (const id of new Set(targetIds)) {
    const target = await read(id);
    assertRelationshipContext(liveContext(source), liveContext(target), options);
    targets.set(id, target);
  }
  return { source, targets };
}
/** @returns {import('../types/contracts.js').InstallationPlan} */
export function installationPlan(recipe, release) {
  const context = effectiveContext(recipe),
    source = recipe.source || 'evergreen',
    scope = sourceScope(release);
  const sourceIdentity =
    {
      evergreen: recipe.evergreenName,
      winget: recipe.wingetId,
      manual: recipe.manualUrl,
      custom: recipe.customSourceId,
      github: recipe.githubRepository,
      vendor: recipe.vendorFeed?.url?.split('?')[0],
    }[source] || '';
  return {
    schemaVersion: 1,
    resolverVersion: 'installation-context-v1',
    context,
    registrationScope: context === 'user' ? 'currentUser' : 'machine',
    variant: {
      source,
      sourceIdentity,
      version: release.version,
      architecture: release.sourceArchitecture || release.architecture || recipe.architecture,
      scope,
      artifactSha256: release.sha256 || null,
    },
    engine: release.type,
    evidence: [{ kind: 'sourceDeclaration', scope, origin: source + ':' + sourceIdentity }],
  };
}
// Verified against Evergreen Apps 26.09.17.117, MicrosoftVisualStudioCode.json.
const evergreenScopeAdapters = {
  MicrosoftVisualStudioCode: (metadata) => {
    const platform = String(metadata?.Platform || '');
    if (platform.endsWith('-user')) return 'user';
    return ['win32-x64', 'win32-arm64'].includes(platform) ? 'machine' : 'unknown';
  },
};
export function sourceScope(variant) {
  if (variant?.source === 'evergreen')
    return Object.hasOwn(evergreenScopeAdapters, variant.evergreenName)
      ? evergreenScopeAdapters[variant.evergreenName](variant.metadata)
      : 'unknown';
  const scope = variant?.scope ?? variant?.metadata?.scope;
  return ['machine', 'user'].includes(scope) ? scope : 'unknown';
}
export function compatibility(variant, context = 'system') {
  if (['msix', 'appx'].includes(variant?.type))
    return {
      compatible: true,
      code: null,
      reason: `MSIX/APPX supports ${context === 'user' ? 'current-user registration' : 'device provisioning'} by format; source scope does not apply`,
    };
  const scope = sourceScope(variant);
  if (context === 'system' && scope === 'unknown')
    return { compatible: true, code: null, reason: 'Source does not declare installation scope' };
  if (scope === (context === 'user' ? 'user' : 'machine'))
    return { compatible: true, code: null, reason: `Source declares ${scope} scope` };
  return {
    compatible: false,
    code:
      scope === 'unknown'
        ? 'SOURCE_SCOPE_UNDECLARED'
        : scope === 'user'
          ? 'SOURCE_SCOPE_USER'
          : 'SOURCE_SCOPE_MACHINE',
    reason:
      scope === 'unknown'
        ? 'Source does not declare installation scope; user installation requires inspection or validation'
        : `Source declares ${scope} scope, incompatible with ${context} installation context`,
  };
}
export function assertBuildContextUnchanged(store, tenantId, payload) {
  const current = store.get('recipe', payload.recipeId || payload.recipe?.id, tenantId);
  if (current && effectiveContext(payload.recipe) !== effectiveContext(current))
    throw Object.assign(
      Error('Installation context changed after this build was queued. Queue a fresh build.'),
      { status: 409, code: 'INSTALL_CONTEXT_CHANGED' },
    );
}
// Tenant record IDs are strings (generated UUIDs, legacy IDs and the local workspace).
// Only the connected Entra directory ID has a UUID contract.
export const installationContextPolicySchema = z
  .object({
    id: z.literal('platform'),
    schemaVersion: z.literal(1),
    revision: z.number().int().min(0),
    userInstallationsEnabled: z.boolean(),
    enabledCustomers: z.array(
      z.object({ tenantId: z.string().min(1), directoryId: z.string().uuid() }).strict(),
    ),
    localPackagingEnabled: z.boolean(),
  })
  .strict();
const disabledPolicy = () => ({
  id: 'platform',
  schemaVersion: 1,
  revision: 0,
  userInstallationsEnabled: false,
  enabledCustomers: [],
  localPackagingEnabled: false,
});
export function readPolicy(store) {
  try {
    const stored = store.get('installationContextPolicy', 'platform');
    if (!stored)
      return {
        policy: disabledPolicy(),
        reason: 'Platform off: no installation-context policy is configured',
      };
    // updatedAt is Store metadata, not a policy field. All other unexpected fields fail closed.
    const { updatedAt, ...record } = stored,
      result = installationContextPolicySchema.safeParse(record);
    if (!result.success)
      return {
        policy: disabledPolicy(),
        reason: 'Platform off: stored installation-context policy is invalid',
      };
    return { policy: result.data, reason: null };
  } catch {
    return {
      policy: disabledPolicy(),
      reason: 'Platform off: stored installation-context policy could not be read',
    };
  }
}
export function userInstallCapability(store, tenant) {
  const { policy, reason } = readPolicy(store);
  if (!policy.userInstallationsEnabled)
    return { enabled: false, reason: reason || 'Platform off: user installations are disabled' };
  // Re-read the destination so a snapshot taken before an await cannot retain an old directory.
  const current = tenant?.id ? store.get('tenant', tenant.id) : null;
  if (!current)
    return {
      enabled: false,
      reason: 'Customer not enabled: destination customer no longer exists',
    };
  if (current.id === 'local')
    return {
      enabled: policy.localPackagingEnabled,
      reason: policy.localPackagingEnabled
        ? 'Local packaging enabled'
        : 'Local packaging off: user installations are disabled',
    };
  const entries = policy.enabledCustomers.filter((entry) => entry.tenantId === current.id);
  if (!entries.length)
    return { enabled: false, reason: 'Customer not enabled for user installations' };
  if (!entries.some((entry) => entry.directoryId === current.directoryId))
    return {
      enabled: false,
      reason: 'Directory changed: the current customer directory is not enabled',
    };
  return { enabled: true, reason: 'Customer and directory enabled' };
}
export function assertUserInstallAllowed(store, tenant, recipeOrContext) {
  if (
    (typeof recipeOrContext === 'string' ? recipeOrContext : effectiveContext(recipeOrContext)) ===
    'system'
  )
    return;
  const capability = userInstallCapability(store, tenant);
  if (!capability.enabled)
    throw Object.assign(Error(capability.reason), {
      status: 403,
      code: 'USER_INSTALLATIONS_DISABLED',
    });
}
// Shared templates have no destination; authoring requires the platform switch alone.
export function assertUserInstallPlatformAllowed(store, recipe) {
  if (effectiveContext(recipe) === 'system') return;
  const { policy, reason } = readPolicy(store);
  if (!policy.userInstallationsEnabled)
    throw Object.assign(Error(reason || 'Platform off: user installations are disabled'), {
      status: 403,
      code: 'USER_INSTALLATIONS_DISABLED',
    });
}
export function savePolicy(store, body, actor) {
  const input = installationContextPolicySchema.parse(body);
  return store.transaction(() => {
    const { policy: old } = readPolicy(store);
    if (input.revision !== old.revision)
      throw Object.assign(
        Error('Installation context policy changed. Reload settings before saving.'),
        { status: 409, code: 'INSTALL_CONTEXT_POLICY_CHANGED' },
      );
    const tenantIds = new Set();
    for (const entry of input.enabledCustomers) {
      if (tenantIds.has(entry.tenantId))
        throw Object.assign(Error('Choose each customer once'), { status: 400 });
      tenantIds.add(entry.tenantId);
      // Unchanged grants may be stale; capability checks deny them without blocking policy cleanup.
      if (
        old.enabledCustomers.some(
          (previous) =>
            previous.tenantId === entry.tenantId && previous.directoryId === entry.directoryId,
        )
      )
        continue;
      const tenant = store.get('tenant', entry.tenantId);
      if (!tenant)
        throw Object.assign(Error('Enabled customer does not exist: ' + entry.tenantId), {
          status: 400,
        });
      if (tenant.directoryId !== entry.directoryId)
        throw Object.assign(Error('Enabled customer directory changed: ' + entry.tenantId), {
          status: 400,
        });
    }
    const policy = { ...input, revision: old.revision + 1 };
    store.put('installationContextPolicy', policy);
    store.audit(actor, '', 'installationContext.policy.updated', {
      revision: policy.revision,
      userInstallationsEnabled: policy.userInstallationsEnabled,
      enabledCustomers: policy.enabledCustomers,
      localPackagingEnabled: policy.localPackagingEnabled,
    });
    return policy;
  });
}
export function assertRecipeWriteAllowed(store, tenant, recipe, old) {
  old ??= recipe?.id ? store.get('recipe', recipe.id) : null;
  if (
    old &&
    effectiveContext(old) !== effectiveContext(recipe) &&
    ['build', 'publication', 'deploymentLink'].some((kind) =>
      store.all(kind, old.tenantId || '').some((row) => row.recipeId === old.id),
    )
  )
    throw Object.assign(
      Error(
        'Installation context cannot change after the first build, publication or deployment link. Clone the profile instead.',
      ),
      { status: 409, code: 'INSTALL_CONTEXT_IMMUTABLE' },
    );
  assertUserInstallAllowed(store, tenant, recipe);
}
// Validate the whole selection before a bulk request writes its first plan, recipe or job.
// Include both immutable snapshots and current records; neither can downgrade the other.
export function assertUserInstallDestinations(store, destinations) {
  const deniedDestinations = [];
  for (const destination of destinations) {
    const { tenantId, recipe, recipeId = recipe?.id, buildId } = destination,
      tenant = store.get('tenant', tenantId);
    const build = buildId ? store.get('build', buildId, tenantId) : null;
    const recipes = [
      recipe,
      recipeId ? store.get('recipe', recipeId, tenantId) : null,
      build?.recipe,
      build?.recipeId ? store.get('recipe', build.recipeId, tenantId) : null,
    ];
    try {
      if (build?.installationPlan) assertUserInstallAllowed(store, tenant, buildContext(build));
      for (const candidate of recipes) assertUserInstallAllowed(store, tenant, candidate);
    } catch (error) {
      if (error.code !== 'USER_INSTALLATIONS_DISABLED') throw error;
      deniedDestinations.push({
        tenantId,
        recipeId: recipeId || build?.recipeId,
        reason: error.message,
      });
    }
  }
  if (deniedDestinations.length)
    throw Object.assign(
      Error(
        'User installations disabled for destinations: ' +
          deniedDestinations
            .map((d) => `${d.tenantId}${d.recipeId ? '/' + d.recipeId : ''}: ${d.reason}`)
            .join('; '),
      ),
      { status: 403, code: 'USER_INSTALLATIONS_DISABLED', deniedDestinations },
    );
}
/** @returns {import('../types/contracts.js').MsiScopeScanRow[]} */
export function msiScopeScan(store, tenantId) {
  const builds = new Map();
  for (const build of store
    .all('build', tenantId)
    .sort((a, b) =>
      String(b.createdAt || b.updatedAt || '').localeCompare(
        String(a.createdAt || a.updatedAt || ''),
      ),
    )) {
    if (!builds.has(build.recipeId)) builds.set(build.recipeId, []);
    builds.get(build.recipeId).push(build);
  }
  const properties = ['ALLUSERS', 'MSIINSTALLPERUSER'],
    rows = [];
  for (const recipe of store.all('recipe', tenantId)) {
    const release = store.get('release', `${tenantId}:${recipe.id}`, tenantId);
    const type =
      release?.type === 'zip'
        ? String(recipe.archiveInstaller || '')
            .split('.')
            .pop()
            .toLowerCase()
        : release?.type;
    if (recipe.patch || !['msi', 'exe'].includes(type)) continue;
    /** @type {import('../types/contracts.js').MsiScopeScanRow} */
    const row = {
      recipeId: recipe.id,
      name: recipe.name,
      profileName: recipe.profileName || 'Default',
      installContext: effectiveContext(recipe),
      status: 'unresolved',
      mismatch: false,
      authored: {},
      effectiveArguments: { value: null, source: 'reconstructed' },
      buildId: null,
      reason: '',
    };
    rows.push(row);
    const build = (builds.get(recipe.id) || []).find(
      (b) =>
        !b.patchOnly &&
        b.release?.type === release.type &&
        b.release.version === release.version &&
        release.sha256 &&
        String(b.release.sha256 || '').toLowerCase() === release.sha256.toLowerCase() &&
        (b.recipe?.archiveInstaller || '') === (recipe.archiveInstaller || ''),
    );
    const evidence = build?.installationPlan?.evidence || [],
      sameArguments =
        build?.recipe &&
        JSON.stringify(msiArgumentInputs(build.recipe)) ===
          JSON.stringify(msiArgumentInputs(recipe));
    if (type === 'exe') {
      const pe = evidence.find((e) => e.kind === 'peManifest');
      if (pe) {
        row.peManifest = { level: pe.level, uiAccess: pe.uiAccess, source: pe.source };
        row.buildId = build.id;
      }
      row.status = 'not-evaluated';
      row.reason = 'EXE installation scope is not evaluated';
      continue;
    }
    row.buildId = build?.id || null;
    const checks = sameArguments && evidence.find((e) => e.kind === 'msiStaticChecks');
    if (checks?.perUser) {
      row.static = {
        perUser: checks.perUser.eligible,
        blockers: checks.perUser.blockers || [],
        unrecognizedProperties: checks.scanTruncated
          ? []
          : (checks.properties || []).filter((p) => p.kind === 'unrecognized').map((p) => p.name),
      };
    }
    for (const property of properties) {
      row.authored[property] = Object.hasOwn(build?.msi || {}, property)
        ? { value: String(build.msi[property]), provenance: 'recorded' }
        : build?.msi?.InspectedProperties?.includes(property)
          ? { value: null, provenance: 'confirmed-absent' }
          : { value: null, provenance: build ? 'not-collected' : 'no-inspection' };
    }
    let assignments, recorded;
    try {
      recorded =
        typeof build?.msiArguments === 'string' &&
        build.recipe &&
        JSON.stringify(msiArgumentInputs(build.recipe)) ===
          JSON.stringify(msiArgumentInputs(recipe));
      row.effectiveArguments = {
        value: recorded ? build.msiArguments : reconstructMsiArguments(recipe, release, build?.msi),
        source: recorded ? 'recorded' : 'reconstructed',
      };
      assignments = msiPropertyAssignments(row.effectiveArguments.value);
    } catch {
      row.reason = 'requires validation';
      continue;
    }
    const resolved = (property) =>
      Object.hasOwn(assignments, property)
        ? { value: assignments[property], provenance: 'command-line' }
        : row.authored[property];
    row.resolved = Object.fromEntries(properties.map((p) => [p, resolved(p)]));
    const missing = (property) => ['not-collected', 'no-inspection'].includes(property.provenance);
    const missingReason = build
      ? 'not collected'
      : release.sha256
        ? 'no inspection for the current payload'
        : 'source provides no payload hash; inspection cannot be matched';
    const customVersion =
      recipe.source === 'custom' && recipe.customSourceVersionId
        ? store.get('customSourceVersion', recipe.customSourceVersionId, tenantId)
        : null;
    const transforms = !!assignments.TRANSFORMS || !!customVersion?.transforms?.length;
    const inspection = recorded && evidence.find((e) => e.kind === 'msiInspection'),
      transformed =
        transforms &&
        inspection?.effectiveArguments === row.effectiveArguments.value &&
        ['machine', 'user'].includes(inspection.scope) &&
        properties.every((p) => {
          const value = inspection.resolved?.[p];
          return (
            value &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            (value.value === null || typeof value.value === 'string') &&
            typeof value.provenance === 'string'
          );
        });
    if (transformed) {
      for (const p of properties) {
        const value = inspection.resolved[p];
        // Checked above; keep the wire boundary explicit for the type checker.
        if (
          value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          (value.value === null || typeof value.value === 'string') &&
          typeof value.provenance === 'string'
        )
          row.resolved[p] = { value: value.value, provenance: value.provenance };
      }
    }
    const all = row.resolved.ALLUSERS,
      perUser = row.resolved.MSIINSTALLPERUSER;
    if (recipe.installScript || (transforms && !transformed && assignments.ALLUSERS !== '1')) {
      row.reason = 'requires validation';
      continue;
    }
    if (missing(all)) {
      row.reason = missingReason;
      continue;
    }
    if (all.value === '1') row.status = 'machine';
    else if (all.value === '2') {
      if (missing(perUser)) {
        row.reason = missingReason;
        continue;
      }
      if (perUser.value === '1') row.status = 'user';
      else if (perUser.value === null || perUser.value === '') row.status = 'machine';
    } else if (all.value === null || all.value === '') row.status = 'user';
    if (row.status === 'unresolved') {
      row.reason = 'requires validation';
      continue;
    }
    row.mismatch = row.status !== (row.installContext === 'user' ? 'user' : 'machine');
    row.reason = row.mismatch
      ? 'Resolved MSI scope contradicts the recipe installation context'
      : 'Resolved from MSI properties and effective arguments';
  }
  return rows;
}
export function registerInstallationContext(app, scoped, store, adminOnly) {
  app.get('/api/installation-context/policy', adminOnly, (_req, res) =>
    res.json(readPolicy(store)),
  );
  app.put('/api/installation-context/policy', adminOnly, (req, res) =>
    res.json(savePolicy(store, req.body, req.user.id)),
  );
  scoped.get('/installation-context/capability', (req, res) =>
    res.json(userInstallCapability(store, req.tenant)),
  );
  scoped.get('/installation-context/msi-scan', (req, res) =>
    req.user.role === 'viewer'
      ? res.status(403).json({ error: 'Your operator role does not allow this action' })
      : res.json(msiScopeScan(store, req.tenant.id)),
  );
}
