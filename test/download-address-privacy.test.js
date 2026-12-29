import test from 'node:test';
import assert from 'node:assert/strict';
import crypto, { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { automationActions } from '../server/automation-identities.js';
import { discoveryKey } from '../server/domain.js';
import { installationPlan } from '../server/installation-context.js';
import {
  address,
  at,
  createAddressFixture,
  customer,
  holdsSecret,
  readable,
  secret,
  signed,
} from './address-credentials-fixture.js';
import { certificate } from './fake-identity-provider.js';

/** @returns {{method: string, path: string, layer: any}[]} Every registered route of the application. */
function registeredRoutes(app) {
  const routes = [];
  const visit = (stack, base) => {
    for (const layer of stack)
      if (layer.route)
        for (const method of Object.keys(layer.route.methods))
          routes.push({ method: method.toUpperCase(), path: base + layer.route.path, layer });
      else if (layer.handle?.stack) {
        const paths = layer.handle.stack.map((inner) => String(inner.route?.path));
        visit(
          layer.handle.stack,
          paths.includes('/openapi.json') ? '/api/automation/v1' : '/api/tenants/:tenantId',
        );
      }
  };
  visit(app.router.stack, '');
  return routes;
}

/** Keeps what a handler gave to `res.json`, before the filter. */
function probeAnswers(app) {
  const probe = { body: undefined },
    layer = app.router.stack.find(({ handle }) => handle.name === 'hideCredentials'),
    filter = layer?.handle;
  if (layer)
    layer.handle = (req, res, next) =>
      filter(req, res, () => {
        const json = res.json;
        res.json = function (body) {
          probe.body = JSON.stringify(body);
          return json.call(this, body);
        };
        next();
      });
  return probe;
}

/** Records of the kinds that no short flow creates, with an address in each text that can hold one. */
function plantRecords(f, { recipe, build, job }) {
  const { address, signed } = f,
    { store } = f.app,
    { id: tenantId, directoryId } = f.tenant,
    text = `Failed at ${address} and ${signed}`,
    release = store.get('release', `${tenantId}:${recipe.id}`),
    appId = f.graph.add(f.tenant.id, randomUUID(), 'Example application').id;
  Object.assign(f.graph.appsByTenant.get(f.tenant.id + ':' + appId), {
    description: text,
    informationUrl: address,
    privacyInformationUrl: signed,
    installCommandLine: 'setup.exe /source:' + address,
    uninstallCommandLine: 'setup.exe /x',
    notes: text,
    detectionRules: [
      { scriptContent: Buffer.from(`Test-Path '${signed}'`, 'utf16le').toString('base64') },
      { scriptContent: Buffer.from('# plain\n' + text).toString('base64') },
      { scriptContent: Buffer.from(`Write-Output 'no address in this script'`).toString('base64') },
    ],
  });
  const scope = { tenantId, recipeId: recipe.id, directoryId, createdAt: at },
    ids = { appId, flow: randomUUID(), campaign: 'fixture-campaign', target: 'fixture-target' };
  const publication = store.put('publication', {
    ...scope,
    id: randomUUID(),
    buildId: build.id,
    appId,
    name: recipe.name,
    version: '1.2.3',
    release,
    configurationStatus: 'failed',
    configurationError: text,
  });
  store.put('deploymentFlow', {
    ...scope,
    id: ids.flow,
    recipeName: recipe.name,
    purpose: 'upload',
    future: 'keep',
    status: 'attention',
    step: 'build',
    error: text,
    jobId: job.id,
    jobs: [job.id],
    requestHash: 'REQUEST-HASH',
    reviewedRelease: { version: '1.2.3' },
    approval: { release },
  });
  const target = {
    ...scope,
    id: ids.target,
    customerName: 'Customer',
    recipe,
    desiredRecipe: recipe,
    diff: [{ path: 'manualUrl', before: address, after: signed }],
    status: 'failed',
    error: text,
    checkpoints: { discover: { result: release }, build: { result: build } },
  };
  store.put('campaignTarget', { ...target, campaignId: ids.campaign });
  store.put('campaign', {
    id: ids.campaign,
    appSetName: 'Example campaign',
    input: { stage: 'build' },
    status: 'active',
    createdAt: at,
    targets: [target],
  });
  const rollout = store.put('rollout', {
    ...scope,
    id: randomUUID(),
    publicationId: publication.id,
    appId,
    status: 'paused',
    error: text,
    rings: [
      {
        name: 'Pilot',
        status: 'failed',
        error: text,
        target: 'groups',
        groupIds: [],
        intent: 'required',
      },
    ],
  });
  store.audit('worker', tenantId, 'build.failed', { error: text, release });
  return { ...ids, publication: publication.id, rollout: rollout.id };
}

/** Routes that this store does not fill. The next test fills the answer of each of them. */
const needs = {
  provider: 'needs an identity provider',
  device: 'needs a device that Intune has reported',
  work: 'needs work of this kind in progress',
  source: 'needs an uploaded installer',
  external: 'needs Windows or a live directory',
  platform: 'needs an identity that manages this installation',
  refused: 'refuses this publication, whose configuration failed',
};
const notAnswered = Object.fromEntries(
  Object.entries({
    '/auth/providers/:id/metadata': needs.provider,
    '/automation/v1/customers/:tenantId/drift-jobs/:id': needs.work,
    '/automation/v1/customers/:tenantId/drift-plans/:id': needs.work,
    '/automation/v1/customers/:tenantId/jobs/:id': needs.work,
    '/automation/v1/customers/:tenantId/operations/:kind/plans/:id': needs.work,
    '/automation/v1/customers/:tenantId/profile-plans/:id': needs.work,
    '/automation/v1/platform-certificate': needs.platform,
    '/automation/v1/platform-certificate/deployments/:deploymentId': needs.platform,
    '/automation/v1/platform-updates': needs.platform,
    '/library/:id/packages/:buildId/download': needs.source,
    '/tenants/:tenantId/automation/operations/:kind/plans/:id': needs.work,
    '/tenants/:tenantId/builds/:id/content-refresh-preview': needs.refused,
    '/tenants/:tenantId/builds/:id/update-preview/:publicationId': needs.refused,
    '/tenants/:tenantId/builds/:id/validation-request': needs.external,
    '/tenants/:tenantId/custom-source-versions/:id/deletion-preview': needs.source,
    '/tenants/:tenantId/custom-uploads/:id': needs.source,
    '/tenants/:tenantId/customer-reports/branding/logo': needs.source,
    '/tenants/:tenantId/deployments/:appId/reporting/devices/:deviceId': needs.device,
    '/tenants/:tenantId/deployments/:appId/reporting/users/:userId': needs.device,
    '/tenants/:tenantId/device-lookup': needs.device,
    '/tenants/:tenantId/directory-change-preview': needs.external,
    '/tenants/:tenantId/intune-configuration/lookup/:kind': needs.external,
    '/tenants/:tenantId/publications/:id/report': needs.device,
    '/tenants/:tenantId/recipes/:id/inheritance-preview': needs.refused,
    '/tenants/:tenantId/recipes/:id/inheritance-preview/:publicationId': needs.refused,
    '/tenants/:tenantId/rings/deletion': needs.work,
    '/tenants/:tenantId/signing/certificates': needs.external,
    '/tenants/:tenantId/software-discovery/:id/devices': needs.device,
    '/tenants/:tenantId/stopped-updates/:id': needs.work,
    '/tenants/:tenantId/troubleshooting/:appId/devices/:deviceId': needs.device,
    '/tenants/:tenantId/update-health/issues/:id': needs.work,
    '/tenants/:tenantId/version-transitions/:id': needs.work,
  }).map(([path, reason]) => ['/api' + path, reason]),
);
/** Successful answers that are not JSON, so the filter for JSON does not see them. */
const otherFormats = {
  '/api/operations-guide': 'a file of the product',
  '/api/tenants/:tenantId/builds/:id/download': 'the package itself',
  '/api/tenants/:tenantId/builds/:id/icon': 'an image',
  '/api/tenants/:tenantId/customer-reports/:id/artifact/:format': 'filtered before it is written',
  '/api/tenants/:tenantId/notifications/preview/html': 'filtered before it is written',
};

/** A console that can answer every GET route that needs neither Windows nor a live directory. */
async function filledConsole(t, credential = undefined) {
  const f = await createAddressFixture(t, credential),
    { address, signed } = f,
    { store } = f.app,
    operator = await f.session('operator');
  const create = async (body) => {
    const saved = await operator(customer + '/recipes', 'POST', body);
    assert.equal(saved.status, 201, saved.text);
    await f.run(undefined, saved.data.id);
    const queued = await operator(`${customer}/recipes/${saved.data.id}/build`, 'POST', {});
    assert.equal(queued.status, 202, queued.text);
    await f.run(queued.data.id);
    return {
      recipe: store.get('recipe', saved.data.id),
      build: store.get('build', queued.data.id),
      job: store.get('job', queued.data.id),
    };
  };
  const evergreen = await create(f.evergreen),
    made = await create(f.manual);
  assert.equal(made.build.release.uri, address);
  assert.equal(made.build.release.discoveryKey, discoveryKey(made.recipe));
  assert.deepEqual(made.build.installationPlan, installationPlan(made.recipe, made.build.release));
  assert.equal(evergreen.build.release.metadata.URI, address);
  // The source has no installer for this context, so its answer is kept as evidence.
  const stopped = await operator(customer + '/recipes', 'POST', {
    ...f.evergreen,
    installContext: 'user',
    profileName: 'For the user',
  });
  await f.run(undefined, stopped.data.id);
  assert.equal(
    store.get('sourceIssue', 'customer:' + stopped.data.id).evidence.variants[0].uri,
    address,
  );
  const issue = store.get('sourceIssue', 'customer:' + stopped.data.id),
    dismissed = await operator(
      `${customer}/recipes/${stopped.data.id}/source-issue/dismiss`,
      'POST',
      { fingerprint: issue.fingerprint },
    );
  assert.equal(dismissed.status, 200, dismissed.text);
  const library = await (await f.session('admin'))('/library', 'POST', { recipe: f.manual });
  assert.equal(library.status, 201, library.text);
  const planted = plantRecords(f, made);
  const appSet = await (
    await f.session('admin')
  )('/app-sets', 'POST', { name: 'Example set', libraryIds: [library.data.id] });
  assert.equal(appSet.status, 200, appSet.text);
  const { id: reportId } = f.app.customerReports.create(
    'customer',
    f.app.customerReports.defaultPeriod('customer'),
    'admin',
  );
  const report = store.get('customerReport', reportId);
  store.put('customerReport', {
    ...report,
    report: { ...report.report, customer: { ...report.report.customer, name: signed } },
  });
  const { token } = f.app.automationIdentities.create(
    {
      name: 'Reader',
      tenantIds: ['customer'],
      actions: automationActions.filter((action) => !action.startsWith('platform')),
      expiresAt: '2026-12-30T00:00:00.000Z',
    },
    'admin',
  );
  const ids = {
    tenants: 'customer',
    customers: 'customer',
    recipes: made.recipe.id,
    profiles: made.recipe.id,
    'app-details': made.recipe.id,
    'update-companion': made.recipe.id,
    'source-issue': stopped.data.id,
    preview: made.recipe.id,
    builds: made.build.id,
    jobs: made.job.id,
    'package-jobs': made.job.id,
    'deployment-flows': planted.flow,
    publications: planted.publication,
    'inheritance-preview': planted.publication,
    'update-preview': planted.publication,
    deployments: planted.appId,
    troubleshooting: planted.appId,
    campaigns: planted.campaign,
    rollouts: planted.rollout,
    library: library.data.id,
    'app-sets': appSet.data.id,
    baselines: appSet.data.id,
    revisions: '1',
    'customer-reports': reportId,
    artifact: 'html',
    catalogue: 'evergreen',
  };
  const urlOf = (path) =>
    path === '/api/catalogue/:provider/:id/variants'
      ? `/catalogue/evergreen/${f.evergreenName}/variants`
      : path.endsWith('/source-issue')
        ? `${customer}/recipes/${stopped.data.id}/source-issue`
        : path
            .slice(4)
            .replace(
              /([^/]+)\/:[A-Za-z]+/g,
              (_match, kind) => `${kind}/${ids[kind] || randomUUID()}`,
            );
  const queries = {
    '/api/tenants/:tenantId/state': '?applicationFacts=1',
    '/api/storage/overview': '?tenantId=customer',
  };
  const routes = registeredRoutes(f.app.app).filter(({ path }) => path.startsWith('/api/'));
  assert.ok(routes.length > 400, 'the route list is complete');

  return { f, made, reportId, routes, token, urlOf: (path) => urlOf(path) + (queries[path] || '') };
}

test('only an editor gets the credential of a stored address, from every route', async (t) => {
  const { f, made, reportId, routes, token, urlOf } = await filledConsole(t),
    operator = await f.session('operator');
  const answered = new Set(),
    notJson = new Set(),
    leaks = new Set(),
    shown = new Set(),
    changed = new Set(),
    probe = probeAnswers(f.app.app);
  for (const role of ['nobody', 'viewer', 'portal', 'operator', 'admin']) {
    const api = await f.session(role),
      editor = ['operator', 'admin'].includes(role);
    for (const { method, path } of routes) {
      const automation = path.startsWith('/api/automation/v1/');
      if (method !== 'GET' || (automation && role !== 'admin')) continue;
      probe.body = undefined;
      const answer = await api(
        urlOf(path),
        'GET',
        undefined,
        automation ? { cookie: '', Authorization: 'Bearer ' + token } : {},
      );
      if (answer.status === 200) answered.add(path);
      const json = /^application\/json/.test(answer.headers.get('content-type'));
      if (answer.status === 200 && !json) notJson.add(path);
      const complete = automation ? /\/customers\/:tenantId\/profile/.test(path) : editor && json;
      if (complete) {
        // What the handler answered, byte for byte.
        if (json && answer.text !== probe.body) changed.add(`${role} ${path}`);
        if (editor && holdsSecret(answer.text)) shown.add(path);
      } else if (holdsSecret(answer.text)) leaks.add(`${automation ? 'automation' : role} ${path}`);
      if (role === 'viewer' && answer.text.includes('[redacted]')) shown.add('viewer ' + path);
      if (automation && !complete && answer.text.includes('[redacted]'))
        shown.add('automation ' + path);
      if (role === 'portal' && answer.status === 200)
        assert.match(
          path,
          /^\/api\/(?:health|auth\/options|session|tenants|tenants\/:tenantId\/customer-reports.*)$/,
        );
    }
  }
  assert.deepEqual([...leaks], []);
  assert.deepEqual([...changed], [], 'an editor gets what the route answered');
  const unanswered = routes
    .filter(({ method, path }) => method === 'GET' && !answered.has(path))
    .map(({ path }) => path);
  assert.deepEqual(
    unanswered.filter((path) => !notAnswered[path]),
    [],
    'every route gave an answer or has a reason',
  );
  assert.deepEqual(
    // Windows can answer a route that needs it.
    Object.keys(notAnswered).filter(
      (path) => notAnswered[path] !== needs.external && !unanswered.includes(path),
    ),
    [],
    'no reason is out of date',
  );
  assert.deepEqual([...notJson].sort(), Object.keys(otherFormats).sort());
  const sources = [
    '/msp',
    '/attention',
    '/campaigns/:id/targets',
    ...[
      'state',
      'attention',
      'jobs/:id',
      'jobs/activity',
      'builds/:id',
      'recipes/:id/source-issue',
      'deployment-flows',
      'deployment-flows/:id',
      'deployments/:appId',
    ].map((path) => '/tenants/:tenantId/' + path),
  ];
  assert.deepEqual(
    [...sources.flatMap((path) => ['/api' + path, 'viewer /api' + path])].filter(
      (path) => !shown.has(path),
    ),
    [],
    'an editor saw an address here, and a viewer saw it without its credential',
  );
  assert.deepEqual(
    [...shown].filter((path) => path.startsWith('automation ')),
    [],
  );
  const csv = await operator(`${customer}/customer-reports/${reportId}/artifact/csv`);
  assert.equal(csv.status, 200);
  assert.ok(!csv.text.includes(secret));
  const yaml = await operator(
    `/automation/v1/customers/customer/profiles/${made.recipe.id}/export?format=yaml&inline=preInstallScript`,
    'GET',
    undefined,
    { cookie: '', Authorization: 'Bearer ' + token },
  );
  assert.equal(yaml.status, 200, yaml.text);
  assert.ok(!yaml.text.includes(secret));
  assert.ok(
    (await operator(customer + '/state')).text.includes(readable),
    'an address without a credential stays readable',
  );
});

test('the answer of every route of every method follows the rule, also an error', async (t) => {
  const f = await createAddressFixture(t),
    text = `Failed at ${address} and ${signed}, see ${readable}`,
    record = {
      recipe: f.manual,
      release: { uri: signed, metadata: { URI: address, Nested: [{ Link: signed }] } },
      error: text,
      detectionRules: [{ scriptContent: Buffer.from(text, 'utf16le').toString('base64') }],
      [address]: 'an address as the name of a field',
    },
    routes = registeredRoutes(f.app.app).filter(({ path }) => path.startsWith('/api')),
    before = structuredClone(record);
  const stack = f.app.app.router.stack,
    filter = stack.findIndex((layer) => layer.handle.name === 'hideCredentials');
  assert.ok(
    filter >= 0 && stack.slice(0, filter).every((layer) => !layer.route && !layer.handle.stack),
    'nothing can answer before the filter',
  );
  assert.ok(routes.length > 400, 'the route list is complete');
  const sessions = {};
  for (const role of ['nobody', 'viewer', 'portal', 'operator', 'admin'])
    sessions[role] = await f.session(role);
  // Everything before the last handler stays: sessions, roles, customers and the parsers.
  let fail = false;
  for (const { method, layer } of routes) {
    const handler = layer.route.stack.filter((item) => item.method === method.toLowerCase()).at(-1);
    handler.handle = (_req, res, next) =>
      fail ? next(Object.assign(Error(text), { status: 409, details: record })) : res.json(record);
  }
  const { token } = f.app.automationIdentities.create(
    {
      name: 'Reader',
      tenantIds: ['customer'],
      actions: automationActions.filter((action) => !action.startsWith('platform')),
      expiresAt: '2026-12-30T00:00:00.000Z',
    },
    'admin',
  );
  const answered = new Set(),
    wrong = new Set(),
    full = JSON.stringify(record);
  for (const role of ['nobody', 'viewer', 'portal', 'operator', 'admin', 'automation']) {
    const api = sessions[role] || sessions.nobody;
    for (fail of [false, true])
      for (const { method, path } of routes) {
        if ((role === 'automation') !== path.startsWith('/api/automation/v1')) continue;
        const answer = await api(
          path
            .slice(4)
            .replace(':tenantId', 'customer')
            .replace(/:[A-Za-z]+/g, () => randomUUID()),
          method,
          method === 'GET' ? undefined : {},
          role === 'automation' ? { cookie: '', Authorization: 'Bearer ' + token } : {},
        );
        // A refusal before the handler holds nothing of the record.
        if (!answer.text.includes('downloads.example/other.msi')) {
          if (holdsSecret(answer.text)) wrong.add(`${role} ${method} ${path}`);
          continue;
        }
        assert.equal(answer.status, fail ? 409 : 200);
        answered.add(`${fail} ${method} ${path}`);
        const complete =
          role === 'automation'
            ? /\/customers\/:tenantId\/profile/.test(path)
            : ['operator', 'admin'].includes(role) &&
              // These run before the sign-in and know no user.
              !['/api/health', '/api/login', '/api/auth/options'].includes(path) &&
              !path.startsWith('/api/auth/ldap/');
        const right = !complete
          ? !holdsSecret(answer.text) && answer.text.includes(readable)
          : fail
            ? holdsSecret(answer.text)
            : answer.text === full;
        if (!right) wrong.add(`${role} ${method} ${path}`);
      }
  }
  assert.deepEqual([...wrong], []);
  assert.deepEqual(
    routes
      .flatMap(({ method, path }) => [`false ${method} ${path}`, `true ${method} ${path}`])
      .filter((name) => !answered.has(name)),
    [],
  );
  assert.deepEqual(record, before, 'the filter does not change an answer that others get too');
});

/**
 * The routes whose handler writes an answer without `res.json`, so the filter for JSON does not see it.
 * The test above replaces their handler; here they answer for real. The text of a PDF is compressed,
 * so only the HTML and CSV of the same filtered report prove its content.
 */
const withoutJson = {
  // A file of the product or of a package, sent from the disk.
  'GET /api/operations-guide': 'file',
  'GET /api/tenants/:tenantId/builds/:id/icon': 'file',
  'GET /api/tenants/:tenantId/builds/:id/download': 'download',
  'GET /api/library/:id/packages/:buildId/download': 'download',
  // Bytes or text made for this answer.
  'GET /api/tenants/:tenantId/customer-reports/:id/artifact/:format': 'bytes',
  'GET /api/tenants/:tenantId/customer-reports/branding/logo': 'bytes',
  'GET /api/tenants/:tenantId/notifications/preview/html': 'text',
  'GET /api/automation/v1/customers/:tenantId/profiles/:id/export': 'text',
  'GET /api/auth/providers/:id/metadata': 'text',
  'GET /auth/p/:id/start': 'sign-in address',
};

test('answers that are not JSON hold no credential, except a bound profile and the address of a sign-in', async (t) => {
  const f = await createAddressFixture(t),
    { store, authentication } = f.app,
    operator = await f.session('operator'),
    admin = await f.session('admin');
  const direct = registeredRoutes(f.app.app).filter(({ method, layer }) =>
    /\.(?:send|sendFile|sendStatus|download|redirect|end|write|pipe|render)\(/.test(
      layer.route.stack
        .filter((item) => item.method === method.toLowerCase())
        .at(-1)
        .handle.toString(),
    ),
  );
  assert.deepEqual(
    direct.map(({ method, path }) => `${method} ${path}`).sort(),
    Object.keys(withoutJson).sort(),
  );

  const saved = await operator(customer + '/recipes', 'POST', f.manual);
  await f.run(undefined, saved.data.id);
  const queued = await operator(`${customer}/recipes/${saved.data.id}/build`, 'POST', {});
  await f.run(queued.data.id);
  const build = store.get('build', queued.data.id),
    library = await admin('/library', 'POST', { recipe: f.manual });
  store.put('build', { ...build, id: 'shared-build', tenantId: '', libraryId: library.data.id });
  const logoBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC';
  store.put('customerReportBranding', { id: 'msp', logoBase64, revision: 1 });
  const { id: reportId } = f.app.customerReports.create(
      'customer',
      f.app.customerReports.defaultPeriod('customer'),
      'admin',
    ),
    row = store.get('customerReport', reportId);
  store.put('customerReport', {
    ...row,
    report: { ...row.report, customer: { ...row.report.customer, name: signed } },
  });
  store.put('authProvider', {
    id: 'staff',
    tenantId: 'customer',
    name: 'Staff',
    type: 'saml',
    enabled: true,
    revision: 1,
    verifiedAt: at,
    accessTenantIds: ['customer'],
    rules: [],
    saml: {
      issuer: 'https://sign-in.example/idp',
      entityId: 'https://console.example/saml',
      entryPoint: address,
      certificates: [certificate],
    },
  });
  // The fixture has no HTTPS; the address of the console is not what this test is about.
  authentication.canonical = () => 'https://console.example';
  // The test certificate is made when the test starts, so only its validity needs the real clock.
  authentication.protocols.now = Date.now;
  const { token } = f.app.automationIdentities.create(
    {
      name: 'Reader',
      tenantIds: ['customer'],
      actions: ['profiles:read'],
      expiresAt: '2026-12-30T00:00:00.000Z',
    },
    'admin',
  );
  const bearer = { cookie: '', Authorization: 'Bearer ' + token };
  /** @type {[string, Record<string, string>, string, string, object?][]} */
  const answers = [
    ['GET /api/operations-guide', {}, '', 'text/plain'],
    ['GET /api/tenants/:tenantId/builds/:id/icon', { id: build.id }, '', 'image/png'],
    ['GET /api/tenants/:tenantId/builds/:id/download', { id: build.id }, '', 'octet-stream'],
    [
      'GET /api/library/:id/packages/:buildId/download',
      { id: library.data.id, buildId: 'shared-build' },
      '',
      'octet-stream',
    ],
    ...['html', 'csv', 'pdf'].map((format) => [
      'GET /api/tenants/:tenantId/customer-reports/:id/artifact/:format',
      { id: reportId, format },
      '',
      format,
    ]),
    ['GET /api/tenants/:tenantId/customer-reports/branding/logo', {}, '', 'image/png'],
    ['GET /api/tenants/:tenantId/notifications/preview/html', {}, '', 'text/html'],
    [
      'GET /api/automation/v1/customers/:tenantId/profiles/:id/export',
      { id: saved.data.id },
      '?format=yaml&inline=preInstallScript',
      'yaml',
      bearer,
    ],
    ['GET /api/auth/providers/:id/metadata', { id: 'staff' }, '', 'xml'],
  ];
  const answered = new Set();
  for (const [route, ids, query, type, headers] of answers) {
    const path = route
        .slice('GET /api'.length)
        .replace(/:(\w+)/g, (_match, name) => ({ tenantId: 'customer', ...ids })[name]),
      answer = await admin(path + query, 'GET', undefined, headers);
    assert.equal(answer.status, 200, route + ' ' + answer.text);
    assert.match(answer.headers.get('content-type'), RegExp(type), route);
    assert.ok(answer.text && !answer.text.includes(secret), route);
    answered.add(route);
  }
  // The scripts of a package are not shortened, so a viewer gets no package.
  const viewer = await f.session('viewer'),
    download = `${customer}/builds/${build.id}/download`;
  assert.equal((await operator(download)).status, 200);
  for (const method of ['GET', 'HEAD'])
    assert.equal((await viewer(download, method)).status, 403, method);
  assert.deepEqual((await viewer(download)).data, {
    error: 'Only operators and administrators can download packages.',
  });
  // Only an administrator gets it, for the page that the browser opens next.
  const started = await admin('/auth/providers/staff/test', 'POST', {});
  assert.equal(started.status, 200, started.text);
  const next = new URL(started.data.url);
  assert.equal(next.host + next.pathname, 'downloads.example/setup.msi');
  assert.ok(next.searchParams.has('SAMLRequest') && next.href.includes(secret));
  assert.equal((await operator('/auth/providers/staff/test', 'POST', {})).status, 403);
  const settings = await admin('/auth/settings');
  assert.ok(settings.text.includes(secret));
  assert.deepEqual(
    Object.keys(withoutJson).filter((route) => !answered.has(route)),
    // A visitor who signs in is sent to the same address; test/auth.test.js opens it.
    ['GET /auth/p/:id/start'],
  );
});

/** Every answer a viewer gets, with the same random identifiers and times in each console. */
async function viewerAnswers(t, credential) {
  let count = 0;
  const random = t.mock.method(
    crypto,
    'randomUUID',
    () => `00000000-0000-4000-8000-${String((count += 1)).padStart(12, '0')}`,
  );
  syncBuiltinESMExports();
  try {
    const { f, routes, urlOf } = await filledConsole(t, credential),
      viewer = await f.session('viewer'),
      answers = {};
    for (const { method, path } of routes)
      if (method === 'GET' && !path.startsWith('/api/automation/v1/'))
        answers[path] = (await viewer(urlOf(path))).text
          // A hash under the key of the process, and what is random in every session.
          .replace(/"[\w-]{22}"/g, '"keyed hash"')
          .replace(/"csrf":"[\w-]+"|"revision":"[\w-]{12}\.\d+"/g, '"random"');
    return answers;
  } finally {
    random.mock.restore();
    syncBuiltinESMExports();
  }
}

test('a viewer cannot tell from any answer which credential is stored', async (t) => {
  const first = await viewerAnswers(t, 'PLANTED-SECRET'),
    second = await viewerAnswers(t, 'ANOTHER-SECRET');
  assert.ok(Object.values(first).filter((text) => !text.startsWith('{"error"')).length > 80);
  for (const [path, text] of Object.entries(first)) assert.equal(second[path], text, path);
});

test('an answer follows the role and the session at the time it is sent', async (t) => {
  const { f, made } = await filledConsole(t),
    { store } = f.app,
    viewer = await f.session('viewer'),
    operator = await f.session('operator'),
    path = `${customer}/builds/${made.build.id}`,
    stored = structuredClone(store.get('build', made.build.id)),
    shows = async (api) => holdsSecret((await api(path)).text);
  // Turn by turn, so that a kept answer would show.
  for (let i = 0; i < 2; i++) {
    assert.equal(await shows(operator), true);
    assert.equal(await shows(viewer), false);
  }
  assert.deepEqual(store.get('build', made.build.id), stored);
  // The viewer sees one customer only, and edits nowhere.
  assert.equal((await viewer('/tenants/local/state')).status, 404);
  const row = store.get('user', 'operator');
  store.put('user', { ...row, role: 'viewer' });
  assert.equal(await shows(operator), false);
  store.put('user', row);
  assert.equal(await shows(operator), true);
  // While a slow answer is on its way, the role is taken away or the session ends.
  const { graph } = f,
    app = `${customer}/deployments/${[...graph.appsByTenant.values()][0].id}`,
    list = graph.list;
  assert.ok(holdsSecret((await operator(app)).text));
  for (const change of [
    () => store.put('user', { ...row, role: 'viewer' }),
    () => store.put('user', { ...row, portalOnly: true }),
    () => {
      for (const session of store.all('session'))
        if (session.userId === 'operator') store.remove('session', session.id);
    },
  ]) {
    t.mock.method(graph, 'list', function (...input) {
      change();
      return list.apply(this, input);
    });
    const answer = await operator(app);
    graph.list = list;
    assert.equal(answer.status, 200, answer.text);
    assert.ok(!holdsSecret(answer.text) && answer.text.includes('[redacted]'));
    store.put('user', row);
  }
  assert.equal((await operator(path)).status, 401);
});
