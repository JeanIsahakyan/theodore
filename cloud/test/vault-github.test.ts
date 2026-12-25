// POST /v1/cloud/github: the token is used once for GET /user and never
// kept; only {id, login} is.
import { describe, expect, it } from 'vitest';
import { ALICE, BOB, errorCode, TOKENS, vaultHarness } from './vault-harness';

const github = '/v1/cloud/github';

describe('POST /v1/cloud/github', () => {
  it('asks GitHub who the token is, stores {id, login}, answers {login}', async () => {
    const h = await vaultHarness();
    const r = await h.call('POST', github, { body: { token: TOKENS.github } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ login: 'octo-alice' });
    expect(h.github.calls).toEqual([
      {
        url: 'https://api.github.com/user',
        authorization: `Bearer ${TOKENS.github}`,
      },
    ]);
    expect(await h.vault.github(ALICE)).toEqual({
      id: 4242,
      login: 'octo-alice',
    });
    expect(await h.vault.github(BOB)).toBeNull();
  });

  it('never keeps the token: not in storage, not in the DO’s later traffic', async () => {
    const h = await vaultHarness();
    await h.call('POST', github, { body: { token: TOKENS.github } });
    const stored = h.ns.stored(ALICE).join('\n');
    expect(stored).not.toContain(TOKENS.github);
    expect(stored).not.toContain(btoa(TOKENS.github));
    // The token never even reaches the DO: only the identity does.
    expect(h.ns.seen.join('\n')).not.toContain(TOKENS.github);
    expect(JSON.stringify(h.records)).not.toContain(TOKENS.github);
  });

  it('a newer link replaces the older', async () => {
    const h = await vaultHarness();
    await h.call('POST', github, { body: { token: TOKENS.github } });
    h.github.answer = { status: 200, body: { id: 7, login: 'other' } };
    const r = await h.call('POST', github, { body: { token: TOKENS.github } });
    expect(await r.json()).toEqual({ login: 'other' });
    expect(await h.vault.github(ALICE)).toEqual({ id: 7, login: 'other' });
  });

  it('is 400 cloud.rejected when GitHub refuses the token, and stores nothing', async () => {
    for (const status of [401, 403]) {
      const h = await vaultHarness();
      h.github.answer = { status, body: { message: 'Bad credentials' } };
      const r = await h.call('POST', github, {
        body: { token: TOKENS.github },
      });
      expect([status, r.status]).toEqual([status, 400]);
      expect(await errorCode(r)).toBe('cloud.rejected');
      expect(await h.vault.github(ALICE)).toBeNull();
      expect(h.ns.stored(ALICE).join('\n')).not.toContain(TOKENS.github);
    }
  });

  it('a refused token leaves the earlier identity alone', async () => {
    const h = await vaultHarness();
    await h.call('POST', github, { body: { token: TOKENS.github } });
    h.github.answer = { status: 401 };
    await h.call('POST', github, { body: { token: 'ghp_other' } });
    expect(await h.vault.github(ALICE)).toEqual({
      id: 4242,
      login: 'octo-alice',
    });
  });

  it('is 502 cloud.github when GitHub is down or answers oddly', async () => {
    const h = await vaultHarness();
    const odd: [number, unknown][] = [
      [500, {}],
      [200, { login: 'no-id' }],
      [200, { id: 'x', login: 'a' }],
      [200, { id: 1, login: '' }],
      [200, { id: 1.5, login: 'a' }],
      [200, [1]],
    ];
    for (const [status, body] of odd) {
      h.github.answer = { status, body };
      const r = await h.call('POST', github, {
        body: { token: TOKENS.github },
      });
      expect([status, JSON.stringify(body), r.status]).toEqual([
        status,
        JSON.stringify(body),
        502,
      ]);
      expect(await errorCode(r)).toBe('cloud.github');
    }
    h.deps.fetch = async () => {
      throw new TypeError(`network down for ${TOKENS.github}`);
    };
    const r = await h.call('POST', github, { body: { token: TOKENS.github } });
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain(TOKENS.github);
    expect(JSON.stringify(h.records)).not.toContain(TOKENS.github);
    expect(await h.vault.github(ALICE)).toBeNull();
  });

  it('refuses a missing, non-string, spaced or huge token before calling GitHub', async () => {
    const h = await vaultHarness();
    for (const token of [
      undefined,
      5,
      '',
      'has space',
      'a\nb',
      'x'.repeat(513),
    ]) {
      const r = await h.call('POST', github, { body: { token } });
      expect([String(token).length, r.status]).toEqual([
        String(token).length,
        400,
      ]);
      expect(await errorCode(r)).toBe('cloud.bad_request');
    }
    expect(h.github.calls).toEqual([]);
  });
});

describe('DELETE /v1/cloud/github', () => {
  it('forgets the identity; none stored: 204 too', async () => {
    const h = await vaultHarness();
    expect((await h.call('DELETE', github)).status).toBe(204);
    await h.call('POST', github, { body: { token: TOKENS.github } });
    await h.call('POST', github, {
      user: BOB,
      body: { token: TOKENS.github },
    });
    const r = await h.call('DELETE', github);
    expect(r.status).toBe(204);
    expect(await r.text()).toBe('');
    expect(await h.vault.github(ALICE)).toBeNull();
    expect((await h.vault.github(BOB))?.login).toBe('octo-alice');
    expect((await h.call('DELETE', github)).status).toBe(204);
  });
});
