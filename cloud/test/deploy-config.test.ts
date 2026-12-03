// cloud.yml's deploy config (scripts/deploy-config.mjs): containers only
// where CLOUD_SPACES is "1"; DO bindings and migrations always.
import { readFileSync } from 'node:fs';
import { cwd } from 'node:process';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script, no types
import { containersOn, withoutContainers } from '../scripts/deploy-config.mjs';

// vitest runs from cloud/ (its config's root).
const TOML = readFileSync(new URL('wrangler.toml', `file://${cwd()}/`), 'utf8');

describe('deploy config', () => {
  it('has containers off in staging and production today', () => {
    expect(containersOn(TOML, 'staging')).toBe(false);
    expect(containersOn(TOML, 'production')).toBe(false);
  });

  it('drops every [[containers]] and the env inline list, nothing else', () => {
    const out: string = withoutContainers(TOML, 'staging');
    expect(out).not.toMatch(/^\[\[containers\]\]/m);
    const staging = out.slice(
      out.indexOf('[env.staging]'),
      out.indexOf('[env.production]'),
    );
    expect(staging).not.toMatch(/^containers\s*=/m);
    expect(staging).not.toContain('instance_type');
    for (const kept of [
      'class_name = "SpaceContainerSmall"',
      'tag = "v2"',
      'tag = "automation-v1"',
      '{ name = "SPACE_LARGE", class_name = "SpaceContainerLarge" }',
      'bucket_name = "theodore-cloud-state-staging"',
    ]) {
      expect(out).toContain(kept);
    }
  });

  it('keeps everything when CLOUD_SPACES is "1"', () => {
    const on = TOML.replace(
      /(\[env\.staging\][\s\S]*?)CLOUD_SPACES = "0"/,
      '$1CLOUD_SPACES = "1"',
    );
    expect(containersOn(on, 'staging')).toBe(true);
  });

  it('applies the migrations in the order a v1-only account needs', () => {
    const tags = [...TOML.matchAll(/^tag = "([^"]+)"/gm)].map((m) => m[1]);
    expect(tags).toEqual([
      'v1',
      'plans-v1',
      'v2',
      'v3',
      'team-v1',
      'automation-v1',
    ]);
  });
});
