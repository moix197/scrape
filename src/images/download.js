import { safeFetch } from '../utils/safeFetch.js';

function isImageContentType(contentType) {
  return typeof contentType === 'string' && contentType.startsWith('image/');
}

export async function downloadImage(url, { timeoutMs = 15000, userAgent } = {}) {
  try {
    const headers = userAgent ? { 'User-Agent': userAgent } : {};
    const response = await safeFetch(url, { kind: 'image', limits: { timeoutMs }, headers });

    if (!response.ok) return null;

    const contentType = response.headers.get('content-type') || '';
    if (!isImageContentType(contentType)) return null;

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    return { buffer, contentType, byteLength: buffer.length };
  } catch {
    return null;
  }
}

export { isImageContentType };
