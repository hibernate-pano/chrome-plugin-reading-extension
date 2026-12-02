#!/usr/bin/env node
/**
 * Reproducible extraction snapshot harness.
 *
 * It builds the extension from a detached worktree, loads that build into a
 * fresh Chrome profile, activates reading mode through the real service
 * worker, runs scripts/diagnose-extraction.js in the page's main world, and
 * writes one JSON snapshot with an environment header.
 *
 * Why a detached worktree: `dirty` must mean "the build did not come from a
 * modified tree". The harness samples `git status --porcelain` after
 * `pnpm install --frozen-lockfile` and *before* `pnpm build`, because the build
 * writes dist/ and a later sample would always look dirty.
 *
 * Usage (see docs/diagnostics/README.md for the full procedure):
 *
 *   node scripts/capture-extraction-snapshot.mjs \
 *     --worktree /tmp/folio-before \
 *     --url 'https://en.wikipedia.org/wiki/Navier%E2%80%93Stokes_equations' \
 *     --out /tmp/before-navier-stokes-<revid>-<buildCommit12>.json
 *
 * The --worktree checkout must contain this repository at the commit being
 * measured (scripts/diagnose-extraction.js is read from it).
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';


/**
 * Article-container render fingerprint. Algorithm is spec'd in
 * docs/diagnostics/README.md; both sides must use the same version.
 *
 * Scope: the article container (main#content / main / article / #mw-content-text
 * / #content / body), depth <= 12. Each element contributes only
 * `tag|class|role`; text, id, style and data-* are excluded because they carry
 * dates, editor names and framework-generated ids. CSS Modules hash suffixes
 * are normalized (GroupCell__3rf5gs -> GroupCell__H).
 */
const FINGERPRINT_SOURCE = `(() => {
  const HASH_SUFFIX = /^(.+?)(__|_|-)([A-Za-z0-9_-]{5,8})$/;
  const looksHashed = (token) => {
    const match = token.match(HASH_SUFFIX);
    if (!match) return null;
    const [, prefix, separator, suffix] = match;
    if (!prefix) return null;
    if (!/[A-Z0-9]/.test(suffix)) return null;
    return { prefix, separator, suffix };
  };
  const normalizeClass = (raw) => {
    if (!raw) return '';
    return raw.trim().split(/\\s+/).filter(Boolean).map((token) => {
      const hashed = looksHashed(token);
      return hashed ? hashed.prefix + hashed.separator + 'H' : token;
    }).join(' ');
  };
  const candidates = ['main#content', 'main', 'article', '#mw-content-text', '#content'];
  let scope = null;
  let scopeName = 'body';
  for (const candidate of candidates) {
    const found = document.querySelector(candidate);
    if (found) { scope = found; scopeName = candidate; break; }
  }
  if (!scope) scope = document.body;
  const rows = [];
  let maxDepth = 0;
  const walk = (element, depth, path) => {
    if (!element || depth > 12) return;
    maxDepth = Math.max(maxDepth, depth);
    rows.push({
      depth,
      path,
      tag: element.tagName.toLowerCase(),
      classRaw: element.getAttribute('class') || '',
      classNorm: normalizeClass(element.getAttribute('class') || ''),
      role: element.getAttribute('role') || '',
    });
    const counts = new Map();
    for (const child of Array.from(element.children)) {
      const tag = child.tagName.toLowerCase();
      const n = (counts.get(tag) || 0) + 1;
      counts.set(tag, n);
      walk(child, depth + 1, path + ' > ' + tag + ':nth-of-type(' + n + ')');
    }
  };
  walk(scope, 0, scopeName);
  const payload = rows.map((row) => row.tag + '|' + row.classNorm + '|' + row.role).join('\\n');
  return { scopeName, rows, payload, elementCount: rows.length, maxDepth };
})()`;

/** First differing fingerprint row, for --fingerprint-only. */
function firstFingerprintDifference(beforeRows, afterRows) {
  const length = Math.max(beforeRows.length, afterRows.length);
  for (let i = 0; i < length; i += 1) {
    const before = beforeRows[i];
    const after = afterRows[i];
    if (!before || !after) {
      return {
        index: i,
        path: (before || after).path,
        before: before ? `${before.tag}|${before.classNorm}|${before.role}` : '(missing)',
        after: after ? `${after.tag}|${after.classNorm}|${after.role}` : '(missing)',
        classOnly: false,
        hashSuspect: false,
      };
    }
    if (before.tag !== after.tag || before.classNorm !== after.classNorm || before.role !== after.role) {
      const classOnly = before.tag === after.tag && before.role === after.role;
      return {
        index: i,
        path: after.path,
        before: `${before.tag}|${before.classNorm}|${before.role}`,
        after: `${after.tag}|${after.classNorm}|${after.role}`,
        beforeClassRaw: before.classRaw,
        afterClassRaw: after.classRaw,
        classOnly,
        hashSuspect: classOnly && /[A-Z0-9]/.test(before.classNorm.replace(/\\bH\\b/g, '')),
      };
    }
  }
  return null;
}

const DEFAULTS = {
  chrome: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  port: 9333,
  viewport: '1440x900',
  category: 'visible',
};

function parseArgs(argv) {
  const args = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`);
    const name = key.slice(2);
    if (name === 'no-prepare') {
      args.prepare = false;
      continue;
    }
    if (name === 'headful') {
      args.headless = false;
      continue;
    }
    if (name === 'full-text') {
      args.fullText = true;
      continue;
    }
    if (name === 'fingerprint-only') {
    args.fingerprintOnly = value;
    i += 1;
    continue;
  }
  if (name === 'no-freeze-js') {
      args.freezePageJs = false;
      continue;
    }
    if (name === 'wait-after-overlay-ms') {
      args.waitAfterOverlayMs = Number(value);
      i += 1;
      continue;
    }
    if (value === undefined || value.startsWith('--')) throw new Error(`${key} needs a value`);
    const camel = name.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
    args[camel] = value;
    i += 1;
  }
  if (args.prepare === undefined) args.prepare = true;
  if (args.headless === undefined) args.headless = true;
  if (args.freezePageJs === undefined) args.freezePageJs = true;
  if (args.waitAfterOverlayMs === undefined) args.waitAfterOverlayMs = 0;
  if (!args.worktree) throw new Error('--worktree is required');
  if (!args.url) throw new Error('--url is required');
  if (!args.out) throw new Error('--out is required');
  return args;
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}):\n${result.stderr || ''}`);
  }
  return result.stdout;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function listFiles(dir, base = dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) listFiles(full, base, out);
    else out.push(relative(base, full).split(sep).join('/'));
  }
  return out;
}

/** Algorithm is spec'd in docs/diagnostics/README.md; do not change silently. */
function computeBuildId(distDir) {
  const hash = createHash('sha256');
  for (const rel of listFiles(distDir)) {
    const fileHash = sha256(readFileSync(join(distDir, rel)));
    hash.update(`${rel}\u0000${fileHash}\n`);
  }
  return hash.digest('hex');
}

async function httpJson(port, path) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`);
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response.json();
}

/** Find the Folio service worker among all extension workers. */
async function findFolioWorker(port, timeoutMs) {
  const started = Date.now();
  const seen = [];
  for (;;) {
    const list = await httpJson(port, '/json/list');
    for (const target of list) {
      if (target.type !== 'service_worker' || !target.url.endsWith('/background.js')) continue;
      if (seen.some((entry) => entry.url === target.url)) continue;
      seen.push({ url: target.url });
      const client = await connect(target.webSocketDebuggerUrl);
      try {
        const name = await client.evaluate('chrome.runtime.getManifest().name');
        if (name === 'Folio') return client;
      } catch {
        // Not an inspectable worker; keep looking.
      }
      client.close();
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`Folio service worker not found; saw ${JSON.stringify(seen.map((entry) => entry.url))}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
}

/**
 * Wait until the DOM signature stops changing for three consecutive samples.
 * Wikipedia finishes its scripts after load; sampling too early makes block
 * counts drift between runs, which would make the before/after comparison
 * meaningless.
 */
async function waitForStableDom(client, timeoutMs) {
  const started = Date.now();
  let last = null;
  let stable = 0;
  while (stable < 3) {
    const signature = await client.evaluate(
      'document.getElementsByTagName("*").length + "|" + (document.body ? document.body.textContent.length : 0) + "|" + document.readyState'
    );
    if (signature === last) stable += 1;
    else {
      stable = 0;
      last = signature;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`DOM did not stabilize: ${signature}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
}

async function waitFor(check, timeoutMs, label) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
}

/** Minimal CDP client over Node's built-in WebSocket (no dependency added). */
async function connect(wsUrl) {
  const socket = new WebSocket(wsUrl);
  await new Promise((resolvePromise, reject) => {
    socket.addEventListener('open', resolvePromise, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolvePromise, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolvePromise(message.result);
    }
  });

  return {
    async send(method, params = {}) {
      const id = nextId;
      nextId += 1;
      return new Promise((resolvePromise, reject) => {
        pending.set(id, { resolvePromise, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails) {
        throw new Error(`page evaluation failed: ${JSON.stringify(result.exceptionDetails)}`);
      }
      return result.result.value;
    },
    close() {
      socket.close();
    },
  };
}

function decodeWikiTitle(url) {
  const parsed = new URL(url);
  const match = parsed.pathname.match(/^\/wiki\/(.+)$/);
  if (!match) return null;
  return decodeURIComponent(match[1].replace(/_/g, ' '));
}

/** Resolve revid + sha256 of the raw wikitext, then pin the URL to that revid. */
async function pinWikipediaPage(url) {
  const parsed = new URL(url);
  if (!/(^|\.)wikipedia\.org$/.test(parsed.hostname)) {
    return { url, revid: null, wikitextSha256: null, title: null };
  }
  const title = decodeWikiTitle(url);
  if (!title) throw new Error(`cannot parse wiki title from ${url}`);

  const api = new URL('https://' + parsed.hostname + '/w/api.php');
  api.search = new URLSearchParams({
    action: 'query',
    prop: 'revisions',
    titles: title,
    rvprop: 'ids|timestamp',
    format: 'json',
    formatversion: '2',
  }).toString();
  const query = await (await fetch(api)).json();
  const revision = query.query.pages[0].revisions[0];
  const revid = revision.revid;

  const raw = new URL('https://' + parsed.hostname + '/w/index.php');
  raw.search = new URLSearchParams({ title, action: 'raw', oldid: String(revid) }).toString();
  const wikitext = Buffer.from(await (await fetch(raw)).arrayBuffer());
  const wikitextSha256 = sha256(wikitext);

  const pinned = new URL(url);
  pinned.searchParams.set('oldid', String(revid));
  return { url: pinned.toString(), revid, wikitextSha256, title };
}

async function launchChrome(args) {
  const profile = mkdtempSync(join(tmpdir(), 'folio-snapshot-'));
  const dist = resolve(args.worktree, 'dist');
  const chromeArgs = [
    args.headless ? '--headless=new' : null,
    '--disable-gpu',
    `--user-data-dir=${profile}`,
    `--load-extension=${dist}`,
    `--disable-extensions-except=${dist}`,
    `--remote-debugging-port=${args.port}`,
    '--no-first-run',
    '--no-default-browser-check',
    `--window-size=${args.viewport.replace('x', ',')}`,
    'about:blank',
  ].filter(Boolean);
  const child = spawn(args.chrome, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  child.on('exit', (code) => {
    if (code !== 0) process.stderr.write(stderr);
  });

  await waitFor(
    async () => {
      try {
        return await httpJson(args.port, '/json/version');
      } catch {
        return null;
      }
    },
    20000,
    'Chrome DevTools endpoint'
  );

  return { child, profile, dist };
}

function machineDescription() {
  const model = spawnSync('sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }).stdout.trim();
  return `${process.platform} ${spawnSync('uname', ['-r'], { encoding: 'utf8' }).stdout.trim()} ${process.arch} ${model}`.trim();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const worktree = resolve(args.worktree);
  const dist = resolve(worktree, 'dist');
  // Rule: the script always comes from the measured commit, never from a
  // clipboard or another checkout. The worktree is that commit.
  const diagnosticPath = resolve(worktree, 'scripts/diagnose-extraction.js');

  // Order matters: install -> sample dirty -> build -> buildId.
  if (args.prepare) {
    process.stderr.write('[snapshot] pnpm install --frozen-lockfile\n');
    run('pnpm', ['install', '--frozen-lockfile'], worktree);
  }
  const dirty = run('git', ['status', '--porcelain'], worktree);
  const scriptSha256Pre = sha256(readFileSync(diagnosticPath));
  if (args.prepare) {
    process.stderr.write('[snapshot] pnpm run build\n');
    run('pnpm', ['run', 'build'], worktree);
  }
  const buildCommit = run('git', ['rev-parse', 'HEAD'], worktree).trim();
  const buildId = computeBuildId(dist);
  const diagnosticScript = readFileSync(diagnosticPath, 'utf8');
  const lockfileSha256 = sha256(readFileSync(resolve(worktree, 'pnpm-lock.yaml')));
  const nodeVersion = process.version;
  const pnpmVersion = run('pnpm', ['--version'], worktree).trim();

  const pinned = await pinWikipediaPage(args.url);
  process.stderr.write(`[snapshot] measuring ${pinned.url}\n`);

  // --fingerprint-only: re-fetch the same revision, compute the article
  // container fingerprint, and diff it against the snapshot's. No extraction,
  // no reading mode — this answers "did the DOM wrapper change?" only.
  if (args.fingerprintOnly) {
    const before = JSON.parse(readFileSync(resolve(args.fingerprintOnly), 'utf8')).renderFingerprint;
    if (!before) throw new Error(`${args.fingerprintOnly} has no renderFingerprint`);
    const chrome = await launchChrome(args);
    let client;
    try {
      const page = await waitFor(
        async () => {
          const list = await httpJson(args.port, '/json/list');
          return list.find((target) => target.type === 'page' && target.webSocketDebuggerUrl) || null;
        },
        20000,
        'page target'
      );
      client = await connect(page.webSocketDebuggerUrl);
      await client.send('Page.enable');
      await client.send('Runtime.enable');
      if (args.freezePageJs) {
        await client.send('Emulation.setScriptExecutionDisabled', { value: true });
      }
      await client.send('Page.navigate', { url: pinned.url });
      await waitFor(
        async () => {
          const state = await client.evaluate('document.readyState + "|" + location.href');
          return state && state.startsWith('complete|') && !state.includes('about:blank') ? state : null;
        },
        30000,
        'page load'
      );
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
      await client.send('Emulation.setScriptExecutionDisabled', { value: false });
      const after = JSON.parse(await client.evaluate(FINGERPRINT_SOURCE));
      const afterSha = sha256(after.payload);
      const diff = firstFingerprintDifference(before.rows || [], after.rows || []);
      const equal = afterSha === before.sha256;
      process.stdout.write(
        JSON.stringify(
          {
            equal,
            beforeSha256: before.sha256,
            afterSha256: afterSha,
            beforeElementCount: before.elementCount,
            afterElementCount: after.elementCount,
            beforeMaxDepth: before.maxDepth,
            afterMaxDepth: after.maxDepth,
            firstDifference: diff,
            verdict: equal
              ? 'fingerprint 相同：选择器可比，块缺失可判为「真的没了」'
              : '渲染变化，选择器不可比；不能据此说块不存在',
          },
          null,
          2
        ) + '\n'
      );
    } finally {
      if (client) client.close();
      chrome.child.kill('SIGTERM');
    }
    return;
  }

  const chrome = await launchChrome(args);
  let pageClient;
  let workerClient;
  try {
    const page = await waitFor(
      async () => {
        const list = await httpJson(args.port, '/json/list');
        return (
          list.find((target) => target.type === 'page' && target.webSocketDebuggerUrl) || null
        );
      },
      20000,
      'page target'
    );

    pageClient = await connect(page.webSocketDebuggerUrl);
    await pageClient.send('Page.enable');
    await pageClient.send('Runtime.enable');
    if (args.freezePageJs) {
      // Page scripts add/remove UI while we sample. Both sides of the
      // comparison use this, and the article itself is server-rendered.
      await pageClient.send('Emulation.setScriptExecutionDisabled', { value: true });
    }
    await pageClient.send('Page.navigate', { url: pinned.url });

    await waitFor(
      async () => {
        const state = await pageClient.evaluate('document.readyState + "|" + location.href');
        if (!state || !state.startsWith('complete|') || state.includes('about:blank')) return null;
        return state;
      },
      30000,
      'page load'
    );
    if (args.freezePageJs) {
      // The page's own scripts never ran: they were disabled before the
      // navigation, so the DOM is exactly the server-rendered HTML. That is
      // what makes the block count reproducible. Re-enable script execution
      // now only so the diagnostic script can be evaluated in this world.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
      await pageClient.send('Emulation.setScriptExecutionDisabled', { value: false });
    } else {
      await waitForStableDom(pageClient, 20000);
    }

    workerClient = await findFolioWorker(args.port, 20000);
    const activated = await workerClient.evaluate(`(async () => {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((candidate) => candidate.id && /^https?:/.test(candidate.url || ''));
        if (!tab) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        try {
          await chrome.tabs.sendMessage(tab.id, { type: 'PING' });
        } catch (error) {
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        const state = await chrome.tabs.sendMessage(tab.id, { type: 'GET_STATE' });
        if (!state || !state.isActive) {
          await chrome.tabs.sendMessage(tab.id, { type: 'ENABLE_READING_MODE' });
        }
        return JSON.stringify({ tabId: tab.id, wasActive: Boolean(state && state.isActive) });
      }
      return 'no-tab:' + JSON.stringify({
        name: chrome.runtime.getManifest().name,
        version: chrome.runtime.getManifest().version,
        tabs: (await chrome.tabs.query({})).map((tab) => ({
          id: tab.id,
          url: tab.url,
          pendingUrl: tab.pendingUrl,
          status: tab.status,
        })),
      });
    })()`);
    process.stderr.write(`[snapshot] activation: ${activated}\n`);
    if (String(activated).startsWith('no-tab')) {
      throw new Error(`extension service worker saw no http tab: ${activated}`);
    }

    await waitFor(
      async () => {
        const state = await pageClient.evaluate(`(() => {
          const host = document.getElementById('ai-reader-host');
          const chars = host && host.shadowRoot ? (host.shadowRoot.textContent || '').trim().length : 0;
          return chars > 100 ? String(chars) : '';
        })()`);
        return state;
      },
      60000,
      'reader overlay'
    );
    if (args.waitAfterOverlayMs > 0) {
      // For client-rendered pages (GitHub's SPA) the overlay appears before the
      // app has finished painting; a fixed wait keeps the sample honest.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, args.waitAfterOverlayMs));
    }
    if (!args.freezePageJs) {
      await waitForStableDom(pageClient, 20000);
    }

    const enrichment = `(() => {
      const result = globalThis.__folioDiag.run(document);
      const blocks = globalThis.__folioDiag.collectOriginalBlocks(document);
      const pathOf = (element) => {
        const parts = [];
        let current = element;
        while (current && current.tagName) {
          let name = current.tagName.toLowerCase();
          if (current.id) name += '#' + current.id;
          const className = (current.getAttribute('class') || '').trim();
          if (className) name += '.' + className.split(/\\s+/).join('.');
          parts.push(name);
          if (current === document.body) break;
          current = current.parentElement;
        }
        return parts;
      };
      const categoryZh = {
        visible: '正文缺失',
        partial: '部分缺失',
        metadata: '元数据',
        hidden: '隐藏',
        noscript: 'noscript',
        unmeasurable: '量不了',
      };
      // Two math口径, never mixed:
      //   page*    — every <math> in the page, including nav/sidebar formulas
      //   article* — <math> inside the reader overlay (extracted article only)
      const pageMathElements = Array.from(document.querySelectorAll('math'));
      const pageMathCharsTextContent = pageMathElements.reduce(
        (sum, element) => sum + (element.textContent || '').length,
        0
      );
      const host = document.getElementById('ai-reader-host');
      const shadow = host && host.shadowRoot;
      const articleMathElements = shadow ? Array.from(shadow.querySelectorAll('math')) : [];
      const articleMathCharsTextContent = articleMathElements.reduce(
        (sum, element) => sum + (element.textContent || '').length,
        0
      );

const fingerprint = globalThis.__folioFingerprint();

      const entries = result.blocks.map((entry, index) => {
        const element = blocks[index] && blocks[index].element;
        const chain = element ? pathOf(element) : [];
        return {
          index: entry.index,
          categoryKey: entry.category,
          category: categoryZh[entry.category] || entry.category,
          duplicate: entry.duplicate,
          occurrences: entry.occurrences,
          blockTag: entry.blockTag,
          charsNormalized: entry.chars,
          sentenceCount: entry.sentenceCount,
          textStart40: (blocks[index] ? blocks[index].text : entry.preview).slice(0, 40),
          text: ${args.fullText ? '(blocks[index] ? blocks[index].text : entry.preview)' : 'undefined'},
          selectorPath: chain.join(' > '),
          ancestorChain: chain,
          verdict: entry.verdict,
          reason: entry.reason,
          layout: entry.layout,
        };
      });
      return JSON.stringify({
        totals: result.totals,
        verdictGroups: result.verdictGroups,
        mathDroppedCharsTotal: result.mathDroppedCharsTotal,
        mathDroppedBlocks: result.mathDroppedBlocks,
        unclassifiedShare: result.unclassifiedShare,
        original: result.original,
        reader: { available: result.reader.available, chars: result.reader.chars, words: result.reader.words },
        coverage: result.coverage,
        fingerprint: {
          scope: fingerprint.scopeName,
          payload: fingerprint.payload,
          elementCount: fingerprint.elementCount,
          maxDepth: fingerprint.maxDepth,
          rows: fingerprint.rows,
        },
        math: {
          pageCharsTextContent: pageMathCharsTextContent,
          pageElements: pageMathElements.length,
          articleCharsTextContent: articleMathCharsTextContent,
          articleElements: articleMathElements.length,
        },
        entries,
      });
    })()`;

    const evaluationSource = `globalThis.__FOLIO_DIAG_MANUAL = true;\n${diagnosticScript}\nglobalThis.__folioFingerprint = () => (${FINGERPRINT_SOURCE});\n${enrichment}`;
    const measured = JSON.parse(await pageClient.evaluate(evaluationSource));

    const entries =
      args.category === 'all'
        ? measured.entries
        : measured.entries.filter((entry) => entry.categoryKey === args.category);
    const versionInfo = await httpJson(args.port, '/json/version');
    const chromeVersion = String(versionInfo.Browser || '').replace(/^Chrome\//, '').split(' ')[0];
    const pageTitle = await pageClient.evaluate('document.title');

    const scriptSha256Post = sha256(readFileSync(diagnosticPath));
    if (scriptSha256Post !== scriptSha256Pre) {
      throw new Error(
        `diagnostic script changed during measurement: ${scriptSha256Pre} != ${scriptSha256Post}`
      );
    }

    const methodId =
      'chrome-unpacked-extension-main-world' +
      '|freezePageJs=' + args.freezePageJs +
      '|waitAfterOverlayMs=' + args.waitAfterOverlayMs +
      '|category=' + args.category;
    const fingerprint = measured.fingerprint;
    const fingerprintSha256 = sha256(fingerprint.payload);
    const compareKeyInput = [
      methodId,
      machineDescription(),
      chromeVersion,
      pinned.url,
      pinned.revid === null ? '' : String(pinned.revid),
      pinned.wikitextSha256 === null ? '' : pinned.wikitextSha256,
    ].join('|');

    const output = {
      schemaVersion: 1,
      kind: 'folio-extraction-snapshot',
      method: methodId,
      methodDetail: {
        description:
          'Load the unpacked dist/ build into a fresh Chrome profile, activate reading mode through the real extension service worker, then run scripts/diagnose-extraction.js in the page main world.',
        commands: [
          `git worktree add --detach ${worktree} ${buildCommit}`,
          `cd ${worktree}`,
          'pnpm install --frozen-lockfile',
          '# sample dirty here, before build',
          'pnpm run build',
          `node scripts/capture-extraction-snapshot.mjs --worktree ${worktree} --url '${args.url}' --out <file>`,
        ],
        installCommand: 'pnpm install --frozen-lockfile',
        buildCommand: 'pnpm run build',
        activation: 'service worker: chrome.tabs.sendMessage(tabId, {type:"ENABLE_READING_MODE"})',
        headless: args.headless,
        freezePageJs: args.freezePageJs,
        waitAfterOverlayMs: args.waitAfterOverlayMs,
        viewport: args.viewport,
        chromeBinary: args.chrome,
        diagnosticScript: diagnosticPath,
        scriptSha256Pre,
        scriptSha256Post,
      },
      machine: machineDescription(),
      nodeVersion,
      pnpmVersion,
      lockfileSha256,
      chromeVersion,
      buildCommit,
      buildId,
      dirty,
      scriptPath: diagnosticPath,
      scriptSha256: scriptSha256Pre,
      scriptSha256Pre,
      scriptSha256Post,
      page: {
        url: pinned.url,
        title: pageTitle,
        revid: pinned.revid,
        wikitextSha256: pinned.wikitextSha256,
      },
      measuredAt: new Date().toISOString(),
      renderFingerprint: {
        fingerprintAlgorithm:
          'sha256(join("\\n", "tag|normalizedClass|role")) over the article container, document order, depth <= 12',
        fingerprintScope: fingerprint.scope,
        classNormalization: 'strip-hash-suffix-v1',
        sha256: fingerprintSha256,
        elementCount: fingerprint.elementCount,
        maxDepth: fingerprint.maxDepth,
        rows: fingerprint.rows,
      },
      compareKeyAlgorithm:
        'sha256(method|machine|chromeVersion|url|revid|wikitextSha256); buildCommit and buildId are excluded on purpose',
      compareKeyInput,
      compareKey: sha256(compareKeyInput),
      units: {
        bodyCharsInnerText:
          'document.body.innerText, whitespace-normalized; the diagnostic口径 behind the block counts',
        bodyCharsBlocksNormalized: 'TreeWalker blocks joined and whitespace-normalized; fallback only',
        readerCharsShadowText: 'reader shadow root textContent, whitespace-normalized',
        pageMathCharsTextContent:
          'sum of math.textContent.length over every <math> in the page (whole-page口径)',
        articleMathCharsTextContent:
          'sum of math.textContent.length over <math> inside the reader overlay (extracted-article口径)',
        note:
          'page-* is the whole-page口径, article-* is the extracted-article口径. They are not interchangeable, and neither is comparable to the fixture chain (textContent over the extracted article).',
      },
      summary: {
        bodyCharsInnerText:
          measured.original.source === 'innerText' ? measured.original.chars : null,
        bodyWordsInnerText:
          measured.original.source === 'innerText' ? measured.original.words : null,
        bodyCharsInnerTextStatus:
          measured.original.source === 'innerText' ? 'measured' : 'empty-or-unavailable',
        bodyCharsBlocksNormalized: measured.original.blockChars,
        bodyBlocks: measured.original.blocks,
        readerCharsShadowText: measured.reader.chars,
        readerWordsShadowText: measured.reader.words,
        pageMathCharsTextContent: measured.math.pageCharsTextContent,
        pageMathElements: measured.math.pageElements,
        articleMathCharsTextContent: measured.math.articleCharsTextContent,
        articleMathElements: measured.math.articleElements,
        coverageRatioReaderWordsOverBodyInnerText:
          measured.coverage && measured.coverage.ratio !== null ? measured.coverage.ratio : null,
        totals: measured.totals,
        verdictGroups: measured.verdictGroups,
        mathDroppedCharsTotal: measured.mathDroppedCharsTotal,
        mathDroppedBlocks: measured.mathDroppedBlocks,
        unclassifiedShare: measured.unclassifiedShare,
        categoryCounts: measured.entries.reduce((counts, entry) => {
          counts[entry.category] = (counts[entry.category] || 0) + 1;
          return counts;
        }, {}),
      },
      blockAccounting: {
        listLength: entries.length,
        uniqueCount: entries.filter((entry) => !entry.duplicate).length,
        duplicateCount: entries.filter((entry) => entry.duplicate).length,
        note:
          'The list keeps every matching block, including repeats of text that occurs more than once in the page. uniqueCount is the number to compare against totals.missingVisible.',
      },
      blocks: entries.map((entry, index) => ({
        id: `${args.idPrefix || 'block'}-${String(index + 1).padStart(3, '0')}`,
        ...entry,
      })),
    };

    writeFileSync(args.out, JSON.stringify(output, null, 2) + '\n');
    process.stdout.write(
      JSON.stringify({
        out: args.out,
        blocks: output.blocks.length,
        compareKey: output.compareKey,
        buildCommit,
        buildId,
        sha256: sha256(readFileSync(args.out)),
      }) + '\n'
    );
  } finally {
    if (pageClient) pageClient.close();
    if (workerClient) workerClient.close();
    chrome.child.kill('SIGTERM');
  }
}

main().catch((error) => {
  process.stderr.write(`[snapshot] FAILED: ${error.stack || error}\n`);
  process.exitCode = 1;
});
