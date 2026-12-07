import test from 'node:test';
import assert from 'node:assert/strict';
import { assertPublicHost, assertScrapableUrl, isBlockedAddress, isPrivateIpv4, isPrivateIpv6, parsePublicUrl } from '../src/utils/urlGuard.js';

const BLOCKED_V4 = [
  '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.254', '127.0.0.1', '127.255.255.255',
  '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.168.0.1', '192.168.255.255',
  '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
  '256.1.1.1', '1.2.3', 'abc',
];
const PUBLIC_V4 = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.0', '169.253.0.1', '192.169.0.1', '223.255.255.255'];

test('isPrivateIpv4 blocks private, loopback, link-local, CGNAT, multicast, reserved and malformed', () => {
  for (const ip of BLOCKED_V4) assert.equal(isPrivateIpv4(ip), true, ip);
  for (const ip of PUBLIC_V4) assert.equal(isPrivateIpv4(ip), false, ip);
});

const BLOCKED_V6 = [
  '::', '::1', '[::1]', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe', '::127.0.0.1',
  '64:ff9b::10.0.0.1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'febf::1', 'ff02::1', '2001:db8::1', '100::1', 'nonsense', '1:2:3',
];
const PUBLIC_V6 = ['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '64:ff9b::8.8.8.8', '2a00:1450::1'];

test('isPrivateIpv6 blocks loopback, unspecified, ULA, link-local, multicast, documentation and mapped private v4', () => {
  for (const ip of BLOCKED_V6) assert.equal(isPrivateIpv6(ip), true, ip);
  for (const ip of PUBLIC_V6) assert.equal(isPrivateIpv6(ip), false, ip);
});

test('isBlockedAddress dispatches on the address family', () => {
  assert.equal(isBlockedAddress('127.0.0.1'), true);
  assert.equal(isBlockedAddress('::1'), true);
  assert.equal(isBlockedAddress('8.8.8.8'), false);
  assert.equal(isBlockedAddress('2606:4700:4700::1111'), false);
});

const BLOCKED_URLS = [
  'http://127.0.0.1/', 'http://localhost/', 'http://LOCALHOST./', 'http://foo.localhost/', 'http://printer.local/', 'http://db.internal/',
  'http://router.lan/', 'http://site.test/', 'http://www.example/', 'http://10.0.0.1/', 'http://192.168.1.1/admin', 'http://169.254.169.254/latest/meta-data/',
  'http://100.100.100.100/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fe80::1]/', 'http://[fd00::1]/',
  // integer, octal, hex and short IPv4 forms the URL parser turns into 127.0.0.1 / 169.254.169.254 / 10.0.0.1
  'http://2130706433/', 'http://0x7f000001/', 'http://0x7f.0.0.1/', 'http://0177.0.0.1/', 'http://017700000001/', 'http://127.1/',
  'http://0/', 'http://2852039166/', 'http://0xa9.0xfe.0xa9.0xfe/', 'http://012.0.0.1/',
  'file:///etc/passwd', 'ftp://ftp.debian.org/', 'gopher://foo.com/', 'javascript:alert(1)', 'data:text/html,hi',
  'http://user:pass@good-site.com/', 'http://good-site.com:8080/', 'https://good-site.com:22/', 'http://intranet/', 'http://singlelabel/',
  '', '   ', `http://good-site.com/${'a'.repeat(2100)}`, 'http://exa mple.com/',
];
const PUBLIC_URLS = ['http://good-site.com/', 'https://www.good-site.com.ar/path?q=1', 'good-site.com', 'https://good-site.com:443/', 'http://good-site.com:80/x', 'http://8.8.8.8/', 'http://[2606:4700:4700::1111]/'];

test('parsePublicUrl rejects non-public, non-http(s), credentialed, non-default-port and IP-encoded private URLs', () => {
  for (const url of BLOCKED_URLS) assert.throws(() => parsePublicUrl(url), { code: 'BLOCKED_URL' }, url);
  for (const url of PUBLIC_URLS) assert.doesNotThrow(() => parsePublicUrl(url), url);
});

test('parsePublicUrl defaults a bare host to https, drops the fragment and resolves relative redirects against the base', () => {
  assert.equal(parsePublicUrl('good-site.com/a#frag').href, 'https://good-site.com/a');
  assert.equal(parsePublicUrl('/next', new URL('https://good-site.com/a')).href, 'https://good-site.com/next');
  assert.throws(() => parsePublicUrl('http://127.0.0.1:9000/', new URL('https://good-site.com/')), { code: 'BLOCKED_URL' });
});

test('assertPublicHost rejects a host when any DNS answer is private, and returns the vetted addresses otherwise', async () => {
  const url = parsePublicUrl('https://good-site.com/');
  assert.deepEqual(await assertPublicHost(url, async () => ['93.184.216.34', '2606:2800::1']), ['93.184.216.34', '2606:2800::1']);
  await assert.rejects(assertPublicHost(url, async () => ['93.184.216.34', '127.0.0.1']), { code: 'BLOCKED_URL' });
  await assert.rejects(assertPublicHost(url, async () => ['::ffff:192.168.0.10']), { code: 'BLOCKED_URL' });
  await assert.rejects(assertPublicHost(url, async () => []), { code: 'BLOCKED_URL' });
  assert.deepEqual(await assertPublicHost(parsePublicUrl('http://8.8.8.8/'), async () => assert.fail('literal must not be resolved')), []);
});

test('assertScrapableUrl fails the entry URL with BLOCKED_URL before any crawl', async () => {
  await assert.rejects(assertScrapableUrl('http://192.168.0.1/'), { code: 'BLOCKED_URL' });
  await assert.rejects(assertScrapableUrl('https://rebind-me.com/', async () => ['10.0.0.5']), { code: 'BLOCKED_URL' });
  assert.equal((await assertScrapableUrl('rebind-me.com', async () => ['8.8.8.8'])).href, 'https://rebind-me.com/');
});
