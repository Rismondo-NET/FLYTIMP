import { SourceStorage } from './source-storage.js';
import { z } from 'zod';
import express from 'express';
import { randomUUID, createHash } from 'node:crypto';
import { join, resolve, sep, extname } from 'node:path';
import { mkdir, open, stat, lstat, rm, readFile, readdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { bridge } from './bridge.js';
import { assertPackageFormatAvailable } from './catalogue.js';
const fail = (message, status = 400, code) => {
  throw Object.assign(Error(message), { status, ...(code ? { code } : {}) });
};
const sha = z
  .string()
  .regex(/^[a-f\d]{64}$/i)
  .transform((v) => v.toUpperCase());
export function customPath(value) {
  if (
    typeof value !== 'string' ||
    value.length > 220 ||
    !value ||
    value.includes('\\') ||
    value.startsWith('/') ||
    value
      .split('/')
      .some(
        (p) =>
          !p ||
          p === '.' ||
          p === '..' ||
          /[<>:"|?*\x00-\x1f]/.test(p) ||
          /[. ]$/.test(p) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      )
  )
    fail(
      'Use a relative folder/file path without traversal, Windows device names or alternate streams',
    );
  return value;
}
const relative = z.string().transform(customPath);
const sourceSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    mode: z.enum(['installer', 'script', 'licensed']),
    sharingRights: z.enum(['tenant-only', 'redistributable']).default('tenant-only'),
    rightsStatement: z.string().max(1000).default(''),
    maintainedRecipeId: z.string().max(150).optional(),
  })
  .strict();
const uploadSchema = z
  .object({
    version: z.string().regex(/^\d+(\.\d+){1,3}$/),
    files: z
      .array(
        z
          .object({
            path: relative,
            size: z.number().int().positive().max(2147483648),
            sha256: sha,
          })
          .strict(),
      )
      .min(1)
      .max(1000),
    primaryPath: relative.optional(),
    entryPoints: z
      .object({ install: relative, uninstall: relative, repair: relative.optional() })
      .strict()
      .optional(),
    transforms: z.array(relative).max(30).default([]),
    patches: z.array(relative).max(30).default([]),
    expectedInstallerSha256: sha.optional(),
  })
  .strict();
const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').toUpperCase();
const storageName = (file, index) =>
  String(index) +
  (/^[.][a-z\d]{1,12}$/i.test(extname(file.path)) ? extname(file.path).toLowerCase() : '.bin');
const installerType = (path) =>
  extname(path)
    .slice(1)
    .toLowerCase()
    .replace(/^(msix|appx)bundle$/, '$1');
async function hashFile(path) {
  const h = createHash('sha256');
  for await (const b of createReadStream(path)) h.update(b);
  return h.digest('hex').toUpperCase();
}
// Patches join the fingerprint only when a version has them, so earlier versions keep theirs.
export function customFingerprint(v) {
  return digest({
    tenantId: v.tenantId,
    sourceId: v.sourceId,
    version: v.version,
    mode: v.mode,
    files: v.files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
    primaryPath: v.primaryPath,
    entryPoints: v.entryPoints,
    transforms: v.transforms,
    ...(v.patches?.length ? { patches: v.patches } : {}),
    trust: v.trust,
  });
}
export function licensedSourceReadiness(sources, versions, releaseFor) {
  const bySource = new Map();
  for (const version of versions) {
    const entries = bySource.get(version.sourceId) || [];
    entries.push(version);
    bySource.set(version.sourceId, entries);
  }
  return sources
    .filter((s) => s.mode === 'licensed')
    .map((s) => {
      const release = releaseFor(s.maintainedRecipeId);
      return {
        sourceId: s.id,
        vendorVersion: release?.version || null,
        status: !release
          ? 'vendor-version-unknown'
          : (bySource.get(s.id) || []).some(
                (v) =>
                  v.version === release.version &&
                  (!release.sha256 ||
                    v.files.find((f) => f.path === v.primaryPath)?.sha256 ===
                      release.sha256.toUpperCase()),
              )
            ? 'ready'
            : 'awaiting-customer-binary',
      };
    });
}

export class CustomSources {
  constructor(store, root, dataDir, options = {}) {
    this.store = store;
    this.root = root;
    this.dataDir = dataDir;
    this.storage = new SourceStorage(store, dataDir, options.disk);
    this.runner = options.runner || bridge;
    this.now = options.now || store.now;
    this.maxTenantBytes = options.maxTenantBytes || 20 * 1024 ** 3;
    this.maxUploadBytes = options.maxUploadBytes || 4 * 1024 ** 3;
    this.staleMs = options.staleMs || 7 * 86400000;
    this.base = resolve(dataDir, 'private', 'custom-sources');
    this.locks = new Set();
  }
  source(tenantId, id) {
    const row = this.store.get('customSource', id, tenantId);
    if (!row) fail('Custom source not found in this customer', 404, 'CUSTOM_SOURCE_NOT_FOUND');
    return row;
  }
  upload(tenantId, id) {
    const row = this.store.get('customUpload', id, tenantId);
    if (!row) fail('Upload not found in this customer', 404);
    return row;
  }
  path(upload, index) {
    if (
      !/^[a-f\d-]{36}$/i.test(upload.id) ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= upload.files.length
    )
      fail('Invalid stored upload identity');
    return join(this.base, upload.id, storageName(upload.files[index], index));
  }
  async exclusive(id, fn) {
    if (this.locks.has(id)) fail('Upload is already being changed; retry', 409);
    this.locks.add(id);
    try {
      return await fn();
    } finally {
      this.locks.delete(id);
    }
  }
  view(tenantId) {
    const sources = this.store.all('customSource', tenantId),
      versions = this.store.all('customSourceVersion', tenantId),
      releases = new Map();
    return {
      sources,
      versions,
      uploads: this.store.all('customUpload', tenantId).filter((u) => u.status === 'staging'),
      limits: {
        tenantBytes: this.maxTenantBytes,
        uploadBytes: this.maxUploadBytes,
        chunkBytes: 1048576,
      },
      licensedReadiness: licensedSourceReadiness(sources, versions, (recipeId) => {
        if (!releases.has(recipeId))
          releases.set(recipeId, this.store.get('release', `${tenantId}:${recipeId}`, tenantId));
        return releases.get(recipeId);
      }),
    };
  }
  save(tenantId, input, actor, id) {
    const body = sourceSchema.parse(input),
      old = id ? this.source(tenantId, id) : null;
    if (old && body.mode !== old.mode) fail('Create a separate source to change its package type');
    if (body.sharingRights === 'redistributable' && !body.rightsStatement.trim())
      fail('Record the vendor redistribution permission before marking content redistributable');
    if (body.mode === 'licensed') {
      const recipe = this.store.get('recipe', body.maintainedRecipeId, tenantId);
      if (
        !recipe ||
        recipe.source === 'custom' ||
        !recipe.requireSignature ||
        !recipe.signerPattern
      )
        fail(
          'Licensed content requires an existing maintained recipe with mandatory publisher signature verification',
        );
      if (old && old.maintainedRecipeId !== body.maintainedRecipeId)
        fail('Create another source to select a different maintained recipe');
    }
    const value = this.store.put('customSource', {
      ...old,
      ...body,
      id: old?.id,
      tenantId,
      createdAt: old?.createdAt || new Date(this.now()).toISOString(),
    });
    this.store.audit(actor, tenantId, 'custom-source.saved', {
      sourceId: value.id,
      sharingRights: value.sharingRights,
    });
    return value;
  }
  async begin(tenantId, sourceId, input, actor) {
    return this.exclusive('tenant:' + tenantId, async () => {
      const source = this.source(tenantId, sourceId),
        body = uploadSchema.parse(input),
        paths = body.files.map((f) => f.path.toLowerCase());
      if (
        new Set(paths).size !== paths.length ||
        paths.some((p) => paths.some((other) => other !== p && other.startsWith(p + '/')))
      )
        fail('Duplicate or conflicting file paths');
      if (body.files.some((f) => /\.(zip|7z|rar|tar|gz)$/i.test(f.path)))
        fail(
          'Archives are not accepted as upload containers. Extract and review the files locally, then upload the folder; the server never extracts untrusted archives.',
        );
      const total = body.files.reduce((n, f) => n + f.size, 0);
      if (total > this.maxUploadBytes) fail('Source version exceeds the upload quota', 413);
      const reserved = this.store
        .all('customUpload', tenantId)
        .filter((u) => ['staging', 'complete', 'deleting'].includes(u.status))
        .reduce((n, u) => n + u.files.reduce((m, f) => m + f.size, 0), 0);
      if (total + reserved > this.maxTenantBytes)
        fail('Customer custom-source storage quota exceeded', 413);
      const has = (p) => body.files.some((f) => f.path === p);
      if (source.mode === 'script') {
        if (
          body.primaryPath ||
          !body.entryPoints ||
          !Object.values(body.entryPoints).every((p) => /\.ps1$/i.test(p) && has(p))
        )
          fail(
            'Script packages need PowerShell .ps1 install and uninstall entry points; optional repair must also be .ps1. Other script formats are unsupported.',
          );
      } else if (
        !body.primaryPath ||
        !has(body.primaryPath) ||
        !['exe', 'msi', 'msp', 'msix', 'appx'].includes(installerType(body.primaryPath))
      )
        fail('Select an uploaded MSI, MSP, EXE, MSIX or APPX primary installer or bundle');
      if (
        body.patches.some(
          (p) => !has(p) || !p.toLowerCase().endsWith('.msp') || p === body.primaryPath,
        ) ||
        new Set(body.patches).size !== body.patches.length ||
        (body.patches.length && !body.primaryPath?.toLowerCase().endsWith('.msi'))
      )
        fail('Patches must be uploaded .msp files applied to an MSI installer, each listed once');
      if (
        body.transforms.some((p) => !has(p) || !p.toLowerCase().endsWith('.mst')) ||
        (body.transforms.length && !body.primaryPath?.toLowerCase().endsWith('.msi'))
      )
        fail('Transforms must be uploaded .mst files belonging to an MSI installer');
      let trust = null;
      if (source.mode === 'licensed') {
        const r = this.store.get('recipe', source.maintainedRecipeId, tenantId);
        if (!r || r.source === 'custom' || !r.requireSignature || !r.signerPattern)
          fail(
            'Licensed content requires an existing maintained recipe with mandatory publisher signature verification',
          );
        const release = this.store.get('release', `${tenantId}:${r.id}`, tenantId);
        if (!release || release.version !== body.version || !release.sha256)
          fail(
            'Discover a maintained vendor release with an independent SHA256 and matching version before uploading licensed content',
          );
        const expected = release.sha256.toUpperCase();
        if (body.expectedInstallerSha256 && body.expectedInstallerSha256 !== expected)
          fail('Expected installer hash differs from maintained release');
        if (body.files.find((f) => f.path === body.primaryPath).sha256 !== expected)
          fail('Installer hash does not match the maintained vendor release');
        trust = {
          recipeId: r.id,
          signerPattern: r.signerPattern,
          signerIssuer: r.signerIssuer,
          architecture: r.architecture,
          expectedSha256: expected,
          version: release.version,
          discoveryKey: release.discoveryKey,
        };
      }
      this.storage.check(total);
      const row = this.store.put('customUpload', {
        ...body,
        id: randomUUID(),
        tenantId,
        sourceId,
        mode: source.mode,
        trust,
        status: 'staging',
        files: body.files.map((f) => ({ ...f, received: 0 })),
        createdAt: new Date(this.now()).toISOString(),
        lastActivity: this.now(),
      });
      await mkdir(join(this.base, row.id), { recursive: true });
      this.store.audit(actor, tenantId, 'custom-upload.started', {
        sourceId,
        uploadId: row.id,
        version: body.version,
        totalBytes: total,
      });
      return row;
    });
  }
  async chunk(tenantId, id, index, offset, bytes) {
    return this.exclusive(id, async () => {
      const row = this.upload(tenantId, id);
      if (row.status !== 'staging') fail('Upload is not writable', 409);
      const file = row.files[index];
      if (!file || !Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 1048576)
        fail('Select a file and send at most 1 MiB per chunk');
      if (offset !== file.received || offset + bytes.length > file.size)
        fail(
          'Upload offset differs from durable progress; reload upload status before resuming',
          409,
        );
      this.storage.check();
      const path = this.path(row, index);
      await mkdir(join(this.base, row.id), { recursive: true });
      const handle = await open(path, 'r+').catch((e) => {
        if (e.code !== 'ENOENT') throw e;
        return open(path, 'wx+');
      });
      try {
        const s = await handle.stat();
        if (s.size < offset) fail('Staged file was truncated; cancel and restart this upload', 409);
        await handle.truncate(offset);
        await handle.write(bytes, 0, bytes.length, offset);
        await handle.sync();
      } finally {
        await handle.close();
      }
      row.files[index].received += bytes.length;
      return this.store.put('customUpload', { ...row, lastActivity: this.now() });
    });
  }
  async commit(tenantId, id, actor) {
    return this.exclusive(id, async () => {
      const row = this.upload(tenantId, id);
      if (row.status === 'complete') return this.store.get('customSourceVersion', id, tenantId);
      if (row.status !== 'staging' || row.files.some((f) => f.received !== f.size))
        fail('Finish uploading every file before verification', 409);
      for (let i = 0; i < row.files.length; i++) {
        const p = this.path(row, i),
          s = await lstat(p);
        if (
          !s.isFile() ||
          s.isSymbolicLink() ||
          s.size !== row.files[i].size ||
          (await hashFile(p)) !== row.files[i].sha256
        )
          fail('Uploaded content integrity verification failed', 409);
        if (/\.ps1$/i.test(row.files[i].path)) {
          const script = await readFile(p);
          if (script.length > 500000 || script.includes(0))
            fail('PowerShell scripts must be UTF-8 text up to 500 KB');
        }
      }
      let verification = { kind: 'script', signature: 'NotApplicable' };
      if (row.mode !== 'script') {
        const file = row.files.findIndex((f) => f.path === row.primaryPath);
        verification = await this.runner(this.root, 'InspectCustomSource', {
          path: this.path(row, file),
          type: installerType(row.primaryPath),
          architecture: row.trust?.architecture,
          expectedVersion: row.version,
          signerPattern: row.trust?.signerPattern || '',
          signerIssuer: row.trust?.signerIssuer || '',
          requireSignature: row.mode === 'licensed',
          patches: (row.patches || []).map((name) => ({
            name,
            path: this.path(
              row,
              row.files.findIndex((f) => f.path === name),
            ),
          })),
        });
        if (
          !verification ||
          verification.sha256?.toUpperCase() !== row.files[file].sha256 ||
          verification.version !== row.version
        )
          fail('Installer version or hash verification failed', 409);
        if (
          row.mode === 'licensed' &&
          (verification.signature !== 'Valid' || verification.publisherMatches !== true)
        )
          fail('Licensed installer signature does not match the maintained publisher', 409);
      }
      const version = {
        ...row,
        status: 'ready',
        files: row.files.map(({ received, ...f }, index) => ({ ...f, index })),
        verification,
        verifiedAt: new Date(this.now()).toISOString(),
      };
      version.fingerprint = customFingerprint(version);
      this.store.transaction(() => {
        this.store.put('customSourceVersion', version);
        this.store.put('customUpload', { ...row, status: 'complete', lastActivity: this.now() });
        this.store.audit(actor, tenantId, 'custom-source.version.verified', {
          sourceId: row.sourceId,
          versionId: id,
          version: row.version,
          fingerprint: version.fingerprint,
        });
      });
      return this.store.get('customSourceVersion', id, tenantId);
    });
  }
  discover(tenantId, recipe) {
    const source = this.source(tenantId, recipe.customSourceId),
      v = this.store.get('customSourceVersion', recipe.customSourceVersionId, tenantId);
    if (!v || v.sourceId !== source.id || v.status !== 'ready')
      fail(
        'Select a verified version of this customer custom source',
        409,
        'CUSTOM_SOURCE_VERSION_REQUIRED',
      );
    if (
      source.mode === 'script' &&
      (recipe.detectionMode !== 'custom' ||
        !recipe.detectionScript?.trim() ||
        recipe.iconSource === 'installer')
    )
      fail(
        'Script-only packages require custom detection and a supplied PNG icon',
        400,
        'CUSTOM_SOURCE_SCRIPT_SETUP',
      );

    const type = v.mode === 'script' ? 'script' : installerType(v.primaryPath);
    const inspected = v.verification?.packageFormat;
    const packageFormat = ['bundle', 'standalone'].includes(inspected)
      ? inspected
      : v.verification?.bundleVersion ||
          extname(v.primaryPath || '')
            .toLowerCase()
            .endsWith('bundle')
        ? 'bundle'
        : 'standalone';
    const release = {
      version: v.version,
      architecture: recipe.architecture,
      type,
      ...(['msix', 'appx'].includes(type) ? { packageFormat } : {}),
      sha256: v.fingerprint,
      customSourceId: source.id,
      customSourceVersionId: v.id,
      sourceFingerprint: v.fingerprint,
    };
    assertPackageFormatAvailable(this.store, { ...recipe, tenantId }, release);
    return release;
  }
  async resolveBuild(tenantId, recipe, release) {
    const expected = this.discover(tenantId, recipe);
    if (
      release.sourceFingerprint !== expected.sourceFingerprint ||
      release.customSourceVersionId !== expected.customSourceVersionId
    )
      fail('Custom-source release changed; discover again', 409);
    const v = this.store.get('customSourceVersion', expected.customSourceVersionId, tenantId);
    if (customFingerprint(v) !== v.fingerprint)
      fail('Stored source manifest fingerprint changed', 409);
    for (let i = 0; i < v.files.length; i++) {
      const path = this.path(v, i),
        s = await lstat(path);
      if (
        s.isSymbolicLink() ||
        !s.isFile() ||
        s.size !== v.files[i].size ||
        (await hashFile(path)) !== v.files[i].sha256
      )
        fail('Custom-source bytes changed after verification', 409);
    }
    return {
      root: join(this.base, v.id),
      mode: v.mode,
      files: v.files.map((f, index) => ({ ...f, storageName: storageName(f, index) })),
      primaryPath: v.primaryPath,
      entryPoints: v.entryPoints,
      transforms: v.transforms,
      patches: v.patches || [],
      fingerprint: v.fingerprint,
      verification: v.verification,
    };
  }
  async cancel(tenantId, id, actor) {
    return this.exclusive(id, async () => {
      const row = this.upload(tenantId, id);
      if (row.status === 'complete')
        fail('Verified source versions are immutable and retained for reproducible builds', 409);
      const target = resolve(this.base, row.id);
      if (!target.startsWith(this.base + sep) || !/^[a-f\d-]{36}$/i.test(row.id))
        fail('Unsafe upload storage path');
      await rm(target, { recursive: true, force: true });
      this.store.put('customUpload', { ...row, status: 'cancelled' });
      this.store.audit(actor, tenantId, 'custom-upload.cancelled', { uploadId: id });
      return { ok: true };
    });
  }
  deletionPreview(tenantId, id) {
    const version = this.store.get('customSourceVersion', id, tenantId);
    if (!version) fail('Verified source version not found in this customer', 404);
    const directoryId = this.store.get('tenant', tenantId)?.directoryId || null,
      blockers = [],
      references = (value) =>
        value &&
        typeof value === 'object' &&
        Object.entries(value).some(
          ([k, v]) =>
            (['customSourceVersionId', 'versionId'].includes(k) && v === id) || references(v),
        );
    const builds = new Set(
      this.store
        .all('build', tenantId)
        .filter(references)
        .map((row) => row.id),
    );
    const referencesRecord = (value, key, ids) =>
      value &&
      typeof value === 'object' &&
      Object.entries(value).some(
        ([field, child]) =>
          (key.test(field) && ids.has(child)) || referencesRecord(child, key, ids),
      );
    const add = (kind, row) =>
      blockers.push({ kind, id: row.id, name: row.name || row.recipe?.name || row.id });
    const publications = new Set();
    for (const row of this.store.all('publication', tenantId)) {
      if (!references(row) && !referencesRecord(row, /buildId$/i, builds)) continue;
      publications.add(row.id);
      if (!row.deletedAt) add('publication', row);
    }
    const recipes = new Set(
      this.store
        .all('recipe', tenantId)
        .filter(references)
        .map((row) => row.id),
    );
    for (const row of this.store.all('job', tenantId)) {
      if (!['queued', 'running'].includes(row.status)) continue;
      if (
        references(row) ||
        referencesRecord(row, /buildId$/i, builds) ||
        referencesRecord(row, /publicationId$/i, publications) ||
        (row.kind === 'discover' && recipes.has(row.payload?.recipeId))
      )
        add('job', row);
    }
    for (const row of this.store.all('campaignTarget', tenantId))
      if (
        (row.directoryId ?? null) === directoryId &&
        ['pending', 'running', 'waiting', 'blocked', 'failed'].includes(row.status) &&
        (references(row) || referencesRecord(row, /buildId$/i, builds))
      )
        add('campaignTarget', row);
    for (const row of this.store.all('mspCustomerBinding', tenantId))
      if ((row.directoryId ?? null) === directoryId && row.customSourceVersionId === id)
        add('mspCustomerBinding', row);
    blockers.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
    return {
      versionId: id,
      version: version.version,
      bytes: version.files.reduce((n, f) => n + f.size, 0),
      blockers,
      revision: digest({ version, directoryId, blockers }),
    };
  }
  async removalPath(row) {
    const target = resolve(this.base, row.id);
    if (!target.startsWith(this.base + sep) || !/^[a-f\d-]{36}$/i.test(row.id))
      fail('Unsafe upload storage path');
    for (const path of [resolve(this.dataDir, 'private'), this.base]) {
      const s = await lstat(path).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
        return undefined;
      });
      if (s?.isSymbolicLink()) fail('Upload storage path is redirected');
    }
    const walk = async (path) => {
      const s = await lstat(path).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
      if (!s) return;
      if (s.isSymbolicLink()) fail('Upload storage path is redirected');
      if (s.isDirectory()) for (const name of await readdir(path)) await walk(join(path, name));
    };
    await walk(target);
    return target;
  }
  async finishRemoval(row, actor = 'scheduler') {
    const target = await this.removalPath(row);
    await rm(target, { recursive: true, force: true });
    this.store.transaction(() => {
      this.store.put('customUpload', { ...this.upload(row.tenantId, row.id), status: 'deleted' });
      this.store.audit(actor, row.tenantId, 'custom-source.version.deleted', {
        versionId: row.id,
        sourceId: row.sourceId,
        freedBytes: row.files.reduce((n, f) => n + f.size, 0),
      });
    });
  }
  async removeVersion(tenantId, id, input, actor) {
    return this.exclusive(id, async () => {
      const body = z.object({ revision: sha }).strict().parse(input),
        row = this.upload(tenantId, id);
      await this.removalPath(row);
      this.store.transaction(() => {
        const preview = this.deletionPreview(tenantId, id);
        if (preview.revision !== body.revision)
          fail('Source version or references changed. Review deletion again.', 409);
        if (preview.blockers.length)
          fail('This version is still referenced. Remove its listed references first.', 409);
        this.store.remove('customSourceVersion', id);
        this.store.put('customUpload', { ...row, status: 'deleting' });
        this.store.audit(actor, tenantId, 'custom-source.version.deletion-requested', {
          versionId: id,
          revision: body.revision,
        });
      });
      try {
        await this.finishRemoval(row, actor);
        return { ok: true, pending: false };
      } catch (error) {
        this.store.audit(actor, tenantId, 'custom-source.version.cleanup-pending', {
          versionId: id,
          message: error.message,
        });
        return {
          ok: true,
          pending: true,
          message: 'Version removed from selection. File cleanup will retry automatically.',
        };
      }
    });
  }
  async cleanup() {
    for (const row of this.store.all('customUpload').filter((u) => !this.locks.has(u.id))) {
      if (row.status === 'deleting')
        await this.exclusive(row.id, () => this.finishRemoval(row)).catch(() => {});
      else if (row.status === 'staging' && this.now() - row.lastActivity > this.staleMs)
        await this.cancel(row.tenantId, row.id, 'scheduler');
    }
  }
}
export function registerCustomSources(scoped, { customSources }) {
  const check = (req) => {
    if (req.user.role === 'viewer') fail('Viewers cannot modify custom application sources', 403);
  };
  scoped.get('/custom-sources', (req, res) => res.json(customSources.view(req.tenant.id)));
  scoped.get('/custom-source-versions/:id/deletion-preview', (req, res) => {
    check(req);
    res.json(customSources.deletionPreview(req.tenant.id, req.params.id));
  });
  scoped.delete('/custom-source-versions/:id', async (req, res) => {
    check(req);
    res.json(
      await customSources.removeVersion(req.tenant.id, req.params.id, req.body, req.user.id),
    );
  });
  scoped.post('/custom-sources', (req, res) => {
    check(req);
    res.status(201).json(customSources.save(req.tenant.id, req.body, req.user.id));
  });
  scoped.put('/custom-sources/:id', (req, res) => {
    check(req);
    res.json(customSources.save(req.tenant.id, req.body, req.user.id, req.params.id));
  });
  scoped.post('/custom-sources/:id/uploads', async (req, res) => {
    check(req);
    res
      .status(201)
      .json(await customSources.begin(req.tenant.id, req.params.id, req.body, req.user.id));
  });
  scoped.get('/custom-uploads/:id', (req, res) =>
    res.json(customSources.upload(req.tenant.id, req.params.id)),
  );
  scoped.put(
    '/custom-uploads/:id/files/:index',
    express.raw({ type: 'application/octet-stream', limit: '1mb', inflate: false }),
    async (req, res) => {
      check(req);
      res.json(
        await customSources.chunk(
          req.tenant.id,
          req.params.id,
          Number(req.params.index),
          Number(req.headers['upload-offset']),
          req.body,
        ),
      );
    },
  );
  scoped.post('/custom-uploads/:id/commit', async (req, res) => {
    check(req);
    res.json(await customSources.commit(req.tenant.id, req.params.id, req.user.id));
  });
  scoped.delete('/custom-uploads/:id', async (req, res) => {
    check(req);
    res.json(await customSources.cancel(req.tenant.id, req.params.id, req.user.id));
  });
}
