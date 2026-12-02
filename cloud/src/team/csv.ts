/**
 * The audit log as CSV (RFC 4180): a header row, CRLF line ends, a field
 * quoted when it holds `"`, `,`, CR or LF, quotes doubled. `tools` is
 * `name:count;name:count`. A text cell starting with `=`, `+`, `-`, `@`,
 * tab or CR gets a leading `'`, so a spreadsheet never runs it as a formula
 * (a space title is whatever a member typed).
 */
import type { AuditRow } from './types';

export const CSV_COLUMNS = [
  'id',
  'at',
  'user_id',
  'email',
  'kind',
  'space_id',
  'space_title',
  'project',
  'where',
  'device_name',
  'agent',
  'model',
  'mode',
  'effort',
  'pr_url',
  'tools',
] as const;

export function csvField(v: string | number | null): string {
  if (v === null) return '';
  if (typeof v === 'number') return String(v);
  let s = v;
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const toolsCell = (tools: Record<string, number> | null) =>
  tools === null
    ? null
    : Object.entries(tools)
        .map(([name, n]) => `${name}:${n}`)
        .join(';');

export function auditCsv(rows: readonly AuditRow[]): string {
  const lines = [CSV_COLUMNS.join(',')];
  for (const r of rows) {
    lines.push(
      CSV_COLUMNS.map((c) =>
        csvField(c === 'tools' ? toolsCell(r.tools) : r[c]),
      ).join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}
