import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Small inert fixture payloads should exercise the reserve policy without depending on host capacity.
// Tests of low space pass their own disk function, so the production thresholds remain in force.
export function fixtureDisk(freeBytes = 64 * 1024 ** 3) {
  return () => ({
    type: 0,
    bsize: 1,
    blocks: 128 * 1024 ** 3,
    bfree: freeBytes,
    bavail: freeBytes,
    files: 1000,
    ffree: 1000,
  });
}

// Only the isolated worker's root is replaced, in that child process. Other paths use the real disk.
export function fixtureDiskSource(root, freeBytes = 64 * 1024 ** 3) {
  return `import fs from 'node:fs';
import { resolve } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const physicalDisk = fs.statfsSync;
fs.statfsSync = (path, ...args) => resolve(String(path)) === ${JSON.stringify(resolve(root))}
  ? ${JSON.stringify(fixtureDisk(freeBytes)())}
  : physicalDisk(path, ...args);
syncBuiltinESMExports();
`;
}

export function fixtureDiskPreload(root, freeBytes) {
  const path = join(root, 'storage-capacity-fixture.mjs');
  writeFileSync(path, fixtureDiskSource(root, freeBytes));
  return pathToFileURL(path).href;
}
