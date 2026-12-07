import fs from 'node:fs/promises';
import path from 'node:path';
import { sha1Hex } from '../utils/hash.js';
import { safeFetch } from '../utils/safeFetch.js';

export const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;

function localDocumentName(url) {
  const { pathname } = new URL(url);
  const base = path.posix.basename(pathname).replace(/[^a-zA-Z0-9._-]/g, '_') || 'document';
  return `${sha1Hex(url).slice(0, 8)}-${base}`;
}

// A document can live on any host (a certifier's PDF), so every hop goes through the SSRF guard: a blocked one is
// recorded as status 'blocked' and never saved into docs/ (which the demo publishes).
async function fetchDocumentBuffer(url, { userAgent, timeoutMs = 30000 }) {
  try {
    const response = await safeFetch(url, { kind: 'document', limits: { timeoutMs, maxBytes: MAX_DOCUMENT_BYTES }, headers: { 'User-Agent': userAgent } });
    if (!response.ok) return { status: `http-${response.status}` };
    return { status: 'ok', buffer: Buffer.from(await response.arrayBuffer()) };
  } catch (error) {
    if (error.code === 'BODY_TOO_LARGE') return { status: 'too-large' };
    if (error.code === 'BLOCKED_URL') return { status: 'blocked' };
    return { status: 'error' };
  }
}

// One row per document: { url, file, text, page, external, size, status }. `file` is a path relative to the
// scrape folder (docs/<name>) or null when the download failed (originals may 404) or was too large.
export async function downloadDocuments(documents, { outputBase, userAgent }) {
  const rows = [];
  for (const doc of documents) {
    const result = await fetchDocumentBuffer(doc.url, { userAgent });
    let file = null;
    if (result.buffer) {
      file = `docs/${localDocumentName(doc.url)}`;
      await fs.mkdir(path.join(outputBase, 'docs'), { recursive: true });
      await fs.writeFile(path.join(outputBase, file), result.buffer);
    }
    rows.push({ url: doc.url, file, text: doc.text, page: doc.page, external: doc.external, size: result.buffer?.length ?? result.size ?? null, status: result.status });
  }
  return rows;
}
