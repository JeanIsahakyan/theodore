/** Automation fixtures for tests. */
import type {
  AutomationRepo,
  AutomationRun,
  AutomationSchedule,
  AutomationStatus,
} from '../gen/contract';

export const automationStatus = (
  over: Partial<AutomationStatus> = {},
): AutomationStatus => ({
  available: true,
  signed_in: true,
  entitled: true,
  upgrade_url: 'https://theodore.cloud/pricing',
  device: {
    id: 'dev_auto',
    name: 'Theodore Automation',
    fingerprint: 'auto aaaa bbbb cccc',
  },
  connections: [
    {
      provider: 'github',
      account_id: '123',
      account_name: 'acme',
      connected_ms: 1,
    },
  ],
  identities: [{ provider: 'github', login: 'octo' }],
  computer: {
    device_id: 'dev_me',
    name: 'My Mac',
    fingerprint: 'mine 1111 2222 3333',
    runs_automation: false,
    pinned_without_auto: false,
    accepts_remote: true,
    connected: true,
  },
  ...over,
});

export const automationRepo = (
  over: Partial<AutomationRepo> = {},
): AutomationRepo => ({
  repo: 'acme/web',
  provider: 'github',
  enabled: false,
  run_on: 'cloud_first',
  device_id: null,
  agent: null,
  model: null,
  linear_team: null,
  slack_channels: [],
  ...over,
});

export const automationSchedule = (
  over: Partial<AutomationSchedule> = {},
): AutomationSchedule => ({
  id: 'sch_1',
  repo: 'acme/web',
  cron: '0 9 * * 1',
  timezone: 'Europe/Berlin',
  task: 'update dependencies and open a PR',
  enabled: true,
  run_on: 'cloud_first',
  device_id: null,
  next_run_ms: null,
  last_run_id: null,
  ...over,
});

export const automationRun = (
  over: Partial<AutomationRun> = {},
): AutomationRun => ({
  id: 'run_1',
  provider: 'github',
  repo: 'acme/web',
  title: 'acme/web#3: Fix login',
  url: 'https://github.com/acme/web/issues/3',
  status: 'running',
  space: 'rs_1',
  device: { id: 'dev_c', kind: 'cloud', name: 'Cloud' },
  pr_url: null,
  error: null,
  created_ms: 1,
  updated_ms: Date.now(),
  local_space: null,
  ...over,
});
