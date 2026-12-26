import * as cheerio from 'cheerio';
import { resolveUrl } from '../utils/urls.js';
import { resolveWowImage } from './wixImage.js';
import { extractInlineScriptGalleries } from './images.js';

const KEYWORD_TYPE_MAP = [
  ['gallery', 'gallery'],
  ['portfolio', 'gallery'],
  ['hero', 'hero'],
  ['banner', 'hero'],
  ['testimonial', 'testimonials'],
  ['contact', 'contact'],
  ['about', 'about'],
  ['service', 'services'],
  ['blog', 'blog'],
  ['news', 'blog'],
  ['team', 'team'],
  ['faq', 'faq'],
  ['footer', 'footer'],
];

const TAG_TYPE_MAP = { header: 'header', nav: 'nav', footer: 'footer', main: 'main', section: 'section' };

const IFRAME_VIDEO_HOSTS = [
  { hosts: ['youtube.com', 'youtube-nocookie.com', 'youtu.be'], source: 'youtube-embed' },
  { hosts: ['vimeo.com'], source: 'vimeo-embed' },
  { hosts: ['wistia.com', 'wistia.net'], source: 'wistia-embed' },
];

const SOCIAL_DOMAINS = [
  ['facebook.com', 'facebook'],
  ['instagram.com', 'instagram'],
  ['twitter.com', 'twitter'],
  ['x.com', 'twitter'],
  ['linkedin.com', 'linkedin'],
  ['pinterest.com', 'pinterest'],
  ['tiktok.com', 'tiktok'],
  ['youtube.com', 'youtube'],
  ['youtu.be', 'youtube'],
  ['threads.net', 'threads'],
  ['vimeo.com', 'vimeo'],
  ['snapchat.com', 'snapchat'],
  ['yelp.com', 'yelp'],
];

function isUsableUrl(url) {
  return url !== null && !url.startsWith('data:');
}

// A keyword after one of these in the same class token names a part of a component, not a page
// landmark: Bootstrap/Mobirise team cards carry "card-footer", modals "modal-header".
const COMPONENT_PART_PREFIXES = new Set([
  'card', 'modal', 'panel', 'widget', 'entry', 'post', 'article', 'comment', 'item', 'box', 'tile',
  'dropdown', 'popup', 'cookie', 'author', 'table', 'form', 'accordion', 'slide', 'media',
]);

// Plurals ("testimonials", "contacts") and "aboutus"/"contactus" are the same landmark; anything
// else glued on ("newsletter", "steam", "heroic") is a different word.
const KEYWORD_SUFFIXES = ['', 's', 'us'];

function wordMatchesKeyword(word, keyword) {
  const bare = word.replace(/\d+$/, '');
  return KEYWORD_SUFFIXES.some((suffix) => bare === keyword + suffix);
}

// Matches whole words of each class/id token (split on - and _, trailing digits dropped as in
// Mobirise "footer1"), never substrings — "card-footer" is a team card's caption strip, not the site footer.
function tokenMatchesKeyword(token, keyword) {
  const words = token.split(/[-_]+/).filter(Boolean);
  return words.some((word, index) => {
    if (!wordMatchesKeyword(word, keyword)) return false;
    return !words.slice(0, index).some((prefix) => COMPONENT_PART_PREFIXES.has(prefix.replace(/\d+$/, '')));
  });
}

// A heading, field or inline element is content inside a section, never a landmark itself — the
// shadcn/Next.js aria-labelledby="about-heading" convention would otherwise claim the heading and
// block its enclosing <section>, orphaning the body text.
const NON_LANDMARK_TAG = /^(h[1-6]|p|span|a|button|label|input|textarea|select|option|img|svg)$/i;

function classifyByKeyword($, el) {
  if (NON_LANDMARK_TAG.test(el.tagName || '')) return null;
  const tokens = `${$(el).attr('class') || ''} ${$(el).attr('id') || ''}`.toLowerCase().split(/\s+/).filter(Boolean);
  const match = KEYWORD_TYPE_MAP.find(([keyword]) => tokens.some((token) => tokenMatchesKeyword(token, keyword)));
  return match ? match[1] : null;
}

function classifyByTag(el) {
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  return TAG_TYPE_MAP[tag] || null;
}

// An explicit ARIA role="list" is a framework-agnostic signal for a repeated-card grid (Wix
// "repeater" components use it, but it's a standard pattern, not a Wix-specific one) — unlike
// KEYWORD_TYPE_MAP, it doesn't depend on the site author using a recognizable class/id, so it
// catches card grids on sites that build their markup entirely from hashed/generic classes.
function classifyByRole($, el) {
  return $(el).attr('role') === 'list' ? 'cards' : null;
}

function isDescendantOfClaimed($, el, claimedEls) {
  return claimedEls.some((claimedEl) => $.contains(claimedEl, el));
}

// The reverse of isDescendantOfClaimed: true when el is an ancestor of something already
// claimed. Used to stop a generic main/section wrapper from being claimed once a more
// specific landmark nested inside it (e.g. a real <section>, or a keyword-matched div) has
// already been claimed — otherwise the wrapper would swallow that landmark's content too.
function containsAnyClaimed($, el, claimedEls) {
  return claimedEls.some((claimedEl) => $.contains(el, claimedEl));
}

function elementDepth($, el) {
  return $(el).parents().length;
}

// A real <nav> is very often nested inside a <header> (semantic HTML5, and virtually every
// site builder's markup) rather than a sibling of it — the two are still distinct landmarks
// (restructure.js's chrome types treat "header" and "nav" separately), so nesting must not
// make the inner one lose its claim the way a duplicate wrapper (e.g. a "gallery" div wrapping
// another "gallery" div) should. Only a nested landmark of the SAME resulting type is treated
// as a duplicate wrapper and skipped; different priority types (header > nav, header > footer,
// etc.) are each claimed independently — buildSection's excludeInside then keeps the outer
// landmark's own content from double-counting the inner one.
function claimPriorityLandmarks($, allEls) {
  const claimed = [];
  const claimedEls = [];
  for (const el of allEls) {
    const keywordType = classifyByKeyword($, el);
    const tagType = classifyByTag(el);
    const roleType = classifyByRole($, el);
    const isPriority = keywordType !== null || tagType === 'header' || tagType === 'nav' || tagType === 'footer' || roleType !== null;
    if (!isPriority) continue;
    const type = keywordType || roleType || tagType;
    const isDuplicateNesting = claimed.some((landmark) => landmark.type === type && $.contains(landmark.el, el));
    if (isDuplicateNesting) continue;
    claimed.push({ el, type });
    claimedEls.push(el);
  }
  return { claimed, claimedEls };
}

// Processes main/section candidates deepest-first (rather than document order) so a real
// nested <section> gets claimed before its wrapping <main>/<section> is even considered —
// document order alone would let the outer wrapper claim first and bury its own children.
function claimGenericLandmarks($, allEls, priorityClaimedEls) {
  const candidates = allEls.filter((el) => {
    if (classifyByKeyword($, el) !== null) return false;
    const tagType = classifyByTag(el);
    return tagType === 'main' || tagType === 'section';
  });
  const deepestFirst = [...candidates].sort((a, b) => elementDepth($, b) - elementDepth($, a));

  const claimed = [];
  const claimedEls = [...priorityClaimedEls];
  for (const el of deepestFirst) {
    if (isDescendantOfClaimed($, el, claimedEls)) continue;
    if (containsAnyClaimed($, el, claimedEls)) continue;
    claimed.push({ el, type: classifyByTag(el) });
    claimedEls.push(el);
  }
  return claimed;
}

function humanizeId(id) {
  const words = id.replace(/[-_]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function findElementById($, id) {
  return $('[id]').toArray().find((el) => $(el).attr('id') === id) ?? null;
}

// Tab sets (jQuery idTabs, etc.): a list of in-page links whose targets are sibling panels. Tab
// links are often image-only, so the label falls back to the <li>/<a> id ("electricos"), then the panel id.
function tabPanelsOfList($, listEl) {
  const tabs = $(listEl)
    .find('li')
    .toArray()
    .map((li) => ({ li, link: $(li).find('a[href^="#"]').first() }))
    .filter(({ link }) => link.length && link.attr('href').length > 1)
    .map(({ li, link }) => ({ panel: findElementById($, link.attr('href').slice(1)), li, link }))
    .filter(({ panel }) => panel && !/^h[1-6]$/i.test(panel.tagName));
  const sameParent = tabs.length > 1 && tabs.every(({ panel }) => panel.parent === tabs[0].panel.parent);
  if (!sameParent) return [];
  return tabs.map(({ panel, li, link }) => ({
    el: panel,
    type: 'uncategorized',
    label: link.text().trim() || humanizeId($(li).attr('id') || link.attr('id') || $(panel).attr('id')),
  }));
}

function claimTabPanels($, claimedEls) {
  const claimed = [];
  $('ul, ol').each((_, listEl) => {
    for (const panel of tabPanelsOfList($, listEl)) {
      const taken = [...claimedEls, ...claimed.map((c) => c.el)];
      if (isDescendantOfClaimed($, panel.el, taken) || containsAnyClaimed($, panel.el, taken) || taken.includes(panel.el)) continue;
      claimed.push(panel);
    }
  });
  return claimed;
}

// A page's own copy can sit inside the site's <header> (emesrl.com.ar wraps every page's body,
// div#contenido, in it): a header child holding no claimed landmark, no nav/menu and no logo link
// that carries a page's worth of words is page content, claimed as a section of its own.
const HEADER_CONTENT_MIN_WORDS = 40;
const wordCount = (text) => text.split(/\s+/).filter(Boolean).length;

function claimHeaderContent($, priorityClaimed, claimedEls) {
  const headers = priorityClaimed.filter(({ el, type }) => type === 'header' && classifyByTag(el) === 'header');
  return headers.flatMap(({ el }) =>
    $(el)
      .children()
      .toArray()
      .filter((child) => !containsAnyClaimed($, child, claimedEls) && !$(child).find('nav, ul.menu, h1 a, a > img').length)
      .filter((child) => wordCount($(child).text()) >= HEADER_CONTENT_MIN_WORDS)
      .map((child) => ({ el: child, type: 'section' })),
  );
}

// Pre-HTML5 templates have no <nav>: their menu is a <ul> of page links in a container classed "menu"/"nav"
// (aguapelodge.com: div.menu > ul.nav with a ul.sub per dropdown). With no nav claimed, the first such container
// outside the footer holding 3+ top-level page links is the nav; a language switcher (one "ESPAÑOL" item over
// Español/Ingles) has too few.
const NAV_CLASS_WORDS = new Set(['menu', 'nav', 'navbar', 'navigation', 'mainmenu', 'topmenu']);
const MIN_CLASS_NAV_LINKS = 3;

const hasNavClass = ($, el) => ($(el).attr('class') || '').toLowerCase().split(/\s+/).some((token) => NAV_CLASS_WORDS.has(token));

function topLevelPageLinks($, el) {
  const list = /^(ul|ol)$/i.test(el.tagName) ? $(el) : $(el).children('ul, ol').first();
  return list.children('li').toArray().filter((li) => {
    const href = $(li).children('a[href]').first().attr('href') || '';
    return href && !href.startsWith('#') && !/^(mailto|tel|javascript):/i.test(href);
  }).length;
}

function claimClassNav($, allEls, claimed) {
  if (claimed.some(({ type }) => type === 'nav')) return [];
  const nav = allEls.find((el) => hasNavClass($, el) && !$(el).closest('footer, [id*=footer], [class*=footer]').length && topLevelPageLinks($, el) >= MIN_CLASS_NAV_LINKS);
  return nav ? [{ el: nav, type: 'nav' }] : [];
}

function claimLandmarks($) {
  const allEls = $('body *').toArray();
  const priority = claimPriorityLandmarks($, allEls);
  const classNav = claimClassNav($, allEls, priority.claimed).filter(({ el }) => !priority.claimedEls.includes(el));
  const priorityClaimed = [...priority.claimed, ...classNav];
  const priorityClaimedEls = [...priority.claimedEls, ...classNav.map(({ el }) => el)];
  const headerContent = claimHeaderContent($, priorityClaimed, priorityClaimedEls);
  const genericClaimed = claimGenericLandmarks($, allEls, [...priorityClaimedEls, ...headerContent.map((c) => c.el)]);
  const landmarks = [...priorityClaimed, ...headerContent, ...genericClaimed];
  const tabPanels = claimTabPanels($, landmarks.map((landmark) => landmark.el));
  return sortByDocumentOrder($, allEls, [...landmarks, ...tabPanels]);
}

function sortByDocumentOrder($, allEls, landmarks) {
  const positions = new Map(allEls.map((el, index) => [el, index]));
  return [...landmarks].sort((a, b) => positions.get(a.el) - positions.get(b.el));
}

function firstSrcsetUrl(srcset) {
  if (!srcset) return null;
  const first = srcset.split(',')[0]?.trim();
  return first ? first.split(/\s+/)[0] : null;
}

function resolveImageUrl($, el, pageUrl) {
  const $el = $(el);
  const raw = $el.attr('src') || $el.attr('data-src') || $el.attr('data-lazy-src') || firstSrcsetUrl($el.attr('srcset'));
  if (!raw) return null;
  const resolved = resolveUrl(pageUrl, raw);
  return isUsableUrl(resolved) ? resolved : null;
}

function isExcluded($, el, excludeInside) {
  return excludeInside.some((excluded) => excluded === el || $.contains(excluded, el));
}

// `.addBack(sel)` re-includes scopeEl itself when it matches sel — needed because an
// unclaimed root (see findUnclaimedRoots) can itself be a leaf tag like <img>, not just a
// container wrapping one as a descendant, and plain `.find()` only looks at descendants.
function extractWowImages($, scopeEl, excludeInside, images) {
  $(scopeEl)
    .find('wow-image[data-image-info]')
    .addBack('wow-image[data-image-info]')
    .each((_, el) => {
      if (isExcluded($, el, excludeInside)) return;
      const resolved = resolveWowImage($(el).attr('data-image-info'));
      if (!resolved) return;
      images.push({ url: resolved.url, alt: $(el).find('img').first().attr('alt') || '', order: images.length });
    });
}

// A whole layout cell (old table-built sites put the page in one) is not a caption.
const MAX_CAPTION_CHARS = 300;

function cellImageCount($, cellEl) {
  return $(cellEl).find('img, wow-image').length;
}

function cellCaptionText($, cellEl) {
  if ($(cellEl).find('table').length) return '';
  const text = extractSectionText($, cellEl, []);
  return text.length <= MAX_CAPTION_CHARS ? text : '';
}

function cellColumnStart($, cellEl) {
  return $(cellEl)
    .prevAll('td, th')
    .toArray()
    .reduce((sum, cell) => sum + (Number($(cell).attr('colspan')) || 1), 0);
}

function cellAtColumn($, rowEl, column) {
  let start = 0;
  return $(rowEl)
    .children('td, th')
    .toArray()
    .find((cell) => {
      const found = start === column;
      start += Number($(cell).attr('colspan')) || 1;
      return found;
    });
}

// Only a row of images alone (every non-empty cell an image, no text) takes its captions from
// the row below — a layout row mixing a spacer gif with page copy would "caption" it with the footer.
function isImageOnlyRow($, rowEl) {
  return $(rowEl)
    .children('td, th')
    .toArray()
    .every((cell) => !extractSectionText($, cell, []) && cellImageCount($, cell) <= 1);
}

// Galleries and product grids built as <table>: the caption sits in the image's own cell
// ("<img><br>Vista al lago Moreno") or in the same column of the next row (image row, caption row).
function findTableCellCaption($, imgEl) {
  const cell = $(imgEl).closest('td, th').get(0);
  if (!cell || cellImageCount($, cell) !== 1) return '';
  const ownText = cellCaptionText($, cell);
  if (ownText) return ownText;
  const row = $(cell).parent('tr').get(0);
  if (!row || !isImageOnlyRow($, row) || $(cell).attr('rowspan')) return '';
  const nextRow = $(row).next('tr').get(0);
  const below = nextRow ? cellAtColumn($, nextRow, cellColumnStart($, cell)) : null;
  if (!below || cellImageCount($, below) > 0) return '';
  return cellCaptionText($, below);
}

// <figure><img><figcaption>: the figure's own caption, when the figure holds that one image.
function findFigureCaption($, imgEl) {
  const figure = $(imgEl).closest('figure');
  if (!figure.length || figure.find('img').length !== 1) return '';
  const caption = figure.children('figcaption').first();
  return caption.length ? cellCaptionText($, caption.get(0)) : '';
}

function extractSectionImages($, scopeEl, pageUrl, excludeInside) {
  const images = [];
  $(scopeEl)
    .find('img')
    .addBack('img')
    .each((_, el) => {
      if (isExcluded($, el, excludeInside)) return;
      const url = resolveImageUrl($, el, pageUrl);
      if (!url) return;
      const caption = findFigureCaption($, el) || findTableCellCaption($, el);
      images.push({ url, alt: $(el).attr('alt') || '', order: images.length, ...(caption ? { caption } : {}), ...($(el).attr('usemap') ? { imageMap: true } : {}) });
    });
  extractWowImages($, scopeEl, excludeInside, images);
  return images;
}

function resolveVideoTagUrl($, el, pageUrl) {
  const $el = $(el);
  const raw = $el.attr('src') || $el.find('source').first().attr('src');
  const resolved = raw ? resolveUrl(pageUrl, raw) : null;
  return isUsableUrl(resolved) ? { url: resolved, source: 'video' } : null;
}

// `about:blank` is a common lazy-load placeholder (e.g. `<iframe src="about:blank"
// data-src="...">`) — a non-empty `src` that still means "no real src yet", so it must not
// win over data-src/data-lazy-src the way a real src would.
function isPlaceholderIframeSrc(src) {
  return typeof src === 'string' && src.trim().toLowerCase() === 'about:blank';
}

function resolveIframeVideoUrl($, el, pageUrl) {
  const $el = $(el);
  const src = $el.attr('src');
  const dataSrc = $el.attr('data-src') || $el.attr('data-lazy-src');
  const realSrc = src && !isPlaceholderIframeSrc(src) ? src : null;
  const resolved = resolveUrl(pageUrl, realSrc || dataSrc || src);
  if (!isUsableUrl(resolved)) return null;
  const lowerUrl = resolved.toLowerCase();
  const match = IFRAME_VIDEO_HOSTS.find(({ hosts }) => hosts.some((host) => lowerUrl.includes(host)));
  return match ? { url: resolved, source: match.source } : null;
}

function classifySectionVideo($, el, pageUrl) {
  const tag = el.tagName.toLowerCase();
  if (tag === 'video') return resolveVideoTagUrl($, el, pageUrl);
  if (tag === 'iframe') return resolveIframeVideoUrl($, el, pageUrl);
  return null;
}

function extractSectionVideos($, scopeEl, pageUrl, excludeInside) {
  const videos = [];
  $(scopeEl)
    .find('video, iframe')
    .addBack('video, iframe')
    .each((_, el) => {
      if (isExcluded($, el, excludeInside)) return;
      const video = classifySectionVideo($, el, pageUrl);
      if (!video) return;
      videos.push({ ...video, order: videos.length });
    });
  return videos;
}

// h5/h6 too: old templates title their cards with them (emesrl.com.ar's product and service <h6>s).
const HEADING_TAGS = 'h1, h2, h3, h4, h5, h6';

function extractSectionHeadings($, scopeEl, excludeInside) {
  const headings = [];
  $(scopeEl)
    .find(HEADING_TAGS)
    .addBack(HEADING_TAGS)
    .each((_, el) => {
      if (isExcluded($, el, excludeInside)) return;
      // A <br> inside a heading is a line break, not nothing: "Descubrí la<br>experiencia" read "laexperiencia".
      const text = $(el).clone().find('br').replaceWith('\n').end().text().trim();
      if (!text) return;
      headings.push({ level: Number(el.tagName[1]), text });
    });
  return headings;
}

const NON_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template']);

const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'dfn', 'em', 'font', 'i', 'kbd', 'mark',
  'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr',
]);

// Text in document order, including text inside inline elements (<a>, <strong>, ...).
// Non-inline elements (<br>, <p>, <li>, <div>, <td>, ...) add a line break so a CV or a
// multi-line caption keeps its lines; newlines in the HTML source are just whitespace.
function collectTextInOrder($, node, excludeInside, out) {
  if (node.type === 'text') {
    out.push(node.data.replace(/\s+/g, ' '));
    return;
  }
  if (node.type !== 'tag' || NON_TEXT_TAGS.has(node.tagName?.toLowerCase())) return;
  if (isExcluded($, node, excludeInside)) return;
  const isBlock = !INLINE_TAGS.has(node.tagName.toLowerCase());
  if (isBlock) out.push('\n');
  for (const child of node.children ?? []) collectTextInOrder($, child, excludeInside, out);
  if (isBlock) out.push('\n');
}

function normalizeLines(text) {
  return text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

function extractSectionText($, scopeEl, excludeInside) {
  const out = [];
  collectTextInOrder($, scopeEl, excludeInside, out);
  return normalizeLines(out.join(''));
}

// Flattens one top-level list's items: a nested ul/ol inside an <li> is not its own entry —
// its items are appended, in document order, right after that <li>'s own text. Item text is
// gathered with extractSectionText, scoped per-<li> and excluding that <li>'s own nested lists
// (so a list item's text never duplicates its own nested list's items) plus whatever the caller
// already excludes, so a claimed/excluded landmark nested inside an <li> doesn't leak its text.
function collectListItemTexts($, listEl, excludeInside) {
  const items = [];
  $(listEl)
    .children('li')
    .each((_, li) => {
      const nestedLists = $(li).find('ul, ol').toArray();
      const ownText = extractSectionText($, li, [...excludeInside, ...nestedLists]);
      if (ownText) items.push(ownText);
      $(li)
        .children('ul, ol')
        .each((__, nestedList) => items.push(...collectListItemTexts($, nestedList, excludeInside)));
    });
  return items;
}

// Scoped counterpart to isExcluded, for detecting a nested (non-top-level) list: true when el
// has a ul/ol ancestor that itself lives inside sectionEl. parents('ul, ol') can surface
// ancestors entirely outside sectionEl (e.g. the section sitting inside some larger page list)
// — those must not count toward "nested within this section".
function hasListAncestorWithinSection($, el, sectionEl) {
  return $(el)
    .parents('ul, ol')
    .toArray()
    .some((ancestor) => ancestor === sectionEl || $.contains(sectionEl, ancestor));
}

function extractSectionListItems($, sectionEl, excludeInside) {
  const listItems = [];
  $(sectionEl)
    .find('ul, ol')
    .addBack('ul, ol')
    .each((_, el) => {
      if (isExcluded($, el, excludeInside)) return;
      if (hasListAncestorWithinSection($, el, sectionEl)) return;
      const items = collectListItemTexts($, el, excludeInside);
      if (items.length === 0) return;
      listItems.push({ ordered: el.tagName.toLowerCase() === 'ol', items });
    });
  return listItems;
}

function classifySocialLink(url) {
  let hostname;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  const match = SOCIAL_DOMAINS.find(([domain]) => hostname.includes(domain));
  return match ? match[1] : null;
}

function extractSectionLinks($, scopeEl, pageUrl, excludeInside) {
  const links = [];
  $(scopeEl)
    .find('a[href]')
    .addBack('a[href]')
    .each((_, el) => {
      if (isExcluded($, el, excludeInside)) return;
      const href = $(el).attr('href');
      if (!href || href.startsWith('mailto:') || href.startsWith('tel:')) return;
      const resolved = resolveUrl(pageUrl, href);
      if (!isUsableUrl(resolved)) return;
      const platform = classifySocialLink(resolved);
      links.push({ url: resolved, text: $(el).text().trim(), isSocial: platform !== null, platform });
    });
  return links;
}

function classifyContactHref(href) {
  if (href.startsWith('tel:')) return 'tel';
  if (href.startsWith('mailto:')) return 'mailto';
  return null;
}

function normalizeTelValue(href) {
  const raw = href.slice('tel:'.length);
  const digits = raw.replace(/\D/g, '');
  return /^\s*\(?\+/.test(raw) ? `+${digits}` : digits;
}

function normalizeMailtoValue(href) {
  const address = href.slice('mailto:'.length).split('?')[0];
  return address.trim().toLowerCase();
}

// Image-map <area href="mailto:"> counts too: NetObjects sites put the e-mail on a hotspot of a banner image.
function extractSectionContacts($, scopeEl, excludeInside) {
  const contacts = new Map();
  $(scopeEl)
    .find('a[href], area[href]')
    .addBack('a[href], area[href]')
    .each((_, el) => {
      if (isExcluded($, el, excludeInside)) return;
      const href = $(el).attr('href');
      const type = classifyContactHref(href);
      if (!type) return;
      const value = type === 'tel' ? normalizeTelValue(href) : normalizeMailtoValue(href);
      const key = `${type}:${value}`;
      if (contacts.has(key)) return;
      const label = $(el).text().trim();
      contacts.set(key, { type, value, label: label || value });
    });
  return [...contacts.values()];
}

const TEXT_PHONE = /\b(?:tel|tel[eé]fono|cel|celular|whatsapp|fono|phone)\b\.?\s*:?\s*(\(?\+?\d[\d\s().-]{5,}\d)/gi;
const TEXT_EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

// Old sites print "Tel 54 261 5595620" / "Tel: (+5411) 4000 0001" / an address as plain text with no tel:/mailto: link.
function extractTextContacts(text) {
  const phones = [...text.matchAll(TEXT_PHONE)].map((m) => ({ type: 'tel', value: normalizeTelValue(`tel:${m[1]}`), label: m[0].trim() }));
  const emails = [...text.matchAll(TEXT_EMAIL)].map((m) => ({ type: 'mailto', value: m[0].toLowerCase(), label: m[0] }));
  return [...phones, ...emails];
}

function mergeContacts(linkContacts, textContacts) {
  const seen = new Set(linkContacts.map((c) => `${c.type}:${c.value}`));
  const extra = textContacts.filter((c) => !seen.has(`${c.type}:${c.value}`) && seen.add(`${c.type}:${c.value}`));
  return [...linkContacts, ...extra];
}

// A dropdown/submenu toggle is often an <a> with no real destination (`href="#"`,
// `href="javascript:void(0)"`, or empty) — same idea as `isPlaceholderIframeSrc` for iframes:
// a non-empty attribute that still means "nothing real here", so it must not be treated as a
// usable link.
function isPlaceholderHref(href) {
  if (typeof href !== 'string') return true;
  const trimmed = href.trim().toLowerCase();
  return trimmed === '' || trimmed === '#' || trimmed.startsWith('javascript:');
}

function resolveNavItemUrl($, labelEl, pageUrl) {
  if (!labelEl || labelEl.tagName?.toLowerCase() !== 'a') return null;
  const href = $(labelEl).attr('href');
  if (isPlaceholderHref(href)) return null;
  const resolved = resolveUrl(pageUrl, href);
  return isUsableUrl(resolved) ? resolved : null;
}

// A nav item's label comes from its own direct <a>/<button> — never from something inside its
// nested submenu, which would otherwise get picked up as a descendant.
function findNavItemLabelEl($, itemEl) {
  const anchor = $(itemEl).children('a').first();
  if (anchor.length) return anchor.get(0);
  const button = $(itemEl).children('button').first();
  return button.length ? button.get(0) : null;
}

// Falls back to the <li>'s own text (minus any nested submenu) when it has neither an <a> nor a
// <button> label of its own — e.g. a bare toggle wrapped only in plain text.
function findNavItemText($, itemEl, labelEl) {
  if (labelEl) return $(labelEl).text().trim();
  return $(itemEl).clone().children('ul, ol').remove().end().text().trim();
}

function buildNavItem($, itemEl, pageUrl, excludeInside) {
  const labelEl = findNavItemLabelEl($, itemEl);
  const text = findNavItemText($, itemEl, labelEl);
  const url = resolveNavItemUrl($, labelEl, pageUrl);
  const platform = url ? classifySocialLink(url) : null;
  const nestedList = $(itemEl).children('ul, ol').first();
  const children = nestedList.length ? buildNavItems($, nestedList.get(0), pageUrl, excludeInside) : [];
  const item = { url, text, isSocial: platform !== null, platform };
  return children.length ? { ...item, children } : item;
}

function buildNavItems($, listEl, pageUrl, excludeInside) {
  return $(listEl)
    .children('li')
    .toArray()
    .filter((li) => !isExcluded($, li, excludeInside))
    .map((li) => buildNavItem($, li, pageUrl, excludeInside));
}

// No wrapping <ul>/<ol> at all (e.g. a handful of bare <a> siblings directly in <nav>) — those
// can't nest further, so each is its own leaf, same shape as a list-derived item minus `children`.
function buildFlatNavItems($, scopeEl, pageUrl, excludeInside) {
  return $(scopeEl)
    .children('a, button')
    .toArray()
    .filter((el) => !isExcluded($, el, excludeInside))
    .map((el) => {
      const url = resolveNavItemUrl($, el, pageUrl);
      const platform = url ? classifySocialLink(url) : null;
      return { url, text: $(el).text().trim(), isSocial: platform !== null, platform };
    });
}

// Hierarchy-aware counterpart to `extractSectionLinks`, used only for nav/header-type sections
// (see `buildSection`) — general sections keep the flat `links` extraction unchanged.
function buildNavTree($, scopeEl, pageUrl, excludeInside) {
  const topList = $(scopeEl).children('ul, ol').first();
  return topList.length
    ? buildNavItems($, topList.get(0), pageUrl, excludeInside)
    : buildFlatNavItems($, scopeEl, pageUrl, excludeInside);
}

// Card-grid counterpart to `buildNavTree`, used only for role="list"-type sections (see
// `buildSection`) — a card's link/heading/image can sit at any depth inside its listitem
// (e.g. a wrapping button/link several levels below the heading), unlike nav's shallow <li>
// structure, so this searches the whole listitem rather than assuming direct children.
function findCardLinkUrl($, itemEl, pageUrl) {
  const linkEl = $(itemEl)
    .find('a[href]')
    .toArray()
    .find((a) => !isPlaceholderHref($(a).attr('href')));
  if (!linkEl) return null;
  const resolved = resolveUrl(pageUrl, $(linkEl).attr('href'));
  return isUsableUrl(resolved) ? resolved : null;
}

function findCardImageUrl($, itemEl, pageUrl) {
  const wowImageEl = $(itemEl).find('wow-image[data-image-info]').get(0);
  const resolvedWow = wowImageEl ? resolveWowImage($(wowImageEl).attr('data-image-info')) : null;
  if (resolvedWow) return resolvedWow.url;
  const imgEl = $(itemEl).find('img').get(0);
  return imgEl ? resolveImageUrl($, imgEl, pageUrl) : null;
}

function buildCardItem($, itemEl, pageUrl) {
  const heading = $(itemEl).find('h1, h2, h3, h4, h5, h6').first();
  const text = (heading.length ? heading.text() : $(itemEl).text()).trim().replace(/\s+/g, ' ');
  return { text, url: findCardLinkUrl($, itemEl, pageUrl), image: findCardImageUrl($, itemEl, pageUrl) };
}

function buildCards($, scopeEl, pageUrl, excludeInside) {
  return $(scopeEl)
    .find('[role="listitem"]')
    .toArray()
    .filter((el) => !isExcluded($, el, excludeInside))
    .map((el) => buildCardItem($, el, pageUrl));
}

// A <form>'s visible text is labels/placeholders/button copy ("Name", "Submit", "Select an
// option") — it reads like marketing copy once flattened into a section's text but isn't, so
// forms (and everything inside them) are excluded from extraction entirely, the same way an
// already-claimed landmark is excluded from its wrapper. `.addBack('form')` covers scopeEl
// itself being a <form> (e.g. a keyword-matched "contact" section, or an unclaimed form root).
function collectFormEls($, scopeEl) {
  return $(scopeEl).find('form').addBack('form').toArray();
}

const SKIPPED_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image']);

function resolveFieldType($, fieldEl) {
  return ($(fieldEl).attr('type') || 'text').toLowerCase();
}

function isCapturableField($, fieldEl) {
  const tag = fieldEl.tagName.toLowerCase();
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag !== 'input') return false;
  return !SKIPPED_INPUT_TYPES.has(resolveFieldType($, fieldEl));
}

// `.filter()` over an exact `for` match (rather than interpolating id into a selector) avoids
// selector-injection when id contains CSS-special characters.
function findLabelForId($, id) {
  return $('label[for]')
    .toArray()
    .find((label) => $(label).attr('for') === id);
}

// Strips the wrapped control itself so its own rendered text (e.g. a <select>'s <option>
// text) never leaks into the label text.
function wrappingLabelText($, fieldEl) {
  const label = $(fieldEl).closest('label');
  if (!label.length) return '';
  return label.clone().find('input, textarea, select').remove().end().text();
}

function resolveFieldLabel($, fieldEl) {
  const id = $(fieldEl).attr('id');
  const forLabel = id ? findLabelForId($, id) : null;
  const raw =
    (forLabel ? $(forLabel).text() : '') ||
    wrappingLabelText($, fieldEl) ||
    $(fieldEl).attr('placeholder') ||
    $(fieldEl).attr('aria-label') ||
    $(fieldEl).attr('name') ||
    '';
  return raw.replace(/\s+/g, ' ').trim();
}

function isRequiredField($, fieldEl) {
  return $(fieldEl).attr('required') !== undefined || $(fieldEl).attr('aria-required') === 'true';
}

function extractFormFields($, formEl) {
  return $(formEl)
    .find('input, textarea, select')
    .toArray()
    .filter((fieldEl) => isCapturableField($, fieldEl))
    .map((fieldEl) => {
      const tag = fieldEl.tagName.toLowerCase();
      const type = tag === 'input' ? resolveFieldType($, fieldEl) : tag;
      return { label: resolveFieldLabel($, fieldEl), type, required: isRequiredField($, fieldEl) };
    });
}

// Only the first form in the section is captured — matches collectFormEls' own document order.
function extractSectionForm($, sectionEl) {
  const formEl = collectFormEls($, sectionEl)[0];
  return formEl ? { fields: extractFormFields($, formEl) } : null;
}

function extractSectionContent($, scopeEl, pageUrl, { excludeInside = [] } = {}) {
  const excludeAll = [...excludeInside, ...collectFormEls($, scopeEl)];
  const text = extractSectionText($, scopeEl, excludeAll);
  return {
    images: extractSectionImages($, scopeEl, pageUrl, excludeAll),
    videos: extractSectionVideos($, scopeEl, pageUrl, excludeAll),
    headings: extractSectionHeadings($, scopeEl, excludeAll),
    links: extractSectionLinks($, scopeEl, pageUrl, excludeAll),
    contacts: mergeContacts(extractSectionContacts($, scopeEl, excludeAll), extractTextContacts(text)),
    text,
    listItems: extractSectionListItems($, scopeEl, excludeAll),
    form: extractSectionForm($, scopeEl),
  };
}

function tagWithNthSuffix($, node) {
  const tag = node.tagName.toLowerCase();
  if (!node.parent) return tag;
  const siblingsOfType = (node.parent.children ?? []).filter((sibling) => sibling.tagName?.toLowerCase() === tag);
  return siblingsOfType.length > 1 ? `${tag}:nth-of-type(${siblingsOfType.indexOf(node) + 1})` : tag;
}

function buildSelectorPath($, el) {
  const chain = [...$(el).parents().toArray().reverse(), el];
  const bodyIndex = chain.findIndex((node) => node.tagName === 'body');
  const relevant = bodyIndex >= 0 ? chain.slice(bodyIndex) : chain;
  return relevant.map((node) => tagWithNthSuffix($, node)).join(' > ');
}

function buildSection($, { el, type, label }, pageUrl, order, excludeInside) {
  const content = extractSectionContent($, el, pageUrl, { excludeInside });
  const firstHeading = content.headings[0];
  const navFields = type === 'nav' ? { navTree: buildNavTree($, el, pageUrl, excludeInside) } : {};
  const cardFields = type === 'cards' ? { cards: buildCards($, el, pageUrl, excludeInside) } : {};
  return {
    type,
    label: label ?? (firstHeading ? firstHeading.text : type),
    order,
    selectorPath: buildSelectorPath($, el),
    ...content,
    ...navFields,
    ...cardFields,
  };
}

// Landmarks are claimed to be non-overlapping (see claimGenericLandmarks), but this stays
// defensive: a section's own content should never double-count another claimed landmark
// that happens to be nested inside it.
function nestedClaimedEls($, el, allLandmarkEls) {
  return allLandmarkEls.filter((other) => other !== el && $.contains(el, other));
}

function buildSections($, landmarks, pageUrl) {
  const allEls = landmarks.map((landmark) => landmark.el);
  return landmarks.map((landmark, order) =>
    buildSection($, landmark, pageUrl, order, nestedClaimedEls($, landmark.el, allEls)),
  );
}

// Content not claimed by any landmark can live anywhere in the DOM tree (a stray image at the
// end of <body>, a stray paragraph nested deep inside an unrelated wrapper) — treating it as one
// flat "uncategorized" blob scoped to the whole <body> merged unrelated page content together.
// Instead, each maximal unclaimed subtree becomes its own section, so a section's text only ever
// contains content that's actually its own. A child is taken whole once it contains no claimed
// landmark; otherwise we recurse into it looking for the unclaimed parts inside.
function findUnclaimedRoots($, containerEl, claimedEls) {
  const roots = [];
  $(containerEl)
    .children()
    .each((_, child) => {
      if (isExcluded($, child, claimedEls)) return;
      if (containsAnyClaimed($, child, claimedEls)) {
        roots.push(...findUnclaimedRoots($, child, claimedEls));
      } else {
        roots.push(child);
      }
    });
  return roots;
}

// `form` is an object|null, not a list — unlike every other content field, its presence alone
// (even with an empty fields array, e.g. a bare <form> with no capturable fields) isn't a
// reliable "this uncategorized root has real content" signal, so it's excluded from the check.
function buildUncategorizedSection($, root, pageUrl, order) {
  const content = extractSectionContent($, root, pageUrl, {});
  const isEmpty = Object.entries(content).every(([key, value]) => key === 'form' || value.length === 0);
  if (isEmpty) return null;
  const firstHeading = content.headings[0];
  return {
    type: 'uncategorized',
    label: firstHeading ? firstHeading.text : 'uncategorized',
    order,
    selectorPath: buildSelectorPath($, root),
    ...content,
  };
}

// A certification body's mark ("Logo ISO 9001 BVQI", "sello IRAM") sits next to the logo, never is the logo.
const CERTIFICATION_MARK = /\biso\s?\d{4,5}\b|\b(bvqi|iram|sgs|bureau veritas|t[uü]v|certificad[oa]|data ?fiscal|afip)\b/i;

function srcBasename(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || '').toLowerCase();
  } catch {
    return '';
  }
}

// An image that names itself the logo first: a file named logo.*, or an alt opening on "Logo" whose first segment names
// no certification ("Logo EMF - ... - Empresa Certificada ISO 9001", metalurgicafridman's header logo: the later words
// describe the company). "Logo ISO 9001 BVQI" is still the certification body's mark.
const SELF_NAMED_LOGO = /^logo\b/i;
const ALT_SEGMENT = /\s[-–|]\s/;

function namesItselfLogo(alt, file) {
  const lead = alt.trim().split(ALT_SEGMENT)[0];
  return /^logo\.[a-z]+$/.test(file) || (SELF_NAMED_LOGO.test(lead) && !CERTIFICATION_MARK.test(lead));
}

// alt/class/id naming a logo, or a file named like one ("images/logo_balcoppan.jpg", its alt the tagline), plus a
// point when the file carries the site's own name; a certification mark scores below any candidate. A self-named logo
// outranks an icon whose id merely contains "logo" (metalurgicafridman's contact-form envelope, #contactSec_logo).
function scoreLogoCandidate($, el, pageUrl, origin, url) {
  const $el = $(el);
  const text = `${$el.attr('alt') || ''} ${$el.attr('class') || ''} ${$el.attr('id') || ''}`.toLowerCase();
  const file = srcBasename(url);
  const selfNamed = namesItselfLogo($el.attr('alt') || '', file);
  if (!selfNamed && CERTIFICATION_MARK.test(`${text} ${file}`)) return -1;
  const siteName = new URL(origin).hostname.replace(/^www\./, '').split('.')[0];
  const ownName = siteName.length >= 3 && file.includes(siteName) ? 1 : 0;
  if (selfNamed) return 3 + ownName;
  if (text.includes('logo') || file.includes('logo')) return 2 + ownName;
  const anchorHref = $el.closest('a').attr('href');
  const resolvedHref = anchorHref ? resolveUrl(pageUrl, anchorHref) : null;
  return (resolvedHref && (resolvedHref === origin || resolvedHref === `${origin}/`) ? 1 : 0) + ownName;
}

function detectLogo($, pageUrl) {
  const withLandmarks = $('header, nav');
  const scope = withLandmarks.length ? withLandmarks : $('body');
  const origin = new URL(pageUrl).origin;

  let best = null;
  let bestScore = -1;
  scope.find('img').each((_, el) => {
    const url = resolveImageUrl($, el, pageUrl);
    if (!url) return;
    const score = scoreLogoCandidate($, el, pageUrl, origin, url);
    if (score > bestScore) {
      bestScore = score;
      best = { url, alt: $(el).attr('alt') || '' };
    }
  });
  return best;
}

function collectSocialLinks(sections) {
  const socialLinks = sections.flatMap((section) => section.links).filter((link) => link.isSocial);
  const seen = new Map();
  for (const link of socialLinks) {
    if (!seen.has(link.url)) seen.set(link.url, { url: link.url, platform: link.platform });
  }
  return [...seen.values()];
}

function collectNavLinks(sections) {
  const navLinks = sections.filter((section) => section.type === 'nav').flatMap((section) => section.links);
  const seen = new Map();
  for (const link of navLinks) {
    if (!seen.has(link.url)) seen.set(link.url, { url: link.url, text: link.text });
  }
  return [...seen.values()];
}

// Hierarchical counterpart to `collectNavLinks`: same nav-section source, but preserves
// parent/children nesting instead of flattening. Unlike `collectNavLinks`, this is not deduped
// by url — a placeholder-toggle parent's `url` is `null`, so dedup-by-url would collapse
// unrelated dropdown parents into one.
function collectNavTree(sections) {
  return sections.filter((section) => section.type === 'nav').flatMap((section) => section.navTree ?? []);
}

function sectionContainingPath(sections, path) {
  return sections
    .filter((section) => path === section.selectorPath || path.startsWith(`${section.selectorPath} > `))
    .sort((a, b) => b.selectorPath.length - a.selectorPath.length)[0];
}

// A script-driven slideshow renders into an element named by a string literal in the same script
// (`wrapperid: "fadeshow1"`). Its images join the section holding that element, after the markup
// images; with no such section (the wrapper is empty markup) they become their own section.
function attachScriptGalleries($, sections, pageUrl) {
  for (const { urls, literals } of extractInlineScriptGalleries($, pageUrl)) {
    const wrapper = literals.map((id) => findElementById($, id)).find(Boolean);
    const wrapperPath = wrapper ? buildSelectorPath($, wrapper) : null;
    let target = wrapperPath ? sectionContainingPath(sections, wrapperPath) : null;
    if (!target) {
      target = { ...emptyContent(), type: 'uncategorized', label: 'gallery', order: sections.length, selectorPath: wrapperPath ?? 'body' };
      sections.push(target);
    }
    for (const url of urls) target.images.push({ url, alt: '', order: target.images.length });
  }
}

function emptyContent() {
  return { images: [], videos: [], headings: [], links: [], contacts: [], text: '', listItems: [], form: null };
}

export function extractPageStructure(html, pageUrl) {
  const $ = cheerio.load(html);
  const landmarks = claimLandmarks($);
  const sections = buildSections($, landmarks, pageUrl);

  const claimedEls = landmarks.map((landmark) => landmark.el);
  const uncategorizedRoots = findUnclaimedRoots($, $('body').get(0), claimedEls);
  uncategorizedRoots.forEach((root) => {
    const section = buildUncategorizedSection($, root, pageUrl, sections.length);
    if (section) sections.push(section);
  });

  attachScriptGalleries($, sections, pageUrl);

  return {
    sections,
    logo: detectLogo($, pageUrl),
    socialLinks: collectSocialLinks(sections),
    navLinks: collectNavLinks(sections),
    navTree: collectNavTree(sections),
  };
}
