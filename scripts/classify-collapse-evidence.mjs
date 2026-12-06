#!/usr/bin/env node
/**
 * Classify the 57 visible-missing blocks against pinned live-render evidence.
 *
 * This stays outside src/: it is a read-only diagnostic for one pinned page,
 * not extraction behavior. The collector captures both the script-frozen
 * extraction-harness render and the live render. Classification uses the live
 * render because "default collapsed" is a page-script state, and scripts are
 * disabled in the harness render.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const UNKNOWN_LIMIT = Object.freeze({ byBlocks: 0.05, byChars: 0.05 });

const HIDDEN_CONTENT_CLASSES = new Set(['hidden-content', 'mw-collapsible-content']);
const COLLAPSED_OWNER_CLASS = 'mw-collapsed';
const COLLAPSIBLE_OWNER_CLASS = 'mw-collapsible';

function classSet(node) {
  return new Set(Array.isArray(node && node.classes) ? node.classes : []);
}

function hasCompleteStyles(chain) {
  return chain.every(
    (node) =>
      node &&
      typeof node.tag === 'string' &&
      node.style &&
      ['display', 'maxHeight', 'overflow', 'height', 'visibility', 'position'].every(
        (property) => typeof node.style[property] === 'string'
      )
  );
}

function hasExplicitHiddenEvidence(node) {
  return Boolean(
    node &&
      (node.hiddenAttribute === true ||
        node.style?.contentVisibility === 'hidden' ||
        (node.style?.height === '0px' &&
          (node.style?.overflow === 'hidden' || node.style?.overflowY === 'hidden')))
  );
}

/**
 * Pure, three-valued classifier. A folded block must be inside the nearest
 * collapsible owner and inside that owner's explicitly hidden content node.
 * Incomplete or contradictory evidence remains unknown.
 *
 * @param {object} block Block identity and element tag.
 * @param {object[]|null} chain Nearest-first live computed-style evidence.
 * @returns {{bucket: 'collapsed'|'non-collapsed'|'unknown', evidenceKeys: string[]}}
 */
export function classifyMissingBlock(block, chain) {
  if (!block || typeof block.tag !== 'string' || !Array.isArray(chain) || chain.length === 0) {
    return { bucket: 'unknown', evidenceKeys: [] };
  }

  const complete = hasCompleteStyles(chain);
  const ownerIndex = chain.findIndex((node) => classSet(node).has(COLLAPSIBLE_OWNER_CLASS));
  const hiddenContentIndex = chain.findIndex((node) =>
    [...classSet(node)].some((name) => HIDDEN_CONTENT_CLASSES.has(name))
  );

  if (hiddenContentIndex >= 0) {
    if (ownerIndex < 0 || hiddenContentIndex >= ownerIndex || !complete) {
      return { bucket: 'unknown', evidenceKeys: [] };
    }
    const owner = chain[ownerIndex];
    const ownerClasses = classSet(owner);
    const isCollapsedByClass = ownerClasses.has(COLLAPSED_OWNER_CLASS);
    const toggleState = owner.toggle?.ariaExpanded;
    const isCollapsedByToggle = toggleState === 'false';
    if (isCollapsedByClass && toggleState === 'true') {
      return { bucket: 'unknown', evidenceKeys: [] };
    }

    const hiddenNode = chain[hiddenContentIndex];
    if (!hasExplicitHiddenEvidence(hiddenNode)) {
      if (toggleState === 'true') return { bucket: 'non-collapsed', evidenceKeys: ['complete-visible-chain'] };
      return { bucket: 'unknown', evidenceKeys: [] };
    }
    if (isCollapsedByClass || isCollapsedByToggle) {
      const evidenceKeys = [];
      if (isCollapsedByClass) evidenceKeys.push('owner-mw-collapsed');
      if (isCollapsedByToggle) evidenceKeys.push('owner-toggle-aria-expanded-false');
      if (hiddenNode.hiddenAttribute === true) evidenceKeys.push('content-hidden-attribute');
      if (hiddenNode.style?.contentVisibility === 'hidden') {
        evidenceKeys.push('content-visibility-hidden');
      }
      if (
        hiddenNode.style?.height === '0px' &&
        (hiddenNode.style?.overflow === 'hidden' || hiddenNode.style?.overflowY === 'hidden')
      ) {
        evidenceKeys.push('content-zero-height-clipped');
      }
      return { bucket: 'collapsed', evidenceKeys };
    }
    return { bucket: 'unknown', evidenceKeys: [] };
  }

  if (!complete) return { bucket: 'unknown', evidenceKeys: [] };
  return { bucket: 'non-collapsed', evidenceKeys: ['complete-visible-chain'] };
}

/**
 * Measure whether the unknown bucket is small enough to interpret results.
 * The stricter of block-count and character-count limits wins.
 *
 * @param {{blocks: number, chars: number}} totals Unknown bucket totals.
 * @param {{blocks: number, chars: number}} overall All measured record totals.
 * @returns {{inconclusive: boolean, byBlocks: object, byChars: object}}
 */
export function measureUnknownLimit(totals, overall) {
  const byBlocks = {
    share: overall.blocks ? totals.blocks / overall.blocks : 1,
    limit: UNKNOWN_LIMIT.byBlocks,
  };
  const byChars = {
    share: overall.chars ? totals.chars / overall.chars : 1,
    limit: UNKNOWN_LIMIT.byChars,
  };
  byBlocks.exceeded = byBlocks.share > byBlocks.limit;
  byChars.exceeded = byChars.share > byChars.limit;
  return { inconclusive: byBlocks.exceeded || byChars.exceeded, byBlocks, byChars };
}

function escapeCell(value) {
  return String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function renderStyleTable(rows) {
  const header = [
    '| Block | Node | Tag / id | Raw class attribute | Render | display | max-height | overflow | height | visibility | position |',
    '|---|---:|---|---|---|---|---|---|---|---|---|',
  ];
  for (const row of rows) {
    const chain = row.liveChain;
    const frozenByIndex = new Map(row.frozenChain.map((node, index) => [index, node]));
    for (let index = 0; index < chain.length; index += 1) {
      const node = chain[index];
      const frozen = frozenByIndex.get(index);
      for (const [render, evidence] of [['live', node], ['frozen', frozen]]) {
        if (!evidence) continue;
        const style = evidence.style || {};
        const name = `${evidence.tag || ''}${evidence.id ? `#${evidence.id}` : ''}`;
        header.push(
          `| ${escapeCell(row.id)} | ${index} | ${escapeCell(name)} | ${escapeCell(evidence.class)} | ${render} | ${escapeCell(style.display)} | ${escapeCell(style.maxHeight)} | ${escapeCell(style.overflow)} | ${escapeCell(style.height)} | ${escapeCell(style.visibility)} | ${escapeCell(style.position)} |`
        );
      }
    }
  }
  return header.join('\n');
}

function runSelfChecks() {
  const visibleStyle = {
    display: 'block',
    maxHeight: 'none',
    overflow: 'visible',
    height: '24px',
    visibility: 'visible',
    position: 'static',
    contentVisibility: 'visible',
  };
  const collapsedParent = {
    tag: 'div',
    class: 'hidden-content mw-collapsible-content',
    classes: ['hidden-content', 'mw-collapsible-content'],
    style: {
      display: 'block',
      maxHeight: 'none',
      overflow: 'hidden',
      height: '0px',
      visibility: 'visible',
      position: 'absolute',
      contentVisibility: 'hidden',
    },
    hiddenAttribute: true,
  };
  const collapsedWidget = {
    tag: 'div',
    class: 'hidden-begin mw-collapsible mw-collapsed',
    classes: ['hidden-begin', 'mw-collapsible', 'mw-collapsed'],
    style: visibleStyle,
    toggle: { ariaExpanded: 'false' },
  };
  const collapsedInput = {
    block: { id: 'control-folded-p', tag: 'p' },
    chain: [
      { tag: 'p', style: visibleStyle },
      collapsedParent,
      collapsedWidget,
    ],
  };
  const nonCollapsedInput = {
    block: { id: 'control-visible-p', tag: 'p' },
    chain: [
      { tag: 'p', style: visibleStyle },
      { tag: 'section', class: '', classes: [], style: visibleStyle },
      { tag: 'body', class: 'mediawiki', classes: ['mediawiki'], style: visibleStyle },
    ],
  };
  const missingInput = { block: { id: 'control-missing-p', tag: 'p' }, chain: null };
  const folded = classifyMissingBlock(collapsedInput.block, collapsedInput.chain);
  const visible = classifyMissingBlock(nonCollapsedInput.block, nonCollapsedInput.chain);
  const missing = classifyMissingBlock(missingInput.block, missingInput.chain);
  assert.equal(folded.bucket, 'collapsed');
  assert.equal(visible.bucket, 'non-collapsed');
  assert.equal(missing.bucket, 'unknown');

  const limitExceededByBlocks = measureUnknownLimit({ blocks: 3, chars: 0 }, { blocks: 57, chars: 3314 });
  const limitExceededByChars = measureUnknownLimit({ blocks: 1, chars: 200 }, { blocks: 57, chars: 3314 });
  assert.equal(limitExceededByBlocks.inconclusive, true);
  assert.equal(limitExceededByChars.inconclusive, true);
  return [
    { name: 'folded `<p>` → collapsed', result: folded },
    { name: 'non-folded `<p>` → non-collapsed (anti-always-true)', result: visible },
    { name: 'missing evidence → unknown', result: missing },
    { name: 'unknown block limit exceeded → inconclusive', result: limitExceededByBlocks },
    { name: 'unknown character limit exceeded → inconclusive', result: limitExceededByChars },
  ];
}

function main() {
  const sourcePath = resolve(
    process.argv[2] || 'docs/diagnostics/after-navier-stokes-1388797352-4090a4c.json'
  );
  const evidencePath = resolve(
    process.argv[3] || 'docs/diagnostics/collapse-evidence-navier-stokes-1388797352-4090a4c.json'
  );
  const reportPath = resolve(
    process.argv[4] || 'docs/diagnostics/collapse-classification-navier-stokes-1388797352-4090a4c.md'
  );
  const source = JSON.parse(readFileSync(sourcePath, 'utf8'));
  const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
  const records = source.blocks.filter(
    (block) => block.categoryKey === 'visible' && !block.duplicate
  );
  assert.equal(records.length, 57, 'classification input must contain all 57 unique blocks');
  const liveById = new Map(evidence.renders.live.results.map((entry) => [entry.id, entry]));
  const frozenById = new Map(evidence.renders.frozen.results.map((entry) => [entry.id, entry]));
  const classified = records.map((block) => {
    const live = liveById.get(block.id);
    const frozen = frozenById.get(block.id);
    const tagMatch = /^<([a-zA-Z0-9]+)/.exec(block.blockTag || '');
    const tag = tagMatch ? tagMatch[1].toLowerCase() : '';
    const classification = classifyMissingBlock(
      { id: block.id, tag, chars: block.charsNormalized },
      live && live.resolved ? live.chain : null
    );
    return {
      id: block.id,
      textStart40: block.textStart40,
      chars: block.charsNormalized,
      tag,
      bucket: classification.bucket,
      evidenceKeys: classification.evidenceKeys,
      originalBlockTag: block.blockTag,
      ancestorChain: block.ancestorChain,
      selectorPath: block.selectorPath,
      liveResolved: Boolean(live && live.resolved),
      liveResolveReason: live ? live.resolveReason : 'no evidence record',
      liveChain: live && live.resolved ? live.chain : [],
      frozenChain: frozen && frozen.resolved ? frozen.chain : [],
    };
  });
  const buckets = ['collapsed', 'non-collapsed', 'unknown'].map((name) => {
    const rows = classified.filter((record) => record.bucket === name);
    return {
      name,
      blocks: rows.length,
      chars: rows.reduce((sum, row) => sum + row.chars, 0),
      records: rows,
    };
  });
  const overall = {
    blocks: classified.length,
    chars: classified.reduce((sum, row) => sum + row.chars, 0),
  };
  const unknownBucket = buckets.find((bucket) => bucket.name === 'unknown');
  const unknownLimit = measureUnknownLimit(
    { blocks: unknownBucket.blocks, chars: unknownBucket.chars },
    overall
  );
  const contentClass = (record) => (record.tag === 'p' ? 'bodyParagraph' : 'pageChrome');
  const crossTab = {
    bodyParagraph: Object.fromEntries(
      ['collapsed', 'non-collapsed', 'unknown'].map((bucket) => {
        const rows = classified.filter(
          (record) => contentClass(record) === 'bodyParagraph' && record.bucket === bucket
        );
        return [bucket, { blocks: rows.length, chars: rows.reduce((sum, row) => sum + row.chars, 0) }];
      })
    ),
    pageChrome: Object.fromEntries(
      ['collapsed', 'non-collapsed', 'unknown'].map((bucket) => {
        const rows = classified.filter(
          (record) => contentClass(record) === 'pageChrome' && record.bucket === bucket
        );
        return [bucket, { blocks: rows.length, chars: rows.reduce((sum, row) => sum + row.chars, 0) }];
      })
    ),
    decisionCell: {
      name: 'non-collapsed body paragraphs',
      blocks: classified.filter(
        (record) => contentClass(record) === 'bodyParagraph' && record.bucket === 'non-collapsed'
      ).length,
    },
  };
  const unknownExplanation = {
    block: unknownBucket.records[0]
      ? {
          id: unknownBucket.records[0].id,
          textStart40: unknownBucket.records[0].textStart40,
          chars: unknownBucket.records[0].chars,
          originalBlockTag: unknownBucket.records[0].originalBlockTag,
        }
      : null,
    capRule: 'two-sided limit, stricter wins: unknown share by block count and by character count; either side over 5% makes the status inconclusive',
    capRationale: 'One dimension must not average away many short unknown blocks or one long unknown paragraph; the diagnostics line already uses 5% as its unclassified cap.',
    status: 'inconclusive',
    statusReason:
      'Unknown block share is 1.75% (passes 5%), but character share is 7.21% (exceeds 5%); with the stricter of the two limits, one exceeded dimension makes the whole classification inconclusive rather than flipping it to conclusive based on block count alone.',
    bodyImpact:
      'The unknown record is the div#mw-revision-info-current revision banner (page decoration), not a p body block. It remains in the three-bucket totals and in the unknown character-limit calculation; no reclassification or exclusion is applied. Therefore the non-collapsed body paragraph cell remains 0, but the overall status remains inconclusive because the fixed cap is exceeded on characters.',
  };
  const ruleCounts = Object.fromEntries(
    [
      'owner-mw-collapsed',
      'owner-toggle-aria-expanded-false',
      'content-hidden-attribute',
      'content-visibility-hidden',
      'content-zero-height-clipped',
      'complete-visible-chain',
    ].map((evidenceKey) => [
      evidenceKey,
      classified.filter((record) => record.evidenceKeys.includes(evidenceKey)).length,
    ])
  );
  const selfChecks = runSelfChecks();
  const evidenceRows = classified
    .filter((record) => record.tag === 'p')
    .map((record) => ({
      id: record.id,
      liveChain: record.liveChain,
      frozenChain: record.frozenChain,
    }));
  const timestamp = evidence.generatedAt;
  const sourceSha256 = createHash('sha256').update(readFileSync(sourcePath)).digest('hex');
  const compareKeyInput = [
    source.method,
    source.machine,
    source.chromeVersion,
    source.harnessSha256,
    source.page.url,
    String(source.page.revid),
    source.page.wikitextSha256,
  ].join('|');
  const output = {
    schemaVersion: 1,
    kind: 'folio-collapse-classification',
    method: source.method,
    methodDetail: {
      scope: '57 unique missing-visible records (duplicate excluded); computed styles from pinned oldid live render',
      frozenRender: 'recorded for comparison only; page scripts are disabled, so default-collapsed state cannot be inferred from its layout',
      thresholds: UNKNOWN_LIMIT,
    },
    machine: source.machine,
    chromeVersion: source.chromeVersion,
    harnessSha256: source.harnessSha256,
    page: {
      url: source.page.url,
      revid: source.page.revid,
      wikitextSha256: source.page.wikitextSha256,
    },
    compareKeyInput,
    compareKey: createHash('sha256').update(compareKeyInput).digest('hex'),
    source: { path: sourcePath, sha256: sourceSha256, revid: source.page.revid },
    evidence: { path: evidencePath, sha256: createHash('sha256').update(readFileSync(evidencePath)).digest('hex'), capturedAt: timestamp },
    totals: overall,
    buckets,
    crossTab,
    unknownExplanation,
    ruleCounts,
    unknownLimit,
    inconclusive: unknownLimit.inconclusive,
    status: unknownLimit.inconclusive ? 'inconclusive' : 'conclusive',
    selfChecks,
  };
  const lines = [
    '# 折叠状态分类：Navier–Stokes equations（oldid=1388797352）',
    '',
    `采集时间：${timestamp}。输入：${sourcePath}（sha256 ${sourceSha256}）、${evidencePath}。` ,
    '',
    '## 判据（依据先前的 computed-style 证据）',
    '',
    '分类使用页面脚本运行后的 live render。原抽取 artifact 的采集冻结了页面脚本；该模式下 MediaWiki 没有运行折叠状态初始化，因此 `.hidden-content` 仍有布局高度，不能用来回答用户默认看见什么。',
    '',
    '每个块只检查其祖先链上的最近 `mw-collapsible` owner。只有 owner 状态与同一 owner 内的目标内容容器隐藏状态同时成立，才判「折叠」：',
    '',
    '1. `owner-mw-collapsed`：最近 owner 有 `mw-collapsible` 与 `mw-collapsed` class。',
    '2. `owner-toggle-aria-expanded-false`：最近 owner 自己的 toggle 为 `aria-expanded="false"`。它可与上一条单独满足 owner 关闭状态；若 owner 有 `mw-collapsed` 但 toggle 报 `true`，视为冲突、判无法判定。',
    '3. `content-hidden-attribute`：同一 owner 内最近的 `hidden-content` / `mw-collapsible-content` 节点有 `hidden` 属性。',
    '4. `content-visibility-hidden`：该内容节点 computed `content-visibility:hidden`。',
    '5. `content-zero-height-clipped`：该内容节点同时 `height:0px` 且 `overflow:hidden`（或 `overflow-y:hidden`）。这是实测组合；`display:none` 不必要，本页 13 条都为 `display:block`。',
    '',
    '以上 owner 关闭状态与内容节点任一明确隐藏信号同时成立即为「折叠」。`mw-collapsed` 祖先本身不够：`hidden-title` 在折叠 owner 内仍可见。数据不完整、找不到最近 owner/目标内容节点、或状态矛盾时判「无法判定」。其余完整链判「非折叠」，是实际缺陷候选。',
    '',
    '无法判定上限固定为块数和字符数各 5%。5% 与现有 diagnostics 的 unclassified cap 一致；任一超限即 `inconclusive=true`，不对整体结论下确定判断。',
    '',
    '## 13 个 `<p>` 的完整祖先链样式证据',
    '',
    '每个块按 selector path 的 nearest-first 顺序列出全部祖先，包含 p 自身及 body；live 与 frozen 两种 computed-style 读数并列为行。字段保留浏览器返回的原始字符串。',
    '',
    renderStyleTable(evidenceRows),
    '',
    '## 正文 × 折叠交叉表',
    '',
    '| 内容类别 | 折叠 | 非折叠 | 无法判定 |',
    '|---|---|---|---|',
    `| 正文 \`<p>\` | ${crossTab.bodyParagraph.collapsed.blocks} 块 / ${crossTab.bodyParagraph.collapsed.chars} 字 | ${crossTab.bodyParagraph['non-collapsed'].blocks} 块 / ${crossTab.bodyParagraph['non-collapsed'].chars} 字 | ${crossTab.bodyParagraph.unknown.blocks} 块 / ${crossTab.bodyParagraph.unknown.chars} 字 |`,
    `| 页面装饰（标题/导航/页脚） | ${crossTab.pageChrome.collapsed.blocks} 块 / ${crossTab.pageChrome.collapsed.chars} 字 | ${crossTab.pageChrome['non-collapsed'].blocks} 块 / ${crossTab.pageChrome['non-collapsed'].chars} 字 | ${crossTab.pageChrome.unknown.blocks} 块 / ${crossTab.pageChrome.unknown.chars} 字 |`,
    '',
    `判据格「非折叠正文 \`<p>\`」为 ${crossTab.decisionCell.blocks} 块。43 个 non-collapsed 是页面装饰，不是 43 处正文缺陷。`,
    '',
    '## 三桶',
    '',
    '| 桶 | 块数 | 字符数 |',
    '|---|---:|---:|',
    ...buckets.map((bucket) => `| ${bucket.name} | ${bucket.blocks} | ${bucket.chars} |`),
    `| 合计 | ${overall.blocks} | ${overall.chars} |`,
    '',
    `无法判定限制采用块数、字符数双侧上限并取严：块数 ${(unknownLimit.byBlocks.share * 100).toFixed(2)}% / 5%（${unknownLimit.byBlocks.exceeded ? '超限' : '通过'}）；字符数 ${(unknownLimit.byChars.share * 100).toFixed(2)}% / 5%（${unknownLimit.byChars.exceeded ? '超限' : '通过'}）；inconclusive=${unknownLimit.inconclusive}。取严是为了防止大量短块或单个长正文在另一维被平均掉；5% 沿用 diagnostics 现有 unclassified cap。任一维超限即整份结果标 inconclusive，不改成 conclusive、不换上限。`,
    '',
    `${unknownExplanation.bodyImpact} 该块是 \`${unknownExplanation.block ? unknownExplanation.block.id : ''}\`（\`${unknownExplanation.block ? unknownExplanation.block.originalBlockTag : ''}\`），${unknownExplanation.block ? unknownExplanation.block.chars : 0} 字。它仍计入三桶总数与字符上限，不因属于装饰而静默排除。`,
    '',
    '## 规则命中分布',
    '',
    '| 规则 / evidence key | 命中块数 |',
    '|---|---:|',
    ...Object.entries(ruleCounts).map(([name, count]) => `| ${name} | ${count} |`),
    '',
    '规则命中允许同一块多次计数；折叠判定要求 owner 关闭与隐藏内容信号同时成立。',
    '',
    '## 57 块逐条明细',
    '',
    '| id | bucket | textStart40 | chars | tag | evidence key(s) | 原始祖先链 | selectorPath | 解析状态 |',
    '|---|---|---|---:|---|---|---|---|---|',
    ...classified.map(
      (record) =>
        `| ${record.id} | ${record.bucket} | ${escapeCell(record.textStart40)} | ${record.chars} | ${record.tag} | ${record.evidenceKeys.join(', ') || 'none'} | ${escapeCell(record.ancestorChain.join(' ← '))} | ${escapeCell(record.selectorPath)} | ${record.liveResolved ? 'resolved' : escapeCell(record.liveResolveReason)} |`
    ),
    '',
    '## 正控与上限断言',
    '',
    '| 用例 | 结果 |',
    '|---|---|',
    ...selfChecks.map((check) => `| ${check.name} | PASS |`),
    '',
    'Machine-readable classification and all per-block fields are in the companion JSON artifact.',
  ];
  const report = lines.join('\n') + '\n';
  const dataPath = reportPath.replace(/\.md$/i, '.json');
  writeFileSync(reportPath, report);
  writeFileSync(dataPath, JSON.stringify(output, null, 2) + '\n');
  process.stdout.write(
    JSON.stringify({ reportPath, dataPath, totals: overall, buckets: buckets.map(({ name, blocks, chars }) => ({ name, blocks, chars })), ruleCounts, unknownLimit, inconclusive: unknownLimit.inconclusive, selfChecks }, null, 2) + '\n'
  );
}

if (import.meta.url === `file://${process.argv[1]}`) main();
