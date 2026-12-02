/**
 * Shared HTML Sanitizer
 *
 * One sanitizer for every place article HTML is turned back into live DOM:
 * the reader view (`dangerouslySetInnerHTML`) and the print document. Before
 * this existed the two paths disagreed — print stripped scripts and event
 * handlers, the reader did not — which hid an assumption that the source page
 * is always benign. Both now go through the same function.
 *
 * The HTML is parsed with DOMParser, which produces an *inert* document: no
 * script runs, no image is fetched, no `on*` handler fires while we walk it.
 * We only ever look at attributes and remove nodes, then hand back a string.
 *
 * Threat model: the input comes from a page the user is already looking at, so
 * this is defense in depth and path consistency, not privilege escalation. It
 * removes the easy payloads (inline handlers, `javascript:` links, fixed
 * positioning that would escape the reader column) so a later refactor cannot
 * quietly reintroduce them on one path only.
 */

/**
 * Elements dropped entirely — subtree included.
 *
 * A `<form>` can submit elsewhere and a `<base>` rewrites every relative URL
 * in the fragment, so both go rather than get unwrapped. SVG is removed as a
 * whole subtree because it carries its own scripting surface (`<script>`
 * inside `<svg>`, `<animate attributeName=href>`, event attributes that are
 * not spelled `on*`).
 *
 * MathML is kept, because it is *visible article text*: dropping `<math>` cuts
 * `E=mc2` out of a sentence and leaves the sentence grammatical, so the reader
 * never sees that something is missing. It is not kept tag by tag, though —
 * see `MATHML_ALLOWED_TAGS`. Every element in the MathML namespace has to be
 * on that allowlist or the subtree goes, because the scripting surface is not
 * a fixed set of tag names: `<annotation-xml>` can flip the parser back into
 * HTML and admit a `<script>`, and `mglyph`/`malignmark`/`maligngroup` let the
 * parser re-enter HTML in ways that differ between the two parse passes — the
 * mXSS shape, where the tree we sanitized is clean and the re-parsed bytes are
 * not:
 *
 *     <math><mtext><table><mglyph><style><!--</style><img title="--><img
 *     src=1 onerror=alert(1)>">      // first parse: onerror sits inside a
 *                                    // title value; re-parsing turns it into
 *                                    // a live <img onerror> attribute
 *
 * A blacklist would have to name each of those tags and every tag a future
 * parser revision treats specially. The allowlist is closed by construction.
 * Plain `<annotation>` holds text, not markup, and stays.
 */
const DANGEROUS_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'FORM',
  'SVG',
  'LINK',
  'META',
  'BASE',
  'TEMPLATE',
]);

/** Namespace of the document's own elements, and of every ordinary tag. */
const HTML_NS = 'http://www.w3.org/1999/xhtml';

/** Namespace the HTML parser assigns to `<math>` and everything inside it. */
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';

/**
 * Stabilization budget. Each pass only removes nodes or attributes, so the
 * output converges rather than cycles; real fragments settle in one or two
 * passes, and five leaves room for a parser that needs another look.
 */
const MAX_SANITIZE_PASSES = 5;

/**
 * Absolute ceiling for a caller-supplied budget. This is a defense bound, not a
 * setting: no caller has a reason to ask for more, and a large number here
 * would only delay the fail-closed answer.
 */
const MAX_SANITIZE_PASS_HARD_CAP = 10;

/**
 * MathML elements that survive — the layout and text vocabulary a formula
 * needs, and nothing that can carry markup.
 *
 * The list is deliberately the presentation vocabulary, not everything the spec
 * names. `mstyle`, `mpadded` and `mphantom` are on it because Wikipedia's
 * renderer wraps most formulas in them: omitting one silently deletes the text
 * inside it, which is the exact bug this allowlist exists to prevent. `mglyph`,
 * `malignmark`, `maligngroup` and `annotation-xml` stay off it — they are the
 * tags the HTML parser treats specially, and a parser revision can add more.
 *
 * Compared against the lowercased tag name because foreign content reports it
 * verbatim (`mi`, `mtext`), not uppercased the way HTML elements are.
 */
const MATHML_ALLOWED_TAGS = new Set([
  'math',
  'mi',
  'mo',
  'mn',
  'ms',
  'mtext',
  'mspace',
  'mrow',
  'mfrac',
  'msqrt',
  'mroot',
  'msup',
  'msub',
  'msubsup',
  'munder',
  'mover',
  'munderover',
  'mtable',
  'mtr',
  'mtd',
  'mstyle',
  'mpadded',
  'mphantom',
  'menclose',
  'merror',
  'mmultiscripts',
  'mprescripts',
  'none',
  'semantics',
  'annotation',
]);

/**
 * Presentational and positional attributes removed from every element.
 *
 * `style` alone is enough to break the reader: `position:fixed` escapes the
 * column and paints over the toolbar, `z-index` stacks a fake dialog on top.
 * `width`/`height` do the same thing without CSS. `class` and `id` are dropped
 * so page CSS (and page scripts watching the DOM) cannot reach into ours.
 *
 * `srcset`/`sizes` go because they let the page choose which pixels load and at
 * what cost, which is the reader's decision to make, not the source page's. The
 * print page therefore has no `srcset` to recover from — see the note on
 * `LAZY_URL_ATTRS`, which is the only other source it may promote.
 */
const STRIPPED_ATTRS = new Set([
  'style',
  'class',
  'id',
  'width',
  'height',
  'loading',
  'srcset',
  'sizes',
  'decoding',
]);

/** Attributes whose value is a URL and therefore needs a scheme check. */
const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'poster']);

/**
 * Attributes lazy-loading libraries park the real image URL in.
 *
 * They hold a URL but are spelled `data-*`, so `URL_ATTRS` never matched them
 * and they reached the print page unchecked — where `resolveLazySrc` copied one
 * straight into a live `src`, making the print path the only place in the
 * pipeline where a page-controlled URL entered the document without a scheme
 * check. They are checked as `src` because promotion into `src` is their only
 * use, and `data:` is a legitimate value for a `src` but not for a promoted one.
 */
const LAZY_URL_ATTRS = new Set([
  'data-src',
  'data-original',
  'data-lazy-src',
  'data-actualsrc',
  'data-echo',
  'data-lazy',
]);

/** Schemes an article may point at. */
const SAFE_SCHEMES = new Set(['http', 'https']);

/** A scheme only counts as such when it starts the value: `/a:b` is a path. */
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):/i;

/** Inline `data:` images are legitimate article content. `data:text/html` is not. */
const DATA_IMAGE_RE = /^data:image\//i;

/** Named references that browsers decode inside a URL before resolving it. */
const NAMED_ENTITIES: Record<string, string> = {
  colon: ':',
  tab: '\t',
  newline: '\n',
};

/**
 * ASCII control characters and space - stripped before a scheme check.
 *
 * Matching control characters is the whole point: browsers ignore them when
 * resolving a URL, so a tab inside `java<TAB>script:` and a leading NUL have to
 * be seen through rather than passed on.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0020\u007F]/g;

function fromCodePoint(code: number): string {
  // Lone surrogates and out-of-range values would throw; they are never valid
  // in a URL anyway, so drop them.
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

/**
 * Decode the entity forms a URL check has to see through.
 *
 * DOMParser already decodes well-formed references, so this is belt and
 * braces for a payload that survived as a literal `&#106;avascript:` — the
 * browser decodes it a second time at navigation time. The trailing `;` is
 * optional because browsers accept `&#106avascript:` and decode the digits
 * before the scheme even starts.
 */
function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec) => fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

/**
 * Normalize a URL value the way a browser would before it picks a scheme.
 *
 * `"  jAvAsCrIpT:alert(1)"`, `"java\tscript:alert(1)"` and a leading NUL all
 * resolve to `javascript:alert(1)`. The normalized value is used only for the
 * decision — the attribute itself is never rewritten, so a legitimate URL
 * keeps its original bytes.
 */
function normalizeForSchemeCheck(raw: string): string {
  const withoutControls = raw.replace(CONTROL_CHARS_RE, '');
  return decodeEntities(withoutControls).replace(CONTROL_CHARS_RE, '');
}

/**
 * Decide whether a URL-bearing attribute may keep its value.
 *
 * A value with no scheme (`/img.png`, `#section`, `//cdn/x`) is relative and
 * resolves to the page's own http(s) origin, so it is safe to keep.
 */
function isSafeUrlValue(raw: string, attrName: string): boolean {
  const value = normalizeForSchemeCheck(raw);
  if (value === '') return true;

  const match = SCHEME_RE.exec(value);
  if (!match) return true;

  const scheme = match[1].toLowerCase();
  if (SAFE_SCHEMES.has(scheme)) return true;

  // A `data:` image on a `src` is normal article content (inline screenshots,
  // pasted data URIs). It is loaded in a media context that never parses it as
  // a document, so even `data:image/svg+xml` cannot script there. `data:` on
  // `href` is a different story — navigating to it is a document load — and
  // stays blocked.
  if (scheme === 'data' && attrName === 'src') {
    return DATA_IMAGE_RE.test(value);
  }

  return false;
}

/**
 * Decide whether a URL-bearing value may be kept, and hand back the value to use.
 *
 * Returns `raw` unchanged when it is safe and `null` when it is not. Exported so
 * the one place a page-controlled URL becomes a live attribute decides its
 * scheme — the print page promoting a lazy-load attribute into `src` included —
 * instead of each path re-implementing the policy and drifting.
 */
export function sanitizeUrlValue(raw: string, attrName: string): string | null {
  return isSafeUrlValue(raw, attrName) ? raw : null;
}

interface SanitizePassResult {
  /** Serialized body after this pass removed everything it found. */
  html: string;
  /** Whether the input held elements outside the HTML namespace. */
  foreign: boolean;
}

/**
 * One parse → strip → serialize pass.
 *
 * `foreign` is reported because MathML (and anything else non-HTML) is the only
 * place a second parse can disagree with the first; a plain HTML fragment
 * serializes to a form that reads back the same.
 */
function sanitizePass(html: string): SanitizePassResult {
  // DOMParser builds a document that is never navigated, so nothing in it runs.
  const parsed = new DOMParser().parseFromString(html, 'text/html');

  let foreign = false;
  const doomed: Element[] = [];

  for (const element of Array.from(parsed.querySelectorAll('*'))) {
    // Foreign content reports its tag name verbatim (`svg`, `foreignObject`),
    // so compare case-insensitively. The uppercasing is a defense, not
    // cosmetics: `<svg>` has the tag name `svg`, and without it the set below
    // would never match. Do not "simplify" it away in a refactor.
    const tagName = element.tagName.toUpperCase();

    // MathML is decided by namespace, not by tag name. `<math><script>` is a
    // MathML-namespace `script`, so an HTML tag list is the wrong gate for it;
    // anything in that namespace that is not plain formula layout goes, and
    // takes its subtree with it (annotation-xml, mglyph, malignmark, …).
    if (element.namespaceURI === MATHML_NS) {
      foreign = true;
      if (!MATHML_ALLOWED_TAGS.has(element.tagName.toLowerCase())) {
        doomed.push(element);
        continue;
      }
    } else if (element.namespaceURI !== HTML_NS) {
      // SVG is already in DANGEROUS_TAGS; any other foreign namespace is not
      // something the HTML parser produces for article content, so it gets no
      // benefit of the doubt.
      foreign = true;
      doomed.push(element);
      continue;
    } else if (DANGEROUS_TAGS.has(tagName)) {
      doomed.push(element);
      continue;
    }

    for (const attr of Array.from(element.attributes)) {
      const name = attr.name.toLowerCase();

      if (name.startsWith('on') || STRIPPED_ATTRS.has(name)) {
        element.removeAttribute(attr.name);
        continue;
      }

      if (URL_ATTRS.has(name) && sanitizeUrlValue(attr.value, name) === null) {
        element.removeAttribute(attr.name);
        continue;
      }

      if (LAZY_URL_ATTRS.has(name) && sanitizeUrlValue(attr.value, 'src') === null) {
        element.removeAttribute(attr.name);
      }
    }
  }

  // Remove after the walk: a dangerous element's descendants are still in the
  // snapshot, and stripping attributes on an already-detached node is a no-op.
  for (const element of doomed) {
    element.remove();
  }

  // head is dropped wholesale — a fragment never needs <title> or <meta>.
  return { html: parsed.body.innerHTML, foreign };
}

/**
 * Strip scripts, event handlers, hostile URLs and layout escapes from an
 * article HTML fragment.
 *
 * Content-bearing markup (`p`, headings, lists, quotes, `a[href]`, `img[src]`,
 * `pre`/`code`, tables, figures, inline text elements) is preserved as-is.
 * MathML is preserved because it is visible text; see `MATHML_ALLOWED_TAGS`.
 *
 * The bytes are sanitized, not the tree: a fragment can have a clean tree in
 * the first parse and turn hostile in the second one (mXSS — the payload hides
 * inside an attribute value until a parser-context change rewrites the tree).
 * The reader parses the *output*, so a pass continues until its own output
 * re-parses unchanged. That makes the function idempotent by construction.
 *
 * @param html - Untrusted HTML, typically Readability output
 * @param maxPasses - Stabilization budget; tests lower it to exercise the
 *   fail-closed path. Production callers omit it.
 * @returns A sanitized HTML string; `''` when the input is empty; `null` when
 *   the budget runs out before the output proves stable
 */
export function sanitizeArticleHtml(
  html: string,
  maxPasses: number = MAX_SANITIZE_PASSES
): string | null {
  if (typeof html !== 'string' || html.length === 0) return '';

  const limit = Math.min(maxPasses, MAX_SANITIZE_PASS_HARD_CAP);
  let current = html;
  for (let pass = 0; pass < limit; pass++) {
    const { html: sanitized, foreign } = sanitizePass(current);
    // HTML-only fragments are already in the parser's normalized form, so the
    // first pass is the fixed point. Foreign content is not: serializing can
    // move a node across a MathML integration point, and the next parse then
    // reads the same bytes as a different tree.
    if (!foreign || sanitized === current) return sanitized;
    current = sanitized;
  }

  // Fail closed. The last pass's output has never been re-parsed and proven
  // stable, so returning it would hand the reader exactly the unverified bytes
  // this loop exists to reject — the mXSS shape is clean on the parse we just
  // did and hostile on the next one. `null` is distinct from `''`: empty input
  // is an empty article, this is "could not prove the result safe".
  console.warn(
    `[Reader] HTML did not reach a stable sanitized form in ${limit} passes; dropping it`
  );
  return null;
}
