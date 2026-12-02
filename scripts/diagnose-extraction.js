/**
 * Folio extraction-gap diagnostic — paste this whole file into the page's
 * DevTools console while reading mode is on.
 *
 * It answers one question with readings instead of impressions: which blocks of
 * the page's own text never reached the reader overlay. It does not fetch
 * anything, does not touch the page, and does not require a build step.
 *
 * What this tool can and cannot know:
 *
 *   It sees the page DOM and the text the overlay finally rendered. It cannot
 *   see which container Readability picked, nor which of its callbacks dropped
 *   a node. So a missing block is an observation; the reason is an inference,
 *   except when an ancestor is on the sanitizer's DANGEROUS_TAGS list — that
 *   subtree is deleted unconditionally, so `sanitize 整棵删 <tag>` is verified.
 *
 * Classification order (also printed with the report):
 *
 *   1. ends like prose (…/。/!/？ and > 80 chars) -> body text, even in a cell
 *   2. inside <noscript>          -> not rendered, deletion loses no visible text
 *   3. zero layout + hiding rule  -> the page itself hid it
 *   4. td/th short + no period, or nav/aside/header/footer -> metadata, not body loss
 *   5. no layout, no hiding rule  -> unmeasurable (probably lazy/unrendered)
 *   6. long block, most chunks present -> partially dropped, not fully missing
 *   7. otherwise                  -> body text missing (the defect candidates)
 *
 * Coverage ratio (reader words / body.innerText words) is printed separately
 * and is never used as a verdict: a 404 page can be legitimately short.
 *
 * Every missing block is printed as:
 *
 *   [1] <p> 「first 80 characters…」
 *       原因: 疑似 Readability 未选中该容器
 *       证据: 祖先链 <p> ← <div class="footnotes"> ← <article>；未命中 DANGEROUS_TAGS
 *
 * The result is also stored on `window.__folioDiagnostic` as JSON;
 * `copy(JSON.stringify(window.__folioDiagnostic))` puts it on the clipboard.
 *
 * Pure helpers live on `window.__folioDiag` and are unit-tested from
 * tests/content/diagnoseExtraction.test.ts.
 */
(function () {
  'use strict';

  /**
   * Must stay in sync with DANGEROUS_TAGS in src/shared/sanitize.ts.
   * Duplicated on purpose: this file is pasted into a page console, so it
   * cannot import from the bundle.
   */
  var DANGEROUS_TAGS = [
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'IFRAME',
    'OBJECT',
    'EMBED',
    'FORM',
    'SVG',
    'MATH',
    'LINK',
    'META',
    'BASE',
    'TEMPLATE',
  ];

  var DANGEROUS = new Set(DANGEROUS_TAGS);

  /** Elements whose text is code or metadata, never article text. */
  var SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'HEAD', 'TITLE', 'META', 'LINK', 'BASE']);

  /** Ancestors that usually mean navigation/sidebar rather than article body. */
  var BOILERPLATE_TAGS = new Set(['NAV', 'ASIDE', 'HEADER', 'FOOTER']);

  /**
   * Elements that end a text block. A text node belongs to its nearest such
   * ancestor, which keeps `<p>` inside `<div>` from being counted twice.
   */
  var BLOCK_TAGS = new Set([
    'ADDRESS',
    'ARTICLE',
    'ASIDE',
    'BLOCKQUOTE',
    'BODY',
    'CAPTION',
    'DD',
    'DETAILS',
    'DIALOG',
    'DIV',
    'DL',
    'DT',
    'FIELDSET',
    'FIGCAPTION',
    'FIGURE',
    'FOOTER',
    'FORM',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'HEADER',
    'HGROUP',
    'LI',
    'MAIN',
    'NAV',
    'NOSCRIPT',
    'OL',
    'P',
    'PRE',
    'SECTION',
    'SUMMARY',
    'TABLE',
    'TBODY',
    'TD',
    'TFOOT',
    'TH',
    'THEAD',
    'TR',
    'UL',
  ]);

  /** Ancestors worth naming in the report. */
  var SEMANTIC_TAGS = new Set([
    'SECTION',
    'ASIDE',
    'NOSCRIPT',
    'FORM',
    'FIGURE',
    'ARTICLE',
    'MAIN',
    'HEADER',
    'FOOTER',
    'NAV',
  ]);

  /** A paragraph longer than this is cut so one huge block cannot hide loss. */
  var MAX_BLOCK_CHARS = 600;

  /** Preview length in the printed report and in the JSON. */
  var PREVIEW_CHARS = 80;

  // Zero-width and bidi marks survive innerText and would break `includes`.
  var ZERO_WIDTH_RE = /[\u00AD\u200B-\u200F\u2060\uFEFF]/g;

  /**
   * Normalize text for human-facing lengths: drop zero-width marks, collapse
   * every whitespace run to one space, trim.
   */
  function normalizeText(value) {
    return String(value == null ? '' : value)
      .replace(ZERO_WIDTH_RE, '')
      .replace(/\u00A0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Normalize for containment checks.
   *
   * Whitespace is removed entirely, not collapsed: `addCjkSpacing` inserts a
   * space between CJK and Latin characters on the reader side, and line wraps
   * differ between the two sides. Comparing with whitespace intact would report
   * those blocks as missing.
   */
  function comparisonKey(value) {
    return normalizeText(value).replace(/\s+/g, '');
  }

  /**
   * Split one block's text into paragraphs: blank lines first, then a hard cut
   * at a space near `maxChars` so an oversized paragraph is still checkable.
   */
  function splitParagraphs(text, maxChars) {
    var limit = maxChars && maxChars > 0 ? maxChars : MAX_BLOCK_CHARS;
    var parts = String(text == null ? '' : text).split(/\n\s*\n/);
    var out = [];

    for (var i = 0; i < parts.length; i += 1) {
      var normalized = normalizeText(parts[i]);
      while (normalized.length > limit) {
        var cut = normalized.lastIndexOf(' ', limit);
        if (cut <= 0) cut = limit;
        out.push(normalized.slice(0, cut).trim());
        normalized = normalized.slice(cut).trim();
      }
      if (normalized) out.push(normalized);
    }

    return out;
  }

  function tagOf(element) {
    return element && element.tagName ? element.tagName.toUpperCase() : '';
  }

  /**
   * Why an element may have no layout box: its own rules or an ancestor's.
   * Reported verbatim so "offsetHeight=0" is never left unexplained.
   */
  function hidingKind(element) {
    if (element.hidden) return 'hidden 属性';

    var style = element.style;
    if (style) {
      if (style.display === 'none') return 'display:none';
      var inlineVisibility = '';
      if (typeof style.getPropertyValue === 'function') {
        try {
          inlineVisibility = style.getPropertyValue('content-visibility') || '';
        } catch (_error) {
          inlineVisibility = '';
        }
      }
      if (!inlineVisibility) inlineVisibility = style.contentVisibility || '';
      if (inlineVisibility === 'hidden' || inlineVisibility === 'auto') {
        return 'content-visibility:' + inlineVisibility;
      }
    }

    var view = element.ownerDocument && element.ownerDocument.defaultView;
    if (view && typeof view.getComputedStyle === 'function') {
      try {
        var computed = view.getComputedStyle(element);
        if (computed) {
          if (computed.display === 'none') return 'display:none';
          var visibility =
            computed.contentVisibility ||
            (typeof computed.getPropertyValue === 'function'
              ? computed.getPropertyValue('content-visibility')
              : '');
          if (visibility && visibility !== 'visible') return 'content-visibility:' + visibility;
        }
      } catch (_error) {
        // Detached or exotic node: no computed style to read.
      }
    }

    return '';
  }

  /** Nearest ancestor that explains a zero-height block, if any. */
  function findHidingAncestor(element, body) {
    var current = element;
    while (current && current !== body) {
      var kind = hidingKind(current);
      if (kind) return { element: current, kind: kind };
      current = current.parentElement;
    }
    return null;
  }

  /**
   * Closest `<noscript>` ancestor.
   *
   * With scripting enabled its content is not parsed into elements at all: the
   * child is one text node holding the markup as text. `offsetHeight` on
   * anything inside is therefore always 0 for a reason that has nothing to do
   * with visibility, so those blocks are classified separately.
   */
  function findNoscriptAncestor(element, body) {
    var current = element;
    while (current && current !== body) {
      if (tagOf(current) === 'NOSCRIPT') return current;
      current = current.parentElement;
    }
    return null;
  }

  /**
   * The two facts that prove a `<noscript>` was not element-parsed: it has no
   * element children, and its text content still carries markup characters.
   */
  function noscriptFacts(element) {
    var text = element.textContent || '';
    return {
      children: element.childElementCount,
      containsMarkup: text.indexOf('<') !== -1,
    };
  }

  /** The block element that owns a text node. */
  function nearestBlockAncestor(element, body) {
    var current = element;
    while (current && current !== body) {
      if (BLOCK_TAGS.has(tagOf(current))) return current;
      current = current.parentElement;
    }
    return body;
  }

  /** Name an element the way the report reads: `<div id="x" class="y">`. */
  function describeElement(element) {
    if (!element || !element.tagName) return '(unknown)';
    var tag = element.tagName.toLowerCase();
    var id = element.id ? ' id="' + element.id + '"' : '';
    var className = typeof element.className === 'string' ? element.className.trim() : '';
    // className on SVG elements is an SVGAnimatedString, not a string.
    if (!className && element.getAttribute) {
      className = (element.getAttribute('class') || '').trim();
    }
    var classAttr = className ? ' class="' + className + '"' : '';
    return '<' + tag + id + classAttr + '>';
  }

  function hasSemanticName(element) {
    var tag = tagOf(element);
    if (SEMANTIC_TAGS.has(tag)) return true;
    if (tag === 'DIV') {
      var className = typeof element.className === 'string' ? element.className.trim() : '';
      return Boolean(element.id || className);
    }
    return false;
  }

  /** Nearest ancestor the report can name, or null when only generic markup wraps it. */
  function findSemanticAncestor(element, body) {
    var current = element;
    while (current && current !== body) {
      if (hasSemanticName(current)) return current;
      current = current.parentElement;
    }
    return null;
  }

  /** Closest ancestor on the sanitizer's deny list, if any. */
  function findDangerousAncestor(element, body) {
    var current = element;
    while (current && current !== body) {
      if (DANGEROUS.has(tagOf(current))) return current;
      current = current.parentElement;
    }
    return null;
  }

  /**
   * Whether the block's text comes entirely from DANGEROUS_TAGS descendants.
   *
   * Block boundaries are not changed (a paragraph containing one formula stays
   * one block), but a block that *is* a formula — `<div class="formula"><math>…`
   * — is verified as sanitize-dropped instead of being blamed on Readability.
   */
  function findDangerousDescendant(element, blockText) {
    var key = comparisonKey(blockText);
    var doc = element && element.ownerDocument;
    if (!key || !doc || typeof doc.createTreeWalker !== 'function') return null;

    var walker = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT, null);
    var parts = [];
    var culprit = null;
    var node = walker.nextNode();
    while (node) {
      var current = node.parentElement;
      var dangerous = null;
      while (current && current !== element) {
        if (DANGEROUS.has(tagOf(current))) {
          dangerous = current;
          break;
        }
        current = current.parentElement;
      }
      if (dangerous) {
        if (!culprit) culprit = dangerous;
        parts.push(node.nodeValue);
      }
      node = walker.nextNode();
    }

    if (!culprit) return null;
    return comparisonKey(parts.join('')) === key ? culprit : null;
  }

  /** Closest nav/aside/header/footer ancestor, if any. */
  function findBoilerplateAncestor(element, body) {
    var current = element;
    while (current && current !== body) {
      if (BOILERPLATE_TAGS.has(tagOf(current))) return current;
      current = current.parentElement;
    }
    return null;
  }

  /** Closest td/th ancestor, if any. */
  function findTableCellAncestor(element, body) {
    var current = element;
    while (current && current !== body) {
      var tag = tagOf(current);
      if (tag === 'TD' || tag === 'TH') return current;
      current = current.parentElement;
    }
    return null;
  }

  /**
   * Classification is a three-value decision: body / navigation / unclassified.
   * It never uses the ancestor chain alone — that would turn Wikipedia's
   * `<aside>` references, `<h2>` section titles and `<li>` prose into
   * "navigation" and make the missing count look better while being wrong.
   *
   * Navigation needs position AND shape AND no prose features:
   *   position — an ancestor is <nav>, <aside>, <header>, <footer>, or a known
   *              repository UI panel (#repos-file-tree, *file-tree*, …)
   *   shape    — shorter than 80 characters, no sentence-ending punctuation,
   *              and no comma-joined long sentence
   *   prose    — fewer than two sentences and fewer than two commas
   *
   * Two exceptions:
   *   - <nav> and known UI panels are explicit navigation landmarks, so they
   *     win over the prose heuristic unless the block is paragraph-scale
   *     (>= 2 sentences and >= 200 characters) — that case is reported as
   *     `conflicting-ancestry` instead of being guessed either way.
   *   - the reverse feature (ends with . 。 ! ！ ? ？ and > 80 characters) still
   *     makes a block body text inside a table cell; only <nav>/UI panels
   *     override it.
   */
  var UI_PANEL_RE = /(repos-file-tree|file-tree|filetree|repo-content|repository-content|PaneContents)/i;

  /** A period that ends a sentence, not the dot in `1706.03762`. */
  function hasSentencePunctuation(text) {
    return /[。!！?？]|\.(?=\s|$)/.test(text);
  }

  function endsLikeProse(text) {
    var trimmed = text.trim();
    if (trimmed.length <= 80) return false;
    return /[.。!！?？]$/.test(trimmed);
  }

  function sentenceCount(text) {
    // Only count punctuation that ends a sentence, not the dot in 1706.03762.
    var matches = String(text).match(/[.!?。！？]+(?=\s|$)/g);
    return matches ? matches.length : 0;
  }

  function commaCount(text) {
    var matches = String(text).match(/[,，]/g);
    return matches ? matches.length : 0;
  }

  function hasProseFeatures(text) {
    return sentenceCount(text) >= 2 || commaCount(text) >= 2;
  }

  /** Explicit navigation landmarks: <nav> or a known repository UI panel. */
  function findNavigationLandmark(element, body) {
    var current = element;
    while (current && current !== body) {
      var tag = tagOf(current);
      if (tag === 'NAV') return { kind: 'nav', element: current };
      var id = current.id || '';
      var className =
        current.getAttribute && typeof current.getAttribute('class') === 'string'
          ? current.getAttribute('class')
          : '';
      if (UI_PANEL_RE.test(id) || UI_PANEL_RE.test(className)) {
        return { kind: 'ui-panel', element: current };
      }
      current = current.parentElement;
    }
    return null;
  }

  /**
   * Classify a missing block.
   *
   * Returns `{ kind: 'navigation' | 'unclassified', reasonCode?, detail }` or
   * `null` for body text.
   */
  function classifyMissingBlock(element, text, body, context) {
    context = context || {};
    var trimmed = String(text).trim();
    var length = typeof context.length === 'number' ? context.length : trimmed.length;
    var sentences =
      typeof context.sentenceCount === 'number' ? context.sentenceCount : sentenceCount(trimmed);
    var landmark = findNavigationLandmark(element, body);
    var prose = endsLikeProse(trimmed);
    var proseFeatures = hasProseFeatures(trimmed);

    if (landmark) {
      // Paragraph-scale prose inside a nav landmark is a contradiction the
      // classifier must not resolve on its own.
      if (sentences >= 2 && length >= 200) {
        return {
          kind: 'unclassified',
          reasonCode: 'conflicting-ancestry',
          detail: '在 ' + describeElement(landmark.element) + ' 内，但整块是段落级正文',
        };
      }
      return { kind: 'navigation', detail: '在 ' + describeElement(landmark.element) + ' 内' };
    }

    var boilerplate = findBoilerplateAncestor(element, body);
    if (boilerplate) {
      // aside/header/footer are weaker landmarks than <nav>: paragraph-scale
      // prose there (license text, article-adjacent notes) stays body text,
      // everything shorter is chrome.
      if (sentences >= 2 && length >= 200) return null;
      return { kind: 'navigation', detail: '在 ' + describeElement(boilerplate) + ' 内' };
    }

    var cell = findTableCellAncestor(element, body);
    if (cell && length < 80 && !hasSentencePunctuation(trimmed) && !proseFeatures) {
      return {
        kind: 'navigation',
        detail:
          '在 ' + describeElement(cell) + ' 内，长度 ' + length + ' < 80，不含句号',
      };
    }

    return null;
  }

  /** The old boolean API, kept for the report wording. */
  function detectMetadata(element, text, body) {
    var decision = classifyMissingBlock(element, text, body, {});
    return decision && decision.kind === 'navigation' ? decision : null;
  }

  /** Ancestor chain, nearest first, capped so the JSON stays pasteable. */
  function ancestorChain(element, body) {
    var chain = [];
    var current = element;
    while (current && current !== body && chain.length < 5) {
      chain.push(describeElement(current));
      current = current.parentElement;
    }
    return chain;
  }

  /**
   * Collect the page's own text as blocks, each remembering the element it came
   * from.
   *
   * Uses a TreeWalker rather than `body.innerText` so blocks retain provenance.
   * Hidden content is collected too, including `<noscript>`: whether the
   * original page actually showed it is a separate reading (`measureLayout`),
   * and the whole point is to separate "deleted visible text" from "deleted
   * text the page never displayed". The headline length still comes from
   * innerText when the browser provides one — see `measureOriginal`.
   */
  function collectOriginalBlocks(doc) {
    var body = doc && doc.body;
    if (!body) return [];

    var groups = new Map();

    var filter = {
      acceptNode: function (node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        var current = node.parentElement;
        while (current && current !== body) {
          if (SKIP_TAGS.has(tagOf(current))) return NodeFilter.FILTER_REJECT;
          current = current.parentElement;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    };

    var walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT, filter);
    var node = walker.nextNode();
    while (node) {
      var owner = nearestBlockAncestor(node.parentElement, body);
      var raw = groups.get(owner);
      if (!raw) {
        raw = [];
        groups.set(owner, raw);
      }
      raw.push(node.nodeValue);
      node = walker.nextNode();
    }

    var blocks = [];
    groups.forEach(function (rawParts, element) {
      var paragraphs = splitParagraphs(rawParts.join(''));
      for (var i = 0; i < paragraphs.length; i += 1) {
        blocks.push({ text: paragraphs[i], element: element });
      }
    });
    return blocks;
  }

  function createTextWalker(doc, root, skipTags) {
    var filter = {
      acceptNode: function (node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        var current = node.parentElement;
        while (current && current !== root) {
          if (skipTags.has(tagOf(current))) return NodeFilter.FILTER_REJECT;
          current = current.parentElement;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    };
    return doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, filter);
  }

  /**
   * Text the reader overlay actually rendered.
   *
   * Reads through the open shadow root of `#ai-reader-host` and skips `<style>`
   * nodes there — the reader injects its whole stylesheet into the shadow root,
   * and counting CSS text as article text would swamp the comparison.
   */
  function collectReaderText(doc) {
    var result = {
      available: false,
      hostFound: false,
      shadowRootFound: false,
      chars: 0,
      text: '',
      problem: '',
    };

    var host =
      doc && typeof doc.getElementById === 'function' ? doc.getElementById('ai-reader-host') : null;
    if (!host) {
      result.problem = '未找到 #ai-reader-host：阅读模式没有开启（先进入阅读模式再运行本脚本）';
      return result;
    }
    result.hostFound = true;

    var shadow = host.shadowRoot;
    if (!shadow) {
      result.problem = '找到 #ai-reader-host，但读不到它的 shadow root（closed 模式或尚未挂载）';
      return result;
    }
    result.shadowRootFound = true;

    var walker = createTextWalker(doc, shadow, SKIP_TAGS);
    var parts = [];
    var node = walker.nextNode();
    while (node) {
      parts.push(node.nodeValue);
      node = walker.nextNode();
    }

    var text = normalizeText(parts.join(' '));
    result.chars = text.length;
    result.text = text;

    if (text.length === 0) {
      result.problem = '#ai-reader-host 的 shadow root 里没有文字（阅读模式可能仍在加载或渲染失败）';
      return result;
    }

    result.available = true;
    return result;
  }

  /** Headline length: innerText when the browser provides it, else block text. */
  function measureOriginal(doc, blocks) {
    var blockText = normalizeText(
      blocks
        .map(function (block) {
          return block.text;
        })
        .join(' ')
    );

    var innerText =
      doc && doc.body && typeof doc.body.innerText === 'string' ? normalizeText(doc.body.innerText) : '';

    if (innerText) {
      return {
        source: 'innerText',
        text: innerText,
        chars: innerText.length,
        words: countWords(innerText),
        blockChars: blockText.length,
      };
    }

    return {
      source: 'blocks',
      text: blockText,
      chars: blockText.length,
      words: countWords(blockText),
      blockChars: blockText.length,
    };
  }

  function preview(text) {
    var normalized = normalizeText(text);
    if (normalized.length <= PREVIEW_CHARS) return normalized;
    return normalized.slice(0, PREVIEW_CHARS) + '…';
  }

  /** Whitespace-delimited words, per the upstream measurement convention. */
  function countWords(text) {
    var normalized = normalizeText(text);
    if (!normalized) return 0;
    return normalized.split(' ').length;
  }

  /**
   * Whether the block occupied layout space on the original page.
   *
   * This is the reading that decides whether dropping `<noscript>` is dropping
   * text the user could actually see. It is reported as data, not used as a
   * verdict: a `visibility: hidden` element still has rects, and lazily
   * inserted text has none until its library runs.
   */
  function measureLayout(element) {
    var rects = 0;
    var height = 0;
    try {
      if (element && typeof element.getClientRects === 'function') {
        rects = element.getClientRects().length;
      }
      if (element && typeof element.offsetHeight === 'number') {
        height = element.offsetHeight;
      }
    } catch (_error) {
      // Detached or exotic node: keep the zeros and say so.
    }
    return { offsetHeight: height, clientRects: rects, visible: height !== 0 || rects !== 0 };
  }

  /** Share of 60-character chunks of a block that are present in the reader text. */
  function matchedFraction(text, readerKey) {
    var key = comparisonKey(text);
    if (!key) return 0;
    var chunk = 60;
    var total = 0;
    var hit = 0;
    for (var i = 0; i < key.length; i += chunk) {
      total += 1;
      if (readerKey.indexOf(key.slice(i, i + chunk)) !== -1) hit += 1;
    }
    return total > 0 ? hit / total : 0;
  }

  /** Verified/suspected wording kept in one place so the report cannot drift. */
  function explainMissing(block, context) {
    var reason;
    var verdict;
    var detail;

    if (context.partial) {
      verdict = context.dangerous ? 'verified' : 'inferred';
      reason =
        '部分缺失（约 ' +
        Math.round(context.partial * 100) +
        '% 的片段仍在阅读模式中；可能是内联公式/图片说明被删，或 Readability 丢了一个子节点）';
      if (context.dangerous) {
        reason += '；另：sanitize 整棵删 ' + describeElement(context.dangerous) + '（已核）';
      }
      detail =
        '推断：整块没有完整出现，但大部分片段仍能匹配，说明容器还在，丢的是块内的一部分，不是整块被排除。';
    } else if (context.unclassified) {
      verdict = context.dangerous ? 'verified' : 'inferred';
      reason =
        '无法判定（' +
        (context.unclassified.reasonCode || 'other') +
        '）：' +
        (context.unclassified.detail || '没有足够特征把它判成正文或导航');
      detail =
        '推断：该块既没有明确的正文特征，也没有明确的导航特征；单列 unclassified 桶，不并入任何一边。';
    } else if (context.metadata) {
      verdict = context.dangerous ? 'verified' : 'inferred';
      reason = '疑似元数据/导航（' + context.metadata.detail + '），不计入正文缺失';
      if (context.dangerous) {
        reason += '；另：sanitize 整棵删 ' + describeElement(context.dangerous) + '（已核）';
      }
      detail =
        '推断：命中元数据/导航特征，块计数时单列；即使它确实没进阅读模式，也不当作正文丢失。正向特征是 td/th 内、短于 80 字符、不含句号；反向特征（以句号/问号/感叹号结尾且 >80 字符）优先判正文。';
    } else if (context.dangerous) {
      verdict = 'verified';
      reason = 'sanitize 整棵删 ' + describeElement(context.dangerous);
      detail =
        '已核：祖先 ' +
        describeElement(context.dangerous) +
        ' 在 DANGEROUS_TAGS 中，sanitize 会连同子树删除';
    } else {
      verdict = 'inferred';
      reason = '疑似 Readability 未选中该容器';
      detail =
        '推断：只能确认该块不在阅读模式里，无法只凭最终文本断定是 Readability 没选中容器，还是选中后丢了这个子节点';
    }

    var chain = block.ancestorChain.length ? block.ancestorChain.join(' ← ') : '(仅 body)';
    var evidence;

    if (context.noscript) {
      evidence =
        '祖先链 ' +
        chain +
        '；<noscript> children.length=' +
        context.noscript.children +
        '，textContent ' +
        (context.noscript.containsMarkup ? '含' : '不含') +
        '元素标记（<）；开启脚本时这段内容只是文本、不渲染，offsetHeight 不适用，删除不损失可见内容';
    } else {
      evidence =
        '祖先链 ' +
        chain +
        '；' +
        (context.dangerous
          ? (context.dangerousScope === 'block'
              ? '块内文字全部来自 DANGEROUS_TAGS: ' + describeElement(context.dangerous)
              : '命中 DANGEROUS_TAGS: ' + describeElement(context.dangerous))
          : '未命中 DANGEROUS_TAGS') +
        '；原页面 offsetHeight=' +
        context.layout.offsetHeight +
        '，getClientRects=' +
        context.layout.clientRects;
      if (context.hiding) {
        evidence +=
          '；祖先 ' + describeElement(context.hiding.element) + ' 命中 ' + context.hiding.kind;
      }
    }

    return {
      verdict: verdict,
      reason: reason,
      detail: detail,
      evidence: evidence,
    };
  }

  /**
   * Build the full reading: lengths, every block's presence, and verified vs
   * inferred attribution for each missing block.
   */
  function diagnose(doc) {
    if (!doc || !doc.body) throw new Error('diagnose() needs a document with a body');

    var reader = collectReaderText(doc);
    var blocks = collectOriginalBlocks(doc);
    var original = measureOriginal(doc, blocks);
    var readerKey = comparisonKey(reader.text);
    var readerWords = countWords(reader.text);
    // Reported, never used as a verdict: a 404 page whose whole body is 157
    // characters has a legitimately tiny ratio and is not thereby broken.
    var coverageRatio =
      original.words > 0 ? Math.round((readerWords / original.words) * 10000) / 10000 : null;

    // Repeated text (nav links, footers, "back to top") would otherwise inflate
    // a missing-block count. Presence is decided per block; counting is per
    // unique key.
    var keyCounts = new Map();
    for (var b = 0; b < blocks.length; b += 1) {
      var rawKey = comparisonKey(blocks[b].text);
      if (!rawKey) continue;
      keyCounts.set(rawKey, (keyCounts.get(rawKey) || 0) + 1);
    }

    var firstByKey = new Map();
    var annotated = blocks.map(function (block, index) {
      var key = comparisonKey(block.text);
      var occurrences = key ? keyCounts.get(key) || 1 : 1;
      var present = null;
      if (reader.available) {
        present = key.length > 0 && readerKey.indexOf(key) !== -1;
      }

      var semantic = findSemanticAncestor(block.element, doc.body);
      var dangerousAncestor = findDangerousAncestor(block.element, doc.body);
      var dangerousInBlock =
        !dangerousAncestor && present === false
          ? findDangerousDescendant(block.element, block.text)
          : null;
      var dangerous = dangerousAncestor || dangerousInBlock;

      // Outcomes that must not be conflated:
      //   noscript     — not element-parsed, so no layout box could ever exist
      //   hidden       — the page itself hid it (display:none/hidden/content-visibility)
      //   metadata     — cell/navigation boilerplate, never body loss
      //   unmeasurable — no layout box and no hiding rule; likely lazy/unrendered
      //   visible      — deleted text the user could have seen (defect candidate)
      var noscriptElement = present === false ? findNoscriptAncestor(block.element, doc.body) : null;
      var noscriptInfo = noscriptElement ? noscriptFacts(noscriptElement) : null;
      var decision = null;
      var metadata = null;
      var unclassified = null;
      var partial = null;
      var layout = null;
      var hiding = null;
      var category = present === true ? 'present' : present === null ? 'unknown' : 'visible';

      if (present === false) {
        if (noscriptElement) {
          category = 'noscript';
        } else {
          layout = measureLayout(block.element);
          if (!layout.visible) {
            hiding = findHidingAncestor(block.element, doc.body);
          }
          decision = classifyMissingBlock(block.element, block.text, doc.body, {});
          metadata = decision && decision.kind === 'navigation' ? decision : null;
          unclassified = decision && decision.kind === 'unclassified' ? decision : null;
          // A long block whose chunks mostly survived is a partly-dropped
          // block (inline math, a lost child), not a container that was
          // skipped — reporting it as fully missing would overstate the loss.
          if (block.text.length >= 120) {
            var fraction = matchedFraction(block.text, readerKey);
            if (fraction >= 0.5) partial = fraction;
          }

          if (hiding) category = 'hidden';
          else if (metadata) category = 'metadata';
          else if (partial !== null) category = 'partial';
          else if (!layout.visible) category = 'unclassified';
          else category = 'visible';
        }
      }

      var entry = {
        index: index + 1,
        present: present,
        chars: block.text.length,
        sentenceCount: sentenceCount(block.text),
        preview: preview(block.text),
        duplicate: occurrences > 1,
        occurrences: occurrences,
        blockTag: describeElement(block.element),
        semanticAncestor: semantic ? describeElement(semantic) : '',
        ancestorChain: ancestorChain(block.element, doc.body),
        dangerousAncestor: dangerousAncestor ? describeElement(dangerousAncestor) : '',
        dangerousInBlock: dangerousInBlock ? describeElement(dangerousInBlock) : '',
        category: category,
        layout: layout,
        hidingAncestor: hiding ? describeElement(hiding.element) + '（' + hiding.kind + '）' : '',
        metadata: metadata ? metadata.detail : '',
        reasonCode: unclassified
          ? (unclassified.reasonCode || 'other')
          : !layout || layout.visible
            ? ''
            : 'no-layout-box',
        matchedRatio: partial === null ? null : Math.round(partial * 100) / 100,
        noscript: noscriptInfo,
        verdict: present === true ? 'present' : present === null ? 'unknown' : 'missing',
        reason: '',
        detail: '',
        evidence: '',
      };

      if (present === false) {
        var context = {
          dangerous: dangerous,
          dangerousScope: dangerousAncestor ? 'ancestor' : dangerousInBlock ? 'block' : '',
          layout: layout,
          hiding: hiding,
          metadata: metadata,
          unclassified: unclassified,
          partial: partial,
          noscript: noscriptInfo,
        };
        var explanation = explainMissing(entry, context);
        entry.verdict = explanation.verdict;
        entry.reason = explanation.reason;
        entry.detail = explanation.detail;
        entry.evidence = explanation.evidence;
      } else if (present === null) {
        entry.reason = '无法比对';
        entry.detail = '阅读模式文本不可读：' + reader.problem;
      } else {
        entry.reason = '已出现在阅读模式中';
      }

      if (key && !firstByKey.has(key)) firstByKey.set(key, entry);
      return entry;
    });

    var uniqueTotal = keyCounts.size;
    var uniquePresent = 0;
    var missingVisible = [];
    var metadataBlocks = [];
    var partialBlocks = [];
    var noscriptBlocks = [];
    var hiddenBlocks = [];
    var unclassifiedBlocks = [];
    var duplicateBlocks = [];

    keyCounts.forEach(function (count, key) {
      var sample = firstByKey.get(key);
      if (!sample) return;

      // Duplicates are their own category: navigation and footer repeats are
      // not evidence that the article body was cut.
      if (count > 1) {
        duplicateBlocks.push({
          preview: sample.preview,
          occurrences: count,
          present: sample.present,
        });
        return;
      }

      if (!reader.available) return;
      if (sample.present) {
        uniquePresent += 1;
        return;
      }

      if (sample.category === 'metadata') metadataBlocks.push(sample);
      else if (sample.category === 'partial') partialBlocks.push(sample);
      else if (sample.category === 'noscript') noscriptBlocks.push(sample);
      else if (sample.category === 'hidden') hiddenBlocks.push(sample);
      else if (sample.category === 'unclassified') unclassifiedBlocks.push(sample);
      else missingVisible.push(sample);
    });

    var allMissing = missingVisible.concat(
      metadataBlocks,
      partialBlocks,
      noscriptBlocks,
      hiddenBlocks,
      unclassifiedBlocks
    );
    var verifiedMissing = allMissing.filter(function (entry) {
      return entry.verdict === 'verified';
    }).length;

    // Arithmetic side: group every missing block by verdict and sum its
    // characters. mathDroppedCharsTotal is the part sanitize deleted because
    // the block is (or is inside) a <math> subtree — the number the after run
    // must recover in articleMathCharsTextContent.
    var verdictGroups = { verified: { blocks: 0, chars: 0 }, inferred: { blocks: 0, chars: 0 } };
    var mathDroppedCharsTotal = 0;
    var mathDroppedBlocks = 0;
    var unclassifiedChars = 0;
    for (var m = 0; m < allMissing.length; m += 1) {
      var missingEntry = allMissing[m];
      var group = verdictGroups[missingEntry.verdict] || verdictGroups.inferred;
      group.blocks += 1;
      group.chars += missingEntry.chars;
      if (missingEntry.category === 'unclassified') unclassifiedChars += missingEntry.chars;
      if (/sanitize 整棵删 <math/i.test(missingEntry.reason)) {
        mathDroppedCharsTotal += missingEntry.chars;
        mathDroppedBlocks += 1;
      }
    }
    var visibleChars = 0;
    for (var v = 0; v < missingVisible.length; v += 1) visibleChars += missingVisible[v].chars;
    var bodyOrUnclassified = missingVisible.length + unclassifiedBlocks.length;
    var unclassifiedShareBlocks =
      bodyOrUnclassified > 0 ? unclassifiedBlocks.length / bodyOrUnclassified : 0;
    var missingCharsAll = visibleChars + unclassifiedChars;

    return {
      tool: 'folio-extraction-diagnostic',
      version: 1,
      generatedAt: new Date().toISOString(),
      url: doc.location && doc.location.href ? doc.location.href : doc.URL || '',
      title: doc.title || '',
      reader: {
        available: reader.available,
        hostFound: reader.hostFound,
        shadowRootFound: reader.shadowRootFound,
        chars: reader.chars,
        words: readerWords,
        problem: reader.problem,
      },
      original: {
        source: original.source,
        chars: original.chars,
        words: original.words,
        blockChars: original.blockChars,
        blocks: annotated.length,
      },
      coverage: {
        originalWords: original.words,
        readerWords: readerWords,
        ratio: reader.available ? coverageRatio : null,
        note: '仅数据，不作判据：比值低不等于正文被截断（404 页正文本来就可能很短）',
      },
      missingChars: Math.max(0, original.chars - reader.chars),
      totals: {
        originalBlocks: annotated.length,
        uniqueBlocks: uniqueTotal,
        uniquePresent: uniquePresent,
        missingVisible: missingVisible.length,
        missingMetadata: metadataBlocks.length,
        missingPartial: partialBlocks.length,
        missingNoscript: noscriptBlocks.length,
        missingHidden: hiddenBlocks.length,
        missingUnclassified: unclassifiedBlocks.length,
        verifiedMissing: verifiedMissing,
        inferredMissing: allMissing.length - verifiedMissing,
        duplicateGroups: duplicateBlocks.length,
      },
      verdictGroups: verdictGroups,
      mathDroppedCharsTotal: mathDroppedCharsTotal,
      mathDroppedBlocks: mathDroppedBlocks,
      unclassifiedShare: {
        byBlocks: Math.round(unclassifiedShareBlocks * 10000) / 10000,
        byChars:
          missingCharsAll > 0 ? Math.round((unclassifiedChars / missingCharsAll) * 10000) / 10000 : 0,
        cap: 0.05,
        inconclusive:
          unclassifiedShareBlocks > 0.05 ||
          (missingCharsAll > 0 && unclassifiedChars / missingCharsAll > 0.05),
      },
      missingBlocks: missingVisible,
      metadataBlocks: metadataBlocks,
      partialBlocks: partialBlocks,
      noscriptBlocks: noscriptBlocks,
      hiddenBlocks: hiddenBlocks,
      unclassifiedBlocks: unclassifiedBlocks,
      duplicateBlocks: duplicateBlocks,
      blocks: annotated,
    };
  }

  function appendBlockSection(lines, title, blocks) {
    lines.push('');
    lines.push(title + '：');
    if (blocks.length === 0) {
      lines.push('  （无）');
      return;
    }
    for (var i = 0; i < blocks.length; i += 1) {
      var block = blocks[i];
      var repeat = block.duplicate ? '（原文出现 ' + block.occurrences + ' 次）' : '';
      lines.push('  [' + (i + 1) + '] ' + block.blockTag + ' 「' + block.preview + '」' + repeat);
      lines.push('      原因: ' + block.reason);
      lines.push('      证据: ' + block.evidence);
    }
  }

  function renderReport(result) {
    var lines = [];
    var sourceLabel =
      result.original.source === 'innerText'
        ? 'document.body.innerText 归一化后'
        : '文本块合计（innerText 不可用）';

    lines.push('=== Folio 提取诊断 ===');
    lines.push('URL: ' + (result.url || '(unknown)'));
    lines.push('原文可见文字总长（' + sourceLabel + '）：' + result.original.chars + ' 字符');
    lines.push('阅读模式拿到：' + result.reader.chars + ' 字符');
    lines.push('缺失：' + result.original.chars + ' - ' + result.reader.chars + ' = ' + result.missingChars);

    if (result.original.blockChars !== result.original.chars) {
      lines.push(
        '（DOM 文本块合计 ' +
          result.original.blockChars +
          ' 字符；与 innerText 的差额来自未参与排版的文本，例如 <noscript>）'
      );
    }

    if (result.coverage) {
      if (result.coverage.ratio === null || result.coverage.ratio === undefined) {
        lines.push(
          '覆盖率（仅数据，不作判据）：n/a（' +
            (result.reader.available ? '原文词数为 0' : '阅读模式未就绪') +
            '）'
        );
      } else {
        lines.push(
          '覆盖率（仅数据，不作判据）：阅读模式 ' +
            result.coverage.readerWords +
            ' 词 / 原文 ' +
            result.coverage.originalWords +
            ' 词 = ' +
            result.coverage.ratio
        );
      }
      if (!result.reader.available) {
        lines.push('  （比值不参与判定；404 页正文可能本来就只有一百多字符）');
      }
    }

    if (!result.reader.available) {
      lines.push('!! ' + result.reader.problem + ' —— 「阅读模式拿到」是 0，缺失字数没有意义，块也未比对');
    }

    lines.push('');
    if (!result.reader.available) {
      lines.push('块检查：未执行（阅读模式文本不可读）');
    } else {
      lines.push(
        '块检查（按去重后的文字计）：共 ' +
          result.totals.uniqueBlocks +
          ' 块，命中 ' +
          result.totals.uniquePresent
      );
      lines.push(
        '缺失分类：正文缺失 ' +
          result.totals.missingVisible +
          ' / 部分缺失 ' +
          result.totals.missingPartial +
          ' / 元数据导航 ' +
          result.totals.missingMetadata +
          ' / 不损失可见内容 ' +
          (result.totals.missingNoscript + result.totals.missingHidden) +
          '（noscript ' +
          result.totals.missingNoscript +
          ' / 原页面隐藏 ' +
          result.totals.missingHidden +
          '） / 无法判定 ' +
          result.totals.missingUnclassified
      );
      lines.push(
        '分类顺序：反向特征（句末标点且 >80 字符）优先判正文；' +
          'nav/仓库 UI 面板或 td/th 的短块（<80 字符、无句末标点、无逗号长句）判元数据/导航；' +
          '其余有布局的判正文缺失；无布局且无隐藏规则的判无法判定。'
      );
      lines.push(
        '已核（DANGEROUS_TAGS 命中，sanitize 必然整棵删除）：' +
          result.totals.verifiedMissing +
          ' 块'
      );
      lines.push(
        '推断（块确实不在阅读模式里，但原因只能从祖先链推测）：' +
          result.totals.inferredMissing +
          ' 块'
      );
    }
    lines.push(
      '原始块：' +
        result.totals.originalBlocks +
        ' 个；重复组：' +
        result.totals.duplicateGroups +
        ' 组（重复项与不可见项都不计入可见缺失）'
    );

    if (!result.reader.available) {
      lines.push('');
      lines.push('未做逐块比对。');
    } else {
      appendBlockSection(
        lines,
        '逐块列出「原文有、阅读模式没有」的可见文字（正文缺失，要修）',
        result.missingBlocks
      );
      appendBlockSection(
        lines,
        '元数据/导航的缺失块（不该修，不计入正文缺失）',
        result.metadataBlocks
      );
      appendBlockSection(
        lines,
        '部分缺失的块（整块没出现，但多数片段仍在；可能是内联公式/图片说明被删）',
        result.partialBlocks
      );
      appendBlockSection(
        lines,
        '原页面在开启脚本时不渲染的 <noscript> 内容（删除不损失可见内容：删得对）',
        result.noscriptBlocks
      );
      appendBlockSection(
        lines,
        '原页面被隐藏的缺失块（祖先 display:none / hidden / content-visibility；删除不损失可见内容：删得对）',
        result.hiddenBlocks
      );
      appendBlockSection(
        lines,
        '无法判定的缺失块（既无正文特征也无导航特征；按 reasonCode 闭集单列）',
        result.unclassifiedBlocks
      );

      if (result.duplicateBlocks.length > 0) {
        lines.push('');
        lines.push('原文中重复出现的块（导航/页脚等，单独列出，不计入可见缺失）：');
        for (var d = 0; d < result.duplicateBlocks.length; d += 1) {
          var duplicate = result.duplicateBlocks[d];
          var presence =
            duplicate.present === null
              ? '无法比对'
              : duplicate.present
                ? '阅读模式已出现'
                : '阅读模式未出现';
          lines.push(
            '  [' + (d + 1) + '] 「' + duplicate.preview + '」 ×' + duplicate.occurrences + ' —— ' + presence
          );
        }
      }
    }

    lines.push('');
    lines.push('完整 JSON：window.__folioDiagnostic');
    lines.push('复制：copy(JSON.stringify(window.__folioDiagnostic))');
    return lines.join('\n');
  }

  function run(doc) {
    var target = doc || (typeof document !== 'undefined' ? document : null);
    var result = diagnose(target);
    if (typeof globalThis !== 'undefined') globalThis.__folioDiagnostic = result;
    console.log(renderReport(result));
    return result;
  }

  var api = {
    DANGEROUS_TAGS: DANGEROUS_TAGS,
    normalizeText: normalizeText,
    comparisonKey: comparisonKey,
    splitParagraphs: splitParagraphs,
    describeElement: describeElement,
    findSemanticAncestor: findSemanticAncestor,
    findDangerousAncestor: findDangerousAncestor,
    findBoilerplateAncestor: findBoilerplateAncestor,
    classifyMissingBlock: classifyMissingBlock,
    collectOriginalBlocks: collectOriginalBlocks,
    collectReaderText: collectReaderText,
    diagnose: diagnose,
    renderReport: renderReport,
    run: run,
  };

  if (typeof globalThis !== 'undefined') globalThis.__folioDiag = api;

  // Auto-run on paste. Tests set this flag before importing so the module can
  // be loaded for its helpers without printing a report against an empty body.
  var manual = typeof globalThis !== 'undefined' && globalThis.__FOLIO_DIAG_MANUAL === true;
  if (!manual && typeof document !== 'undefined' && document.body) {
    try {
      run(document);
    } catch (error) {
      console.error('[Folio] 诊断脚本运行失败：', error);
    }
  }
})();
