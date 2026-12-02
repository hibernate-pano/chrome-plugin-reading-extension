#!/usr/bin/env node
/**
 * Add `harnessSha256` to a captured snapshot and recompute its compareKey.
 *
 * The capture harness itself is frozen at commit 7618cc8
 * (85b6d3e2c189155958ae25df23ebad91e265cce74ab81c098bff5626a6044241,
 * 33320 bytes). Changing it would make the before/after "same method" claim
 * false, so the extra header field is stamped here instead of living in the
 * harness. This step is deterministic: same artifact + same harness file in,
 * same bytes out.
 *
 * Usage:
 *   node scripts/stamp-snapshot-header.mjs \
 *     --artifact docs/diagnostics/before-navier-stokes-1388797352-7618cc88b7f2.json
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

function parseArgs(argv) {
  const args = { harness: 'scripts/capture-extraction-snapshot.mjs' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`);
    if (value === undefined || value.startsWith('--')) throw new Error(`${key} needs a value`);
    args[key.slice(2)] = value;
    i += 1;
  }
  if (!args.artifact) throw new Error('--artifact is required');
  return args;
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const args = parseArgs(process.argv.slice(2));
const harnessSha256 = sha256(resolve(args.harness));
const artifactPath = resolve(args.artifact);
const data = JSON.parse(readFileSync(artifactPath, 'utf8'));

for (const field of ['method', 'machine', 'chromeVersion', 'page']) {
  if (!data[field]) throw new Error(`${artifactPath} is missing ${field}`);
}

const compareKeyInput = [
  data.method,
  data.machine,
  data.chromeVersion,
  harnessSha256,
  data.page.url,
  data.page.revid === null || data.page.revid === undefined ? '' : String(data.page.revid),
  data.page.wikitextSha256 === null || data.page.wikitextSha256 === undefined
    ? ''
    : data.page.wikitextSha256,
].join('|');

data.harnessSha256 = harnessSha256;
data.compareKeyInput = compareKeyInput;
data.compareKey = createHash('sha256').update(compareKeyInput).digest('hex');
data.compareKeyAlgorithm =
  'sha256(method|machine|chromeVersion|harnessSha256|url|revid|wikitextSha256); buildCommit and buildId are excluded on purpose';
data.methodDetail = { ...(data.methodDetail || {}), harnessSha256 };

writeFileSync(artifactPath, JSON.stringify(data, null, 2) + '\n');
process.stdout.write(
  JSON.stringify({ artifact: artifactPath, harnessSha256, compareKey: data.compareKey }) + '\n'
);
