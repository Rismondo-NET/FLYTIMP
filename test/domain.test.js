import test from 'node:test';
import assert from 'node:assert/strict';
import {
  nextRing,
  ringsSchema,
  assignmentBody,
  settingsSchema,
  defaults,
  signingSchema,
  signingDefaults,
} from '../server/domain.js';
import { encrypt, decrypt, passwordHash, passwordMatches } from '../server/security.js';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { recipeSchema, recipeSaveSchema, recipeRewriteSchema } from '../server/domain.js';
import { updaterActionSchema, storedUpdaterActionSchema } from '../server/assignment-controls.js';
import {
  assertRecipeTemplateText,
  scriptTemplateRecipeFields,
} from '../server/script-template-text.js';

const recipes = JSON.parse(
  readFileSync(new URL('../catalog/recipes.json', import.meta.url), 'utf8'),
);
// Deliberate list: extend it when another operator field is inserted as text before marker replacement.
const guardedRecipeFields = [
  'name',
  'publisher',
  'installArgs',
  'uninstallArgs',
  'uninstallFile',
  'uninstallRegistryKey',
  'desktopShortcutMSIArgs',
  'desktopShortcutEXEArgs',
  'manualVersion',
  'archiveInstaller',
  'msixDependencies.path',
  'updaterActions.installArgument.value',
];
function markerRecipe(field, marker) {
  const recipe = { ...recipes[0] };
  if (field === 'msixDependencies.path')
    recipe.msixDependencies = [{ path: marker + '.msix', sha256: 'a'.repeat(64) }];
  else if (field === 'updaterActions.installArgument.value')
    recipe.updaterActions = [{ type: 'installArgument', value: marker }];
  else if (field === 'uninstallRegistryKey')
    recipe[field] = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + marker;
  else if (field === 'archiveInstaller') recipe[field] = marker + '.exe';
  else recipe[field] = marker;
  return recipe;
}
const templateIssue = (result, field) =>
  !result.success &&
  result.error.issues.some(
    (issue) =>
      issue.path[0] === field.split('.')[0] && issue.message.includes('script template markers'),
  );
// Saves and imports refuse the text; stored recipes and snapshots parse, and generation refuses them.
function assertGuarded(field, text) {
  const recipe = markerRecipe(field, text);
  for (const schema of [recipeSaveSchema, recipeRewriteSchema]) {
    const result = schema.safeParse(recipe);
    assert.equal(result.success, false, field + ': ' + text);
    assert.ok(templateIssue(result, field), field + ': ' + text);
  }
  assert.equal(templateIssue(recipeSchema.safeParse(recipe), field), false, field + ': ' + text);
  assert.throws(
    () => assertRecipeTemplateText(recipe),
    (error) =>
      error.code === 'RECIPE_TEMPLATE_TEXT' &&
      error.issues.some((issue) => issue.field.split('.')[0] === field.split('.')[0]),
    field + ': ' + text,
  );
}

test('the deliberate guarded field list matches the enforced recipe fields', () => {
  assert.deepEqual(
    [...new Set(guardedRecipeFields.map((field) => field.split('.')[0]))].sort(),
    [...scriptTemplateRecipeFields].sort(),
  );
});

function templateMarkers() {
  const directory = new URL('../powershell/', import.meta.url);
  const sources = readdirSync(directory)
    .filter((name) => name.endsWith('.ps1'))
    .map((name) => readFileSync(new URL(name, directory), 'utf8'));
  const phases = new Set(
    sources.flatMap((source) =>
      [...source.matchAll(/'((?:Pre-|Post-)?(?:Installation|Uninstallation|Repair))'/g)].map(
        (match) => match[1],
      ),
    ),
  );
  assert.equal(phases.size, 9, 'read all phases named by the generator');
  const markers = new Set([...phases].map((phase) => `## <Perform ${phase} tasks here>`));
  const prefixes = new Set();
  for (const source of sources)
    for (const line of source.split(/\r?\n/)) {
      if (!/\.(?:Replace|Contains)\(|\$(?:marker|pre|post)\s*=/.test(line)) continue;
      for (const match of line.matchAll(/'((?:''|[^'])*)'|"((?:`.|[^"])*)"/g)) {
        const literal = (match[1] ?? match[2]).split('`')[0];
        if (!literal.startsWith('## ')) continue;
        assert.match(literal, /^## (?:<|MARK:)/, 'new marker shape needs validation: ' + literal);
        prefixes.add(literal.startsWith('## <') ? '## <' : '## MARK:');
        if (literal.startsWith('## <') && !literal.includes('>'))
          for (const phase of phases) markers.add(literal + phase + ' tasks here>');
        else markers.add(literal);
      }
    }
  assert.deepEqual([...prefixes].sort(), ['## <', '## MARK:']);
  assert.ok(markers.has('## MARK: Invocation'));
  return [...markers, '## <Future template marker>', '## MARK: Future', '## <Unfinished'];
}

test('all raw recipe/profile text rejects every generator marker shape and literal', () => {
  const markers = templateMarkers();
  for (const field of guardedRecipeFields)
    for (const marker of markers) assertGuarded(field, marker);
  for (const schema of [recipeSchema, recipeSaveSchema]) {
    for (const field of ['manualVersion', 'architecture'])
      assert.equal(
        schema.safeParse({ ...recipes[0], [field]: '## <Perform Installation tasks here>' })
          .success,
        false,
      );
  }
});
test('multiline operator scripts and post-template configuration retain their intended text', () => {
  const marker = '## MARK: Invocation\n## <Perform Installation tasks here>';
  const scripts = Object.fromEntries(
    [
      'detectionScript',
      'requirementScript',
      'preInstallScript',
      'postInstallScript',
      'preUninstallScript',
      'postUninstallScript',
      'preRepairScript',
      'postRepairScript',
      'installScript',
      'uninstallScript',
      'repairScript',
    ].map((field) => [field, marker]),
  );
  const parsed = recipeSaveSchema.parse({
    ...recipes[0],
    ...scripts,
    archiveInstaller: '#.exe',
    msixDependencies: [{ path: '#.msix', sha256: 'a'.repeat(64) }],
    profileSettings: { companyName: marker },
  });
  for (const field of Object.keys(scripts)) assert.equal(parsed[field], marker);
  assert.equal(parsed.profileSettings.companyName, marker);
  assert.equal(parsed.archiveInstaller, '#.exe');
  assert.equal(parsed.msixDependencies[0].path, '#.msix');
  assert.equal(settingsSchema.parse({ ...defaults, companyName: marker }).companyName, marker);
});
test('installer argument fragments cannot assemble a later template marker when joined', () => {
  for (const [left, right] of [
    ['##', '<Perform Uninstallation tasks here>'],
    ['## <Perform', 'Uninstallation tasks here>'],
    ['##', 'MARK: Invocation'],
  ])
    for (const field of ['desktopShortcutMSIArgs', 'desktopShortcutEXEArgs', 'updaterActions']) {
      const recipe = {
        ...recipes[0],
        installArgs: left,
        suppressDesktopShortcut: true,
        ...(field === 'updaterActions'
          ? {
              updaterControl: 'disable',
              updaterActions: [{ type: 'installArgument', value: right }],
            }
          : { [field]: right }),
      };
      assert.equal(
        recipeSaveSchema.safeParse(recipe).success,
        false,
        field + ': ' + left + ' ' + right,
      );
    }
});
test('guarded text rejects double hashes before argument removal but accepts a single hash', () => {
  const rewrittenMarker = '## NO_DESKTOP_SHORTCUT=""<Perform Uninstallation tasks here>';
  for (const field of guardedRecipeFields)
    for (const text of [rewrittenMarker, 'label ## text', '##.exe']) assertGuarded(field, text);
  for (const schema of [recipeSchema, recipeSaveSchema, recipeRewriteSchema])
    for (const field of guardedRecipeFields) {
      // manualVersion independently permits only dotted numbers.
      if (field !== 'manualVersion')
        assert.doesNotThrow(() => schema.parse(markerRecipe(field, 'one # hash')), field);
    }
});

test('every bundled recipe still parses for saved profiles and build snapshots', () => {
  assert.ok(recipes.length > 0);
  for (const recipe of recipes) {
    assert.doesNotThrow(() => recipeSchema.parse(recipe), recipe.id);
    assert.doesNotThrow(() => recipeSaveSchema.parse(recipe), recipe.id);
  }
});
test('every bundled updater action still parses, including installer arguments', () => {
  const policies = JSON.parse(
    readFileSync(new URL('../catalog/updater-policies.json', import.meta.url), 'utf8'),
  );
  let installArguments = 0;
  for (const policy of policies)
    for (const action of [...policy.disable, ...policy.enable]) {
      assert.doesNotThrow(() => updaterActionSchema.parse(action), policy.id);
      assert.doesNotThrow(() => storedUpdaterActionSchema.parse(action), policy.id);
      if (action.type === 'installArgument') installArguments++;
    }
  assert.ok(installArguments > 0);
  // Catalogue policies keep the reserved-text rule; stored profile actions still parse on read.
  const action = { type: 'installArgument', value: 'FLAG=##' };
  const strict = updaterActionSchema.safeParse(action);
  assert.equal(strict.success, false);
  assert.deepEqual(strict.error.issues[0].path, ['value']);
  assert.match(strict.error.issues[0].message, /script template markers/);
  assert.equal(storedUpdaterActionSchema.safeParse(action).success, true);
});
const group = '5c2ab0fc-f6ef-40a7-8e36-423a64591967';
const ring = {
  name: 'Pilot',
  delayHours: 24,
  requireApproval: true,
  groupIds: [group],
  excludeGroupIds: [],
  intent: 'required',
  deadlineDays: 2,
  status: 'pending',
};
test('ring needs both elapsed time and explicit approval', () => {
  const rollout = { status: 'active', createdAt: '2026-09-01T00:00:00Z', rings: [{ ...ring }] };
  assert.equal(nextRing(rollout, Date.parse('2026-09-03')), null);
  rollout.rings[0].approvedAt = '2026-09-01T10:00:00Z';
  assert.equal(nextRing(rollout, Date.parse('2026-09-01T12:00:00Z')), null);
  assert.equal(nextRing(rollout, Date.parse('2026-09-03')), 0);
  rollout.status = 'paused';
  assert.equal(nextRing(rollout, Date.parse('2026-09-03')), null);
});
test('subsequent delay is anchored to actual previous assignment', () => {
  const rollout = {
    status: 'active',
    createdAt: '2026-08-01',
    rings: [
      { ...ring, status: 'assigned', assignedAt: '2026-09-01T00:00:00Z' },
      { ...ring, requireApproval: false },
    ],
  };
  assert.equal(nextRing(rollout, Date.parse('2026-09-01T23:59:00Z')), null);
  assert.equal(nextRing(rollout, Date.parse('2026-09-02')), 1);
  rollout.rings[1].status = 'error';
  assert.equal(nextRing(rollout, Date.parse('2026-09-02')), null);
});
test('duplicate and conflicting groups are rejected', () => {
  assert.equal(ringsSchema.safeParse([ring, ring]).success, false);
  assert.equal(ringsSchema.safeParse([{ ...ring, excludeGroupIds: [group] }]).success, false);
  assert.equal(ringsSchema.safeParse([{ ...ring, groupIds: [] }]).success, false);
  assert.equal(
    ringsSchema.safeParse([
      { ...ring, excludeGroupIds: ['e18dcff8-7fea-4dd4-ae88-6950fe20bba1'] },
      { ...ring, groupIds: ['e18dcff8-7fea-4dd4-ae88-6950fe20bba1'] },
    ]).success,
    false,
  );
});
test('assignment uses per-group target and UTC deadlines', () => {
  const body = assignmentBody(group, ring, false, new Date('2026-09-01T10:00:00Z'));
  assert.equal(body.settings.installTimeSettings.deadlineDateTime, '2026-09-03T10:00:00.000Z');
  assert.equal(body.target.groupId, group);
  assert.equal(
    assignmentBody(group, ring, true).target['@odata.type'],
    '#microsoft.graph.exclusionGroupAssignmentTarget',
  );
});
test('config accepts Windows paths and rejects script expansion', () => {
  assert.equal(settingsSchema.safeParse(defaults).success, true);
  assert.equal(
    settingsSchema.safeParse({ ...defaults, logPath: '$(Start-Process calc)' }).success,
    false,
  );
});
test('All Devices is a native Required target restricted to the last ring', () => {
  const all = { ...ring, target: 'allDevices', groupIds: [] };
  assert.equal(ringsSchema.safeParse([ring, all]).success, true);
  assert.equal(ringsSchema.safeParse([all]).success, true);
  for (const invalid of [
    [all, ring],
    [all, all],
    [{ ...all, groupIds: [group] }],
    [{ ...all, intent: 'available' }],
  ])
    assert.equal(ringsSchema.safeParse(invalid).success, false);
  assert.deepEqual(assignmentBody(null, all).target, {
    '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget',
  });
  assert.equal(assignmentBody(group, all, true).target.groupId, group);
});
test('signing defaults off and requires a certificate and supported timestamp URL', () => {
  assert.equal(settingsSchema.parse(defaults).codeSigning.enabled, false);
  assert.equal(signingSchema.safeParse({ ...signingDefaults, enabled: true }).success, false);
  const valid = { ...signingDefaults, enabled: true, certificateThumbprint: 'a'.repeat(40) };
  assert.equal(signingSchema.parse(valid).certificateThumbprint, 'A'.repeat(40));
  for (const timestampServer of [
    'file:///C:/test',
    'https://timestamp.digicert.com',
    'http://user:password@example.com',
    'http://example.com/#fragment',
  ])
    assert.equal(signingSchema.safeParse({ ...valid, timestampServer }).success, false);
});
test('encrypted credentials are authenticated, and passwords salted', () => {
  const key = randomBytes(32),
    value = encrypt('client-secret', key);
  assert.equal(decrypt(value, key), 'client-secret');
  assert.throws(() => decrypt(value, randomBytes(32)));
  const hash = passwordHash('long passphrase for testing');
  assert.equal(passwordMatches('wrong', hash), false);
  assert.equal(passwordMatches('long passphrase for testing', hash), true);
  assert.notEqual(hash, passwordHash('long passphrase for testing'));
});
