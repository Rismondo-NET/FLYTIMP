import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inheritedAssignments,
  comparisonAssignments,
  inheritanceTargets,
} from '../server/assignment-inheritance.js';
import { revisionHash } from '../server/package-revisions.js';
import {
  withoutNullProperties,
  assignmentDifferencePaths,
} from '../server/assignment-comparison.js';

const target = { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' };
const row = (settings, extraTarget = {}) => ({
  intent: 'available',
  target: { ...target, ...extraTarget },
  settings,
});
const digest = (rows) => revisionHash(comparisonAssignments(rows));

test('comparison removes recursive null, undefined and emptied objects without changing input', () => {
  const input = [
    row(
      {
        notifications: 'showAll',
        restartSettings: null,
        inUseSettings: { nested: { unused: null } },
        missing: undefined,
      },
      { extension: { unused: null } },
    ),
  ];
  const before = structuredClone(input);
  assert.equal(digest(input), digest([row({ notifications: 'showAll' })]));
  assert.equal(digest([row(null)]), digest([row({ unused: null })]));
  assert.notEqual(digest([row(undefined)]), digest([row({})]));
  assert.deepEqual(input, before);
});

test('comparison retains non-null settings, intent, groups, filters and primitive values', () => {
  const original = [row({ notifications: 'showAll' })];
  for (const changed of [
    row({ notifications: 'hideAll' }),
    row({ notifications: 'showAll', installTimeSettings: { useLocalTime: false } }),
    row({ notifications: 'showAll', extension: 0 }),
    row({ notifications: 'showAll', extension: '' }),
    row(
      { notifications: 'showAll' },
      { deviceAndAppManagementAssignmentFilterId: 'filter-fixture' },
    ),
    { ...original[0], intent: 'required' },
    {
      ...original[0],
      target: {
        '@odata.type': '#microsoft.graph.groupAssignmentTarget',
        groupId: '11111111-1111-4111-8111-111111111111',
      },
    },
  ])
    assert.notEqual(digest(original), digest([changed]));
});

test('comparison keeps date text verbatim and nested array order', () => {
  const a = row({
    installTimeSettings: { deadlineDateTime: '2026-10-07T12:00:00Z' },
    values: [1, 2],
  });
  assert.notEqual(
    digest([a]),
    digest([
      row({ ...a.settings, installTimeSettings: { deadlineDateTime: '2026-10-07T12:00:00.000Z' } }),
    ]),
  );
  assert.notEqual(digest([a]), digest([row({ ...a.settings, values: [2, 1] })]));
  assert.notEqual(digest([row({ values: [null, 1] })]), digest([row({ values: [1, null] })]));
  assert.notEqual(
    digest([row({ values: [{ unused: null }, { enabled: true }] })]),
    digest([row({ values: [{ enabled: true }] })]),
  );
});

test('comparison sorts after null removal so row and property order remain stable', () => {
  const a = row({ notifications: 'showAll' }),
    b = { ...row({ notifications: 'hideAll' }), intent: 'required' };
  assert.deepEqual(
    comparisonAssignments([a, b]),
    comparisonAssignments([
      { ...b, settings: { unused: null, notifications: 'hideAll' } },
      { ...a, settings: { notifications: 'showAll', inUseSettings: null } },
    ]),
  );
  assert.equal(digest([a, b]), digest([b, a]));
});

test('Graph assignment write payload keeps the released fixture bytes including nulls', () => {
  const rows = [
    {
      id: 'assignment-fixture',
      source: 'direct',
      intent: 'available',
      target: { ...target, '@odata.context': 'ignored', unused: undefined },
      settings: {
        '@odata.type': 'microsoft.graph.win32LobAppAssignmentSettings',
        notifications: 'showAll',
        restartSettings: null,
        installTimeSettings: null,
        deliveryOptimizationPriority: 'notConfigured',
        autoUpdateSettings: null,
      },
    },
  ];
  const expected =
    '{"mobileAppAssignments":[{"@odata.type":"#microsoft.graph.mobileAppAssignment","intent":"available","target":{"@odata.type":"#microsoft.graph.allLicensedUsersAssignmentTarget"},"settings":{"@odata.type":"#microsoft.graph.win32LobAppAssignmentSettings","notifications":"showAll","restartSettings":null,"installTimeSettings":null,"deliveryOptimizationPriority":"notConfigured","autoUpdateSettings":null}}]}';
  assert.equal(JSON.stringify({ mobileAppAssignments: inheritedAssignments(rows) }), expected);
  comparisonAssignments(rows);
  assert.equal(JSON.stringify({ mobileAppAssignments: inheritedAssignments(rows) }), expected);
});

for (const [name, value, expected] of [
  ['originally empty object retained', {}, {}],
  ['null-only object removed', { a: null }, undefined],
  ['nested emptied object removed', { nested: { a: null } }, undefined],
  ['nested originally empty object retained', { nested: {} }, { nested: {} }],
])
  test(`comparison ${name}`, () => {
    assert.deepEqual(withoutNullProperties(value), expected);
  });

test('comparison distinguishes a non-null empty settings property from absent or null', () => {
  const empty = [row({ notifications: 'showAll', inUseSettings: {} })];
  assert.notEqual(digest(empty), digest([row({ notifications: 'showAll' })]));
  assert.notEqual(digest(empty), digest([row({ notifications: 'showAll', inUseSettings: null })]));
  assert.equal(
    digest([row({ notifications: 'showAll', inUseSettings: { a: null } })]),
    digest([row({ notifications: 'showAll' })]),
  );
});

const differences = (expected, observed) =>
  assignmentDifferencePaths(comparisonAssignments(expected), comparisonAssignments(observed));
const users = row({ notifications: 'showAll' });
const group = {
  ...users,
  target: {
    '@odata.type': '#microsoft.graph.groupAssignmentTarget',
    groupId: '11111111-1111-4111-8111-111111111111',
    deviceAndAppManagementAssignmentFilterType: 'none',
  },
};
for (const [name, expected, observed, paths] of [
  ['extra row reports only assignments', [users], [users, group], ['assignments']],
  ['missing row reports only assignments', [users, group], [users], ['assignments']],
  [
    'changed row reports its exact field',
    [users, group],
    [{ ...users, intent: 'required' }, group],
    ['intent'],
  ],
  ['reordered rows match', [users, group], [group, users], []],
  ['duplicate reordered rows match', [users, users, group], [group, users, users], []],
  ['extra duplicate reports only assignments', [users], [users, users], ['assignments']],
  ['missing duplicate reports only assignments', [users, users], [users], ['assignments']],
  [
    'one changed duplicate reports its exact field',
    [users, users, group],
    [users, { ...users, intent: 'required' }, group],
    ['intent'],
  ],
  [
    'same rows with null drift match',
    [users, group],
    [group, { ...users, settings: { ...users.settings, inUseSettings: null } }],
    [],
  ],
])
  test(`difference paths: ${name}`, () => {
    assert.deepEqual(differences(expected, observed), paths);
  });

test('inheritance target conflicts preserve released comparison of rows from one source read', () => {
  assert.throws(
    () =>
      inheritanceTargets(
        [
          row({ notifications: 'showAll' }),
          { ...row({ notifications: 'showAll', inUseSettings: null }), intent: 'required' },
        ],
        'updateOnly',
      ),
    /conflicting target settings/,
  );
});

test('comparison removes settings emptied by undefined before write cleanup', () => {
  assert.equal(digest([row({ unused: undefined })]), digest([row(undefined)]));
  assert.equal(
    digest([row({ notifications: 'showAll', inUseSettings: { nested: { unused: undefined } } })]),
    digest([row({ notifications: 'showAll' })]),
  );
  assert.equal(
    digest([row({ notifications: 'showAll' }, { extension: { unused: undefined } })]),
    digest([row({ notifications: 'showAll' })]),
  );
});

for (const [before, after] of [
  [{}, []],
  [[], {}],
  [{}, [true]],
  [[true], {}],
])
  test(`difference paths identify object/array type changes (${Array.isArray(before)} to ${Array.isArray(after)}, length ${before.length || 0} to ${after.length || 0})`, () => {
    assert.deepEqual(
      differences([row({ inUseSettings: before })], [row({ inUseSettings: after })]),
      ['settings.inUseSettings'],
    );
  });
