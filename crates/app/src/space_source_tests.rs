//! Spaces started by automation (docs/spaces.md "Started by automation")
//! against `Core` + `testkit` fakes: a turn that ends idle with changes
//! ships by itself per `source.ship` (a draft PR, then pushes to it; a push
//! to the branch with no PR; nothing), never twice for the same checkpoint,
//! a failure shown on the space; rows from before `source` and `pr_url`.

use std::time::Duration;

use serde_json::json;
use theodore_contract::{
    CreateSpaceRequest, Project, ProjectStatus, Space, SpaceSendRequest, SpaceSource,
    SpaceSourceKind, SpaceSourceShip, SpaceStart, SpaceStatus, models,
};
use theodore_domain::{PrRef, RepoRef, Sha, Usage};
use theodore_ports::{AgentEvent, Fetched, GitError, NewAction, Store, SyncActionCode};

use crate::testkit::{Fixtures, fixtures, sample_pr_detail};
use crate::usecases::spaces::NewSpaceExtras;
use crate::{Core, Receivers};

async fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while std::time::Instant::now() < deadline {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    if cond() {
        return;
    }
    panic!("not in time: {what}");
}

fn widget() -> RepoRef {
    RepoRef {
        host: theodore_domain::HostKind::Github,
        owner: "acme".into(),
        name: "widget".into(),
    }
}

async fn host_project(f: &Fixtures) -> (Core, Receivers, Project) {
    let (core, recv) = Core::start(f.deps());
    f.startup_refresh_done().await;
    let project = Project {
        id: "github:acme/widget".into(),
        repo: widget(),
        path: None,
        status: ProjectStatus::Ready,
        error: None,
        default_branch: Some("main".into()),
        added_at: 0,
        description: None,
        private: false,
        pushed_at: None,
        last_fetched_at: Some(0),
    };
    core.apply(vec![NewAction {
        model: models::PROJECT.into(),
        model_id: project.id.clone(),
        action: SyncActionCode::I,
        data: Some(serde_json::to_value(&project).unwrap()),
    }])
    .await
    .unwrap();
    f.git.set_resolve("main", Sha::new("base000"));
    (core, recv, project)
}

fn space(f: &Fixtures, id: &str) -> Space {
    serde_json::from_value(f.store.get(models::SPACE, id).unwrap().unwrap().data).unwrap()
}

fn done() -> Vec<AgentEvent> {
    vec![AgentEvent::Done {
        final_text: "done".into(),
        usage: Usage {
            input_tokens: 1,
            output_tokens: 1,
            usd: 0.0,
        },
    }]
}

fn source(ship: SpaceSourceShip, branch: Option<&str>) -> SpaceSource {
    SpaceSource {
        kind: SpaceSourceKind::Github,
        url: "https://github.com/acme/widget/issues/12".into(),
        title: "acme/widget#12: Fix the login redirect".into(),
        repo: "acme/widget".into(),
        branch: branch.map(str::to_string),
        base: None,
        ship,
        run_id: "run_1".into(),
    }
}

/// A space automation started, its first turn at checkpoint `turn111`.
async fn started(f: &Fixtures, core: &Core, project: &Project, src: SpaceSource) -> Space {
    f.agents.push_script(done());
    f.git.push_checkpoint(Sha::new("turn111"));
    let start_from = src.branch.clone().map(SpaceStart::Branch);
    let issue = crate::usecases::space_source::github_issue_of(&src, &src.repo);
    core.create_space_with(
        CreateSpaceRequest {
            project: project.id.clone(),
            goal: "Fix the login redirect".into(),
            name: None,
            branch: None,
            base: None,
            agent: None,
            model: None,
            start_from,
            effort: None,
            mode: None,
        },
        None,
        NewSpaceExtras {
            source: Some(src),
            issue,
            ..Default::default()
        },
    )
    .await
    .unwrap()
}

async fn turn(f: &Fixtures, core: &Core, s: &Space, head: &str) {
    f.agents.push_script(done());
    f.git.push_checkpoint(Sha::new(head));
    core.space_send(SpaceSendRequest {
        client_id: None,
        space: s.id.clone(),
        text: "and the logout".into(),
        agent: None,
        model: None,
        mode: None,
        attachments: None,
        effort: None,
        mentions: None,
    })
    .await
    .unwrap();
}

fn pushes(f: &Fixtures) -> Vec<(String, Sha)> {
    f.git.ship.lock().unwrap().pushes.clone()
}

/// Settled: not running, and the background ship (if any) had its time.
async fn settled(f: &Fixtures, id: &str) -> Space {
    wait_until("the turn's end", || {
        space(f, id).status == SpaceStatus::Idle
    })
    .await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    space(f, id)
}

#[tokio::test]
async fn draft_pr_opens_a_draft_linking_the_source_then_pushes_to_it() {
    let f = fixtures();
    let (core, _recv, project) = host_project(&f).await;
    let pr_ref = PrRef {
        repo: widget(),
        number: 100,
        host_id: None,
    };
    f.host.push_get_pr(Ok(Fetched::Modified {
        etag: None,
        value: sample_pr_detail(&pr_ref, &Sha::new("base000"), &Sha::new("squash1")),
    }));
    let s = started(&f, &core, &project, source(SpaceSourceShip::DraftPr, None)).await;

    wait_until("the PR", || space(&f, &s.id).pr.is_some()).await;
    let calls = f.host.create_pr_calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    let pr = &calls[0].1;
    assert!(pr.draft, "a draft");
    assert_eq!(
        (pr.head.as_str(), pr.base.as_str()),
        (s.branch.as_str(), "main")
    );
    assert!(
        pr.body.contains(
            "Started from GitHub: [acme/widget#12: Fix the login redirect](https://github.com/acme/widget/issues/12)"
        ),
        "{}",
        pr.body
    );
    assert!(pr.body.contains("Closes #12"), "{}", pr.body);
    assert_eq!(pushes(&f).len(), 1);
    wait_until("the PR's link", || {
        space(&f, &s.id).pr_url.as_deref() == Some("https://github.com/acme/widget/pull/100")
    })
    .await;

    // The next turn's change goes to the same PR.
    turn(&f, &core, &s, "turn222").await;
    wait_until("the push", || pushes(&f).len() == 2).await;
    assert_eq!(pushes(&f)[1].0, s.branch);
    assert_eq!(f.host.create_pr_calls.lock().unwrap().len(), 1, "one PR");
    let after = settled(&f, &s.id).await;
    assert_eq!(after.shipped.map(|s| s.head), Some(Sha::new("turn222")));
    assert_eq!(after.error, None);
}

#[tokio::test]
async fn push_pushes_to_the_sources_branch_with_no_pr() {
    let f = fixtures();
    let (core, _recv, project) = host_project(&f).await;
    f.git.set_resolve("fix/login", Sha::new("tip0001"));
    f.git.set_resolve("tip0001", Sha::new("tip0001"));
    f.git.set_resolve("base000", Sha::new("base000"));
    let s = started(
        &f,
        &core,
        &project,
        source(SpaceSourceShip::Push, Some("fix/login")),
    )
    .await;
    assert_eq!(s.branch, "fix/login");

    wait_until("the push", || !pushes(&f).is_empty()).await;
    let after = settled(&f, &s.id).await;
    let p = pushes(&f);
    assert_eq!(p.len(), 1);
    assert_eq!(p[0].0, "fix/login", "back to the existing branch");
    assert!(f.host.create_pr_calls.lock().unwrap().is_empty(), "no PR");
    assert_eq!(after.pr, None);
    assert_eq!(after.shipped.map(|s| s.head), Some(Sha::new("turn111")));
    assert_eq!(
        f.git.ship.lock().unwrap().commits[0].1.parent,
        Sha::new("tip0001"),
        "on top of the branch's tip"
    );
}

#[tokio::test]
async fn none_ships_nothing_and_neither_does_a_turn_without_changes() {
    let f = fixtures();
    let (core, _recv, project) = host_project(&f).await;
    let s = started(&f, &core, &project, source(SpaceSourceShip::None, None)).await;
    let after = settled(&f, &s.id).await;
    assert!(pushes(&f).is_empty());
    assert!(f.host.create_pr_calls.lock().unwrap().is_empty());
    assert_eq!(after.shipped, None);

    // draft_pr, but the turn changed nothing: the checkpoint is the base.
    f.agents.push_script(done());
    f.git.push_checkpoint(Sha::new("base000"));
    let quiet = core
        .create_space_with(
            CreateSpaceRequest {
                project: project.id.clone(),
                goal: "Look around".into(),
                name: None,
                branch: None,
                base: None,
                agent: None,
                model: None,
                start_from: None,
                effort: None,
                mode: None,
            },
            None,
            NewSpaceExtras {
                source: Some(source(SpaceSourceShip::DraftPr, None)),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let after = settled(&f, &quiet.id).await;
    assert_eq!(after.head_sha, Sha::new("base000"));
    assert!(pushes(&f).is_empty());
    assert_eq!(after.error, None, "nothing to ship is no error");
}

#[tokio::test]
async fn a_failed_ship_is_the_spaces_error_not_a_crash() {
    let f = fixtures();
    let (core, _recv, project) = host_project(&f).await;
    f.git
        .ship
        .lock()
        .unwrap()
        .push_errors
        .push_back(GitError::Refused("the host said no".into()));
    let s = started(&f, &core, &project, source(SpaceSourceShip::DraftPr, None)).await;
    wait_until("the error", || {
        space(&f, &s.id)
            .error
            .is_some_and(|e| e.starts_with("Automation couldn't ship this space:"))
    })
    .await;
    let after = space(&f, &s.id);
    assert_eq!(after.status, SpaceStatus::Idle);
    assert_eq!(after.pr, None);
    assert!(f.host.create_pr_calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_space_a_person_started_never_ships_by_itself() {
    let f = fixtures();
    let (core, _recv, project) = host_project(&f).await;
    f.agents.push_script(done());
    f.git.push_checkpoint(Sha::new("turn111"));
    let s = core
        .create_space(CreateSpaceRequest {
            project: project.id.clone(),
            goal: "Fix it".into(),
            name: None,
            branch: None,
            base: None,
            agent: None,
            model: None,
            start_from: None,
            effort: None,
            mode: None,
        })
        .await
        .unwrap();
    let after = settled(&f, &s.id).await;
    assert_eq!(after.source, None);
    assert!(pushes(&f).is_empty());
}

#[test]
fn a_space_row_from_before_source_and_pr_url_still_loads() {
    let row = json!({
        "id": "s1", "project": "p1", "name": "fix", "goal": "fix", "branch": "b",
        "base": "main", "base_sha": "base000", "head_sha": "base000", "worktree": "/w",
        "status": "idle", "agent": "claude", "mode": "edit", "turns": 0,
        "turn_log": [], "ports": [], "created_at": 0, "updated_at": 0,
    });
    let s: Space = serde_json::from_value(row).unwrap();
    assert_eq!(s.source, None);
    assert_eq!(s.pr_url, None);
}
