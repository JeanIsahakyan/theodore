//! Fleet, this device as the target (docs/fleet.md "App side"): the trust
//! gate in front of every request, the spaces it hosts for other devices,
//! and the journal of their events.
//!
//! ```text
//! request ─▶ peek: for this device? ─▶ accept_remote ─▶ origin pinned?
//!   ─▶ open(pinned key) ─▶ target_key is this device's key
//!   ─▶ fresh + not replayed (seen, kept in the store)
//!   ─▶ op fits (mode, project, depth, space, queue room, answers; a start
//!      reserves its slot) ─▶ claim
//!   ─▶ claim_result{claimed} ─▶ seen done kept (else internal, no run)
//!      ─▶ fresh, accept_remote, same pin, max_mode again ─▶ run ─▶ reply
//!   every reply ─▶ seal_as(ReplyBody, Domain::Reply)
//!   any refusal ─▶ reply{err:{code}}            not claimed ─▶ nothing runs
//!   (before `open`: static words only, never what the sender claimed)
//!
//! observer (one task): sync frames + run steps of hosted spaces
//!   ─▶ diff the space row against what was last reported
//!   ─▶ RemoteSpaceEvent, seq+1 ─▶ journal (last 2000)
//!   ─▶ space_event{seal_as(SpaceEventBody, Domain::Event)}
//!   question set / cleared ─▶ also ask{seal_as(RemoteAsk, Domain::Ask)} /
//!   ask_resolved
//! welcome{resume} ─▶ replay the journal after the cloud's seq, re-ask
//! hosting starts, sync frames, run steps ─▶ mirrored rows (fleet_mirror)
//! ```
//!
//! The observer only reads: it never takes a space's locks and the space
//! flow never waits on it.

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use theodore_contract::{
    ChatMessage, CreateSpaceRequest, Ephemeral, FleetQuestion, FleetQuestionItem, FleetRemoteSpace,
    FleetSpaceStatus, FleetTrustNeeded, Space, SpaceAnswerItem, SpaceAnswerRequest, SpaceMode,
    SpaceQuestionItem, SpaceSendRequest, SpaceStatus, SyncFrame, TurnStep, models,
};
use theodore_domain::Author;
use theodore_fleet_protocol::{
    CLOUD_RING, ClientMessage, DEVICE_JOURNAL, Domain, FleetMode, MAX_CHILDREN, MAX_DEPTH,
    RemoteAsk, RemoteOp, RemoteQuestion, RemoteRequest, RemoteSpaceEvent, RemoteSpaceStatus,
    ReplyBody, ReplyOutcome, SignedEnvelope, SpaceEventBody, StartedSpace, TurnOutcome, codes,
    fingerprint, fresh,
};
use theodore_ports::{FleetHostedRow, ShipToolAction, SpaceToolError};
use tokio::sync::{broadcast, mpsc};

use crate::core::Core;
use crate::error::AppError;
use crate::usecases::fleet::{
    Claimed, FleetSettings, Hosted, Reserved, Seen, TrustedDevice, fleet_mode, kind_str, mode_str,
    space_mode,
};
use crate::usecases::fleet_agents::{agent_of, check_pick};
use crate::usecases::fleet_confirm::needs_person;
use crate::usecases::fleet_mirror::Mirror;
use crate::usecases::fleet_origin::{line_of, truncate};
use crate::usecases::fleet_queue::RemoteQueued;
use crate::usecases::spaces::space_chat_key;

/// A refusal: code and words for the origin.
pub(crate) type Refusal = (&'static str, String);

/// A `list_spaces` or `read_space` still running after this is answered
/// `fleet.busy` (the phone waits 15 s, then asks once more).
const READ_DEADLINE: std::time::Duration = std::time::Duration::from_secs(10);
/// A request handled slower than this (arrival to handler done) is logged
/// as a warning.
const SLOW_REQUEST_MS: u64 = 3_000;
/// A reply bigger than this is logged as a warning (a frame is capped at
/// `MAX_FRAME_BYTES`, a value at `REPLY_VALUE_MAX_BYTES`).
const BIG_REPLY_BYTES: usize = 96 * 1024;

/// `work`, or `fleet.busy` once `deadline` passes: the asker is still
/// waiting then, and a refusal it can show beats a silence it can't tell
/// from an offline computer.
async fn bounded_read<T>(
    deadline: std::time::Duration,
    work: impl std::future::Future<Output = Result<T, Refusal>>,
) -> Result<T, Refusal> {
    match tokio::time::timeout(deadline, work).await {
        Ok(outcome) => outcome,
        Err(_) => Err(refuse(
            codes::BUSY,
            "this computer is too busy to read that right now: try again in a moment",
        )),
    }
}

/// The wire name of an op (`read_space`), for logs.
fn op_name(op: &RemoteOp) -> String {
    serde_json::to_value(op)
        .ok()
        .and_then(|v| v.get("op").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| "unknown".into())
}

fn refuse(code: &'static str, message: impl Into<String>) -> Refusal {
    (code, message.into())
}

/// What the observer has told the fleet about a hosted space.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Track {
    /// Last journaled event.
    pub seq: u64,
    pub started: bool,
    /// Turns reported so far.
    pub turn: u32,
    /// The run whose `turn_started` went out and whose end didn't yet.
    pub current: Option<String>,
    /// Runs whose end went out (the last ones; older replies are skipped by
    /// `reply_at`).
    pub ended: Vec<String>,
    /// `at` of the last reply reported.
    pub reply_at: i64,
    /// `Space::turns` at the last look.
    pub turns: u32,
    pub question: Option<String>,
    pub status: Option<RemoteSpaceStatus>,
    pub last_reply: Option<String>,
    /// Archived, and told so again to a cloud that still listed it after a
    /// hub reset (docs/fleet.md "Hub reset"): once.
    #[serde(default)]
    pub gone_told: bool,
}

/// Events a replay sends before it pauses ([`REPLAY_PAUSE`]): at most 300
/// a minute. The cloud stores every one (rows it is billed for, docs/cloud.md
/// "Write budget"); a hub that lost its storage has every hosted space
/// replayed from 0, and that must not land in one burst.
const REPLAY_BURST: usize = 100;
const REPLAY_PAUSE: std::time::Duration = std::time::Duration::from_secs(20);

/// What a replay of `events` (a space's journal after the cloud's seq, in
/// order) sends: `started`, every mirrored row (the journal keeps only the
/// latest of each), and the newest [`CLOUD_RING`] of the rest. The cloud
/// keeps no more than that ring: older ones would be stored only to be
/// dropped again, two writes for nothing.
pub(crate) fn replay_set(events: Vec<(u64, Value)>) -> Vec<(u64, Value)> {
    let ringed = |v: &Value| {
        !matches!(
            v.get("kind").and_then(Value::as_str),
            Some("mirror" | "started")
        )
    };
    let skip = events
        .iter()
        .filter(|(_, v)| ringed(v))
        .count()
        .saturating_sub(CLOUD_RING);
    let mut skipped = 0;
    events
        .into_iter()
        .filter(|(_, v)| {
            if skipped < skip && ringed(v) {
                skipped += 1;
                return false;
            }
            true
        })
        .collect()
}

impl Track {
    /// Archived here: reported `stopped` (only an archived space is).
    pub(crate) fn archived(&self) -> bool {
        self.status == Some(RemoteSpaceStatus::Stopped)
    }
}

/// `FleetHostedRow::data`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct HostedData {
    pub mode: FleetMode,
    pub project_id: String,
    pub project_name: String,
    pub name: String,
    pub branch: String,
    /// The space's title as its list shows it (`space_label`), for the
    /// hello's cursor: what a push says of it (docs/fleet.md "Hub reset").
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub track: Track,
}

pub(crate) enum ObserverCmd {
    /// A new hosted space: `started`, then whatever already happened.
    Hosted(String),
    /// Connected: replay what the cloud lacks (space → its last seq).
    Replay(BTreeMap<String, u64>),
    /// Look at every hosted space again.
    PassAll,
    /// Every sync frame published before this is handled (frames go before
    /// commands); answers when the next held mirrored row is due.
    #[cfg(test)]
    Barrier(tokio::sync::oneshot::Sender<Option<i64>>),
}

const ENDED_KEPT: usize = 64;

/// What a pass sends besides events, after them.
enum Outgoing {
    Ask(RemoteAsk),
    Resolved(String),
}

pub(crate) fn remote_status(s: &Space) -> RemoteSpaceStatus {
    match s.status {
        SpaceStatus::Archived => RemoteSpaceStatus::Stopped,
        SpaceStatus::Failed => RemoteSpaceStatus::Failed,
        SpaceStatus::Running if s.question.is_some() => RemoteSpaceStatus::Waiting,
        SpaceStatus::Running => RemoteSpaceStatus::Running,
        SpaceStatus::Idle => RemoteSpaceStatus::Idle,
    }
}

pub(crate) fn ui_status(s: RemoteSpaceStatus) -> FleetSpaceStatus {
    match s {
        RemoteSpaceStatus::Running => FleetSpaceStatus::Running,
        RemoteSpaceStatus::Idle => FleetSpaceStatus::Idle,
        RemoteSpaceStatus::Waiting => FleetSpaceStatus::Waiting,
        RemoteSpaceStatus::Stopped => FleetSpaceStatus::Stopped,
        RemoteSpaceStatus::Failed => FleetSpaceStatus::Failed,
    }
}

/// What goes over the fleet of a waiting question. A `secret_request`
/// travels as a question with no options (real ones have 2 to 4) whose text
/// is `NAME: reason`: other devices show a masked card for it and answer with
/// `answer_secret`, the value sealed for this device's key (docs/fleet.md
/// "Secrets"). Never a value: there isn't one yet.
pub(crate) fn wire_items(q: &theodore_contract::SpaceQuestion) -> Vec<SpaceQuestionItem> {
    match &q.secret {
        Some(s) => vec![SpaceQuestionItem {
            question: format!("{}: {}", s.name, s.reason),
            options: vec![],
            multi: false,
        }],
        None => q.questions.clone(),
    }
}

pub(crate) fn remote_questions(items: &[SpaceQuestionItem]) -> Vec<RemoteQuestion> {
    items
        .iter()
        .map(|q| RemoteQuestion {
            question: q.question.clone(),
            options: q.options.clone(),
            multi: q.multi,
        })
        .collect()
}

pub(crate) fn ui_questions(items: &[RemoteQuestion]) -> Vec<FleetQuestionItem> {
    items
        .iter()
        .map(|q| FleetQuestionItem {
            question: q.question.clone(),
            options: q.options.clone(),
            multi: q.multi,
        })
        .collect()
}

/// The fleet's answers (per question: the options picked, or one free
/// text for "Other") as the question card's.
pub(crate) fn answer_items(
    questions: &[SpaceQuestionItem],
    answers: &[Vec<String>],
) -> Vec<SpaceAnswerItem> {
    answers
        .iter()
        .enumerate()
        .map(|(i, a)| {
            let other =
                a.len() == 1 && questions.get(i).is_some_and(|q| !q.options.contains(&a[0]));
            if other {
                SpaceAnswerItem {
                    selected: vec![],
                    other: Some(a[0].clone()),
                }
            } else {
                SpaceAnswerItem {
                    selected: a.clone(),
                    other: None,
                }
            }
        })
        .collect()
}

/// A synced change to what `DeviceInfo` lists: a project, or an agent
/// setting (`agents.<…>`: on or off, model, effort, `agents.chat`).
fn offer_changed(a: &theodore_contract::WireAction) -> bool {
    if a.model == models::PROJECT {
        return true;
    }
    if a.model != models::SETTING {
        return false;
    }
    // Its key, else the id (`<scope>:<key>`, or the key) of a deletion.
    let key = a
        .data
        .as_ref()
        .and_then(|d| d.get("key"))
        .and_then(|k| k.as_str())
        .unwrap_or_else(|| {
            a.model_id
                .split_once(':')
                .map_or(a.model_id.as_str(), |(_, k)| k)
        });
    key.starts_with("agents.")
}

pub(crate) fn app_refusal(e: AppError) -> Refusal {
    match e {
        AppError::NotFound(m) => refuse(codes::UNKNOWN_SPACE, m),
        AppError::Invalid(m) => refuse(codes::INVALID, m),
        other => refuse(codes::INTERNAL, other.to_string()),
    }
}

/// What the agent of a space hosted here for another device runs against
/// this machine (docs/fleet.md "What a hosted space's agent may do").
#[derive(Debug, Clone, Copy)]
pub(crate) enum HostedTool {
    RunCheck,
    StartApp,
    Ship(ShipToolAction),
}

impl Core {
    /// `Err` with why when `space` acts for another device (hosted here for
    /// it, or its turn runs for it: `acting_for`) and the mode doesn't
    /// allow `tool`: `run_check` / `start_app` only in Run, `ship` (a PR, a
    /// push, a merge of the PR, a kept branch) only in Edit or Run, and
    /// never `merge_locally` (that writes into the user's own checkout).
    /// The mode is the turn's when it runs for the device in a space of
    /// this computer's own, else the space's. Any other space: `Ok`.
    pub(crate) async fn fleet_hosted_may(
        &self,
        space: &Space,
        tool: HostedTool,
    ) -> Result<(), SpaceToolError> {
        let Some(acting) = self.acting_for(&space.id).await else {
            return Ok(());
        };
        let mode = acting.turn_mode.unwrap_or(space.mode);
        let who = if acting.turn_mode.is_some() {
            "this turn runs for a space hosted here for another device"
        } else {
            "this space runs here for another device"
        };
        let why = match tool {
            HostedTool::RunCheck | HostedTool::StartApp if mode != SpaceMode::Run => {
                let name = if matches!(tool, HostedTool::RunCheck) {
                    "run_check"
                } else {
                    "start_app"
                };
                Some(format!("{who}: {name} needs Run mode"))
            }
            HostedTool::Ship(ShipToolAction::MergeLocally) => Some(format!(
                "{who}: it can't merge into the local folder; push or open a PR instead"
            )),
            HostedTool::Ship(_) if !matches!(mode, SpaceMode::Edit | SpaceMode::Run) => {
                Some(format!("{who}: ship needs Edit or Run mode"))
            }
            _ => None,
        };
        match why {
            Some(why) => Err(SpaceToolError::NotAllowed(why)),
            None => Ok(()),
        }
    }

    /// Sends `outcome` for request `req_id` from `origin`, signed by this
    /// device as its target (`Domain::Reply`): the origin trusts nothing
    /// else.
    async fn fleet_send_reply(&self, req_id: &str, origin: &str, outcome: ReplyOutcome) {
        let Some(me) = self.fleet().device_id.clone() else {
            return;
        };
        let key = match self.fleet_key().await {
            Ok(k) => k,
            Err(e) => {
                tracing::warn!(error.code = e.code(), error = %e, "no fleet key to sign a reply");
                return;
            }
        };
        let body = ReplyBody {
            req_id: req_id.to_string(),
            origin_device: origin.to_string(),
            target_device: me,
            outcome,
        };
        self.fleet_send_msg(ClientMessage::Reply {
            envelope: SignedEnvelope::seal_as(&body, &key, Domain::Reply),
        });
    }

    async fn fleet_refuse(&self, req_id: &str, origin: &str, (code, message): Refusal) {
        tracing::info!(req_id, code, reason = %message, "refused a fleet request");
        let outcome = ReplyOutcome::Err {
            code: code.to_string(),
            message,
        };
        self.fleet_send_reply(req_id, origin, outcome).await;
    }

    pub(super) fn fleet_hosted_local(&self, remote: &str) -> Option<String> {
        self.fleet()
            .hosted
            .get(remote)
            .map(|h| h.row.local_space.clone())
    }

    /// A request from the cloud: through the gate, then claimed.
    pub(crate) async fn fleet_on_request(&self, envelope: SignedEnvelope) {
        let received = std::time::Instant::now();
        let peeked = match envelope.peek() {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!(error.code = "fleet.malformed", error = %e, "dropped an unreadable fleet request");
                return;
            }
        };
        match self.fleet_gate(&envelope, &peeked, received).await {
            Ok(claimed) => {
                let req_id = claimed.req.req_id.clone();
                let generation = {
                    let mut mem = self.fleet();
                    mem.claims.insert(req_id.clone(), claimed);
                    mem.generation
                };
                self.fleet_send_msg(ClientMessage::Claim { req_id, generation });
            }
            Err(refusal) => {
                self.fleet_refuse(&peeked.req_id, &peeked.origin_device, refusal)
                    .await
            }
        }
    }

    /// docs/fleet.md "Trust", in order. `Ok`: verified, fresh, fits (a
    /// send's mode resolved); still to be claimed before anything runs.
    /// Every refusal before `open` succeeds carries static words only: the
    /// reply is signed by this device, so it must not echo anything the
    /// sender claimed but didn't prove.
    async fn fleet_gate(
        &self,
        envelope: &SignedEnvelope,
        peeked: &RemoteRequest,
        received: std::time::Instant,
    ) -> Result<Claimed, Refusal> {
        let me = self.fleet().device_id.clone();
        if me.as_deref() != Some(peeked.target_device.as_str()) {
            return Err(refuse(
                codes::NOT_YOURS,
                "this request is for another device",
            ));
        }
        let s = self.fleet_settings().await;
        if !s.accept_remote {
            return Err(refuse(
                codes::REMOTE_OFF,
                "this device doesn't take remote requests",
            ));
        }
        let Some(pinned) = s
            .trusted_devices
            .iter()
            .find(|t| t.device_id == envelope.device_id)
        else {
            let listed = self
                .fleet()
                .devices
                .iter()
                .find(|d| d.device_id == envelope.device_id)
                .cloned();
            let name = listed
                .as_ref()
                .map_or_else(|| envelope.device_id.clone(), |d| d.info.name.clone());
            self.emit(Ephemeral::FleetTrustNeeded {
                request: FleetTrustNeeded {
                    device_id: envelope.device_id.clone(),
                    device_name: name,
                    fingerprint: listed
                        .as_ref()
                        .map(|d| fingerprint(&d.public_key))
                        .unwrap_or_default(),
                    public_key: listed
                        .as_ref()
                        .map(|d| d.public_key.clone())
                        .unwrap_or_default(),
                    kind: listed
                        .as_ref()
                        .map(|d| kind_str(d.info.kind).to_string())
                        .unwrap_or_default(),
                },
            });
            // Static words: nothing read before `open` goes into a reply
            // this device signs (the envelope's device id is the sender's
            // claim, free text until verified).
            return Err(refuse(
                codes::UNTRUSTED_DEVICE,
                "the requesting device isn't trusted on this device",
            ));
        };
        let mut req = envelope.open(&pinned.public_key).map_err(|_| {
            refuse(
                codes::BAD_SIGNATURE,
                "the request's signature doesn't check out",
            )
        })?;
        // Signed for this machine: the cloud assigns device ids, so only the
        // key the origin pinned for its target says which one.
        let mine = self.fleet_key().await.map(|k| k.public_key()).ok();
        if mine.as_deref() != Some(req.target_key.as_str()) {
            return Err(refuse(
                codes::NOT_YOURS,
                "this request was signed for another device's key",
            ));
        }
        let now = self.0.deps.clock.now().max(0) as u64;
        if !fresh(req.issued_at_ms, now) {
            return Err(refuse(
                codes::STALE_REQUEST,
                "the request is too old, or this device's clock is off",
            ));
        }
        // Seen before, here or before a restart: a re-delivery of a claim
        // still open is claimed again; anything else is a replay.
        self.fleet_load_seen().await;
        let issued_at = req.issued_at_ms as i64;
        if let Some((_, Seen::Done)) = self.fleet().seen.get(&req.req_id) {
            return Err(refuse(
                codes::STALE_REQUEST,
                "this request was seen already",
            ));
        }
        if !self
            .fleet_mark_seen(&req.req_id, issued_at, Seen::Claiming)
            .await
        {
            return Err(refuse(
                codes::INTERNAL,
                "this device couldn't record the request",
            ));
        }
        let mode = match self.fleet_check_op(&mut req, &s, pinned).await {
            Ok(mode) => mode,
            Err(refusal) => {
                // Refused either way; a store failure only costs the replay
                // memory of a request that ran nothing.
                let _ = self
                    .fleet_mark_seen(&req.req_id, issued_at, Seen::Done)
                    .await;
                return Err(refusal);
            }
        };
        // Claude via the cloud (its key is the cloud's): an edit or run
        // waits for a person here, and a daemon has nobody to ask.
        let confirm = self.fleet_origin_mcp(pinned) && needs_person(mode);
        if confirm && let Err(refusal) = self.fleet_confirm_gate(pinned, mode) {
            self.fleet().release(req.op.space(), &req.req_id);
            let _ = self
                .fleet_mark_seen(&req.req_id, issued_at, Seen::Done)
                .await;
            return Err(refusal);
        }
        Ok(Claimed {
            req,
            key: pinned.public_key.clone(),
            mode,
            confirm,
            received,
        })
    }

    /// What the op itself must fit, checked before the claim; the mode it
    /// runs in (`Claimed::mode`). A send without a mode gets the space's
    /// (what the cap was checked against).
    async fn fleet_check_op(
        &self,
        req: &mut RemoteRequest,
        s: &FleetSettings,
        pin: &TrustedDevice,
    ) -> Result<Option<FleetMode>, Refusal> {
        if req.op.on_any_space() {
            return self.fleet_check_any_space(req, s).await;
        }
        self.fleet_check_space_op(req, s, pin).await?;
        Ok(match &req.op {
            RemoteOp::StartSpace { mode, .. } => Some(*mode),
            RemoteOp::Send { mode, .. } => *mode,
            _ => None,
        })
    }

    async fn fleet_check_space_op(
        &self,
        req: &mut RemoteRequest,
        s: &FleetSettings,
        pin: &TrustedDevice,
    ) -> Result<(), Refusal> {
        let above = |m: FleetMode| {
            refuse(
                codes::MODE_NOT_ALLOWED,
                format!(
                    "{} is above what this device allows ({})",
                    mode_str(m),
                    mode_str(s.max_mode)
                ),
            )
        };
        let unknown = || refuse(codes::UNKNOWN_SPACE, "no such space on this device");
        let req_id = req.req_id.clone();
        // Protocol 8 (docs/fleet.md "Files (blobs)"): every attachment
        // within its bounds before anything is claimed; fetched when the
        // request runs.
        req.op
            .validate_blobs()
            .map_err(|e| crate::usecases::fleet_files::blob_refusal(&e))?;
        match &mut req.op {
            RemoteOp::StartSpace {
                space,
                project_id,
                goal,
                mode,
                agent,
                model,
                effort,
                parent,
                depth,
                source,
                ..
            } => {
                if *mode > s.max_mode {
                    return Err(above(*mode));
                }
                // A model or effort without an agent is the default's
                // (the first listed), which then runs by name.
                let offer = self.fleet_offer().await;
                if agent.is_none() && (model.is_some() || effort.is_some()) {
                    *agent = offer.agents.first().map(|a| a.id.clone());
                }
                check_pick(
                    &offer,
                    agent.as_deref(),
                    model.as_deref(),
                    effort.as_deref(),
                    None,
                    None,
                )?;
                if !self
                    .fleet_projects()
                    .await
                    .iter()
                    .any(|p| &p.id == project_id)
                {
                    return Err(refuse(
                        codes::UNKNOWN_PROJECT,
                        format!("no project {project_id} on this device"),
                    ));
                }
                if *depth > MAX_DEPTH {
                    return Err(refuse(
                        codes::DEPTH,
                        format!("spaces nest at most {MAX_DEPTH} deep"),
                    ));
                }
                if goal.trim().is_empty() {
                    return Err(refuse(codes::INVALID, "a remote space needs a goal"));
                }
                // A cloud container hosts the one space its shard is for
                // (docs/cloud-spaces.md "Shards").
                if let Some(only) = self.fleet_only_space()
                    && *space != only
                {
                    return Err(refuse(
                        codes::INVALID,
                        "this cloud container hosts only its own space",
                    ));
                }
                // Started by automation (protocol 15): its source within
                // bounds and about this very project.
                if let Some(src) = source.source.as_deref() {
                    self.fleet_check_source(project_id, src).await?;
                }
                // Checked and reserved under one lock: starts that passed
                // the gate count until they end, so concurrent ones can't
                // all pass. A re-delivery of the same request keeps its own
                // slot.
                let mut mem = self.fleet();
                let others = |r: &Reserved| r.req_id != req_id;
                if let Some(p) = parent {
                    let children = mem
                        .hosted
                        .values()
                        .filter(|h| h.row.parent.as_ref() == Some(p))
                        .count()
                        + mem
                            .reserved
                            .values()
                            .filter(|r| others(r) && r.parent.as_ref() == Some(p))
                            .count();
                    if children >= MAX_CHILDREN as usize {
                        return Err(refuse(
                            codes::DEPTH,
                            format!("a space starts at most {MAX_CHILDREN} others"),
                        ));
                    }
                }
                if mem.hosted.contains_key(space)
                    || mem.reserved.get(space.as_str()).is_some_and(others)
                {
                    return Err(refuse(codes::INVALID, "this space was started already"));
                }
                mem.reserved.insert(
                    space.clone(),
                    Reserved {
                        req_id,
                        parent: parent.clone(),
                    },
                );
                Ok(())
            }
            RemoteOp::Send {
                space,
                text,
                mode,
                agent,
                model,
                effort,
                client_id,
                ..
            } => {
                let local = self.fleet_hosted_local(space).ok_or_else(unknown)?;
                if text.trim().is_empty() {
                    return Err(refuse(codes::INVALID, "empty message"));
                }
                let row = self.space_row(&local).await.map_err(app_refusal)?;
                // Queued behind a running turn, up to a few from other
                // devices (docs/fleet.md "Sends queue").
                self.fleet_check_queue(&row, client_id.as_deref()).await?;
                // Picks apply to the space's agent unless one is named.
                check_pick(
                    &self.fleet_offer().await,
                    agent.as_deref(),
                    model.as_deref(),
                    effort.as_deref(),
                    Some(row.agent),
                    row.model.as_deref(),
                )?;
                let m = match mode {
                    Some(m) => *m,
                    None => fleet_mode(row.mode),
                };
                if m > s.max_mode {
                    return Err(above(m));
                }
                *mode = Some(m);
                Ok(())
            }
            RemoteOp::Stop { space } => self
                .fleet_hosted_local(space)
                .map(|_| ())
                .ok_or_else(unknown),
            // Archiving sets a worktree aside: a person's call, never
            // Claude via the cloud's (its key is the cloud's). The row
            // archived stays hosted, so an unarchive finds it.
            RemoteOp::ArchiveSpace { space } | RemoteOp::UnarchiveSpace { space } => {
                let local = self.fleet_hosted_local(space).ok_or_else(unknown)?;
                if self.fleet_origin_mcp(pin) {
                    return Err(refuse(
                        codes::DENIED,
                        "Claude via the cloud can't archive spaces on this device",
                    ));
                }
                let row = self.space_row(&local).await.map_err(app_refusal)?;
                if matches!(req.op, RemoteOp::ArchiveSpace { .. })
                    && row.status == SpaceStatus::Running
                {
                    return Err(refuse(
                        codes::BUSY,
                        "the space is still working: stop it first, then archive it",
                    ));
                }
                Ok(())
            }
            RemoteOp::Answer {
                space,
                ask_id,
                answers,
            } => {
                let local = self.fleet_hosted_local(space).ok_or_else(unknown)?;
                let questions = self.pending_questions(&local, ask_id).ok_or_else(|| {
                    refuse(codes::UNKNOWN_SPACE, "this question is no longer waiting")
                })?;
                let items = answer_items(&questions, answers.as_slice());
                match crate::usecases::space_questions::invalid_answers(&questions, &items) {
                    Some(why) => Err(refuse(codes::INVALID, why)),
                    None => Ok(()),
                }
            }
            RemoteOp::AnswerSecret {
                space,
                ask_id,
                sealed,
                ..
            } => {
                // A person's value, never Claude via the cloud's.
                if self.fleet_origin_mcp(pin) {
                    return Err(refuse(
                        codes::INVALID,
                        "Claude via the cloud can't enter a secret",
                    ));
                }
                sealed
                    .validate()
                    .map_err(|_| refuse(codes::INVALID, "the sealed secret is malformed"))?;
                let local = self.fleet_hosted_local(space).ok_or_else(unknown)?;
                if self.pending_secret(&local, ask_id).is_none() {
                    return Err(refuse(
                        codes::UNKNOWN_SPACE,
                        "this request is no longer waiting",
                    ));
                }
                Ok(())
            }
            RemoteOp::PutSecret {
                space,
                name,
                sealed,
            } => {
                if self.fleet_origin_mcp(pin) {
                    return Err(refuse(
                        codes::INVALID,
                        "Claude via the cloud can't enter a secret",
                    ));
                }
                // Writes the keychain: as much as an edit.
                if FleetMode::Edit > s.max_mode {
                    return Err(above(FleetMode::Edit));
                }
                if let Some(why) = theodore_ports::invalid_secret_name(name) {
                    return Err(refuse(codes::INVALID, why));
                }
                sealed
                    .validate()
                    .map_err(|_| refuse(codes::INVALID, "the sealed secret is malformed"))?;
                self.fleet_hosted_local(space).ok_or_else(unknown)?;
                Ok(())
            }
            // A person's yes, or auto mode, never from Claude via the cloud
            // itself: its key is the cloud's.
            RemoteOp::Confirm { confirm_id, .. } => {
                if self.fleet_origin_mcp(pin) {
                    return Err(refuse(
                        codes::INVALID,
                        "Claude via the cloud can't answer for a person",
                    ));
                }
                if !s.delegates.contains(&pin.device_id) {
                    return Err(refuse(
                        codes::INVALID,
                        "this device doesn't send its prompts to yours",
                    ));
                }
                if !self.fleet_confirm_waiting(confirm_id) {
                    return Err(refuse(
                        codes::INVALID,
                        "that request isn't waiting any more",
                    ));
                }
                Ok(())
            }
            RemoteOp::SetMcpAuto { mcp_device, .. } => {
                if self.fleet_origin_mcp(pin) {
                    return Err(refuse(
                        codes::INVALID,
                        "Claude via the cloud can't change its own auto mode",
                    ));
                }
                let target = s
                    .trusted_devices
                    .iter()
                    .find(|t| &t.device_id == mcp_device);
                if !target.is_some_and(|t| self.fleet_origin_mcp(t)) {
                    return Err(refuse(
                        codes::INVALID,
                        "auto mode is only for a Claude via cloud device trusted here",
                    ));
                }
                Ok(())
            }
            // `fleet_check_any_space`.
            RemoteOp::ListSpaces { .. }
            | RemoteOp::ReadSpace { .. }
            | RemoteOp::AskSpace { .. }
            | RemoteOp::SendTo { .. }
            | RemoteOp::AnswerSpace { .. }
            | RemoteOp::MergeChild { .. }
            | RemoteOp::ReadFile { .. }
            | RemoteOp::QueuedMessage { .. } => Ok(()),
        }
    }

    /// A start's automation source (docs/automation.md): every field within
    /// its bounds, and its repo this host project's (a local folder has no
    /// branch to push nor PR to open).
    async fn fleet_check_source(
        &self,
        project_id: &str,
        src: &theodore_fleet_protocol::SpaceSource,
    ) -> Result<(), Refusal> {
        src.validate().map_err(|field| {
            refuse(
                codes::INVALID,
                format!("the start's source has a bad {field}"),
            )
        })?;
        let project = self
            .project_row(project_id)
            .await
            .map_err(app_refusal)?
            .ok_or_else(|| {
                refuse(
                    codes::UNKNOWN_PROJECT,
                    format!("no project {project_id} on this device"),
                )
            })?;
        if project.path.is_some() || project.repo.host == theodore_domain::HostKind::Local {
            return Err(refuse(
                codes::INVALID,
                "automation works on a host project, not a local folder",
            ));
        }
        if !project.repo.slug().eq_ignore_ascii_case(&src.repo) {
            return Err(refuse(
                codes::INVALID,
                format!(
                    "the source's repo {} isn't project {project_id}'s",
                    src.repo
                ),
            ));
        }
        Ok(())
    }

    /// The cloud's word on a claim: only `claimed` runs anything.
    pub(crate) fn fleet_on_claim(&self, req_id: &str, claimed: bool, rejection: Option<String>) {
        let c = {
            let mut mem = self.fleet();
            if let Some((_, seen)) = mem.seen.get_mut(req_id) {
                *seen = Seen::Done;
            }
            mem.claims.remove(req_id)
        };
        let Some(c) = c else {
            return;
        };
        if !claimed {
            tracing::info!(
                req_id,
                rejection = rejection.as_deref().unwrap_or(""),
                "a fleet claim was rejected; nothing runs"
            );
            self.fleet().release(c.req.op.space(), req_id);
        }
        let core = self.clone();
        tokio::spawn(async move {
            // Done in the store before anything runs: after a restart it's
            // a replay, never a second run. Not kept ─▶ not run.
            let kept = core
                .fleet_mark_seen(&c.req.req_id, c.req.issued_at_ms as i64, Seen::Done)
                .await;
            if !claimed {
                return;
            }
            if !kept {
                core.fleet().release(c.req.op.space(), &c.req.req_id);
                let refusal = refuse(
                    codes::INTERNAL,
                    "this device couldn't record the request, so it didn't run it",
                );
                core.fleet_reply(c.req, Err(refusal)).await;
                return;
            }
            // A person's yes first, when it needs one; waits in this task
            // only, never in front of other requests.
            let mut person = false;
            if c.confirm {
                match core.fleet_confirm_or_auto(&c).await {
                    Ok(yes) => person = yes,
                    Err(refusal) => {
                        core.fleet().release(c.req.op.space(), &c.req.req_id);
                        core.fleet_reply(c.req, Err(refusal)).await;
                        return;
                    }
                }
            }
            core.fleet_run(c, person).await;
        });
    }

    /// The gate's checks once more, right before a claimed request runs:
    /// still fresh (a claim result can come late), still accepting, the
    /// origin still pinned with the key it verified against, the mode
    /// still allowed.
    async fn fleet_recheck(&self, c: &Claimed) -> Result<(), Refusal> {
        let now = self.0.deps.clock.now().max(0) as u64;
        if !fresh(c.req.issued_at_ms, now) {
            return Err(refuse(
                codes::STALE_REQUEST,
                "the request is too old, or this device's clock is off",
            ));
        }
        let s = self.fleet_settings().await;
        if !s.accept_remote {
            return Err(refuse(
                codes::REMOTE_OFF,
                "this device doesn't take remote requests",
            ));
        }
        if !s
            .trusted_devices
            .iter()
            .any(|t| t.device_id == c.req.origin_device && t.public_key == c.key)
        {
            return Err(refuse(
                codes::UNTRUSTED_DEVICE,
                "the requesting device isn't trusted on this device any more",
            ));
        }
        if let Some(m) = c.mode
            && m > s.max_mode
        {
            return Err(refuse(
                codes::MODE_NOT_ALLOWED,
                format!(
                    "{} is above what this device allows ({})",
                    mode_str(m),
                    mode_str(s.max_mode)
                ),
            ));
        }
        Ok(())
    }

    /// Runs a claimed request and replies. `person`: a person here said
    /// yes to it.
    async fn fleet_run(&self, c: Claimed, person: bool) {
        let checked = self.fleet_recheck(&c).await;
        // What a send that ends up queued is checked against again.
        let from = RemoteQueued {
            space: String::new(),
            origin: c.req.origin_device.clone(),
            key: c.key.clone(),
            name: self
                .fleet_pinned(&c.req.origin_device)
                .await
                .map_or_else(|| c.req.origin_device.clone(), |p| p.name),
            mode: c.mode,
            own_mode: matches!(c.req.op, RemoteOp::SendTo { .. }),
            person,
        };
        let req = c.req;
        // Time from the request's arrival to the handler: the gate, the
        // claim's round trip and the store writes before it.
        let queued_ms = c.received.elapsed().as_millis() as u64;
        let ran = std::time::Instant::now();
        let outcome = match checked {
            Err(refusal) => Err(refusal),
            Ok(()) => self.fleet_run_op_bounded(&req, c.mode, from).await,
        };
        let run_ms = ran.elapsed().as_millis() as u64;
        // A start's slot goes either way: hosted now, or not at all.
        self.fleet().release(req.op.space(), &req.req_id);
        self.fleet_log_handled(&req, queued_ms, run_ms, &outcome);
        self.fleet_reply(req, outcome).await;
    }

    /// `fleet_run_op`, but a read that outlasts [`READ_DEADLINE`] on a
    /// machine too busy to serve it is answered `fleet.busy` while the
    /// asker still waits, instead of in silence after it gave up.
    async fn fleet_run_op_bounded(
        &self,
        req: &RemoteRequest,
        mode: Option<FleetMode>,
        from: RemoteQueued,
    ) -> Result<serde_json::Value, Refusal> {
        let read = matches!(
            req.op,
            RemoteOp::ListSpaces { .. } | RemoteOp::ReadSpace { .. }
        );
        if !read {
            return self.fleet_run_op(req, mode, from).await;
        }
        bounded_read(READ_DEADLINE, self.fleet_run_op(req, mode, from)).await
    }

    /// One line per handled request (docs/telemetry.md "Fleet host"): how
    /// long it sat before the handler, how long the handler took, how big
    /// the reply is. A warning past [`SLOW_REQUEST_MS`] or
    /// [`BIG_REPLY_BYTES`]: those are the requests a phone times out on.
    fn fleet_log_handled(
        &self,
        req: &RemoteRequest,
        queued_ms: u64,
        run_ms: u64,
        outcome: &Result<serde_json::Value, Refusal>,
    ) {
        let op = op_name(&req.op);
        let reply_bytes = match outcome {
            Ok(v) => serde_json::to_string(v).map_or(0, |t| t.len()),
            Err((_, m)) => m.len(),
        };
        let total_ms = queued_ms + run_ms;
        let code = outcome.as_ref().err().map(|(c, _)| *c).unwrap_or("");
        if total_ms >= SLOW_REQUEST_MS || reply_bytes >= BIG_REPLY_BYTES {
            tracing::warn!(
                req_id = %req.req_id, op = %op, queued_ms, run_ms, total_ms, reply_bytes, code,
                error.code = "fleet.slow_request",
                "a fleet request was slow or its reply is big"
            );
        } else {
            tracing::info!(
                req_id = %req.req_id, op = %op, queued_ms, run_ms, total_ms, reply_bytes, code,
                "fleet request handled"
            );
        }
    }

    async fn fleet_run_op(
        &self,
        req: &RemoteRequest,
        mode: Option<FleetMode>,
        from: RemoteQueued,
    ) -> Result<serde_json::Value, Refusal> {
        if req.op.on_any_space() {
            return self.fleet_run_any_space(req, mode, from).await;
        }
        match req.op.clone() {
            RemoteOp::StartSpace { .. } => self.fleet_host_start(req).await,
            RemoteOp::Send {
                space,
                text,
                mode,
                agent,
                model,
                effort,
                attachments,
                client_id,
            } => match self.fleet_hosted_local(&space) {
                // The picks passed the gate: as a local send's, from
                // this turn on; queued while the space runs.
                Some(local) => {
                    let row = self.space_row(&local).await.map_err(app_refusal)?;
                    if let Some(known) = self.fleet_known_send(&local, client_id.as_deref()).await {
                        return Ok(known);
                    }
                    // Its files first: none of the turn without all of them.
                    let files = self.fleet_receive_attachments(&row, &attachments).await?;
                    let from = RemoteQueued {
                        space: local.clone(),
                        ..from
                    };
                    self.fleet_send_or_queue(
                        SpaceSendRequest {
                            space: local,
                            text,
                            agent: agent.as_deref().and_then(agent_of),
                            model,
                            mode: mode.map(space_mode),
                            attachments: None,
                            effort,
                            mentions: None,
                            client_id,
                        },
                        from,
                        files,
                    )
                    .await
                }
                None => Err(refuse(codes::UNKNOWN_SPACE, "no such space on this device")),
            },
            RemoteOp::Stop { space } => match self.fleet_hosted_local(&space) {
                Some(local) => self
                    .space_stop(&local)
                    .await
                    .map(|()| serde_json::json!({}))
                    .map_err(app_refusal),
                None => Err(refuse(codes::UNKNOWN_SPACE, "no such space on this device")),
            },
            RemoteOp::ArchiveSpace { space } => match self.fleet_hosted_local(&space) {
                Some(local) => {
                    // Checked at the gate; a turn started since is this
                    // refusal from `archive_space` itself.
                    if self.space_row(&local).await.map_err(app_refusal)?.status
                        == SpaceStatus::Running
                    {
                        return Err(refuse(
                            codes::BUSY,
                            "the space is still working: stop it first, then archive it",
                        ));
                    }
                    self.archive_space(&local)
                        .await
                        .map(|()| serde_json::json!({}))
                        .map_err(app_refusal)
                        .inspect(|_| {
                            tracing::info!(space = %local, origin = %req.origin_device, "archived a hosted space for its origin");
                        })
                }
                None => Err(refuse(codes::UNKNOWN_SPACE, "no such space on this device")),
            },
            RemoteOp::UnarchiveSpace { space } => match self.fleet_hosted_local(&space) {
                Some(local) => self
                    .unarchive_space(&local)
                    .await
                    .map(|_| serde_json::json!({}))
                    .map_err(app_refusal),
                None => Err(refuse(codes::UNKNOWN_SPACE, "no such space on this device")),
            },
            RemoteOp::Answer {
                space,
                ask_id,
                answers,
            } => match self.fleet_hosted_local(&space) {
                Some(local) => {
                    let questions = self.pending_questions(&local, &ask_id).unwrap_or_default();
                    // First answer wins: answered here meanwhile, it's gone.
                    self.answer_space_question(SpaceAnswerRequest {
                        space: local,
                        question: ask_id,
                        answers: answer_items(&questions, &answers),
                    })
                    .await
                    .map(|()| serde_json::json!({}))
                    .map_err(app_refusal)
                }
                None => Err(refuse(codes::UNKNOWN_SPACE, "no such space on this device")),
            },
            RemoteOp::AnswerSecret {
                space,
                ask_id,
                save,
                sealed,
            } => match self.fleet_hosted_local(&space) {
                Some(local) => {
                    // Opened with this device's own key, on the way into the
                    // keychain; nothing of it is logged or replied.
                    let key = self
                        .fleet_key()
                        .await
                        .map_err(|e| refuse(codes::INTERNAL, e.to_string()))?;
                    let value =
                        theodore_fleet_protocol::open_secret(key.seed(), &space, &ask_id, &sealed)
                            .map_err(|_| {
                                refuse(codes::INVALID, "the secret doesn't open on this device")
                            })?;
                    self.store_secret_answer(&local, &ask_id, &value, save)
                        .await
                        .map(|()| serde_json::json!({}))
                        .map_err(app_refusal)
                }
                None => Err(refuse(codes::UNKNOWN_SPACE, "no such space on this device")),
            },
            RemoteOp::PutSecret {
                space,
                name,
                sealed,
            } => match self.fleet_hosted_local(&space) {
                Some(local) => {
                    let key = self
                        .fleet_key()
                        .await
                        .map_err(|e| refuse(codes::INTERNAL, e.to_string()))?;
                    let value = theodore_fleet_protocol::open_secret(
                        key.seed(),
                        &space,
                        &theodore_fleet_protocol::put_ask_id(&name),
                        &sealed,
                    )
                    .map_err(|_| {
                        refuse(codes::INVALID, "the secret doesn't open on this device")
                    })?;
                    self.put_space_secret(&local, &name, &value)
                        .await
                        .map(|()| serde_json::json!({}))
                        .map_err(app_refusal)
                }
                None => Err(refuse(codes::UNKNOWN_SPACE, "no such space on this device")),
            },
            RemoteOp::Confirm { confirm_id, allow } => self
                .fleet_confirm_here(&confirm_id, allow, &req.origin_device)
                .map(|()| serde_json::json!({}))
                .map_err(|_| refuse(codes::INVALID, "that request isn't waiting any more")),
            RemoteOp::SetMcpAuto {
                mcp_device,
                auto,
                until_ms,
            } => self
                .fleet_apply_auto(&mcp_device, auto, until_ms, &req.origin_device)
                .await
                .map(|()| serde_json::json!({}))
                .map_err(|e| refuse(codes::INVALID, e.to_string())),
            // `fleet_run_any_space`.
            RemoteOp::ListSpaces { .. }
            | RemoteOp::ReadSpace { .. }
            | RemoteOp::AskSpace { .. }
            | RemoteOp::SendTo { .. }
            | RemoteOp::AnswerSpace { .. }
            | RemoteOp::MergeChild { .. }
            | RemoteOp::ReadFile { .. }
            | RemoteOp::QueuedMessage { .. } => Err(refuse(codes::INTERNAL, "not a space op")),
        }
    }

    async fn fleet_reply(&self, req: RemoteRequest, outcome: Result<serde_json::Value, Refusal>) {
        let outcome = match outcome {
            Ok(value) => ReplyOutcome::Ok { value },
            Err((code, message)) => {
                tracing::info!(req_id = %req.req_id, code, reason = %message, "a fleet request failed");
                ReplyOutcome::Err {
                    code: code.to_string(),
                    message,
                }
            }
        };
        self.fleet_send_reply(&req.req_id, &req.origin_device, outcome)
            .await;
    }

    /// `start_space`: the space is made the usual way, then mapped.
    async fn fleet_host_start(&self, req: &RemoteRequest) -> Result<serde_json::Value, Refusal> {
        let RemoteOp::StartSpace {
            space: remote,
            project_id,
            goal,
            mode,
            agent,
            model,
            effort,
            parent,
            depth,
            attachments,
            source,
            ..
        } = req.op.clone()
        else {
            return Err(refuse(codes::INTERNAL, "not a start"));
        };
        // Started by automation: on its existing branch when it names one
        // (fetched, the worktree on its tip, shipping pushes back to it),
        // else a new one off its base; the source kept on the space
        // (docs/spaces.md "Started by automation").
        let source = source
            .source
            .as_deref()
            .map(crate::usecases::space_source::space_source);
        let issue = source
            .as_ref()
            .and_then(|s| crate::usecases::space_source::github_issue_of(s, &s.repo));
        let start_from = source
            .as_ref()
            .and_then(|s| s.branch.clone())
            .map(theodore_contract::SpaceStart::Branch);
        let base = source.as_ref().and_then(|s| s.base.clone());
        // Checked at the gate (`check_pick`): one this device lists.
        let agent = agent.as_deref().and_then(agent_of);
        // A concrete model from the start, never "the default": what it
        // names, else this device's default for the agent (docs/fleet.md
        // "Agent, model and effort").
        let pick = self
            .space_pick(
                &project_id,
                None,
                agent,
                model.as_deref(),
                effort.as_deref(),
            )
            .await
            .map_err(|why| refuse(codes::AGENT_UNAVAILABLE, why))?;
        // Its files first, in memory: they go into the worktree once it
        // exists, before the goal's turn (`fleet_write_pending_context`).
        let mut files = self.fleet_fetch_attachments(&attachments).await?;
        // The parent's state, when a space started this one: a git bundle
        // among the files, taken in instead of written to `.context/`; the
        // space starts on it (docs/fleet.md "Sub-spaces on another device").
        let fork = match files
            .iter()
            .position(|f| f.name == theodore_fleet_protocol::FORK_BUNDLE_NAME)
        {
            Some(i) => {
                let bundle = files.remove(i);
                let tip = self
                    .fleet_import_fork(&project_id, &remote, &bundle.bytes)
                    .await?;
                self.fleet_drop_blobs(&[bundle.blob_id]).await;
                Some(tip)
            }
            None => None,
        };
        // Marked hosted before its first turn starts: that turn's tools
        // must already be a hosted space's.
        let core = self.clone();
        let origin = req.origin_device.clone();
        let fleet_id = remote.clone();
        let mark: crate::usecases::spaces::OnSpaceCreated = Box::new(move |s: &Space| {
            core.fleet().hosting.insert(s.id.clone(), origin);
            core.fleet_stash_context(&s.id, files);
            core.note_hosted_created(&s.id, &fleet_id, std::path::Path::new(&s.worktree));
        });
        let space = self
            .create_space_with(
                CreateSpaceRequest {
                    project: project_id.clone(),
                    goal,
                    name: None,
                    branch: None,
                    base,
                    agent: Some(pick.agent),
                    model: pick.model,
                    start_from,
                    effort: pick.effort,
                    mode: Some(space_mode(mode)),
                },
                Some(mark),
                crate::usecases::spaces::NewSpaceExtras {
                    source,
                    issue,
                    fork,
                    ..Default::default()
                },
            )
            .await
            .map_err(|e| {
                let text = e.to_string();
                // The `.context` write failed: its own code, not a vague
                // internal one.
                match text
                    .split_once(crate::usecases::fleet_files::ATTACHMENTS_ERR)
                    .and_then(|(_, rest)| rest.split_once(": "))
                {
                    Some((code, why)) if code == codes::TOO_LARGE => {
                        refuse(codes::TOO_LARGE, why.to_string())
                    }
                    Some((_, why)) => refuse(codes::ATTACHMENT_FAILED, why.to_string()),
                    None => refuse(codes::INTERNAL, text),
                }
            })?;
        let project_name = self
            .fleet_projects()
            .await
            .into_iter()
            .find(|p| p.id == project_id)
            .map_or_else(|| project_id.clone(), |p| p.name);
        let data = HostedData {
            mode,
            project_id,
            project_name,
            name: space.name.clone(),
            branch: space.branch.clone(),
            title: space_label(&space).to_string(),
            track: Track::default(),
        };
        let row = FleetHostedRow {
            space: remote.clone(),
            local_space: space.id.clone(),
            origin_device: req.origin_device.clone(),
            parent,
            depth,
            created_at: self.0.deps.clock.now(),
            data: serde_json::to_value(&data).unwrap_or_default(),
        };
        self.fleet_put_hosted(&row).await;
        let name = self.fleet_name(&self.fleet_settings().await).await;
        {
            let mut mem = self.fleet();
            let me = mem.device_id.clone().unwrap_or_default();
            let view = hosted_view(&row, &data, &me, &name);
            mem.hosted
                .insert(remote.clone(), Hosted { row, data, view });
            mem.release(&remote, &req.req_id);
            mem.hosting.remove(&space.id);
        }
        tracing::info!(space = %space.id, remote = %remote, origin = %req.origin_device, "started a space for another device");
        self.fleet_observe(ObserverCmd::Hosted(remote.clone()));
        self.fleet_announce().await;
        Ok(serde_json::to_value(StartedSpace {
            space: remote,
            name: space.name,
            branch: space.branch,
        })
        .unwrap_or_default())
    }

    pub(super) async fn fleet_put_hosted(&self, row: &FleetHostedRow) {
        let store = self.0.deps.store.clone();
        let row = row.clone();
        let stored = tokio::task::spawn_blocking(move || store.fleet_hosted_put(&row)).await;
        if let Ok(Err(e)) = stored {
            tracing::warn!(error.code = e.code(), error = %e, "couldn't store a hosted fleet space");
        }
    }

    /// Reads the hosted spaces once per process.
    pub(crate) async fn fleet_load_hosted(&self) {
        self.0
            .fleet
            .hosted_loaded
            .get_or_init(|| async {
                let store = self.0.deps.store.clone();
                let rows = tokio::task::spawn_blocking(move || store.fleet_hosted_all())
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or_default();
                if rows.is_empty() {
                    return;
                }
                let name = self.fleet_name(&self.fleet_settings().await).await;
                let mut loaded = Vec::new();
                for row in rows {
                    let Ok(mut data) = serde_json::from_value::<HostedData>(row.data.clone())
                    else {
                        continue;
                    };
                    // A crash between a journal write and the row's: the
                    // journal knows the last seq.
                    let store = self.0.deps.store.clone();
                    let (space, since) = (row.space.clone(), data.track.seq);
                    let last = tokio::task::spawn_blocking(move || {
                        store.fleet_journal_since(&space, since, DEVICE_JOURNAL)
                    })
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .and_then(|evs| evs.last().map(|(s, _)| *s));
                    if let Some(last) = last {
                        data.track.seq = data.track.seq.max(last);
                    }
                    loaded.push((row, data));
                }
                {
                    let mut mem = self.fleet();
                    let me = mem.device_id.clone().unwrap_or_default();
                    for (row, data) in loaded {
                        let view = hosted_view(&row, &data, &me, &name);
                        mem.hosted
                            .insert(row.space.clone(), Hosted { row, data, view });
                    }
                }
                // What happened while closed (a restart clears questions).
                self.fleet_observe(ObserverCmd::PassAll);
            })
            .await;
    }

    // ── the observer ────────────────────────────────────────────────────

    /// Hands `cmd` to the observer, starting it on first use.
    pub(crate) fn fleet_observe(&self, cmd: ObserverCmd) {
        let tx = self.0.fleet.observer.get_or_init(|| {
            let (tx, rx) = mpsc::unbounded_channel();
            let sync = self.0.sync_tx.subscribe();
            let eph = self.0.ephemeral_tx.subscribe();
            let core = self.clone();
            tokio::spawn(async move { core.fleet_observer(rx, sync, eph).await });
            tx
        });
        let _ = tx.send(cmd);
    }

    async fn fleet_observer(
        &self,
        mut cmds: mpsc::UnboundedReceiver<ObserverCmd>,
        mut sync: broadcast::Receiver<SyncFrame>,
        mut eph: broadcast::Receiver<Ephemeral>,
    ) {
        use broadcast::error::RecvError;
        let mut mirror = Mirror::default();
        loop {
            // A held mirrored row goes when it's due (its latest value).
            let due = mirror.next_due();
            let clock = self.0.deps.clock.clone();
            let held = async move {
                match due {
                    Some(at) => {
                        let wait = (at - clock.now()).max(0) as u64;
                        clock.sleep(std::time::Duration::from_millis(wait)).await;
                    }
                    None => std::future::pending::<()>().await,
                }
            };
            // Frames first: a turn's start is published before its steps.
            tokio::select! {
                biased;
                _ = self.0.shutdown.cancelled() => return,
                frame = sync.recv() => match frame {
                    Ok(f) => {
                        self.fleet_observe_frame(&f).await;
                        self.fleet_mirror_frame(&mut mirror, &f).await;
                    }
                    Err(RecvError::Lagged(_)) => {
                        self.fleet_pass_all().await;
                        self.fleet_mirror_resync_all(&mut mirror).await;
                    }
                    Err(RecvError::Closed) => return,
                },
                cmd = cmds.recv() => match cmd {
                    Some(ObserverCmd::Hosted(remote)) => {
                        self.fleet_pass(&remote, true).await;
                        // The snapshot, after `started`.
                        self.fleet_mirror_resync(&mut mirror, &remote).await;
                    }
                    Some(ObserverCmd::Replay(resume)) => self.fleet_replay(resume).await,
                    Some(ObserverCmd::PassAll) => {
                        self.fleet_pass_all().await;
                        self.fleet_mirror_resync_all(&mut mirror).await;
                    }
                    #[cfg(test)]
                    Some(ObserverCmd::Barrier(tx)) => {
                        let _ = tx.send(mirror.next_due());
                    }
                    None => return,
                },
                ev = eph.recv() => match ev {
                    Ok(Ephemeral::RunStep { run, step }) => {
                        self.fleet_observe_step(&run, &step).await;
                        self.fleet_mirror_step(&mut mirror, &run, &step).await;
                    }
                    Ok(Ephemeral::RunStepDone { run, id, ok, summary, background }) => {
                        self.fleet_mirror_step_done(&mut mirror, &run, &id, (ok, summary, background)).await;
                    }
                    Ok(Ephemeral::AgentDelta { run, text, .. }) => {
                        self.fleet_mirror_delta(&mut mirror, &run, &text).await;
                    }
                    Ok(Ephemeral::RunTextBreak { run }) => {
                        self.fleet_mirror_text_break(&mut mirror, &run).await;
                    }
                    Ok(_) | Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => return,
                },
                () = held => self.fleet_mirror_flush(&mut mirror).await,
            }
        }
    }

    pub(super) fn fleet_by_local(&self) -> HashMap<String, String> {
        self.fleet()
            .hosted
            .values()
            .map(|h| (h.row.local_space.clone(), h.row.space.clone()))
            .collect()
    }

    async fn fleet_pass_all(&self) {
        let remotes: Vec<String> = self.fleet().hosted.keys().cloned().collect();
        for r in remotes {
            self.fleet_pass(&r, true).await;
        }
    }

    async fn fleet_observe_frame(&self, frame: &SyncFrame) {
        // A project added, removed or made ready, or an agent turned on or
        // off or its model or effort changed, changes what this device
        // offers: tell the cloud (a no-op unless remote requests are on).
        if self.fleet().link.is_some() && frame.actions.iter().any(offer_changed) {
            let core = self.clone();
            tokio::spawn(async move { core.fleet_announce().await });
        }
        let by_local = self.fleet_by_local();
        if by_local.is_empty() {
            return;
        }
        let mut dirty: BTreeMap<String, bool> = BTreeMap::new();
        for a in &frame.actions {
            if a.model == models::SPACE {
                if let Some(r) = by_local.get(&a.model_id) {
                    dirty.entry(r.clone()).or_insert(false);
                }
            } else if a.model == models::CHAT_MESSAGE
                && let Some(local) = a
                    .data
                    .as_ref()
                    .and_then(|d| d.get("pr"))
                    .and_then(|p| p.as_str())
                    .and_then(|p| p.strip_prefix("space:"))
                && let Some(r) = by_local.get(local)
            {
                dirty.insert(r.clone(), true);
            }
        }
        for (remote, chat) in dirty {
            self.fleet_pass(&remote, chat).await;
        }
    }

    async fn fleet_observe_step(&self, run: &str, step: &TurnStep) {
        let TurnStep::Tool {
            name,
            target,
            detail,
            parent: None,
            ..
        } = step
        else {
            return;
        };
        let Some(local) = run.strip_prefix("space:").and_then(|r| r.split(':').next()) else {
            return;
        };
        let Some(remote) = self.fleet_by_local().get(local).cloned() else {
            return;
        };
        // The turn's start first, if its frame hasn't been looked at yet.
        let current = self
            .fleet()
            .hosted
            .get(&remote)
            .and_then(|h| h.data.track.current.clone());
        if current.as_deref() != Some(run) {
            self.fleet_pass(&remote, false).await;
        }
        let Some(mut track) = self
            .fleet()
            .hosted
            .get(&remote)
            .map(|h| h.data.track.clone())
        else {
            return;
        };
        let summary = target
            .as_deref()
            .or(detail.as_deref())
            .unwrap_or_default()
            .lines()
            .next()
            .unwrap_or_default();
        let event = RemoteSpaceEvent::Tool {
            turn: track.turn,
            name: truncate(name, 80),
            summary: truncate(summary, 200),
        };
        self.fleet_journal(&remote, &mut track, event).await;
        if let Some(h) = self.fleet().hosted.get_mut(&remote) {
            h.data.track.seq = track.seq;
        }
    }

    /// The text that started `run`'s turn.
    async fn fleet_turn_text(&self, run: &str) -> String {
        let Some(message) = run.rsplit(':').next() else {
            return String::new();
        };
        let store = self.0.deps.store.clone();
        let id = message.to_string();
        tokio::task::spawn_blocking(move || store.get(models::CHAT_MESSAGE, &id))
            .await
            .ok()
            .and_then(Result::ok)
            .flatten()
            .and_then(|r| serde_json::from_value::<ChatMessage>(r.data).ok())
            .map(|m| truncate(&m.text, 2000))
            .unwrap_or_default()
    }

    /// Agent replies of `local` not reported yet, oldest first.
    async fn fleet_new_replies(&self, local: &str, track: &Track) -> Vec<ChatMessage> {
        let store = self.0.deps.store.clone();
        let key = space_chat_key(local).0;
        let rows =
            tokio::task::spawn_blocking(move || store.query(models::CHAT_MESSAGE, "pr", &key))
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
        let mut out: Vec<ChatMessage> = rows
            .into_iter()
            .filter_map(|r| serde_json::from_value::<ChatMessage>(r.data).ok())
            .filter(|m| matches!(m.author, Author::Agent(_)) && m.queued.is_none())
            .filter(|m| {
                m.at >= track.reply_at && m.run.as_ref().is_some_and(|r| !track.ended.contains(r))
            })
            .collect();
        out.sort_by_key(|m| m.at);
        out
    }

    /// Compares hosted space `remote` with what was last reported, and
    /// reports the difference.
    async fn fleet_pass(&self, remote: &str, chat: bool) {
        let Some((row_meta, data)) = self
            .fleet()
            .hosted
            .get(remote)
            .map(|h| (h.row.clone(), h.data.clone()))
        else {
            return;
        };
        let local = row_meta.local_space.clone();
        let Ok(space) = self.space_row(&local).await else {
            return;
        };
        let mut track = data.track.clone();
        let mut events = Vec::new();
        let me = self.fleet().device_id.clone().unwrap_or_default();
        let device_name = self.fleet_name(&self.fleet_settings().await).await;
        if !track.started {
            track.started = true;
            events.push(RemoteSpaceEvent::Started {
                host_device: me.clone(),
                origin_device: row_meta.origin_device.clone(),
                project_id: data.project_id.clone(),
                project_name: data.project_name.clone(),
                name: space.name.clone(),
                branch: space.branch.clone(),
                mode: data.mode,
                parent: row_meta.parent.clone(),
                depth: row_meta.depth,
            });
        }
        if space.status == SpaceStatus::Running
            && let Some(run) = &space.run
            && track.current.as_ref() != Some(run)
            && !track.ended.contains(run)
        {
            track.turn += 1;
            track.current = Some(run.clone());
            events.push(RemoteSpaceEvent::TurnStarted {
                turn: track.turn,
                text: self.fleet_turn_text(run).await,
            });
        }
        let look = chat
            || space.turns != track.turns
            || (track.current.is_some() && space.run != track.current);
        if look {
            for m in self.fleet_new_replies(&local, &track).await {
                let Some(run) = m.run.clone() else { continue };
                if track.current.as_ref() != Some(&run) {
                    track.turn += 1;
                    events.push(RemoteSpaceEvent::TurnStarted {
                        turn: track.turn,
                        text: self.fleet_turn_text(&run).await,
                    });
                }
                if !m.text.trim().is_empty() {
                    let text = truncate(&m.text, 8000);
                    track.last_reply = Some(text.clone());
                    events.push(RemoteSpaceEvent::Reply {
                        turn: track.turn,
                        text,
                    });
                }
                let (outcome, message) = match m.failed.as_deref() {
                    None => (TurnOutcome::Done, None),
                    Some("stopped") => (TurnOutcome::Stopped, None),
                    Some(e) => (TurnOutcome::Failed, Some(truncate(e, 500))),
                };
                events.push(RemoteSpaceEvent::TurnEnded {
                    turn: track.turn,
                    outcome,
                    message,
                });
                track.ended.push(run);
                if track.ended.len() > ENDED_KEPT {
                    track.ended.remove(0);
                }
                track.reply_at = track.reply_at.max(m.at);
                track.current = None;
            }
            track.turns = space.turns;
        }
        let mut asks = Vec::new();
        let qid = space.question.as_ref().map(|q| q.id.clone());
        if qid != track.question {
            if let Some(old) = track.question.take() {
                events.push(RemoteSpaceEvent::QuestionCleared {
                    ask_id: old.clone(),
                });
                asks.push(Outgoing::Resolved(old));
            }
            if let Some(q) = &space.question {
                let questions = remote_questions(&wire_items(q));
                events.push(RemoteSpaceEvent::Question {
                    ask_id: q.id.clone(),
                    questions: questions.clone(),
                });
                asks.push(Outgoing::Ask(RemoteAsk {
                    ask_id: q.id.clone(),
                    space: remote.to_string(),
                    host_device: me.clone(),
                    from: format!("{device_name} · {}", space_label(&space)),
                    questions,
                }));
            }
            track.question = qid;
        }
        let status = remote_status(&space);
        if track.status != Some(status) {
            track.status = Some(status);
            // Unarchived: told again if it is archived and a reset lists it.
            track.gone_told &= status == RemoteSpaceStatus::Stopped;
            events.push(RemoteSpaceEvent::Status { status });
        }
        let renamed = space.name != data.name
            || space.branch != data.branch
            || space_label(&space) != data.title;
        let changed = !events.is_empty() || renamed;
        if !changed && track == data.track {
            return;
        }
        for event in events {
            self.fleet_journal(remote, &mut track, event).await;
        }
        for msg in asks {
            match msg {
                Outgoing::Ask(ask) => self.fleet_send_ask(&ask).await,
                Outgoing::Resolved(ask_id) => {
                    self.fleet_send_msg(ClientMessage::AskResolved { ask_id });
                }
            }
        }
        let (row, view) = {
            let mut mem = self.fleet();
            let Some(h) = mem.hosted.get_mut(remote) else {
                return;
            };
            h.data.track = track;
            h.data.name = space.name.clone();
            h.data.title = space_label(&space).to_string();
            h.data.branch = space.branch.clone();
            h.row.data = serde_json::to_value(&h.data).unwrap_or_default();
            let mut view = hosted_view(&h.row, &h.data, &me, &device_name);
            view.question = space.question.as_ref().map(|q| FleetQuestion {
                ask_id: q.id.clone(),
                space: remote.to_string(),
                from: format!("{device_name} · {}", space_label(&space)),
                questions: ui_questions(&remote_questions(&wire_items(q))),
                via: None,
            });
            h.view = view.clone();
            (h.row.clone(), view)
        };
        self.fleet_put_hosted(&row).await;
        if changed {
            self.emit(Ephemeral::FleetSpace { space: view });
            self.0.fleet.changed.notify_waiters();
        }
    }

    /// Journals `event` as `remote`'s next and sends it.
    async fn fleet_journal(&self, remote: &str, track: &mut Track, event: RemoteSpaceEvent) {
        track.seq += 1;
        let seq = track.seq;
        if let Ok(value) = serde_json::to_value(&event) {
            let store = self.0.deps.store.clone();
            let space = remote.to_string();
            let kept = tokio::task::spawn_blocking(move || {
                store.fleet_journal_append(&space, seq, &value, DEVICE_JOURNAL)
            })
            .await;
            if let Ok(Err(e)) = kept {
                tracing::warn!(error.code = e.code(), error = %e, "couldn't journal a fleet event");
            }
        }
        self.emit(Ephemeral::FleetSpaceLine {
            space: remote.to_string(),
            line: line_of(seq, &event),
        });
        self.fleet_send_event(remote, seq, event).await;
    }

    /// An archived hosted space the cloud still lists: a fresh `stopped`
    /// event (journaled, the next seq), once per space.
    async fn fleet_tell_gone(&self, remote: &str) {
        let Some(mut track) = self
            .fleet()
            .hosted
            .get(remote)
            .map(|h| h.data.track.clone())
            .filter(|t| !t.gone_told)
        else {
            return;
        };
        track.gone_told = true;
        self.fleet_journal(
            remote,
            &mut track,
            RemoteSpaceEvent::Status {
                status: RemoteSpaceStatus::Stopped,
            },
        )
        .await;
        let row = {
            let mut mem = self.fleet();
            let Some(h) = mem.hosted.get_mut(remote) else {
                return;
            };
            h.data.track = track;
            h.row.data = serde_json::to_value(&h.data).unwrap_or_default();
            h.row.clone()
        };
        self.fleet_put_hosted(&row).await;
        tracing::info!(space = %remote, "fleet: told the cloud an archived hosted space is archived");
    }

    /// Sends event `seq` of hosted space `remote`, signed as its host.
    pub(super) async fn fleet_send_event(&self, remote: &str, seq: u64, event: RemoteSpaceEvent) {
        let me = {
            let mem = self.fleet();
            // Offline, the link drops it anyway; before the space's replay,
            // the replay sends it, in order (`replay_pending`).
            if !mem.connected || mem.replay_pending.contains(remote) {
                return;
            }
            mem.device_id.clone()
        };
        let Some(me) = me else {
            return;
        };
        let key = match self.fleet_key().await {
            Ok(k) => k,
            Err(e) => {
                tracing::warn!(error.code = e.code(), error = %e, "no fleet key to sign an event");
                return;
            }
        };
        let body = SpaceEventBody {
            space: remote.to_string(),
            seq,
            host_device: me,
            event,
        };
        self.fleet_send_msg(ClientMessage::SpaceEvent {
            envelope: SignedEnvelope::seal_as(&body, &key, Domain::Event),
        });
    }

    /// Sends a question of a hosted space, signed as its host.
    async fn fleet_send_ask(&self, ask: &RemoteAsk) {
        let key = match self.fleet_key().await {
            Ok(k) => k,
            Err(e) => {
                tracing::warn!(error.code = e.code(), error = %e, "no fleet key to sign a question");
                return;
            }
        };
        self.fleet_send_msg(ClientMessage::Ask {
            envelope: SignedEnvelope::seal_as(ask, &key, Domain::Ask),
        });
    }

    /// After a welcome: what the cloud lacks of each hosted space, then the
    /// questions still waiting (an `ask` sent while offline was dropped).
    async fn fleet_replay(&self, resume: BTreeMap<String, u64>) {
        self.fleet_pass_all().await;
        let hosted: Vec<(String, String, u64, bool)> = self
            .fleet()
            .hosted
            .values()
            .map(|h| {
                (
                    h.row.space.clone(),
                    h.row.local_space.clone(),
                    h.data.track.seq,
                    h.data.track.archived(),
                )
            })
            .collect();
        let mut sent = 0usize;
        let me = self.fleet().device_id.clone().unwrap_or_default();
        let device_name = self.fleet_name(&self.fleet_settings().await).await;
        for (remote, local, seq, archived) in hosted {
            // The welcome lists every space the cloud has this device host;
            // one it doesn't know (forgotten, pruned, or a reset relay)
            // would only be refused, event by event, on every connect.
            let Some(&since) = resume.get(&remote) else {
                tracing::debug!(%remote, "not replayed: the cloud doesn't know this hosted space");
                continue;
            };
            // Only this task journals events, so none can slip between the
            // read below and the live ones that follow it.
            self.fleet().replay_pending.remove(&remote);
            // Archived here, listed by the cloud (a hub reset made it again
            // from an older build's hello): nothing to replay, and a fresh
            // `stopped` once, so the cloud and its followers let it go.
            if archived {
                self.fleet_tell_gone(&remote).await;
                continue;
            }
            if since < seq {
                let store = self.0.deps.store.clone();
                let space = remote.clone();
                let events = tokio::task::spawn_blocking(move || {
                    store.fleet_journal_since(&space, since, DEVICE_JOURNAL)
                })
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
                for (seq, value) in replay_set(events) {
                    let Ok(event) = serde_json::from_value::<RemoteSpaceEvent>(value) else {
                        continue;
                    };
                    self.fleet_send_event(&remote, seq, event).await;
                    sent += 1;
                    if sent.is_multiple_of(REPLAY_BURST) {
                        tokio::time::sleep(REPLAY_PAUSE).await;
                    }
                }
            }
            if let Ok(space) = self.space_row(&local).await
                && let Some(q) = &space.question
            {
                self.fleet_send_ask(&RemoteAsk {
                    ask_id: q.id.clone(),
                    space: remote.clone(),
                    host_device: me.clone(),
                    from: format!("{device_name} · {}", space_label(&space)),
                    questions: remote_questions(&wire_items(q)),
                })
                .await;
            }
        }
        #[cfg(test)]
        self.0.fleet.replays.send_modify(|n| *n += 1);
    }
}

/// A hosted space as the UI lists it.
pub(crate) fn hosted_view(
    row: &FleetHostedRow,
    data: &HostedData,
    me: &str,
    device_name: &str,
) -> FleetRemoteSpace {
    FleetRemoteSpace {
        space: row.space.clone(),
        host_device: me.to_string(),
        host_name: device_name.to_string(),
        origin_device: row.origin_device.clone(),
        project_name: data.project_name.clone(),
        name: data.name.clone(),
        branch: data.branch.clone(),
        status: data
            .track
            .status
            .map_or(FleetSpaceStatus::Running, ui_status),
        mode: space_mode(data.mode),
        depth: row.depth,
        parent: row.parent.clone(),
        last_reply: data.track.last_reply.clone(),
        question: None,
        hosted_here: true,
        local_space: Some(row.local_space.clone()),
        error: None,
    }
}

/// A space as people know it: its title once it has one, else its name.
pub(crate) fn space_label(space: &theodore_contract::Space) -> &str {
    space
        .title
        .as_deref()
        .filter(|t| !t.trim().is_empty())
        .unwrap_or(&space.name)
}

#[cfg(test)]
mod replay_tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_replay_sends_started_every_mirror_and_only_the_newest_ring() {
        let mut events = vec![(1, json!({"kind": "started"}))];
        for seq in 2..=(CLOUD_RING as u64 + 101) {
            let kind = if seq % 10 == 0 { "mirror" } else { "status" };
            events.push((seq, json!({ "kind": kind })));
        }
        let mirrors = events.iter().filter(|(_, v)| v["kind"] == "mirror").count();
        let out = replay_set(events.clone());
        let ringed: Vec<u64> = out
            .iter()
            .filter(|(_, v)| v["kind"] == "status")
            .map(|(s, _)| *s)
            .collect();
        assert_eq!(ringed.len(), CLOUD_RING);
        // The newest ones, in order.
        assert_eq!(*ringed.last().unwrap(), CLOUD_RING as u64 + 101);
        assert!(ringed.windows(2).all(|w| w[0] < w[1]));
        assert_eq!(out[0].0, 1);
        assert_eq!(
            out.iter().filter(|(_, v)| v["kind"] == "mirror").count(),
            mirrors
        );
        // A short journal goes whole.
        assert_eq!(replay_set(events[..20].to_vec()).len(), 20);
    }

    #[tokio::test]
    async fn a_slow_read_is_answered_busy_and_a_quick_one_passes() {
        use std::time::Duration;
        let slow = bounded_read(Duration::from_millis(20), async {
            tokio::time::sleep(Duration::from_secs(30)).await;
            Ok::<_, Refusal>(1)
        })
        .await;
        assert_eq!(slow.unwrap_err().0, codes::BUSY);
        let quick = bounded_read(Duration::from_secs(5), async { Ok::<_, Refusal>(2) }).await;
        assert_eq!(quick.unwrap(), 2);
        // A refusal of the read itself is passed on, not turned into busy.
        let refused = bounded_read(Duration::from_secs(5), async {
            Err::<u8, _>(refuse(codes::INVALID, "x"))
        })
        .await;
        assert_eq!(refused.unwrap_err().0, codes::INVALID);
    }
}
