import { randomBytes } from 'node:crypto';
import { canAccess } from './msp.js';

/**
 * Cheap console revision read for polling. It reads no record, so an idle console can ask
 * before it downloads state. Registered on the customer-scoped router: authentication and
 * the customer boundary are the same checks as for the state read.
 * @param {import('express').Router} scoped
 * @param {import('./store.js').Store} store
 * @param {{nonce?: string}} [options] nonce: boot identifier; changes with every process start
 */
export function registerConsoleRevision(
  scoped,
  store,
  { nonce = randomBytes(9).toString('base64url') } = {},
) {
  scoped.get('/console-revision', (req, res) => {
    res.set('Cache-Control', 'no-store');
    // A full refresh also reads fleet data for every customer visible to this user.
    let change = store.globalConsoleRevision;
    const visible = canAccess(req.user, '*')
      ? store.tenantConsoleRevisions.keys()
      : req.user.tenantIds || [];
    for (const id of visible) change = Math.max(change, store.tenantConsoleRevisions.get(id) || 0);
    res.json({ revision: `${nonce}.${change}` });
  });
}
