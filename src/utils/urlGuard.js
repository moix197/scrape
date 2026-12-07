// SSRF guards: only public http(s) hosts on the default ports, checked again on every redirect.
// Ported from factory-cli/src/demo-requests/url-guard.js (keep the two in step; this repo cannot import it).
// Differences: no DoH resolver (the scraper resolves through the OS, see resolveHost), and assertPublicHost returns the
// vetted addresses so the caller can pin its connection to them.
import dns from 'node:dns';

export class BlockedUrlError extends Error {
  constructor(reason) {
    super(`blocked url: ${reason}`);
    this.code = 'BLOCKED_URL';
    this.reason = reason;
  }
}

const ALLOWED_PORTS = new Set(['', '80', '443']);
const NON_PUBLIC_SUFFIX = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|private|test|invalid|example|arpa|onion)$/i;
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

// [first address as int, prefix bits]
const PRIVATE_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([ip, bits]) => [ipv4ToInt(ip), bits]);

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

const inRange = (value, [base, bits]) => bits === 0 || (value >>> (32 - bits)) === (base >>> (32 - bits));

export function isPrivateIpv4(ip) {
  const value = ipv4ToInt(ip);
  return value === null || PRIVATE_V4.some((range) => inRange(value, range));
}

// Expands an IPv6 literal (with or without brackets, optional embedded IPv4) to 8 16-bit groups; null if malformed.
function ipv6Groups(ip) {
  let text = ip.replace(/^\[|\]$/g, '').toLowerCase().split('%')[0];
  const v4 = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = ipv4ToInt(v4[1]);
    if (n === null) return null;
    text = text.slice(0, -v4[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail, extra] = text.split('::');
  if (extra !== undefined) return null;
  const parse = (s) => (s ? s.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)) : []);
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array(Math.max(fill, 0)).fill(0), ...right];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g)) ? groups : null;
}

const embeddedV4 = (g) => `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;

export function isPrivateIpv6(ip) {
  const g = ipv6Groups(ip);
  if (!g) return true;
  const zeroPrefix = (n) => g.slice(0, n).every((x) => x === 0);
  if (zeroPrefix(8) || (zeroPrefix(7) && g[7] === 1)) return true; // :: and ::1
  if (zeroPrefix(5) && g[5] === 0xffff) return isPrivateIpv4(embeddedV4(g)); // ::ffff:a.b.c.d
  if (zeroPrefix(6)) return true; // deprecated IPv4-compatible
  if (g[0] === 0x64 && g[1] === 0xff9b) return isPrivateIpv4(embeddedV4(g)); // NAT64
  if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00) return true; // ULA, link-local, multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0; // 100::/64 discard
}

/** True for any address (as DNS returns it, v4 or v6) the scraper must never connect to. */
export const isBlockedAddress = (ip) => (ip.includes(':') ? isPrivateIpv6(ip) : isPrivateIpv4(ip));

const isIpv4Literal = (host) => /^\d+\.\d+\.\d+\.\d+$/.test(host);
const isIpv6Literal = (host) => host.startsWith('[');

/**
 * Pure: parses an entry, link or redirect URL and rejects anything that is not a public http(s) host on port 80/443.
 * Decimal/octal/hex IPv4 forms ("2130706433", "0x7f.1", "0177.0.0.1") are normalised to dotted form by the WHATWG
 * URL parser first, so they hit the same IPv4 check. Returns a URL.
 */
export function parsePublicUrl(raw, base) {
  const text = String(raw ?? '').trim();
  if (!text || text.length > 2048) throw new BlockedUrlError('empty or too long');
  let url;
  try {
    url = base ? new URL(text, base) : new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    throw new BlockedUrlError('not a url');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new BlockedUrlError(`scheme ${url.protocol}`);
  if (url.username || url.password) throw new BlockedUrlError('credentials in url');
  if (!ALLOWED_PORTS.has(url.port)) throw new BlockedUrlError(`port ${url.port}`);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (isIpv6Literal(host)) {
    if (isPrivateIpv6(host)) throw new BlockedUrlError('private ipv6');
  } else if (isIpv4Literal(host)) {
    if (isPrivateIpv4(host)) throw new BlockedUrlError('private ipv4');
  } else if (!HOSTNAME.test(host) || NON_PUBLIC_SUFFIX.test(host)) {
    throw new BlockedUrlError(`non-public hostname ${host}`);
  }
  url.hash = '';
  return url;
}

export const isIpLiteralHost = (url) => isIpv4Literal(url.hostname) || isIpv6Literal(url.hostname);

/** OS resolver (what the http stack would use), every A/AAAA answer. */
export async function resolveHost(host) {
  const answers = await dns.promises.lookup(host, { all: true, verbatim: true });
  return answers.map((a) => a.address);
}

/**
 * Resolves a hostname and rejects it if ANY answer is private; returns the vetted addresses (callers connect only to
 * these). IP literals were already checked by parsePublicUrl and return [].
 */
export async function assertPublicHost(url, resolve = resolveHost) {
  if (isIpLiteralHost(url)) return [];
  const host = url.hostname.toLowerCase();
  const addresses = await resolve(host);
  if (!addresses.length) throw new BlockedUrlError(`no dns records for ${host}`);
  const bad = addresses.find(isBlockedAddress);
  if (bad) throw new BlockedUrlError(`${host} resolves to private ${bad}`);
  return addresses;
}

/** Entry-point check for a scrape: the URL is public and its host resolves only to public addresses. */
export async function assertScrapableUrl(rawUrl, resolve = resolveHost) {
  const url = parsePublicUrl(rawUrl);
  await assertPublicHost(url, resolve);
  return url;
}
