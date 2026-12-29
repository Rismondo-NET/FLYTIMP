import { BlockList, isIP } from 'node:net';
import { z } from 'zod';

const hostPattern =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** @returns {'ipv4' | 'ipv6'} */
const addressFamily = (address) => (isIP(address) === 4 ? 'ipv4' : 'ipv6');
export const isNetworkHost = (host) => {
  if (isIP(host)) return !host.includes('%');
  if (!hostPattern.test(host)) return false;
  try {
    return new URL('https://' + host).hostname === host;
  } catch {
    return false;
  }
};

const subnet = (entry) => {
  const match = /^([^/]+)\/([0-9]{1,3})$/.exec(entry);
  if (!match) return null;
  const [, address, length] = match;
  const family = isIP(address),
    prefix = Number(length);
  if (!family || address.includes('%') || prefix > (family === 4 ? 32 : 128)) return null;
  return {
    address,
    prefix,
    family: addressFamily(address),
  };
};

const lanRanges = new BlockList();
for (const cidr of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7']) {
  const { address, prefix, family } = subnet(cidr);
  lanRanges.addSubnet(address, prefix, family);
}

const restrictedSubnets = [
  '0.0.0.0/32',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '::/128',
  '::1/128',
  'fe80::/10',
].map(subnet);
const restrictedAddresses = new BlockList();
for (const { address, prefix, family } of restrictedSubnets)
  restrictedAddresses.addSubnet(address, prefix, family);

/** Loopback, link-local and unspecified: never a destination, however it was named. */
export const isRestrictedEntry = (entry, range = subnet(entry)) => {
  if (!range) {
    if (isIP(entry)) return restrictedAddresses.check(entry, addressFamily(entry));
    return (
      /(?:^|\.)localhost$/i.test(entry) ||
      /^(?:localhost6?|ip6-localhost|ip6-loopback)(?:\.localdomain6?)?$/i.test(entry)
    );
  }
  const { address, prefix, family } = range;
  // An overlap can start inside either subnet. BlockList also handles IPv4-mapped IPv6.
  if (restrictedAddresses.check(address, family)) return true;
  const candidate = new BlockList();
  candidate.addSubnet(address, prefix, family);
  return restrictedSubnets.some(({ address, family }) => candidate.check(address, family));
};

export const privateWebhookAllowlistSchema = z
  .array(
    z
      .string()
      .trim()
      .toLowerCase()
      .min(1)
      .max(253)
      .refine(
        (entry) => isNetworkHost(entry) || !!subnet(entry),
        'Use exact hostnames, addresses or CIDRs',
      )
      .refine(
        (entry) => !isRestrictedEntry(entry),
        'Private webhook allowlist entries cannot include loopback, link-local or unspecified addresses',
      ),
  )
  .max(50)
  .transform((entries) => [...new Set(entries)].sort());

export function privateWebhookPolicy(entries = []) {
  const hosts = new Set();
  const ranges = new BlockList();
  for (const entry of entries) {
    const range = subnet(entry);
    if (isRestrictedEntry(entry, range)) continue;
    if (range) ranges.addSubnet(range.address, range.prefix, range.family);
    else if (isIP(entry)) ranges.addAddress(entry, addressFamily(entry));
    else hosts.add(entry);
  }
  const inRange = (address) => !!isIP(address) && ranges.check(address, addressFamily(address));
  return {
    allowsHost: (host) => hosts.has(host) || inRange(host),
    allowsAddress: (host, address) =>
      !!isIP(address) &&
      !address.includes('%') &&
      (inRange(address) || (hosts.has(host) && lanRanges.check(address, addressFamily(address)))),
  };
}

const forbiddenHeaders =
  /^(?:x-(?:packagefactory-|flytimp-|forwarded-|real-ip$|original-|rewrite-|http-method|method-override)|x-host$)/i;
export const webhookHeadersSchema = z
  .array(
    z
      .object({
        name: z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^(?:authorization|x-[a-z0-9][a-z0-9-]{0,60})$/)
          .refine((name) => !forbiddenHeaders.test(name)),
        value: z
          .string()
          .min(1)
          .max(4096)
          .regex(/^[\x20-\x7e]+$/),
      })
      .strict(),
  )
  .max(10)
  .refine(
    (headers) => new Set(headers.map(({ name }) => name)).size === headers.length,
    'Header names must be unique',
  );
