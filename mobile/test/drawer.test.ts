import { describe, expect, it } from 'vitest';
import type {
  ComputerSpaceView,
  ConnectionState,
  SpaceView,
} from '../src/fleet/types';
import type { MirroredSubSpace } from '../src/gen/fleet';
import {
  computerSpaceDot,
  computerSubSummary,
  dayGroup,
  drawerClosesOn,
  drawerSections,
  initials,
  isTracked,
  refreshNote,
  rowDetail,
  rowKey,
  spaceDot,
  swipeOpensOn,
  type DrawerSection,
} from '../src/ui/drawer';

const spaceSections = (list: SpaceView[], now: number, q = '') =>
  drawerSections(list, [], now, q);

const c = (
  id: string,
  over: Partial<ComputerSpaceView> = {},
): ComputerSpaceView => ({
  hostDevice: 'dev_mac',
  hostName: 'mac-A',
  space: id,
  name: id,
  title: `Title ${id}`,
  project: 'theodore',
  status: 'idle',
  mode: 'edit',
  activeAt: 1,
  online: true,
  subSpaces: [],
  ...over,
});

const space = (id: string, over: Partial<SpaceView> = {}): SpaceView => ({
  space: id,
  hostDevice: 'mac',
  hostName: 'mac-A',
  originDevice: '',
  projectName: 'theodore',
  name: id,
  branch: '',
  status: 'idle',
  mode: 'edit',
  lastReply: null,
  question: null,
  startedHere: true,
  error: null,
  ...over,
});

// Local noon, so day boundaries don't depend on the machine's zone.
const now = new Date(2026, 10, 15, 12, 0, 0).getTime();
const at = (day: number, hour = 9) =>
  new Date(2026, 10, day, hour, 0, 0).getTime();

describe('dayGroup', () => {
  it('groups by local day', () => {
    expect(dayGroup(at(15, 0), now)).toBe('Today');
    expect(dayGroup(at(14, 23), now)).toBe('Yesterday');
    expect(dayGroup(at(14, 0), now)).toBe('Yesterday');
    expect(dayGroup(at(13), now)).toBe('Previous 7 days');
    expect(dayGroup(at(7), now)).toBe('Previous 7 days');
    expect(dayGroup(at(6), now)).toBe('Older');
    expect(dayGroup(undefined, now)).toBe('Older');
  });
});

describe("drawerSections, the phone's own spaces", () => {
  it('lists newest first, in day sections, empty ones left out', () => {
    const list = [
      space('old', { activeAt: at(1) }),
      space('today-early', { activeAt: at(15, 8) }),
      space('yesterday', { activeAt: at(14) }),
      space('today-late', { activeAt: at(15, 11) }),
      space('unknown'),
    ];
    expect(
      spaceSections(list, now).map((s) => [
        s.title,
        s.data.map((x) => x.space),
      ]),
    ).toEqual([
      ['Today', ['today-late', 'today-early']],
      ['Yesterday', ['yesterday']],
      ['Older', ['old', 'unknown']],
    ]);
  });

  it('filters by title, project or host', () => {
    const list = [
      space('a', { name: 'Fix login', activeAt: at(15) }),
      space('b', { name: '', branch: 'feat/x', projectName: 'cloud' }),
      space('c', { name: 'Docs', hostName: 'linux-box' }),
    ];
    const ids = (q: string) =>
      spaceSections(list, now, q).flatMap((s) => s.data.map((x) => x.space));
    expect(ids('LOGIN')).toEqual(['a']);
    expect(ids('feat')).toEqual(['b']);
    expect(ids('cloud')).toEqual(['b']);
    expect(ids('linux')).toEqual(['c']);
    expect(ids('  ')).toEqual(['a', 'b', 'c']);
    expect(ids('nothing')).toEqual([]);
  });
});

describe('spaceDot', () => {
  it('shows waiting before running, failed in red, nothing when quiet', () => {
    expect(spaceDot(space('a', { status: 'waiting' }))).toBe('waiting');
    expect(
      spaceDot(
        space('a', {
          status: 'running',
          question: { askId: 'q', space: 'a', from: '', questions: [] },
        }),
      ),
    ).toBe('waiting');
    expect(spaceDot(space('a', { status: 'starting' }))).toBe('running');
    expect(spaceDot(space('a', { status: 'running' }))).toBe('running');
    expect(spaceDot(space('a', { status: 'failed' }))).toBe('failed');
    expect(spaceDot(space('a', { status: 'idle' }))).toBeNull();
    expect(spaceDot(space('a', { status: 'stopped' }))).toBeNull();
  });
});

describe('swipeOpensOn', () => {
  it('opens on Home and a space, not on pushed screens', () => {
    expect(swipeOpensOn('/')).toBe(true);
    expect(swipeOpensOn('/space/x')).toBe(true);
    expect(swipeOpensOn('/space/a%20b?x=1')).toBe(true);
    // A computer's own space is a root screen too (☰, no Back)…
    expect(swipeOpensOn('/computer/dev_1/abc')).toBe(true);
    // …its sub-spaces are pushed.
    expect(swipeOpensOn('/sub-space/dev_1/abc')).toBe(false);
    expect(swipeOpensOn('/devices')).toBe(false);
    expect(swipeOpensOn('/settings')).toBe(false);
    expect(swipeOpensOn('/settings/about')).toBe(false);
    expect(swipeOpensOn('/sub-space/a/b')).toBe(false);
    expect(swipeOpensOn('/start')).toBe(false);
  });
});

describe('initials', () => {
  it('reads a name, else the email', () => {
    expect(initials('Jean Isahakyan')).toBe('JI');
    expect(initials('Ada Byron Lovelace')).toBe('AL');
    expect(initials('jean')).toBe('JE');
    expect(initials(null, 'ji@vk.com')).toBe('J');
    expect(initials(null)).toBe('?');
  });
});

describe('drawerClosesOn', () => {
  it('a pick that opens a page closes the drawer', () => {
    expect(drawerClosesOn('/', '/space/rs_1')).toBe(true);
    expect(drawerClosesOn('/space/rs_1', '/devices')).toBe(true);
    expect(drawerClosesOn('/', '/settings')).toBe(true);
  });

  it('a sheet opened from it leaves it open, and so does coming back', () => {
    expect(drawerClosesOn('/', '/accounts-sheet')).toBe(false);
    expect(drawerClosesOn('/space/rs_1', '/model-picker?space=rs_1')).toBe(
      false,
    );
    expect(drawerClosesOn('/accounts-sheet', '/')).toBe(false);
    expect(drawerClosesOn('/activity-sheet?space=rs_1', '/space/rs_1')).toBe(
      false,
    );
  });

  it('the same route: nothing', () => {
    expect(drawerClosesOn('/', '/')).toBe(false);
  });
});

describe("drawerSections, one list with the computers' spaces", () => {
  const rows = (sections: DrawerSection[]) =>
    sections.map((s) => [s.title, s.data.map(rowKey)]);

  it('merges both kinds into the day sections, newest first', () => {
    const own = [
      space('rs_today', { activeAt: at(15, 8) }),
      space('rs_old', { activeAt: at(1) }),
    ];
    const listed = [
      c('late', { activeAt: at(15, 11) }),
      c('yday', { activeAt: at(14), hostDevice: 'dev_b', hostName: 'mac-B' }),
      c('gone', { activeAt: at(2), online: false }),
    ];
    expect(rows(drawerSections(own, listed, now))).toEqual([
      ['Today', ['dev_mac/late', 'rs_today']],
      ['Yesterday', ['dev_b/yday']],
      ['Older', ['dev_mac/gone', 'rs_old']],
    ]);
  });

  it('shows a space the phone tracks once, as its own row', () => {
    const own = [space('rs_1', { activeAt: at(15, 8) })];
    const listed = [
      c('local', { fleetSpace: 'rs_1', activeAt: at(15, 11) }),
      c('other', { activeAt: at(15, 10) }),
      c('other', { activeAt: at(15, 10) }),
    ];
    const list = drawerSections(own, listed, now).flatMap((s) => s.data);
    expect(list.map(rowKey)).toEqual(['dev_mac/other', 'rs_1']);
    expect(isTracked(list[1]!)).toBe(true);
  });

  it('keeps a tracked space nested on its computer out, and its listing too', () => {
    const own = [space('rs_child', { activeAt: at(15), nested: true })];
    const listed = [c('child', { fleetSpace: 'rs_child', activeAt: at(15) })];
    expect(drawerSections(own, listed, now)).toEqual([]);
  });

  it("puts the phone's own row first on the same time", () => {
    const t = at(15, 9);
    expect(
      drawerSections(
        [space('rs_1', { activeAt: t })],
        [c('a', { activeAt: t })],
        now,
      )
        .flatMap((s) => s.data)
        .map(rowKey),
    ).toEqual(['rs_1', 'dev_mac/a']);
  });

  it('searches both kinds: title, name, project or computer', () => {
    const own = [space('rs_1', { name: 'Fix login', activeAt: at(15) })];
    const listed = [
      c('a', { hostName: 'studio', activeAt: at(15) }),
      c('b', { project: 'site', activeAt: at(15) }),
    ];
    const ids = (q: string) =>
      drawerSections(own, listed, now, q).flatMap((s) => s.data.map(rowKey));
    expect(ids('STUDIO')).toEqual(['dev_mac/a']);
    expect(ids('site')).toEqual(['dev_mac/b']);
    expect(ids('title b')).toEqual(['dev_mac/b']);
    expect(ids('login')).toEqual(['rs_1']);
    expect(ids('mac-a')).toEqual(['rs_1', 'dev_mac/b']);
    expect(ids('nothing')).toEqual([]);
  });
});

describe('rowDetail', () => {
  it('names the computer, offline, and the live sub-spaces', () => {
    expect(rowDetail('Zhan-mac', true, null)).toBe('Zhan-mac');
    expect(rowDetail('Zhan-mac', false, null)).toBe('Zhan-mac, offline');
    expect(rowDetail('Zhan-mac', true, '2 sub-spaces, 1 running')).toBe(
      'Zhan-mac · 2 sub-spaces, 1 running',
    );
  });
});

describe('computerSpaceDot', () => {
  it('dots by the listed status', () => {
    expect(computerSpaceDot(c('a', { status: 'question' }))).toBe('waiting');
    expect(computerSpaceDot(c('a', { status: 'setting_up' }))).toBe('running');
    expect(computerSpaceDot(c('a', { status: 'failed' }))).toBe('failed');
    expect(computerSpaceDot(c('a'))).toBeNull();
  });
});

describe('computerSubSummary', () => {
  const sub = (status: string): MirroredSubSpace => ({
    space: status,
    parent: 'a',
    title: status,
    status,
    mode: 'edit',
    done: false,
  });
  const of = (subSpaces: MirroredSubSpace[]) =>
    computerSubSummary({
      hostDevice: 'dev_mac',
      hostName: 'mac-A',
      space: 'a',
      name: 'a',
      title: 'A',
      project: '',
      status: 'idle',
      mode: null,
      activeAt: 0,
      online: true,
      subSpaces,
    });
  it('counts the live ones, with those running or waiting', () => {
    expect(of([])).toBeNull();
    expect(of([sub('idle')])).toBe('1 sub-space');
    expect(of([sub('running'), sub('setting_up'), sub('question')])).toBe(
      '3 sub-spaces, 2 running, 1 waiting',
    );
    expect(of([sub('idle'), { ...sub('x'), done: true }])).toBe('1 sub-space');
  });
});

describe('drawerSections, top-level only', () => {
  it('leaves out a space its host lists as a sub-space', () => {
    const list = [
      space('top', { activeAt: at(15) }),
      space('child', { activeAt: at(15), nested: true }),
    ];
    expect(
      spaceSections(list, now).flatMap((s) => s.data.map((x) => x.space)),
    ).toEqual(['top']);
  });
});

describe('refreshNote', () => {
  const OFF = 'Not connected';
  const note = (
    refreshError: string | null,
    connection: ConnectionState,
    refreshing = false,
  ) => refreshNote({ refreshError, refreshing, connection, offlineText: OFF });
  it('says "not connected" only while the link is down', () => {
    expect(note(OFF, 'connecting')).toBe(OFF);
    expect(note(OFF, 'off')).toBe(OFF);
    expect(note(OFF, 'connected')).toBeNull();
  });
  it('keeps other notes, and hides all while pulling', () => {
    expect(note("Couldn't list the spaces on mac-A.", 'connected')).toBe(
      "Couldn't list the spaces on mac-A.",
    );
    expect(note(OFF, 'connecting', true)).toBeNull();
    expect(note(null, 'off')).toBeNull();
  });
});
