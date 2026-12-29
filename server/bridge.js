import { execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
import { SourceFailureError } from './source-failures.js';
import { progressReader, withoutProgress } from './job-progress.js';
/**
 * Error text from PowerShell can quote a storage URL from a connection exception. Its query string
 * (a SAS token), any loose SAS signature and any other credential are removed before the text is
 * stored or shown.
 * @param {unknown} text
 */
export function redactBridgeText(text) {
  return redactCredentials(
    String(text ?? '').replace(
      /(https?:\/\/(?:(?!https?:\/\/)[^\s?#"'<>])+)\?[^\s#"'<>]*/gi,
      '$1?[redacted]',
    ),
  );
}
// A parameter whose name ends in `sig` or `signature` (sig, api_sig, oauth_signature,
// x-amz-signature) wherever it sits: first in a query, after `&`, `&amp;` or `;`, in a fragment,
// or loose in text.
const looseSignature = /([?#&;\s]|^)([\w.-]*(?:sig|signature))=(?!\[redacted\])[^&\s"'<>#]*/gi;
/**
 * The last `max` characters of worker error output, cut at a line or word boundary: a cut inside
 * a signed URL would keep its query (credentials, tokens, a signature) without the URL that marks
 * it for redaction, so the partial first word is dropped.
 * @param {string} text
 * @param {number} max
 */
export function boundedErrorTail(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(-max);
  const boundary = cut.search(/\s/);
  return boundary < 0 ? '' : cut.slice(boundary + 1);
}
/**
 * Redacts signed URLs from every string in a value, including strings inside arrays.
 * It returns a copy for presentation; a stored record is never rewritten.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function redactStrings(value) {
  if (typeof value === 'string') return /** @type {T} */ (redactBridgeText(value));
  if (Array.isArray(value)) return /** @type {T} */ (value.map(redactStrings));
  if (!value || typeof value !== 'object') return value;
  return /** @type {T} */ (
    Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactStrings(child)]))
  );
}
// Only error text can quote a credential from a connection exception without a signature name, so
// only fields named for an error or failure lose every URL query. Every other field (progress
// messages, results, a request's definitions such as a recipe's source URI) holds values an
// operator needs to read: only signed URLs and loose signatures in them are redacted.
const errorTextField = /error|failure/i;
const signedQuery = /(?:^|[?&;])[\w.-]*(?:sig|signature)=/i;
/** @param {string} text */
const redactSignedUrls = (text) =>
  text
    .replace(/(https?:\/\/(?:(?!https?:\/\/)[^\s?#"'<>])+)\?([^\s#"'<>]*)/gi, (url, base, query) =>
      signedQuery.test(query) ? `${base}?[redacted]` : url,
    )
    .replace(looseSignature, '$1$2=[redacted]');
const authorizationHeader =
  /(\bAuthorization(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?(?:Bearer|Basic)\s+)(?!\[redacted\]|token(?:[\s.,]|$))[^\s"'\\,;<>]+/gi;
// A word after "Bearer" is prose ("Bearer token expired"), also in other languages, and `error="…"`
// is a challenge. A token starts with a character that RFC 6750 allows.
const bearer =
  /\b(Bearer\s+)(?!\[redacted\]|token-|\W\s|[A-Za-z_]{1,24}(?:=\\*"|[.,;:!?)'"\\]*(?:\s|$|[^\x00-\x7f])))[\w.~+/=%-][^\s"'\\,;<>]*/gi;
const addressLogin = /(https?:\/\/)(?!\[redacted\]@)[^\s/?#@"'<>\\]+@/gi;
const jsonWebToken = /\beyJ[\w-]{5,}\.[\w-]+(?:\.[\w-]*)?/g;
// `name=value`, or `"name": "value"` in JSON, also when its quotes are escaped. A setting such as
// `REQUIREPASSWORD=1` or a whole value such as "notConfigured" is no secret.
const namedSecret =
  /((?:\b(?:client[-_]?)?secret(?:_?(?:text|value))?|client_?assertion|(?:access|refresh|id)_?token|(?<!requires?[-_]?)(?:password|passwd|passphrase|(?<=[;"']\s{0,3})pwd)|shared_?access_?key|account_?key|api[-_]?key|(?<=["'])token)(?:\\*["'])?\s*(?:=\s*|:\s*(?=\\*["']))(?:\\*["'])?)(?!\[redacted\]|(?:(?<=(?<!\\)")(?:\d|true|false|yes|no|on|off|null|none|enabled|disabled|notConfigured)"|(?<=(?<!\\)')(?:\d|true|false|yes|no|on|off|null|none|enabled|disabled|notConfigured)'|(?<=\\")(?:\d|true|false|yes|no|on|off|null|none|enabled|disabled|notConfigured)\\"|(?<!["'])(?:\d|true|false|yes|no|on|off|null|none|enabled|disabled|notConfigured)(?:[\s&,;)}\]]|$)))(?:(?<=(?<!\\)")(?:[^"\\\r\n]|\\.)+|(?<=["'])[^"'\\\r\n]+|[^\s"'\\&,;]+)/gi;
// `X-Api-Key: value` in a header or a log. Without quotes only a long value with a digit is one, so
// that a sentence after the colon stays.
const namedSecretLine =
  /(\b(?:client[-_ ]?secret|(?:x-)?api[-_]?key|(?:access|refresh|id)_token)\s*:\s*)(?!\d{4}-\d\d-\d\d)(?=[^\s"'\\,;]{0,200}\d)[^\s"'\\,;]{16,}/gi;
const privateKey = /(-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----)(?:(?!-----)[^])+/g;
const encodedSignature = /(%(?:25)*(?:3F|26)sig%(?:25)*3D)[\w.~+/=%-]+/gi;
/**
 * Removes credentials wherever they sit. Text without one stays exactly as it is, so this is safe
 * for texts that are compared or recognised later.
 * @param {string} text
 */
const redactExisting = (text) =>
  redactSignedUrls(text)
    .replace(addressLogin, '$1[redacted]@')
    .replace(authorizationHeader, '$1[redacted]')
    .replace(bearer, '$1[redacted]')
    .replace(jsonWebToken, '[redacted]')
    .replace(namedSecret, '$1[redacted]')
    .replace(namedSecretLine, '$1[redacted]')
    .replace(privateKey, '$1[redacted]')
    .replace(encodedSignature, '$1[redacted]');

const hidden = '[redacted]';
const barePassword = /^(?:\/|--?)password$/i;
const triggerWord = /password|net|authorization|token/i;
// Match only the start. In particular, a quote after whitespace may be part of the
// password. Never use a matching quote to decide where a password ends.
const credentialStart =
  /(?:(?<![\w/<-])|(?<=\\(?:[bfnrt]|u[0-9a-f]{4})))(?:\/|--?)password(?=[ \t:=,'"\\])(?:\\*["'])?[ \t]*(?:[:,=][ \t]*)?|(?:(?<![\w.])|(?<=\\(?:[bfnrt]|u[0-9a-f]{4})))net(?:\.exe)?(?:\\*(?:["']|u002[27]))?[ \t]+user[ \t]+(?<user>(?:"[^"]+"|'[^']+'|[^\s"'/-]\S*)(?:[ \t]+|$))|(?<digest>(?:\b|(?<=\\(?:[bfnrt]|u[0-9a-f]{4})))Authorization(?:\\*["'])?[ \t]*[:=][ \t]*(?:\\*["'])?Digest[ \t]+)(?=[\w-]+[ \t]*=)|(?<xml>(?:<|\\u003c)password(?:[ \t](?:(?!\\u003[ce])[^<>])*|\\*)(?:>|\\u003e))|(?<token>(?:\b|(?<=\\(?:[bfnrt]|u[0-9a-f]{4})))token[ \t]*=(?!=+[\t ])[ \t]*)/gi;
const nonValue =
  /(?:(?<![:=])[-/][\w-]|\$(?:[\w:]|\{)|\(|\*(?:\s|$)|(?:as|is|was|not|and|or|for|must|has|option|parameter|command|failed|with|requires|required|switch)[.,;:]?(?=\s|$))/iy;
const tokenSetting =
  /(?:(?:\d|true|false|yes|no|on|off|null|none|enabled|disabled|notConfigured)(?=[\s&,;)}\]]|$)|(["'])(?:\d|true|false|yes|no|on|off|null|none|enabled|disabled|notConfigured)\1|\$(?:[\w:]|\{)|[a-z]+-[a-z]+(?=[\s&;]|$))/iy;
const quoted = /\\*(?:["']|\\u002[27])/iy;
const tokenEnd = /[\s&;]/g;
const passwordEnd = /(?:<|(?<!\\)\\+u003c)\\*\/password[ \t]*\\*(?:>|u003e)/gi;
const logEscape = /\\(?:[nrt]|u[0-9a-f]{4})/i;

/** @param {string} line */
function redactLine(line) {
  let result = '';
  let from = 0;
  let tokenLimit = 0;
  credentialStart.lastIndex = 0;
  for (let match; (match = credentialStart.exec(line));) {
    const start = credentialStart.lastIndex;
    // A name or token can run into another command across a JSON escape.
    if (match.groups.user) {
      const escape = match.groups.user.search(logEscape);
      if (escape >= 0)
        return result + line.slice(from, start - match.groups.user.length + escape) + hidden;
    }
    if (start === line.length) break;
    let end = line.length;
    if (match.groups.xml) {
      passwordEnd.lastIndex = start;
      end = passwordEnd.exec(line)?.index ?? end;
    } else if (match.groups.token) {
      // Reuse the checked span for adjacent variable references such as token=$token=$t.
      if (start >= tokenLimit) {
        tokenEnd.lastIndex = start;
        tokenLimit = tokenEnd.exec(line)?.index ?? end;
        if (logEscape.test(line.slice(start, tokenLimit)))
          return result + line.slice(from, start) + hidden;
      }
      tokenSetting.lastIndex = quoted.lastIndex = start;
      if (tokenSetting.test(line)) continue;
      if (!quoted.test(line)) end = tokenLimit;
    } else if (!match.groups.digest) {
      nonValue.lastIndex = start;
      if (nonValue.test(line)) continue;
    }
    // Skip the closing tag too so an escaped </password> cannot start an option.
    credentialStart.lastIndex = match.groups.xml && end < line.length ? passwordEnd.lastIndex : end;
    if (end === start) continue;
    result += line.slice(from, start) + hidden;
    from = end;
  }
  return from ? result + line.slice(from) : line;
}

/** @param {string} text */
function parseLog(text) {
  if (!/^\s*[\[{"]/.test(text)) return;
  try {
    return JSON.parse(text);
  } catch {
    // A truncated log still needs the line rules.
  }
}

/**
 * Only recurse for JSON encoded inside strings. A stack handles deeply nested arrays
 * and objects without using the JavaScript call stack.
 * @param {string} text
 * @param {string} original
 * @param {number} depth
 * @returns {string | undefined}
 */
function redactJson(text, original, depth) {
  const root = parseLog(text);
  if (root === undefined) {
    // A legacy replacement can swallow JSON punctuation. Never recover discarded bytes.
    if (text !== original && parseLog(original) !== undefined) return JSON.stringify(hidden);
    return;
  }
  const holder = [root];
  const pending = [holder];
  let changed = false;
  while (pending.length) {
    const parent = pending.pop();
    let hideNext = false;
    for (const key of Object.keys(parent)) {
      const value = parent[key];
      const hide = hideNext || barePassword.test(key);
      hideNext = Array.isArray(parent) && typeof value === 'string' && barePassword.test(value);
      if (!hide && value && typeof value === 'object') {
        pending.push(value);
        continue;
      }
      if (!hide && typeof value !== 'string') continue;
      let shown = hidden;
      if (!hide) {
        if (/^(?:Proxy-)?Authorization$/i.test(key) && /^Digest\s+[\w-]+\s*=/i.test(value))
          shown = 'Digest ' + hidden;
        else shown = redactLog(value, depth + 1);
      }
      if (value !== shown) {
        parent[key] = shown;
        changed = true;
      }
    }
  }
  if (!changed) return text;
  try {
    return JSON.stringify(holder[0], null, /[\r\n]/.test(text) ? 2 : 0);
  } catch {
    // JSON.stringify has a nesting limit even though JSON.parse does not.
    return JSON.stringify(hidden);
  }
}

/**
 * @param {string} original
 * @param {number} depth
 * @returns {string}
 */
function redactLog(original, depth) {
  const text = redactExisting(original);
  if (depth > 5) return triggerWord.test(text) ? hidden : text;
  if (Buffer.byteLength(original) > 256 * 1024)
    return triggerWord.test(text) ? text.replace(/[^\r\n]+/g, redactLine) : text;
  const json = redactJson(text, original, depth);
  if (json !== undefined) return json;
  if (!/[\r\n]/.test(text)) return redactLine(text);
  const before = original === text ? [] : original.split(/([\r\n])/);
  const lines = text.split(/([\r\n])/);
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const source = before.length === lines.length ? before[i] : line;
    lines[i] = redactJson(line, source, depth) ?? redactLine(line);
  }
  return lines.join('');
}

/** @param {string} text */
export const redactCredentials = (text) => redactLog(text, 0);

/**
 * Error text loses every URL query, any other text only its signed URLs and loose signatures. A
 * request's input (`payload`) holds definitions, never error text.
 * @param {unknown} value
 * @param {boolean} request
 * @returns {unknown}
 */
function redactByField(value, request) {
  if (typeof value === 'string') return redactSignedUrls(value);
  if (Array.isArray(value)) return value.map((child) => redactByField(child, request));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      !request && errorTextField.test(key)
        ? redactStrings(child)
        : redactByField(child, request || key === 'payload'),
    ]),
  );
}
/**
 * Redacts a stored record before it is shown: error text stored before 0.55.0 redacted it at the
 * source can sit in any field, retry or array, so a signed URL or a loose signature is redacted in
 * every field. Fields named for an error or failure also lose unsigned URL queries; every other
 * field keeps an unsigned URL readable. The stored record is never rewritten.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function redactStoredText(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return redactStrings(value);
  return /** @type {T} */ (redactByField(value, false));
}
// JSON.parse keeps only the last occurrence. Scan validated JSON tokens for
// duplicate envelope keys before trusting any retry or upload evidence.
function parseEnvelope(text) {
  const value = JSON.parse(text);
  const keys = new Set();
  let depth = 0;
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}\[\]]/g)) {
    if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') depth--;
    else if (depth === 1 && token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      if (keys.has(key)) throw Error();
      keys.add(key);
    }
  }
  return value;
}
const outputLimit = 8 * 1024 * 1024;
/**
 * Execute a PowerShell protocol action and decode its FACTORY_RESULT envelope.
 * The action-specific contract describes the worker protocol; callers still verify
 * hashes, signatures, content versions and tenant context before using the result.
 * @template {keyof import('../types/contracts.js').BridgeResults} A
 * @param {string} root
 * @param {A} action
 * @param {object} payload
 * @param {number} [timeoutMs]
 * @param {(report: import('./job-progress.js').ProgressReport) => void} [onProgress] receives the
 *   steps a build or upload announces; it never influences the result
 * @returns {Promise<import('../types/contracts.js').BridgeResults[A]>}
 */
export function bridge(root, action, payload, timeoutMs = 1800000, onProgress = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.env.FACTORY_POWERSHELL || 'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(root, 'powershell', 'Invoke-Factory.ps1'),
        '-Action',
        action,
      ],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, FACTORY_ROOT: root, FACTORY_NODE_EXECUTABLE: process.execPath },
      },
    );
    let out = '',
      err = '',
      finished = false;
    const readProgress = progressReader(onProgress);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const stop = (message) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const failure = new Error(message);
      if (process.platform === 'win32' && child.pid) {
        execFile(
          join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 5000 },
          (error) => {
            if (error) child.kill();
            reject(failure);
          },
        );
      } else {
        child.kill();
        reject(failure);
      }
    };
    const timer = setTimeout(
      () => stop('Worker timed out. Review artifacts and Intune before retrying.'),
      timeoutMs,
    );
    child.stdout.on('data', (x) => {
      if (finished) return;
      out += x;
      // Progress lines do not use up the space of a result.
      if (
        out.length > outputLimit &&
        (out.length > 2 * outputLimit || withoutProgress(out).length > outputLimit)
      )
        return stop('Worker output limit exceeded');
      readProgress(x);
    });
    child.stderr.on('data', (x) => {
      err = boundedErrorTail(err + x, 16000);
    });
    child.on('error', (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (finished) return;
      finished = true;
      const marker = 'FACTORY_RESULT:';
      if (!out.includes(marker))
        return reject(
          // Redact the whole text first: a cut URL could otherwise keep part of a signature.
          new Error(
            `Worker failed (${code}): ${redactBridgeText(err || withoutProgress(out)).slice(-2500)}`,
          ),
        );
      try {
        let value;
        try {
          const frames = out.split(/[\r\n]+/).filter((line) => line.includes(marker));
          if (frames.length !== 1 || !frames[0].startsWith(marker)) throw Error();
          value = parseEnvelope(frames[0].slice(marker.length));
          if (
            typeof value?.ok !== 'boolean' ||
            code !== (value.ok ? 0 : 1) ||
            (value.ok
              ? !Object.hasOwn(value, 'result') || Object.hasOwn(value, 'error')
              : typeof value.error !== 'string' ||
                !value.error.trim() ||
                Object.hasOwn(value, 'result'))
          )
            throw Error();
        } catch {
          // Never expose parser excerpts or accept pre-write claims from ambiguous output.
          throw Error('Invalid or ambiguous worker response');
        }
        if (!value.ok) {
          const readOnly = ['Discover', 'Variants', 'SyncCatalogue'].includes(action);
          const facts = {};
          if (readOnly) {
            if (
              Number.isInteger(value.httpStatus) &&
              value.httpStatus >= 100 &&
              value.httpStatus <= 599
            )
              facts.httpStatus = value.httpStatus;
            if (
              typeof value.retryAfterSeconds === 'number' &&
              Number.isFinite(value.retryAfterSeconds) &&
              value.retryAfterSeconds >= 0
            )
              facts.retryAfterSeconds = Math.min(21600, value.retryAfterSeconds);
            if (
              typeof value.upstreamHost === 'string' &&
              value.upstreamHost.length <= 253 &&
              /^[a-z0-9.-]+$/i.test(value.upstreamHost)
            )
              facts.upstreamHost = value.upstreamHost.toLowerCase();
            if (typeof value.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(value.code))
              facts.code = value.code;
            if (
              Number.isInteger(value.candidateCount) &&
              value.candidateCount >= 0 &&
              value.candidateCount <= 1000000
            )
              facts.candidateCount = value.candidateCount;
          }
          const message = redactBridgeText(value.error);
          /** @type {import('../types/contracts.js').ServiceError} */
          const error = readOnly ? new SourceFailureError(message, facts) : new Error(message);
          if (
            typeof value.code === 'string' &&
            /^[A-Z0-9_]{1,80}$/.test(value.code) &&
            value.code === value.code.trim()
          )
            error.code = value.code;
          if (action === 'Publish' && value.uploadAttempted === false)
            error.uploadAttempted = false;
          throw error;
        }
        resolve(value.result);
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}
