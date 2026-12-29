// Errors are stored and compared in the words of the service that reported them. This module says
// the same to a person, only where the text is shown. A text that is not completely understood stays
// as it is: the parts below throw, and the exact text is shown.

const said = /** @type {Record<string, string>} */ ({
  401: 'did not accept the sign-in',
  403: 'refused access',
  404: 'could not find this item',
  408: 'did not answer in time',
  409: 'reported a conflict',
  412: 'refused the change because a condition for it was not met',
  429: 'is limiting requests',
  504: 'did not answer in time',
});
// Words that only repeat the status.
const empty =
  /^(?:an (?:internal server )?error has occurred|(?:the )?service (?:is )?(?:temporarily )?unavailable|too many requests|bad gateway|gateway time-?out|internal server error|forbidden|unauthorized|bad request)(?:\.|$)/i;
/** @param {string} status @param {string} [explanation] @param {string} [service] */
function answer(status, explanation = '', service = 'Microsoft Graph') {
  const sentence = `${service} ${said[status] || (Number(status) >= 500 ? 'has a problem at the moment' : 'refused this request')}`,
    all = explanation.trim(),
    rest = all.replace(empty, '').trim();
  return rest
    ? `${sentence}${rest === all ? ':' : '.'} ${rest}${/[.!?…]$/.test(rest) ? '' : '.'}`
    : sentence + '.';
}
// Our own advice, only for a text that says nothing but this failure. Any other may give its own.
/** @param {string} status */
const advice = (status) =>
  status === '429' || status === '408' || Number(status) >= 500
    ? ' Try again in a few minutes.'
    : '';

/** The length of the JSON value a text begins with, or -1 if the text was cut off inside it.
 * @param {string} text */
function jsonLength(text) {
  let depth = 0;
  for (const { 0: token, index } of text.matchAll(/"(?:[^"\\]|\\.)*"?|[[\]{}]/g)) {
    if (token === '[' || token === '{') depth++;
    if ((token === ']' || token === '}') && !--depth) return index + 1;
  }
  return -1;
}
// The numbers for Microsoft's support that Intune puts behind its explanation.
const supportIds =
    / ?- (?:(?:Operation|Activity) ID(?: \(for customer support\))?: ?[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|Url: https?:\/\/\S*[^\s.,;])/gi,
  supportLabels = ['Operation ID (for customer support):', 'Operation ID:', 'Activity ID:', 'Url:'],
  unfinishedId =
    /^(?:(?:Operation ID(?: \(for customer support\))?|Activity ID): ?[\da-f-]*|Url: ?\S*)$/i;
// What Intune adds without telling a person anything.
const silent = /^(?:_version|code|innerError|ErrorSourceService)$/;
/** Intune wraps its explanation in JSON, sometimes twice.
 * @param {string} json @returns {string} */
function intuneExplanation(json) {
  let message,
    cut = false;
  if (jsonLength(json) > 0) {
    const { error, ...outer } = JSON.parse(json);
    for (const [key, value] of [...Object.entries(outer), ...Object.entries(error || {})])
      if (/^message$/i.test(key) && message === undefined) message = value;
      // A field that may say more than the message: the exact text shows it.
      else if (![null, '', '{}'].includes(value) && !silent.test(key)) throw Error(key);
    if (typeof message !== 'string') throw Error('No message');
  } else {
    const [, written, end] = /"message"\s*:\s*"((?:[^"\\]|\\.)*)("?)/i.exec(json) || [];
    if (written === undefined) return '';
    cut = !end;
    try {
      message = JSON.parse(`"${written}"`);
    } catch {
      message = written.replace(/\\[rnt]/g, ' ');
    }
  }
  message = message.trim();
  let inner = '';
  if (message.startsWith('{')) {
    const length = jsonLength(message);
    if (length < 0) return intuneExplanation(message);
    inner = intuneExplanation(message.slice(0, length));
    message = message.slice(length);
  }
  message = message.replace(/\s+/g, ' ');
  if (cut) {
    // The end is missing, perhaps inside those numbers. What follows a complete one is explanation.
    const at = message.lastIndexOf(' -'),
      tail = message
        .slice(at + 2)
        .replace(/…$/, '')
        .trim();
    if (
      at >= 0 &&
      (unfinishedId.test(tail) || supportLabels.some((label) => label.startsWith(tail)))
    )
      message = message.slice(0, at);
  }
  message = (inner + message.replace(supportIds, '')).trim();
  return cut && !inner && message && !/[.!?…]$/.test(message) ? message + '…' : message;
}
/** @param {string} text */
function readableGraph(text) {
  // FLYTIMP stores every Graph failure as "Graph <status>: <code> — <message>".
  const [before, ...failures] = text.split(
    /\bGraph ([45]\d\d): (?:[\w.-]{1,100}|request failed) —(?: |$)/,
  );
  let result = before;
  for (let i = 0; i < failures.length; i += 2) {
    const [status, rest] = failures.slice(i, i + 2);
    let service,
      explanation = rest,
      after = i + 2 < failures.length ? ' ' : '';
    if (rest.startsWith('{')) {
      const length = jsonLength(rest),
        json = length < 0 ? rest : rest.slice(0, length);
      if (/"(?:_version|CustomApiErrorPhrase)"/.test(json)) service = 'Microsoft Intune';
      explanation = intuneExplanation(json);
      after = length < 0 ? '' : rest.slice(length).replace(/^\./, '');
    }
    const sentence = answer(status, explanation, service);
    result += sentence + after;
    if (result === answer(status, '', service)) result += advice(status);
  }
  return result;
}

/** What zod 3.25.76 always writes for a problem besides its path and message, and its own wording.
 * A sentence written in a schema is already for people.
 * @type {Record<string, [Record<string, string>, (issue: any) => string]>} */
const issueShapes = {
  invalid_type: [
    { expected: 'string', received: 'string' },
    ({ expected, received }) =>
      received === 'undefined' ? 'Required' : `Expected ${expected}, received ${received}`,
  ],
  invalid_literal: [{ expected: 'any' }, () => 'Invalid literal value, expected '],
  invalid_enum_value: [
    { options: 'array', received: 'string number' },
    () => 'Invalid enum value. Expected ',
  ],
  invalid_union: [{ unionErrors: 'array' }, () => 'Invalid input'],
  invalid_union_discriminator: [
    { options: 'array' },
    () => 'Invalid discriminator value. Expected ',
  ],
  unrecognized_keys: [{ keys: 'array' }, () => 'Unrecognized key(s) in object: '],
  invalid_string: [
    { validation: 'string object' },
    ({ validation }) =>
      typeof validation === 'object'
        ? 'Invalid input: must '
        : validation === 'regex'
          ? 'Invalid'
          : 'Invalid ' + validation,
  ],
  invalid_date: [{}, () => 'Invalid date'],
  custom: [{}, () => 'Invalid input'],
  too_small: [{ type: 'string', minimum: 'number', inclusive: 'boolean', exact: 'boolean' }, limit],
  too_big: [{ type: 'string', maximum: 'number', inclusive: 'boolean', exact: 'boolean' }, limit],
  not_multiple_of: [{ multipleOf: 'number' }, () => 'Number must be a multiple of '],
  not_finite: [{}, () => 'Number must be finite'],
};
/** @param {{type: string}} issue */
function limit({ type }) {
  if (type === 'array') return 'Array must contain ';
  if (type === 'string') return 'String must contain ';
  return type === 'number'
    ? 'Number must be '
    : type === 'date'
      ? 'Date must be '
      : 'Invalid input';
}
/** @param {any} issue */
function fromValidator(issue) {
  return (
    typeof issue?.message === 'string' &&
    typeof issue.code === 'string' &&
    Object.hasOwn(issueShapes, issue.code) &&
    Array.isArray(issue.path) &&
    issue.path.every((/** @type {unknown} */ part) => ['string', 'number'].includes(typeof part)) &&
    Object.entries(issueShapes[issue.code][0]).every(([key, types]) => {
      const value = issue[key],
        type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
      return types === 'any' ? value !== undefined : types.split(' ').includes(type);
    })
  );
}
/** @type {Record<string, string>} */
const kinds = {
  string: 'text',
  number: 'a number',
  integer: 'a whole number',
  boolean: 'yes or no',
  array: 'a list',
};
/** @param {any} issue */
function issueSentence(issue) {
  const { code, path, message } = issue,
    wording = issueShapes[code][1](issue),
    field = path
      .map((/** @type {string | number} */ part) =>
        typeof part === 'number'
          ? `entry ${part + 1}`
          : part.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase(),
      )
      .join(', '),
    name = field ? field[0].toUpperCase() + field.slice(1) : 'This value';
  if (wording.endsWith(' ') ? !message.startsWith(wording) : message !== wording)
    return `${field ? name + ': ' : ''}${message}${/[.!?]$/.test(message) ? '' : '.'}`;
  if (code === 'invalid_type')
    return issue.received === 'undefined'
      ? `${name} is missing.`
      : `${name} must be ${kinds[issue.expected] || 'a different kind of value'}.`;
  if (
    (code === 'too_small' || code === 'too_big') &&
    /^(?:string|array|number)$/.test(issue.type)
  ) {
    const least = code === 'too_small',
      limit = least ? issue.minimum : issue.maximum,
      bound = issue.exact
        ? 'exactly '
        : issue.inclusive
          ? `at ${least ? 'least' : 'most'} `
          : `${least ? 'more' : 'less'} than `;
    return issue.type === 'number'
      ? `${name} must be ${bound}${limit}.`
      : `${name} must have ${bound}${limit} ${issue.type === 'string' ? 'character' : 'entr'}${issue.type === 'string' ? (limit === 1 ? '' : 's') : limit === 1 ? 'y' : 'ies'}.`;
  }
  if (code === 'invalid_enum_value' || code === 'invalid_literal')
    return `${name} is not one of the available choices.`;
  return `${name} is not valid.`;
}
/** Validation problems are stored as the validator prints them: a JSON list, perhaps cut off.
 * @param {string} text */
function readableValidation(text) {
  let result = '',
    rest = text;
  for (let start; (start = rest.search(/\[\s*\{\s*"/)) >= 0;) {
    const json = rest.slice(start),
      length = jsonLength(json),
      issues = JSON.parse(
        length < 0 ? json.slice(0, json.lastIndexOf('}') + 1) + ']' : json.slice(0, length),
      );
    if (!issues.every(fromValidator)) throw Error('Not from the validator');
    result += rest.slice(0, start) + [...new Set(issues.map(issueSentence))].join(' ');
    rest = length < 0 ? '' : json.slice(length).replace(/^\./, '');
  }
  return result + rest;
}

/** Each with the advice for a text that says nothing else.
 * @type {[RegExp, (status: string) => string, (status: string) => string][]} */
const phrases = [
  [
    /Microsoft Graph throttling exceeded the request wait budget()\.?/g,
    () => answer('429'),
    () => advice('429'),
  ],
  [
    /Microsoft Graph (?:token acquisition )?exceeded the request budget()\.?/g,
    () => answer('408'),
    () => advice('408'),
  ],
  [
    /\bTenant authentication failed: (\w+)\b\.?/g,
    (reason) =>
      /^(?:5\d\d|408|429|server_error|temporarily_unavailable)$/.test(reason)
        ? 'Microsoft cannot check the sign-in at the moment.'
        : 'Microsoft did not accept the sign-in of FLYTIMP.',
    () => '',
  ],
  [
    /\bUnable to retrieve certificate access token from IntuneWin32App\b()\.?/g,
    () => 'FLYTIMP could not sign in with the certificate.',
    () => '',
  ],
  [/\bGraph returned non-JSON \(([45]\d\d)\)\.?/g, (status) => answer(status), advice],
  // The Evergreen module reads GitHub without a sign-in. Its limit arrives as a failed conversion.
  [
    /Cannot convert value "RateLimited" to type "[^"]*"()\.(?: Error: "[^"]*"\.?)?/g,
    () => 'GitHub is limiting version checks from this server.',
    () => ' Try again later.',
  ],
  [/#microsoft\.graph\.allDevicesAssignmentTarget\b()/g, () => 'all devices', () => ''],
  [/#microsoft\.graph\.allLicensedUsersAssignmentTarget\b()/g, () => 'all users', () => ''],
];
// The ID of an assignment is the ID of its group and numbers that tell its assignments apart.
const namedId = /('?)\b([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(?:_(\d+(?:_\d+)*))?\b\1/gi;

/**
 * What a person reads about a failure. For display only: it is never stored, compared or sent.
 * @param {string} text
 * @param {(id: string) => string | undefined} [nameOf] The name of a group or published app of the
 *   customer the text belongs to. An ID without a name stays, so it can be looked up.
 * @returns {string}
 */
export function readableError(text, nameOf) {
  // A publisher mismatch quotes certificates, whose names can look like anything.
  if (typeof text !== 'string' || text.includes('Installer publisher mismatch')) return text;
  try {
    let result = readableGraph(readableValidation(text));
    for (const [pattern, sentence, alone] of phrases)
      result = result.replace(
        pattern,
        (match, status, _at, all) => sentence(status) + (match === all ? alone(status) : ''),
      );
    return result.replace(namedId, (match, _quote, id, assignment) => {
      const name = nameOf?.(id.toLowerCase());
      return name ? `“${name}”${assignment ? ` (${assignment})` : ''}` : match;
    });
  } catch {
    return text;
  }
}
