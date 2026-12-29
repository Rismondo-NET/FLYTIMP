import { SourceStorage } from './source-storage.js';
import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, unlink, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { encrypt, decrypt } from './security.js';
import { UpstreamClient, parseRetryAfter } from './upstream.js';
import { SourceFailureError, classifySourceFailure } from './source-failures.js';
import { requestIdentity } from './upstream-request-identity.js';
import { guarded } from './job-progress.js';

const fail = (message, status = 422, code = 'SOURCE_CONFIGURATION', facts = {}) => {
  const error = new SourceFailureError(message, { status, code, ...facts }, { source: 'github' });
  // The worker reclassifies failures; retain evidence and ownership of scoped holds.
  for (const flag of [
    'rateLimitEvidence',
    'retryAfterEvidence',
    'credentialSpecific',
    'upstreamHeld',
  ])
    if (facts[flag] === true) error[flag] = true;
  throw error;
};
const failInstallerTransport = (cause, host) => {
  if (cause.status || cause.path) throw cause;
  fail('GitHub installer download was interrupted', 502, 'UPSTREAM_NETWORK', { cause, host });
};
async function* installerBody(body, host) {
  try {
    yield* body;
  } catch (cause) {
    failInstallerTransport(cause, host);
  }
}
export function githubRepository(value) {
  let text = String(value || '').trim();
  if (text.startsWith('https://')) {
    let url;
    try {
      url = new URL(text);
    } catch {
      fail('Enter a GitHub repository URL or owner/repository');
    }
    if (
      url.hostname !== 'github.com' ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      fail('Use a github.com repository URL without credentials or query parameters');
    text = url.pathname.replace(/^\//, '').replace(/\/$/, '');
  }
  text = text.replace(/\.git$/, '');
  if (
    !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})\/[a-zA-Z0-9_.-]{1,100}$/.test(text) ||
    ['.', '..'].includes(text.split('/')[1])
  )
    fail('Enter owner/repository or https://github.com/owner/repository');
  return text.toLowerCase();
}
const pattern = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .refine(
    (v) => !/[\x00-\x1f\x7f\\/]/.test(v),
    'Use a filename or tag pattern; * and ? are supported',
  );
export const githubShape = {
  githubRepository: z.string().max(250).transform(githubRepository).optional(),
  githubChannel: z.enum(['stable', 'prerelease']).optional(),
  githubTagPattern: pattern.optional(),
  githubAssetPattern: pattern.optional(),
  githubInstallerType: z.enum(['msi', 'exe']).optional(),
  githubConnectionId: z.string().uuid().optional(),
};
const selectionSchema = z
  .object(githubShape)
  .strict()
  .superRefine((v, c) => {
    for (const k of [
      'githubRepository',
      'githubChannel',
      'githubTagPattern',
      'githubAssetPattern',
      'githubInstallerType',
    ])
      if (!v[k])
        c.addIssue({
          code: 'custom',
          message: 'Configure repository, release channel and installer selection',
          path: [k],
        });
  });
const inspectSchema = z
  .object({
    ...githubShape,
    githubRepository: githubShape.githubRepository.unwrap(),
    githubChannel: z.enum(['stable', 'prerelease']).default('stable'),
    githubTagPattern: pattern.default('*'),
  })
  .strict();
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').toUpperCase();
export const githubSelection = (r) =>
  Object.fromEntries(
    Object.keys(githubShape)
      .filter((k) => r[k] !== undefined)
      .map((k) => [k, r[k]]),
  );
export const githubSelectionHash = (r) => hash(selectionSchema.parse(githubSelection(r)));
export function githubMatch(pattern, value) {
  // Iterative wildcard matching avoids user-defined regular expressions and backtracking.
  let p = 0,
    v = 0,
    star = -1,
    retry = 0;
  while (v < value.length) {
    if (pattern[p] === '?' || pattern[p] === value[v]) {
      p++;
      v++;
    } else if (pattern[p] === '*') {
      star = p++;
      retry = v;
    } else if (star >= 0) {
      p = star + 1;
      v = ++retry;
    } else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}
export function githubVersion(tag) {
  const matches = String(tag).match(/\d+\.\d+(?:\.\d+){0,2}/g) || [];
  if (
    matches.length !== 1 ||
    matches[0].split('.').some((n) => !Number.isSafeInteger(Number(n)) || Number(n) > 65535) ||
    /\d\.\d+\.\d+\.\d+\./.test(tag)
  )
    fail(
      'The release tag must contain one numeric version with 2–4 components (for example v1.2.3)',
    );
  return matches[0];
}
const apiRoot = (r) => `https://api.github.com/repos/${r}`;
const assetIdentity = (a) => ({
  id: a.id,
  name: a.name,
  size: a.size,
  updatedAt: a.updated_at,
  digest: a.digest || null,
});
const validId = (v) => Number.isSafeInteger(v) && v > 0;
export class GitHubReleases {
  constructor(store, key, dataDir, options = {}) {
    this.store = store;
    this.key = key;
    this.dataDir = dataDir;
    this.storage = new SourceStorage(store, dataDir, options.disk);
    this.fetch = options.fetch || fetch;
    this.now = options.now || store.now;
    this.upstream = options.upstream || new UpstreamClient({ ...options, now: this.now });
    this.maxBytes = options.maxBytes || 2147483648;
  }
  connection(tenantId, id, repository) {
    const row = this.store.get('githubConnection', id, tenantId);
    if (!row || row.repository !== repository)
      fail('GitHub connection does not belong to this customer and repository', 404);
    return row;
  }
  credentials(tenantId, selection) {
    return selection.githubConnectionId
      ? decrypt(
          this.connection(tenantId, selection.githubConnectionId, selection.githubRepository)
            .tokenEncrypted,
          this.key,
        )
      : null;
  }
  metadataOptions(token, credentialIdentity = 'anonymous') {
    return {
      representation: 'application/vnd.github+json',
      credentialIdentity,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'FLYTIMP',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      redirect: 'manual',
      maxBytes: 4 * 1024 ** 2,
      context: { source: 'github' },
    };
  }
  discoveryReadOptions(tenantId, selection) {
    return this.metadataOptions(
      this.credentials(tenantId, selection),
      `${tenantId}:${selection.githubConnectionId || 'public'}`,
    );
  }
  list(tenantId) {
    return this.store
      .all('githubConnection', tenantId)
      .map(({ id, repository, createdAt }) => ({ id, repository, createdAt }));
  }
  async connect(tenantId, input, actor, id) {
    const body = z
      .object({
        repository: z.string().max(250).transform(githubRepository),
        token: z
          .string()
          .trim()
          .min(10)
          .max(1000)
          .regex(/^[A-Za-z0-9_]+$/),
      })
      .strict()
      .parse(input);
    const old = id ? this.connection(tenantId, id, body.repository) : null;
    await this.json(apiRoot(body.repository), body.token, `${tenantId}:${old?.id || 'connecting'}`);
    const row = this.store.put('githubConnection', {
      id: old?.id || randomUUID(),
      tenantId,
      repository: body.repository,
      tokenEncrypted: encrypt(body.token, this.key),
      createdAt: old?.createdAt || new Date(this.now()).toISOString(),
    });
    this.store.audit(actor, tenantId, 'github.connection.saved', {
      connectionId: row.id,
      repository: body.repository,
    });
    return { id: row.id, repository: row.repository };
  }
  remove(tenantId, id, actor) {
    this.connection(tenantId, id, this.store.get('githubConnection', id, tenantId)?.repository);
    const recipes = this.store.all('recipe', tenantId).filter((r) => r.githubConnectionId === id);
    if (recipes.length)
      fail(
        'Connection is used by these recipes: ' +
          recipes.map((r) => r.name + (r.profileName ? ' / ' + r.profileName : '')).join(', ') +
          '. Change their repository access before disconnecting.',
        409,
      );
    this.store.remove('githubConnection', id);
    this.store.audit(actor, tenantId, 'github.connection.removed', { connectionId: id });
    return { ok: true };
  }
  async request(
    url,
    token,
    accept = 'application/vnd.github+json',
    signal = AbortSignal.timeout(30000),
    credentialIdentity = 'anonymous',
  ) {
    const u = new URL(url);
    if (u.origin !== 'https://api.github.com' || u.username || u.password)
      fail('Invalid GitHub API destination');
    const options = this.metadataOptions(token, credentialIdentity);
    const identity = requestIdentity(options);
    const deferred = this.upstream.deferred(
      u.origin,
      this.upstream.state(u.origin),
      identity.quotaScope,
    );
    if (deferred) throw deferred;
    let response;
    try {
      response = await this.fetch(url, {
        headers: {
          Accept: accept,
          'User-Agent': 'FLYTIMP',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        redirect: 'manual',
        signal,
      });
    } catch (cause) {
      fail('GitHub could not be reached. Check connectivity and retry.', 502, 'UPSTREAM_NETWORK', {
        cause,
        host: u.hostname,
      });
    }
    if ([200, 302].includes(response.status)) return response;
    await response.body?.cancel().catch(() => {});
    const httpFacts = {
      httpStatus: response.status,
      headers: response.headers,
      host: u.hostname,
      retryAfterMs: parseRetryAfter(
        response.headers,
        this.now(),
        [403, 429].includes(response.status),
        Infinity,
      ),
      rateLimitEvidence:
        response.headers.get('retry-after') !== null ||
        response.headers.get('x-ratelimit-remaining') === '0',
      retryAfterEvidence: response.headers.get('retry-after') !== null,
      credentialSpecific: [...response.headers.keys()].some((name) =>
        name.startsWith('x-ratelimit-'),
      ),
      upstreamHeld: false,
    };
    if (
      classifySourceFailure({ code: 'UPSTREAM_HTTP', ...httpFacts }).class === 'rate-limited' ||
      httpFacts.retryAfterMs !== undefined
    ) {
      this.upstream.hold(u.origin, Math.max(2000, httpFacts.retryAfterMs || 0), {
        scope: identity.credentialed || httpFacts.credentialSpecific ? identity.quotaScope : '*',
        code: 'UPSTREAM_HTTP',
        httpStatus: response.status,
      });
      httpFacts.upstreamHeld = true;
    }
    if (response.status === 404)
      fail(
        'Repository, release or asset not found. For private repositories, check the connection and Contents: read access.',
        404,
        'UPSTREAM_HTTP',
        httpFacts,
      );
    if ([403, 429].includes(response.status))
      fail(
        'GitHub denied access or rate-limited this request. Check token permissions and retry after the GitHub limit resets.',
        429,
        'UPSTREAM_HTTP',
        httpFacts,
      );
    if (response.status === 401)
      fail(
        'GitHub credentials are invalid or expired. Replace the repository token.',
        401,
        'UPSTREAM_HTTP',
        httpFacts,
      );
    fail(
      `GitHub returned HTTP ${response.status}; no release was selected.`,
      502,
      'UPSTREAM_HTTP',
      httpFacts,
    );
  }
  async json(url, token, credentialIdentity = 'anonymous') {
    const u = new URL(url);
    if (u.origin !== 'https://api.github.com' || u.username || u.password)
      fail('Invalid GitHub API destination', 422, 'SOURCE_HOST_NOT_APPROVED');
    let response;
    try {
      response = await this.upstream.read(url, this.metadataOptions(token, credentialIdentity));
    } catch (error) {
      if (
        ['UPSTREAM_ON_HOLD', 'UPSTREAM_CIRCUIT_OPEN', 'UPSTREAM_TLS_TRUST'].includes(error.code)
      ) {
        // Preserve the known cause and no-request deadline; only map the caller's API status.
        error.status = error.class === 'rate-limited' ? 429 : 502;
      } else if (error.code === 'UPSTREAM_REDIRECT') {
        error.message =
          'GitHub redirected this repository. Reconnect using its current owner and name.';
        error.status = 422;
      } else if (error.code === 'UPSTREAM_TOO_LARGE') {
        error.message = 'GitHub metadata exceeds the supported response size';
        error.status = 422;
      } else if (error.httpStatus === 404) {
        error.message =
          'Repository, release or asset not found. For private repositories, check the connection and Contents: read access.';
        error.status = 404;
      } else if (error.httpStatus === 401) {
        error.message = 'GitHub credentials are invalid or expired. Replace the repository token.';
        error.status = 401;
      } else if (error.class === 'rate-limited') {
        error.message =
          'GitHub denied access or rate-limited this request. Check token permissions and retry after the GitHub limit resets.';
        error.status = 429;
      } else if (error.httpStatus === 403) {
        error.message =
          'GitHub denied access. Check the repository connection and token permissions.';
        error.status = 403;
      } else if (error.httpStatus) {
        error.message = `GitHub returned HTTP ${error.httpStatus}; no release was selected.`;
        error.status = 502;
      } else {
        error.message = 'GitHub could not be reached. Check connectivity and retry.';
        error.status = 502;
      }
      throw error;
    }
    try {
      return JSON.parse(response.body);
    } catch (cause) {
      throw new SourceFailureError('GitHub returned incomplete or invalid metadata', {
        code: 'GITHUB_METADATA_INVALID',
        status: 502,
        host: u.hostname,
        cause,
      });
    }
  }
  async assets(repository, releaseId, token, credentialIdentity = 'anonymous') {
    const items = [];
    for (let page = 1; page <= 10; page++) {
      const rows = await this.json(
        `${apiRoot(repository)}/releases/${releaseId}/assets?per_page=100&page=${page}`,
        token,
        credentialIdentity,
      );
      if (!Array.isArray(rows))
        fail('GitHub returned invalid assets', 422, 'GITHUB_METADATA_INVALID');
      items.push(...rows);
      if (rows.length < 100) return items;
    }
    fail('Release contains too many assets to select safely');
  }
  async inspect(tenantId, input) {
    const { compareVersions } = await import('./domain.js');
    const selection = inspectSchema.parse(input),
      repository = selection.githubRepository,
      token = this.credentials(tenantId, selection),
      credentialIdentity = `${tenantId}:${selection.githubConnectionId || 'public'}`;
    const repo = await this.json(apiRoot(repository), token, credentialIdentity);
    if (!validId(repo.id) || String(repo.full_name).toLowerCase() !== repository)
      fail(
        'GitHub repository identity changed; reconnect to the current repository',
        422,
        'GITHUB_IDENTITY_MISMATCH',
      );
    let release = /** @type {any} */ (undefined);
    let highestVersion, invalidVersion;
    const consider = (row) => {
      if (
        row.draft ||
        row.prerelease !== (selection.githubChannel === 'prerelease') ||
        !githubMatch(selection.githubTagPattern, row.tag_name || '') ||
        !Number.isFinite(Date.parse(row.published_at))
      )
        return;
      let numeric;
      try {
        numeric = githubVersion(row.tag_name);
      } catch (error) {
        invalidVersion ??= error;
        return;
      }
      const version = row.prerelease ? row.tag_name.slice(row.tag_name.indexOf(numeric)) : numeric;
      const order = release ? compareVersions(version, highestVersion) : 1;
      if (
        order > 0 ||
        (!order &&
          (Date.parse(row.published_at) - Date.parse(release.published_at) || row.id - release.id) >
            0)
      ) {
        release = row;
        highestVersion = version;
      }
    };
    const stable = selection.githubChannel === 'stable';
    if (stable) {
      try {
        consider(
          await this.json(`${apiRoot(repository)}/releases/latest`, token, credentialIdentity),
        );
      } catch (error) {
        if (error.status !== 404 && error.httpStatus !== 404) throw error;
      }
    }
    // Release listings have no version order. A short page exhausts the list, and
    // the numeric tag validator supplies an upper bound for stable versions.
    let perPage = 100;
    for (
      let page = 1;
      page * perPage <= 300 && (!stable || highestVersion !== '65535.65535.65535.65535');
      page++
    ) {
      let rows;
      try {
        rows = await this.json(
          `${apiRoot(repository)}/releases?per_page=${perPage}&page=${page}`,
          token,
          credentialIdentity,
        );
      } catch (error) {
        if (perPage === 30 || error.code !== 'UPSTREAM_TOO_LARGE') throw error;
        // Restart pagination with smaller pages so an oversized page never hides a release.
        perPage = 30;
        page = 0;
        continue;
      }
      if (!Array.isArray(rows))
        fail('GitHub returned invalid releases', 422, 'GITHUB_METADATA_INVALID');
      rows.forEach(consider);
      if (rows.length < perPage) break;
    }
    if (!release && invalidVersion) throw invalidVersion;
    if (
      !release ||
      !validId(release.id) ||
      release.draft ||
      release.prerelease !== (selection.githubChannel === 'prerelease')
    )
      fail(
        'No published release matches this channel in the latest 300 releases. No older installer will be substituted.',
      );
    const version = githubVersion(release.tag_name),
      assets = await this.assets(repository, release.id, token, credentialIdentity);
    const installers = assets
      .filter(
        (a) =>
          a.state === 'uploaded' &&
          validId(a.id) &&
          Number.isSafeInteger(a.size) &&
          a.size > 0 &&
          a.size <= this.maxBytes &&
          /\.(msi|exe)$/i.test(a.name || ''),
      )
      .map((a) => ({
        ...assetIdentity(a),
        type: a.name.split('.').at(-1).toLowerCase(),
        sha256: /^sha256:[a-f0-9]{64}$/i.test(a.digest || '')
          ? a.digest.slice(7).toUpperCase()
          : null,
      }));
    const matches = selection.githubAssetPattern
      ? installers.filter(
          (a) =>
            githubMatch(selection.githubAssetPattern, a.name) &&
            a.type === selection.githubInstallerType,
        )
      : [];
    return {
      repository,
      repositoryId: repo.id,
      private: !!repo.private,
      description: String(repo.description || '').slice(0, 500),
      releaseId: release.id,
      tag: release.tag_name,
      version,
      publishedAt: release.published_at,
      prerelease: release.prerelease,
      assets: installers,
      matches,
      selection,
    };
  }
  async discover(tenantId, recipe) {
    const selection = selectionSchema.parse(githubSelection(recipe)),
      result = await this.inspect(tenantId, selection);
    if (result.matches.length !== 1)
      fail(
        `${result.matches.length} installers match the asset rule in ${result.tag}. Select a rule matching exactly one ${selection.githubInstallerType.toUpperCase()} installer.`,
        422,
        'GITHUB_SELECTION_REQUIRED',
      );
    const asset = result.matches[0];
    if (!asset.sha256 && !recipe.requireSignature)
      fail(
        'GitHub supplies no SHA256 for this asset. Require a valid publisher signature or choose an asset with a SHA256 digest.',
      );
    return {
      source: 'github',
      version: result.version,
      type: asset.type,
      architecture: recipe.architecture,
      sha256: asset.sha256,
      uri: `${apiRoot(result.repository)}/releases/assets/${asset.id}`,
      sourceFingerprint: hash([
        result.repositoryId,
        result.releaseId,
        result.tag,
        assetIdentity({
          id: asset.id,
          name: asset.name,
          size: asset.size,
          updated_at: asset.updatedAt,
          digest: asset.digest,
        }),
      ]),
      github: {
        repository: result.repository,
        repositoryId: result.repositoryId,
        releaseId: result.releaseId,
        tag: result.tag,
        private: result.private,
        asset,
        selectionHash: githubSelectionHash(recipe),
      },
    };
  }
  /** @param {(done: number, total?: number) => void} [onProgress] */
  async download(tenantId, recipe, release, jobId, onProgress = undefined) {
    const selection = selectionSchema.parse(githubSelection(recipe)),
      g = release.github;
    if (
      !g ||
      g.selectionHash !== githubSelectionHash(recipe) ||
      g.repository !== selection.githubRepository ||
      !validId(g.asset?.id) ||
      !validId(g.releaseId) ||
      !validId(g.repositoryId)
    )
      fail('GitHub selection changed; discover the release again');
    const token = this.credentials(tenantId, selection),
      credentialIdentity = `${tenantId}:${selection.githubConnectionId || 'public'}`,
      repo = await this.json(apiRoot(g.repository), token, credentialIdentity),
      current = await this.json(
        `${apiRoot(g.repository)}/releases/${g.releaseId}`,
        token,
        credentialIdentity,
      );
    if (
      repo.id !== g.repositoryId ||
      current.id !== g.releaseId ||
      current.draft ||
      current.tag_name !== g.tag ||
      current.prerelease !== (selection.githubChannel === 'prerelease')
    )
      fail('GitHub release identity or channel changed after discovery');
    const assets = await this.assets(g.repository, g.releaseId, token, credentialIdentity),
      asset = assets.find((a) => a.id === g.asset.id);
    if (
      !asset ||
      asset.state !== 'uploaded' ||
      hash(assetIdentity(asset)) !==
        hash({
          id: g.asset.id,
          name: g.asset.name,
          size: g.asset.size,
          updatedAt: g.asset.updatedAt,
          digest: g.asset.digest,
        }) ||
      !githubMatch(selection.githubAssetPattern, asset.name)
    )
      fail('The selected GitHub asset changed or disappeared. Discover again before building.');
    if (
      assets.filter(
        (a) =>
          a.state === 'uploaded' &&
          githubMatch(selection.githubAssetPattern, a.name || '') &&
          String(a.name)
            .toLowerCase()
            .endsWith('.' + selection.githubInstallerType),
      ).length !== 1
    )
      fail('GitHub asset selection is now ambiguous. Review the filename rule.');
    if (!release.sha256 && !recipe.requireSignature)
      fail('A publisher signature is required when GitHub supplies no SHA256');
    if (!/^[a-f0-9-]{36}$/i.test(jobId)) fail('Invalid build staging identity');
    const root = join(this.dataDir, 'private', 'github-downloads', jobId),
      file = join(root, '0.' + release.type);
    this.storage.reserve(jobId, asset.size);
    const cleanup = async () => {
      await unlink(file).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
      await rmdir(root).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
    };
    try {
      await mkdir(root, { recursive: true });
      const signal = AbortSignal.timeout(15 * 60000);
      let response = await this.request(
        `${apiRoot(g.repository)}/releases/assets/${asset.id}`,
        token,
        'application/octet-stream',
        signal,
        credentialIdentity,
      );
      let responseHost = 'api.github.com';
      for (let hop = 0; response.status === 302; hop++) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        let u;
        try {
          u = new URL(location);
        } catch {
          fail('Invalid GitHub asset redirect');
        }
        if (
          hop >= 3 ||
          u.protocol !== 'https:' ||
          u.port ||
          u.username ||
          u.password ||
          !['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(
            u.hostname,
          )
        )
          fail('GitHub redirected the installer to an unsupported destination');
        // Credentials are sent only to api.github.com, never to a signed CDN URL.
        responseHost = u.hostname;
        try {
          response = await this.fetch(u.href, {
            redirect: 'manual',
            signal,
            headers: { Accept: 'application/octet-stream' },
          });
        } catch (cause) {
          fail('GitHub installer download was interrupted', 502, 'UPSTREAM_NETWORK', {
            cause,
            host: u.hostname,
          });
        }
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        fail(`GitHub installer download returned HTTP ${response.status}`, 502, 'UPSTREAM_HTTP', {
          httpStatus: response.status,
          headers: response.headers,
          host: responseHost,
          retryAfterMs: parseRetryAfter(
            response.headers,
            this.now(),
            [403, 429].includes(response.status),
            Infinity,
          ),
        });
      }
      let bytes = 0;
      const digest = createHash('sha256'),
        showProgress = guarded(onProgress),
        handle = await open(file, 'wx');
      try {
        for await (const chunk of installerBody(response.body, responseHost)) {
          bytes += chunk.length;
          if (bytes > this.maxBytes || bytes > asset.size)
            fail('GitHub asset exceeded its expected size');
          this.storage.check();
          digest.update(chunk);
          await handle.writeFile(chunk);
          this.storage.written(jobId, chunk.length);
          showProgress(bytes, asset.size);
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      const sha256 = digest.digest('hex').toUpperCase();
      if (bytes !== asset.size || (release.sha256 && sha256 !== release.sha256.toUpperCase()))
        fail('GitHub installer size or SHA256 differs from discovery');
      const name = 'Installer.' + release.type;
      return {
        plan: {
          root,
          mode: 'installer',
          primaryPath: name,
          files: [{ path: name, storageName: '0.' + release.type, size: bytes, sha256 }],
          transforms: [],
          fingerprint: sha256,
        },
        cleanup,
      };
    } catch (error) {
      await cleanup();
      throw error;
    } finally {
      this.storage.release(jobId);
    }
  }
}
export function registerGitHubReleases(scoped, { github }) {
  scoped.get('/github/connections', (req, res) => res.json(github.list(req.tenant.id)));
  scoped.post('/github/connections', async (req, res) =>
    res.status(201).json(await github.connect(req.tenant.id, req.body, req.user.id)),
  );
  scoped.put('/github/connections/:id', async (req, res) =>
    res.json(await github.connect(req.tenant.id, req.body, req.user.id, req.params.id)),
  );
  scoped.delete('/github/connections/:id', (req, res) =>
    res.json(github.remove(req.tenant.id, req.params.id, req.user.id)),
  );
  scoped.post('/github/preview', async (req, res) =>
    res.json(await github.inspect(req.tenant.id, req.body)),
  );
}
