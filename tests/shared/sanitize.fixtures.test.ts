/**
 * Offline regression test on two real Wikipedia articles.
 *
 * The unit tests pin the sanitizer's rules; these fixtures pin that a whole real
 * page keeps its formula text end to end, without network access. Extraction
 * mirrors `src/content/extractor.ts` — if that config changes, this one has to
 * change with it or the test stops measuring production.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';
import { JSDOM, VirtualConsole } from 'jsdom';
import { Readability } from '@mozilla/readability';

import { sanitizeArticleHtml } from '../../src/shared/sanitize';

interface FixtureBaseline {
  /** Number of `<math>` elements, printed for cross-checking only. */
  mathElements: number;
  /** Sum of `math.textContent.length` — the number the reader loses. */
  mathCharsTextContent: number;
  /** Visible body text, printed for cross-checking only. */
  bodyCharsTextContent: number;
}

interface FixtureEntry {
  title: string;
  url: string;
  oldid: number;
  wikitextSha256: string;
  fetchedAt: string;
  license: string;
  sha256: string;
  baseline: FixtureBaseline;
}

// Vitest runs from the repository root, and `import.meta.url` is not a file URL
// inside its module runner.
const FIXTURES_DIR = join(process.cwd(), 'tests/fixtures');

const manifest = JSON.parse(
  readFileSync(join(FIXTURES_DIR, 'manifest.json'), 'utf8')
) as Record<string, FixtureEntry>;

/**
 * Parse a fixture the way a browser parses a page, then extract the article.
 *
 * `runScripts: 'dangerously'` matters: Vitest's jsdom environment already runs
 * scripts, and the fixtures must be parsed under the same `<noscript>` rule as
 * production. A JSDOM built without it parses `<noscript>` children as
 * elements — the reverse of what the reader gets.
 */
function extractArticle(raw: string): string {
  const dom = new JSDOM(raw, {
    url: 'https://en.wikipedia.org/',
    runScripts: 'dangerously',
    virtualConsole: new VirtualConsole(),
  });
  const article = new Readability(dom.window.document, {
    charThreshold: 500,
    classesToPreserve: ['code', 'pre', 'highlight', 'language-'],
    keepClasses: false,
  }).parse();

  if (!article?.content) {
    throw new Error(
      'Readability returned no content — fixture may be an interceptor page or the page structure changed'
    );
  }

  return article.content;
}

/**
 * Measure formula text and body text the same way the verify script does:
 * characters, never element counts. `<mi>` is a single character each, so a
 * count severely understates what a reader loses.
 */
function measure(html: string): FixtureBaseline {
  const doc = new JSDOM(html).window.document;
  const formulas = Array.from(doc.querySelectorAll('math'));

  return {
    mathElements: formulas.length,
    mathCharsTextContent: formulas.reduce((total, formula) => total + (formula.textContent?.length ?? 0), 0),
    bodyCharsTextContent: (doc.body.textContent ?? '').trim().length,
  };
}

describe.each(Object.entries(manifest))('fixture %s', (name, entry) => {
  const path = join(FIXTURES_DIR, name);

  it('matches its manifest sha256', () => {
    const actual = createHash('sha256').update(readFileSync(path)).digest('hex');
    expect(
      actual,
      `${name}: fixture file was changed or the download was truncated; manifest expects ${entry.sha256}`
    ).toBe(entry.sha256);
  });

  // Readability on a ~1 MB article takes about a second; coverage
  // instrumentation multiplies that past the 5 s default.
  it('keeps all formula text through sanitize', () => {
    const articleHtml = extractArticle(readFileSync(path, 'utf8'));
    const before = measure(articleHtml);
    const sanitizedHtml = sanitizeArticleHtml(articleHtml);
    if (sanitizedHtml === null) {
      throw new Error(`${name}: sanitizer did not reach a fixed point`);
    }
    const after = measure(sanitizedHtml);

    // `console.*` is hidden for passing tests by this reporter; stdout is not,
    // and these numbers are meant to be pasted into a review.
    process.stdout.write(
      `[fixture] ${name}: math elements ${before.mathElements} → ${after.mathElements}; ` +
        `mathCharsTextContent ${before.mathCharsTextContent} → ${after.mathCharsTextContent}; ` +
        `bodyCharsTextContent ${before.bodyCharsTextContent}; ` +
        `baseline ${entry.baseline.mathElements} elements / ` +
        `${entry.baseline.mathCharsTextContent} mathCharsTextContent / ` +
        `${entry.baseline.bodyCharsTextContent} bodyCharsTextContent\n`
    );

    // Two guards first: after === before is also true when both are zero, which
    // is what an interceptor page or a changed layout would produce. Say the
    // fixture is suspect, not the sanitizer.
    expect(
      before.mathCharsTextContent,
      `${name}: no formula text was extracted — fixture may be an interceptor page or the page structure changed`
    ).toBeGreaterThan(0);
    expect(
      before.bodyCharsTextContent,
      `${name}: body text is implausibly short — fixture may be an interceptor page or the page structure changed`
    ).toBeGreaterThan(Math.floor(entry.baseline.bodyCharsTextContent * 0.8));

    expect(after.mathCharsTextContent, `${name}: sanitize dropped formula text`).toBe(before.mathCharsTextContent);
  }, 30_000);
});
