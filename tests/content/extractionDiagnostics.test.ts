/**
 * Behavioral tests for the opt-in extraction readings.
 *
 * The module is read-only and off by default; these tests pin the switch
 * semantics, the tag-diff readings, and the report text. They never drive
 * `extractContent` itself — tests/extractor.test.ts covers the switch there.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXTRACTION_DEBUG_KEY,
  describeArticleContainer,
  formatExtractionDiagnostics,
  isExtractionDebugEnabled,
  readExtractionDebugFlag,
  reportExtractionDiagnostics,
  summarizeRemovedTags,
} from '../../src/content/extractionDiagnostics';

const RAW_HTML =
  '<div id="readability-page-1" class="page">' +
  '<section id="main"><p>Keep me.</p></section>' +
  '<form><p>Form body text that is long enough to truncate.</p></form>' +
  '<noscript><p>No script body.</p></noscript>' +
  '<script>var dropped = 1;</script>' +
  '</div>';

const CLEAN_HTML =
  '<div id="readability-page-1" class="page"><section id="main"><p>Keep me.</p></section></div>';

describe('isExtractionDebugEnabled', () => {
  it('enables only on the exact value "1"', () => {
    expect(isExtractionDebugEnabled({ getItem: () => '1' })).toBe(true);
    expect(isExtractionDebugEnabled({ getItem: () => '0' })).toBe(false);
    expect(isExtractionDebugEnabled({ getItem: () => null })).toBe(false);
  });

  it('treats absent or throwing storage as off', () => {
    expect(isExtractionDebugEnabled(null)).toBe(false);
    expect(isExtractionDebugEnabled(undefined)).toBe(false);
    expect(
      isExtractionDebugEnabled({
        getItem: () => {
          throw new Error('blocked');
        },
      })
    ).toBe(false);
  });
});

describe('readExtractionDebugFlag', () => {
  afterEach(() => {
    localStorage.removeItem(EXTRACTION_DEBUG_KEY);
  });

  it('reads the page localStorage switch', () => {
    expect(readExtractionDebugFlag()).toBe(false);
    localStorage.setItem(EXTRACTION_DEBUG_KEY, '1');
    expect(readExtractionDebugFlag()).toBe(true);
    localStorage.removeItem(EXTRACTION_DEBUG_KEY);
    expect(readExtractionDebugFlag()).toBe(false);
  });

  it('returns false when localStorage is not defined at all', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: undefined });

    try {
      expect(readExtractionDebugFlag()).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    }
  });

  it('returns false when reading localStorage itself throws', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('storage disabled');
      },
    });

    try {
      expect(readExtractionDebugFlag()).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    }
  });
});

describe('summarizeRemovedTags', () => {
  it('counts removed tags and keeps a 30-character sample', () => {
    const summary = summarizeRemovedTags(RAW_HTML, CLEAN_HTML);
    const byTag = new Map(summary.map((entry) => [entry.tag, entry]));

    expect(byTag.get('FORM')?.removed).toBe(1);
    expect(byTag.get('NOSCRIPT')?.removed).toBe(1);
    expect(byTag.get('SCRIPT')?.removed).toBe(1);
    expect(byTag.get('SECTION')).toBeUndefined();
    expect(byTag.get('FORM')?.sample.length).toBeLessThanOrEqual(30);
    expect(byTag.get('FORM')?.sample.startsWith('Form body text')).toBe(true);
  });

  it('keeps an empty sample when the removed element has no text', () => {
    const summary = summarizeRemovedTags('<div><form></form></div>', '<div></div>');
    expect(summary).toEqual([{ tag: 'FORM', removed: 1, sample: '' }]);
  });

  it('returns an empty list when nothing was removed', () => {
    expect(summarizeRemovedTags(CLEAN_HTML, CLEAN_HTML)).toEqual([]);
    expect(summarizeRemovedTags('', '')).toEqual([]);
  });
});

describe('describeArticleContainer', () => {
  it('names the wrapper and its direct children', () => {
    const shape = describeArticleContainer(RAW_HTML);
    expect(shape.root).toBe('div#readability-page-1.page');
    expect(shape.children).toEqual(['section#main', 'form', 'noscript', 'script']);
  });

  it('caps the class list and handles a body with no elements', () => {
    expect(describeArticleContainer('<div class="a b c d e"></div>').root).toBe('div.a.b.c');
    // SVG's className is an SVGAnimatedString, not a string.
    expect(describeArticleContainer('<svg class="icon"></svg>').root).toBe('svg');
    expect(describeArticleContainer('plain text only')).toEqual({
      root: '(empty)',
      children: [],
    });
  });

  it('copes with empty output', () => {
    expect(describeArticleContainer('')).toEqual({ root: '(empty)', children: [] });
    expect(describeArticleContainer('<div></div>')).toEqual({ root: 'div', children: [] });
  });
});

describe('formatExtractionDiagnostics', () => {
  const input = {
    url: 'https://example.com/article',
    rawHtml: RAW_HTML,
    cleanHtml: CLEAN_HTML,
    articleText: 'Keep me.',
  };

  it('reports container shape, lengths, and removed tags', () => {
    const report = formatExtractionDiagnostics(input);

    expect(report).toContain('URL: https://example.com/article');
    expect(report).toContain('Readability 输出根：<div#readability-page-1.page>');
    expect(report).toContain('article.textContent：8 字符');
    expect(report).toContain('sanitize 前文本：');
    expect(report).toContain('/ 后：');
    expect(report).toContain('FORM×1');
    expect(report).toContain('NOSCRIPT×1');
  });

  it('says so when nothing was removed', () => {
    const report = formatExtractionDiagnostics({
      url: 'https://example.com/clean',
      rawHtml: CLEAN_HTML,
      cleanHtml: CLEAN_HTML,
      articleText: 'Keep me.',
    });
    expect(report).toContain('被删标签：无');
  });

  it('handles empty input and a body with no elements', () => {
    const empty = formatExtractionDiagnostics({
      url: '',
      rawHtml: '',
      cleanHtml: '',
      articleText: '',
    });
    expect(empty).toContain('URL: (unknown)');
    expect(empty).toContain('<(empty)>');
    expect(empty).toContain('Readability 顶层块：(none)');
    expect(empty).toContain('sanitize 前文本：0 字符 / 后：0 字符 / 丢弃：0 字符');

    const textOnly = formatExtractionDiagnostics({
      url: 'https://example.com/text',
      rawHtml: 'plain text only',
      cleanHtml: 'plain text only',
      articleText: 'plain text only',
    });
    expect(textOnly).toContain('<(empty)>');

    const emptyRemoved = formatExtractionDiagnostics({
      url: 'https://example.com/empty-form',
      rawHtml: '<div><form></form></div>',
      cleanHtml: '<div></div>',
      articleText: '',
    });
    expect(emptyRemoved).toContain('FORM×1');
    expect(emptyRemoved).not.toContain('FORM×1（');
  });
});

describe('reportExtractionDiagnostics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes one console.info report', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    reportExtractionDiagnostics({
      url: 'https://example.com/article',
      rawHtml: RAW_HTML,
      cleanHtml: CLEAN_HTML,
      articleText: 'Keep me.',
    });

    expect(info).toHaveBeenCalledTimes(1);
    expect(String(info.mock.calls[0][0])).toContain('[Reader][diag]');
  });
});
