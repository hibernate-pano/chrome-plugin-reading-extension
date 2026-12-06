# Figure multipage — before / after measurements

Chrome 158.0.8127.108 (headless, `--print-to-pdf`), macOS arm64. Fixture:
one `<figure>` with one image and a 4,000-character caption (4,017 including the
`CAPTION_SENTINEL_` prefix), at 11pt / line-height 1.6 / paragraph gap 0.5em /
image size large.

Reproduce:

```bash
pnpm run build:debug
node scripts/figure-repro-fixture.mjs
python3 -m http.server 8765 --directory dist
# open http://127.0.0.1:8765/repro.html#<32-lowercase-hex-token>
```

Print:

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless --disable-gpu --no-first-run \
  --user-data-dir=/tmp/folio-figure-repro-profile \
  --virtual-time-budget=5000 \
  --print-to-pdf=/tmp/folio-figure-repro.pdf --no-pdf-header-footer \
  'http://127.0.0.1:8765/repro.html#<32-lowercase-hex-token>'
pdftotext -layout /tmp/folio-figure-repro.pdf /tmp/folio-figure-repro.txt
```

`scripts/figure-repro-fixture.mjs` writes `dist/repro.html`: the built print page
with `chrome.storage.session` stubbed to return this fixture. It is the same
bundled `main.ts` / `buildDocument` / `paginate` / `renderSheets` code the
extension runs.

## Units — do not mix

- **Source text**: characters in the fixture caption. 4,017 total; 4,000 are `X`.
- **Preview sheet DOM**: each `.p-sheet__viewport` carries a full clone of the
  caption, clipped by `overflow: hidden`. Counting the DOM text of both sheets
  double-counts the article: before the fix it is 4,017 per sheet, not 4,017 in
  total.
- **Visible preview glyphs**: characters whose `Range` box is fully inside a
  sheet's `.p-sheet__viewport`. This is the reader's on-screen count.
- **PDF text**: `pdftotext -layout` output, per page. This is the paper's count.

## Before (main, no normalization)

| Reading                                        | Value                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------ |
| `.p-figure` height                             | 1,555.43px                                                                     |
| Page content height (`PAGE_CONTENT_HEIGHT_PX`) | 971.34px = 257mm                                                               |
| Sheets                                         | 3                                                                              |
| Page starts                                    | 0, 108.87, 1080.21                                                             |
| Figure cut                                     | inside the figure at 971.34px; page 2 starts at figure-relative 971.34px       |
| Preview glyphs straddling a clip edge          | 80 on page 2 (bottom), 80 on page 3 (top)                                      |
| Preview visible `X` on page 2 / page 3         | 1,682 chars visible / 2,415 chars visible (includes prefix)                    |
| PDF pages                                      | 3                                                                              |
| PDF `X` per page                               | 0 / 1,665 / 2,415                                                              |
| PDF `X` total                                  | **4,080** (source 4,000: the 80 boundary glyphs appear on both adjacent pages) |

Artifacts:

- `figure-multipage-before.pdf` — sha256 `1e0b4295695868a0f4f858044b7fb4082fb9fd6aba311afc7f257f463c82832e`
- `figure-multipage-before.txt` — sha256 `94d7916f5177e44ec78dff1d53d4919240b82a467ab82d647946951c28534cb0`
- `figure-multipage-before.png` — sha256 `1d83599ba5102ed0eea192945138b4f36a0056c878c95a037913636b2d99c613`

This is not preview ≠ print. The preview sheets and the printed sheets are the
same clipped DOM; both show the same boundary row cut in half. The defect is a
page break landing inside an atomic block (a `figure`), so the same line is
painted at the bottom of one sheet and the top of the next.

## After (buildDocument normalization)

`buildDocument` now splits an image figure that could exceed a page into
independently paginatable blocks: one `figure` per image (each image remains
bounded by the stylesheet's 150mm cap), and any caption longer than 160
characters becomes a `p.p-caption` sibling, which the paginator may break
between lines. Nothing is copied — nodes are moved.

| Reading                                | Value                                                                 |
| -------------------------------------- | --------------------------------------------------------------------- |
| Blocks in `.p-content`                 | `figure.p-figure` (566.92px) + `p.p-caption` (980.95px)               |
| Page content height                    | 971.34px = 257mm                                                      |
| Sheets                                 | 2                                                                     |
| Page starts                            | 0, 968.10                                                             |
| Break location                         | inside the caption paragraph (starts at 587.45px), at a line boundary |
| Preview glyphs straddling a clip edge  | 0 / 0                                                                 |
| Preview visible `X` on page 1 / page 2 | 1,105 / 2,895 (sum 4,000)                                             |
| PDF pages                              | 2                                                                     |
| PDF `X` per page                       | 1,105 / 2,895                                                         |
| PDF `X` total                          | **4,000** (equals source)                                             |

Artifacts:

- `figure-multipage-after.pdf` — sha256 `2b5bf7ef740e9dba462c7c5be7cd78f7db86c223f8fff260c39d9858daaf0348`
- `figure-multipage-after.txt` — sha256 `134d7ced6373c4c63db7ae8b48e85cf3378d8ef7cee78e7c700629fb5aada873`
- `figure-multipage-after.png` — sha256 `666124c1c923e4402a889db240b99c2f8cecb64fd2146c7af5d9f00098b3b90a`

Preview and print still agree: the printed pages are the same `.p-sheet`
elements. What changed is where the break is allowed to fall — between the
caption's lines instead of through one.

## Element conservation (not just text)

Text-only conservation cannot see `<video>`, `<audio>`, `<canvas>`, `<hr>`,
`<img>` or `<picture>`: they have no text. The split classifies rendered nodes
with two explicit lists — block media/elements (`video`, `audio`, `canvas`,
`table`, `hr`, `iframe`, `input`, `textarea`, `select`, `button`, `embed`,
`object`) and inline nodes (`br`, `wbr`). The conservation test then compares an
explicit list (`img`, `video`, `audio`, `canvas`, `picture`, `iframe`, `hr`,
`table`) against **`buildDocument`'s own input** (the sanitized string), not the
raw payload. `iframe` is dropped by the shared
sanitizer before this pass, so it is 0 on both sides; counting it as a figure
loss would charge upstream behavior to this change.

Three constructions are pinned: a video outside a figure (1), a video inside a
one-image figure, which is not split (1), and a video inside a multi-image
figure, which is split (1). On 47e6c74 only the last one is red: the old loop
moved `img` and `figcaption` and dropped every other child with the replaced
figure.

Inline rendered nodes are not wrapped in `.p-figure`: a line break placed there
would inherit `margin: 1.4em`, centring and `break-inside: avoid`. `<b>`, `<i>`,
`<span>` and `<small>` carry text, so the prose guard already refuses to split
a figure that contains them outside a caption.

The element-loss tests were red on 47e6c74: 3 failed / 8 passed, with
`video: expected length 1 but got 0`. The `<br>` test was red on 0672f51:
1 failed / 12 passed. The final fixed run is 13 passed. Both red outputs are
quoted in PR #21 and the assertions carry permanent comments pointing at them.

## Caption threshold

`INLINE_CAPTION_MAX_CHARS = 160`. At the default 11pt caption size this is about
three lines of the 174mm column; at the toolbar maximum (13pt / 1.9 line
height) about four. A 160-character caption stays inside its figure; a
161-character one becomes a separate `p.p-caption`, so it may continue on the
next page while the picture stays whole. Reading order is unchanged either way.

## Test assertions

`tests/print/figureMultipage.test.ts`:

1. `splits a figure taller than a page into independent image and caption blocks`
   — fails if a future edit re-packs several images into one atomic `figure`,
   putting a picture back at risk of being cut across sheets.
2. `conserves every character when it splits the figure` — fails if the split
   duplicates or drops caption text.
3. `leaves a figure that carries prose between its pictures untouched` — fails
   if prose between pictures is moved after the pictures, silently reordering
   the article.
4. `keeps a link around its picture when it splits a figure` — fails if the
   split emits a bare `<img>` and the source link disappears.
5. `keeps a 160-character caption inline and promotes a 161-character one` —
   fails if the structural bound crosses over the wrong side.
6. `splits a figure whose pictures are separated only by whitespace` — fails if
   layout newlines are mistaken for prose and every real figure stays unsplit.
7. `flattens a nested figure instead of leaving a figure inside one` — fails if
   nested figure content is dropped or a figure-in-figure is emitted.
8. `keeps non-picture rendered nodes outside, inside one-image and multi-image
figures` — the three-way control; only the multi-image case is red before
   the fix.
9. `conserves rendered elements, not just characters, when it splits a figure`
   — counts the explicit rendered-element list against the sanitized input and
   pins their order.
10. `keeps rendered nodes nested in a wrapper next to a picture` — fails if the
    split descends only one level and drops media inside a wrapper.
11. `keeps inline line breaks out of figure styling when it splits` — a
    `<br>`/`<wbr>` between pictures must stay in the article flow. `.p-figure`
    carries `margin: 1.4em`, `text-align: center` and `break-inside: avoid`;
    wrapping a line break there would silently give it frame styling. The test
    asserts `.p-figure` count equals the image count and the line break's parent
    is `.p-content` with no inline style.
12. `pins the known nested-figure limitation inside a one-picture wrapper` —
    records the actual output of a nested figure inside a single-picture
    `<div>`: three top-level `.p-figure` blocks, the first still containing
    `div > figure > img`.
13. `never leaves a page start inside an image figure in a layout-less test` —
    fails if the builder emits a pagination unit that forces a cut inside a
    picture. jsdom has no layout engine, so the test feeds `paginate` the
    geometry the stylesheet guarantees (each figure holds one image capped at
    150mm; caption paragraphs are splittable) and asserts no page start falls
    inside a picture block.

## Artifact size

The two PDFs, two PNGs and two text extracts total about 560KB. They are
committed because the page numbers, per-page `X` counts and sha256 in this
document are only reproducible from the exact PDFs the readings came from; a
recipe alone would let the numbers drift silently.
