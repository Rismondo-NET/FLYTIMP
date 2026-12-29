import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { EvergreenRenames, loadEvergreenRenames } from '../server/evergreen-renames.js';
import { readJson } from './evergreen-renames-fixture.js';

test('available and unknown ids stay unchanged', () => {
  const renames = new EvergreenRenames([{ from: 'Former', to: 'Current' }]);
  assert.equal(renames.upstreamId('Former', new Set(['Former'])), 'Former');
  assert.equal(renames.upstreamId('Unrelated', new Set(['Current'])), 'Unrelated');
  assert.equal(renames.identityId('Unrelated', new Set(['Current'])), 'Unrelated');
});

test('a successor resolves upstream while the former id remains the identity', () => {
  const renames = new EvergreenRenames([{ from: 'Former', to: 'Current' }]);
  const available = new Set(['Current']);
  assert.equal(renames.upstreamId('Former', available), 'Current');
  assert.equal(renames.identityId('Current', available), 'Former');
});

test('chains choose the first available successor and earliest missing predecessor', () => {
  const renames = new EvergreenRenames([
    { from: 'First', to: 'Second' },
    { from: 'Second', to: 'Third' },
  ]);
  assert.equal(renames.upstreamId('First', new Set(['Third'])), 'Third');
  assert.equal(renames.identityId('Third', new Set(['Third'])), 'First');
  assert.equal(renames.upstreamId('First', new Set(['Second', 'Third'])), 'Second');
  assert.equal(renames.identityId('Third', new Set(['Second', 'Third'])), 'Third');
  assert.equal(renames.identityId('Third', new Set(['First', 'Third'])), 'Second');
});

test('coexisting former and successor definitions retain both ids without translation', () => {
  const renames = new EvergreenRenames([{ from: 'Former', to: 'Current' }]);
  const available = new Set(['Former', 'Current']);
  for (const id of available) {
    assert.equal(renames.upstreamId(id, available), id);
    assert.equal(renames.identityId(id, available), id);
  }
});

test('a missing successor leaves the original upstream failure intact', () => {
  const renames = new EvergreenRenames([{ from: 'Former', to: 'Current' }]);
  assert.equal(renames.upstreamId('Former', new Set()), 'Former');
});

test('invalid ids, duplicate origins, self references, cycles and merging chains fail loudly', () => {
  for (const entries of [
    {},
    [null],
    [{ from: '', to: 'Current' }],
    [{ from: 'Former', to: ' ' }],
    [{ from: 1, to: 'Current' }],
    [{ from: 'Former', to: 'Former' }],
    [
      { from: 'Former', to: 'Current' },
      { from: 'Former', to: 'Other' },
    ],
    [
      { from: 'First', to: 'Second' },
      { from: 'Second', to: 'First' },
    ],
    [
      { from: 'First', to: 'Current' },
      { from: 'Other', to: 'Current' },
    ],
  ])
    assert.throws(() => new EvergreenRenames(entries), /Evergreen rename/i);
});

// Scans catalogue data instead of listing applications, so a new reference is covered automatically.
function evergreenReferences(value, found = new Set(), underEvergreen = false) {
  if (typeof value === 'string') {
    const id = /^evergreen:(.+)$/.exec(value)?.[1];
    if (id) found.add(id);
    else if (underEvergreen && value) found.add(value);
  } else if (Array.isArray(value))
    for (const child of value) evergreenReferences(child, found, underEvergreen);
  else if (value && typeof value === 'object') {
    // Shapes in use: "evergreen:<id>" keys and strings, evergreenName, {provider|source, id} and
    // lists of ids under an "evergreen" key.
    if ([value.provider, value.source].includes('evergreen') && typeof value.id === 'string')
      found.add(value.id);
    for (const [key, child] of Object.entries(value)) {
      evergreenReferences(key, found);
      if (key === 'evergreenName' && typeof child === 'string' && child) found.add(child);
      evergreenReferences(child, found, key === 'evergreen');
    }
  }
  return found;
}
const unresolved = (references, definitions, renames) =>
  [...references].filter((id) => !definitions.has(renames.upstreamId(id, definitions))).sort();
function catalogue() {
  const files = readdirSync(resolve('catalog')).filter(
      (file) => file.endsWith('.json') && !['evergreen.json', 'winget.json'].includes(file),
    ),
    references = new Set();
  for (const file of files) evergreenReferences(readJson(resolve('catalog', file)), references);
  return {
    references,
    definitions: new Set(readJson(resolve('catalog/evergreen.json')).items.map((item) => item.id)),
    renames: loadEvergreenRenames(resolve('.')),
  };
}

test('every Evergreen id referenced by the catalogue exists in the bundled definitions or is covered by a rename', () => {
  const { references, definitions, renames } = catalogue();
  assert.ok(references.size > 5, 'the scan must find the catalogue references');
  // Every file that mentions the provider must contribute at least one reference.
  for (const file of readdirSync(resolve('catalog')).filter(
    (name) => name.endsWith('.json') && !['evergreen.json', 'winget.json'].includes(name),
  )) {
    const data = readJson(resolve('catalog', file));
    if (/evergreen/i.test(JSON.stringify(data)) && file !== 'evergreen-renames.json')
      assert.ok(
        evergreenReferences(data).size,
        file + ' mentions Evergreen but the scan found no id',
      );
  }
  assert.deepEqual(unresolved(references, definitions, renames), []);
  // A rename that reaches no bundled definition is a typing error or names an unknown application.
  assert.deepEqual(unresolved(renames.successor.keys(), definitions, renames), []);
});

test('a reference to an id the definitions no longer contain fails unless a rename covers it', () => {
  const { references, definitions, renames } = catalogue();
  for (const removed of references) {
    const remaining = new Set([...definitions].filter((id) => id !== removed));
    assert.deepEqual(unresolved(references, remaining, renames), [removed]);
    // The same definitions under a successor id are accepted once the rename is recorded.
    const renamed = new Set([...remaining, 'FixtureSuccessor']);
    assert.deepEqual(unresolved(references, renamed, new EvergreenRenames([])), [removed]);
    assert.deepEqual(
      unresolved(
        references,
        renamed,
        new EvergreenRenames([{ from: removed, to: 'FixtureSuccessor' }]),
      ),
      [],
    );
  }
});
