import { systemNow } from './clock.js';
import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const versionFields = ['FileVersion', 'ProductVersion', 'IdentityVersion'];
export const installerVersionPolicyVersion = 2;

// The complete verdict policy lives here: compare the leading dotted numeric run,
// ignoring v/suffix text and comparing the supplied overlap. Shorter numeric prefixes
// are compatible (vendor build components and MSI truncation are common). Treat all-zero
// versions and major-only stubs such as 1.0.0 as ambiguous. ProductName is context.
// Any compatible observation wins, protecting bootstrapper/stub versions. Otherwise
// require mutually coherent contradictions from two independent sources: the
// embedded container metadata AND the URI filename. All fields in one container
// share a source (PE fields often describe a stub). Filename tokens also form one
// source and require at least three numeric components. Ambiguity only warns.
function numericVersion(value, placeholder = false) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^\s*v?(\d+(?:\.\d+)+)(?=$|[^\d.])/i);
  if (!match) return null;
  const parts = match[1].split('.').map((part) => part.replace(/^0+(?=\d)/, ''));
  if (placeholder && parts.slice(1).every((part) => part === '0')) return null;
  return parts;
}

function compatible(left, right) {
  return left.slice(0, Math.min(left.length, right.length)).every((part, i) => part === right[i]);
}

/** @returns {'ok'|'suspect'|'mismatch'|'unavailable'} */
export function evaluateInstallerVersion(declared, embedded = {}, fileName = '') {
  const expected = numericVersion(declared);
  if (!expected) return 'unavailable';
  const versions = versionFields
    .map((field) => ({ source: 'container', version: numericVersion(embedded?.[field], true) }))
    .filter((entry) => entry.version);
  for (const token of String(fileName).matchAll(/(?<![\d.])\d+(?:\.\d+){2,}(?!\d|\.\d)/g)) {
    const version = numericVersion(token[0], true);
    if (version) versions.push({ source: 'filename', version });
  }
  if (!versions.length) return 'unavailable';
  if (versions.some((entry) => compatible(expected, entry.version))) return 'ok';
  const independent = new Set(versions.map((entry) => entry.source)).size >= 2;
  const coherent = versions.every((entry) =>
    versions.every((other) => compatible(entry.version, other.version)),
  );
  return independent && coherent ? 'mismatch' : 'suspect';
}

export function reassessInstallerVersionEvidence(evidence) {
  if (!evidence || (evidence.policyVersion ?? 1) >= installerVersionPolicyVersion) return evidence;
  // Legacy records without usable extraction data retain their recorded disposition.
  const canReevaluate = numericVersion(evidence.declared) && evidence.embedded;
  const hasEmbeddedVersion = versionFields.some((field) =>
    numericVersion(evidence.embedded?.[field], true),
  );
  return {
    ...evidence,
    policyVersion: installerVersionPolicyVersion,
    verdict: canReevaluate
      ? hasEmbeddedVersion
        ? evaluateInstallerVersion(evidence.declared, evidence.embedded, evidence.fileName)
        : 'unavailable'
      : evidence.verdict,
  };
}

function sourceFileName(uri) {
  try {
    const name = decodeURIComponent(new URL(uri).pathname.split('/').at(-1));
    return name.length <= 512 && !/[\\/\x00-\x1f\x7f]/.test(name) ? name : '';
  } catch {
    return '';
  }
}

async function primaryInstaller(build) {
  if (!build?.sourcePath) return null;
  let primary = build.msix?.installerPrimaryPath || build.installerPrimaryPath;
  if (!primary) {
    if (build.recipe?.source === 'custom' || ['github', 'vendor'].includes(build.recipe?.source))
      return null;
    primary =
      build.release?.type === 'zip'
        ? build.recipe?.archiveInstaller && `Archive/${build.recipe.archiveInstaller}`
        : `Installer.${build.release?.type}${build.msix?.isBundle ? 'bundle' : ''}`;
  }
  if (typeof primary !== 'string' || /[:\x00-\x1f\x7f]/.test(primary)) return null;
  const parts = primary.replaceAll('\\', '/').split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  if (
    !['.exe', '.msi', '.msix', '.appx', '.msixbundle', '.appxbundle'].includes(
      extname(primary).toLowerCase(),
    )
  )
    return null;
  const files = resolve(build.sourcePath, 'Files');
  const path = resolve(files, ...parts);
  if (!path.startsWith(files + sep)) return null;
  // Reject linked files/directories; selecting a primary must never escape Files.
  let current = resolve(build.sourcePath);
  for (const part of ['', 'Files', ...parts]) {
    current = part ? join(current, part) : current;
    const item = await lstat(current);
    if (item.isSymbolicLink()) return null;
    if (current === path ? !item.isFile() : !item.isDirectory()) return null;
  }
  return path;
}

/** Read only retained media. Any extraction/protocol/path error fails open. */
export async function inspectInstallerVersion(root, build, { now = systemNow } = {}) {
  const evidence = {
    declared: String(build?.release?.version ?? ''),
    embedded: {},
    fileName: sourceFileName(build?.release?.uri),
    verdict: /** @type {'ok'|'suspect'|'mismatch'|'unavailable'} */ ('unavailable'),
    policyVersion: installerVersionPolicyVersion,
    checkedAt: new Date(now()).toISOString(),
  };
  try {
    if (!numericVersion(evidence.declared)) return evidence;
    const installer = await primaryInstaller(build);
    if (!installer) return evidence;
    const { stdout } = await execute(
      process.env.FACTORY_POWERSHELL || 'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(root, 'powershell/Read-InstallerVersion.ps1'),
        '-Path',
        installer,
        ...(/\.(msix|appx)bundle$/i.test(installer) && build.recipe?.architecture
          ? ['-Architecture', build.recipe.architecture]
          : []),
      ],
      { windowsHide: true, timeout: 15000, maxBuffer: 65536, encoding: 'utf8' },
    );
    const result = JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
    if (!result || Array.isArray(result) || typeof result !== 'object') return evidence;
    for (const field of [...versionFields, 'ProductName']) {
      if (
        result[field] !== undefined &&
        (typeof result[field] !== 'string' || result[field].length > 4096)
      )
        return evidence;
    }
    for (const field of [...versionFields, 'ProductName'])
      if (result[field]) evidence.embedded[field] = result[field];
    // No useful embedded metadata means extraction was unavailable; filename alone
    // must not turn a corrupt/truncated/unrecognised file into usable evidence.
    if (!versionFields.some((field) => numericVersion(evidence.embedded[field], true)))
      return evidence;
    evidence.verdict = evaluateInstallerVersion(
      evidence.declared,
      evidence.embedded,
      evidence.fileName,
    );
  } catch {
    evidence.embedded = {};
    evidence.verdict = 'unavailable';
  }
  return evidence;
}

export function installerVersionMessage(evidence) {
  const reported =
    ['ProductVersion', 'IdentityVersion', 'FileVersion']
      .map((field) => evidence?.embedded?.[field])
      .find((value) => numericVersion(value, true)) || 'unavailable';
  return `The source lists version ${evidence?.declared || ''}, but its installer reports ${reported} (file name ${evidence?.fileName || ''}). FLYTIMP did not publish it. This clears when the source lists a matching installer.`;
}

export function assertInstallerVersion(build) {
  if (build?.installerVersionEvidence?.verdict === 'mismatch')
    throw Object.assign(new Error(installerVersionMessage(build.installerVersionEvidence)), {
      code: 'INSTALLER_VERSION_MISMATCH',
      status: 409,
    });
}
