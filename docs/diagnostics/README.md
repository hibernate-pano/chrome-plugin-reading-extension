# Extraction snapshots (`docs/diagnostics`)

Fixed artifacts for comparing the reader's extraction output before and after the
math fix. The snapshot is the **before** side; `after-*` is the **after** side.
Both must be produced by the same harness, on the same machine, with the same
browser version, over the same page revision.

## Measurement units (do not mix)

- This chain — `scripts/diagnose-extraction.js`, the snapshot, and the after
  file — reports **`bodyCharsInnerText`**: `document.body.innerText`, whitespace
  normalized. The “128 blocks missing” reading came from this口径.
- The known-answer fixture (`tests/content/diagnoseExtraction.knownAnswer.test.ts`)
  uses **textContent** (`math.textContent.length` summed) because jsdom has no
  layout. Its `mathCharsTextContent` numbers are not comparable to
  `bodyCharsInnerText`; never interchange the two.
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
mathCharsTextContent
mathElements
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

- `snapshot-navier-stokes-<revid>.json` — before side, 128 visible body-missing
  blocks (the file also records the unique/duplicate reconciliation).
- `github-404-visible-missing.json` — supporting capture: the six visible
  body-missing blocks on GitHub's 404 page, with full text.
- `manifest.json` — sha256 of each artifact above and of this README.
