//! A turn run for another device in a space of this computer's own
//! (docs/fleet.md "What a hosted space's agent may do", docs/spaces.md
//! "Sub-spaces"): a space hosted here for device D (or under one), or a
//! turn already running for D, that messages one of this computer's own
//! spaces starts a turn there with D's limits, for that turn only.
//!
//! ```text
//! space_send from a turn acting for D ─▶ L, a space of this computer's own
//!   gate (accept_remote, D pinned, mode ≤ max_mode, mcp + Edit/Run: auto
//!   or a person's yes) ─▶ HostedTurn {D, D's pinned key, mode, person}
//!   mode = min(the sending turn's, L's own)            L's mode unchanged
//!   kv `space.hosted_turn:<message>`, written before the message is
//! ─▶ its turn now, or queued (it waits, across a restart too)
//! ─▶ start_turn reads it back:
//!      gate again, as it stands then ─▶ refused: not started (queued: dropped)
//!      runs in min(HostedTurn.mode, L's own); L's stored mode untouched
//!      kv `space.acting:<L>` = it: L's tool checks treat L as acting for D
//!      CliKey.on_behalf = D: a kept process of L's own ends first
//!      no user MCP servers, FleetTools::Hosted (the MCP listing)
//! ─▶ a continuation of that turn (usage limit, restart) carries it again
//! ─▶ L's next own turn: `space.acting:<L>` cleared once its process is
//!    L's own (`prepare_turn`)
//! ```
//!
//! A hosted space gets no more through a space of this computer's own
//! than it has itself: the limits travel with the turn.

use serde::{Deserialize, Serialize};
use theodore_contract::SpaceMode;

use crate::core::Core;
use crate::error::{AppError, AppResult};
use crate::usecases::fleet::{fleet_mode, mode_str};
use crate::usecases::fleet_confirm::needs_person;

/// kv key prefix of a message's [`HostedTurn`], by message id.
const KEY_PREFIX: &str = "space.hosted_turn:";
/// kv key prefix of the [`HostedTurn`] a space's latest turn ran with, by
/// space id: what its tools act for, and what a continuation carries.
const ACTING_PREFIX: &str = "space.acting:";

/// What a message sent for another device runs with when its turn comes:
/// stored in the local store (never synced, never a client's to write), so
/// a queued message and a turn paused for a restart keep it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct HostedTurn {
    /// The device the sending space runs here for.
    pub origin: String,
    /// Its pinned key when the message was sent: a key changed since is
    /// another device's trust.
    pub key: String,
    /// The most its turn may run in: min(the sending turn's, the target's).
    pub mode: SpaceMode,
    /// A person here said yes to it (Claude via cloud, Edit or Run): that
    /// yes stands; allowed by auto mode instead, auto must still cover it.
    #[serde(default)]
    pub person: bool,
}

/// Whom a space's agent acts for now: the device it's hosted here for,
/// or the device the turn running in it (or its kept process) runs for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Acting {
    pub origin: String,
    /// `Some`: a turn run for `origin` in a space of this computer's own,
    /// in this mode. `None`: a space hosted for `origin` (its own mode).
    pub turn_mode: Option<SpaceMode>,
}

/// The lower of two modes.
pub(crate) fn lower_mode(a: SpaceMode, b: SpaceMode) -> SpaceMode {
    if fleet_mode(a) <= fleet_mode(b) { a } else { b }
}

fn key_of(message: &str) -> String {
    format!("{KEY_PREFIX}{message}")
}

fn acting_key(space: &str) -> String {
    format!("{ACTING_PREFIX}{space}")
}

impl Core {
    /// The [`HostedTurn`] message `message` was sent with, if any. A store
    /// that can't be read is an error: the turn doesn't start unlimited.
    pub(crate) async fn hosted_turn_of(&self, message: &str) -> AppResult<Option<HostedTurn>> {
        self.hosted_turn_at(key_of(message)).await
    }

    /// Stores (or, `None`, forgets) what `message` runs with.
    pub(crate) async fn set_hosted_turn(
        &self,
        message: &str,
        turn: Option<&HostedTurn>,
    ) -> AppResult<()> {
        self.set_hosted_turn_at(key_of(message), turn).await
    }

    /// What `space`'s latest turn ran with, when it ran for another device
    /// and no own turn came since.
    pub(crate) async fn space_hosted_turn(&self, space: &str) -> AppResult<Option<HostedTurn>> {
        self.hosted_turn_at(acting_key(space)).await
    }

    /// `space`'s turn runs with `turn` (`None`: its own again).
    pub(crate) async fn set_space_hosted_turn(
        &self,
        space: &str,
        turn: Option<&HostedTurn>,
    ) -> AppResult<()> {
        self.set_hosted_turn_at(acting_key(space), turn).await
    }

    async fn hosted_turn_at(&self, key: String) -> AppResult<Option<HostedTurn>> {
        let store = self.0.deps.store.clone();
        let v = tokio::task::spawn_blocking(move || store.kv_get(&key))
            .await
            .map_err(AppError::join)??;
        match v {
            None | Some(serde_json::Value::Null) => Ok(None),
            Some(v) => serde_json::from_value(v)
                .map(Some)
                .map_err(|e| AppError::Invalid(format!("a hosted turn's limits: {e}"))),
        }
    }

    async fn set_hosted_turn_at(&self, key: String, turn: Option<&HostedTurn>) -> AppResult<()> {
        let store = self.0.deps.store.clone();
        let value = match turn {
            Some(t) => serde_json::to_value(t).map_err(|e| AppError::Invalid(e.to_string()))?,
            None => serde_json::Value::Null,
        };
        tokio::task::spawn_blocking(move || store.kv_set(&key, &value))
            .await
            .map_err(AppError::join)??;
        Ok(())
    }

    /// Whom `space`'s agent acts for now ([`Acting`]); `None`: the user.
    /// A store that can't be read acts for no device trusted here, in Ask:
    /// every gate refuses it.
    pub(crate) async fn acting_for(&self, space: &str) -> Option<Acting> {
        if let Some(origin) = self.fleet_hosted_origin(space).await {
            return Some(Acting {
                origin,
                turn_mode: None,
            });
        }
        match self.space_hosted_turn(space).await {
            Ok(t) => t.map(|t| Acting {
                origin: t.origin,
                turn_mode: Some(t.mode),
            }),
            Err(e) => {
                tracing::warn!(space, error = %e, "couldn't read whom the space's turn acts for");
                Some(Acting {
                    origin: String::new(),
                    turn_mode: Some(SpaceMode::Ask),
                })
            }
        }
    }

    /// Why `t` may not start a turn in `mode` now, if it may not: the
    /// origin's gate as it stands (accept_remote, the same pin, `mode` ≤
    /// `fleet.max_mode`; Claude via cloud in Edit or Run: the person's yes
    /// stands, auto must still cover it).
    pub(crate) async fn hosted_turn_refusal(
        &self,
        t: &HostedTurn,
        mode: SpaceMode,
    ) -> Option<String> {
        let s = self.fleet_settings().await;
        if !s.accept_remote {
            return Some("this computer takes no remote requests now".into());
        }
        let Some(pin) = s
            .trusted_devices
            .iter()
            .find(|p| p.device_id == t.origin && p.public_key == t.key)
        else {
            return Some("the device it was sent for isn't trusted here any more".into());
        };
        let m = fleet_mode(mode);
        if m > s.max_mode {
            return Some(format!(
                "{} is above what this computer allows for other devices ({})",
                mode_str(m),
                mode_str(s.max_mode)
            ));
        }
        if needs_person(Some(m))
            && self.fleet_origin_mcp(pin)
            && !t.person
            && !self.fleet_auto_covers(pin, Some(m))
        {
            return Some(format!(
                "auto mode no longer covers {} for {}",
                mode_str(m),
                pin.name
            ));
        }
        None
    }

    /// Why this computer's spaces can't reach a space hosted here for
    /// `origin` any more, if they can't: remote requests off, or `origin`
    /// no longer trusted here.
    pub(crate) async fn hosted_unreachable(&self, origin: &str) -> Option<&'static str> {
        let s = self.fleet_settings().await;
        if !s.accept_remote {
            return Some("this computer takes no remote requests now");
        }
        if !s.trusted_devices.iter().any(|p| p.device_id == origin) {
            return Some("the device it runs for isn't trusted here any more");
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_lower_mode_wins() {
        assert_eq!(
            lower_mode(SpaceMode::Edit, SpaceMode::Plan),
            SpaceMode::Plan
        );
        assert_eq!(lower_mode(SpaceMode::Run, SpaceMode::Edit), SpaceMode::Edit);
        assert_eq!(lower_mode(SpaceMode::Ask, SpaceMode::Run), SpaceMode::Ask);
    }

    #[test]
    fn an_older_row_without_person_reads_as_no_yes() {
        let t: HostedTurn = serde_json::from_value(serde_json::json!({
            "origin": "dev_x", "key": "k", "mode": "edit"
        }))
        .unwrap();
        assert!(!t.person);
    }
}
