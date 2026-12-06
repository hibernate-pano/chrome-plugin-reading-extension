/**
 * Guard: every sha256 recorded in `docs/diagnostics/rowspan/README.md` must be
 * the hash of the file it names, in full — artifacts and the harness alike. Every
 * artifact in that directory must also be listed.
 *
 * Why this test exists: a hash copied from the measurement run rather than from
 * the committed file looked authoritative and was wrong — the pre-commit hook
 * reformats JSON, so the bytes change after the run. Nobody noticed until a
 * reviewer recomputed it, twice. Any document that cites an artifact hash needs
 * a test that recomputes it; otherwise "the doc says X, the file is Y" is only
 * found by someone who already distrusts the document.
 *
 * Correction: wrong metadata is worse than missing metadata, because it looks
 * like evidence.
 *
 * Discipline this cannot replace: hashes here are taken after the pre-commit
 * Prettier pass rewrites these JSON files. Recompute and re-run this test after
 * any edit; a hash taken before commit will not match the committed bytes.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const DIR = resolve(process.cwd(), 'docs/diagnostics/rowspan');
const HARNESS = resolve(process.cwd(), 'scripts/measure-rowspan-pagination.mjs');
const README = readFileSync(join(DIR, 'README.md'), 'utf8');

/** `| \`file.json\` | role | commit | \`<64 hex>\` |` */
const ROW = /^\|\s*`([^`]+\.json)`\s*\|[^|]*\|[^|]*\|\s*`([0-9a-f]{64})`\s*\|\s*$/;

const documented = README.split('\n')
  .map((line) => ROW.exec(line))
  .filter((match): match is RegExpExecArray => match !== null)
  .map((match) => ({ file: match[1] as string, sha256: match[2] as string }));

/** `[sha256:\`<value>\`]` for the harness, wherever the line sits. */
const HARNESS_REF = /`scripts\/measure-rowspan-pagination\.mjs`\s*\[sha256:`([^`]+)`\]/;

describe('rowspan diagnostics README hashes', () => {
  it('lists every artifact in the directory', () => {
    const files = readdirSync(DIR)
      .filter((name) => name.endsWith('.json'))
      .sort();
    expect(documented.map((entry) => entry.file).sort()).toEqual(files);
  });

  it('records the harness hash in full and it matches the file', () => {
    const match = HARNESS_REF.exec(README);
    expect(match, 'README must cite the harness with a [sha256:`…`] reference').not.toBeNull();
    const recorded = match?.[1] ?? '';
    // A 12-character abbreviation cannot be compared byte for byte, and the gap
    // between "short form" and "full form" is one more thing a reader has to
    // verify by hand.
    expect(recorded, 'harness hash must be the full 64 hex digits').toMatch(/^[0-9a-f]{64}$/);
    const actual = createHash('sha256').update(readFileSync(HARNESS)).digest('hex');
    expect(actual, `README says ${recorded}, harness is ${actual}`).toBe(recorded);
  });

  it('records the hash of each artifact, not an earlier run', () => {
    expect(documented.length).toBeGreaterThan(0);
    for (const entry of documented) {
      const actual = createHash('sha256')
        .update(readFileSync(join(DIR, entry.file)))
        .digest('hex');
      expect(actual, `${entry.file}: README says ${entry.sha256}, file is ${actual}`).toBe(
        entry.sha256
      );
    }
  });
});
