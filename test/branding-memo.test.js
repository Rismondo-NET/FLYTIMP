import test from 'node:test';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import zlib from 'node:zlib';
import { performancePng } from './perf-fixture.js';

// Each import owns an empty private memo; no production cache-control API is needed.
async function validator(name) {
  return (await import(`../server/psadt-branding.js?memo-test=${name}`)).validBrandingPng;
}

function countWork(t) {
  const inflate = t.mock.method(zlib, 'inflateSync');
  const decode = t.mock.method(Buffer, 'from');
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { inflations: () => inflate.mock.callCount(), decodes: () => decode.mock.callCount() };
}

test('exact PNG strings share immutable boolean outcomes and distinct strings miss', async (t) => {
  const valid = await validator('exact');
  const first = performancePng(6144, 101);
  const second = performancePng(6144, 102);
  const work = countWork(t);
  const result = valid(first);
  assert.equal(result, true);
  assert.equal(typeof result, 'boolean');
  assert.equal(work.inflations(), 1);
  assert.equal(valid((' ' + first).slice(1)), true);
  assert.equal(work.inflations(), 1, 'Equal string contents must reuse the exact outcome');
  assert.equal(Reflect.set(Object(result), 'value', false), true);
  assert.equal(valid(first), true, 'A caller cannot mutate a cached primitive result');
  assert.equal(work.inflations(), 1);
  assert.equal(valid(second), true);
  assert.equal(work.inflations(), 2, 'Distinct exact strings must be validated independently');
});

test('bounded invalid PNG strings cache false after real decoding and CRC rejection', async (t) => {
  const valid = await validator('invalid');
  const corrupt = Buffer.from(performancePng(6144, 103), 'base64');
  corrupt[40] ^= 1;
  const first = corrupt.toString('base64');
  corrupt[41] ^= 1;
  const second = corrupt.toString('base64');
  const cold = performancePng(6144, 104);
  const work = countWork(t);
  assert.equal(valid(first), false);
  assert.equal(work.decodes(), 1);
  assert.equal(work.inflations(), 0, 'CRC rejection happens before decompression');
  assert.equal(valid(first), false);
  assert.equal(work.decodes(), 1, 'A cached false must be distinguishable from a miss');
  assert.equal(valid(second), false);
  assert.equal(work.decodes(), 2);
  assert.equal(valid(cold), true);
  assert.ok(work.inflations() > 0, 'control: a cold valid PNG must be inflated');
});

test('PNG memo evicts the least recently used entry after eight distinct strings', async (t) => {
  const valid = await validator('entries');
  const images = Array.from({ length: 9 }, (_, i) => performancePng(6144, 110 + i));
  const work = countWork(t);
  for (const image of images.slice(0, 8)) assert.equal(valid(image), true);
  assert.equal(work.inflations(), 8);
  assert.equal(valid(images[0]), true);
  assert.equal(work.inflations(), 8);
  assert.equal(valid(images[8]), true);
  assert.equal(work.inflations(), 9);
  assert.equal(valid(images[0]), true);
  assert.equal(work.inflations(), 9, 'The recently used image must remain cached');
  assert.equal(valid(images[1]), true);
  assert.equal(work.inflations(), 10, 'The ninth image must evict an older entry');
});

test('PNG memo evicts by four MiB of UTF-16 key text before reaching eight entries', async (t) => {
  const valid = await validator('bytes');
  // Each key occupies 699,040 UTF-16 bytes: six fit in 4 MiB, seven do not.
  const images = Array.from({ length: 7 }, (_, i) => performancePng(349520, 130 + i));
  assert.equal(images[0].length * 2, 699040);
  const work = countWork(t);
  for (const image of images.slice(0, 6)) assert.equal(valid(image), true);
  assert.equal(work.inflations(), 6);
  assert.equal(valid(images[0]), true);
  assert.equal(work.inflations(), 6);
  assert.equal(valid(images[6]), true);
  assert.equal(work.inflations(), 7);
  assert.equal(valid(images[1]), true);
  assert.equal(work.inflations(), 8, 'Key text must be bounded independently of entry count');
});

test('empty, nonstring and oversized values keep their outcomes without decoding', async (t) => {
  const { validBrandingPng: valid, brandingImageLimit } =
    await import('../server/psadt-branding.js?memo-test=bypass');
  const oversized = 'A'.repeat(Math.ceil(brandingImageLimit / 3) * 4 + 4);
  const cold = performancePng(6144, 150);
  const work = countWork(t);
  assert.equal(valid(''), true);
  for (const value of [null, undefined, false, 0, {}, oversized, oversized])
    assert.equal(valid(value), false);
  assert.equal(work.decodes(), 0);
  assert.equal(work.inflations(), 0);
  assert.equal(valid(cold), true);
  assert.ok(work.decodes() > 0, 'control: a cold valid PNG must be decoded');
  assert.ok(work.inflations() > 0, 'control: a cold valid PNG must be inflated');
});
