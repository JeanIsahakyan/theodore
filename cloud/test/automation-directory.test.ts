// The directory alone (fake hub, fake provider): every refusal, the
// not_linked throttle, account linking, scope ─▶ repo mapping, start vs
// follow-up, schedules and the cron tick.
import { describe, expect, it } from 'vitest';
import {
  APP,
  Entitled,
  FakeHub,
  FakeProvider,
  directory,
  trigger,
} from './automation-harness';

const ORG = 'org_1';
const USER = 'user_1';
const T0 = Date.UTC(2027, 0, 4, 12, 0); // a Monday, 12:00 UTC

async function setup(o: { provider?: FakeProvider } = {}) {
  let now = T0;
  const provider = o.provider ?? new FakeProvider('github');
  const hub = new FakeHub();
  const plan = new Entitled();
  const d = directory({
    providers: [provider],
    hub,
    entitlements: plan,
    now: () => now,
  });
  await d.saveConnection(ORG, USER, {
    provider: provider.id,
    account_id: 'inst_1',
    account_name: 'acme',
    secret: { token: 't' },
  });
  d.recordIdentity(provider.id, '42', ORG, USER, 'octo');
  d.putRepo(ORG, 'acme/app', { enabled: true });
  return {
    d,
    provider,
    hub,
    plan,
    advance: (ms: number) => {
      now += ms;
    },
    at: () => now,
  };
}

describe('automation refusals', () => {
  it('not_linked: told once per thread per hour, with the settings link (GitHub)', async () => {
    const { d, provider, hub, advance } = await setup();
    const t = { actor: { external_id: '99', login: 'stranger' } };
    expect(await d.trigger(trigger(t))).toMatchObject({
      kind: 'refused',
      code: 'automation.not_linked',
    });
    expect(provider.reports[0]!.update).toEqual({
      kind: 'refused',
      code: 'automation.not_linked',
      link: `${APP}/automation`,
    });
    await d.trigger(trigger(t));
    expect(provider.reports).toHaveLength(1);
    advance(3_600_001);
    await d.trigger(trigger(t));
    expect(provider.reports).toHaveLength(2);
    // Another thread is told at once.
    await d.trigger(trigger({ ...t, thread_key: 'github:acme/app#13' }));
    expect(provider.reports).toHaveLength(3);
    expect(hub.calls).toEqual([]);
  });

  it('not_linked (Slack): a signed link that records the identity once opened', async () => {
    const slack = new FakeProvider('slack');
    const { d, provider, hub } = await setup({ provider: slack });
    d.putRepo(ORG, 'acme/app', { enabled: true, slack_channels: ['C123'] });
    const t = trigger({
      provider: 'slack',
      actor: { external_id: 'T1:U9', login: 'sam' },
      repo: null,
      scope: 'C123',
      thread_key: 'slack:T1:C123:1700000000.0001',
    });
    await d.trigger(t);
    const u = provider.reports[0]!.update;
    expect(u.kind === 'refused' && u.code).toBe('automation.not_linked');
    const link = u.kind === 'refused' ? u.link! : '';
    expect(link.startsWith(`${APP}/automation/link?token=`)).toBe(true);
    const token = decodeURIComponent(link.split('token=')[1]!);
    // Another org can't use it; the right one links.
    await expect(d.link(token, 'org_2', 'user_2')).rejects.toThrow(/invalid/);
    expect(await d.link(token, ORG, 'user_2')).toEqual({
      provider: 'slack',
      login: 'sam',
    });
    expect(d.status(ORG, 'user_2').identities).toEqual([
      { provider: 'slack', login: 'sam' },
    ]);
    // Now it runs, on the channel's repo.
    const out = await d.trigger({ ...t, delivery_id: 'again' });
    expect(out.kind).toBe('started');
    expect(hub.inputs[0]).toMatchObject({
      repo: 'acme/app',
      user_id: 'user_2',
    });
  });

  it('not_allowed: the provider says no (no write access)', async () => {
    const { d, provider, hub } = await setup();
    provider.allow = false;
    await d.trigger(trigger());
    expect(provider.kinds()).toEqual(['refused:automation.not_allowed']);
    expect(hub.calls).toEqual([]);
  });

  it('not_enabled: the repo is off, or a scope maps to nothing', async () => {
    const { d, provider } = await setup();
    d.putRepo(ORG, 'acme/app', { enabled: false });
    await d.trigger(trigger());
    await d.trigger(
      trigger({ repo: null, scope: 'nowhere', thread_key: 'x:2' }),
    );
    expect(provider.kinds()).toEqual([
      'refused:automation.not_enabled',
      'refused:automation.not_enabled',
    ]);
  });

  it('plan.limit_reached: with the upgrade link', async () => {
    const { d, provider, plan, hub } = await setup();
    plan.allowed = false;
    await d.trigger(trigger());
    expect(provider.reports[0]!.update).toEqual({
      kind: 'refused',
      code: 'plan.limit_reached',
      link: 'https://theodore.test/pricing',
    });
    expect(hub.calls).toEqual([]);
  });

  it('no_target and other dispatch refusals', async () => {
    const { d, provider, hub } = await setup();
    hub.dispatchResult = { ok: false, code: 'automation.no_target' };
    await d.trigger(trigger());
    hub.dispatchResult = { ok: false, code: 'fleet.offline' };
    await d.trigger(trigger({ thread_key: 'github:acme/app#2' }));
    expect(provider.kinds()).toEqual([
      'accepted',
      'refused:automation.no_target',
      'accepted',
      'failed',
    ]);
    expect(d.runs(ORG, USER).map((r) => [r.status, r.error])).toEqual([
      ['failed', 'fleet.offline'],
      ['refused', 'automation.no_target'],
    ]);
  });

  it('drops what it can’t act on: unknown provider, no connection, duplicates', async () => {
    const { d, provider } = await setup();
    expect(await d.trigger(trigger({ provider: 'linear' }))).toEqual({
      kind: 'dropped',
      why: 'no_provider',
    });
    expect(await d.trigger(trigger({ account_id: 'other' }))).toEqual({
      kind: 'dropped',
      why: 'not_connected',
    });
    const t = trigger();
    await d.trigger(t);
    expect(await d.trigger(t)).toEqual({ kind: 'dropped', why: 'duplicate' });
    expect(provider.kinds()).toEqual(['accepted']);
  });

  it('forgets deliveries after 7 days', async () => {
    const { d, advance } = await setup();
    const t = trigger();
    await d.trigger(t);
    advance(7 * 24 * 3_600_000 + 1);
    await d.tick();
    // The same id again, a week later: a new delivery (a new thread here).
    expect(
      (await d.trigger({ ...t, thread_key: 'github:acme/app#99' })).kind,
    ).toBe('started');
  });
});

describe('automation threads', () => {
  it('start on a live thread is a follow-up; stop before dispatch just stops', async () => {
    const { d, hub, provider } = await setup();
    const first = await d.trigger(trigger());
    const run = (first as { run: string }).run;
    expect(await d.trigger(trigger({ task: 'more' }))).toEqual({
      kind: 'followup',
      run,
      ok: true,
    });
    expect(hub.calls.at(-1)).toBe(`send ${run} more`);
    expect(await d.trigger(trigger({ kind: 'stop', task: '' }))).toEqual({
      kind: 'stopped',
      run,
    });
    expect(hub.calls.at(-1)).toBe(`stop ${run}`);
    // A stop with no live run does nothing; a follow-up with none starts.
    expect(
      await d.trigger(trigger({ kind: 'stop', thread_key: 'none' })),
    ).toEqual({ kind: 'stopped', run: null });
    expect(
      (await d.trigger(trigger({ kind: 'followup', thread_key: 'new' }))).kind,
    ).toBe('started');
    expect(provider.kinds()).toEqual(['accepted', 'accepted']);
  });

  it('a PR thread pushes to its branch; an issue gets a draft PR', async () => {
    const { d, hub } = await setup();
    await d.trigger(
      trigger({
        thread_key: 'pr',
        source: {
          kind: 'github',
          url: 'https://github.com/acme/app/pull/5',
          title: 'PR',
          repo: 'acme/app',
          branch: 'feature',
          base: 'main',
        },
      }),
    );
    await d.trigger(trigger({ thread_key: 'issue' }));
    expect(hub.inputs.map((i) => i.source.ship)).toEqual(['push', 'draft_pr']);
    expect(hub.inputs[0]!.source).toMatchObject({
      branch: 'feature',
      base: 'main',
    });
  });

  it('stops one of the caller’s runs only', async () => {
    const { d, hub } = await setup();
    const { run } = (await d.trigger(trigger())) as { run: string };
    await expect(d.stopRun(ORG, 'user_2', run)).rejects.toThrow(/no such run/);
    await d.stopRun(ORG, USER, run);
    expect(hub.calls.at(-1)).toBe(`stop ${run}`);
  });
});

describe('automation schedules', () => {
  it('validates: 5 fields, an hour apart, a real timezone', async () => {
    const { d } = await setup();
    const base = { repo: 'acme/app', task: 'update deps', timezone: 'UTC' };
    expect(() =>
      d.createSchedule(ORG, USER, { ...base, cron: '* * * *' }),
    ).toThrow(/5 fields/);
    expect(() =>
      d.createSchedule(ORG, USER, { ...base, cron: '*/30 * * * *' }),
    ).toThrow(/an hour apart/);
    expect(() =>
      d.createSchedule(ORG, USER, {
        ...base,
        cron: '0 9 * * 1',
        timezone: 'Mars/Base',
      }),
    ).toThrow(/timezone/);
    const s = d.createSchedule(ORG, USER, { ...base, cron: '0 9 * * 1' });
    // Monday 9:00 UTC already passed at 12:00: next Monday.
    expect(s.next_run_ms).toBe(Date.UTC(2027, 0, 11, 9, 0));
    expect(d.schedules(ORG, USER)).toEqual([s]);
    expect(d.schedules(ORG, 'user_2')).toEqual([]);
    const u = d.updateSchedule(ORG, USER, s.id, { enabled: false });
    expect(u.next_run_ms).toBeNull();
    expect(() => d.updateSchedule(ORG, 'user_2', s.id, {})).toThrow(/no such/);
    d.deleteSchedule(ORG, USER, s.id);
    expect(d.schedules(ORG, USER)).toEqual([]);
  });

  it('tick: a due schedule becomes one run (draft PR), missed windows not replayed', async () => {
    const { d, hub, advance, at } = await setup();
    const s = d.createSchedule(ORG, USER, {
      repo: 'acme/app',
      task: 'update dependencies\nand open a PR',
      cron: '0 * * * *',
      timezone: 'UTC',
    });
    expect(s.next_run_ms).toBe(T0 + 3_600_000);
    // Five hours pass with no tick (a cron outage): one run, not five.
    advance(5 * 3_600_000 + 60_000);
    const { started } = await d.tick();
    expect(started).toHaveLength(1);
    expect(hub.inputs).toHaveLength(1);
    expect(hub.inputs[0]!.source).toMatchObject({
      kind: 'schedule',
      ship: 'draft_pr',
      repo: 'acme/app',
      url: `${APP}/automation?schedule=${s.id}`,
    });
    const run = d.runs(ORG, USER)[0]!;
    expect(run.provider).toBe('schedule');
    expect(run.thread_key).toBe(`schedule:${s.id}:${T0 + 3_600_000}`);
    const after = d.schedules(ORG, USER)[0]!;
    expect(after.last_run_id).toBe(run.id);
    expect(after.next_run_ms).toBe(Date.UTC(2027, 0, 4, 18, 0));
    expect(after.next_run_ms! > at()).toBe(true);
    // Nothing due: nothing new.
    expect((await d.tick()).started).toEqual([]);
    // Live runs' orgs are poked.
    expect(hub.calls.filter((c) => c.startsWith('poke'))).toEqual([
      'poke org_1',
      'poke org_1',
    ]);
  });

  it('tick: a schedule on a repo that is off, or without a plan, is refused', async () => {
    const { d, hub, plan, advance } = await setup();
    d.createSchedule(ORG, USER, {
      repo: 'acme/app',
      task: 't',
      cron: '0 * * * *',
    });
    plan.allowed = false;
    advance(3_600_000);
    await d.tick();
    expect(hub.inputs).toEqual([]);
    expect(d.runs(ORG, USER)[0]).toMatchObject({
      status: 'refused',
      error: 'plan.limit_reached',
    });
  });
});

describe('automation provider decisions', () => {
  it('maps a scope from the provider’s reply (Slack channel, Linear team)', async () => {
    const slack = new FakeProvider('slack');
    const { d, hub } = await setup({ provider: slack });
    d.putRepo(ORG, 'acme/app', { enabled: true, slack_channels: ['C7'] });
    const out = await d.trigger(
      trigger({
        provider: 'slack',
        repo: null,
        thread_key: 'slack:T1:C7:1',
        reply: { team: 'T1', channel: 'C7', thread_ts: '1' },
      }),
    );
    expect(out.kind).toBe('started');
    expect(hub.inputs[0]!.repo).toBe('acme/app');
  });

  it('re-keys a run to the thread_key its report returns', async () => {
    const slack = new FakeProvider('slack');
    slack.report = async (_run, _u, reply) => ({
      ...reply,
      thread_key: 'slack:T1:C7:999.1',
    });
    const { d, hub } = await setup({ provider: slack });
    const first = (await d.trigger(
      trigger({ provider: 'slack', thread_key: 'slack:cmd:trigger_1' }),
    )) as { run: string };
    expect(d.runs(ORG, USER)[0]!.thread_key).toBe('slack:T1:C7:999.1');
    // A reply in the real thread is a follow-up of that run.
    expect(
      await d.trigger(
        trigger({
          provider: 'slack',
          thread_key: 'slack:T1:C7:999.1',
          task: 'more',
        }),
      ),
    ).toEqual({ kind: 'followup', run: first.run, ok: true });
    expect(hub.calls.at(-1)).toBe(`send ${first.run} more`);
  });

  it('stores a rotated secret through the provider context', async () => {
    const { d } = await setup();
    await d.context('github').updateSecret!('inst_1', { token: 'rotated' });
    expect((await d.connection('github', 'inst_1'))?.secret).toEqual({
      token: 'rotated',
    });
    // Not a connection: nothing made.
    await d.context('github').updateSecret!('nope', { token: 'x' });
    expect(await d.connection('github', 'nope')).toBeNull();
  });
});

describe('automation connections', () => {
  it('keeps secrets sealed and lets only the org disconnect', async () => {
    const { d } = await setup();
    const row = d.store.connection('github', 'inst_1')!;
    expect(row.secret).not.toContain('t"');
    expect((await d.connection('github', 'inst_1'))?.secret).toEqual({
      token: 't',
    });
    expect(d.removeConnection('org_2', 'github', 'inst_1')).toBe(false);
    expect(d.removeConnection(ORG, 'github', 'inst_1')).toBe(true);
    expect(await d.connection('github', 'inst_1')).toBeNull();
  });

  it('repos: validated settings', async () => {
    const { d } = await setup();
    expect(() => d.putRepo(ORG, 'not a repo', { enabled: true })).toThrow();
    expect(() =>
      d.putRepo(ORG, 'a/b', { enabled: true, run_on: 'moon' }),
    ).toThrow();
    expect(
      d.putRepo(ORG, 'a/b', {
        enabled: true,
        run_on: 'computer_first',
        device_id: 'dev_1',
        linear_team: 'team_1',
        slack_channels: ['C1'],
      }),
    ).toEqual({
      repo: 'a/b',
      provider: 'github',
      enabled: true,
      run_on: 'computer_first',
      device_id: 'dev_1',
      agent: null,
      model: null,
      linear_team: 'team_1',
      slack_channels: ['C1'],
    });
    expect(d.repos(ORG).map((r) => r.repo)).toEqual(['a/b', 'acme/app']);
    expect(d.repos('org_2')).toEqual([]);
  });
});

describe('cloud quota', () => {
  it('a cloud host over quota is the plan limit, with the upgrade link', async () => {
    const { d, provider, hub } = await setup();
    hub.dispatchResult = { ok: false, code: 'fleet.quota_exceeded' };
    expect(await d.trigger(trigger())).toMatchObject({
      kind: 'refused',
      code: 'plan.limit_reached',
    });
    expect(provider.reports.at(-1)!.update).toEqual({
      kind: 'refused',
      code: 'plan.limit_reached',
      link: 'https://theodore.cloud/pricing',
    });
  });
});

describe('account deletion', () => {
  it('purgeUser drops the user; purgeOrg drops everything of the org', async () => {
    const { d } = await setup();
    d.recordIdentity('github', '7', 'org_2', 'user_2', 'bob');
    d.putRepo('org_2', 'bob/app', { enabled: true });

    d.purgeUser(USER);
    expect(d.status(ORG, USER).identities).toEqual([]);
    // The org's connection stays: others in the org may use it.
    expect(d.status(ORG, USER).connections).toHaveLength(1);

    d.purgeOrg(ORG);
    expect(d.status(ORG, USER).connections).toEqual([]);
    expect(d.repos(ORG)).toEqual([]);
    // Another org untouched.
    expect(d.status('org_2', 'user_2').identities).toEqual([
      { provider: 'github', login: 'bob' },
    ]);
    expect(d.repos('org_2')).toHaveLength(1);
  });
});
