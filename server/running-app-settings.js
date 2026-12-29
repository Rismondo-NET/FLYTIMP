import { z } from 'zod';
import { bindBuildPackageFormat } from './catalogue.js';
import {
  runningAppCodeDefaults,
  runningAppSettingSchema,
  effectiveRunningApp,
} from './running-app-defaults.js';

export const runningAppSettingsWriteSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    expectedDirectoryId: z.string().max(200),
    setting: runningAppSettingSchema,
    confirmClose: z.literal(true).optional(),
  })
  .strict();
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
function hasEarlierContent(store, tenantId) {
  return !!store.db
    .prepare(
      `SELECT 1 FROM records
      WHERE tenant = ? AND kind IN ('build', 'publication')
        AND (
          (kind = 'build' AND json_type(body, '$.runningAppPolicySource') IS NULL
            AND json_type(body, '$.runningAppDefaultInputs') IS NULL)
          OR (kind = 'publication' AND NOT EXISTS (
            SELECT 1 FROM records AS build
              WHERE build.kind = 'build' AND build.tenant = records.tenant
                AND build.id = json_extract(records.body, '$.buildId')
          ))
        )
      LIMIT 1`,
    )
    .get(tenantId);
}
export function runningAppSettings(store, tenant) {
  const live = store.get('tenant', tenant.id);
  const directoryId = live?.directoryId || '';
  const saved = store.get('runningAppPolicy', tenant.id, tenant.id);
  const own = saved?.directoryId === directoryId ? saved : null;
  const hasSetting = !!own && Object.hasOwn(own, 'setting');
  const parsed = hasSetting ? runningAppSettingSchema.safeParse(own.setting) : null;
  const revisionValid = !own || (Number.isSafeInteger(own.revision) && own.revision >= 0);
  let problem =
    parsed && !parsed.success
      ? `Invalid running-application setting (${[...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || 'setting'))].join(', ')}).`
      : !revisionValid
        ? 'Invalid running-application setting revision.'
        : null;
  if (
    parsed?.success &&
    parsed.data.mode === 'prompt-close' &&
    (typeof own.closeChosenBy !== 'string' ||
      !own.closeChosenBy.trim() ||
      typeof own.closeChosenAt !== 'string' ||
      !Number.isFinite(Date.parse(own.closeChosenAt)) ||
      Date.parse(own.closeChosenAt) > store.now())
  )
    problem = 'Running-application closure authorization is missing or invalid.';
  const valid = parsed?.success && !problem;
  const setting = valid ? parsed.data : { ...runningAppCodeDefaults };
  const closeChosenBy = valid ? own.closeChosenBy || null : null;
  return {
    setting,
    directoryId,
    revision: revisionValid ? own?.revision || 0 : 0,
    source: valid ? 'customer' : 'code',
    notice: !hasSetting && !own?.noticeDismissedAt && hasEarlierContent(store, tenant.id),
    problem: problem
      ? `${problem} Safe Notify defaults are in use. An administrator can repair this in Running applications during updates.`
      : null,
    closeChosenBy,
    closeChosenName: closeChosenBy ? store.get('user', closeChosenBy)?.name || closeChosenBy : null,
    closeChosenAt: valid ? own.closeChosenAt || null : null,
  };
}
export function saveRunningAppSettings(store, tenant, input, actor) {
  const parsed = runningAppSettingsWriteSchema.parse(input);
  return store.transaction(() => {
    const live = store.get('tenant', tenant.id);
    if (
      !live ||
      (live.directoryId || '') !== parsed.expectedDirectoryId ||
      live.directoryId !== tenant.directoryId
    )
      fail('Customer directory changed. Reload running-application settings.');
    const before = runningAppSettings(store, live);
    if (parsed.revision !== before.revision)
      fail('Running-application settings changed. Reload before saving.');
    if (parsed.setting.mode === 'prompt-close' && parsed.confirmClose !== true)
      fail('Confirm that closing applications can lose unsaved work.', 400);
    const at = new Date(store.now()).toISOString();
    store.put('runningAppPolicy', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: before.directoryId,
      revision: before.revision + 1,
      setting: parsed.setting,
      ...(parsed.setting.mode === 'prompt-close'
        ? { closeChosenBy: actor, closeChosenAt: at }
        : {}),
      acknowledgedBy: actor,
      acknowledgedAt: at,
    });
    const after = runningAppSettings(store, live);
    store.audit(actor, tenant.id, 'runningApp.settings.changed', {
      before,
      after,
      confirmedClose: parsed.confirmClose === true,
    });
    return after;
  });
}
export function dismissRunningAppNotice(store, tenant, actor) {
  return store.transaction(() => {
    const before = runningAppSettings(store, tenant);
    if (!before.notice) return before;
    store.put('runningAppPolicy', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: before.directoryId,
      revision: before.revision + 1,
      noticeDismissedAt: new Date(store.now()).toISOString(),
      noticeDismissedBy: actor,
    });
    store.audit(actor, tenant.id, 'runningApp.notice.dismissed', {
      directoryId: before.directoryId,
    });
    return runningAppSettings(store, tenant);
  });
}
export function runningAppBuildPayload(
  store,
  tenant,
  payload,
  setting = runningAppSettings(store, tenant).setting,
) {
  const resolved = effectiveRunningApp(payload.recipe, setting, payload.settings);
  return bindBuildPackageFormat(store, tenant.id, {
    ...payload,
    recipe: resolved.recipe,
    settings: resolved.settings,
  });
}
// Build-time evidence takes priority over today's edited recipe. Unknown/cyclic/pruned
// ancestry cannot grant permission to transfer closing package content.
export function runningAppBuildPolicySource(store, build, seen = new Set(), budget = { count: 0 }) {
  if (!build || seen.has(build.id) || ++budget.count > 64) return 'unknown';
  if (build.runningAppDefaultInputs) return 'platform';
  if (build.runningAppPolicySource !== undefined)
    return ['platform', 'recipe', 'none'].includes(build.runningAppPolicySource)
      ? build.runningAppPolicySource
      : 'unknown';
  const job = store.get('job', build.id, build.tenantId)?.payload;
  if (job?.runningAppDefaultInputs) return 'platform';
  if (job?.recipe) return job.recipe.runningApp?.enabled ? 'recipe' : 'none';
  const ancestors = [build.transferredFromBuildId, build.reusedFromBuildId].filter(Boolean);
  if (!ancestors.length) return 'unknown';
  const sources = ancestors.map((id) =>
    runningAppBuildPolicySource(
      store,
      store.get('build', id),
      new Set([...seen, build.id]),
      budget,
    ),
  );
  return sources.includes('platform')
    ? 'platform'
    : sources.every((source) => source === 'recipe')
      ? 'recipe'
      : 'unknown';
}
export function registerRunningAppSettings(scoped, store, adminOnly) {
  scoped.get('/running-app/settings', (req, res) =>
    res.json(runningAppSettings(store, req.tenant)),
  );
  scoped.put('/running-app/settings', adminOnly, (req, res) =>
    res.json(saveRunningAppSettings(store, req.tenant, req.body, req.user.id)),
  );
  scoped.post('/running-app/notice/dismiss', adminOnly, (req, res) =>
    res.json(dismissRunningAppNotice(store, req.tenant, req.user.id)),
  );
  scoped.post('/running-app/preview', (req, res) => {
    if (!req.body?.recipe || typeof req.body.recipe !== 'object' || Array.isArray(req.body.recipe))
      fail('Provide a recipe object for the running-application preview.', 400);
    const { recipe, settings } = req.body;
    const resolved = effectiveRunningApp(
      recipe,
      runningAppSettings(store, req.tenant).setting,
      settings,
    );
    res.json({ ...resolved, setting: runningAppSettings(store, req.tenant).setting });
  });
}
