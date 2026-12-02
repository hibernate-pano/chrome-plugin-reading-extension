# Extraction snapshots (`docs/diagnostics`)

Fixed artifacts for comparing the reader's extraction output before and after the
math fix. The snapshot is the **before** side; `after-*` is the **after** side.
Both must be produced by the same harness, on the same machine, with the same
browser version, over the same page revision.

## Measurement units (do not mix)

- This chain — `scripts/diagnose-extraction.js`, the snapshot, and the after
  file — reports **`bodyCharsInnerText`**: `document.body.innerText`, whitespace
  normalized. The block counts in the snapshot come from this口径.
- The known-answer fixture (`tests/content/diagnoseExtraction.knownAnswer.test.ts`)
  uses **textContent** (`math.textContent.length` summed) because jsdom has no
  layout. Its `mathCharsTextContent` numbers are not comparable to
  `bodyCharsInnerText`; never interchange the two.
- Within the snapshot chain, `page*` is the whole-page口径 (every `<math>` in the
  page, including nav/sidebar formulas) and `article*` is the extracted-article
  口径 (`<math>` inside the reader overlay). On the pinned revision the page has
  **270 `<math>` elements / 5,699 characters**, while the extracted article
  contains **0** — the sanitizer drops `<math>` entirely, which is exactly what
  the 20 `sanitize 整棵删 <math …>` blocks in the snapshot show. The fixture's
  252 elements / 5,266 characters are a third口径 (extracted article measured
  before the sanitizer); none of the three are interchangeable.
- If `body.innerText` is empty or unavailable, the snapshot records
  `bodyCharsInnerTextStatus: "empty-or-unavailable"` and `bodyCharsInnerText:
null`. It does **not** silently substitute the block sum; the block sum is a
  separate field, `bodyCharsBlocksNormalized`.

Field names used by both snapshot and after files:

```
bodyCharsInnerText
bodyWordsInnerText
bodyCharsInnerTextStatus
bodyCharsBlocksNormalized
bodyBlocks
readerCharsShadowText
readerWordsShadowText
pageMathCharsTextContent
pageMathElements
articleMathCharsTextContent
articleMathElements
coverageRatioReaderWordsOverBodyInnerText
```

Per-block fields: `id`, `textStart40`, `charsNormalized`, `selectorPath`,
`ancestorChain`, `category`, `categoryKey`, `verdict`, `reason`, `layout`,
`duplicate`, `occurrences`, `index`.

## Method

The extension is built from a **detached worktree** at the commit being
measured, loaded unpacked into Chrome for Testing, reading mode is activated
through the real extension service worker, and
`<worktree>/scripts/diagnose-extraction.js` is evaluated in the page main world.
No console pasting, no clipboard script.

Checkpoint order (enforced by `scripts/capture-extraction-snapshot.mjs`):

1. `pnpm install --frozen-lockfile`
2. capture `git status --porcelain` → `dirty` (raw output; empty string = clean)
3. `scriptSha256Pre`
4. `pnpm run build`
5. `buildId` from `dist/`
6. run the measurement
7. `scriptSha256Post`; abort if it differs from `scriptSha256Pre`

`dirty` is sampled **before** the build because the build writes `dist/`; a
post-build sample would always look dirty. `dist/`, `node_modules/` and other
gitignored build output never count toward `dirty`.

### Re-run command (both sides)

```bash
git worktree add --detach /tmp/folio-before <snapshot-commit>
node scripts/capture-extraction-snapshot.mjs \
  --worktree /tmp/folio-before \
  --url 'https://en.wikipedia.org/wiki/Navier%E2%80%93Stokes_equations' \
  --out /tmp/snapshot-navier-stokes-<revid>.json \
  --id-prefix navier \
  --chrome "$HOME/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
```

The same command is used for the after side, with `--worktree
/tmp/folio-after` and the math-merge commit. The browser binary is pinned by
version in the header (`chromeVersion`); any Chrome for Testing build with that
version is acceptable, but both sides must record the same one.

### `buildId` algorithm (fixed)

```
files   = every file under <worktree>/dist, relative POSIX paths, sorted ascending
payload = concat(relPath + "\0" + sha256(file bytes) + "\n") for each file
buildId = sha256(payload)
```

`buildId` proves the build changed between sides. It does **not** prove the
build is reproducible: the same commit rebuilt on another machine/toolchain can
produce a different `dist/` hash (paths, sourcemap timestamps). Do not claim
determinism from it.

### `compareKey` algorithm (fixed)

```
compareKeyInput = [
  method,            // "chrome-unpacked-extension-main-world"
  machine,           // e.g. "darwin 27.2.0 arm64 Mac15,7"
  chromeVersion,
  url,               // pinned URL, including ?oldid=<revid>
  revid,             // decimal string; "" for non-Wikipedia pages
  wikitextSha256,    // hex; "" for non-Wikipedia pages
].join("|")
compareKey = sha256(compareKeyInput)
```

Both files must have equal `compareKey`; that is the validity test (everything
except the build is the same). `buildCommit` and `buildId` are deliberately
excluded and are expected to differ. The actual `compareKeyInput` is stored in
each file so a third party can recompute the hash.

### Script identity

Rule: the diagnostic script is read from the worktree of the measured commit.
`scriptSha256Pre` is taken before the build, `scriptSha256Post` after the
measurement; they must be equal or the run is void. The snapshot and after files
must also carry the same `scriptSha256`. If they differ, the comparison is
invalid as-is; the recovery is to re-measure **both** sides with one shared new
script (it may live outside the worktrees), and record a fresh
`scriptSha256`/`buildCommit`/`buildId` pair. Never mix the first before run with
a retaken after run. If the old build cannot be loaded/run, record
`unverifiable-blocked` and the exact failing step instead of comparing numbers.

### Page pinning

For Wikipedia pages the harness fetches the current `revid` from the API, hashes
the raw wikitext (`action=raw&oldid=<revid>`, sha256 of the response bytes),
then navigates to the URL with `?oldid=<revid>`. The page revision is therefore
fixed and auditable.

### Why the page's scripts must be frozen

`--freeze-page-js` (the default) disables page script execution before the
navigation, so the DOM under measurement is exactly the server-rendered HTML.
Wikipedia's own scripts rewrite the page after load, and that moved the whole
baseline between two runs of the _same_ commit and the _same_ script:

| run      | page scripts | bodyBlocks | bodyCharsInnerText | missingVisible | missingHidden | missingMetadata |
| -------- | ------------ | ---------: | -----------------: | -------------: | ------------: | --------------: |
| unfrozen | running      |        824 |             67,052 |            128 |            84 |             168 |
| frozen   | disabled     |        795 |             71,283 |            127 |            17 |             221 |

The unfrozen run also timed out on the DOM-stability check on a later attempt
(`DOM did not stabilize: 14164|91530|complete`), i.e. the page kept mutating
while being sampled. Frozen runs are byte-identical in the block list across
repeats, which is what makes the snapshot a fixed artifact.

**Consequence for the block count.** The “128 blocks” figure that circulated
before this snapshot came from the _unfrozen_ run (129 entries in the list, one
of them a duplicate → 128 unique). The frozen baseline is **127 unique**
body-missing blocks; the snapshot's `blocks` array holds 128 entries because it
keeps the one block whose text occurs twice in the page. `blockAccounting`
states both numbers. Any later comparison must use the frozen baseline.

### DOM stability

After load and again after the reader overlay appears, the harness waits for
`document.getElementsByTagName("*").length` + `body.textContent.length` to stop
changing for three consecutive 500 ms samples. Without this, Wikipedia's late
scripts shift the block count between runs and the snapshot stops being a fixed
artifact.

## Ordering and tamper checks

1. Snapshot PR merges first. Its commit is an ancestor of the math merge:
   `git merge-base --is-ancestor <snapshot-commit> <math-merge-commit>`
2. The math PR's changed files do not include snapshot paths:
   `git diff --name-only <math-pr-base>..<math-pr-head>`
3. The after/rerun PR is a single commit after the math merge; its diff touches
   only `after-*` files:
   `git diff --name-only <snapshot-commit>..<rerun-commit>`
4. The snapshot file is byte-identical between those two commits:
   `git show <snapshot-commit>:<path> | sha256sum` equals
   `git show <rerun-commit>:<path> | sha256sum`.

The after file must include the raw output of
`git log --oneline <before>..<after>` and `git diff --stat <before>..<after>`
in an evidence section.

## Failure handling

If install/build/browser measurement fails (registry, lockfile, toolchain,
extension load), the snapshot/after file is marked `unverifiable-blocked` with
the failing step. Do not fall back to the main working tree or to a different
environment and present the numbers as a comparison.

## Files

- `snapshot-navier-stokes-1388797352.json` — before side. 127 unique
  body-missing blocks (128 list entries, one duplicate), pinned to Wikipedia
  revision 1388797352.
- `github-404-visible-missing.json` — supporting capture: the body-missing
  blocks on GitHub's "File not found" page, with full text. That page is
  client-rendered, so it was captured with `--no-freeze-js
--wait-after-overlay-ms 6000`; its own environment header records that.
- `manifest.json` — sha256 of each artifact above and of this README.

## Reading the block list

Each entry carries:

- `id` — `navier-001` … (sequential within the capture).
- `textStart40` — first 40 characters of the block, whitespace-normalized.
- `selectorPath` — the block's element chain up to `<body>`, `tag#id.class`.
- `ancestorChain` — the same chain as an array.
- `category` — `正文缺失` / `部分缺失` / `元数据` / `隐藏` / `noscript` / `量不了`.
- `categoryKey` — the same value as the script's internal key (`visible`,
  `partial`, `metadata`, `hidden`, `noscript`, `unmeasurable`).
- `verdict` — `verified` (a DANGEROUS_TAGS ancestor or in-block subtree
  explains the loss) or `inferred` (only the ancestor chain is evidence).
- `reason` — the sentence printed in the report.
- `layout` — `offsetHeight` / `clientRects` / `visible` measured on the live page.
- `duplicate` / `occurrences` — whether the same text occurs more than once.

On the pinned revision, 20 of the 127 blocks are `sanitize 整棵删 <math …>`:
the formulas are dropped by the sanitizer, and the reader renders none of them
(`articleMathElements` is 0).
