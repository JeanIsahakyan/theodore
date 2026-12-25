//! Theodore Cloud as the UI sees it (docs/cloud-spaces.md "Desktop and
//! phone"): the cloud device's offer (sizes, plan hours) mapped for the
//! pickers' cost hint. Shown, never trusted for a decision: the cloud
//! enforces its quota and answers a start it can't take with
//! `fleet.quota_exceeded`.

use theodore_contract::{FleetCloudMachine, FleetCloudOffer, FleetMachineSize};
use theodore_fleet_protocol::{CloudOffer, MachineSize};

/// The UI's size.
pub(crate) fn ui_machine_size(m: MachineSize) -> FleetMachineSize {
    match m {
        MachineSize::Small => FleetMachineSize::Small,
        MachineSize::Standard => FleetMachineSize::Standard,
        MachineSize::Large => FleetMachineSize::Large,
    }
}

/// Most machine sizes and agents taken from an offer: the cloud's
/// listing, not trusted to be short.
const LISTED_MAX: usize = 8;

/// The cloud device's offer, as the pickers show it.
pub(crate) fn ui_cloud_offer(o: &CloudOffer) -> FleetCloudOffer {
    FleetCloudOffer {
        machines: o
            .machines
            .iter()
            .take(LISTED_MAX)
            .map(|m| FleetCloudMachine {
                size: ui_machine_size(m.size),
                cpu_millis: m.cpu_millis,
                memory_mib: m.memory_mib,
                disk_gib: m.disk_gib,
                allowed: m.allowed,
            })
            .collect(),
        plan: o.plan.chars().take(32).collect(),
        minutes_used: o.minutes_used,
        minutes_included: o.minutes_included,
        parallel_limit: o.parallel_limit,
        running: o.running,
        agents_connected: o
            .agents_connected
            .iter()
            .take(LISTED_MAX)
            .map(|a| a.chars().take(32).collect())
            .collect(),
    }
}
