// Says in one sentence why Microsoft refused a sign-in, for the person who tests a connection. The
// error that running work receives keeps its own text, code and status.
const sentences = new Map([
  [7000222, 'The client secret has expired. Create a new one in Microsoft Entra.'],
  [7000215, 'The client secret is wrong. Enter its value, not its ID.'],
  [90002, 'Microsoft does not know this directory (tenant) ID.'],
  [700016, 'This directory has no app registration with this application (client) ID.'],
  [7000112, 'The app registration is disabled in Microsoft Entra.'],
  [53003, 'A Conditional Access policy in this directory blocks the sign-in.'],
]);
const unavailable = new Set(['server_error', 'temporarily_unavailable']);

/** Microsoft can change its numbers, so an unknown one is only named. Its own text is never shown.
 * @param {number} status @param {any} body The answer of the token endpoint. @returns {string} */
export function signInRefusal(status, body) {
  if (status >= 500 || status === 408 || status === 429 || unavailable.has(body?.error))
    return 'Microsoft cannot check the sign-in at the moment. Try again in a few minutes.';
  const numbers = [
    ...(Array.isArray(body?.error_codes) ? body.error_codes : []),
    ...Array.from(String(body?.error_description ?? '').matchAll(/AADSTS(\d+)/g), (m) => m[1]),
  ]
    .map(Number)
    .filter((number) => Number.isInteger(number) && number >= 1000 && number < 1e8);
  const known = numbers.find((number) => sentences.has(number));
  if (known) return /** @type {string} */ (sentences.get(known));
  return `Microsoft did not accept the sign-in${numbers.length ? ` (AADSTS${numbers[0]})` : ''}.`;
}
