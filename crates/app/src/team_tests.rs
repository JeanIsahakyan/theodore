//! The Team plan on this computer (docs/team.md) against `Core` +
//! `testkit::FakeTeam`: the state sync and its cache, the org config layer
//! and skills, the policy at a space's and a turn's start, and the audit
//! reporter. None of it ever signs anyone out.

use std::time::Duration;

use pretty_assertions::assert_eq;
use serde_json::json;
use theodore_contract::{
    AddProjectRequest, ConfigLayer, CreateSpaceRequest, Ephemeral, Project, Setting,
    SpaceSendRequest, TeamPolicy, TeamStatus, TeamView, models,
};
use theodore_domain::team::{
    AuditKind, TeamAssignee, TeamAssignment, TeamAssignmentState, TeamRole, TeamSkill, TeamState,
};
use theodore_domain::{AgentId, Sha};
use theodore_ports::{
    AccountOrganization, AccountSession, Clock, NewAction, Secrets, Store, SyncActionCode,
    TeamError,
};

use crate::testkit::{Fixtures, fixtures, sample_account_session};
use crate::{AppError, Core, Receivers};

const CLOUD: &str = "https://cloud.example";

async fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while tokio::time::Instant::now() < deadline {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(cond(), "{what}: not in time");
}

fn put_setting(f: &Fixtures, key: &str, value: &str) {
    let setting = Setting {
        key: key.into(),
        scope: "user".into(),
        value: json!(value),
    };
    f.store
        .apply(vec![NewAction {
            model: models::SETTING.into(),
            model_id: format!("user:{key}"),
            action: SyncActionCode::I,
            data: Some(serde_json::to_value(&setting).unwrap()),
        }])
        .unwrap();
}

fn in_org(f: &Fixtures, org: &str) -> AccountSession {
    AccountSession {
        organization_id: Some(org.into()),
        role: Some("admin".into()),
        ..sample_account_session("rt_s", f.clock.now() + 24 * 3_600_000)
    }
}

fn org(id: &str, name: &str, personal: bool) -> AccountOrganization {
    AccountOrganization {
        id: id.into(),
        name: name.into(),
        role: Some("admin".into()),
        personal,
    }
}

fn team_state(policy: TeamPolicy) -> TeamState {
    TeamState {
        org_id: "org_acme".into(),
        rev: 1,
        role: TeamRole::Admin,
        repos: vec!["github:acme/web".into()],
        assignments: vec![],
        skills: vec![TeamSkill {
            name: "lint".into(),
            description: "Our lint rules".into(),
            body: "Run the linter first.".into(),
            updated_at: 1,
        }],
        config_yaml: Some("spaces:\n  setup: make bootstrap\n  ports: 1\n".into()),
        policy,
    }
}

/// Signed in to `org_acme` ("Acme", a team org) with a cloud and the fake
/// team; `cloud` false leaves the cloud URL unset.
async fn start(f: &Fixtures, cloud: bool) -> (Core, Receivers) {
    put_setting(f, "account.workos.client_id", "client_01TEST");
    if cloud {
        put_setting(f, "account.cloud_url", CLOUD);
    }
    f.secrets
        .set(
            theodore_secrets::THEODORE_ACCOUNT,
            &serde_json::to_string(&in_org(f, "org_acme")).unwrap(),
        )
        .unwrap();
    f.account.organizations_always(Ok(vec![
        org("org_me", "Ada", true),
        org("org_acme", "Acme", false),
    ]));
    Core::start(f.deps_with_team())
}

async fn project(f: &Fixtures, core: &Core) -> Project {
    let project = core
        .add_project(AddProjectRequest {
            repo: None,
            path: Some("/tmp/team-folder".into()),
        })
        .await
        .expect("add_project");
    wait_until("the project is ready", || {
        f.store
            .get(models::PROJECT, &project.id)
            .unwrap()
            .is_some_and(|r| r.data["status"] == json!("ready"))
    })
    .await;
    f.git.set_resolve("main", Sha::new("base000"));
    project
}

fn request(project: &Project, agent: Option<AgentId>) -> CreateSpaceRequest {
    CreateSpaceRequest {
        project: project.id.clone(),
        goal: String::new(),
        name: Some("policy".into()),
        branch: None,
        base: None,
        agent,
        model: None,
        start_from: None,
        effort: None,
        mode: None,
    }
}

async fn synced(core: &Core) -> TeamView {
    core.team_refresh().await.expect("team_refresh")
}

#[tokio::test]
async fn without_a_cloud_teams_are_off_and_nothing_is_called() {
    let f = fixtures();
    f.team.set_state(Some(team_state(TeamPolicy::default())));
    let (core, _recv) = start(&f, false).await;
    let view = synced(&core).await;
    assert_eq!(view.status, TeamStatus::Off);
    assert!(f.team.calls().is_empty(), "{:?}", f.team.calls());
    assert!(core.team_inbox().await.unwrap().is_empty());
}

#[tokio::test]
async fn a_sync_caches_the_state_writes_the_files_and_tells_the_ui() {
    let f = fixtures();
    f.team.set_state(Some(team_state(TeamPolicy::default())));
    let (core, mut recv) = start(&f, true).await;
    let view = synced(&core).await;
    assert_eq!(view.status, TeamStatus::Team);
    assert_eq!(view.org_name.as_deref(), Some("Acme"));
    assert_eq!(view.me.as_deref(), Some("user_01"));
    assert_eq!(view.state.as_ref().unwrap().rev, 1);
    assert!(!view.stale);
    // The active account's token, never anything else.
    assert!(f.team.tokens().iter().all(|t| t == "at-rt_s"));

    let cached = f.store.kv_get("team.state.org_acme").unwrap().unwrap();
    assert_eq!(cached["state"]["rev"], 1);
    let dir = f.data_dir.path().join("team/org_acme");
    assert_eq!(
        std::fs::read_to_string(dir.join("config.yaml")).unwrap(),
        "spaces:\n  setup: make bootstrap\n  ports: 1\n"
    );
    let skill = std::fs::read_to_string(dir.join("skills/lint/SKILL.md")).unwrap();
    assert!(skill.contains("name: org:lint") && skill.ends_with("Run the linter first."));
    assert_eq!(
        std::fs::read_to_string(f.data_dir.path().join("team/active")).unwrap(),
        "org_acme"
    );

    let mut heard = false;
    while let Ok(Ok(e)) =
        tokio::time::timeout(Duration::from_millis(100), recv.ephemeral.recv()).await
    {
        if let Ephemeral::TeamState { view } = e
            && view.status == TeamStatus::Team
        {
            heard = true;
            break;
        }
    }
    assert!(heard, "no team_state event");

    // The next one asks with the etag and is told nothing changed.
    synced(&core).await;
    assert!(
        f.team.calls().iter().any(|c| c == "state \"1\""),
        "{:?}",
        f.team.calls()
    );
}

#[tokio::test]
async fn offline_the_cached_state_keeps_applying_and_nobody_is_signed_out() {
    let f = fixtures();
    f.team.set_state(Some(team_state(TeamPolicy::default())));
    let (core, _recv) = start(&f, true).await;
    synced(&core).await;
    f.team
        .fail_always(Some(TeamError::Network("offline".into())));
    let err = core.team_refresh().await.unwrap_err();
    assert_eq!(err.code(), "team.network");
    let view = core.team_view().await.unwrap();
    assert_eq!(view.status, TeamStatus::Team);
    assert!(view.stale);
    assert!(view.state.is_some());
    assert!(core.account_status().await.unwrap().user.is_some());
}

#[tokio::test]
async fn a_cached_state_applies_at_the_next_start() {
    let f = fixtures();
    f.team.set_state(Some(team_state(TeamPolicy::default())));
    {
        let (core, _recv) = start(&f, true).await;
        synced(&core).await;
        core.shutdown();
    }
    // Offline from the start.
    f.team
        .fail_always(Some(TeamError::Network("offline".into())));
    let (core, _recv) = Core::start(f.deps_with_team());
    wait_until("the cached team state is back", || {
        core.team_view_now().status == TeamStatus::Team
    })
    .await;
    assert_eq!(core.team_view_now().state.unwrap().rev, 1);
}

#[tokio::test]
async fn no_team_any_more_drops_the_cache_and_the_files() {
    let f = fixtures();
    f.team.set_state(Some(team_state(TeamPolicy::default())));
    let (core, _recv) = start(&f, true).await;
    synced(&core).await;
    f.team.set_state(None);
    let view = synced(&core).await;
    assert_eq!(view.status, TeamStatus::Personal);
    assert!(view.state.is_none());
    assert!(!f.data_dir.path().join("team/org_acme").exists());
    assert!(!f.data_dir.path().join("team/active").exists());
}

#[tokio::test]
async fn a_personal_org_is_never_asked_for_a_team() {
    let f = fixtures();
    put_setting(&f, "account.workos.client_id", "client_01TEST");
    put_setting(&f, "account.cloud_url", CLOUD);
    f.secrets
        .set(
            theodore_secrets::THEODORE_ACCOUNT,
            &serde_json::to_string(&in_org(&f, "org_me")).unwrap(),
        )
        .unwrap();
    f.account
        .organizations_always(Ok(vec![org("org_me", "Ada", true)]));
    let (core, _recv) = Core::start(f.deps_with_team());
    let view = synced(&core).await;
    assert_eq!(view.status, TeamStatus::Personal);
    assert!(
        !f.team.calls().iter().any(|c| c.starts_with("state")),
        "{:?}",
        f.team.calls()
    );
}

#[tokio::test]
async fn admin_writes_go_to_the_cloud_and_sync_back() {
    let f = fixtures();
    f.team.set_state(Some(team_state(TeamPolicy::default())));
    let (core, _recv) = start(&f, true).await;
    synced(&core).await;
    let view = core
        .team_set_repos(vec![
            "github:acme/api".into(),
            " github:acme/api ".into(),
            "github:acme/web".into(),
        ])
        .await
        .unwrap();
    assert_eq!(
        view.state.unwrap().repos,
        ["github:acme/api", "github:acme/web"]
    );
    let bad = core.team_set_repos(vec!["acme/web".into()]).await;
    assert!(matches!(bad, Err(AppError::Invalid(_))), "{bad:?}");

    f.team.fail_always(Some(TeamError::Cloud {
        status: 403,
        code: "team.forbidden".into(),
        message: "Only admins can do that".into(),
    }));
    let err = core
        .team_set_policy(TeamPolicy::default())
        .await
        .unwrap_err();
    assert_eq!(err.code(), "team.forbidden");
    assert_eq!(err.to_string(), "Only admins can do that");
    assert!(core.account_status().await.unwrap().user.is_some());
    f.team.fail_always(None);

    let bad_skill = core
        .team_put_skill(theodore_contract::TeamSkillRequest {
            name: "Bad Name".into(),
            description: String::new(),
            body: String::new(),
        })
        .await;
    assert!(matches!(bad_skill, Err(AppError::Invalid(_))));
    let invalid_yaml = core.team_set_config(Some("spaces: [".into())).await;
    assert!(matches!(invalid_yaml, Err(AppError::Invalid(_))));
    let cleared = core.team_set_config(Some("   ".into())).await.unwrap();
    assert_eq!(cleared.state.unwrap().config_yaml, None);
    assert!(!f.data_dir.path().join("team/org_acme/config.yaml").exists());
}

#[tokio::test]
async fn a_plan_refusal_keeps_the_upgrade_link() {
    let f = fixtures();
    let (core, _recv) = start(&f, true).await;
    // A first sync settles the view (off → no team) before the refusal:
    // `team_view` rebuilds an `Off` view from the cache, with no link, and
    // would race the poller's own first sync otherwise.
    synced(&core).await;
    f.team.fail_always(Some(TeamError::PlanRequired {
        message: "Teams need the Team plan".into(),
        upgrade_url: Some("https://theodore.cloud/pricing".into()),
    }));
    let err = core.team_create("Acme").await.unwrap_err();
    assert_eq!(err.code(), "team.plan_required");
    assert_eq!(
        core.team_view().await.unwrap().upgrade_url.as_deref(),
        Some("https://theodore.cloud/pricing")
    );
}

#[tokio::test]
async fn the_org_config_is_the_lowest_layer_and_its_commands_need_approval() {
    let f = fixtures();
    f.team.set_state(Some(team_state(TeamPolicy::default())));
    let (core, _recv) = start(&f, true).await;
    synced(&core).await;
    std::fs::write(
        f.data_dir.path().join("config.yaml"),
        "spaces:\n  ports: 3\n",
    )
    .unwrap();
    let project = project(&f, &core).await;
    let layers = core.project_layers(&project, None).await;
    assert_eq!(layers[0].layer, ConfigLayer::Org);
    assert_eq!(layers[1].layer, ConfigLayer::Global);
    let cfg = core.config_with_trust(&layers, &project, false).await;
    // Global wins key by key; the org's command is still in effect…
    assert_eq!(cfg.merged.config.spaces.ports, Some(3));
    assert_eq!(cfg.merged.layer_of("spaces.setup"), Some(ConfigLayer::Org));
    // …and waits for "Allow", as a repo's would.
    let repo = cfg.repo.as_ref().expect("org commands to approve");
    assert_eq!(repo.items[0].key, "spaces.setup");
    assert!(!repo.trusted);
    assert!(!cfg.allowed("spaces.setup"));
}

#[tokio::test]
async fn org_skills_are_listed_as_org_name() {
    let f = fixtures();
    f.team.set_state(Some(team_state(TeamPolicy::default())));
    let (core, _recv) = start(&f, true).await;
    synced(&core).await;
    let skills = core.list_skills(None).await.unwrap();
    let lint = skills
        .iter()
        .find(|s| s.id == "org:lint")
        .expect("org:lint");
    assert_eq!(lint.source, "org");
    assert_eq!(lint.description, "Our lint rules");
    // Yours of the same name wins.
    std::fs::create_dir_all(f.claude_home.path().join("lint")).unwrap();
    std::fs::write(f.claude_home.path().join("lint/SKILL.md"), "mine").unwrap();
    let skills = core.list_skills(None).await.unwrap();
    assert!(!skills.iter().any(|s| s.id == "org:lint"));
    assert!(skills.iter().any(|s| s.id == "lint"));
}

#[tokio::test]
async fn the_policy_refuses_a_space_start_and_records_it() {
    let f = fixtures();
    f.team.set_state(Some(team_state(TeamPolicy {
        agents: Some(vec!["codex".into()]),
        ..TeamPolicy::default()
    })));
    let (core, _recv) = start(&f, true).await;
    synced(&core).await;
    let project = project(&f, &core).await;
    let err = core
        .create_space(request(&project, Some(AgentId::Claude)))
        .await
        .unwrap_err();
    assert_eq!(err.code(), "team.policy_blocked");
    assert_eq!(err.to_string(), "Acme allows only Codex.");
    assert!(
        f.store.all(models::SPACE).unwrap().is_empty(),
        "nothing made"
    );
    wait_until("the refusal is audited", || {
        f.team
            .posted()
            .iter()
            .any(|e| e.kind == AuditKind::PolicyBlocked && e.agent.as_deref() == Some("claude"))
    })
    .await;
    let e = f.team.posted().into_iter().next().unwrap();
    assert_eq!(e.project.as_deref(), Some(project.repo.slug().as_str()));
    assert_eq!(e.mode.as_deref(), Some("edit"));
}

#[tokio::test]
async fn the_policy_is_checked_again_at_every_turn() {
    let f = fixtures();
    let mut state = team_state(TeamPolicy::default());
    // No setup to wait for.
    state.config_yaml = None;
    f.team.set_state(Some(state));
    let (core, _recv) = start(&f, true).await;
    synced(&core).await;
    let project = project(&f, &core).await;
    let space = core
        .create_space(request(&project, Some(AgentId::Claude)))
        .await
        .unwrap();
    wait_until("the start is audited", || {
        f.team
            .posted()
            .iter()
            .any(|e| e.kind == AuditKind::SpaceStarted && e.space_id == space.id)
    })
    .await;
    // An admin limits modes meanwhile.
    f.team.edit(|s| {
        s.policy.modes = Some(vec!["ask".into(), "plan".into()]);
    });
    synced(&core).await;
    let err = core
        .space_send(SpaceSendRequest {
            client_id: None,
            space: space.id.clone(),
            text: "go".into(),
            agent: None,
            model: None,
            mode: None,
            attachments: None,
            effort: None,
            mentions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, AppError::PolicyBlocked(_)), "{err:?}");
    let row: theodore_contract::Space =
        serde_json::from_value(f.store.get(models::SPACE, &space.id).unwrap().unwrap().data)
            .unwrap();
    assert_eq!(
        row.error.as_deref(),
        Some("Acme allows only Ask and Plan mode.")
    );
    assert_eq!(row.status, theodore_contract::SpaceStatus::Idle);
}

#[tokio::test]
async fn audit_events_flush_in_batches_of_100_and_retry_later() {
    let f = fixtures();
    f.team.set_state(Some(team_state(TeamPolicy::default())));
    let (core, _recv) = start(&f, true).await;
    synced(&core).await;
    // Failing first: everything stays queued.
    f.team
        .fail_always(Some(TeamError::Network("offline".into())));
    for i in 0..150 {
        core.team_audit_record(crate::usecases::team_audit::Recorded {
            kind: AuditKind::Turn,
            space_id: format!("s{i}"),
            space_title: None,
            project: None,
            agent: None,
            model: None,
            mode: None,
            effort: None,
            pr_url: None,
            tools: None,
        })
        .await;
    }
    wait_until("a flush failed", || {
        f.team.calls().iter().any(|c| c.starts_with("post_audit"))
    })
    .await;
    assert!(f.team.posted().is_empty());
    // Back online and past the backoff: every event goes, ≤ 100 at a time.
    f.team.fail_always(None);
    f.clock.advance(3_600_001);
    core.team_audit_flush().await;
    wait_until("all 150 posted", || f.team.posted().len() == 150).await;
    let posts: Vec<usize> = f
        .team
        .calls()
        .iter()
        .filter_map(|c| c.strip_prefix("post_audit ").map(|n| n.parse().unwrap()))
        .collect();
    assert!(posts.iter().all(|n| *n <= 100), "{posts:?}");
    let queued = f.store.kv_get("team.audit.queue").unwrap().unwrap();
    assert_eq!(queued, json!([]));
}

#[tokio::test]
async fn agent_reviews_for_someone_else_are_not_run_here() {
    let f = fixtures();
    let mut state = team_state(TeamPolicy::default());
    state.assignments = vec![TeamAssignment {
        pr: "github:acme/web#7".into(),
        assignee: TeamAssignee::Agent {
            runner_user_id: "user_99".into(),
        },
        assigned_by: "user_99".into(),
        assigned_at: 1,
        state: TeamAssignmentState::Open,
        done_at: None,
    }];
    f.team.set_state(Some(state));
    let (core, _recv) = start(&f, true).await;
    synced(&core).await;
    core.team_run_assigned_reviews().await;
    assert!(core.0.team.reviews.lock().unwrap().is_empty());
    assert!(!f.team.calls().iter().any(|c| c.starts_with("done")));
}
