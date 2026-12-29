import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication } from '../server/index.js';
import { recipeSaveSchema } from '../server/domain.js';
import { readPolicy, savePolicy } from '../server/installation-context.js';
import { fileHash } from '../server/reuse.js';
import { digest, passwordHash } from '../server/security.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { tempDir } from './temp.js';

export const secret = 'PLANTED-SECRET';
const stored = `https://downloads.example/setup.msi?version=1&token=${secret}`;
const storedSigned = `https://downloads.example/other.msi?X-Amz-Signature=${secret}&lang=en`;
export { stored as address, storedSigned as signed };
export const readable = 'https://downloads.example/notes.html?lang=en';
/** Whether a text shows the credential, also inside base64 of UTF-8 or UTF-16. @param {string} text */
export const holdsSecret = (text) =>
  text.includes(secret) ||
  [...text.matchAll(/[\w+/]{40,}={0,2}/g)].some(([encoded]) =>
    Buffer.from(encoded, 'base64').toString('latin1').replaceAll('\0', '').includes(secret),
  );
export const customer = '/tenants/customer';
const now = () => Date.UTC(2026, 11, 24, 12);
export const at = new Date(now()).toISOString();
const password = (name) => `Fixture ${name} password 2026`;

/**
 * A console with one customer whose profiles, releases, jobs, builds and source issue were made by the
 * real services from a source that answers with credentials in its addresses.
 */
export async function createAddressFixture(t, credential = secret) {
  const [address, signed] = [stored, storedSigned].map((text) => text.replace(secret, credential));
  const dataDir = tempDir('address-credentials-'),
    graph = new FakeDeploymentGraph(),
    released = [],
    published = [],
    calls = [];
  const metadata = { URI: address, Files: [{ DownloadUrl: signed }], Notes: 'plain text' };
  const variant = (uri, version) => ({
    version,
    uri,
    metadata,
    architecture: 'x64',
    type: 'msi',
    sha256: 'A'.repeat(64),
  });
  const runner = async (_root, action, input) => {
    calls.push({ action, input: structuredClone(input) });
    if (action === 'ValidateRecipe') return { valid: true };
    if (action === 'Variants')
      return { items: [variant(address, '1.2.3'), variant(signed, '1.2.2')] };
    if (action === 'Discover') {
      const r = input.recipe;
      if (r.source !== 'manual')
        return { ...variant(address, '1.2.3'), source: 'evergreen', originalUri: signed };
      const { manualVersion: version, manualType: type, manualSha256: sha256 } = r;
      return {
        source: 'manual',
        uri: r.manualUrl,
        architecture: r.architecture,
        version,
        type,
        sha256,
      };
    }
    if (action === 'Publish') {
      published.push(input.build.release);
      throw Error('The fixture does not upload');
    }
    if (action !== 'Build') throw Error('The fixture has no external process for ' + action);
    released.push(input.release);
    mkdirSync(input.outputRoot, { recursive: true });
    const result = {
      installerFacts: { type: input.release.type, modules: ['powershell/Detection.ps1'] },
      installerSha256: input.release.sha256,
      installerBytes: 512,
      // The scripts of a package hold those of its profile.
      generatedScripts: [
        { path: 'Invoke-AppDeployToolkit.ps1', sha256: digest(input.recipe.preInstallScript) },
      ],
      updatesSupported: true,
      updateResilience: { version: 1, enabled: true, markerId: input.markerId, verification: true },
    };
    for (const name of ['package', 'detection', 'requirement', 'icon']) {
      const path = join(input.outputRoot, name + '.fixture');
      writeFileSync(path, name === 'detection' ? name + signed : name);
      result[name + 'Path'] = path;
      result[name + 'Sha256'] = await fileHash(path);
    }
    return result;
  };
  /** @type {ReturnType<typeof createApplication>} */
  let f;
  let server;
  const start = async () => {
    f = createApplication({ dataDir, password: password('admin'), graph, runner, now });
    server = f.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
  };
  const stop = async () => {
    await new Promise((resolve) => server.close(resolve));
    f.store.close();
  };
  await start();
  t.after(stop);

  const tenant = f.store.put('tenant', {
    ...f.store.get('tenant', 'local'),
    id: 'customer',
    name: 'Example team',
    directoryId: randomUUID(),
    connectionStatus: 'connected',
  });
  savePolicy(
    f.store,
    {
      ...readPolicy(f.store).policy,
      userInstallationsEnabled: true,
      enabledCustomers: [{ tenantId: tenant.id, directoryId: tenant.directoryId }],
    },
    'admin',
  );
  for (const role of ['viewer', 'operator', 'portal'])
    f.store.put('user', {
      id: role,
      name: role,
      role: role === 'operator' ? role : 'viewer',
      ...(role === 'portal' ? { portalOnly: true } : {}),
      tenantIds: [tenant.id],
      passwordHash: passwordHash(password(role)),
    });
  const base = f.store.all('recipe', 'local')[0],
    evergreenName = f.catalogue.entries.find(
      (entry) =>
        entry.provider === 'evergreen' &&
        !entry.configured &&
        !f.catalogue.overrides['evergreen:' + entry.id],
    ).id;
  const evergreen = {
    ...recipeSaveSchema.parse(base),
    name: 'Evergreen application',
    source: 'evergreen',
    evergreenName,
    filters: {},
    allowedHosts: ['downloads.example'],
  };
  /** The profile a console sends: every text in it that can hold an address has a credential. */
  const manual = recipeSaveSchema.parse({
    ...evergreen,
    name: 'Manual application',
    source: 'manual',
    evergreenName: '',
    manualUrl: address,
    manualVersion: '1.2.3',
    manualType: 'msi',
    manualSha256: 'F'.repeat(64),
    iconUrl: `https://downloads.example/icon.png?key=${credential}`,
    preInstallScript: `Invoke-WebRequest '${signed}' -OutFile a.msi\nWrite-Output 'done'`,
    companyPortal: {
      description: `See ${address} or ${readable}`,
      informationUrl: address,
      privacyUrl: readable,
    },
    msixDependencies: [
      { uri: `https://downloads.example/a.msix?v=1&sig=${credential}`, sha256: 'B'.repeat(64) },
      { uri: `https://downloads.example/b.msix?v=2&sig=${credential}`, sha256: 'C'.repeat(64) },
    ],
  });
  const session = async (username) => {
    let cookie, csrf;
    const api = async (path, method = 'GET', body = undefined, headers = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
        method,
        redirect: 'manual',
        headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      return {
        status: response.status,
        text,
        headers: response.headers,
        get data() {
          return JSON.parse(text);
        },
      };
    };
    if (username === 'nobody') return api;
    const login = await api('/login', 'POST', { username, password: password(username) });
    assert.equal(login.status, 200);
    cookie = login.headers.get('set-cookie').split(';')[0];
    csrf = login.data.csrf;
    return api;
  };
  /** Runs the discovery a saved profile has queued, or the given job. */
  const run = async (jobId, recipeId) => {
    const job = jobId
      ? f.store.get('job', jobId)
      : f.store
          .all('job', tenant.id)
          .find((row) => row.payload.recipeId === recipeId && row.status === 'queued');
    await f.worker.run(job);
    return f.store.get('job', job.id);
  };
  return {
    address,
    signed,
    get app() {
      return f;
    },
    tenant,
    graph,
    dataDir,
    evergreenName,
    evergreen,
    manual,
    released,
    published,
    calls,
    session,
    run,
    async restart() {
      await stop();
      await start();
    },
  };
}
