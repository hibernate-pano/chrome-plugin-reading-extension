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

### `compareKey` versions

There are exactly two algorithms, and each role is bound to one:

- `v1` (`process` records only):
  `sha256(method|machine|chromeVersion|url|revid|wikitextSha256); buildCommit and buildId are excluded on purpose`
- `v2` (`before`, `after`, `supporting`):
  `sha256(method|machine|chromeVersion|harnessSha256|url|revid|wikitextSha256); buildCommit and buildId are excluded on purpose`

The validator recomputes each artifact's `compareKey` with the formula its own
`compareKeyAlgorithm` names; a missing or unknown string fails. `before`/`after`
and `process` compareKeys are **incomparable** — the validator errors rather
than skipping. Same-method evidence for a process record comes from
`selfChecks.methodInputEqualsPrevious`, never from comparing hashes.

### `compareKey`

```
compareKeyInput = [method, machine, chromeVersion, harnessSha256, url, revid, wikitextSha256].join("|")
compareKey      = sha256(compareKeyInput)
```

`harnessSha256` is the byte hash of `scripts/capture-extraction-snapshot.mjs`.
The harness is part of the measurement method, so both sides must record the
same value; a different value means the method changed and the comparison is
invalid. The harness used for both sides is the file as of commit `7618cc8`:

```
85b6d3e2c189155958ae25df23ebad91e265cce74ab81c098bff5626a6044241  (33320 bytes)
```

That harness predates the `harnessSha256` field, so the field and the
`compareKey` recomputation are stamped afterwards by
`scripts/stamp-snapshot-header.mjs` (deterministic: same artifact + same harness
in, same bytes out). The raw measurement is still a fresh run; only the header
is stamped.

`buildCommit` and `buildId` are excluded on purpose: they are the variable being
tested. Both sides must have equal `compareKey`, both `dirty` empty, both
`scriptSha256` equal, both `harnessSha256` equal, and `buildId` different. If
`buildCommit` matches, no fix was measured. If script shas differ, re-measure
**both** sides with one shared script; never mix runs. The raw input is stored in
each file for recomputation.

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

Cite a file as `filename [sha256:<first 12 hex>]`; the same filename can refer to
different bytes over time (the before file was re-measured when the compareKey
formula gained `harnessSha256`), so the filename alone is not an identifier. The
manifest entry's sha256 is the short reference.

- `before-navier-stokes-1388797352-7618cc88b7f2.json` — before side, measured on
  the `#17` merge commit `7618cc8` with harness
  `85b6d3e2…`; 127 unique body-missing blocks (128 list entries, one duplicate).
- `process-navier-stokes-1388797352-0aee5bfd2989.json` [sha256:4652c1d17752] —
  the original pre-#18 snapshot, renamed only and never edited; its sha256 is
  the original's, which is the evidence that no byte changed. It uses `v1` and
  has no `harnessSha256`; its `compareKey` must not be compared with
  before/after. The before
  manifest entry carries
  `supersedes: "process-navier-stokes-1388797352-0aee5bfd2989.json"`.
- `supporting-github-404-nogit-0aee5bfd2989.json` [sha256:<12-hex>] — the five GitHub 404 blocks
  that used to be counted as body text; all five now classify as navigation,
  body-missing = 0. `nogit` is the revid slot (that page has no pinned revision);
  the trailing 12 characters are the build commit it was captured on.
- `after-navier-stokes-1388797352-4090a4c.json` [sha256:71647b03d6e1] — after side,
  measured at math-merge `4090a4c` with the same frozen harness
  `85b6d3e2…`. Arithmetic status is `inconclusive` (visible-only after capture
  cannot assign per-block closed-set disposition for the 49-residual / 68
  observable gone-non-math-visible blocks). GitHub 404 narrow exception:
  `gh404-002` `<form id="search">` is a verified sanitizer deletion recorded as
  `missingVisible=1` in the after artifact; this is an accepted exception, not
  a metadata/nav pass. Lowering to 0 requires a classifier change that would
  break gate 1 scriptSha comparability (Zela decision).
- `collapse-style-evidence-navier-stokes-1388797352-4090a4c.md` [sha256:5681c3a1ac7a19] — computed-style evidence only: all 13 `<p>` blocks × full nearest-first ancestor chains, live and script-frozen readings of display, max-height, overflow, height, visibility and position, pinned `oldid=1388797352`.
- `collapse-evidence-navier-stokes-1388797352-4090a4c.json` [sha256:64a198265bb0] — machine-readable ancestor/style evidence behind that table. It is a read-only supporting measurement, not an extraction snapshot.
- `collapse-classification-navier-stokes-1388797352-4090a4c.json` [sha256:6cd62cc6f787] — three-bucket result for the 57 unique visible-missing records, with evidence keys, raw ancestor chains, selector paths, rule counts and the 5% unknown caps.
- `collapse-classification-navier-stokes-1388797352-4090a4c.md` — human-readable classification report, including the per-block detail table.
- `before-…json` also carries `selfChecks` (`harnessSha256EqualsFrozen`,
  `scriptShaEqualsPrevious`, `buildIdEqualsPrevious`, `fingerprintEqualsPrevious`,
  `methodInputEqualsPrevious`, `methodInputDifferences`, `blockIdSetsEqual`,
  `missingIdsGone`, `missingIdsAdded`). Every value is recomputed from the file
  fields and the process record by the validator test; a hard-coded `true` fails.
- `manifest.json` — sha256, harnessSha256, buildCommit and compareKey of every
  artifact above, plus the README hash.
- `scripts/stamp-snapshot-header.mjs` — adds `harnessSha256` and recomputes
  `compareKey`; deterministic, run after each capture.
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

### Process records

A `role: process` artifact is the _original bytes_ of a superseded snapshot,
renamed only. It is never edited: its `compareKey` keeps the formula it was
measured under (before `harnessSha256` existed) and is therefore **not
comparable** to before/after. Same-method evidence comes from
`selfChecks.methodInputEqualsPrevious`, which compares `method`, `machine`,
`chromeVersion`, `page.url`, `page.revid` and `page.wikitextSha256` field by
field; `methodInputDifferences` lists any mismatch. Process records are exempt
from the retired-name scan because they are records, not references.

### Retired names

`manifest.retiredNames` is append-only. Each entry records its provenance:

```json
{ "name": "old-file.json", "retiredInCommit": "<sha>", "supersededBy": "new-file.json" }
```

Two assertions keep this honest:

- every `supersedes` target **exists** and is registered in `artifacts[]`;
- every `retiredNames[].name` **does not exist** in the tree (retired means
  gone). The two directions together close the loop.
- every entry records `supersededSha256`, the bytes it had at retirement. The
  original of `snapshot-navier-stokes-1388797352.json` is `4652c1d1…`; the // legacy-name-ok
  original of `github-404-navigation-blocks.json` is `5f8aea0a…`. The validator // legacy-name-ok
  checks the 64-hex shape and the two known constants. It does not demand
  `git show <retiredInCommit>^:<name>` because some of these were replaced in an
  earlier commit (the snapshot was re-baselined before the rename), which makes
  the parent-commit rule wrong here.

Matching is a substring test on the **file-name stem** (`.json` removed), not
equality: docs commonly abbreviate an old name with `*`, which equality would
wave through. To keep prose from matching ordinary words, the pattern is the
first **20 characters** of the stem; stems shorter than 20 characters fall back
to the full name, and such short names must be written out in full in
`retiredNames` with a note. Exemptions are line-scoped, never file-scoped:

1. `supersedes` lists retained replacements; the manifest itself is the record
   and is not scanned.
2. any other line that must quote an old name ends with `legacy-name-ok`.

### Hash references in docs

Any citation of an artifact uses `filename [sha256:<hex>]`, where the bracket
holds the first 8–12 lowercase hex digits of the artifact's sha256. The 12
characters in the filename are the build-commit prefix, the bracket value is the
content hash — never mix them. Do not join them with `@`.

Example (format only; the actual values live in `manifest.json` so this README
does not go stale when an artifact is re-measured):

```
before-<page>-<revid>-<buildCommit12>.json [sha256:<12-hex>]
```

The validator scans every text file under `docs/` for `\[sha256:([0-9a-f]{8,12})\]`
and fails unless the value prefixes some artifact's sha256. The README's own
sha256 is not in the accepted set (it would be self-referential). A template
with `<12-hex>` or `xxxxxxxxxxxx` does not match the regex and needs no
exemption.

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
