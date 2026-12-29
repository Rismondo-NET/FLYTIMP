const byteLimit = 32 * 1024 * 1024;
const entryLimit = 1000;

// Keep a working set for the largest scope served by this cache, within both caps.
export class CustomerObservationCache {
  constructor() {
    this.entries = new Map();
    this.capacity = 24;
    this.bytes = 0;
  }

  evict(id) {
    this.bytes -= this.entries.get(id).bytes;
    this.entries.delete(id);
  }

  read(id, revision, scopeSize, build) {
    this.capacity = Math.min(entryLimit, Math.max(this.capacity, scopeSize));
    const entry = this.entries.get(id);
    if (entry?.revision === revision) {
      this.entries.delete(id);
      this.entries.set(id, entry);
      return entry.value;
    }
    if (entry) this.evict(id);
    const value = build();
    // Charge twice the serialized length for strings, plus per-entry bookkeeping.
    const bytes = 2 * JSON.stringify(value).length + 128;
    if (bytes <= byteLimit / 4) {
      while (this.entries.size >= this.capacity || this.bytes + bytes > byteLimit)
        this.evict(this.entries.keys().next().value);
      this.entries.set(id, { revision, value, bytes });
      this.bytes += bytes;
    }
    return value;
  }
}
