// Isolated UI fixture: no update worker, package work, or external calls.
import { profileFixture } from '../test/profile-fixture.js';
const f = await profileFixture();
f.store.put('platformSetup', { ...f.store.get('platformSetup', 'installation'), status: 'paused' });
f.store.put('platformUpdateHistory', {
  id: 'older',
  operationId: 'older',
  release: { version: '0.31.4' },
  phase: 'completed',
  createdAt: '2026-09-18T09:00:00Z',
  startedAt: '2026-09-18T09:00:00Z',
  finishedAt: '2026-09-18T09:02:00Z',
});
f.store.put('platformUpdate', {
  id: 'current',
  operationId: 'fixture-current',
  release: { version: '0.31.5' },
  phase: 'completed',
  message: 'Platform updated. Reload the console to use the new version.',
  createdAt: '2026-09-20T09:00:00Z',
  startedAt: '2026-09-20T09:00:00Z',
  finishedAt: '2026-09-20T09:02:00Z',
});
console.log(
  JSON.stringify({ url: f.base, username: 'admin', password: 'Isolated profiles fixture 2026' }),
);
process.on('SIGINT', async () => {
  await f.close();
  process.exit(0);
});
