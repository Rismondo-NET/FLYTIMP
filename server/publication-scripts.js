import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buildContext } from './installation-context.js';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Recover the historical publisher's byte-equivalent cases from the retained, verified artifact.
// Its text conversion removed a UTF-8 preamble. Unsigned ASCII still executed identically.
export async function legacyDetectionEncoding(build) {
  let bytes;
  try {
    bytes = await readFile(build.detectionPath);
  } catch {
    return null;
  }
  if (digest(bytes) !== build.detectionSha256?.toLowerCase()) return null;
  const utf8Bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const body = utf8Bom ? bytes.subarray(3) : bytes;
  const ascii = !body.some((byte) => byte > 127);
  // A non-UTF-8 file may also have been transcoded by the historical publisher.
  const validUtf8 = Buffer.from(body.toString('utf8')).equals(body);
  const equivalent = validUtf8 && (!utf8Bom || (ascii && !build.codeSigning?.enabled));
  return { equivalent, legacyHash: validUtf8 ? digest(body) : null, bytes };
}

const ruleType = (rule, type) =>
  String(rule?.['@odata.type'] || '').replace(/^#/, '') ===
  'microsoft.graph.win32LobAppPowerShellScript' + type;

const scriptHash = (rule) => {
  const script = typeof rule?.scriptContent === 'string' && rule.scriptContent.replace(/\s/g, '');
  if (!script) return null;
  const bytes = Buffer.from(script, 'base64');
  return bytes.toString('base64') === script
    ? createHash('sha256').update(bytes).digest('hex')
    : null;
};

export function detectionRuleDigest(rules) {
  return Array.isArray(rules) && rules.length === 1 && ruleType(rules[0], 'Detection')
    ? scriptHash(rules[0])
    : null;
}

function ruleProblem(app, build, updatesOnly, acceptedDigest) {
  const signed = !!build.codeSigning?.enabled;
  if (
    !acceptedDigest ||
    detectionRuleDigest(app.detectionRules) !== acceptedDigest ||
    app.detectionRules[0].runAs32Bit !== false ||
    app.detectionRules[0].enforceSignatureCheck !== signed
  )
    return 'detection script or its execution settings';
  if (!updatesOnly) return;
  const matches = (Array.isArray(app.requirementRules) ? app.requirementRules : []).filter(
    (r) => ruleType(r, 'Requirement') && scriptHash(r) === build.requirementSha256?.toLowerCase(),
  );
  if (
    matches.length !== 1 ||
    matches[0].runAsAccount !== buildContext(build) ||
    matches[0].runAs32Bit !== false ||
    matches[0].enforceSignatureCheck !== signed ||
    matches[0].operator !== 'equal' ||
    matches[0].detectionType !== 'boolean' ||
    String(matches[0].detectionValue).trim().toLowerCase() !== 'true'
  )
    return 'update eligibility script, account or Boolean comparison';
}

// A retained checkpoint can predate exact-byte publishing. Correct the known text conversion
// while its content is still inactive, and refuse a different, unexplained detector.
export async function exactStagedPatch(patch, build, updatesOnly) {
  const actual = detectionRuleDigest(patch.detectionRules);
  const expected = build.detectionSha256?.toLowerCase();
  if (expected && actual && actual !== expected) {
    const legacy = await legacyDetectionEncoding(build);
    if (legacy?.legacyHash !== actual)
      throw Error('The staged detection script differs from the verified package.');
    patch = {
      ...patch,
      detectionRules: [
        { ...patch.detectionRules[0], scriptContent: legacy.bytes.toString('base64') },
      ],
    };
  }
  const problem = ruleProblem(patch, build, updatesOnly, expected);
  if (problem) throw Error('The staged package did not confirm the ' + problem + '.');
  return patch;
}

// PowerShell can write a receipt and exit before the worker saves its result. A recovery
// job can go directly to Graph without calling the publisher again.
async function receiptRequiresExactBytes(build, publicationKey, appId) {
  if (!build.packagePath || !publicationKey || !/^[\w-]+$/.test(publicationKey)) return false;
  const path = join(dirname(build.packagePath), 'publication-' + publicationKey + '.json');
  try {
    const receipt = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
    return (
      receipt.appId !== appId ||
      receipt.publicationKey !== publicationKey ||
      receipt.detectionTransport === 'file-bytes'
    );
  } catch (error) {
    // A missing receipt is normal for historical or interrupted uploads. If one exists
    // but cannot be interpreted, an exact live match still permits recovery.
    return error.code !== 'ENOENT';
  }
}

// A committed content version alone does not confirm the rules the endpoint will execute.
// Historical uploads may predate exact-byte publishing. Only record an observed match for those.
export async function confirmPublishedScripts(
  readRules,
  app,
  build,
  updatesOnly,
  proof = 'observe',
  publicationKey = undefined,
) {
  const expected = build.detectionSha256?.toLowerCase();
  const exact = proof === 'file-bytes' || build.detectionTransport === 'file-bytes';
  const required = exact || proof === 'recover';
  if (!expected) {
    if (required)
      throw Error('The retained build has no detection script hash to verify this upload.');
    return undefined;
  }
  if (!Array.isArray(app.detectionRules) || (updatesOnly && !Array.isArray(app.requirementRules))) {
    const previous = app;
    try {
      app = await readRules();
    } catch (error) {
      if (!required) return undefined;
      throw error;
    }
    if (
      !app ||
      app.id !== previous.id ||
      app.committedContentVersion !== previous.committedContentVersion ||
      app.installExperience?.runAsAccount !== previous.installExperience?.runAsAccount
    ) {
      if (!required) return undefined;
      throw Error('Intune content or installation context changed during detection verification.');
    }
  }
  const detected = detectionRuleDigest(app.detectionRules);
  const legacy =
    detected && detected !== expected && !exact ? await legacyDetectionEncoding(build) : null;
  const equivalent =
    legacy?.equivalent &&
    legacy.legacyHash === detected &&
    !(await receiptRequiresExactBytes(build, publicationKey, app.id));
  const acceptedDigest = equivalent ? detected : expected;
  const problem = ruleProblem(app, build, updatesOnly, acceptedDigest);
  if (problem) {
    if (!required) return undefined;
    throw Error('Intune has not confirmed the packaged ' + problem + '.');
  }
  return detected;
}
