function consoleNumber(value) {
  return Number(value).toLocaleString('en-US');
}
function consoleLabel(value) {
  const text = String(value ?? '');
  const labels = {
    admin: 'Administrator',
    evergreen: 'Evergreen',
    winget: 'WinGet',
    github: 'GitHub Releases',
    notApplicable: 'Not applicable',
    NonInteractive: 'Non-interactive',
    smtp: 'Email',
    system: 'System',
  };
  if (Object.hasOwn(labels, text)) return labels[text];
  const words = /^[a-z]+(?:[-_][a-z]+)*$/.test(text)
    ? text.replaceAll('-', ' ').replaceAll('_', ' ')
    : text;
  return words.charAt(0).toUpperCase() + words.slice(1);
}
function consoleCount(value, singular, plural = singular + 's') {
  return consoleNumber(value) + ' ' + (Number(value) === 1 ? singular : plural);
}

// Errors are stored in the words of the service that reported them. The shared module says the same
// to a person; until it has loaded, the exact text is shown.
/** @type {(text: string, nameOf?: (id: string) => string | undefined) => string} */
var readableError = (text) => text;
var readableErrorsReady = import('./readable-errors.js').then(
  (module) => {
    readableError = module.readableError;
  },
  () => {},
);
/** @type {{from: unknown[], names: Map<string, string>} | undefined} */
var loadedNames;
/** The name of a group or published app this page has loaded, by its Intune ID. The names are read
 * once and again when the page has other data; its lists are replaced, never edited row by row.
 * @param {string} id */
function loadedName(id) {
  const lists = [state.group, state.recipe, state.publication],
    from = [...lists, ...lists.map((list) => list?.length)];
  if (!loadedNames || from.some((value, index) => value !== loadedNames.from[index]))
    loadedNames = { from, names: readLoadedNames() };
  return loadedNames.names.get(id);
}
function readLoadedNames() {
  /** @type {Map<string, string>} */
  const names = new Map(),
    recipes = new Map((state.recipe || []).map((recipe) => [recipe.id, recipe])),
    uses = new Map();
  for (const group of /** @type {any[]} */ (state.group || []))
    if (group.groupId) names.set(group.groupId.toLowerCase(), group.displayName);
  for (const { appId, recipeId, version, updatesOnly } of state.publication || []) {
    const recipe = appId && recipes.get(recipeId);
    if (!recipe) continue;
    const profile = recipe.profileName && recipe.profileName !== 'Default' && recipe.profileName;
    names.set(
      appId.toLowerCase(),
      [[recipe.name, version].filter(Boolean).join(' '), profile, updatesOnly && 'update only']
        .filter(Boolean)
        .join(' · '),
    );
  }
  // A name that two of them share would hide which one failed, so both keep their ID.
  for (const name of names.values()) uses.set(name, (uses.get(name) || 0) + 1);
  for (const [id, name] of names) if (uses.get(name) > 1) names.delete(id);
  return names;
}
/** The architecture an Intune app was packaged for, if its package is known.
 * @param {string} publicationId @returns {string | undefined} */
function publicationArchitecture(publicationId) {
  const buildId = state.publication?.find((p) => p.id === publicationId)?.buildId;
  return state.build?.find((b) => b.id === buildId)?.recipe?.architecture;
}
/** For display only, and only for a text known to report a failure. Never for what somebody typed,
 * for evidence, or for a value that is compared or sent back.
 * @param {string} text
 * @param {string} [customerId] The customer the failure belongs to, unless it is the loaded one. Names
 *   never cross customers. */
function failureText(text, customerId) {
  return readableError(text, (id) =>
    customerId === undefined || customerId === state.tenant?.id ? loadedName(id) : undefined,
  );
}
/** The stored text for a details view, if it reads differently from what is shown.
 * @param {string} text @param {string} shown */
function originalErrorMarkup(text, shown) {
  return text && shown !== text
    ? `<details class="technical-evidence"><summary>Original error text</summary><pre>${esc(text)}</pre></details>`
    : '';
}
/** A stored failure with its original text.
 * @param {string} text
 * @param {{customerId?: string, label?: string, className?: string}} [options] The label stands before it. */
function failureMarkup(text, { customerId, label = '', className = 'error-text' } = {}) {
  const shown = failureText(text, customerId);
  return `<p class="${className}">${esc(label + shown)}</p>${originalErrorMarkup(text, shown)}`;
}

/** @param {unknown[][]} rows */
function consoleCsv(rows) {
  const cell = (value) => {
    const text = String(value ?? '');
    const safe = /^[\t\r\n]|^\s*[=+@-]/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  return rows.map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
}

function downloadConsoleCsv(filename, csv, { bom = true } = {}) {
  const file = new Blob([bom ? '\uFEFF' + csv : csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
