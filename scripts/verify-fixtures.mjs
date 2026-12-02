#!/usr/bin/env node
/**
 * Verify the committed article fixtures against their provenance manifest.
 *
 * Default (offline): sha256 of each file against `manifest.json`. This catches
 * an edited or truncated fixture — the "make the test green" failure mode.
 *
 * `--remote`: also re-fetch each revision's wikitext and compare its sha256.
 * Wikitext is immutable for a revision, so that hash is the identity anchor for
 * "this fixture really is that revision". The rendered HTML is checked only as
 * an interval: Wikimedia re-renders the same `oldid` after template, parser, or
 * skin changes, so byte equality would fail for reasons unrelated to the
 * fixture. Never writes a fixture or the manifest.
 *
 * Verdicts: `ok`, `fail` (identity or interval mismatch), and `inconclusive`
 * (revision deleted/revdel, or the network is unavailable). Inconclusive is not
 * a failure — "cannot verify" must not be reported as "fixture is wrong".
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { JSDOM, VirtualConsole } from 'jsdom';
import { Readability } from '@mozilla/readability';

const FIXTURES_DIR = fileURLToPath(new URL('../tests/fixtures/', import.meta.url));
const USER_AGENT = 'FolioFixtureVerifier/1.0 (offline test fixtures; contact: repository owner)';
const TOLERANCE = 0.2;

const remote = process.argv.includes('--remote');
const manifest = JSON.parse(readFileSync(join(FIXTURES_DIR, 'manifest.json'), 'utf8'));

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Measure formula text and body text exactly as the fixture test does:
 * characters, never element counts.
 */
function measure(html) {
  const doc = new JSDOM(html).window.document;
  const formulas = Array.from(doc.querySelectorAll('math'));
  return {
    mathElements: formulas.length,
    mathCharsTextContent: formulas.reduce((total, formula) => total + (formula.textContent?.length ?? 0), 0),
    bodyCharsTextContent: (doc.body.textContent ?? '').trim().length,
  };
}

/** Extract the article the way `src/content/extractor.ts` does. */
function extractArticle(raw) {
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
    throw new Error('Readability returned no content — possible interceptor page or changed page structure');
  }

  return article.content;
}

async function get(url) {
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return response.text();
}

async function verifyWikitext(entry) {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('prop', 'revisions');
  url.searchParams.set('revids', String(entry.oldid));
  url.searchParams.set('rvprop', 'content');
  url.searchParams.set('rvslots', 'main');
  url.searchParams.set('format', 'json');
  url.searchParams.set('formatversion', '2');

  const payload = JSON.parse(await get(url));
  const page = payload?.query?.pages?.[0];
  const content = page?.revisions?.[0]?.slots?.main?.content;

  if (!page || page.missing || typeof content !== 'string') {
    return {
      verdict: 'inconclusive',
      detail: `revision ${entry.oldid} is not retrievable (missing page, deleted revision, or revdel)`,
    };
  }

  const actual = sha256(content);
  if (actual === entry.wikitextSha256) return { verdict: 'ok', detail: 'wikitext sha256 matches' };
  return {
    verdict: 'fail',
    detail: `wikitext sha256 expected ${entry.wikitextSha256}, got ${actual} — fixture identity error`,
  };
}

async function verifyLivePage(entry) {
  const raw = await get(`https://en.wikipedia.org/w/index.php?oldid=${entry.oldid}`);
  const live = measure(extractArticle(raw));

  for (const key of ['mathCharsTextContent', 'bodyCharsTextContent']) {
    const expected = entry.baseline[key];
    const ratio = Math.abs(live[key] - expected) / expected;
    if (ratio > TOLERANCE) {
      return {
        verdict: 'fail',
        detail: `${key} expected about ${expected} (±20%), got ${live[key]} — possible interceptor page or the page structure changed`,
      };
    }
  }

  return {
    verdict: 'ok',
    detail: `live render: mathCharsTextContent ${live.mathCharsTextContent} / bodyCharsTextContent ${live.bodyCharsTextContent} (within ±20% of baseline)`,
  };
}

let failed = false;

for (const [name, entry] of Object.entries(manifest)) {
  console.log(`\n${name}`);

  let bytes;
  try {
    bytes = readFileSync(join(FIXTURES_DIR, name));
  } catch (error) {
    console.error(`  [fail] cannot read fixture: ${error.message}`);
    failed = true;
    continue;
  }

  const actualSha = sha256(bytes);
  if (actualSha === entry.sha256) {
    console.log(`  [ok] sha256 ${actualSha.slice(0, 12)}…`);
  } else {
    console.error(
      `  [fail] sha256 expected ${entry.sha256}, got ${actualSha} — fixture file was edited or the download was truncated`
    );
    failed = true;
  }

  console.log(
    `  baseline: ${entry.baseline.mathElements} math elements / ` +
      `${entry.baseline.mathCharsTextContent} mathCharsTextContent / ` +
      `${entry.baseline.bodyCharsTextContent} bodyCharsTextContent`
  );

  if (!entry.oldid || !entry.wikitextSha256) {
    console.log(
      '  [inconclusive] manifest has no revid/wikitextSha256 pair — cannot anchor this fixture to a revision'
    );
    continue;
  }

  if (!remote) continue;

  try {
    const identity = await verifyWikitext(entry);
    console.log(`  [${identity.verdict}] ${identity.detail}`);
    if (identity.verdict === 'fail') failed = true;

    const live = await verifyLivePage(entry);
    console.log(`  [${live.verdict}] ${live.detail}`);
    if (live.verdict === 'fail') failed = true;
  } catch (error) {
    console.log(`  [inconclusive] remote check did not complete: ${error.message}`);
  }
}

console.log('');
if (!remote) console.log('Local sha256 check only. Add --remote to verify wikitext identity and a fresh render.');
process.exitCode = failed ? 1 : 0;
