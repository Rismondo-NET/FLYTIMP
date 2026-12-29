import { readFileSync } from 'node:fs';
import { matchUpdaterPolicy } from '../public/recipe-validation.js';
import { updaterPolicies } from './assignment-controls.js';

const shortcutProfiles = JSON.parse(
  readFileSync(new URL('../catalog/desktop-shortcuts.json', import.meta.url), 'utf8'),
);
const escape = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const version = (value) => {
  if (!/^\d+(\.\d+){1,3}$/.test(value)) throw Error('Expected a numeric application version');
  return [...String(value).split('.').map(Number), 0, 0].slice(0, 4);
};
const older = (a, b) => {
  const left = version(a),
    right = version(b);
  for (let i = 0; i < 4; i++) if (left[i] !== right[i]) return left[i] < right[i];
  return false;
};

// These are the recipe inputs read by DesktopShortcuts.ps1, InstallerControls.ps1 and the MSI default.
export function msiArgumentInputs(recipe = {}) {
  return [
    recipe.installContext || 'system',
    recipe.installArgs || '',
    !!recipe.suppressDesktopShortcut,
    recipe.desktopShortcutMSIArgs || '',
    recipe.installScript || '',
    recipe.source || 'evergreen',
    recipe.evergreenName || '',
    recipe.wingetId || '',
    recipe.updaterControl || 'preserve',
    recipe.updaterPolicyId || '',
    recipe.updaterActions || [],
  ];
}
export function reconstructMsiArguments(recipe, release, msi = {}) {
  let args = String(recipe.installArgs || '');
  if (recipe.suppressDesktopShortcut && !recipe.installScript) {
    const identity =
      recipe.source === 'winget'
        ? 'winget:' + recipe.wingetId
        : recipe.source === 'manual'
          ? 'manual:'
          : 'evergreen:' + recipe.evergreenName;
    const rule = shortcutProfiles.find((p) =>
        p.ids.some((id) => id.toLowerCase() === identity.toLowerCase()),
      )?.msi,
      custom = String(recipe.desktopShortcutMSIArgs || '');
    if (custom) args = (args + ' ' + custom).trim();
    else if (rule) {
      const pattern = new RegExp('(?<!\\S)' + escape(rule.key) + '=(?:"[^"]*"|\\S*)', 'gi');
      args = (args.replace(pattern, '').trim() + ' ' + rule.key + '=' + rule.value).trim();
    }
  }
  const mode = recipe.updaterControl || 'preserve';
  if (mode !== 'preserve') {
    if (!['disable', 'enable'].includes(mode)) throw Error('Unknown updater policy');
    const custom = recipe.updaterActions || [],
      policy = matchUpdaterPolicy(recipe, updaterPolicies);
    if (custom.length && mode !== 'disable')
      throw Error('Custom updater settings only turn built-in updates off');
    if (!custom.length && policy?.minimumVersion && older(release.version, policy.minimumVersion))
      throw Error('Updater policy requires a newer version');
    const actions = custom.length ? custom : policy?.[mode];
    if (!actions?.length) throw Error('No applicable updater settings');
    const argumentsToAdd = actions.filter((a) => a.type === 'installArgument');
    for (const argument of argumentsToAdd) {
      if (!(argument.installerTypes || ['msi', 'exe']).includes('msi'))
        throw Error('Updater setting does not support MSI');
      if (
        argument.property &&
        new RegExp('(?:^|\\s)' + escape(argument.property) + '=', 'i').test(args)
      )
        throw Error('Installer arguments already set ' + argument.property);
    }
    if (argumentsToAdd.length)
      args = (args + ' ' + argumentsToAdd.map((a) => String(a.value)).join(' ')).trim();
  }
  if (recipe.installContext === 'user')
    return !Object.hasOwn(msiPropertyAssignments(args), 'ALLUSERS') && msi.ALLUSERS === '2'
      ? (args + ' ALLUSERS=2 MSIINSTALLPERUSER=1').trim()
      : args;
  return Object.hasOwn(msiPropertyAssignments(args), 'ALLUSERS')
    ? args
    : ('ALLUSERS=1 ' + args).trim();
}

// Tokenize assignments without losing explicit empty values or matching text inside a quoted value.
export function msiPropertyAssignments(args) {
  const properties = {};
  let token = '',
    quoted = false;
  const flush = () => {
    const match = /^([A-Za-z_][A-Za-z0-9_.]*)=(.*)$/s.exec(token);
    if (match) properties[match[1]] = match[2];
    token = '';
  };
  for (let i = 0; i < args.length; i++) {
    const char = args[i];
    if (char === '"') {
      if (quoted && args[i + 1] === '"') {
        token += '"';
        i++;
      } else quoted = !quoted;
    } else if (/\s/.test(char) && !quoted) flush();
    else token += char;
  }
  if (quoted) throw Error('Unterminated quoted MSI argument');
  flush();
  return properties;
}
