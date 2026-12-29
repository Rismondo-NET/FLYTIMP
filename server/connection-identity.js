import { createHash } from 'node:crypto';

export const connectionIdentity = (tenant) =>
  JSON.stringify(
    ['directoryId', 'clientId', 'authType', 'certificateThumbprint', 'secretEncrypted'].map(
      (field) => tenant?.[field],
    ),
  );
// Persist the binding without duplicating encrypted credential material in permission records.
export const connectionFingerprint = (tenant) =>
  createHash('sha256').update(connectionIdentity(tenant)).digest('hex');
export function assertConnection(store, tenant) {
  const current = store.get('tenant', tenant.id);
  if (!current || connectionIdentity(current) !== connectionIdentity(tenant))
    throw Object.assign(Error('Customer connection changed during the test. Test again.'), {
      status: 409,
    });
  return current;
}
