/** Automation's words and rules (docs/automation.md "Desktop"): the cloud's
 *  error codes as sentences, the cron presets of the schedule editor, run
 *  statuses as chips. No React, no store: tested on their own. */
import type {
  AutomationProvider,
  AutomationRun,
  AutomationRunStatus,
  AutomationSourceKind,
} from '../../gen/contract';
import { CommandFailure } from '../../core/api';

/** A failure as the automation pages show it: the code and a sentence. */
export interface AutomationError {
  code: string;
  message: string;
}

const SENTENCES: Record<string, string> = {
  'automation.not_linked':
    'Your account at that provider isn’t linked to Theodore yet.',
  'automation.not_allowed':
    'Only people with write access to the repo can start automation.',
  'automation.not_enabled': 'Automation is off for this repo.',
  'automation.no_target':
    'Neither a cloud machine nor one of your computers could take the run.',
  'automation.fingerprint_mismatch':
    'The fingerprints didn’t match, so nothing was trusted. Try again in a minute.',
  'automation.unknown_device':
    'The cloud doesn’t see this computer in your devices yet. Turn on Devices and try again.',
  'automation.no_org': 'Pick an organization in Account first.',
  'automation.bad_signature': 'The provider’s request couldn’t be verified.',
  'plan.limit_reached':
    'Your plan doesn’t include this. Automation comes with Pro and Team.',
  'cloud.offline': 'Theodore can’t reach the cloud. Check your connection.',
  'cloud.unavailable': 'Automation isn’t available in this build.',
  'cloud.not_found': 'Automation isn’t switched on for this cloud yet.',
  'cloud.unauthorized':
    'The cloud didn’t accept your sign-in. Sign in again in Account.',
  'cloud.forbidden': 'Your account isn’t allowed to do that here.',
  'cloud.rate_limited': 'Too many requests. Try again in a minute.',
  'cloud.malformed': 'The cloud sent an answer Theodore can’t read.',
  account_required: 'Sign in to your Theodore account first.',
  account: 'Your Theodore session couldn’t be refreshed. Try again.',
  not_found: 'Not found.',
};

/** The sentence for a code: ours, else the core's own words (an `invalid`
 *  says why), else a generic one with the code. */
export function errorSentence(e: AutomationError): string {
  const known = SENTENCES[e.code];
  if (known) return known;
  if (e.code.startsWith('fleet.'))
    return `The computer couldn’t take it (${e.message || e.code}).`;
  return e.message || 'Something went wrong.';
}

/** Any rejection as an `AutomationError`. */
export function toAutomationError(e: unknown): AutomationError {
  if (e instanceof CommandFailure) return { code: e.code, message: e.message };
  if (e && typeof e === 'object' && 'code' in e && 'message' in e)
    return {
      code: String((e as { code: unknown }).code),
      message: String((e as { message: unknown }).message),
    };
  return { code: 'internal', message: String(e) };
}

/** A run's refusal or failure code, as a sentence for the row. */
export function runErrorSentence(code: string): string {
  return errorSentence({ code, message: code });
}

export const PROVIDER_NAME: Record<AutomationProvider, string> = {
  github: 'GitHub',
  linear: 'Linear',
  slack: 'Slack',
};

export const PROVIDER_HINT: Record<AutomationProvider, string> = {
  github:
    'Install the Theodore app on your repos: “@theodore fix it” or the theodore label starts a run.',
  linear:
    'Assign an issue to Theodore or label it theodore; issues run on the repo you map their team to.',
  slack:
    '/theodore <task> or @Theodore in a channel you map to a repo; follow-ups in the thread.',
};

export const SOURCE_NAME: Record<AutomationSourceKind, string> = {
  github: 'GitHub',
  linear: 'Linear',
  slack: 'Slack',
  schedule: 'Schedule',
  other: 'Other',
};

export const STATUS_LABEL: Record<AutomationRunStatus, string> = {
  queued: 'Queued',
  starting: 'Starting',
  running: 'Running',
  waiting: 'Waiting for you',
  idle: 'Idle',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
  refused: 'Refused',
  other: 'Unknown',
};

export type ChipColor = 'default' | 'accent' | 'success' | 'warning' | 'danger';

export const STATUS_COLOR: Record<AutomationRunStatus, ChipColor> = {
  queued: 'default',
  starting: 'accent',
  running: 'accent',
  waiting: 'warning',
  idle: 'default',
  done: 'success',
  failed: 'danger',
  stopped: 'default',
  refused: 'danger',
  other: 'default',
};

/** A run that can still be stopped. */
export function isLive(run: Pick<AutomationRun, 'status'>): boolean {
  return ['queued', 'starting', 'running', 'waiting', 'idle'].includes(
    run.status,
  );
}

// ── schedules ────────────────────────────────────────────────────────────

export type CronPreset = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'custom';

/** The editor's state for a cron: a preset with a time (and a weekday or a
 *  day of the month), or the cron as typed. */
export interface CronChoice {
  preset: CronPreset;
  hour: number;
  minute: number;
  /** 0 = Sunday … 6 = Saturday (`weekly`). */
  weekday: number;
  /** 1 … 28 (`monthly`). */
  day: number;
  /** The cron as typed (`custom`). */
  custom: string;
}

export const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

export const PRESET_LABEL: Record<CronPreset, string> = {
  daily: 'Every day',
  weekdays: 'Every weekday',
  weekly: 'Every week',
  monthly: 'Every month',
  custom: 'Custom (cron)',
};

export const DEFAULT_CHOICE: CronChoice = {
  preset: 'weekly',
  hour: 9,
  minute: 0,
  weekday: 1,
  day: 1,
  custom: '0 9 * * 1',
};

/** The cron for a choice. */
export function toCron(c: CronChoice): string {
  const m = `${c.minute} ${c.hour}`;
  switch (c.preset) {
    case 'daily':
      return `${m} * * *`;
    case 'weekdays':
      return `${m} * * 1-5`;
    case 'weekly':
      return `${m} * * ${c.weekday}`;
    case 'monthly':
      return `${m} ${c.day} * *`;
    case 'custom':
      return c.custom.trim().split(/\s+/).join(' ');
  }
}

const int = (s: string, lo: number, hi: number): number | null =>
  /^\d{1,2}$/.test(s) && +s >= lo && +s <= hi ? +s : null;

/** The choice a cron reads as: a preset when it is one, else `custom`. */
export function fromCron(cron: string): CronChoice {
  const custom = { ...DEFAULT_CHOICE, preset: 'custom' as const, custom: cron };
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return custom;
  const [mi, h, dom, mon, dow] = f as [string, string, string, string, string];
  const minute = int(mi, 0, 59);
  const hour = int(h, 0, 23);
  if (minute == null || hour == null || mon !== '*') return custom;
  const base = { ...DEFAULT_CHOICE, minute, hour, custom: cron };
  if (dom === '*' && dow === '*') return { ...base, preset: 'daily' };
  if (dom === '*' && dow === '1-5') return { ...base, preset: 'weekdays' };
  const wd = dom === '*' ? int(dow, 0, 7) : null;
  if (wd != null) return { ...base, preset: 'weekly', weekday: wd % 7 };
  const d = dow === '*' ? int(dom, 1, 28) : null;
  if (d != null) return { ...base, preset: 'monthly', day: d };
  return custom;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "Every Monday at 9:00", "Every day at 18:30", or the cron itself. */
export function describeCron(cron: string): string {
  const c = fromCron(cron);
  const at = `at ${c.hour}:${pad(c.minute)}`;
  switch (c.preset) {
    case 'daily':
      return `Every day ${at}`;
    case 'weekdays':
      return `Every weekday ${at}`;
    case 'weekly':
      return `Every ${WEEKDAYS[c.weekday]} ${at}`;
    case 'monthly':
      return `Every month on the ${ordinal(c.day)} ${at}`;
    case 'custom':
      return `cron ${cron}`;
  }
}

function ordinal(n: number): string {
  const s =
    n % 10 === 1 && n !== 11
      ? 'st'
      : n % 10 === 2 && n !== 12
        ? 'nd'
        : n % 10 === 3 && n !== 13
          ? 'rd'
          : 'th';
  return `${n}${s}`;
}

/** Five fields of cron characters (the cloud checks the ranges and the
 *  ≥ 1 h spacing). */
export function looksLikeCron(cron: string): boolean {
  const f = cron.trim().split(/\s+/);
  return f.length === 5 && f.every((x) => /^[\d*,\-/]+$/.test(x));
}

/** This computer's timezone. */
export function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Every IANA timezone this runtime knows, `current` included. */
export function timezones(current: string): string[] {
  let all: string[] = [];
  try {
    const intl = Intl as unknown as {
      supportedValuesOf?: (k: string) => string[];
    };
    all = intl.supportedValuesOf?.('timeZone') ?? [];
  } catch {
    all = [];
  }
  if (!all.length) all = ['UTC', localTimezone()];
  return all.includes(current) ? all : [current, ...all];
}

/** "in 3 h", "in 2 days": when a schedule runs next. */
export function untilWords(ms: number, now = Date.now()): string {
  const left = ms - now;
  if (left <= 60_000) return 'soon';
  const min = Math.round(left / 60_000);
  if (min < 60) return `in ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `in ${h} h`;
  return `in ${Math.round(h / 24)} days`;
}

/** "3 min ago" for a run's last change. */
export function agoWords(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** `owner/repo` of a GitHub project, else null. */
export function projectRepo(p: {
  repo: { host: string; owner: string; name: string };
}): string | null {
  return p.repo.host === 'github' ? `${p.repo.owner}/${p.repo.name}` : null;
}

/** Slack channels as typed ("#dev, ops") ─▶ ["dev", "ops"]. */
export function parseChannels(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((c) => c.replace(/^#/, '').trim())
    .filter(Boolean);
}
