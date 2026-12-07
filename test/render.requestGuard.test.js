import test from 'node:test';
import assert from 'node:assert/strict';
import { createGuardedRouteHandler, guardPageRequests } from '../src/render/requestGuard.js';
import { safeFetch } from '../src/utils/safeFetch.js';

function fakeRoute(url, { method = 'GET', resourceType = 'document', headers = {} } = {}) {
  const calls = { fulfill: null, abort: null };
  return {
    calls,
    request: () => ({ url: () => url, method: () => method, resourceType: () => resourceType, allHeaders: async () => headers }),
    fulfill: async (response) => {
      calls.fulfill = response;
    },
    abort: async (code) => {
      calls.abort = code;
    },
  };
}

function fakeResponse({ status = 200, headers = {}, body = '' } = {}) {
  return { status, headers: new Headers(headers), arrayBuffer: async () => new TextEncoder().encode(body).buffer };
}

test('a browser request to a private address is aborted without fetching (real guard)', async () => {
  for (const url of ['http://127.0.0.1:8080/', 'http://192.168.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/']) {
    const route = fakeRoute(url);
    await createGuardedRouteHandler({ fetch: safeFetch })(route);
    assert.equal(route.calls.abort, 'blockedbyclient', url);
    assert.equal(route.calls.fulfill, null, url);
  }
});

test('an abort logs reason, origin+path (no query) and resource type once per host+reason', async () => {
  const lines = [];
  const handler = createGuardedRouteHandler({ fetch: safeFetch, warn: (line) => lines.push(line) });
  await handler(fakeRoute('http://127.0.0.1:8080/a?token=secret', { resourceType: 'script' }));
  await handler(fakeRoute('http://127.0.0.1:8080/b?token=secret'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^WARNING: browser request blocked \[BLOCKED_URL\] script http:\/\/127\.0\.0\.1:8080\/a: /);
  assert.ok(!lines[0].includes('secret'));
});

test('non-GET requests are aborted', async () => {
  const route = fakeRoute('https://site.com/api', { method: 'POST' });
  await createGuardedRouteHandler({ fetch: async () => assert.fail('must not fetch') })(route);
  assert.equal(route.calls.abort, 'blockedbyclient');
});

test('a GET is fulfilled from the guarded fetch, redirects unfollowed and encoding headers dropped', async () => {
  const seen = [];
  const fetch = async (url, options) => {
    seen.push({ url, options });
    return fakeResponse({ status: 302, headers: { location: 'http://10.0.0.1/', 'content-encoding': 'gzip', 'content-length': '0', 'x-a': '1' } });
  };
  const route = fakeRoute('https://site.com/page', { resourceType: 'image', headers: { ':authority': 'site.com', host: 'site.com', cookie: 'a=1', 'accept-encoding': 'zstd' } });
  await createGuardedRouteHandler({ fetch })(route);

  assert.equal(seen[0].options.redirect, 'manual');
  assert.equal(seen[0].options.kind, 'image');
  assert.deepEqual(seen[0].options.headers, { cookie: 'a=1' });
  assert.equal(route.calls.fulfill.status, 302);
  assert.deepEqual(route.calls.fulfill.headers, { location: 'http://10.0.0.1/', 'x-a': '1' });
});

test('guardPageRequests routes every request of the page context and refuses websockets', async () => {
  const installed = {};
  const page = {
    context: () => ({
      route: async (pattern, handler) => Object.assign(installed, { pattern, handler }),
      routeWebSocket: async (pattern, handler) => Object.assign(installed, { wsHandler: handler }),
    }),
  };
  const handler = async () => {};
  await guardPageRequests(page, handler);
  assert.equal(installed.pattern, '**/*');
  assert.equal(installed.handler, handler);
  let closed = false;
  installed.wsHandler({ close: () => (closed = true) });
  assert.equal(closed, true);
});
