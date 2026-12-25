/** Settings → Organization → Audit: what members' spaces did (names, ids
 *  and counts only), filtered by member and dates, a page at a time, and
 *  exported as CSV or JSON. */
import { useEffect, useState } from 'react';
import { ArrowDownToLine } from '@gravity-ui/icons';
import {
  Button,
  Input,
  Label,
  ListBox,
  Select,
  TextField,
} from '@heroui/react';
import type {
  AuditFormat,
  AuditKind,
  AuditRow,
  TeamMember,
} from '../../gen/contract';
import { api } from '../../core/api';
import { openExternal } from '../../core/openExternal';
import { Btn, Spinner } from '../bits';
import {
  auditQuery,
  teamErrorText,
  toolCounts,
  type AuditFilter,
} from './team';

const ALL = '__all';

export const KIND_LABEL: Record<AuditKind, string> = {
  space_started: 'Space started',
  turn: 'Turn',
  shipped: 'Shipped',
  space_archived: 'Archived',
  policy_blocked: 'Blocked by policy',
};

/** "claude · opus · edit · high", what's known of it. */
export function runText(r: AuditRow): string {
  return [r.agent, r.model, r.mode, r.effort].filter(Boolean).join(' · ');
}

export function AuditTab({ members }: { members: TeamMember[] }) {
  const [filter, setFilter] = useState<AuditFilter>({
    user: null,
    from: '',
    to: '',
  });
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exported, setExported] = useState<string | null>(null);

  // A new filter: its first page.
  useEffect(() => {
    let live = true;
    api
      .teamAudit(auditQuery(filter))
      .then((page) => {
        if (!live) return;
        setRows(page.events ?? []);
        setCursor(page.cursor ?? null);
        setError(null);
      })
      .catch((e) => live && setError(teamErrorText(e)));
    return () => {
      live = false;
    };
  }, [filter]);
  const loadMore = () => {
    setLoading(true);
    void api
      .teamAudit(auditQuery(filter, cursor))
      .then((page) => {
        setRows((cur) => [...(cur ?? []), ...(page.events ?? [])]);
        setCursor(page.cursor ?? null);
      })
      .catch((e) => setError(teamErrorText(e)))
      .finally(() => setLoading(false));
  };

  const exportAs = (format: AuditFormat) => {
    setExported(null);
    void api
      .teamAuditExport({ query: auditQuery(filter), format })
      .then((path) => path && setExported(path))
      .catch(() => {});
  };

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <Select
          aria-label="Member"
          value={filter.user ?? ALL}
          onChange={(v) => {
            if (v == null) return;
            const k = String(v);
            setFilter((f) => ({ ...f, user: k === ALL ? null : k }));
          }}
          className="w-52"
        >
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox selectionMode="single">
              {[
                { id: ALL, label: 'Every member' },
                ...members.map((m) => ({
                  id: m.user_id,
                  label: m.email || m.name || m.user_id,
                })),
              ].map((o) => (
                <ListBox.Item key={o.id} id={o.id} textValue={o.label}>
                  {o.label}
                  <ListBox.ItemIndicator />
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
        <TextField
          type="date"
          value={filter.from}
          onChange={(v) => setFilter((f) => ({ ...f, from: v }))}
          className="w-40"
        >
          <Label className="text-xs text-muted">From</Label>
          <Input />
        </TextField>
        <TextField
          type="date"
          value={filter.to}
          onChange={(v) => setFilter((f) => ({ ...f, to: v }))}
          className="w-40"
        >
          <Label className="text-xs text-muted">To</Label>
          <Input />
        </TextField>
        <span className="flex-1" />
        <Btn
          tone="tertiary"
          icon={<ArrowDownToLine className="size-4" />}
          onPress={() => exportAs('csv')}
        >
          Export CSV
        </Btn>
        <Btn
          tone="tertiary"
          icon={<ArrowDownToLine className="size-4" />}
          onPress={() => exportAs('json')}
        >
          Export JSON
        </Btn>
      </div>
      {exported && (
        <span className="text-xs text-muted">
          Saved to <span className="font-mono">{exported}</span>
        </span>
      )}
      {error && <span className="text-xs text-danger">{error}</span>}
      {rows === null ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <span className="text-sm text-muted">No events for this filter.</span>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-separator">
          <table className="org-audit w-full text-left text-xs">
            <thead className="bg-default text-muted">
              <tr>
                {[
                  'Time',
                  'Member',
                  'Event',
                  'Space',
                  'Project',
                  'Where',
                  'Agent',
                  'PR',
                  'Tools',
                ].map((h) => (
                  <th
                    key={h}
                    className="whitespace-nowrap px-3 py-2 font-medium"
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-separator">
                  <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                    {new Date(r.at).toLocaleString()}
                  </td>
                  <td className="px-3 py-2">{r.email ?? r.user_id ?? ''}</td>
                  <td
                    className={`whitespace-nowrap px-3 py-2 ${r.kind === 'policy_blocked' ? 'text-warning' : ''}`}
                  >
                    {KIND_LABEL[r.kind] ?? r.kind}
                  </td>
                  <td
                    className="max-w-48 truncate px-3 py-2"
                    title={r.space_title ?? r.space_id}
                  >
                    {r.space_title ?? r.space_id}
                  </td>
                  <td className="px-3 py-2">{r.project ?? ''}</td>
                  <td className="whitespace-nowrap px-3 py-2">
                    {r.where === 'cloud' ? 'Cloud' : 'Computer'}
                    {r.device_name ? ` · ${r.device_name}` : ''}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 font-mono">
                    {runText(r)}
                  </td>
                  <td className="px-3 py-2">
                    {r.pr_url && (
                      <button
                        type="button"
                        className="text-accent hover:underline"
                        onClick={() => openExternal(r.pr_url!)}
                      >
                        {r.pr_url.replace(/^.*\/pull\//, '#')}
                      </button>
                    )}
                  </td>
                  <td className="px-3 py-2 text-muted">
                    {toolCounts(r.tools)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {cursor && (
        <Button
          size="sm"
          variant="ghost"
          className="self-start"
          isPending={loading}
          onPress={loadMore}
        >
          Load more
        </Button>
      )}
    </section>
  );
}
