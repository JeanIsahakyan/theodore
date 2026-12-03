#!/usr/bin/env node
// The config `cloud.yml` deploys with (docs/cloud-launch.md "Flags"):
// wrangler.toml as is when the environment's CLOUD_SPACES var is "1";
// otherwise the same without its `[[containers]]` tables and the
// environment's `containers = [...]`, so a deploy needs neither Docker nor
// Containers (Workers Paid). The SpaceContainer DO bindings and their
// migration stay: the classes exist (unused), and the migration order
// never changes when containers come later.
//
//   node scripts/deploy-config.mjs <env> [in] [out]
//   ─▶ out (default wrangler.deploy.toml, next to wrangler.toml), and one
//      line on stdout: "containers: on" | "containers: off"
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The env's own lines: from `[env.<name>]` to the next `[env.` header. */
function envRange(lines, name) {
  const start = lines.findIndex((l) => l.trim() === `[env.${name}]`);
  if (start < 0) throw new Error(`no [env.${name}]`);
  let end = lines.findIndex((l, i) => i > start && /^\[env\./.test(l.trim()));
  if (end < 0) end = lines.length;
  return [start, end];
}

export function containersOn(text, name) {
  const lines = text.split('\n');
  const [start, end] = envRange(lines, name);
  const vars = lines.slice(start, end).find((l) => /^vars\s*=/.test(l)) ?? '';
  return /\bCLOUD_SPACES\s*=\s*"1"/.test(vars);
}

export function withoutContainers(text, name) {
  const lines = text.split('\n');
  const [start, end] = envRange(lines, name);
  const keep = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    // A top-level [[containers]] table: its header and its key lines.
    if (l.trim() === '[[containers]]') {
      while (i + 1 < lines.length && /^[a-z_]+\s*=/.test(lines[i + 1])) i++;
      continue;
    }
    // The environment's inline `containers = [ ... ]`.
    if (i >= start && i < end && /^containers\s*=\s*\[/.test(l)) {
      while (i < lines.length && lines[i].trim() !== ']') i++;
      continue;
    }
    keep.push(l);
  }
  return keep.join('\n');
}

function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const [env, inPath = join(here, '..', 'wrangler.toml'), outPath] =
    process.argv.slice(2);
  if (!env) {
    console.error('usage: deploy-config.mjs <env> [in] [out]');
    process.exit(2);
  }
  const out = outPath ?? join(dirname(inPath), 'wrangler.deploy.toml');
  const text = readFileSync(inPath, 'utf8');
  const on = containersOn(text, env);
  writeFileSync(out, on ? text : withoutContainers(text, env));
  console.log(`containers: ${on ? 'on' : 'off'}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
