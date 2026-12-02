# Extraction snapshots (`docs/diagnostics`)

Fixed artifacts for comparing the reader's extraction output before and after the
math fix. The snapshot is the **before** side; `after-<page>-<revid>-<buildCommit12>.json` is the
**after** side. Both are produced by the same harness, on the same machine, with
the same browser version and the same page revision. The snapshot commit must be
an ancestor of the math merge commit.

## Units — never mix

- Diagnostic / snapshot / after chain: **`bodyCharsInnerText`** =
  `document.body.innerText`, whitespace-normalized. The 127-block baseline comes
  from this口径. `bodyCharsInnerTextStatus` is `measured` or
  `empty-or-unavailable` (`bodyCharsInnerText` is `null` in the latter case — no
  silent fallback to the block sum).
- `pageMathCharsTextContent` / `pageMathElements`: every `<math>` in the page
  (whole-page口径; 270 / 5,699 on the pinned revision).
- `articleMathCharsTextContent` / `articleMathElements`: `<math>` inside the
  reader overlay (extracted-article口径; 0 / 0 — the sanitizer drops all of them).
- The known-answer fixture uses **textContent** (252 / 5,266 on the extracted
  article before sanitizing). None of these three are interchangeable.

Field names used by both sides:

```
bodyCharsInnerText, bodyWordsInnerText, bodyCharsInnerTextStatus,
bodyCharsBlocksNormalized, bodyBlocks, readerCharsShadowText,
readerWordsShadowText, pageMathCharsTextContent, pageMathElements,
articleMathCharsTextContent, articleMathElements,
coverageRatioReaderWordsOverBodyInnerText, verdictGroups,
mathDroppedCharsTotal, mathDroppedBlocks, unclassifiedShare
```

## Method (must be byte-identical on both sides)

`method` is a single comparable string:

```
chrome-unpacked-extension-main-world|freezePageJs=<bool>|waitAfterOverlayMs=<n>|category=<name>
```

The measurement loads the unpacked `dist/` build of a **detached worktree** into
Chrome for Testing, activates reading mode through the real extension service
worker, and evaluates `<worktree>/scripts/diagnose-extraction.js` in the page
main world. Nothing is pasted from a clipboard.

Checkpoint order (enforced by `scripts/capture-extraction-snapshot.mjs`):

1. `pnpm install --frozen-lockfile`
2. `git status --porcelain` → `dirty` (raw string, empty = clean; sampled here,
   **before** the build writes `dist/`; `dist/`, `node_modules/` and other
   gitignored build output never count toward `dirty`)
3. `scriptSha256Pre`
4. `pnpm run build`
5. `buildId`
6. measure
7. `scriptSha256Post` — abort if it differs from pre

### Commands

```bash
git worktree add --detach /tmp/folio-before <commit>
node scripts/capture-extraction-snapshot.mjs \
  --worktree /tmp/folio-before \
  --url 'https://en.wikipedia.org/wiki/Navier%E2%80%93Stokes_equations' \
  --out docs/diagnostics/before-navier-stokes-<revid>-<buildCommit12>.json \
  --id-prefix navier \
  --chrome "$HOME/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
```

`--fingerprint-only <snapshot.json>` re-fetches the same `oldid` and compares the
render fingerprint without re-measuring extraction.

### `buildId`

```
files   = every file under <worktree>/dist, POSIX relative paths, sorted
payload = concat(relPath + "\0" + sha256(file bytes) + "\n")
buildId = sha256(payload)
```

It proves the build changed. It does **not** prove reproducible builds — the same
commit rebuilt elsewhere may differ (paths, sourcemap timestamps).

### `compareKey`

```
compareKeyInput = [method, machine, chromeVersion, url, revid, wikitextSha256].join("|")
compareKey      = sha256(compareKeyInput)
```

`buildCommit` and `buildId` are excluded on purpose: they are the variable being
tested. Both sides must have equal `compareKey`, both `dirty` empty, both
`scriptSha256` equal, and `buildId` different. If `buildCommit` matches, no fix
was measured. If script shas differ, re-measure **both** sides with one shared
script; never mix runs. The raw input is stored in each file for recomputation.

### Script identity and console path

The diagnostic script is read from the measured worktree. Pre/post shas must
match. Console-paste runs are not accepted: the page cannot prove which bytes
were executed. If a console path is ever used, compute the script's sha256 in
the page before executing it and write it into the header; otherwise use this
file-evaluation harness.

## Why page scripts are frozen

`--freeze-page-js` (default) disables page scripts before navigation, so the DOM
is the server-rendered HTML. Wikipedia's scripts rewrite the page after load:

| run      | bodyBlocks | bodyCharsInnerText | missingVisible | missingHidden | missingMetadata |
| -------- | ---------: | -----------------: | -------------: | ------------: | --------------: |
| unfrozen |        824 |             67,052 |            128 |            84 |             168 |
| frozen   |        795 |             71,283 |        **127** |            17 |             221 |

The unfrozen run later timed out on the stability check (`DOM did not stabilize:
14164|91530|complete`). Frozen runs repeat byte-identically. The old "128" was
the unfrozen reading; **127 is the baseline**. `blockAccounting` records both
`listLength` (128, including one repeated block) and `uniqueCount` (127).

## Three-value classification and unclassified cap

Classification is body / navigation / unclassified, never ancestor-only:

- navigation needs position (an ancestor is `<nav>`, `<aside>`, `<header>`,
  `<footer>`, or a known repo UI panel such as `#repos-file-tree`) **and** shape
  (short, no sentence punctuation) **and** no prose features (fewer than two
  sentences, fewer than two commas). `<nav>`/UI panels win unless the block is
  paragraph-scale (≥ 2 sentences and ≥ 200 chars), which is `conflicting-ancestry`.
- the reverse feature (ends with `. 。 ! ！ ? ？` and > 80 chars) keeps long prose
  in `<td>` as body text.
- unclassified is its own bucket with a **closed** `reasonCode` set:
  `no-layout-box`, `conflicting-ancestry`, `mixed-block`, `other` (the last must
  carry a human note and is counted separately).
- the 5% cap is computed twice — by block count and by character count — and
  the stricter result wins. Either side over 5% ⇒ `inconclusive: true`.

## Arithmetic identity

```
missingVisible_before = mathDroppedBlocks + stillMissing_after + becameMetadataOrUndecidable
```

All three sides must have numbers; a missing side ⇒ `inconclusive`. Characters:
`bodyCharsInnerText` differences must be explained by the per-verdict character
totals in `verdictGroups`. Any remainder is reported as `unexplainedDifference`
with its value — never absorbed into another bucket.

On the before side: `mathDroppedBlocks` = 21, `mathDroppedCharsTotal` = 930,
`verdictGroups.verified` = 21 blocks / 930 chars, `verdictGroups.inferred` =
384 blocks / 31,376 chars, `unclassifiedShare` = 0 / 0. The after file must
supply the other two sides of the identity.

## Render fingerprint

`renderFingerprint` pins the article container's _structure_ (the revision pins
content, not rendering):

1. scope: `main#content` / `main` / `article` / `#mw-content-text` / `#content` /
   `body` (first match); recorded as `fingerprintScope`; depth ≤ 12.
2. each element contributes one line `tag|normalizedClass|role`, document order.
3. no text, no `id`, no `style`, no `data-*`, no `href`/`src`.
4. `classNormalization: strip-hash-suffix-v1`: split the class attribute on
   whitespace; a token `Name__hash`, `Name_hash` or `Name-hash` is rewritten to
   `Name<sep>H` when the suffix is 5–8 chars from `[A-Za-z0-9_-]+` with at least
   one uppercase letter or digit and the prefix is non-empty. Other tokens are
   kept verbatim, in order. Ambiguous hashes are left alone.
5. `sha256(join("\n", lines))`; also record `elementCount` and `maxDepth`.

The fingerprint is measured under the same frozen-page condition as the rest.
`--fingerprint-only` re-fetches the pinned `oldid`, recomputes it, and prints the
first differing element (path with `tag:nth-of-type(n)`, raw and normalized
class strings on both sides, `hashSuspect`, `classOnly`). Different fingerprints
mean **渲染变化，选择器不可比**; never conclude that a block disappeared.

## Reading the block list

Per block: `id`, `textStart40`, `charsNormalized`, `sentenceCount`, `selectorPath`
(tag#id.class chain to `<body>`), `ancestorChain` (same chain as an array),
`category`, `categoryKey`, `verdict`, `reason`, `layout`, `duplicate`/`occurrences`,
`reasonCode`. The fixture keeps only the first 40 characters and `textLength`,
never the full text; selector paths and ancestor chains are stored verbatim with
no normalization.

To inspect a block by selector, open the **oldid URL from the manifest**, not the
current live page. Otherwise a selector miss is read as "the block is gone" when
the page simply moved on.

## Files

- `before-navier-stokes-1388797352-7618cc88b7f2.json` — before side, measured on
  the `#17` merge commit `7618cc8`; 127 unique body-missing blocks (128 list
  entries, one duplicate).
- `process-navier-stokes-1388797352-0aee5bfd2989.json` — process record measured
  at the PR-head commit before the merge; superseded by the `7618cc8` baseline,
  kept for audit only. The before manifest entry carries
  `supersedes: "process-navier-stokes-1388797352-0aee5bfd2989.json"`.
- `supporting-github-404-nogit-0aee5bfd2989.json` — the five GitHub 404 blocks
  that used to be counted as body text; all five now classify as navigation,
  body-missing = 0. `nogit` is the revid slot (that page has no pinned revision);
  the trailing 12 characters are the build commit it was captured on.
- `manifest.json` — sha256 of every artifact above and of this README.
- `tests/content/diagnoseExtraction.knownAnswer.test.ts` — fixture scope: asserts
  only the classifier's decision on the given blocks; it does not cover DOM
  traversal or extraction.
- `tests/content/diagnosticsManifest.test.ts` — recomputes every sha256 in the
  manifest and fails on any mismatch.

## Interval criteria for the after run

The after measurement must run on the **merge commit of the math PR** (not on a
later `main`), and the interval must contain only the fix. The after artifact
carries two separate columns — do not merge them into one paragraph:

**Measured-validity column** (four items): `compareKey` equal to the before file;
`scriptSha256` equal to the before file; `renderFingerprint.sha256` equal to the
before file; `buildId` different from the before file (same `buildCommit` is an
anomaly: no fix was measured).

**Interval column** (four checks):

1. Protected paths — a diff that touches any of these invalidates the interval:
   `package.json`, `pnpm-lock.yaml`, `vite.config.ts`, `vite.content.config.ts`,
   `vite.print.config.ts`, `public/manifest.json`, `tsconfig*.json`,
   `vitest.config.ts`, `.github/workflows/`, and any `*.config.ts` /
   `*.config.js` / `*.config.mjs`.
2. Use `git diff --name-status -M <before>..<after>`, not `--name-only`:
   deletions and renames matter. Both the old and the new path of every entry
   are checked against the protected list.
3. Prefix matching is on **path prefixes**, not substrings: `src/content/`
   matches `src/content/foo.ts`, not `src/my-content-notes.md`.
4. The interval's file union must equal the union of the math PR's two commits
   (`7a87097`, `931a6e9`):
   - equal ⇒ pass;
   - a strict superset whose extras are all outside the protected list ⇒ the
     tolerance window may be applied (with the extras listed);
   - anything else (missing files, any protected path) ⇒ interval void.

The tolerance window serves the **interval check only**; it never relaxes the
measured-validity column. Both columns are written into the after artifact and
the after PR body, not just here.

## File naming

```
<role>-<page>-<revid|nogit>-<buildCommit前12位>.json
```

- `role`: `before` / `after` / `process` / `supporting`.
- `revid`: the pinned Wikipedia revision, or `nogit` when the page has none.
- `buildCommit前12位`: first 12 characters of the commit the artifact was
  measured on.
- If two artifacts of the same role/page share the same 12-character prefix,
  extend the prefix (13, 14, …) until unique. Do **not** add a suffix: `-runN`
  already means "same commit, re-run", and two meanings in one slot cannot be
  told apart later.

The manifest is the authority for role/buildCommit/compareKey; the filename is an
index only.

### Legacy names: two narrow exemptions

The manifest validator greps the whole repository for superseded file names and
fails on any hit. Exemptions are line-scoped, never file-scoped:

1. `supersedes` — a manifest artifact entry lists the file it replaces:
   `"supersedes": "process-….json"`. The validator reads the manifest for the
   allowed list; the manifest itself is not scanned (it is the record, not a
   reference).
2. `legacy-name-ok` — a line in any other file (tests included) that legitimately
   quotes an old name must end with the marker `legacy-name-ok`. Everything else
   is caught, with file and line number.

## Ordering checks

```
git merge-base --is-ancestor <snapshot-commit> <math-merge-commit>   # must be 0
git diff --name-only <math-pr-base>..<math-pr-head>                  # no snapshot paths
git diff --name-only <snapshot-commit>..<rerun-commit>               # only after-* files
git show <snapshot-commit>:<path> | sha256sum                        # equals rerun commit
```

## Failure handling

If install/build/browser measurement fails (registry, lockfile, toolchain,
extension load), mark the artifact `unverifiable-blocked` with the failing step.
Never fall back to the dirty main worktree or to a different environment.
