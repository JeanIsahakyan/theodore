// DELETE /v1/account purges the user's vault (step `vault`), keeps another
// user's, and stays idempotent and retryable.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudError } from '../src/errors';
import { ALICE, BOB, TOKENS, vaultHarness } from './vault-harness';

afterEach(() => vi.restoreAllMocks());

async function seeded() {
  const h = await vaultHarness();
  for (const user of [ALICE, BOB]) {
    await h.vault.put(user, 'claude', 'api_key', TOKENS.claudeApi);
    await h.vault.put(user, 'codex', 'api_key', TOKENS.codex);
    await h.vault.setGithub(user, { id: 1, login: user });
  }
  return h;
}

describe('account deletion and the vault', () => {
  it('purges every token and the github identity, keeps Bob’s, before the user goes', async () => {
    const h = await seeded();
    const order: string[] = [];
    const purge = h.vault.purge.bind(h.vault);
    h.vault.purge = async (u) => {
      order.push(`vault ${u}`);
      await purge(u);
    };
    const del = h.workos.deleteUser.bind(h.workos);
    h.workos.deleteUser = async (u: string) => {
      order.push(`workos ${u}`);
      return del(u);
    };

    const r = await h.call('DELETE', '/v1/account');
    expect(r.status).toBe(204);
    expect(order).toEqual([`vault ${ALICE}`, `workos ${ALICE}`]);

    expect(await h.vault.connected(ALICE)).toEqual([]);
    expect(await h.vault.envFor(ALICE)).toEqual({});
    expect(await h.vault.github(ALICE)).toBeNull();
    expect(h.ns.dbs.get(ALICE)!.prepare('SELECT * FROM secrets').all()).toEqual(
      [],
    );
    expect(h.ns.dbs.get(ALICE)!.prepare('SELECT * FROM github').all()).toEqual(
      [],
    );
    expect(await h.vault.connected(BOB)).toEqual(['claude', 'codex']);
    expect(await h.vault.github(BOB)).toEqual({ id: 1, login: BOB });
  });

  it('is idempotent: a retry after success is a 204 that touches nothing', async () => {
    const h = await seeded();
    expect((await h.call('DELETE', '/v1/account')).status).toBe(204);
    let purged = 0;
    const purge = h.vault.purge.bind(h.vault);
    h.vault.purge = async (u) => {
      purged++;
      await purge(u);
    };
    expect((await h.call('DELETE', '/v1/account')).status).toBe(204);
    // The user is gone from WorkOS: nothing before it runs again.
    expect(purged).toBe(0);
    expect(await h.vault.connected(BOB)).toEqual(['claude', 'codex']);
  });

  it('a failed purge keeps the user, names the step, and the retry finishes', async () => {
    const h = await seeded();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const purge = h.vault.purge.bind(h.vault);
    let fail = true;
    h.vault.purge = async (u) => {
      if (fail) throw new CloudError(500, 'cloud.internal', 'vault down');
      await purge(u);
    };
    const failed = await h.call('DELETE', '/v1/account');
    expect(failed.status).toBe(500);
    expect(errors).toHaveBeenCalledWith(
      'cloud.account_delete',
      'vault',
      'CloudError',
    );
    expect(h.workos.deletedUsers.has(ALICE)).toBe(false);
    expect(await h.vault.connected(ALICE)).toEqual(['claude', 'codex']);

    fail = false;
    expect((await h.call('DELETE', '/v1/account')).status).toBe(204);
    expect(h.workos.deletedUsers.has(ALICE)).toBe(true);
    expect(await h.vault.connected(ALICE)).toEqual([]);
  });

  it('works for a user with an empty vault and without a vault binding', async () => {
    const h = await vaultHarness();
    expect((await h.call('DELETE', '/v1/account')).status).toBe(204);
    const bare = await vaultHarness({ vault: false });
    expect((await bare.call('DELETE', '/v1/account')).status).toBe(204);
  });

  it('purges without the KEK (a misconfigured Worker can still delete)', async () => {
    const h = await vaultHarness({ kek: undefined });
    expect((await h.call('DELETE', '/v1/account')).status).toBe(204);
  });
});
