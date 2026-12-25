/**
 * Automation's secrets at rest and its signed tokens (docs/automation.md
 * "Storage"), all keyed from `AUTOMATION_KEY_WRAP`:
 *
 * ```text
 * seal:   provider secrets ─▶ AES-256-GCM, key HKDF(wrap, "…-secret-v1"),
 *         AAD = provider ‖ account  ─▶ "v1.<iv>.<ciphertext>"
 * device: automation device key ─▶ AES-256-GCM, key HKDF(wrap, "…-device-key-v1"),
 *         AAD = org ‖ user ‖ public key
 * token:  JSON payload + exp ─▶ HMAC-SHA-256, key HKDF(wrap, "…-<purpose>-v1")
 *         ─▶ "<payload b64url>.<mac b64url>"  (connect state, link token)
 * ```
 */
import { b64, unb64 } from '../fleet/wire';

const enc = new TextEncoder();

/** The shortest `AUTOMATION_KEY_WRAP` accepted. */
export const MIN_SECRET_CHARS = 32;

async function hkdf(
  secret: string,
  info: string,
  alg: { name: 'AES-GCM'; length: number } | { name: 'HMAC'; hash: string },
  usages: ('encrypt' | 'decrypt' | 'sign' | 'verify')[],
): Promise<CryptoKey> {
  if (secret.length < MIN_SECRET_CHARS) {
    throw new Error('AUTOMATION_KEY_WRAP is too short');
  }
  const base = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: enc.encode(info),
    },
    base,
    alg,
    false,
    usages,
  );
}

const aesKey = (secret: string, info: string) =>
  hkdf(secret, info, { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']);

async function encrypt(
  key: CryptoKey,
  aad: string,
  plain: Uint8Array,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
    key,
    plain,
  );
  return `v1.${b64(iv)}.${b64(new Uint8Array(sealed))}`;
}

async function decrypt(
  key: CryptoKey,
  aad: string,
  sealed: string,
): Promise<Uint8Array> {
  const [v, iv, data] = sealed.split('.');
  const ivBytes = unb64(iv ?? '');
  const dataBytes = unb64(data ?? '');
  if (v !== 'v1' || !ivBytes || !dataBytes) throw new Error('not sealed');
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ivBytes, additionalData: enc.encode(aad) },
      key,
      dataBytes,
    ),
  );
}

const SECRET_INFO = 'theodore-automation-secret-v1';
const DEVICE_INFO = 'theodore-automation-device-key-v1';

/** A connection's provider secrets, bound to (provider, account). */
export async function sealSecret(
  wrap: string,
  bound: { provider: string; account: string },
  secret: Record<string, string>,
): Promise<string> {
  return encrypt(
    await aesKey(wrap, SECRET_INFO),
    `${bound.provider}\0${bound.account}`,
    enc.encode(JSON.stringify(secret)),
  );
}

/** The secrets back; throws if they don't open for this (provider, account). */
export async function openSecret(
  wrap: string,
  bound: { provider: string; account: string },
  sealed: string,
): Promise<Record<string, string>> {
  const plain = await decrypt(
    await aesKey(wrap, SECRET_INFO),
    `${bound.provider}\0${bound.account}`,
    sealed,
  );
  const v = JSON.parse(new TextDecoder().decode(plain)) as unknown;
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new Error('not a secret map');
  }
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (typeof x === 'string') out[k] = x;
  }
  return out;
}

/** The automation device's PKCS#8 key, bound to org, user, public key. */
export async function wrapDeviceKey(
  wrap: string,
  bound: { org: string; user: string; publicKey: string },
  pkcs8: Uint8Array,
): Promise<string> {
  return encrypt(
    await aesKey(wrap, DEVICE_INFO),
    `${bound.org}\0${bound.user}\0${bound.publicKey}`,
    pkcs8,
  );
}

/** Its signing key back; throws if it doesn't open for this row. */
export async function unwrapDeviceKey(
  wrap: string,
  bound: { org: string; user: string; publicKey: string },
  wrapped: string,
): Promise<CryptoKey> {
  const pkcs8 = await decrypt(
    await aesKey(wrap, DEVICE_INFO),
    `${bound.org}\0${bound.user}\0${bound.publicKey}`,
    wrapped,
  );
  return crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, [
    'sign',
  ]);
}

const b64url = (bytes: Uint8Array) =>
  b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function unb64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return unb64(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
}

const hmacKey = (wrap: string, purpose: string) =>
  hkdf(
    wrap,
    `theodore-automation-${purpose}-v1`,
    { name: 'HMAC', hash: 'SHA-256' },
    ['sign', 'verify'],
  );

/** What a signed token holds besides its own expiry. */
export type TokenPayload = Record<string, string>;

/** `payload` signed for `purpose`, valid until `expMs`. */
export async function signToken(
  wrap: string,
  purpose: string,
  payload: TokenPayload,
  expMs: number,
): Promise<string> {
  const body = enc.encode(JSON.stringify({ ...payload, exp: expMs }));
  const mac = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(wrap, purpose),
    body,
  );
  return `${b64url(body)}.${b64url(new Uint8Array(mac))}`;
}

/** The payload if `token` was signed for `purpose` and is unexpired; else null. */
export async function verifyToken(
  wrap: string,
  purpose: string,
  token: string,
  nowMs: number,
): Promise<TokenPayload | null> {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const [p, m, extra] = token.split('.');
  if (extra !== undefined || !p || !m) return null;
  const body = unb64url(p);
  const mac = unb64url(m);
  if (!body || !mac) return null;
  // `verify` compares in constant time.
  const ok = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(wrap, purpose),
    mac,
    body,
  );
  if (!ok) return null;
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.exp !== 'number' || o.exp <= nowMs) return null;
  const out: TokenPayload = {};
  for (const [k, x] of Object.entries(o)) {
    if (k !== 'exp' && typeof x === 'string') out[k] = x;
  }
  return out;
}
