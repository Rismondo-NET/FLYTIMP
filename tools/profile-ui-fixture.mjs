import { profileFixture } from '../test/profile-fixture.js';
import { randomUUID } from 'node:crypto';
import { defaults } from '../server/domain.js';
const f = await profileFixture(
  process.env.FACTORY_PROFILE_FIXTURE,
  Number(process.env.FACTORY_PROFILE_PORT) || 0,
  '127.0.0.21',
);
if (!f.store.get('tenant', 'profile-lab'))
  f.store.put('tenant', {
    id: 'profile-lab',
    name: 'Profiles lab (mock Graph)',
    connectionStatus: 'untested',
    directoryId: randomUUID(),
    settings: defaults,
  });
if (!f.store.all('recipe', 'profile-lab').length) {
  const seed = f.store.all('recipe', 'local')[0];
  await f.api('/tenants/profile-lab/recipes', 'POST', seed);
}
console.log(
  JSON.stringify({ url: f.base, dataDir: f.dataDir, password: 'Isolated profiles fixture 2026' }),
);
const timer = setInterval(() => f.worker.tick().catch(console.error), 1000);
process.on('SIGINT', async () => {
  clearInterval(timer);
  await f.close();
  process.exit();
});
