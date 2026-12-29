import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { recipeSchema, defaults } from '../server/domain.js';
import { savePolicy, readPolicy } from '../server/installation-context.js';

const seed = recipeSchema.parse(
  JSON.parse(readFileSync(new URL('../catalog/recipes.json', import.meta.url), 'utf8'))[0],
);
const release = {
  version: '1.0',
  architecture: 'x64',
  type: 'msi',
  uri: 'https://example.com/app.msi',
  sha256: 'A'.repeat(64),
};
function enable(store, tenant) {
  savePolicy(
    store,
    {
      ...readPolicy(store).policy,
      userInstallationsEnabled: true,
      enabledCustomers: [{ tenantId: tenant.id, directoryId: tenant.directoryId }],
      localPackagingEnabled: false,
    },
    'admin',
  );
}
function memory(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: randomUUID(),
    settings: defaults,
  });
  enable(store, tenant);
  return { store, tenant };
}
for (const [snapshot, current] of [
  ['system', 'user'],
  ['user', 'system'],
])
  test(`stale ${snapshot} build snapshot fails before remote preflight or download when current context is ${current}`, async (t) => {
    const { store, tenant } = memory(t),
      recipe = store.put('recipe', {
        ...seed,
        id: randomUUID(),
        tenantId: tenant.id,
        installContext: snapshot,
      });
    let effects = 0;
    const unexpected = () => {
      effects++;
      throw Error('No external effects allowed');
    };
    const worker = new Worker(store, {}, '.', '.', unexpected);
    worker.mspBulk = { verifyJob: unexpected };
    worker.github = { download: unexpected };
    worker.customSources = { resolveBuild: unexpected };
    const job = worker.enqueue(
      'build',
      tenant.id,
      {
        recipeId: recipe.id,
        recipe,
        release,
        settings: defaults,
      },
      'operator',
    );
    store.put('recipe', { ...recipe, installContext: current });
    await worker.run(job);
    assert.equal(store.get('job', job.id).code, 'INSTALL_CONTEXT_CHANGED');
    assert.equal(effects, 0);
    assert.equal(store.all('build').length, 0);
  });
