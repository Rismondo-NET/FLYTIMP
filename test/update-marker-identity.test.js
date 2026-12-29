import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeMarkerVersion, updateMarkerId } from '../server/reuse.js';

const normalizationCases = [
  ['1.0 (x64)', '1.0__x64_'],
  ['1.0+build.7', '1.0+build.7'],
  ['x'.repeat(40), 'x'.repeat(32)],
  ['', '_'],
  ['版本β', '___'],
  ['1.0-😀', '1.0-__'],
  ['a\tb\nc', 'a_b_c'],
  ['1.2_3-4', '1.2_3-4'],
];

test('marker version normalization matches the pinned PowerShell writer contract', () => {
  const writer = readFileSync('powershell/UpdateResilience.ps1', 'utf8');
  const rule = writer.match(
    /\$version=\[regex\]::Replace\(\$TargetVersion,'([^']+)','([^']+)'\);if\(-not \$version\)\{\$version='([^']+)'\};if\(\$version.Length -gt (\d+)\)\{\$version=\$version.Substring\(0,(\d+)\)\}/,
  );
  assert.ok(rule, 'Set-FactoryUpdateMarker normalization must be reviewed when its rule changes');
  assert.deepEqual(rule.slice(1), ['[^A-Za-z0-9._+-]', '_', '_', '32', '32']);
  for (const [input, expected] of normalizationCases) {
    assert.equal(normalizeMarkerVersion(input), expected, JSON.stringify(input));
    assert.equal(
      (input.replace(new RegExp(rule[1], 'g'), rule[2]) || rule[3]).slice(0, Number(rule[5])),
      expected,
      'PowerShell writer table: ' + JSON.stringify(input),
    );
  }
});

test('application marker identities are shared across profiles and differ across applications', () => {
  const recipe = {
    id: 'profile-one',
    source: 'evergreen',
    evergreenName: 'Example',
    architecture: 'x64',
  };
  assert.equal(updateMarkerId(recipe), '29e67d8f-5c4d-5396-9872-20b83ff2c874');
  assert.equal(
    updateMarkerId(recipe),
    updateMarkerId({ ...recipe, id: 'profile-two', profileName: 'Other', tenantId: 'other' }),
  );
  assert.notEqual(
    updateMarkerId(recipe),
    updateMarkerId({ ...recipe, evergreenName: 'Unrelated' }),
  );
});
