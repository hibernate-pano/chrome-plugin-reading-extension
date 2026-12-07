import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  measureDocument,
  paginate,
  PAGE_CONTENT_HEIGHT_PX,
  rowspanCoverage,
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

/**
 * `paginate` must emit strictly increasing page starts.
 *
 * The same invariant `paginate.test.ts` applies to its own cases; measurement
 * cases call `paginate` on a measured layout and need the same guard, because a
 * zero-height page or a repeated cut is not visible in a page count.
 */
function expectStrictlyIncreasing(starts: readonly number[], label: string): void {
  for (let i = 1; i < starts.length; i += 1) {
    expect(starts[i] as number, `${label}: starts[${i}] must exceed starts[${i - 1}]`).toBeGreaterThan(
      starts[i - 1] as number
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
  /** Cell row spans keyed by the owning row index. */
  rowspans?: Record<number, { rows: number; top?: number; height: number }>;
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
    cell.textContent = `row ${index}`;
    const span = options.rowspans?.[index];
    if (span !== undefined) cell.rowSpan = span.rows;
    row.appendChild(cell);
    body.appendChild(row);
    boxes.set(row, { top, height });
    boxes.set(cell, { top: span?.top ?? top, height: span?.height ?? height });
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
    expectStrictlyIncreasing(starts, 'oversized figure');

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

  it('measures rowspan coverage from the cell border box even when a covered row has zero height', () => {
    // In Folio's browser fixture, covered rows were 60.625px tall, not zero;
    // their cell border-box bottom exactly matched the final covered row's
    // bottom (difference 0px). This explicit zero-height geometry protects the
    // other real browser shape: a cell whose content sits on its first row can
    // leave a later covered row at height 0 while the cell still spans it.
    const table = buildLongTable({
      top: 100,
      rowHeights: [100, 100, 0, 100, 100],
      rowspans: { 1: { rows: 3, height: 200 } },
      docHeight: 1000,
    });
    const rows = Array.from(table.doc.querySelectorAll('tr')) as HTMLTableRowElement[];
    const rowTop = table.rowTops[1] as number;
    const zeroCovered = rows[2] as HTMLTableRowElement;
    expect(zeroCovered.getBoundingClientRect().height).toBe(0);

    const coverage = rowspanCoverage(rows, 0);
    expect(coverage).toEqual([
      { rowIndex: 1, cell: { top: rowTop, bottom: rowTop + 200, ownerTop: rowTop }, covered: false },
      { rowIndex: 2, cell: { top: rowTop, bottom: rowTop + 200, ownerTop: rowTop }, covered: true },
      { rowIndex: 3, cell: { top: rowTop, bottom: rowTop + 200, ownerTop: rowTop }, covered: true },
    ]);

    const layout = measureDocument(table.doc);
    const coveredCandidate = layout.candidates.find((candidate) => candidate.offset === table.rowTops[2]);
    expect(coveredCandidate?.breakable).toBe(false);
    expect(coveredCandidate?.rowspanCells).toEqual([
      { top: rowTop, bottom: rowTop + 200, ownerTop: rowTop },
    ]);
    expect(coveredCandidate?.coveredByRowspan).toBe(true);
  });

  it('does not carry rowspan coverage across a row group boundary', () => {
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
    headCell.rowSpan = 5;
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
    expect(layout.candidates.find((candidate) => candidate.offset === 200)?.breakable).toBe(true);
  });

  it('refuses a line-box cut inside a rowspan cell on the normal path', () => {
    // Real shape: a row taller than a page whose `rowspan` cell spans it. The
    // line fallback still produces candidates, but every one inside the cell
    // must be rejected — otherwise the normal path cuts the cell while the
    // fallback path avoids it.
    const table = buildLongTable({
      top: 100,
      rowHeights: [60, 1200, 60, 60],
      linesOf: (index) => (index === 1 ? 60 : 1),
      rowspans: { 1: { rows: 2, height: 1260 } },
      docHeight: 4000,
    });
    const layout = measureDocument(table.doc);
    const ownerTop = table.rowTops[1] as number;
    const interiorLines = layout.candidates
      .filter((candidate) => candidate.breakable)
      .filter((candidate) => candidate.offset > ownerTop && candidate.offset < ownerTop + 1200)
      .map((candidate) => candidate.offset);
    expect(interiorLines.length, 'the oversized owner row still emits line candidates').toBeGreaterThan(0);

    const starts = paginate(layout.candidates, PAGE_CONTENT_HEIGHT_PX, layout.height);
    expectStrictlyIncreasing(starts, 'rowspan cell on the normal path');
    // The page starts at the cell top, which is the legal cut, and never at a
    // line box inside the cell.
    expect(starts[1]).toBe(ownerTop);
    for (const line of interiorLines) {
      expect(starts, `page start ${line} is a line box inside the cell`).not.toContain(line);
    }
  });

  it('accepts the same line-box cut when no cell spans the row', () => {
    // The counter-case. Without the `rowspan`, the oversized row must still be
    // cut between its lines; a fix that rejected every interior line would
    // silently turn long rows into page-limit cuts.
    const table = buildLongTable({
      top: 100,
      rowHeights: [60, 1200, 60],
      linesOf: (index) => (index === 1 ? 60 : 1),
      docHeight: 4000,
    });
    const layout = measureDocument(table.doc);
    const rowTop = table.rowTops[1] as number;
    const starts = paginate(layout.candidates, PAGE_CONTENT_HEIGHT_PX, layout.height);
    expectStrictlyIncreasing(starts, 'unspanned oversized row');
    expect(starts[1], 'the line fallback is still usable').toBeGreaterThan(rowTop);
    expect(starts[1]).toBeLessThan(rowTop + 1200);
  });

  it('cuts a cell taller than one page exactly at the raw limit', () => {
    // 1,457px against a 971.34px page is 1.5 pages. A cell taller than one page
    // must be cut once: the first page starts at the cell top, and the second
    // can only start at the raw limit, which falls inside the cell. That single
    // interior start is physical, not a leftover defect.
    const table = buildLongTable({
      top: 100,
      rowHeights: [700, 757, 100],
      rowspans: { 0: { rows: 2, height: 1457 } },
      docHeight: 3000,
    });
    const layout = measureDocument(table.doc);
    const starts = paginate(layout.candidates, PAGE_CONTENT_HEIGHT_PX, layout.height);
    expectStrictlyIncreasing(starts, 'cell taller than one page');

    const cellTop = table.rowTops[0] as number;
    const cellBottom = cellTop + 1457;
    const inside = starts.filter((start) => start > cellTop && start < cellBottom);

    // The premise first: 0 would silence the equality check below, 2 would mean
    // the cell is being cut more than its height requires.
    expect(inside.length, 'a 1.5-page cell must have exactly one interior start').toBe(1);
    const [interior] = inside as [number];
    const isRawLimit = starts.some(
      (previous) => Math.abs(previous + PAGE_CONTENT_HEIGHT_PX - interior) < 1e-9
    );
    expect(isRawLimit, `interior start ${interior} must equal previous + PAGE_CONTENT_HEIGHT_PX`).toBe(
      true
    );
  });

  it('page starts inside a cell taller than two pages are raw limits, not candidates', () => {
    // The real oversized cell is 2,512.984375px against a 971.34px page — 2.59
    // pages. It cannot fit, so it must be cut twice; the guarantee is that each
    // interior start is the raw page limit, never a candidate advertised as a
    // legal break inside the cell.
    const table = buildLongTable({
      top: 100,
      rowHeights: [1200, 1200, 112.98, 100],
      rowspans: { 0: { rows: 3, height: 2512.98 } },
      docHeight: 5000,
    });
    const layout = measureDocument(table.doc);
    const starts = paginate(layout.candidates, PAGE_CONTENT_HEIGHT_PX, layout.height);
    expectStrictlyIncreasing(starts, 'cell taller than two pages');

    const cellTop = table.rowTops[0] as number;
    const cellBottom = cellTop + 2512.98;
    const inside = starts.filter((start) => start > cellTop && start < cellBottom);

    // Assert the premise first: an empty list would make the loop below pass
    // without checking anything.
    expect(inside.length, 'a 2.59-page cell must have interior page starts').toBeGreaterThan(0);
    for (const start of inside) {
      // A raw limit is exactly `previous start + PAGE_CONTENT_HEIGHT_PX`;
      // candidate offsets carry sub-pixel values and cannot satisfy this.
      const isRawLimit = starts.some(
        (previous) => Math.abs(previous + PAGE_CONTENT_HEIGHT_PX - start) < 1e-9
      );
      expect(isRawLimit, `page start ${start} inside the cell must be a raw limit`).toBe(true);
    }
  });

  it('cell that fits in one page leaves no page start inside it', () => {
    // The counter-case. If every page start inside a cell were accepted as a
    // "raw limit", a fix could degenerate into always cutting cells. A cell
    // that fits must stay whole: no start strictly inside its box.
    const table = buildLongTable({
      top: 100,
      rowHeights: [300, 300, 100],
      rowspans: { 0: { rows: 2, height: 600 } },
      docHeight: 3000,
    });
    const layout = measureDocument(table.doc);
    const starts = paginate(layout.candidates, PAGE_CONTENT_HEIGHT_PX, layout.height);
    expectStrictlyIncreasing(starts, 'cell that fits in one page');

    const cellTop = table.rowTops[0] as number;
    const cellBottom = cellTop + 600;
    const inside = starts.filter((start) => start > cellTop && start < cellBottom);
    expect(inside, `no page start may fall inside [${cellTop}, ${cellBottom}]`).toEqual([]);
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
    expectStrictlyIncreasing(starts, 'long table');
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
});
