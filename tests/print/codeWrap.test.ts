/**
 * Long code lines on paper — `print.css` through the cascade the page boots.
 *
 * A code line wider than the 174mm column used to be scrollable in the preview
 * and clipped on paper. `white-space: pre` offers the line breaker no
 * opportunity at all, and a sheet clips whatever leaves its column, so the tail
 * of the line never reached the PDF. `overflow-x: auto` on the `pre` is what
 * made that invisible on screen: the preview could scroll to text the paper
 * dropped, which is the one thing the "the preview *is* the printout" promise
 * forbids.
 *
 * jsdom has no layout engine, so "does it fit" cannot be measured here. What
 * can be pinned is the property that decides it: the element carrying the code
 * text wraps, and no box in the chain is a scrollport that would hide what it
 * cannot fit. The assertions are on the *effective* declarations, resolved by
 * the same cascade the page runs — both stylesheets, in `main.ts`'s import
 * order — against a document built by the real `buildDocument`, so a rule that
 * stops matching the markup fails here rather than on someone's printout.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import type { PrintPayload } from '../../src/shared/types';

import { buildDocument } from '../../src/print/buildDocument';
import { renderSheets } from '../../src/print/renderSheets';

// Import order mirrors `src/print/main.ts`: preview first, print last, because
// equal specificity means the later file wins outright. The code rules live in
// print.css, so a preview rule that re-declared one would answer here exactly
// as it would on the page.
import previewCSS from '../../src/print/preview.css?inline';
import printCSS from '../../src/print/print.css?inline';

/**
 * One line that cannot fit the column: two unbroken runs, plus the spaces and
 * punctuation real code carries. At 11pt monospace the 200-character run alone
 * is several columns wide — the old rules left most of it outside the sheet.
 */
const LONG_LINE = `const ${'x'.repeat(200)} = compute(${'y'.repeat(120)});`;

function payload(content: string): PrintPayload {
  return {
    title: 'Long code',
    byline: null,
    siteName: null,
    content,
    sourceUrl: 'https://example.com/long-code',
    exportedAt: Date.UTC(2026, 11, 1),
  };
}

/** Stylesheets injected for one test, removed again in `afterEach`. */
let injected: HTMLStyleElement[] = [];

function injectCascade(): void {
  for (const css of [previewCSS, printCSS]) {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    injected.push(style);
  }
}

/** The article as the print page builds it, with one long code line in it. */
function mountArticle(): HTMLElement {
  const doc = buildDocument(payload(`<pre><code>${LONG_LINE}</code></pre>`));
  document.body.appendChild(doc);
  return doc;
}

describe('print.css · long code lines', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    injectCascade();
  });

  afterEach(() => {
    for (const style of injected) style.remove();
    injected = [];
    document.body.replaceChildren();
  });

  it('wraps the line, in the measuring copy and on the printed sheet', () => {
    const doc = mountArticle();
    const measured = doc.querySelector<HTMLElement>('.p-code code');
    expect(measured).not.toBeNull();

    // The sheets are clones, not a re-flow: the copy that prints has to carry
    // the same rules, or the preview and the paper would wrap differently.
    const pages = document.createElement('div');
    document.body.appendChild(pages);
    const block = doc.querySelector<HTMLElement>('.p-code');
    expect(block).not.toBeNull();
    renderSheets([{ element: block as HTMLElement, top: 0, height: 300 }], [0], pages, 300);
    const printed = pages.querySelector<HTMLElement>('.p-sheet__content .p-code code');
    expect(printed).not.toBeNull();

    for (const code of [measured as HTMLElement, printed as HTMLElement]) {
      const style = getComputedStyle(code);
      // `pre` keeps every break the author wrote and adds none of its own, so
      // the line ran past the column. `pre-wrap` keeps those breaks and lets
      // the column add the ones it needs; `normal` would collapse indentation.
      expect(style.whiteSpace).toBe('pre-wrap');
      // An identifier is one unbreakable token, so wrapping alone still leaves
      // a line wider than the page. `anywhere` is what splits it.
      expect(style.getPropertyValue('overflow-wrap')).toBe('anywhere');
    }
  });

  it('leaves no horizontal overflow for the sheet to clip', () => {
    const doc = mountArticle();
    const pre = doc.querySelector<HTMLElement>('.p-code pre');
    expect(pre).not.toBeNull();

    // `overflow-x: auto` turned the preview into a scrollport: the screen could
    // scroll to the tail the printed sheet clipped. Any non-visible value has
    // the same effect on paper — a scroll container clips at its scrollport and
    // never paginates — so the assertion is on the whole class. jsdom reports
    // the unset (visible) value as an empty string.
    const overflowX = getComputedStyle(pre as HTMLElement).getPropertyValue('overflow-x');
    expect(['', 'visible']).toContain(overflowX);
  });
});
