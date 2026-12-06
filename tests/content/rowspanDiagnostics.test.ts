/**
 * Guard: every sha256 recorded in `docs/diagnostics/rowspan/README.md` must be
 * the hash of the file it names, and every artifact in that directory must be
 * listed.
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
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const DIR = resolve(process.cwd(), 'docs/diagnostics/rowspan');
const README = readFileSync(join(DIR, 'README.md'), 'utf8');

/** `| \`file.json\` | role | commit | \`<64 hex>\` |` */
const ROW = /^\|\s*`([^`]+\.json)`\s*\|[^|]*\|[^|]*\|\s*`([0-9a-f]{64})`\s*\|\s*$/;

const documented = README.split('\n')
  .map((line) => ROW.exec(line))
  .filter((match): match is RegExpExecArray => match !== null)
  .map((match) => ({ file: match[1] as string, sha256: match[2] as string }));

describe('rowspan diagnostics README hashes', () => {
  it('lists every artifact in the directory', () => {
    const files = readdirSync(DIR)
      .filter((name) => name.endsWith('.json'))
      .sort();
    expect(documented.map((entry) => entry.file).sort()).toEqual(files);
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
