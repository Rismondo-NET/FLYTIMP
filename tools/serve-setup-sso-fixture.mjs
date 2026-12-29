// Isolated browser fixture: real HTTPS/OIDC against the local test IdP only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication } from '../server/index.js';
import { FakeDeploymentGraph } from '../test/fake-deployment-graph.js';
import {
  fakeIdentityProvider,
  listenHttps,
  trustTestCertificate,
} from '../test/fake-identity-provider.js';
trustTestCertificate();
const idp = await fakeIdentityProvider();
idp.fixture.groups = ['administrators'];
const application = createApplication({
  dataDir: mkdtempSync(join(tmpdir(), 'flytimp-setup-sso-')),
  password: 'FLYTIMP fixture password 2026',
  graph: new FakeDeploymentGraph(),
  setupOptions: { checks: () => [{ name: 'Fixture prerequisites', ready: true }] },
  platformUpdateOptions: { supported: false },
});
const host = await listenHttps(application.app);
console.log(
  JSON.stringify({
    url: host.url,
    issuer: idp.url + '/issuer',
    clientId: 'test-client',
    clientSecret: 'test-client-secret',
    password: 'FLYTIMP fixture password 2026',
  }),
);
process.on('SIGINT', async () => {
  await host.close();
  await idp.close();
  application.store.close();
  process.exit();
});
