/**
 * The extractor must treat a `null` sanitizer result as a failure, not as an
 * empty article.
 *
 * Null means the sanitizer could not prove its output stable (fail closed).
 * Rendering a blank reader with a success status is the silent-loss shape this
 * contract exists to prevent, so the failure surfaces through the extraction
 * error path the reader already knows.
 */

import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/shared/sanitize', () => ({ sanitizeArticleHtml: () => null }));

import { extractContent } from '../src/content/extractor';

const FILLER =
  'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor ' +
  'incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis ' +
  'nostrud exercitation ullamco laboris. ';

describe('extractContent when sanitization cannot stabilize', () => {
  it('reports a sanitization failure instead of an empty article', () => {
    const doc = new DOMParser().parseFromString(
      `<article><h1>Unstable</h1><p>${FILLER.repeat(4)}</p><p>${FILLER.repeat(4)}</p></article>`,
      'text/html'
    );

    const result = extractContent(doc, 'https://example.test/unstable-sanitize');

    expect(result).toEqual({
      success: false,
      error: 'Content could not be sanitized to a stable form',
    });
  });
});
