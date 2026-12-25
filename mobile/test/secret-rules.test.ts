/**
 * The secure card's wire convention and the composer's paste warning
 * (docs/spaces.md "Secrets"): `NAME: reason` questions, and "Store as secret
 * instead" taking the value out of the composer text.
 */
import { describe, expect, it } from 'vitest';
import { isSecretNotice } from '../src/ui/logic';
import { planStore, secretAskOf } from '../src/ui/secretRules';
import { findSecrets, uniqueNames } from '../src/ui/secrets';

const GH = 'ghp_' + 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gH3jK5';
const q = (question: string, options: string[] = []) => [
  { question, options, multi: false },
];

describe('secretAskOf', () => {
  it('reads NAME and reason from the one option-less question', () => {
    expect(secretAskOf(q('STRIPE_API_KEY: to call the Stripe API'))).toEqual({
      name: 'STRIPE_API_KEY',
      reason: 'to call the Stripe API',
    });
    expect(isSecretNotice(q('STRIPE_API_KEY: why'))).toBe(true);
  });

  it('is null for a normal question, a bad name or several questions', () => {
    expect(secretAskOf(q('Which store?', ['A', 'B']))).toBeNull();
    expect(secretAskOf(q('not a name: why'))).toBeNull();
    expect(secretAskOf(q('no reason here'))).toBeNull();
    expect(secretAskOf([...q('A_B: x'), ...q('C_D: y')])).toBeNull();
  });
});

describe('the composer paste warning', () => {
  it('warns for a pasted key and not for plain text', () => {
    expect(findSecrets(`use ${GH} for it`)).toHaveLength(1);
    expect(findSecrets('fix the login redirect in src/app.ts')).toHaveLength(0);
  });

  it('"Store as secret instead" takes the value out of the text', () => {
    const text = `deploy with ${GH} please`;
    const hits = findSecrets(text);
    const plan = planStore(text, hits, uniqueNames(hits), null);
    expect(plan.text).toBe('deploy with $GITHUB_TOKEN please');
    expect(plan.text).not.toContain(GH);
    // Nothing waits for it: it is put under its name, then gone from the text.
    expect(plan.send).toBeNull();
    expect(plan.puts).toEqual([{ name: 'GITHUB_TOKEN', value: GH }]);
    expect(findSecrets(plan.text)).toHaveLength(0);
  });

  it('goes sealed to a waiting card, under the card’s name', () => {
    const text = `key: ${GH}`;
    const hits = findSecrets(text);
    const plan = planStore(text, hits, uniqueNames(hits), {
      name: 'MY_TOKEN',
      reason: 'x',
    });
    expect(plan.text).toBe('key: $MY_TOKEN');
    expect(plan.send).toEqual({ name: 'MY_TOKEN', value: GH });
    expect(plan.puts).toEqual([]);
  });

  it('with several values none is sent to the card: each is put by name', () => {
    const text = `${GH} and sk-ant-abcdefghijklmnopqrstuvwx`;
    const hits = findSecrets(text);
    const plan = planStore(text, hits, uniqueNames(hits), {
      name: 'MY_TOKEN',
      reason: 'x',
    });
    expect(plan.send).toBeNull();
    expect(plan.puts.map((p) => p.name)).toEqual([
      'GITHUB_TOKEN',
      'ANTHROPIC_API_KEY',
    ]);
    expect(plan.text).toBe('$GITHUB_TOKEN and $ANTHROPIC_API_KEY');
  });
});

describe('sending a key from the phone', () => {
  it('the way on is the redacted send; there is no raw one', async () => {
    const { SEND_REDACTED } = await import('../src/ui/secretRules');
    expect(SEND_REDACTED).toBe('Send with the key redacted');
    const source = (await import('node:fs')).readFileSync(
      new URL('../src/ui/SecretWarning.tsx', import.meta.url),
      'utf8',
    );
    expect(source).toContain('SEND_REDACTED');
    expect(source.toLowerCase()).not.toContain('send raw');
    expect(source).not.toContain('Send anyway');
  });
});
