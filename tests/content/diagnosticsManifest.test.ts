/**
 * Self-check for docs/diagnostics/manifest.json.
 *
 * Recomputes the sha256 of every declared artifact and of README.md from the
 * bytes on disk. A mismatch fails CI rather than asking the reader to notice.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(process.cwd(), 'docs/diagnostics');

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

interface Manifest {
  artifacts: { path: string; sha256: string; role: string }[];
  readmeSha256: string;
}

const manifest = JSON.parse(readFileSync(resolve(ROOT, 'manifest.json'), 'utf8')) as Manifest;

describe('diagnostics manifest', () => {
  it('declares at least one before-side artifact', () => {
    expect(manifest.artifacts.some((entry) => entry.role === 'before')).toBe(true);
  });

  for (const entry of manifest.artifacts) {
    it(`matches the declared sha256 for ${entry.path}`, () => {
      expect(sha256(resolve(ROOT, entry.path))).toBe(entry.sha256);
    });
  }

  it('matches the declared sha256 for README.md', () => {
    expect(sha256(resolve(ROOT, 'README.md'))).toBe(manifest.readmeSha256);
  });
});
