#!/usr/bin/env node
/**
 * Measure where `paginate` puts page starts for the rowspan fixture.
 *
 * Loads a built unpacked extension into Chrome for Testing, stages the fixture
 * print payload through the extension's own storage, opens the real print page,
 * and reads the laid-out geometry back out of it. Writes one JSON artifact:
 * page starts, every table row's box, every `rowspan` cell's box, and the sheet
 * heights.
 *
 * The hit count is computed with the **production predicate's** rule — a page
 * start strictly inside a cell's border box, no tolerance:
 *
 *     cell.top < start && start < cell.bottom
 *
 * That is deliberately not `top+0.5 < start < bottom-0.5`. The half pixel was
 * an older test-side inset; production never had one, and a limit 0.4px inside
 * a cell still gets clipped by `overflow: hidden`.
 *
 * Usage:
 *
 *   node scripts/measure-rowspan-pagination.mjs \
 *     --dist /path/to/worktree/dist \
 *     --commit <git-sha> \
 *     --label before|after \
 *     --out docs/diagnostics/rowspan/<name>.json \
 *     [--chrome <path to Chrome for Testing>] [--port 9333]
 *
 * The script launches and kills its own Chrome, so it does not depend on a
 * browser already running. Exit code is non-zero if the print page never
 * produced sheets.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_CHROME =
  'Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

/** Same fixture text as the frozen unit-test baseline. */
const CELL_PAD = '再加一句话，让跨行单元格再高一点，从而覆盖更多垂直范围。';

const filler = (n) =>
  `<p>段落 ${n}：这是一段用于撑高文档的正文，内容本身不重要，只需要足够的行数让分页产生至少四页。Folio 的打印页会在 174mm 列宽下测量真实布局，因此这里的文字会真实换行。</p>`;

const ROWSPAN_OWNERS = [4, 9, 14, 19, 24, 29];

function buildFixtureHtml() {
  const rows = [];
  for (let i = 1; i <= 41; i += 1) {
    const cells = [];
    if (ROWSPAN_OWNERS.includes(i)) {
      cells.push(
        `<td rowspan="3" data-fixture="rs3" data-owner="${i}">跨三行 A${i}：这一格跨过三行，页起点若落在这三行之间，它就会被切成两半。${CELL_PAD}</td>`
      );
    }
    cells.push(`<td>行 ${i} 第二列：普通单元格文本，用于给这一行提供稳定的高度。</td>`);
    cells.push(`<td>行 ${i} 第三列：另一段普通文本，让每行的盒高保持在两行文字以上。</td>`);
    rows.push(`<tr data-row="${i}">${cells.join('')}</tr>`);
  }

  return (
    Array.from({ length: 47 }, (_, i) => filler(i + 1)).join('') +
    `<table><thead><tr><th>分组（跨三行）</th><th>列二</th><th>列三</th></tr></thead><tbody>${rows.join('')}</tbody></table>` +
    filler(99)
  );
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key?.startsWith('--')) throw new Error(`unexpected argument: ${key}`);
    args[key.slice(2)] = argv[i + 1];
  }
  for (const required of ['dist', 'commit', 'label', 'out']) {
    if (!args[required]) throw new Error(`missing --${required}`);
  }
  return args;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url, init) {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`${url} -> ${response.status}`);
  return response.json();
}

/** `/json/close/<id>` answers with plain text, not JSON. */
async function closeTarget(port, targetId) {
  const response = await fetch(`http://127.0.0.1:${port}/json/close/${targetId}`);
  if (!response.ok) throw new Error(`close ${targetId} -> ${response.status}`);
}

async function waitForChrome(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await fetchJson(`http://127.0.0.1:${port}/json/version`);
    } catch {
      await sleep(200);
    }
  }
  throw new Error('Chrome did not open its debugging port');
}

/**
 * Chrome derives an unpacked extension's id from the absolute path it was
 * loaded from: sha256 of the path, first 32 hex digits mapped 0-f to a-p.
 * Computing it is deterministic; scanning targets also finds component
 * extensions, which is how an earlier version ended up on
 * `chrome-error://chromewebdata/`.
 */
function extensionIdFor(dist) {
  const digest = sha256(realpathSync(dist)).slice(0, 32);
  return digest
    .split('')
    .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
    .join('');
}

/** Minimal CDP client over Node's built-in WebSocket. */
async function connect(port) {
  const version = await fetchJson(`http://127.0.0.1:${port}/json/version`);
  const socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });

  let nextId = 0;
  const pending = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    }
  };

  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = (nextId += 1);
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });

  return { socket, send };
}

async function openTab(port, send, url) {
  const target = await fetchJson(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
  });
  const { sessionId } = await send('Target.attachToTarget', { targetId: target.id, flatten: true });
  await send('Runtime.enable', {}, sessionId);
  return { id: target.id, sessionId };
}

async function evaluate(send, sessionId, expression) {
  const result = await send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true },
    sessionId
  );
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

async function measure({ dist, commit, label, out, chrome, port }) {
  const html = buildFixtureHtml();
  const token = sha256(`${label}:${commit}:${Date.now()}`).slice(0, 32);
  const profile = mkdtempSync(join(tmpdir(), 'folio-rowspan-'));
  const child = spawn(
    chrome,
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      `--disable-extensions-except=${dist}`,
      `--load-extension=${dist}`,
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  try {
    const version = await waitForChrome(port);
    const extensionId = extensionIdFor(dist);
    const { socket, send } = await connect(port);

    try {
      const stage = await openTab(port, send, `chrome-extension://${extensionId}/changelog.html`);
      const payload = {
        title: 'Rowspan 分页几何基线',
        byline: null,
        siteName: null,
        content: html,
        sourceUrl: 'https://example.com/rowspan-fixture',
        exportedAt: 1,
      };
      await evaluate(
        send,
        stage.sessionId,
        `chrome.storage.session.set({'print_payload_${token}': ${JSON.stringify(payload)}})`
      );
      await closeTarget(port, stage.id);

      const page = await openTab(port, send, `chrome-extension://${extensionId}/print.html#${token}`);
      let ready = false;
      for (let i = 0; i < 300; i += 1) {
        if (await evaluate(send, page.sessionId, `document.querySelectorAll('.p-sheet').length > 0`)) {
          ready = true;
          break;
        }
        await sleep(100);
      }
      if (!ready) throw new Error('print page produced no sheets');

      const geometry = await evaluate(
        send,
        page.sessionId,
        `(() => {
          const doc = document.querySelector('#sheet .p-doc');
          const docTop = doc.getBoundingClientRect().top;
          const table = doc.querySelector('.p-table-wrap table');
          const rows = table ? Array.from(table.rows) : [];
          return {
            docHeight: doc.getBoundingClientRect().height,
            tableTop: table ? table.getBoundingClientRect().top - docTop : null,
            tableHeight: table ? table.getBoundingClientRect().height : null,
            tableLong: doc.querySelector('.p-table-wrap')?.getAttribute('data-long') ?? null,
            rows: rows.map((row) => {
              const rect = row.getBoundingClientRect();
              return {
                row: row.dataset.row === undefined ? null : Number(row.dataset.row),
                top: rect.top - docTop,
                height: rect.height,
                bottom: rect.bottom - docTop,
              };
            }),
            cells: Array.from(doc.querySelectorAll('td[rowspan]')).map((cell) => {
              const rect = cell.getBoundingClientRect();
              return {
                owner: Number(cell.dataset.owner),
                rowSpan: cell.rowSpan,
                top: rect.top - docTop,
                height: rect.height,
                bottom: rect.bottom - docTop,
              };
            }),
            starts: Array.from(document.querySelectorAll('.p-sheet')).map((sheet) =>
              Number(sheet.dataset.pageStart)
            ),
            sheets: Array.from(document.querySelectorAll('.p-sheet')).map((sheet) => ({
              page: Number(sheet.dataset.page),
              start: Number(sheet.dataset.pageStart),
              viewportHeight: sheet.querySelector('.p-sheet__viewport')
                ? sheet.querySelector('.p-sheet__viewport').getBoundingClientRect().height
                : null,
            })),
          };
        })()`
      );

      // Production rule: strict open interval, no inset.
      const hits = [];
      for (const start of geometry.starts) {
        for (const cell of geometry.cells) {
          if (cell.top < start && start < cell.bottom) {
            hits.push({ pageStart: start, owner: cell.owner, cellTop: cell.top, cellBottom: cell.bottom });
          }
        }
      }

      const artifact = {
        schemaVersion: 1,
        kind: 'folio-rowspan-pagination-geometry',
        label,
        buildCommit: commit,
        measuredAt: new Date().toISOString(),
        chrome: {
          product: version.Browser,
          protocolVersion: version['Protocol-Version'],
          executable: chrome,
        },
        environment:
          'Chrome for Testing, unpacked @folio dist/, Folio print.css: 11pt root, body line-height 1.6, .p-table 0.9em, cell padding 1.6mm/2.2mm, border-collapse',
        fixture: {
          description:
            '47 filler paragraphs, 41-row table whose rows 4/9/14/19/24/29 open a rowspan=3 cell, one trailing paragraph',
          htmlSha256: sha256(html),
          htmlLength: html.length,
        },
        criterion: {
          rule: 'cell.top < pageStart && pageStart < cell.bottom',
          inset: 0,
          note: 'Production coveringCellOwner has no tolerance. A limit 0.4px inside a cell still gets clipped by the sheet overflow.',
        },
        pageContentHeightPx: (297 - 20 * 2) * (96 / 25.4),
        startGaps: geometry.starts.slice(1).map((start, i) => start - geometry.starts[i]),
        hits,
        hitCount: hits.length,
        geometry,
      };

      // The repository's pre-commit hook runs Prettier on *.json, so the bytes
      // you commit are not the bytes written here. Hash the committed file
      // (after `prettier --write`) and record that value; the README hash test
      // checks the two agree.
      writeFileSync(out, `${JSON.stringify(artifact, null, 2)}\n`);
      console.log(
        JSON.stringify(
          {
            out,
            label,
            buildCommit: commit,
            docHeight: artifact.geometry.docHeight,
            tableHeight: artifact.geometry.tableHeight,
            starts: artifact.geometry.starts,
            hitCount: artifact.hitCount,
            hits: artifact.hits,
          },
          null,
          2
        )
      );
    } finally {
      socket.close();
    }
  } finally {
    child.kill('SIGTERM');
    await sleep(500);
    rmSync(profile, { recursive: true, force: true });
  }
}

const args = parseArgs(process.argv.slice(2));
await measure({
  dist: args.dist,
  commit: args.commit,
  label: args.label,
  out: args.out,
  chrome: args.chrome ?? join(process.env.HOME ?? '', DEFAULT_CHROME),
  port: Number(args.port ?? 9333),
});
