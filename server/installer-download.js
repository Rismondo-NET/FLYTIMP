import { systemNow } from './clock.js';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { mkdir, open, unlink, rmdir } from 'node:fs/promises';
import { readdirSync, lstatSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SourceStorage } from './source-storage.js';
import { publicNotificationAddress } from './notifications.js';
import { manifestDownload, approvedDownloadHost } from './download-policy.js';
import { SourceFailureError } from './source-failures.js';
import { parseRetryAfter } from './upstream.js';
import { checkedVendorUrl } from './vendor-feed.js';
import { guarded } from './job-progress.js';
const stagingIdentity = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const storageCheckBytes = 16 * 1024 ** 2;
const storageCheckMs = 2000;

function transportError(cause, host) {
  if (cause instanceof SourceFailureError) return cause;
  return new SourceFailureError('Installer download was interrupted', {
    code: 'UPSTREAM_NETWORK',
    cause,
    host,
  });
}

async function* installerBody(body, host) {
  try {
    yield* body;
  } catch (cause) {
    throw transportError(cause, host);
  }
}

function responseHeaders(response) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers))
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  return headers;
}

function downloadUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Error('Installer requires an absolute public HTTPS URL');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || (url.port && url.port !== '443'))
    throw Error('Installer requires HTTPS on port 443, including every redirect');
  if (url.username || url.password || url.hash)
    throw Error('Installer URL must not contain credentials or fragments');
  if (
    (!host.includes('.') && !isIP(host)) ||
    host.endsWith('.') ||
    /(?:^|\.)(?:localhost|local|internal|invalid|test)$/.test(host) ||
    (isIP(host) && !publicNotificationAddress(host))
  )
    throw Error('Installer destination must be public');
  return url;
}

function sanitizedUrl(url) {
  return url.origin + url.pathname;
}

async function bounded(promise, signal) {
  if (signal.aborted) throw signal.reason;
  let abort;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export class InstallerDownloads {
  /** @param {any} store @param {string} dataDir
   * @param {{resolve?: typeof lookup, request?: typeof httpsRequest, storage?: SourceStorage, maxBytes?: number, timeoutMs?: number, retryDelayMs?: number, now?: () => number}} [options] */
  constructor(
    store,
    dataDir,
    {
      resolve = lookup,
      request = httpsRequest,
      storage = new SourceStorage(store, dataDir),
      maxBytes = 2 * 1024 ** 3,
      timeoutMs = 15 * 60000,
      retryDelayMs = 1000,
      now = store?.now || systemNow,
    } = {},
  ) {
    this.dataDir = dataDir;
    this.store = store;
    this.resolve = resolve;
    this.request = request;
    this.storage = storage;
    this.maxBytes = maxBytes;
    this.timeoutMs = timeoutMs;
    this.retryDelayMs = retryDelayMs;
    this.now = now;
  }

  stagingRoot(folder = 'installer-downloads') {
    const privateRoot = join(this.dataDir, 'private'),
      parent = join(privateRoot, folder);
    for (const path of [privateRoot, parent]) {
      try {
        const item = lstatSync(path);
        if (!item.isDirectory() || item.isSymbolicLink())
          throw Object.assign(
            Error('Installer staging must not traverse links or non-directory paths'),
            { code: 'UNSAFE_INSTALLER_STAGING' },
          );
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return parent;
  }

  // Called at worker startup after running jobs are marked interrupted. Remove only our
  // known direct media files; never traverse junctions, unknown directories or active jobs.
  recover() {
    // GitHub downloads have their own folder with the same layout.
    for (const folder of ['installer-downloads', 'github-downloads']) this.recoverFolder(folder);
  }

  recoverFolder(folder) {
    let parent, directories;
    try {
      parent = this.stagingRoot(folder);
      directories = readdirSync(parent);
    } catch (error) {
      if (error.code !== 'ENOENT')
        this.store.audit('worker', '', 'installerDownload.cleanup.failed', {
          code: error.code || 'UNKNOWN',
        });
      return;
    }
    for (const id of directories) {
      if (!stagingIdentity.test(id)) continue;
      const job = this.store.get('job', id);
      if (['queued', 'running'].includes(job?.status)) continue;
      const root = join(parent, id);
      try {
        const item = lstatSync(root);
        if (!item.isDirectory() || item.isSymbolicLink()) continue;
        const files = readdirSync(root);
        if (
          files.some(
            (name) =>
              !/^0\.(?:msi|exe|zip|msix|appx)$/.test(name) ||
              !lstatSync(join(root, name)).isFile() ||
              lstatSync(join(root, name)).isSymbolicLink(),
          )
        )
          continue;
        for (const name of files) unlinkSync(join(root, name));
        rmdirSync(root);
        this.storage.release(id);
      } catch (error) {
        this.store.audit('worker', job?.tenantId || '', 'installerDownload.cleanup.failed', {
          jobId: id,
          code: error.code || 'UNKNOWN',
        });
      }
    }
  }

  /** @returns {Promise<import('node:http').IncomingMessage>} */
  async response(url, signal) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    let answers;
    try {
      answers = isIP(host)
        ? [{ address: host, family: isIP(host) }]
        : await bounded(this.resolve(host, { all: true }), signal);
    } catch (cause) {
      throw transportError(cause, host);
    }
    if (!answers.length || answers.some((a) => !publicNotificationAddress(a.address)))
      throw Error('Installer destination does not resolve exclusively to public addresses');
    if (signal.aborted) throw signal.reason;
    for (const [index, selected] of answers.entries()) {
      if (signal.aborted) throw signal.reason;
      try {
        return await new Promise((resolve, reject) => {
          const req = this.request(
            url,
            {
              agent: false,
              signal,
              timeout: 60000,
              // TLS still authenticates the URL hostname. Use one previously checked address
              // at a time, without resolving again after a connection failure.
              lookup: (_name, options, callback) =>
                options.all
                  ? callback(null, [selected])
                  : callback(null, selected.address, selected.family),
              headers: { 'User-Agent': 'FLYTIMP', Accept: 'application/octet-stream' },
            },
            resolve,
          );
          req.on('error', reject);
          req.on('timeout', () =>
            req.destroy(
              new SourceFailureError('Installer request timed out', {
                code: 'UPSTREAM_TIMEOUT',
                host,
              }),
            ),
          );
          req.end();
        });
      } catch (cause) {
        const connectionFailed =
          (!cause?.syscall || cause.syscall === 'connect') &&
          ['ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'].includes(
            cause?.code,
          );
        if (signal.aborted || !connectionFailed || index === answers.length - 1)
          throw transportError(cause, host);
      }
    }
    throw Error('Installer destination has no usable address');
  }

  /** @param {(done: number, total?: number) => void} [onProgress] */
  async download(
    tenantId,
    recipe,
    release,
    jobId,
    onProgress = undefined,
    { vendorUrl = undefined, signal: attemptSignal = undefined } = {},
  ) {
    const vendor = recipe.source === 'vendor' && release.source === 'vendor';
    const feed = recipe.vendorFeed;
    if (vendor) {
      if (
        !vendorUrl ||
        !release.version ||
        release.architecture !== recipe.architecture ||
        !['msi', 'exe'].includes(release.type) ||
        release.type !== feed.installerType ||
        (feed.checksum ? !release.vendor?.checksum : !recipe.requireSignature)
      )
        throw Error('Vendor installer selection changed; discover the release again');
    } else {
      if (recipe.source !== 'winget' || !recipe.wingetId || release.source !== 'winget')
        throw Error('Verified installer downloads require selected WinGet metadata');
      if (!/^[a-f0-9]{64}$/i.test(release.sha256 || ''))
        throw Error('WinGet installer requires a manifest SHA256; refresh source metadata');
      if (
        !release.version ||
        release.architecture !== recipe.architecture ||
        !['msi', 'exe', 'zip', 'msix', 'appx'].includes(release.type)
      )
        throw Error('WinGet installer selection changed; discover the release again');
    }
    if (!stagingIdentity.test(jobId)) throw Error('Invalid installer staging identity');
    let url = vendor
      ? checkedVendorUrl(vendorUrl.href, feed.downloadHosts)
      : downloadUrl(release.uri);
    const parent = this.stagingRoot();
    const root = join(parent, jobId);
    const file = join(root, '0.' + release.type);
    let owned = false;
    const cleanup = async () => {
      try {
        if (!owned) return;
        this.stagingRoot();
        if (lstatSync(root).isSymbolicLink())
          throw Error('Installer staging directory became a link');
        await unlink(file).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
        await rmdir(root).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
        owned = false;
      } finally {
        this.storage.release(jobId);
      }
    };
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        controller.abort(
          new SourceFailureError('Installer download timed out', {
            code: 'UPSTREAM_TIMEOUT',
            host: url.hostname,
          }),
        ),
      this.timeoutMs,
    );
    const signal = attemptSignal
      ? AbortSignal.any([controller.signal, attemptSignal])
      : controller.signal;
    const chain = [];
    let response;
    let headers, retryAfterMs;
    try {
      await mkdir(parent, { recursive: true });
      this.stagingRoot();
      await mkdir(root);
      owned = true;
      for (let hop = 0; ; hop++) {
        if (
          !vendor &&
          !manifestDownload(recipe) &&
          !approvedDownloadHost(url.hostname, recipe.allowedHosts)
        )
          throw Error('Download host is not approved: ' + url.hostname);
        chain.push(sanitizedUrl(url));
        for (let attempt = 0; ; attempt++) {
          response = await this.response(url, signal);
          headers = responseHeaders(response);
          retryAfterMs = parseRetryAfter(
            headers,
            this.now(),
            [403, 429].includes(response.statusCode),
            Infinity,
          );
          if (
            ![429, 502, 503, 504].includes(response.statusCode) ||
            attempt >= 2 ||
            retryAfterMs !== undefined
          )
            break;
          response.destroy();
          await delay(this.retryDelayMs * (attempt + 1), undefined, { signal });
        }
        if (![301, 302, 303, 307, 308].includes(response.statusCode)) break;
        const location = response.headers.location;
        response.destroy();
        if (hop >= (vendor ? 5 : 8)) throw Error('Installer exceeded the redirect limit');
        if (!location) throw Error('Installer redirect is missing its destination');
        url = vendor
          ? checkedVendorUrl(location, feed.downloadHosts, url.href)
          : downloadUrl(new URL(location, url).href);
      }
      if (response.statusCode !== 200)
        throw new SourceFailureError('Installer download returned HTTP ' + response.statusCode, {
          code: 'UPSTREAM_HTTP',
          httpStatus: response.statusCode,
          host: url.hostname,
          retryAfterMs,
          headers,
        });
      if (vendor && !/^identity$/i.test(response.headers['content-encoding'] || 'identity'))
        throw Error('Unsupported vendor installer encoding.');
      const header = response.headers['content-length'];
      const length = header === undefined ? null : Number(header);
      if (
        length !== null &&
        (!Number.isSafeInteger(length) || length < 0 || length > this.maxBytes)
      )
        throw Error('Installer exceeds the download size limit or has an invalid length');
      this.storage.reserve(jobId, length ?? this.maxBytes);
      const hash = createHash('sha256');
      const sha512 = vendor && feed.checksum?.algorithm === 'sha512' ? createHash('sha512') : null;
      let bytes = 0,
        checkedBytes = 0,
        checkedAt = this.now();
      const showProgress = guarded(onProgress),
        handle = await open(file, 'wx');
      try {
        for await (const chunk of installerBody(response, url.hostname)) {
          if (signal.aborted) throw signal.reason;
          bytes += chunk.length;
          if (bytes > this.maxBytes || (length !== null && bytes > length))
            throw Error('Installer exceeded its expected size');
          const now = this.now();
          if (bytes - checkedBytes >= storageCheckBytes || now - checkedAt >= storageCheckMs) {
            this.storage.check();
            checkedBytes = bytes;
            checkedAt = now;
          }
          hash.update(chunk);
          sha512?.update(chunk);
          await handle.writeFile(chunk);
          this.storage.written(jobId, chunk.length);
          showProgress(bytes, length ?? undefined);
        }
        await handle.sync();
        this.storage.check();
      } finally {
        await handle.close();
      }
      if (signal.aborted) throw signal.reason;
      if (!bytes || (length !== null && bytes !== length))
        throw Error('Installer download was empty or incomplete');
      const sha256 = hash.digest('hex').toUpperCase();
      if (vendor) {
        if (
          feed.checksum &&
          (sha512?.digest('hex').toUpperCase() ?? sha256) !== release.vendor.checksum
        )
          throw Error('Vendor installer checksum mismatch.');
      } else if (sha256 !== release.sha256.toUpperCase())
        throw Error('Installer SHA256 does not match the WinGet manifest');
      const name = 'Installer.' + release.type;
      return {
        plan: {
          root,
          mode: 'installer',
          primaryPath: name,
          files: [{ path: name, storageName: '0.' + release.type, size: bytes, sha256 }],
          transforms: [],
          patches: [],
          fingerprint: sha256,
        },
        evidence: vendor
          ? undefined
          : {
              policy: manifestDownload(recipe) ? 'source-verified' : 'approved-hosts',
              source: 'winget',
              wingetId: recipe.wingetId,
              version: release.version,
              architecture: release.architecture,
              sha256,
              bytes,
              redirects: chain,
            },
        cleanup,
      };
    } catch (error) {
      await cleanup();
      if (vendor && error instanceof SourceFailureError) delete error.cause;
      throw error;
    } finally {
      clearTimeout(timer);
      response?.destroy();
    }
  }
}
