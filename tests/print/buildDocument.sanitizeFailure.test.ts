/**
 * Print-side handling of a `null` sanitizer result.
 *
 * Export normally runs only on content the extractor already stabilized, so
 * this is a defensive branch. It must still fail closed: render no body and
 * leave a marker, never fall back to the unverified string.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../src/shared/sanitize', () => ({ sanitizeArticleHtml: () => null }));

import { buildDocument } from '../../src/print/buildDocument';
import type { PrintPayload } from '../../src/shared/types';

function payload(): PrintPayload {
  return {
    title: '测试文章',
    byline: null,
    siteName: null,
    content: '<p>正文</p>',
    sourceUrl: 'https://example.com/post/1',
    exportedAt: Date.UTC(2026, 8, 29),
  };
}

describe('buildDocument when sanitization cannot stabilize', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders an empty article marked data-sanitize-failed', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const doc = buildDocument(payload());
    const article = doc.querySelector('.p-content');

    expect(article).not.toBeNull();
    expect(article?.hasAttribute('data-sanitize-failed')).toBe(true);
    expect(article?.childNodes.length).toBe(0);
    expect(warn).toHaveBeenCalledWith(
      '[Reader] Print content could not be sanitized to a stable form'
    );
  });
});
