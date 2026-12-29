import { createHash } from 'node:crypto';

// Names, rather than positions, keep this sample stable when cases are inserted.
// These safety contracts are exercised on every ordinary test run.
export const alwaysRunMutations = new Set([
  'overwrite surviving files',
  'pass all names regardless of ownership',
  'wait counted as failure',
  'hide damage after skipped snapshot',
  'turn over-cap uncertainty into a quiet wait',
  'drop the native pin trust callback',
  'drop cached-pin validation',
  'ignore snapshot hashes',
  'accept broad shared roots',
  'owner SID result is removed',
  'unrelated byte',
  'ignore optional area lock',
  'lock never gates installer',
  'after deferrals only',
  'platform ownership still checked',
  'expire each learned root',
  'trust stale durable record',
  'native evidence refreshes only its exact root',
  // Treating an unavailable process snapshot as "no conflict" again must always be caught.
  'report unavailable discovery as no conflict',
  'report a failed discovery as complete',
  'report a truncated snapshot as complete',
  'ignore installation evidence',
  'show the welcome after an unavailable re-snapshot',
  'keep the origin after proceeding at the limit',
  'accept an empty or selfless snapshot',
  'clear conflicts after an unavailable post-dialog recheck',
  'restore the mid-run clear',
  'bound an observed-conflict wait by the limit',
  'report the observed-conflict wait as nothing checked',
]);

export function fullMutationsEnabled(env = process.env) {
  return env.FLYTIMP_FULL_MUTATIONS === '1' || env.FACTORY_FULL_MUTATIONS === '1';
}

export function selectMutations(cases, suite, full = fullMutationsEnabled()) {
  if (full) return cases;
  return cases.filter((entry) => {
    const name = Array.isArray(entry) ? entry[0] : entry.name;
    if (alwaysRunMutations.has(name)) return true;
    const fingerprint = createHash('sha256')
      .update(suite + '\0' + name)
      .digest();
    return fingerprint.readUInt32BE(0) % 8 === 0;
  });
}
