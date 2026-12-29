import test from 'node:test';
import './powershell.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { ContentRefresh } from '../server/content-refresh.js';
import { ContentRefreshRevisions } from '../server/content-refresh-revisions.js';
import { ContentRefreshPolicy } from '../server/content-refresh-policy.js';
import { contentArtifacts } from '../server/content-artifacts.js';
import { fileHash } from '../server/reuse.js';

const fingerprints = (old) => ({
  schema: 1,
  detection: old ? 'old' : 'fresh',
  requirement: 'same',
  requirementProperties: 'same',
  commands: 'same',
  updateCommands: 'same',
  payload: 'same',
  payloadExceptDetection: 'same',
  cosmetic: 'same',
});
async function fixture(measure = null) {
  let clock = Date.parse('2026-10-02T12:00:00Z');
  const now = () => clock;
  const f = await packageRevisionFixture({ now });
  const model = new ContentRefresh(f.store, f.worker, {
    now,
    measure: measure || (async (_root, input) => fingerprints(input.build.id === f.old.id)),
  });
  const refresh = new ContentRefreshRevisions(f.store, f.worker, model, f.service);
  const policy = new ContentRefreshPolicy(f.store, f.worker, model, refresh);
  Object.assign(f.worker, {
    contentRefresh: model,
    contentRefreshRevisions: refresh,
    contentRefreshPolicy: policy,
  });
  return {
    ...f,
    model,
    refresh,
    policy,
    now,
    advanceClock: (ms) => {
      clock += ms;
    },
  };
}
test('missing evidence retries at a bounded cadence after the retained detection file is restored', async (t) => {
  let measured = 0;
  const f = await fixture(async (...args) => {
    measured++;
    return contentArtifacts(...args);
  });
  try {
    // Valid scripts, but no source-manifest payload evidence is needed for this defect.
    writeFileSync(f.old.detectionPath, "Write-Output 'Installed'; exit 0");
    f.old.detectionSha256 = await fileHash(f.old.detectionPath);
    f.store.put('build', f.old);
    const bytes = readFileSync(f.old.detectionPath);
    unlinkSync(f.old.detectionPath);
    const before = await f.model.fingerprints(f.old);
    assert.equal(before.detection, null);
    writeFileSync(f.old.detectionPath, bytes);
    assert.equal((await f.model.fingerprints(f.store.get('build', f.old.id))).detection, null);
    assert.equal(measured, 1);
    const direct = await contentArtifacts(f.worker.root, { mode: 'measure', build: f.old });
    assert.equal(typeof direct.detection, 'string');
    f.advanceClock(2 * 3600000);
    const after = await f.model.fingerprints(f.store.get('build', f.old.id));
    assert.equal(typeof after.detection, 'string');
    assert.equal(measured, 2);
    f.advanceClock(60000);
    assert.equal(
      (await f.model.fingerprints(f.store.get('build', f.old.id))).detection,
      after.detection,
    );
    assert.equal(measured, 2);
    t.diagnostic(
      JSON.stringify({
        missingFileFingerprint: before.detection,
        restoredFileDirectFingerprintPresent: !!direct.detection,
        restoredFileCachedFingerprint: after.detection,
        measurementCallsAfterTwoHours: measured,
      }),
    );
  } finally {
    f.store.close();
  }
});

test('partial behind assessments retry missing fingerprints within the existing assessment budget', async () => {
  let restored = false,
    measurements = 0;
  const f = await fixture(async (_root, input) => {
    measurements++;
    const old = input.build.id === f.old.id;
    return { ...fingerprints(old), ...(old && !restored ? { payload: null } : {}) };
  });
  try {
    await f.model.tick();
    let row = f.model.rows(f.tenant)[0];
    assert.equal(row.state, 'behind');
    assert.ok(row.unknown.includes('payload'));
    const checkedAt = row.checkedAt;
    assert.equal(measurements, 2);
    restored = true;
    f.advanceClock(300001);
    await f.model.tick();
    assert.equal(f.model.rows(f.tenant)[0].checkedAt, checkedAt);
    assert.equal(measurements, 2);
    f.advanceClock(3600000);
    await f.model.tick();
    row = f.model.rows(f.tenant)[0];
    assert.equal(row.state, 'behind');
    assert.deepEqual(row.unknown, []);
    assert.notEqual(row.checkedAt, checkedAt);
    assert.equal(measurements, 3);
    f.advanceClock(2 * 3600000);
    await f.model.tick();
    assert.equal(measurements, 3);
  } finally {
    f.store.close();
  }
});
