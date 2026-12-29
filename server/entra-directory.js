import { tenantSchema } from './domain.js';

const uuid = tenantSchema.shape.directoryId;
const microsoft = 'https://login.microsoftonline.com';
const domainName =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const issuerPath = /^\/([a-f0-9-]{36})\/v2\.0$/i;
export const customerFieldError = (field, message, status = 400) =>
  Object.assign(Error(message), { status, details: { field } });

export async function resolveEntraDirectory(input, request = fetch) {
  const name = typeof input === 'string' ? input.trim().toLowerCase() : '';
  if (uuid.safeParse(name).success) return name;
  if (!domainName.test(name))
    throw customerFieldError('directoryId', 'Enter a Microsoft Entra directory ID or domain name.');
  try {
    const response = await request(`${microsoft}/${name}/v2.0/.well-known/openid-configuration`, {
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw Error();
    const issuer = new URL((await response.json()).issuer);
    const directoryId = issuer.pathname.match(issuerPath)?.[1]?.toLowerCase();
    if (
      issuer.origin !== microsoft ||
      issuer.username ||
      issuer.password ||
      issuer.search ||
      issuer.hash ||
      !uuid.safeParse(directoryId).success
    )
      throw Error();
    return directoryId;
  } catch {
    throw customerFieldError(
      'directoryId',
      'Microsoft Entra could not resolve the directory domain, so check the name or enter its directory ID.',
    );
  }
}

const entraIssuer = /^https:\/\/login\.microsoftonline\.com\/([^/]+)\/v2\.0\/?$/i;
export const isEntraIssuer = (issuer) => entraIssuer.test(issuer || '');
/** The issuer Microsoft Entra puts in its tokens, for an issuer that names the directory by its ID or a domain.
 * Any other issuer is returned unchanged.
 * @param {unknown} issuer */
export async function resolveEntraIssuer(issuer, request = fetch) {
  const directory = typeof issuer === 'string' && issuer.trim().match(entraIssuer)?.[1];
  return directory
    ? `${microsoft}/${await resolveEntraDirectory(directory, request)}/v2.0`
    : issuer;
}
