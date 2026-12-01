# 提取缺失诊断（Folio）

用户报告「进入阅读模式之后没有拿到完整的文档文字，就是有缺」，但这个判断只能靠读数核实：缺了哪些块、每块来自哪个元素、原页面是否本来就不显示它。

这个诊断**不改提取行为**。它读两样东西：页面 DOM 里的文字，和阅读模式最终渲染出来的文字；然后逐块比对。原因栏区分「已核」与「推断」——只有祖先命中 `DANGEROUS_TAGS`（`noscript`、`form`、`svg`、`math` 等）时才能确定是 sanitize 整棵删，其余原因都是推断。

## 怎么跑

1. 打开文章，点扩展进入阅读模式（overlay 必须已经显示）。
2. 打开 DevTools Console。
3. 把 `scripts/diagnose-extraction.js` 整个文件粘贴进去，回车。
4. 控制台会打印报告；`window.__folioDiagnostic` 是同一份 JSON。复制发回：

```js
copy(JSON.stringify(window.__folioDiagnostic));
```

脚本纯 JS、无构建、无依赖、不发网络请求。阅读模式没开时它会明确报「未找到 #ai-reader-host」，不会静默返回空。

## 输出怎么读

```
原文可见文字总长（document.body.innerText 归一化后）：N 字符
阅读模式拿到：M 字符
覆盖率（仅数据，不作判据）：阅读模式 X 词 / 原文 Y 词 = 0.66
```

- **N / M**：N 来自 `body.innerText`（浏览器真实排版后的可见文字；`<noscript>` 不在其中），M 来自 `#ai-reader-host` 的 shadow root（跳过注入的 `<style>`）。
- **覆盖率比值只报告，不参与判定。** 一个 404 页正文本来可能只有一百多字符，比值 0.9 不是缺陷；比值单独列出来给上游调阈值用。
- **逐块判定**才是判据：每块在不在阅读模式文本里（忽略全部空白，避免 CJK/Latin 间距和换行造成假缺失）。

### 缺失分类顺序

对每个「整块没出现」的块，按下面的顺序分类；顺序会原样打印在报告里：

1. **反向特征 → 正文**：整块以 `. 。 ! ！ ? ？` 结尾，且长度 > 80 字符。即使它在 `<td>/<th>` 里也算正文——表格里的长句是最该补回来的内容。
2. **`<noscript>`**：开启脚本时它的内容不会被解析成元素（`children.length = 0`，`textContent` 里还是 `<p>…` 文本），`offsetHeight` 量了也是 0，所以这类不量布局，只记这两个事实。删除不损失可见内容。
3. **原页面隐藏**：`offsetHeight = 0` 且祖先链命中 `display:none` / `hidden` 属性 / `content-visibility`。删除不损失可见内容。
4. **元数据/导航**：在 `<td>/<th>` 里、短于 80 字符、不含句号（小数点不算句号）；或在 `<nav>/<aside>/<header>/<footer>` 里。不计入正文缺失。
5. **量不了**：没有布局盒，祖先链也找不到隐藏规则（可能是懒加载未渲染）。不判对错。
6. **部分缺失**：长块整段没出现，但 ≥50% 的 60 字片段仍在阅读模式里（常见于内联公式/图片说明被删，或 Readability 丢了一个子节点）。单列，不按整块缺失计。
7. **正文缺失**：其余有布局、非元数据、非重复的块。这一类才是「要修」。

同一文字在原页面出现多次（导航、页脚、目录）会单独列在「重复块」，不计入任何缺失数——否则重复项会把缺失率算歪。

### 原因：已核 vs 推断

```
[1] <p> 「The Navier–Stokes equations (/nævˈjeɪˈstoʊks/) describe the motion …」
    原因: 部分缺失（约 75% 的片段仍在阅读模式中；可能是内联公式/图片说明被删）
    证据: 祖先链 <p> ← <div> ← <main>；未命中 DANGEROUS_TAGS；原页面 offsetHeight=24，getClientRects=1
```

- **已核**：祖先链命中 `DANGEROUS_TAGS`。sanitize 会无条件删掉整棵子树，这一条不看 Readability 的行为。
- **推断**：其余全部写「疑似」。脚本只拿得到最终渲染文本，拿不到 Readability 的中间状态，所以「Readability 没选中容器」和「选中了但丢了这个子节点」无法区分。

## 三种典型形态（按最终分类）

| 形态                        | 分类              | 例子                                                               |
| --------------------------- | ----------------- | ------------------------------------------------------------------ |
| 容器外未被 Readability 选中 | 正文缺失（疑似）  | 脚注 `<div class="footnotes">`、同级附录 `<section id="appendix">` |
| sanitize 整棵删             | 已核              | `<form>`、`<noscript>`、`<svg>`、`<math>` 里的正文                 |
| 懒加载 / 未展开             | 量不了 / 部分缺失 | 折叠区、点击才插入的评论、内联公式                                 |

## 实测读数（2026-12-01，本地 Chrome 跑真实页面）

用真实 `extractContent`（Readability + sanitize）产出阅读模式内容，渲染进 `#ai-reader-host` 的 shadow root，再跑诊断脚本：

| 页面                               | 块总数 | 命中 | 正文缺失 | 部分缺失 | 元数据/导航 | 不损失可见内容（noscript/隐藏） | 量不了 | 重复组 |
| ---------------------------------- | -----: | ---: | -------: | -------: | ----------: | ------------------------------: | -----: | -----: |
| paulgraham.com/greatwork.html      |    113 |  113 |        0 |        0 |           0 |                           0 / 0 |      0 |      0 |
| Wikipedia: Navier–Stokes equations |    822 |  202 |      128 |       42 |         168 |                          1 / 84 |      0 |     72 |
| GitHub 404（File not found）       |    110 |    6 |        6 |        0 |          70 |                          0 / 16 |      0 |      6 |

- PG 长文：0 块缺失，覆盖率 1.01（阅读模式还会渲染标题等头信息，所以词数可能略高于 body）。
- Navier–Stokes：822 块里 168 块是导航/目录/元数据，84 块原页面隐藏；真正「有布局但整块没进来」128 块，42 块是部分缺失（多与公式/内联符号有关）。
- 404 页：`body.innerText` 只有 382 字符，覆盖率 0.39 不说明缺陷；110 个块里 70 个是导航/元数据，6 个可见块被判为正文缺失，都是页头/菜单类文字——这正好说明比值不能当判据。

样例条目：

```
[1] <div id="siteSub" class="noprint"> 「From Wikipedia, the free encyclopedia」
    原因: 疑似 Readability 未选中该容器
    证据: 祖先链 <div id="siteSub" class="noprint"> ← <div id="content"> ← …；未命中 DANGEROUS_TAGS；原页面 offsetHeight=21，getClientRects=1
```

## 限制

- 脚本只认最终渲染文本；原因除 `DANGEROUS_TAGS` 命中外都是推断。
- `document.body.innerText` 不可用的环境（如 jsdom）会退回文本块合计，隐藏文本也会被算进总数；报告里会标注来源。
- 布局读数需要真实浏览器。jsdom 没有布局引擎，所有 `offsetHeight` 都是 0。
- 重复检测按归一化后的整块文字完全相等判断；同一段话在正文和侧栏各出现一次会被标为重复。

## 第二交付：提取管线的读数（可选开关，默认关闭）

`src/content/extractionDiagnostics.ts` 在不改变提取结果的前提下，报出 Readability 输出根、`article.textContent` 长度、sanitize 前后文本长度、被删标签计数 + 每类一个 30 字样例。

开关是页面 `localStorage`，不产生任何 UI：

```js
// 页面 Console 里执行，然后重新进入阅读模式
localStorage.setItem('folio_debug_extraction', '1');

// 关闭
localStorage.removeItem('folio_debug_extraction');
```

生产构建会 `drop_console`，所以要用调试构建看输出：

```bash
pnpm run build:debug
```

输出形如：

```
[Reader][diag] 提取读数（仅调试用，不影响提取结果）
URL: https://example.com/article
Readability 输出根：<div#readability-page-1.page>（选中容器被搬进这里，原容器标签/class 已丢失）
Readability 顶层块：section#main, p
article.textContent：6612 字符
sanitize 前文本：6890 字符 / 后：6612 字符 / 丢弃：278 字符
被删标签：FORM×1（"Subscribe to the newsletter"），NOSCRIPT×1（"Enable JavaScript"）
```

## 测试

- `tests/content/diagnoseExtraction.test.ts`：归一化、切块、逐块判定、元数据正/反向特征优先级、noscript 解析事实、可见性分类、重复块、报告格式。
- `tests/content/extractionDiagnostics.test.ts`：开关语义、标签计数与样例、容器摘要、报告文本。
- `tests/extractor.test.ts`：开关关闭时无输出；开启时只多一行日志，提取结果不变。
