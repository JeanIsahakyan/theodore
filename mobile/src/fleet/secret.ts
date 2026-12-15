/**
 * A secret value from this phone to the host that stores it, byte for byte
 * as `crates/fleet-protocol/src/secret.rs` (docs/fleet.md "Secrets";
 * checked against `fleet-vectors.json` `secrets`). Sealed for the host's
 * pinned device key and carried inside the signed `answer_secret` request:
 * the cloud relays ciphertext only.
 *
 * ```text
 * "theodore-secret-v1"
 * key   = HKDF-SHA256(X25519(eph_sk, host x25519_pk), salt = eph_pk ‖ x25519_pk, info, 32)
 * plain = u16be(len) ‖ utf8 value ‖ zeros, to a multiple of 256 bytes
 * XChaCha20-Poly1305(key, nonce 24 random, aad = info ‖ 0 ‖ space ‖ 0 ‖ ask_id)
 * ```
 *
 * The value is never stored or logged here: it lives in the caller's
 * state until sealed.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { SealedSecret } from '../gen/fleet';
import { concat, fromBase64, toBase64, utf8 } from '../keys/base64';
import type { BlobOpener } from '../keys/types';
import { openerFromSeed, x25519PublicFromEd25519 } from './blob';
import { randomBytes } from './random';

export const SECRET_INFO = 'theodore-secret-v1';
export const SECRET_NONCE_BYTES = 24;
/** The longest value, as the host's keychain takes it. */
export const MAX_SECRET_BYTES = 16 * 1024;
export const PAD_BYTES = 256;

export class SecretError extends Error {
  constructor(
    readonly kind:
      'empty' | 'too_long' | 'bad_recipient_key' | 'malformed' | 'tamper',
    message: string,
  ) {
    super(message);
    this.name = 'SecretError';
  }
}

const aad = (space: string, askId: string): Uint8Array =>
  utf8(`${SECRET_INFO}\0${space}\0${askId}`);

const derive = (shared: Uint8Array, ephPk: Uint8Array, recipient: Uint8Array) =>
  hkdf(sha256, shared, concat(ephPk, recipient), utf8(SECRET_INFO), 32);

function pad(value: Uint8Array): Uint8Array {
  const total = Math.ceil((value.length + 2) / PAD_BYTES) * PAD_BYTES;
  const p = new Uint8Array(total);
  new DataView(p.buffer).setUint16(0, value.length);
  p.set(value, 2);
  return p;
}

/** What `sealSecret` draws at random; fixed for the test vectors. */
export interface SecretParams {
  ephSk: Uint8Array;
  nonce: Uint8Array;
}

/**
 * Encrypts `value` for the device whose ed25519 public key (base64, as
 * pinned) is `hostEd25519Pk`, bound to `space` and `askId`.
 */
export function sealSecret(
  hostEd25519Pk: string,
  space: string,
  askId: string,
  value: string,
  rng: (n: number) => Uint8Array = randomBytes,
  params: SecretParams = {
    ephSk: rng(32),
    nonce: rng(SECRET_NONCE_BYTES),
  },
): SealedSecret {
  const bytes = utf8(value);
  if (bytes.length === 0) throw new SecretError('empty', 'the value is empty');
  if (bytes.length > MAX_SECRET_BYTES)
    throw new SecretError('too_long', 'the value is too long');
  const pk = fromBase64(hostEd25519Pk);
  const recipient = pk ? x25519PublicFromEd25519(pk) : null;
  if (!recipient)
    throw new SecretError('bad_recipient_key', 'recipient key unusable');
  const ephPk = x25519.getPublicKey(params.ephSk);
  const key = derive(
    x25519.getSharedSecret(params.ephSk, recipient),
    ephPk,
    recipient,
  );
  const ct = xchacha20poly1305(key, params.nonce, aad(space, askId)).encrypt(
    pad(bytes),
  );
  return {
    eph_pk: toBase64(ephPk),
    nonce: toBase64(params.nonce),
    ciphertext: toBase64(ct),
  };
}

/** Opens a secret sealed for this device (tests; the host is Rust). */
export function openSecret(
  own: BlobOpener | Uint8Array,
  space: string,
  askId: string,
  sealed: SealedSecret,
): string {
  const opener = own instanceof Uint8Array ? openerFromSeed(own) : own;
  const ephPk = fromBase64(sealed.eph_pk);
  const nonce = fromBase64(sealed.nonce);
  const ct = fromBase64(sealed.ciphertext);
  if (
    !ephPk ||
    ephPk.length !== 32 ||
    !nonce ||
    nonce.length !== SECRET_NONCE_BYTES ||
    !ct ||
    ct.length < 16 + PAD_BYTES
  )
    throw new SecretError('malformed', 'malformed sealed secret');
  const key = derive(opener.sharedSecret(ephPk), ephPk, opener.x25519PublicKey);
  let plain: Uint8Array;
  try {
    plain = xchacha20poly1305(key, nonce, aad(space, askId)).decrypt(ct);
  } catch {
    throw new SecretError('tamper', "the sealed secret doesn't open");
  }
  const len = new DataView(plain.buffer, plain.byteOffset).getUint16(0);
  if (len === 0 || len > MAX_SECRET_BYTES || 2 + len > plain.length)
    throw new SecretError('malformed', 'malformed sealed secret');
  return new TextDecoder().decode(plain.subarray(2, 2 + len));
}
