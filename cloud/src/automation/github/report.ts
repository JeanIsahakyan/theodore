/**
 * Reporting back on GitHub (docs/automation.md "Reporting back"): one
 * comment per run, created on the first update, edited for every one after.
 *
 * ```text
 * accepted ─▶ 👀 on the triggering comment (or the issue / PR)
 *          ─▶ POST /repos/{o}/{r}/issues/{n}/comments ─▶ comment_id
 * later    ─▶ PATCH /repos/{o}/{r}/issues/comments/{comment_id}
 *             (404: the comment was deleted ─▶ POST a new one)
 * ```
 *
 * The comment shows the latest status plus what is known so far (space
 * link, device, PR link), so an edit never loses the PR link. Everything
 * the next call needs rides in the reply state.
 */
import type { RunUpdate, RunView } from '../types';
import { cut } from './mention';

/** GitHub caps a comment at 65 536 characters; the rest is a few lines. */
const MAX_SUMMARY = 60_000;

/** What the provider keeps between `report` calls (the run's `reply`). */
export interface GitHubReply {
  installation_id: string;
  /** "owner/repo". */
  repo: string;
  /** Issue or PR number. */
  number: number;
  /** The comment that triggered the run, for the 👀 reaction. */
  trigger_comment?: { id: number; kind: 'issue' | 'review' };
  /** Our status comment, once posted. */
  comment_id?: number;
  space_url?: string;
  device_name?: string;
  pr_url?: string;
}

/** Marks our comments (also lets a reader find the run). */
export function marker(run_id: string): string {
  return `<!-- theodore:run:${run_id} -->`;
}

export const MARKER_RE = /<!-- theodore:run:[^>]*-->/;

const REFUSALS: Record<
  Extract<RunUpdate, { kind: 'refused' }>['code'],
  (repo: string) => [string, string]
> = {
  'automation.not_linked': () => [
    "Your GitHub account isn't linked to Theodore yet.",
    'Link your account',
  ],
  'automation.not_allowed': (repo) => [
    `Only people with write access to ${repo} can ask me to work on it.`,
    'Learn more',
  ],
  'automation.not_enabled': (repo) => [
    `Automation is off for ${repo}.`,
    'Turn it on in Theodore',
  ],
  'automation.no_target': () => [
    'No cloud host or computer is available to run this right now.',
    'Open Theodore settings',
  ],
  'plan.limit_reached': () => [
    'Automation is part of Theodore Pro and Team.',
    'Upgrade',
  ],
  'team.policy_blocked': () => [
    "Your organization's policy caps your cloud hours. Ask an admin to raise it.",
    'Open Theodore settings',
  ],
};

/** The reply state with what this update teaches us. */
export function remember(reply: GitHubReply, update: RunUpdate): GitHubReply {
  const next = { ...reply };
  if (update.kind === 'started') {
    next.space_url = update.space_url;
    next.device_name = update.device_name;
  }
  if (update.kind === 'question') next.space_url = update.space_url;
  if (update.kind === 'pr') next.pr_url = update.pr_url;
  if (update.kind === 'finished' && update.pr_url) next.pr_url = update.pr_url;
  return next;
}

function link(text: string, url: string | null | undefined): string {
  return url ? `[${text}](${url})` : text;
}

function quote(text: string): string {
  return text
    .trim()
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
}

/** The comment's Markdown for this update, given what `remember` kept. */
export function render(
  run: RunView,
  update: RunUpdate,
  r: GitHubReply,
): string {
  const lines: string[] = [];
  const where =
    run.device?.kind === 'cloud'
      ? 'in the cloud'
      : r.device_name
        ? `on ${r.device_name}`
        : null;
  switch (update.kind) {
    case 'accepted':
      lines.push(
        `👀 On it${r.space_url ? ` — ${link('open the space', r.space_url)}` : '.'}`,
      );
      break;
    case 'started':
      lines.push(
        `🏃 Running ${where ?? 'in the cloud'} — ${link('open the space', r.space_url)}`,
      );
      break;
    case 'question':
      lines.push(
        '❓ Waiting for an answer:',
        '',
        quote(update.text),
        '',
        `${link('Answer in Theodore', r.space_url)}.`,
      );
      break;
    case 'pr':
      lines.push(`🔀 Opened ${update.pr_url}`);
      break;
    case 'finished': {
      lines.push('✅ Done.');
      const summary = cut(update.summary.trim(), MAX_SUMMARY);
      if (summary) lines.push('', summary);
      break;
    }
    case 'failed':
      lines.push(`❌ Failed (\`${update.code}\`).`);
      break;
    case 'stopped':
      lines.push('⏹️ Stopped.');
      break;
    case 'refused': {
      const [why, cta] = REFUSALS[update.code](run.repo);
      lines.push(
        `🚫 ${why}${update.link ? ` ${link(cta, update.link)}.` : ''}`,
      );
      break;
    }
  }
  // What is known so far, below the status (not repeated where it is the status).
  const facts: string[] = [];
  if (r.pr_url && update.kind !== 'pr') facts.push(`Pull request: ${r.pr_url}`);
  if (
    r.space_url &&
    !['accepted', 'started', 'question'].includes(update.kind)
  ) {
    facts.push(link('Space', r.space_url) + (where ? ` (${where})` : ''));
  }
  if (facts.length) lines.push('', ...facts.map((f) => `- ${f}`));
  lines.push('', marker(run.id));
  return lines.join('\n');
}
