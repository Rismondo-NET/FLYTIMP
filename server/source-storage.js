import { statfsSync } from 'node:fs';
// Reservations protect the shared data volume, including uploads from other customers. Only a
// numeric volume total crosses customer boundaries; no source metadata is exposed to callers.
const pending = new WeakMap();
export class SourceStorage {
  constructor(store, dataDir, disk = statfsSync) {
    this.store = store;
    this.dataDir = dataDir;
    this.disk = disk;
    if (!pending.has(store)) pending.set(store, new Map());
    this.pending = pending.get(store);
  }
  check(bytes = 0) {
    const s = this.disk(this.dataDir),
      minimum = (this.store.get('storagePolicy', 'global')?.minFreeGiB ?? 20) * 1024 ** 3,
      reserved = this.store.db
        .prepare(
          "SELECT coalesce(sum(json_extract(f.value,'$.size')-coalesce(json_extract(f.value,'$.received'),0)),0) AS bytes FROM records r,json_each(r.body,'$.files') f WHERE r.kind='customUpload' AND json_extract(r.body,'$.status')='staging'",
        )
        .get().bytes;
    const free = Number(s.bavail) * Number(s.bsize);
    if (free - bytes - reserved - [...this.pending.values()].reduce((n, v) => n + v, 0) < minimum)
      throw Object.assign(
        Error(
          'Insufficient free disk space: source staging must preserve the storage policy minimum of ' +
            minimum / 1024 ** 3 +
            ' GiB. Remove unused content in the console and retry.',
        ),
        { status: 507 },
      );
  }
  reserve(id, bytes) {
    this.check(bytes);
    this.pending.set(id, bytes);
  }
  written(id, bytes) {
    this.pending.set(id, Math.max(0, (this.pending.get(id) || 0) - bytes));
  }
  release(id) {
    this.pending.delete(id);
  }
}
