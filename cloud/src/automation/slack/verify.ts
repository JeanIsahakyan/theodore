/**
 * Slack request signing (v0): `X-Slack-Signature: v0=<hex>` where hex is
 * HMAC-SHA256(signing secret, `v0:<X-Slack-Request-Timestamp>:<raw body>`).
 * A timestamp more than 5 minutes off our clock is a replay: rejected.
 */

/** How far the request timestamp may be from now, either way. */
export const MAX_SKEW_MS = 5 * 60 * 1000;

const enc = new TextEncoder();

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** The hex `v0=` signature of `body` at `timestamp` (tests sign with it too). */
export async function slackSignature(
  secret: string,
  timestamp: string,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    enc.encode(`v0:${timestamp}:${body}`),
  );
  return (
    'v0=' +
    [...new Uint8Array(mac)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
  );
}

/**
 * True when the headers sign `body` with `secret` and the timestamp is
 * fresh. The MAC is checked with `crypto.subtle.verify` (constant-time).
 */
export async function verifySlackSignature(
  secret: string,
  headers: Headers,
  body: string,
  nowMs: number,
): Promise<boolean> {
  const ts = headers.get('x-slack-request-timestamp') ?? '';
  const sig = headers.get('x-slack-signature') ?? '';
  if (!/^\d{1,12}$/.test(ts)) return false;
  if (Math.abs(nowMs - Number(ts) * 1000) > MAX_SKEW_MS) return false;
  if (!sig.startsWith('v0=')) return false;
  const mac = hexToBytes(sig.slice(3));
  if (!mac || mac.length !== 32) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify('HMAC', key, mac, enc.encode(`v0:${ts}:${body}`));
}
