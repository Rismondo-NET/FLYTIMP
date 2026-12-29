// Isolated browser fixture; every Proxmox request is handled in memory.
import { vmValidationFixture } from '../test/vm-validation-fixture.js';
const c = await vmValidationFixture();
c.vmValidation.options.transport = c.transport;
const server = c.app.listen(0, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password: 'Readiness fixture password 2026',
      pid: process.pid,
      simulated: true,
    }),
  ),
);
const timer = setInterval(
  () => c.vmValidation.tick().catch((e) => console.error(e.message)),
  100,
).unref();
process.on('SIGINT', () => {
  clearInterval(timer);
  server.close(() => {
    c.store.close();
    process.exit(0);
  });
});
