import test from 'node:test';
import assert from 'node:assert/strict';
import { SourceFailureError } from '../server/source-failures.js';
import { discoveryKey } from '../server/domain.js';
import { jobNeedsAttention } from '../server/attention.js';
import { fixture0451, day } from './source-fix4-fixture.js';

for (const path of ['worker', 'heal'])
  test(`FIX4 F4 repro1 0.45.1 uncoded obsolete key is superseded through ${path}`, async (t) => {
    const f = fixture0451(t, path === 'heal' ? 'keychange' : 'uncoded');
    const old = f.history.job[0];
    assert.equal(old.code, undefined);
    if (path === 'worker') {
      f.store.put('recipe', { ...f.recipe, filters: { installerType: 'msi' } });
      assert.notEqual(discoveryKey(f.store.get('recipe', f.recipe.id)), old.payload.discoveryKey);
      await f.run();
    } else await f.heal();
    const recovered = f.store.get('job', old.id);
    assert.equal(recovered.status, 'recovered');
    assert.equal(recovered.recoveryReason, 'configurationChanged');
    assert.equal(recovered.error, old.error);
    assert.equal(jobNeedsAttention(recovered), false);
  });

for (const marker of [
  { sourceReadFailed: false },
  { sourceVerifiedAt: '2026-10-08T11:17:00.022Z' },
])
  test(`FIX4 F4 0.45.2-shape keyed post-read failure supersedes without classifying (${Object.keys(marker)[0]})`, async (t) => {
    const f = fixture0451(t, 'uncoded');
    const old = f.history.job[0];
    const row = f.store.put('job', { ...old, ...marker });
    await f.heal();
    assert.deepEqual(
      f.store.get('job', old.id),
      row,
      'same-key workflow failure remains ordinary work',
    );
    f.store.put('recipe', { ...f.recipe, filters: { installerType: 'msi' } });
    f.advance(6 * 60000);
    await f.heal();
    assert.equal(f.store.get('job', old.id).status, 'recovered');
    assert.equal(f.store.get('job', old.id).recoveryReason, 'configurationChanged');
    assert.equal(f.store.all('sourceIssue').length, 0);
  });
