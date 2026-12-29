import test from 'node:test';
import assert from 'node:assert/strict';
import {
  failureCatalogue,
  failureGroupClassification,
  failureCatalogueSchema,
  classifyFailure,
  normalizeFailureCode,
} from '../server/update-failure-classes.js';

test('each observed IME number has one classification, explanation and client version', () => {
  const seen = new Set();
  for (const entry of failureCatalogue.entries.filter((e) => e.clientEvidence)) {
    assert.deepEqual(Object.keys(entry.clientEvidence), ['imeVersion']);
    assert.match(entry.clientEvidence.imeVersion, /^\d+\.\d+\.\d+\.\d+$/);
    assert.equal(entry.match.errorHex.length, 1);
    const [hex] = entry.match.errorHex;
    assert.match(hex, /^0x[0-9A-F]{8}$/);
    assert.ok(!seen.has(hex), hex);
    seen.add(hex);
    assert.ok(failureCatalogue.classes[entry.class]);
    assert.ok(entry.title.trim() && entry.explanation.trim() && entry.remedy);
    const result = classifyFailure({ errorHex: hex });
    assert.equal(result.entryId, entry.id);
    if (entry.basis === 'client') assert.deepEqual(result.clientEvidence, entry.clientEvidence);
  }
  // Frozen observations. Updating the classifier must not silently drop or reclassify a code.
  const expected = [
    ['detection', 'revision', ['0x87D1041C']],
    ['timeout', 'investigate', ['0x87D300C9', '0x87D30018']],
    [
      'installer',
      'investigate',
      ['0x87D1041D', '0x87D30007', '0x87D30011', '0x87D30067', '0x87D300CA', '0x87D300CC'],
    ],
    [
      'unknown',
      'investigate',
      [
        '0x87D30000',
        '0x87D300CE',
        '0x87D300D1',
        '0x87D300D3',
        '0x87D300D4',
        '0x87D300D5',
        '0x87D300D6',
        '0x87D300D7',
      ],
    ],
    [
      'installer',
      'revision',
      [
        '0x87D30001',
        '0x87D30002',
        '0x87D30003',
        '0x87D30004',
        '0x87D30005',
        '0x87D30006',
        '0x87D30008',
        '0x87D30009',
        '0x87D3000A',
        '0x87D3000B',
        '0x87D3000C',
        '0x87D3000D',
        '0x87D3000F',
        '0x87D30010',
        '0x87D30012',
        '0x87D30013',
        '0x87D30014',
        '0x87D30016',
        '0x87D300CB',
      ],
    ],
    [
      'environment',
      'investigate',
      ['0x87D30015', '0x87D30017', '0x87D3006B', '0x87D300CF', '0x87D300D0'],
    ],
    [
      'transient',
      'wait',
      [
        '0x87D30065',
        '0x87D30066',
        '0x87D30068',
        '0x87D30069',
        '0x87D3006A',
        '0x87D3006C',
        '0x87D300CD',
      ],
    ],
  ];
  for (const [category, remedy, codes] of expected)
    for (const errorHex of codes) {
      assert.ok(seen.has(errorHex), errorHex);
      const result = classifyFailure({ errorHex });
      assert.equal(result.class, category, errorHex);
      assert.equal(result.remedy, remedy, errorHex);
    }
});

test('older issue evidence stays readable without returning legacy names or changing the record', () => {
  const classification = structuredClone(classifyFailure({ errorHex: '0x87D30065' }));
  classification.clientEvidence.members = [{ name: 'Legacy', type: 'Fixture' }];
  const result = failureGroupClassification({ class: classification.class, classification });
  assert.deepEqual(result.clientEvidence, { imeVersion: classification.clientEvidence.imeVersion });
  assert.equal(classification.clientEvidence.members.length, 1);
});

test('IME content metadata lookup failure identifies throttling as one possible cause', () => {
  const result = classifyFailure({ errorHex: '0x87D30065' });
  assert.equal(result.class, 'transient');
  assert.equal(result.remedy, 'wait');
  assert.equal(result.basis, 'client');
  assert.equal(result.confidence, 'probable');
  assert.match(result.explanation, /one observed cause.*HTTP 429/i);
  assert.match(result.explanation, /retry.*24 hours/i);
});

test('published Windows Installer and AppX failures resolve without a detection fix', () => {
  const msi = classifyFailure({ errorCode: 1624 });
  assert.equal(msi.basis, 'official');
  assert.equal(msi.class, 'installer');
  assert.equal(classifyFailure({ errorHex: '0x80070658' }).entryId, msi.entryId);
  for (const errorHex of ['0x80073CF3', '0x80080204', '0x87D00324']) {
    const result = classifyFailure({ errorHex });
    assert.equal(result.basis, 'official');
    assert.equal(result.class, 'installer');
    assert.equal(result.remedy, 'investigate');
  }
  assert.equal(
    classifyFailure({ errorHex: '0x80070001' }).title,
    'Incorrect function (Windows error 1)',
  );
});

for (const entry of failureCatalogue.entries) {
  for (const value of [...entry.match.exitCodes, ...entry.match.errorHex]) {
    test(`${entry.id} classifies ${value} in every numeric representation`, () => {
      for (const errorCode of [value, Number(value), String(Number(value)), Number(value) | 0]) {
        const result = classifyFailure({ errorCode, facts: { resilient: true } });
        assert.equal(result.entryId, entry.id);
        assert.equal(result.class, entry.class);
        assert.equal(result.remedy, entry.remedy);
        assert.equal(result.explanation, entry.explanation);
        if (entry.class === 'unknown') {
          // A catalogue meaning can leave the underlying cause unknown.
          assert.equal(result.confidence, 'unknown');
          assert.equal(result.remedy, 'investigate');
        } else {
          assert.equal(
            result.confidence,
            ['support-answer', 'client'].includes(entry.basis) ? 'probable' : 'confirmed',
          );
        }
      }
      if (typeof value === 'string')
        assert.equal(
          classifyFailure({ errorHex: value.toLowerCase(), facts: { resilient: true } }).entryId,
          entry.id,
        );
      if (entry.basis === 'factory') {
        for (const facts of [undefined, {}, { resilient: false }])
          assert.equal(classifyFailure({ errorCode: value, facts }).class, 'unknown');
      }
    });
  }
}
test('unknown and conflicting codes retain facts without an invented explanation', () => {
  for (const value of [
    9999,
    -1,
    4294967295,
    '0xBAD01234',
    'not-a-code',
    1.5,
    4294967296,
    -2147483649,
    null,
  ]) {
    const result = classifyFailure({ errorCode: value });
    assert.equal(result.class, 'unknown');
    assert.equal(result.explanation, null);
    assert.equal(result.rawValue, value);
  }
  assert.equal(classifyFailure({ errorCode: 1603, errorHex: '0x80070652' }).confidence, 'unknown');
  assert.equal(normalizeFailureCode(-2147023293), 0x80070643);
});
test('catalogue validation rejects malformed data and ambiguous matches', () => {
  failureCatalogueSchema.parse(failureCatalogue);
  const mutate = (fn) => {
    const data = structuredClone(failureCatalogue);
    fn(data);
    return data;
  };
  for (const fn of [
    (d) => {
      d.entries[1].id = d.entries[0].id;
    },
    (d) => d.entries.push({ ...d.entries[0], id: 'duplicate-match' }),
    (d) => {
      d.entries[0].match = { exitCodes: [], errorHex: [] };
    },
    (d) => {
      d.entries[0].sources = ['http://example.com/'];
    },
    (d) => {
      d.entries[0].sources = ['file:///private'];
    },
    (d) => {
      d.entries[0].sources = [];
    },
    (d) => {
      d.entries[0].basis = 'client';
    },
    (d) => {
      d.entries.find((entry) => entry.basis === 'client').clientEvidence.members = [];
    },
    (d) => {
      d.entries.push({
        ...d.entries[0],
        id: 'win32-alias-conflict',
        match: { exitCodes: [5], errorHex: [] },
      });
    },
    (d) => {
      d.entries[0].class = 'invented';
    },
    (d) => {
      d.extra = true;
    },
  ])
    assert.throws(() => failureCatalogueSchema.parse(mutate(fn)));
  for (const entry of failureCatalogue.entries) {
    if (entry.basis === 'factory') assert.deepEqual(entry.sources, [], entry.id);
    else if (entry.basis !== 'client') assert.ok(entry.sources.length, entry.id);
    for (const source of entry.sources) assert.equal(new URL(source).protocol, 'https:');
  }
});
test('factory explanations are plain sentences without repository references', () => {
  const entries = failureCatalogue.entries.filter((entry) => entry.basis === 'factory');
  assert.equal(entries.length, 3);
  for (const entry of entries) {
    assert.doesNotMatch(entry.explanation, /docs\/|UPDATE-SELF-REPAIR-PLAN|\(.*C1.*\)/);
    assert.match(entry.explanation, /\.$/);
  }
});
