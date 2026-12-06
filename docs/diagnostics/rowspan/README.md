# Rowspan pagination geometry (`docs/diagnostics/rowspan`)

Raw browser readings behind the frozen page-start baseline in
`tests/print/rowspanGeometry.test.ts` and the PR body. Same harness, same
fixture; two builds on either side of the fix, plus a real-page sample.

## Files

| File                                          | Role             | Build commit                | sha256                                                             |
| --------------------------------------------- | ---------------- | --------------------------- | ------------------------------------------------------------------ |
| `before-rowspan-pagination-530c903833f9.json` | before the fix   | `530c903833`                | `e226c2720a3341b343ca2177f3da9f382285ab73692b0753574694d759bdf7ec` |
| `after-rowspan-pagination-87fde7fa9eb0.json`  | after the fix    | `87fde7fa9eb0`              | `ca381ecbf090974fb38e2ef13584669b9fd998a660370f421134d97ba5aff83f` |
| `real-pages-oversized-rows.json`              | real-page sample | n/a (page revisions inside) | `9e849ebf7ac388e1069e0ab7be1e3a57ff9f295a560e8aae26a29249129cee7c` |

Hashes in this README are computed after the pre-commit Prettier pass rewrites
these JSON files. Recompute — and run the guard test — after any edit; a hash
taken before commit will not match the committed bytes. The harness writes plain
`JSON.stringify(…, 2)`; the hook reformats short arrays. Compute with
`shasum -a 256 <committed file>` and never copy a hash from a pre-commit run.
`tests/content/rowspanDiagnostics.test.ts` checks both the JSON artifacts and the
harness, requires the full 64-hex form, and fails when either disagrees.

Harness: `scripts/measure-rowspan-pagination.mjs` [sha256:`b466a5ef057a21b2ddd08b66b76e660ebb3a7328cb02c5278902708c82489c58`].

## Fixture

47 filler paragraphs, a 41-row table whose rows 4 / 9 / 14 / 19 / 24 / 29 each
open a `rowspan=3` cell, one trailing paragraph. The harness generates it and
records `fixture.htmlSha256` in each artifact, so the two sides are provably the
same input.

## Environment

Chrome for Testing 159.0.8154.6, unpacked `dist/` loaded with
`--load-extension`, Folio's own `print.css`: 11pt root, body `line-height: 1.6`,
`.p-table` at `0.9em`, cell padding `1.6mm 2.2mm`, `border-collapse: collapse`.

Do not compare these numbers with a bare HTML page: the same markup without
`print.css` measures a taller table. Only readings from this environment belong
in this directory.

## Criterion

```
cell.top < pageStart && pageStart < cell.bottom
```

Strict open interval, **no inset** — the production rule in
`coveringCellOwner`, and the same rule the candidate filter uses. A page start
0.4px below a cell top really does cut the cell, and the sheet clips with
`overflow: hidden`. An older test-side predicate used
`top + 0.5 < start < bottom - 0.5`; that reading is retired and must not be
mixed with these artifacts.

## Commands

Both sides were measured with this exact script. The before side used a
detached worktree so the main worktree stayed clean:

```bash
git worktree add --detach /tmp/rowspan-prefix 530c903
(cd /tmp/rowspan-prefix && pnpm install --frozen-lockfile && pnpm run build)

# before
node scripts/measure-rowspan-pagination.mjs \
  --dist /tmp/rowspan-prefix/dist \
  --commit 530c903833f9d70e40bff69e559397c9aa6f31c6 \
  --label before \
  --out docs/diagnostics/rowspan/before-rowspan-pagination-530c903833f9.json

# after: build the reviewed commit in place, then
pnpm run build
node scripts/measure-rowspan-pagination.mjs \
  --dist "$PWD/dist" \
  --commit <reviewed-sha> \
  --label after \
  --out docs/diagnostics/rowspan/<after-artifact>.json

# the hook reformats JSON; hash the committed file
npx prettier --write docs/diagnostics/rowspan/*.json
shasum -a 256 docs/diagnostics/rowspan/*.json
```

The harness launches and kills its own Chrome on the given `--port`, computes the
unpacked extension id from the absolute `dist` path (sha256 → a–p), stages the
payload through the extension's own `chrome.storage.session`, opens the real
`print.html`, and reads geometry from the laid-out `.p-doc`. No console paste, no
hand-transcribed numbers.

## Key lines

Before (`geometry.starts`, `hits`):

```
starts = [0, 949.921875, 1885.734375, 2846.140625, 3816.140625]
hits   = [2846.140625 ∈ owner 14 [2785.515625, 2967.390625],
          3816.140625 ∈ owner 29 [3694.890625, 3876.765625]]
```

After:

```
starts = [0, 949.921875, 1885.734375, 2785.515625, 3694.890625]
hits   = []
```

Both sides: `geometry.docHeight = 4588.171875`, `geometry.tableHeight =
2468.03125`, `geometry.tableLong = "true"`, six cells, 42 rows (41 body rows plus
the header row).

The two `after` starts are exactly the owning rows' tops. That is the expected
result of the snap, and the artifact records the mechanism's inputs (every cell
edge and every page start), so the number can be re-derived rather than taken on
trust.

## Real-page oversized rows

Does a real page contain a `<tr>` taller than the printable page (257mm =
971.34px)? Yes, so the owner-row case is not synthetic.

- `https://en.wikipedia.org/wiki/List_of_sovereign_states?oldid=1389279347`
  (revid `1389279347`, table 196 rows, 29,527.80px tall): row index 185 measures
  **993.359375px**, above the 971.34px page. A `rowspan=7` cell spans it, border
  box `[26073.234375, 28586.21875]` — the cell is ~2,513px, far taller than a
  page.
- Every other sampled page stays under the page. The closest is
  `List_of_programming_languages` at 873.78125px.

Sample: 14 pages (Wikipedia lists plus one MDN page), largest table per page
inserted into the real print page, every row measured. Raw readings:
`real-pages-oversized-rows.json`.

Because the case exists, the normal `chosen` path applies the same cell
predicate as the hard-limit fallback. `paginate` rejects a breakable candidate
inside any of its `rowspanCells`; the measurement test
`refuses a line-box cut inside a rowspan cell on the normal path` pins it, and
`accepts the same line-box cut when no cell spans the row` proves the fallback
is not disabled wholesale.

## Re-measuring

The `--commit` value is a label, not something the harness can verify. If you
re-measure a different build, change the label and the filename; do not overwrite
these files. If a number differs from the frozen test constants, report the
difference and re-derive the constants from the artifact — never adjust the
fixture or the criterion to make a reading match.
