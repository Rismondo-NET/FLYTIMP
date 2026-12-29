import { createHash } from 'node:crypto';

// Shared internal derivation for metadata coalescing, quota holds and worker prechecks.
// Keep credential bytes inside the digest; representation headers alone remain anonymous.
export function requestIdentity(options) {
  const headers = new Headers(options.headers || {});
  const credentialHeaders = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'x-api-key',
    'api-key',
  ]);
  const credentials = [...headers].filter(([name]) => credentialHeaders.has(name));
  const credentialed = credentials.length > 0;
  // Coalescing includes all headers; quota holds depend only on credentials and their identity.
  const headerScope = createHash('sha256')
    .update(JSON.stringify([...headers].sort()))
    .digest('hex');
  const identity = createHash('sha256')
    .update(JSON.stringify([options.credentialIdentity || 'anonymous', headerScope]))
    .digest('hex');
  const quotaScope = credentialed
    ? createHash('sha256')
        .update(JSON.stringify([options.credentialIdentity || 'anonymous', credentials.sort()]))
        .digest('hex')
    : 'anonymous';
  return { identity, quotaScope, credentialed };
}
