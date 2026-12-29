import { DatabaseSync } from 'node:sqlite';
import { ImageStorage } from '../server/image-storage.js';
import { join, resolve } from 'node:path';
const root = resolve(process.argv[2] || '.'),
  db = new DatabaseSync(join(root, 'data', 'factory.sqlite'), { readOnly: true });
try {
  const images = new ImageStorage(db);
  const records = (kind) =>
    db
      .prepare('SELECT body,tenant FROM records WHERE kind=?')
      .all(kind)
      .map((r) => images.decode(kind, r));
  const running = records('job').filter((j) => j.status === 'running'),
    rollouts = records('rollout').filter((r) => r.status === 'active');
  console.log(
    JSON.stringify({
      runningJobs: running.length,
      activeRollouts: rollouts.length,
      customers: records('tenant').length,
      builds: records('build').length,
    }),
  );
  if (running.length || rollouts.length) {
    console.error('Wait for running jobs and pause active rollouts before updating.');
    process.exitCode = 2;
  }
} finally {
  db.close();
}
