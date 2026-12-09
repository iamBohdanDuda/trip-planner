import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const BLOCKED_HOST_SUFFIXES = ['.local', '.internal'];
const URL_SHORTENERS = ['bit.ly', 'tinyurl.com', 't.co', 'goo.gl'];

const IPV4_BLOCKED_RANGES: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const ipv4ToInt = (address: string): number | null => {
  const parts = address.split('.');
  if (parts.length !== 4) return null;

  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
};

const isBlockedIpv4 = (address: string): boolean => {
  const value = ipv4ToInt(address);
  if (value === null) return true;

  return IPV4_BLOCKED_RANGES.some(([base, bits]) => {
    const baseValue = ipv4ToInt(base);
    if (baseValue === null) return true;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((value & mask) >>> 0) === ((baseValue & mask) >>> 0);
  });
};

const parseIpv6 = (address: string): number[] | null => {
  const zoneIndex = address.indexOf('%');
  const withoutZone = zoneIndex === -1 ? address : address.slice(0, zoneIndex);

  let head = withoutZone;
  const tail: number[] = [];
  const lastColon = withoutZone.lastIndexOf(':');
  if (lastColon !== -1 && withoutZone.slice(lastColon + 1).includes('.')) {
    const embeddedV4 = ipv4ToInt(withoutZone.slice(lastColon + 1));
    if (embeddedV4 === null) return null;
    tail.push(
      (embeddedV4 >>> 24) & 0xff,
      (embeddedV4 >>> 16) & 0xff,
      (embeddedV4 >>> 8) & 0xff,
      embeddedV4 & 0xff,
    );
    head = withoutZone.slice(0, lastColon + 1);
  }

  const [leftRaw = '', rightRaw] = head.split('::');
  const left = leftRaw ? leftRaw.split(':') : [];
  const right = rightRaw === undefined ? [] : rightRaw ? rightRaw.split(':') : [];
  const tailGroups = tail.length / 4;
  const missing = 8 - left.length - right.length - tailGroups;

  if (rightRaw === undefined ? missing !== 0 : missing < 0) return null;

  const groups = [
    ...left,
    ...Array.from({ length: missing }, () => '0'),
    ...right,
  ];
  if (groups.length !== 8 - tailGroups) return null;

  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }

  return [...bytes, ...tail];
};

const isBlockedIpv6 = (address: string): boolean => {
  const bytes = parseIpv6(address);
  if (!bytes) return true;

  // :: (unspecified) and ::1 (loopback)
  if (bytes.every((byte, index) => (index === 15 ? byte <= 1 : byte === 0))) return true;

  // IPv4-mapped ::ffff:0:0/96
  if (
    bytes.slice(0, 10).every((byte) => byte === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff
  ) {
    return isBlockedIpv4(bytes.slice(12).join('.'));
  }

  if ((bytes[0]! & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true; // fe80::/10 link local
  if (bytes[0] === 0xff) return true; // ff00::/8 multicast
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) {
    return true; // 2001:db8::/32 documentation
  }

  return false;
};

const isBlockedAddress = (address: string): boolean => {
  const version = isIP(address);
  if (version === 4) return isBlockedIpv4(address);
  if (version === 6) return isBlockedIpv6(address);
  return true;
};

/**
 * Deterministic SSRF gate for every outbound URL (search tools, LinkVerifier,
 * Jina/Firecrawl fetchers). Throws on unsafe targets before a socket opens.
 *
 * ponytail: DNS is validated before the fetch but not pinned to the resolved IP. A rebinding
 * race can only redirect the TLS handshake (https + port 443 are enforced), and an internal host
 * cannot present a certificate for the attacker's hostname, so no HTTP request is ever sent.
 * Pin the IP (undici Agent `connect.lookup`) if plain-http or custom-CA targets are ever allowed.
 */
export const assertSafeOutboundUrl = async (rawUrl: string): Promise<URL> => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Blocked unsafe outbound URL: invalid URL.');
  }

  if (url.protocol !== 'https:') {
    throw new Error(`Blocked unsafe outbound URL: scheme ${url.protocol} is not allowed.`);
  }
  if (url.username || url.password) {
    throw new Error('Blocked unsafe outbound URL: embedded credentials are not allowed.');
  }
  if (url.port && url.port !== '443') {
    throw new Error(`Blocked unsafe outbound URL: port ${url.port} is not allowed.`);
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname) {
    throw new Error('Blocked unsafe outbound URL: missing hostname.');
  }
  if (hostname.split('.').some((label) => label.startsWith('xn--'))) {
    throw new Error('Blocked unsafe outbound URL: punycode hostnames are not allowed.');
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new Error('Blocked unsafe outbound URL: loopback hostname is not allowed.');
  }
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    throw new Error(`Blocked unsafe outbound URL: hostname ${hostname} is not routable.`);
  }
  if (URL_SHORTENERS.some((shortener) => hostname === shortener || hostname.endsWith(`.${shortener}`))) {
    throw new Error('Blocked unsafe outbound URL: URL shorteners are not allowed.');
  }

  const literalIp = hostname.replace(/^\[|\]$/g, '');
  if (isIP(literalIp) !== 0) {
    if (isBlockedAddress(literalIp)) {
      throw new Error('Blocked unsafe outbound URL: private or reserved IP address.');
    }
    return url;
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error(`Blocked unsafe outbound URL: DNS lookup failed for ${hostname}.`);
  }
  if (resolved.length === 0) {
    throw new Error(`Blocked unsafe outbound URL: DNS returned no addresses for ${hostname}.`);
  }
  for (const entry of resolved) {
    if (isBlockedAddress(entry.address)) {
      throw new Error('Blocked unsafe outbound URL: hostname resolves to a private or reserved IP.');
    }
  }

  return url;
};
