// The scraper's only outbound HTTP client. Redirect/limit logic ported from factory-cli/src/demo-requests/safe-fetch.js;
// on top of it, the connection is pinned to the addresses that passed the DNS check (no rebinding between check and
// connect) and the body is streamed through decompression under a byte cap (a gzip bomb counts decoded bytes).
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { assertPublicHost, parsePublicUrl, resolveHost } from './urlGuard.js';

const MB = 1024 * 1024;

/** Per resource kind; callers may override any field with `limits`. */
export const FETCH_LIMITS = {
  page: { timeoutMs: 20_000, maxBytes: 10 * MB, maxRedirects: 5 },
  robots: { timeoutMs: 10_000, maxBytes: 512 * 1024, maxRedirects: 5 },
  stylesheet: { timeoutMs: 15_000, maxBytes: 5 * MB, maxRedirects: 5 },
  image: { timeoutMs: 15_000, maxBytes: 20 * MB, maxRedirects: 5 },
  document: { timeoutMs: 30_000, maxBytes: 25 * MB, maxRedirects: 5 },
  json: { timeoutMs: 15_000, maxBytes: 1 * MB, maxRedirects: 5 },
};

export class FetchLimitError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Errors a retry cannot fix: the URL is blocked or the response breaks a limit. */
export const isPermanentFetchError = (error) => ['BLOCKED_URL', 'TOO_MANY_REDIRECTS', 'BODY_TOO_LARGE'].includes(error?.code);

/** A net/http `lookup` that answers only with already-vetted addresses, so the socket connects to exactly those. */
export function pinnedLookup(addresses) {
  const entries = addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  return (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    if (options?.all) cb(null, entries);
    else cb(null, entries[0].address, entries[0].family);
  };
}

// `testHooks.allowLoopbackPort` lets tests reach their own 127.0.0.1:<port> server; only tests pass testHooks (no
// env var or CLI flag reaches it). `testHooks.resolve` replaces the OS resolver.
function createHopGuard({ resolve = resolveHost, allowLoopbackPort } = {}) {
  const isTestLoopback = (url) => allowLoopbackPort !== undefined && url.hostname === '127.0.0.1' && url.port === String(allowLoopbackPort);
  const parseTestLoopback = (raw, base) => {
    try {
      const url = new URL(raw, base);
      return isTestLoopback(url) ? url : null;
    } catch {
      return null;
    }
  };
  return {
    parse: (raw, base) => (allowLoopbackPort !== undefined && parseTestLoopback(raw, base)) || parsePublicUrl(raw, base),
    vet: async (url) => (isTestLoopback(url) ? [] : assertPublicHost(url, resolve)),
  };
}

function requestOnce(url, addresses, { headers, signal }) {
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(url, {
      method: 'GET',
      headers: { 'accept-encoding': 'gzip, deflate, br', ...headers },
      signal,
      agent: false,
      ...(addresses.length ? { lookup: pinnedLookup(addresses) } : {}),
    }, resolve);
    req.on('error', reject);
    req.end();
  });
}

const DECODERS = { gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress };

async function readCappedBody(res, maxBytes, signal) {
  const declared = Number(res.headers['content-length']);
  if (declared > maxBytes) {
    res.destroy();
    throw new FetchLimitError('BODY_TOO_LARGE', `body ${declared} bytes exceeds ${maxBytes}`);
  }
  const decoder = DECODERS[String(res.headers['content-encoding'] ?? '').trim().toLowerCase()];
  const chunks = [];
  let bytes = 0;
  const collect = async (source) => {
    for await (const chunk of source) {
      bytes += chunk.length;
      if (bytes > maxBytes) return;
      chunks.push(chunk);
    }
  };
  // Stopping early makes pipeline tear the streams down with its own error; the overflow is what gets reported.
  const overflow = () => (bytes > maxBytes ? new FetchLimitError('BODY_TOO_LARGE', `body exceeds ${maxBytes} bytes`) : null);
  try {
    await pipeline(...[res, decoder?.(), collect].filter(Boolean), { signal });
  } catch (error) {
    throw overflow() ?? error;
  }
  if (overflow()) {
    res.destroy();
    throw overflow();
  }
  return Buffer.concat(chunks);
}

function toResponse(url, res, body) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) for (const item of [].concat(value)) headers.append(name, item);
  const status = res.statusCode;
  return {
    url: url.href,
    status,
    ok: status >= 200 && status < 300,
    headers,
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    text: async () => body.toString('utf8'),
    json: async () => JSON.parse(body.toString('utf8')),
  };
}

// dns.lookup cannot be cancelled; this stops waiting for it once the deadline passes.
function raceAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

async function followRedirects(rawUrl, { limits, headers, signal, guard, redirect }) {
  let url = guard.parse(rawUrl);
  for (let hop = 0; ; hop += 1) {
    const addresses = await raceAbort(guard.vet(url), signal);
    const res = await requestOnce(url, addresses, { headers, signal });
    const location = res.headers.location;
    if (res.statusCode >= 300 && res.statusCode < 400 && location) {
      res.destroy();
      if (redirect === 'manual') return toResponse(url, res, Buffer.alloc(0));
      if (hop >= limits.maxRedirects) throw new FetchLimitError('TOO_MANY_REDIRECTS', `more than ${limits.maxRedirects} redirects`);
      url = guard.parse(location, url);
      continue;
    }
    return toResponse(url, res, await readCappedBody(res, limits.maxBytes, signal));
  }
}

/**
 * GET with SSRF guards: every hop (the first URL and each redirect Location) is re-validated (public http(s), default
 * port, every DNS answer public) and the socket is pinned to the vetted addresses; redirects are followed manually; one
 * deadline covers the whole chain; the decoded body is capped. Resolves a fetch-like response ({ status, ok, url,
 * headers, arrayBuffer(), text(), json() }) with the body already read. Throws BlockedUrlError (code BLOCKED_URL) or
 * FetchLimitError (TOO_MANY_REDIRECTS, BODY_TOO_LARGE, TIMEOUT); other network errors propagate.
 * `redirect: 'manual'` returns a 3xx as is (empty body) for a caller that re-checks the Location itself (the browser).
 */
export async function safeFetch(rawUrl, { kind = 'page', limits, headers = {}, redirect = 'follow', testHooks } = {}) {
  const effective = { ...FETCH_LIMITS[kind], ...limits };
  const signal = AbortSignal.timeout(effective.timeoutMs);
  try {
    return await followRedirects(rawUrl, { limits: effective, headers, signal, guard: createHopGuard(testHooks), redirect });
  } catch (error) {
    if (signal.aborted && !isPermanentFetchError(error)) throw new FetchLimitError('TIMEOUT', `timed out after ${effective.timeoutMs} ms`);
    throw error;
  }
}
