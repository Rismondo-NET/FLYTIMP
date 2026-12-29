import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';

test('native PSADT interval preserves history, resumes at 24 hours and yields to exhaustion and deadlines', async (t) => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  env.PSModulePath = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/Modules',
  );
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve('test/running-app-native-interval-fixture.ps1'),
      '-Root',
      resolve('.'),
      '-Output',
      tempDir('running-native-interval-'),
    ],
    { env, windowsHide: true, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const evidence = JSON.parse(result.stdout.trim());
  assert.equal(evidence.moduleVersion, '4.1.8');
  assert.equal(evidence.nativeClockReplacements, 1);
  assert.equal(evidence.nativeHistoryFunctionsUnchanged, true);
  assert.equal(evidence.processOperations, 0);
  assert.deepEqual(evidence.closingFirst, { countdown: false, closed: 0, canDefer: true });
  assert.deepEqual(evidence.closingExhausted, {
    countdown: 600,
    closed: ['fixtureapp'],
    canDefer: false,
  });

  await t.test(
    'first deferral persists native history and a retry inside 24 hours consumes nothing',
    () => {
      assert.deepEqual(evidence.first, { exitCode: 1602, prompts: 1, writes: 1, remaining: 2 });
      assert.deepEqual(evidence.second, { exitCode: 1602, prompts: 0, writes: 0, remaining: 2 });
      assert.equal(evidence.secondTimestampUnchanged, true);
    },
  );

  await t.test(
    'the interval suppresses a prompt just before 24 hours and permits it at equality',
    () => {
      assert.deepEqual(evidence.intervalBefore, {
        exitCode: 1602,
        prompts: 0,
        writes: 0,
        remaining: 2,
      });
      assert.deepEqual(evidence.intervalEqual, {
        exitCode: 1602,
        prompts: 1,
        writes: 1,
        remaining: 1,
      });
      assert.deepEqual(evidence.intervalAfter, {
        exitCode: 1602,
        prompts: 1,
        writes: 1,
        remaining: 1,
      });
    },
  );

  await t.test('exhaustion bypasses the interval and removes the deferral option', () => {
    assert.deepEqual(evidence.exhausted, {
      exitCode: 1602,
      prompts: 1,
      writes: 1,
      remaining: 0,
      canDefer: false,
    });
  });

  await t.test(
    'explicit deadlines expire strictly after equality while DeferDays expires at equality',
    () => {
      for (const key of ['explicitBefore', 'explicitEqual', 'daysBefore'])
        assert.deepEqual(evidence[key], { exitCode: 1602, prompts: 0, writes: 0, remaining: 2 });
      for (const key of ['explicitAfter', 'daysEqual', 'daysAfter'])
        assert.deepEqual(evidence[key], {
          exitCode: 1602,
          prompts: 1,
          writes: 1,
          remaining: 1,
          canDefer: false,
        });
    },
  );

  await t.test(
    'native busy detection combines all three signals and propagates dependency errors',
    () => {
      assert.deepEqual(evidence.busy, {
        none: false,
        microphone: true,
        presentation: true,
        powerPoint: true,
        dependencyErrors: { microphone: true, presentation: true, powerPoint: true },
        nativeFunctionUnchanged: true,
      });
    },
  );

  for (const kind of ['future', 'invalid']) {
    await t.test(
      `${kind} interval history is repaired natively and a five-minute retry consumes nothing`,
      () => {
        assert.equal(evidence.repairNativeHistoryFunctionsUnchanged, true);
        assert.deepEqual(evidence[`${kind}HistoryRepair`], {
          interval: 'clock-reset',
          reason: 'defer-interval',
          writes: 1,
          prompts: 0,
          remaining: 2,
          timestampRepaired: true,
          deadlineUnchanged: true,
          retryCadence: {
            interval: 'not-due',
            reason: 'defer-interval',
            writes: 0,
            prompts: 0,
            remaining: 2,
          },
          nativeRetry: { exitCode: 1602, prompts: 0, writes: 0, remaining: 2 },
        });
      },
    );
  }
});
