import { z } from 'zod';

// The values of the fix workflow setting. Code that means one of them must name it here, never reuse a default.
export const fixWorkflowValues = Object.freeze({
  off: 'off',
  approveFirst: 'approve-first',
  autoApply: 'auto-apply',
});
// One source of code defaults for the server, policy resolution and future consumers.
export const updateHealthCodeDefaults = Object.freeze({
  remediation: Object.freeze({
    mode: 'repair',
    scope: 'targeted',
    groupIds: Object.freeze([]),
    schedule: Object.freeze({ kind: 'daily', interval: 1 }),
  }),
  fixWorkflow: fixWorkflowValues.autoApply,
  contentRefresh: 'approve-first',
  staleRebuilds: 'automatic',
});
export const remediationSettingsSchema = z
  .object({
    mode: z.enum(['off', 'report', 'repair']),
    scope: z.enum(['targeted', 'all', 'groups']),
    groupIds: z.array(z.string().uuid()).max(100),
    schedule: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('hourly'), interval: z.number().int().min(1).max(23) }).strict(),
      z.object({ kind: z.literal('daily'), interval: z.literal(1) }).strict(),
    ]),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.scope === 'groups' && !value.groupIds.length)
      ctx.addIssue({ code: 'custom', path: ['groupIds'], message: 'Select at least one group' });
    if (new Set(value.groupIds.map((id) => id.toLowerCase())).size !== value.groupIds.length)
      ctx.addIssue({ code: 'custom', path: ['groupIds'], message: 'Select each group once' });
  });
// Withheld until bounded post-refresh outcome measurement with pause and proof of
// detection-equivalence bound to both fingerprints are implemented.
export const automaticContentRefreshAvailable = false;
export const contentRefreshSchema = z.enum(['off', 'approve-first'], {
  errorMap: (issue, ctx) => ({
    message:
      issue.code === 'invalid_enum_value' && issue.received === 'automatic'
        ? 'Automatic content refresh is not available in this release.'
        : ctx.defaultError,
  }),
});
export const staleRebuildsSchema = z.enum(['automatic', 'manual']);
export const fixWorkflowSchema = z.enum(['off', 'approve-first', 'auto-apply']);
export const updateHealthFieldsSchema = z
  .object({
    remediation: remediationSettingsSchema.optional(),
    fixWorkflow: fixWorkflowSchema.optional(),
    contentRefresh: contentRefreshSchema.optional(),
    staleRebuilds: staleRebuildsSchema.optional(),
  })
  .strict();
export const updateHealthSettingsWriteSchema = z
  .object({
    remediation: remediationSettingsSchema.nullable().optional(),
    fixWorkflow: fixWorkflowSchema.nullable().optional(),
    contentRefresh: contentRefreshSchema.nullable().optional(),
    staleRebuilds: staleRebuildsSchema.nullable().optional(),
    revision: z.number().int().nonnegative(),
    expectedDirectoryId: z.string().max(200).optional(),
  })
  .strict();
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const values = (row) =>
  updateHealthFieldsSchema.parse({
    ...(row?.remediation !== undefined ? { remediation: row.remediation } : {}),
    ...(row?.fixWorkflow !== undefined ? { fixWorkflow: row.fixWorkflow } : {}),
    ...(row?.contentRefresh !== undefined
      ? {
          contentRefresh: row.contentRefresh === 'automatic' ? 'approve-first' : row.contentRefresh,
        }
      : {}),
    ...(row?.staleRebuilds !== undefined ? { staleRebuilds: row.staleRebuilds } : {}),
  });
export function updateHealthPlatformSettings(store) {
  const row = store.get('updateHealthDefaults', 'platform');
  return {
    ...structuredClone(updateHealthCodeDefaults),
    ...values(row),
    revision: row?.revision || 0,
    source: {
      remediation: 'platform',
      fixWorkflow: 'platform',
      contentRefresh: 'platform',
      staleRebuilds: 'platform',
    },
  };
}
export function effectiveUpdateHealthSettings(store, tenant) {
  // A customer record can hold large images, so only the needed field is read.
  const live = store
    .prepare(
      "SELECT json_extract(body,'$.directoryId') AS directoryId FROM records WHERE kind='tenant' AND id=?",
    )
    .get(tenant.id);
  const directoryId = live?.directoryId || '';
  const saved = store.get('updateHealthPolicy', tenant.id, tenant.id);
  const own = saved?.directoryId === directoryId ? saved : null;
  const platform = updateHealthPlatformSettings(store),
    overrides = values(own);
  return {
    remediation: overrides.remediation || platform.remediation,
    fixWorkflow: overrides.fixWorkflow || platform.fixWorkflow,
    contentRefresh: overrides.contentRefresh || platform.contentRefresh,
    staleRebuilds: overrides.staleRebuilds || platform.staleRebuilds,
    source: {
      remediation: overrides.remediation ? 'customer' : 'platform',
      fixWorkflow: overrides.fixWorkflow ? 'customer' : 'platform',
      contentRefresh: overrides.contentRefresh ? 'customer' : 'platform',
      staleRebuilds: overrides.staleRebuilds ? 'customer' : 'platform',
    },
    directoryId,
    revision: own?.revision || 0,
    platformRevision: platform.revision,
  };
}
export function saveUpdateHealthSettings(store, tenant, input, actor) {
  const parsed = updateHealthSettingsWriteSchema.parse(input);
  return store.transaction(() => {
    const platform = !tenant;
    const live = tenant && store.get('tenant', tenant.id);
    if (
      !platform &&
      (!live ||
        tenant.directoryId !== live.directoryId ||
        parsed.expectedDirectoryId !== (live.directoryId || ''))
    )
      fail('Customer directory changed. Reload Update health.');
    const before = platform
      ? updateHealthPlatformSettings(store)
      : effectiveUpdateHealthSettings(store, live);
    if (parsed.revision !== before.revision)
      fail('Update health settings changed. Reload before saving.');
    const kind = platform ? 'updateHealthDefaults' : 'updateHealthPolicy';
    const old = store.get(kind, platform ? 'platform' : tenant.id);
    // An older client omits these fields; that keeps the saved value of this directory.
    const optional = (field) =>
      parsed[field] === undefined
        ? platform || old?.directoryId === live.directoryId
          ? old?.[field]
          : undefined
        : (parsed[field] ?? undefined);
    store.put(kind, {
      id: platform ? 'platform' : tenant.id,
      ...(!platform ? { tenantId: tenant.id, directoryId: live.directoryId || '' } : {}),
      revision: Math.max(old?.revision || 0, before.revision) + 1,
      ...values({
        remediation: parsed.remediation ?? undefined,
        fixWorkflow: parsed.fixWorkflow ?? undefined,
        contentRefresh: optional('contentRefresh'),
        staleRebuilds: optional('staleRebuilds'),
      }),
    });
    const after = platform
      ? updateHealthPlatformSettings(store)
      : effectiveUpdateHealthSettings(store, live);
    store.audit(actor, platform ? '' : tenant.id, 'updateHealth.settings.changed', {
      scope: platform ? 'platform' : 'customer',
      before,
      after,
    });
    return after;
  });
}
