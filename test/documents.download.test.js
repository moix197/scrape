import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { downloadDocuments } from '../src/documents/download.js';

test('documents on private hosts are recorded as blocked and never written into docs/', async () => {
  const outputBase = await fs.mkdtemp(path.join(os.tmpdir(), 'site-scraper-docs-test-'));
  try {
    const documents = ['http://127.0.0.1:3000/secret.pdf', 'http://169.254.169.254/latest.pdf', 'http://0x0a000001/a.docx'].map((url) => ({ url, text: '', page: 'https://site.com/', external: true }));
    const rows = await downloadDocuments(documents, { outputBase, userAgent: 'test' });
    assert.deepEqual(rows.map((r) => [r.status, r.file]), [['blocked', null], ['blocked', null], ['blocked', null]]);
    await assert.rejects(fs.access(path.join(outputBase, 'docs')));
  } finally {
    await fs.rm(outputBase, { recursive: true, force: true });
  }
});
