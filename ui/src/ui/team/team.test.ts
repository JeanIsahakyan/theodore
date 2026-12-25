import { describe, expect, it } from 'vitest';
import type {
  PrSummary,
  TeamAssignment,
  TeamMember,
  TeamRepoPrs,
} from '../../gen/contract';
import { CommandFailure } from '../../core/api';
import {
  assignmentChip,
  auditQuery,
  canEdit,
  groupTeamInbox,
  headerText,
  isPlanRequired,
  isTeamRepo,
  normalizeRepo,
  repoOfPr,
  teamErrorText,
  toolCounts,
} from './team';

describe('headerText', () => {
  it('names the org, the plan and the seats', () => {
    expect(headerText('Acme', { used: 7, purchased: 10 })).toBe(
      'Acme · Team · 7 of 10 seats',
    );
  });
  it('leaves the seats out until they are read', () => {
    expect(headerText('Acme', null)).toBe('Acme · Team');
    expect(headerText(null, undefined)).toBe('Your organization · Team');
  });
});

describe('canEdit', () => {
  it('lets owners and admins edit, a member reads', () => {
    expect(canEdit('owner')).toBe(true);
    expect(canEdit('admin')).toBe(true);
    expect(canEdit('member')).toBe(false);
    expect(canEdit(null)).toBe(false);
  });
});

describe('errors', () => {
  const f = (code: string, message = 'raw') =>
    new CommandFailure({ code, message });
  it('says the team codes in words', () => {
    expect(teamErrorText(f('team.network'))).toMatch(/connection/);
    expect(teamErrorText(f('team.last_owner'))).toMatch(/another owner/);
    expect(teamErrorText(f('team.refused', 'Nope.'))).toBe('Nope.');
  });
  it('knows a missing plan', () => {
    expect(isPlanRequired(f('team.plan_required'))).toBe(true);
    expect(isPlanRequired(f('team.forbidden'))).toBe(false);
    expect(isPlanRequired(new Error('x'))).toBe(false);
  });
});

describe('assignmentChip', () => {
  const members: TeamMember[] = [
    { user_id: 'u1', email: 'ada@acme.dev', name: 'Ada', role: 'owner' },
    { user_id: 'u2', email: 'bob@acme.dev', role: 'member' },
  ];
  const a = (over: Partial<TeamAssignment>): TeamAssignment => ({
    pr: 'github:acme/api#1',
    assignee: { kind: 'user', user_id: 'u1' },
    state: 'open',
    ...over,
  });
  it('says You, the member, Agent review or Done', () => {
    expect(assignmentChip(a({}), 'u1', members)).toBe('You');
    expect(
      assignmentChip(
        a({ assignee: { kind: 'user', user_id: 'u1' } }),
        'u2',
        members,
      ),
    ).toBe('Ada');
    expect(
      assignmentChip(
        a({ assignee: { kind: 'user', user_id: 'u2' } }),
        'u1',
        members,
      ),
    ).toBe('bob@acme.dev');
    expect(
      assignmentChip(
        a({ assignee: { kind: 'agent', runner_user_id: 'u1' } }),
        'u1',
      ),
    ).toBe('Agent review');
    expect(assignmentChip(a({ state: 'done' }), 'u1')).toBe('Done');
    expect(assignmentChip(null, 'u1')).toBe(null);
  });
  it('falls back to the user id for someone not listed', () => {
    expect(
      assignmentChip(a({ assignee: { kind: 'user', user_id: 'u9' } }), 'u1'),
    ).toBe('u9');
  });
});

describe('team repos', () => {
  it('finds the repo of a PR id', () => {
    expect(repoOfPr('github:acme/api#12')).toBe('github:acme/api');
    expect(
      isTeamRepo(
        { org_id: 'o', role: 'member', repos: ['github:acme/api'] },
        'github:acme/api#12',
      ),
    ).toBe(true);
    expect(
      isTeamRepo(
        { org_id: 'o', role: 'member', repos: ['github:acme/api'] },
        'github:acme/web#3',
      ),
    ).toBe(false);
    expect(isTeamRepo(null, 'github:acme/api#12')).toBe(false);
  });
  it('normalizes what is typed into github:owner/name', () => {
    expect(normalizeRepo('acme/api')).toBe('github:acme/api');
    expect(normalizeRepo(' github:acme/api ')).toBe('github:acme/api');
    expect(normalizeRepo('https://github.com/acme/api')).toBe(
      'github:acme/api',
    );
    expect(normalizeRepo('acme')).toBe(null);
    expect(normalizeRepo('acme/api/x')).toBe(null);
  });
});

describe('auditQuery', () => {
  it('turns the filter into the query, the end date inclusive', () => {
    const q = auditQuery({ user: 'u1', from: '2026-11-01', to: '2026-11-30' });
    expect(q.user).toBe('u1');
    expect(q.from).toBe(new Date(2026, 10, 1).getTime());
    expect(q.to).toBe(new Date(2026, 11, 1).getTime() - 1);
    expect(q.cursor).toBe(null);
    expect(q.limit).toBe(100);
  });
  it('leaves out what is not set, and carries the cursor', () => {
    expect(auditQuery({ user: null, from: '', to: 'nope' }, 'c2')).toEqual({
      from: null,
      to: null,
      user: null,
      cursor: 'c2',
      limit: 100,
    });
  });
  it('counts tools, most used first', () => {
    expect(toolCounts({ Edit: 2, Read: 5, Bash: 2 })).toBe(
      'Read 5 · Bash 2 · Edit 2',
    );
    expect(toolCounts(null)).toBe('');
  });
});

describe('groupTeamInbox', () => {
  const pr = (
    repo: string,
    number: number,
    state: PrSummary['state'],
    updated_at: number,
  ) =>
    ({
      pr: {
        repo: { host: 'github', owner: 'acme', name: repo },
        number,
      },
      state,
      updated_at,
    }) as unknown as PrSummary;
  const data: TeamRepoPrs[] = [
    {
      repo: 'github:acme/web',
      access: 'ok',
      prs: [
        pr('web', 1, 'open', 10),
        pr('web', 2, 'merged', 30),
        pr('web', 3, 'draft', 20),
      ],
      error: null,
    },
    { repo: 'github:acme/secret', access: 'no_access', prs: [], error: null },
    {
      repo: 'github:acme/api',
      access: 'error',
      prs: [],
      error: 'GitLab is off',
    },
  ];

  it('groups by repo in the team order, open PRs newest first', () => {
    const g = groupTeamInbox(data, [
      'github:acme/api',
      'github:acme/web',
      'github:acme/secret',
    ]);
    expect(g.map((x) => x.title)).toEqual([
      'acme/api',
      'acme/web',
      'acme/secret',
    ]);
    expect(g[1]!.prs.map((p) => p.pr.number)).toEqual([3, 1]);
    expect(g[1]!.note).toBe(null);
  });

  it('says No access, or the error, with no rows', () => {
    const g = groupTeamInbox(data);
    expect(g.find((x) => x.repo === 'github:acme/secret')).toMatchObject({
      note: 'No access',
      prs: [],
    });
    expect(g.find((x) => x.repo === 'github:acme/api')?.note).toBe(
      'GitLab is off',
    );
  });
});

describe('assign menu keys', () => {
  it('maps a pick to the assignee sent', async () => {
    const { assigneeOfKey } = await import('./AssignReviewer');
    expect(assigneeOfKey('user:u2')).toEqual({ kind: 'user', user_id: 'u2' });
    expect(assigneeOfKey('agent:u1')).toEqual({
      kind: 'agent',
      runner_user_id: 'u1',
    });
    expect(assigneeOfKey('none')).toBe(null);
  });
});
