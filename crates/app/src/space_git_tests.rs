//! A space's git state by observation (docs/spaces.md "Agents run any git
//! command"): the agent switches branches, pushes and opens PRs itself, and
//! `Space::git`, `Space::branch` and `Space::pr` follow without a ship call.

use std::sync::atomic::Ordering;

use theodore_contract::{Space, SpaceGit, SpaceGitPhase};
use theodore_domain::{PrState, Sha};
use theodore_ports::{Fetched, Store, WorktreeObservation};

use crate::space_pr_tests::{host_project, one_turn, pr_ref, space, wait_until};
use crate::testkit::{Fixtures, fixtures, sample_pr_detail};

fn on(branch: Option<&str>, head: &str) -> WorktreeObservation {
    WorktreeObservation {
        head: Sha::new(head),
        branch: branch.map(str::to_string),
        upstream: None,
        ahead: None,
        behind: None,
    }
}

fn see(f: &Fixtures, obs: WorktreeObservation) {
    *f.git.observation.lock().unwrap() = Some(obs);
}

fn pushed_to(f: &Fixtures, branch: &str, tip: &str) {
    f.git
        .ship
        .lock()
        .unwrap()
        .remote
        .insert(branch.into(), Sha::new(tip));
}

fn git(f: &Fixtures, id: &str) -> SpaceGit {
    space(f, id).git.expect("observed")
}

async fn observe(core: &crate::Core, s: &Space) {
    core.observe_space_git(&s.id, true).await;
}

#[tokio::test]
async fn a_new_detached_space_is_a_draft_and_asks_no_remote() {
    let f = fixtures();
    let (core, _r, project) = host_project(&f).await;
    let s = one_turn(&f, &core, &project, "Fix login").await;
    see(&f, on(None, "aaa"));
    f.git.remote_tip_calls.store(0, Ordering::SeqCst);
    observe(&core, &s).await;
    let g = git(&f, &s.id);
    assert_eq!(g.phase, SpaceGitPhase::Draft);
    assert_eq!(g.branch, None);
    assert_eq!(f.git.remote_tip_calls.load(Ordering::SeqCst), 0);
    assert_eq!(space(&f, &s.id).branch, s.branch, "nothing to follow");
}

#[tokio::test]
async fn a_branch_the_agent_made_is_followed_and_unpushed_is_a_draft() {
    let f = fixtures();
    let (core, _r, project) = host_project(&f).await;
    let s = one_turn(&f, &core, &project, "Fix login").await;
    see(&f, on(Some("fix-login"), "bbb"));
    observe(&core, &s).await;
    let now = space(&f, &s.id);
    assert_eq!(now.branch, "fix-login", "Theodore follows the agent");
    let g = now.git.unwrap();
    assert_eq!(g.branch.as_deref(), Some("fix-login"));
    assert_eq!(g.head, Sha::new("bbb"));
    assert_eq!(g.phase, SpaceGitPhase::Draft);
    assert!(!g.on_base);
}

#[tokio::test]
async fn pushing_it_makes_it_pushed_without_a_ship_call() {
    let f = fixtures();
    let (core, _r, project) = host_project(&f).await;
    let s = one_turn(&f, &core, &project, "Fix login").await;
    see(&f, on(Some("fix-login"), "bbb"));
    pushed_to(&f, "fix-login", "bbb");
    observe(&core, &s).await;
    let g = git(&f, &s.id);
    assert_eq!(g.phase, SpaceGitPhase::Pushed);
    assert_eq!(g.remote_tip, Some(Sha::new("bbb")));
    assert!(g.was_pushed);
    assert!(
        f.git.ship.lock().unwrap().pushes.is_empty(),
        "Theodore pushed nothing"
    );
}

#[tokio::test]
async fn a_pr_the_agent_opened_becomes_the_spaces_pr_then_merged() {
    let f = fixtures();
    let (core, _r, project) = host_project(&f).await;
    let s = one_turn(&f, &core, &project, "Fix login").await;
    see(&f, on(Some("fix-login"), "bbb"));
    pushed_to(&f, "fix-login", "bbb");
    f.host
        .created_prs
        .lock()
        .unwrap()
        .insert("fix-login".into(), pr_ref(7));
    f.host.push_get_pr(Ok(Fetched::Modified {
        etag: None,
        value: sample_pr_detail(&pr_ref(7), &Sha::new("base000"), &Sha::new("bbb")),
    }));
    observe(&core, &s).await;
    let now = space(&f, &s.id);
    assert_eq!(
        now.pr.as_ref().map(|p| p.0.as_str()),
        Some("github:acme/widget#7")
    );
    assert_eq!(now.git.unwrap().phase, SpaceGitPhase::PrOpen);

    // The host merges it; the next sweep sees it, and so does the phase.
    crate::space_pr_tests::merge_on_host(&f, &core, 7).await;
    wait_until(|| space(&f, &s.id).done_at.is_some()).await;
    observe(&core, &s).await;
    assert_eq!(git(&f, &s.id).phase, SpaceGitPhase::Merged);
}

#[tokio::test]
async fn a_closed_pr_is_closed() {
    let f = fixtures();
    let (core, _r, project) = host_project(&f).await;
    let s = one_turn(&f, &core, &project, "Fix login").await;
    see(&f, on(Some("fix-login"), "bbb"));
    pushed_to(&f, "fix-login", "bbb");
    f.host
        .created_prs
        .lock()
        .unwrap()
        .insert("fix-login".into(), pr_ref(8));
    let mut detail = sample_pr_detail(&pr_ref(8), &Sha::new("base000"), &Sha::new("bbb"));
    detail.summary.state = PrState::Closed;
    f.host.push_get_pr(Ok(Fetched::Modified {
        etag: None,
        value: detail,
    }));
    observe(&core, &s).await;
    assert_eq!(git(&f, &s.id).phase, SpaceGitPhase::Closed);
}

#[tokio::test]
async fn pushing_to_the_base_is_flagged_and_never_adopted() {
    let f = fixtures();
    let (core, _r, project) = host_project(&f).await;
    let s = one_turn(&f, &core, &project, "Fix login").await;
    see(&f, on(Some("main"), "ccc"));
    pushed_to(&f, "main", "ccc");
    observe(&core, &s).await;
    let now = space(&f, &s.id);
    assert_eq!(now.branch, s.branch, "the base is not the space's branch");
    let g = now.git.unwrap();
    assert!(g.on_base);
    assert_eq!(g.phase, SpaceGitPhase::Pushed);
}

#[tokio::test]
async fn a_branch_deleted_on_the_remote_is_remembered() {
    let f = fixtures();
    let (core, _r, project) = host_project(&f).await;
    let s = one_turn(&f, &core, &project, "Fix login").await;
    see(&f, on(Some("fix-login"), "bbb"));
    pushed_to(&f, "fix-login", "bbb");
    observe(&core, &s).await;
    f.git.ship.lock().unwrap().remote.remove("fix-login");
    observe(&core, &s).await;
    let g = git(&f, &s.id);
    assert_eq!(g.phase, SpaceGitPhase::Draft);
    assert!(g.remote_deleted);
    assert!(g.was_pushed);
}

#[tokio::test]
async fn a_detached_head_keeps_the_branchs_phase() {
    let f = fixtures();
    let (core, _r, project) = host_project(&f).await;
    let s = one_turn(&f, &core, &project, "Fix login").await;
    see(&f, on(Some("fix-login"), "bbb"));
    pushed_to(&f, "fix-login", "bbb");
    observe(&core, &s).await;
    see(&f, on(None, "bbb"));
    observe(&core, &s).await;
    let g = git(&f, &s.id);
    assert_eq!(g.branch, None);
    assert_eq!(g.phase, SpaceGitPhase::Pushed);
}

#[tokio::test]
async fn a_renamed_branch_is_followed_and_its_remote_asked_again() {
    let f = fixtures();
    let (core, _r, project) = host_project(&f).await;
    let s = one_turn(&f, &core, &project, "Fix login").await;
    see(&f, on(Some("fix-login"), "bbb"));
    pushed_to(&f, "fix-login", "bbb");
    observe(&core, &s).await;
    see(&f, on(Some("fix-login-2"), "bbb"));
    observe(&core, &s).await;
    let now = space(&f, &s.id);
    assert_eq!(now.branch, "fix-login-2");
    let g = now.git.unwrap();
    assert_eq!(
        g.phase,
        SpaceGitPhase::Draft,
        "the new name isn't on the remote"
    );
    assert!(!g.was_pushed, "the old name's history is not the new one's");
}

#[tokio::test]
async fn a_branch_theodore_shipped_keeps_its_name_when_the_agent_switches() {
    let f = fixtures();
    let (core, _r, project) = host_project(&f).await;
    let s = one_turn(&f, &core, &project, "Fix login").await;
    f.store
        .apply(vec![theodore_ports::NewAction {
            model: theodore_contract::models::SPACE.into(),
            model_id: s.id.clone(),
            action: theodore_ports::SyncActionCode::C,
            data: Some(serde_json::json!({ "shipped": {
                "how": "pr", "branch": s.branch, "sha": "squash1",
                "head": "turn111", "pushes": 1, "at": 1
            }})),
        }])
        .unwrap();
    see(&f, on(Some("experiment"), "ddd"));
    observe(&core, &s).await;
    let now = space(&f, &s.id);
    assert_eq!(now.branch, s.branch, "Ship keeps Theodore's name");
    assert_eq!(now.git.unwrap().branch.as_deref(), Some("experiment"));
}

#[tokio::test]
async fn an_unchanged_worktree_costs_no_network_and_no_write() {
    let f = fixtures();
    let (core, _r, project) = host_project(&f).await;
    let s = one_turn(&f, &core, &project, "Fix login").await;
    // The turn's own trailing observation (it saw nothing to observe yet)
    // must be over before the worktree "changes", or it would count here.
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    see(&f, on(Some("fix-login"), "bbb"));
    pushed_to(&f, "fix-login", "bbb");
    observe(&core, &s).await;
    let calls = f.git.remote_tip_calls.load(Ordering::SeqCst);
    let at = git(&f, &s.id).observed_at;
    // The poller's sweep: nothing changed, the remote isn't due.
    core.observe_space_git(&s.id, false).await;
    assert_eq!(f.git.remote_tip_calls.load(Ordering::SeqCst), calls);
    assert_eq!(git(&f, &s.id).observed_at, at, "no new record");
}

#[tokio::test]
async fn a_turn_records_what_the_agent_did_with_git() {
    let f = fixtures();
    let (core, _r, project) = host_project(&f).await;
    // The agent switched branches and pushed during the turn.
    see(&f, on(Some("fix-login"), "bbb"));
    pushed_to(&f, "fix-login", "bbb");
    let s = one_turn(&f, &core, &project, "Fix login").await;
    wait_until(|| space(&f, &s.id).git.is_some()).await;
    let now = space(&f, &s.id);
    assert_eq!(now.branch, "fix-login");
    assert_eq!(now.git.unwrap().phase, SpaceGitPhase::Pushed);
    assert!(f.git.ship.lock().unwrap().pushes.is_empty());
}

#[test]
fn the_phase_derivation_is_pure() {
    use crate::usecases::space_git::{Remote, derive_phase};
    assert_eq!(
        derive_phase(Some(PrState::Merged), &Remote::Known(false), false, None),
        SpaceGitPhase::Merged
    );
    assert_eq!(
        derive_phase(Some(PrState::Draft), &Remote::Unknown, false, None),
        SpaceGitPhase::PrOpen
    );
    assert_eq!(
        derive_phase(None, &Remote::Unknown, true, None),
        SpaceGitPhase::Pushed,
        "an upstream says it was pushed while offline"
    );
    assert_eq!(
        derive_phase(None, &Remote::Unknown, false, None),
        SpaceGitPhase::Draft
    );
}
