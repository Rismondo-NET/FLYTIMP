import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { profileFixture } from './profile-fixture.js';
import { recipeSchema, recipeSaveSchema } from '../server/domain.js';
import {
  exportProfile,
  parsePortable,
  resolveProfile,
  serializePortable,
} from '../server/portable-profiles.js';

test('G1/G6 recipe saves, shared imports and portable profiles enforce strict signer validation', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const original = f.store.all('recipe', 'local')[0],
    recipe = recipeSchema.parse(original),
    document = exportProfile(recipe);
  const readyLibrary = f.worker.mspManagement.saveLibrary(
    { recipe: { ...recipe, profileName: 'Reviewed publisher' } },
    'admin',
  );
  for (const signerPattern of ['*Vendor*', 'Vendor', 'CN=Vendor', 'CN=Vendor, O=Vendor, C=US']) {
    const invalid = { ...recipe, signerPattern };
    assert.equal(recipeSchema.safeParse(invalid).success, true, 'stored snapshots remain readable');
    const exported = exportProfile(invalid);
    assert.equal(exported.spec.recipe.signerPattern, signerPattern);
    assert.ok(
      serializePortable(exported, 'yaml').includes(signerPattern),
      'existing profiles remain exportable for review',
    );
    assert.equal(recipeSaveSchema.safeParse(invalid).success, false);
    for (const [path, method, body] of [
      ['/tenants/local/recipes', 'POST', invalid],
      ['/tenants/local/recipes/' + original.id, 'PUT', invalid],
      ['/library', 'POST', { recipe: invalid }],
    ]) {
      const result = await f.api(path, method, body);
      assert.equal(result.status, 400, JSON.stringify(result));
      assert.match(JSON.stringify(result.data), /Only CN and O are compared/);
    }
    const portable = {
      ...document,
      spec: { ...document.spec, recipe: { ...document.spec.recipe, signerPattern } },
    };
    assert.throws(() => parsePortable(portable), /Only CN and O are compared/);
    assert.throws(() => resolveProfile(portable, {}), /Only CN and O are compared/);
    // A legacy revision blocks only its target; a reviewed sibling remains ready.
    const lib = f.store.put('library', {
      id: randomUUID(),
      name: recipe.name,
      recipe: invalid,
      revision: 1,
    });
    f.worker.mspManagement.snapshot('library', lib);
    const set = f.worker.mspManagement.saveSet(
      { name: 'Legacy import', libraryIds: [lib.id, readyLibrary.id] },
      'admin',
    );
    const plan = await f.worker.mspManagement.preview(
      {
        appSetId: set.id,
        tenantIds: ['local'],
        stage: 'configure',
        overwrite: true,
        overrideReason: 'Fixture import boundary check',
      },
      'admin',
    );
    assert.match(plan.targets[0].errors.join('\n'), /Only CN and O are compared/);
    assert.equal(plan.valid, false);
    assert.equal(plan.ready, 1);
    assert.equal(plan.targets[1].errors.length, 0);
    await assert.rejects(
      f.worker.mspManagement.commit(
        {
          planId: plan.id,
          revision: plan.revision,
          operationKey: randomUUID(),
          targetIds: [plan.targets[0].id],
        },
        'admin',
      ),
      /Select only ready targets/,
    );
    assert.equal(f.store.get('recipe', original.id).signerPattern, recipe.signerPattern);
  }
  const saved = await f.api('/tenants/local/recipes/' + original.id, 'PUT', {
    ...recipe,
    signerPattern: 'CN="Vendor, Inc.", O="Vendor, Inc."',
  });
  assert.equal(saved.status, 200, JSON.stringify(saved));
});
