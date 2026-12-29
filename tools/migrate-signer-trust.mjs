import { resolve, join } from 'node:path';
import { existsSync } from 'node:fs';
import { Store } from '../server/store.js';
import { signerMigrationPlan, applySignerMigration } from '../server/signer-trust.js';
const args = process.argv.slice(2),
  index = args.indexOf('--data-dir');
if (
  index < 0 ||
  !args[index + 1] ||
  args.some((value, i) => i !== index + 1 && !['--data-dir', '--apply'].includes(value))
)
  throw Error(
    'Usage: node tools/migrate-signer-trust.mjs --data-dir <private data directory> [--apply]',
  );
const file = join(resolve(args[index + 1]), 'factory.sqlite');
if (!existsSync(file)) throw Error('Existing factory.sqlite was not found; no database created.');
const store = new Store(file);
try {
  const plan = signerMigrationPlan(store);
  if (args.includes('--apply')) applySignerMigration(store, plan);
  console.log(JSON.stringify({ applied: args.includes('--apply'), ...plan }, null, 2));
  if (plan.review.length) process.exitCode = 2;
} finally {
  store.close();
}
