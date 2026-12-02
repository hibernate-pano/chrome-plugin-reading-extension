# AGENTS.md — Folio (Chrome MV3 reader extension)

Guidelines for agentic coding agents working in this codebase.

**Folio** is a Manifest V3 Chrome extension that turns any web page into a clean,
distraction-free reader, and exports the article as a paginated A4 PDF. It has
**no server, no analytics, and three runtime dependencies**. Everything it
stores lives in the user's browser.

## What the extension actually is

There is **no popup**. The entire UI is a React overlay injected into the host
page, plus a standalone print page. Understanding the three surfaces is the
fastest way to orient yourself.

| Surface         | Built by                 | Lives at                               | Runs as                                |
| --------------- | ------------------------ | -------------------------------------- | -------------------------------------- |
| Service worker  | `vite.config.ts`         | `dist/background.js`                   | MV3 ES-module service worker           |
| Reader overlay  | `vite.content.config.ts` | `dist/content.js` + `dist/content.css` | Content script, IIFE                   |
| PDF export page | `vite.print.config.ts`   | `dist/print.html`                      | Ordinary extension page in its own tab |

### Runtime flow

1. **Activation.** `public/manifest.json` registers `content.js` on `<all_urls>`
   at `document_idle`. The service worker handles the toolbar click, injects the
   script if the tab missed it (`ENSURE_CONTENT_SCRIPT`), then sends
   `ENABLE_READING_MODE`. Reading mode is **manual by design** — Readability is a
   lossy transform that drops interactive elements, so auto-enabling would break
   shopping, dashboards, and docs sites.
2. **Extraction.** The content script runs `@mozilla/readability` and sanitizes
   the result (`src/shared/sanitize.ts`).
3. **Overlay.** It creates `<div id="ai-reader-host">`, calls
   `attachShadow({ mode: 'open' })`, and mounts a React root inside. CSS is
   imported as a **string** (`import readerCSS from './styles.css?inline'`) and
   injected into the shadow root, so neither host-page CSS nor extension CSS can
   cross the boundary in either direction.
4. **PDF export.** On `EXPORT_PDF` the service worker stages the article HTML in
   `chrome.storage.session` under `print_payload_<token>`, then opens
   `chrome.runtime.getURL('print.html') + '#' + token`. The print page reads its
   payload on boot, **deletes the key**, renders at A4 (174mm content width),
   and hands off to `window.print()`.
   - `chrome.storage.session` is capped at 10 MB, so the worker sweeps stranded
     payloads _before_ staging and caps articles at `MAX_PRINT_PAYLOAD_CHARS`
     (2,000,000). If you touch the export path, keep that ordering — sweeping
     afterwards races the hand-off.
   - The print page runs **no** article scripts and accepts source links only
     when they are `http(s)`.
   - There **is** a pagination preview, and it is the output rather than a
     prediction of it. The document is measured once in a 174mm column, cut into
     real A4 sheets, and those sheets are what `@media print` emits — one sheet,
     one page. This replaced an earlier rule against previewing, which was right
     _while the preview was advisory_: we drew a guess, then handed the same
     document to Chrome and let it fragment again, so the two could never be
     made to agree. Deciding the breaks ourselves removes the disagreement.
     See `src/print/paginate.ts` (pure `paginate`, DOM `measureDocument`) and
     `src/print/renderSheets.ts` (place-and-clip, per block).
   - A page shows `[start_k, start_{k+1})`, **not** a fixed-height window. The
     two are different, and using the window prints the gap between them twice.
   - **Long tables do not repeat their header on continuation pages.** Repeating
     `thead` means either moving that page's start up by the header's height or
     shortening its slice — both change where a page begins, and a page start
     that stays put is what the preview/print agreement rests on. Long tables
     are rare in reader-mode articles, so the trade is not worth the risk. This
     is a decision, not an oversight: if it is ever wanted, it has to be
     reviewed as its own change, never folded into another fix.
   - **`rowspan` cells are not covered by the row-boundary cut.** A page start
     that lands inside a `rowspan` cell still clips it. This is a known
     limitation, not an omission. Splitting a `rowspan` cell means rewriting the
     table's structure — one `rowspan="3"` cell becomes three cells with the
     content duplicated — which is riskier than every table fix made so far. It
     fails quietly, too: the reader sees half a cell of text and assumes the
     article said that. If it is ever wanted, it has to be reviewed as its own
     change, never folded into another table fix.
   - A long table is cut on **row boundaries**, not on the line boxes inside its
     cells. `td`'s UA `vertical-align: middle` centres a one-line cell inside its
     own box, so a line's top sits below the `<tr>` that owns it by an amount
     that differs per cell — breaking there sliced through a row of text on a
     sheet that clips with `overflow: hidden`.
   - **A row's top is always a break candidate**, even when the row is taller
     than a page and has to fall back to its own line boxes. Keeping the row top
     means the worst case for an oversized row is that it takes a page to
     itself; dropping it would let the fallback shatter the row instead.
   - Table rows come from `HTMLTableElement.rows`, **not**
     `querySelectorAll('tr')`. The selector also returns the rows of a nested
     table — quoted blocks and layout tables do occur in articles — and a nested
     row's top is not a boundary of the outer table's cells.
   - Only the blocks intersecting a page are copied onto it. Cloning the whole
     article per page costs a full document copy per page: 58,000 DOM nodes on a
     60-page article, against ~1,000 this way.
   - `preview.css` must be imported **before** `print.css`. Equal specificity
     means the later file wins outright, and a media query adds none — reversed,
     the screen rules silently override every `@media print` rule.

### Storage

`chrome.storage.local` holds `reader_settings`, `reading_history` (capped at 200
entries) and `print_settings`. `chrome.storage.session` holds only the one-shot
print payloads. Keys live in `src/shared/constants.ts` (`STORAGE_KEYS`).

## Commands

Every script below exists in `package.json`. There is no Playwright and no
separate unit/integration/e2e split.

```bash
# Build (this is the real dev loop — it is watch mode, not a dev server)
pnpm run dev           # alias for pnpm run watch
pnpm run watch         # rebuild background + content on change
pnpm run build         # production build of all three surfaces + public/ -> dist/
pnpm run build:debug   # same, but --mode development: sourcemaps, console kept
pnpm run build:dev     # production build with NODE_ENV=development

# Code quality
pnpm run type-check    # tsc --noEmit. Covers src/ ONLY — tests/ are not type-checked
pnpm run lint          # eslint with --max-warnings 0
pnpm run lint:fix      # eslint --fix

# Tests
pnpm run test          # vitest --run (all 29 files / 893 tests)
pnpm run test:watch    # watch mode
pnpm run test:coverage # v8 coverage; enforces thresholds (see vitest.config.ts)

# The same four gates CI runs on every push and pull request
pnpm run verify        # type-check && lint && test && build
```

Run `pnpm run verify` before you call anything done.

### Running a single test

```bash
# One file (the tests/ tree is flat — there is no tests/unit/)
npx vitest run tests/print/markBreaks.test.ts

# One test by name
npx vitest run -t "should mark oversized blocks"

# Watch a single file
npx vitest tests/content/ReaderView.test.tsx
```

## Directory layout

```
src/
├── background/index.ts    # Service worker: message routing, content-script
│                          # injection, print-payload staging and sweeping
├── content/               # The reader overlay
│   ├── index.ts           #    entry: message listener, Shadow DOM mount
│   ├── extractor.ts       #    Readability wrapper + extraction cache
│   ├── ReaderView.tsx     #    main reader component
│   ├── SettingsPanel.tsx  #    settings UI
│   ├── HistoryPanel.tsx   #    floating panel over the reading history
│   ├── CodeBlock.tsx      #    code block + copy button
│   ├── icons.tsx          #    Material icon set, paths inlined (no webfont)
│   ├── errorHandling.tsx  #    ErrorBoundary + error reporting
│   ├── usePanelDismiss.ts #    shared panel dismissal (Esc, focus trap, click-outside)
│   ├── styles.css         #    inlined into the shadow root via ?inline
│   └── host.css           #    host-document styles for the toast
├── print/                 # PDF export page (v3.9.0)
│   ├── main.ts            #    entry: payload read, toolbar, window.print()
│   ├── buildDocument.ts   #    sanitized document + filename construction
│   ├── prepareImages.ts   #    lazy-image backfill, decode wait
│   ├── markBreaks.ts      #    page-break policy for code blocks / tall blocks
│   ├── paginate.ts        #    measure the laid-out doc; pure break decision
│   ├── renderSheets.ts    #    cut pages into A4 sheets (place + clip per block)
│   ├── trim.ts            #    pure DOM primitives for the tail trim
│   ├── print.css          #    @media print rules — import LAST, it wins ties
│   └── preview.css        #    on-screen chrome (toolbar, page stack, sheets)
├── shared/                # Imported by every surface
│   ├── types.ts           #    Type-only; excluded from coverage on purpose
│   ├── constants.ts       #    STORAGE_KEYS, MESSAGE_TYPES, A4 geometry, limits
│   ├── storage.ts         #    settings load/save/validate
│   ├── printSettings.ts   #    print settings load/save
│   ├── history.ts         #    reading history (max 200)
│   ├── readerThemes.ts    #    light / dark / sepia palettes
│   ├── sanitize.ts        #    HTML allowlist sanitizer
│   ├── codeHighlight.ts   #    small tokenizer, 15 languages
│   └── cjkSpacing.ts      #    CJK / Latin inter-script spacing
└── types/vite-env.d.ts    # Vite ambient types (?inline, ?url, …)

print.html                # Print-page HTML entry — at the ROOT on purpose, so
                          # Vite emits dist/print.html and the worker can getURL it

tests/                    # Flat, mirroring src/ — no unit/integration/e2e split
├── setup.ts             #   global test setup (also imported directly by some tests)
├── setup.test.ts
├── extractor.test.ts
├── extractor.lengthGate.test.ts
├── background/messageRouting.test.ts
├── content/{CodeBlock,HistoryPanel,ReaderView,SettingsPanel}.test.tsx
├── content/{errorHandling,exportHandoff,historyFlow,messageHandling}.test.ts
├── print/{buildDocument,main,markBreaks,paginate,paginate.measure,
│          paginate.noLayout,prepareImages,printSettings,renderSheets,
│          trim}.test.ts
└── shared/{cjkSpacing,codeHighlight,history,printSettings,readerThemes,
            sanitize,storage}.test.ts

public/                   # Copied to dist/ by the build; manifest lives here
docs/                     # Release notes and design/plan specs
```

## Build system

Three Vite configs, one per surface. All three set `base: './'`, externalize
`chrome`, target `es2020`, and minify with terser. In production terser runs with
`drop_console: true` and `drop_debugger: true`, which removes **every** console
call from the shipped bundle — including `console.error`.

| Config                   | Entry                     | Output format                    | Why it is separate                                                                                         |
| ------------------------ | ------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `vite.config.ts`         | `src/background/index.ts` | ES module                        | MV3 service worker with `"type": "module"`                                                                 |
| `vite.content.config.ts` | `src/content/index.ts`    | **IIFE**, `inlineDynamicImports` | Content scripts cannot use ES modules at runtime; all CSS is forced to `content.css` to match the manifest |
| `vite.print.config.ts`   | `print.html` (root)       | ES module                        | A normal extension page — neither worker nor content script                                                |

Only the first config sets `emptyOutDir: true`; the other two write into the
same `dist/` and must not wipe it. `pnpm run build` runs them in that order, then
copies `public/*` into `dist/`.

PostCSS runs **autoprefixer only** (`postcss.config.js`) — there is no Tailwind
and no CSS framework. Styling is plain CSS with BEM-style class names.

## TypeScript configuration

- **Target / lib**: `ES2020` (not ES2022), with `DOM` and `DOM.Iterable`
- **Module**: `ESNext`, `moduleResolution: bundler`, `isolatedModules`
- **JSX**: `react-jsx` (no need to import React for JSX)
- **Strict**, plus `noUnusedLocals`, `noUnusedParameters`,
  `noFallthroughCasesInSwitch`
- **Path alias**: `@/* -> src/*` is declared in `tsconfig.json`, and `@`,
  `@shared`, `@content`, `@background`, `@print` exist in the Vite/Vitest
  configs. **No source file uses any of them** — every import in `src/` and
  `tests/` is relative. Match the surrounding code and keep using relative
  paths; do not introduce the first alias import.

## Code style

### Naming

| Type               | Convention              | Example                                 |
| ------------------ | ----------------------- | --------------------------------------- |
| Components         | PascalCase              | `ReaderView.tsx`, `SettingsPanel.tsx`   |
| Functions          | camelCase               | `getSettings()`, `validateSettings()`   |
| Constants          | UPPER_SNAKE_CASE        | `DEFAULT_SETTINGS`, `STORAGE_KEYS`      |
| Types / Interfaces | PascalCase              | `Settings`, `ExtractedContent`          |
| Files              | camelCase or PascalCase | `storage.ts`, `ReaderView.tsx`          |
| CSS classes        | kebab-case, BEM         | `reader-container`, `reader-meta__item` |

### Import ordering

React first, then types, then components, then utilities — relatives only:

```typescript
import React, { useState, useCallback, useEffect, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import type { Settings, ExtractedContent } from '../shared/types';

import { CodeBlock } from './CodeBlock';

import { getSettings, saveSettings } from '../shared/storage';
```

### Component structure

```typescript
/**
 * Component description.
 * Reference requirements if applicable: Requirements: 3.1, 3.5
 */

import React, { useState, useCallback, type JSX } from 'react';
import type { SomeType } from '../shared/types';

interface ComponentProps {
  /** JSDoc for props */
  propName: string;
  /** Callback description */
  onAction: () => void;
}

/**
 * Main component description.
 */
export function ComponentName({ propName, onAction }: ComponentProps): JSX.Element {
  const [state, setState] = useState(false);

  const handleAction = useCallback(() => {
    onAction();
  }, [onAction]);

  return <div>{/* Component JSX */}</div>;
}

export default ComponentName;
```

### Error handling

Chrome APIs are always wrapped in `try-catch`. Return a usable default when the
caller should keep working; re-throw when the caller has to react.

```typescript
/** Recoverable: fall back to defaults so reading mode still works. */
export async function getSettings(): Promise<Settings> {
  try {
    const result = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
    return validateSettings(result);
  } catch (error) {
    console.error('[Reader] Failed to get settings:', error);
    return { ...DEFAULT_SETTINGS };
  }
}

/** Caller must handle it: surface the failure instead of swallowing it. */
export async function saveSettings(settings: Partial<Settings>): Promise<void> {
  try {
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: settings });
  } catch (error) {
    console.error('[Reader] Failed to save settings:', error);
    throw error;
  }
}
```

### Comments and documentation

- JSDoc on every exported function and interface. Explain **why**, not what.
- `Requirements: 1.2, 7.1` in the header JSDoc is a real convention here, but
  use it sparingly — only where a numbered spec actually exists to point at.
- Console output is prefixed `[Reader]` (e.g. `console.error('[Reader] …')`).
  But the production build sets terser `drop_console: true`, which strips **all**
  console output — `console.error` included. Use `pnpm run build:debug` when you
  need to see logs inside a built extension.
- Inline comments only for genuinely non-obvious logic — the print-payload
  sweeper and the A4 break thresholds are the models to imitate.

### Type definitions

```typescript
// Discriminated unions for results
export type ExtractionResult =
  { success: true; data: ExtractedContent } | { success: false; error: string };

// const arrays + indexed access for closed value sets
export const VALID_THEMES = ['light', 'dark', 'sepia'] as const;
export type Theme = (typeof VALID_THEMES)[number];

// Interfaces for object shapes
export interface Settings {
  theme: Theme;
  fontSize: number;
}
```

### ESLint rules

From `eslint.config.js`:

- `@typescript-eslint/no-explicit-any` — **warn**. But `pnpm run lint` runs with
  `--max-warnings 0`, so a warning **fails the build**. Treat it as an error.
- `@typescript-eslint/no-unused-vars` — error; unused bindings must start with
  `_` (`argsIgnorePattern` / `varsIgnorePattern`).
- `no-undef` — **off**, deliberately. It false-positives on browser/React
  globals used as type references; `tsc` already covers global presence.
- `dist/`, `node_modules/`, `coverage/`, and all `*.config.*` files are ignored.

## Testing

Vitest with `jsdom`, `globals: true`, and `tests/setup.ts` as the setup file.
Tests live in `tests/`, mirroring `src/`, and import across with relative paths
(`../../src/shared/...`). `@testing-library/react` is used for the components.

```typescript
import { describe, it, expect } from 'vitest';
import { functionName } from '../../src/module/path';

describe('Feature Name', () => {
  describe('functionName', () => {
    it('should do something specific', () => {
      expect(functionName(input)).toBe(expected);
    });

    it('should handle edge case', () => {
      expect(functionName(edgeCase)).toBe(expected);
    });
  });
});
```

`pnpm run test:coverage` enforces a ratchet in `vitest.config.ts`: statements
97, branches 93, functions 97, lines 98. `src/shared/types.ts` is excluded from
coverage (type-only, no runtime code). Raise the thresholds as coverage grows —
a ratchet nobody bumps is a ratchet that rots.

### `<noscript>` depends on the scripting flag

Vitest's jsdom environment sets `runScripts: 'dangerously'` by default, which is
what a real browser with scripting enabled does: `<noscript>` gets a **text**
child, not element children. Measured in this repo (vitest 4.1.12, jsdom 27.4.0,
parsing `<noscript><p>body</p></noscript>` via `div.innerHTML`):

| `runScripts`                          | first child           | `children.length` |
| ------------------------------------- | --------------------- | ----------------- |
| `'dangerously'` (environment default) | text, `nodeType` 3    | 0                 |
| `'outside-only'`                      | element, `nodeType` 1 | 1                 |
| unset in a bare `new JSDOM(...)`      | element, `nodeType` 1 | 1                 |

Any test whose expected parsing depends on `<noscript>` — or on any other
scripting-flag behaviour — must keep `runScripts: 'dangerously'`: do not
override the environment default, and pass the option explicitly when building
your own `JSDOM`. With the flag off, `<noscript>` parses its children as real
elements, the opposite of production, so the test asserts what the reader will
never see and can pass while the extension is broken. The real-page fixtures in
`tests/fixtures/` build their own `JSDOM` and do pass it.

## Pre-commit hooks

Husky. `.husky/pre-commit` runs `pnpm exec lint-staged`, driven by the
`lint-staged` block in `package.json`:

| Glob                   | Command                                          |
| ---------------------- | ------------------------------------------------ |
| `*.{ts,tsx}`           | `eslint --fix --no-warn-ignored`                 |
| `*.{json,md,css,html}` | `prettier --write --ignore-path .prettierignore` |

`.prettierrc`: printWidth 100, tabWidth 2, semicolons, single quotes, ES5
trailing commas, LF. Prettier only covers JSON/Markdown/CSS/HTML — TypeScript
formatting is not enforced by the hook, so match the surrounding style by hand.

## Dependencies

**Runtime (3, and that is all):** `react`, `react-dom`, `@mozilla/readability`.
Everything else is a devDependency. Do not add a runtime dependency without a
very good reason — the project's stated design principle is minimal dependencies.

Toolchain: Vite 7 · TypeScript 5 · vitest 4 · ESLint 8 (flat config) · Prettier 3
· jsdom · Testing Library · terser · postcss + autoprefixer · husky + lint-staged.

**`pnpm-lock.yaml` conflicts are never resolved by hand.** Rebase, then re-run
`pnpm install` so pnpm regenerates the lockfile, then check the packages the
change was about (`grep -E '^  (postcss|vite|vitest)@' pnpm-lock.yaml`). Hand-
resolving the lock means hand-resolving a machine-generated hash tree, and
picking the wrong side silently reverts a security fix while CI still passes:
`postcss@8.5.6` installs and builds exactly as well as `8.5.33`.

## Not in this repo (do not go looking, do not re-add)

- No popup UI (`src/popup/` does not exist)
- No `src/utils/` — shared logic lives in `src/shared/`
- No web worker, no `vite.worker.config.ts`
- No Tailwind, no Radix UI, no component library
- No Playwright, no `tests/e2e/`
- No `tests/unit/` or `tests/integration/`
