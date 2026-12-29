import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from '../server/store.js';
import { CustomSources } from '../server/custom-sources.js';
import { tempDir } from './temp.js';
import { fixtureDisk } from './storage-fixture.js';
export const customHash = (b) => createHash('sha256').update(b).digest('hex').toUpperCase();
export function customSourcesFixture(options = {}) {
  const dataDir = tempDir('factory-custom-'),
    store = new Store(join(dataDir, 'db.sqlite'), { now: options.now || Date.now });
  store.put('tenant', { id: 'lab', name: 'Custom sources lab' });
  store.put('tenant', { id: 'other', name: 'Other customer' });
  const calls = [];
  const runner = async (_root, action, payload) => {
    calls.push({ action, payload });
    return {
      version: payload.expectedVersion,
      sha256: await (await import('../server/reuse.js')).fileHash(payload.path),
      signature: 'Valid',
      publisherMatches: true,
      signer: 'CN=Fixture Vendor',
    };
  };
  const sources = new CustomSources(store, resolve('.'), dataDir, {
    runner,
    disk: fixtureDisk(),
    ...options,
  });
  return { dataDir, store, sources, calls, close: () => store.close() };
}
export function customManifest(contents, extra = {}) {
  return {
    version: '1.0',
    files: Object.entries(contents).map(([path, data]) => ({
      path,
      size: Buffer.byteLength(data),
      sha256: customHash(data),
    })),
    ...extra,
  };
}
export async function fillCustomUpload(sources, u, contents) {
  for (let i = 0; i < u.files.length; i++)
    await sources.chunk(
      u.tenantId,
      u.id,
      i,
      u.files[i].received,
      Buffer.from(contents[u.files[i].path]).subarray(u.files[i].received),
    );
  return sources.commit(u.tenantId, u.id, 'tester');
}
