import { runningAppBuildPayload } from '../server/running-app-settings.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { ContentRefresh } from '../server/content-refresh.js';
import { effectiveSettings } from '../server/profiles.js';
import { hash } from '../server/reuse.js';
import { tempDir } from './temp.js';

export const clock = Date.parse('2026-10-10T12:00:00Z');
export const now = () => clock;
export const at = new Date(clock).toISOString();
const recipes = JSON.parse(readFileSync('catalog/recipes.json', 'utf8'));
export function fixture(t) {
  const store = new Store(join(tempDir('s4-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: 'directory',
    connectionStatus: 'connected',
  });
  const model = new ContentRefresh(store, { now }, { now });
  model.epoch = 'fixture';
  const recipe = (id) =>
    store.put('recipe', {
      ...recipes[(Number(id.replace('r', '')) || 0) % recipes.length],
      id,
      tenantId: tenant.id,
      isDefaultProfile: false,
      profileName: 'Fixture ' + id,
    });
  const pub = (id, recipeId, ordinal, extra = {}) => {
    const profile = store.get('recipe', recipeId, tenant.id);
    store.put('build', { id, tenantId: tenant.id, recipeId, recipe: profile });
    const publication = store.put('publication', {
      id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      recipeId,
      appId: 'app-' + id,
      buildId: id,
      version: String(ordinal),
      updatesOnly: false,
      createdAt: new Date(clock - (100 - ordinal) * 3600000).toISOString(),
      ...extra,
    });
    store.put('contentAssessment', {
      ...publication,
      publicationId: id,
      publishedBuildId: id,
      application: profile.name,
      kind: publication.updatesOnly ? 'Update-only' : 'Install',
      epoch: model.epoch,
      inputs: hash(
        runningAppBuildPayload(store, tenant, {
          recipe: profile,
          settings: effectiveSettings(tenant, profile),
        }),
      ),
      state: 'behind',
      reasons: ['detection'],
      unknown: [],
      changed: 'Detection changed.',
      since: at,
      expectedBuildId: 'expected-' + recipeId,
    });
    return publication;
  };
  const inventory = (apps, extra = {}) =>
    store.put('inventory', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      complete: true,
      checkedAt: at,
      apps,
      ...extra,
    });
  return { store, tenant, model, recipe, pub, inventory };
}
