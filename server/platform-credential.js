import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decrypt } from './security.js';
// Independent tasks read the same encrypted credential at use time; no secret enters their arguments or request files.
export function platformWorkerToken(dataDir, fallback = process.env.FLYTIMP_GITHUB_TOKEN) {
  const file = join(dataDir, 'factory.sqlite');
  if (!existsSync(file)) return fallback;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT body FROM records WHERE kind='platformUpdateCredential' AND id='github'")
      .get();
    return row
      ? decrypt(
          JSON.parse(/** @type {string} */ (row.body)).encrypted,
          readFileSync(join(dataDir, 'private/master.key')),
        )
      : fallback;
  } finally {
    db.close();
  }
}
export function sanitizePlatformLog(value, secrets = [], paths = []) {
  let text = String(value ?? '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  for (const secret of secrets.filter(Boolean)) text = text.split(secret).join('[redacted]');
  text = text
    .replace(/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g, '[redacted]')
    .replace(
      /((?:authorization|token|password|passphrase|clientSecret)\s*["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s"',;]+/gi,
      '$1[redacted]',
    )
    .replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, 'Bearer [redacted]');
  for (const path of paths.filter(Boolean).sort((a, b) => b.length - a.length))
    text = text.split(path).join('[installation]');
  return text.slice(-6000);
}
