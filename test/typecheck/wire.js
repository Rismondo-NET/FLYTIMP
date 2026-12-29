// Compile-only parity with canonical Zod output. Browser declarations import no server code.
/** @param {import('./wire-shapes.js').CanonicalRecipe} recipe
 * @param {import('./wire-shapes.js').CanonicalSettings} settings
 * @param {import('./wire-shapes.js').CanonicalTenant} tenant */
function checkWireParity(recipe, settings, tenant) {
  /** @type {import('./wire-shapes.js').WireRecipe} */
  const recipeDto = recipe;
  /** @type {import('./wire-shapes.js').WireSettings} */
  const settingsDto = settings;
  /** @type {import('./wire-shapes.js').WireTenant} */
  const tenantDto = tenant;
  recipe = {
    installArgsMode: undefined,
    failedUpdateDays: undefined,
    upgradeBehaviorOverride: undefined,
    ...recipeDto,
  };
  settings = settingsDto;
  tenant = tenantDto;
}
