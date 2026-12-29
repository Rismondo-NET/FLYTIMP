import { win32 } from 'node:path';
import { isDeliveryDeferred } from './delivery-outcome.js';
import { jobRetryWorkflow } from './job-retry.js';
import { isCancellable } from './job-cancel.js';
import { redactStoredText } from './bridge.js';

// Use Windows path semantics on every host; records can outlive a move between hosts.
function pathKey(value) {
  if (typeof value !== 'string' || !win32.isAbsolute(value)) return null;
  let path = win32.normalize(value).replaceAll('\\', '/').toLowerCase();
  if (/^\/\/[?.]\/unc\//.test(path)) path = '//' + path.slice(8);
  else if (/^\/\/[?.]\//.test(path)) path = path.slice(4);
  return path.replace(/\/+$/, '') || '/';
}
const artifactFields = new Set([
  'packagePath',
  'iconPath',
  'detectionPath',
  'requirementPath',
  'sourcePath',
]);

function messageRootPattern(root) {
  const slash = String.raw`[\\/]`;
  const separator = slash + String.raw`+(?:\.[\\/]+)*`;
  const components = (path) =>
    path
      .split('/')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join(separator);
  // Mirror pathKey's Win32 namespace aliases, repeated separators and dot segments.
  if (root.startsWith('//'))
    return slash + '{2}(?:[?.]' + slash + 'unc' + separator + ')?' + components(root.slice(2));
  if (root.startsWith('/'))
    return '(?<![a-z]:)' + slash + '(?:\\.' + slash + '+)*' + components(root.slice(1));
  return '(?:' + slash + '{2}[?.]' + slash + ')?' + components(root);
}

function withoutHostPaths(value, roots, messageRoots, topLevel = false) {
  const path = pathKey(value);
  if (
    path &&
    roots.some((root) => path === root || path.startsWith(root === '/' ? root : root + '/'))
  )
    return undefined;
  if (Array.isArray(value))
    return value
      .map((child) => withoutHostPaths(child, roots, messageRoots))
      .filter((v) => v !== undefined);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, child]) => {
        // Only the build's own artifact fields have host-path semantics outside known roots.
        // Recipe/settings paths describe endpoints and must survive this projection.
        const projected =
          topLevel && artifactFields.has(key) && pathKey(child)
            ? undefined
            : withoutHostPaths(child, roots, messageRoots);
        return projected === undefined ? [] : [[key, projected]];
      }),
    );
  if (typeof value !== 'string' || !messageRoots) return value;
  return value.replace(messageRoots, (_prefix, quote) => (quote || '') + '[server]');
}

/** @param {() => string[]} roots Current installation, data and storage roots. */
export function createBuildResponses(roots) {
  const project = (record, topLevel = false) => {
    const paths = [...new Set(roots().map(pathKey).filter(Boolean))].sort(
      (a, b) => b.length - a.length,
    );
    // Escaped root components with deterministic separator/dot runs keep the scan linear.
    // A path starts at a text delimiter; whitespace and legal filename punctuation are not
    // directory boundaries after the root. Prefer the most specific root, retaining its remainder.
    const prefixes = '(?:' + paths.map(messageRootPattern).join('|') + ')';
    // Match a closing quote before consuming a root, so a rejected longer root can
    // fall back to its owning parent. Apostrophes within sibling names remain literal.
    const messageRoots = paths.length
      ? new RegExp(
          '(?<![^\\s"\x27`(<\\[{=,;:])(?:(["\x27`])' +
            prefixes +
            '(?=\\1(?=$|[\\s.),;:!?\\]}]))|' +
            prefixes +
            '(?=$|[\\\\/]))',
          'gi',
        )
      : null;
    return withoutHostPaths(record, paths, messageRoots, topLevel);
  };
  const build = (record) => ({
    ...project(record, true),
    hasIcon: !!record.iconPath && !record.artifactsDeletedAt,
    hasPackage: !!record.packagePath && !record.artifactsDeletedAt,
  });
  const job = (record) => {
    const retryWorkflow = jobRetryWorkflow(record);
    const deliveryDeferred =
      ['queued', 'running'].includes(record.status) &&
      (record.waitReason === 'deliveryDeferred' || isDeliveryDeferred({ code: record.code }));
    // Error text stored before source redaction can still quote a signed URL.
    return redactStoredText(
      project({
        ...record,
        ...(record.kind === 'build' && record.result ? { result: build(record.result) } : {}),
        ...(retryWorkflow ? { retryWorkflow } : {}),
        ...(deliveryDeferred ? { deliveryDeferred } : {}),
        // The stored mark alone is not the answer: the job may have been picked up since.
        cancellable: isCancellable(record) || undefined,
      }),
    );
  };
  const campaignTarget = (target) => {
    const checkpoint = target.checkpoints?.build;
    return checkpoint?.result
      ? {
          ...target,
          checkpoints: {
            ...target.checkpoints,
            build: { ...checkpoint, result: build(checkpoint.result) },
          },
        }
      : target;
  };
  return { build, job, campaignTarget };
}
