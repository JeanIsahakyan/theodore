/**
 * Things that look like secrets in text you are about to send (docs/spaces.md
 * "Secrets"): known token shapes and long random-looking tokens. Used by the
 * composer's paste warning; the Rust side masks the same shapes in logs
 * (`crates/telemetry/src/redact.rs`). A hint, not a guarantee: it errs on
 * the side of staying quiet about ordinary identifiers, paths and hashes.
 */

export interface SecretHit {
  /** Half-open range in the text. */
  start: number;
  end: number;
  /** What it looks like, in words: "a GitHub token". */
  kind: string;
  /** A suggested variable name: `GITHUB_TOKEN`. */
  name: string;
}

interface Shape {
  re: RegExp;
  kind: string;
  name: string;
}

const SHAPES: Shape[] = [
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    kind: 'a private key',
    name: 'PRIVATE_KEY',
  },
  {
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})/g,
    kind: 'a GitHub token',
    name: 'GITHUB_TOKEN',
  },
  {
    re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
    kind: 'an Anthropic API key',
    name: 'ANTHROPIC_API_KEY',
  },
  {
    re: /\bsk-[A-Za-z0-9_-]{20,}/g,
    kind: 'an API key',
    name: 'API_KEY',
  },
  {
    re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
    kind: 'a Slack token',
    name: 'SLACK_TOKEN',
  },
  {
    re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    kind: 'an AWS access key',
    name: 'AWS_ACCESS_KEY_ID',
  },
  {
    re: /\bAIza[0-9A-Za-z_-]{35}/g,
    kind: 'a Google API key',
    name: 'GOOGLE_API_KEY',
  },
  {
    re: /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g,
    kind: 'a JWT',
    name: 'JWT',
  },
];

/** Shannon entropy in bits per character. */
export function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** A long token that is random-looking: 32+ characters of a token
 *  alphabet, mixing at least three of lower/upper/digit/symbol, not a hex
 *  digest or UUID, high entropy. Paths, URLs and prose have `/`, `.`,
 *  `:` or spaces and never qualify. */
export function looksRandom(token: string): boolean {
  if (token.length < 32 || token.length > 512) return false;
  if (!/^[A-Za-z0-9_\-+=]+$/.test(token)) return false;
  if (/^[0-9a-f]+$/i.test(token)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[_\-+=]/].filter((r) =>
    r.test(token),
  ).length;
  if (classes < 3) return false;
  return entropy(token) >= 4.2;
}

/** The secrets in `text`, in order, none overlapping. */
export function findSecrets(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  const taken = (start: number, end: number) =>
    hits.some((h) => start < h.end && end > h.start);
  for (const shape of SHAPES) {
    shape.re.lastIndex = 0;
    for (const m of text.matchAll(shape.re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (!taken(start, end))
        hits.push({ start, end, kind: shape.kind, name: shape.name });
    }
  }
  for (const m of text.matchAll(/[^\s"'`<>()[\]{},;]+/g)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    // `KEY=value`: the value is the candidate.
    const eq = m[0].lastIndexOf('=');
    const from = eq >= 0 && eq < m[0].length - 1 ? start + eq + 1 : start;
    const token = text.slice(from, end);
    if (!taken(from, end) && looksRandom(token))
      hits.push({
        start: from,
        end,
        kind: 'a random-looking token',
        name: 'SECRET',
      });
  }
  return hits.sort((a, b) => a.start - b.start);
}

/** `name`s that don't repeat: the second `GITHUB_TOKEN` is `GITHUB_TOKEN_2`. */
export function uniqueNames(hits: SecretHit[]): string[] {
  const seen = new Map<string, number>();
  return hits.map((h) => {
    const n = (seen.get(h.name) ?? 0) + 1;
    seen.set(h.name, n);
    return n === 1 ? h.name : `${h.name}_${n}`;
  });
}

/** `text` with each hit replaced by `$NAME`. */
export function withReferences(
  text: string,
  hits: SecretHit[],
  names: string[],
): string {
  let out = '';
  let at = 0;
  hits.forEach((h, i) => {
    out += text.slice(at, h.start) + `$${names[i]}`;
    at = h.end;
  });
  return out + text.slice(at);
}

/** `text` as the core will store it: each key-like string already `$NAME`
 *  (the names are the suggested ones; the core picks free ones). */
export function redactPreview(text: string): string {
  const hits = findSecrets(text);
  return hits.length ? withReferences(text, hits, uniqueNames(hits)) : text;
}

/** A valid variable name for a secret: `UPPER_SNAKE`, up to 64 characters. */
export function validSecretName(name: string): boolean {
  return /^[A-Z_][A-Z0-9_]{0,63}$/.test(name);
}

// ── References to stored secrets in a message ──────────────────────────────

/** Names this device has seen listed or stored: `$NAME` of one is a chip. */
const knownNames = new Set<string>();

/** Remembers `names` as secrets, so a `$NAME` of one renders as a chip. */
export function noteSecretNames(names: Iterable<string>): void {
  for (const n of names) knownNames.add(n);
}

/** What the names Theodore gives a key it takes out of a message, and the
 *  usual ones for a credential, end in (`GITHUB_TOKEN_2`, `AWS_ACCESS_KEY_ID`):
 *  `$HOME` and `$PATH` are not secrets. */
const SECRET_NAME_HINT =
  /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PAT|DSN|JWT|CREDENTIALS?)(?:_ID)?(?:_\d+)?$/;

/** Whether `$name` in a message is a secret reference rather than an
 *  ordinary shell variable. */
export function isSecretRef(name: string): boolean {
  return knownNames.has(name) || SECRET_NAME_HINT.test(name);
}

/** A piece of a message: plain text, or a reference to secret `name`. */
export interface RefPart {
  text: string;
  /** Set for `$NAME` and the masked `••••$NAME`. */
  name?: string;
  /** The reference is the mask of a value (`••••$NAME`). */
  masked?: boolean;
}

/** `text` split around its secret references (`$NAME`, `••••$NAME`), in
 *  order; a `$HOME` or `$PATH` stays plain text. */
export function splitSecretRefs(text: string): RefPart[] {
  const parts: RefPart[] = [];
  let at = 0;
  for (const m of text.matchAll(/(••••)?\$([A-Z_][A-Z0-9_]{0,63})\b/g)) {
    const name = m[2]!;
    const masked = m[1] !== undefined;
    if (!masked && !isSecretRef(name)) continue;
    const start = m.index ?? 0;
    if (start > at) parts.push({ text: text.slice(at, start) });
    parts.push({ text: m[0], name, masked });
    at = start + m[0].length;
  }
  if (at < text.length || parts.length === 0)
    parts.push({ text: text.slice(at) });
  return parts;
}
