import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { fileHash } from '../server/reuse.js';
import { FakeDeploymentGraph, fixturePublicationScripts } from './fake-deployment-graph.js';
import { tempDir } from './temp.js';
import { fixtureDisk } from './storage-fixture.js';

export async function profileFixture(
  dataDir = tempDir('factory-profiles-'),
  port = 0,
  host = '127.0.0.1',
  now = Date.now,
) {
  const graph = new FakeDeploymentGraph();
  graph.credentials = (t) => ({ directoryId: t.directoryId });
  let buildCalls = 0,
    publishCalls = 0;
  const runner = async (_root, action, payload) => {
    if (action === 'ValidateRecipe') return { valid: true };
    if (action === 'Build') {
      buildCalls++;
      mkdirSync(payload.outputRoot, { recursive: true });
      const result = {
        updatesSupported: true,
        signature: 'Valid',
        toolkitVersion: '4.1.8',
        packageBytes: 1024,
        updateResilience: {
          version: 1,
          enabled: true,
          markerId: payload.markerId,
          verification: true,
        },
      };
      for (const kind of ['package', 'detection', 'requirement', 'icon']) {
        const path = join(payload.outputRoot, kind === 'icon' ? 'icon.png' : kind + '.fixture');
        writeFileSync(
          path,
          kind === 'icon'
            ? Buffer.from(
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
                'base64',
              )
            : JSON.stringify({ kind, recipe: payload.recipe, settings: payload.settings }),
        );
        result[kind + 'Path'] = path;
        result[kind + 'Sha256'] = await fileHash(path);
      }
      return result;
    }
    if (action === 'Publish') {
      publishCalls++;
      const a = graph.add(
        payload.build.tenantId,
        randomUUID(),
        payload.displayName +
          ' ' +
          payload.build.release.version +
          ' [x64]' +
          (payload.updatesOnly ? ' (Update)' : ''),
      );
      Object.assign(a, {
        installExperience: {
          runAsAccount: payload.build.installationPlan?.context === 'user' ? 'user' : 'system',
        },
        ...fixturePublicationScripts(payload.build, payload.updatesOnly).rules,
        committedContentVersion: '1',
        publisher: payload.build.recipe.publisher,
        displayVersion: payload.build.release.version,
        notes: 'PackageFactoryConsole publication=' + payload.publicationKey,
      });
      return { appId: a.id };
    }
    throw Error('Unexpected fixture action ' + action);
  };
  const catalogue = {
    sources: { winget: { updatedAt: new Date(now()).toISOString() } },
    discover: async () => ({
      version: '1.0',
      type: 'msi',
      architecture: 'x64',
      uri: 'https://example.invalid/app.msi',
      sha256: 'A'.repeat(64),
    }),
    status: () => ({ counts: {} }),
  };
  const context = createApplication({
    dataDir,
    now,
    password: 'Isolated profiles fixture 2026',
    graph,
    runner,
    catalogue,
    customSourceOptions: { disk: fixtureDisk() },
    storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
  });
  const server = context.app.listen(port, host);
  await new Promise((r) => server.once('listening', r));
  let cookie = '',
    csrf = '';
  const base = `http://${host}:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(base + '/api' + path, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (username = 'admin', password = 'Isolated profiles fixture 2026') => {
    const response = await api('/login', 'POST', { username, password });
    cookie = response.headers.get('set-cookie').split(';')[0];
    csrf = response.data.csrf;
  };
  await login();
  return {
    ...context,
    graph,
    api,
    login,
    base,
    dataDir,
    counts: () => ({ buildCalls, publishCalls }),
    close: async () => {
      await new Promise((r) => server.close(r));
      context.store.close();
    },
  };
}
