// Automation's secrets at rest and its signed tokens.
import { describe, expect, it } from 'vitest';
import {
  openSecret,
  sealSecret,
  signToken,
  unwrapDeviceKey,
  verifyToken,
  wrapDeviceKey,
} from '../src/automation/crypto';
import { newDeviceKey } from '../src/mcp/crypto';
import { SECRET } from './automation-harness';

const OTHER = 'another-automation-key-wrap-0123456789ab';
const at = { provider: 'github', account: 'inst_1' };

describe('sealed secrets', () => {
  it('round-trips, bound to (provider, account) and the wrap secret', async () => {
    const sealed = await sealSecret(SECRET, at, { token: 'ghs_x', extra: 'y' });
    expect(sealed.startsWith('v1.')).toBe(true);
    expect(sealed).not.toContain('ghs_x');
    expect(await openSecret(SECRET, at, sealed)).toEqual({
      token: 'ghs_x',
      extra: 'y',
    });
    await expect(
      openSecret(SECRET, { ...at, account: 'inst_2' }, sealed),
    ).rejects.toThrow();
    await expect(openSecret(OTHER, at, sealed)).rejects.toThrow();
    await expect(openSecret(SECRET, at, 'v1.bad.data')).rejects.toThrow();
    // Two seals of the same secret differ (fresh IV).
    expect(await sealSecret(SECRET, at, { token: 'ghs_x' })).not.toBe(
      await sealSecret(SECRET, at, { token: 'ghs_x' }),
    );
  });

  it('refuses a short wrap secret', async () => {
    await expect(sealSecret('short', at, {})).rejects.toThrow(/too short/);
  });

  it('wraps the automation device key for its row only', async () => {
    const k = await newDeviceKey();
    const bound = { org: 'org_1', user: 'user_1', publicKey: k.publicKey };
    const wrapped = await wrapDeviceKey(SECRET, bound, k.pkcs8);
    const key = await unwrapDeviceKey(SECRET, bound, wrapped);
    expect(key.type).toBe('private');
    await expect(
      unwrapDeviceKey(SECRET, { ...bound, user: 'user_2' }, wrapped),
    ).rejects.toThrow();
  });
});

describe('signed tokens', () => {
  const now = 1_800_000_000_000;

  it('verifies for its purpose until it expires', async () => {
    const t = await signToken(
      SECRET,
      'connect',
      { user: 'u', org: 'o' },
      now + 600_000,
    );
    expect(await verifyToken(SECRET, 'connect', t, now)).toEqual({
      user: 'u',
      org: 'o',
    });
    expect(await verifyToken(SECRET, 'connect', t, now + 600_000)).toBeNull();
    expect(await verifyToken(SECRET, 'link', t, now)).toBeNull();
    expect(await verifyToken(OTHER, 'connect', t, now)).toBeNull();
  });

  it('refuses a tampered or malformed token', async () => {
    const t = await signToken(SECRET, 'connect', { user: 'u' }, now + 1000);
    const [p, m] = t.split('.');
    const forged = Buffer.from(
      JSON.stringify({ user: 'admin', exp: now + 1000 }),
    ).toString('base64url');
    expect(
      await verifyToken(SECRET, 'connect', `${forged}.${m}`, now),
    ).toBeNull();
    expect(await verifyToken(SECRET, 'connect', `${p}.${m}.x`, now)).toBeNull();
    expect(await verifyToken(SECRET, 'connect', `${p}`, now)).toBeNull();
    expect(await verifyToken(SECRET, 'connect', '', now)).toBeNull();
    expect(await verifyToken(SECRET, 'connect', `${p}.!!`, now)).toBeNull();
  });
});
