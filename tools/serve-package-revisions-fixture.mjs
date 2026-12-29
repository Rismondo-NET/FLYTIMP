// Isolated workflow demonstration. All builds and Intune writes are simulated.
import { createApplication } from '../server/index.js';
import { packageRevisionFixture } from '../test/package-revisions-fixture.js';
const f = await packageRevisionFixture();
const c = createApplication({
  store: f.store,
  dataDir: f.data,
  graph: f.graph,
  runner: f.runner,
  password: 'Review fixture password 2026',
  storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
});
// These fixture bytes deliberately are not executable packages or signing evidence.
// Disabled publishing fixture; no endpoint readiness checks are exercised.
c.worker.readiness = /** @type {import('../server/readiness.js').Readiness} */ ({
  assertPublish: () => ({ enabled: false }),
});
c.worker.storage.beforeBuild = async () => {};
c.worker.catalogue.discover = async () => f.release;
const server = c.app.listen(0, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      customer: f.tenant.name,
      username: 'admin',
      password: 'Review fixture password 2026',
      pid: process.pid,
    }),
  ),
);
let busy = false;
const timer = setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    await c.worker.guidedDeployment.tick();
    const job = c.store.all('job').find((j) => j.status === 'queued');
    if (job) await c.worker.run(job);
    await c.worker.guidedDeployment.tick();
  } finally {
    busy = false;
  }
}, 750);
process.on('SIGINT', () => {
  clearInterval(timer);
  server.close(() => {
    c.store.close();
    process.exit(0);
  });
});
