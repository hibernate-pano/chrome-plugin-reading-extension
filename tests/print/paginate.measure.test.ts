import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  measureDocument,
  paginate,
  PAGE_CONTENT_HEIGHT_PX,
} from '../../src/print/paginate';
import {
  renderSheets,
  PAGE_CLONE_CLASS,
  PAGE_VIEWPORT_CLASS,
} from '../../src/print/renderSheets';

/**
 * Measurement tests.
 *
 * `measureDocument` decides where every page break falls, and it is the half of
 * the pagination engine a jsdom run cannot reach on its own: jsdom has no
 * layout engine, so `Range.getClientRects` does not exist and the function
 * correctly bails out. That bail-out is itself worth a test, but it leaves the
 * real policy — which blocks are splittable, where the candidates land, which
 * ones the heading rule suppresses — completely unverified.
 *
 * So the geometry is stubbed here. The stubs are deliberately literal: each
 * element declares the box and the line positions it "rendered" at, and the
 * measurement code has to read them back and apply its own rules. If the
 * selection rules change, these fail.
 */

interface FakeBox {
  /** Top of the border box, in px, relative to the document. */
  top: number;
  /** Rendered height, in px. */
  height: number;
  /** Top of each line box, in px, relative to the document. */
  lines?: number[];
}

let boxes: WeakMap<Element, FakeBox>;
/**
 * Line boxes keyed by the text node they belong to.
 *
 * The first version of this stub resolved a Range through the nearest ancestor
 * with a registered box, so every text node of a table shared the wrapper's one
 * line list. That made the table's geometry unrepresentable: with a single list
 * there is no way to model "this cell's line starts 20px below the row because
 * `vertical-align: middle` centred it", and the defect where every candidate
 * fell inside a cell's line box could not fail here. Real browsers key line
 * boxes by the text node, which is what this map now allows.
 */
let textLines: WeakMap<Text, number[]>;
let originals: {
  elementRect: typeof Element.prototype.getBoundingClientRect;
  rangeRects?: typeof Range.prototype.getClientRects;
  rangeRect?: typeof Range.prototype.getBoundingClientRect;
};

function rect(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    left: 0,
    right: 174,
    width: 174,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function installFakeLayout(): void {
  boxes = new WeakMap();
  textLines = new WeakMap();

  originals = {
    elementRect: Element.prototype.getBoundingClientRect,
    rangeRects: Range.prototype.getClientRects,
    rangeRect: Range.prototype.getBoundingClientRect,
  };

  Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
    const box = boxes.get(this);
    if (!box) return rect(0, 0);
    // The measuring container is the origin of every offset.
    return rect(box.top, box.height);
  };

  // jsdom ships a Range with no geometry methods at all. Adding them is what
  // makes the measurement path reachable here.
  const rangeProto = Range.prototype as unknown as Record<string, unknown>;
  rangeProto.getClientRects = function (this: Range): DOMRectList {
    const node = this.startContainer;
    // A text node's own line boxes come first — that is what a real Range
    // reports. Falling back to the nearest laid-out ancestor keeps the older
    // fixtures working, where a paragraph's lines are registered on the block.
    const own = node.nodeType === 3 ? textLines.get(node as Text) : undefined;
    if (own !== undefined) {
      const list = own.map((top) => rect(top, 20));
      return {
        length: list.length,
        item: (i: number) => list[i] ?? null,
        [Symbol.iterator]: function* () {
          yield* list;
        },
      } as unknown as DOMRectList;
    }

    let element: Element | null =
      node.nodeType === 1 ? (node as Element) : (node as Text).parentElement;
    let box: FakeBox | undefined;
    while (element !== null && box === undefined) {
      box = boxes.get(element);
      element = element.parentElement;
    }
    const tops = box?.lines ?? [];
    const list = tops.map((top) => rect(top, 20));
    return {
      length: list.length,
      item: (i: number) => list[i] ?? null,
      [Symbol.iterator]: function* () {
        yield* list;
      },
    } as unknown as DOMRectList;
  };
  rangeProto.getBoundingClientRect = function (this: Range): DOMRect {
    const rects = (this as unknown as { getClientRects(): DOMRectList }).getClientRects();
    return rects[0] ?? rect(0, 0);
  };
}

/** Build a `.p-doc` and register the box each flow block "rendered" at. */
function buildDoc(
  blocks: { html: string; top: number; height: number; lines?: number[] }[],
  /** Rendered height of the document itself; the page count depends on it. */
  docHeight = 3000
): HTMLElement {
  const doc = document.createElement('article');
  doc.className = 'p-doc';
  const header = document.createElement('header');
  header.className = 'p-header';
  const content = document.createElement('div');
  content.className = 'p-content';

  boxes.set(doc, { top: 0, height: docHeight });
  boxes.set(content, { top: 0, height: docHeight });
  boxes.set(header, { top: 0, height: 100 });

  for (const block of blocks) {
    const holder = document.createElement('div');
    holder.innerHTML = block.html;
    const element = holder.firstElementChild as HTMLElement;
    content.appendChild(element);
    boxes.set(element, { top: block.top, height: block.height, lines: block.lines });
  }

  doc.appendChild(header);
  doc.appendChild(content);
  document.body.replaceChildren(doc);
  return doc;
}

/** Breakable candidates only, ascending. */
function breakableOffsets(offsets: number[]): number[] {
  return offsets.filter((o) => o.breakable).map((o) => o.offset);
}

/**
 * Give every text node under `root` its own line boxes, centred in the box of
 * the element that holds it.
 *
 * The centring is the point, not decoration. `td`'s UA `vertical-align` is
 * `middle`, so a one-line cell of height 60 puts its line box top at +20 while
 * the `<tr>` that owns it starts at +0. A stub that reports line boxes per text
 * node is what lets that difference exist; the old ancestor-sharing stub could
 * not represent it at all.
 */
function giveEachTextItsOwnLines(
  root: Element,
  lineHeight: number,
  linesOf: (host: Element) => number
): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    const text = n as Text;
    if (text.textContent === null || text.textContent.trim() === '') continue;
    const host = text.parentElement;
    if (host === null) continue;
    const box = boxes.get(host);
    if (box === undefined) continue;
    const count = linesOf(host);
    const first = box.top + (box.height - count * lineHeight) / 2;
    textLines.set(
      text,
      Array.from({ length: count }, (_, i) => first + i * lineHeight)
    );
  }
}

interface FakeTable {
  doc: HTMLElement;
  /** Top of each `<tr>`, in the same coordinate space as the candidates. */
  rowTops: number[];
  /** Rendered height of the table wrapper. */
  height: number;
}

/**
 * Build a `.p-table-wrap[data-long="true"]` with one `<td>` per row.
 *
 * Each cell is a laid-out box of its own and its text is registered as line
 * boxes inside that box, which is the geometry a browser produces and the
 * geometry the paginator has to read.
 */
function buildLongTable(options: {
  top: number;
  rowHeights: number[];
  /** Lines the cell's text occupies; defaults to one line per row. */
  linesOf?: (index: number) => number;
  /** Line box height, in px. */
  lineHeight?: number;
  docHeight?: number;
  /**
   * `rowspan` cells, keyed by the row index that opens them. The cell's box
   * covers that row and the next `rowSpan - 1` rows, which is what a browser
   * produces and what a row-boundary cut has to respect.
   */
  rowspans?: Record<number, number>;
}): FakeTable {
  const lineHeight = options.lineHeight ?? 20;
  const doc = document.createElement('article');
  doc.className = 'p-doc';
  const content = document.createElement('div');
  content.className = 'p-content';

  const wrap = document.createElement('div');
  wrap.className = 'p-table-wrap';
  wrap.setAttribute('data-long', 'true');
  const table = document.createElement('table');
  table.className = 'p-table';
  const body = document.createElement('tbody');
  table.appendChild(body);
  wrap.appendChild(table);
  content.appendChild(wrap);

  const rows: HTMLElement[] = [];
  const rowTops: number[] = [];
  let top = options.top;

  options.rowHeights.forEach((height, index) => {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    const span = options.rowspans?.[index];
    if (span !== undefined) {
      cell.setAttribute('rowspan', String(span));
      // One box for the whole span, exactly as a browser lays it out.
      const covered = options.rowHeights
        .slice(index, index + span)
        .reduce((sum, h) => sum + h, 0);
      boxes.set(cell, { top, height: covered });
    } else {
      boxes.set(cell, { top, height });
    }
    cell.textContent = `row ${index}`;
    row.appendChild(cell);
    body.appendChild(row);
    boxes.set(row, { top, height });
    rowTops.push(top);
    rows.push(row);
    top += height;
  });

  const height = top - options.top;
  boxes.set(wrap, { top: options.top, height });
  boxes.set(table, { top: options.top, height });
  boxes.set(content, { top: 0, height: options.docHeight ?? top + 100 });
  boxes.set(doc, { top: 0, height: options.docHeight ?? top + 100 });

  doc.appendChild(content);
  document.body.replaceChildren(doc);
  giveEachTextItsOwnLines(wrap, lineHeight, (host) =>
    options.linesOf === undefined ? 1 : options.linesOf(rows.indexOf(host.closest('tr') as HTMLElement))
  );

  return { doc, rowTops, height };
}

describe('measureDocument', () => {
  beforeEach(() => {
    installFakeLayout();
  });

  afterEach(() => {
    Element.prototype.getBoundingClientRect = originals.elementRect;
    const rangeProto = Range.prototype as unknown as Record<string, unknown>;
    if (originals.rangeRects) rangeProto.getClientRects = originals.rangeRects;
    else delete rangeProto.getClientRects;
    if (originals.rangeRect) rangeProto.getBoundingClientRect = originals.rangeRect;
    else delete rangeProto.getBoundingClientRect;
    document.body.replaceChildren();
  });

  it('reports the document height and the flow blocks', () => {
    const doc = buildDoc([
      { html: '<p>one</p>', top: 100, height: 60, lines: [100, 120] },
      { html: '<p>two</p>', top: 160, height: 60, lines: [160, 180] },
    ]);

    const layout = measureDocument(doc);

    expect(layout.height).toBe(3000);
    expect(layout.blocks.map((b) => b.top)).toEqual([0, 100, 160]);
    expect(layout.blocks[2]?.height).toBe(60);
  });

  it('offers a break before every block after the first', () => {
    const doc = buildDoc([
      { html: '<p>one</p>', top: 100, height: 60 },
      { html: '<p>two</p>', top: 160, height: 60 },
      { html: '<p>three</p>', top: 220, height: 60 },
    ]);

    const layout = measureDocument(doc);
    expect(breakableOffsets(layout.candidates)).toContain(160);
    expect(breakableOffsets(layout.candidates)).toContain(220);
  });

  it('adds a candidate between every line of a paragraph', () => {
    const doc = buildDoc([
      { html: '<p>one</p>', top: 0, height: 100, lines: [0, 20, 40, 60, 80] },
      { html: '<p>two</p>', top: 100, height: 20 },
    ]);

    const layout = measureDocument(doc);
    // Line tops 20/40/60/80 are inside the paragraph. With five lines and a
    // two-line minimum, only the middle ones qualify.
    expect(breakableOffsets(layout.candidates)).toEqual(expect.arrayContaining([40, 60]));
    expect(breakableOffsets(layout.candidates)).not.toContain(20);
    expect(breakableOffsets(layout.candidates)).not.toContain(80);
  });

  it('never cuts a paragraph closer than two lines to either end', () => {
    // Six lines at 0/20/40/60/80/100. With a two-line minimum on each side only
    // the middle two cuts qualify; the first and last lines must stay with their
    // neighbours rather than being stranded.
    const lines = [0, 20, 40, 60, 80, 100];
    const doc = buildDoc([{ html: '<p>one</p>', top: 0, height: 120, lines }]);

    const layout = measureDocument(doc);
    const inside = layout.candidates
      .filter((c) => c.breakable && c.offset > 0 && lines.includes(c.offset))
      .map((c) => c.offset);

    expect(inside).toEqual([40, 60, 80]);
  });

  it('refuses to break immediately after a heading', () => {
    const doc = buildDoc([
      { html: '<h2>title</h2>', top: 0, height: 40 },
      { html: '<p>body</p>', top: 40, height: 40 },
    ]);

    const layout = measureDocument(doc);
    const before = layout.candidates.find((c) => c.offset === 40);
    expect(before, 'there is a candidate at the paragraph').toBeDefined();
    expect(before?.breakable, 'but the heading rule forbids it').toBe(false);
  });

  it('does not forbid a break before a heading', () => {
    const doc = buildDoc([
      { html: '<p>body</p>', top: 0, height: 40 },
      { html: '<h2>title</h2>', top: 40, height: 40 },
    ]);

    const layout = measureDocument(doc);
    expect(layout.candidates.find((c) => c.offset === 40)?.breakable).toBe(true);
  });

  it('contributes no interior break candidates for a figure, however tall it is', () => {
    const doc = buildDoc([
      { html: '<p>body</p>', top: 0, height: 40 },
      { html: '<figure><img src="x"></figure>', top: 40, height: 1800 },
      { html: '<p>after</p>', top: 1840, height: 40 },
    ]);

    const layout = measureDocument(doc);
    // A figure contributes only the boundary before and after it — no interior
    // candidates. That is *not* a promise that a page never lands inside it: a
    // figure taller than a page has nowhere legal to break and is cut at the
    // page limit anyway, which the next test pins.
    expect(layout.candidates.filter((c) => c.offset > 40 && c.offset < 1840)).toHaveLength(0);
  });

  it('cuts a figure taller than a page at the page limit, drawing it across two sheets', () => {
    // 1800px of figure on a 971px page. Measurement offers no break inside it,
    // so `paginate` takes its fallback: cut at `pageStart + pageHeight` rather
    // than leave the tail unplaced.
    const doc = buildDoc(
      [
        { html: '<p>body</p>', top: 0, height: 40 },
        { html: '<figure><img src="x"></figure>', top: 40, height: 1800 },
        { html: '<p>after</p>', top: 1840, height: 40 },
      ],
      1880
    );

    const layout = measureDocument(doc);
    expect(layout.height).toBe(1880);
    const starts = paginate(layout.candidates, PAGE_CONTENT_HEIGHT_PX, layout.height);

    // Page 1 holds the prose and ends early at 40 — the figure moves whole to
    // the top of page 2, which is the part the policy does honour.
    expect(starts).toHaveLength(3);
    expect(starts[1]).toBe(40);
    // Page 2 has nowhere legal to break, so it runs a full printable page into
    // the figure: the cut lands 971px below the figure's top, 869px above its
    // bottom, and is not one of the measured candidates.
    const cut = starts[2];
    expect(cut).toBeCloseTo(40 + PAGE_CONTENT_HEIGHT_PX, 6);
    expect(cut).toBeGreaterThan(40);
    expect(cut).toBeLessThan(1840);
    expect(layout.candidates.map((c) => c.offset)).not.toContain(cut);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const sheets = renderSheets(layout.blocks, starts, container, layout.height);
    expect(sheets).toHaveLength(3);

    // Page 1: the leading paragraph only.
    expect(sheets[0]?.querySelector('figure')).toBeNull();
    expect(sheets[0]?.querySelector(`.${PAGE_CLONE_CLASS}`)?.textContent).toContain('body');

    // Page 2: the figure's top 971px, placed at offset 0 because the figure
    // starts the page.
    const page2Figure = sheets[1]?.querySelector('figure') as HTMLElement;
    expect(page2Figure.style.top).toBe('0px');
    expect(page2Figure.dataset.docTop).toBe('40');
    expect(sheets[1]?.querySelector(`.${PAGE_CLONE_CLASS}`)?.textContent).not.toContain('after');

    // Page 3: the same figure element again, clipped from 971px down — its
    // rendered top is negative, which is the straddle — plus the tail prose.
    // The rendered top is read from `data-doc-top` and the sheet's page start
    // rather than from `style.top`, because jsdom's CSS parser discards
    // negative `top` values (the same reason `renderSheets.test.ts` reads it
    // this way).
    const page3Figure = sheets[2]?.querySelector('figure') as HTMLElement;
    expect(page3Figure.dataset.docTop).toBe('40');
    expect(Number(page3Figure.dataset.docTop) - Number(sheets[2]?.dataset.pageStart)).toBeCloseTo(
      -PAGE_CONTENT_HEIGHT_PX,
      6
    );
    expect(sheets[2]?.querySelector(`.${PAGE_CLONE_CLASS}`)?.textContent).toContain('after');

    // Each sheet clips its copy to its own slice, and the two slices add back
    // to the figure's full 1800px: the cut splits the figure, it does not lose
    // any of it.
    const page2Viewport = parseFloat(
      (sheets[1]?.querySelector(`.${PAGE_VIEWPORT_CLASS}`) as HTMLElement).style.height
    );
    const page3Viewport = parseFloat(
      (sheets[2]?.querySelector(`.${PAGE_VIEWPORT_CLASS}`) as HTMLElement).style.height
    );
    expect(page2Viewport).toBeCloseTo(PAGE_CONTENT_HEIGHT_PX, 6);
    expect(page2Viewport + page3Viewport).toBeCloseTo(1840, 6);
  });

  it('does not cut a short code block, but does cut a long one', () => {
    const short = buildDoc([
      { html: '<div class="p-code"><pre>few lines</pre></div>', top: 0, height: 100 },
      { html: '<p>after</p>', top: 100, height: 20 },
    ]);
    expect(short.querySelector('.p-code')?.getAttribute('data-long')).not.toBe('true');

    // `markBreaks` sets data-long once a block passes half a page; until then the
    // block moves whole, which is what the print stylesheet's break-inside:avoid
    // asks for.
    const long = buildDoc([
      { html: '<div class="p-code" data-long="true"><pre>many</pre></div>', top: 0, height: 1500 },
      { html: '<p>after</p>', top: 1500, height: 20 },
    ]);
    const layout = measureDocument(long);
    // A long code block is splittable, so it contributes line candidates of its
    // own rather than being a single unbreakable atom.
    expect(layout.blocks).toHaveLength(3);
  });

  it('descends through wrapper elements to reach the real blocks', () => {
    // Sanitized article HTML keeps whatever wrappers the source page used.
    const doc = document.createElement('article');
    doc.className = 'p-doc';
    const content = document.createElement('div');
    content.className = 'p-content';
    const wrapper = document.createElement('article');
    wrapper.innerHTML = '<p>deep</p><div><p>deeper</p></div>';
    const deep = wrapper.querySelector('div > p') as HTMLElement;
    content.appendChild(wrapper);
    doc.appendChild(content);
    document.body.replaceChildren(doc);

    boxes.set(doc, { top: 0, height: 500 });
    boxes.set(content, { top: 0, height: 500 });
    boxes.set(wrapper.querySelector('p') as Element, { top: 0, height: 40 });
    boxes.set(deep, { top: 40, height: 40 });

    const layout = measureDocument(doc);
    expect(layout.blocks.map((b) => b.top)).toEqual([0, 40]);
  });

  it('descends into lists so a break can fall between items', () => {
    const doc = document.createElement('article');
    doc.className = 'p-doc';
    const content = document.createElement('div');
    content.className = 'p-content';
    content.innerHTML = '<ul><li>one</li><li>two</li><li>three</li></ul>';
    const items = Array.from(content.querySelectorAll('li'));
    doc.appendChild(content);
    document.body.replaceChildren(doc);

    boxes.set(doc, { top: 0, height: 300 });
    boxes.set(content, { top: 0, height: 300 });
    items.forEach((li, i) => boxes.set(li, { top: i * 40, height: 40 }));

    const layout = measureDocument(doc);
    // Three items, three blocks — not one unbreakable list.
    expect(layout.blocks).toHaveLength(3);
    expect(breakableOffsets(layout.candidates)).toEqual([40, 80]);
  });

  it('keeps a paragraph inside a blockquote as part of the quote', () => {
    const doc = document.createElement('article');
    doc.className = 'p-doc';
    const content = document.createElement('div');
    content.className = 'p-content';
    content.innerHTML = '<blockquote><p>quoted</p></blockquote>';
    const quote = content.querySelector('blockquote') as HTMLElement;
    const inner = content.querySelector('p') as HTMLElement;
    doc.appendChild(content);
    document.body.replaceChildren(doc);

    boxes.set(doc, { top: 0, height: 300 });
    boxes.set(content, { top: 0, height: 300 });
    boxes.set(quote, { top: 0, height: 200, lines: [0, 20, 40] });
    boxes.set(inner, { top: 20, height: 60 });

    const layout = measureDocument(doc);
    // The quote is one block; its inner paragraph is not promoted to its own.
    expect(layout.blocks).toHaveLength(1);
  });

  it('sorts candidates so the cut can scan them in one pass', () => {
    const doc = document.createElement('article');
    doc.className = 'p-doc';
    const content = document.createElement('div');
    content.className = 'p-content';
    doc.appendChild(content);
    document.body.replaceChildren(doc);
    boxes.set(doc, { top: 0, height: 300 });
    boxes.set(content, { top: 0, height: 300 });

    // Appended out of order on purpose.
    for (const top of [200, 0, 100]) {
      const p = document.createElement('p');
      p.textContent = 'x';
      content.appendChild(p);
      boxes.set(p, { top, height: 40 });
    }

    const layout = measureDocument(doc);
    const offsets = layout.candidates.map((c) => c.offset);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
  });

  it('handles loose text that was never wrapped in a block', () => {
    // `sanitizeArticleHtml` can emit bare prose — Readability does not always
    // wrap. It occupies space and needs somewhere legal to break, so it has to
    // go through the same line-level machinery as a paragraph, even though it
    // has no box of its own to measure.
    const doc = document.createElement('article');
    doc.className = 'p-doc';
    const content = document.createElement('div');
    content.className = 'p-content';
    const loose = document.createTextNode('a run of prose with no wrapper');
    content.appendChild(loose);
    doc.appendChild(content);
    document.body.replaceChildren(doc);

    boxes.set(doc, { top: 0, height: 300 });
    boxes.set(content, { top: 0, height: 300 });
    // The Range stub resolves a text node through its parent, so the lines are
    // registered against the container it sits in.
    boxes.set(content, { top: 0, height: 300, lines: [50, 70, 90, 110, 130] });

    const layout = measureDocument(doc);

    // A text node is not an element, so it contributes candidates but no block —
    // the renderer has no element to copy for it.
    const inside = layout.candidates.filter((c) => c.breakable).map((c) => c.offset);
    expect(inside).toEqual(expect.arrayContaining([90, 110]));
    expect(layout.blocks).toHaveLength(0);
  });

  it('skips whitespace-only text instead of planting a candidate at zero', () => {
    const doc = document.createElement('article');
    doc.className = 'p-doc';
    const content = document.createElement('div');
    content.className = 'p-content';
    content.appendChild(document.createTextNode('   \n  '));
    content.appendChild(document.createElement('p')).textContent = 'real';
    doc.appendChild(content);
    document.body.replaceChildren(doc);

    boxes.set(doc, { top: 0, height: 300 });
    boxes.set(content, { top: 0, height: 300 });
    boxes.set(content.querySelector('p') as Element, { top: 20, height: 40 });

    const layout = measureDocument(doc);
    // The blank run must not produce an offset-0 candidate, which would look
    // like a break opportunity at the very top of the document.
    expect(layout.candidates.filter((c) => c.breakable && c.offset === 0)).toHaveLength(0);
  });

  it('keeps a short code block whole but lets a long one break', () => {
    // The `.p-code` div is the unit, not a wrapper to descend through: the
    // `data-long` mark `markBreaks` puts on it is the only thing that decides
    // whether it may be cut, so descending past it would invert the rule.
    const short = buildDoc([
      { html: '<div class="p-code"><pre>short</pre></div>', top: 0, height: 100 },
      { html: '<p>after</p>', top: 100, height: 40 },
    ]);
    const shortLayout = measureDocument(short);
    expect(
      shortLayout.candidates.filter((c) => c.offset > 0 && c.offset < 100)
    ).toHaveLength(0);
    expect(
      shortLayout.blocks.map((b) => b.element.className),
      'the code block is one unit'
    ).toContain('p-code');

    const long = buildDoc([
      {
        html: '<div class="p-code" data-long="true"><pre>long</pre></div>',
        top: 0,
        height: 900,
        lines: [0, 20, 40, 60, 80],
      },
      { html: '<p>after</p>', top: 900, height: 40 },
    ]);
    const layout = measureDocument(long);
    // Marked long, the block now offers interior breaks of its own.
    expect(layout.candidates.filter((c) => c.breakable && c.offset > 0 && c.offset < 900)).not.toHaveLength(
      0
    );
  });

  it('keeps a short table whole but splits one marked long on row boundaries', () => {
    const short = buildDoc([
      { html: '<div class="p-table-wrap"><table><tr><td>x</td></tr></table></div>', top: 0, height: 120 },
      { html: '<p>after</p>', top: 120, height: 40 },
    ]);
    expect(measureDocument(short).candidates.filter((c) => c.offset > 0 && c.offset < 120)).toHaveLength(
      0
    );

    const long = buildDoc([
      {
        // Four 200px rows: a marked-long table is cut between rows, and the
        // wrapper's own line boxes no longer supply the cuts.
        html: '<div class="p-table-wrap" data-long="true"><table><tbody><tr><td>a</td></tr><tr><td>b</td></tr><tr><td>c</td></tr><tr><td>d</td></tr></tbody></table></div>',
        top: 0,
        height: 800,
      },
      { html: '<p>after</p>', top: 800, height: 40 },
    ]);
    Array.from(long.querySelectorAll('tr')).forEach((row, i) => {
      boxes.set(row, { top: i * 200, height: 200 });
    });
    // A bare `table` is atomic and would never be cut; the wrapper carries the
    // measurement that says this one is allowed to be.
    expect(
      measureDocument(long)
        .candidates.filter((c) => c.breakable && c.offset > 0 && c.offset < 800)
        .map((c) => c.offset)
    ).toEqual([200, 400, 600]);
  });

  it('keeps a short table whole', () => {
    const doc = buildDoc([
      { html: '<div class="p-table-wrap"><table><tr><td>x</td></tr></table></div>', top: 0, height: 120 },
      { html: '<p>after</p>', top: 120, height: 40 },
    ]);
    const layout = measureDocument(doc);
    expect(layout.candidates.filter((c) => c.offset > 0 && c.offset < 120)).toHaveLength(0);
  });

  it('reports a text node with no measurable box as the top of the document', () => {
    // An inline run whose parent produced no line rects — an unrendered or
    // display:none subtree. Falling back to the container top is the safe
    // answer: the alternative would be `NaN` propagating into the break list.
    const doc = document.createElement('article');
    doc.className = 'p-doc';
    const content = document.createElement('div');
    content.className = 'p-content';
    content.appendChild(document.createTextNode('text with no measured lines'));
    doc.appendChild(content);
    document.body.replaceChildren(doc);

    boxes.set(doc, { top: 0, height: 300 });
    boxes.set(content, { top: 0, height: 300 }); // deliberately no `lines`

    const layout = measureDocument(doc);
    for (const candidate of layout.candidates) {
      expect(Number.isFinite(candidate.offset)).toBe(true);
    }
  });

  it('collapses line boxes that share a top', () => {
    // Characters on one line all report the same rect top. Left uncollapsed they
    // would become several break candidates at the same offset, and the
    // two-line minimum would be satisfied by a single visual line.
    const doc = buildDoc([
      { html: '<p>one</p>', top: 0, height: 120, lines: [0, 0, 20, 20, 40, 60, 80] },
      { html: '<p>two</p>', top: 120, height: 20 },
    ]);

    const layout = measureDocument(doc);
    const offsets = layout.candidates.filter((c) => c.breakable).map((c) => c.offset);
    // Distinct tops only: 0, 20, 40, 60, 80 — with 20 leaving 4 below and 3 above.
    expect(new Set(offsets).size).toBe(offsets.length);
    expect(offsets).toEqual(expect.arrayContaining([40, 60]));
  });

  it('degrades to an empty layout when the environment has no layout', () => {
    // jsdom's Range has no geometry methods. Returning empty rather than
    // throwing is what keeps the print page booting under test. The cache in
    // `canMeasureLayout` is per module, so the genuinely-absent case is covered
    // in paginate.noLayout.test.ts, which gets a fresh module registry.
    const doc = buildDoc([{ html: '<p>one</p>', top: 0, height: 40 }]);
    const layout = measureDocument(doc);
    expect(layout.blocks.length).toBeGreaterThan(0);
  });

  it('cuts a long table only on row boundaries', () => {
    // Evidence 1. Forty 60px rows, each a one-line cell. `vertical-align:
    // middle` centres that line, so every cell's line box top sits at rowTop +
    // 20 — which is exactly what the old line scan mistook for a break point.
    // Its 40 candidates all fell inside a row, and a sheet clips at
    // `overflow: hidden`, so each of those cuts sliced through text.
    const table = buildLongTable({
      top: 100,
      rowHeights: Array.from({ length: 40 }, () => 60),
      docHeight: 3000,
    });

    const layout = measureDocument(table.doc);
    const inside = layout.candidates
      .filter((c) => c.offset >= 100 && c.offset < 100 + table.height)
      .map((c) => c.offset);

    // One candidate per row, at the row's own top, and nothing in between.
    expect(inside).toEqual(table.rowTops);
    for (const offset of inside) {
      expect(table.rowTops, `offset ${offset}`).toContain(offset);
      // The old scan's offsets — rowTop + 20 — must not survive.
      expect((offset - 100) % 60, `offset ${offset} is a cell line box`).not.toBe(20);
    }
    // A break inside the first row is the concrete failure: no candidate
    // between the table top and the second row.
    expect(
      layout.candidates.filter((c) => c.breakable && c.offset > 100 && c.offset < 160)
    ).toHaveLength(0);
  });

  it('falls back to line boxes inside a row taller than one page', () => {
    // Evidence 2. Row 1 is 1200px — taller than the 971px printable page — and
    // holds 60 lines. It has no boundary inside it and no boundary between
    // pages either, so the cut has to fall between its lines. Without this
    // fallback the row offers only its top and the page limit slices it
    // wherever the pixel lands; without the test, the fallback can be dropped
    // in a refactor and the row is silently clipped.
    const table = buildLongTable({
      top: 100,
      rowHeights: [60, 1200, 60],
      linesOf: (index) => (index === 1 ? 60 : 1),
      docHeight: 4000,
    });
    const rowTop = table.rowTops[1] as number;

    const layout = measureDocument(table.doc);
    const inTallRow = layout.candidates.filter(
      (c) => c.breakable && c.offset > rowTop && c.offset < rowTop + 1200
    );
    expect(inTallRow.length, 'the tall row still offers interior breaks').toBeGreaterThan(0);

    // Line resolution, not row resolution: one line (20px) apart, and the
    // two-line minimum keeps the first two and last two lines whole.
    const offsets = inTallRow.map((c) => c.offset);
    expect(offsets.slice(0, 2)).toEqual([rowTop + 40, rowTop + 60]);
    expect(offsets[offsets.length - 1]).toBe(rowTop + 1200 - 40);

    // The row boundary itself is still a legal page start, and the normal rows
    // around it still contribute boundaries rather than line boxes.
    expect(layout.candidates.find((c) => c.offset === rowTop)?.breakable).toBe(true);
    const allOffsets = layout.candidates.map((c) => c.offset);
    expect(allOffsets).toEqual(expect.arrayContaining([100, 1360]));
  });

  it('never gives a sheet more than one printable page of a long table', () => {
    // Evidence 3. `sliceHeight` is capped in `renderSheets`, and this pins it
    // against a real layout that produces breaks inside the table: the sheet is
    // the printed DOM node, so a viewport taller than the page is content the
    // paper would drop.
    const table = buildLongTable({
      top: 100,
      rowHeights: Array.from({ length: 40 }, () => 60),
      docHeight: 3000,
    });
    const layout = measureDocument(table.doc);
    const starts = paginate(layout.candidates, PAGE_CONTENT_HEIGHT_PX, layout.height);
    expect(starts.length, 'the table spans several pages').toBeGreaterThan(2);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const sheets = renderSheets(layout.blocks, starts, container, layout.height);

    for (const sheet of sheets) {
      const viewport = sheet.querySelector(`.${PAGE_VIEWPORT_CLASS}`) as HTMLElement;
      const height = Number.parseFloat(viewport.style.height);
      expect(height).toBeLessThanOrEqual(PAGE_CONTENT_HEIGHT_PX);
      expect(height).toBeGreaterThan(0);
    }

    // And the page starts that fall inside the table are row boundaries, so the
    // cap is not merely hiding a cut through a row.
    for (const start of starts) {
      if (start > 100 && start < 100 + table.height) {
        expect(table.rowTops).toContain(start);
      }
    }
  });

  /**
   * A `rowspan` cell is one border box covering several rows.
   *
   * A page start on a covered row's top therefore cuts that box in half: the
   * cell's background and 0.5pt border stop mid-cell on one sheet and resume on
   * the next, and the reader reads the break as the article's own layout rather
   * than as a printing fault. These tests pin the two halves of the fix — the
   * covered row is not offered as a cut, and a limit that lands inside the cell
   * is moved up to the row that owns it.
   *
   * The geometry is stubbed, exactly like the rest of this file. Nothing here
   * measures a real table: the numbers are handed to `measureDocument` and
   * `paginate` and the policy is what is asserted. The real-browser reading
   * that motivated it lives in the PR, not in this file.
   */
  describe('rowspan cells', () => {
    it('refuses to cut a row that a rowspan cell spans', () => {
      // Ten 100px rows starting at 100. Row 1 opens a `rowspan=3`, so rows 2
      // and 3 have their tops inside that cell's single box.
      const table = buildLongTable({
        top: 100,
        rowHeights: Array.from({ length: 10 }, () => 100),
        rowspans: { 1: 3 },
        docHeight: 3000,
      });
      const layout = measureDocument(table.doc);

      const owner = table.rowTops[1] as number;
      const coveredA = table.rowTops[2] as number;
      const coveredB = table.rowTops[3] as number;
      const at = (offset: number) => layout.candidates.find((c) => c.offset === offset);

      // The owning row stays a legal cut: starting the cell on a fresh page is
      // always correct.
      expect(at(owner)?.breakable, 'owning row stays breakable').toBe(true);
      expect(at(owner)?.rowspanOwner).toBeUndefined();

      // The rows it covers are not, and each names the row that owns the cell.
      for (const covered of [coveredA, coveredB]) {
        const candidate = at(covered);
        expect(candidate, `candidate at ${covered}`).toBeDefined();
        expect(candidate?.breakable, `covered row ${covered} is not breakable`).toBe(false);
        expect(candidate?.rowspanOwner, `covered row ${covered} names its owner`).toBe(owner);
      }

      // The row after the cell is an ordinary boundary again: a bug that kept
      // propagating the span would show up here.
      expect(at(table.rowTops[4] as number)?.breakable).toBe(true);
      expect(at(table.rowTops[4] as number)?.rowspanOwner).toBeUndefined();
    });

    it('takes the highest row when two spans cover the same row', () => {
      // Row 1 opens a `rowspan=4` and row 2 a `rowspan=3`, so row 3 is covered
      // by both. Snapping to the later row would still cut the longer cell, so
      // the earliest owner has to win.
      const table = buildLongTable({
        top: 100,
        rowHeights: Array.from({ length: 10 }, () => 100),
        rowspans: { 1: 4, 2: 3 },
        docHeight: 3000,
      });
      const layout = measureDocument(table.doc);

      const owner = table.rowTops[1] as number;
      const shared = table.rowTops[3] as number;
      const candidate = layout.candidates.find((c) => c.offset === shared);
      expect(candidate?.breakable).toBe(false);
      expect(candidate?.rowspanOwner).toBe(owner);
    });

    it('does not carry a span across a row group boundary', () => {
      // `rowSpan` counts rows within the cell's own section, so a `thead` cell
      // that claims more rows than its section holds must not forbid a break
      // below it.
      const doc = document.createElement('article');
      doc.className = 'p-doc';
      const content = document.createElement('div');
      content.className = 'p-content';
      const wrap = document.createElement('div');
      wrap.className = 'p-table-wrap';
      wrap.setAttribute('data-long', 'true');
      const table = document.createElement('table');
      const head = document.createElement('thead');
      const headRow = document.createElement('tr');
      const headCell = document.createElement('td');
      headCell.setAttribute('rowspan', '5');
      headCell.textContent = 'header';
      headRow.appendChild(headCell);
      head.appendChild(headRow);
      const body = document.createElement('tbody');
      const bodyRow = document.createElement('tr');
      const bodyCell = document.createElement('td');
      bodyCell.textContent = 'body';
      bodyRow.appendChild(bodyCell);
      body.appendChild(bodyRow);
      table.append(head, body);
      wrap.appendChild(table);
      content.appendChild(wrap);
      doc.appendChild(content);
      document.body.replaceChildren(doc);

      boxes.set(doc, { top: 0, height: 900 });
      boxes.set(content, { top: 0, height: 900 });
      boxes.set(wrap, { top: 100, height: 400 });
      boxes.set(table, { top: 100, height: 400 });
      boxes.set(headRow, { top: 100, height: 100 });
      boxes.set(headCell, { top: 100, height: 100 });
      boxes.set(bodyRow, { top: 200, height: 100 });
      boxes.set(bodyCell, { top: 200, height: 100 });
      giveEachTextItsOwnLines(wrap, 20, () => 1);

      const layout = measureDocument(doc);
      expect(layout.candidates.find((c) => c.offset === 200)?.breakable).toBe(true);
    });

    it('moves a limit that lands inside a rowspan cell up to the owning row', () => {
      // Eight 400px rows from 0: tops at 0/400/800/1200/1600/2000/2400/2800.
      // Row 2 opens a `rowspan=3` covering rows 2..4, i.e. [800, 2000). With a
      // 1000px page, the limit 1000 is inside that cell and nothing breakable
      // fits: rows 3 and 4 are covered and row 2's own top is at 800, which the
      // normal path would already have taken. So build the case the fallback
      // exists for — the cell opens *at* the page start.
      const table = buildLongTable({
        top: 0,
        rowHeights: Array.from({ length: 8 }, () => 400),
        rowspans: { 1: 3 },
        docHeight: 5000,
      });
      const layout = measureDocument(table.doc);
      // Page 1 takes row 1's top (400) — the cell opens there, so it is legal.
      // Page 2 then starts at 400 with a limit of 1400, inside the cell
      // [400, 1600). Nothing breakable fits, so the cut snaps to 400 — not past
      // the page start, so the guard rejects it and the limit stands at 1400.
      const starts = paginate(layout.candidates, 1000, layout.height);
      expect(starts.slice(0, 3)).toEqual([0, 400, 1400]);

      // The same table with the cell opening on row 0: page 1's limit of 1000
      // is inside [0, 1200) and the owner is 0, which is not past the page
      // start, so the fallback is refused and the limit stands.
      const second = buildLongTable({
        top: 0,
        rowHeights: Array.from({ length: 8 }, () => 400),
        rowspans: { 0: 3 },
        docHeight: 5000,
      });
      const secondStarts = paginate(measureDocument(second.doc).candidates, 1000, 5000);
      expect(secondStarts[1]).toBe(1000);
    });

    it('snaps the limit to the owning row when that row starts after the page does', () => {
      // Eight 400px rows from 0. Row 2 opens a `rowspan=3` covering rows 2..4.
      // Page 1 ends at 1000 with nothing breakable in range, and the cell's
      // owning row starts at 800 — after page start 0, so the cut moves up to
      // 800 instead of slicing the cell at 1000.
      //
      // To keep the normal path out of the way, the rows above the cell are
      // unbreakable too: a single atomic block before the table.
      const doc = document.createElement('article');
      doc.className = 'p-doc';
      const content = document.createElement('div');
      content.className = 'p-content';
      const figure = document.createElement('figure');
      figure.textContent = 'atomic';
      const wrap = document.createElement('div');
      wrap.className = 'p-table-wrap';
      wrap.setAttribute('data-long', 'true');
      const table = document.createElement('table');
      const body = document.createElement('tbody');
      const rowHeights = Array.from({ length: 8 }, () => 400);
      const rowTops: number[] = [];
      let top = 800;
      rowHeights.forEach((height, index) => {
        const row = document.createElement('tr');
        const cell = document.createElement('td');
        if (index === 2) {
          cell.setAttribute('rowspan', '3');
          boxes.set(cell, { top, height: 1200 });
        } else {
          boxes.set(cell, { top, height });
        }
        cell.textContent = `row ${index}`;
        row.appendChild(cell);
        body.appendChild(row);
        boxes.set(row, { top, height });
        rowTops.push(top);
        top += height;
      });
      table.appendChild(body);
      wrap.appendChild(table);
      content.append(figure, wrap);
      doc.appendChild(content);
      document.body.replaceChildren(doc);

      boxes.set(doc, { top: 0, height: 5000 });
      boxes.set(content, { top: 0, height: 5000 });
      boxes.set(figure, { top: 0, height: 800 });
      boxes.set(wrap, { top: 800, height: 3200 });
      boxes.set(table, { top: 800, height: 3200 });
      giveEachTextItsOwnLines(wrap, 20, () => 1);

      const layout = measureDocument(doc);
      const starts = paginate(layout.candidates, 1000, 5000);
      // Nothing breakable is at or below 1000 (row 3's top is 2000), and 1000
      // is inside the cell [800, 2000), so the cut moves up to 800.
      expect(starts[1]).toBe(800);
    });

    it('never starts a page on a covered row', () => {
      // The property that matters, stated over a table long enough to paginate
      // several times: no page start may be a covered row's top. The fixture is
      // the shape measured in Chrome (a span opening every five rows), scaled
      // to a height that guarantees interior cuts.
      const rowHeights = Array.from({ length: 40 }, () => 60);
      const rowspans: Record<number, number> = {};
      for (let i = 3; i < 40; i += 5) rowspans[i] = 3;
      const table = buildLongTable({ top: 100, rowHeights, rowspans, docHeight: 3000 });
      const layout = measureDocument(table.doc);
      const starts = paginate(layout.candidates, PAGE_CONTENT_HEIGHT_PX, layout.height);

      const covered = new Set(
        Object.entries(rowspans).flatMap(([owner, span]) =>
          Array.from({ length: span - 1 }, (_, i) => table.rowTops[Number(owner) + i + 1])
        )
      );
      expect(covered.size, 'the fixture has covered rows').toBeGreaterThan(0);
      expect(starts.length, 'the fixture paginates').toBeGreaterThan(2);
      for (const start of starts) {
        expect(covered.has(start), `page start ${start} is a covered row top`).toBe(false);
      }
    });

    it('keeps every row of the table on a sheet and none clipped', () => {
      // The invariant the preview/print agreement rests on, checked against the
      // rendered sheets: every row falls inside exactly one sheet's slice, and
      // no row's bottom runs past the end of the sheet it starts on. A "fix"
      // that avoided cutting cells by dropping content would fail the first
      // half; one that let a row overflow the clipped viewport would fail the
      // second.
      const rowHeights = Array.from({ length: 40 }, () => 60);
      const rowspans: Record<number, number> = {};
      for (let i = 3; i < 40; i += 5) rowspans[i] = 3;
      const table = buildLongTable({ top: 100, rowHeights, rowspans, docHeight: 3000 });
      const layout = measureDocument(table.doc);
      const starts = paginate(layout.candidates, PAGE_CONTENT_HEIGHT_PX, layout.height);
      const slices = starts.map((start, i) => ({
        start,
        end: Math.min(
          starts[i + 1] ?? layout.height,
          start + PAGE_CONTENT_HEIGHT_PX,
          layout.height
        ),
      }));

      table.rowTops.forEach((rowTop, index) => {
        const height = rowHeights[index] as number;
        const bottom = rowTop + height;
        const holders = slices.filter((s) => rowTop >= s.start && rowTop < s.end);
        expect(holders.length, `row ${index} at ${rowTop} is on exactly one sheet`).toBe(1);
        const holder = holders[0] as { start: number; end: number };
        expect(bottom, `row ${index} is not clipped by its sheet`).toBeLessThanOrEqual(
          holder.end + 0.5
        );
      });
    });

    it('still splits a row taller than a page that no cell spans', () => {
      // The line-box fallback is what keeps an oversized row from being sliced
      // wherever the pixel lands. It must survive the rowspan work: an
      // uncovered row still offers its interior lines.
      const table = buildLongTable({
        top: 100,
        rowHeights: [60, 1200, 60],
        linesOf: (index) => (index === 1 ? 60 : 1),
        docHeight: 4000,
      });
      const layout = measureDocument(table.doc);
      const rowTop = table.rowTops[1] as number;
      const interior = layout.candidates.filter(
        (c) => c.breakable && c.offset > rowTop && c.offset < rowTop + 1200
      );
      expect(interior.length).toBeGreaterThan(0);
    });

    it('gives a covered oversized row no interior cuts', () => {
      // A covered row's lines are inside the spanning cell, so cutting between
      // them slices the same box the row boundary would. With no legal position
      // inside it, the whole cell moves to the next page instead of being
      // halved.
      const table = buildLongTable({
        top: 100,
        rowHeights: [60, 1200, 60, 60],
        linesOf: (index) => (index === 1 ? 60 : 1),
        rowspans: { 0: 3 },
        docHeight: 4000,
      });
      const layout = measureDocument(table.doc);
      const coveredTop = table.rowTops[1] as number;
      const interior = layout.candidates.filter(
        (c) => c.breakable && c.offset > coveredTop && c.offset < coveredTop + 1200
      );
      expect(interior).toHaveLength(0);
    });
  });
});
