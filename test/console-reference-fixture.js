import { once } from 'node:events';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { closeAll, within } from './browser-fixture.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { tempDir } from './temp.js';

export const CONSOLE_NOW = Date.parse('2026-12-01T09:30:00.000Z');
export const LONG_CUSTOMER = 'Northwind Precision Manufacturing and Logistics · Central Europe';
const password = 'Console reference fixture 2026',
  at = new Date(CONSOLE_NOW).toISOString();

/** The real console on made-up data: no worker, no Graph and one fixed time. */
export async function startReferenceConsole() {
  const graph = new FakeDeploymentGraph(),
    request = graph.request.bind(graph),
    pilot = '11111111-1111-4111-8111-111111111111';
  Object.assign(graph, {
    credentials: (tenant) => ({ directoryId: tenant.directoryId }),
    groupSnapshot: async () => ({
      items: [{ id: pilot, displayName: 'Pilot devices', securityEnabled: true }],
      pages: 1,
    }),
    request: async (tenant, path, ...rest) =>
      /deviceEnrollmentConfigurations|assignmentFilters/.test(path)
        ? { value: [] }
        : request(tenant, path, ...rest),
  });
  const { app, store } = createApplication({
    dataDir: tempDir('console-reference-'),
    password,
    graph,
    now: () => CONSOLE_NOW,
    storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
  });
  store.put('platformSetup', {
    id: 'installation',
    status: 'completed',
    tenantId: 'local',
    revision: 1,
    step: 7,
    completed: [],
    skipped: [],
  });
  const local = store.get('tenant', 'local'),
    seed = store.all('recipe', 'local')[0];
  for (const [id, name, directoryId] of [
    ['north', LONG_CUSTOMER, '20000000-0000-4000-8000-000000000001'],
    ['south', 'Contoso', '20000000-0000-4000-8000-000000000002'],
  ])
    store.put('tenant', { ...local, id, name, directoryId, connectionStatus: 'connected' });
  for (const [i, [name, publisher, version]] of [
    ['7-Zip', 'Igor Pavlov', '26.03'],
    ['Mozilla Firefox', 'Mozilla', '142.0.1'],
    ['Visual Studio Code', 'Microsoft Corporation', '1.140.0'],
  ].entries()) {
    /** @type {`${string}-${string}-${string}-${string}-${string}`} */
    const appId = `00000000-0000-4000-8000-00000000000${i + 1}`,
      recipeId = 'reference-app-' + (i + 1);
    Object.assign(graph.add('north', appId, name), {
      publisher,
      displayVersion: version,
      isAssigned: false,
      committedContentVersion: '1',
      rules: [],
      lastModifiedDateTime: at,
    });
    const recipe = store.put('recipe', {
      ...seed,
      id: recipeId,
      tenantId: 'north',
      source: 'manual',
      manualUrl: `https://example.invalid/${recipeId}.msi`,
      name,
      publisher,
      iconUrl: '',
      profileName: 'Default',
      isDefaultProfile: true,
      installContext: 'system',
    });
    store.put('build', {
      id: 'reference-build-' + i,
      tenantId: 'north',
      recipeId,
      recipe,
      installationPlan: { context: 'system' },
      release: { version, type: 'msi', architecture: 'x64' },
      packageBytes: 30 * 1048576,
      signature: 'Valid',
      toolkitVersion: '4.1.8',
      createdAt: at,
    });
    store.put('publication', {
      id: 'reference-publication-' + i,
      tenantId: 'north',
      recipeId,
      buildId: 'reference-build-' + i,
      appId,
      version,
      configurationStatus: 'completed',
      createdAt: at,
    });
    store.put('job', {
      id: 'reference-job-' + i,
      tenantId: 'north',
      kind: 'build',
      status: i ? 'succeeded' : 'failed',
      ...(!i && { error: 'The fixture package was refused.' }),
      payload: { recipeId },
      createdAt: at,
      finishedAt: at,
    });
  }
  store.put('user', {
    id: 'viewer',
    name: 'Read-only reviewer',
    role: 'viewer',
    tenantIds: ['north'],
    passwordHash: passwordHash(password),
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening').catch((error) => {
    store.close();
    throw error;
  });
  const address = /** @type {import('node:net').AddressInfo} */ (server.address()),
    url = 'http://127.0.0.1:' + address.port;

  return {
    url,
    /**
     * Signs a page in and opens the console at the fixture's time.
     * @param {any} page
     * @param {string} [username]
     */
    async signIn(page, username = 'admin') {
      await page.call('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => { const Real = Date, offset = ${CONSOLE_NOW} - Real.now();
          window.Date = class extends Real {
            constructor(...a) { super(...(a.length ? a : [Real.now() + offset])); }
            static now() { return Real.now() + offset; }
          }; })()`,
      });
      await page.call('Page.navigate', { url: url + '/theme.css' });
      await page.until('the first address', (origin) => location.origin === origin, url);
      const status = await page.run(
        async (body) =>
          (
            await fetch('/api/login', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            })
          ).status,
        { username, password },
      );
      if (status !== 200) throw new Error('Sign-in failed with ' + status);
      await this.open(page, 'overview?workspace=north');
    },
    /** @param {any} page @param {string} hash */
    async open(page, hash) {
      await page.call('Page.navigate', { url: `${url}/?at=${encodeURIComponent(hash)}#${hash}` });
      await this.ready(page);
    },
    /** @param {any} page */
    ready: (page) =>
      page.until('the console', () => {
        const shell = /** @type {HTMLElement} */ (document.querySelector('#shell')),
          picker = /** @type {HTMLButtonElement} */ (document.querySelector('#customer-picker'));
        return (
          document.readyState === 'complete' &&
          !shell.hidden &&
          !shell.inert &&
          document.querySelector('#main h1') &&
          !picker.disabled
        );
      }),
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closeAll(
        () => within(closed, 30_000, 'Closing the console'),
        () => store.close(),
      );
    },
  };
}
