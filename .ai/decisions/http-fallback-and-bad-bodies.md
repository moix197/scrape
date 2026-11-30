# Unusable https falls back to http; a malformed page body skips the page

**Date:** 2026-11-30

**Decision:** `runScrape` retries the whole scrape over `http://` (`httpFallbackUrl`)
when an https start URL crawls zero pages (invalid cert, no TLS, refused on 443:
pasman.com.ar). A page whose body cannot be read (malformed chunked response:
thor-records.com.ar's FrontPage error page) is skipped like a failed fetch, not fatal.

**Why:** Small-business sites often have a broken https origin while http works;
the old behaviour died with "No pages could be crawled" or a bare "terminated"
(an undici body-read error thrown outside the fetch try/catch).

**Rejected:**

- Probing http first or upgrading/downgrading by default: https stays preferred; fallback only on total failure.
- Disabling TLS verification: would hide real errors and leak into every fetch.
