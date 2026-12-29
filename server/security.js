import {
  randomBytes,
  scryptSync,
  timingSafeEqual,
  createCipheriv,
  createDecipheriv,
  createHash,
} from 'node:crypto';
export const token = () => randomBytes(32).toString('base64url');
export const digest = (value) => createHash('sha256').update(value).digest('hex');
export function requestTokenMatches(header, expected) {
  if (typeof header !== 'string' || typeof expected !== 'string') return false;
  const actual = Buffer.from(header),
    token = Buffer.from(expected);
  return actual.length === token.length && timingSafeEqual(actual, token);
}
export function passwordHash(password, salt = randomBytes(16).toString('hex')) {
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}
export function passwordMatches(password, hash) {
  if (
    typeof password !== 'string' ||
    !password ||
    password.length > 1000 ||
    typeof hash !== 'string'
  )
    return false;
  const [salt, expected] = hash.split(':');
  if (!salt || !/^[a-f0-9]{128}$/.test(expected || '')) return false;
  const actual = scryptSync(password, salt, 64);
  return timingSafeEqual(actual, Buffer.from(expected, 'hex'));
}
export function encrypt(secret, key) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv);
  return [iv, cipher.update(secret, 'utf8'), cipher.final(), cipher.getAuthTag()]
    .map((x) => x.toString('base64'))
    .join('.');
}
export function decrypt(value, key) {
  const [iv, body, tail, tag] = value.split('.').map((x) => Buffer.from(x, 'base64'));
  if (tag?.length !== 16) throw new Error('Invalid authentication tag');
  const cipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(body), cipher.update(tail), cipher.final()]).toString('utf8');
}
