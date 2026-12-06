import { describe, it, expect } from 'vitest';

import { buildDocument } from '../../src/print/buildDocument';
import { measureDocument, paginate, PAGE_CONTENT_HEIGHT_PX } from '../../src/print/paginate';
import type { PrintPayload } from '../../src/shared/types';

function payload(content: string): PrintPayload {
  return {
    title: 'Figure pages',
    byline: null,
    siteName: null,
    content,
    sourceUrl: 'https://example.com/figure',
    exportedAt: Date.UTC(2026, 11, 6),
  };
}

/** Three capped images and three captions: the shape that used to be one figure. */
function oversizedContent(): string {
  const image = '<img src="https://example.com/a.png" alt="a">';
  const captions = [
    'SHORT_LABEL',
    `LONG_CAPTION_TWO_${'X'.repeat(4000)}`,
    `LONG_CAPTION_THREE_${'Y'.repeat(4000)}`,
  ];
  return `<figure>${image}<figcaption>${captions[0]}</figcaption>${image}<figcaption>${captions[1]}</figcaption>${image}<figcaption>${captions[2]}</figcaption></figure>`;
}

describe('figure multipage normalization', () => {
  it('splits a figure taller than a page into independent image and caption blocks', () => {
    const doc = buildDocument(payload(oversizedContent()));
    const content = doc.querySelector('.p-content') as HTMLElement;
    const children = Array.from(content.children);

    // Three atomic pictures, one per image; no figure can hold a stack of
    // images any more. If a future edit re-packs them, this fails before any
    // reader receives a picture cut across two sheets.
    expect(children.filter((child) => child.tagName === 'FIGURE')).toHaveLength(3);
    for (const figure of children.filter((child) => child.tagName === 'FIGURE')) {
      expect(figure.querySelectorAll('img')).toHaveLength(1);
    }

    // The two long captions are paragraphs, so the paginator may cut between
    // their lines instead of slicing through a line at the page limit.
    const paragraphs = children.filter(
      (child) => child.tagName === 'P' && child.classList.contains('p-caption')
    );
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]?.textContent).toContain('LONG_CAPTION_TWO_');
    expect(paragraphs[1]?.textContent).toContain('LONG_CAPTION_THREE_');
    expect(content.querySelector('figure figcaption')?.textContent).toBe('SHORT_LABEL');
  });

  it('conserves every character when it splits the figure', () => {
    const source = oversizedContent();
    const doc = buildDocument(payload(source));
    const content = doc.querySelector('.p-content') as HTMLElement;
    const expected = Array.from(
      new DOMParser().parseFromString(source, 'text/html').body.querySelectorAll('figcaption')
    )
      .map((caption) => caption.textContent ?? '')
      .join('');
    const actual = Array.from(content.querySelectorAll('figcaption, p.p-caption'))
      .map((caption) => caption.textContent ?? '')
      .join('');

    // Moving nodes, not copying them, keeps the caption text exactly once.
    // A duplicate here would print the caption twice; a loss would show half
    // a sentence and look like the article's own text.
    expect(actual).toBe(expected);
  });

  it('never leaves a page start inside an image figure in a layout-less test', () => {
    const doc = buildDocument(payload(oversizedContent()));
    const article = doc;
    const content = doc.querySelector('.p-content') as HTMLElement;

    // jsdom has no layout engine, so no candidate can be read from a real
    // Range here. This test supplies the geometry the stylesheet guarantees:
    // each figure holds one image capped at 150mm, while a caption paragraph
    // is splittable between lines. The assertion is about the DOM handed to
    // the paginator, not about a guessed rendered height.
    const images = Array.from(content.querySelectorAll('figure img'));
    expect(images).toHaveLength(3);
    for (const figure of content.querySelectorAll('figure')) {
      expect(figure.querySelectorAll('img')).toHaveLength(1);
    }

    // With those structural facts, a synthetic layout that would have cut
    // the old 2185px figure now has breakable candidates inside the caption.
    // Feed that layout to the real paginator and check its page starts.
    // Every block top is a legal break, as measured by measureDocument for a
    // normal flow (HTMLTableElement rows and headings aside). The old figure
    // had no candidate inside it; now each image figure is shorter than a page
    // and the next block top is available to move it whole onto a new page.
    const pictureHeight = 150 * (96 / 25.4);
    const layout = [
      { top: 0, height: pictureHeight, picture: true },
      { top: pictureHeight, height: 800, picture: false },
      { top: pictureHeight + 800, height: pictureHeight, picture: true },
      { top: 2 * pictureHeight + 800, height: 1000, picture: false },
      { top: 2 * pictureHeight + 1800, height: pictureHeight, picture: true },
      { top: 3 * pictureHeight + 1800, height: 1000, picture: false },
    ];
    const candidates = layout.map((block) => ({ offset: block.top, breakable: true }));
    const totalHeight = 3 * pictureHeight + 2800;
    const starts = paginate(candidates, PAGE_CONTENT_HEIGHT_PX, totalHeight);

    // Every interior page start must coincide with a run of prose, never fall
    // inside [figure.top, figure.top + figure.height). If it did, the sheet
    // would clip through the picture on both sides of the boundary.
    for (const start of starts.slice(1)) {
      const insideFigure = layout.some(
        (block) => block.picture && start > block.top && start < block.top + block.height
      );
      expect(insideFigure, `page start ${start} cuts a picture`).toBe(false);
    }

    // Measure still degrades honestly in jsdom; the normalization must not
    // have introduced a layout dependency into the builder.
    // Attach the detached document so jsdom's empty geometry can be read.
    document.body.replaceChildren(article);
    expect(measureDocument(article).height).toBe(0);
  });
});
