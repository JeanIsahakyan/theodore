/**
 * The model chip. Every agent shows the one model it runs, with its effort
 * (no "default": what's shown is what runs); a row makes that agent the
 * one this box talks to. "Models" holds every model each CLI offers (older
 * versions one level down), "Effort" the levels the current model takes,
 * and ⌘⇧/ cycles the effort from the box the chip sits in. Model and effort
 * are the agent's settings, shared everywhere, except in a box that has its
 * own (a space's, New space's: `modelOf`, `onPickModel`, `effortOf`,
 * `onPickEffort`), which never writes a setting. The same chip sits in a
 * space's box and in the AI panel's.
 */
import { useEffect, useMemo, useRef } from 'react';
import { Check, ChevronDown, Gear } from '@gravity-ui/icons';
import { Button, Dropdown, Header, Separator } from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { AgentId, AgentModel, FleetAgent } from '../gen/contract';
import { useRootStore, useUi } from '../stores/context';
import type { RootStore } from '../stores/RootStore';
import {
  AGENT_NAME,
  agentModel,
  effortKey,
  effortLabel,
  findModel,
  nextEffort,
  setAgentEffort,
  setAgentModel,
  takesEffort,
} from './agentModel';
import { useAgentModels } from './useAgentModels';
import {
  agentBlock,
  effortBlock,
  modelBlock,
  setBy,
  type PolicyBlock,
} from './team/policy';

/** Claude Code's multi-agent mode, past Max: spaces only (`spaces.rs`). */
export const ULTRACODE = 'ultracode';
import { K } from './bits';

/** What an agent runs: its model, the levels that model takes, and the
 *  level in use. `model` is null only when the CLI lists nothing and none
 *  is set (Gemini without a model in Settings). */
export type Running = {
  model: AgentModel | null;
  /** `model` is one of the catalog's (not a name typed in Settings). */
  listed: boolean;
  efforts: string[];
  effort: string | null;
};

function rawEffort(store: RootStore, agent: AgentId): string | null {
  const v = store.models.settings.get(`user:${effortKey(agent)}`)?.value;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** What another device runs when nothing is picked (`FleetAgent`): stands
 *  in for this device's settings. */
export type HostDefaults = {
  model: string | null;
  effort: string | null;
};

/** The concrete model and effort `agent` runs with, given its catalog:
 *  `boxModel` when this box has one, else the setting (as typed when the
 *  catalog lacks it), else the catalog's first current model; `boxEffort`,
 *  else the effort set, when that model takes it, else the model's own
 *  default. `host`: another device's defaults instead of the settings. */
export function running(
  store: RootStore,
  agent: AgentId,
  catalog: AgentModel[] | undefined,
  boxModel?: string | null,
  boxEffort?: string | null,
  host?: HostDefaults,
): Running {
  const id = boxModel ?? (host ? host.model : agentModel(store, agent));
  const list = catalog ?? [];
  const typed: AgentModel | null = id
    ? {
        id,
        label: id,
        description: null,
        efforts: [],
        default_effort: null,
        older: false,
      }
    : null;
  // An alias (`opus`, `fable`) is the newest model of its family.
  const listedModel = id
    ? findModel(list, id)
    : (list.find((m) => !m.older) ?? list[0]);
  const model = listedModel ?? typed ?? null;
  const efforts = takesEffort(agent) ? (model?.efforts ?? []) : [];
  const set = boxEffort ?? (host ? host.effort : rawEffort(store, agent));
  // Picked in a space, kept everywhere (it runs at max outside spaces).
  if (agent === 'claude' && set === ULTRACODE && efforts.length) {
    return { model, listed: !!listedModel, efforts, effort: set };
  }
  const own = model?.default_effort;
  const effort =
    set && efforts.includes(set)
      ? set
      : own && efforts.includes(own)
        ? own
        : (efforts.find((e) => e === 'medium') ?? efforts[0] ?? null);
  return { model, listed: !!listedModel, efforts, effort };
}

const pickKey = (agent: AgentId, id: string) => `${agent}|${id}`;

/** An agent installed and on but not signed in on this computer: shown,
 *  never picked, with how to sign it in (`AgentStatus.sign_in_hint`). */
export type SignedOutAgent = { id: AgentId; hint: string | null };

/** A sign-in hint, its `command`s set in mono. */
export function SignInHint({
  hint,
  className,
}: {
  hint: string;
  className?: string;
}) {
  return (
    <span className={className}>
      {hint.split('`').map((part, i) =>
        i % 2 ? (
          <code key={i} className="font-mono">
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </span>
  );
}

function ModelItems({
  agent,
  models,
  current,
  refused,
}: {
  agent: AgentId;
  models: AgentModel[];
  current: string | null;
  /** The org's hint on a model its policy refuses ("Set by Acme"). */
  refused?: (agent: AgentId, model: string) => string | null;
}) {
  return models.map((m) => {
    const why = refused?.(agent, m.id) ?? null;
    return (
      <Dropdown.Item
        key={pickKey(agent, m.id)}
        id={pickKey(agent, m.id)}
        textValue={m.label}
        isDisabled={why != null}
        className="gap-2"
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{m.label}</span>
          {(why ?? m.description) && (
            <span className="truncate text-xs text-muted">
              {why ?? m.description}
            </span>
          )}
        </span>
        {m.id === current && <Check className="size-3.5 shrink-0" />}
      </Dropdown.Item>
    );
  });
}

export const AgentMenu = observer(function AgentMenu({
  agents,
  signedOut = [],
  selected,
  onSelect,
  isDisabled,
  ultracode,
  modelOf,
  onPickModel,
  effortOf,
  onPickEffort,
  host,
  policed,
}: {
  /** Offered: installed, enabled and not signed out. */
  agents: AgentId[];
  /** Installed and enabled, but not signed in: listed disabled with the
   *  hint, so it's clear why they can't be picked. */
  signedOut?: SignedOutAgent[];
  /** Another device's agents (a remote space's box, New space on another
   *  device): their models, levels and defaults stand in for this device's
   *  catalog and settings, and no setting is written or offered. */
  host?: FleetAgent[];
  /** The agent this box talks to (the first offered when null). */
  selected: AgentId | null;
  onSelect: (next: AgentId) => void;
  isDisabled?: boolean;
  /** A space's box: Claude also offers Ultracode, past Max. */
  ultracode?: boolean;
  /** This box's own model for an agent; `null` is that agent's setting. */
  modelOf?: (agent: AgentId) => string | null;
  /** A pick goes here instead of into the agent's setting. */
  onPickModel?: (agent: AgentId, model: string) => void;
  /** This box's own effort for an agent; `null` is that agent's setting. */
  effortOf?: (agent: AgentId) => string | null;
  /** An effort picked or cycled here: instead of the agent's setting. */
  onPickEffort?: (agent: AgentId, effort: string) => void;
  /** A space's box: agents, models and efforts the org's cached policy
   *  refuses are shown disabled, "Set by <org>" (docs/team.md). */
  policed?: boolean;
}) {
  const store = useRootStore();
  const policy = policed ? store.team.policy : null;
  const org = store.team.orgName;
  const agentRefused = (a: AgentId): string | null =>
    policy && agentBlock(org, policy, a) ? setBy(org) : null;
  const modelRefused = (a: AgentId, model: string): string | null =>
    policy && (agentBlock(org, policy, a) ?? modelBlock(org, policy, model))
      ? setBy(org)
      : null;
  const effortRefused = (effort: string): boolean =>
    !!policy && effortBlock(org, policy, effort) != null;
  const ui = useUi();
  const chip = useRef<HTMLSpanElement>(null);
  const local = useAgentModels(host ? [] : agents);
  const catalog: Partial<Record<AgentId, AgentModel[]>> = host
    ? Object.fromEntries(host.map((a) => [a.id, a.models]))
    : local;
  const defaults = (a: AgentId): HostDefaults | undefined => {
    const h = host?.find((x) => x.id === a);
    return host
      ? { model: h?.default_model ?? null, effort: h?.default_effort ?? null }
      : undefined;
  };
  const primary = selected ?? agents[0] ?? null;
  const now: Partial<Record<AgentId, Running>> = {};
  for (const a of agents) {
    now[a] = running(
      store,
      a,
      catalog[a],
      modelOf?.(a),
      effortOf?.(a),
      defaults(a),
    );
  }
  const cur = primary ? now[primary] : undefined;
  // What runs now, refused by the org: the chip says why.
  const curBlock: PolicyBlock | null =
    policy && primary
      ? (agentBlock(org, policy, primary) ??
        modelBlock(org, policy, cur?.model?.id ?? null) ??
        effortBlock(org, policy, cur?.effort ?? null))
      : null;
  const levels = useMemo(
    () =>
      ultracode && primary === 'claude' && cur?.efforts.length
        ? [...cur.efforts, ULTRACODE]
        : (cur?.efforts ?? []),
    [cur?.efforts, primary, ultracode],
  );
  // ⌘⇧/ skips the levels the org refuses.
  const cycle = useMemo(
    () =>
      policy ? levels.filter((l) => !effortBlock(org, policy, l)) : levels,
    [levels, policy, org],
  );

  // What's shown is what runs: once its catalog is in, an agent with no
  // model or effort set gets the one shown. A model that's set stays as
  // written, alias or not: `running` only reads it through the catalog, and
  // a pick for one agent reruns this for them all. The setting's own, not a
  // box's: a box with its own effort (a space's, New space's) writes no
  // setting.
  const fill =
    onPickEffort || host
      ? ''
      : agents
          .map((a) => {
            const r = running(store, a, catalog[a]);
            return r.listed && r.model
              ? `${a}|${r.model.id}|${r.effort ?? ''}`
              : '';
          })
          .join(',');
  useEffect(() => {
    for (const part of fill.split(',')) {
      const [a, id, effort] = part.split('|') as [AgentId, string, string];
      if (!a || !id) continue;
      if (agentModel(store, a) === null) setAgentModel(store, a, id);
      if (effort && rawEffort(store, a) !== effort) {
        setAgentEffort(store, a, effort);
      }
    }
  }, [fill, store]);

  // The latest closures, for the key below.
  // Another device's shown effort stands in for this one's setting.
  const shown = host ? (cur?.effort ?? null) : undefined;
  const box = useRef({ effortOf, onPickEffort, shown });
  box.current = { effortOf, onPickEffort, shown };

  // ⌘⇧/ in the box this chip sits in: the next effort.
  useEffect(() => {
    if (!primary || !cycle.length || isDisabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey && e.shiftKey && e.code === 'Slash')) return;
      const active = document.activeElement;
      if (!active || active === document.body) return;
      let scope = chip.current?.parentElement ?? null;
      for (let i = 0; scope && i < 4; i++, scope = scope.parentElement) {
        if (scope.contains(active)) {
          e.preventDefault();
          const own = box.current;
          const at =
            own.effortOf?.(primary) ??
            (own.shown !== undefined ? own.shown : rawEffort(store, primary));
          const next = nextEffort(at, cycle);
          if (own.onPickEffort && next) own.onPickEffort(primary, next);
          else if (own.shown === undefined) {
            setAgentEffort(store, primary, next);
          }
          return;
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [store, primary, cycle, isDisabled]);

  const switchTo = (agent: AgentId) => {
    if (agent !== primary) onSelect(agent);
  };
  const pick = (key: string) => {
    const [agent, id] = key.split('|') as [AgentId, string];
    if (!agent || !id) return;
    if (onPickModel) {
      // This box's model only: the agent's settings stay as they are, and the
      // chip shows the model's own default for a level it doesn't take.
      onPickModel(agent, id);
      // A level of its own the new model doesn't take: its default instead.
      const own = effortOf?.(agent);
      if (own && onPickEffort) {
        const next = running(
          store,
          agent,
          catalog[agent],
          id,
          own,
          defaults(agent),
        ).effort;
        if (next && next !== own) onPickEffort(agent, next);
      }
    } else if (!host) {
      setAgentModel(store, agent, id);
      // A level the new model doesn't take: its own default instead.
      setAgentEffort(
        store,
        agent,
        running(store, agent, catalog[agent], id).effort,
      );
    }
    switchTo(agent);
  };

  return (
    <span ref={chip} className="flex min-w-[6.5rem] shrink">
      <Dropdown>
        <Button
          size="sm"
          variant="tertiary"
          aria-label="Model"
          isDisabled={isDisabled}
          // Squeezed by a running turn's Stop / Queue / Send now, it keeps
          // enough room for a short model name, never a bare chevron.
          className={`min-w-[6.5rem] shrink gap-1.5 rounded-full px-3 text-xs ${curBlock ? 'policy-blocked text-warning' : ''}`}
        >
          <span className="min-w-0 truncate" title={curBlock?.message}>
            {primary ? (cur?.model?.label ?? AGENT_NAME[primary]) : 'agent'}
            {cur?.effort && (
              <span className="agent-effort text-muted">
                {' '}
                {effortLabel(cur.effort)}
              </span>
            )}
          </span>
          <ChevronDown className="size-3 shrink-0 text-muted" />
        </Button>
        <Dropdown.Popover placement="top start" className="min-w-64">
          <Dropdown.Menu
            aria-label="Model and effort"
            onAction={(key) => {
              const k = String(key);
              if (k === 'settings') {
                ui.go({ name: 'settings', page: 'agents' });
              } else if (k.startsWith('use:')) switchTo(k.slice(4) as AgentId);
            }}
          >
            {agents
              .filter((a) => now[a]?.model)
              .map((a) => {
                const r = now[a]!;
                const why = agentRefused(a);
                return (
                  <Dropdown.Item
                    key={a}
                    id={`use:${a}`}
                    textValue={r.model!.label}
                    isDisabled={why != null}
                    className="items-baseline gap-2"
                  >
                    <span className="min-w-0 truncate">{r.model!.label}</span>
                    <span className="min-w-0 flex-1 truncate text-xs text-muted">
                      {why ?? (r.effort ? effortLabel(r.effort) : '')}
                    </span>
                    {a === primary && (
                      <Check className="size-3.5 shrink-0 self-center" />
                    )}
                  </Dropdown.Item>
                );
              })}
            {signedOut.map((a) => (
              <Dropdown.Item
                key={`out:${a.id}`}
                id={`out:${a.id}`}
                textValue={`${AGENT_NAME[a.id]}: not signed in`}
                isDisabled
                className="gap-2"
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">
                    {AGENT_NAME[a.id]}
                    <span className="text-xs text-muted"> · not signed in</span>
                  </span>
                  {a.hint && (
                    <SignInHint
                      hint={a.hint}
                      className="text-xs whitespace-normal text-muted"
                    />
                  )}
                </span>
              </Dropdown.Item>
            ))}
            <Separator className="my-1" />
            <Dropdown.SubmenuTrigger>
              <Dropdown.Item id="models" textValue="Models" className="gap-2">
                <span className="flex-1">Models</span>
                <Dropdown.SubmenuIndicator />
              </Dropdown.Item>
              <Dropdown.Popover placement="right top" className="min-w-64">
                <Dropdown.Menu
                  aria-label="Models"
                  onAction={(k) => pick(String(k))}
                >
                  {agents
                    .filter((a) => (catalog[a] ?? []).length > 0)
                    .map((a) => {
                      const list = catalog[a] ?? [];
                      const current = now[a]?.model?.id ?? null;
                      const older = list.filter((m) => m.older);
                      return (
                        <Dropdown.Section key={a} id={`models:${a}`}>
                          <Header className="flex items-center gap-1.5 px-2 pt-1.5 text-xs text-muted">
                            {AGENT_NAME[a]}
                          </Header>
                          <ModelItems
                            agent={a}
                            models={list.filter((m) => !m.older)}
                            current={current}
                            refused={policy ? modelRefused : undefined}
                          />
                          {older.length ? (
                            <Dropdown.SubmenuTrigger>
                              <Dropdown.Item
                                id={`older:${a}`}
                                textValue="Earlier versions"
                                className="gap-2"
                              >
                                <span className="flex-1 text-muted">
                                  Earlier versions
                                </span>
                                <Dropdown.SubmenuIndicator />
                              </Dropdown.Item>
                              <Dropdown.Popover placement="right top">
                                <Dropdown.Menu
                                  aria-label={`Earlier ${AGENT_NAME[a]} models`}
                                  onAction={(k) => pick(String(k))}
                                >
                                  <ModelItems
                                    agent={a}
                                    models={older}
                                    current={current}
                                    refused={policy ? modelRefused : undefined}
                                  />
                                </Dropdown.Menu>
                              </Dropdown.Popover>
                            </Dropdown.SubmenuTrigger>
                          ) : null}
                        </Dropdown.Section>
                      );
                    })}
                </Dropdown.Menu>
              </Dropdown.Popover>
            </Dropdown.SubmenuTrigger>
            {primary && levels.length ? (
              <Dropdown.SubmenuTrigger>
                <Dropdown.Item id="effort" textValue="Effort" className="gap-2">
                  <span className="flex-1">Effort</span>
                  <span className="text-xs text-muted">
                    {cur?.effort ? effortLabel(cur.effort) : ''}
                  </span>
                  <Dropdown.SubmenuIndicator />
                </Dropdown.Item>
                <Dropdown.Popover placement="right top">
                  <Dropdown.Menu
                    aria-label="Effort"
                    onAction={(k) =>
                      onPickEffort
                        ? onPickEffort(primary, String(k))
                        : setAgentEffort(store, primary, String(k))
                    }
                  >
                    {levels.map((l) => (
                      <Dropdown.Item
                        key={l}
                        id={l}
                        textValue={effortLabel(l)}
                        isDisabled={effortRefused(l)}
                        className="gap-2"
                      >
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span>{effortLabel(l)}</span>
                          {effortRefused(l) && (
                            <span className="text-xs text-muted">
                              {setBy(org)}
                            </span>
                          )}
                          {l === ULTRACODE && (
                            <span className="text-xs text-muted">
                              Several agents · uses far more
                            </span>
                          )}
                        </span>
                        {l === cur?.effort && (
                          <Check className="size-3.5 shrink-0" />
                        )}
                      </Dropdown.Item>
                    ))}
                  </Dropdown.Menu>
                </Dropdown.Popover>
              </Dropdown.SubmenuTrigger>
            ) : null}
            {/* Another device's agents: its settings aren't this one's. */}
            {host ? null : <Separator className="my-1" />}
            {host ? null : (
              <Dropdown.Item id="settings" textValue="Edit" className="gap-2">
                <Gear className="size-3.5 text-muted" />
                <span className="flex-1 text-muted">Edit</span>
                {levels.length > 0 && (
                  <span className="flex items-center gap-1.5 text-xs text-muted">
                    <K>⌘⇧/</K> Cycle effort
                  </span>
                )}
              </Dropdown.Item>
            )}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    </span>
  );
});
