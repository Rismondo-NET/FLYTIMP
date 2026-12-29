import { z } from 'zod';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request } from 'node:https';
import { Readable, addAbortSignal } from 'node:stream';
import { isNetworkHost, isRestrictedEntry } from './notification-webhook-policy.js';
import { containsCredential } from './portable-credentials.js';
import { githubMatch } from './github-releases.js';
import { UpstreamClient, UpstreamError } from './upstream.js';
import { SourceFailureError } from './source-failures.js';

const fail = (message, code = 'VENDOR_METADATA_INVALID', facts = {}) => {
  throw new SourceFailureError(message, { status: 422, code, ...facts }, { source: 'vendor' });
};
const hostOK = (h) =>
  h.length <= 253 &&
  h.includes('.') &&
  !isIP(h) &&
  isNetworkHost(h) &&
  !isRestrictedEntry(h) &&
  !/\.(local|internal|test|invalid|lan|home|localdomain|arpa|corp)$/i.test(h);
function address(value, base = undefined) {
  try {
    if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x20\\]/.test(value))
      return null;
    const u = new URL(value, base);
    if (
      u.protocol !== 'https:' ||
      u.port ||
      u.username ||
      u.password ||
      u.hash ||
      !hostOK(u.hostname) ||
      u.search.includes(';') ||
      containsCredential(value) ||
      containsCredential(u.href) ||
      [...u.searchParams.values()].some((v) => v.includes(';') || containsCredential(v)) ||
      u.pathname.split('/').some((part) => containsCredential(decodeURIComponent(part)))
    )
      return null;
    for (const key of u.searchParams.keys())
      if (
        /token|key|secret|sig|password|passwd|pwd|auth|code|credential|session|bearer|cookie|jwt|access|clientassertion|[%;]/i.test(
          key.replace(/[-_.\s]/g, ''),
        )
      )
        return null;
    return u;
  } catch {
    return null;
  }
}
export function checkedVendorUrl(value, hosts, base = undefined) {
  const url = address(value, base);
  if (!url || !hosts.includes(url.hostname))
    fail(
      'Use a public HTTPS URL on an approved host without credentials or secret parameters.',
      'SOURCE_CONFIGURATION',
    );
  return url;
}
// Escape dots and backslashes in a property name. Only a whole * traverses members.
function segments(path) {
  if (!/^(?:[^.\\\x00-\x1f]|\\[.\\])+(?:\.(?:[^.\\\x00-\x1f]|\\[.\\])+)*$/.test(path)) return [];
  return path.match(/(?:[^.\\]|\\[.\\])+/g).map((s) => s.replace(/\\(.)/g, '$1'));
}
const safe = (k) => !['__proto__', 'constructor', 'prototype'].includes(k);
const path = z
  .string()
  .min(1)
  .max(512)
  .refine((p) => {
    const parts = segments(p);
    return parts.length > 0 && parts.length <= 32 && parts.every(safe);
  }, 'Use a dot-separated field path.');
const conditions = z
  .array(z.object({ field: path, pattern: z.string().min(1).max(180) }).strict())
  .max(5);
export const vendorFeedSchema = z
  .object({
    url: z
      .string()
      .refine(
        (v) => !!address(v),
        'Use a public HTTPS feed without credentials or secret parameters.',
      ),
    releases: path,
    where: conditions.optional(),
    version: path,
    files: path.optional(),
    fileWhere: conditions.optional(),
    download: path,
    checksum: z
      .object({
        field: path,
        algorithm: z.enum(['sha256', 'sha512']),
        kind: z.enum(['value', 'url']),
      })
      .strict()
      .optional(),
    installerType: z.enum(['msi', 'exe']),
    downloadHosts: z
      .array(z.string().toLowerCase().refine(hostOK, 'Use an exact public hostname.'))
      .min(1)
      .max(30),
  })
  .strict();
const previewSchema = z.object({ vendorFeed: vendorFeedSchema }).strict();
function values(root, path) {
  let rows = [root];
  for (const key of segments(path)) {
    const next = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (key === '*') {
        for (const k of Object.keys(row)) if (safe(k)) next.push(row[k]);
      } else if (Object.hasOwn(row, key) && (!Array.isArray(row) || /^(0|[1-9]\d*)$/.test(key)))
        next.push(row[key]);
    }
    rows = next;
  }
  return rows;
}
function field(row, path) {
  const items = values(row, path);
  if (items.length !== 1 || typeof items[0] !== 'string' || !items[0])
    fail('A required vendor field is missing or is not a single string.');
  return items[0];
}
function matches(row, rules = []) {
  return rules.every(({ field, pattern }) =>
    values(row, field).some((v) => typeof v === 'string' && githubMatch(pattern, v)),
  );
}
function select(data, f, compareVersions) {
  const rows = values(data, f.releases);
  if (!rows.length) fail('The release list is empty. Check the releases path.');
  const versions = new Map();
  let matched = 0,
    skipped = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row))
      fail('Expected release objects. Check the releases path.');
    if (!matches(row, f.where)) continue;
    const v = field(row, f.version).replace(/^v/i, '');
    if (!/^\d{1,5}(?:\.\d{1,5}){1,3}$/.test(v) || v.split('.').some((n) => Number(n) > 65535)) {
      skipped++;
      continue;
    }
    matched++;
    // The worker and build keys compare version text, while compareVersions
    // treats zero padding and trailing zero components as insignificant.
    const parts = v.split('.').map(Number);
    while (parts.length > 2 && parts.at(-1) === 0) parts.pop();
    const canonical = parts.join('.');
    if (!versions.has(canonical)) versions.set(canonical, []);
    versions.get(canonical).push(row);
  }
  const newest = [...versions.keys()].sort((a, b) => compareVersions(b, a));
  if (!newest.length)
    fail('No releases matched with a supported version. Skipped ' + skipped + ' invalid versions.');
  let otherTypes = 0;
  const version = newest[0],
    files = new Map();
  for (const row of versions.get(version)) {
    for (const file of f.files ? values(row, f.files) : [row]) {
      if (!matches(file, f.fileWhere)) continue;
      const url = checkedVendorUrl(field(file, f.download), f.downloadHosts);
      let name;
      try {
        name = decodeURIComponent(url.pathname.split('/').pop());
      } catch {}
      if (!name || name.length > 255 || /[\\/\x00-\x1f\x7f?#:*"<>|]|[. ]$/.test(name))
        fail('The selected file name is unsafe.');
      if (!name.toLowerCase().endsWith('.' + f.installerType)) {
        otherTypes++;
        continue;
      }
      const checksum = f.checksum ? field(file, f.checksum.field) : null;
      const value =
        f.checksum?.kind === 'url'
          ? checkedVendorUrl(checksum, f.downloadHosts).href
          : checksum?.toUpperCase();
      files.set(JSON.stringify([url.href, value]), { name, host: url.hostname, url, value });
    }
  }
  const list = [...files.values()];
  return {
    preview: {
      version,
      type: f.installerType,
      checksum: f.checksum?.algorithm || null,
      read: rows.length,
      matched,
      skipped,
      versions: newest.slice(0, 10),
      matchCount: list.length,
      ...(!list.length && otherTypes
        ? {
            message:
              'The matching files have a different installer type. Choose ' +
              f.installerType.toUpperCase() +
              ' files.',
          }
        : {}),
      matches: list.slice(0, 20).map(({ name, host }) => ({ name, host })),
    },
    file: list.length === 1 ? list[0] : null,
  };
}
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').toUpperCase();
export const vendorSelectionHash = (recipe) => hash(vendorFeedSchema.parse(recipe.vendorFeed));
const redirects = new Set([301, 302, 303, 307, 308]);
class Redirect extends UpstreamError {
  #location;
  constructor(location) {
    super('Vendor metadata redirected', { code: 'UPSTREAM_REDIRECT' });
    this.#location = location;
  }
  get location() {
    return this.#location;
  }
}
// Use a fresh socket and pin the already checked DNS answer. Never forward response cookies.
function pinnedFetch(url, { signal, headers }, answer, sendRequest = request) {
  return new Promise((resolve, reject) => {
    const req = sendRequest(
      url,
      {
        agent: false,
        signal,
        headers,
        family: answer.family,
        lookup: (_host, options, cb) =>
          options.all ? cb(null, [answer]) : cb(null, answer.address, answer.family),
      },
      (res) => {
        const headers = new Headers();
        for (const key of [
          'location',
          'content-length',
          'retry-after',
          'content-type',
          'content-encoding',
        ])
          if (res.headers[key]) headers.set(key, String(res.headers[key]));
        const status = res.statusCode;
        if (status < 200 || status > 599) {
          res.destroy();
          reject(Error('Invalid vendor response status.'));
          return;
        }
        if ([204, 205, 304].includes(status)) res.destroy();
        resolve(
          new Response(
            [204, 205, 304].includes(status) ? null : Readable.toWeb(addAbortSignal(signal, res)),
            {
              status,
              headers,
            },
          ),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}
export class VendorFeed {
  constructor(store, options = {}) {
    this.now = options.now || store.now;
    this.options = { now: this.now, sleep: options.sleep, random: options.random };
    this.resolve = options.resolve || lookup;
    this.fetch =
      options.fetch || ((url, init, answer) => pinnedFetch(url, init, answer, options.request));
    this.clients = new Map();
    this.previews = new Map();
  }
  client(tenantId, host) {
    const key = JSON.stringify([tenantId, host]);
    let client = this.clients.get(key);
    if (!client) {
      if (this.clients.size >= 256) {
        const idle = [...this.clients].find(([, c]) => !c.inflight.size);
        if (!idle) fail('Vendor feeds are busy. Try again later.');
        this.clients.delete(idle[0]);
      }
      client = new UpstreamClient({
        ...this.options,
        fetch: async (url, init) => {
          const response = await this.send(url, init);
          if (!redirects.has(response.status)) return response;
          await response.body?.cancel();
          throw new Redirect(response.headers.get('location'));
        },
      });
    }
    this.clients.delete(key);
    this.clients.set(key, client);
    return client;
  }
  // UpstreamClient coalesces identical reads. Only the caller's wait can be cancelled.
  async sharedRead(tenantId, url, sidecar, signal) {
    signal?.throwIfAborted();
    const pending = this.client(tenantId, url.hostname).read(url.href, {
      maxBytes: sidecar ? 65536 : 32 * 1024 ** 2,
      timeoutMs: 60000,
      representation: sidecar ? 'vendor-checksum' : 'vendor-json',
      context: { source: 'vendor' },
    });
    if (!signal) return pending;
    let abort;
    try {
      return await Promise.race([
        pending,
        new Promise((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        }),
      ]);
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
    }
  }
  async send(url, init) {
    const host = new URL(url).hostname;
    const { publicNotificationAddress } = await import('./notifications.js');
    const signal = init.signal;
    let abort;
    try {
      const answers = await Promise.race([
        this.resolve(host, { all: true }),
        new Promise((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
        }),
      ]);
      if (
        !answers.length ||
        answers.some((a) => !publicNotificationAddress(a.address) || a.address.includes('%'))
      )
        throw new UpstreamError('Vendor host must resolve only to public addresses.', {
          host,
          code: 'SOURCE_CONFIGURATION',
          status: 422,
        });
      signal.throwIfAborted();
      const response = await this.fetch(url, init, { ...answers[0] });
      if (response.status === 200) {
        const encoding = response.headers.get('content-encoding');
        if (encoding && encoding.toLowerCase() !== 'identity') {
          await response.body?.cancel().catch(() => {});
          throw new UpstreamError(
            'Unsupported vendor response encoding. Use uncompressed content.',
            { host, code: 'VENDOR_METADATA_INVALID', status: 422 },
          );
        }
      }
      return response;
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
    }
  }
  async read(tenantId, f, signal, sidecar = undefined) {
    const hosts = sidecar ? f.downloadHosts : [...f.downloadHosts, new URL(f.url).hostname];
    let url = checkedVendorUrl(sidecar || f.url, hosts);
    for (let hop = 0; ; hop++) {
      try {
        const result = await this.sharedRead(tenantId, url, sidecar, signal);
        if (result.status !== 200 || /text\/html/i.test(result.headers['content-type'] || ''))
          fail('Expected vendor metadata. Check the feed and checksum URLs.');
        const length = result.headers['content-length'];
        if (
          length !== undefined &&
          (!/^\d+$/.test(length) || Number(length) !== Buffer.byteLength(result.body))
        )
          fail('The vendor response size differs from its declared length.');
        return result.body;
      } catch (e) {
        if (!(e instanceof Redirect)) {
          if (e instanceof UpstreamError) {
            // Classification has retained the transport facts. Native causes can contain a full URL.
            if (e.cause instanceof Error && ['AbortError', 'TimeoutError'].includes(e.cause.name))
              Object.assign(e, { code: 'UPSTREAM_TIMEOUT' });
            delete e.cause;
            e.status ||= 502;
          }
          throw e;
        }
        if (hop >= 3) fail('Too many vendor metadata redirects.');
        url = checkedVendorUrl(e.location, hosts, url.href);
      }
    }
  }
  async inspect(tenantId, f, signal = undefined) {
    const body = await this.read(tenantId, f, signal);
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      fail('The vendor feed did not return valid JSON.');
    }
    const { compareVersions } = await import('./domain.js');
    const { preview, file } = select(data, f, compareVersions);
    if (!file) return { preview };
    let digest = file.value;
    if (f.checksum) {
      if (f.checksum.kind === 'url') {
        const lines = (await this.read(tenantId, f, signal, file.value)).trim().split(/\r?\n/);
        const hits = lines
          .map((line) => /^([a-f0-9]+)(?:[ \t]+\*?(.+))?$/i.exec(line.trim()))
          .filter((m) => m && (m[2] === file.name || (!m[2] && lines.length === 1)));
        if (hits.length !== 1) fail('Expected one checksum for the selected installer.');
        digest = hits[0][1].toUpperCase();
      }
      if (
        !/^[A-F0-9]+$/.test(digest) ||
        digest.length !== (f.checksum.algorithm === 'sha256' ? 64 : 128)
      )
        fail('Invalid vendor checksum. Check its length and algorithm.');
    }
    return { preview: { ...preview, name: file.name, host: file.host }, file, digest };
  }
  async resolveRelease(tenantId, recipe, signal) {
    const f = vendorFeedSchema.parse(recipe.vendorFeed);
    if (!f.checksum && !recipe.requireSignature)
      fail('Require a publisher signature without a checksum.', 'SOURCE_CONFIGURATION');
    const { preview, file, digest } = await this.inspect(tenantId, f, signal);
    if (!file)
      fail(
        preview.matchCount +
          ' installers match version ' +
          preview.version +
          '. ' +
          (preview.message || 'Select exactly one installer.'),
      );
    const uri = file.url.origin + file.url.pathname;
    const release = {
      source: 'vendor',
      version: preview.version,
      type: f.installerType,
      architecture: recipe.architecture,
      uri,
      sha256: f.checksum?.algorithm === 'sha256' ? digest : null,
      sourceFingerprint: hash([preview.version, file.url.href, digest]),
      vendor: { selectionHash: vendorSelectionHash(recipe), checksum: digest || null },
    };
    return { release, url: file.url };
  }
  async discover(tenantId, recipe, signal = undefined) {
    return (await this.resolveRelease(tenantId, recipe, signal)).release;
  }
  async recheck(tenantId, recipe, release, signal = undefined) {
    const current = await this.resolveRelease(tenantId, recipe, signal);
    if (
      current.release.sourceFingerprint !== release.sourceFingerprint ||
      release.vendor?.selectionHash !== current.release.vendor.selectionHash ||
      release.vendor.checksum !== current.release.vendor.checksum ||
      release.sha256 !== current.release.sha256 ||
      release.architecture !== current.release.architecture ||
      release.type !== current.release.type ||
      release.version !== current.release.version ||
      release.uri !== current.release.uri
    )
      fail('The vendor release changed. Check for updates again.');
    return current.url;
  }
}

export function registerVendorFeed(scoped, vendor) {
  scoped.post('/vendor/preview', async (req, res) => {
    const id = req.tenant.id,
      now = vendor.now();
    for (const [key, state] of vendor.previews) {
      state.starts = state.starts.filter((start) => start > now - 60000);
      if (!state.active && !state.starts.length) vendor.previews.delete(key);
    }
    const state = vendor.previews.get(id) || { starts: [], active: false };
    if (state.active || state.starts.length >= 10) {
      const seconds =
        state.starts.length >= 10 ? Math.ceil((state.starts[0] + 60000 - now) / 1000) : 1;
      return res
        .set('Retry-After', String(seconds))
        .status(429)
        .json({ error: 'Wait before previewing another vendor feed.' });
    }
    state.starts.push(now);
    state.active = true;
    vendor.previews.set(id, state);
    // Keep the slot occupied even if the browser disconnects during a read.
    try {
      const { vendorFeed } = previewSchema.parse(req.body);
      const result = await vendor.inspect(id, vendorFeed);
      if (!res.destroyed) res.json(result.preview);
    } catch (error) {
      if (!res.destroyed) throw error;
    } finally {
      state.active = false;
    }
  });
}
