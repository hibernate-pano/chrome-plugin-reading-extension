# Article fixtures

Raw Wikipedia HTML, stored verbatim from `curl`, used to prove that a sanitizer
change does not drop visible article text. The sanitizer keeps MathML because
formulas are text; these pages carry hundreds of formulas, so a rule that
removes them shows up as a character-count regression offline.

Each file is the desktop HTML the server returned for a specific `oldid`. Do not
pretty-print, re-serialize, or otherwise touch a fixture — the stored bytes are
the point. `manifest.json` is the provenance record and carries the sha256 of
each file; `pnpm fixtures:verify` checks it.

## Provenance

### wiki-navier-stokes.html

- 来源: https://en.wikipedia.org/wiki/Navier%E2%80%93Stokes_equations
- 修订: oldid=1388797352
- 抓取: 2026-12-01T10:59:00+00:00
- 许可: CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/)
- 基线: `mathCharsTextContent` 5,266 / `bodyCharsTextContent` 57,738（textContent 口径，抓取时读数，仅供备查，测试断言不依赖它）
- 公式元素: 252

### wiki-bayes-theorem.html

- 来源: https://en.wikipedia.org/wiki/Bayes%27_theorem
- 修订: oldid=1381079899
- 抓取: 2026-12-01T10:59:00+00:00
- 许可: CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/)
- 基线: `mathCharsTextContent` 1,706 / `bodyCharsTextContent` 31,049（textContent 口径，抓取时读数，仅供备查，测试断言不依赖它）
- 公式元素: 135

The review figures for body text (57,524 / 30,920) are `innerText`; the
manifest fields are `bodyCharsTextContent` / `mathCharsTextContent`, measured
with `textContent`. The two differ by about 0.4% in whitespace and are not
comparable. Formula characters match exactly. The tests assert
`after === before` and a lower bound on body text, never the baselines.

## Rules

- **Wikimedia HTML is not byte-stable for a given `oldid`.** The same revision
  can be re-rendered after a template, parser, or skin change, so a re-fetch of
  the HTML may hash differently without anything being wrong. The identity
  anchor is the revision's **wikitext**, which is immutable; `wikitextSha256`
  in the manifest is computed over the API's `slots.main.content` bytes exactly
  as returned (no trim, no re-serialization).
- `revid` and `wikitextSha256` must be present together. A half-filled entry is
  worse than none: it looks verifiable and is not.
- A remote check that cannot find the revision (deleted page, revision
  deleted/revdel) is **inconclusive**, not a failure. An identity hash mismatch
  is a failure.
- Measurement units do not cross chains: the fixture chain counts
  `textContent` (`bodyCharsTextContent`, `mathCharsTextContent`); the
  diagnostic/snapshot/after chain counts `innerText`. Never compare a number
  from one chain with the other, and never use one to verify the other.
- When this directory holds more than five fixtures, switch to a fetch script
  plus sha256 manifest: keep only checksums in the repository, download on
  demand in CI, and skip with an explicit "not run" marker when the download is
  unavailable. Do not let a download failure turn CI red.
- `pnpm fixtures:verify` is local-only by default (sha256 of committed files).
  Add `--remote` to re-check wikitext identity and re-measure a fresh render;
  it never rewrites fixtures or the manifest.
