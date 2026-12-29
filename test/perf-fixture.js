import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Store } from '../server/store.js';
import { createApplication } from '../server/index.js';
import { defaults, recipeSchema, settingsSchema, discoveryKey } from '../server/domain.js';
import { buildKey, buildKeyInputs } from '../server/reuse.js';
import { buildIdentity } from '../server/readiness.js';
import { runningAppBuildPayload } from '../server/running-app-settings.js';
import { contentFingerprintNormalizationVersion } from '../server/content-artifacts.js';
import { connectionFingerprint } from '../server/connection-identity.js';
import { graphPermissions } from '../server/permissions.js';
import { tempDir } from './temp.js';

export const PERF_NOW = Date.parse('2026-10-20T12:00:00.000Z');
export const PERF_TENANT_ID = 'fixture-customer';
const iso = new Date(PERF_NOW).toISOString();
const root = fileURLToPath(new URL('../', import.meta.url));
const digest = (value) => createHash('sha256').update(value).digest('hex');
const now = () => PERF_NOW;

// Match function AND source file anywhere; wrappers must not silently disable a meter.
export function performanceFrame(stack, name, file) {
  return stack
    .split('\n')
    .some(
      (frame) =>
        frame.trimStart().startsWith(`at ${name} (`) &&
        frame.replaceAll('\\', '/').includes(`/${file}:`),
    );
}

export function pinPerformanceClock() {
  const original = globalThis.Date;
  globalThis.Date = new Proxy(original, {
    construct: (target, args) => Reflect.construct(target, args.length ? args : [PERF_NOW]),
    apply: () => new original(PERF_NOW).toString(),
    get: (target, key) => (key === 'now' ? now : Reflect.get(target, key)),
  });
  return () => {
    globalThis.Date = original;
  };
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function pngChunk(type, data) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(type, 4, 'ascii');
  data.copy(result, 8);
  let crc = 0xffffffff;
  for (const byte of result.subarray(4, result.length - 4))
    crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}

// Canonical PNG with real raster, CRCs and a bounded ancillary payload. The requested
// base64 size is configurable independently of application counts for larger research runs.
export function performancePng(characters = 6144, seed = 1) {
  let state = seed;
  const bytes = (length) => {
    const value = Buffer.alloc(length);
    for (let i = 0; i < length; i++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      value[i] = state & 255;
    }
    return value;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(16, 0);
  header.writeUInt32BE(16, 4);
  header[8] = 8;
  header[9] = 6;
  const raster = bytes(16 * 65);
  for (let y = 0; y < 16; y++) raster[y * 65] = 0;
  const parts = [
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(raster)),
  ];
  const fixed = parts.reduce((sum, part) => sum + part.length, 0) + 24;
  parts.push(
    pngChunk('npAD', bytes(Math.max(0, Math.ceil(characters / 4) * 3 - fixed))),
    pngChunk('IEND', Buffer.alloc(0)),
  );
  return Buffer.concat(parts).toString('base64');
}

/** @param {{appCount?: number, recipeCount?: number, buildsPerRecipe?: number, pngCharacters?: number, recipeOverrides?: object[], prepare?: (fixture: {store: Store, tenant: {id: string}, builds: {id: string, createdAt: string, recipeId: string}[]}) => void}} [options] */
export function createPerfStore({
  appCount = 20,
  recipeCount = 4,
  buildsPerRecipe = 2,
  pngCharacters = 6144,
  recipeOverrides = [],
  prepare,
} = {}) {
  const dir = tempDir('console-performance-');
  const store = new Store(join(dir, 'factory.sqlite'), { now });
  try {
    const branding = {
      logoBase64: performancePng(pngCharacters, 1),
      logoDarkBase64: performancePng(pngCharacters, 2),
      bannerBase64: performancePng(pngCharacters, 3),
      dialogStyle: 'Fluent',
    };
    const tenant = store.put('tenant', {
      id: PERF_TENANT_ID,
      name: 'Fixture customer',
      directoryId: '10000000-0000-4000-8000-000000000001',
      clientId: '10000000-0000-4000-8000-000000000002',
      authType: 'none',
      connectionStatus: 'connected',
      connectionCheckedAt: iso,
      settings: settingsSchema.parse({ ...defaults, psadtBranding: branding }),
    });
    store.put('tenant', {
      id: 'local',
      name: 'Local fixture',
      authType: 'none',
      settings: settingsSchema.parse(defaults),
    });
    if (recipeOverrides.some((recipe) => recipe.installContext === 'user'))
      store.put('installationContextPolicy', {
        id: 'platform',
        schemaVersion: 1,
        revision: 1,
        userInstallationsEnabled: true,
        enabledCustomers: [{ tenantId: tenant.id, directoryId: tenant.directoryId }],
        localPackagingEnabled: false,
      });
    store.put('migration', { id: 'library-seed', completed: true });
    store.put('platformSetup', {
      id: 'installation',
      fresh: false,
      status: 'completed',
      step: 7,
      revision: 1,
      tenantId: tenant.id,
      completed: [],
      skipped: [],
    });
    store.put('permissionCheck', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      connectionFingerprint: connectionFingerprint(tenant),
      checkedAt: iso,
      roles: graphPermissions.map((permission) => permission.permission),
      error: null,
    });
    const recipes = [],
      builds = [],
      publications = [];
    const inputs = buildKeyInputs(root);
    const generatedScripts = [
      { path: 'Invoke-AppDeployToolkit.ps1', sha256: digest('fixture-deployment-script') },
      { path: 'Detect.ps1', sha256: digest('fixture-detection-script') },
    ];
    const sourceManifest = Array.from({ length: 8 }, (_, i) => ({
      path: `Files/Component-${i}.bin`,
      sha256: digest(`fixture-component-${i}`),
      bytes: 1024 + i,
    }));
    store.transaction(() => {
      for (let i = 0; i < recipeCount; i++) {
        const recipe = store.put('recipe', {
          ...recipeSchema.parse({
            name: `Fixture application ${i}`,
            publisher: 'Fixture publisher',
            source: 'manual',
            manualUrl: `https://example.invalid/fixture/${i}.exe`,
            manualVersion: '1.0.0',
            manualType: 'exe',
            manualSha256: digest(`fixture-installer-${i}`),
            architecture: 'x64',
            allowedHosts: ['example.invalid'],
            signerPattern: 'CN=Fixture',
            iconBase64: performancePng(pngCharacters, 4),
            ...recipeOverrides[i],
          }),
          id: `recipe-${i}`,
          tenantId: tenant.id,
          profileName: 'Default',
          isDefaultProfile: true,
        });
        recipes.push(recipe);
        const release = store.put('release', {
          id: `${tenant.id}:${recipe.id}`,
          tenantId: tenant.id,
          recipeId: recipe.id,
          version: '1.0.0',
          type: 'exe',
          installerType: 'exe',
          architecture: 'x64',
          uri: recipe.manualUrl,
          sha256: recipe.manualSha256,
          checkedAt: iso,
          discoveryKey: discoveryKey(recipe),
        });
        store.put('subscription', {
          id: `${tenant.id}:${recipe.id}`,
          tenantId: tenant.id,
          recipeId: recipe.id,
          enabled: false,
          autoBuild: false,
          autoPublish: false,
          lastCheckedAt: iso,
        });
        const payload = runningAppBuildPayload(store, tenant, {
          recipe,
          release,
          settings: tenant.settings,
        });
        for (let j = 0; j < buildsPerRecipe; j++) {
          const id = `build-${i}-${j}`;
          const build = store.put('build', {
            id,
            tenantId: tenant.id,
            recipeId: recipe.id,
            ...payload,
            buildKey: buildKey(root, payload, inputs),
            createdAt: new Date(PERF_NOW - (buildsPerRecipe - j) * 3600000).toISOString(),
            generatedScripts,
            sourceManifest,
            installerSha256: recipe.manualSha256,
            payloadInstallerSha256: recipe.manualSha256,
            packageSha256: digest(`fixture-package-${id}`),
            detectionSha256: digest('fixture-detection'),
            requirementSha256: digest('fixture-requirement'),
            iconSha256: digest('fixture-icon'),
            signature: 'Valid',
            signer: 'CN=Fixture',
            runtime: { toolkitVersion: '4.1.7', powershellVersion: '5.1', lock: {} },
            installCommand:
              'Invoke-AppDeployToolkit.exe -DeploymentType Install -DeployMode Silent',
            uninstallCommand:
              'Invoke-AppDeployToolkit.exe -DeploymentType Uninstall -DeployMode Silent',
            contentFingerprints: {
              schema: 1,
              normalizationVersion: contentFingerprintNormalizationVersion,
              ...Object.fromEntries(
                [
                  'detection',
                  'requirement',
                  'requirementProperties',
                  'commands',
                  'updateCommands',
                  'payload',
                  'payloadExceptDetection',
                  'cosmetic',
                ].map((key) => [key, digest(`fixture-content-${key}`)]),
              ),
            },
            runningAppPolicySource: 'none',
          });
          assert.ok(
            buildIdentity(build),
            'Fixture builds must exercise exact readiness provenance',
          );
          builds.push(build);
          store.put('job', {
            id: `job-${i}-${j}`,
            tenantId: tenant.id,
            kind: 'build',
            status: 'completed',
            createdAt: build.createdAt,
            completedAt: iso,
            payload: { ...payload, recipeId: recipe.id },
            result: { buildId: id, sourceManifest, generatedScripts },
          });
        }
      }
      for (let i = 0; i < appCount; i++) {
        const recipe = recipes[i % recipeCount];
        const build = builds.find((candidate) => candidate.recipeId === recipe.id);
        const appId = `app-${i}`;
        publications.push(
          store.put('publication', {
            id: `publication-${i}`,
            tenantId: tenant.id,
            directoryId: tenant.directoryId,
            recipeId: recipe.id,
            buildId: build.id,
            publishedDetectionSha256: build.detectionSha256,
            appId,
            name: recipe.name,
            publisher: recipe.publisher,
            version: '1.0.0',
            createdAt: build.createdAt,
            configurationStatus: 'completed',
            updatesOnly: false,
            automatic: false,
          }),
        );
        const telemetry = {
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          appId,
          name: recipe.name,
          collectedAt: iso,
          complete: true,
          sequence: 1,
          requiredVersion: '1.0.0',
          installContext: 'system',
          contextSource: 'publication',
          appStatus: {},
          devices: {
            complete: true,
            pages: 1,
            rows: [
              {
                deviceId: 'device-1',
                state: 'installed',
                reportedAt: iso,
                installedVersion: '1.0.0',
                confirmedInstallation: true,
                applicability: 'applicable',
              },
            ],
          },
          users: { rows: [], complete: true, independent: false },
        };
        store.put('deploymentTelemetryHistory', { ...telemetry, id: `history-${i}` });
        store.put('deploymentTelemetry', {
          ...telemetry,
          id: `telemetry-${i}`,
          historyId: `history-${i}`,
        });
        store.put('deploymentReportRun', {
          id: `run-${i}`,
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          appId,
          status: 'completed',
          createdAt: iso,
          completedAt: iso,
          requestedAt: iso,
          kind: 'devices',
          reportId: 'DeviceInstallStatusByApp',
          sequence: 1,
          attempts: 1,
          result: { complete: true, rows: 1 },
        });
        if (i % 4 === 0)
          store.put('deploymentReportSchedule', {
            id: JSON.stringify([tenant.id, appId]),
            tenantId: tenant.id,
            directoryId: tenant.directoryId,
            appId,
            enabled: true,
            intervalHours: 12,
            nextRunAt: new Date(PERF_NOW + 3600000).toISOString(),
            lastRunAt: iso,
          });
      }
    });
    let closed = false;
    const fixture = {
      store,
      dir,
      tenant,
      recipes,
      builds,
      publications,
      close() {
        if (closed) return;
        closed = true;
        store.close();
        // dir is the exact path returned by tempDir(), never a computed parent.
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      },
    };
    prepare?.(fixture);
    return fixture;
  } catch (error) {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    throw error;
  }
}

const emptyCounters = () => ({
  tenantParses: 0,
  tenantGetParses: 0,
  inflateSyncCalls: 0,
  jobParses: 0,
  buildParses: 0,
  jsonBytes: 0,
  methods: {},
});

// The only monkeypatches live here. Count actual full record JSON, including direct
// SQL decoders, and real PNG inflation; no production instrumentation or Store cache.
export function performanceMeter(store) {
  const contexts = new AsyncLocalStorage();
  const scopes = [];
  const originalParse = JSON.parse;
  const originalInflate = zlib.inflateSync;
  const originals = new Map();
  // Look up the decoded id AND exact body at read time. Inserts and rewrites
  // after meter creation count too; projections and response objects do not.
  const recordKind = store.db.prepare('SELECT kind FROM records WHERE id=? AND body=?');
  for (const name of [
    'all',
    'get',
    'overviews',
    'buildsForRecipe',
    'scoped',
    'reportHistory',
    'events',
  ]) {
    const original = store[name];
    originals.set(name, original);
    store[name] = function (...args) {
      const counters = contexts.getStore();
      const key = `${name}:${args[0]}`;
      if (counters) counters.methods[key] = (counters.methods[key] || 0) + 1;
      scopes.push({ name, kind: args[0] });
      try {
        return original.apply(this, args);
      } finally {
        scopes.pop();
      }
    };
  }
  JSON.parse = function (text, ...args) {
    const value = originalParse.call(this, text, ...args);
    const counters = contexts.getStore();
    if (counters && typeof text === 'string') {
      counters.jsonBytes += Buffer.byteLength(text);
      const kind = typeof value?.id === 'string' ? recordKind.get(value.id, text)?.kind : undefined;
      if (kind === 'tenant') {
        counters.tenantParses++;
        if (scopes.at(-1)?.name === 'get' && scopes.at(-1)?.kind === kind)
          counters.tenantGetParses++;
      }
      if (kind === 'job') counters.jobParses++;
      if (kind === 'build') counters.buildParses++;
    }
    return value;
  };
  zlib.inflateSync = function (...args) {
    const counters = contexts.getStore();
    if (counters) counters.inflateSyncCalls++;
    return originalInflate.apply(this, args);
  };
  syncBuiltinESMExports();
  return {
    run(fn) {
      const counters = emptyCounters();
      return { value: contexts.run(counters, fn), counters };
    },
    wrapApp(app) {
      const requests = new Map();
      const original = app.handle;
      app.handle = function (req, res, next) {
        const counters = emptyCounters();
        requests.set(req.url, counters);
        return contexts.run(counters, () => original.call(this, req, res, next));
      };
      return requests;
    },
    restore() {
      for (const [name, original] of originals) store[name] = original;
      JSON.parse = originalParse;
      zlib.inflateSync = originalInflate;
      syncBuiltinESMExports();
    },
  };
}

/** @param {number} port
 * @param {string} path
 * @param {{cookie?: string, body?: object, headers?: import('node:http').OutgoingHttpHeaders}} [options] */
function http(port, path, { cookie = '', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api' + path,
        method: body ? 'POST' : 'GET',
        headers: { cookie, ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: JSON.parse(text),
            responseBytes: Buffer.byteLength(text),
          });
        });
      },
    );
    request.on('error', reject);
    request.end(body ? JSON.stringify(body) : undefined);
  });
}

export const performanceStartupPaths = [
  '/session',
  '/tenants',
  '/setup',
  '/setup/optional',
  `/tenants/${PERF_TENANT_ID}/state`,
  '/msp',
  `/tenants/${PERF_TENANT_ID}/readiness`,
  '/curated',
  '/library',
  '/app-sets',
  '/users',
  '/auth/settings',
  `/tenants/${PERF_TENANT_ID}/attention`,
];

export async function createPerfApplication(t, options = {}) {
  const fixture = createPerfStore(options);
  const restoreClock = pinPerformanceClock();
  const denied = [];
  const deny = async () => {
    denied.push('external-operation');
    throw Error('Fixture blocked an external operation');
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = deny;
  let application,
    server,
    meter,
    closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    application?.remediations?.stop();
    if (server) await new Promise((resolve) => server.close(resolve));
    meter?.restore();
    fixture.close();
    globalThis.fetch = originalFetch;
    restoreClock();
  }
  t.after(close);
  try {
    const graph = new Proxy({}, { get: (_target, key) => (key === 'then' ? undefined : deny) });
    const clockOptions = Object.fromEntries(
      [
        'deviceReporting',
        'statusAutomation',
        'softwareDiscovery',
        'transition',
        'retentionRecovery',
        'notification',
        'customerReport',
        'healthGate',
        'permission',
        'contentRefresh',
        'updateHealth',
        'troubleshooting',
        'https',
        'platformUpdate',
        'vmValidation',
      ].map((name) => [`${name}Options`, { now }]),
    );
    application = createApplication({
      ...clockOptions,
      dataDir: fixture.dir,
      store: fixture.store,
      password: 'fixture administrator password',
      now,
      graph,
      runner: deny,
      riskOptions: { now, fetch: deny },
      upstreamOptions: { now, fetch: deny },
      maintenanceOptions: { now, legacyTemp: null },
      contentRefreshOptions: { now, measure: deny },
      storageOptions: { now, disk: () => ({ bavail: 28 * 1024 * 1024, bsize: 1024 }) },
    });
    // tick sets the real generator epoch. Complete retained fingerprints and matching
    // candidates take the real assessment path without invoking local PowerShell.
    await application.contentRefresh.tick();
    const inputs = buildKeyInputs(root);
    for (const publication of fixture.publications)
      await application.contentRefresh.assess(fixture.tenant, publication, inputs);
    assert.ok(application.contentRefresh.epoch);
    const rows = application.contentRefresh.rows(fixture.tenant);
    assert.equal(rows.length, fixture.publications.length);
    assert.ok(rows.every((row) => row.state === 'current' && !row.unknown.length));
    assert.equal(denied.length, 0, 'Fixture assessment must use retained fingerprints');
    meter = options.trackReads === false ? null : performanceMeter(fixture.store);
    const requests = meter?.wrapApp(application.app);
    server = application.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    const login = await http(port, '/login', {
      body: { username: 'admin', password: 'fixture administrator password' },
    });
    assert.equal(login.status, 200);
    const cookie = login.headers['set-cookie'].map((value) => value.split(';')[0]).join('; ');
    return {
      ...fixture,
      ...application,
      meter,
      denied,
      close,
      requestCounters: (path) => requests?.get('/api' + path),
      request: (path, headers) => http(port, path, { cookie, headers }),
      async startup({
        concurrent = true,
        concurrentPaths = performanceStartupPaths.slice(4),
      } = {}) {
        const result = {};
        const get = async (path) => {
          const response = await http(port, path, { cookie });
          assert.equal(response.status, 200, path);
          result[path] = { ...response, counters: requests?.get('/api' + path) };
        };
        for (const path of performanceStartupPaths.slice(0, 4)) await get(path);
        if (concurrent) await Promise.all(concurrentPaths.map(get));
        else for (const path of concurrentPaths) await get(path);
        assert.equal(denied.length, 0, 'Startup must not attempt external operations');
        return result;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
