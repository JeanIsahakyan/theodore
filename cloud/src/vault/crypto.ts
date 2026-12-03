/**
 * The vault's envelope encryption (docs/cloud-spaces.md "Agent tokens: the
 * vault", docs/cloud.md "Vault"). WebCrypto only.
 *
 * ```text
 * seal:  DEK  = 32 random bytes
 *        value_ct = AES-256-GCM(DEK, iv1, aad = "theodore-vault-v1" 00 user 00 agent 00 kind)
 *        KEK  = HKDF-SHA256(ikm = CLOUD_SECRETS_KEK bytes, salt = user, info = "theodore-vault-kek-v1")
 *        dek_ct = AES-256-GCM(KEK, iv2, aad = "theodore-vault-dek-v1" 00 user 00 agent)
 *        kek_v = 1
 * open:  KEK ─▶ DEK ─▶ value; any bit of user, agent, kind or key wrong ─▶ throws
 * ```
 *
 * `00` is a zero byte. Every field is stored base64; the row (`SealedValue`)
 * holds no plaintext and no key.
 */
import { CloudError } from '../errors';
import { b64, unb64 } from '../fleet/wire';

/** The only KEK version so far; a rotation adds one and reads both. */
export const KEK_VERSION = 1;

/** The shortest `CLOUD_SECRETS_KEK` (its UTF-8 bytes) the vault accepts. */
export const MIN_KEK_BYTES = 32;

const VALUE_AAD = 'theodore-vault-v1';
const DEK_AAD = 'theodore-vault-dek-v1';
const KEK_INFO = 'theodore-vault-kek-v1';

const enc = new TextEncoder();
const dec = new TextDecoder();

/** What is stored for one secret: ciphertexts and ivs, base64. */
export interface SealedValue {
  value_ct: string;
  iv1: string;
  dek_ct: string;
  iv2: string;
  kek_v: number;
}

const aad = (...parts: string[]) => enc.encode(parts.join('\0'));

/** The secret's bytes, or `cloud.config` when it is missing or too short. */
export function kekBytes(secret: string | undefined): Uint8Array {
  const bytes = enc.encode(secret ?? '');
  if (bytes.byteLength < MIN_KEK_BYTES) {
    throw new CloudError(
      500,
      'cloud.config',
      'CLOUD_SECRETS_KEK is missing or too short',
    );
  }
  return bytes;
}

/** The user's KEK: HKDF-SHA256 of the Worker secret, salted with the user id. */
async function userKek(secret: string, user: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    'raw',
    kekBytes(secret),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: enc.encode(user),
      info: enc.encode(KEK_INFO),
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

const iv = () => crypto.getRandomValues(new Uint8Array(12));

export async function sealValue(
  secret: string,
  user: string,
  agent: string,
  kind: string,
  value: string,
): Promise<SealedValue> {
  const kek = await userKek(secret, user);
  const dekBytes = crypto.getRandomValues(new Uint8Array(32));
  const dek = await crypto.subtle.importKey(
    'raw',
    dekBytes,
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  );
  const iv1 = iv();
  const iv2 = iv();
  const valueCt = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: iv1,
      additionalData: aad(VALUE_AAD, user, agent, kind),
    },
    dek,
    enc.encode(value),
  );
  const dekCt = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv2, additionalData: aad(DEK_AAD, user, agent) },
    kek,
    dekBytes,
  );
  dekBytes.fill(0);
  return {
    value_ct: b64(new Uint8Array(valueCt)),
    iv1: b64(iv1),
    dek_ct: b64(new Uint8Array(dekCt)),
    iv2: b64(iv2),
    kek_v: KEK_VERSION,
  };
}

/** The value back; throws if anything it is bound to differs. */
export async function openValue(
  secret: string,
  user: string,
  agent: string,
  kind: string,
  row: SealedValue,
): Promise<string> {
  if (row.kek_v !== KEK_VERSION) throw new Error('unknown vault key version');
  const parts = [row.value_ct, row.iv1, row.dek_ct, row.iv2].map(unb64);
  const [valueCt, iv1, dekCt, iv2] = parts;
  if (!valueCt || !iv1 || !dekCt || !iv2) throw new Error('bad vault record');
  const kek = await userKek(secret, user);
  const dekBytes = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv2, additionalData: aad(DEK_AAD, user, agent) },
    kek,
    dekCt,
  );
  const dek = await crypto.subtle.importKey(
    'raw',
    dekBytes,
    { name: 'AES-GCM' },
    false,
    ['decrypt'],
  );
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: iv1,
      additionalData: aad(VALUE_AAD, user, agent, kind),
    },
    dek,
    valueCt,
  );
  return dec.decode(plain);
}
