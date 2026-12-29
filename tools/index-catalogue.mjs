import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
export function wingetIndex(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      provider: 'winget',
      source: 'https://cdn.winget.microsoft.com/cache/source2.msix',
      updatedAt: new Date().toISOString(),
      items: db
        .prepare('SELECT id,name,latest_version version FROM packages ORDER BY name COLLATE NOCASE')
        .all()
        .map((x) => ({ ...x, publisher: /** @type {string} */ (x.id).split('.')[0] })),
    };
  } finally {
    db.close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href &&
  process.argv[2]
)
  writeFileSync(process.argv[3], JSON.stringify(wingetIndex(process.argv[2])));
