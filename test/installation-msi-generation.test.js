import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { generationFixture, powershell } from './installation-generation-fixture.js';
import { reconstructMsiArguments } from '../server/msi-arguments.js';

test(
  'PowerShell MSI resolver consumes the shared Node scope fixture table',
  { skip: process.platform !== 'win32' },
  () => {
    const p = powershell('test/installation-msi-scope-fixture.ps1', ['-Workspace', resolve('.')]);
    assert.equal(p.status, 0, p.stdout + p.stderr);
    assert.match(p.stdout, /MSI_SHARED_CASES_PASSED/);
  },
);
test(
  'MSI scope guards reject private property overrides and accept exact public overrides',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t);
    for (const installArgs of ['allusers=""', 'AllUsers=""']) {
      const built = await f.build('Private machine scope', {
        msi: { ALLUSERS: '1', MSIINSTALLPERUSER: '' },
        recipe: { installContext: 'user', installArgs },
      });
      assert.equal(built.failure?.code, 'MSI_SCOPE_MISMATCH', installArgs);
    }
    for (const property of ['msiinstallperuser', 'MsiInstallPerUser']) {
      const built = await f.build('Private user selector', {
        msi: { ALLUSERS: '2', MSIINSTALLPERUSER: '1' },
        recipe: { installArgs: `ALLUSERS=2 ${property}=""` },
      });
      assert.equal(built.failure?.code, 'MSI_SCOPE_MISMATCH', property);
    }
    for (const [installContext, msi, installArgs, scope] of [
      ['user', { ALLUSERS: '1' }, 'ALLUSERS=""', 'user'],
      [
        'system',
        { ALLUSERS: '2', MSIINSTALLPERUSER: '1' },
        'ALLUSERS=2 MSIINSTALLPERUSER=""',
        'machine',
      ],
      ['user', { ALLUSERS: '2', MSIINSTALLPERUSER: '' }, 'allusers=""', 'user'],
    ]) {
      const built = await f.build('Public scope control', {
        msi,
        recipe: { installContext, installArgs },
      });
      assert.equal(built.process.status, 0, built.process.stdout + built.process.stderr);
      assert.equal(
        built.result.installationPlan.evidence.find((e) => e.kind === 'msiInspection').scope,
        scope,
      );
    }
  },
);
test(
  'quoted unrelated MSI properties retain the SYSTEM ALLUSERS default',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t);
    for (const installArgs of [
      'NOTE="run ALLUSERS=2"',
      'NOTE="say ""ALLUSERS=2"" now"',
      'allusers=""',
    ]) {
      const built = await f.build('Quoted scope text', {
        msi: { ALLUSERS: '2', MSIINSTALLPERUSER: '1' },
        recipe: { installArgs },
      });
      assert.equal(built.process.status, 0, built.process.stdout + built.process.stderr);
      assert.equal(built.result.msiArguments, 'ALLUSERS=1 ' + installArgs);
      assert.equal(
        reconstructMsiArguments(built.payload.recipe, built.payload.release, built.result.msi),
        built.result.msiArguments,
      );
      assert.equal(
        built.result.installationPlan.evidence.find((e) => e.kind === 'msiInspection').scope,
        'machine',
      );
      const script = (await built.files())['Invoke-AppDeployToolkit.ps1'].toString('utf8');
      assert.ok(script.includes(`-AdditionalArgumentList 'ALLUSERS=1 ${installArgs}'`));
    }
  },
);
test(
  'MSI build enforcement rejects the ImageGlass shape and composes current-user arguments',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t);
    const bad = await f.build('ImageGlass shape', {
      recipe: { installArgs: 'ALLUSERS=2' },
      msi: { ALLUSERS: '2', MSIINSTALLPERUSER: '1' },
    });
    assert.equal(bad.failure?.code, 'MSI_SCOPE_MISMATCH');
    assert.match(
      bad.failure.error,
      /Authored:.*command-line:.*Remove the ALLUSERS override.*MSIINSTALLPERUSER=""/,
    );
    for (const [name, msi, args] of [
      ['dual', { ALLUSERS: '2', MSIINSTALLPERUSER: '' }, 'ALLUSERS=2 MSIINSTALLPERUSER=1'],
      ['user-only', {}, ''],
    ]) {
      const b = await f.build(name, { recipe: { installContext: 'user' }, msi });
      assert.equal(b.process.status, 0, b.process.stdout + b.process.stderr);
      assert.equal(b.result.msiArguments, args);
      assert.equal(
        reconstructMsiArguments(b.payload.recipe, b.payload.release, b.result.msi),
        args,
      );
      const script = (await b.files())['Invoke-AppDeployToolkit.ps1'].toString();
      assert.doesNotMatch(script, /ALLUSERS=1|\$factoryProduct in/);
      assert.equal(b.result.installationPlan.context, 'user');
      assert.equal(
        b.result.installationPlan.evidence.find((e) => e.kind === 'msiInspection').scope,
        'user',
      );
    }
    const machine = await f.build('machine-only', {
      recipe: { installContext: 'user' },
      msi: { ALLUSERS: '1' },
    });
    assert.equal(machine.failure?.code, 'MSI_SCOPE_MISMATCH');
    assert.match(machine.failure.error, /per-machine MSI cannot install per user/);
    const malformed = await f.build('malformed-user', {
      recipe: { installContext: 'user', installArgs: 'ALLUSERS="2' },
    });
    assert.equal(malformed.failure?.code, 'MSI_SCOPE_MISMATCH');
    const unresolved = await f.build('unresolved-system', {
      recipe: { installArgs: 'ALLUSERS=3' },
    });
    assert.equal(
      unresolved.process.status,
      0,
      unresolved.process.stdout + unresolved.process.stderr,
    );
    assert.match(unresolved.result.buildNotes[0], /unresolved/);
    assert.equal(
      unresolved.result.installationPlan.evidence.find((e) => e.kind === 'msiInspection').scope,
      'unresolved',
    );
  },
);
