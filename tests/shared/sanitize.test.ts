/**
 * Unit tests for the shared article HTML sanitizer
 *
 * The sanitizer is the single gate between untrusted page HTML and live DOM on
 * both the reader and the print path, so these tests cover the payloads that
 * actually matter: inline handlers, script-bearing elements, URL schemes and
 * layout escapes.
 */

import { describe, it, expect } from 'vitest';
import { sanitizeArticleHtml, sanitizeUrlValue } from '../../src/shared/sanitize';

/**
 * Sanitizer output for a fragment expected to stabilize.
 *
 * `null` is the fail-closed result (the output never proved stable), so a test
 * about the normal path must fail loudly rather than pass `null` onward.
 */
function sanitized(html: string): string {
  const out = sanitizeArticleHtml(html);
  if (out === null) throw new Error('sanitizer did not reach a fixed point');
  return out;
}

/** Parse sanitized output back into a document so assertions can query it. */
function parse(html: string): Document {
  return new DOMParser().parseFromString(sanitized(html), 'text/html');
}

/**
 * Parse the bytes the reader would actually receive, without sanitizing again.
 *
 * The mXSS shape is invisible to the tree the sanitizer walked: the first parse
 * hides the payload in an attribute value, a parser-context change on the
 * second parse turns it into live content. A gate on the walked tree reports
 * green on exactly those bytes, so this one runs on the serialized output.
 */
function reparse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

/** Attributes whose value the reader may navigate or load from. */
const URL_BEARING_ATTRS = new Set(['href', 'src', 'xlink:href']);

/**
 * Assert a re-parsed tree carries no active content: no scripting/embedded
 * elements, no event handlers, no hostile URL schemes.
 */
function expectNoActiveContent(html: string): void {
  const doc = reparse(html);

  expect(doc.querySelectorAll('script, style, iframe, object, embed')).toHaveLength(0);
  // Foreign elements that can flip the parser back into HTML.
  expect(doc.querySelectorAll('annotation-xml, mglyph, malignmark')).toHaveLength(0);

  for (const element of Array.from(doc.querySelectorAll('*'))) {
    for (const attr of Array.from(element.attributes)) {
      const name = attr.name.toLowerCase();
      expect(name.startsWith('on')).toBe(false);

      if (!URL_BEARING_ATTRS.has(name)) continue;
      // Browsers ignore control characters when resolving a URL, so the gate
      // has to see through them too.
      // eslint-disable-next-line no-control-regex
      const value = attr.value.replace(/[\u0000-\u0020\u007f]/g, '').toLowerCase();
      expect(value.startsWith('javascript:')).toBe(false);
      expect(value.startsWith('data:')).toBe(false);
    }
  }
}

/**
 * The mglyph mXSS vector. On the first parse `onerror` is text inside a `title`
 * attribute value; the serialized form re-parses into a different tree, which
 * is the parse the reader performs.
 */
const MATHML_MXSS_VECTOR =
  '<math><mtext><table><mglyph><style><!--</style><img title="--><img src=1 onerror=alert(1)>">';

/** Hostile inputs the round-trip gate runs over. */
const HOSTILE_FRAGMENTS = [
  '<p onclick="alert(1)" style="position:fixed">文本</p>',
  '<script>alert(1)</script><style>b{}</style>',
  '<svg onload="alert(1)"><script>alert(2)</script><a xlink:href="javascript:alert(3)">x</a></svg>',
  '<iframe src="https://evil.test"></iframe><object data="x"></object><embed src="y">',
  '<a href="javascript:alert(1)">click</a><img src="javascript:alert(2)" onerror="alert(3)">',
  '<a href="&#106;avascript:alert(1)">entity</a>',
  '<math><script>alert(1)</script><mi>x</mi></math>',
  '<math href="javascript:alert(1)" onload="alert(1)"><mi>x</mi></math>',
  '<math><annotation-xml encoding="text/html"><script>alert(1)</script><p>x</p></annotation-xml><mi>E</mi></math>',
  '<math><mtext><style><img src=x onerror=alert(1)></style></mtext></math>',
  MATHML_MXSS_VECTOR,
];

describe('sanitizeArticleHtml', () => {
  describe('event handlers', () => {
    it('removes an inline onerror handler from an image', () => {
      const doc = parse('<img src="http://example.com/x" onerror="window.__XSS__=true" alt="a">');
      const img = doc.querySelector('img');
      expect(img).not.toBeNull();
      expect(img?.hasAttribute('onerror')).toBe(false);
      // The image itself is legitimate and must survive.
      expect(img?.getAttribute('src')).toBe('http://example.com/x');
    });

    it('removes every on* attribute regardless of case', () => {
      const doc = parse('<p ONCLICK="a()" onMouseOver="b()" onfocus="c()">正文</p>');
      const p = doc.querySelector('p');
      expect(p?.hasAttribute('onclick')).toBe(false);
      expect(p?.hasAttribute('onmouseover')).toBe(false);
      expect(p?.hasAttribute('onfocus')).toBe(false);
      expect(p?.textContent).toBe('正文');
    });

    it('removes handlers from every element, not just the first', () => {
      const out = sanitized(
        '<p onclick="a()">1</p><p onclick="b()">2</p><span onmouseenter="c()">3</span>'
      );
      expect(out).not.toMatch(/on[a-z]+=/i);
    });
  });

  describe('dangerous elements', () => {
    it('removes script and style elements entirely', () => {
      const out = sanitized('<p>keep</p><script>alert(1)</script><style>body{}</style>');
      expect(out).not.toMatch(/<script/i);
      expect(out).not.toMatch(/<style/i);
      expect(out).toContain('keep');
    });

    it('removes iframe, object, embed and form', () => {
      const out = sanitized(
        '<p>keep</p><iframe src="https://evil.test"></iframe><object data="x.swf"></object><embed src="y"><form action="https://evil.test"><input name="q"></form>'
      );
      expect(out).not.toMatch(/<(iframe|object|embed|form)/i);
      expect(out).not.toMatch(/<input/i);
      expect(out).toContain('keep');
    });

    it('removes a base element that would rewrite relative urls', () => {
      const out = sanitized('<base href="https://evil.test/"><p>keep</p>');
      expect(out).not.toMatch(/<base/i);
      expect(out).not.toContain('evil.test');
    });

    it('removes svg subtrees, which carry their own scripting surface', () => {
      const out = sanitized(
        '<p>keep</p><svg><script>alert(1)</script><text>visible</text></svg>'
      );
      expect(out).not.toMatch(/<svg/i);
      expect(out).not.toMatch(/<script/i);
      expect(out).not.toMatch(/<text/i);
      expect(out).toContain('keep');
    });

    it('removes link, meta and template', () => {
      const out = sanitized(
        '<link rel="stylesheet" href="https://evil.test/x.css"><meta http-equiv="refresh" content="0;url=https://evil.test"><template><p>hidden</p></template><p>keep</p>'
      );
      expect(out).not.toMatch(/<(link|meta|template)/i);
      expect(out).not.toContain('hidden');
      expect(out).toContain('keep');
    });

    it('drops link and meta that the parser relocates into head', () => {
      const out = sanitized('<title>evil</title><meta name="x" content="y"><p>keep</p>');
      expect(out).not.toMatch(/<(title|meta)/i);
      expect(out).toContain('keep');
    });
  });

  describe('MathML', () => {
    // MathML is visible text. Removing it cut `E=mc2` out of a sentence and
    // left the sentence grammatical, so the reader never noticed the loss.
    it('keeps a formula and its text, which the reader would otherwise lose', () => {
      const out = sanitized(
        '<p>质能方程 <math><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></math> 结束</p>'
      );
      const doc = parse(out);
      expect(out).toContain('<math');
      expect(doc.querySelector('math')?.textContent).toBe('E=mc2');
      expect(doc.body.textContent).toBe('质能方程 E=mc2 结束');
    });

    it('keeps text inside presentation wrappers such as mstyle', () => {
      // Wikipedia wraps most formulas in `mstyle`; leaving it off the allowlist
      // emptied every formula on the real-page fixtures while the math element
      // itself still survived.
      const doc = parse('<math><mrow><mstyle displaystyle="true"><mi>x</mi></mstyle></mrow></math>');
      expect(doc.querySelector('math')?.textContent).toBe('x');
    });

    it('drops a script written inside math', () => {
      const doc = parse('<math><script>alert(1)</script><mi>x</mi></math>');
      expect(doc.querySelector('script')).toBeNull();
      expect(doc.querySelector('math')?.textContent).toBe('x');
    });

    it('drops the annotation-xml subtree, script and HTML content alike', () => {
      const doc = parse(
        '<math><annotation-xml encoding="text/html"><script>alert(1)</script><p>x</p></annotation-xml><mi>E</mi></math>'
      );
      expect(doc.querySelector('annotation-xml')).toBeNull();
      expect(doc.querySelector('math p')).toBeNull();
      expect(doc.body.textContent).not.toContain('alert');
      expect(doc.querySelector('math')?.textContent).toBe('E');
    });

    it('keeps the plain-text annotation inside a formula', () => {
      const doc = parse(
        '<math><semantics><annotation encoding="application/x-tex">E=mc^2</annotation><mi>E</mi></semantics></math>'
      );
      const annotation = doc.querySelector('annotation');
      expect(annotation?.textContent).toBe('E=mc^2');
      expect(doc.querySelector('annotation script')).toBeNull();
    });

    it('strips url and event attributes from the math element itself', () => {
      const doc = parse(
        '<math href="javascript:alert(1)" onload="alert(1)" xlink:href="javascript:alert(2)"><mi>x</mi></math>'
      );
      const math = doc.querySelector('math');
      expect(math).not.toBeNull();
      expect(math?.hasAttribute('href')).toBe(false);
      expect(math?.hasAttribute('onload')).toBe(false);
      expect(math?.hasAttribute('xlink:href')).toBe(false);
      expect(math?.textContent).toBe('x');
    });

    it('drops mglyph, malignmark and maligngroup by namespace allowlist', () => {
      const doc = parse(
        '<math><mtext>a<mglyph src="x"></mglyph><malignmark></malignmark></mtext>' +
          '<mrow><maligngroup></maligngroup><mi>b</mi></mrow></math>'
      );
      for (const tag of ['mglyph', 'malignmark', 'maligngroup']) {
        expect(doc.querySelector(tag), `expected <${tag}> to be removed`).toBeNull();
      }
      expect(doc.querySelector('math')?.textContent).toBe('ab');
    });

    it('stops the mglyph mXSS vector from re-parsing into live content', () => {
      const out = sanitized(MATHML_MXSS_VECTOR);
      const doc = reparse(out);
      expect(doc.querySelector('mglyph')).toBeNull();
      expect(doc.querySelectorAll('[onerror]')).toHaveLength(0);
      expectNoActiveContent(out);
    });

    it('drops style inside mtext, already an HTML-namespaced element', () => {
      // `mtext` is a MathML text integration point, so this `<style>` is parsed
      // as an HTML element and caught by DANGEROUS_TAGS — it never mutated into
      // an attribute payload. The case is pinned because the parser mode it
      // depends on is easy to get wrong when MathML changes shape.
      const out = sanitized(
        '<math><mtext><style><img src=x onerror=alert(1)></style></mtext></math>'
      );
      expect(out).toBe('<math><mtext></mtext></math>');
      expect(sanitized(out)).toBe(out);
    });
  });

  describe('round-trip parsing', () => {
    // The reader parses the output, not the sanitizer's tree. A payload can be
    // invisible until the serialized bytes are parsed again, so the gate runs
    // on the reparsed tree (see `reparse`).
    it('re-parses sanitized bytes with no active content', () => {
      for (const hostile of HOSTILE_FRAGMENTS) {
        expectNoActiveContent(sanitized(hostile));
      }
    });

    it('is a fixed point for every hostile input', () => {
      for (const hostile of HOSTILE_FRAGMENTS) {
        const once = sanitized(hostile);
        expect(sanitized(once), hostile).toBe(once);
      }
    });

    it('fails closed when the stabilization budget runs out', () => {
      // The mglyph vector changes tree between the first and second parse, so
      // a one-pass budget cannot prove its output stable. Returning that output
      // would be fail-open on exactly the bytes this loop exists to reject.
      // `null`, not `''`: empty output is what an empty article returns, and
      // the caller has to be able to tell "unsafe to show" from "nothing here".
      expect(sanitizeArticleHtml(MATHML_MXSS_VECTOR, 1)).toBeNull();
      // The default budget reaches a fixed point for the same input, which
      // shows the null above is the budget and not the input itself.
      const stable = sanitizeArticleHtml(MATHML_MXSS_VECTOR);
      expect(stable).not.toBeNull();
      expect(typeof stable).toBe('string');
      // Empty input keeps its own meaning and never wanders into the null path.
      expect(sanitizeArticleHtml('')).toBe('');
    });
  });

  describe('url schemes', () => {
    it('blocks a javascript: href', () => {
      const doc = parse('<a href="javascript:alert(1)">click</a>');
      const a = doc.querySelector('a');
      expect(a?.hasAttribute('href')).toBe(false);
      expect(a?.textContent).toBe('click');
    });

    it('blocks a mixed-case javascript: href with leading whitespace', () => {
      const out = sanitized('<a href="  jAvAsCrIpT:alert(1)">click</a>');
      expect(out).not.toMatch(/jAvAsCrIpT/i);
    });

    it('blocks control-character obfuscation such as java\\tscript:', () => {
      const out = sanitized('<a href="java\tscript:alert(1)">click</a>');
      expect(out.toLowerCase()).not.toContain('script:');
    });

    it('blocks entity-obfuscated javascript: hrefs', () => {
      const out = sanitized('<a href="&#106;avascript:alert(1)">click</a>');
      expect(out.toLowerCase()).not.toContain('javascript:');
    });

    it('blocks a data:text/html href', () => {
      const out = sanitized(
        '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">click</a>'
      );
      expect(out).not.toContain('data:text/html');
    });

    it('blocks vbscript: and file: hrefs', () => {
      expect(sanitized('<a href="vbscript:msgbox(1)">x</a>')).not.toContain('vbscript');
      expect(sanitized('<a href="file:///etc/passwd">x</a>')).not.toContain('file:');
    });

    it('allows a data:image src but blocks a data:text/html src', () => {
      const image = '<img src="data:image/png;base64,iVBORw0KGgo=" alt="a">';
      const doc = parse(image);
      expect(doc.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');

      expect(sanitized('<img src="data:text/html,<script>alert(1)</script>">')).not.toContain(
        'data:text/html'
      );
    });

    it('keeps legitimate https links and images intact', () => {
      const doc = parse(
        '<a href="https://example.com/post?a=1&amp;b=2">link</a><img src="https://example.com/a.png" alt="图">'
      );
      expect(doc.querySelector('a')?.getAttribute('href')).toBe('https://example.com/post?a=1&b=2');
      expect(doc.querySelector('img')?.getAttribute('src')).toBe('https://example.com/a.png');
      expect(doc.querySelector('img')?.getAttribute('alt')).toBe('图');
    });

    it('keeps relative, fragment and protocol-relative urls', () => {
      const doc = parse(
        '<a href="/local/page">a</a><a href="#section">b</a><a href="//cdn.example.com/x">c</a><img src="./rel.png">'
      );
      const hrefs = Array.from(doc.querySelectorAll('a')).map((a) => a.getAttribute('href'));
      expect(hrefs).toEqual(['/local/page', '#section', '//cdn.example.com/x']);
      expect(doc.querySelector('img')?.getAttribute('src')).toBe('./rel.png');
    });
  });

  describe('layout escapes', () => {
    it('strips a style attribute that would position over the reader chrome', () => {
      const doc = parse('<div style="position:fixed;top:0;z-index:9999">overlay</div>');
      const div = doc.querySelector('div');
      expect(div?.hasAttribute('style')).toBe(false);
      expect(div?.textContent).toBe('overlay');
    });

    it('strips class, id, width, height, loading, srcset, sizes and decoding', () => {
      const doc = parse(
        '<img class="c" id="i" width="10" height="10" loading="lazy" srcset="a 1x" sizes="50vw" decoding="async" src="https://example.com/a.png">'
      );
      const img = doc.querySelector('img');
      expect(img).not.toBeNull();
      for (const attr of ['class', 'id', 'width', 'height', 'loading', 'srcset', 'sizes', 'decoding']) {
        expect(img?.hasAttribute(attr)).toBe(false);
      }
      expect(img?.getAttribute('src')).toBe('https://example.com/a.png');
    });

    it('strips positional attributes on every element, not only images', () => {
      const out = sanitized('<p class="x" id="y" style="color:red">正文</p>');
      expect(out).not.toMatch(/\b(class|id|style)=/);
    });
  });

  describe('legitimate article content', () => {
    it('preserves the full set of article markup', () => {
      const html = [
        '<h1>Title</h1><h2>Sub</h2><h6>Deep</h6>',
        '<p>Paragraph with <em>em</em>, <strong>strong</strong>, <sup>sup</sup>, <sub>sub</sub>,',
        ' <span>span</span>, <abbr title="et al.">et al.</abbr>, <time datetime="2026-09-29">today</time>,',
        ' <del>del</del> and <ins>ins</ins>.</p>',
        '<ul><li>one</li></ul><ol><li>two</li></ol>',
        '<blockquote><p>quoted</p></blockquote>',
        '<pre><code>const x = 1;</code></pre>',
        '<table><tbody><tr><td>cell</td></tr></tbody></table>',
        '<figure><img src="https://example.com/a.png" alt="a"><figcaption>cap</figcaption></figure>',
        '<hr><br>',
      ].join('');
      const doc = parse(html);

      for (const selector of [
        'h1', 'h2', 'h6', 'p', 'em', 'strong', 'sup', 'sub', 'span', 'abbr', 'time',
        'del', 'ins', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'table', 'td',
        'figure', 'img', 'figcaption', 'hr', 'br',
      ]) {
        expect(doc.querySelector(selector), `expected <${selector}> to survive`).not.toBeNull();
      }
      expect(doc.body.textContent).toContain('Paragraph with');
      expect(doc.querySelector('code')?.textContent).toBe('const x = 1;');
    });

    it('does not mangle text that merely looks like a tag', () => {
      const out = sanitized('<p>use &lt;script&gt; carefully</p>');
      expect(out).toContain('&lt;script&gt;');
      expect(out).not.toMatch(/<script/i);
    });
  });

  describe('lazy-load attributes', () => {
    // Regression: these are spelled `data-*`, so `URL_ATTRS` never matched them
    // and they survived unchecked — then `resolveLazySrc` on the print page
    // copied one straight into a live `src`, making the print path the only
    // place in the pipeline where a page-controlled URL entered the document
    // without a scheme check.
    const LAZY_ATTRS = [
      'data-src',
      'data-original',
      'data-lazy-src',
      'data-actualsrc',
      'data-echo',
      'data-lazy',
    ] as const;

    it.each(LAZY_ATTRS)('drops %s when its scheme is not safe', (attr) => {
      for (const hostile of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,<b>']) {
        const img = parse(`<img src="https://example.com/a.png" ${attr}="${hostile}">`).querySelector(
          'img'
        );
        expect(img?.hasAttribute(attr), `${attr}="${hostile}"`).toBe(false);
        // The image itself is legitimate and must survive untouched.
        expect(img?.getAttribute('src')).toBe('https://example.com/a.png');
      }
    });

    it.each(LAZY_ATTRS)('keeps %s when it holds a URL a src may point at', (attr) => {
      const cases = [
        'https://cdn.example.com/real.png',
        '/relative/real.png',
        '//cdn.example.com/real.png',
        'data:image/png;base64,iVBORw0KGgo=',
      ];

      for (const safe of cases) {
        const img = parse(`<img src="x" ${attr}="${safe}">`).querySelector('img');
        expect(img?.getAttribute(attr), `${attr}="${safe}"`).toBe(safe);
      }
    });

    it('drops only the hostile attribute, leaving the rest of the image alone', () => {
      const img = parse(
        '<img src="x" data-src="javascript:alert(1)" data-original="/real.png" alt="a">'
      ).querySelector('img');
      expect(img?.hasAttribute('data-src')).toBe(false);
      expect(img?.getAttribute('data-original')).toBe('/real.png');
      expect(img?.getAttribute('alt')).toBe('a');
    });
  });

  describe('sanitizeUrlValue', () => {
    // The print page promotes a lazy-load attribute into `src`, so the scheme
    // decision has to be callable from outside this module rather than
    // re-implemented there.
    it('hands back the value when it is safe and null when it is not', () => {
      expect(sanitizeUrlValue('https://example.com/a.png', 'src')).toBe('https://example.com/a.png');
      expect(sanitizeUrlValue('/relative.png', 'src')).toBe('/relative.png');
      expect(sanitizeUrlValue('javascript:alert(1)', 'src')).toBeNull();
      expect(sanitizeUrlValue('file:///etc/passwd', 'src')).toBeNull();
    });

    it('applies the same data: rule as the attribute walk, keyed on the attribute', () => {
      expect(sanitizeUrlValue('data:image/png;base64,iVBORw0KGgo=', 'src')).toBe(
        'data:image/png;base64,iVBORw0KGgo='
      );
      // Navigating to a data: document is a different thing entirely.
      expect(sanitizeUrlValue('data:image/png;base64,iVBORw0KGgo=', 'href')).toBeNull();
    });

    it('sees through the obfuscations the walk sees through', () => {
      expect(sanitizeUrlValue('  jAvAsCrIpT:alert(1)', 'src')).toBeNull();
      expect(sanitizeUrlValue('java\tscript:alert(1)', 'src')).toBeNull();
      expect(sanitizeUrlValue('&#106;avascript:alert(1)', 'src')).toBeNull();
    });

    it('sees through a named entity the browser decodes before the scheme starts', () => {
      // A browser resolves `&Tab;` inside a URL before it picks a scheme, so
      // this is the same payload as the literal tab above, spelled legally.
      expect(sanitizeUrlValue('java&Tab;script:alert(1)', 'href')).toBeNull();
      expect(sanitizeUrlValue('java&NewLine;script:alert(1)', 'href')).toBeNull();
      // `&colon;` is the separator itself: decoding it rebuilds the scheme.
      expect(sanitizeUrlValue('javascript&colon;alert(1)', 'href')).toBeNull();
    });

    it('leaves a named entity it does not know about exactly as it found it', () => {
      // Only three names are decoded. Everything else has to come back
      // untouched — mangling `&copy;` into something else would corrupt a
      // legitimate query string that merely looked like an entity.
      const withEntity = 'https://example.com/?a=1&copy=2';
      expect(sanitizeUrlValue(withEntity, 'src')).toBe(withEntity);
      expect(sanitizeUrlValue('https://example.com/?q=a&b;c', 'src')).toBe(
        'https://example.com/?q=a&b;c'
      );
    });

    it('drops a code point that is not a character rather than throwing', () => {
      // `&#xFFFFFF;` is past the last code point. `String.fromCodePoint` would
      // throw on it, and a sanitizer that let that escape would turn a
      // malformed href into a broken sanitizer instead of a removed attribute.
      // It has to be *dropped*: keeping any part of it would leave a string
      // that no longer spells `javascript:`, and the check would pass.
      expect(sanitizeUrlValue('java&#xFFFFFF;script:alert(1)', 'href')).toBeNull();
      expect(sanitizeUrlValue('java&#1114112;script:alert(1)', 'href')).toBeNull();
    });

    it('treats an empty or whitespace-only value as relative, not as hostile', () => {
      // `href=""` is the same-document link, and `href="  "` is what a
      // templating accident leaves behind. Neither has a scheme to check, so
      // dropping them would silently rewrite the page's own links.
      expect(sanitizeUrlValue('', 'href')).toBe('');
      expect(sanitizeUrlValue('   ', 'href')).toBe('   ');
      const doc = parse('<a href="">self</a><a href="   ">blank</a>');
      expect(doc.querySelectorAll('a')[0].getAttribute('href')).toBe('');
      expect(doc.querySelectorAll('a')[1].getAttribute('href')).toBe('   ');
    });
  });

  describe('edge cases', () => {
    it('returns an empty string for empty or non-string input', () => {
      expect(sanitizeArticleHtml('')).toBe('');
      expect(sanitizeArticleHtml(undefined as unknown as string)).toBe('');
      expect(sanitizeArticleHtml(null as unknown as string)).toBe('');
    });

    it('is idempotent', () => {
      const hostile = [
        '<p onclick="a()" style="color:red" class="c" id="i">正文</p>',
        '<img src="http://example.com/x" onerror="window.__XSS__=true" alt="a">',
        '<script>alert(1)</script><style>b{}</style><svg onload="alert(1)"></svg>',
        '<a href="  jAvAsCrIpT:alert(1)">click</a><a href="https://ok.test">ok</a>',
        '<iframe src="https://evil.test"></iframe><base href="https://evil.test/">',
        '<img src="data:image/png;base64,iVBORw0KGgo=" alt="inline">',
        '<div style="position:fixed;top:0">overlay</div>',
        '<p>plain &amp; simple &lt;text&gt;</p>',
      ].join('');

      const once = sanitized(hostile);
      const twice = sanitized(once);
      expect(twice).toBe(once);
    });

    it('is idempotent across a fully clean document', () => {
      const clean = '<h1>T</h1><p>Body <a href="https://example.com">link</a></p><img src="https://example.com/a.png" alt="a">';
      expect(sanitized(clean)).toBe(sanitized(sanitized(clean)));
    });
  });
});
