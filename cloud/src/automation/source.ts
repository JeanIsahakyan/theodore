/**
 * The automation device's signed request bodies. A `start_space` carries
 * `source` (protocol 15, docs/automation.md "On the wire"). src/mcp/crypto.ts
 * `opInOrder` doesn't write `source`, so a start is written here in Rust's
 * field order, `source` after `attachments` and left out when absent
 * (`skip_serializing_if = "Option::is_none"`). test/fleet-source.test.ts
 * checks the bytes against the Rust vectors.
 */
import type {
  FleetMode,
  RemoteOp,
  RemoteRequest,
  SpaceSource as WireSource,
} from '../gen/fleet';
import { requestBody } from '../mcp/crypto';
import type { SpaceSource } from './types';

export type StartSpaceOp = Extract<RemoteOp, { op: 'start_space' }>;

/** A `start_space` with the automation's `source` (generated type). */
export type StartSpaceWithSource = StartSpaceOp;

/** `SpaceSource` in the Rust struct's field order. */
export function sourceInOrder(s: SpaceSource | WireSource): SpaceSource {
  return {
    kind: s.kind,
    url: s.url,
    title: s.title,
    repo: s.repo,
    branch: s.branch ?? null,
    base: s.base ?? null,
    ship: s.ship,
    run_id: s.run_id,
  };
}

/**
 * The op as serde writes `RemoteOp::StartSpace`: every field in order,
 * absent options `null`, `attachments` `[]`, `machine` (protocol 15),
 * then `source` only if set (protocol 15).
 */
export function startSpaceInOrder(
  op: StartSpaceWithSource,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    op: 'start_space',
    space: op.space,
    project_id: op.project_id,
    goal: op.goal,
    mode: op.mode,
    agent: op.agent ?? null,
    model: op.model ?? null,
    effort: op.effort ?? null,
    parent: op.parent ?? null,
    depth: op.depth,
    attachments: op.attachments ?? [],
    machine: op.machine ?? null,
  };
  if (op.source) out.source = sourceInOrder(op.source);
  return out;
}

/** The start the automation sends: Edit, top level, on `github:<repo>`. */
export function automationStart(o: {
  space: string;
  repo: string;
  goal: string;
  agent: string | null;
  model: string | null;
  source: SpaceSource;
}): StartSpaceWithSource {
  const mode: FleetMode = 'edit';
  return {
    op: 'start_space',
    space: o.space,
    project_id: `github:${o.repo}`,
    goal: o.goal,
    mode,
    agent: o.agent,
    model: o.model,
    effort: null,
    parent: null,
    depth: 0,
    attachments: [],
    source: o.source,
  };
}

export type AutomationRequest = Omit<RemoteRequest, 'op'> & {
  op: StartSpaceWithSource | Exclude<RemoteOp, { op: 'start_space' }>;
};

/** A request's JSON text, as `serde_json::to_string(&RemoteRequest)`. */
export function automationRequestBody(req: AutomationRequest): string {
  if (req.op.op !== 'start_space') return requestBody(req as RemoteRequest);
  return JSON.stringify({
    req_id: req.req_id,
    origin_device: req.origin_device,
    target_device: req.target_device,
    target_key: req.target_key,
    issued_at_ms: req.issued_at_ms,
    op: startSpaceInOrder(req.op),
  });
}
