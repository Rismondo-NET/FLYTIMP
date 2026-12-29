// strict:false makes Zod's inferred fields optional. Compare recursive field shapes,
// including their enums, independently of that legacy null/optionality policy.
import type { output } from 'zod';
import type { recipeSchema, settingsSchema, tenantSchema } from '../../server/domain.js';
import type { RecipeDto, PackageSettings, TenantDto } from '../../types/wire.js';
type Shape<T> = T extends (infer Item)[]
  ? Shape<Item>[]
  : T extends object
    ? { [K in keyof T]-?: Shape<T[K]> }
    : T;
export type CanonicalRecipe = Shape<output<typeof recipeSchema>>;
export type CanonicalSettings = Shape<output<typeof settingsSchema>>;
export type CanonicalTenant = Shape<output<typeof tenantSchema>>;
export type WireRecipe = Shape<RecipeDto>;
export type WireSettings = Shape<PackageSettings>;
export type WireTenant = Shape<TenantDto>;
