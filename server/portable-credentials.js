const compactName = (name) => name.replace(/[-_.]/g, '');
// Names that end in "Key" but name a keyboard shortcut, sort order or registry location.
const harmlessKeyName =
  /^(?:hot|sort|registry|reg|primary|foreign|partition|row|lookup|keyboard|shortcut)key$/i;
const credentialKeyName = (name) =>
  /(?:^|[-_.])key$/i.test(name) ||
  (/[a-z0-9]Key$/.test(name) && !harmlessKeyName.test(compactName(name))) ||
  /(?:api|access|account|private|license|activation|pid|signing|subscription|client|consumer|master|auth|secret|encryption|session|service|storage|shared|product|registration|install|app|hmac|aes|enc|crypto|function|webhook|ssh|keyvault)key$/i.test(
    compactName(name),
  );
const credentialName = (name) => {
  const compact = compactName(name);
  return (
    /(?:password|passwd|passphrase|passcode|pass|pwd|pw|token|secret|signature|credentials?|authorization|connectionstring)$/i.test(
      compact,
    ) ||
    /^(?:sig|sas|pat|auth|code|jwt)$/i.test(compact) ||
    /^(?:serial(?:number)?|sn|license|activationcode|reg(?:istration)?code|unlockcode)$/i.test(
      compact,
    ) ||
    credentialKeyName(name)
  );
};

const assignment =
  /(?:^|[\s{(;,])(\$env:|(?:\[[a-z][\w.]{0,79}\]\s*)?\$|--?|\/)?['"]?([a-z_][\w.-]*)['"]?(?=\s*[:=]\s*("[^"\r\n]*"|'[^'\r\n]*'|[^\s;,}]+))/gim;
const flag = /(?:^|[\s(])(?:--?|\/)([a-z_][\w.-]*)(?=\s+("[^"\r\n]*"|'[^'\r\n]*'|[^\s;,}]+))/gim;
const externalReference =
  /^(?:\$env:[\w]+|\$\{env:[\w]+\}|%[\w]+%|\$\{[a-z_][\w.]*\}|\$[a-z_]\w*)$/i;
const unquote = (value) => value.replace(/^['"]|['"]$/g, '');
const registryPath =
  /^(?:Registry::)?(?:HK(?:LM|CU):|HKEY_(?:LOCAL_MACHINE|CURRENT_USER|CLASSES_ROOT|USERS|CURRENT_CONFIG|PERFORMANCE_DATA))(?=$|[\\/])/i;
const namedCredential = (name, value) =>
  credentialName(name) && !(registryPath.test(unquote(value)) && credentialKeyName(name));
const literalArgument = (value) => {
  const literal = unquote(value);
  return !!literal && (value.startsWith("'") || !externalReference.test(literal));
};
const literalPowerShellAssignment = (value) =>
  /^["']/.test(value) || /^(?:\d+|0x[a-f\d]+)$/i.test(value);
const userAndPassword = (name, value) =>
  /^(?:u|user)$/i.test(name) && /^[^\s:]+:.+/.test(unquote(value));

const credentialParameters = (parameters) =>
  [...parameters].some(([name, value]) => !!value && credentialName(name));
const urlPathSegments = (url) =>
  url.pathname
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });

export function containsCredentialedUrl(value) {
  if (value && typeof value === 'object') return Object.values(value).some(containsCredentialedUrl);
  if (typeof value !== 'string') return false;
  for (const match of value.matchAll(/\b[a-z][a-z\d+.-]{0,31}:\/\/[^\s<>"'`]+/gi)) {
    try {
      const url = new URL(match[0]);
      const segments = urlPathSegments(url);
      const fragment = url.hash.slice(1);
      if (
        url.username ||
        url.password ||
        credentialParameters(url.searchParams) ||
        credentialParameters(new URLSearchParams(fragment)) ||
        (fragment.includes('?') &&
          credentialParameters(new URLSearchParams(fragment.slice(fragment.indexOf('?'))))) ||
        segments.slice(0, -1).some((segment) => /^tokens?$/i.test(segment)) ||
        (/^hooks\.slack(?:-gov)?\.com$/.test(url.hostname) && segments.length > 1) ||
        (/(?:^|\.)webhook\.office(?:365)?\.com$/.test(url.hostname) && segments.length > 0) ||
        (/^(?:outlook\.office(?:365)?\.com|teams\.microsoft\.com)$/.test(url.hostname) &&
          /^webhook(?:b2)?$/i.test(segments[0] || '') &&
          segments.length > 1)
      )
        return true;
    } catch {
      if (/^[a-z][a-z\d+.-]*:\/\/[^/?#]*@/i.test(match[0])) return true;
    }
  }
  return false;
}

export function containsCredential(value) {
  if (typeof value !== 'string') return false;
  if (
    /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|pfa_[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}|xox[abprs]-[A-Za-z0-9-]+)\b/i.test(
      value,
    ) ||
    /\b(?:AKIA[0-9A-Z]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/.test(value) ||
    /\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=-]{8,}/i.test(value)
  )
    return true;
  // A plaintext conversion can receive a piped or computed value.
  if (/\bConvertTo-SecureString\b/i.test(value) && /(?:^|\s)-AsPlainText\b/i.test(value))
    return true;
  for (const [, prefix, name, argument] of value.matchAll(assignment)) {
    if (prefix?.includes('$') && !literalPowerShellAssignment(argument)) continue;
    if (
      (namedCredential(name, argument) ||
        (prefix?.startsWith('-') && userAndPassword(name, argument))) &&
      literalArgument(argument)
    )
      return true;
  }
  const sqlUtility = /(?:^|[\s"'\\/])(?:sqlcmd|osql|bcp)(?:\.exe)?(?=$|[\s"'])/i.test(value);
  for (const [, name, argument] of value.matchAll(flag))
    if (
      (namedCredential(name, argument) ||
        userAndPassword(name, argument) ||
        (sqlUtility && name === 'P')) &&
      literalArgument(argument)
    )
      return true;
  for (const [command] of value.matchAll(
    /(?:^|[\s"'\\/])mysql(?:dump|admin|import|check|show|sh)?(?:\.exe)?(?=$|[\s"'])[^;|\r\n]*/gi,
  ))
    for (const [, argument] of command.matchAll(/(?:^|\s)-p("[^"\r\n]*"|'[^'\r\n]*'|[^\s;,}]+)/g))
      if (literalArgument(argument)) return true;
  for (const [command] of value.matchAll(/\bSet-Variable\b[^;\r\n]*/gi)) {
    const args = new Map(
      Array.from(command.matchAll(flag), ([, name, argument]) => [name.toLowerCase(), argument]),
    );
    if (
      args.has('name') &&
      args.has('value') &&
      namedCredential(unquote(args.get('name')), args.get('value')) &&
      literalArgument(args.get('value'))
    )
      return true;
  }
  return containsCredentialedUrl(value);
}
