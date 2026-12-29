import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { applyInstallerRule } from '../server/catalogue.js';
import { ContentRefresh } from '../server/content-refresh.js';
import { discoveryKey } from '../server/domain.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';

const products = JSON.parse(readFileSync(resolve('catalog/registered-products.json'), 'utf8'));
const withRule = products.filter((entry) => entry.installer);

// A stored release that matches the reviewed rule, built only from the catalogue entry.
function storedRelease(entry, patch = {}) {
  const rule = entry.installer;
  const path = rule.pathPattern
    .slice(1, -1)
    .replace(/\[0-9\]\+/g, '5')
    .replace(/\\\./g, '.');
  return {
    version: '5.7',
    architecture: rule.sourceArchitectures[0],
    installerType: rule.type,
    uri: `https://${rule.host}${path}`,
    sha256: 'a'.repeat(64),
    productCode: entry.registryKey,
    ...patch,
  };
}
const recipeFor = (entry) => ({ source: 'winget', wingetId: entry.installer.wingetId });

test('the catalogue has installer rules to exercise', () => {
  assert.ok(withRule.length > 0);
});

test('a release discovered before a rule existed receives the rule of the current catalogue', () => {
  for (const entry of withRule) {
    const release = storedRelease(entry);
    assert.equal(release.applicationArchitectures, undefined);
    const applied = applyInstallerRule(recipeFor(entry), release);
    assert.deepEqual(applied.applicationArchitectures, entry.installer.applicationArchitectures);
    // Everything else about the stored release is untouched, and the input is not mutated.
    assert.deepEqual(
      { ...applied, applicationArchitectures: undefined },
      { ...release, applicationArchitectures: undefined },
    );
    assert.equal(release.applicationArchitectures, undefined);
    // Applying it again changes nothing.
    assert.deepEqual(applyInstallerRule(recipeFor(entry), applied), applied);
  }
});

test('a stale or wrong stored value follows the catalogue, and a release the rule does not match loses it', () => {
  for (const entry of withRule) {
    const wrong = storedRelease(entry, { applicationArchitectures: ['arm64'] });
    assert.deepEqual(
      applyInstallerRule(recipeFor(entry), wrong).applicationArchitectures,
      entry.installer.applicationArchitectures,
    );
    for (const patch of [
      { uri: 'https://unrelated.invalid/setup.exe' },
      { productCode: 'Other' },
      { installerType: 'portable' },
    ]) {
      const other = storedRelease(entry, { ...patch, applicationArchitectures: ['x64'] });
      assert.equal(
        'applicationArchitectures' in applyInstallerRule(recipeFor(entry), other),
        false,
      );
    }
  }
});

test('recipes that are not WinGet profiles and releases without data are returned unchanged', () => {
  const entry = withRule[0];
  const release = storedRelease(entry);
  assert.equal(applyInstallerRule({ source: 'manual' }, release), release);
  assert.equal(applyInstallerRule(null, release), release);
  assert.equal(applyInstallerRule(recipeFor(entry), null), null);
});

test('a rebuild of a stored release and the content comparison use the same current rule', async () => {
  const entry = withRule[0];
  const f = await packageRevisionFixture({ now: () => Date.parse('2026-10-02T12:00:00Z') });
  try {
    const recipe = { ...f.store.get('recipe', f.recipe.id, f.tenant.id), ...recipeFor(entry) };
    f.store.put('recipe', recipe);
    const release = storedRelease(entry, { discoveryKey: discoveryKey(recipe) });
    f.store.put('release', {
      ...release,
      id: f.tenant.id + ':' + recipe.id,
      tenantId: f.tenant.id,
      recipeId: recipe.id,
    });
    const preview = f.service.rebuildPreview(f.tenant, recipe.id);
    assert.equal(preview.requiresDiscovery, false);
    const job = f.service.rebuild(
      f.tenant,
      recipe.id,
      { revision: preview.revision },
      'operator',
      'operator',
    );
    assert.deepEqual(
      job.payload.release.applicationArchitectures,
      entry.installer.applicationArchitectures,
    );
    // The comparison computes its expected content from the same release.
    const model = new ContentRefresh(f.store, f.worker, {
      now: () => Date.parse('2026-10-02T12:00:00Z'),
    });
    const published = { release: { ...release }, installerSha256: release.sha256 };
    assert.deepEqual(
      model.release({ ...recipe, tenantId: f.tenant.id }, published).applicationArchitectures,
      entry.installer.applicationArchitectures,
    );
  } finally {
    f.store.close();
  }
});
