import test from 'node:test';
import assert from 'node:assert/strict';
import { ContentRefreshRevisions } from '../server/content-refresh-revisions.js';
import { fixture, now } from './content-delivery-fixture.js';

test('F9 preview starts from local scope but live assignments above zero force delivering', async (t) => {
  const f = fixture(t);
  f.recipe('r');
  const old = f.pub('old', 'r', 2);
  f.pub('head', 'r', 3);
  f.inventory([{ id: old.appId, assigned: false, assignmentKnown: true }]);
  const build = f.store.put('build', {
    ...f.store.get('build', old.buildId),
    id: 'fresh',
    release: { version: '2' },
  });
  const fingerprints = {
    schema: 1,
    detection: 'new',
    commands: 'same',
    payload: 'same',
    requirementProperties: 'same',
  };
  f.model.fingerprints = async (candidate) => ({
    ...fingerprints,
    detection: candidate.id === build.id ? 'new' : 'old',
  });
  let assignments = 0;
  const revisions = {
    find: () => build,
    preview: async () => ({
      assignments: Array.from({ length: assignments }, () => ({ id: 'live' })),
      revision: 'live',
    }),
  };
  const service = new ContentRefreshRevisions(f.store, { now }, f.model, revisions, { now });
  service.current = () => 'fixture-inputs';
  assert.equal((await service.preview(f.tenant, build.id)).publications[0].delivering, false);
  assignments = 1;
  assert.equal((await service.preview(f.tenant, build.id)).publications[0].delivering, true);
});
