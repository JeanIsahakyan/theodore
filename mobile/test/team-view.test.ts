import { describe, expect, it } from 'vitest';
import type { Assignment, AuditEvent } from '../src/team/types';
import {
  activityRows,
  agoText,
  assignedToMe,
  invitesLine,
  memberRows,
  noPlanText,
  prLabel,
  prUrl,
  seatsLine,
  teamMode,
} from '../src/ui/teamView';

const HOUR = 3600_000;

describe('team view', () => {
  it('mode: loading, none, team, no plan', () => {
    expect(teamMode(null, null).kind).toBe('loading');
    expect(teamMode({ team: false }, null).kind).toBe('none');
    expect(teamMode({ team: false }, { upgradeUrl: 'https://x.test' })).toEqual(
      { kind: 'no_plan', upgradeUrl: 'https://x.test' },
    );
    expect(noPlanText('Acme')).toBe('Acme has no Team plan.');
  });

  it('"Acme · 7 of 10 seats"', () => {
    expect(seatsLine('Acme', { used: 7, purchased: 10 })).toBe(
      'Acme · 7 of 10 seats',
    );
    expect(seatsLine('Acme', { used: 1, purchased: 1 })).toBe(
      'Acme · 1 of 1 seat',
    );
    expect(seatsLine(null, null)).toBe('Team');
  });

  it('members: owners first, name else email, you marked', () => {
    const rows = memberRows(
      [
        {
          user_id: 'u3',
          email: 'zed@x',
          name: null,
          role: 'member',
          joined_at: 0,
        },
        {
          user_id: 'u1',
          email: 'ann@x',
          name: 'Ann',
          role: 'owner',
          joined_at: 0,
        },
        {
          user_id: 'u2',
          email: 'bob@x',
          name: 'Bob',
          role: 'admin',
          joined_at: 0,
        },
      ],
      'u2',
    );
    expect(rows.map((r) => [r.label, r.subtitle, r.role])).toEqual([
      ['Ann', 'ann@x', 'Owner'],
      ['Bob', 'bob@x · You', 'Admin'],
      ['zed@x', null, 'Member'],
    ]);
    expect(invitesLine([])).toBeNull();
    expect(
      invitesLine([
        {
          id: 'i',
          email: 'a',
          role: 'member',
          invited_by: 'u1',
          expires_at: 0,
        },
      ]),
    ).toBe('1 pending invite');
  });

  it('PR refs → github.com', () => {
    expect(prUrl('github:acme/app#12')).toBe(
      'https://github.com/acme/app/pull/12',
    );
    expect(prLabel('github:acme/app#12')).toBe('acme/app#12');
    expect(prUrl('gitlab:acme/app#12')).toBeNull();
    expect(prUrl('github:acme/app#x')).toBeNull();
    expect(prUrl('github:../evil#1')).toBeNull();
  });

  it('assigned to me: mine and my agent reviews, open, newest first', () => {
    const a = (
      pr: string,
      assignee: Assignment['assignee'],
      at: number,
      state: Assignment['state'] = 'open',
    ): Assignment => ({
      pr,
      assignee,
      assigned_by: 'u9',
      assigned_at: at,
      state,
      done_at: null,
    });
    const rows = assignedToMe(
      [
        a('github:acme/app#1', { kind: 'user', user_id: 'me' }, 1),
        a('github:acme/app#2', { kind: 'agent', runner_user_id: 'me' }, 2),
        a('github:acme/app#3', { kind: 'user', user_id: 'other' }, 3),
        a('github:acme/app#4', { kind: 'user', user_id: 'me' }, 4, 'done'),
      ],
      'me',
    );
    expect(rows.map((r) => [r.label, r.detail])).toEqual([
      ['acme/app#2', 'Agent review on your computer'],
      ['acme/app#1', 'Your review'],
    ]);
    expect(rows[1].url).toBe('https://github.com/acme/app/pull/1');
    expect(assignedToMe([], null)).toEqual([]);
  });

  it('my activity: own rows of the last 30 days, newest first', () => {
    const now = 100 * 24 * HOUR;
    const ev = (p: Partial<AuditEvent>): AuditEvent => ({
      id: 'e',
      at: now,
      kind: 'turn',
      space_id: 's',
      space_title: null,
      project: null,
      where: 'computer',
      device_name: null,
      agent: null,
      model: null,
      mode: null,
      effort: null,
      pr_url: null,
      tools: null,
      user_id: 'me',
      email: 'me@x',
      ...p,
    });
    const rows = activityRows(
      [
        ev({
          id: 'a',
          at: now - 3 * HOUR,
          kind: 'shipped',
          space_title: 'Fix login',
          device_name: 'mac-A',
          agent: 'claude',
          pr_url: 'https://github.com/acme/app/pull/3',
        }),
        ev({ id: 'b', at: now - 60_000, where: 'cloud', project: 'acme/app' }),
        ev({ id: 'c', at: now - 31 * 24 * HOUR }),
        ev({ id: 'd', user_id: 'other' }),
      ],
      'me',
      now,
    );
    expect(rows.map((r) => [r.key, r.label, r.detail])).toEqual([
      ['b', 'Turn · acme/app', 'in the cloud · 1 min ago'],
      ['a', 'Shipped · Fix login', 'on mac-A · Claude · 3 h ago'],
    ]);
    expect(rows[1].url).toBe('https://github.com/acme/app/pull/3');
  });

  it('ago', () => {
    expect(agoText(0, 30_000)).toBe('Just now');
    expect(agoText(0, 2 * 24 * HOUR)).toBe('2 d ago');
  });
});
