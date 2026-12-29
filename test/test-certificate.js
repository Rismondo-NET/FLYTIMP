// Throwaway self-signed certificate for protocol fixtures, generated in memory for each test
// process so the repository never contains a private key. Valid only for localhost, 127.0.0.1
// and mail.example.test, which no DNS resolves.
import { generateKeyPairSync, createSign, randomBytes, X509Certificate } from 'node:crypto';

const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts),
    length = [];
  for (let n = body.length; n > 0; n >>= 8) length.unshift(n & 255);
  return Buffer.concat([
    Buffer.from([tag]),
    Buffer.from(body.length < 128 ? [body.length] : [0x80 | length.length, ...length]),
    body,
  ]);
};
const sequence = (...parts) => tlv(0x30, ...parts);
const oid = (value) => {
  const [first, second, ...rest] = value.split('.').map(Number),
    bytes = [40 * first + second];
  for (const part of rest) {
    const encoded = [part & 127];
    for (let n = part >> 7; n > 0; n >>= 7) encoded.unshift((n & 127) | 128);
    bytes.push(...encoded);
  }
  return tlv(0x06, Buffer.from(bytes));
};
const utcTime = (date) =>
  tlv(0x17, Buffer.from(date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
const name = sequence(
  tlv(0x31, sequence(oid('2.5.4.3'), tlv(0x0c, Buffer.from('Package Factory TEST ONLY')))),
);
const sha256WithRsa = sequence(oid('1.2.840.113549.1.1.11'), tlv(0x05));

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 }),
  serial = randomBytes(16);
serial[0] = 0x40 | (serial[0] & 0x3f);
const now = Date.now(),
  extensions = tlv(
    0xa3,
    sequence(
      sequence(
        oid('2.5.29.19'),
        tlv(0x01, Buffer.from([0xff])),
        tlv(0x04, sequence(tlv(0x01, Buffer.from([0xff])))),
      ),
      sequence(
        oid('2.5.29.17'),
        tlv(
          0x04,
          sequence(
            tlv(0x82, Buffer.from('localhost')),
            tlv(0x82, Buffer.from('mail.example.test')),
            tlv(0x87, Buffer.from([127, 0, 0, 1])),
          ),
        ),
      ),
    ),
  );
const tbs = sequence(
  tlv(0xa0, tlv(0x02, Buffer.from([2]))),
  tlv(0x02, serial),
  sha256WithRsa,
  name,
  sequence(utcTime(new Date(now - 86400000)), utcTime(new Date(now + 365 * 86400000))),
  name,
  keys.publicKey.export({ type: 'spki', format: 'der' }),
  extensions,
);
const der = sequence(
  tbs,
  sha256WithRsa,
  tlv(0x03, Buffer.from([0]), createSign('sha256').update(tbs).sign(keys.privateKey)),
);

export const certificate = `-----BEGIN CERTIFICATE-----\n${der
  .toString('base64')
  .match(/.{1,64}/g)
  .join('\n')}\n-----END CERTIFICATE-----\n`;
export const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
if (!new X509Certificate(certificate).verify(keys.publicKey))
  throw Error('Generated test certificate is invalid');
