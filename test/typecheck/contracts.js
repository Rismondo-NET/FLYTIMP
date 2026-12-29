// Compile-only contract regression cases. typecheck:node checks but never executes this module.
import { bridge } from '../../server/bridge.js';
import { boundedErrorDetails } from '../../server/error-details.js';
// @ts-expect-error Node ESM local imports need an explicit runtime extension.
import { bridge as extensionlessBridge } from '../../server/bridge';

/** @param {import('../../server/store.js').Store} store */
export function checkContracts(store) {
  const record = store.put('typecheck-fixture', { tenantId: 'fixture', count: 1 });
  record.id.toUpperCase();
  record.updatedAt.toUpperCase();
  record.count.toFixed();
  // @ts-expect-error Store writes preserve the record's numeric count.
  record.count.toUpperCase();
  // @ts-expect-error Customer identity must be a string.
  store.put('typecheck-fixture', { tenantId: 42 });
  // @ts-expect-error Store lookups use string identities.
  store.get('recipe', 42);
  const result = store.transaction(() => 42);
  result.toFixed();
  // @ts-expect-error An async callback would commit SQLite before the work finishes.
  store.transaction(async () => 42);
  bridge('.', 'Token', {}).then((token) => token.access_token.toUpperCase());
  // @ts-expect-error Only defined PowerShell protocol actions are accepted.
  bridge('.', 'TypoAction', {});
  bridge('.', 'Build', {}).then((build) => {
    build.packagePath.toUpperCase();
    // @ts-expect-error Build results do not contain authentication tokens.
    build.access_token;
  });
  /** @type {import('../../types/contracts.js').RecipeInput} */
  const recipe = {
    name: 'Type fixture',
    source: 'manual',
    // @ts-expect-error Reuse the Zod install-context union.
    installContext: 'machine',
  };
  /** @type {import('../../types/contracts.js').ServiceError} */
  const error = new Error('Fixture');
  error.code = 'FIXTURE_ERROR';
  // @ts-expect-error HTTP status is numeric.
  error.status = '409';
  boundedErrorDetails({ example: 'value' });
  return { record, recipe, error, extensionlessBridge };
}
