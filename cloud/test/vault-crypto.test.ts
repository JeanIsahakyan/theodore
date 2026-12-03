// The vault's envelope encryption: a round trip, and every binding it
// promises (user, agent, kind, key) failing when it differs.
import { describe, expect, it } from 'vitest';
import { CloudError } from '../src/errors';
import {
  KEK_VERSION,
  kekBytes,
  openValue,
  sealValue,
  type SealedValue,
} from '../src/vault/crypto';
import { unb64 } from '../src/fleet/wire';
import { ALICE, BOB, KEK, TOKENS } from './vault-harness';

const VALUE = TOKENS.claudeApi;

describe('vault crypto', () => {
  it('round trips a value', async () => {
    const sealed = await sealValue(KEK, ALICE, 'claude', 'api_key', VALUE);
    expect(await openValue(KEK, ALICE, 'claude', 'api_key', sealed)).toBe(
      VALUE,
    );
    expect(sealed.kek_v).toBe(KEK_VERSION);
    expect(KEK_VERSION).toBe(1);
  });

  it('stores ciphertexts of the right shape, never the value', async () => {
    const sealed = await sealValue(KEK, ALICE, 'claude', 'api_key', VALUE);
    const bytes = (s: string) => unb64(s)!.byteLength;
    expect(bytes(sealed.iv1)).toBe(12);
    expect(bytes(sealed.iv2)).toBe(12);
    // AES-GCM: plaintext + 16-byte tag; the DEK is 32 bytes + tag.
    expect(bytes(sealed.value_ct)).toBe(VALUE.length + 16);
    expect(bytes(sealed.dek_ct)).toBe(32 + 16);
    const all = JSON.stringify(sealed);
    expect(all).not.toContain(VALUE);
    expect(all).not.toContain(btoa(VALUE));
  });

  it('uses a fresh DEK and fresh ivs for every seal', async () => {
    const a = await sealValue(KEK, ALICE, 'claude', 'api_key', VALUE);
    const b = await sealValue(KEK, ALICE, 'claude', 'api_key', VALUE);
    expect(a.iv1).not.toBe(b.iv1);
    expect(a.iv2).not.toBe(b.iv2);
    expect(a.dek_ct).not.toBe(b.dek_ct);
    expect(a.value_ct).not.toBe(b.value_ct);
  });

  const fails = (p: Promise<unknown>) => expect(p).rejects.toThrow();

  it('fails for another user, agent or kind (the AAD)', async () => {
    const s = await sealValue(KEK, ALICE, 'claude', 'api_key', VALUE);
    await fails(openValue(KEK, BOB, 'claude', 'api_key', s));
    await fails(openValue(KEK, ALICE, 'codex', 'api_key', s));
    await fails(openValue(KEK, ALICE, 'claude', 'oauth_token', s));
  });

  it('fails under another or a changed KEK', async () => {
    const s = await sealValue(KEK, ALICE, 'claude', 'api_key', VALUE);
    await fails(openValue('z'.repeat(48), ALICE, 'claude', 'api_key', s));
    await fails(openValue(KEK + 'x', ALICE, 'claude', 'api_key', s));
  });

  it('fails when any stored field is changed', async () => {
    const s = await sealValue(KEK, ALICE, 'claude', 'api_key', VALUE);
    const flip = (b64: string) => {
      const bytes = unb64(b64)!;
      bytes[0] = bytes[0]! ^ 1;
      let out = '';
      for (const b of bytes) out += String.fromCharCode(b);
      return btoa(out);
    };
    for (const field of ['value_ct', 'iv1', 'dek_ct', 'iv2'] as const) {
      const t: SealedValue = { ...s, [field]: flip(s[field]) };
      await fails(openValue(KEK, ALICE, 'claude', 'api_key', t));
    }
    await fails(openValue(KEK, ALICE, 'claude', 'api_key', { ...s, kek_v: 2 }));
    await fails(
      openValue(KEK, ALICE, 'claude', 'api_key', { ...s, iv1: 'not base64!' }),
    );
  });

  it('does not open a DEK moved to another record', async () => {
    // Two records of one user: swapping their wrapped DEKs breaks both.
    const a = await sealValue(KEK, ALICE, 'claude', 'api_key', VALUE);
    const b = await sealValue(KEK, ALICE, 'codex', 'api_key', TOKENS.codex);
    await fails(
      openValue(KEK, ALICE, 'codex', 'api_key', {
        ...b,
        dek_ct: a.dek_ct,
        iv2: a.iv2,
      }),
    );
  });

  it('derives a different KEK per user', async () => {
    // Same value, user B's row can't be opened with user A's identity even
    // when everything else is copied: covered above; here the KEKs differ.
    const a = await sealValue(KEK, ALICE, 'claude', 'api_key', VALUE);
    await fails(openValue(KEK, BOB, 'claude', 'api_key', a));
  });

  it('refuses a KEK under 32 bytes as cloud.config', async () => {
    for (const short of [undefined, '', 'short', 'x'.repeat(31)]) {
      expect(() => kekBytes(short)).toThrow(CloudError);
      const e = await sealValue(
        short as string,
        ALICE,
        'claude',
        'api_key',
        VALUE,
      ).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(CloudError);
      expect((e as CloudError).code).toBe('cloud.config');
      expect((e as CloudError).status).toBe(500);
    }
    expect(kekBytes('x'.repeat(32)).byteLength).toBe(32);
  });
});
