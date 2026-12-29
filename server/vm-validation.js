import https from 'node:https';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { open, lstat, realpath } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { encrypt, decrypt } from './security.js';
import { hash, fileHash, recipeIdentity } from './reuse.js';
import { buildIdentity, evidenceArtifact } from './readiness.js';

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const name = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  vmid = z.number().int().min(100).max(999999999),
  sha = z.string().regex(/^[a-f0-9]{64}$/i);
const terminal = new Set(['completed', 'failed', 'cancelled']);
/** @type {['clean-install', 'upgrade', 'uninstall', 'repair', 'detection', 'update-absent', 'update-older', 'update-equal', 'update-newer', 'reboot']} */
export const vmScenarios = [
  'clean-install',
  'upgrade',
  'uninstall',
  'repair',
  'detection',
  'update-absent',
  'update-older',
  'update-equal',
  'update-newer',
  'reboot',
];
const configSchema = z
  .object({
    enabled: z.boolean().default(false),
    url: z
      .string()
      .url()
      .refine((v) => {
        const u = new URL(v);
        return (
          u.protocol === 'https:' &&
          !u.username &&
          !u.password &&
          u.pathname === '/' &&
          !u.search &&
          !u.hash
        );
      }, 'Use the HTTPS Proxmox origin only'),
    tokenId: z.string().regex(/^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+![A-Za-z0-9_.-]+$/),
    tokenSecret: z.string().min(8).max(500).regex(/^\S+$/).optional(),
    caPem: z.string().max(50000).default(''),
    allowedBridges: z.array(name).max(20).default([]),
    protectedVmIds: z.array(vmid).min(1).max(100),
    vmIdStart: vmid.default(900000),
    vmIdEnd: vmid.default(900999),
    timeoutMinutes: z.number().int().min(10).max(360).default(90),
    maxPayloadMiB: z.number().int().min(16).max(2048).default(512),
  })
  .strict()
  .superRefine((v, c) => {
    if (v.vmIdStart < 900000 || v.vmIdEnd < v.vmIdStart || v.vmIdEnd - v.vmIdStart > 10000)
      c.addIssue({
        code: 'custom',
        message:
          'Choose a dedicated disposable VM ID range beginning at 900000 or later (maximum 10,001 IDs).',
      });
  });
const templateSchema = z
  .object({
    node: name,
    vmid,
    displayName: z.string().trim().min(1).max(120),
    marker: z.string().uuid(),
    architecture: z.enum(['x64', 'arm64']),
    attestNoCredentials: z.literal(true),
    attestDisposable: z.literal(true),
  })
  .strict();
const runSchema = z
  .object({
    buildId: z.string().min(1),
    templateId: z.string().min(1),
    scenarios: z.array(z.enum(vmScenarios)).min(1).max(10),
    previousBuildId: z.string().optional(),
    newerBuildId: z.string().optional(),
    confirmDisposable: z.literal(true),
  })
  .strict()
  .superRefine((v, c) => {
    if (new Set(v.scenarios).size !== v.scenarios.length)
      c.addIssue({ code: 'custom', message: 'Choose unique scenarios' });
  });
const ps = (v) => "'" + String(v).replace(/['\u2018\u2019\u201a\u201b]/g, (q) => q + q) + "'";
const encoded = (script) => [
  'powershell.exe',
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
  '-EncodedCommand',
  Buffer.from(script, 'utf16le').toString('base64'),
];
const fingerprint = (c) =>
  hash(Object.fromEntries(Object.entries(c).filter(([k]) => !['digest', 'lock'].includes(k))));
const safeRelative = (value) => {
  if (
    typeof value !== 'string' ||
    !value ||
    /[<>:"\\|?*\x00-\x1f]/.test(value) ||
    value
      .split('/')
      .some(
        (p) =>
          !p ||
          p === '.' ||
          p === '..' ||
          /[. ]$/.test(p) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      )
  )
    fail('Unsafe source manifest path');
  return value;
};

export class ProxmoxValidationClient {
  constructor(config, secret) {
    this.config = config;
    this.secret = secret;
    this.simulated = false;
  }
  request(path, method = 'GET', body) {
    if (!/^\/(nodes|cluster)\//.test(path)) fail('Unexpected Proxmox API path');
    const url = new URL('/api2/json' + path, this.config.url);
    if (method === 'DELETE' && body !== undefined)
      for (const [key, value] of Object.entries(body)) url.searchParams.set(key, String(value));
    const payload =
      body === undefined || method === 'DELETE' ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const request = https.request(
        url,
        {
          method,
          ca: this.config.caPem || undefined,
          rejectUnauthorized: true,
          timeout: 30000,
          headers: {
            Authorization: `PVEAPIToken=${this.config.tokenId}=${this.secret}`,
            'Content-Type': 'application/json',
            ...(payload ? { 'Content-Length': payload.length } : {}),
          },
        },
        (response) => {
          const chunks = [];
          let length = 0;
          response.on('data', (chunk) => {
            length += chunk.length;
            if (length > 20 * 1024 * 1024) {
              request.destroy(Error('Proxmox response exceeded the limit'));
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () => {
            if (response.statusCode < 200 || response.statusCode >= 300)
              return reject(
                Object.assign(
                  Error(
                    'Proxmox API request failed (' +
                      response.statusCode +
                      '). Check lab permissions and connectivity.',
                  ),
                  { status: response.statusCode },
                ),
              );
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')).data);
            } catch {
              reject(Error('Proxmox returned invalid JSON'));
            }
          });
        },
      );
      request.on('timeout', () => request.destroy(Error('Proxmox API timeout')));
      request.on('error', () => reject(Error('Proxmox TLS or network connection failed')));
      if (payload) request.write(payload);
      request.end();
    });
  }
}

const buildCandidateQuery = z
  .object({
    recipeId: z.string().min(1).max(200).optional(),
    buildId: z.string().min(1).max(200).optional(),
    purpose: z.enum(['current', 'previous', 'newer']).default('current'),
  })
  .strict();
const buildCandidateLimit = 200;
const buildCandidateScanLimit = 3 * buildCandidateLimit;
const numericVmVersion = /^\d+(\.\d+){1,3}$/;
function compareVmVersions(left, right) {
  if (!numericVmVersion.test(left) || !numericVmVersion.test(right))
    fail('VM comparison scenarios require numeric versions');
  const a = left.split('.').map(Number),
    b = right.split('.').map(Number);
  for (let i = 0; i < 4; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  return 0;
}

function matchesVmComparison(recipe, version, selectedIdentity, selectedVersion, direction) {
  if (typeof recipe !== 'string' || typeof version !== 'string' || !numericVmVersion.test(version))
    return 0;
  return Number(
    compareVmVersions(version, selectedVersion) * direction > 0 &&
      recipeIdentity(JSON.parse(recipe)) === selectedIdentity,
  );
}

export class VmValidation {
  constructor(store, readiness, root, dataDir, key, options = {}) {
    this.store = store;
    this.readiness = readiness;
    this.root = root;
    this.dataDir = dataDir;
    this.key = key;
    this.options = options;
    this.running = false;
    this.chunkBytes = 40000;
    this.transferTickMs = options.transferTickMs || 8000;
    this.now = options.now || store.now;
    this.store.db.function('flytimp_vm_comparison', { deterministic: true }, matchesVmComparison);
  }
  rawConfig() {
    return this.store.get('vmValidationConfig', 'proxmox');
  }
  configView() {
    const c = this.rawConfig();
    if (!c) return { configured: false, enabled: false, templates: [] };
    const { secretEncrypted, ...publicConfig } = c;
    return {
      ...publicConfig,
      configured: true,
      hasToken: !!secretEncrypted,
      templates: this.store.all('vmValidationTemplate'),
    };
  }
  async configure(input, actor) {
    if (this.store.all('vmValidationRun').some((r) => !terminal.has(r.status)))
      fail('Finish or clean up active VM validation runs before changing the lab connection.');
    const parsed = configSchema.parse(input),
      old = this.rawConfig(),
      { tokenSecret, ...config } = parsed;
    if (!tokenSecret && !old?.secretEncrypted) fail('Supply a dedicated Proxmox API token', 400);
    if (config.protectedVmIds.some((id) => id >= config.vmIdStart && id <= config.vmIdEnd))
      fail('Disposable range overlaps a protected VM');
    const saved = this.store.put('vmValidationConfig', {
      ...config,
      id: 'proxmox',
      revision: (old?.revision || 0) + 1,
      secretEncrypted: tokenSecret ? encrypt(tokenSecret, this.key) : old.secretEncrypted,
    });
    this.store.audit(actor, '', 'vm.validation.configured', {
      enabled: saved.enabled,
      revision: saved.revision,
    });
    return this.configView();
  }
  client() {
    const c = this.rawConfig();
    if (!c) fail('Configure the disposable Proxmox lab first');
    return (
      this.options.transport || new ProxmoxValidationClient(c, decrypt(c.secretEncrypted, this.key))
    );
  }
  async templateCheck(template, client = this.client()) {
    const c = this.rawConfig();
    if (
      c.protectedVmIds.includes(template.vmid) ||
      (template.vmid >= c.vmIdStart && template.vmid <= c.vmIdEnd)
    )
      fail('A protected or disposable-run VM cannot be a template');
    const config = await client.request(`/nodes/${template.node}/qemu/${template.vmid}/config`),
      status = await client.request(`/nodes/${template.node}/qemu/${template.vmid}/status/current`);
    if (
      Number(config.template) !== 1 ||
      status.status !== 'stopped' ||
      !String(config.name || '').startsWith('factory-validation-template-') ||
      !String(config.tags || '')
        .split(';')
        .includes('factory-disposable-template')
    )
      fail('Register only stopped, marked disposable lab templates');
    if (!config.agent || String(config.agent).startsWith('0'))
      fail('The template must enable QEMU Guest Agent');
    if (
      Object.keys(config).some((k) =>
        /^(hostpci|usb|virtiofs|args|hookscript|cicustom|sshkeys)/.test(k),
      )
    )
      fail('Template passthrough, custom host hooks and injected credentials are not permitted');
    for (const [key, value] of Object.entries(config).filter(([k]) => /^net\d+$/.test(k))) {
      const bridge = String(value).match(/(?:^|,)bridge=([^,]+)/)?.[1];
      if (!bridge || !c.allowedBridges.includes(bridge))
        fail('Template has a network outside the registered isolated bridge allowlist');
      const network = await client.request(`/nodes/${template.node}/network/${bridge}`);
      if (
        network.type !== 'bridge' ||
        String(network.bridge_ports || '').trim() ||
        network.gateway ||
        network.gateway6 ||
        network.cidr ||
        network.address
      )
        fail('Allowed lab bridges must have no physical ports, host address or gateway');
    }
    return config;
  }
  async registerTemplate(input, actor) {
    const revision = this.rawConfig()?.revision,
      value = templateSchema.parse(input),
      config = await this.templateCheck(value);
    if (this.rawConfig()?.revision !== revision)
      fail('Lab connection changed during template verification');
    const saved = this.store.put('vmValidationTemplate', {
      ...value,
      id: value.node + ':' + value.vmid,
      configFingerprint: fingerprint(config),
      connectionRevision: this.rawConfig().revision,
      verifiedAt: new Date(this.now()).toISOString(),
      actor,
    });
    this.store.audit(actor, '', 'vm.validation.template.registered', { templateId: saved.id });
    return saved;
  }
  view(tenantId) {
    return {
      configured: !!this.rawConfig(),
      enabled: !!this.rawConfig()?.enabled,
      templates: this.store.all('vmValidationTemplate').map(({ marker, ...t }) => t),
      scenarios: vmScenarios,
      runs: this.store.all('vmValidationRun', tenantId).map((r) => this.publicRun(r)),
    };
  }
  buildCandidates(tenant, input) {
    const { recipeId, buildId, purpose } = buildCandidateQuery.parse(input);
    const reference = buildId ? this.build(tenant.id, buildId) : null;
    if (purpose !== 'current' && !reference) fail('Select the exact build first', 400);
    if (recipeId && !this.store.get('recipe', recipeId, tenant.id))
      fail('Deployment profile not found in this customer', 404);
    if (recipeId && reference && recipeId !== reference.recipeId)
      fail('The exact build belongs to a different deployment profile', 400);
    const profile = recipeId || reference?.recipeId;
    const comparison = [];
    if (purpose !== 'current') {
      const selectedVersion = reference.release?.version;
      if (
        !reference.recipe ||
        typeof selectedVersion !== 'string' ||
        !numericVmVersion.test(selectedVersion)
      )
        return { builds: [] };
      comparison.push(
        recipeIdentity(reference.recipe),
        selectedVersion,
        purpose === 'newer' ? 1 : -1,
      );
    }
    // Apply comparison filters to metadata before loading bounded build snapshots.
    const rows = this.store.db
      .prepare(
        `SELECT r.id,r.body FROM record_overviews v JOIN records r ON r.kind=v.kind AND r.id=v.id
       WHERE v.kind='build' AND v.tenant=?
       AND coalesce(json_extract(v.body,'$.artifactsDeletedAt'),'')=''
       AND json_array_length(v.body,'$.sourceManifest')>0
       AND coalesce(json_extract(v.body,'$.release.version'),'')!=''
       ${profile ? "AND json_extract(v.body,'$.recipeId')=?" : ''}
       ${
         comparison.length
           ? `AND json_type(v.body,'$.recipe')='object'
       AND flytimp_vm_comparison(json_extract(v.body,'$.recipe'),
         json_extract(v.body,'$.release.version'), ?, ?, ?) = 1`
           : ''
       }
       ORDER BY v.position DESC LIMIT ?`,
      )
      .iterate(tenant.id, ...(profile ? [profile] : []), ...comparison, buildCandidateScanLimit);
    const builds = [];
    for (const row of rows) {
      const build = this.store.decode('build', row, tenant.id);
      if (!buildIdentity(build)) continue;
      builds.push({
        id: build.id,
        recipeId: build.recipeId,
        name: build.recipe?.name || build.recipeId,
        version: build.release?.version,
        architecture: build.release?.architecture,
        createdAt: build.createdAt,
      });
      if (builds.length === buildCandidateLimit) break;
    }
    return { builds };
  }
  publicRun(run) {
    const { nonce, manifest, transfer, files, template, ...value } = run;
    const { marker, ...publicTemplate } = template;
    return {
      ...value,
      template: publicTemplate,
      scenarios: run.scenarios.map(({ ownerMarker, directory, parts, ...scenario }) => scenario),
    };
  }
  build(tenantId, id) {
    const b = this.store.get('build', id, tenantId);
    if (!b) fail('Build not found in this customer', 404);
    return b;
  }
  async files(build, prefix) {
    if (
      !buildIdentity(build) ||
      !(await evidenceArtifact(build)) ||
      !Array.isArray(build.sourceManifest) ||
      !build.sourceManifest.length
    )
      fail('Rebuild with an intact source manifest before automated VM testing');
    const entries = [],
      seen = new Set(),
      sourceRoot = await realpath(build.sourcePath);
    for (const item of build.sourceManifest) {
      safeRelative(item.path);
      if (
        seen.has(item.path.toLowerCase()) ||
        !Number.isSafeInteger(item.bytes) ||
        item.bytes < 0 ||
        !sha.safeParse(item.sha256).success
      )
        fail('Invalid or duplicate source manifest entry');
      seen.add(item.path.toLowerCase());
      const path = resolve(build.sourcePath, item.path),
        rel = relative(resolve(build.sourcePath), path),
        stat = await lstat(path),
        actual = relative(sourceRoot, await realpath(path));
      if (isAbsolute(actual) || actual.startsWith('..'))
        fail('Source payload escaped its build directory');
      if (
        isAbsolute(rel) ||
        rel.startsWith('..') ||
        stat.isSymbolicLink() ||
        !stat.isFile() ||
        stat.size !== item.bytes ||
        (await fileHash(path)) !== item.sha256.toUpperCase()
      )
        fail('Source payload integrity failed');
      entries.push({
        path: prefix + '/Source/' + item.path,
        sourcePath: path,
        sha256: item.sha256,
        bytes: item.bytes,
      });
    }
    for (const script of build.generatedScripts) {
      const source = build.sourceManifest.find((f) => f.path === script.path);
      if (!source || source.sha256.toUpperCase() !== script.sha256.toUpperCase())
        fail('Source manifest does not match generated script provenance');
    }
    for (const [key, target, hashKey] of [
      ['detectionPath', 'Detect.ps1', 'detectionSha256'],
      ['requirementPath', 'Require.ps1', 'requirementSha256'],
    ]) {
      const stat = await lstat(build[key]);
      entries.push({
        path: prefix + '/' + target,
        sourcePath: build[key],
        sha256: build[hashKey],
        bytes: stat.size,
      });
    }
    return entries;
  }
  async requestRun(tenant, input, actor) {
    const data = runSchema.parse(input),
      config = this.rawConfig(),
      template = this.store.get('vmValidationTemplate', data.templateId);
    if (!config?.enabled) fail('Enable the registered disposable lab before requesting a run');
    if (!template || template.connectionRevision !== config.revision)
      fail('Register and verify the disposable template for the current connection');
    if (this.store.all('vmValidationRun').some((r) => !terminal.has(r.status)))
      fail('One disposable VM validation run can be active at a time');
    const build = this.build(tenant.id, data.buildId),
      identity = buildIdentity(build);
    if (this.readiness.status(build).invalidation.length)
      fail('Rebuild changed package inputs before automated validation');
    if (identity?.architecture === 'arm64' && template.architecture !== 'arm64')
      fail('ARM64 evidence requires a native ARM64 Windows guest');
    if (data.scenarios.includes('repair') && !build.recipe.repairScript && !build.repairSupported)
      fail('This recipe does not declare a tested repair command');
    const neededPrevious = data.scenarios.some((s) => ['upgrade', 'update-older'].includes(s)),
      neededNewer = data.scenarios.includes('update-newer');
    if ((neededPrevious && !data.previousBuildId) || (neededNewer && !data.newerBuildId))
      fail('Supply exact previous/newer builds for the selected scenarios');
    const previous = data.previousBuildId ? this.build(tenant.id, data.previousBuildId) : null,
      newer = data.newerBuildId ? this.build(tenant.id, data.newerBuildId) : null;
    for (const [candidate, label] of [
      [previous, 'previous'],
      [newer, 'newer'],
    ])
      if (
        candidate &&
        (recipeIdentity(candidate.recipe) !== recipeIdentity(build.recipe) ||
          (label === 'previous' &&
            compareVmVersions(candidate.release.version, build.release.version) >= 0) ||
          (label === 'newer' &&
            compareVmVersions(candidate.release.version, build.release.version) <= 0))
      )
        fail(
          'Comparison builds must be the same application variant and have the required version ordering',
        );
    const files = [
        ...(await this.files(build, 'current')),
        ...(previous ? await this.files(previous, 'previous') : []),
        ...(newer ? await this.files(newer, 'newer') : []),
      ],
      runner = join(this.root, 'powershell', 'Invoke-VMValidation.ps1'),
      runnerStat = await lstat(runner);
    files.push({
      path: 'Invoke-VMValidation.ps1',
      sourcePath: runner,
      bytes: runnerStat.size,
      sha256: await fileHash(runner),
    });
    if (files.reduce((n, f) => n + f.bytes, 0) > config.maxPayloadMiB * 1024 * 1024)
      fail('Validation payload exceeds the configured lab transfer limit');
    const fresh = await this.templateCheck(template);
    if (fingerprint(fresh) !== template.configFingerprint)
      fail('Template changed after registration; verify it again');
    if (
      this.rawConfig()?.revision !== config.revision ||
      this.store.all('vmValidationRun').some((r) => !terminal.has(r.status))
    )
      fail('Lab state changed while preparing validation; review and retry');
    if ((this.store.get('tenant', tenant.id)?.directoryId || null) !== (tenant.directoryId || null))
      fail('Customer directory changed while preparing validation');
    for (const candidate of [previous, newer].filter(Boolean))
      if (
        buildIdentity(this.build(tenant.id, candidate.id))?.digest !==
        buildIdentity(candidate)?.digest
      )
        fail('Comparison build changed while preparing validation');
    if (
      buildIdentity(this.build(tenant.id, build.id))?.digest !== identity.digest ||
      this.readiness.status(this.build(tenant.id, build.id)).invalidation.length
    )
      fail('Build inputs changed while preparing validation');
    const id = randomUUID(),
      definitions = {
        schemaVersion: 1,
        scenarios: data.scenarios,
        current: identity.digest,
        previous: previous ? buildIdentity(previous).digest : null,
        newer: newer ? buildIdentity(newer).digest : null,
        runnerSha256: files.at(-1).sha256,
        payload: files.map(({ sourcePath, ...f }) => f),
        architecture: template.architecture,
      };
    const run = this.store.put('vmValidationRun', {
      id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId || null,
      buildId: build.id,
      previousBuildId: previous?.id,
      newerBuildId: newer?.id,
      identityDigest: identity.digest,
      definitionDigest: hash(definitions),
      definitions,
      template,
      connectionRevision: config.revision,
      simulated: !!this.options.transport,
      nonce: randomUUID(),
      status: 'queued',
      createdAt: new Date(this.now()).toISOString(),
      deadlineAt: this.now() + config.timeoutMinutes * 60000,
      timeoutMs: config.timeoutMinutes * 60000,
      actor,
      files,
      scenarioIndex: 0,
      scenarios: data.scenarios.map((s) => ({ scenario: s, status: 'queued', phase: 'allocate' })),
      probe: {
        detectionPath: build.recipe.detectionPath,
        detectionFile: build.recipe.detectionFile,
        msi: build.msi,
        architectureEvidence: build.architectureEvidence,
      },
      expectedVersion: build.release.version,
      logPath: build.settings.logPath,
    });
    this.store.put('validationRun', {
      id,
      tenantId: tenant.id,
      buildId: build.id,
      identityDigest: identity.digest,
      actor,
      status: 'running',
      createdAt: run.createdAt,
      runner: 'proxmox',
    });
    this.store.audit(actor, tenant.id, 'vm.validation.requested', {
      runId: id,
      buildId: build.id,
      scenarios: data.scenarios,
      simulated: run.simulated,
    });
    return this.publicRun(run);
  }
  save(run, patch = {}) {
    return this.store.put('vmValidationRun', {
      ...this.store.get('vmValidationRun', run.id, run.tenantId),
      ...patch,
    });
  }
  scenario(run, patch) {
    run = this.store.get('vmValidationRun', run.id, run.tenantId);
    const values = [...run.scenarios];
    values[run.scenarioIndex] = { ...values[run.scenarioIndex], ...patch };
    return this.save(run, { scenarios: values });
  }
  cancel(tenant, id, actor) {
    const run = this.store.get('vmValidationRun', id, tenant.id);
    if (!run) fail('Validation run not found', 404);
    if (terminal.has(run.status)) return this.publicRun(run);
    this.store.audit(actor, tenant.id, 'vm.validation.cancelled', { runId: id });
    return this.publicRun(
      this.save(run, { cancelRequested: true, status: 'cleaning', error: 'Cancelled by operator' }),
    );
  }
  assertLive(run) {
    const current = this.store.get('vmValidationRun', run.id, run.tenantId);
    if (
      !current ||
      current.cancelRequested ||
      ['cleaning', 'cleanup-blocked', 'completed', 'failed', 'cancelled'].includes(current.status)
    )
      fail('Validation cancelled or stopped before guest operation');
    if ((this.store.get('tenant', run.tenantId)?.directoryId || null) !== run.directoryId)
      fail('Customer directory changed during validation');
    if (this.now() > current.deadlineAt) fail('Validation timed out');
    return current;
  }
  async owned(run) {
    const step = run.scenarios[run.scenarioIndex],
      config = this.rawConfig();
    if (
      !step.vmid ||
      step.vmid === run.template.vmid ||
      config.protectedVmIds.includes(step.vmid) ||
      step.vmid < config.vmIdStart ||
      step.vmid > config.vmIdEnd
    )
      fail('Cleanup target is not a registered disposable clone');
    const c = await this.client().request(`/nodes/${run.template.node}/qemu/${step.vmid}/config`);
    if (c.name !== step.name || c.description !== step.ownerMarker || Number(c.template) === 1)
      fail('Disposable clone ownership could not be verified; no guest command or deletion issued');
    return c;
  }
  async guest(run, path, method = 'GET', body) {
    this.assertLive(run);
    await this.owned(run);
    this.assertLive(run);
    const s = run.scenarios[run.scenarioIndex];
    return this.client().request(
      `/nodes/${run.template.node}/qemu/${s.vmid}/agent/${path}`,
      method,
      body,
    );
  }
  async exec(run, script) {
    return this.guest(run, 'exec', 'POST', { command: encoded(script) });
  }
  async cleanup(run) {
    const s = run.scenarios[run.scenarioIndex];
    if (!s.vmid) return this.finishScenario(run);
    for (const taskId of [s.cloneTask, s.deleteTask].filter(Boolean)) {
      const task = await this.client().request(
        `/nodes/${run.template.node}/tasks/${encodeURIComponent(taskId)}/status`,
      );
      if (task.status !== 'stopped') return this.save(run, { status: 'cleaning' });
    }
    let c;
    try {
      c = await this.owned(run);
    } catch (error) {
      if (
        [404, 500].includes(error.status) &&
        !(await this.client().request('/cluster/resources?type=vm')).some(
          (v) => Number(v.vmid) === s.vmid,
        )
      ) {
        if (s.phase === 'cloning' && s.cloneRequested && !s.cloneTask && !s.cloneOwnershipConfirmed)
          return this.save(run, {
            status: 'cleanup-blocked',
            error:
              'Clone response was lost and ownership is not yet visible. Check the Proxmox task before retrying cleanup.',
          });
        return this.finishScenario(run);
      }
      return this.save(run, { status: 'cleanup-blocked', error: error.message });
    }
    run = this.scenario(run, { cloneOwnershipConfirmed: true });
    const base = `/nodes/${run.template.node}/qemu/${s.vmid}`,
      client = this.client();
    if (c.lock) return this.save(run, { status: 'cleaning' });
    const state = await client.request(base + '/status/current');
    if (state.status !== 'stopped') {
      await this.owned(run);
      await client.request(base + '/status/stop', 'POST', {});
      return this.save(run, { status: 'cleaning' });
    }
    await this.owned(run);
    const task = await client.request(base, 'DELETE', {
      purge: 1,
      'destroy-unreferenced-disks': 1,
    });
    run = this.scenario(run, { deleteTask: task });
    return this.save(run, { status: 'cleaning' });
  }
  finishScenario(run) {
    run = this.store.get('vmValidationRun', run.id, run.tenantId);
    run = this.scenario(run, {
      cleanedAt: new Date(this.now()).toISOString(),
      status: run.cancelRequested
        ? 'cancelled'
        : run.scenarios[run.scenarioIndex].result || 'blocked',
    });
    const next = run.scenarioIndex + 1;
    if (run.cancelRequested || run.error || next >= run.scenarios.length) {
      const status = run.cancelRequested ? 'cancelled' : run.error ? 'failed' : 'completed';
      this.store.put('validationRun', {
        ...this.store.get('validationRun', run.id, run.tenantId),
        status,
        finishedAt: new Date(this.now()).toISOString(),
      });
      return this.save(run, { status, finishedAt: new Date(this.now()).toISOString() });
    }
    return this.save(run, {
      scenarioIndex: next,
      status: 'queued',
      deadlineAt: this.now() + (run.timeoutMs || this.rawConfig().timeoutMinutes * 60000),
    });
  }
  async advance(run) {
    if (this.rawConfig()?.revision !== run.connectionRevision)
      fail('Lab connection changed during a validation run');
    let step = run.scenarios[run.scenarioIndex];
    if (run.status === 'cleaning' || run.cancelRequested || this.now() > run.deadlineAt) {
      if (this.now() > run.deadlineAt && !run.error)
        run = this.save(run, { error: 'Validation timed out', status: 'cleaning' });
      return this.cleanup(run);
    }
    if (run.status === 'cleanup-blocked') return;
    const client = this.client(),
      base = (id) => `/nodes/${run.template.node}/qemu/${id}`;
    if (step.phase === 'allocate') {
      const list = await client.request('/cluster/resources?type=vm');
      this.assertLive(run);
      const c = this.rawConfig(),
        used = new Set(list.map((v) => Number(v.vmid)));
      let id = c.vmIdStart;
      while (used.has(id) && id <= c.vmIdEnd) id++;
      if (id > c.vmIdEnd) fail('No free VM ID in the disposable range');
      const name = 'factory-validation-' + run.id.slice(0, 8) + '-' + run.scenarioIndex,
        ownerMarker =
          'PackageFactoryDisposable:' + run.id + ':' + run.nonce + ':' + run.scenarioIndex;
      run = this.scenario(run, {
        vmid: id,
        name,
        ownerMarker,
        phase: 'cloning',
        status: 'running',
      });
      this.save(run, { status: 'running' });
      const templateConfig = await this.templateCheck(run.template);
      if (fingerprint(templateConfig) !== run.template.configFingerprint)
        fail('Template changed after registration');
      this.assertLive(run);
      run = this.scenario(run, { cloneRequested: true });
      const task = await client.request(base(run.template.vmid) + '/clone', 'POST', {
        newid: id,
        name,
        description: ownerMarker,
        full: 1,
      });
      this.scenario(run, { cloneTask: task });
      return;
    }
    if (step.phase === 'cloning') {
      if (step.cloneTask) {
        const task = await client.request(
          `/nodes/${run.template.node}/tasks/${encodeURIComponent(step.cloneTask)}/status`,
        );
        if (task.status !== 'stopped') return;
        if (task.exitstatus !== 'OK') fail('Disposable clone task failed');
      }
      let c;
      try {
        c = await this.owned(run);
      } catch (error) {
        if (error.status === 404) return;
        throw error;
      }
      if (c.lock) return;
      this.assertLive(run);
      const remove = Object.keys(c).filter((k) => /^net\d+$/.test(k));
      await client.request(base(step.vmid) + '/config', 'PUT', {
        digest: c.digest,
        ...(remove.length ? { delete: remove.join(',') } : {}),
        onboot: 0,
      });
      this.assertLive(run);
      run = this.scenario(run, { phase: 'booting' });
      await this.owned(run);
      this.assertLive(run);
      await client.request(base(step.vmid) + '/status/start', 'POST', {});
      return;
    }
    if (step.phase === 'booting') {
      await this.guest(run, 'ping', 'POST', {});
      const c = await this.owned(run);
      if (Object.keys(c).some((k) => /^net\d+$/.test(k)))
        fail('Disposable guest still has a network interface');
      const dir = 'C:\\ProgramData\\PackageFactoryValidation\\' + run.id + '-' + run.scenarioIndex;
      const script = `$ErrorActionPreference='Stop';$m=Get-Content -LiteralPath 'C:\\ProgramData\\PackageFactoryLab\\template.json' -Raw|ConvertFrom-Json;if($m.marker -ne ${ps(run.template.marker)}){throw 'Template marker differs'};$cs=Get-CimInstance Win32_ComputerSystem;if($cs.PartOfDomain){throw 'Domain joined guests are prohibited'};if([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne 'S-1-5-18'){throw 'Guest agent must run as SYSTEM'};if((dsregcmd.exe /status|Out-String) -match 'AzureAdJoined\\s*:\\s*YES'){throw 'Entra joined guests are prohibited'};New-Item -ItemType Directory -Path ${ps(dir)} -Force|Out-Null;@{marker=$m.marker;systemSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;computerName=$env:COMPUTERNAME;osArchitecture=$env:PROCESSOR_ARCHITECTURE;osBuild=[Environment]::OSVersion.Version.ToString()}|ConvertTo-Json -Compress`;
      run = this.scenario(run, { phase: 'attesting', directory: dir });
      const process = await this.exec(run, script);
      this.scenario(run, { pid: process.pid });
      return;
    }
    if (step.phase === 'attesting') {
      if (!step.pid)
        fail('Attestation response was lost; discard this clone and request another run');
      const response = await this.guest(run, 'exec-status?pid=' + step.pid);
      if (!response.exited) return;
      if (response.exitcode !== 0) fail('Guest isolation attestation failed');
      let environment;
      try {
        environment = JSON.parse(response['out-data']);
      } catch {
        fail('Guest attestation did not return structured evidence');
      }
      if (environment.marker !== run.template.marker || environment.systemSid !== 'S-1-5-18')
        fail('Guest identity attestation failed');
      const arch =
        String(environment.osArchitecture).toLowerCase() === 'arm64'
          ? 'arm64'
          : String(environment.osArchitecture).toLowerCase() === 'amd64'
            ? 'x64'
            : 'unknown';
      if (arch !== run.template.architecture)
        fail('Guest architecture differs from registered template');
      this.scenario(run, {
        phase: 'transferring',
        environment: { ...environment, osArchitecture: arch },
        fileIndex: 0,
        chunkIndex: 0,
        parts: [],
      });
      return;
    }
    if (step.phase === 'transferring') {
      let fileIndex = step.fileIndex,
        chunkIndex = step.chunkIndex,
        started = this.now();
      for (
        let count = 0;
        fileIndex < run.files.length && (count === 0 || this.now() - started < this.transferTickMs);
        count++
      ) {
        const file = run.files[fileIndex];
        if (chunkIndex === 0 && (await fileHash(file.sourcePath)) !== file.sha256.toUpperCase())
          fail('Source payload changed during transfer');
        const position = chunkIndex * this.chunkBytes,
          handle = await open(file.sourcePath, 'r');
        let buffer;
        try {
          buffer = Buffer.alloc(Math.min(this.chunkBytes, file.bytes - position));
          await handle.read(buffer, 0, buffer.length, position);
        } finally {
          await handle.close();
        }
        const part = `part-${fileIndex}-${chunkIndex}`;
        await this.guest(run, 'file-write', 'POST', {
          file: step.directory + '\\' + part,
          content: buffer.toString('base64'),
          encode: 0,
        });
        chunkIndex++;
        if (chunkIndex * this.chunkBytes >= file.bytes) {
          fileIndex++;
          chunkIndex = 0;
        }
        run = this.scenario(run, { fileIndex, chunkIndex });
      }
      if (fileIndex >= run.files.length) {
        const manifest = {
            schemaVersion: 1,
            runId: run.id,
            scenario: step.scenario,
            identityDigest: run.identityDigest,
            definitionDigest: run.definitionDigest,
            nonce: run.nonce,
            templateMarker: run.template.marker,
            expectedArchitecture: run.template.architecture,
            expectedVersion: run.expectedVersion,
            probe: run.probe,
            logPath: run.logPath,
            files: run.files.map(({ sourcePath, ...f }, index) => ({
              ...f,
              fileIndex: index,
              chunkCount: Math.max(1, Math.ceil(f.bytes / this.chunkBytes)),
            })),
          },
          text = JSON.stringify(manifest);
        const manifestBytes = Buffer.from(text, 'utf8');
        if (manifestBytes.length > 4 * 1024 * 1024)
          fail('Payload manifest exceeds the 4 MiB limit');
        const manifestChunks = Math.max(1, Math.ceil(manifestBytes.length / this.chunkBytes));
        for (let chunk = 0; chunk < manifestChunks; chunk++)
          await this.guest(run, 'file-write', 'POST', {
            file: step.directory + '\\manifest-part-' + chunk,
            content: manifestBytes
              .subarray(chunk * this.chunkBytes, (chunk + 1) * this.chunkBytes)
              .toString('base64'),
            encode: 0,
          });
        run = this.scenario(run, { phase: 'assembling' });
        const command = `$ErrorActionPreference='Stop';$root=${ps(step.directory)};$out=[IO.File]::Create((Join-Path $root 'manifest.json'));try{for($chunk=0;$chunk -lt ${manifestChunks};$chunk++){$bytes=[IO.File]::ReadAllBytes((Join-Path $root ('manifest-part-'+$chunk)));$out.Write($bytes,0,$bytes.Length)}}finally{$out.Dispose()};$manifest=Get-Content -LiteralPath (Join-Path $root 'manifest.json') -Raw|ConvertFrom-Json;foreach($file in $manifest.files){$target=[IO.Path]::GetFullPath((Join-Path $root $file.path));if(-not $target.StartsWith($root+'\\',[StringComparison]::OrdinalIgnoreCase)){throw 'Invalid manifest path'};New-Item -ItemType Directory -Path (Split-Path $target) -Force|Out-Null;$out=[IO.File]::Create($target);try{for($chunk=0;$chunk -lt $file.chunkCount;$chunk++){$part='part-'+$file.fileIndex+'-'+$chunk;$bytes=[IO.File]::ReadAllBytes((Join-Path $root $part));$out.Write($bytes,0,$bytes.Length)}}finally{$out.Dispose()};if((Get-FileHash -LiteralPath $target).Hash -ne $file.sha256){throw 'Transferred payload hash mismatch'}}`;
        const process = await this.exec(run, command);
        this.scenario(run, { pid: process.pid });
      }
      return;
    }
    if (step.phase === 'assembling') {
      if (!step.pid) fail('Assembly response was lost');
      const response = await this.guest(run, 'exec-status?pid=' + step.pid);
      if (!response.exited) return;
      if (response.exitcode !== 0) fail('Guest payload assembly failed');
      run = this.scenario(run, { phase: 'executing', pid: null });
      const process = await this.guest(run, 'exec', 'POST', {
        command: [
          'powershell.exe',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          step.directory + '\\Invoke-VMValidation.ps1',
          '-ManifestPath',
          step.directory + '\\manifest.json',
        ],
      });
      this.scenario(run, { pid: process.pid });
      return;
    }
    if (step.phase === 'executing') {
      if (step.pid) {
        const response = await this.guest(run, 'exec-status?pid=' + step.pid);
        if (!response.exited) return;
        if (response.exitcode !== 0) fail('Guest validation runner did not exit successfully');
      }
      const file = await this.guest(
          run,
          'file-read?file=' + encodeURIComponent(step.directory + '\\result.json'),
        ),
        text = file['content'];
      if (file.truncated) fail('Guest evidence was truncated');
      this.assertLive(run);
      const result = JSON.parse(text);
      if (
        result.identityDigest !== run.identityDigest ||
        result.definitionDigest !== run.definitionDigest ||
        result.nonce !== run.nonce ||
        result.scenario !== step.scenario
      )
        fail('Guest result does not match this exact validation request');
      if (result.rebootRequested) {
        if ((step.reboots || 0) >= 2) fail('Guest exceeded the reboot limit');
        run = this.scenario(run, {
          phase: 'rebooting',
          reboots: (step.reboots || 0) + 1,
          pid: null,
        });
        await this.owned(run);
        this.assertLive(run);
        const rebootTask = await client.request(base(step.vmid) + '/status/reboot', 'POST', {});
        this.scenario(run, { rebootTask });
        return;
      }
      await this.readiness.attachVmResult(this.build(run.tenantId, run.buildId), run, result);
      this.scenario(run, { result: result.result, report: result, phase: 'cleanup' });
      this.save(run, { status: 'cleaning' });
      return;
    }
    if (step.phase === 'rebooting') {
      if (step.rebootTask) {
        const task = await client.request(
          `/nodes/${run.template.node}/tasks/${encodeURIComponent(step.rebootTask)}/status`,
        );
        if (task.status !== 'stopped') return;
        if (task.exitstatus !== 'OK') fail('Disposable reboot task failed');
      }
      await this.guest(run, 'ping', 'POST', {});
      run = this.scenario(run, { phase: 'executing', pid: null });
      const process = await this.guest(run, 'exec', 'POST', {
        command: [
          'powershell.exe',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          step.directory + '\\Invoke-VMValidation.ps1',
          '-ManifestPath',
          step.directory + '\\manifest.json',
          '-ResumeAfterReboot',
        ],
      });
      this.scenario(run, { pid: process.pid });
      return;
    }
  }
  async tick() {
    if (this.running) return;
    const run = this.store
      .all('vmValidationRun')
      .find((r) => !terminal.has(r.status) && r.status !== 'cleanup-blocked');
    if (!run) return;
    this.running = true;
    try {
      await this.advance(run);
    } catch (error) {
      const current = this.store.get('vmValidationRun', run.id, run.tenantId),
        step = current.scenarios[current.scenarioIndex];
      if (
        ['booting', 'rebooting'].includes(step.phase) &&
        this.now() < current.deadlineAt &&
        !current.cancelRequested
      ) {
        this.save(current, { lastTransientError: error.message });
      } else {
        const cleanupErrors = current.status === 'cleaning' ? (current.cleanupErrors || 0) + 1 : 0;
        this.save(current, {
          status: cleanupErrors >= 20 ? 'cleanup-blocked' : 'cleaning',
          cleanupErrors,
          error: error.message,
        });
      }
    } finally {
      this.running = false;
    }
  }
  retryCleanup(tenant, id, actor) {
    const run = this.store.get('vmValidationRun', id, tenant.id);
    if (!run || run.status !== 'cleanup-blocked') fail('No blocked cleanup found');
    this.store.audit(actor, tenant.id, 'vm.validation.cleanup.retried', { runId: id });
    return this.publicRun(this.save(run, { status: 'cleaning' }));
  }
  recover() {
    for (const run of this.store.all('vmValidationRun').filter((r) => !terminal.has(r.status)))
      this.save(run, {
        status: 'cleaning',
        error:
          'Service restarted; interrupted disposable run is being cleaned up. Request a fresh validation run.',
      });
  }
}

export function registerVmValidation(app, scoped, { vmValidation: service, adminOnly }) {
  app.get('/api/vm-validation/config', adminOnly, (_req, res) => res.json(service.configView()));
  app.put('/api/vm-validation/config', adminOnly, async (req, res) =>
    res.json(await service.configure(req.body, req.user.id)),
  );
  app.post('/api/vm-validation/templates', adminOnly, async (req, res) =>
    res.status(201).json(await service.registerTemplate(req.body, req.user.id)),
  );
  scoped.get('/vm-validation', (req, res) => res.json(service.view(req.tenant.id)));
  scoped.get('/vm-validation/build-candidates', (req, res) =>
    res.json(service.buildCandidates(req.tenant, req.query)),
  );
  scoped.post('/vm-validation', async (req, res) => {
    if (req.user.role === 'viewer') fail('Viewers cannot start VM validation', 403);
    res.status(202).json(await service.requestRun(req.tenant, req.body, req.user.id));
  });
  scoped.post('/vm-validation/:id/cleanup', adminOnly, (req, res) =>
    res.json(service.retryCleanup(req.tenant, req.params.id, req.user.id)),
  );
  scoped.post('/vm-validation/:id/cancel', (req, res) => {
    if (req.user.role === 'viewer') fail('Viewers cannot cancel VM validation', 403);
    res.json(service.cancel(req.tenant, req.params.id, req.user.id));
  });
}
