/**
 * Behavioral tests for the console diagnostic script.
 *
 * The script is plain JavaScript so it can be pasted into a page console; the
 * tests load it for its helpers via `window.__folioDiag` and drive them against
 * real DOM built with `document.implementation.createHTMLDocument`.
 *
 * `__FOLIO_DIAG_MANUAL` stops the module's paste-time auto-run; without it the
 * import would print a report against the empty jsdom document.
 *
 * jsdom has no layout engine, so every element reports offsetHeight 0 and no
 * client rects. Tests that need "visible block" call `setLayout` to stand in for
 * the browser's layout pass; tests that need the other categories deliberately
 * leave it alone.
 */

import { beforeAll, describe, expect, it, vi } from 'vitest';

interface DiagnosticEntry {
  index: number;
  present: boolean | null;
  chars: number;
  preview: string;
  duplicate: boolean;
  occurrences: number;
  blockTag: string;
  semanticAncestor: string;
  ancestorChain: string[];
  dangerousAncestor: string;
  category: string;
  layout: { offsetHeight: number; clientRects: number; visible: boolean } | null;
  hidingAncestor: string;
  metadata: string;
  reasonCode: string;
  matchedRatio: number | null;
  noscript: { children: number; containsMarkup: boolean } | null;
  verdict: string;
  reason: string;
  detail: string;
  evidence: string;
}

interface DiagnosticResult {
  url: string;
  title: string;
  reader: {
    available: boolean;
    hostFound: boolean;
    shadowRootFound: boolean;
    chars: number;
    words: number;
    problem: string;
  };
  original: { source: string; chars: number; words: number; blockChars: number; blocks: number };
  coverage: {
    originalWords: number;
    readerWords: number;
    ratio: number | null;
    note: string;
  };
  missingChars: number;
  totals: {
    originalBlocks: number;
    uniqueBlocks: number;
    uniquePresent: number;
    missingVisible: number;
    missingMetadata: number;
    missingPartial: number;
    missingNoscript: number;
    missingHidden: number;
    missingUnclassified: number;
    verifiedMissing: number;
    inferredMissing: number;
    duplicateGroups: number;
  };
  missingBlocks: DiagnosticEntry[];
  metadataBlocks: DiagnosticEntry[];
  partialBlocks: DiagnosticEntry[];
  noscriptBlocks: DiagnosticEntry[];
  hiddenBlocks: DiagnosticEntry[];
  unclassifiedBlocks: DiagnosticEntry[];
  duplicateBlocks: { preview: string; occurrences: number; present: boolean | null }[];
  blocks: DiagnosticEntry[];
}

interface DiagnosticApi {
  normalizeText(value: unknown): string;
  comparisonKey(value: unknown): string;
  splitParagraphs(text: string, maxChars?: number): string[];
  describeElement(element: Element): string;
  findSemanticAncestor(element: Element, body: HTMLElement): Element | null;
  findDangerousAncestor(element: Element, body: HTMLElement): Element | null;
  findBoilerplateAncestor(element: Element, body: HTMLElement): Element | null;
  collectOriginalBlocks(doc: Document): { text: string; element: Element }[];
  collectReaderText(doc: Document): {
    available: boolean;
    hostFound: boolean;
    shadowRootFound: boolean;
    chars: number;
    text: string;
    problem: string;
  };
  diagnose(doc: Document): DiagnosticResult;
  renderReport(result: DiagnosticResult): string;
  run(doc?: Document): DiagnosticResult;
}

let diag: DiagnosticApi;

beforeAll(async () => {
  (globalThis as unknown as Record<string, unknown>).__FOLIO_DIAG_MANUAL = true;
  await import('../../scripts/diagnose-extraction.js');
  diag = (globalThis as unknown as { __folioDiag: DiagnosticApi }).__folioDiag;
});

function createDoc(html: string): Document {
  const doc = document.implementation.createHTMLDocument('Diagnostic fixture');
  doc.body.innerHTML = html;
  return doc;
}

/**
 * Stand in for the browser layout pass. jsdom never lays anything out, so
 * without this every block would look "invisible".
 */
function setLayout(doc: Document, laidOut: (element: Element) => boolean): void {
  for (const element of Array.from(doc.querySelectorAll('*'))) {
    const visible = laidOut(element);
    Object.defineProperty(element, 'offsetHeight', {
      value: visible ? 24 : 0,
      configurable: true,
    });
    Object.defineProperty(element, 'getClientRects', {
      value: () => (visible ? [{}] : []),
      configurable: true,
    });
  }
}

function addReaderText(doc: Document, text: string): HTMLElement {
  const host = doc.createElement('div');
  host.id = 'ai-reader-host';
  doc.body.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const paragraph = doc.createElement('p');
  paragraph.textContent = text;
  shadow.appendChild(paragraph);
  return host;
}

const ORIGINAL_HTML = `
  <article>
    <p>Lead paragraph text.</p>
    <div class="footnotes"><p>Footnote alpha text.</p></div>
    <form id="signup"><p>Form payload text.</p></form>
    <noscript><p>Noscript fallback text.</p></noscript>
    <nav><p>Nav link text.</p></nav>
    <script>var hiddenScript = 'script text';</script>
    <div style="display: none"><p>Hidden footnote text.</p></div>
  </article>
`;

/** Everything rendered except the noscript block and the display:none div. */
function layoutOfFixture(element: Element): boolean {
  if (element.closest('noscript')) return false;
  if (element.closest('[style]')) return false;
  return true;
}

describe('normalization and comparison', () => {
  it('collapses whitespace and removes zero-width marks', () => {
    expect(diag.normalizeText('  A\u200B  B\n\nC\uFEFF  ')).toBe('A B C');
    expect(diag.normalizeText('a\u00A0b')).toBe('a b');
  });

  it('ignores CJK/Latin spacing inserted by the reader', () => {
    expect(diag.comparisonKey('中文 React 18 发布')).toBe('中文React18发布');
    expect(diag.comparisonKey('中文React18发布')).toBe('中文React18发布');
  });
});

describe('splitParagraphs', () => {
  it('splits on blank lines', () => {
    expect(diag.splitParagraphs('First para.\n\nSecond para.')).toEqual([
      'First para.',
      'Second para.',
    ]);
  });

  it('cuts an oversized paragraph without losing text', () => {
    const long = 'word '.repeat(80).trim();
    const blocks = diag.splitParagraphs(long, 100);
    expect(blocks.length).toBeGreaterThan(1);
    for (const block of blocks) expect(block.length).toBeLessThanOrEqual(100);
    expect(blocks.join(' ')).toBe(long);
  });
});

describe('collectOriginalBlocks', () => {
  it('keeps provenance, counts noscript, and skips scripts', () => {
    const doc = createDoc(ORIGINAL_HTML);
    const blocks = diag.collectOriginalBlocks(doc);
    const texts = blocks.map((block) => block.text);

    expect(texts).toContain('Lead paragraph text.');
    expect(texts).toContain('Footnote alpha text.');
    expect(texts).toContain('Form payload text.');
    expect(texts.join(' ')).toContain('Noscript fallback text.');
    expect(texts.join(' ')).not.toContain('script text');
    // Hidden text is collected too; classification decides whether it counted.
    expect(texts).toContain('Hidden footnote text.');
  });
});

describe('diagnose', () => {
  it('separates visible loss, noscript, hidden, and duplicate blocks', () => {
    const doc = createDoc(ORIGINAL_HTML);
    setLayout(doc, layoutOfFixture);
    addReaderText(doc, 'Lead paragraph text.');
    const result = diag.diagnose(doc);

    // Visible candidates: the two body blocks whose elements were laid out.
    expect(result.missingBlocks.map((block) => block.preview)).toEqual([
      'Footnote alpha text.',
      'Form payload text.',
    ]);

    const footnote = result.missingBlocks.find((block) => block.preview.includes('Footnote'));
    expect(footnote?.verdict).toBe('inferred');
    expect(footnote?.reason).toContain('疑似 Readability 未选中该容器');
    expect(footnote?.semanticAncestor).toBe('<div class="footnotes">');
    expect(footnote?.evidence).toContain('未命中 DANGEROUS_TAGS');
    expect(footnote?.evidence).toContain('offsetHeight=24');
    expect(footnote?.ancestorChain.join(' ')).toContain('<div class="footnotes">');

    const form = result.missingBlocks.find((block) => block.preview.includes('Form payload'));
    expect(form?.verdict).toBe('verified');
    expect(form?.reason).toBe('sanitize 整棵删 <form id="signup">');
    expect(form?.evidence).toContain('命中 DANGEROUS_TAGS');

    // <nav> is navigation, not body loss.
    expect(result.metadataBlocks).toHaveLength(1);
    const nav = result.metadataBlocks[0];
    expect(nav.preview).toBe('Nav link text.');
    expect(nav.category).toBe('metadata');
    expect(nav.reason).toContain('疑似元数据/导航');
    expect(nav.metadata).toContain('<nav>');

    // noscript: no offsetHeight reading; the two parse facts instead.
    expect(result.noscriptBlocks).toHaveLength(1);
    const noscript = result.noscriptBlocks[0];
    expect(noscript.blockTag).toBe('<noscript>');
    expect(noscript.category).toBe('noscript');
    expect(noscript.noscript).toEqual({ children: 0, containsMarkup: true });
    expect(noscript.layout).toBeNull();
    expect(noscript.reason).toContain('sanitize 整棵删 <noscript>');
    expect(noscript.evidence).toContain('children.length=0');
    expect(noscript.evidence).toContain('offsetHeight 不适用');

    // display:none block: measured, explained by its ancestor.
    expect(result.hiddenBlocks).toHaveLength(1);
    expect(result.hiddenBlocks[0].preview).toBe('Hidden footnote text.');
    expect(result.hiddenBlocks[0].hidingAncestor).toContain('display:none');

    expect(result.totals.missingVisible).toBe(2);
    expect(result.totals.missingMetadata).toBe(1);
    expect(result.totals.missingNoscript).toBe(1);
    expect(result.totals.missingHidden).toBe(1);
    expect(result.totals.missingUnclassified).toBe(0);
    expect(result.totals.verifiedMissing).toBe(2);
    expect(result.totals.inferredMissing).toBe(3);
  });

  it('classifies table cells with both features, letting prose win', () => {
    const prose =
      'This table cell carries a full explanatory sentence that must be treated as body text.';
    const doc = createDoc(`
      <table>
        <tr><td>arXiv:1706.03762v7 [cs.CL]</td></tr>
        <tr><td>${prose}</td></tr>
      </table>
      <p>Present paragraph.</p>
    `);
    setLayout(doc, () => true);
    addReaderText(doc, 'Present paragraph.');
    const result = diag.diagnose(doc);

    expect(result.metadataBlocks.map((block) => block.preview)).toEqual([
      'arXiv:1706.03762v7 [cs.CL]',
    ]);
    expect(result.metadataBlocks[0].metadata).toContain('<td>');
    expect(result.metadataBlocks[0].metadata).toContain('不含句号');
    expect(result.missingBlocks).toHaveLength(1);
    expect(result.missingBlocks[0].preview).toBe(prose.slice(0, 80) + '…');
  });

  it('counts a long partly-dropped block as partial, not fully missing', () => {
    const full =
      'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega '.repeat(
        3
      );
    const kept = full.slice(0, Math.floor(full.length * 0.75));
    const doc = createDoc(`<article><p>${full}</p></article>`);
    setLayout(doc, () => true);
    addReaderText(doc, kept.trim());

    const result = diag.diagnose(doc);
    expect(result.missingBlocks).toHaveLength(0);
    expect(result.partialBlocks).toHaveLength(1);
    expect(result.partialBlocks[0].matchedRatio).toBeGreaterThanOrEqual(0.5);
    expect(result.partialBlocks[0].reason).toContain('部分缺失');
    expect(result.totals.missingPartial).toBe(1);
    expect(result.totals.missingVisible).toBe(0);
  });

  it('marks a zero-height block with no hiding ancestor as unclassified', () => {
    const doc = createDoc('<form><p>Form payload text.</p></form><p>Reader text.</p>');
    addReaderText(doc, 'Reader text.');
    const result = diag.diagnose(doc);

    expect(result.unclassifiedBlocks).toHaveLength(1);
    expect(result.unclassifiedBlocks[0].preview).toBe('Form payload text.');
    expect(result.unclassifiedBlocks[0].category).toBe('unclassified');
    expect(result.unclassifiedBlocks[0].reasonCode).toBe('no-layout-box');
    expect(result.unclassifiedBlocks[0].evidence).toContain('offsetHeight=0');
  });

  it('matches blocks despite CJK/Latin spacing differences', () => {
    const doc = createDoc('<article><p>中文React18发布</p><p>Missing block.</p></article>');
    setLayout(doc, () => true);
    addReaderText(doc, '中文 React 18 发布');
    const result = diag.diagnose(doc);

    expect(result.blocks[0].present).toBe(true);
    expect(result.missingBlocks.map((block) => block.preview)).toEqual(['Missing block.']);
  });

  it('reports when reading mode is not open instead of returning empty silently', () => {
    const doc = createDoc('<p>Some page text.</p>');
    const result = diag.diagnose(doc);

    expect(result.reader.available).toBe(false);
    expect(result.reader.hostFound).toBe(false);
    expect(result.reader.problem).toContain('#ai-reader-host');
    expect(result.blocks[0].present).toBeNull();
    expect(result.blocks[0].verdict).toBe('unknown');
    expect(result.missingBlocks).toEqual([]);
    expect(result.coverage.ratio).toBeNull();
  });

  it('reports a host whose shadow root is unavailable', () => {
    const doc = createDoc('<p>Some page text.</p>');
    const host = doc.createElement('div');
    host.id = 'ai-reader-host';
    doc.body.appendChild(host);

    const result = diag.diagnose(doc);
    expect(result.reader.hostFound).toBe(true);
    expect(result.reader.shadowRootFound).toBe(false);
    expect(result.reader.problem).toContain('shadow root');
  });

  it('reports an empty shadow root', () => {
    const doc = createDoc('<p>Some page text.</p>');
    const host = doc.createElement('div');
    host.id = 'ai-reader-host';
    doc.body.appendChild(host);
    host.attachShadow({ mode: 'open' });

    const result = diag.diagnose(doc);
    expect(result.reader.shadowRootFound).toBe(true);
    expect(result.reader.available).toBe(false);
    expect(result.reader.problem).toContain('没有文字');
  });

  it('ignores the stylesheet injected into the shadow root', () => {
    const doc = createDoc('<p>Article body.</p>');
    const host = doc.createElement('div');
    host.id = 'ai-reader-host';
    doc.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<style>.reader-container { display: block; }</style><p>Article body.</p>';

    const result = diag.diagnose(doc);
    expect(result.reader.chars).toBe('Article body.'.length);
    expect(result.missingBlocks).toEqual([]);
  });

  it('uses body.innerText for the headline length when available', () => {
    const doc = createDoc('<p>Hello world.</p>');
    Object.defineProperty(doc.body, 'innerText', {
      value: '  Hello\u200B   world.  ',
      configurable: true,
    });

    const result = diag.diagnose(doc);
    expect(result.original.source).toBe('innerText');
    expect(result.original.chars).toBe('Hello world.'.length);
    expect(result.original.words).toBe(2);
  });

  it('reports the coverage ratio as data without using it as a verdict', () => {
    const doc = createDoc('<article><p>one two three four</p></article>');
    setLayout(doc, () => true);
    addReaderText(doc, 'one two');
    const result = diag.diagnose(doc);

    expect(result.original.words).toBe(4);
    expect(result.reader.words).toBe(2);
    expect(result.coverage.ratio).toBe(0.5);
    expect(result.coverage.note).toContain('不作判据');
  });

  it('counts repeated text once and lists the duplicate separately', () => {
    const doc = createDoc(`
      <nav><p>Home</p><p>Home</p></nav>
      <article><p>Article body text.</p><p>Second paragraph.</p></article>
    `);
    setLayout(doc, () => true);
    addReaderText(doc, 'Article body text. Second paragraph.');

    const result = diag.diagnose(doc);
    expect(result.totals.duplicateGroups).toBe(1);
    expect(result.duplicateBlocks).toEqual([
      { preview: 'Home', occurrences: 2, present: false },
    ]);
    expect(result.missingBlocks).toHaveLength(0);
  });
});

describe('renderReport', () => {
  it('prints the agreed per-block shape with verified and inferred counts', () => {
    const doc = createDoc(ORIGINAL_HTML);
    setLayout(doc, layoutOfFixture);
    addReaderText(doc, 'Lead paragraph text.');
    const report = diag.renderReport(diag.diagnose(doc));

    expect(report).toContain('原文可见文字总长');
    expect(report).toContain('阅读模式拿到');
    expect(report).toContain('覆盖率（仅数据，不作判据）');
    expect(report).toContain(
      '缺失分类：正文缺失 2 / 部分缺失 0 / 元数据导航 1 / 不损失可见内容 2（noscript 1 / 原页面隐藏 1） / 无法判定 0'
    );
    expect(report).toContain('分类顺序：');
    expect(report).toContain('已核（DANGEROUS_TAGS 命中，sanitize 必然整棵删除）：2 块');
    expect(report).toContain('推断（块确实不在阅读模式里，但原因只能从祖先链推测）：3 块');
    expect(report).toMatch(/\[\d+\] <p> 「/);
    expect(report).toContain('原因: sanitize 整棵删 <noscript>');
    expect(report).toContain('原因: 疑似 Readability 未选中该容器');
    expect(report).toContain('原因: 疑似元数据/导航');
    expect(report).toContain('证据: 祖先链');
    expect(report).toContain('元数据/导航的缺失块（不该修，不计入正文缺失）');
    expect(report).toContain('部分缺失的块');
    expect(report).toContain('原页面在开启脚本时不渲染的 <noscript> 内容');
    expect(report).toContain('原页面被隐藏的缺失块');
    expect(report).toContain('无法判定的缺失块');
    expect(report).toContain('window.__folioDiagnostic');
  });

  it('says block comparison was skipped when the reader is not open', () => {
    const doc = createDoc('<p>Some page text.</p>');
    const report = diag.renderReport(diag.diagnose(doc));
    expect(report).toContain('块检查：未执行');
    expect(report).toContain('未做逐块比对');
  });
});

describe('run', () => {
  it('stores the JSON on globalThis and returns it', () => {
    const doc = createDoc('<article><p>Lead paragraph text.</p></article>');
    addReaderText(doc, 'Lead paragraph text.');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      const result = diag.run(doc);
      expect((globalThis as unknown as { __folioDiagnostic: DiagnosticResult }).__folioDiagnostic).toBe(
        result
      );
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });
});
