/**
 * Known-answer fixture for the console diagnostic script.
 *
 * The PG reading (0 missing blocks) only proves the script does not over-report.
 * It says nothing about whether each *bucket* is right. This fixture builds a
 * controlled page with one block per expected bucket, runs the real diagnostic
 * over it, and asserts both the per-block verdicts and the bucket totals.
 *
 * The page under test (all blocks are visible unless stated):
 *
 *   1. body paragraph, long sentence, ends with a period  -> present
 *   2. paragraph inside <form>                            -> 正文缺失, verified
 *   3. <div class="formula"><math>…</math></div>           -> 正文缺失, verified
 *   4. block inside display:none                           -> 隐藏
 *   5. short link inside <nav>                             -> 元数据
 *   6. short cell inside <td>                              -> 元数据
 *   7. long sentence inside <td>                           -> 正文缺失 (prose wins)
 *   8. the same paragraph twice                            -> 重复组
 *
 * jsdom has no layout engine, so the fixture stands in for the browser's
 * layout pass (see `setLayout`).
 *
 * Units: this file measures with **textContent** (jsdom has no innerText
 * layout). The snapshot chain in docs/diagnostics uses **innerText**. The two
 * are not interchangeable; see docs/diagnostics/README.md.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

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
  dangerousInBlock: string;
  category: string;
  layout: { offsetHeight: number; clientRects: number; visible: boolean } | null;
  hidingAncestor: string;
  metadata: string;
  matchedRatio: number | null;
  noscript: { children: number; containsMarkup: boolean } | null;
  verdict: string;
  reason: string;
  detail: string;
  evidence: string;
}

interface DiagnosticResult {
  original: { source: string; chars: number; words: number; blockChars: number; blocks: number };
  reader: { available: boolean; chars: number; words: number; problem: string };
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
  diagnose(doc: Document): DiagnosticResult;
  classifyMissingBlock(
    element: Element,
    text: string,
    body: HTMLElement,
    context: Record<string, unknown>
  ): { kind: string; reasonCode?: string; detail: string } | null;
  collectOriginalBlocks(doc: Document): { text: string; element: Element }[];
  renderReport(result: DiagnosticResult): string;
}

let diag: DiagnosticApi;

/** The one paragraph the reader actually shows. */
const LEAD_TEXT =
  'The reader keeps this lead paragraph in full, because it is ordinary body ' +
  'prose that ends with a sentence and is therefore longer than eighty characters.';

const FORM_TEXT = 'Subscribe to the newsletter to receive the weekly issue in your inbox.';
const MATH_FORMULA = 'x+y';
const HIDDEN_TEXT = 'This appendix note is hidden by the page and never appears on screen.';
const NAV_TEXT = 'Home';
const TABLE_META = 'arXiv:1706.03762v7 [cs.CL]';
const TABLE_PROSE =
  'This cell carries a complete explanatory sentence that belongs to the article body, ' +
  'so it must not be downgraded to metadata.';
const DUPLICATED_TEXT = 'This closing note appears twice in the page body.';

const FIXTURE_HTML = `
  <article>
    <p id="lead">${LEAD_TEXT}</p>
    <div id="form-wrap"><form id="subscribe"><p>${FORM_TEXT}</p></form></div>
    <div class="formula" id="eq"><math><mrow><mi>x</mi><mo>+</mo><mi>y</mi></mrow></math></div>
    <div id="hidden-note" style="display: none"><p>${HIDDEN_TEXT}</p></div>
    <nav id="site-nav"><a href="/">${NAV_TEXT}</a></nav>
    <table id="meta">
      <tbody>
        <tr><td>${TABLE_META}</td></tr>
        <tr><td>${TABLE_PROSE}</td></tr>
      </tbody>
    </table>
    <p class="closing">${DUPLICATED_TEXT}</p>
    <p class="closing">${DUPLICATED_TEXT}</p>
  </article>
`;

beforeAll(async () => {
  (globalThis as unknown as Record<string, unknown>).__FOLIO_DIAG_MANUAL = true;
  await import('../../scripts/diagnose-extraction.js');
  diag = (globalThis as unknown as { __folioDiag: DiagnosticApi }).__folioDiag;
});

function createFixture(): Document {
  const doc = document.implementation.createHTMLDocument('Known-answer fixture');
  doc.body.innerHTML = FIXTURE_HTML;
  return doc;
}

/**
 * Stand in for the browser's layout pass: every element has a box except the
 * ones inside the display:none container.
 */
function setLayout(doc: Document): void {
  for (const element of Array.from(doc.querySelectorAll('*'))) {
    const visible = !element.closest('#hidden-note');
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

function addReaderText(doc: Document, text: string): void {
  const host = doc.createElement('div');
  host.id = 'ai-reader-host';
  doc.body.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const paragraph = doc.createElement('p');
  paragraph.textContent = text;
  shadow.appendChild(paragraph);
}

function findBlock(blocks: DiagnosticEntry[], needle: string): DiagnosticEntry {
  const found = blocks.find((block) => block.preview.includes(needle));
  if (!found) throw new Error(`no block matched "${needle}"`);
  return found;
}

describe('known-answer fixture', () => {
  it('puts every controlled block in its expected bucket', () => {
    const doc = createFixture();
    setLayout(doc);
    addReaderText(doc, LEAD_TEXT);
    const result = diag.diagnose(doc);

    // 1. body paragraph — the reader shows it.
    const lead = findBlock(result.blocks, 'The reader keeps this lead paragraph');
    expect(lead.present).toBe(true);
    expect(lead.category).toBe('present');

    // 2. <form> body text — sanitize drops the subtree, so it is verified.
    const form = findBlock(result.missingBlocks, 'Subscribe to the newsletter');
    expect(form.category).toBe('visible');
    expect(form.verdict).toBe('verified');
    expect(form.reason).toBe('sanitize 整棵删 <form id="subscribe">');
    expect(form.dangerousAncestor).toBe('<form id="subscribe">');

    // 3. a standalone formula — the whole block comes from a <math> subtree.
    const formula = findBlock(result.missingBlocks, MATH_FORMULA);
    expect(formula.category).toBe('visible');
    expect(formula.verdict).toBe('verified');
    expect(formula.reason).toBe('sanitize 整棵删 <math>');
    expect(formula.dangerousInBlock).toBe('<math>');

    // 4. display:none block — the page hid it, so deletion loses nothing.
    const hidden = findBlock(result.hiddenBlocks, 'This appendix note is hidden');
    expect(hidden.category).toBe('hidden');
    expect(hidden.hidingAncestor).toContain('display:none');
    expect(hidden.layout?.visible).toBe(false);

    // 5. short nav link — navigation, not body loss.
    const nav = findBlock(result.metadataBlocks, NAV_TEXT);
    expect(nav.category).toBe('metadata');
    expect(nav.metadata).toContain('<nav id="site-nav">');
    expect(nav.reason).toContain('疑似元数据/导航');

    // 6. short table cell — metadata.
    const tableMeta = findBlock(result.metadataBlocks, TABLE_META);
    expect(tableMeta.category).toBe('metadata');
    expect(tableMeta.metadata).toContain('<td>');
    expect(tableMeta.metadata).toContain('不含句号');

    // 7. long sentence in a table cell — the reverse feature wins, so this is
    //    body text even though it lives in a <td>.
    const tableProse = findBlock(result.missingBlocks, 'This cell carries a complete');
    expect(tableProse.category).toBe('visible');
    expect(tableProse.verdict).toBe('inferred');
    expect(tableProse.metadata).toBe('');

    // 8. the repeated paragraph — listed separately and not counted as loss.
    expect(result.duplicateBlocks).toEqual([
      { preview: DUPLICATED_TEXT, occurrences: 2, present: false },
    ]);
    expect(result.totals.duplicateGroups).toBe(1);
    const duplicated = result.blocks.filter((block) => block.duplicate);
    expect(duplicated).toHaveLength(2);
    expect(duplicated[0].occurrences).toBe(2);
    expect(result.missingBlocks.some((block) => block.preview === DUPLICATED_TEXT)).toBe(false);
    expect(result.metadataBlocks.some((block) => block.preview === DUPLICATED_TEXT)).toBe(false);
  });

  it('adds up: every unique block lands in exactly one bucket', () => {
    const doc = createFixture();
    setLayout(doc);
    addReaderText(doc, LEAD_TEXT);
    const result = diag.diagnose(doc);
    const totals = result.totals;

    expect(totals.originalBlocks).toBe(9);
    expect(totals.uniqueBlocks).toBe(8);
    expect(totals.uniquePresent).toBe(1);

    expect(totals.missingVisible).toBe(3);
    expect(totals.missingMetadata).toBe(2);
    expect(totals.missingHidden).toBe(1);
    expect(totals.missingPartial).toBe(0);
    expect(totals.missingNoscript).toBe(0);
    expect(totals.missingUnclassified).toBe(0);
    expect(totals.duplicateGroups).toBe(1);

    // The duplicate group is not a missing bucket, so it is added back here.
    expect(
      totals.uniquePresent +
        totals.missingVisible +
        totals.missingMetadata +
        totals.missingHidden +
        totals.missingPartial +
        totals.missingNoscript +
        totals.missingUnclassified +
        totals.duplicateGroups
    ).toBe(totals.uniqueBlocks);

    // Verified (sanitize) vs inferred (ancestor chain only).
    expect(totals.verifiedMissing).toBe(2);
    expect(totals.inferredMissing).toBe(4);
  });

  it('reports the fixture with the same field names the snapshot uses', () => {
    const doc = createFixture();
    setLayout(doc);
    addReaderText(doc, LEAD_TEXT);
    const result = diag.diagnose(doc);
    const report = diag.renderReport(result);

    expect(report).toContain('缺失分类：正文缺失 3 / 部分缺失 0 / 元数据导航 2 / 不损失可见内容 1（noscript 0 / 原页面隐藏 1） / 无法判定 0');
    expect(report).toContain('已核（DANGEROUS_TAGS 命中，sanitize 必然整棵删除）：2 块');
    expect(report).toContain('推断（块确实不在阅读模式里，但原因只能从祖先链推测）：4 块');
    expect(report).toContain('原因: sanitize 整棵删 <form id="subscribe">');
    expect(report).toContain('原因: sanitize 整棵删 <math>');
  });

  it('measures formulas with textContent, the fixture口径', () => {
    const doc = createFixture();
    const mathChars = Array.from(doc.querySelectorAll('math')).reduce(
      (sum, element) => sum + (element.textContent ?? '').length,
      0
    );
    expect(mathChars).toBe(MATH_FORMULA.length);
  });
});

/**
 * Replay the recorded 127 body-missing blocks of the Navier–Stokes snapshot
 * through the classifier, rebuilding each block's ancestor chain from the
 * snapshot's own `ancestorChain` strings. No network, no browser.
 *
 * This is the "127 blocks must stay body-missing" regression. Any block the
 * new classifier moves out of the body bucket fails here.
 */
describe('127-block offline regression', () => {
  const snapshot = JSON.parse(
    readFileSync(resolve(process.cwd(), 'docs/diagnostics/before-navier-stokes-1388797352-7618cc88b7f2.json'), 'utf8')
  ) as {
    blocks: {
      id: string;
      textStart40: string;
      charsNormalized: number;
      sentenceCount: number;
      ancestorChain: string[];
    }[];
  };

  /**
   * The fixture keeps only the first 40 characters plus the true length. For
   * classification we reconstruct a text of the recorded length: the prefix
   * followed by padding. That preserves the length-based rules (short vs long)
   * without inventing the missing prose.
   */
  function replayText(block: { textStart40: string; charsNormalized: number }): string {
    const prefix = block.textStart40;
    if (prefix.length >= block.charsNormalized) return prefix;
    return prefix + 'x'.repeat(block.charsNormalized - prefix.length);
  }

  function buildChain(doc: Document, chain: string[]): Element {
    let parent: Element = doc.body;
    for (const descriptor of chain.slice().reverse()) {
      const element = doc.createElement(descriptorTag(descriptor));
      const idMatch = descriptor.match(/#([^.#]+)/);
      if (idMatch) element.id = idMatch[1];
      const classMatch = descriptor.match(/\.[^.#]+/g);
      if (classMatch) {
        element.className = classMatch.map((token) => token.slice(1)).join(' ');
      }
      parent.appendChild(element);
      parent = element;
    }
    return parent;
  }

  function descriptorTag(descriptor: string): string {
    const match = descriptor.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
    return match ? match[1] : 'div';
  }

  it('keeps every recorded body-missing block in the body bucket', () => {
    const doc = document.implementation.createHTMLDocument('127 replay');
    const moves: { id: string; kind: string; detail: string }[] = [];
    for (const block of snapshot.blocks) {
      const element = buildChain(doc, block.ancestorChain);
      const decision = diag.classifyMissingBlock(element, replayText(block), doc.body, {
        length: block.charsNormalized,
        sentenceCount: block.sentenceCount,
      });
      if (decision) moves.push({ id: block.id, kind: decision.kind, detail: decision.detail });
    }
    expect(moves).toEqual([]);
  });

  it('puts the five GitHub 404 blocks into the navigation bucket', () => {
    // Scope: this fixture only asserts the classifier's decision on the given
    // blocks. It does not cover DOM traversal or the extraction pipeline.
    const gh = JSON.parse(
      readFileSync(resolve(process.cwd(), 'docs/diagnostics/supporting-github-404-nogit-0aee5bfd2989.json'), 'utf8')
    ) as { blocks: { id: string; textStart40: string; ancestorChain: string[] }[] };

    const results = gh.blocks.map((block) => {
      const doc = document.implementation.createHTMLDocument('gh replay');
      const element = buildChain(doc, block.ancestorChain);
      return {
        id: block.id,
        decision: diag.classifyMissingBlock(element, replayText(block), doc.body, {}),
      };
    });
    for (const result of results) {
      expect(result.decision?.kind, result.id).toBe('navigation');
    }
  });
});
