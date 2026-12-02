import { describe, expect, it } from 'vitest';
import { mockAgents } from '../src/dev/mock';
import type { Policy } from '../src/team/types';
import { NO_PICK, running, startPicks, sendPicks } from '../src/ui/agents';
import { effortView, topModels } from '../src/ui/modelPicker';
import {
  checkPolicy,
  cloudHoursFor,
  effortAllowed,
  effortRank,
  modelAllowed,
  modelFamily,
  policyAgents,
  policyHides,
  policyHidesModes,
  policyModes,
  policyPicks,
  policySummary,
  runFacts,
  setByNote,
} from '../src/ui/teamPolicy';

const ANY: Policy = {
  agents: null,
  models: null,
  modes: null,
  max_effort: null,
  cloud_hours_per_member: null,
  member_overrides: {},
};
const policy = (p: Partial<Policy>): Policy => ({ ...ANY, ...p });

describe('effort order', () => {
  it('low < medium < high < xhigh < max; others above max', () => {
    const ranks = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'].map(
      effortRank,
    );
    expect(ranks).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('a max allows up to it; null allows any; no effort is allowed', () => {
    const p = policy({ max_effort: 'high' });
    expect(effortAllowed(p, 'medium')).toBe(true);
    expect(effortAllowed(p, 'high')).toBe(true);
    expect(effortAllowed(p, 'xhigh')).toBe(false);
    expect(effortAllowed(p, 'ultracode')).toBe(false);
    expect(effortAllowed(p, null)).toBe(true);
    expect(effortAllowed(ANY, 'ultracode')).toBe(true);
    expect(effortAllowed(policy({ max_effort: 'max' }), 'ultracode')).toBe(
      false,
    );
  });
});

describe('models: exact ids and family aliases', () => {
  it('an alias allows every id of its family', () => {
    const p = policy({ models: ['opus', 'gpt-5-codex'] });
    expect(modelAllowed(p, 'claude-opus-4-1')).toBe(true);
    expect(modelAllowed(p, 'claude-opus-5-5')).toBe(true);
    expect(modelAllowed(p, 'opus')).toBe(true);
    expect(modelAllowed(p, 'gpt-5-codex')).toBe(true);
    expect(modelAllowed(p, 'claude-sonnet-4-5')).toBe(false);
    expect(modelAllowed(p, 'gpt-5')).toBe(false);
    // The CLI's own model (none named) isn't known here.
    expect(modelAllowed(p, null)).toBe(true);
  });

  it('an exact id allows only itself, not its family', () => {
    const p = policy({ models: ['claude-sonnet-4-5'] });
    expect(modelAllowed(p, 'claude-sonnet-4-5')).toBe(true);
    expect(modelAllowed(p, 'claude-sonnet-5-5')).toBe(false);
    expect(modelAllowed(p, 'sonnet')).toBe(false);
  });

  it('family of an id is a whole token', () => {
    expect(modelFamily('claude-haiku-4-5')).toBe('haiku');
    expect(modelFamily('claude-fable-5-2')).toBe('fable');
    expect(modelFamily('gpt-5-codex')).toBeNull();
    expect(modelFamily('opusx-1')).toBeNull();
  });
});

describe('what the pickers offer', () => {
  it('no policy: the host as is', () => {
    expect(policyAgents(mockAgents, null)).toEqual(mockAgents);
    expect(policyAgents(mockAgents, ANY)).toEqual(mockAgents);
    expect(policyHides(mockAgents, ANY)).toBe(false);
  });

  it('agents: only those allowed', () => {
    const p = policy({ agents: ['codex'] });
    const a = policyAgents(mockAgents, p);
    expect(a.map((x) => x.id)).toEqual(['codex']);
    expect(running(a, NO_PICK)?.agent.id).toBe('codex');
    expect(policyHides(mockAgents, p)).toBe(true);
  });

  it("models: a disallowed default gives way to the agent's first allowed", () => {
    const p = policy({ models: ['sonnet', 'gpt-5-codex'] });
    const a = policyAgents(mockAgents, p);
    expect(a[0].models.map((m) => m.id)).toEqual(['claude-sonnet-4-5']);
    expect(a[0].defaultModel).toBeNull();
    expect(running(a, NO_PICK)?.modelId).toBe('claude-sonnet-4-5');
    const top = topModels(a, NO_PICK);
    expect(top.rows.map((r) => r.model)).toEqual([
      'claude-sonnet-4-5',
      'gpt-5-codex',
    ]);
  });

  it('an agent with no allowed model goes', () => {
    const p = policy({ models: ['opus'] });
    expect(policyAgents(mockAgents, p).map((a) => a.id)).toEqual(['claude']);
  });

  it('max effort: higher levels and Ultracode gone, defaults above it dropped', () => {
    const p = policy({ max_effort: 'medium' });
    const a = policyAgents(mockAgents, p);
    const r = running(a, NO_PICK)!;
    expect(r.levels).toEqual(['low', 'medium']);
    // Opus's own default (high) is above: medium runs.
    expect(r.effort).toBe('medium');
    expect(effortView(a, NO_PICK).choices.map((c) => c.value)).toEqual([
      'low',
      'medium',
    ]);
    // Without a policy Claude offers Ultracode.
    expect(running(mockAgents, NO_PICK)!.levels).toContain('ultracode');
    expect(policyHides(mockAgents, policy({ max_effort: 'max' }))).toBe(true);
  });

  it('modes: only those allowed, in order', () => {
    const p = policy({ modes: ['ask', 'edit'] });
    expect(policyModes(['ask', 'plan', 'edit', 'run'], p)).toEqual([
      'ask',
      'edit',
    ]);
    expect(policyHidesModes(['ask', 'plan', 'edit'], p)).toBe(true);
    expect(policyHidesModes(['ask'], p)).toBe(false);
  });

  it('"Set by <org>"', () => {
    expect(setByNote('Acme')).toBe('Set by Acme');
    expect(setByNote(null)).toBe('Set by your organization');
  });
});

describe('what a start or send names', () => {
  it('no policy: only what was picked', () => {
    expect(
      policyPicks(
        null,
        mockAgents,
        NO_PICK,
        NO_PICK,
        startPicks(mockAgents, NO_PICK),
      ),
    ).toEqual({});
  });

  it("names what the host's default would get wrong", () => {
    const p = policy({ agents: ['codex'] });
    const base = startPicks(policyAgents(mockAgents, p), NO_PICK);
    const picks = policyPicks(p, mockAgents, NO_PICK, NO_PICK, base);
    expect(picks.agent).toBe('codex');
    expect(
      checkPolicy(p, 'Acme', runFacts(mockAgents, picks, NO_PICK, 'edit')),
    ).toBeNull();
  });

  it('a capped effort is named so the host runs it', () => {
    const p = policy({ max_effort: 'medium' });
    const base = startPicks(policyAgents(mockAgents, p), NO_PICK);
    const picks = policyPicks(p, mockAgents, NO_PICK, NO_PICK, base);
    expect(picks).toEqual({ effort: 'medium' });
    expect(runFacts(mockAgents, picks, NO_PICK, null).effort).toBe('medium');
  });

  it("a space's own disallowed model is refused with the org's message", () => {
    const p = policy({ models: ['sonnet', 'gpt-5-codex'] });
    const own = { agent: 'claude', model: 'claude-opus-4-1', effort: 'high' };
    const picks = policyPicks(
      p,
      mockAgents,
      NO_PICK,
      own,
      sendPicks(policyAgents(mockAgents, p), NO_PICK, own),
    );
    // The pickers show Sonnet: it is named.
    expect(picks.model).toBe('claude-sonnet-4-5');
    expect(
      checkPolicy(p, 'Acme', runFacts(mockAgents, picks, own, null)),
    ).toBeNull();
    // Sent as is, the space's own would be refused.
    expect(
      checkPolicy(p, 'Acme', runFacts(mockAgents, {}, own, null))?.message,
    ).toBe('Acme allows only Sonnet and gpt-5-codex.');
  });
});

describe('checkPolicy: the refusal, worded with the org', () => {
  const run = {
    agent: 'gemini',
    model: 'gemini-2.5-pro',
    mode: 'run' as const,
    effort: 'max',
  };

  it('agent first', () => {
    const b = checkPolicy(policy({ agents: ['claude', 'codex'] }), 'Acme', run);
    expect(b).toEqual({
      code: 'team.policy_blocked',
      rule: 'agent',
      message: 'Acme allows only Claude and Codex.',
      allowed: ['claude', 'codex'],
    });
  });

  it('model, mode, effort', () => {
    const r = { ...run, agent: 'claude' };
    expect(checkPolicy(policy({ models: ['opus'] }), 'Acme', r)?.message).toBe(
      'Acme allows only Opus.',
    );
    expect(
      checkPolicy(policy({ modes: ['ask', 'plan', 'edit'] }), 'Acme', r)
        ?.message,
    ).toBe('Acme allows only Ask, Plan and Edit.');
    const e = checkPolicy(policy({ max_effort: 'high' }), 'Acme', r)!;
    expect(e.rule).toBe('effort');
    expect(e.message).toBe('Acme allows effort up to High.');
    expect(e.allowed).toEqual(['low', 'medium', 'high']);
  });

  it('allowed, no policy, or nothing known: null', () => {
    expect(checkPolicy(null, 'Acme', run)).toBeNull();
    expect(checkPolicy(ANY, 'Acme', run)).toBeNull();
    expect(
      checkPolicy(policy({ agents: ['claude'] }), 'Acme', {
        agent: null,
        model: null,
        mode: null,
        effort: null,
      }),
    ).toBeNull();
  });

  it('no org name: "Your organization"', () => {
    expect(
      checkPolicy(policy({ agents: ['claude'] }), null, run)?.message,
    ).toBe('Your organization allows only Claude.');
  });
});

describe('summary', () => {
  it('reads as the contract writes it', () => {
    expect(
      policySummary(
        policy({
          agents: ['claude', 'codex'],
          max_effort: 'high',
          cloud_hours_per_member: 20,
        }),
      ),
    ).toBe(
      'Agents: Claude, Codex · Max effort: high · Cloud hours: 20 / member',
    );
    expect(policySummary(ANY)).toBe('No limits');
  });

  it("cloud hours: the member's override wins", () => {
    const p = policy({
      cloud_hours_per_member: 20,
      member_overrides: { u2: { cloud_hours: 40 }, u3: {} },
    });
    expect(cloudHoursFor(p, 'u1')).toBe(20);
    expect(cloudHoursFor(p, 'u2')).toBe(40);
    expect(cloudHoursFor(p, 'u3')).toBe(20);
  });
});
