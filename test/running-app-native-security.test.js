import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';

const windowsOnly =
  process.platform === 'win32' ? false : 'Requires Windows CIM and registry security APIs';
const helperPath = resolve('powershell/RunningAppDiscovery.ps1');

function runFixture(scope, output, helper = helperPath) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  const powershellRoot = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0');
  env.PSModulePath = join(powershellRoot, 'Modules');
  return spawnSync(
    join(powershellRoot, 'powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve('test/running-app-native-security-fixture.ps1'),
      '-Root',
      resolve('.'),
      '-Output',
      output,
      '-Helper',
      helper,
      '-Scope',
      scope,
    ],
    { env, windowsHide: true, encoding: 'utf8', timeout: 60000 },
  );
}

function withOutput(run) {
  const output = tempDir('running-native-security-');
  try {
    return run(output);
  } finally {
    rmSync(output, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

function assertSuccessful(result) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim());
}

test(
  'native owner SID helper resolves only the fixture child to the current identity',
  { skip: windowsOnly },
  () => {
    withOutput((output) => {
      const result = assertSuccessful(runFixture('owner', output));
      assert.equal(result.ownerMatchedCurrentIdentity, true);
      assert.equal(result.childCleaned, true);
    });
  },
);

test(
  'native registry ACL helper persists the restricted DACL and restores the isolated HKCU key',
  { skip: windowsOnly },
  () => {
    withOutput((output) => {
      const result = assertSuccessful(runFixture('acl', output));
      assert.equal(result.protectedDacl, true);
      assert.equal(result.fullControlPrincipalCount, 2);
      assert.equal(result.noInheritedAce, true);
      assert.equal(result.noUserSpecificAce, true);
      assert.equal(result.originalDescriptorRestored, true);
      assert.equal(result.registryKeyRemoved, true);
    });
  },
);

for (const mutation of [
  {
    name: 'owner SID result is removed',
    scope: 'owner',
    before: 'if($owner.ReturnValue -eq 0){[string]$owner.Sid}',
    after: 'if($owner.ReturnValue -eq 0){}',
    assertion: 'NATIVE_OWNER_SID_MISMATCH',
  },
  {
    name: 'registry ACL application is removed',
    scope: 'acl',
    before:
      'function Set-FactoryRunningRecordAcl($Key){$Key.SetAccessControl((New-FactoryRunningRecordSecurity))}',
    after: 'function Set-FactoryRunningRecordAcl($Key){}',
    assertion: 'NATIVE_ACL_NOT_PROTECTED',
  },
]) {
  test(
    `native security assertions reject a helper whose ${mutation.name}`,
    { skip: windowsOnly },
    () => {
      withOutput((output) => {
        const source = readFileSync(helperPath, 'utf8');
        assert.equal(
          source.split(mutation.before).length,
          2,
          'Native security mutation must replace exactly one target',
        );
        const mutatedHelper = join(output, 'RunningAppDiscovery-mutated.ps1');
        writeFileSync(mutatedHelper, source.replace(mutation.before, mutation.after), 'utf8');
        const result = runFixture(mutation.scope, output, mutatedHelper);
        assert.equal(result.error, undefined, result.error?.message);
        assert.equal(result.status, 1, result.stderr || result.stdout);
        assert.match(result.stderr, new RegExp(mutation.assertion));
      });
    },
  );
}

test(
  'native registry ACL enforcement across another principal and HKLM access',
  {
    skip: 'This session cannot exercise another principal or an elevation boundary for HKLM access; the real isolated HKCU descriptor is validated separately.',
  },
  () => {},
);
