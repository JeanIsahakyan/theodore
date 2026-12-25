/**
 * Every field a `/v1/team/*` body or query carries, checked: type, length,
 * enum. Anything off is `400 cloud.bad_request` naming the field.
 */
import { CloudError } from '../errors';
import {
  AUDIT_KINDS,
  EFFORTS,
  MODES,
  ROLES,
  WHERES,
  type Assignee,
  type AuditEvent,
  type Policy,
  type Role,
} from './types';

export const bad = (message: string) =>
  new CloudError(400, 'cloud.bad_request', message);

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** UTF-8 size of `s`. */
export const bytes = (s: string) => new TextEncoder().encode(s).byteLength;

/** A required string, 1..`max` chars. */
export function str(o: Obj, name: string, max: number): string {
  const v = o[name];
  if (typeof v !== 'string' || v === '' || v.length > max) {
    throw bad(`${name} must be a string of 1 to ${max} characters`);
  }
  return v;
}

/** A string or null, ≤ `max` chars (absent counts as null). */
export function strOrNull(o: Obj, name: string, max: number): string | null {
  const v = o[name];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > max) {
    throw bad(`${name} must be null or a string of at most ${max} characters`);
  }
  return v;
}

export function oneOf<T extends string>(
  v: unknown,
  name: string,
  values: readonly T[],
): T {
  if (typeof v !== 'string' || !(values as readonly string[]).includes(v)) {
    throw bad(`${name} must be one of ${values.join(', ')}`);
  }
  return v as T;
}

export const role = (o: Obj) => oneOf<Role>(o.role, 'role', ROLES);

/** Loose on purpose: WorkOS checks the address for real when it sends. */
const EMAIL = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

export function email(o: Obj): string {
  const v = str(o, 'email', 254).trim();
  if (!EMAIL.test(v)) throw bad('email is not an email address');
  return v;
}

export function orgName(o: Obj): string {
  const v = str(o, 'name', 128).trim();
  if (v === '') throw bad('name must not be blank');
  return v;
}

/** WorkOS ids and the like: no slashes, no spaces. */
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export function id(v: string, name: string): string {
  if (!ID.test(v)) throw bad(`${name} is not a valid id`);
  return v;
}

const REPO =
  /^github:[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const PR =
  /^github:[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,9}$/;

export const MAX_REPOS = 200;

export function repos(o: Obj): string[] {
  const v = o.repos;
  if (!Array.isArray(v) || v.length > MAX_REPOS) {
    throw bad(`repos must be a list of at most ${MAX_REPOS}`);
  }
  for (const r of v) {
    if (typeof r !== 'string' || !REPO.test(r)) {
      throw bad('each repo must be github:owner/name');
    }
  }
  return [...new Set(v as string[])];
}

export function pr(o: Obj): string {
  const v = o.pr;
  if (typeof v !== 'string' || !PR.test(v)) {
    throw bad('pr must be github:owner/name#number');
  }
  return v;
}

/** `null` unassigns. */
export function assignee(o: Obj): Assignee | null {
  if (!('assignee' in o)) throw bad('assignee is required (null unassigns)');
  const v = o.assignee;
  if (v === null) return null;
  if (!isObj(v)) throw bad('assignee must be an object or null');
  if (v.kind === 'user') {
    return { kind: 'user', user_id: id(str(v, 'user_id', 128), 'user_id') };
  }
  if (v.kind === 'agent') {
    return {
      kind: 'agent',
      runner_user_id: id(str(v, 'runner_user_id', 128), 'runner_user_id'),
    };
  }
  throw bad('assignee.kind must be user or agent');
}

export const SKILL_NAME = /^[a-z0-9-]{1,64}$/;
export const MAX_SKILL_BODY = 32 * 1024;
export const MAX_SKILLS = 100;

export function skillName(v: string): string {
  if (!SKILL_NAME.test(v)) throw bad('skill name must match [a-z0-9-]{1,64}');
  return v;
}

export function skill(o: Obj): { description: string; body: string } {
  const description = o.description;
  if (typeof description !== 'string' || description.length > 1024) {
    throw bad('description must be a string of at most 1024 characters');
  }
  const body = o.body;
  if (typeof body !== 'string' || bytes(body) > MAX_SKILL_BODY) {
    throw bad('body must be a string of at most 32 KiB');
  }
  return { description, body };
}

export const MAX_CONFIG = 32 * 1024;

/** `null` clears. Text: no NUL. */
export function configYaml(o: Obj): string | null {
  if (!('yaml' in o)) throw bad('yaml is required (null clears)');
  const v = o.yaml;
  if (v === null) return null;
  if (typeof v !== 'string' || bytes(v) > MAX_CONFIG || v.includes('\0')) {
    throw bad('yaml must be text of at most 32 KiB, or null');
  }
  return v;
}

function names(o: Obj, name: string, maxItems: number): string[] | null {
  const v = o[name];
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length > maxItems) {
    throw bad(`${name} must be null or a list of at most ${maxItems}`);
  }
  for (const x of v) {
    if (typeof x !== 'string' || x === '' || x.length > 128) {
      throw bad(`each of ${name} must be a string of 1 to 128 characters`);
    }
  }
  return [...new Set(v as string[])];
}

/** Hours in a month, rounded up: a cap above it means nothing. */
const MAX_HOURS = 10_000;

function hours(v: unknown, name: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_HOURS) {
    throw bad(
      `${name} must be null or a number of hours from 0 to ${MAX_HOURS}`,
    );
  }
  return v;
}

/** An absent field is null (`member_overrides`: `{}`); a wrong type is refused. */
export function policy(o: Obj): Policy {
  const modes = names(o, 'modes', MODES.length);
  if (modes) for (const m of modes) oneOf(m, 'modes', MODES);
  const maxEffort =
    o.max_effort === undefined || o.max_effort === null
      ? null
      : oneOf(o.max_effort, 'max_effort', EFFORTS);
  const overrides = o.member_overrides ?? {};
  if (!isObj(overrides) || Object.keys(overrides).length > 1000) {
    throw bad('member_overrides must be an object of at most 1000 members');
  }
  const member_overrides: Policy['member_overrides'] = {};
  for (const [user, v] of Object.entries(overrides)) {
    id(user, 'member_overrides key');
    if (!isObj(v)) throw bad('each member override must be an object');
    member_overrides[user] =
      'cloud_hours' in v
        ? { cloud_hours: hours(v.cloud_hours, 'cloud_hours') }
        : {};
  }
  return {
    agents: names(o, 'agents', 20),
    models: names(o, 'models', 100),
    modes: modes as Policy['modes'],
    max_effort: maxEffort,
    cloud_hours_per_member: hours(
      o.cloud_hours_per_member,
      'cloud_hours_per_member',
    ),
    member_overrides,
  };
}

export const MAX_AUDIT_BATCH = 100;

export function auditEvents(o: Obj): AuditEvent[] {
  const v = o.events;
  if (!Array.isArray(v) || v.length > MAX_AUDIT_BATCH) {
    throw bad(`events must be a list of at most ${MAX_AUDIT_BATCH}`);
  }
  return v.map((e, i) => {
    if (!isObj(e)) throw bad(`events[${i}] must be an object`);
    return auditEvent(e);
  });
}

function auditEvent(e: Obj): AuditEvent {
  const at = e.at;
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
    throw bad('at must be epoch milliseconds');
  }
  const prUrl = strOrNull(e, 'pr_url', 512);
  if (prUrl !== null && !/^https:\/\/\S+$/.test(prUrl)) {
    throw bad('pr_url must be an https URL');
  }
  return {
    id: id(str(e, 'id', 128), 'id'),
    at,
    kind: oneOf(e.kind, 'kind', AUDIT_KINDS),
    space_id: str(e, 'space_id', 128),
    space_title: strOrNull(e, 'space_title', 512),
    project: strOrNull(e, 'project', 256),
    where: oneOf(e.where, 'where', WHERES),
    device_name: strOrNull(e, 'device_name', 128),
    agent: strOrNull(e, 'agent', 64),
    model: strOrNull(e, 'model', 128),
    mode: strOrNull(e, 'mode', 32),
    effort: strOrNull(e, 'effort', 32),
    pr_url: prUrl,
    tools: tools(e.tools),
  };
}

/** Tool name ─▶ how many calls; no arguments, ever. */
function tools(v: unknown): Record<string, number> | null {
  if (v === undefined || v === null) return null;
  if (!isObj(v) || Object.keys(v).length > 200) {
    throw bad('tools must be null or an object of at most 200 tools');
  }
  const out: Record<string, number> = {};
  for (const [name, n] of Object.entries(v)) {
    if (name === '' || name.length > 128 || /[;:\n\r]/.test(name)) {
      throw bad('a tool name must be 1 to 128 characters, no ; or :');
    }
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
      throw bad('a tool count must be a whole number');
    }
    out[name] = n;
  }
  return out;
}

/** A query integer (epoch ms, a limit); absent: `fallback`. */
export function queryInt(
  q: URLSearchParams,
  name: string,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const v = q.get(name);
  if (v === null || v === '') return fallback;
  if (!/^[0-9]{1,16}$/.test(v)) throw bad(`${name} must be a whole number`);
  const n = Number(v);
  if (n > max) throw bad(`${name} must be at most ${max}`);
  return n;
}

/** An optional query enum. */
export function queryOneOf<T extends string>(
  q: URLSearchParams,
  name: string,
  values: readonly T[],
): T | null {
  const v = q.get(name);
  return v === null || v === '' ? null : oneOf(v, name, values);
}

/** An optional query string, ≤ `max`. */
export function queryStr(
  q: URLSearchParams,
  name: string,
  max = 128,
): string | null {
  const v = q.get(name);
  if (v === null || v === '') return null;
  if (v.length > max) throw bad(`${name} is too long`);
  return v;
}
