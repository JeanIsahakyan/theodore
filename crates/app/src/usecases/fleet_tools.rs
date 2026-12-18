//! The fleet tools of `space-tools` (docs/fleet.md "Agents use it too"):
//! an agent in a space here starts, steers and reads spaces on the user's
//! other devices, with this device's authority. Listed only while the
//! fleet is on and connected.
//!
//! ```text
//! caller hosted here for the fleet ─▶ fleet_devices / read / wait only:
//!                                     no trust passes through it
//! results carry no unsigned free text: device ids as the cloud issues
//!   them, device names are the pins' (sanitized), project ids pass a
//!   strict pattern (names never), space names, branches, replies and
//!   questions come from signed events or replies, a refusal is its code
//!   alone (a verified target's words stay in the UI)
//! caller of this device's own, turn in Edit or Run
//!   ─▶ fleet_start_space on a device pinned here, mode ≤ the turn's,
//!      parent = the caller's stable fleet id, depth 1, ≤ MAX_CHILDREN
//!   ─▶ fleet_send (mode ≤ the turn's) / fleet_stop / fleet_read /
//!      fleet_wait on spaces it (or its children) started, nothing else
//! ```

use std::time::Duration;

use theodore_contract::{FleetRemoteSpace, FleetSendRequest, FleetSpaceStatus, SpaceMode};
use theodore_fleet_protocol::{DeviceSummary, MAX_CHILDREN, MAX_DEPTH};
use theodore_ports::{
    FLEET_WAIT_MAX_MS, FleetToolDevice, FleetToolLine, FleetToolRead, FleetToolSpace,
    FleetToolWait, SpaceToolError,
};

use crate::core::Core;
use crate::error::AppError;
use crate::usecases::fleet::{FleetMem, FleetSettings, TrustedDevice, mode_str};
use crate::usecases::fleet_origin::{FleetFail, RemotePick, agent_error, settled};

/// How long `fleet_start_space` waits for the other device to say yes.
const START_WAIT: Duration = Duration::from_secs(20);

/// Told to the agent when its turn has the fleet tools.
pub(crate) const FLEET_TOOLS_PROMPT: &str = "The user's other devices are reachable \
     through the fleet tools: fleet_devices lists the trusted ones that take remote spaces \
     (their projects and highest mode); fleet_start_space starts a space with a goal in one \
     of their projects; fleet_send sends it a message, fleet_wait waits until spaces settle, \
     fleet_read reads a space's replies and history, fleet_stop stops its turn. Use them \
     only when the user asks for work on another device, or to split work they asked for \
     across devices.";

fn unavailable(e: AppError) -> SpaceToolError {
    SpaceToolError::Unavailable(e.to_string())
}

fn refused(why: impl Into<String>) -> SpaceToolError {
    SpaceToolError::Unavailable(why.into())
}

fn status_word(s: FleetSpaceStatus) -> &'static str {
    match s {
        FleetSpaceStatus::Starting => "starting",
        FleetSpaceStatus::Running => "running",
        FleetSpaceStatus::Idle => "idle",
        FleetSpaceStatus::Waiting => "waiting",
        FleetSpaceStatus::Stopped => "stopped",
        FleetSpaceStatus::Failed => "failed",
    }
}

/// A space as an agent reads it. `error` is `Outbound::agent_error` (a
/// refusal's code alone), never `v.error`, which carries the target's words
/// for the UI.
pub(crate) fn tool_space(v: &FleetRemoteSpace, error: Option<&str>) -> FleetToolSpace {
    FleetToolSpace {
        space: v.space.clone(),
        device: v.host_name.clone(),
        name: v.name.clone(),
        branch: v.branch.clone(),
        status: status_word(v.status).into(),
        last_reply: v.last_reply.clone(),
        question: v.question.as_ref().map(|q| {
            q.questions
                .iter()
                .map(|i| i.question.clone())
                .collect::<Vec<_>>()
                .join(" / ")
        }),
        error: error.map(str::to_string),
    }
}

fn parse_mode(mode: &str) -> Result<SpaceMode, SpaceToolError> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "ask" => Ok(SpaceMode::Ask),
        "plan" => Ok(SpaceMode::Plan),
        "edit" | "" => Ok(SpaceMode::Edit),
        "run" => Ok(SpaceMode::Run),
        other => Err(refused(format!(
            "unknown mode {other:?}: ask, plan, edit or run"
        ))),
    }
}

fn rank(m: SpaceMode) -> u8 {
    match m {
        SpaceMode::Ask => 0,
        SpaceMode::Plan => 1,
        SpaceMode::Edit => 2,
        SpaceMode::Run => 3,
    }
}

fn mode_word(m: SpaceMode) -> &'static str {
    mode_str(crate::usecases::fleet::fleet_mode(m))
}

/// The pin of `d`, when it's pinned here with the key the cloud lists now.
fn pin_of<'a>(d: &DeviceSummary, s: &'a FleetSettings) -> Option<&'a TrustedDevice> {
    s.trusted_devices
        .iter()
        .find(|t| t.device_id == d.device_id && t.public_key == d.public_key)
}

/// Longest project id an agent may see.
const PROJECT_ID_MAX: usize = 100;
/// Most `:` in a project id an agent may see (`local:app` has one).
const PROJECT_ID_COLONS_MAX: usize = 4;

/// A project id as an agent may see it: `^[A-Za-z0-9._:/@+-]{1,100}$` with
/// at most 4 `:` (`local:app`, `github.com/acme/app`); anything else is
/// dropped. The pattern keeps out spaces and punctuation; the length and
/// colon caps keep a hostile listing from smuggling a sentence through
/// in `key:value` form.
pub(crate) fn safe_project_id(id: &str) -> bool {
    (1..=PROJECT_ID_MAX).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".:_/@+-".contains(&b))
        && id.bytes().filter(|&b| b == b':').count() <= PROJECT_ID_COLONS_MAX
}

/// Whether `space` (followed here) was started by `caller`'s agent, or by
/// a space that was.
fn started_by(mem: &FleetMem, space: &str, caller: &str) -> bool {
    let mut at = space.to_string();
    // A chain is at most MAX_DEPTH long; a few more steps end any loop.
    for _ in 0..=(MAX_DEPTH + 2) {
        let Some(o) = mem.outbound.get(&at) else {
            return false;
        };
        if o.started_by.as_deref() == Some(caller) {
            return true;
        }
        match &o.view.parent {
            Some(p) => at = p.clone(),
            None => return false,
        }
    }
    false
}

/// A device and project a start names, resolved (`Core::fleet_tool_target`).
pub(crate) struct ToolTarget {
    pub device_id: String,
    pub project_id: String,
    /// Spaces the caller started on other devices already.
    pub children: usize,
    pub offered: Vec<theodore_fleet_protocol::FleetAgentInfo>,
    /// The host's Theodore version, as the cloud lists it.
    pub app_version: String,
    /// Its name as pinned here.
    pub name: String,
    /// Its key as pinned here.
    pub public_key: String,
}

impl Core {
    /// The fleet tools are listed: the fleet is on and connected.
    pub fn fleet_tools_available(&self) -> bool {
        self.0
            .fleet
            .tools_on
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    fn fleet_tools_check(&self) -> Result<(), SpaceToolError> {
        if self.fleet_tools_available() {
            Ok(())
        } else {
            Err(refused("the fleet isn't connected"))
        }
    }

    /// Start, send and stop: never from a space acting for another device
    /// (hosted here for it, or its turn runs for it: that device's trust
    /// doesn't reach this one's), and only from a turn that may change
    /// things.
    async fn fleet_tools_steer(&self, caller: &str, turn: SpaceMode) -> Result<(), SpaceToolError> {
        if self.acting_for(caller).await.is_some() {
            return Err(refused(
                "this space runs here for another device: it can't start or steer spaces \
                 on other devices",
            ));
        }
        if rank(turn) < rank(SpaceMode::Edit) {
            return Err(refused(format!(
                "this turn is in {} mode: starting or steering spaces on other devices needs \
                 Edit or Run",
                mode_word(turn)
            )));
        }
        Ok(())
    }

    /// Other devices that are online, take remote spaces and are trusted
    /// here.
    pub async fn fleet_tool_devices(&self) -> Result<Vec<FleetToolDevice>, SpaceToolError> {
        self.fleet_tools_check()?;
        let s = self.fleet_settings().await;
        let mem = self.fleet();
        let me = mem.device_id.clone();
        // The cloud's listing is unsigned: the name is the pin's, project
        // ids pass only in a strict shape, and project names never.
        Ok(mem
            .devices
            .iter()
            .filter(|d| d.online && d.info.accepts_remote && d.info.kind.hosts())
            .filter(|d| me.as_deref() != Some(d.device_id.as_str()))
            .filter_map(|d| {
                let pin = pin_of(d, &s)?;
                Some(FleetToolDevice {
                    device_id: d.device_id.clone(),
                    name: pin.name.clone(),
                    projects: d
                        .info
                        .projects
                        .iter()
                        .map(|p| p.id.clone())
                        .filter(|id| safe_project_id(id))
                        .collect(),
                    max_mode: mode_str(d.info.max_mode).into(),
                })
            })
            .collect())
    }

    /// The device and project a start on another device names, as the
    /// agent may use them: a device pinned here (by id or a pinned name no
    /// other has), a project of its by id (or, with `by_name`, by the
    /// local project's name when its id isn't there), and how many spaces
    /// `caller` has started already.
    pub(crate) async fn fleet_tool_target(
        &self,
        caller: &str,
        device: &str,
        project: &str,
        by_name: Option<&str>,
    ) -> Result<ToolTarget, SpaceToolError> {
        let project_ok = |id: &str, name: &str| {
            id == project || (project.is_empty() && by_name.is_some_and(|n| n == name))
        };
        let s = self.fleet_settings().await;
        let found = {
            let mem = self.fleet();
            let me = mem.device_id.clone();
            let candidates: Vec<(&DeviceSummary, &TrustedDevice)> = mem
                .devices
                .iter()
                .filter(|d| me.as_deref() != Some(d.device_id.as_str()))
                // A phone or the web app runs no spaces.
                .filter(|d| d.info.kind.hosts())
                .filter_map(|d| pin_of(d, &s).map(|p| (d, p)))
                .collect();
            // By id; else by a pinned name no other trusted device has.
            let (d, pin) = match candidates.iter().find(|(d, _)| d.device_id == device) {
                Some(c) => *c,
                None => {
                    let named: Vec<&(&DeviceSummary, &TrustedDevice)> = candidates
                        .iter()
                        .filter(|(_, p)| p.name.eq_ignore_ascii_case(device))
                        .collect();
                    match named.as_slice() {
                        [c] => **c,
                        [] => {
                            return Err(refused(format!(
                                "no trusted device {device:?} in the fleet; fleet_devices lists them"
                            )));
                        }
                        _ => {
                            return Err(refused(format!(
                                "several trusted devices are named {device:?}: use its device_id \
                                 from fleet_devices"
                            )));
                        }
                    }
                }
            };
            // By id only: names are the cloud's word.
            let p = d
                .info
                .projects
                .iter()
                .find(|p| project_ok(&p.id, &p.name) && safe_project_id(&p.id))
                .ok_or_else(|| {
                    refused(format!(
                        "{} has no project {project:?}; fleet_devices lists their ids",
                        pin.name
                    ))
                })?;
            let children = mem
                .outbound
                .values()
                .filter(|o| o.started_by.as_deref() == Some(caller))
                .count();
            ToolTarget {
                device_id: d.device_id.clone(),
                project_id: p.id.clone(),
                children,
                offered: d.info.agents.clone(),
                app_version: d.info.app_version.clone(),
                name: pin.name.clone(),
                public_key: pin.public_key.clone(),
            }
        };
        Ok(found)
    }

    /// `fleet_start_space` from the agent of `caller` (a local space id),
    /// whose turn runs in `turn`.
    pub async fn fleet_tool_start(
        &self,
        caller: &str,
        turn: SpaceMode,
        device: &str,
        project: &str,
        goal: &str,
        mode: &str,
    ) -> Result<FleetToolSpace, SpaceToolError> {
        self.fleet_tools_check()?;
        self.fleet_tools_steer(caller, turn).await?;
        let mode = parse_mode(mode)?;
        if rank(mode) > rank(turn) {
            return Err(refused(format!(
                "{} is above this turn's mode ({}): a space starts others at most in its own",
                mode_word(mode),
                mode_word(turn)
            )));
        }
        let ToolTarget {
            device_id,
            project_id,
            children,
            offered,
            ..
        } = self
            .fleet_tool_target(caller, device, project, None)
            .await?;
        if children >= MAX_CHILDREN as usize {
            return Err(refused(format!(
                "a space starts at most {MAX_CHILDREN} others"
            )));
        }
        // A stable parent id, so the cloud counts this space's children
        // across restarts.
        let parent = self.fleet_parent_id(caller).await;
        // On the caller's agent, model and effort as far as that device
        // runs them; the rest is its default, made concrete there.
        let pick = match self.space_row(caller).await {
            Ok(me) => {
                let (agent, model, effort) = crate::usecases::fleet_agents::inherited_pick(
                    &offered,
                    me.agent,
                    me.model.as_deref(),
                    me.effort.as_deref(),
                );
                RemotePick {
                    agent,
                    model,
                    effort,
                    machine: None,
                    ..Default::default()
                }
            }
            Err(_) => RemotePick::default(),
        };
        let (view, rx) = self
            .fleet_start_remote(
                &device_id,
                &project_id,
                goal,
                mode,
                pick,
                Some(parent),
                1,
                Some(caller.to_string()),
            )
            .await
            .map_err(unavailable)?;
        // A refusal is the agent's to hear, by its code; no word in time,
        // it's starting.
        if let Err(FleetFail::Refused(answer)) = Self::fleet_await(rx, START_WAIT).await {
            return Err(refused(agent_error(&answer).unwrap_or_default()));
        }
        Ok(self
            .fleet_tool_view(&view.space)
            .unwrap_or_else(|| tool_space(&view, None)))
    }

    fn fleet_tool_view(&self, space: &str) -> Option<FleetToolSpace> {
        self.fleet()
            .outbound
            .get(space)
            .map(|o| tool_space(&o.view, o.agent_error.as_deref()))
    }

    /// `space` as `caller`'s agent may see it: only one it started (or
    /// one of those did). Spaces the user started aren't the agent's.
    fn fleet_tool_known(
        &self,
        caller: &str,
        space: &str,
    ) -> Result<FleetToolSpace, SpaceToolError> {
        let mem = self.fleet();
        match mem.outbound.get(space) {
            Some(o) if started_by(&mem, space, caller) => {
                Ok(tool_space(&o.view, o.agent_error.as_deref()))
            }
            _ => Err(refused(format!(
                "no fleet space {space} started by this space"
            ))),
        }
    }

    pub async fn fleet_tool_send(
        &self,
        caller: &str,
        turn: SpaceMode,
        space: &str,
        text: &str,
    ) -> Result<FleetToolSpace, SpaceToolError> {
        self.fleet_tools_check()?;
        self.fleet_tools_steer(caller, turn).await?;
        self.fleet_tool_known(caller, space)?;
        // At most the turn's mode, and never above the space's own.
        let own = self
            .fleet()
            .outbound
            .get(space)
            .map_or(turn, |o| o.view.mode);
        let mode = if rank(own) <= rank(turn) { own } else { turn };
        self.fleet_send_req(FleetSendRequest {
            client_id: None,
            space: space.to_string(),
            text: text.to_string(),
            mode: Some(mode),
            agent: None,
            model: None,
            effort: None,
        })
        .await
        .map_err(|e| unavailable(e.for_agent()))?;
        self.fleet_tool_known(caller, space)
    }

    pub async fn fleet_tool_stop(
        &self,
        caller: &str,
        space: &str,
    ) -> Result<FleetToolSpace, SpaceToolError> {
        self.fleet_tools_check()?;
        // Stopping changes nothing but the other space's turn; still not
        // from a space acting for another device.
        if self.acting_for(caller).await.is_some() {
            return Err(refused(
                "this space runs here for another device: it can't steer spaces on other devices",
            ));
        }
        self.fleet_tool_known(caller, space)?;
        self.fleet_stop_req(space)
            .await
            .map_err(|e| unavailable(e.for_agent()))?;
        self.fleet_tool_known(caller, space)
    }

    /// Until every one of `spaces` is idle, waiting, stopped or failed, or
    /// `timeout_ms` (at most `FLEET_WAIT_MAX_MS`).
    pub async fn fleet_tool_wait(
        &self,
        caller: &str,
        spaces: &[String],
        timeout_ms: u64,
    ) -> Result<FleetToolWait, SpaceToolError> {
        self.fleet_tools_check()?;
        if spaces.is_empty() {
            return Err(refused("name at least one space"));
        }
        for s in spaces {
            self.fleet_tool_known(caller, s)?;
        }
        let deadline =
            tokio::time::Instant::now() + Duration::from_millis(timeout_ms.min(FLEET_WAIT_MAX_MS));
        loop {
            // Registered (enabled) before the look, so a change in between
            // still wakes: `notify_waiters` skips a `Notified` that was never
            // polled, and the wait would sleep out its whole deadline.
            let changed = self.0.fleet.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            let (all, views) = {
                let mem = self.fleet();
                let views: Vec<FleetToolSpace> = spaces
                    .iter()
                    .filter_map(|s| mem.outbound.get(s))
                    .map(|o| tool_space(&o.view, o.agent_error.as_deref()))
                    .collect();
                let all = spaces
                    .iter()
                    .filter_map(|s| mem.outbound.get(s))
                    .all(|o| settled(o.view.status));
                (all, views)
            };
            if all || tokio::time::Instant::now() >= deadline {
                return Ok(FleetToolWait {
                    settled: all,
                    spaces: views,
                });
            }
            tokio::select! {
                _ = changed => {}
                _ = tokio::time::sleep_until(deadline) => {}
                _ = self.0.shutdown.cancelled() => {
                    return Err(refused("Theodore is closing"));
                }
            }
        }
    }

    pub async fn fleet_tool_read(
        &self,
        caller: &str,
        space: &str,
        since: u64,
    ) -> Result<FleetToolRead, SpaceToolError> {
        self.fleet_tools_check()?;
        let view = self.fleet_tool_known(caller, space)?;
        let lines = self
            .fleet_space_lines(space, since)
            .await
            .map_err(unavailable)?
            .into_iter()
            .map(|l| FleetToolLine {
                seq: l.seq,
                kind: serde_json::to_value(l.kind)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_string))
                    .unwrap_or_default(),
                text: l.text,
            })
            .collect();
        Ok(FleetToolRead { space: view, lines })
    }
}
