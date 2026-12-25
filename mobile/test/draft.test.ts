import { describe, expect, it } from 'vitest';
import { TAGS } from '../src/fleet/crypto';
import {
  DraftError,
  MAX_DRAFT_TEXT_BYTES,
  contentAad,
  draftKeyOk,
  draftNewer,
  localDraftKey,
  openDraft,
  sealDraft,
  sealDraftWith,
  validateDraftBody,
} from '../src/fleet/draft';
import type { SignedEnvelope } from '../src/gen/fleet';
import vectors from '../src/gen/fleet-vectors.json';
import { fromBase64 } from '../src/keys/base64';
import { seedKey } from '../src/keys/ed25519';

const V = vectors.drafts;
const writerSeed = fromBase64(V.writer.seed_b64)!;
const readerSeed = fromBase64(V.reader.seed_b64)!;
const writer = seedKey(writerSeed);
const reader = seedKey(readerSeed);
const params = {
  contentKey: fromBase64(V.content_key_b64)!,
  ephSk: fromBase64(V.eph_secret_b64)!,
  nonce: fromBase64(V.nonce_b64)!,
};
const recipients = [
  { deviceId: V.writer.device_id, publicKey: V.writer.public_key },
  { deviceId: V.reader.device_id, publicKey: V.reader.public_key },
];
const hex = (b: Uint8Array) =>
  [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

const expectKind = (f: () => unknown, kind: DraftError['kind']) => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(DraftError);
    expect((e as DraftError).kind).toBe(kind);
    return;
  }
  throw new Error('did not throw');
};

describe('draft crypto against the Rust vectors', () => {
  it('uses the Rust tag and keys', () => {
    expect(TAGS.draft).toBe('theodore-fleet-draft-v3\0');
    expect(writer.publicKey).toBe(V.writer.public_key);
    expect(reader.publicKey).toBe(V.reader.public_key);
    expect(hex(contentAad(V.space, V.writer.device_id, V.updated_ms))).toBe(
      V.content_aad_hex,
    );
  });

  it('seals the vector inputs to the vector envelope, byte for byte', async () => {
    const env = await sealDraftWith(
      params,
      writer,
      V.space,
      V.writer.device_id,
      V.updated_ms,
      { text: V.text },
      recipients,
    );
    expect(env).toEqual(V.envelope);
  });

  it('seals the clearing to the vector', async () => {
    const env = await sealDraftWith(
      params,
      writer,
      V.space,
      V.writer.device_id,
      V.updated_ms + 1,
      null,
      recipients,
    );
    expect(env).toEqual(V.cleared);
  });

  it('opens for the reader and for the writer', () => {
    const r = openDraft(
      V.envelope,
      V.writer.public_key,
      V.reader.device_id,
      reader.blobOpener,
    );
    expect(r.text).toBe(V.text);
    expect(r.body.space).toBe(V.space);
    expect(r.body.updated_ms).toBe(V.updated_ms);
    const w = openDraft(
      V.envelope,
      V.writer.public_key,
      V.writer.device_id,
      writerSeed,
    );
    expect(w.text).toBe(V.text);
  });

  it('opens the clearing to null', () => {
    const r = openDraft(
      V.cleared,
      V.writer.public_key,
      V.reader.device_id,
      reader.blobOpener,
    );
    expect(r.text).toBeNull();
    expect(r.body.updated_ms).toBe(V.updated_ms + 1);
  });

  it('refuses a tampered body, another signer, a non-recipient', () => {
    const body = V.envelope.body.replace(
      String(V.updated_ms),
      String(V.updated_ms + 5),
    );
    expectKind(
      () =>
        openDraft(
          { ...V.envelope, body },
          V.writer.public_key,
          V.reader.device_id,
          readerSeed,
        ),
      'signature',
    );
    expectKind(
      () =>
        openDraft(
          V.envelope,
          V.reader.public_key,
          V.reader.device_id,
          readerSeed,
        ),
      'signature',
    );
    expectKind(
      () =>
        openDraft(
          V.envelope,
          V.writer.public_key,
          'dev_someone-else',
          readerSeed,
        ),
      'not_for_me',
    );
    // Named, but another device's secret: the wrapped key doesn't open.
    expectKind(
      () =>
        openDraft(
          V.envelope,
          V.writer.public_key,
          V.reader.device_id,
          new Uint8Array(32).fill(5),
        ),
      'tamper',
    );
    // No X25519 key here (a WebCrypto key on web).
    expectKind(
      () =>
        openDraft(V.envelope, V.writer.public_key, V.reader.device_id, null),
      'not_for_me',
    );
  });

  it('refuses a body moved to another space (re-signed: the AAD binds it)', async () => {
    const parsed = JSON.parse(V.envelope.body) as Record<string, unknown>;
    parsed.space = 'rs_other';
    const text = JSON.stringify(parsed);
    const { domainMessage } = await import('../src/fleet/crypto');
    const { utf8 } = await import('../src/keys/base64');
    const moved: SignedEnvelope = {
      device_id: V.writer.device_id,
      body: text,
      signature: await writer.sign(domainMessage('draft', utf8(text))),
    };
    expectKind(
      () =>
        openDraft(moved, V.writer.public_key, V.reader.device_id, readerSeed),
      'tamper',
    );
  });

  it('round-trips random seals and bounds the text', async () => {
    const env = await sealDraft(
      writer,
      'dev_x/abc',
      'dev_w',
      5,
      {
        text: 'hi',
      },
      recipients.map((r, i) => ({ ...r, deviceId: `d${i}` })),
    );
    expect(openDraft(env, writer.publicKey, 'd1', readerSeed).text).toBe('hi');
    await expect(
      sealDraft(
        writer,
        V.space,
        'dev_w',
        5,
        { text: 'x'.repeat(MAX_DRAFT_TEXT_BYTES + 1) },
        recipients,
      ),
    ).rejects.toMatchObject({ kind: 'too_large' });
    await expect(
      sealDraft(writer, V.space, 'dev_w', 5, { text: 'a' }, [
        { deviceId: 'x', publicKey: 'not a key' },
      ]),
    ).rejects.toMatchObject({ kind: 'no_recipient' });
  });

  it('checks keys, order and shape', () => {
    expect(draftKeyOk('rs_abc')).toBe(true);
    expect(draftKeyOk(localDraftKey('dev_1', 'a.b-c:d'))).toBe(true);
    expect(draftKeyOk('')).toBe(false);
    expect(draftKeyOk('a b')).toBe(false);
    expect(draftKeyOk('#home')).toBe(false);
    expect(draftKeyOk('x'.repeat(161))).toBe(false);
    expect(draftNewer(2, 'a', 1, 'z')).toBe(true);
    expect(draftNewer(1, 'b', 1, 'a')).toBe(true);
    expect(draftNewer(1, 'a', 1, 'a')).toBe(false);
    expect(draftNewer(1, 'z', 2, 'a')).toBe(false);
    expect(validateDraftBody(JSON.parse(V.envelope.body))).toBeNull();
    expect(
      validateDraftBody({ space: 'rs_a', device_id: 'd', updated_ms: 0 }),
    ).toMatchObject({ kind: 'invalid' });
  });
});
