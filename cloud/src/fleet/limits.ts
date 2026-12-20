/**
 * Fleet numbers and codes. The first block mirrors
 * `crates/fleet-protocol/src/lib.rs` (the source of truth; the TS export
 * carries types only); the rest are the cloud's own (docs/cloud.md "Fleet").
 */

import { LIMIT_REACHED } from '../plans/contract';

export const PROTOCOL_VERSION = 16;
/**
 * The oldest protocol still accepted. Protocol-3 connections never see
 * `mobile` / `web` devices (their `DeviceKind` can't read them) nor
 * `delegations`; protocol 3 and 4 never see the cloud's own `mcp` device;
 * below 6, no `confirm` / `confirm_dismissed` frames nor the `confirm` /
 * `set_mcp_auto` ops; below 7, none of the ops on any space of a computer
 * (`list_spaces` … `merge_child`); below 9, no `archive_space` /
 * `unarchive_space` (8 added the blob transfer: attachments, `read_file`);
 * below 10, no `queued_message`; below 11, no `device_adopted` (a host
 * hears of a device taking over an earlier id of its own); below 12, no
 * `my_spaces` (the cloud lists a device the spaces it may follow) and no
 * `list_my_spaces`; below 13, a hello's cursors make no rows (a host
 * announcing what it hosts after a hub reset) and no `rehome`; below 14,
 * no `drafts` and no `draft_put` / `drafts_sync` (docs/fleet.md "Drafts");
 * below 15, never the `cloud` device (docs/cloud-spaces.md), and no `shard`
 * hello.
 */
export const MIN_PROTOCOL_VERSION = 3;
/** Earlier device ids one `adopt` may name (`MAX_ADOPT_PREVIOUS`). */
export const MAX_ADOPT_PREVIOUS = 10;
/** Spaces one `my_spaces` lists, the most recently active first (`MAX_MY_SPACES`). */
export const MAX_MY_SPACES = 200;
/**
 * Composer drafts (protocol 14, `crates/fleet-protocol/src/draft.rs`): a
 * signed record's JSON (the envelope), at most; larger is `fleet.too_large`.
 */
export const MAX_DRAFT_ENVELOPE_BYTES = 48 * 1024;
/** A draft key: `[A-Za-z0-9_.:/-]`, 1 to this many. */
export const MAX_DRAFT_KEY_CHARS = 160;
/** The JSON of a draft's content, at most (its ciphertext adds a 16-byte tag). */
export const MAX_DRAFT_CONTENT_BYTES = 24 * 1024;
/** Devices one draft is sealed for, at most. */
export const MAX_DRAFT_RECIPIENTS = 20;
/** A draft (or its clearing) not written for this long is dropped. */
export const DRAFT_TTL_MS = 30 * 24 * 3_600_000;
/** Drafts kept per user, at most (the oldest go first). */
export const MAX_DRAFTS_PER_USER = 500;
/** How far ahead of the cloud's clock a draft's `updated_ms` may be. */
export const DRAFT_FUTURE_SKEW_MS = 5 * 60_000;
/** Records in one `drafts` frame, at most. */
export const MAX_DRAFTS_PER_FRAME = 4;
/** A signed request or delegation older or newer than this is stale. */
export const REQUEST_WINDOW_MS = 5 * 60_000;
/** The challenge nonce; a hello signs exactly this many bytes. */
export const NONCE_BYTES = 32;
export const MAX_DEPTH = 2;
export const MAX_CHILDREN = 5;
export const CLOUD_RING = 500;
export const MAX_FRAME_BYTES = 256 * 1024;
/** `DeviceInfo.agents` (`fit_agents` keeps a device's within these). */
export const MAX_AGENTS = 4;
export const MAX_AGENT_MODELS = 12;
export const MAX_MODEL_EFFORTS = 8;
export const MAX_AGENT_ID_CHARS = 32;
export const MAX_MODEL_ID_CHARS = 64;
export const MAX_AGENT_LABEL_CHARS = 64;
export const MAX_EFFORT_CHARS = 16;
/** `DeviceInfo.mcp_auto`: one per `mcp` device a host pins. */
export const MAX_MCP_AUTO = 8;
/** Characters of a `RemoteConfirm`'s text (`CONFIRM_TEXT_MAX`). */
export const CONFIRM_TEXT_MAX = 500;

/** A request to an offline target waits this long for it to come back. */
export const GRACE_MS = 10_000;
/**
 * A pending request (or a reply held for an offline origin) lives this long;
 * one from the MCP device, REQUEST_WINDOW_MS (the host may ask a person).
 */
export const PENDING_TTL_MS = 2 * 60_000;
/** A target that takes longer than this to reply is logged as a warning
 *  (`fleet.slow_reply`): the phone waits 15 s. */
export const SLOW_REPLY_MS = 5_000;
/** An unanswered question goes to every device after this. */
export const ESCALATE_MS = 20_000;
/** A focused, unlocked device with input this recent is where you are. */
export const ACTIVE_IDLE_MS = 60_000;
/** A connection whose access token expired this long ago is closed. */
export const REAUTH_LEEWAY_MS = 60_000;
/** A connection that hasn't said hello by then is closed. */
export const HELLO_TIMEOUT_MS = 10_000;
/**
 * A device's `last_seen_ms` is written at most this often while it stays
 * connected (and on every disconnect): docs/cloud.md "Write budget".
 */
export const SEEN_FLUSH_MS = 10 * 60_000;
/**
 * An alarm that left a row due (a row it failed to clear: a bug, logged as
 * `fleet alarm stuck`) tries again after this, not at once: a row due
 * forever would otherwise wake the object in a tight loop.
 */
export const ALARM_RETRY_MS = 30_000;
export const MAX_DEVICES_PER_USER = 20;
export const MAX_PENDING_PER_USER = 100;
/** Spaces the cloud keeps per user; over it the oldest finished one goes. */
export const MAX_SPACES_PER_USER = 200;
export const MAX_ASKS_PER_SPACE = 20;
export const MAX_ASKS_PER_USER = 100;
/** Open confirms (a host's `RemoteConfirm`s) per user. */
export const MAX_CONFIRMS_PER_USER = 20;
/** Open sockets per user, said hello or not (shard sockets not counted). */
export const MAX_CONNS_PER_USER = 10;
/**
 * Shard sockets per user (docs/cloud-spaces.md "Shards"): one per cloud
 * space container, counted apart from MAX_CONNS_PER_USER. A constant above
 * any plan's parallel limit (Team: 10 a seat), so the plan decides how many
 * run (`CloudPlans.canStart`), and this only bounds a misbehaving launcher.
 */
export const MAX_SHARDS_PER_USER = 20;
/**
 * A request to a cloud space whose container isn't connected waits this
 * long for its shard (launch, clone, restore) instead of GRACE_MS.
 */
export const CLOUD_WAKE_MS = 90_000;
/** `github:` repos the cloud device lists (`DeviceInfo.projects`). */
export const MAX_CLOUD_PROJECTS = 50;
/** `CloudOffer` bounds on the wire: sizes, plan name, agents connected. */
export const MAX_CLOUD_MACHINES = 3;
export const MAX_CLOUD_PLAN_CHARS = 16;
export const MAX_CLOUD_AGENTS = 3;
/** A space whose host has been offline this long is forgotten. */
export const HOST_OFFLINE_PRUNE_MS = 30 * 24 * 3_600_000;
/**
 * A space the hub forgot on purpose (pruned, evicted at the cap, its start
 * refused, its host removed) is remembered this long, so its host's hello
 * doesn't make it again (docs/fleet.md "Hub reset").
 */
export const FORGOTTEN_SPACE_MS = 180 * 24 * 3_600_000;
/**
 * A deleted account is refused this long (`gone_users`): longer than any
 * access token it signed in with lives, so none of them brings rows back.
 */
export const GONE_USER_MS = 24 * 3_600_000;
/**
 * Token bucket per connection. The burst is above the spec's example (200)
 * so a device replaying its journal after a reconnect isn't cut off.
 */
export const RATE_PER_SECOND = 50;
export const RATE_BURST = 500;
/**
 * Drafts per connection (`draft_put` and `drafts_sync` alike): a burst a
 * device's unsynced records fit in after a reconnect, then 20 per 10 s (a
 * device puts at most once a second per space).
 */
export const DRAFT_RATE_PER_SECOND = 2;
export const DRAFT_RATE_BURST = 60;
/**
 * `register_push` with a token, per connection, apart from the rate above:
 * phones up to 0.1.57 can register the same token in an endless loop, which
 * must not use up what their requests need.
 */
export const PUSH_RATE_PER_SECOND = 1;
export const PUSH_RATE_BURST = 20;
/**
 * The alarm drops old drafts and those past the per-user cap at most this
 * often (a scan of the table; nothing on the put path).
 */
export const DRAFT_SWEEP_MS = 3_600_000;
/** 20 devices × this stays under one frame for the `devices` list. */
export const MAX_INFO_BYTES = 8 * 1024;
/** One stored space event (reply texts are ≤ 8000 chars). */
export const MAX_EVENT_BYTES = 64 * 1024;

/** Pushes one device may be sent per minute; over it they're dropped. */
export const PUSH_PER_MINUTE = 30;
/** A push token as Expo issues it. */
export const MAX_PUSH_TOKEN_CHARS = 200;
/** A question's text in a push body. */
export const PUSH_BODY_CHARS = 180;
/** Option labels a push carries as notification actions. */
export const PUSH_ACTIONS = 4;
/**
 * Stored event bytes (body length; a `started` body counts twice: its ring
 * copy and the one kept apart). Per space, ring and mirrors together: the
 * ring's oldest go (a long chat's mirrored rows must fit, ≤ 48 KiB each);
 * mirrors alone over it are refused (`fleet.busy`). Per user: the oldest of
 * finished spaces go, events then mirrors, then new events are refused.
 */
export const MAX_SPACE_EVENT_BYTES = 16 * 1024 * 1024;
export const MAX_USER_EVENT_BYTES = 128 * 1024 * 1024;

/**
 * The `mirror` model of a sub-space of a hosted space (protocol 7,
 * `SUB_SPACE_MODEL`): `id` the child's local id on the host, `data` a
 * `MirroredSubSpace` (null: gone).
 */
export const SUB_SPACE_MODEL = 'sub_space';
/** `mirror` models the cloud keeps, the latest per `(model, id)`. */
export const MIRROR_KEPT = ['space', 'chat_message', SUB_SPACE_MODEL] as const;
/** `mirror` models relayed live, never stored. */
export const MIRROR_RELAYED = ['turn_step'] as const;
/** A `mirror` event's `id`. */
export const MAX_MIRROR_ID_CHARS = 256;

/**
 * The ops on any space of a computer (protocol 7), bounded only: the
 * target checks them. A space id there is the target's own (or an `rs_`
 * one); a question or message as long as an MCP goal.
 */
export const MAX_ANY_SPACE_ID_CHARS = 64;
export const MAX_ANY_SPACE_TEXT_CHARS = 20_000;
/** `read_space.messages` (the target's default: 10). */
export const MAX_READ_MESSAGES = 50;
/** `list_spaces.cursor`: the host's `<updated_at>:<id>`. */
export const MAX_LIST_CURSOR_CHARS = 200;
/** `list_spaces.limit` (the host's `LIST_SPACES_PAGE_MAX`). */
export const MAX_LIST_LIMIT = 200;

/**
 * Blobs (`src/fleet/blobs.ts`): an end-to-end encrypted file goes through
 * R2 in chunks of ≤ 4 MiB plaintext, each AEAD-sealed (+ 16 bytes tag); the
 * cap leaves room for that and a little framing.
 */
export const BLOB_CHUNK_BYTES = 4 * 1024 * 1024 + 64;
/** Chunks per blob (`x-theodore-chunks`), so a blob is ≤ 256 MiB. */
export const BLOB_MAX_CHUNKS = 64;
/** A blob id: 32 lowercase hex characters, drawn at random by the sender. */
export const BLOB_ID = /^[0-9a-f]{32}$/;
/** Per user per UTC day (one counter per org hub): uploaded bytes, chunks. */
export const BLOB_DAY_BYTES = 1024 * 1024 * 1024;
export const BLOB_DAY_CHUNKS = 2000;
/** The R2 lifecycle rule drops an object this old (docs/cloud.md "Blobs"). */
export const BLOB_TTL_HOURS = 24;

export const codes = {
  BAD_SIGNATURE: 'fleet.bad_signature',
  UNKNOWN_SPACE: 'fleet.unknown_space',
  DEPTH: 'fleet.depth',
  OFFLINE: 'fleet.offline',
  BUSY: 'fleet.busy',
  INTERNAL: 'fleet.internal',
  /** An mcp device's edit or run the person on the host denied (or let lapse). */
  DENIED: 'fleet.denied',
  /** A slow op (`ask_space`'s answer) didn't finish on the target in time. */
  TIMEOUT: 'fleet.timeout',
  UNAUTHORIZED: 'fleet.unauthorized',
  NO_ORG: 'fleet.no_org',
  VERSION: 'fleet.version',
  KEY_MISMATCH: 'fleet.key_mismatch',
  TOO_LARGE: 'fleet.too_large',
  RATE_LIMITED: 'fleet.rate_limited',
  NOT_YOURS: 'fleet.not_yours',
  INVALID: 'fleet.invalid',
  STALE_REQUEST: 'fleet.stale_request',
  UNKNOWN_PROJECT: 'fleet.unknown_project',
  AGENT_UNAVAILABLE: 'fleet.agent_unavailable',
  /** A cloud start (or wake) the user's plan doesn't allow now (protocol 15). */
  QUOTA_EXCEEDED: 'fleet.quota_exceeded',
  /** The cloud couldn't start a cloud space's container (protocol 15). */
  CLOUD_UNAVAILABLE: 'fleet.cloud_unavailable',
  /** A Team org's policy refused a cloud start (the member's hours cap). */
  TEAM_POLICY_BLOCKED: 'team.policy_blocked',
  // the cloud's own, not in the Rust list
  BAD_MESSAGE: 'fleet.bad_message',
  TOO_MANY_DEVICES: 'fleet.too_many_devices',
  TOO_MANY_SPACES: 'fleet.too_many_spaces',
  TOO_MANY_CONNECTIONS: 'fleet.too_many_connections',
  /** The cloud couldn't check a token (signing keys unreachable): redial. */
  UNAVAILABLE: 'fleet.unavailable',
  /** The target runs a Theodore too old for this request (a phone's or the
   * web app's, which a protocol-3 computer can't see, so can't trust; an op
   * its protocol doesn't have). */
  UPGRADE_REQUIRED: 'fleet.upgrade_required',
  /** No such blob chunk for this org (`GET /v1/fleet/blobs/…`). */
  BLOB_NOT_FOUND: 'fleet.blob_not_found',
  /** The user's blob upload quota for today is spent. */
  QUOTA: 'fleet.quota',
} as const;

/**
 * WebSocket close codes the hub uses; the reason is the `fleet.*` code. The
 * device adapter treats 4001 and 4003 as fatal (no redial), anything else
 * as "redial with backoff".
 */
export const close = {
  POLICY: 1008,
  TOO_BIG: 1009,
  /** A newer connection of the same device took over. */
  REPLACED: 4000,
  /** Auth: unauthorized, no_org, expired token. */
  AUTH: 4001,
  /** Forbidden: key_mismatch, version, too_many_devices, plan.limit_reached. */
  FORBIDDEN: 4003,
  /** The cloud couldn't check the token (JWKS down): not fatal, redial. */
  UNAVAILABLE: 1011,
} as const;

/** The close code a refusal ends the connection with. */
export function closeCodeFor(code: string): number {
  switch (code) {
    case codes.UNAUTHORIZED:
    case codes.NO_ORG:
      return close.AUTH;
    case codes.KEY_MISMATCH:
    case codes.VERSION:
    // Redialing can't help until a device is removed (or the plan grows).
    case codes.TOO_MANY_DEVICES:
    case LIMIT_REACHED:
      return close.FORBIDDEN;
    case codes.TOO_LARGE:
      return close.TOO_BIG;
    case codes.UNAVAILABLE:
      return close.UNAVAILABLE;
    default:
      return close.POLICY;
  }
}
