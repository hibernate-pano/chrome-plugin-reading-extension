/**
 * Opt-in readings for the extraction pipeline.
 *
 * The reader has no UI for "what did the pipeline drop", and adding one would
 * put a debugging surface in front of users. This module is the compromise:
 * when `localStorage.folio_debug_extraction` is `'1'`, `extractContent` logs a
 * single report right after sanitizing; otherwise the only cost is one guarded
 * localStorage read per extraction.
 *
 * It is deliberately read-only. It parses the two HTML strings it is handed,
 * counts what differs, and returns text; it never mutates the article or the
 * extraction result.
 *
 * Console output is stripped from production builds (`drop_console: true`), so
 * these readings are meant for `pnpm run build:debug`. Turn the switch on from
 * the page console:
 *
 *   localStorage.setItem('folio_debug_extraction', '1')
 *
 * then re-enter reading mode. Turn it off with:
 *
 *   localStorage.removeItem('folio_debug_extraction')
 */

/** localStorage key read by `extractContent`. Not a chrome.storage key. */
export const EXTRACTION_DEBUG_KEY = 'folio_debug_extraction';

export interface RemovedTagSummary {
  /** Upper-case tag name, e.g. `FORM`. */
  tag: string;
  /** How many elements of this tag the sanitizer removed. */
  removed: number;
  /** First 30 characters of the first removed element, for identification. */
  sample: string;
}

export interface ArticleContainerSummary {
  /** `<tag#id.class>` of Readability's output wrapper. */
  root: string;
  /** The wrapper's direct children, one name each (capped at 12). */
  children: string[];
}

export interface ExtractionDiagnosticsInput {
  /** Page URL, for correlating the report with a bug report. */
  url: string;
  /** Readability's `article.content`, before sanitizing. */
  rawHtml: string;
  /** Exactly the HTML that will be rendered, after sanitizing. */
  cleanHtml: string;
  /** Readability's `article.textContent`. */
  articleText: string;
}

/**
 * A storage object shaped like `localStorage`.
 *
 * Injected rather than reached for globally so the decision is testable and so
 * a caller in a context without storage can pass `null` without throwing.
 */
export type DebugStorage = Pick<Storage, 'getItem'>;

/**
 * Whether the debug switch is on. Only the exact value `'1'` counts; a stale
 * `'0'` must not turn logging back on after a user tries to disable it.
 */
export function isExtractionDebugEnabled(storage: DebugStorage | null | undefined): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(EXTRACTION_DEBUG_KEY) === '1';
  } catch {
    // Storage can throw in a sandboxed frame; a diagnostic is never worth
    // failing an extraction for.
    return false;
  }
}

/**
 * Read the switch from the page's localStorage (content scripts share the
 * page origin's storage). Returns false when storage is unavailable.
 */
export function readExtractionDebugFlag(): boolean {
  try {
    return isExtractionDebugEnabled(typeof localStorage === 'undefined' ? null : localStorage);
  } catch {
    return false;
  }
}

/** Normalized text length of an HTML fragment, for before/after readings. */
function htmlTextLength(html: string): number {
  if (!html) return 0;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim().length;
}

/** Count elements by upper-case tag name. */
function countTags(html: string): Map<string, number> {
  const counts = new Map<string, number>();
  if (!html) return counts;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const element of Array.from(doc.querySelectorAll('*'))) {
    const tag = element.tagName.toUpperCase();
    counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return counts;
}

/**
 * Tags the sanitizer removed, with a short sample of each.
 *
 * Element identity is lost between the two strings (the sanitizer returns
 * serialized HTML), so this is a count diff plus the first occurrence's text.
 * That is enough to tell "a `<form>` disappeared" from "nothing was removed".
 */
export function summarizeRemovedTags(rawHtml: string, cleanHtml: string): RemovedTagSummary[] {
  const before = countTags(rawHtml);
  const after = countTags(cleanHtml);
  if (before.size === 0) return [];

  const rawDoc = new DOMParser().parseFromString(rawHtml, 'text/html');
  const summary: RemovedTagSummary[] = [];

  for (const [tag, count] of before) {
    const removed = count - (after.get(tag) ?? 0);
    if (removed <= 0) continue;

    const first = rawDoc.querySelector(tag.toLowerCase());
    const sample = (first?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
    summary.push({ tag, removed, sample });
  }

  return summary.sort((a, b) => b.removed - a.removed);
}

function describeElement(element: Element): string {
  const tag = element.tagName.toLowerCase();
  const id = element.id ? `#${element.id}` : '';
  const className = typeof element.className === 'string' ? element.className.trim() : '';
  const classes = className ? `.${className.split(/\s+/).slice(0, 3).join('.')}` : '';
  return `${tag}${id}${classes}`;
}

/**
 * Shape of Readability's output.
 *
 * Readability moves the selected container's children into a fresh wrapper
 * (`<div id="readability-page-1" class="page">`), so the selected container's
 * own tag and class are gone by the time `article.content` exists. What remains
 * — the wrapper and its direct children — is still enough to spot "the section
 * with the appendix is not among the top-level blocks".
 */
export function describeArticleContainer(html: string): ArticleContainerSummary {
  if (!html) return { root: '(empty)', children: [] };
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const root = doc.body.firstElementChild;
  if (!root) return { root: '(empty)', children: [] };
  return {
    root: describeElement(root),
    children: Array.from(root.children)
      .slice(0, 12)
      .map(describeElement),
  };
}

/**
 * Build the multi-line report. Pure, so the wording and the counts are testable
 * without spying on the console.
 */
export function formatExtractionDiagnostics(input: ExtractionDiagnosticsInput): string {
  const container = describeArticleContainer(input.rawHtml);
  const removed = summarizeRemovedTags(input.rawHtml, input.cleanHtml);
  const before = htmlTextLength(input.rawHtml);
  const after = htmlTextLength(input.cleanHtml);
  const dropped = Math.max(0, before - after);

  const removedLine =
    removed.length > 0
      ? `被删标签：${removed
          .map((entry) => `${entry.tag}×${entry.removed}${entry.sample ? `（"${entry.sample}"）` : ''}`)
          .join('，')}`
      : '被删标签：无（Readability 输出里已没有 sanitize 要整棵删的标签）';

  return [
    '[Reader][diag] 提取读数（仅调试用，不影响提取结果）',
    `URL: ${input.url || '(unknown)'}`,
    `Readability 输出根：<${container.root}>（选中容器被搬进这里，原容器标签/class 已丢失）`,
    `Readability 顶层块：${container.children.length > 0 ? container.children.join(', ') : '(none)'}`,
    `article.textContent：${input.articleText.length} 字符`,
    `sanitize 前文本：${before} 字符 / 后：${after} 字符 / 丢弃：${dropped} 字符`,
    removedLine,
  ].join('\n');
}

/**
 * Write the report to the console. The caller decides whether the switch is on,
 * so this function has no cost when debugging is off.
 */
export function reportExtractionDiagnostics(input: ExtractionDiagnosticsInput): void {
  console.info(formatExtractionDiagnostics(input));
}
