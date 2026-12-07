import * as cheerio from 'cheerio';
import { resolveUrl, isSameOrigin, normalizeUrl, onOriginHost } from './utils/urls.js';
import { fetchRobotsRules, isAllowed } from './utils/robots.js';
import { createRateLimiter } from './utils/rateLimiter.js';
import { withBackoff } from './utils/backoff.js';
import { safeFetch } from './utils/safeFetch.js';
import { readResponseHtml } from './utils/decodeHtml.js';
import { extractImages } from './extract/images.js';
import { extractFontLinks } from './extract/fonts.js';
import { extractVideos } from './extract/videos.js';
import { extractPageStructure } from './extract/structure.js';
import { extractPageMeta, extractSiteMeta, extractVisibleText } from './extract/copy.js';
import {
  extractLinkedStylesheetUrls,
  extractBackgroundImagesFromCss,
  extractLogoBackgroundFromCss,
  extractFontsFromCss,
} from './extract/css.js';
import { extractAttributeColorRules, extractColorRules, extractInlineStyleBlocks } from './extract/colors.js';
import { renderWithPlaywright } from './render/playwrightFallback.js';
import { renderListViews, scriptFilledListIds } from './render/scriptListViews.js';

const MIN_TEXT_LENGTH = 200;

// A page whose URL smells like a videography-focused page (cinematography/videos/etc.) but has
// no video captured yet is a strong sign of a lazy-hydrated widget (e.g. Wix's VideoPlayer â€” an
// empty mount <div> with no <iframe>/<video> at all until scrolled into view and given a moment
// to fetch its real player) rather than the site genuinely having no video content there.
const VIDEO_PAGE_URL_KEYWORDS = ['video', 'videography', 'cinematography', 'film'];

export function isLikelyLazyVideoPage(html, pageUrl) {
  let path;
  try {
    path = new URL(pageUrl).pathname.toLowerCase();
  } catch {
    return false;
  }
  const looksVideoRelated = VIDEO_PAGE_URL_KEYWORDS.some((keyword) => path.includes(keyword));
  if (!looksVideoRelated) return false;
  // Reuse the same extraction the rest of the pipeline uses, rather than re-guessing what
  // counts as "a video" â€” a page can have an unrelated iframe (e.g. an Instagram embed) without
  // that counting as already having its video captured.
  return extractVideos(html, pageUrl).length === 0;
}

const BINARY_EXTENSION = /\.(pdf|jpe?g|png|gif|webp|svg|ico|zip|rar|7z|gz|docx?|xlsx?|pptx?|mp[34]|mov|avi|wmv|webm|exe|dmg)$/i;

function hasBinaryExtension(url) {
  return BINARY_EXTENSION.test(new URL(url).pathname);
}

const DOCUMENT_EXTENSION = /\.(pdf|docx?|xlsx?)$/i;
const IMAGE_EXTENSION = /\.(jpe?g|png|gif|webp|avif)$/i;

function pathMatches(url, pattern) {
  return pattern.test(new URL(url).pathname);
}

// Old sites navigate from divs/buttons: onclick="location.href='index.php?modelo=31'" (model pickers, menus).
const ONCLICK_NAVIGATION = /location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/i;

function extractOnclickNavigations($, pageUrl, originUrl) {
  const urls = [];
  $('[onclick]').each((_, el) => {
    const target = ($(el).attr('onclick') || '').match(ONCLICK_NAVIGATION)?.[1];
    const resolved = target && resolveUrl(pageUrl, target);
    if (!resolved || !isSameOrigin(resolved, originUrl) || hasBinaryExtension(resolved.split('#')[0])) return;
    urls.push(normalizeUrl(onOriginHost(resolved, originUrl)));
  });
  return urls;
}

// An age gate ("Sos mayor de 18 anos? SI NO", suter.com.ar) is no content page: a short page asking the visitor's age,
// whose "yes" runs a script that sets a cookie and moves on (location.replace('index_es.php')). It is not recorded; the
// crawl follows those script targets instead (a "no" page saying the site needs 18+ is a gate too).
const AGE_GATE_TEXT = /mayor(es)? de (18|21|edad)|edad legal|legal (drinking )?age|(over|older than) (18|21)\b|are you (18|21)\b/i;
const AGE_GATE_MAX_TEXT = 600;
const SCRIPT_NAVIGATION = /location(?:\.href)?\s*=\s*['"]([^'"]+)['"]|location\.(?:replace|assign)\(\s*['"]([^'"]+)['"]\s*\)/gi;

export function isAgeGate(html) {
  // Birth-date pickers (day/month/year options) are no text of the page's.
  const $ = cheerio.load(html);
  $('select').remove();
  const text = extractVisibleText($.html());
  return text.length <= AGE_GATE_MAX_TEXT && AGE_GATE_TEXT.test(text);
}

/** Same-origin pages an age gate's inline scripts navigate to (commented-out code skipped). */
export function extractScriptNavigations(html, pageUrl, originUrl) {
  const $ = cheerio.load(html);
  const code = $('script:not([src])').map((_, el) => $(el).text()).get().join('\n').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  const urls = [];
  for (const match of code.matchAll(SCRIPT_NAVIGATION)) {
    const resolved = resolveUrl(pageUrl, match[1] ?? match[2]);
    if (!resolved || !isSameOrigin(resolved, originUrl) || hasBinaryExtension(resolved.split('#')[0])) continue;
    urls.push(normalizeUrl(onOriginHost(resolved, originUrl)));
  }
  return urls;
}

// <a href> and image-map <area href> targets, split three ways: same-origin pages to crawl, downloadable documents
// (pdf/doc/xls on any origin — a site often points at a certifier's PDFs — with their anchor text), and linked images (lightbox-style <a href="x.jpg">).
export function extractLinksFromPage(html, pageUrl, originUrl) {
  const $ = cheerio.load(html);
  const links = new Set();
  const documents = new Map();
  const linkedImages = new Map();

  $('a[href], area[href]').each((_, el) => {
    const resolved = resolveUrl(pageUrl, $(el).attr('href'));
    if (!resolved) return;
    const clean = resolved.split('#')[0];
    const sameOrigin = isSameOrigin(resolved, originUrl);
    if (pathMatches(clean, DOCUMENT_EXTENSION)) {
      const text = $(el).text().replace(/\s+/g, ' ').trim() || $(el).attr('title') || '';
      if (!documents.has(clean) || (!documents.get(clean).text && text)) documents.set(clean, { url: clean, text, page: pageUrl, external: !sameOrigin });
    } else if (!sameOrigin) {
      return;
    } else if (pathMatches(clean, IMAGE_EXTENSION)) {
      if (!linkedImages.has(clean)) linkedImages.set(clean, { url: clean, alt: $(el).find('img').attr('alt') || $(el).attr('title') || '', source: 'linked-image', width: null, height: null });
    } else if (!hasBinaryExtension(clean)) {
      links.add(normalizeUrl(onOriginHost(resolved, originUrl)));
    }
  });
  for (const url of extractOnclickNavigations($, pageUrl, originUrl)) links.add(url);

  return { links: [...links], documents: [...documents.values()], linkedImages: [...linkedImages.values()] };
}

async function fetchUrlWithLog({ url, userAgent, rateLimiter, onFetchLogged, method = 'fetch', kind = 'page' }) {
  await rateLimiter.throttle();
  const response = await withBackoff(() => safeFetch(url, { kind, headers: { 'User-Agent': userAgent } }));
  onFetchLogged?.({ url, status: response.status, timestamp: new Date().toISOString(), method });
  return response;
}

async function fetchPageHtml(url, { userAgent, rateLimiter, onFetchLogged, minImagesThreshold, forcePlaywright, browserSession }) {
  let response;
  try {
    response = await fetchUrlWithLog({ url, userAgent, rateLimiter, onFetchLogged });
  } catch (error) {
    onFetchLogged?.({ url, status: 0, timestamp: new Date().toISOString(), method: 'fetch', ...(error.code && { error: error.code }) });
    return null;
  }
  if (!response.ok) return null;

  // A server can send a malformed body (thor-records.com.ar's chunked FrontPage error page): one bad page, not a fatal run.
  const plainHtml = await readResponseHtml(response).catch(() => null);
  if (plainHtml === null) return null;
  const shouldTryPlaywright =
    forcePlaywright || isLikelyClientRendered(plainHtml, url, minImagesThreshold) || isLikelyLazyVideoPage(plainHtml, url);
  if (!shouldTryPlaywright) return plainHtml;

  const rendered = await renderWithPlaywright(url, { session: browserSession });
  if (!rendered) return plainHtml;

  onFetchLogged?.({ url, status: 200, timestamp: new Date().toISOString(), method: 'playwright' });
  return rendered.html;
}

function isLikelyClientRendered(html, pageUrl, minImagesThreshold) {
  const imageCount = extractImages(html, pageUrl).length;
  const textLength = extractVisibleText(html).length;
  return imageCount < minImagesThreshold && textLength < MIN_TEXT_LENGTH;
}

async function fetchStylesheetText(url, { userAgent, rateLimiter, onFetchLogged, originUrl, robotsRules }) {
  if (!isSameOrigin(url, originUrl)) return '';
  if (!isAllowed(robotsRules, url)) return '';
  try {
    const response = await fetchUrlWithLog({ url, userAgent, rateLimiter, onFetchLogged, kind: 'stylesheet' });
    if (!response.ok) return '';
    return await response.text();
  } catch {
    return '';
  }
}

async function collectStylesheetExtras(html, pageUrl, deps) {
  const stylesheetUrls = extractLinkedStylesheetUrls(html, pageUrl);
  const images = [];
  const fonts = [];
  const colorRules = [];
  const logoCandidates = [];

  for (const cssUrl of stylesheetUrls) {
    const cssText = await fetchStylesheetText(cssUrl, deps);
    if (!cssText) continue;
    for (const url of extractBackgroundImagesFromCss(cssText, cssUrl)) {
      images.push({ url, alt: '', source: 'css-background', width: null, height: null });
    }
    const cssLogo = extractLogoBackgroundFromCss(cssText, cssUrl);
    if (cssLogo) logoCandidates.push(cssLogo);
    fonts.push(...extractFontsFromCss(cssText, cssUrl));
    colorRules.push(...extractColorRules(cssText));
  }

  return { images, fonts, colorRules, stylesheetUrls, logoCandidates };
}

// A CSS-background logo only counts when the page actually has that element; it then beats the
// <img> guess, which falls back to any header image when nothing is marked as a logo.
function pickCssLogo(html, logoCandidates) {
  const $ = cheerio.load(html);
  const match = logoCandidates.find(({ selector }) => $(selector).length > 0);
  if (!match) return null;
  return { url: match.url, alt: $(match.selector).find('a[title]').first().attr('title') || '' };
}

// One page's record from its html: structure, media, links, documents. `cssExtras` (the page's stylesheet finds) is
// fetched unless given: a script view shares its base page's (its colour rules counted once, with the base).
async function extractPageResult(url, html, deps, cssExtras) {
  const { userAgent, rateLimiter, onFetchLogged, originUrl, robotsRules } = deps;
  const meta = extractPageMeta(html, url);
  const pageImages = extractImages(html, url).map((img) => ({ ...img, sourcePageUrl: url }));
  const fontLinks = extractFontLinks(html, url);
  const structure = extractPageStructure(html, url);
  const videos = extractVideos(html, url).map((v) => ({ ...v, sourcePageUrl: url }));
  const { links, documents, linkedImages } = extractLinksFromPage(html, url, originUrl);

  const extras = cssExtras ?? (await collectStylesheetExtras(html, url, { userAgent, rateLimiter, onFetchLogged, originUrl, robotsRules }));
  const cssImages = extras.images.map((img) => ({ ...img, sourcePageUrl: url }));
  const cssLogo = pickCssLogo(html, extras.logoCandidates);
  if (cssLogo) structure.logo = cssLogo;
  const inlineColorRules = [...extractColorRules(extractInlineStyleBlocks(html)), ...extractAttributeColorRules(html)];

  return {
    page: { url, title: meta.title, description: meta.description, structure, meta, site: extractSiteMeta(html, url) },
    images: [...pageImages, ...linkedImages.map((img) => ({ ...img, sourcePageUrl: url })), ...cssImages],
    documents,
    fonts: [...fontLinks, ...extras.fonts],
    videos,
    links,
    colorRules: [...inlineColorRules, ...(cssExtras ? [] : extras.colorRules)],
    cssExtras: extras,
  };
}

// A page whose list a script fills and whose items swap its content (renderListViews): the page with that list linked,
// plus one record per item view.
async function withScriptViews(url, html, deps) {
  const listIds = deps.browserSession?.available ? scriptFilledListIds(html) : [];
  const rendered = listIds.length ? await renderListViews(url, html, listIds, deps.browserSession) : null;
  if (!rendered) return extractPageResult(url, html, deps);
  const result = await extractPageResult(url, rendered.base, deps);
  result.views = [];
  for (const view of rendered.views) {
    const record = await extractPageResult(view.url, view.html, deps, result.cssExtras);
    // Its rendered markup is the only copy of it (a fetch of its URL answers the base page): readers of the page's own
    // markup (its tables) need it.
    record.page.snapshotHtml = view.html;
    result.views.push(record);
  }
  return result;
}

async function processPage(url, deps) {
  const { userAgent, rateLimiter, onFetchLogged, minImagesThreshold, forcePlaywright, originUrl, browserSession } = deps;
  const html = await fetchPageHtml(url, { userAgent, rateLimiter, onFetchLogged, minImagesThreshold, forcePlaywright, browserSession });
  if (html === null) return null;
  if (isAgeGate(html)) return { gate: true, links: [...extractScriptNavigations(html, url, originUrl), ...extractLinksFromPage(html, url, originUrl).links] };
  return withScriptViews(url, html, deps);
}

function dedupeByUrlKeepFirst(items) {
  const seen = new Map();
  for (const item of items) {
    if (!seen.has(item.url)) seen.set(item.url, item);
  }
  return [...seen.values()];
}

export async function crawlSite(rootUrl, options = {}) {
  const {
    maxPages = 40,
    maxDepth = 2,
    requestsPerSecond = 1,
    userAgent = 'site-scraper/0.1 (+pitch-mockup research)',
    minImagesThreshold = 3,
    forcePlaywright = false,
    onFetchLogged,
    onPageCrawled,
    browserSession,
  } = options;

  const originUrl = new URL(rootUrl).origin;
  const robotsRules = await fetchRobotsRules(originUrl, userAgent);
  const rateLimiter = createRateLimiter(requestsPerSecond);

  const visited = new Set();
  const queue = [{ url: normalizeUrl(rootUrl), depth: 0 }];
  visited.add(normalizeUrl(rootUrl));

  const pages = [];
  const allImages = [];
  const allFonts = [];
  const allVideos = [];
  const allColorRules = [];
  const allDocuments = [];

  while (queue.length > 0 && pages.length < maxPages) {
    const { url, depth } = queue.shift();

    if (!isAllowed(robotsRules, url)) continue;

    const result = await processPage(url, {
      userAgent,
      rateLimiter,
      onFetchLogged,
      minImagesThreshold,
      forcePlaywright,
      originUrl,
      robotsRules,
      browserSession,
    });

    if (result === null) continue;
    if (result.gate) {
      // The gate's targets stand where the gate stood: a gate costs no depth.
      for (const link of result.links.filter((l) => !visited.has(l)).reverse()) {
        visited.add(link);
        queue.unshift({ url: link, depth });
      }
      continue;
    }

    for (const record of [result, ...(result.views ?? [])]) {
      // A script view is a page of its own whose URL is never fetched (the server answers the base page).
      if (record !== result && visited.has(record.page.url)) continue;
      visited.add(record.page.url);
      pages.push(record.page);
      allImages.push(...record.images);
      allFonts.push(...record.fonts);
      allVideos.push(...record.videos);
      allColorRules.push(...record.colorRules);
      allDocuments.push(...record.documents);
      onPageCrawled?.(record.page);
    }

    if (depth < maxDepth) {
      for (const link of result.links) {
        if (visited.has(link)) continue;
        visited.add(link);
        queue.push({ url: link, depth: depth + 1 });
      }
    }
  }

  const pagesSkipped = pages.length >= maxPages ? queue.length : 0;
  if (pagesSkipped > 0) {
    console.warn(`WARNING: crawl capped at --max-pages ${maxPages}; ${pagesSkipped} discovered page(s) were not crawled.`);
  }

  return {
    crawl: { capped: pagesSkipped > 0, maxPages, pagesSkipped },
    documents: dedupeByUrlKeepFirst(allDocuments),
    pages,
    images: dedupeByUrlKeepFirst(allImages),
    fonts: dedupeByUrlKeepFirst(allFonts),
    videos: dedupeByUrlKeepFirst(allVideos),
    colorRules: allColorRules,
  };
}
