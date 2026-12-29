import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { alwaysRunMutations, selectMutations } from './mutation-selection.js';

test('mutation sample is stable under insertion, ordering and tuple/object representation', () => {
  const cases = Array.from({ length: 256 }, (_, i) => ['case-' + i]);
  const selected = selectMutations(cases, 'fixture', false).map(([name]) => name);
  assert.ok(selected.length > 0 && selected.length < cases.length / 4);
  assert.deepEqual(
    selectMutations(cases, 'fixture', false).map(([name]) => name),
    selected,
  );
  const inserted = [['new case'], ...cases].reverse();
  assert.deepEqual(
    selectMutations(inserted, 'fixture', false)
      .filter(([name]) => name !== 'new case')
      .map(([name]) => name)
      .sort(),
    [...selected].sort(),
  );
  assert.deepEqual(
    selectMutations(
      cases.map(([name]) => ({ name })),
      'fixture',
      false,
    ).map(({ name }) => name),
    selected,
  );
});

test('every required safety mutation runs regardless of hash or suite', () => {
  const cases = [...alwaysRunMutations].map((name) => [name]);
  for (const suite of ['one', 'two', 'renamed'])
    assert.deepEqual(selectMutations(cases, suite, false), cases);
});

test('full mutation tier retains every case including unsampled cases', () => {
  const cases = Array.from({ length: 100 }, (_, i) => ['case-' + i]);
  assert.equal(selectMutations(cases, 'fixture', true), cases);
});

test('record expiry is always tested independently of root expiry', () => {
  const name = 'trust stale durable record';
  assert.ok(alwaysRunMutations.has(name), 'Record expiry must always run');
  assert.deepEqual(selectMutations([[name]], 'record-expiry', false), [[name]]);
});

test('over-cap damage mutations cannot be sampled away', () => {
  for (const [suite, name] of [
    ['running-app-review-round2-mutations.test', 'turn over-cap uncertainty into a quiet wait'],
  ]) {
    assert.ok(alwaysRunMutations.has(name), 'Safety contract must always run: ' + name);
    assert.deepEqual(selectMutations([[name]], suite, false), [[name]]);
  }
});

test('every dedicated mutation suite uses the shared tier selector', () => {
  for (const file of readdirSync('test').filter((name) => name.endsWith('-mutations.test.js'))) {
    const source = readFileSync('test/' + file, 'utf8');
    assert.ok(
      source.includes("from './mutation-selection.js'"),
      file + ': selector import missing',
    );
    assert.match(source, /of selectMutations\(/, file + ': selector is not used for execution');
  }
});

test('FULL environment flag selects all without a caller override', () => {
  const canonicalPrevious = process.env.FLYTIMP_FULL_MUTATIONS;
  const previous = process.env.FACTORY_FULL_MUTATIONS;
  const cases = Array.from({ length: 100 }, (_, i) => ['environment-' + i]);
  try {
    delete process.env.FACTORY_FULL_MUTATIONS;
    process.env.FLYTIMP_FULL_MUTATIONS = '1';
    assert.equal(selectMutations(cases, 'fixture'), cases);
    delete process.env.FLYTIMP_FULL_MUTATIONS;
    process.env.FACTORY_FULL_MUTATIONS = '1';
    assert.equal(selectMutations(cases, 'fixture'), cases);
    process.env.FACTORY_FULL_MUTATIONS = '0';
    assert.ok(selectMutations(cases, 'fixture').length < cases.length);
  } finally {
    if (canonicalPrevious === undefined) delete process.env.FLYTIMP_FULL_MUTATIONS;
    else process.env.FLYTIMP_FULL_MUTATIONS = canonicalPrevious;
    if (previous === undefined) delete process.env.FACTORY_FULL_MUTATIONS;
    else process.env.FACTORY_FULL_MUTATIONS = previous;
  }
});

test('must-run mutation names still exist in the actual safety suites', () => {
  const sources = readdirSync('test')
    .filter((name) => name.endsWith('.test.js') && name !== 'mutation-selection.test.js')
    .map((name) => readFileSync('test/' + name, 'utf8'))
    .join('\n');
  for (const name of alwaysRunMutations)
    assert.ok(sources.includes(name), 'Must-run mutation renamed or removed: ' + name);
});
