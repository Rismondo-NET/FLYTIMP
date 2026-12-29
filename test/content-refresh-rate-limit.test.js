import { contentFingerprintNormalizationVersion } from '../server/content-artifacts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldBatch } from 'node:timers/promises';
import { ContentRefresh } from '../server/content-refresh.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';

const fingerprints = (old) => ({
  schema: 1,
  normalizationVersion: contentFingerprintNormalizationVersion,
  detection: 'same',
  requirement: 'same',
  requirementProperties: 'same',
  commands: 'same',
  updateCommands: 'same',
  payload: old ? 'previous-support' : 'current-support',
  payloadExceptDetection: old ? 'previous-support' : 'current-support',
  cosmetic: 'same',
});

test('content refresh accepts only bounded integer scan options', async (t) => {
  const now = () => Date.parse('2026-10-02T12:00:00Z');
  const f = await packageRevisionFixture({ now });
  t.after(() => f.store.close());
  const setup = (options) => new ContentRefresh(f.store, f.worker, { now, ...options });
  const lower = setup({ assessmentBatchSize: 1, scanIntervalMinutes: 1 });
  assert.equal(lower.assessmentBatchSize, 1);
  assert.equal(lower.scanIntervalMs, 60000);
  const upper = setup({ assessmentBatchSize: 50, scanIntervalMinutes: 60 });
  assert.equal(upper.assessmentBatchSize, 50);
  assert.equal(upper.scanIntervalMs, 3600000);
  for (const [key, values] of [
    ['assessmentBatchSize', [0, 51, 1.5, '5']],
    ['scanIntervalMinutes', [0, 61, 1.5, '5']],
  ])
    for (const value of values) assert.throws(() => setup({ [key]: value }), { name: 'ZodError' });
});

test('500 publications receive at most five assessments per five-minute pass and cached sweeps yield to the event loop', async (t) => {
  let clock = Date.parse('2026-10-02T12:00:00Z');
  const now = () => clock;
  const f = await packageRevisionFixture({ now });
  try {
    f.store.put('build', { ...f.old, contentFingerprints: fingerprints(true) });
    f.store.put('build', { ...f.build, contentFingerprints: fingerprints(false) });
    f.store.remove('publication', f.publication.id);
    for (let index = 0; index < 500; index++)
      f.store.put('publication', {
        ...f.publication,
        id: 'publication-' + String(index).padStart(4, '0'),
        appId: randomUUID(),
        updatesOnly: index % 2 === 0,
      });
    const count = () =>
      Number(
        f.store.db
          .prepare(
            "SELECT count(*) AS total FROM records WHERE kind='contentAssessment' AND tenant=?",
          )
          .get(f.tenant.id).total,
      );
    const all = f.store.all.bind(f.store);
    f.store.all = (kind, tenant) => {
      assert.ok(
        !['publication', 'build', 'job'].includes(kind),
        'Assessment must use bounded indexed pages',
      );
      return all(kind, tenant);
    };
    f.graph.request = () => {
      throw Error('Assessment must not call Graph');
    };
    let yields = 0,
      sinceYield = 0,
      maxItems = 0;
    const chunks = [];
    let sample = 0;
    const service = new ContentRefresh(f.store, f.worker, {
      now,
      measure: () => {
        throw Error('Stored fingerprints must be reused');
      },
      yieldControl: async () => {
        if (sample) chunks.push(performance.now() - sample);
        maxItems = Math.max(maxItems, sinceYield);
        sinceYield = 0;
        await yieldBatch();
        yields++;
        sample = performance.now();
      },
    });
    const assess = service.assess.bind(service);
    service.assess = async (...args) => {
      sinceYield++;
      const start = performance.now();
      const result = await assess(...args);
      // Include the last item of a pass even though it has no following yield.
      chunks.push(performance.now() - start);
      return result;
    };
    const start = service.tick();
    await service.tick();
    await start;
    assert.equal(count(), 5);
    await service.tick();
    clock += 299999;
    await service.tick();
    assert.equal(count(), 5);
    for (let pass = 1; pass < 100; pass++) {
      clock += pass === 1 ? 1 : 300000;
      sample = 0;
      const before = count();
      await service.tick();
      assert.equal(count() - before, 5, 'pass ' + pass);
      assert.equal(count(), (pass + 1) * 5);
    }
    assert.equal(count(), 500);
    // A complete unchanged sweep must also yield instead of chaining 500 resolved promises.
    clock += 300000;
    sample = 0;
    let heartbeat = 0,
      pumping = true;
    const pump = async () => {
      while (pumping) {
        await yieldBatch();
        heartbeat++;
      }
    };
    const pending = pump();
    const revision = f.store.revisions(['contentAssessment']);
    await service.tick();
    pumping = false;
    await pending;
    assert.equal(f.store.revisions(['contentAssessment']), revision);
    assert.equal(count(), 500);
    assert.ok(heartbeat >= 500, 'Other loop work must run throughout the unchanged sweep');
    assert.ok(yields >= 1000);
    assert.equal(maxItems, 1);
    const ordered = chunks.sort((a, b) => a - b);
    const p99 = ordered[Math.floor(ordered.length * 0.99)];
    const max = ordered.at(-1);
    t.diagnostic(
      'Assessment synchronous chunks: p99=' +
        p99.toFixed(2) +
        ' ms, max=' +
        max.toFixed(2) +
        ' ms; yields=' +
        yields,
    );
    // The yield and heartbeat counts above prove the structure deterministically. Wall-clock
    // bounds stay generous because the full suite runs this file on loaded build machines, where
    // the slowest percent took between 60 and 200 ms.
    assert.ok(p99 < 500, 'Most publication turns must finish quickly');
    assert.ok(max < 1000, 'No long blocking sweep is permitted');
  } finally {
    f.store.close();
  }
});
