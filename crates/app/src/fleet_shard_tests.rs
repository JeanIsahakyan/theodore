//! A core run as a cloud container's shard (docs/cloud-spaces.md
//! "Shards", `usecases::fleet_shard`): no account, the shard token as the
//! link's bearer, kind `cloud`, only its own space started, a daemon's
//! rules for prompts, the host told about checkpoints. A child of
//! `fleet_tests`, for its harness.

use std::sync::{Arc, Mutex};

use theodore_fleet_protocol::{DeviceKey, DeviceKind, FleetMode, ReplyOutcome, codes};
use theodore_ports::FleetInbound;

use super::{
    GENERATION, ME, ORIGIN, claimed, deliver, done, local_of, project, refusal, run, sealed,
    start_with, wait_until,
};
use crate::testkit::{FakeFleetCommand, Fixtures, fixtures};
use crate::usecases::fleet_shard::{CloudPreset, HostHooks, PresetPin, ShardAuth};
use crate::{Core, Deps, Receivers};

const SHARD: &str = "rs_mine";
const TOKEN: &str = "tcs1.e30.sig";

#[derive(Default)]
struct Hooks {
    checkpointed: Mutex<Vec<String>>,
    created: Mutex<Vec<(String, String)>>,
}

impl HostHooks for Hooks {
    fn checkpointed(&self, space: &str) {
        self.checkpointed.lock().unwrap().push(space.to_string());
    }

    fn hosted_created(&self, local: &str, remote: &str, _worktree: &std::path::Path) {
        self.created
            .lock()
            .unwrap()
            .push((local.to_string(), remote.to_string()));
    }
}

/// No account at all: a core as `theodore-host` starts it.
fn start_shard(f: &Fixtures) -> (Core, Receivers) {
    let deps = Deps {
        tools: Some(f.tools.clone()),
        ..f.deps_with_fleet()
    };
    Core::start(deps)
}

/// Kind cloud, preset, shard set, connected as `ME`; `ORIGIN` trusted.
async fn cloud_host(f: &Fixtures, origin: &DeviceKey) -> (Core, Receivers, Arc<Hooks>) {
    let (core, recv) = start_shard(f);
    let hooks = Arc::new(Hooks::default());
    core.set_host_hooks(hooks.clone());
    core.set_fleet_kind(DeviceKind::Cloud);
    core.fleet_preset_cloud(CloudPreset {
        name: "Theodore Cloud".into(),
        device_id: ME.into(),
        org: "org_a".into(),
        trusted: vec![PresetPin {
            device_id: ORIGIN.into(),
            public_key: origin.public_key(),
            kind: "desktop".into(),
            name: "mac".into(),
            auto: theodore_fleet_protocol::McpAuto::Off,
        }],
    })
    .await
    .unwrap();
    core.set_fleet_shard(ShardAuth {
        space: SHARD.into(),
        user: "user_1".into(),
        org: "org_a".into(),
        cloud_url: "http://127.0.0.1:8787".into(),
        token: TOKEN.into(),
    });
    core.fleet_start_shard().await;
    wait_until("a link", || f.fleet.starts() == 1).await;
    f.fleet.push(FleetInbound::Connected {
        device_id: ME.into(),
        generation: GENERATION,
        resume: Default::default(),
    });
    wait_until("connected", || core.fleet_connected()).await;
    (core, recv, hooks)
}

#[tokio::test]
async fn a_shard_dials_with_its_token_as_kind_cloud_and_reauths_with_a_new_one() {
    let f = fixtures();
    let origin = DeviceKey::generate().unwrap();
    let (core, _recv, _hooks) = cloud_host(&f, &origin).await;
    let c = f.fleet.connect(0);
    assert_eq!(c.access_token, TOKEN);
    assert_eq!(c.cloud_url, "http://127.0.0.1:8787");
    assert_eq!(c.device_id.as_deref(), Some(ME));
    assert_eq!(c.info.kind, DeviceKind::Cloud);
    assert_eq!(c.info.name, "Theodore Cloud");
    assert!(c.info.accepts_remote);
    assert_eq!(c.info.max_mode, FleetMode::Run);

    core.fleet_shard_token("tcs1.e30.new".into()).await;
    wait_until("the reauth", || {
        f.fleet
            .commands(0)
            .iter()
            .any(|c| matches!(c, FakeFleetCommand::Reauth(t) if t == "tcs1.e30.new"))
    })
    .await;
    assert_eq!(f.fleet.starts(), 1, "the same link, not a new one");
}

#[tokio::test]
async fn a_shard_starts_only_its_own_space_and_tells_the_host_of_checkpoints() {
    let f = fixtures();
    let origin = DeviceKey::generate().unwrap();
    let (core, _recv, hooks) = cloud_host(&f, &origin).await;
    let project = project(&f, &core).await;
    core.fleet_announce().await;

    // Another space id: refused before any claim.
    let (id, env) = sealed(
        &f,
        &origin,
        start_with(&project.id, "rs_other", FleetMode::Edit, None, 0),
        super::now(&f),
    );
    deliver(&f, env);
    assert_eq!(refusal(&f, &id).await, codes::INVALID);
    assert!(!claimed(&f, &id), "refused before the claim");

    // Its own: started as on any host, the host told of it and of the
    // turn's checkpoint.
    f.agents.push_script(done("done"));
    let ok = run(
        &f,
        &origin,
        start_with(&project.id, SHARD, FleetMode::Run, None, 0),
    )
    .await;
    assert!(matches!(ok, ReplyOutcome::Ok { .. }), "{ok:?}");
    let local = local_of(&f, SHARD);
    assert_eq!(
        hooks.created.lock().unwrap().clone(),
        vec![(local.clone(), SHARD.to_string())]
    );
    wait_until("the turn's checkpoint", || {
        hooks.checkpointed.lock().unwrap().contains(&local)
    })
    .await;
    assert_eq!(core.fleet_hosted_ids().await, vec![(SHARD.into(), local)]);
}

#[tokio::test]
async fn nobody_sits_at_a_cloud_device() {
    let f = fixtures();
    let origin = DeviceKey::generate().unwrap();
    let (core, _recv, _hooks) = cloud_host(&f, &origin).await;
    assert!(core.fleet_nobody_here());
    core.set_fleet_kind(DeviceKind::Desktop);
    assert!(!core.fleet_nobody_here());
    core.set_fleet_daemon(true);
    assert!(core.fleet_nobody_here());
}
