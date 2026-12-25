import { describe, expect, it } from 'vitest';
import {
  linkAutomation,
  linkErrorText,
  type LinkDeps,
} from '../src/ui/automationLink';

function deps(
  answer: { status: number; body: string } | Error,
  token: string | null = 'at',
): LinkDeps & { calls: { url: string; init: unknown }[] } {
  const calls: { url: string; init: unknown }[] = [];
  return {
    calls,
    cloudUrl: 'https://api.test/',
    accessToken: async () => token,
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (answer instanceof Error) throw answer;
      return { status: answer.status, text: async () => answer.body };
    },
  };
}

describe('linkAutomation', () => {
  it('posts the token with the bearer and reads who was linked', async () => {
    const d = deps({ status: 200, body: '{"provider":"slack","login":"ana"}' });
    expect(await linkAutomation('tok', d)).toEqual({
      kind: 'linked',
      provider: 'slack',
      login: 'ana',
    });
    expect(d.calls[0]!.url).toBe('https://api.test/v1/automation/link');
    expect(d.calls[0]!.init).toMatchObject({
      method: 'POST',
      headers: { authorization: 'Bearer at' },
      body: '{"token":"tok"}',
    });
  });

  it('an invalid or expired link says so', async () => {
    const d = deps({
      status: 400,
      body: '{"error":{"code":"cloud.bad_request","message":"x"}}',
    });
    const r = await linkAutomation('tok', d);
    expect(r).toMatchObject({ kind: 'failed', code: 'cloud.bad_request' });
    expect(r.kind === 'failed' && r.message).toBe(
      linkErrorText('automation.link_expired'),
    );
  });

  it('5xx and network errors are retryable', async () => {
    expect(
      await linkAutomation('t', deps({ status: 502, body: '' })),
    ).toMatchObject({
      code: 'network',
    });
    expect(await linkAutomation('t', deps(new Error('down')))).toMatchObject({
      code: 'network',
    });
  });

  it('no token or not signed in: no request', async () => {
    const d = deps({ status: 200, body: '{}' }, null);
    expect(await linkAutomation('t', d)).toMatchObject({
      code: 'automation.not_signed_in',
    });
    expect(await linkAutomation('', d)).toMatchObject({
      code: 'automation.bad_link',
    });
    expect(d.calls).toEqual([]);
  });
});
