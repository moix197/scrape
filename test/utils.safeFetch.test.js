import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { pinnedLookup, safeFetch } from '../src/utils/safeFetch.js';
import { withBackoff } from '../src/utils/backoff.js';

// One local server for every case, bound to 127.0.0.1 only; safeFetch reaches it through the test-only hook.
const ROUTES = {
  '/ok': (req, res) => res.end('hello'),
  '/hop1': (req, res) => res.writeHead(302, { location: '/hop2' }).end(),
  '/hop2': (req, res) => res.writeHead(301, { location: '/ok' }).end(),
  '/to-metadata': (req, res) => res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }).end(),
  '/to-other-port': (req, res) => res.writeHead(302, { location: 'http://127.0.0.1:1/' }).end(),
  '/to-file': (req, res) => res.writeHead(302, { location: 'file:///etc/passwd' }).end(),
  '/loop': (req, res) => res.writeHead(302, { location: '/loop' }).end(),
  '/big-declared': (req, res) => res.writeHead(200, { 'content-length': 5000 }).end(Buffer.alloc(5000)),
  '/big-chunked': (req, res) => {
    res.writeHead(200);
    for (let i = 0; i < 10; i += 1) res.write(Buffer.alloc(1000, 97));
    res.end();
  },
  '/gzip-bomb': (req, res) => res.writeHead(200, { 'content-encoding': 'gzip' }).end(zlib.gzipSync(Buffer.alloc(1_000_000))),
  '/gzip-ok': (req, res) => res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' }).end(zlib.gzipSync('zipped')),
  '/slow': (req, res) => {
    res.writeHead(200);
    res.write('start');
    setTimeout(() => res.end('late'), 2000).unref();
  },
  '/hang': () => {},
};

let server;
let port;
let hits = [];

test.before(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url);
    (ROUTES[req.url] ?? ((_, r) => r.writeHead(404).end()))(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

test.after(() => {
  server.closeAllConnections();
  server.close();
});

const local = (path) => `http://127.0.0.1:${port}${path}`;
const fetchLocal = (path, options = {}) => safeFetch(local(path), { ...options, testHooks: { allowLoopbackPort: port } });

test('without the test hook, the local server itself is blocked', async () => {
  await assert.rejects(safeFetch(local('/ok')), { code: 'BLOCKED_URL' });
});

test('fetches a body and follows same-host redirects hop by hop', async () => {
  const res = await fetchLocal('/hop1');
  assert.equal(res.status, 200);
  assert.equal(res.ok, true);
  assert.equal(res.url, local('/ok'));
  assert.equal(await res.text(), 'hello');
});

test('decodes gzip bodies', async () => {
  const res = await fetchLocal('/gzip-ok');
  assert.equal(await res.text(), 'zipped');
  assert.equal(res.headers.get('content-type'), 'text/plain');
});

test('a redirect to a private / metadata address is blocked before any connection', async () => {
  await assert.rejects(fetchLocal('/to-metadata'), { code: 'BLOCKED_URL' });
  await assert.rejects(fetchLocal('/to-other-port'), { code: 'BLOCKED_URL' });
  await assert.rejects(fetchLocal('/to-file'), { code: 'BLOCKED_URL' });
});

test('a redirect loop stops at the hop limit', async () => {
  hits = [];
  await assert.rejects(fetchLocal('/loop', { limits: { maxRedirects: 3 } }), { code: 'TOO_MANY_REDIRECTS' });
  assert.equal(hits.length, 4);
});

test("redirect: 'manual' returns the 3xx unfollowed", async () => {
  const res = await fetchLocal('/to-metadata', { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), 'http://169.254.169.254/latest/meta-data/');
});

test('oversized bodies are rejected: declared length, streamed chunks and decompressed size', async () => {
  await assert.rejects(fetchLocal('/big-declared', { limits: { maxBytes: 4096 } }), { code: 'BODY_TOO_LARGE' });
  await assert.rejects(fetchLocal('/big-chunked', { limits: { maxBytes: 4096 } }), { code: 'BODY_TOO_LARGE' });
  await assert.rejects(fetchLocal('/gzip-bomb', { limits: { maxBytes: 64 * 1024 } }), { code: 'BODY_TOO_LARGE' });
});

test('one deadline covers headers and body', async () => {
  await assert.rejects(fetchLocal('/hang', { limits: { timeoutMs: 300 } }), { code: 'TIMEOUT' });
  await assert.rejects(fetchLocal('/slow', { limits: { timeoutMs: 300 } }), { code: 'TIMEOUT' });
});

test('DNS answers are vetted: one private answer among public ones blocks the host', async () => {
  const resolve = async () => ['93.184.216.34', '10.1.2.3'];
  await assert.rejects(safeFetch('https://rebinding-site.com/', { testHooks: { resolve } }), { code: 'BLOCKED_URL' });
});

test('pinnedLookup answers only with the vetted addresses, in both lookup modes', async () => {
  const lookup = pinnedLookup(['93.184.216.34', '2606:2800::1']);
  const single = await new Promise((resolve) => lookup('site.com', { all: false }, (err, address, family) => resolve({ err, address, family })));
  assert.deepEqual(single, { err: null, address: '93.184.216.34', family: 4 });
  const all = await new Promise((resolve) => lookup('site.com', { all: true }, (err, list) => resolve(list)));
  assert.deepEqual(all, [{ address: '93.184.216.34', family: 4 }, { address: '2606:2800::1', family: 6 }]);
});

test('withBackoff does not retry a blocked URL', async () => {
  let calls = 0;
  const blocked = () => {
    calls += 1;
    return safeFetch('http://10.0.0.1/');
  };
  await assert.rejects(withBackoff(blocked, { baseDelayMs: 1 }), { code: 'BLOCKED_URL' });
  assert.equal(calls, 1);
});
