/**
 * The words of the thread's one status message (docs/automation.md
 * "Reporting back"), in Slack mrkdwn. Plain `text` only: it reads the same
 * in notifications, the thread and screen readers.
 */

import type { RunUpdate, RunView } from '../types';

/** Slack caps `text` at 40k; a summary longer than this is cut. */
export const SUMMARY_MAX = 3000;

/** Escape the three characters Slack treats as markup. */
export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** `<url|label>`; a URL that isn't http(s) is left out. */
function link(url: string | null | undefined, label: string): string {
  if (!url || !/^https?:\/\//.test(url)) return esc(label);
  return `<${url.replace(/[<>|]/g, encodeURIComponent)}|${esc(label)}>`;
}

function cut(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export function updateText(run: RunView, update: RunUpdate): string {
  const repo = run.repo ? `\`${esc(run.repo)}\`` : 'this repo';
  switch (update.kind) {
    case 'accepted':
      return '👀 On it';
    case 'started':
      return run.device?.kind === 'computer' && update.device_name
        ? `⚙️ Running on ${esc(update.device_name)} — ${link(update.space_url, 'open in Theodore')}`
        : `⚙️ Running in the cloud — ${link(update.space_url, 'open in Theodore')}`;
    case 'question':
      return `❓ Waiting for an answer: ${esc(cut(update.text, SUMMARY_MAX))} — ${link(update.space_url, 'answer in Theodore')}`;
    case 'pr':
      return `🔀 Opened ${link(update.pr_url, update.pr_url)}`;
    case 'finished': {
      const summary = update.summary.trim()
        ? esc(cut(update.summary.trim(), SUMMARY_MAX))
        : 'Done.';
      return update.pr_url
        ? `✅ ${summary}\n${link(update.pr_url, update.pr_url)}`
        : `✅ ${summary}`;
    }
    case 'failed':
      return `❌ Failed (\`${esc(update.code)}\`)`;
    case 'stopped':
      return '⏹️ Stopped';
    case 'refused':
      switch (update.code) {
        case 'automation.not_linked':
          return `🔗 Link your Slack account to Theodore first: ${link(update.link, 'link it')}, then ask again.`;
        case 'automation.not_allowed':
          return `🚫 You can't start work on ${repo}.`;
        case 'automation.not_enabled':
          return run.repo
            ? `⚪ Automation is off for ${repo}. ${link(update.link, 'Turn it on')}, then ask again.`
            : `⚪ No repo for this channel. Use \`/theodore owner/repo <task>\` or ${link(update.link, 'map this channel to a repo')}.`;
        case 'automation.no_target':
          return '💤 Nowhere to run this: no cloud host and no computer online.';
        case 'plan.limit_reached':
          return `⭐ Automation needs Theodore Pro or Team. ${link(update.link, 'Upgrade')}`;
        case 'team.policy_blocked':
          return "🛑 Your organization's policy caps your cloud hours. Ask an admin to raise it.";
      }
  }
}
