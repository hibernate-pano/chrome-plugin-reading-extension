import { describe, it, expect } from 'vitest';

import { buildDocument, normalizeImageFigures } from '../../src/print/buildDocument';
import { measureDocument, paginate, PAGE_CONTENT_HEIGHT_PX } from '../../src/print/paginate';
import { sanitizeArticleHtml } from '../../src/shared/sanitize';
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

// Character conservation alone is not content conservation: <video>, <audio>,
// <canvas>, <hr>, <img> and <picture> carry no text. Any test that moves or
// rebuilds DOM must also count elements.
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

  it('leaves a figure that carries prose between its pictures untouched', () => {
    const doc = buildDocument(
      payload(
        '<figure>' +
          '<img src="https://example.com/a.png" alt="one">' +
          '<p>中间的说明</p>' +
          '<img src="https://example.com/b.png" alt="two">' +
          '<figcaption>短图注</figcaption>' +
          '</figure>'
      )
    );

    const figures = doc.querySelectorAll('.p-content figure');
    // Pulling the pictures out would move the prose from between them to
    // after both, which silently reorders what the reader saw. The figure
    // must stay one block — even though it holds two images.
    expect(figures).toHaveLength(1);
    const figure = figures[0] as HTMLElement;
    expect(Array.from(figure.children).map((child) => child.tagName)).toEqual([
      'IMG',
      'P',
      'IMG',
      'FIGCAPTION',
    ]);
    expect(figure.querySelectorAll('img')).toHaveLength(2);
    expect(doc.querySelector('.p-content > p.p-caption')).toBeNull();
  });

  it('keeps a link around its picture when it splits a figure', () => {
    const doc = buildDocument(
      payload(
        '<figure>' +
          '<a href="https://example.com/one"><img src="https://example.com/a.png" alt="one"></a>' +
          '<a href="https://example.com/two"><img src="https://example.com/b.png" alt="two"></a>' +
          `<figcaption>${'LONG_CAPTION_' + 'Z'.repeat(4000)}</figcaption>` +
          '</figure>'
      )
    );

    const figures = Array.from(doc.querySelectorAll('.p-content figure'));
    expect(figures).toHaveLength(2);
    for (const figure of figures) {
      // A picture wrapped in a link keeps its wrapper: splitting to a bare
      // <figure><img> would drop the link the reader could click on screen.
      expect(figure.firstElementChild?.tagName).toBe('A');
      expect(figure.querySelector('a > img')).not.toBeNull();
    }
    expect(figures[0]?.querySelector('a')?.getAttribute('href')).toBe('https://example.com/one');
    expect(figures[1]?.querySelector('a')?.getAttribute('href')).toBe('https://example.com/two');
  });

  it('keeps a 160-character caption inline and promotes a 161-character one', () => {
    const atLimit = buildDocument(
      payload(`<figure><img src="https://example.com/a.png"><figcaption>${'L'.repeat(160)}</figcaption></figure>`)
    );
    // A label stays with its picture. If this fails, short captions become
    // paragraphs and can drift away from the image they describe.
    expect(atLimit.querySelector('.p-content figure figcaption')?.textContent).toHaveLength(160);
    expect(atLimit.querySelector('.p-content p.p-caption')).toBeNull();

    const overLimit = buildDocument(
      payload(`<figure><img src="https://example.com/a.png"><figcaption>${'M'.repeat(161)}</figcaption></figure>`)
    );
    // One character over the structural bound makes the caption breakable
    // prose: the picture stays whole, the caption may continue on the next
    // page, and the text is still present exactly once.
    expect(overLimit.querySelector('.p-content figure figcaption')).toBeNull();
    expect(overLimit.querySelector('.p-content p.p-caption')?.textContent).toHaveLength(161);
  });

  it('splits a figure whose pictures are separated only by whitespace', () => {
    const doc = buildDocument(
      payload(
        '<figure>\n' +
          '  <img src="https://example.com/a.png" alt="one">\n' +
          '  <img src="https://example.com/b.png" alt="two">\n' +
          '  <figcaption>短图注</figcaption>\n' +
          '</figure>'
      )
    );

    // Whitespace is not prose. Treating the layout newlines as article text
    // would leave every real-world figure unsplit and return the cut bug.
    expect(doc.querySelectorAll('.p-content figure')).toHaveLength(2);
    expect(doc.querySelectorAll('.p-content figure img')).toHaveLength(2);
  });

  // This assertion was red on 0672f51 (a <br> wrapped in .p-figure); the red
  // output is quoted in PR #21. Keep this line when the test is edited.
  it('keeps inline line breaks out of figure styling when it splits', () => {
    const doc = buildDocument(
      payload(
        '<figure>' +
          '<img src="https://example.com/a.png" alt="a">' +
          '<br>' +
          '<img src="https://example.com/b.png" alt="b">' +
          '<wbr>' +
          '</figure>'
      )
    );
    const content = doc.querySelector('.p-content') as HTMLElement;

    // Two pictures, so the figure is split. The line breaks must stay in the
    // article flow, not inside a .p-figure: that class carries 1.4em margins,
    // centring and break-inside: avoid, which would turn a line break into a
    // wrongly spaced, unbreakable block. The class/child check is the style
    // assertion available without loading print.css in jsdom.
    expect(content.querySelectorAll('.p-figure')).toHaveLength(2);
    for (const tag of ['BR', 'WBR']) {
      const element = content.querySelector(tag.toLowerCase()) as HTMLElement;
      expect(element).not.toBeNull();
      expect(element.parentElement?.classList.contains('p-figure')).toBe(false);
      expect(element.parentElement?.className).toBe('p-content');
      expect(element.parentElement?.getAttribute('style')).toBeNull();
    }
  });

  it('keeps an svg whole if the sanitizer ever allows it again', () => {
    // The shared sanitizer drops <svg> today, so buildDocument never sees one.
    // Exercise normalizeImageFigures directly to prove the split itself would
    // carry a top-level svg instead of dropping it with the replaced figure.
    const content = document.createElement('div');
    content.innerHTML =
      '<figure>' +
      '<img src="https://example.com/a.png" alt="a">' +
      '<img src="https://example.com/b.png" alt="b">' +
      '<svg width="10" height="10"><rect width="10" height="10"></rect></svg>' +
      '</figure>';
    normalizeImageFigures(content);

    const svg = content.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.parentElement?.tagName).toBe('DIV');
    expect(svg?.parentElement?.classList.contains('p-figure')).toBe(true);

    // And record the upstream behavior that currently hides this path.
    const doc = buildDocument(
      payload(
        '<figure><img src="https://example.com/a.png"><img src="https://example.com/b.png"><svg></svg></figure>'
      )
    );
    expect(doc.querySelectorAll('svg')).toHaveLength(0);
  });

  it('treats a wrapper with a line break as more than a picture unit', () => {
    const doc = buildDocument(
      payload(
        '<figure>' +
          '<div><img src="https://example.com/a.png"><br></div>' +
          '<img src="https://example.com/b.png">' +
          '</figure>'
      )
    );
    const content = doc.querySelector('.p-content') as HTMLElement;

    // If hasRenderedNonImageImage ignored INLINE tags, the div would be
    // adopted whole and the <br> would inherit .p-figure styling. The wrapper
    // must be descended into, leaving the break in the flow.
    expect(content.querySelectorAll('.p-figure')).toHaveLength(2);
    expect(content.querySelector('br')?.parentElement?.className).toBe('p-content');
  });

  it('keeps a br before a short caption from re-attaching it to the picture', () => {
    const doc = buildDocument(
      payload(
        '<figure>' +
          '<img src="https://example.com/a.png" alt="a">' +
          '<br>' +
          '<figcaption>cap</figcaption>' +
          '<img src="https://example.com/b.png" alt="b">' +
          '</figure>'
      )
    );
    const content = doc.querySelector('.p-content') as HTMLElement;

    // The break separates the picture from the caption. Moving the caption
    // back into the first figure would jump it over the br and change order;
    // keeping it as a paragraph preserves the reader's sequence.
    expect(Array.from(content.children).map((child) => child.tagName)).toEqual([
      'FIGURE',
      'BR',
      'P',
      'FIGURE',
    ]);
    expect(content.querySelector('p.p-caption')?.textContent).toBe('cap');
  });

  it('pins the known nested-figure limitation inside a one-picture wrapper', () => {
    const doc = buildDocument(
      payload(
        '<figure>' +
          '<div><figure><img src="https://example.com/a.png" alt="a"></figure></div>' +
          '<img src="https://example.com/b.png" alt="b">' +
          '<img src="https://example.com/c.png" alt="c">' +
          '</figure>'
      )
    );
    const content = doc.querySelector('.p-content') as HTMLElement;

    // Known limitation, documented on normalizeImageFigures: a single-picture
    // wrapper is adopted whole, so a nested figure inside it is not flattened.
    // The output is the three blocks quoted in that comment.
    const parts = Array.from(content.children).filter((child) =>
      child.classList.contains('p-figure')
    );
    expect(parts).toHaveLength(3);
    expect(parts[0]?.firstElementChild?.tagName).toBe('DIV');
    expect(parts[0]?.querySelector('div figure img')?.getAttribute('alt')).toBe('a');
    expect(parts[1]?.querySelector('img')?.getAttribute('alt')).toBe('b');
    expect(parts[2]?.querySelector('img')?.getAttribute('alt')).toBe('c');
  });

  it('flattens a nested figure instead of leaving a figure inside one', () => {
    const doc = buildDocument(
      payload(
        '<figure>' +
          '<figure><img src="https://example.com/a.png" alt="a"><figcaption>' +
          `${'NESTED_LONG_' + 'N'.repeat(400)}` +
          '</figcaption></figure>' +
          '<figcaption>外层图注</figcaption>' +
          '</figure>'
      )
    );

    const content = doc.querySelector('.p-content') as HTMLElement;
    // A nested <figure> is invalid HTML and would be a second atomic block.
    // The outer split owns the inner content; both captions must survive.
    expect(content.querySelectorAll('figure figure')).toHaveLength(0);
    expect(content.querySelectorAll('img')).toHaveLength(1);
    expect(content.textContent).toContain('NESTED_LONG_');
    expect(content.textContent).toContain('外层图注');
  });

  it('keeps non-picture rendered nodes outside, inside one-image and multi-image figures', () => {
    const video = '<video src="https://example.com/v.mp4"></video>';

    const outside = buildDocument(payload(`<p>正文</p>${video}<p>结尾</p>`));
    expect(outside.querySelectorAll('video')).toHaveLength(1);

    // A one-image figure is not split, so its video must ride along unchanged.
    const single = buildDocument(
      payload(
        `<p>正文</p><figure><img src="https://example.com/a.png">${video}<figcaption>短</figcaption></figure><p>结尾</p>`
      )
    );
    expect(single.querySelectorAll('video')).toHaveLength(1);

    // A multi-image figure is split; the video must become a block of its own
    // rather than disappear with the replaced figure.
    const multi = buildDocument(
      payload(
        `<p>正文</p><figure><img src="https://example.com/a.png"><img src="https://example.com/b.png">${video}<figcaption>短</figcaption></figure><p>结尾</p>`
      )
    );
    expect(multi.querySelectorAll('video')).toHaveLength(1);
  });

  // This assertion was red on 47e6c74 (video count 0 vs 1); the red output is
  // quoted in PR #21. Keep this line when the test is edited.
  it('conserves rendered elements, not just characters, when it splits a figure', () => {
    // No prose between the pictures, or the figure is left alone and this
    // test never reaches the split.
    const source =
      '<figure>' +
      '<img src="https://example.com/a.png" alt="one">' +
      '<video src="https://example.com/v.mp4"></video>' +
      '<audio src="https://example.com/a.mp3"></audio>' +
      '<canvas></canvas>' +
      '<hr>' +
      '<table><tr><td></td></tr></table>' +
      '<picture><img src="https://example.com/b.png" alt="two"></picture>' +
      '<iframe src="https://example.com/frame"></iframe>' +
      '<figcaption>短图注</figcaption>' +
      '</figure>';
    const doc = buildDocument(payload(source));
    const content = doc.querySelector('.p-content') as HTMLElement;

    // Compare against buildDocument's own input, not the raw payload: the
    // shared sanitizer runs first, and an element it already removed cannot be
    // charged to the figure split.
    const sanitized = sanitizeArticleHtml(source) as string;
    const input = new DOMParser().parseFromString(sanitized, 'text/html').body;

    // Text-only conservation cannot see a video, a canvas or a rule: they have
    // no text. Use an explicit list so a new rendered element has to be
    // considered here rather than silently slipping past a "not img/figcaption"
    // filter.
    const CONSERVED_TAGS = ['img', 'video', 'audio', 'canvas', 'picture', 'iframe', 'hr', 'table'];
    // A loop over an empty list would pass silently; pin the list size.
    expect(CONSERVED_TAGS.length).toBe(8);
    for (const tag of CONSERVED_TAGS) {
      expect(content.querySelectorAll(tag), tag).toHaveLength(input.querySelectorAll(tag).length);
    }

    const tags = Array.from(
      content.querySelectorAll('img, video, audio, canvas, picture, iframe, hr, table')
    ).map((element) => element.tagName);
    expect(tags).toEqual([
      'IMG',
      'VIDEO',
      'AUDIO',
      'CANVAS',
      'HR',
      'TABLE',
      'PICTURE',
      'IMG',
    ]);
    expect(input.querySelectorAll('iframe')).toHaveLength(0);
  });

  it('keeps rendered nodes nested in a wrapper next to a picture', () => {
    const doc = buildDocument(
      payload(
        '<figure>' +
          '<img src="https://example.com/a.png" alt="a">' +
          '<div><img src="https://example.com/b.png" alt="b"><video src="https://example.com/v1.mp4"></video></div>' +
          '<div><video src="https://example.com/v2.mp4"></video></div>' +
          '<figcaption>短图注</figcaption>' +
          '</figure>'
      )
    );
    const content = doc.querySelector('.p-content') as HTMLElement;

    // A wrapper that holds one picture and a video is not a picture-only unit:
    // the split has to descend through it, emit the picture and the video in
    // order, and keep the caption. The second wrapper has no picture at all.
    expect(Array.from(content.querySelectorAll('img, video')).map((e) => e.tagName)).toEqual([
      'IMG',
      'IMG',
      'VIDEO',
      'VIDEO',
    ]);
    expect(content.querySelectorAll('video')).toHaveLength(2);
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
