/**
 * Self-check for docs/diagnostics/manifest.json.
 *
 * 1. Recomputes the sha256 of every declared artifact and of README.md.
 * 2. Asserts every `supersedes` target exists and is a registered artifact.
 * 3. Asserts every retired name no longer exists in the tree.
 * 4. Greps the repository for retired names and fails on any hit.
 *
 * Retired names are persisted in `manifest.retiredNames` (append-only) because
 * a `git diff HEAD~1..HEAD` scan alone only works in the renaming commit
 * itself; after that merge the diff is empty and the check would silently pass
 * forever.
 *
 * Matching is a substring test on the file-name stem (`.json` removed), not
 * equality: docs commonly write `snapshot-*` or `snapshot-navier-stokes-*`, // legacy-name-ok
 * which equality would wave through. Stems shorter than 20 characters fall
 * back to the full name so short words cannot match ordinary prose.
 *
 * Exemptions are line-scoped, never file-scoped:
 *   - `supersedes` lists retained replacements; the manifest itself is the
 *     record and is not scanned;
 *   - any other line that must quote an old name ends with `legacy-name-ok`.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(process.cwd(), 'docs/diagnostics');
const REPO = process.cwd();
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.tmp-diag', 'build']);
const MANIFEST_PATH = resolve(ROOT, 'manifest.json');
const MIN_STEM_LENGTH = 20;
const FROZEN_HARNESS_SHA256 = '85b6d3e2c189155958ae25df23ebad91e265cce74ab81c098bff5626a6044241';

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

interface RetiredName {
  name: string;
  retiredInCommit: string;
  supersededBy: string;
}

interface Manifest {
  artifacts: ManifestArtifact[];
  retiredNames: RetiredName[];
  readmeSha256: string;
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as Manifest;

/** What a retired name is matched by: its stem when long enough, else the full name. */
function matchPatterns(name: string): string[] {
  const stem = name.replace(/\.json$/i, '');
  if (stem.length < MIN_STEM_LENGTH) return [name];
  const patterns = [stem];
  // Abbreviated references stop at a dash boundary (e.g. `name-*`), so add
  // every dash-terminated prefix at least MIN_STEM_LENGTH long. Truncating at
  // an arbitrary 20th character would match unrelated generic examples.
  for (let index = MIN_STEM_LENGTH; index < stem.length; index += 1) {
    if (stem[index] === '-') patterns.push(stem.slice(0, index + 1));
  }
  return patterns;
}

/**
 * Pure: returns `file:line: pattern` for every non-exempt occurrence.
 * `files` is a plain list of path + text so tests can feed in-memory data.
 */
function findDanglingReferences(
  files: { path: string; content: string }[],
  retired: RetiredName[],
  allowedReplacementNames: string[] = []
): string[] {
  const patterns = retired.flatMap((entry) =>
    matchPatterns(entry.name).map((pattern) => ({ pattern, name: entry.name }))
  );
  const hits: string[] = [];
  for (const file of files) {
    if (file.content.includes('\u0000')) continue; // binary
    file.content.split('\n').forEach((line, index) => {
      if (line.includes('legacy-name-ok')) return;
      // A retired 20-char stem can be a prefix of its replacement's name; strip
      // the allowed replacements before matching so they are not false hits.
      let scrubbed = line;
      for (const allowed of allowedReplacementNames) scrubbed = scrubbed.split(allowed).join('');
      for (const { pattern, name } of patterns) {
        if (scrubbed.includes(pattern)) hits.push(`${file.path}:${index + 1}: ${name}`);
      }
    });
  }
  return hits;
}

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

/** Persisted retired names ∪ old paths renamed/deleted in the current commit. */
function retiredForScan(): RetiredName[] {
  const entries = [...manifest.retiredNames];
  const known = new Set(entries.map((entry) => entry.name));
  try {
    const diff = execFileSync('git', ['diff', '--name-status', '-M', 'HEAD~1..HEAD'], {
      cwd: REPO,
      encoding: 'utf8',
    });
    for (const line of diff.split('\n')) {
      const fields = line.split('\t');
      if (!fields[0] || !fields[1]) continue;
      if (!fields[0].startsWith('R') && !fields[0].startsWith('D')) continue;
      if (known.has(fields[1])) continue;
      known.add(fields[1]);
      entries.push({ name: fields[1], retiredInCommit: 'HEAD', supersededBy: '(unknown)' });
    }
  } catch {
    // Shallow clone or no parent commit: retiredNames still applies.
  }
  const allowed = new Set(
    manifest.artifacts.filter((artifact) => artifact.supersedes).map((artifact) => artifact.supersedes)
  );
  return entries.filter((entry) => !allowed.has(entry.name));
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

  it('every supersedes target exists and is a registered artifact', () => {
    for (const artifact of manifest.artifacts) {
      if (!artifact.supersedes) continue;
      expect(existsSync(resolve(ROOT, artifact.supersedes)), artifact.supersedes).toBe(true);
      expect(
        manifest.artifacts.some((entry) => entry.path === artifact.supersedes),
        `${artifact.supersedes} must be registered in artifacts[]`
      ).toBe(true);
    }
  });

  it('every retired name is gone from the tree', () => {
    for (const entry of manifest.retiredNames) {
      expect(existsSync(resolve(ROOT, entry.name)), entry.name).toBe(false);
    }
  });

  it('keeps retiredNames append-only, sourced, and includes this branch’s renames', () => {
    expect(manifest.retiredNames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'snapshot-navier-stokes-1388797352.json', // legacy-name-ok
          supersededBy: 'before-navier-stokes-1388797352-7618cc88b7f2.json',
        }),
        expect.objectContaining({
          name: 'github-404-navigation-blocks.json', // legacy-name-ok
          supersededBy: 'supporting-github-404-nogit-0aee5bfd2989.json',
        }),
      ])
    );
    const names = manifest.retiredNames.map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
    for (const entry of manifest.retiredNames) {
      expect(entry.retiredInCommit, entry.name).toMatch(/^([0-9a-f]{40}|HEAD)$/);
      expect(entry.supersededBy, entry.name).toBeTruthy();
      for (const pattern of matchPatterns(entry.name)) {
        expect(pattern.length, entry.name).toBeGreaterThanOrEqual(MIN_STEM_LENGTH);
      }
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

  it('reports an injected stale name (anti-degradation)', () => {
    const retired: RetiredName[] = [
      { name: 'old-artifact-name.json', retiredInCommit: 'HEAD', supersededBy: 'new.json' },
    ];
    expect(
      findDanglingReferences(
        [{ path: 'a.md', content: 'see old-artifact-name.json for details' }],
        retired
      )
    ).toEqual(['a.md:1: old-artifact-name.json']);
    expect(
      findDanglingReferences([{ path: 'b.md', content: 'nothing stale here' }], retired)
    ).toEqual([]);
  });

  it('honours the line-scoped legacy-name-ok exemption', () => {
    const retired: RetiredName[] = [
      { name: 'old-artifact-name.json', retiredInCommit: 'HEAD', supersededBy: 'new.json' },
    ];
    expect(
      findDanglingReferences(
        [
          { path: 'a.md', content: 'old-artifact-name.json legacy-name-ok' },
          { path: 'b.md', content: 'old-artifact-name.json' },
        ],
        retired
      )
    ).toEqual(['b.md:1: old-artifact-name.json']);
  });

  it('matches the stem so abbreviated references are caught', () => {
    const retired: RetiredName[] = [
      {
        name: 'snapshot-navier-stokes-1388797352.json', // legacy-name-ok
        retiredInCommit: 'HEAD',
        supersededBy: 'before-navier-stokes-1388797352-7618cc88b7f2.json',
      },
    ];
    expect(
      findDanglingReferences(
        [{ path: 'a.md', content: 'see snapshot-navier-stokes-* in the old docs' }], // legacy-name-ok
        retired
      )
    ).toEqual(['a.md:1: snapshot-navier-stokes-1388797352.json']); // legacy-name-ok
  });

  it('every hash citation in docs/ matches a registered artifact', () => {
    const prefixes = manifest.artifacts.map((entry) => entry.sha256);
    const files = listTextFiles(resolve(REPO, 'docs')).map((file) => {
      try {
        return { path: file, content: readFileSync(file, 'utf8') };
      } catch {
        return { path: file, content: '' };
      }
    });
    const hits: string[] = [];
    const pattern = /\[sha256:([0-9a-f]{8,12})\]/g;
    for (const file of files) {
      if (file.content.includes('\u0000')) continue;
      file.content.split('\n').forEach((line, index) => {
        for (const match of line.matchAll(pattern)) {
          const value = match[1];
          if (!prefixes.some((hash) => hash.startsWith(value))) {
            hits.push(`${file.path}:${index + 1}: ${value}`);
          }
        }
      });
    }
    expect(hits).toEqual([]);
  });

  it('selfChecks match a recomputation against the process record', () => {
    interface CheckArtifact {
      harnessSha256: string;
      scriptSha256: string;
      buildId: string;
      compareKey: string;
      renderFingerprint: { sha256: string };
      blocks: { id: string; categoryKey: string; duplicate?: boolean }[];
      selfChecks: Record<string, unknown>;
    }
    const read = (name: string): CheckArtifact =>
      JSON.parse(readFileSync(resolve(ROOT, name), 'utf8')) as CheckArtifact;
    const before = read('before-navier-stokes-1388797352-7618cc88b7f2.json');
    const previous = read('process-navier-stokes-1388797352-0aee5bfd2989.json');
    const ids = (artifact: CheckArtifact) =>
      new Set(
        artifact.blocks
          .filter((block) => block.categoryKey === 'visible' && !block.duplicate)
          .map((block) => block.id)
      );
    const oldIds = ids(previous);
    const newIds = ids(before);
    const expected = {
      harnessSha256EqualsFrozen: before.harnessSha256 === FROZEN_HARNESS_SHA256,
      scriptShaEqualsPrevious: before.scriptSha256 === previous.scriptSha256,
      buildIdEqualsPrevious: before.buildId === previous.buildId,
      fingerprintEqualsPrevious:
        before.renderFingerprint.sha256 === previous.renderFingerprint.sha256,
      compareKeyEqualsPreviousBefore: before.compareKey === previous.compareKey,
      blockIdSetsEqual:
        [...oldIds].every((id) => newIds.has(id)) && [...newIds].every((id) => oldIds.has(id)),
      missingIdsGone: [...oldIds].filter((id) => !newIds.has(id)).sort(),
      missingIdsAdded: [...newIds].filter((id) => !oldIds.has(id)).sort(),
    };
    expect(before.selfChecks).toEqual(expected);
  });

  it('has no dangling references to retired artifact names', () => {
    const files = listTextFiles(REPO)
      .filter((file) => resolve(file) !== MANIFEST_PATH)
      .map((file) => {
        try {
          return { path: file, content: readFileSync(file, 'utf8') };
        } catch {
          return { path: file, content: '' };
        }
      });
    const allowed = manifest.retiredNames.map((entry) => entry.supersededBy);
    expect(findDanglingReferences(files, retiredForScan(), allowed)).toEqual([]);
  });
});
