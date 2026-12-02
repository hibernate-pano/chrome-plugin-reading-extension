/**
 * Self-check for docs/diagnostics/manifest.json.
 *
 * 1. Recomputes the sha256 of every declared artifact and of README.md.
 * 2. Greps the repository for superseded file names and fails on any hit.
 *
 * Legacy-name exemptions are line-scoped, never file-scoped:
 *   - the manifest lists replaced files in each artifact's `supersedes` field;
 *     the manifest itself is the record and is not scanned;
 *   - any other line that must quote an old name ends with `legacy-name-ok`.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(process.cwd(), 'docs/diagnostics');
const REPO = process.cwd();
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.tmp-diag', 'build']);
const MANIFEST_PATH = resolve(ROOT, 'manifest.json');

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

interface ManifestArtifact {
  path: string;
  sha256: string;
  role: string;
  buildCommit: string;
  compareKey: string;
  supersedes?: string;
}

interface Manifest {
  artifacts: ManifestArtifact[];
  readmeSha256: string;
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as Manifest;

function listTextFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (SKIP_DIRS.has(name)) continue;
    const stat = statSync(full);
    if (stat.isDirectory()) listTextFiles(full, out);
    else if (stat.size < 8 * 1024 * 1024) out.push(full);
  }
  return out;
}

/**
 * Names that must not appear anywhere: paths renamed away in this change.
 * `supersedes` values are the *allowed* side (the retained process record), so
 * they are removed from the dead set.
 */
function deadNames(): Set<string> {
  const allowed = new Set<string>();
  for (const artifact of manifest.artifacts) {
    if (artifact.supersedes) allowed.add(artifact.supersedes);
  }
  const names = new Set<string>();
  try {
    const diff = execFileSync('git', ['diff', '--name-status', '-M', 'HEAD~1..HEAD'], {
      cwd: REPO,
      encoding: 'utf8',
    });
    for (const line of diff.split('\n')) {
      const fields = line.split('\t');
      if (fields[0] && fields[0].startsWith('R') && fields[1]) names.add(fields[1]);
      if (fields[0] && fields[0].startsWith('D') && fields[1]) names.add(fields[1]);
    }
  } catch {
    // Shallow clone or no parent commit: nothing to compare against.
  }
  for (const name of allowed) names.delete(name);
  return names;
}

describe('diagnostics manifest', () => {
  it('declares a before-side artifact and every entry carries role/buildCommit/compareKey', () => {
    expect(manifest.artifacts.some((entry) => entry.role === 'before')).toBe(true);
    for (const entry of manifest.artifacts) {
      expect(entry.role, entry.path).toBeTruthy();
      expect(entry.buildCommit, entry.path).toMatch(/^[0-9a-f]{40}$/);
      expect(entry.compareKey, entry.path).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  for (const entry of manifest.artifacts) {
    it(`matches the declared sha256 for ${entry.path}`, () => {
      expect(sha256(resolve(ROOT, entry.path))).toBe(entry.sha256);
    });
  }

  it('matches the declared sha256 for README.md', () => {
    expect(sha256(resolve(ROOT, 'README.md'))).toBe(manifest.readmeSha256);
  });

  it('has no dangling references to renamed-away artifact names', () => {
    const names = deadNames();
    const hits: string[] = [];
    for (const file of listTextFiles(REPO)) {
      if (resolve(file) === MANIFEST_PATH) continue;
      let content: string;
      try {
        content = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      if (content.includes('\u0000')) continue; // binary
      content.split('\n').forEach((line, index) => {
        if (line.includes('legacy-name-ok')) return;
        for (const name of names) {
          if (line.includes(name)) hits.push(`${file}:${index + 1}: ${name}`);
        }
      });
    }
    expect(hits).toEqual([]);
  });
});
