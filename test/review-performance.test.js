import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Storage } from '../server/storage.js';
import { tempDir } from './temp.js';

test(
  'review storage timing fixtures',
  { skip: !process.env.FACTORY_REVIEW_BENCHMARK },
  async (t) => {
    const now = () => Date.parse('2026-10-02T12:00:00Z');
    for (const [builds, files] of [
      [80, 250],
      [150, 400],
    ]) {
      const dir = tempDir('review-storage-benchmark-'),
        store = new Store(join(dir, 'db.sqlite'), { now });
      try {
        const storage = new Storage(store, { busy: false }, dir, {
          now,
          disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
        });
        for (let i = 0; i < builds; i++) {
          const path = join(storage.root, 'b' + i);
          mkdirSync(path);
          for (let j = 0; j < files; j++) writeFileSync(join(path, 'f' + j), 'fixture');
          store.put('build', {
            id: 'b' + i,
            tenantId: 't',
            recipeId: 'r',
            packagePath: join(path, 'f0'),
            createdAt: '2020-01-01',
            release: { version: String(i) },
          });
        }
        const start = performance.now();
        await storage.plan();
        t.diagnostic(
          JSON.stringify({ builds, files, planMs: Math.round(performance.now() - start) }),
        );
      } finally {
        store.close();
      }
    }
  },
);
