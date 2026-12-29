import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const invalid = (message) => {
  throw new Error('Evergreen rename map is invalid: ' + message);
};

/**
 * Upstream Evergreen sometimes renames an application. The id that profiles, library entries and
 * catalogue keys already carry stays the identity of the product; only the name sent to upstream
 * follows the rename. `from` is the id known here, `to` its upstream successor.
 */
export class EvergreenRenames {
  /** @param {unknown} entries */
  constructor(entries) {
    if (!Array.isArray(entries)) invalid('expected a list of entries');
    /** @type {Map<string, string>} */
    this.successor = new Map();
    /** @type {Map<string, string>} */
    this.predecessor = new Map();
    for (const entry of /** @type {any[]} */ (entries)) {
      const { from, to } = entry || {};
      for (const id of [from, to])
        if (typeof id !== 'string' || !id.trim() || id !== id.trim())
          invalid('every entry needs non-empty "from" and "to" ids');
      if (from === to) invalid(`"${from}" is renamed to itself`);
      if (this.successor.has(from)) invalid(`"${from}" is renamed more than once`);
      // Two former ids with one successor would make the identity of that successor ambiguous.
      if (this.predecessor.has(to)) invalid(`"${to}" is the successor of more than one id`);
      this.successor.set(from, to);
      this.predecessor.set(to, from);
    }
    for (const start of this.successor.keys()) {
      const seen = new Set([start]);
      for (let id = this.successor.get(start); id; id = this.successor.get(id)) {
        if (seen.has(id)) invalid(`"${start}" is part of a cycle`);
        seen.add(id);
      }
    }
  }
  /**
   * The name to ask upstream for: the id itself while upstream still has it, otherwise its first
   * successor that upstream has. An id without an available successor is returned unchanged.
   * @param {string} id
   * @param {{ has(id: string): boolean }} available
   */
  upstreamId(id, available) {
    if (available.has(id)) return id;
    for (let next = this.successor.get(id); next; next = this.successor.get(next))
      if (available.has(next)) return next;
    return id;
  }
  /**
   * The identity of an available upstream id: its earliest former id that upstream no longer has.
   * While a former id is still available, both stay separate entries and nothing is translated.
   * @param {string} id
   * @param {{ has(id: string): boolean }} available
   */
  identityId(id, available) {
    let identity = id;
    for (
      let previous = this.predecessor.get(id);
      previous && !available.has(previous);
      previous = this.predecessor.get(previous)
    )
      identity = previous;
    return identity;
  }
}

/** @param {string} root */
export function loadEvergreenRenames(root) {
  return new EvergreenRenames(
    JSON.parse(
      readFileSync(join(root, 'catalog', 'evergreen-renames.json'), 'utf8').replace(/^\uFEFF/, ''),
    ),
  );
}
