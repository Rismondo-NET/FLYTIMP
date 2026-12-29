// Isolated browser fixture: temporary SQLite, simulated catalogue and Intune, no scheduled worker.
// node tools/serve-installation-context-fixture.mjs  (http://127.0.0.1:4315)
import express from 'express';
import { Script } from 'node:vm';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApplication } from '../server/index.js';
import { FakeDeploymentGraph } from '../test/fake-deployment-graph.js';
import { defaults, discoveryKey } from '../server/domain.js';
import { installationPlan, compatibility } from '../server/installation-context.js';
import { hash, fileHash } from '../server/reuse.js';

const password = 'Installation context fixture 2026',
  tenantId = 'context-lab',
  directoryId = '11111111-1111-4111-8111-111111111111';
const graph = new FakeDeploymentGraph(),
  dataDir = mkdtempSync(join(tmpdir(), 'flytimp-context-ui-'));
const c = createApplication({
  dataDir,
  graph,
  password,
  runner: async () => {
    throw Error('Fixture: background packaging is disabled');
  },
  storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
  platformUpdateOptions: { supported: false },
});
c.store.put('platformSetup', { ...c.store.get('platformSetup', 'installation'), status: 'paused' });
const tenant = c.store.put('tenant', {
  id: tenantId,
  name: 'Contoso Engineering',
  directoryId,
  connectionStatus: 'connected',
  settings: defaults,
});
c.store.put('tenant', {
  ...tenant,
  id: 'second-customer',
  name: 'Northwind Research',
  directoryId: '22222222-2222-4222-8222-222222222222',
});
c.store.put('installationContextPolicy', {
  id: 'platform',
  schemaVersion: 1,
  revision: 3,
  userInstallationsEnabled: true,
  localPackagingEnabled: true,
  enabledCustomers: [
    { tenantId, directoryId },
    { tenantId: 'removed-customer', directoryId: '99999999-9999-4999-8999-999999999999' },
  ],
});
const template = c.store.all('recipe', 'local')[0],
  recipes = [];
for (const [id, name, context] of [
  ['user-profile', 'Fixture Editor', 'user'],
  ['system-profile', 'Fixture Editor', 'system'],
  ['msi-mismatch', 'Fixture MSI mismatch', 'user'],
  ['msi-unresolved', 'Fixture MSI unresolved', 'system'],
  ['adopted-profile', 'Fixture Adopted App', 'user'],
]) {
  const recipe = c.store.put('recipe', {
    ...template,
    id,
    tenantId,
    applicationId: id,
    profileName: id,
    isDefaultProfile: false,
    name,
    publisher: 'Fixture Software',
    source: 'evergreen',
    evergreenName: 'FixtureEditor',
    architecture: 'x64',
    filters: {},
    installContext: context,
    iconSource: 'installer',
    updaterPolicyId: 'microsoft-vscode',
    updaterControl: 'preserve',
    runningApp: { enabled: false },
    desktopShortcutTargets: [],
  });
  recipes.push(recipe);
  c.store.put('release', {
    id: tenantId + ':' + id,
    tenantId,
    recipeId: id,
    version: '1.2.3',
    type: 'msi',
    architecture: 'x64',
    scope: context === 'user' ? 'user' : 'machine',
    sha256: 'a'.repeat(64),
    uri: 'https://example.test/fixture.msi',
    discoveryKey: discoveryKey(recipe),
  });
}
// The operator sees the real Home decision dialog against a saved, offline source check.
const decisionId = 'draw-io-decision';
c.store.put('recipe', {
  ...template,
  id: decisionId,
  tenantId,
  applicationId: decisionId,
  name: 'draw.io',
  profileName: 'Default',
  isDefaultProfile: true,
  source: 'winget',
  wingetId: 'JGraph.Draw',
  filters: { locale: 'en-US' },
});
c.store.put('subscription', {
  id: tenantId + ':' + decisionId,
  tenantId,
  recipeId: decisionId,
  enabled: true,
  autoBuild: true,
});
c.store.put('sourceIssue', {
  id: tenantId + ':' + decisionId,
  tenantId,
  recipeId: decisionId,
  code: 'NO_COMPATIBLE_VARIANT',
  class: 'decision',
  fingerprint: 'a'.repeat(64),
  firstSeenAt: '2026-12-17T12:00:00Z',
  lastGoodVersion: '32.8.8',
  details: {
    rejectedVariants: [
      {
        type: 'msi',
        scope: 'unknown',
        architecture: 'x64',
        mismatches: [{ key: 'locale', expected: 'en-US', actual: 'de-DE' }],
      },
      {
        type: 'exe',
        scope: 'machine',
        architecture: 'x64',
        mismatches: [{ key: 'locale', expected: 'en-US', actual: 'de-DE' }],
      },
    ],
  },
});
const userRecipe = recipes[0],
  release = c.store.get('release', tenantId + ':' + userRecipe.id),
  plan = installationPlan(userRecipe, { ...release, source: 'winget' });
plan.variant.scope = 'user';
plan.evidence = [
  { kind: 'sourceDeclaration', scope: 'user', origin: 'winget:Fixture.Editor' },
  {
    kind: 'msiInspection',
    authored: {
      ALLUSERS: { value: '2', provenance: 'recorded' },
      MSIINSTALLPERUSER: { value: null, provenance: 'confirmed-absent' },
    },
    effectiveArguments: 'ALLUSERS=2 MSIINSTALLPERUSER=1',
    resolved: {
      ALLUSERS: { value: '2', provenance: 'command-line' },
      MSIINSTALLPERUSER: { value: '1', provenance: 'command-line' },
    },
    scope: 'user',
  },
  { kind: 'custom-hooks-unverified', hooks: ['postInstall'] },
  { kind: 'engine-switches-unverified', engine: 'inno' },
];
const artifacts = {};
for (const kind of ['package', 'detection', 'requirement', 'icon']) {
  const path = join(dataDir, kind + '.fixture');
  writeFileSync(path, kind);
  artifacts[kind + 'Path'] = path;
  artifacts[kind + 'Sha256'] = await fileHash(path);
}
const build = c.store.put('build', {
  ...artifacts,
  id: 'context-build',
  tenantId,
  recipeId: userRecipe.id,
  recipe: userRecipe,
  release,
  settings: defaults,
  createdAt: '2026-09-29T12:00:00Z',
  packageBytes: 47185920,
  toolkitVersion: '4.1.8',
  signature: 'Valid',
  installCommand: 'Invoke-AppDeployToolkit.exe -DeploymentType Install',
  uninstallCommand: 'Invoke-AppDeployToolkit.exe -DeploymentType Uninstall',
  installationPlan: plan,
  installationPlanHash: hash(plan),
  msi: { ALLUSERS: '2', InspectedProperties: ['ALLUSERS', 'MSIINSTALLPERUSER'] },
  msiArguments: 'ALLUSERS=2 MSIINSTALLPERUSER=1',
});
const mismatch = recipes.find((r) => r.id === 'msi-mismatch');
c.store.put('build', {
  id: 'mismatch-build',
  tenantId,
  recipeId: mismatch.id,
  recipe: mismatch,
  release: c.store.get('release', tenantId + ':' + mismatch.id),
  createdAt: '2026-09-29T12:00:00Z',
  msi: { ALLUSERS: '1', InspectedProperties: ['ALLUSERS', 'MSIINSTALLPERUSER'] },
  msiArguments: '/qn',
});
for (const [n, name, context, recipeId] of /** @type {[number, string, string, string][]} */ ([
  [1, 'Fixture Editor', 'user', 'user-profile'],
  [2, 'Fixture Editor', 'system', 'system-profile'],
  [3, 'Fixture Adopted App', 'unknown', 'adopted-profile'],
])) {
  const app = graph.add(tenantId, `00000000-0000-4000-8000-00000000000${n}`, name);
  Object.assign(app, {
    publisher: 'Fixture Software',
    displayVersion: '1.2.3',
    isAssigned: false,
    committedContentVersion: '1',
    installExperience: context === 'unknown' ? {} : { runAsAccount: context },
  });
  if (n === 3)
    c.store.put('deploymentLink', {
      id: tenantId + ':' + app.id,
      tenantId,
      recipeId,
      appId: app.id,
      observedContext: { value: 'unknown' },
      inventoryOnly: true,
    });
  else
    c.store.put('publication', {
      id: 'context-publication-' + n,
      tenantId,
      recipeId,
      appId: app.id,
      buildId: build.id,
      version: '1.2.3',
      installContext: context,
      createdAt: build.createdAt,
    });
}
await c.worker.inventory.sync(tenant);
const codes = process.env.FACTORY_CONTEXT_DECISION_ONLY
  ? []
  : [
      'USER_INSTALLATIONS_DISABLED',
      'INSTALL_CONTEXT_POLICY_CHANGED',
      'INSTALL_CONTEXT_IMMUTABLE',
      'INSTALL_CONTEXT_CHANGED',
      'INSTALL_CONTEXT_CONTRADICTION',
      'INSTALL_CONTEXT_MISMATCH',
      'LIVE_CONTEXT_UNKNOWN',
      'INSTALL_CONTEXT_UNSUPPORTED_RELATIONSHIP',
      'INSTALL_CONTEXT_UNSUPPORTED_PROVISIONING',
      'NO_COMPATIBLE_VARIANT',
      'MSI_SCOPE_MISMATCH',
      'USER_CONTEXT_UNSUPPORTED_OPTION',
      'PSADT_TEMPLATE_INCOMPATIBLE',
      'USER_CONTEXT_ELEVATED_UNINSTALL_REFUSED',
    ];
const contextFailures = [];
for (const [i, code] of codes.entries()) {
  const liveFailure = ['INSTALL_CONTEXT_MISMATCH', 'LIVE_CONTEXT_UNKNOWN'].includes(code),
    appId = '00000000-0000-4000-8000-000000000001';
  const job = c.store.put('job', {
    id: 'context-error-' + i,
    tenantId,
    kind: liveFailure ? 'publish' : 'build',
    status: liveFailure ? 'queued' : 'failed',
    ...(liveFailure ? {} : { code, error: 'Fixture failure: ' + code }),
    payload: {
      recipeId: userRecipe.id,
      buildId: build.id,
      ...(liveFailure
        ? {
            replacement: {
              publicationId: 'context-publication-1',
              appId,
              oldBuildId: build.id,
              directoryId,
            },
          }
        : {}),
    },
    createdAt: new Date(Date.parse('2026-09-29T13:00:00Z') + i * 60000).toISOString(),
  });
  if (liveFailure) {
    // Exercise the real replacement guard and worker persistence, including error details.
    const app = graph.appsByTenant.get(tenantId + ':' + appId),
      original = app.installExperience;
    app.installExperience = code === 'LIVE_CONTEXT_UNKNOWN' ? {} : { runAsAccount: 'system' };
    try {
      await c.worker.run(job);
    } finally {
      app.installExperience = original;
    }
    const failed = c.store.get('job', job.id, tenantId);
    if (failed.status !== 'failed' || failed.code !== code)
      throw Error('Fixture context failure did not reach its guard: ' + failed.error);
    // Independent historical scenarios: the first stopped job must not block seeding the second.
    contextFailures.push(failed);
    c.store.remove('job', failed.id);
  }
}
for (const failed of contextFailures) c.store.put('job', failed);
c.catalogue.entries = [
  {
    provider: 'evergreen',
    id: 'FixtureEditor',
    name: 'Fixture Editor',
    publisher: 'Fixture Software',
    architectures: ['x64'],
    version: '1.2.3',
  },
];
c.catalogue.variants = async (_provider, _id, architecture, { context = 'system' } = {}) => ({
  entry: c.catalogue.entries[0],
  description: 'Mixed installation scopes from a simulated source.',
  architecture: architecture === 'auto' ? 'x64' : architecture,
  availableArchitectures: ['x64'],
  draft: { ...userRecipe, id: undefined, installContext: context },
  notes: 'Fixture installers are metadata only.',
  variants: ['machine', 'user', 'unknown'].map((scope) => ({
    type: 'msi',
    version: '1.2.3',
    architecture: 'x64',
    scope,
    supported: true,
    uri: 'https://example.test/' + scope + '.msi',
    metadata: { Scope: scope },
    ...compatibility({ scope }, context),
  })),
});

// Fixture navigation uses the real UI functions; no alternate mock screens.
const launcher = `localStorage.setItem('factory-tenant','context-lab');
window.addEventListener('DOMContentLoaded',()=>{
  const wait=setInterval(()=>{if(typeof workspaceReady==='undefined'||!workspaceReady)return;clearInterval(wait);
    const box=document.createElement('div');box.className='fixture-controls';box.style.cssText='display:flex;gap:12px;align-items:center;padding:12px 24px;flex-wrap:wrap;border-bottom:1px solid #8898a5';
    box.innerHTML='<strong>Installation-context fixture</strong><label>Scenario <select id="fixture-case"><option value="policy">Policy · stale customer</option><option value="editor">User profile · disabled options</option><option value="catalogue">Catalogue · mixed scopes</option><option value="plan">Build plan</option><option value="scan">MSI scan</option><option value="inventory">Inventory</option><option value="decision">Source installer decision</option>'+${JSON.stringify(codes)}.map((code,i)=>'<option value="job-'+i+'">'+code+'</option>').join('')+'</select></label><button id="fixture-open">Open scenario</button>';
    document.querySelector('.workspace').prepend(box);
    document.querySelector('#fixture-open').onclick=()=>perform(async()=>{closeModal();const v=document.querySelector('#fixture-case').value;
      if(v==='policy')await installationContextPolicyForm();else if(v==='editor')await applicationForm('user-profile');else if(v==='catalogue')await inspectSource('evergreen:FixtureEditor','x64','user');else if(v==='plan')await showBuildDetails('context-build');else if(v==='decision')await showSourceIssue('draw-io-decision');else if(v==='scan')await installationContextMsiScan();else if(v==='inventory'){location.hash='deployments';await loadDeployments();}else await showJobDetails('context-error-'+v.slice(4));
    });
  },200);
});`;
new Script(launcher, { filename: 'installation-context-fixture.js' });
const app = express();
app.get('/', (_req, res) =>
  res
    .type('html')
    .send(
      readFileSync(resolve('public/index.html'), 'utf8').replace(
        '<script src="/app.js',
        '<script src="/installation-context-fixture.js" defer></script><script src="/app.js',
      ),
    ),
);
app.get('/installation-context-fixture.js', (_req, res) => res.type('js').send(launcher));
app.use(c.app);
const server = app.listen(Number(process.env.FACTORY_CONTEXT_PORT) || 4315, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password,
      tenantId,
      dataDir,
      pid: process.pid,
    }),
  ),
);
process.on('SIGINT', () =>
  server.close(() => {
    c.store.close();
    process.exit(0);
  }),
);
