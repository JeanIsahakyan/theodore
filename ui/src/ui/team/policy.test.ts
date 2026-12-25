/** The pickers' policy check mirrors the core's `team_policy::check`:
 *  the same cases as its Rust tests, message for message. */
import { describe, expect, it } from 'vitest';
import type { TeamPolicy } from '../../gen/contract';
import {
  POLICY_AGENTS,
  POLICY_EFFORTS,
  POLICY_MODES,
  allowedOr,
  andList,
  modelAllowed,
  policedItems,
  policyCheck,
} from './policy';

const open: TeamPolicy = {};
const rule = (b: ReturnType<typeof policyCheck>) => b?.rule ?? null;

describe('policyCheck', () => {
  it('allows everything without limits', () => {
    for (const agent of POLICY_AGENTS)
      for (const mode of POLICY_MODES)
        for (const effort of [...POLICY_EFFORTS, null, 'weird'])
          for (const model of [null, 'claude-opus-5-5', 'gpt-5'])
            expect(policyCheck('Acme', open, agent, model, mode, effort)).toBe(
              null,
            );
  });

  it('refuses agents outside the list, naming the org', () => {
    const p: TeamPolicy = { agents: ['claude', 'codex'] };
    expect(policyCheck('Acme', p, 'claude', null, 'edit', null)).toBe(null);
    expect(policyCheck('Acme', p, 'codex', null, 'edit', null)).toBe(null);
    expect(policyCheck('Acme', p, 'gemini', null, 'edit', null)).toEqual({
      rule: 'agent',
      message: 'Acme allows only Claude and Codex.',
    });
    expect(
      policyCheck(
        'Acme',
        { agents: ['claude', 'codex', 'gemini'] },
        'gemini',
        null,
        'ask',
        null,
      ),
    ).toBe(null);
    expect(
      policyCheck('Acme', { agents: [] }, 'claude', null, 'ask', null)?.message,
    ).toBe('Acme allows no agents.');
  });

  it('lists read naturally', () => {
    expect(andList(['A', 'B', 'C'])).toBe('A, B and C');
    expect(andList(['A', 'B'])).toBe('A and B');
    expect(andList(['A'])).toBe('A');
    expect(andList([])).toBe('');
  });

  it('matches models by exact id or a family alias', () => {
    const p: TeamPolicy = { models: ['opus', 'gpt-5-codex'] };
    const ok = (agent: string, model: string | null) =>
      policyCheck('Acme', p, agent, model, 'edit', null);
    expect(ok('claude', 'claude-opus-5-5')).toBe(null);
    expect(ok('claude', 'opus')).toBe(null);
    expect(ok('claude', 'claude-opus-4-6[1m]')).toBe(null);
    expect(ok('codex', 'gpt-5-codex')).toBe(null);
    expect(ok('claude', 'claude-sonnet-5-5')).toEqual({
      rule: 'model',
      message:
        "Acme doesn't allow the model claude-sonnet-5-5: it allows opus and gpt-5-codex.",
    });
    // A family isn't a substring.
    expect(rule(ok('claude', 'claude-opusx-1'))).toBe('model');
    // The agent's default model can't be known here.
    expect(ok('claude', null)?.message).toBe(
      'Acme allows only the models opus and gpt-5-codex: pick one.',
    );
    expect(modelAllowed('', 'x')).toBe(false);
    expect(modelAllowed('SONNET', 'claude-sonnet-5-5')).toBe(true);
    expect(modelAllowed('opus', 'claude-opus-4-1')).toBe(true);
    // An alias matches a whole dash-separated part only.
    expect(modelAllowed('haiku', 'claude_haiku.4')).toBe(false);
    // An exact id allows only itself.
    expect(modelAllowed('claude-opus-5-5', 'claude-opus-5-5-fast')).toBe(false);
    expect(modelAllowed('codex', 'gpt-5-codex')).toBe(false);
    expect(
      policyCheck('Acme', { models: [] }, 'claude', 'opus', 'ask', null)
        ?.message,
    ).toBe('Acme allows no models.');
  });

  it('refuses modes outside the list', () => {
    const p: TeamPolicy = { modes: ['ask', 'plan'] };
    expect(policyCheck('Acme', p, 'claude', null, 'ask', null)).toBe(null);
    expect(policyCheck('Acme', p, 'claude', null, 'plan', null)).toBe(null);
    for (const m of ['edit', 'run']) {
      expect(policyCheck('Acme', p, 'claude', null, m, null)).toEqual({
        rule: 'mode',
        message: 'Acme allows only Ask and Plan mode.',
      });
    }
    expect(
      policyCheck('Acme', { modes: [] }, 'claude', null, 'ask', null)?.message,
    ).toBe('Acme allows no modes.');
  });

  it('caps effort in order', () => {
    const p: TeamPolicy = { max_effort: 'high' };
    for (const e of ['low', 'medium', 'high'])
      expect(policyCheck('Acme', p, 'claude', null, 'edit', e)).toBe(null);
    // Outside low…max counts as above any cap.
    for (const e of [
      'xhigh',
      'max',
      'ludicrous',
      'ultracode',
      'ultra',
      'minimal',
    ])
      expect(policyCheck('Acme', p, 'claude', null, 'edit', e)).toEqual({
        rule: 'effort',
        message: 'Acme allows effort up to high.',
      });
    // The default effort isn't known: it passes.
    expect(policyCheck('Acme', p, 'claude', null, 'edit', null)).toBe(null);
    // A cap this build doesn't know limits nothing.
    expect(
      policyCheck(
        'Acme',
        { max_effort: 'turbo' },
        'claude',
        null,
        'edit',
        'max',
      ),
    ).toBe(null);
    expect(
      policyCheck('Acme', { max_effort: 'max' }, 'claude', null, 'edit', 'max'),
    ).toBe(null);
  });

  it('reports the first rule broken', () => {
    const p: TeamPolicy = {
      agents: ['claude'],
      models: ['sonnet'],
      modes: ['ask'],
      max_effort: 'low',
    };
    expect(rule(policyCheck('A', p, 'codex', 'gpt-5', 'run', 'max'))).toBe(
      'agent',
    );
    expect(rule(policyCheck('A', p, 'claude', 'opus', 'run', 'max'))).toBe(
      'model',
    );
    expect(rule(policyCheck('A', p, 'claude', 'sonnet', 'run', 'max'))).toBe(
      'mode',
    );
    expect(rule(policyCheck('A', p, 'claude', 'sonnet', 'ask', 'max'))).toBe(
      'effort',
    );
    expect(policyCheck('A', p, 'claude', 'sonnet', 'ask', 'low')).toBe(null);
  });

  it('does not count cloud hours', () => {
    const p: TeamPolicy = {
      cloud_hours_per_member: 0,
      member_overrides: { u1: { cloud_hours: 0 } },
    };
    expect(policyCheck('A', p, 'claude', null, 'run', 'max')).toBe(null);
  });
});

describe('policed pickers', () => {
  const MODES = POLICY_MODES.map((id) => ({ id, label: id }));
  const p: TeamPolicy = { modes: ['ask', 'plan'] };

  it('disables what the policy refuses, hinted with the org', () => {
    const items = policedItems(
      MODES,
      (m) => policyCheck('Acme', p, 'claude', null, m, null),
      'Acme',
    );
    expect(items.filter((i) => i.disabled).map((i) => i.id)).toEqual([
      'edit',
      'run',
    ]);
    expect(items.find((i) => i.id === 'run')?.hint).toBe('Set by Acme');
    expect(items.find((i) => i.id === 'ask')?.disabled).toBeUndefined();
  });

  it('leaves the items alone without a policy', () => {
    expect(policedItems(MODES, null, 'Acme')).toEqual(MODES);
  });

  it('moves a refused choice to the first allowed', () => {
    const items = policedItems(
      MODES,
      (m) => policyCheck('Acme', p, 'claude', null, m, null),
      'Acme',
    );
    expect(allowedOr('edit', items)).toBe('ask');
    expect(allowedOr('plan', items)).toBe('plan');
  });
});
