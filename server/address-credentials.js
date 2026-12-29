// Keeps the credentials in addresses from everybody who cannot edit: an answer to a reader and what
// leaves the console show "[redacted]" in their place. Whoever edits gets the stored text, so nothing
// hidden ever comes back.
import { hash, randomBytes } from 'node:crypto';

const hidden = '[redacted]';

// Wide on purpose: nobody has to save a shown address, so hiding too much costs little.
const credentialName =
  /token|secret|pass|pwd|pw$|credential|signature|session|auth(?!or(?!iz))|jwt|sas|hmac|hdne|hdnts|ticket|assertion|saml|bearer|connectionstring|licen[cs]e|invit|verif|key(?:pair)?(?:id)?\d*$|accessid$|(?:sig|sign|(?<!error|exit|status|country|language|product)code|policy|otp|serial|hash|md5)\d*$|^(?:sig|cred|pat|pin|sid|sn|st|hm|gda)$/i;
// The address of a download can carry a credential under any name, so its whole query is hidden.
// `metadata` is the item of a source, with field names of its own.
const downloadField = /^(?:metadata|manualurl|\w{0,80}uri|\w{0,80}download_?url|installerurl)$/i;
// A reader could test guesses of a credential against the hash of a stored profile or script. Under a
// key of this process equal ones still look equal, which is all a page of a reader needs. Hashes of
// files, of the directory of a customer and of the catalogue stay, and the identifiers of records.
const plainHash =
    /^(?:manual|installer|payloadinstaller|package|artifact|icon)?sha256$|^(?:directoryrevision|defaultsrevision|definitiondigest)$|(?:thumbprint|(?<!application)ids?)$/i,
  // The marker of an update is a hash in the form of a GUID. The evidence of a device lists some by it.
  marker = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i,
  byMarker = /^(?:states|outcomes)$/,
  hashKey = randomBytes(32).toString('hex');

// An address inside an address is percent-encoded once per level, and so are its separators.
const code = (/** @type {string[]} */ ...hex) => `%(?:25)*(?:${hex.join('|')})`,
  scheme = `(?::|${code('3A')})(?:/|${code('2F')}){2}`,
  login = new RegExp(
    `(${scheme})(?:(?!${code('2F', '3F', '23')})[^/?#])+(?:@|${code('40')})`,
    'gi',
  ),
  separators = new RegExp(
    `[/?#&;,]|\\\\u0026|${code('2F', '3F', '23', '26', '3B', '2C')}|(=|\\\\u003d|${code('3D')})`,
    'gi',
  ),
  secretPath = /\/(?:tokens?|webhook(?:b2)?)\/|:\/\/(?:hooks\.|[^/]*\bwebhook\.)[^/]*\//i;

/** Where the value of the first parameter that names a credential starts. @param {string} address */
function credentialStart(address) {
  let from = 0;
  for (const { index, 0: separator, 1: equals } of address.matchAll(separators)) {
    const name = equals && address.slice(from, index);
    from = index + separator.length;
    if (!name) continue;
    const plain = name.replace(/%(?:25)*([\da-f]{2})/gi, (_code, hex) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
    if (credentialName.test(plain.replace(/[^a-z\d]/gi, ''))) return from;
  }
  return 0;
}
/** The address up to its first credential. @param {string} address @param {boolean} download */
function hideAddress(address, download) {
  if (!/[=?@%]/.test(address) && !secretPath.test(address)) return address;
  const shown = /@|%(?:25)*40/.test(address) ? address.replace(login, `$1${hidden}@`) : address,
    path = secretPath.exec(shown),
    ends = [
      path ? path.index + path[0].length : 0,
      credentialStart(shown),
      download ? shown.indexOf('?') + 1 : 0,
    ].filter((end) => end && end < shown.length);
  return ends.length ? shown.slice(0, Math.min(...ends)) + hidden : shown;
}

// An address in a text ends at white space or a quote. `'` is allowed in an address, so it ends one
// only when it also started it. An address without a scheme is recognised by its query.
const character = String.raw`(?:[^\s"<>\x60\\]|\\u00(?:26|3d))`,
  addresses = new RegExp(
    `(?<='[a-z\\d+.-]*)${scheme}(?:(?!')${character})*|${scheme}${character}*|\\?${character}+`,
    'gi',
  ),
  onlyAddress = new RegExp(`^[a-z\\d+.-]+${scheme}\\S*$`, 'i'),
  encodedScheme = new RegExp(code('3A') + '/|' + code('3A') + code('2F'), 'i'),
  base64 = /(?<![a-z\d+/])(?![\da-f]{64}(?![a-z\d+/]))[a-z\d+/]{32,}(?:\r?\n[a-z\d+/]+)*={0,2}/gi,
  // PNG, JPEG, GIF and ICO: bytes of a picture can look like an address by chance.
  picture = /^(?:iVBORw0KGgo|\/9j\/|R0lGOD|AAABAA)/;

/** @param {string} text @param {boolean} download @returns {string} */
function hideText(text, download) {
  let shown = text;
  if (
    text.includes('://') ||
    (text.includes('?') && text.includes('=')) ||
    (text.includes('%') && encodedScheme.test(text))
  )
    shown = onlyAddress.test(text)
      ? hideAddress(text, download)
      : text.replace(addresses, (address) => hideAddress(address, download));
  // A script can be stored as base64, of UTF-8 or UTF-16.
  return shown.length < 32
    ? shown
    : shown.replace(base64, (encoded) => {
        if (picture.test(encoded)) return encoded;
        const plain = Buffer.from(encoded, 'base64').toString('latin1').replaceAll('\0', '');
        return hideText(plain, download) === plain ? encoded : hidden;
      });
}

/** @param {string} value */
const keyed = (value) => hash('sha256', hashKey + value, 'base64url').slice(0, 22);
/** @typedef {{download: boolean, marker: boolean, byMarker: boolean, scripts: boolean, plainHash: boolean, shown: string}} Field */
/** Field names repeat in every row of a large answer. @type {Map<string, Field>} */
const fields = new Map();
/** @param {string} key */
function fieldOf(key) {
  let field = fields.get(key);
  if (!field) {
    if (fields.size > 5000) fields.clear();
    field = {
      download: downloadField.test(key),
      marker: key === 'markerId',
      byMarker: byMarker.test(key),
      scripts: key === 'generatedScripts',
      plainHash: plainHash.test(key),
      shown: hideText(key, false),
    };
    fields.set(key, field);
  }
  return field;
}
/**
 * The value without credentials in its addresses. Only what changes is copied; the given value, which
 * can be a stored record or an answer for an editor too, never changes.
 * @template T
 * @param {T} value @param {boolean} [hashes] Whether to hide the hashes of stored texts too.
 * @returns {T}
 */
export function withoutAddressCredentials(value, hashes = false) {
  return /** @type {T} */ (shownValue(value, hashes, fieldOf('')));
}
/** @param {any} value @param {boolean} hashes @param {Field} field @returns {any} */
function shownValue(value, hashes, field) {
  if (typeof value === 'string') {
    const isHash =
      (field.marker && marker.test(value)) ||
      (value.length === 64 && !field.plainHash && /^[\da-f]+$/i.test(value));
    return hashes && isHash ? keyed(value) : hideText(value, field.download);
  }
  if (!value || typeof value !== 'object') return value;
  if (typeof value.toJSON === 'function') {
    const json = value.toJSON(),
      shown = shownValue(json, hashes, field);
    return shown === json ? value : shown;
  }
  // The items of a list, and all that `metadata` or the generated scripts hold, count as that field.
  const same = Array.isArray(value) || field.download || field.scripts,
    shownKey = (/** @type {string} */ key) =>
      hashes && field.byMarker && marker.test(key) ? keyed(key) : fieldOf(key).shown;
  let copy,
    renamed = false;
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (!Array.isArray(value) && shownKey(key) !== key) renamed = true;
    if (typeof child !== 'string' && (!child || typeof child !== 'object')) continue;
    // The version of a custom source names the hash of its uploaded files like that of a stored text.
    const name = key === 'fingerprint' && value.files ? 'sha256' : key,
      shown = shownValue(child, hashes, same ? field : fieldOf(name));
    if (shown !== child)
      (copy ??= Array.isArray(value) ? value.slice() : { ...value })[key] = shown;
  }
  copy ??= value;
  return renamed
    ? Object.fromEntries(Object.entries(copy).map(([key, child]) => [shownKey(key), child]))
    : copy;
}

/**
 * Every JSON answer passes here, also errors and the answers of routes added later. Register it
 * before anything that can answer.
 * @param {(req: import('express').Request) => 'everything' | 'hashes' | 'nothing'} mayRead What this answer
 *   may show of stored credentials and of their hashes, asked when it is sent.
 * @returns {import('express').RequestHandler}
 */
export const hideAnswerCredentials = (mayRead) =>
  function hideCredentials(req, res, next) {
    const json = res.json;
    res.json = function (body) {
      let may = 'nothing';
      try {
        may = mayRead(req);
      } catch (error) {
        // An error still gets its answer. Anything else could show an editor a shortened address to save.
        if (this.statusCode < 400) throw error;
      }
      return json.call(
        this,
        may === 'everything' ? body : withoutAddressCredentials(body, may === 'nothing'),
      );
    };
    next();
  };
