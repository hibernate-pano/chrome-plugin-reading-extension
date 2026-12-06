/**
 * Reproduce the figure-multipage measurement in a plain Chrome tab.
 *
 * The real print page reads its payload from chrome.storage.session, which
 * only exists in the extension. This writes a copy of the built print page
 * into dist/repro.html with a stubbed session storage and the fixed fixture,
 * so the same bundled code runs without loading the extension.
 *
 * Usage (from the repo root):
 *   pnpm run build:debug
 *   node scripts/figure-repro-fixture.mjs
 *   python3 -m http.server 8765 --directory dist
 *   open 'http://127.0.0.1:8765/repro.html#<32-lowercase-hex-token>'
 *
 * Chrome 158.0.8127.108, 11pt / 1.6 line height / 0.5em paragraph gap /
 * large images, viewport width 2400. Print with:
 *   "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
 *     --headless --disable-gpu --no-first-run \
 *     --user-data-dir=/tmp/folio-figure-repro-profile \
 *     --virtual-time-budget=5000 \
 *     --print-to-pdf=/tmp/folio-figure-repro.pdf --no-pdf-header-footer \
 *     'http://127.0.0.1:8765/repro.html#<32-lowercase-hex-token>'
 *   pdftotext -layout /tmp/folio-figure-repro.pdf /tmp/folio-figure-repro.txt
 */

import { readFileSync, writeFileSync, readdirSync } from 'node:fs';

const assetDir = new URL('../dist/assets/', import.meta.url);
const js = readdirSync(assetDir).find((name) => /^print-.*\.js$/.test(name));
const css = readdirSync(assetDir).find((name) => /^print-.*\.css$/.test(name));
if (!js || !css) throw new Error('Build the print page first: pnpm run build:debug');

const mock = `<script>
const token = window.location.hash.slice(1);
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="1200"><rect width="100%" height="100%" fill="#aac"/><text x="5" y="30">IMAGE</text></svg>';
const src = 'data:image/svg+xml,' + encodeURIComponent(svg);
const caption = 'CAPTION_SENTINEL_' + 'X'.repeat(4000);
const content = '<figure><img src="' + src + '" alt="image-one"><figcaption>' + caption + '</figcaption></figure>';
const payload = {title: 'Figure reproduction', byline: null, siteName: null, content, sourceUrl: 'https://example.com', exportedAt: Date.now()};
window.chrome = {storage: {session: {get: async () => ({['print_payload_' + token]: payload}), remove: async () => {}}, local: {get: async () => ({}), set: async () => {}}}};
</script><script type="module" crossorigin src="./assets/${js}"></script>`;

let html = readFileSync(new URL('../print.html', import.meta.url), 'utf8');
html = html.replace('</head>', `  <link rel="stylesheet" href="./assets/${css}" />\n  </head>`);
html = html.replace('    <script type="module" src="/src/print/main.ts"></script>', mock);
writeFileSync(new URL('../dist/repro.html', import.meta.url), html);
