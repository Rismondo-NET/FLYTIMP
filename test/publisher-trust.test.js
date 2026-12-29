import test from 'node:test';
import './powershell.js';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createApplication } from '../server/index.js';
import { defaults, discoveryKey } from '../server/domain.js';
import { passwordHash } from '../server/security.js';
import {
  parsePublisherMismatch,
  publisherTrustPattern,
  signerAttributes,
  validSignerPattern,
  proposedSignerPattern,
  cataloguedSignerPattern,
} from '../server/signer-trust.js';
import { tempDir } from './temp.js';

const message = `Installer publisher mismatch. Signature is Valid; actual signer: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US'; actual issuer: 'CN=Microsoft Code Signing PCA 2024, O=Microsoft Corporation, C=US'; expected pattern: 'CN="Microsoft", O="Microsoft"'. Review the exact CN/O and issuer certificate identity.`;
const shortPattern = 'CN="Microsoft", O="Microsoft"';
const foundPattern = 'CN="Microsoft Corporation", O="Microsoft Corporation"';
const issuer = 'CN=Microsoft Code Signing PCA 2024, O=Microsoft Corporation, C=US';
const previousIssuer = 'CN=Previous test issuer, O=Test certificate authority, C=US';
const trustRecipe = { requireSignature: true, signerPattern: shortPattern };
const catalogueRecipe = JSON.parse(
  readFileSync(new URL('../catalog/recipes.json', import.meta.url)),
).find((recipe) => recipe.signerPattern === foundPattern);
const releaseInfo = {
  source: 'evergreen',
  version: '1.0',
  uri: `https://${catalogueRecipe.allowedHosts[0]}/setup.exe`,
  type: 'exe',
};
const evidenceMessage = (subject, issuerName = issuer) =>
  message.replace(
    /actual signer: '.*?'; actual issuer: '.*?'; expected pattern:/,
    () => `actual signer: '${subject}'; actual issuer: '${issuerName}'; expected pattern:`,
  );

test('publisher parsing isolates quoted attribute text and refuses ambiguous evidence', () => {
  const dn = (subject, issuerName) =>
    parsePublisherMismatch(evidenceMessage(subject, issuerName), trustRecipe);
  assert.equal(dn('CN="Fixture, O=Embedded", O="Actual, Org"').actualCN, 'Fixture, O=Embedded');
  assert.equal(dn('CN="Fixture, O=Embedded", O="Actual, Org"').actualO, 'Actual, Org');
  for (const subject of [
    `CN="Foo'; actual issuer: 'CN=Wrong", O=Fixture`,
    'CN=Evil + O=Hidden, O=Actual',
    'CN=Fixture, O=',
    'CN="Unclosed, O=Org',
    'CN="Fixture"extra, O=Org',
    'CN=One\n, O=Org',
  ])
    assert.equal(dn(subject), undefined, subject);
  assert.equal(
    dn('CN=Fixture, O=Org', `CN="Foo'; actual issuer: 'CN=Wrong", O=Fixture`),
    undefined,
  );
});

test('quoted publisher patterns have the same CN and O in Node and Windows PowerShell', () => {
  const values = [
    'Fixture\\',
    'Alpha\\Beta',
    'Fixture"Tool',
    'Fixture, Ltd',
    'Fixture+Tools',
    'Fixture + O=Other',
    '日本語商事',
    ' Fixture ',
  ];
  const cases = values.map((value) => {
    const pattern = publisherTrustPattern({
      ...parsePublisherMismatch(message, trustRecipe),
      actualCN: value,
      actualO: value,
    });
    assert.ok(validSignerPattern(pattern), pattern);
    assert.deepEqual(signerAttributes(pattern), { CN: value, O: value });
    return { pattern, value };
  });
  assert.equal(validSignerPattern('CN="Fixture"extra, O=Org'), false);
  assert.equal(validSignerPattern('CN=Foo + O=Injected, O=Actual'), false);
  const script = `. ./powershell/SignerTrust.ps1; $rows = '${JSON.stringify(cases).replaceAll("'", "''")}' | ConvertFrom-Json; foreach ($row in $rows) { $a = Get-FactorySignerAttributes $row.pattern; if ($a.CN -cne $row.value -or $a.O -cne $row.value) { throw 'Certificate identity did not round trip' } }`;
  const probe = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(probe.status, 0, probe.stderr);
});

test('publisher map matches a trimmed display name with exact case', () => {
  assert.equal(proposedSignerPattern(' Microsoft '), foundPattern);
  assert.equal(proposedSignerPattern('microsoft'), 'CN="microsoft", O="microsoft"');
});

test('publisher diagnostics use the exact CN and O and preserve the observed issuer', () => {
  assert.deepEqual(parsePublisherMismatch(message, trustRecipe), {
    signatureStatus: 'Valid',
    actualCN: 'Microsoft Corporation',
    actualO: 'Microsoft Corporation',
    actualIssuer: issuer,
    expectedCN: 'Microsoft',
    expectedO: 'Microsoft',
    expectedPattern: shortPattern,
    expectedIssuer: '',
    mismatches: ['CN', 'O'],
  });
  const onlyCN = 'CN="Microsoft", O="Microsoft Corporation"';
  assert.deepEqual(
    parsePublisherMismatch(message.replace(shortPattern, onlyCN), {
      ...trustRecipe,
      signerPattern: onlyCN,
    }).mismatches,
    ['CN'],
  );
});

test('publisher diagnostics identify an issuer-only mismatch and show the old pin', () => {
  const details = parsePublisherMismatch(message.replace(shortPattern, foundPattern), {
    ...trustRecipe,
    signerPattern: foundPattern,
    signerIssuer: previousIssuer,
  });
  assert.deepEqual(details.mismatches, ['issuer']);
  assert.equal(details.expectedIssuer, previousIssuer);
  assert.equal(details.actualIssuer, issuer);
});

test('publisher diagnostics reject invalid signatures, malformed messages and unrelated recipe evidence', () => {
  for (const value of [
    null,
    'Installer publisher mismatch.',
    message.replace('Signature is Valid', 'Signature is NotTrusted'),
    message.replace('O=Microsoft Corporation, L=', 'O=, L='),
    message.replace('actual issuer:', 'some issuer:'),
    message + '\nextra',
  ])
    assert.equal(parsePublisherMismatch(value, trustRecipe), undefined);
  assert.equal(
    parsePublisherMismatch(message, { ...trustRecipe, requireSignature: false }),
    undefined,
  );
  assert.equal(
    parsePublisherMismatch(message, { ...trustRecipe, signerPattern: foundPattern }),
    undefined,
  );
});

async function fixture(t) {
  const now = Date.parse('2026-11-01T12:00:00Z'),
    password = 'testing password 123';
  t.mock.timers.enable({ apis: ['Date'], now });
  let failure = message;
  const { app, store, worker } = createApplication({
    dataDir: tempDir('publisher-trust-'),
    password,
    now: () => Date.now(),
    graph: { credentials: (tenant) => ({ directoryId: tenant.directoryId }), list: async () => [] },
    runner: async (_root, action, input) => {
      if (action === 'Discover') return releaseInfo;
      assert.equal(action, 'Build');
      if (input.recipe.signerPattern === shortPattern || failure !== message) throw Error(failure);
      mkdirSync(input.outputRoot, { recursive: true });
      const packagePath = join(input.outputRoot, 'fixture.intunewin');
      writeFileSync(packagePath, 'fixture');
      return { packagePath, packageBytes: 7 };
    },
  });
  worker.catalogue = null;
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = async (role) => {
    if (role !== 'admin' && !store.get('user', role))
      store.put('user', {
        id: role,
        username: role,
        name: role,
        role,
        tenantIds: ['local'],
        passwordHash: passwordHash(password),
      });
    const response = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: role, password }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const headers = {
      cookie: response.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': (await response.json()).csrf,
      'content-type': 'application/json',
    };
    return async (path, method = 'GET', body) => {
      const result = await fetch(base + path, { method, headers, body: JSON.stringify(body) });
      return { status: result.status, body: await result.json() };
    };
  };
  const saveRecipe = (changes = {}, tenantId = 'local') => {
    const starter = store
      .all('recipe', tenantId)
      .find((recipe) => recipe.signerPattern === foundPattern);
    return store.put('recipe', {
      ...catalogueRecipe,
      ...(!changes.profileName && starter),
      ...trustRecipe,
      ...changes,
      tenantId,
    });
  };
  const saveRelease = (recipe, changes = {}) =>
    store.put('release', {
      id: `${recipe.tenantId}:${recipe.id}`,
      tenantId: recipe.tenantId,
      recipeId: recipe.id,
      ...releaseInfo,
      discoveryKey: discoveryKey(recipe),
      checkedAt: new Date().toISOString(),
      ...changes,
    });
  const failedBuild = async (changes = {}, error = message, payload = {}) => {
    failure = error;
    const recipe = saveRecipe(changes);
    const queued = worker.enqueue(
      'build',
      'local',
      {
        recipeId: recipe.id,
        recipe,
        settings: defaults,
        release: saveRelease(recipe),
        ...payload,
      },
      'automatic',
    );
    await worker.run(queued);
    const job = store.get('job', queued.id, 'local');
    assert.equal(job.status, 'failed');
    assert.equal(job.error, error);
    return { recipe, job, path: `/tenants/local/jobs/${job.id}/trust-publisher` };
  };
  return {
    store,
    worker,
    login,
    failedBuild,
    saveRecipe,
    saveRelease,
    moveClock: () => t.mock.timers.setTime(Date.now() + 1000),
  };
}

const confirmation = (job, replaceIssuer = false) => {
  const { actualCN, actualO, actualIssuer, expectedPattern, expectedIssuer } = job.details;
  return { actualCN, actualO, actualIssuer, expectedPattern, expectedIssuer, replaceIssuer };
};

test('trust approval writes one customer recipe, audits the change and queues an operator build', async (t) => {
  const { store, login, failedBuild } = await fixture(t);
  const admin = await login('admin');
  const library = store.put('library', {
    recipe: { ...catalogueRecipe, ...trustRecipe },
    revision: 1,
  });
  store.put('tenant', { id: 'another', name: 'Another customer' });
  const other = store.put('recipe', {
    ...catalogueRecipe,
    ...trustRecipe,
    tenantId: 'another',
    libraryId: library.id,
  });
  const { recipe, job, path } = await failedBuild({ libraryId: library.id });
  assert.equal(job.code, 'INSTALLER_PUBLISHER_MISMATCH');
  const overview = await admin('/tenants/local/attention');
  assert.equal(overview.status, 200);
  const matching = overview.body.items.filter((item) => item.recipeId === recipe.id);
  assert.equal(matching.length, 1);
  assert.deepEqual(matching[0].action, { type: 'job', id: job.id, label: 'Review publisher' });
  assert.deepEqual((await admin(`/tenants/local/jobs/${job.id}`)).body.details, job.details);
  const response = await admin(path, 'POST', confirmation(job));
  assert.equal(response.status, 202, JSON.stringify(response.body));
  const updated = store.get('recipe', recipe.id, 'local'),
    queued = store.get('job', response.body.id, 'local');
  assert.equal(updated.signerPattern, foundPattern);
  assert.equal(updated.signerIssuer, undefined);
  assert.equal(queued.kind, 'build');
  assert.equal(queued.status, 'queued');
  assert.equal(queued.origin, 'operator');
  assert.equal(queued.payload.recipe.signerPattern, foundPattern);
  assert.notEqual(queued.payload.buildKey, job.payload.buildKey);
  assert.equal(queued.payload.automatic, undefined);
  assert.equal(store.get('job', job.id, 'local').error, message);
  assert.deepEqual(store.get('library', library.id), library);
  assert.deepEqual(store.get('recipe', other.id, 'another'), other);
  const audit = store.db
    .prepare("SELECT actor, tenant, detail FROM audit WHERE action = 'recipe.updated'")
    .get();
  assert.equal(audit.actor, 'admin');
  assert.equal(audit.tenant, 'local');
  assert.deepEqual(JSON.parse(audit.detail), {
    recipeId: recipe.id,
    profileName: recipe.profileName,
    source: 'publisher-trust',
    jobId: job.id,
    before: { signerPattern: shortPattern, signerIssuer: '' },
    after: { signerPattern: foundPattern, signerIssuer: '' },
  });
  assert.equal((await admin(path, 'POST', confirmation(job))).status, 409);
});

test('approving the publisher of an automatic update build keeps the new build automatic', async (t) => {
  const { store, login, failedBuild } = await fixture(t);
  const admin = await login('admin');
  const { job, path } = await failedBuild({}, message, { automatic: true });
  assert.equal(job.payload.automatic, true);
  const response = await admin(path, 'POST', confirmation(job));
  assert.equal(response.status, 202, JSON.stringify(response.body));
  const queued = store.get('job', response.body.id, 'local');
  // Publishing after a build follows the update policy only for an automatic build.
  assert.equal(queued.payload.automatic, true);
  assert.equal(queued.payload.retryOf, job.id);
});

test('a publisher whose name looks like a service failure can be approved', async (t) => {
  const { store, login, failedBuild } = await fixture(t);
  const admin = await login('admin');
  const { recipe, job, path } = await failedBuild(
    {},
    evidenceMessage('CN=Graph 400 Research, O=Graph 400 Research, C=US'),
  );
  // The console sends back the evidence it was given.
  const { details } = (await admin(`/tenants/local/jobs/${job.id}`)).body;
  assert.equal(details.actualCN, 'Graph 400 Research');
  const response = await admin(path, 'POST', confirmation({ ...job, details }));
  assert.equal(response.status, 202, JSON.stringify(response.body));
  assert.equal(
    store.get('recipe', recipe.id, 'local').signerPattern,
    'CN="Graph 400 Research", O="Graph 400 Research"',
  );
});

test('a stopped guided deployment retries its own checkpoint with the approved publisher', async (t) => {
  const { store, worker, login, saveRecipe } = await fixture(t);
  const admin = await login('admin');
  const tenant = store.put('tenant', {
    id: randomUUID(),
    directoryId: randomUUID(),
    name: 'Test customer',
    settings: defaults,
  });
  const recipe = saveRecipe({}, tenant.id),
    guided = worker.guidedDeployment;
  const flow = await guided.start(
    tenant.id,
    {
      recipeId: recipe.id,
      revision: (await guided.preview(tenant.id, recipe.id)).revision,
      requestId: randomUUID(),
      purpose: 'upload',
      future: 'keep',
    },
    'admin',
  );
  await guided.tick();
  await worker.run(store.get('job', store.get('deploymentFlow', flow.id).jobId));
  await guided.tick();
  const jobId = store.get('deploymentFlow', flow.id).jobId;
  await worker.run(store.get('job', jobId));
  await guided.tick();
  assert.equal(store.get('deploymentFlow', flow.id).status, 'attention');
  const job = store.get('job', jobId);
  const path = `/tenants/${tenant.id}/jobs/${jobId}/trust-publisher`;
  const interrupted = t.mock.method(worker, 'enqueue', () => {
    throw Object.assign(Error('Fixture queue failure'), { status: 503 });
  });
  assert.equal((await admin(path, 'POST', confirmation(job))).status, 503);
  interrupted.mock.restore();
  assert.equal(store.get('recipe', recipe.id).signerPattern, shortPattern);
  assert.equal(store.get('deploymentFlow', flow.id).jobId, job.id);
  assert.ok(!store.events(tenant.id).some((event) => event.action === 'recipe.updated'));
  const response = await admin(path, 'POST', confirmation(job));
  assert.equal(response.status, 202, JSON.stringify(response.body));
  const resumed = store.get('deploymentFlow', flow.id),
    queued = store.get('job', response.body.id);
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.jobId, queued.id);
  assert.equal(queued.payload.guidedId, flow.id);
  assert.equal(queued.payload.retryOf, jobId);
  assert.equal(queued.payload.recipe.signerPattern, foundPattern);
  assert.equal(queued.origin, 'operator');
  await worker.run(queued);
  assert.equal(store.get('job', queued.id).status, 'succeeded');
});

test('workflow markers without a resumable build never launch standalone work', async (t) => {
  const { store, login, failedBuild } = await fixture(t);
  const admin = await login('admin');
  const { recipe, job, path } = await failedBuild();
  for (const [payload, expected] of [
    [{ campaignId: 'legacy' }, /legacy campaign.*Application sets/],
    [{ mspBulkTargetId: 'bulk' }, /bulk assignment.*Application sets/],
  ]) {
    store.put('job', { ...job, payload: { ...job.payload, ...payload } });
    const response = await admin(path, 'POST', confirmation(job));
    assert.equal(response.status, 400);
    assert.match(response.body.error, expected);
  }
  assert.equal(store.get('recipe', recipe.id).signerPattern, shortPattern);
  assert.deepEqual(
    store.all('job', 'local').map((record) => record.id),
    [job.id],
  );
});

test('an Application sets campaign resumes its own target with the approved customer publisher', async (t) => {
  const { store, worker, login } = await fixture(t);
  const admin = await login('admin'),
    management = worker.mspManagement;
  const tenant = store.put('tenant', {
    id: randomUUID(),
    directoryId: randomUUID(),
    name: 'Test customer',
    settings: defaults,
    connectionStatus: 'connected',
  });
  const library = management.saveLibrary(
    { recipe: { ...catalogueRecipe, ...trustRecipe, profileName: 'Publisher fixture' } },
    'admin',
  );
  const set = management.saveSet({ name: 'Publisher fixture', libraryIds: [library.id] }, 'admin');
  const p = await management.preview(
    { appSetId: set.id, tenantIds: [tenant.id], stage: 'build' },
    'admin',
  );
  assert.equal(p.ready, 1, JSON.stringify(p.targets.map((target) => target.errors)));
  const campaign = await management.commit(
    {
      planId: p.id,
      revision: p.revision,
      operationKey: randomUUID(),
      targetIds: [p.targets[0].id],
    },
    'admin',
  );
  await management.tick();
  await worker.run(store.all('job', tenant.id).find((j) => j.kind === 'discover'));
  await management.tick();
  const job = store.all('job', tenant.id).find((j) => j.kind === 'build');
  await worker.run(job);
  await management.tick();
  const failed = store.get('job', job.id),
    targetId = job.payload.campaignTargetId;
  assert.equal(store.get('campaignTarget', targetId).status, 'failed');
  const response = await admin(
    `/tenants/${tenant.id}/jobs/${job.id}/trust-publisher`,
    'POST',
    confirmation(failed),
  );
  assert.equal(response.status, 202, JSON.stringify(response.body));
  const target = store.get('campaignTarget', targetId),
    queued = store.get('job', response.body.id);
  assert.equal(target.checkpoints.build.jobId, queued.id);
  assert.equal(queued.payload.campaignId, campaign.id);
  assert.equal(queued.payload.campaignTargetId, targetId);
  assert.equal(queued.payload.recipe.signerPattern, foundPattern);
  assert.equal(queued.origin, 'operator');
  assert.equal(store.get('library', library.id).recipe.signerPattern, shortPattern);
  assert.equal(
    store.get('enrollment', target.enrollmentId).fieldOwnership.signerPattern.owner,
    'customer',
  );
  await worker.run(queued);
  await management.tick();
  assert.equal(store.get('campaignTarget', targetId).status, 'completed');
});

for (const reason of [
  'resolved job',
  'newer successful package',
  'different current installer',
  'stale discovery',
]) {
  test(`publisher approval refuses ${reason}`, async (t) => {
    const { store, login, failedBuild, saveRelease, moveClock } = await fixture(t);
    const admin = await login('admin');
    const { recipe, job, path } = await failedBuild();
    moveClock();
    const at = new Date().toISOString();
    if (reason === 'resolved job')
      store.put('job', { ...job, id: 'verified-success', status: 'succeeded', finishedAt: at });
    if (reason === 'newer successful package')
      store.put('build', {
        id: 'retained-package',
        recipeId: recipe.id,
        tenantId: recipe.tenantId,
        release: { version: '2.0' },
        createdAt: at,
      });
    if (reason === 'different current installer')
      saveRelease(recipe, { uri: releaseInfo.uri + '?different' });
    if (reason === 'stale discovery') saveRelease(recipe, { checkedAt: '2026-10-30T12:00:00Z' });
    const response = await admin(path, 'POST', confirmation(job));
    assert.equal(response.status, 409);
    assert.equal(response.body.code, 'PUBLISHER_TRUST_CHANGED');
    assert.equal(store.get('recipe', recipe.id).signerPattern, shortPattern);
  });
}

test('invisible certificate characters block approval while non-Latin names can be trusted', async (t) => {
  const { store, login, failedBuild } = await fixture(t);
  const admin = await login('admin');
  for (const [name, subject, issuerName] of [
    ['zero width', 'CN=Example\u200B Corporation, O=Example'],
    ['bidi', 'CN=Example, O=\u202EOrganization'],
    ['issuer', 'CN=Example, O=Example', 'CN=Issuer\uFEFF'],
    ['no-break space', 'CN=Example\u00A0Corporation, O=Example'],
    ['blank filler', 'CN=Example, O=Example\u3164'],
  ]) {
    const { job, path } = await failedBuild(
      { profileName: name, isDefaultProfile: false },
      evidenceMessage(subject, issuerName),
    );
    const response = await admin(path, 'POST', confirmation(job));
    assert.equal(response.status, 400, JSON.stringify(response.body));
    assert.match(response.body.error, /invisible characters.*application settings/);
  }
  const { recipe, job, path } = await failedBuild(
    {},
    evidenceMessage('CN=日本語商事, O=日本語商事'),
  );
  const response = await admin(path, 'POST', confirmation(job));
  assert.equal(response.status, 202, JSON.stringify(response.body));
  assert.equal(store.get('recipe', recipe.id).signerPattern, 'CN="日本語商事", O="日本語商事"');
});

test('trust approval enforces role, customer scope, snapshot freshness and confirmed evidence', async (t) => {
  const { store, login, failedBuild } = await fixture(t);
  const admin = await login('admin'),
    operator = await login('operator'),
    viewer = await login('viewer');
  store.put('tenant', { id: 'another', name: 'Another customer' });
  const { recipe, job, path } = await failedBuild();
  for (const request of [operator, viewer]) {
    assert.equal((await request(path, 'POST', confirmation(job))).status, 403);
    assert.deepEqual((await request(`/tenants/local/jobs/${job.id}`)).body.details, job.details);
  }
  assert.equal(
    (await admin(path.replace('/local/', '/another/'), 'POST', confirmation(job))).status,
    404,
  );
  assert.equal(
    (await admin(path, 'POST', { ...confirmation(job), actualO: 'Other evidence' })).status,
    409,
  );
  store.put('recipe', { ...recipe, name: 'Changed during review' });
  assert.equal((await admin(path, 'POST', confirmation(job))).status, 409);
  store.put('recipe', { ...recipe, signerPattern: foundPattern });
  assert.equal((await admin(path, 'POST', confirmation(job))).status, 409);
  assert.equal(store.all('job', 'local').length, 1);
});

test('trust approval refuses a wildcard, invalid signature or out-of-schema exact identity', async (t) => {
  const { store, login, failedBuild } = await fixture(t);
  const admin = await login('admin');
  for (const [error, status] of [
    [
      message.replace('CN=Microsoft Corporation, O=Microsoft Corporation', 'CN=Other*, O=Other'),
      400,
    ],
    [
      message.replace(
        'CN=Microsoft Corporation, O=Microsoft Corporation',
        `CN=${'A'.repeat(96)}, O=${'B'.repeat(96)}`,
      ),
      400,
    ],
    [message.replace('Signature is Valid', 'Signature is NotTrusted'), 400],
  ]) {
    const { recipe, job, path } = await failedBuild(
      { profileName: `Test ${store.all('recipe').length + 1}`, isDefaultProfile: false },
      error,
    );
    const response = await admin(
      path,
      'POST',
      confirmation(job.details ? job : { details: parsePublisherMismatch(message, trustRecipe) }),
    );
    assert.equal(response.status, status);
    if (error.includes('AAAAAAAA')) assert.match(response.body.error, /signerPattern/);
    assert.equal(store.get('recipe', recipe.id, 'local').signerPattern, shortPattern);
  }
  const legacy = '*Microsoft*';
  const { job, path, recipe } = await failedBuild(
    { profileName: 'Legacy', isDefaultProfile: false, signerPattern: legacy },
    message.replace(shortPattern, legacy),
  );
  assert.equal((await admin(path, 'POST', confirmation(job))).status, 400);
  const attention = async () =>
    (await admin('/tenants/local/attention')).body.items.filter(
      (item) => item.recipeId === recipe.id,
    );
  assert.deepEqual(
    (await attention()).map((item) => item.action.type),
    ['job'],
  );
  store.put('job', { ...job, payload: { ...job.payload, guidedId: 'guided' } });
  store.put('deploymentFlow', {
    id: 'guided',
    tenantId: 'local',
    recipeId: recipe.id,
    jobId: job.id,
    status: 'attention',
  });
  assert.deepEqual(
    (await attention()).map((item) => item.action),
    [{ type: 'job', id: job.id, label: 'Review publisher' }],
  );
  store.remove('deploymentFlow', 'guided');
  store.put('job', { ...job, dismissedAt: job.finishedAt });
  store.put('recipe', { ...recipe, signerPattern: 'Legacy publisher text' });
  assert.deepEqual(
    (await attention()).map((item) => item.kind),
    ['signer'],
  );
  assert.deepEqual((await attention())[0].action, {
    type: 'edit-profile',
    id: recipe.id,
    signer: {
      publisher: recipe.publisher,
      current: 'Legacy publisher text',
      suggestion: cataloguedSignerPattern(recipe.publisher),
    },
    href: `#application/${recipe.id}/settings`,
    label: 'Review publisher',
  });
  assert.ok(store.all('job', 'local').every((job) => job.status === 'failed'));
});

test('an issuer mismatch requires an explicit decision to replace the existing pin', async (t) => {
  const { store, login, failedBuild } = await fixture(t);
  const admin = await login('admin');
  const { recipe, job, path } = await failedBuild(
    { signerPattern: foundPattern, signerIssuer: previousIssuer },
    message.replace(shortPattern, foundPattern),
  );
  assert.equal((await admin(path, 'POST', confirmation(job))).status, 400);
  assert.equal(store.get('recipe', recipe.id, 'local').signerIssuer, previousIssuer);
  assert.equal((await admin(path, 'POST', confirmation(job, true))).status, 202);
  assert.equal(store.get('recipe', recipe.id, 'local').signerIssuer, issuer);
  const audit = store.events('local').find((event) => event.action === 'recipe.updated').detail;
  assert.deepEqual(audit.before, { signerPattern: foundPattern, signerIssuer: previousIssuer });
  assert.deepEqual(audit.after, { signerPattern: foundPattern, signerIssuer: issuer });
});
