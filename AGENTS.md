# AGENTS.md — Folio (Chrome MV3 reader extension)

Folio has three surfaces: the MV3 service worker, a content script that mounts a
React overlay in a shadow root, and a standalone print page. There is no popup,
server or analytics. All scripts live in `package.json`; `pnpm run verify` is the
CI gate. Run `pnpm run test:coverage` and read its output instead of trusting a
test count. Source uses relative imports only.

## Runtime invariants — decisions, not mechanics

- Reading mode is manual: Readability is lossy and auto-enabling would break
  shopping, dashboards and docs sites.
- The preview is the printed document, not a prediction. The article is measured
  once at A4 width, cut into real sheets, and those sheets are what print. A page
  is `[start_k, start_{k+1})`, not a fixed-height window; using the window prints
  the intervening gap twice.
- Long tables do not repeat `thead`: moving the start up or shortening the slice
  changes where a page begins, which is what preview/print agreement rests on.
  If ever wanted, review it as its own change.
- Long tables cut on row boundaries, not line boxes: `td`'s `vertical-align:
middle` offsets a one-line cell differently per cell. A row top is always a
  break candidate, even for an oversized row (worst case: the row takes a page).
- Only blocks intersecting a page are copied — ~1,000 nodes instead of ~58,000
  on a 60-page article.
- `chrome.storage.session` is capped at 10 MB. Sweep stranded print payloads
  _before_ staging the next one; sweeping afterwards races the hand-off.
- Production builds set terser `drop_console`, which strips every `console`
  call, `console.error` included. Use `build:debug` to see logs in a build.
- `preview.css` must be imported before `print.css`: equal specificity means the
  later file wins outright. Enforced by `tests/repo/guardrails.test.ts`.
- Never hand-resolve `pnpm-lock.yaml` conflicts — the wrong side can silently
  revert a security fix while CI stays green. Rebase, then re-run `pnpm install`.
- `pnpm run type-check` runs `tsc` over `src/` only; nothing type-checks
  `tests/`, so a type error in a test passes both `tsc` and `vitest`. Read test
  types by hand — the green gate will not catch them.

## Conventions enforced elsewhere

Naming, import order, the table-row selector, absent paths and packages, the
three runtime dependencies, stylesheet order, the jsdom scripting flag and
terser settings are enforced by `eslint.config.js` and
`tests/repo/guardrails.test.ts`. Wrap Chrome API calls in try/catch: fall back
to defaults when the caller can keep working, rethrow when it must react. JSDoc
on exported functions explains why, not what.
