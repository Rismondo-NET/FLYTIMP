import { profileFixture } from '../test/profile-fixture.js';
const fixture = await profileFixture();
console.log(
  JSON.stringify({
    url: fixture.base,
    username: 'admin',
    password: 'Isolated profiles fixture 2026',
    pid: process.pid,
  }),
);
process.on('SIGINT', async () => {
  await fixture.close();
  process.exit(0);
});
