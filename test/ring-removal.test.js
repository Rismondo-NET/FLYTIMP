import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { ringDeletionPreview, deleteRings } from '../server/ring-removal.js';
import { tempDir } from './temp.js';
const fixture = (t) => {
  const dir = tempDir('ring-delete-'),
    s = new Store(join(dir, 'db.sqlite'));
  t.after(() => {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return s;
};
test('only finished customer rollouts can be deleted and assignment evidence is retained', (t) => {
  const s = fixture(t),
    row = s.put('rollout', {
      id: 'r',
      tenantId: 'a',
      status: 'active',
      rings: [{ status: 'assigned', assignmentIds: ['intune-assignment'] }],
    });
  assert.throws(
    () =>
      deleteRings(s, 'a', 'r', { revision: ringDeletionPreview(s, 'a', 'r').revision }, 'admin'),
    /Cancel future stages/,
  );
  s.put('rollout', { ...row, status: 'cancelled' });
  const p = ringDeletionPreview(s, 'a', 'r');
  assert.throws(() => deleteRings(s, 'b', 'r', { revision: p.revision }, 'admin'), /not found/);
  assert.throws(() => deleteRings(s, 'a', 'r', { revision: 'old' }, 'admin'), /changed/);
  deleteRings(s, 'a', 'r', { revision: p.revision }, 'admin');
  assert.equal(s.get('rollout', 'r').status, 'cancelled');
  assert.deepEqual(s.get('rollout', 'r').rings, row.rings);
  assert.ok(s.get('rollout', 'r').deletedAt);
  assert.throws(() => ringDeletionPreview(s, 'a', 'r'), /not found/);
  assert.equal(s.events('a')[0].action, 'rollout.deleted');
});
test('template deletion detects new subscribers and requires automation dependencies to be resolved', (t) => {
  const s = fixture(t);
  s.put('ringTemplate', { id: 'a', tenantId: 'a', rings: [{ name: 'Pilot' }] });
  const before = ringDeletionPreview(s, 'a');
  s.put('subscription', {
    id: 's',
    tenantId: 'a',
    recipeId: 'app',
    enabled: true,
    autoPublish: true,
    assignmentMode: 'rings',
  });
  assert.throws(() => deleteRings(s, 'a', null, { revision: before.revision }, 'admin'), /changed/);
  assert.throws(
    () => deleteRings(s, 'a', null, { revision: ringDeletionPreview(s, 'a').revision }, 'admin'),
    /automatic updates/,
  );
  s.put('subscription', { ...s.get('subscription', 's'), rings: [{ name: 'Own stages' }] });
  deleteRings(s, 'a', null, { revision: ringDeletionPreview(s, 'a').revision }, 'admin');
  assert.equal(s.get('ringTemplate', 'a'), null);
  assert.equal(s.get('subscription', 's').autoPublish, true);
});
