#!/usr/bin/env node
/**
 * Collect the collapse evidence for a list of blocks taken from an extraction
 * artifact.
 *
 * Why this exists: `after-navier-stokes-*.json` records `missingVisible: 57`,
 * and 13 of them are `<p>` inside Wikipedia's "derivation" collapsible. The
 * artifact says `layout.visible: true` with offsetHeight 25–217px, which cannot
 * be true of an element under `display: none` — so the collapse mechanism is
 * not the one the block classifier assumes. This script prints the computed
 * style of every ancestor instead of guessing.
 *
 * Two renders are measured, on purpose:
 *
 *   frozen — `Emulation.setScriptExecutionDisabled` before navigation, the same
 *            condition the extraction harness uses. It is reproducible, and it
 *            is also why the artifact sees layout: MediaWiki's collapsible
 *            CSS is gated on the `client-js` class that its own JS adds, so a
 *            script-frozen page renders collapsed content *expanded*.
 *   live   — scripts on, the page as a reader actually meets it. This is the
 *            only render in which "default collapsed" is an observable fact.
 *
 * The diagnostic script (`scripts/diagnose-extraction.js`) is not modified: it
 * is pinned by `scriptSha256` in every artifact, and changing it would break
 * before/after comparability. This is a separate, read-only measurement.
 *
 * Usage:
 *   node scripts/capture-collapse-evidence.mjs \
 *     --blocks docs/diagnostics/after-navier-stokes-1388797352-4090a4c.json \
 *     --url 'https://en.wikipedia.org/wiki/Navier%E2%80%93Stokes_equations?oldid=1388797352' \
 *     --out docs/diagnostics/collapse-evidence-navier-stokes-1388797352-4090a4c.json \
 *     --chrome "$HOME/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const DEFAULTS = {
  chrome: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  port: 9334,
  viewport: '1440x900',
};

function parseArgs(argv) {
  const args = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`);
    if (value === undefined || value.startsWith('--')) throw new Error(`${key} needs a value`);
    const camel = key.slice(2).replace(/-([a-z])/g, (_m, letter) => letter.toUpperCase());
    args[camel] = value;
    i += 1;
  }
  for (const required of ['blocks', 'url', 'out']) {
    if (!args[required]) throw new Error(`--${required} is required`);
  }
  args.port = Number(args.port);
  return args;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function httpJson(port, path) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`);
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response.json();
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

async function launchChrome(args) {
  const profile = mkdtempSync(join(tmpdir(), 'folio-collapse-'));
  const chromeArgs = [
    '--headless=new',
    '--disable-gpu',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${args.port}`,
    '--no-first-run',
    '--no-default-browser-check',
    `--window-size=${args.viewport.replace('x', ',')}`,
    'about:blank',
  ];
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
  return { child, profile };
}

function machineDescription() {
  const model = spawnSync('sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }).stdout.trim();
  const release = spawnSync('uname', ['-r'], { encoding: 'utf8' }).stdout.trim();
  return `${process.platform} ${release} ${process.arch} ${model}`.trim();
}

/**
 * Runs in the page. Resolves each block's `selectorPath` and reads the computed
 * style of every element on the chain, nearest first.
 *
 * Resolution is tolerant in one direction only: the recorded classes must be a
 * subset of the element's current classes. The live render adds classes
 * (`client-js`, JS-set state classes), and a strict equality test would report
 * "block gone" for an element that is right there.
 */
const COLLECT_SOURCE = `(() => {
  const BLOCKS = __FOLIO_BLOCKS__;

  const STYLE_PROPS = [
    'display',
    'visibility',
    'opacity',
    'maxHeight',
    'height',
    'overflow',
    'overflowY',
    'overflowX',
    'position',
    'contentVisibility',
    'pointerEvents',
  ];

  function parseSegment(text) {
    const match = /^([a-zA-Z0-9-]+)(?:#([^.#]+))?((?:\\.[^.#]+)*)$/.exec(text);
    if (!match) return null;
    const classes = match[3] ? match[3].split('.').filter(Boolean) : [];
    return { tag: match[1].toLowerCase(), id: match[2] || '', classes };
  }

  function matches(element, segment, isRoot) {
    if (!element || !element.tagName) return false;
    if (element.tagName.toLowerCase() !== segment.tag) return false;
    // The recorded root is <body class="… reader-mode-active">; the class list
    // is the artifact's own reading-mode state, not part of the identity of the
    // root, and re-measuring here never has reading mode on.
    if (isRoot) return true;
    if (segment.id && element.id !== segment.id) return false;
    for (const name of segment.classes) {
      if (!element.classList || !element.classList.contains(name)) return false;
    }
    return true;
  }

  function resolve(path, block) {
    const segments = String(path).split(' > ').map(parseSegment);
    if (segments.some((segment) => !segment)) return { element: null, reason: 'unparsable-path' };
    // The path is nearest-first and ends at <body>; walk it the other way.
    const root = segments[segments.length - 1];
    if (!matches(document.body, root, true)) return { element: null, reason: 'body-mismatch' };
    let current = document.body;
    for (let i = segments.length - 2; i >= 0; i -= 1) {
      const wanted = segments[i];
      let found = null;
      const textPrefix = String(block && block.textStart40 ? block.textStart40 : '')
        .trim()
        .replace(/[\\s]+/g, ' ');
      for (const child of current.children) {
        if (!matches(child, wanted, false)) continue;
        if (i === 0 && textPrefix && !wanted.id) {
          const candidateText = String(child.textContent || '').trim().replace(/[\\s]+/g, ' ');
          if (!candidateText.includes(textPrefix)) continue;
        }
        found = child;
        break;
      }
      if (!found) {
        return { element: null, reason: 'segment-missing:' + (i + 1) + ':' + String(path).split(' > ')[i] };
      }
      current = found;
    }
    return { element: current, reason: '' };
  }

  function classTokens(element) {
    const raw = element.getAttribute ? element.getAttribute('class') : '';
    return String(raw || '').trim().split(/\\s+/).filter(Boolean);
  }

  function readStyle(element) {
    const computed = getComputedStyle(element);
    const style = {};
    for (const prop of STYLE_PROPS) style[prop] = computed[prop];
    const rect = element.getBoundingClientRect();
    // A toggle is only evidence for the element that owns the collapsible.
    // A document-wide querySelector for the toggle class finds the first one in
    // the whole document, so every ancestor would "have" a closed toggle and the
    // test would be true for everything — the exact always-pass shape this
    // measurement is supposed to rule out. Scope it to the element that owns the
    // widget class.
    const ownsWidget = /(^|[\\s])(mw-collapsible|mw-collapsible-content|hidden-content|hidden-begin)([\\s]|$)/.test(
      element.getAttribute('class') || ''
    );
    const toggle =
      ownsWidget && element.querySelector ? element.querySelector('.mw-collapsible-toggle') : null;
    return {
      tag: element.tagName.toLowerCase(),
      id: element.id || '',
      class: element.getAttribute('class') || '',
      classes: classTokens(element),
      style,
      ariaExpanded: element.getAttribute('aria-expanded'),
      ariaHidden: element.getAttribute('aria-hidden'),
      hiddenAttribute: element.hasAttribute('hidden'),
      detailsOpen: element.tagName === 'DETAILS' ? element.hasAttribute('open') : null,
      offsetHeight: element.offsetHeight,
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      clientRects: element.getClientRects().length,
      rect: { width: Math.round(rect.width * 100) / 100, height: Math.round(rect.height * 100) / 100 },
      toggle: toggle
        ? {
            tag: toggle.tagName.toLowerCase(),
            text: (toggle.textContent || '').trim().slice(0, 40),
            ariaExpanded: toggle.getAttribute('aria-expanded'),
            display: getComputedStyle(toggle).display,
          }
        : null,
    };
  }

  const results = [];
  const cache = new Map();
  for (const block of BLOCKS) {
    const resolved = resolve(block.selectorPath, block);
    const element = resolved.element;
    const chain = [];
    if (element) {
      let current = element;
      let guard = 0;
      while (current && current.tagName && guard < 64) {
        const key = current === element ? 'self' : String(guard);
        let entry = cache.get(current);
        if (!entry) {
          entry = readStyle(current);
          cache.set(current, entry);
        }
        chain.push(entry);
        if (current === document.body) break;
        current = current.parentElement;
        guard += 1;
      }
    }
    results.push({
      id: block.id,
      tag: block.tag,
      chars: block.chars,
      textStart40: block.textStart40,
      selectorPath: block.selectorPath,
      resolved: Boolean(element),
      resolveReason: resolved.reason,
      elementTextStart40: element ? (element.textContent || '').trim().slice(0, 40) : '',
      // An unresolved path is not proof the block is gone: the live render may
      // have rewritten the wrapper. Look the id up so the two readings can be
      // told apart instead of both collapsing into "missing".
      idLookup: (() => {
        if (element) return null;
        const match = /#([^.#]+)/.exec(String(block.selectorPath).split(' > ')[0] || '');
        if (!match) return { id: '', found: false, note: 'path has no id' };
        const found = document.getElementById(match[1]);
        return {
          id: match[1],
          found: Boolean(found),
          tag: found ? found.tagName.toLowerCase() : '',
          class: found ? found.getAttribute('class') || '' : '',
          textStart40: found ? (found.textContent || '').trim().slice(0, 40) : '',
          offsetHeight: found ? found.offsetHeight : null,
        };
      })(),
      chain,
    });
  }

  return JSON.stringify({
    htmlClass: document.documentElement.getAttribute('class') || '',
    bodyClass: document.body.getAttribute('class') || '',
    viewport: { width: window.innerWidth, height: window.innerHeight },
    results,
  });
})()`;

async function measure(client, blocks) {
  const source = COLLECT_SOURCE.replace('__FOLIO_BLOCKS__', JSON.stringify(blocks));
  return JSON.parse(await client.evaluate(source));
}

async function loadPage(client, url, freeze) {
  await client.send('Page.navigate', { url: 'about:blank' });
  await waitFor(
    async () => {
      const state = await client.evaluate('document.readyState');
      return state === 'complete' ? state : null;
    },
    15000,
    'blank page'
  );
  await client.send('Emulation.setScriptExecutionDisabled', { value: freeze });
  await client.send('Page.navigate', { url });
  await waitFor(
    async () => {
      const state = await client.evaluate('document.readyState + "|" + location.href');
      return state && state.startsWith('complete|') && !state.includes('about:blank') ? state : null;
    },
    30000,
    'page load'
  );
  if (freeze) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
    // Only re-enable so the collector itself can be evaluated; the page's own
    // scripts never ran.
    await client.send('Emulation.setScriptExecutionDisabled', { value: false });
  } else {
    // Wikipedia keeps rewriting the collapsible state after load; wait until
    // the element count and the body text stop moving.
    let last = null;
    let stable = 0;
    const started = Date.now();
    while (stable < 4) {
      const signature = await client.evaluate(
        'document.getElementsByTagName("*").length + "|" + document.body.textContent.length + "|" + document.readyState'
      );
      if (signature === last) stable += 1;
      else {
        stable = 0;
        last = signature;
      }
      if (Date.now() - started > 25000) throw new Error(`DOM did not stabilize: ${signature}`);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1000));
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const artifact = JSON.parse(readFileSync(resolve(args.blocks), 'utf8'));
  const blocks = artifact.blocks
    .filter((block) => block.categoryKey === 'visible' && !block.duplicate)
    .map((block) => ({
      id: block.id,
      tag: String(block.blockTag || '').replace(/^<([a-zA-Z0-9]+).*$/, '$1').toLowerCase(),
      chars: block.charsNormalized,
      textStart40: block.textStart40,
      selectorPath: block.selectorPath,
    }));
  process.stderr.write(`[collapse] ${blocks.length} blocks from ${args.blocks}\n`);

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

    await loadPage(client, args.url, true);
    const frozen = await measure(client, blocks);
    process.stderr.write('[collapse] frozen render measured\n');

    await loadPage(client, args.url, false);
    const live = await measure(client, blocks);
    process.stderr.write('[collapse] live render measured\n');

    const versionInfo = await httpJson(args.port, '/json/version');
    const chromeVersion = String(versionInfo.Browser || '')
      .replace(/^Chrome\//, '')
      .split(' ')[0];

    const collectorSha256 = sha256(readFileSync(new URL(import.meta.url)));
    const payload = {
      schemaVersion: 1,
      kind: 'folio-collapse-evidence',
      generatedAt: new Date().toISOString(),
      source: {
        blocksArtifact: args.blocks,
        blocksArtifactSha256: sha256(readFileSync(resolve(args.blocks))),
        blockCount: blocks.length,
      },
      page: {
        url: args.url,
        revid: artifact.page && artifact.page.revid ? artifact.page.revid : null,
        wikitextSha256: artifact.page ? artifact.page.wikitextSha256 : null,
        title: artifact.page ? artifact.page.title : '',
      },
      chromeVersion,
      machine: machineDescription(),
      collectorSha256,
      collectorPath: 'scripts/capture-collapse-evidence.mjs',
      renders: {
        frozen: { scriptExecutionDisabled: true, ...frozen },
        live: { scriptExecutionDisabled: false, ...live },
      },
    };
    writeFileSync(resolve(args.out), JSON.stringify(payload, null, 2) + '\n');
    process.stdout.write(
      JSON.stringify(
        {
          out: args.out,
          blocks: blocks.length,
          frozenResolved: frozen.results.filter((entry) => entry.resolved).length,
          liveResolved: live.results.filter((entry) => entry.resolved).length,
          frozenHtmlClass: frozen.htmlClass,
          liveHtmlClass: live.htmlClass,
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    if (client) client.close();
    chrome.child.kill('SIGTERM');
  }
}

main().catch((error) => {
  process.stderr.write(`[collapse] failed: ${error && error.stack ? error.stack : error}\n`);
  process.exitCode = 1;
});
