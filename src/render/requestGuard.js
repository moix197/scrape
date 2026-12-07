import { safeFetch } from '../utils/safeFetch.js';

// Chromium's own requests never reach the network directly: every one is routed here and answered with a response
// that safeFetch fetched (same SSRF guard, DNS pinning and caps as the crawler). A 3xx is handed back to the browser
// unfollowed, so the browser's next request (to the Location) is routed and checked again: route.continue() would not
// do that, its handler only sees the first url of a redirect chain.
const KIND_BY_RESOURCE_TYPE = { document: 'page', stylesheet: 'stylesheet', image: 'image', media: 'document', font: 'image' };
const NOT_FORWARDED = new Set(['host', 'connection', 'accept-encoding', 'content-length', 'transfer-encoding', 'keep-alive']);
const NOT_RETURNED = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive']);

function forwardedHeaders(requestHeaders) {
  return Object.fromEntries(Object.entries(requestHeaders).filter(([name]) => !name.startsWith(':') && !NOT_FORWARDED.has(name.toLowerCase())));
}

// The body is already decoded by safeFetch, so encoding/length headers no longer describe it.
function returnedHeaders(headers) {
  const result = {};
  for (const [name, value] of headers) if (!NOT_RETURNED.has(name) && name !== 'set-cookie') result[name] = value;
  const cookies = headers.getSetCookie();
  if (cookies.length) result['set-cookie'] = cookies.join('\n');
  return result;
}

function originAndPath(url) {
  try {
    const { origin, pathname } = new URL(url);
    return origin + pathname;
  } catch {
    return 'invalid-url';
  }
}

/** Warns once per host+reason; the query string is dropped so tokens never reach the log. */
function createAbortLogger(warn) {
  const seen = new Set();
  return (request, error) => {
    const reason = error?.code ?? 'ERROR';
    const target = originAndPath(request.url());
    const key = `${target.split('/')[2]}|${reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    warn(`WARNING: browser request blocked [${reason}] ${request.resourceType()} ${target}: ${error?.message ?? error}`);
  };
}

/** A Playwright route handler: GETs go through safeFetch and are fulfilled from its response; anything else is aborted. */
export function createGuardedRouteHandler({ fetch = safeFetch, warn = console.warn } = {}) {
  const logAbort = createAbortLogger(warn);
  return async (route) => {
    const request = route.request();
    try {
      if (request.method() !== 'GET') throw new Error(`method ${request.method()} not proxied`);
      const response = await fetch(request.url(), {
        kind: KIND_BY_RESOURCE_TYPE[request.resourceType()] ?? 'page',
        headers: forwardedHeaders(await request.allHeaders()),
        redirect: 'manual',
      });
      await route.fulfill({ status: response.status, headers: returnedHeaders(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    } catch (error) {
      logAbort(request, error);
      await route.abort('blockedbyclient').catch(() => {});
    }
  };
}

/** Routes every request of the page's context (popups included) through the guard; WebSockets are refused outright. */
export async function guardPageRequests(page, handler = createGuardedRouteHandler()) {
  const context = page.context();
  await context.route('**/*', handler);
  await context.routeWebSocket(/.*/, (ws) => ws.close());
}
