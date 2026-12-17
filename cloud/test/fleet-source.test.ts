// Protocol 15: a `start_space` may carry a `source` (an automation run,
// docs/automation.md). The hub accepts 14; the vectors carry it. The
// routing rule (a start with a source only to 15+) is the core slice's.
import { describe, expect, it } from 'vitest';
import vectors from '../src/gen/fleet-vectors.json';
import type { RemoteRequest } from '../src/gen/fleet';
import { PROTOCOL_VERSION } from '../src/fleet/limits';
import { peekRequest } from '../src/fleet/wire';
import {
  automationRequestBody,
  type AutomationRequest,
} from '../src/automation/source';

describe('start_space source (protocol 15)', () => {
  it('speaks protocol 15 or newer', () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(15);
  });

  it('routes both vectors as starts', () => {
    for (const v of [vectors.start_space, vectors.start_space_source]) {
      expect(peekRequest(v.body)).toMatchObject({
        op: 'start_space',
        space: 'rs_vector',
      });
    }
  });

  it('leaves the source out of a start without one', () => {
    expect(vectors.start_space.body).not.toContain('source');
    const op = (JSON.parse(vectors.start_space_source.body) as RemoteRequest)
      .op;
    if (op.op !== 'start_space') throw new Error('not a start');
    // Same field names and order as `SpaceSource` in automation/types.ts.
    expect(Object.keys(op.source ?? {})).toEqual([
      'kind',
      'url',
      'title',
      'repo',
      'branch',
      'base',
      'ship',
      'run_id',
    ]);
  });

  it('the automation device writes the same bytes as Rust', () => {
    for (const v of [vectors.start_space, vectors.start_space_source]) {
      const req = JSON.parse(v.body) as AutomationRequest;
      expect(automationRequestBody(req)).toBe(v.body);
    }
  });
});
