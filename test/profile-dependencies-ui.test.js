import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source = readFileSync(
  new URL('../public/profile-dependencies-ui.js', import.meta.url),
  'utf8',
);
const context = () => {
  const c = vm.createContext({
    tenantId: 'customer',
    state: { tenant: { directoryId: 'directory' } },
    esc: (s) => String(s).replaceAll('<', '&lt;'),
  });
  vm.runInContext(source, c);
  return c;
};
test('unrelated application edits preserve saved dependency settings even when the lookup is unavailable', () => {
  const c = context();
  c.form = { dependencyEditor: { loaded: false, dirty: false } };
  assert.equal(vm.runInContext('readRecipeDependencies(form)', c), undefined);
  assert.equal(vm.runInContext('recipeDependencySummary(form)', c), 'Existing settings unchanged');
  c.form.dependencyEditor.dirty = true;
  assert.throws(
    () => vm.runInContext('readRecipeDependencies(form)', c),
    /Load dependency settings/,
  );
});
test('edited dependencies send only directory-bound IDs and modes and reject customer switches', () => {
  const c = context();
  c.form = {
    dependencyEditor: {
      loaded: true,
      dirty: true,
      tenantId: 'customer',
      directoryId: 'directory',
      revision: 2,
      enabled: true,
      selected: new Map([['app', { name: 'Example <runtime>', mode: 'detect' }]]),
    },
  };
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('readRecipeDependencies(form)', c))), {
    expectedDirectoryId: 'directory',
    revision: 2,
    enabled: true,
    dependencies: [{ appId: 'app', mode: 'detect' }],
  });
  c.state.tenant.directoryId = 'other';
  assert.throws(() => vm.runInContext('readRecipeDependencies(form)', c), /Customer changed/);
  c.state.tenant.directoryId = 'directory';
  c.tenantId = 'other';
  assert.throws(() => vm.runInContext('readRecipeDependencies(form)', c), /Customer changed/);
});
