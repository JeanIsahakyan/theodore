/**
 * The automation source badge (docs/automation.md, docs/mobile.md "Automation
 * source"): a space started by a GitHub / Linear / Slack trigger or a
 * schedule says where it came from. Pure, so the tests read it; the view is
 * `./SourceBadge.tsx`.
 *
 * ```text
 * mirrored row  source: { kind, url, title } | null, pr_url: string | null
 *   missing (an older host), not an object, no title  ─▶ null: no badge
 *   kind github|linear|slack|schedule                 ─▶ ⌥ GitHub / ◆ Linear / # Slack / ◷ Scheduled
 *   any other kind                                    ─▶ ✦ Automation
 *   url not https                                     ─▶ badge, but not tappable
 * ```
 *
 * Fleet text is untrusted: texts are cut, only `https:` URLs are ever opened.
 */
import type { SpaceSource } from '../fleet/contract';

const TITLE_MAX = 200;
const URL_MAX = 2000;

/** `url` when it is an absolute `https:` URL; else `null`. */
export function httpsUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > URL_MAX) return null;
  try {
    const u = new URL(v.trim());
    return u.protocol === 'https:' && u.hostname ? u.toString() : null;
  } catch {
    return null;
  }
}

/** A row's `source`, shape-checked; `null` when absent or unusable. */
export function sourceOf(v: unknown): SpaceSource | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.kind !== 'string' || !o.kind) return null;
  const title = typeof o.title === 'string' ? o.title.slice(0, TITLE_MAX) : '';
  // The url is kept only when safe: '' means "nothing to open".
  return { kind: o.kind.slice(0, 40), url: httpsUrl(o.url) ?? '', title };
}

export interface SourceBadgeView {
  /** "GitHub", "Linear", "Slack", "Scheduled", else "Automation". */
  label: string;
  /** A one-character mark. */
  glyph: string;
  /** "Started from GitHub: owner/repo#12: Fix login". */
  a11y: string;
  /** The https URL a tap opens; `null`: not tappable. */
  url: string | null;
}

const KINDS: Record<string, { label: string; glyph: string }> = {
  github: { label: 'GitHub', glyph: '⌥' },
  linear: { label: 'Linear', glyph: '◆' },
  slack: { label: 'Slack', glyph: '#' },
  schedule: { label: 'Scheduled', glyph: '◷' },
};

const GENERIC = { label: 'Automation', glyph: '✦' };

/** How a source shows; `null` for no source. */
export function sourceBadge(
  source: SpaceSource | null | undefined,
): SourceBadgeView | null {
  if (!source) return null;
  const k = KINDS[source.kind] ?? GENERIC;
  const title = source.title.trim();
  return {
    label: k.label,
    glyph: k.glyph,
    a11y: `Started from ${k.label}${title ? `: ${title}` : ''}`,
    url: httpsUrl(source.url),
  };
}

/** The PR chip of a row: its https URL, else `null` (no chip). */
export function prChipUrl(
  row: { pr_url?: string | null } | null | undefined,
): string | null {
  return httpsUrl(row?.pr_url);
}
