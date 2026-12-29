import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './temp.js';
import { confirmPublishedScripts, exactStagedPatch } from '../server/publication-scripts.js';

const detector = Buffer.from('\uFEFFWrite-Output "München"\r\n');
const requirement = Buffer.from('\uFEFFWrite-Output "True"\r\n');
const digest = (value) => createHash('sha256').update(value).digest('hex');
const build = {
  detectionSha256: digest(detector),
  requirementSha256: digest(requirement),
  installationPlan: { context: 'user' },
  detectionTransport: 'file-bytes',
};
function live() {
  return {
    id: 'app',
    detectionRules: [
      {
        '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptDetection',
        scriptContent: detector.toString('base64'),
        runAs32Bit: false,
        enforceSignatureCheck: false,
      },
    ],
    requirementRules: [
      {
        '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptRequirement',
        displayName: 'Older application version installed',
        scriptContent: requirement.toString('base64'),
        runAs32Bit: false,
        enforceSignatureCheck: false,
        runAsAccount: 'user',
        operator: 'equal',
        detectionType: 'boolean',
        detectionValue: 'true',
      },
    ],
  };
}
test('new publication of a retained unsigned ASCII build confirms exact bytes and requires a recorded hash', async () => {
  const app = live(),
    path = join(tempDir('publication-encoding-'), 'Detect.ps1');
  const bytes = Buffer.from('\uFEFFWrite-Output "healthy"\r\n'),
    old = {
      ...build,
      detectionPath: path,
      detectionSha256: digest(bytes),
      detectionTransport: undefined,
    };
  writeFileSync(path, bytes);
  app.detectionRules[0].scriptContent = bytes.subarray(3).toString('base64');
  const read = async () => assert.fail('already read');
  assert.equal(
    await confirmPublishedScripts(read, app, old, false, 'recover'),
    digest(bytes.subarray(3)),
  );
  await assert.rejects(
    confirmPublishedScripts(read, app, old, false, 'file-bytes'),
    /detection script/,
  );
  await assert.rejects(
    confirmPublishedScripts(read, app, { ...old, detectionSha256: undefined }, false, 'file-bytes'),
    /no detection script hash/,
  );
  app.detectionRules[0].scriptContent = bytes.toString('base64');
  assert.equal(
    await confirmPublishedScripts(read, app, old, false, 'file-bytes'),
    old.detectionSha256,
  );
});

test('an inactive legacy stage restores verified bytes and rejects an unexpected script before activation', async () => {
  const path = join(tempDir('staged-detection-'), 'Detect.ps1');
  writeFileSync(path, detector);
  const old = { ...build, detectionPath: path, detectionTransport: undefined };
  const staged = live();
  staged.detectionRules[0].scriptContent = detector.subarray(3).toString('base64');
  const fixed = await exactStagedPatch(staged, old, true);
  assert.equal(fixed.detectionRules[0].scriptContent, detector.toString('base64'));
  assert.notEqual(staged.detectionRules[0].scriptContent, fixed.detectionRules[0].scriptContent);
  await assert.rejects(
    exactStagedPatch({ ...fixed, detectionRules: [] }, old, true),
    /detection script/,
  );
  await assert.rejects(
    exactStagedPatch({ ...fixed, requirementRules: [] }, old, true),
    /update eligibility/,
  );
  const corrupt = structuredClone(fixed);
  corrupt.requirementRules[0].scriptContent = Buffer.from('different').toString('base64');
  await assert.rejects(exactStagedPatch(corrupt, old, true), /update eligibility/);
  staged.detectionRules[0].scriptContent = Buffer.from('different').toString('base64');
  await assert.rejects(exactStagedPatch(staged, old, true), /staged detection script differs/);
});
test('readback checks the payload and execution flags before recording a new publication', async () => {
  const read = async () => assert.fail('already read');
  assert.equal(await confirmPublishedScripts(read, live(), build, true), build.detectionSha256);
  for (const change of [
    (app) => {
      app.detectionRules[0].scriptContent = detector.subarray(3).toString('base64');
    },
    (app) => {
      app.detectionRules[0].enforceSignatureCheck = true;
    },
    (app) => {
      app.requirementRules[0].runAsAccount = 'system';
    },
    (app) => {
      app.requirementRules[0].detectionValue = 'false';
    },
    (app) => {
      app.requirementRules = [];
    },
  ]) {
    const app = live();
    change(app);
    await assert.rejects(confirmPublishedScripts(read, app, build, true), /detection|eligibility/i);
  }
  const install = live();
  install.requirementRules = [];
  assert.equal(await confirmPublishedScripts(read, install, build, false), build.detectionSha256);
  const old = { ...build, detectionTransport: undefined };
  assert.equal(
    await confirmPublishedScripts(async () => ({ id: 'app' }), { id: 'app' }, old, true),
    undefined,
  );
  assert.equal(
    await confirmPublishedScripts(async () => live(), { id: 'app' }, old, true, 'recover'),
    build.detectionSha256,
  );
});
