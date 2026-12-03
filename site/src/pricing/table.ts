/** The comparison table, built from the one plan catalog. Prices and limits
 *  there are placeholders until cloud-spaces measures cost per container
 *  hour: change them in cloud/src/plans/contract.ts only, this page follows. */
import { MACHINE_WEIGHT, PLANS, type PlanId, type PlanSpec } from '@plans';
import {
  capitalize,
  formatBytes,
  formatDays,
  formatHours,
  formatUsd,
} from './format';

export const PLAN_ORDER: PlanId[] = ['free', 'pro', 'team'];

export const plans = (): PlanSpec[] => PLAN_ORDER.map((id) => PLANS[id]);

export interface Row {
  label: string;
  /** One cell per plan, in `PLAN_ORDER`. */
  cells: string[];
}

export interface Group {
  title: string;
  rows: Row[];
}

const YES = 'Included';
const NO = '—';

const perPlan = (f: (p: PlanSpec) => string): string[] => plans().map(f);
const pooled = (p: PlanSpec, text: string) =>
  p.perSeat ? `${text} per seat, pooled` : text;

/** Price of a column: `$20`, with its unit under it. */
export function priceOf(p: PlanSpec): { amount: string; unit: string } {
  if (p.priceCents === 0) return { amount: formatUsd(0), unit: 'forever' };
  return {
    amount: formatUsd(p.priceCents),
    unit: p.perSeat ? 'per seat / month' : 'per month',
  };
}

export function overageOf(p: PlanSpec): string {
  return p.limits.overage
    ? `${formatUsd(p.overageCentsPerHour)} per hour`
    : 'Stops at the limit';
}

export function comparison(): Group[] {
  return [
    {
      title: 'Your devices',
      rows: [
        {
          label: 'Devices',
          cells: perPlan((p) => `${p.limits.devices} per person`),
        },
        {
          label: 'Space history on your phone',
          cells: perPlan((p) => formatDays(p.limits.historyDays)),
        },
        {
          label: 'Files between devices',
          cells: perPlan(
            (p) =>
              `Up to ${formatBytes(p.limits.fileMaxBytes)}, kept ${formatDays(p.limits.fileRetentionDays)}`,
          ),
        },
      ],
    },
    {
      title: 'Cloud spaces',
      rows: [
        {
          label: 'Cloud hours per month',
          cells: perPlan((p) =>
            pooled(p, formatHours(p.limits.cloudMinutesPerMonth)),
          ),
        },
        {
          label: 'Parallel cloud spaces',
          cells: perPlan((p) =>
            pooled(p, String(p.limits.parallelCloudSpaces)),
          ),
        },
        {
          label: 'Machine sizes',
          cells: perPlan((p) => p.limits.machines.map(capitalize).join(', ')),
        },
        { label: 'Past the included hours', cells: perPlan(overageOf) },
        {
          label: 'Automation (GitHub, Linear, Slack, schedules)',
          cells: perPlan((p) => (p.limits.automation ? YES : NO)),
        },
      ],
    },
    {
      title: 'For teams',
      rows: [
        ...[
          'Organization and roles',
          'Shared inbox',
          'Shared skills and config',
          'Policies',
          '30-day agent audit log',
        ].map((label) => ({
          label,
          cells: perPlan((p) => (p.limits.teamFeatures ? YES : NO)),
        })),
        {
          label: 'Self-host licence (FSL)',
          cells: perPlan((p) => (p.selfHostLicence ? 'On request' : NO)),
        },
      ],
    },
  ];
}

/** What a large machine counts as, from the catalog's weights. */
export const LARGE_WEIGHT = MACHINE_WEIGHT.large;
