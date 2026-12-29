import { DatabaseSync } from 'node:sqlite';
import { workerData } from 'node:worker_threads';
import { closeSync, fsyncSync, openSync } from 'node:fs';

const db = new DatabaseSync(workerData.source, { readOnly: true, timeout: 5000 });
try {
  db.prepare('VACUUM INTO ?').run(workerData.target);
} finally {
  db.close();
}
// VACUUM INTO can finish before the filesystem commits the snapshot to disk.
const target = openSync(workerData.target, 'r+');
try {
  fsyncSync(target);
} finally {
  closeSync(target);
}
