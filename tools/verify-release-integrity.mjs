// Read-only database and installed-file verification. Outputs hashes, never credentials.
// Usage: node tools/verify-release-integrity.mjs <root> <before|after> <release-label>
import { recordKinds, volatileRecordKinds } from '../server/record-kinds.js';
import { releaseExtraFiles } from '../server/platform-release.js';
import { ImageStorage } from '../server/image-storage.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
const [target, mode, label] = process.argv.slice(2);
if (!target || !['before', 'after'].includes(mode) || !/^release-[a-z0-9-]+$/.test(label || ''))
  throw Error('Supply root, before|after, and release-label');
const root = resolve(target),
  db = new DatabaseSync(join(root, 'data', 'factory.sqlite'), { readOnly: true });
const hash = (value) => createHash('sha256').update(value).digest('hex');
const images = new ImageStorage(db);
const persisted = db
    .prepare('SELECT DISTINCT kind FROM records ORDER BY kind')
    .all()
    .map((r) => /** @type {string} */ (r.kind)),
  unknown = persisted.filter((k) => !recordKinds.has(k));
if (unknown.length) {
  db.close();
  console.log(JSON.stringify({ status: 'failed', unknownKinds: unknown }));
  process.exit(1);
}
const kinds = persisted.filter((k) => !volatileRecordKinds.has(k));
// Rows the console maintains itself carry their own run state, which moves on schedule: they are
// counted, never hashed. Only the kinds named here qualify. Records that merely note that automation
// created them, such as publications, stay in the comparison like every other customer record.
const maintained = {
  // This marker only prevents replay of a bounded event-history backfill. It
  // contains no policy or deletion authorization; other migrations stay hashed.
  migration: (row) => row.id === 'cleanup-history-v1' && !!row.completedAt,
  deploymentReportSchedule: (row) =>
    row.automatic === true && row.changedBy === 'status-automation',
};
const configured = (kind, row) => {
  const rule = maintained[kind];
  if (!rule) return true;
  try {
    return !rule(JSON.parse(/** @type {string} */ (row.body)));
  } catch {
    return true;
  }
};
const records = Object.fromEntries(
  kinds.map((kind) => {
    const rows = db
        .prepare('SELECT id,tenant,body FROM records WHERE kind=? ORDER BY id')
        .all(kind)
        .map((row) => ({ id: row.id, body: images.restoreBody(kind, row) })),
      own = rows.filter((row) => configured(kind, row));
    return [
      kind,
      { count: own.length, automatic: rows.length - own.length, sha256: hash(JSON.stringify(own)) },
    ];
  }),
);
db.close();
const evidence = { at: new Date().toISOString(), records };
const beforePath = join(root, 'data', label + '-before.json');
if (mode === 'before') {
  writeFileSync(beforePath, JSON.stringify(evidence, null, 2) + '\n');
  console.log(
    JSON.stringify({
      status: 'captured',
      counts: Object.fromEntries(kinds.map((k) => [k, records[k].count])),
    }),
  );
} else {
  const before = JSON.parse(readFileSync(beforePath, 'utf8')),
    changed = [...new Set([...Object.keys(before.records), ...kinds])].filter(
      (k) => (before.records[k]?.sha256 || hash('[]')) !== (records[k]?.sha256 || hash('[]')),
    );
  const manifest = JSON.parse(readFileSync(join(root, 'release-manifest.json'), 'utf8')),
    failures = releaseExtraFiles(root, manifest).map((p) => 'extra:' + p);
  for (const entry of manifest.files) {
    const file = resolve(root, entry.path),
      rel = relative(root, file);
    if (isAbsolute(rel) || rel.startsWith('..')) throw Error('Manifest path escaped release root');
    try {
      if (hash(readFileSync(file)) !== entry.sha256.toLowerCase()) failures.push(entry.path);
    } catch {
      failures.push(entry.path);
    }
  }
  const automatic = Object.fromEntries(
    kinds
      .filter((k) => (records[k].automatic || 0) !== (before.records[k]?.automatic || 0))
      .map((k) => [k, { before: before.records[k]?.automatic || 0, after: records[k].automatic }]),
  );
  Object.assign(evidence, {
    version: manifest.version,
    files: manifest.files.length,
    changedRecords: changed,
    automaticRecords: automatic,
    failedFiles: failures,
    status: changed.length || failures.length ? 'failed' : 'passed',
  });
  writeFileSync(
    join(root, 'data', label + '-integrity.json'),
    JSON.stringify(evidence, null, 2) + '\n',
  );
  console.log(JSON.stringify(evidence));
  if (evidence.status !== 'passed') process.exitCode = 1;
}
