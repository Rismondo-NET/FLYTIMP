import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Attention } from '../server/attention.js';
import { discoveryKey } from '../server/domain.js';
import { tempDir } from './temp.js';

export const H = 3600000,
  NOW = Date.parse('2026-10-23T12:00:00Z'),
  ago = (hours) => new Date(NOW - hours * H).toISOString(),
  catalogueRecipe = JSON.parse(
    readFileSync(new URL('../catalog/recipes.json', import.meta.url), 'utf8'),
  ).find((recipe) => recipe.name === 'Google Chrome');

export function fixture(t, { hasAssignments = false } = {}) {
  const store = new Store(join(tempDir('update-stalls-'), 'db.sqlite'), { now: () => NOW });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'a',
    name: 'Test customer',
    directoryId: 'directory-a',
  });
  function application(id = 'profile', tenantId = tenant.id) {
    const recipe = store.put('recipe', {
      ...catalogueRecipe,
      id,
      tenantId,
      ...(id === 'profile' ? {} : { profileName: id, isDefaultProfile: false }),
    });
    const sub = store.put('subscription', {
      id: `${tenantId}:${id}`,
      tenantId,
      recipeId: id,
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'none',
    });
    store.put('publication', {
      id: `${tenantId}:${id}:old`,
      tenantId,
      recipeId: id,
      appId: `${id}-app`,
      version: '1.0',
      createdAt: ago(200),
      ...(hasAssignments ? { assignmentsInheritedAt: ago(199) } : {}),
    });
    const release = store.put('release', {
      id: `${tenantId}:${id}`,
      tenantId,
      recipeId: id,
      version: '2.0',
      checkedAt: ago(1),
      discoveryKey: discoveryKey(recipe),
    });
    const job = store.put('job', {
      id: `${tenantId}:${id}:discovery`,
      tenantId,
      kind: 'discover',
      status: 'succeeded',
      payload: { recipeId: id, discoveryKey: discoveryKey(recipe) },
      result: { version: '2.0' },
      sourceVerifiedAt: ago(72),
      finishedAt: ago(72),
    });
    return { recipe, sub, release, job };
  }
  const own = application();
  const attention = new Attention(store, { now: () => NOW });
  assert.equal(
    attention.forTenant('a').filter((row) => row.kind === 'update-stalled').length,
    1,
    'control: this fixture has an unexplained overdue update',
  );
  return {
    store,
    attention,
    tenant,
    ...own,
    application,
    stalls: (id = tenant.id) =>
      attention.forTenant(id).filter((row) => row.kind === 'update-stalled'),
    jobRow: (fields) =>
      store.put('job', {
        id: 'cause',
        tenantId: tenant.id,
        kind: 'build',
        status: 'failed',
        finishedAt: ago(24),
        payload: { recipeId: own.recipe.id, release: { version: '2.0' } },
        ...fields,
      }),
  };
}
