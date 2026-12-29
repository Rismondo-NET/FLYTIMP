import { tempDir } from './temp.js';

// Use the ordinary temporary tree and its registered cleanup.
export function rollbackTempDir(prefix) {
  return tempDir(prefix);
}
