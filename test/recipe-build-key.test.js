import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defaults, recipeSchema } from '../server/domain.js';
import {
  buildKey,
  buildKeyInputs,
  buildKeySourceFiles,
  scopedBuildKeyVersion,
} from '../server/reuse.js';

const read = (name) => JSON.parse(readFileSync(new URL('../catalog/' + name, import.meta.url)));
const seed = read('recipes.json')[0];
const root = fileURLToPath(new URL('..', import.meta.url));
const path = (name) => 'catalog/' + name;

test('only a custom requirement with recovery binds the build key to its profile', () => {
  const inputs = { runtime: 'fixed-runtime', sources: buildKeySourceFiles.map(() => '') };
  const recipe = {
    name: 'Fixture',
    publisher: 'Fixture vendor',
    source: 'evergreen',
    evergreenName: 'Fixture',
    architecture: 'x64',
    allowedHosts: ['example.test'],
    signerPattern: '*',
    iconSource: 'installer',
  };
  const release = { version: '2.0', type: 'msi' };
  const key = (id, fields = {}, metadata = {}) =>
    buildKey(
      root,
      {
        recipe: { ...recipe, id, ...fields },
        release: { ...release, ...metadata },
        settings: defaults,
      },
      inputs,
    );
  const stable = '4db6b307b73d72e0b4b4041ac7b22170da968fb2163bcc44423b3d80db76c518';
  assert.equal(key('profile-a'), stable);
  assert.equal(key('profile-b'), stable);
  const requirement = { requirementScript: "Write-Output 'False'" };
  const uninstall = { upgradeBehavior: 'uninstallPrevious' };
  assert.notEqual(key('profile-a', requirement), key('profile-b', requirement));
  assert.equal(key('profile-a', {}, uninstall), key('profile-b', {}, uninstall));
  assert.equal(
    key('profile-a', { ...requirement, updateResilience: 'off' }, uninstall),
    key('profile-b', { ...requirement, updateResilience: 'off' }, uninstall),
  );
  assert.notEqual(
    key('profile-a', requirement, uninstall),
    key('profile-b', requirement, uninstall),
  );
  const overridden = { ...requirement, upgradeBehaviorOverride: 'uninstallPrevious' };
  assert.notEqual(key('profile-a', overridden), key('profile-b', overridden));
});

const cases = {
  'desktop-shortcuts.json': read('desktop-shortcuts.json').map((entry) => {
    const [source, id] = entry.ids[0].split(':');
    return {
      recipe: {
        source,
        [source === 'winget' ? 'wingetId' : 'evergreenName']: id,
        suppressDesktopShortcut: true,
      },
      facts: { type: entry.msi ? 'msi' : 'exe', desktopShortcut: true },
    };
  }),
  'updater-policies.json': read('updater-policies.json').map((entry) => ({
    recipe: { updaterControl: 'disable', updaterPolicyId: entry.id },
    facts: { updaterPolicy: true },
  })),
  'registered-products.json': read('registered-products.json').map((entry) => ({
    facts: { registeredIdentities: [[{ productCode: entry.registryKey }]] },
  })),
  'installer-failure-signatures.json': read('installer-failure-signatures.json').engines.map(
    (entry) => ({ facts: { failureEngine: entry.engine } }),
  ),
};

test('each catalogue entry affects only packages selecting it, and only used module bytes enter the key', () => {
  assert.ok(Number.isInteger(scopedBuildKeyVersion));
  const inputs = buildKeyInputs(root);
  function change(file, value) {
    const index = buildKeySourceFiles.indexOf(file);
    assert.notEqual(index, -1);
    const sources = [...inputs.sources];
    sources[index] = value;
    return { ...inputs, sources };
  }
  for (const [file, recipes] of Object.entries(cases)) {
    for (const [selected, { recipe, facts }] of recipes.entries()) {
      const payload = {
        recipe: recipeSchema.parse({ ...seed, ...recipe }),
        release: { version: '100.0', type: 'exe' },
        settings: defaults,
        installerFacts: { modules: ['powershell/InstallerLogging.ps1'], ...facts },
      };
      const key = (source = inputs) => buildKey('.', payload, source);
      const original = key();
      const reorder = (v) =>
        Array.isArray(v)
          ? v.map(reorder)
          : v && typeof v === 'object'
            ? Object.fromEntries(
                Object.entries(v)
                  .reverse()
                  .map(([k, item]) => [k, reorder(item)]),
              )
            : v;
      assert.equal(key(change(path(file), JSON.stringify(reorder(read(file))))), original);
      for (const changed of recipes.keys()) {
        const content = read(file);
        const entries = Array.isArray(content) ? content : content.engines;
        entries[changed].testRevision = 1;
        assert.equal(
          key(change(path(file), JSON.stringify(content))) === original,
          selected !== changed,
          `${file} selected ${selected}, changed ${changed}`,
        );
      }
      assert.notEqual(key(change('powershell/Factory.Core.ps1', '# changed')), original);
      assert.notEqual(key(change('powershell/InstallerLogging.ps1', '# changed')), original);
      assert.equal(key(change('powershell/ShortcutCleanup.ps1', '# changed')), original);
    }
  }
});
