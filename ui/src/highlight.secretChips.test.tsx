import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { rich } from './highlight';

const html = (text: string) => renderToStaticMarkup(<>{rich(text)}</>);

describe('rich: secret references', () => {
  it('renders $NAME of a credential and a masked value as chips', () => {
    const out = html('use $GITHUB_TOKEN; it printed ••••$STRIPE_API_KEY');
    expect(out.match(/class="secret-chip/g)).toHaveLength(2);
    expect(out).toContain('$GITHUB_TOKEN</span>');
    expect(out).toContain('••••$STRIPE_API_KEY</span>');
  });

  it('leaves $HOME and plain text alone, and code spans stay code', () => {
    expect(html('cd $HOME')).not.toContain('secret-chip');
    expect(html('no refs here')).toBe('no refs here');
    expect(html('`echo $GITHUB_TOKEN`')).not.toContain('secret-chip');
  });
});
