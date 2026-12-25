//! Fleet, after the cloud lost its storage (docs/fleet.md "Hub reset"):
//! the spaces hosted here for a device id the cloud no longer lists move to
//! the device that id belongs to now.
//!
//! ```text
//! devices (every list), a trust given here
//!   ─▶ hosted rows whose origin isn't listed (and isn't this device)
//!   ─▶ per such origin O:
//!        O pinned here AND a listed device D has that very key
//!          ─▶ moved at once: fleet_on_device_adopted(D, O) (rows, pin,
//!             delegation) + rehome{previous: O, device: D} to the cloud
//!        else ─▶ left for an offer
//!   ─▶ the rest, when exactly one trusted phone / web app is listed (and
//!      no pin says O was a computer or Claude via cloud):
//!        FleetStatus.rehome = "Move these N spaces to <name>?"
//!        Move ─▶ the same as above, for each O (the pin stays: another key)
//!        Not now ─▶ not offered again for that device until a restart
//! ```
//!
//! The key is the trust: a move without a person's yes needs the key
//! pinned here for O, exactly. The cloud checks only that O is no device
//! it knows and D is the same user's.

use std::collections::BTreeMap;

use theodore_contract::{FleetRehomeOffer, FleetStatus};
use theodore_fleet_protocol::{ClientMessage, DeviceKind};

use crate::core::Core;
use crate::error::{AppError, AppResult};
use crate::usecases::fleet::pin_name;

/// Logged when a pin follows its key to a new device id.
const PIN_MOVED: &str = "fleet.pin_moved";

/// An offer waiting for a person here: the origins the cloud forgot and
/// the one device they may move to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RehomeOffer {
    pub device: String,
    pub name: String,
    pub previous: Vec<String>,
    pub spaces: usize,
}

impl RehomeOffer {
    pub(crate) fn view(&self) -> FleetRehomeOffer {
        FleetRehomeOffer {
            device_id: self.device.clone(),
            device_name: self.name.clone(),
            spaces: self.spaces as u32,
        }
    }
}

/// Kinds an offer may move spaces to: where a person follows from.
fn client_kind(k: DeviceKind) -> bool {
    matches!(k, DeviceKind::Mobile | DeviceKind::Web)
}

impl Core {
    /// Hosted spaces of origins the cloud no longer lists: moved to the
    /// device with the key pinned for that origin, else offered to the one
    /// trusted phone or web app (module docs).
    pub(crate) async fn fleet_heal_origins(&self) {
        let (me, listed, orphans) = {
            let mem = self.fleet();
            let Some(me) = mem.device_id.clone() else {
                return;
            };
            if !mem.connected || mem.devices.is_empty() {
                return;
            }
            let mut orphans: BTreeMap<String, usize> = BTreeMap::new();
            for h in mem.hosted.values() {
                let o = &h.row.origin_device;
                if *o != me && !mem.devices.iter().any(|d| d.device_id == *o) {
                    *orphans.entry(o.clone()).or_default() += 1;
                }
            }
            (me, mem.devices.clone(), orphans)
        };
        // Pins of devices the list no longer names, listed under another
        // id with the very same key, follow it (with the delegation); an
        // origin of spaces hosted here moves below, rows and all.
        let pins = self.fleet_settings().await.trusted_devices;
        for p in &pins {
            if p.device_id == me
                || orphans.contains_key(&p.device_id)
                || listed.iter().any(|d| d.device_id == p.device_id)
            {
                continue;
            }
            let Some(d) = listed
                .iter()
                .find(|d| d.device_id != me && d.public_key == p.public_key)
            else {
                continue;
            };
            // Never across keys: a pin under the new id for another key stays.
            if pins
                .iter()
                .any(|t| t.device_id == d.device_id && t.public_key != p.public_key)
            {
                continue;
            }
            tracing::info!(
                error.code = PIN_MOVED,
                previous = %p.device_id,
                device = %d.device_id,
                "fleet: a pinned device has a new id, same key: the pin follows it"
            );
            self.fleet_on_device_adopted(&d.device_id, &p.device_id)
                .await;
        }
        if orphans.is_empty() {
            self.fleet_set_rehome_offer(None).await;
            return;
        }
        let pins = self.fleet_settings().await.trusted_devices;
        let mut left: Vec<(String, usize)> = Vec::new();
        for (previous, n) in orphans {
            let pin = pins.iter().find(|t| t.device_id == previous);
            let same_key = pin.and_then(|p| {
                listed.iter().find(|d| {
                    d.device_id != me && d.device_id != previous && d.public_key == p.public_key
                })
            });
            match (same_key, pin) {
                (Some(d), _) => {
                    let device = d.device_id.clone();
                    tracing::info!(
                        error.code = PIN_MOVED,
                        previous = %previous,
                        device = %device,
                        spaces = n,
                        "fleet: moving hosted spaces to the device with the key pinned for their origin"
                    );
                    self.fleet_rehome_to(&previous, &device).await;
                }
                // A computer or Claude via cloud: never offered to a phone.
                (None, Some(p))
                    if p.kind
                        .as_deref()
                        .is_some_and(|k| k != "mobile" && k != "web") => {}
                (None, _) => left.push((previous, n)),
            }
        }
        let candidates: Vec<_> = listed
            .iter()
            .filter(|d| d.device_id != me && client_kind(d.info.kind))
            .filter(|d| {
                pins.iter()
                    .any(|t| t.device_id == d.device_id && t.public_key == d.public_key)
            })
            .collect();
        let offer = match (left.is_empty(), candidates.as_slice()) {
            (false, [d]) => {
                let declined = self.fleet().rehome_declined.contains(&d.device_id);
                (!declined).then(|| RehomeOffer {
                    device: d.device_id.clone(),
                    name: pins
                        .iter()
                        .find(|t| t.device_id == d.device_id)
                        .map_or_else(|| pin_name(&d.info.name), |t| t.name.clone()),
                    previous: left.iter().map(|(p, _)| p.clone()).collect(),
                    spaces: left.iter().map(|(_, n)| n).sum(),
                })
            }
            _ => None,
        };
        if let Some(o) = &offer {
            tracing::info!(
                device = %o.device,
                previous = o.previous.len(),
                spaces = o.spaces,
                "fleet: hosted spaces of a forgotten origin wait for a person's yes"
            );
        }
        self.fleet_set_rehome_offer(offer).await;
    }

    /// Moves what is hosted here for `previous` to `device`, here (rows,
    /// and the pin and delegation for the very same key) and on the cloud.
    async fn fleet_rehome_to(&self, previous: &str, device: &str) {
        self.fleet_on_device_adopted(device, previous).await;
        self.fleet_send_msg(ClientMessage::Rehome {
            previous: previous.to_string(),
            device: device.to_string(),
        });
    }

    async fn fleet_set_rehome_offer(&self, offer: Option<RehomeOffer>) {
        let changed = {
            let mut mem = self.fleet();
            let changed = mem.rehome_offer != offer;
            mem.rehome_offer = offer;
            changed
        };
        if changed {
            self.fleet_emit_status().await;
        }
    }

    /// A person's answer to "Move these N spaces to <device>?": Move moves
    /// every forgotten origin's spaces to it; Not now offers nothing more
    /// for that device until a restart.
    pub async fn fleet_rehome(&self, device_id: &str, accept: bool) -> AppResult<FleetStatus> {
        let offer = self
            .fleet()
            .rehome_offer
            .clone()
            .filter(|o| o.device == device_id)
            .ok_or_else(|| AppError::NotFound("nothing waits to move to that device".into()))?;
        if accept {
            for previous in &offer.previous {
                self.fleet_rehome_to(previous, &offer.device).await;
            }
            tracing::info!(
                device = %offer.device,
                spaces = offer.spaces,
                "fleet: a person moved hosted spaces of a forgotten origin"
            );
        } else {
            self.fleet().rehome_declined.insert(offer.device.clone());
        }
        self.fleet().rehome_offer = None;
        let status = self.fleet_status().await?;
        self.emit(theodore_contract::Ephemeral::FleetStatus {
            status: status.clone(),
        });
        Ok(status)
    }
}
