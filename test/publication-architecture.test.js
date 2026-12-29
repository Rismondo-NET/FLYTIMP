import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, copyFileSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Catalogue } from '../server/catalogue.js';
import { bridge } from '../server/bridge.js';
import { pathToFileURL } from 'node:url';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';
test(
  'publication maps neutral installers to the packaged target using real Intune requirement validation',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('publish-architecture-');
    const r = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/publication-architecture-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        scratch,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PUBLICATION_ARCHITECTURE_PASSED/);
  },
);
test('WinGet neutral installer retains source architecture separately from the selected deployment target', async () => {
  const now = () => Date.parse('2026-10-12T12:00:00Z');
  const id = 'Devolutions.RemoteDesktopManager';
  const c = new Catalogue(
    resolve('.'),
    seedWinget(tempDir('neutral-feed-'), now, id, 'Remote Desktop Manager'),
    undefined,
    { now },
  );
  c.cache.set('winget:' + id, {
    at: now(),
    details: {},
    variants: [
      {
        version: '2026.2.18.0',
        architecture: 'neutral',
        supported: true,
        type: 'msi',
        uri: 'https://example.com/app.msi',
        metadata: {},
      },
    ],
  });
  for (const architecture of ['x64', 'x86']) {
    const r = await c.discover({ source: 'winget', wingetId: id, architecture, filters: {} });
    assert.equal(r.architecture, architecture);
    assert.equal(r.sourceArchitecture, 'neutral');
  }
  await assert.rejects(
    c.discover({ source: 'winget', wingetId: id, architecture: 'arm64', filters: {} }),
    /No machine-compatible/,
  );
});
test(
  'PowerShell bridge preserves confirmed pre-upload failures without marking uncertain failures safe',
  { skip: process.platform !== 'win32' },
  async () => {
    const root = tempDir('publish-bridge-');
    mkdirSync(join(root, 'powershell'));
    writeFileSync(join(root, 'powershell/Factory.Core.ps1'), '');
    for (const file of ['Invoke-Factory.ps1', 'IntuneCulture.ps1'])
      copyFileSync(resolve('powershell', file), join(root, 'powershell', file));
    writeFileSync(
      join(root, 'powershell/Factory.Operations.ps1'),
      `function Publish-FactoryBuild($Job){$e=New-Object System.Exception 'Fixture failure';if($Job.beforeUpload){$e.Data['FactoryUploadNotStarted']=$true};throw $e}`,
    );
    await assert.rejects(
      bridge(root, 'Publish', { beforeUpload: true }),
      (e) => e.message === 'Fixture failure' && e.uploadAttempted === false,
    );
    await assert.rejects(
      bridge(root, 'Publish', { beforeUpload: false }),
      (e) => e.message === 'Fixture failure' && e.uploadAttempted === undefined,
    );
  },
);
test(
  'publication preparation reports Graph sign-in, lookup, signature and file failures before the first write',
  { skip: process.platform !== 'win32' },
  async () => {
    const root = tempDir('publish-preparation-');
    mkdirSync(join(root, 'powershell'));
    const core = readFileSync(resolve('powershell/Factory.Core.ps1'), 'utf8');
    writeFileSync(
      join(root, 'powershell/Factory.Core.ps1'),
      core.slice(0, core.indexOf('function ConvertTo-FactoryJsonExpression')),
    );
    for (const file of [
      'Invoke-Factory.ps1',
      'IntuneCulture.ps1',
      'Factory.Operations.ps1',
      'PublicationRequirements.ps1',
    ])
      copyFileSync(resolve('powershell', file), join(root, 'powershell', file));
    for (const file of ['Catalogue.ps1', 'RuntimeIntegrity.ps1'])
      writeFileSync(join(root, 'powershell', file), '');
    const operations = join(root, 'powershell/Factory.Operations.ps1');
    writeFileSync(
      operations,
      readFileSync(operations, 'utf8') +
        `
class FixtureGraphResponse : System.Net.WebResponse { [int]$StatusCode = 503 }
function Connect-FactoryGraph($Credentials){
  if($Credentials.failAt -eq 'sign-in'){throw 'Fixture sign-in failure'}
  if($Credentials.failAt -eq 'timeout'){throw [TimeoutException]::new('Fixture Graph timeout')}
  if($Credentials.failAt -eq 'http'){
    throw [Net.WebException]::new('Fixture Graph request failed', $null, [Net.WebExceptionStatus]::ProtocolError, [FixtureGraphResponse]::new())
  }
  if($Credentials.failAt -eq 'network'){
    throw [Exception]::new('Fixture wrapper', [Net.WebException]::new('Fixture connection failed', [Net.WebExceptionStatus]::ConnectFailure))
  }
  if($Credentials.failAt -eq 'token'){throw 'Unable to retrieve certificate access token from IntuneWin32App'}
}
function Get-IntuneWin32App{
  if($inputData.build.failAt -eq 'lookup'){throw 'Fixture lookup failure'}
  if($inputData.build.failAt -eq 'duplicate'){
    @{id='first';notes='FLYTIMP publication=fixture'}
    @{id='second';notes='FLYTIMP publication=fixture'}
  }
}
function Add-IntuneWin32App{throw 'Unexpected Graph write'}
`,
    );
    const packagePath = join(root, 'fixture.intunewin');
    const { createHash } = await import('node:crypto');
    writeFileSync(packagePath, 'fake package');
    const validHash = createHash('sha256').update('fake package').digest('hex');
    for (const [failAt, message, code] of [
      ['hash', /integrity check/, 'PUBLISH_PACKAGE_INTEGRITY'],
      ['icon', /icon is required/, 'PUBLISH_ICON_REQUIRED'],
      ['missing-file', /Local files were removed/, 'PUBLISH_LOCAL_FILES_REMOVED'],
      ['signature', /missing its script integrity evidence/, 'PUBLISH_SCRIPT_SIGNATURE'],
      ['update-probe', /needs a version probe/, 'PUBLISH_UPDATE_PROBE_REQUIRED'],
      ['recipe', /recipe is incomplete/, 'PUBLISH_RECIPE_INCOMPLETE'],
      ['context', /invalid installation context/, 'INSTALL_CONTEXT_MISMATCH'],
      ['duplicate', /Multiple matching publications/, 'PUBLISH_DUPLICATE'],
      ['sign-in', /Fixture sign-in failure/],
      ['lookup', /Fixture lookup failure/],
      ['timeout', /Fixture Graph timeout/, 'GRAPH_TIMEOUT'],
      ['http', /Fixture Graph request failed/, 'GRAPH_HTTP_TRANSIENT'],
      ['network', /Fixture wrapper/, 'GRAPH_NETWORK'],
      ['token', /Unable to retrieve certificate access token/, 'GRAPH_TOKEN_ACQUISITION'],
    ])
      await assert.rejects(
        bridge(root, 'Publish', {
          publicationKey: 'fixture',
          credentials: { failAt },
          updatesOnly: failAt === 'update-probe',
          build: {
            failAt,
            packagePath: failAt === 'missing-file' ? join(root, 'gone.intunewin') : packagePath,
            packageSha256: failAt === 'hash' ? 'invalid' : validHash,
            iconPath: failAt === 'icon' ? join(root, 'absent.png') : packagePath,
            detectionPath: packagePath,
            requirementPath: packagePath,
            codeSigning: { enabled: failAt === 'signature' },
            installationPlan: failAt === 'context' ? { context: 'invalid' } : undefined,
            updatesSupported: failAt !== 'update-probe',
            installCommand: 'install',
            uninstallCommand: 'uninstall',
            release: { version: '1.0' },
            recipe: failAt === 'recipe' ? {} : { name: 'Fixture', publisher: 'Fixture Vendor' },
          },
        }),
        (error) =>
          message.test(error.message) &&
          error.uploadAttempted === (failAt === 'duplicate' ? undefined : false) &&
          error.code === code,
      );
  },
);
test('neutral failure repair checks live ownership, preserves history and never bypasses a changed deployment review', () => {
  const root = tempDir('neutral-repair-');
  mkdirSync(join(root, 'server'));
  mkdirSync(join(root, 'data/private'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'data/private/master.key'), 'fixture');
  for (const [name, path] of [
    ['store', 'server/store.js'],
    ['profiles', 'server/profiles.js'],
  ])
    writeFileSync(
      join(root, `server/${name}.js`),
      `export * from '${pathToFileURL(resolve(path)).href}';`,
    );
  writeFileSync(
    join(root, 'server/graph.js'),
    `import {readFileSync} from 'node:fs';export class Graph {constructor(root){this.root=root;} async list(){return JSON.parse(readFileSync(this.root+'/matches.json','utf8'));}}`,
  );
  writeFileSync(join(root, 'matches.json'), '[]');
  const store = new Store(join(root, 'data/factory.sqlite'));
  try {
    store.put('tenant', {
      id: 'tenant',
      directoryId: 'directory',
      settings: {},
    });
    store.put('recipe', {
      id: 'recipe',
      tenantId: 'tenant',
      name: 'Remote Desktop Manager',
      architecture: 'x64',
    });
    store.put('build', {
      id: 'build',
      tenantId: 'tenant',
      recipe: { architecture: 'x64' },
      release: { architecture: 'neutral' },
      architectureEvidence: { applicationArchitecture: 'x64' },
    });
    const job = store.put('job', {
      id: 'job',
      tenantId: 'tenant',
      kind: 'publish',
      status: 'failed',
      uploadAttempted: true,
      error: `Cannot validate argument on parameter 'Architecture'. The argument "neutral" does not belong to the set "x64,x86,arm64,x64x86,AllWithARM64" specified by the ValidateSet attribute.`,
      payload: { recipeId: 'recipe', buildId: 'build', publicationKey: 'key', guidedId: 'flow' },
    });
    store.put('deploymentFlow', {
      id: 'flow',
      tenantId: 'tenant',
      status: 'attention',
      jobId: 'job',
      revision: 'original-reviewed-revision',
    });
    const run = (apply) =>
      spawnSync(
        process.execPath,
        [
          resolve('tools/repair-neutral-upload.mjs'),
          root,
          'tenant',
          'job',
          ...(apply ? ['--apply'] : []),
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000 },
      );
    let r = run(false);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).requiresNewReview, true);
    assert.equal(store.get('job', 'job').uploadAttempted, true);
    writeFileSync(
      join(root, 'matches.json'),
      JSON.stringify([{ notes: 'PackageFactoryConsole publication=key' }]),
    );
    r = run(true);
    assert.notEqual(r.status, 0);
    assert.equal(store.get('job', 'job').uploadAttempted, true);
    writeFileSync(join(root, 'matches.json'), '[]');
    r = run(true);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).applied, true);
    assert.equal(store.get('job', 'job').uploadAttempted, false);
    assert.equal(store.get('job', 'job').error, job.error);
    assert.equal(store.get('deploymentFlow', 'flow').status, 'attention');
    assert.equal(store.get('deploymentFlow', 'flow').revision, 'original-reviewed-revision');
    assert.match(store.get('deploymentFlow', 'flow').error, /review a new deployment/);
    assert.deepEqual(
      JSON.parse(readFileSync(join(root, 'data/neutral-upload-job-before.json'), 'utf8')).job,
      job,
    );
  } finally {
    store.close();
  }
});
