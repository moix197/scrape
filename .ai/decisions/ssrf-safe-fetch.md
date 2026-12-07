# Every outbound request goes through the SSRF guard (safeFetch + browser route guard)

**Date:** 2026-12-07

**Decision:** The scraper's own HTTP traffic (pages, robots.txt, CSS, images, documents, the Wayback availability
API) goes only through `src/utils/safeFetch.js`; the entry URL is checked by `assertScrapableUrl` before anything
runs (CLI exit 2, `[BLOCKED_URL]`). Each hop: http(s) only, port 80/443 only, no credentials, hostname not in a
non-public suffix, every DNS answer public (private, loopback, link-local, CGNAT, multicast, reserved, IPv4-mapped
v6; integer/octal/hex IPv4 forms are normalised by the URL parser first). The socket is pinned to the vetted
addresses (`lookup` option), redirects are followed manually (5 hops) and re-checked, one deadline per request,
decoded body capped per kind (`FETCH_LIMITS`). Playwright pages route every request of their context through
`render/requestGuard.js`, which answers it from `safeFetch(..., { redirect: 'manual' })`; non-GET and WebSockets are
refused, service workers blocked. Each abort warns on stderr once per host+reason (`WARNING: browser request blocked [CODE] type origin/path: msg`, no query string).

**Why:** URLs come from lead discovery and from the public demo-request form; a submitted site can later redirect a
page/asset/document (or swap DNS) to 127.0.0.1, the LAN or 169.254.169.254, and the scraper runs on the owner's PC
and its output (docs/, screenshots, copy) is published in the demo. `urlGuard.js` is a copy of
`factory-cli/src/demo-requests/url-guard.js` (the form's guard); keep the two in step.

**Rejected:**

- `route.continue()` for the browser: its handler only sees the first URL of a redirect chain, so a 302 to a LAN
  host would load unchecked; fulfilling from safeFetch hands 3xx back so the next hop is routed and checked again.
- Global `fetch` with an undici dispatcher for pinning: needs a direct undici dependency of matching version.
- An env/CLI switch to allow private hosts: tests use the code-only `testHooks.allowLoopbackPort` instead.

**Residual gaps:** traffic not seen by Playwright routing (WebRTC/STUN, DNS prefetch lookups) is not guarded;
`file:`/`chrome:` navigation is not reachable from a web page in Chromium.
