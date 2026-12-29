import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { recordKinds, volatileRecordKinds } from '../server/record-kinds.js';

test('every literal server store.put kind is registered for release integrity', () => {
  const root = new URL('../server/', import.meta.url);
  const unknown = [];
  for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.js')) continue;
    const source = readFileSync(`${file.parentPath}/${file.name}`, 'utf8');
    for (const [, , kind] of source.matchAll(/\bstore\s*\.\s*put\s*\(\s*(['"])(\w+)\1/g)) {
      if (!recordKinds.has(kind)) unknown.push(`${file.name}: ${kind}`);
    }
  }
  assert.deepEqual(unknown, []);
  assert.ok(recordKinds.has('managedSupersedence'));
  assert.equal(volatileRecordKinds.has('managedSupersedence'), false);
  for (const kind of ['companionSourceReview', 'companionTargetNotice', 'deliveryVersionSignal'])
    assert.ok(volatileRecordKinds.has(kind));
});
