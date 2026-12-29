import { z } from 'zod';
import { parseDocument, stringify } from 'yaml';
import { createHash } from 'node:crypto';
import { recipeSchema, recipeSaveSchema } from './domain.js';
import { containsCredential, containsCredentialedUrl } from './portable-credentials.js';

export const canonical = (value) =>
  value === undefined
    ? 'null'
    : JSON.stringify(value, (_k, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
          : v,
      );
export const revision = (value) => createHash('sha256').update(canonical(value)).digest('hex');
/** @type {['githubConnectionId', 'customSourceId', 'customSourceVersionId', 'iconBase64', 'iconUrl', 'manualUrl', 'installArgs', 'uninstallArgs', 'desktopShortcutMSIArgs', 'desktopShortcutEXEArgs', 'detectionScript', 'requirementScript', 'preInstallScript', 'postInstallScript', 'preUninstallScript', 'postUninstallScript', 'preRepairScript', 'postRepairScript', 'installScript', 'uninstallScript', 'repairScript']} */
export const referenceFields = [
  'githubConnectionId',
  'customSourceId',
  'customSourceVersionId',
  'iconBase64',
  'iconUrl',
  'manualUrl',
  'installArgs',
  'uninstallArgs',
  'desktopShortcutMSIArgs',
  'desktopShortcutEXEArgs',
  'detectionScript',
  'requirementScript',
  'preInstallScript',
  'postInstallScript',
  'preUninstallScript',
  'postUninstallScript',
  'preRepairScript',
  'postRepairScript',
  'installScript',
  'uninstallScript',
  'repairScript',
];
const alias = z.string().regex(/^[a-zA-Z][a-zA-Z0-9._-]{0,99}$/);
const localFields = new Set([
  'githubConnectionId',
  'customSourceId',
  'customSourceVersionId',
  'iconBase64',
]);
const legacyUrlFields = /** @type {const} */ (['companyPortal', 'msixDependencies']);
const portableReferenceFields = /** @type {const} */ ([...referenceFields, ...legacyUrlFields]);
export const portableInlineFields = portableReferenceFields.filter(
  (field) => !localFields.has(field),
);
/** @type {Set<string>} */
const referenceByDefault = new Set(referenceFields);
const omittedFields = /** @type {Record<typeof portableReferenceFields[number], true>} */ (
  Object.fromEntries(portableReferenceFields.map((key) => [key, true]))
);
const inlineShape = (shape) =>
  Object.fromEntries(portableInlineFields.map((field) => [field, shape[field].optional()]));

export function parsePortableInline(value) {
  if (value === undefined) return [];
  const fields = typeof value === 'string' ? value.split(',').map((field) => field.trim()) : [];
  if (
    !fields.length ||
    fields.some((field) => !portableInlineFields.some((known) => known === field))
  )
    throw Object.assign(Error('Choose supported portable fields for inline export'), {
      status: 400,
    });
  return [...new Set(fields)];
}

const portableRecipe = (schema) =>
  schema.omit(omittedFields).extend(inlineShape(schema.shape)).strict();
const checkInlineFields = (spec, context) => {
  for (const field of portableInlineFields) {
    if (spec.recipe[field] !== undefined && Object.hasOwn(spec.references, field))
      context.addIssue({
        code: 'custom',
        path: ['recipe', field],
        message: 'Supply an inline value or a binding for this field',
      });
    if (referenceByDefault.has(field) && containsCredential(spec.recipe[field]))
      context.addIssue({
        code: 'custom',
        path: ['recipe', field],
        message: 'Use a binding for text containing a credential or a credentialed URL',
      });
  }
};
const storedPortableSchema = z
  .object({
    apiVersion: z.literal('packagefactory.io/v1'),
    kind: z.literal('DeploymentProfile'),
    metadata: z.object({ name: alias }).strict(),
    spec: z
      .object({
        recipe: portableRecipe(recipeSchema.innerType()),
        references: z.record(z.enum(portableReferenceFields), alias).default({}),
      })
      .strict(),
  })
  .strict();
// Exports can carry a legacy signer or script text for review; validation and import require the current save contract.
export const portableProfileSchema = storedPortableSchema.extend({
  spec: storedPortableSchema.shape.spec
    .extend({
      recipe: portableRecipe(recipeSaveSchema.innerType()),
    })
    .superRefine(checkInlineFields),
});
export function parsePortable(input) {
  if (typeof input === 'string') {
    if (Buffer.byteLength(input) > 2 * 1024 * 1024) throw Error('Portable document exceeds 2 MiB');
    const document = parseDocument(input, { schema: 'core', uniqueKeys: true, customTags: [] });
    if (document.errors.length || document.warnings.length)
      throw Error(
        'Invalid JSON/YAML document: ' + (document.errors[0] || document.warnings[0]).code,
      );
    input = document.toJS({ maxAliasCount: 0 });
  }
  const parsed = portableProfileSchema.parse(input);
  if (Buffer.byteLength(JSON.stringify(parsed)) > 2 * 1024 * 1024)
    throw Error('Portable document exceeds 2 MiB');
  return parsed;
}

// Legacy documents may supply these URLs inline. Only the resolved recipe keeps their original values.
export const hasLegacyCredentialedUrl = (field, value) =>
  legacyUrlFields.some((name) => name === field) && containsCredentialedUrl(value);

export function portableForReview(document, warnings = []) {
  const fields = legacyUrlFields.filter((field) =>
    hasLegacyCredentialedUrl(field, document.spec.recipe[field]),
  );
  if (!fields.length) return document;
  const recipe = { ...document.spec.recipe },
    references = { ...document.spec.references };
  const names = new Set(Object.values(references));
  for (const field of fields) {
    const base = 'binding-' + field;
    let name = base;
    for (let n = 2; names.has(name); n++) name = `${base}-${n}`;
    names.add(name);
    references[field] = name;
    delete recipe[field];
    if (!warnings.some((warning) => warning.field === field))
      warnings.push({ field, reason: 'credential-like-content' });
  }
  return { ...document, spec: { recipe, references } };
}

export function portableValidationResult(document) {
  const inlineWarnings = [];
  const preview = portableForReview(document, inlineWarnings);
  return {
    document: preview,
    requiredBindings: Object.values(document.spec.references),
    ...(inlineWarnings.length
      ? { redactedFields: inlineWarnings.map(({ field }) => field), inlineWarnings }
      : {}),
  };
}

export function exportProfile(value, { inline = [], warnings = [] } = {}) {
  const parsed = recipeSchema.parse(value),
    references = {},
    requested = new Set(inline);
  for (const field of portableReferenceFields) {
    const credential =
      referenceByDefault.has(field) && !localFields.has(field) && containsCredential(parsed[field]);
    if (credential && requested.has(field))
      warnings.push({ field, reason: 'credential-like-content' });
    if (
      !parsed[field] ||
      localFields.has(field) ||
      credential ||
      (referenceByDefault.has(field) && !requested.has(field))
    ) {
      if (parsed[field]) references[field] = 'binding-' + field;
      delete parsed[field];
    }
  }
  // Console, directory, publication, upload and credential identities never enter the portable recipe.
  const name = (value.name || 'profile').replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 80);
  return portableForReview(
    storedPortableSchema.parse({
      apiVersion: 'packagefactory.io/v1',
      kind: 'DeploymentProfile',
      metadata: { name: /^[a-zA-Z]/.test(name) ? name : 'profile-' + name },
      spec: { recipe: parsed, references },
    }),
    warnings,
  );
}
export function resolveProfile(document, mapping = {}) {
  const parsed = parsePortable(document),
    refs = parsed.spec.references,
    expected = new Set(Object.values(refs));
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping))
    throw Error('Bindings must be an object');
  if (Object.keys(mapping).some((k) => !expected.has(k)))
    throw Error('An unexpected binding was supplied');
  const result = { ...parsed.spec.recipe };
  for (const [field, name] of Object.entries(refs)) {
    if (!Object.hasOwn(mapping, name)) throw Error('Missing explicit binding: ' + name);
    result[field] = mapping[name];
  }
  return recipeSaveSchema.parse(result);
}
export function serializePortable(document, format = 'json') {
  const parsed =
    typeof document === 'string'
      ? parsePortable(document)
      : storedPortableSchema
          .superRefine((value, context) => checkInlineFields(value.spec, context))
          .parse(document);
  const safe = portableForReview(parsed);
  return format === 'yaml' ? stringify(safe) : JSON.stringify(safe, null, 2) + '\n';
}
export function portableDiff(before, after, warnings = []) {
  const original = before?.spec || {},
    next = after.spec;
  const a = before ? portableForReview(before, warnings).spec : {},
    b = portableForReview(after, warnings).spec;
  return [
    ...new Set([
      ...Object.keys(a.recipe || {}),
      ...Object.keys(b.recipe || {}),
      ...Object.keys(a.references || {}),
      ...Object.keys(b.references || {}),
    ]),
  ]
    .sort()
    .filter(
      (k) =>
        canonical(original.recipe?.[k]) !== canonical(next.recipe?.[k]) ||
        original.references?.[k] !== next.references?.[k],
    )
    .map((field) => ({
      field,
      before: a.references?.[field] ? { reference: a.references[field] } : a.recipe?.[field],
      after: b.references?.[field] ? { reference: b.references[field] } : b.recipe?.[field],
    }));
}
