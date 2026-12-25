import { describe, expect, it } from 'vitest';
import {
  entropy,
  isSecretRef,
  findSecrets,
  looksRandom,
  noteSecretNames,
  splitSecretRefs,
  uniqueNames,
  validSecretName,
  withReferences,
} from '../src/ui/secrets';

const GH = 'ghp_' + 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gH3jK5';

describe('findSecrets', () => {
  it('finds the known prefixes', () => {
    const cases: [string, string][] = [
      [GH, 'GITHUB_TOKEN'],
      ['github_pat_11ABCDEFG0123456789_abcdefghij', 'GITHUB_TOKEN'],
      ['gho_abcdefghijklmnop1234', 'GITHUB_TOKEN'],
      ['sk-proj-abcdefghijklmnopqrstuvwx', 'API_KEY'],
      ['sk-ant-abcdefghijklmnopqrstuvwx', 'ANTHROPIC_API_KEY'],
      ['xoxb-1234567890-abcdefghij', 'SLACK_TOKEN'],
      ['AKIAIOSFODNN7EXAMPLE', 'AWS_ACCESS_KEY_ID'],
      ['AIzaSyA-1234567890abcdefghijklmnopqrstu', 'GOOGLE_API_KEY'],
      ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghij', 'JWT'],
      [
        '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJB\n-----END RSA PRIVATE KEY-----',
        'PRIVATE_KEY',
      ],
    ];
    for (const [secret, name] of cases) {
      const text = `use ${secret} for it`;
      const hits = findSecrets(text);
      expect(hits, secret).toHaveLength(1);
      expect(text.slice(hits[0]!.start, hits[0]!.end)).toBe(secret);
      expect(hits[0]!.name).toBe(name);
    }
  });

  it('finds a long random token, also after KEY=', () => {
    const token = 'k9Xf2LmQ8vRt4YzW1nBc7HdP5sJgA3eU';
    expect(looksRandom(token)).toBe(true);
    const text = `STRIPE=${token} done`;
    const [hit] = findSecrets(text);
    expect(text.slice(hit!.start, hit!.end)).toBe(token);
  });

  it('leaves ordinary text alone', () => {
    for (const text of [
      'fix the login redirect in src/ui/space/SpacePage.tsx',
      'commit 9fceb02d0ae598e95dc970b74767f19372d61af4 broke it',
      'id 3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      'https://github.com/acme/app/pull/123/files#diff-abcdef',
      'useSomethingVeryLongIdentifierNameForTheThing',
      'sk-short',
      'a'.repeat(40),
    ]) {
      expect(findSecrets(text), text).toEqual([]);
    }
  });

  it('entropy: a repeated character has none', () => {
    expect(entropy('aaaa')).toBe(0);
    expect(entropy('abcd')).toBe(2);
  });
});

describe('references', () => {
  it('replaces each secret by its $NAME, names made unique', () => {
    const text = `a ${GH} b ${GH.replace('aB3', 'zZ9')} c`;
    const hits = findSecrets(text);
    const names = uniqueNames(hits);
    expect(names).toEqual(['GITHUB_TOKEN', 'GITHUB_TOKEN_2']);
    expect(withReferences(text, hits, names)).toBe(
      'a $GITHUB_TOKEN b $GITHUB_TOKEN_2 c',
    );
  });

  it('names are UPPER_SNAKE', () => {
    expect(validSecretName('STRIPE_API_KEY')).toBe(true);
    expect(validSecretName('stripe')).toBe(false);
    expect(validSecretName('1A')).toBe(false);
    expect(validSecretName('')).toBe(false);
  });
});

describe('secret references', () => {
  it('turns $NAME of a credential and the mask of a value into chips', () => {
    expect(
      splitSecretRefs('use $GITHUB_TOKEN and ••••$STRIPE_KEY now'),
    ).toEqual([
      { text: 'use ' },
      { text: '$GITHUB_TOKEN', name: 'GITHUB_TOKEN', masked: false },
      { text: ' and ' },
      { text: '••••$STRIPE_KEY', name: 'STRIPE_KEY', masked: true },
      { text: ' now' },
    ]);
  });

  it('leaves ordinary shell variables alone, until they are known secrets', () => {
    expect(splitSecretRefs('cd $HOME && echo $PATH')).toEqual([
      { text: 'cd $HOME && echo $PATH' },
    ]);
    expect(isSecretRef('DEPLOY_CREDS')).toBe(false);
    noteSecretNames(['DEPLOY_CREDS']);
    expect(isSecretRef('DEPLOY_CREDS')).toBe(true);
    expect(splitSecretRefs('$DEPLOY_CREDS')[0]).toMatchObject({
      name: 'DEPLOY_CREDS',
    });
  });

  it('keeps a numbered name whole and plain text as one piece', () => {
    expect(splitSecretRefs('$API_KEY_2')[0]!.name).toBe('API_KEY_2');
    expect(splitSecretRefs('no refs')).toEqual([{ text: 'no refs' }]);
    expect(splitSecretRefs('')).toEqual([{ text: '' }]);
  });
});
