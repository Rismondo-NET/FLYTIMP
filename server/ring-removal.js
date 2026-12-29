import { z } from 'zod';
import { hash } from './reuse.js';
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
export function ringDeletionPreview(store, tenantId, id) {
  const row = store.get(id ? 'rollout' : 'ringTemplate', id || tenantId, tenantId);
  if (!row || row.deletedAt) fail('Update rings not found in this customer', 404);
  const reasons = [],
    subscriptions = id
      ? []
      : store
          .all('subscription', tenantId)
          .filter(
            (s) =>
              s.enabled && s.autoPublish && (s.assignmentMode || 'rings') === 'rings' && !s.rings,
          );
  if (id && !['completed', 'cancelled'].includes(row.status))
    reasons.push('Cancel future stages before deleting this rollout.');
  if (subscriptions.length)
    reasons.push(
      'This template is used by automatic updates: ' +
        subscriptions
          .map((s) => store.get('recipe', s.recipeId, tenantId)?.name || s.recipeId)
          .join(', ') +
        '. Configure application stages or turn off automatic ring assignments first.',
    );
  return {
    id: row.id,
    name: id ? 'Rollout ' + (row.version || '') : 'Customer ring template',
    reasons,
    revision: hash({ row, subscriptions }),
    stages: row.rings.length,
  };
}
export function deleteRings(store, tenantId, id, input, actor) {
  const { revision } = z
    .object({ revision: z.string().min(1) })
    .strict()
    .parse(input);
  return store.transaction(() => {
    const preview = ringDeletionPreview(store, tenantId, id);
    if (preview.revision !== revision) fail('Update rings changed. Reload the deletion preview.');
    if (preview.reasons.length) fail(preview.reasons.join(' '));
    if (id) {
      const row = store.get('rollout', id, tenantId);
      store.put('rollout', {
        ...row,
        deletedAt: new Date(store.now()).toISOString(),
        deletedBy: actor,
      });
    } else store.remove('ringTemplate', tenantId);
    // Keep captured assignments and rollout evidence for targeting and recovery checks.
    store.audit(actor, tenantId, id ? 'rollout.deleted' : 'rings.deleted', {
      id: preview.id,
      stages: preview.stages,
    });
    return { deleted: true };
  });
}
export function registerRingRemoval(scoped, { store }) {
  scoped.get('/rings/deletion', (req, res) => res.json(ringDeletionPreview(store, req.tenant.id)));
  scoped.delete('/rings', (req, res) =>
    res.json(deleteRings(store, req.tenant.id, null, req.body, req.user.id)),
  );
  scoped.get('/rollouts/:id/deletion', (req, res) =>
    res.json(ringDeletionPreview(store, req.tenant.id, req.params.id)),
  );
  scoped.delete('/rollouts/:id', (req, res) =>
    res.json(deleteRings(store, req.tenant.id, req.params.id, req.body, req.user.id)),
  );
}
