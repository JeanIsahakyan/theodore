//! Fleet, composer drafts (docs/fleet.md "Drafts"): what is typed in a
//! space's composer, sealed for this device and every device it pins, kept
//! by the hub as one record per space it can't read.
//!
//! ```text
//! UI ─fleet_draft_put{space, text?, updated_ms}─▶ key (rs_ id, or <me>/<local>)
//!    ─▶ seal for me + pins (no mcp) ─▶ draft_put ─▶ hub        true: sent
//!                                                              false: UI retries
//! welcome ─▶ drafts_sync{since_ms: newest taken from the hub}
//! drafts{list} ─▶ verify (own key, or the writer's pin; mcp never)
//!              ─▶ open with own seed ─▶ key back to the UI's space id
//!              ─▶ fleet_draft ephemeral (the UI keeps the newer, LWW)
//! archive of a local space ─▶ draft_put{sealed: null}
//! ```
//!
//! The text lives in the UI (localStorage); the core keeps only, per key,
//! the newest stamp seen (memory) and the sync cursor (kv, per org).

use theodore_contract::{Ephemeral, FleetDraft, FleetDraftPut};
use theodore_fleet_protocol::draft::MAX_DRAFT_TEXT_BYTES;
use theodore_fleet_protocol::{
    ClientMessage, DeviceKind, DraftBody, DraftContent, SignedEnvelope, draft_key_ok,
    local_draft_key, open_draft, seal_draft,
};

use crate::core::Core;
use crate::error::{AppError, AppResult};
use crate::usecases::fleet::{TrustedDevice, kind_str};

/// The newest `updated_ms` taken from this org's hub: the next
/// `drafts_sync` asks for what's after it.
fn cursor_key(org: &str) -> String {
    format!("fleet.drafts_since:{org}")
}

/// What this device's own drafts are called where a name is shown.
pub(crate) const OWN_NAME: &str = if cfg!(target_os = "macos") {
    "this Mac"
} else {
    "this computer"
};

/// The draft key of the UI's space `ui_space` on device `me`: a fleet id
/// stays itself, a local space hosted here for the fleet is its `rs_` id
/// (`hosted`: `(rs_ id, local id)`), any other local space
/// `<me>/<local id>`. `None` when no valid key comes out.
pub(crate) fn draft_key(me: &str, ui_space: &str, hosted: &[(String, String)]) -> Option<String> {
    let key = if ui_space.starts_with("rs_") {
        ui_space.to_string()
    } else if let Some((remote, _)) = hosted.iter().find(|(_, local)| local == ui_space) {
        remote.clone()
    } else {
        if ui_space.is_empty() || ui_space.contains('/') {
            return None;
        }
        local_draft_key(me, ui_space)
    };
    draft_key_ok(&key).then_some(key)
}

/// The UI's space id of draft key `key` on device `me`: an `rs_` id hosted
/// here is its local space, any other `rs_` id stays itself (a mirrored
/// space, or one this device may follow later); `<me>/<id>` is `id`.
/// Another device's local key is dropped (`None`).
pub(crate) fn draft_space(me: &str, key: &str, hosted: &[(String, String)]) -> Option<String> {
    if key.starts_with("rs_") {
        return Some(
            hosted
                .iter()
                .find(|(remote, _)| remote == key)
                .map_or_else(|| key.to_string(), |(_, local)| local.clone()),
        );
    }
    let id = key.strip_prefix(me)?.strip_prefix('/')?;
    (!id.is_empty() && !id.contains('/')).then(|| id.to_string())
}

/// Whether a pin is of a Claude-via-the-cloud device: the cloud holds its
/// key, so a draft is never sealed for it nor taken from it.
fn is_mcp(pin: &TrustedDevice, listed: Option<DeviceKind>) -> bool {
    pin.kind.as_deref() == Some(kind_str(DeviceKind::Mcp)) || listed == Some(DeviceKind::Mcp)
}

/// Who a draft is sealed for: this device first, then every pinned device
/// that isn't `mcp` (by its pin's kind, or the kind the cloud lists now).
pub(crate) fn draft_recipients(
    me: &str,
    my_key: &str,
    pins: &[TrustedDevice],
    listed: impl Fn(&str) -> Option<DeviceKind>,
) -> Vec<(String, String)> {
    let mut out = vec![(me.to_string(), my_key.to_string())];
    for p in pins {
        if p.device_id == me || is_mcp(p, listed(&p.device_id)) {
            continue;
        }
        out.push((p.device_id.clone(), p.public_key.clone()));
    }
    out
}

impl Core {
    /// `(rs_ id, local id)` of every space hosted here for the fleet.
    async fn fleet_draft_hosted(&self) -> Vec<(String, String)> {
        let store = self.0.deps.store.clone();
        tokio::task::spawn_blocking(move || store.fleet_hosted_all())
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default()
            .into_iter()
            .map(|r| (r.space, r.local_space))
            .collect()
    }

    fn fleet_draft_listed(&self) -> impl Fn(&str) -> Option<DeviceKind> + use<> {
        let kinds: Vec<(String, DeviceKind)> = self
            .fleet()
            .devices
            .iter()
            .map(|d| (d.device_id.clone(), d.info.kind))
            .collect();
        move |id: &str| kinds.iter().find(|(d, _)| d == id).map(|(_, k)| *k)
    }

    /// Seals and puts one draft (docs/fleet.md "Drafts"). `false`: not
    /// sent (fleet off, not connected, over 16 KB, no key for the space):
    /// the UI keeps it unsynced and tries again once connected.
    pub async fn fleet_draft_put(&self, req: FleetDraftPut) -> AppResult<bool> {
        if req.updated_ms == 0 {
            return Err(AppError::Invalid("a draft needs its edit time".into()));
        }
        let text = req.text.filter(|t| !t.is_empty());
        if text
            .as_ref()
            .is_some_and(|t| t.len() > MAX_DRAFT_TEXT_BYTES)
        {
            return Ok(false);
        }
        let me = {
            let mem = self.fleet();
            match (&mem.link, mem.connected, &mem.device_id) {
                (Some(_), true, Some(me)) => me.clone(),
                _ => return Ok(false),
            }
        };
        let hosted = self.fleet_draft_hosted().await;
        let Some(key) = draft_key(&me, &req.space, &hosted) else {
            return Ok(false);
        };
        let device_key = self.fleet_key().await?;
        let pins = self.fleet_settings().await.trusted_devices;
        let recipients = draft_recipients(
            &me,
            &device_key.public_key(),
            &pins,
            self.fleet_draft_listed(),
        );
        let content = text.map(|text| DraftContent { text });
        let envelope = match seal_draft(
            &device_key,
            &key,
            &me,
            req.updated_ms,
            content.as_ref(),
            &recipients,
        ) {
            Ok(e) => e,
            Err(e) => {
                tracing::debug!(error = %e, "a draft stays on this device");
                return Ok(false);
            }
        };
        self.fleet_draft_seen(&key, req.updated_ms);
        Ok(self.fleet_send_msg(ClientMessage::DraftPut { envelope }))
    }

    fn fleet_draft_seen(&self, key: &str, updated_ms: u64) {
        let mut mem = self.fleet();
        let seen = mem.drafts_seen.entry(key.to_string()).or_default();
        *seen = (*seen).max(updated_ms);
    }

    /// A local space was archived: its draft is cleared everywhere
    /// (best-effort; the hub's TTL drops it otherwise).
    pub(crate) async fn fleet_draft_archived(&self, local: &str) {
        let me = match self.fleet().device_id.clone() {
            Some(me) => me,
            None => return,
        };
        let hosted = self.fleet_draft_hosted().await;
        let Some(key) = draft_key(&me, local, &hosted) else {
            return;
        };
        let seen = self.fleet().drafts_seen.get(&key).copied().unwrap_or(0);
        let now = self.0.deps.clock.now().max(0) as u64;
        let req = FleetDraftPut {
            space: local.to_string(),
            text: None,
            updated_ms: now.max(seen + 1),
        };
        if let Err(e) = self.fleet_draft_put(req).await {
            tracing::debug!(error = %e, "couldn't clear an archived space's draft");
        }
    }

    /// After a welcome: asks for the drafts written since the newest one
    /// taken from this org's hub.
    pub(crate) async fn fleet_drafts_sync(&self, org: &str) {
        let store = self.0.deps.store.clone();
        let key = cursor_key(org);
        let cursor = tokio::task::spawn_blocking(move || store.kv_get(&key))
            .await
            .ok()
            .and_then(Result::ok)
            .flatten()
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        // One ms back: a record written in the cursor's own ms by another
        // device isn't missed (a repeat is ignored, last writer wins).
        self.fleet_send_msg(ClientMessage::DraftsSync {
            since_ms: cursor.saturating_sub(1),
        });
    }

    /// One `drafts` frame: each record verified, opened and handed to the
    /// UI; any other is dropped.
    pub(crate) async fn fleet_on_drafts(&self, list: Vec<SignedEnvelope>) {
        let (me, org) = {
            let mem = self.fleet();
            match (&mem.device_id, &mem.link) {
                (Some(me), Some(link)) => (me.clone(), link.org.clone()),
                _ => return,
            }
        };
        let Ok(device_key) = self.fleet_key().await else {
            return;
        };
        let pins = self.fleet_settings().await.trusted_devices;
        let listed = self.fleet_draft_listed();
        let hosted = self.fleet_draft_hosted().await;
        let mut newest = 0u64;
        for env in list {
            let Some((body, content, name)) = open_one(&env, &me, &device_key, &pins, &listed)
            else {
                continue;
            };
            newest = newest.max(body.updated_ms);
            self.fleet_draft_seen(&body.space, body.updated_ms);
            let Some(space) = draft_space(&me, &body.space, &hosted) else {
                tracing::debug!("dropped a draft of another device's local space");
                continue;
            };
            self.emit(Ephemeral::FleetDraft {
                draft: FleetDraft {
                    space,
                    text: content.map(|c| c.text),
                    updated_ms: body.updated_ms,
                    device_id: body.device_id,
                    device_name: name,
                },
            });
        }
        if newest > 0 {
            let store = self.0.deps.store.clone();
            let key = cursor_key(&org);
            let _ = tokio::task::spawn_blocking(move || {
                let was = store
                    .kv_get(&key)
                    .ok()
                    .flatten()
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                if newest > was {
                    let _ = store.kv_set(&key, &serde_json::json!(newest));
                }
            })
            .await;
        }
    }
}

/// Verifies and opens one record: this device's own against its own key, any
/// other against its writer's pin (not pinned, or `mcp`: dropped). `None`
/// for anything that doesn't verify, isn't sealed for this device, or is
/// malformed. With the writer's name as shown.
fn open_one(
    env: &SignedEnvelope,
    me: &str,
    key: &theodore_fleet_protocol::DeviceKey,
    pins: &[TrustedDevice],
    listed: &impl Fn(&str) -> Option<DeviceKind>,
) -> Option<(DraftBody, Option<DraftContent>, String)> {
    let (signer_key, name) = if env.device_id == me {
        (key.public_key(), OWN_NAME.to_string())
    } else {
        let Some(pin) = pins.iter().find(|p| p.device_id == env.device_id) else {
            tracing::debug!("dropped a draft from a device not trusted here");
            return None;
        };
        if is_mcp(pin, listed(&pin.device_id)) {
            tracing::debug!("dropped a draft from Claude via the cloud");
            return None;
        }
        (pin.public_key.clone(), pin.name.clone())
    };
    match open_draft(env, &signer_key, me, key.seed()) {
        Ok((body, content)) => Some((body, content, name)),
        Err(e) => {
            tracing::debug!(error = %e, "dropped a draft that doesn't open here");
            None
        }
    }
}
