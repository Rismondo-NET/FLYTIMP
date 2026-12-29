import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { profileFixture } from './profile-fixture.js';
import { ringsSchema } from '../server/domain.js';

test('default enrollment remains available when a clone moves to a new application variant', async () => {
  const f = await profileFixture();
  try {
    const original = f.store.all('recipe', 'local')[0];
    const clone = await f.api(`/tenants/local/recipes/${original.id}/clone`, 'POST', {
      profileName: 'Restricted',
    });
    assert.equal(clone.status, 201);
    const edited = await f.api(`/tenants/local/recipes/${clone.data.id}`, 'PUT', {
      ...clone.data,
      architecture: 'arm64',
    });
    assert.equal(edited.status, 200);
    const enrolled = await f.api('/tenants/local/recipes', 'POST', {
      ...edited.data,
      profileName: 'Default',
    });
    assert.equal(enrolled.status, 201);
    assert.equal(enrolled.data.isDefaultProfile, true);
    assert.notEqual(enrolled.data.id, clone.data.id);
    assert.equal(f.store.get('recipe', clone.data.id).isDefaultProfile, false);
    assert.equal(
      (await f.api('/tenants/local/recipes', 'POST', { ...edited.data, profileName: 'Default' }))
        .data.id,
      enrolled.data.id,
    );
    assert.equal(
      (await f.api('/tenants/local/recipes', 'POST', edited.data)).data.id,
      clone.data.id,
    );
  } finally {
    await f.close();
  }
});

for (const operatorStatus of ['cancelled', 'paused'])
  test(`ring targeting reads preserve a concurrent ${operatorStatus} decision`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const f = await profileFixture();
    try {
      const recipe = f.store.all('recipe', 'local')[0];
      f.store.put('tenant', { ...f.store.get('tenant', 'local'), directoryId: randomUUID() });
      f.store.put('recipe', {
        ...recipe,
        id: 'review-sibling',
        profileName: 'Restricted',
        isDefaultProfile: false,
      });
      f.store.put('publication', {
        id: 'review-publication',
        tenantId: 'local',
        recipeId: recipe.id,
        appId: 'review-app',
      });
      const rings = ringsSchema.parse(
        ['Pilot', 'Broad'].map((name, index) => ({
          name,
          target: 'groups',
          groupIds: [randomUUID()],
          excludeGroupIds: [],
          delayHours: index * 24,
          requireApproval: false,
          intent: 'required',
          deadlineDays: 1,
        })),
      );
      const rollout = f.store.put('rollout', {
        id: 'review-rollout',
        tenantId: 'local',
        recipeId: recipe.id,
        appId: 'review-app',
        status: 'active',
        createdAt: new Date().toISOString(),
        rings: rings.map((r) => ({ ...r, status: 'pending' })),
      });
      let assigned = 0,
        targetingReads = 0;
      const rows = [];
      f.worker.graph = {
        request: async () => ({ publishingState: 'published' }),
        validateGroups: async () => {},
        ensureAssignment: async (
          _tenant,
          _app,
          body,
          before,
          _check,
          onDispatch,
          onAcknowledged,
        ) => {
          await before();
          onDispatch([...rows]);
          const receipt = { ...body, id: 'assignment-' + ++assigned };
          rows.push(receipt);
          onAcknowledged(receipt);
          return receipt;
        },
        list: async () => {
          const current = f.store.get('rollout', rollout.id);
          if (!current.rings[0].assignmentIds?.length) return rows;
          targetingReads++;
          current.status = operatorStatus;
          current.rings[1].approvedBy = 'concurrent-operator';
          f.store.put('rollout', current);
          return rows;
        },
      };
      await f.worker.rings();
      const saved = f.store.get('rollout', rollout.id);
      assert.equal(targetingReads, 1);
      assert.equal(saved.status, operatorStatus);
      assert.equal(saved.rings[0].status, 'assigned');
      assert.equal(saved.rings[1].approvedBy, 'concurrent-operator');
      await f.worker.rings();
      assert.equal(assigned, 1);
    } finally {
      await f.close();
    }
  });
