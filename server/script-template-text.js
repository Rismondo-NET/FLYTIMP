// Template substitutions run after these strings have been quoted into PowerShell.
// Argument joins and shortcut rewrites can assemble a marker, so reserve its shared ## prefix.
export const scriptTemplateTextMessage =
  'Text cannot contain ## (reserved for script template markers)';
const reserved = (value) => typeof value === 'string' && value.includes('##');

/** @typedef {(string | number)[]} TextPath */
/** @type {(value: unknown) => [TextPath, unknown][]} */
const whole = (value) => [[[], value]];
// Recipe text inserted into the generated scripts before their marker substitutions. Stored
// recipes and build snapshots from earlier releases may still contain the prefix: they parse
// on every read path, and saves, imports and package generation refuse them.
/** @type {Record<string, { label: string, text: (value: unknown) => [TextPath, unknown][] }>} */
const recipeText = {
  name: { label: 'Name', text: whole },
  publisher: { label: 'Publisher', text: whole },
  installArgs: { label: 'Install arguments', text: whole },
  uninstallFile: { label: 'Uninstall executable', text: whole },
  uninstallArgs: { label: 'Uninstall arguments', text: whole },
  uninstallRegistryKey: { label: 'Quiet uninstall registry key', text: whole },
  desktopShortcutMSIArgs: { label: 'Desktop shortcut MSI arguments', text: whole },
  desktopShortcutEXEArgs: { label: 'Desktop shortcut EXE arguments', text: whole },
  manualVersion: { label: 'Manual version', text: whole },
  archiveInstaller: { label: 'Installer inside the ZIP archive', text: whole },
  msixDependencies: {
    label: 'MSIX dependency path',
    text: (value) =>
      Array.isArray(value) ? value.map((dependency, i) => [[i, 'path'], dependency?.path]) : [],
  },
  updaterActions: {
    label: 'Updater install argument',
    text: (value) =>
      Array.isArray(value)
        ? value.map((action, i) => [
            [i, 'value'],
            action?.type === 'installArgument' ? action.value : undefined,
          ])
        : [],
  },
};
export const scriptTemplateRecipeFields = Object.keys(recipeText);

/** Reserved-text findings for one recipe field value; paths are relative to the field. */
export function scriptTemplateFieldIssues(field, value) {
  return recipeText[field].text(value).filter(([, text]) => reserved(text));
}

/**
 * Every recipe field whose script text contains the reserved prefix.
 * @param {Record<string, unknown> | null | undefined} recipe
 * @returns {{ field: string, path: TextPath, message: string }[]}
 */
export function recipeTemplateTextIssues(recipe) {
  if (!recipe || typeof recipe !== 'object') return [];
  return scriptTemplateRecipeFields.flatMap((field) =>
    scriptTemplateFieldIssues(field, recipe[field]).map(([path]) => ({
      field: [field, ...path].join('.'),
      path: [field, ...path],
      message: `${recipeText[field].label} contains ##, which is reserved for script template markers. Edit the recipe, remove it and save.`,
    })),
  );
}

/** Refuse package generation for a stored recipe that predates the reserved-text rule. */
export function assertRecipeTemplateText(recipe) {
  const issues = recipeTemplateTextIssues(recipe);
  if (issues.length)
    throw Object.assign(
      new Error('Recipe needs configuration: ' + issues.map((i) => i.message).join(' ')),
      {
        status: 422,
        code: 'RECIPE_TEMPLATE_TEXT',
        issues: issues.map(({ field, message }) => ({ field, message })),
      },
    );
}

// Values from the application source (WinGet, Evergreen, GitHub, a manual or custom source) reach
// the same marker substitutions as recipe text, but no recipe edit can change them. They are
// reserved on the same terms: discovery refuses such a release, and package generation never
// receives one. The fields are the release properties the generator writes into script text as
// plain quoted text. The product code, the Apps and Features entries and a release-level archive
// path are not listed: they reach scripts only as base64 JSON, or not at all (see
// test/release-template-text.test.js, which proves every other property the generator reads).
/** @type {(label: string) => { label: string, text: (value: unknown) => [TextPath, unknown][] }} */
const releaseField = (label) => ({ label, text: whole });
/** @type {Record<string, { label: string, text: (value: unknown) => [TextPath, unknown][] }>} */
const releaseText = {
  version: releaseField('Version'),
  type: releaseField('Installer type'),
  installerType: releaseField('Installer engine'),
  installArgs: releaseField('Silent install arguments'),
};
export const scriptTemplateReleaseFields = Object.keys(releaseText);
export const releaseTemplateTextMessagePrefix =
  'The application source supplied text that cannot be packaged: ';

/**
 * Every upstream-derived release field whose script text contains the reserved prefix.
 * @param {Record<string, unknown> | null | undefined} release
 * @returns {{ field: string, path: TextPath, message: string }[]}
 */
export function releaseTemplateTextIssues(release) {
  if (!release || typeof release !== 'object') return [];
  return scriptTemplateReleaseFields.flatMap((field) =>
    releaseText[field]
      .text(release[field])
      .filter(([, text]) => reserved(text))
      .map(([path]) => ({
        field: [field, ...path].join('.'),
        path: [field, ...path],
        message: `${releaseText[field].label} (${[field, ...path].join('.')}) contains ##, which is reserved for script template markers.`,
      })),
  );
}

/** The operator-facing wording; the recipe cannot fix these values, so it never says to edit it. */
export function releaseTemplateTextMessage(issues) {
  return (
    releaseTemplateTextMessagePrefix +
    issues.map((i) => i.message).join(' ') +
    ' No package was generated. Editing the recipe does not change this value: it clears when the application source publishes corrected metadata and the source is checked again.'
  );
}

/** Refuse package generation, or a stored release, whose source-supplied text holds the prefix. */
export function assertReleaseTemplateText(release) {
  const issues = releaseTemplateTextIssues(release);
  if (issues.length)
    throw Object.assign(new Error(releaseTemplateTextMessage(issues)), {
      status: 422,
      code: 'RELEASE_TEMPLATE_TEXT',
      issues: issues.map(({ field, message }) => ({ field, message })),
    });
}
