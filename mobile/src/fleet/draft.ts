/**
 * Composer drafts across a user's devices (protocol 14, docs/fleet.md
 * "Drafts"), byte for byte as `crates/fleet-protocol/src/draft.rs` (checked
 * against `fleet-vectors.json` `drafts` in the tests).
 *
 * ```text
 * "theodore-draft-v1"
 * writer     K random (32), nonce random (24), eph_sk random (32) ─▶ eph_pk
 * content    ciphertext = XChaCha20-Poly1305(K, nonce,
 *                           aad = space ‖ 0x00 ‖ device_id ‖ 0x00 ‖ u64be(updated_ms),
 *                           JSON{text})
 * recipient  x25519_pk = birational(ed25519 pk)   (every device the writer pins, and itself)
 *            kek = HKDF-SHA256(X25519(eph_sk, x25519_pk), salt = eph_pk ‖ x25519_pk,
 *                              info = "theodore-draft-v1")
 *            wrapped = XChaCha20-Poly1305(kek, nonce = 0²⁴, aad = "theodore-draft-key", K)
 * record     DraftBody{space, device_id, updated_ms, sealed | null} signed by the
 *            writer (Domain::Draft); `sealed: null` clears the draft
 * ```
 *
 * Opening needs this device's X25519 secret: the key's `BlobOpener`
 * (`src/keys/types.ts`), never the seed. A WebCrypto key (web) has none:
 * that device seals drafts for the others but can't read theirs.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type {
  DraftBody,
  DraftContent,
  DraftKeyWrap,
  SealedDraft,
  SignedEnvelope,
} from '../gen/fleet';
import { concat, fromBase64, toBase64, utf8 } from '../keys/base64';
import { verifySignature } from '../keys/ed25519';
import type { BlobOpener, DeviceKey } from '../keys/types';
import { openerFromSeed, x25519PublicFromEd25519 } from './blob';
import { domainMessage } from './crypto';
import { randomBytes } from './random';

/** The HKDF info and the scheme's name. */
export const DRAFT_INFO = 'theodore-draft-v1';
/** The AAD of every wrapped content key. */
export const DRAFT_KEY_AAD = 'theodore-draft-key';
/** A draft's text, at most (UTF-8 bytes); a longer one stays on its device. */
export const MAX_DRAFT_TEXT_BYTES = 16 * 1024;
/** The JSON of a `DraftContent`, at most. */
export const MAX_DRAFT_CONTENT_BYTES = 24 * 1024;
/** Devices one draft is sealed for, at most. */
export const MAX_DRAFT_RECIPIENTS = 20;
/** A signed record's JSON, at most (the cloud refuses a larger one). */
export const MAX_DRAFT_ENVELOPE_BYTES = 48 * 1024;
/** A draft key, at most. */
export const MAX_DRAFT_KEY_CHARS = 160;
/** A draft (or its clearing) not written for this long is dropped. */
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Records in one `drafts` frame, at most. */
export const MAX_DRAFTS_PER_FRAME = 4;

const TAG_BYTES = 16;

/** Why a draft couldn't be sealed or opened (Rust's `DraftError`). */
export class DraftError extends Error {
  constructor(
    readonly kind:
      | 'invalid'
      | 'too_large'
      | 'no_recipient'
      | 'not_for_me'
      | 'tamper'
      | 'signature',
    message: string,
  ) {
    super(message);
    this.name = 'DraftError';
  }
}

/** 1 to MAX_DRAFT_KEY_CHARS of `[A-Za-z0-9_.:/-]`. */
export const draftKeyOk = (s: unknown): s is string =>
  typeof s === 'string' &&
  s.length >= 1 &&
  s.length <= MAX_DRAFT_KEY_CHARS &&
  /^[A-Za-z0-9_.:/-]+$/.test(s);

/** The draft key of a space that has no fleet id: `<host>/<local id>`. */
export const localDraftKey = (hostDevice: string, localSpace: string): string =>
  `${hostDevice}/${localSpace}`;

/** Last writer wins: `a` is newer than `b` when its `updated_ms` is later,
 *  or equal with a greater device id (compared as Rust compares strings:
 *  by bytes; ids are ASCII). */
export function draftNewer(
  aMs: number,
  aDevice: string,
  bMs: number,
  bDevice: string,
): boolean {
  if (aMs !== bMs) return aMs > bMs;
  return aDevice > bDevice;
}

/** u64 big-endian of a safe integer. */
function u64be(n: number): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(n / 2 ** 32));
  view.setUint32(4, n >>> 0);
  return out;
}

/** `space ‖ 0 ‖ device_id ‖ 0 ‖ u64be(updated_ms)`. */
export function contentAad(
  space: string,
  deviceId: string,
  updatedMs: number,
): Uint8Array {
  return concat(
    concat(concat(utf8(space), new Uint8Array([0])), utf8(deviceId)),
    concat(new Uint8Array([0]), u64be(updatedMs)),
  );
}

/** `HKDF-SHA256(ikm = shared, salt = eph_pk ‖ recipient, info)`. */
export function draftKek(
  shared: Uint8Array,
  ephPk: Uint8Array,
  recipientXPk: Uint8Array,
): Uint8Array {
  return hkdf(
    sha256,
    shared,
    concat(ephPk, recipientXPk),
    utf8(DRAFT_INFO),
    32,
  );
}

/** What `sealDraft` draws at random; fixed for the test vectors. */
export interface DraftParams {
  contentKey: Uint8Array;
  /** Clamped on use (X25519 does), so any 32 bytes do. */
  ephSk: Uint8Array;
  nonce: Uint8Array;
}

export const randomDraftParams = (
  random: (n: number) => Uint8Array = randomBytes,
): DraftParams => ({
  contentKey: random(32),
  ephSk: random(32),
  nonce: random(24),
});

/** A recipient: its device id and its ed25519 public key (base64, as pinned). */
export interface DraftRecipient {
  deviceId: string;
  publicKey: string;
}

/** The body's JSON text in Rust's field order (what serde writes). */
export function draftBodyText(body: DraftBody): string {
  const s = body.sealed ?? null;
  return JSON.stringify({
    space: body.space,
    device_id: body.device_id,
    updated_ms: body.updated_ms,
    sealed: s
      ? {
          eph_pk: s.eph_pk,
          nonce: s.nonce,
          ciphertext: s.ciphertext,
          keys: s.keys.map((k) => ({
            device_id: k.device_id,
            wrapped: k.wrapped,
          })),
        }
      : null,
  });
}

/** The JSON length (bytes) of a signed record, as the cloud measures it. */
export const envelopeLen = (env: SignedEnvelope): number =>
  utf8(
    JSON.stringify({
      device_id: env.device_id,
      body: env.body,
      signature: env.signature,
    }),
  ).length;

function sealContent(
  params: DraftParams,
  space: string,
  deviceId: string,
  updatedMs: number,
  content: DraftContent,
  recipients: readonly DraftRecipient[],
): SealedDraft {
  if (utf8(content.text).length > MAX_DRAFT_TEXT_BYTES)
    throw new DraftError('too_large', 'draft too large');
  const json = utf8(JSON.stringify({ text: content.text }));
  if (json.length > MAX_DRAFT_CONTENT_BYTES)
    throw new DraftError('too_large', 'draft too large');
  const ephPk = x25519.getPublicKey(params.ephSk);
  const keys: DraftKeyWrap[] = [];
  for (const r of recipients) {
    if (keys.some((k) => k.device_id === r.deviceId)) continue;
    const pk = fromBase64(r.publicKey);
    const x = pk && pk.length === 32 ? x25519PublicFromEd25519(pk) : null;
    if (!x) continue;
    const kek = draftKek(x25519.getSharedSecret(params.ephSk, x), ephPk, x);
    const wrapped = xchacha20poly1305(
      kek,
      new Uint8Array(24),
      utf8(DRAFT_KEY_AAD),
    ).encrypt(params.contentKey);
    keys.push({ device_id: r.deviceId, wrapped: toBase64(wrapped) });
    if (keys.length === MAX_DRAFT_RECIPIENTS) break;
  }
  if (!keys.length) throw new DraftError('no_recipient', 'no usable recipient');
  const ciphertext = xchacha20poly1305(
    params.contentKey,
    params.nonce,
    contentAad(space, deviceId, updatedMs),
  ).encrypt(json);
  return {
    eph_pk: toBase64(ephPk),
    nonce: toBase64(params.nonce),
    ciphertext: toBase64(ciphertext),
    keys,
  };
}

/** `sealDraft` with the random parts given. */
export async function sealDraftWith(
  params: DraftParams,
  key: Pick<DeviceKey, 'sign'>,
  space: string,
  deviceId: string,
  updatedMs: number,
  content: DraftContent | null,
  recipients: readonly DraftRecipient[],
): Promise<SignedEnvelope> {
  const body: DraftBody = {
    space,
    device_id: deviceId,
    updated_ms: updatedMs,
    sealed: content
      ? sealContent(params, space, deviceId, updatedMs, content, recipients)
      : null,
  };
  const bad = validateDraftBody(body);
  if (bad) throw bad;
  const text = draftBodyText(body);
  const env: SignedEnvelope = {
    device_id: deviceId,
    body: text,
    signature: await key.sign(domainMessage('draft', utf8(text))),
  };
  if (envelopeLen(env) > MAX_DRAFT_ENVELOPE_BYTES)
    throw new DraftError('too_large', 'draft too large');
  return env;
}

/**
 * A draft record signed by `key` as `deviceId`: `content` sealed for every
 * recipient (the writer's own should be one), or a clearing when `content`
 * is `null`. Recipients whose key isn't a curve point are skipped; a
 * repeated id counts once.
 */
export function sealDraft(
  key: Pick<DeviceKey, 'sign'>,
  space: string,
  deviceId: string,
  updatedMs: number,
  content: DraftContent | null,
  recipients: readonly DraftRecipient[],
  params: DraftParams = randomDraftParams(),
): Promise<SignedEnvelope> {
  return sealDraftWith(
    params,
    key,
    space,
    deviceId,
    updatedMs,
    content,
    recipients,
  );
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const b64Len = (v: unknown): number | null =>
  typeof v === 'string' ? (fromBase64(v)?.length ?? null) : null;
const deviceIdOk = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= 64;

/**
 * Rust's `DraftBody::validate`, plus the shape JSON could break: the key,
 * the writer's id, a non-zero time, and the sealed part's shape. `null`
 * when it holds.
 */
export function validateDraftBody(b: unknown): DraftError | null {
  const invalid = (what: string) =>
    new DraftError('invalid', `invalid draft: ${what}`);
  if (!isObj(b)) return invalid('body');
  if (!draftKeyOk(b.space)) return invalid('space');
  if (!deviceIdOk(b.device_id)) return invalid('device_id');
  if (
    typeof b.updated_ms !== 'number' ||
    !Number.isSafeInteger(b.updated_ms) ||
    b.updated_ms <= 0
  )
    return invalid('updated_ms');
  const s = b.sealed;
  if (s === null || s === undefined) return null;
  if (!isObj(s)) return invalid('sealed');
  if (b64Len(s.eph_pk) !== 32) return invalid('eph_pk');
  if (b64Len(s.nonce) !== 24) return invalid('nonce');
  const ct = b64Len(s.ciphertext);
  if (ct === null) return invalid('ciphertext');
  if (ct < TAG_BYTES || ct > MAX_DRAFT_CONTENT_BYTES + TAG_BYTES)
    return new DraftError('too_large', 'draft too large');
  if (
    !Array.isArray(s.keys) ||
    s.keys.length === 0 ||
    s.keys.length > MAX_DRAFT_RECIPIENTS
  )
    return invalid('keys');
  const ids = new Set<string>();
  for (const k of s.keys as unknown[]) {
    if (!isObj(k) || !deviceIdOk(k.device_id) || ids.has(k.device_id))
      return invalid('keys');
    ids.add(k.device_id);
    if (b64Len(k.wrapped) !== 48) return invalid('wrapped');
  }
  return null;
}

/** An opened record: the body, and its text (`null`: a clearing). */
export interface OpenedDraft {
  body: DraftBody;
  text: string | null;
}

/**
 * Opens a record: the signature against `signerPk` (the writer's key as
 * pinned here, or this device's own), its bounds, then the content with
 * this device's X25519 secret (`own`: the key's opener, or a seed in
 * tests). A clearing opens to `text: null`. Throws `DraftError`.
 */
export function openDraft(
  env: SignedEnvelope,
  signerPk: string,
  ownDevice: string,
  own: BlobOpener | Uint8Array | null | undefined,
): OpenedDraft {
  if (
    !isObj(env) ||
    typeof env.body !== 'string' ||
    typeof env.signature !== 'string' ||
    typeof env.device_id !== 'string'
  )
    throw new DraftError('invalid', 'invalid draft: envelope');
  if (envelopeLen(env) > MAX_DRAFT_ENVELOPE_BYTES)
    throw new DraftError('too_large', 'draft too large');
  if (
    !verifySignature(
      signerPk,
      domainMessage('draft', utf8(env.body)),
      env.signature,
    )
  )
    throw new DraftError('signature', 'bad signature');
  let parsed: unknown;
  try {
    parsed = JSON.parse(env.body);
  } catch {
    throw new DraftError('invalid', 'invalid draft: body');
  }
  const bad = validateDraftBody(parsed);
  if (bad) throw bad;
  const body = parsed as DraftBody;
  if (body.device_id !== env.device_id)
    throw new DraftError('signature', 'signer mismatch');
  const sealed = body.sealed ?? null;
  if (!sealed) return { body: { ...body, sealed: null }, text: null };
  const wrap = sealed.keys.find((k) => k.device_id === ownDevice);
  if (!wrap) throw new DraftError('not_for_me', 'not sealed for this device');
  if (!own) throw new DraftError('not_for_me', 'this device has no X25519 key');
  const opener = own instanceof Uint8Array ? openerFromSeed(own) : own;
  const ephPk = fromBase64(sealed.eph_pk)!;
  const nonce = fromBase64(sealed.nonce)!;
  const kek = draftKek(
    opener.sharedSecret(ephPk),
    ephPk,
    opener.x25519PublicKey,
  );
  let contentKey: Uint8Array;
  let json: Uint8Array;
  try {
    contentKey = xchacha20poly1305(
      kek,
      new Uint8Array(24),
      utf8(DRAFT_KEY_AAD),
    ).decrypt(fromBase64(wrap.wrapped)!);
    if (contentKey.length !== 32) throw new Error('key length');
    json = xchacha20poly1305(
      contentKey,
      nonce,
      contentAad(body.space, body.device_id, body.updated_ms),
    ).decrypt(fromBase64(sealed.ciphertext)!);
  } catch {
    throw new DraftError('tamper', "draft doesn't open");
  }
  if (json.length > MAX_DRAFT_CONTENT_BYTES)
    throw new DraftError('too_large', 'draft too large');
  let content: unknown;
  try {
    content = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(json),
    );
  } catch {
    throw new DraftError('invalid', 'invalid draft: content');
  }
  if (!isObj(content) || typeof content.text !== 'string')
    throw new DraftError('invalid', 'invalid draft: content');
  if (utf8(content.text).length > MAX_DRAFT_TEXT_BYTES)
    throw new DraftError('too_large', 'draft too large');
  return { body, text: content.text };
}
