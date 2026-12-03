//! Spaces started by automation (docs/spaces.md "Started by automation",
//! docs/automation.md): the fleet's `source` (protocol 14) kept on the
//! space, and its turns shipped by themselves.
//!
//! ```text
//! turn ends (Done) ─▶ idle, no question, source.ship ≠ none,
//!                     a checkpoint not shipped yet?
//!   draft_pr: no PR yet ─▶ Open draft PR into base (body: source link,
//!                          "Closes #n" for an issue of the same repo)
//!             PR open   ─▶ Push to it
//!   push              ─▶ Push to the branch (no PR needed)
//!   failed            ─▶ space.error + a note for the next turn; never a crash
//! ```
//!
//! Nothing here ever merges.

use theodore_contract::{
    ShipAction, ShipKind, ShipSpaceRequest, Space, SpaceSource, SpaceSourceKind, SpaceSourceShip,
    SpaceStatus, models,
};
use theodore_fleet_protocol as fp;
use theodore_ports::{NewAction, SyncActionCode};

use crate::core::Core;

/// The fleet's source as the space keeps it.
pub(crate) fn space_source(s: &fp::SpaceSource) -> SpaceSource {
    SpaceSource {
        kind: match s.kind {
            fp::SourceKind::Github => SpaceSourceKind::Github,
            fp::SourceKind::Linear => SpaceSourceKind::Linear,
            fp::SourceKind::Slack => SpaceSourceKind::Slack,
            fp::SourceKind::Schedule => SpaceSourceKind::Schedule,
        },
        url: s.url.clone(),
        title: s.title.clone(),
        repo: s.repo.clone(),
        branch: s.branch.clone(),
        base: s.base.clone(),
        ship: match s.ship {
            fp::ShipAction::DraftPr => SpaceSourceShip::DraftPr,
            fp::ShipAction::Push => SpaceSourceShip::Push,
            fp::ShipAction::None => SpaceSourceShip::None,
        },
        run_id: s.run_id.clone(),
    }
}

/// The issue number of a GitHub source that is an issue of `repo` itself
/// (`https://github.com/<repo>/issues/<n>`): its PR closes it. Never a PR,
/// another repo's issue, or another provider's link.
pub(crate) fn github_issue_of(source: &SpaceSource, repo: &str) -> Option<u64> {
    if source.kind != SpaceSourceKind::Github {
        return None;
    }
    let rest = source.url.strip_prefix("https://github.com/")?;
    let (path, _) = rest.split_once(['#', '?']).unwrap_or((rest, ""));
    let (owner_repo, n) = path.rsplit_once("/issues/")?;
    if !owner_repo.eq_ignore_ascii_case(repo) {
        return None;
    }
    let n = n.trim_end_matches('/');
    if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    n.parse().ok()
}

/// The line the PR body gets for its source, above "Closes #n".
pub(crate) fn source_line(source: &SpaceSource) -> String {
    let from = match source.kind {
        SpaceSourceKind::Github => "GitHub",
        SpaceSourceKind::Linear => "Linear",
        SpaceSourceKind::Slack => "Slack",
        SpaceSourceKind::Schedule => "a schedule",
    };
    let title = source.title.replace(['[', ']'], "");
    format!("Started from {from}: [{title}]({})", source.url)
}

/// The PR body with its source's line at the end (before the footer the
/// caller adds).
pub(crate) fn with_source(body: String, source: Option<&SpaceSource>) -> String {
    match source {
        None => body,
        Some(s) if body.trim().is_empty() => source_line(s),
        Some(s) => format!("{}\n\n{}", body.trim_end(), source_line(s)),
    }
}

/// What the space ships as when its turn ends, if anything: `None` while
/// it isn't idle, a question waits, nothing changed since the last ship
/// (or since its fork / base), or its source says not to.
pub(crate) fn auto_ship_action(space: &Space) -> Option<ShipAction> {
    let source = space.source.as_ref()?;
    if space.remote.is_some()
        || space.status != SpaceStatus::Idle
        || space.question.is_some()
        || space.updating.is_some()
        || space.paused.is_some()
    {
        return None;
    }
    let last = space
        .shipped
        .as_ref()
        .filter(|s| s.how == ShipKind::Pr)
        .map(|s| &s.head)
        .or(space.fork_sha.as_ref())
        .unwrap_or(&space.base_sha);
    if &space.head_sha == last {
        return None;
    }
    match source.ship {
        SpaceSourceShip::None => None,
        SpaceSourceShip::DraftPr if space.pr.is_some() => Some(ShipAction::Push),
        SpaceSourceShip::DraftPr => Some(ShipAction::OpenDraftPr),
        SpaceSourceShip::Push => Some(ShipAction::Push),
    }
}

/// Whether `Push` may go without a PR: automation's `push` pushes to the
/// branch and opens nothing.
pub(crate) fn pushes_without_pr(space: &Space) -> bool {
    space
        .source
        .as_ref()
        .is_some_and(|s| s.ship == SpaceSourceShip::Push)
}

impl Core {
    /// A turn of `space` ended: ships it per its source, when it has one
    /// and something new to ship (`auto_ship_action`). Backgrounded: a ship
    /// can take a while (a push, a PR template's fill) and the queue goes
    /// on without it.
    pub(crate) fn spawn_auto_ship(&self, space: &str) {
        let core = self.clone();
        let space = space.to_string();
        tokio::spawn(async move { core.auto_ship(&space).await });
    }

    /// `spawn_auto_ship`'s work, awaited. A failure is the space's error
    /// (shown on it) and a note for its next turn; never a crash.
    pub(crate) async fn auto_ship(&self, space: &str) {
        let Ok(row) = self.space_row(space).await else {
            return;
        };
        let Some(action) = auto_ship_action(&row) else {
            return;
        };
        tracing::info!(
            space,
            how = crate::usecases::telemetry::wire_str(&action),
            "shipping an automation space by itself"
        );
        let shipped = self
            .ship_space(ShipSpaceRequest {
                space: space.to_string(),
                action,
                title: None,
            })
            .await;
        if let Err(e) = shipped {
            // `ship_space` noted it for the next turn; the space shows it.
            let _ = self
                .apply(vec![NewAction {
                    model: models::SPACE.into(),
                    model_id: space.to_string(),
                    action: SyncActionCode::C,
                    data: Some(serde_json::json!({
                        "error": format!("Automation couldn't ship this space: {e}"),
                    })),
                }])
                .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(kind: SpaceSourceKind, url: &str) -> SpaceSource {
        SpaceSource {
            kind,
            url: url.into(),
            title: "acme/widgets#12: Fix [login]".into(),
            repo: "acme/widgets".into(),
            branch: None,
            base: None,
            ship: SpaceSourceShip::DraftPr,
            run_id: "run_1".into(),
        }
    }

    #[test]
    fn only_an_issue_of_the_same_repo_is_closed() {
        let gh = |url: &str| github_issue_of(&source(SpaceSourceKind::Github, url), "acme/widgets");
        assert_eq!(gh("https://github.com/acme/widgets/issues/12"), Some(12));
        assert_eq!(gh("https://github.com/Acme/Widgets/issues/12/"), Some(12));
        assert_eq!(
            gh("https://github.com/acme/widgets/issues/12#issuecomment-1"),
            Some(12)
        );
        assert_eq!(gh("https://github.com/acme/widgets/pull/12"), None);
        assert_eq!(gh("https://github.com/acme/other/issues/12"), None);
        assert_eq!(gh("https://github.com/acme/widgets/issues/x1"), None);
        assert_eq!(gh("https://example.com/acme/widgets/issues/12"), None);
        let linear = source(
            SpaceSourceKind::Linear,
            "https://github.com/acme/widgets/issues/1",
        );
        assert_eq!(github_issue_of(&linear, "acme/widgets"), None);
    }

    #[test]
    fn the_mirrored_row_carries_the_source_and_the_pr_link() {
        let mut s: Space = serde_json::from_value(serde_json::json!({
            "id": "s1", "project": "p1", "name": "fix", "goal": "fix", "branch": "b",
            "base": "main", "base_sha": "base000", "head_sha": "base000", "worktree": "/w",
            "status": "idle", "agent": "claude", "mode": "edit", "turns": 0,
            "turn_log": [], "ports": [], "created_at": 0, "updated_at": 0,
        }))
        .unwrap();
        s.source = Some(source(
            SpaceSourceKind::Github,
            "https://github.com/acme/widgets/issues/12",
        ));
        s.pr_url = Some("https://github.com/acme/widgets/pull/100".into());
        let row = crate::usecases::fleet_mirror::mirror_space(
            serde_json::to_value(&s).unwrap(),
            "s1",
            "rs_1",
        );
        assert_eq!(row["id"], "rs_1");
        assert_eq!(row["pr_url"], "https://github.com/acme/widgets/pull/100");
        assert_eq!(row["source"]["kind"], "github");
        assert_eq!(
            row["source"]["url"],
            "https://github.com/acme/widgets/issues/12"
        );
        assert_eq!(row["source"]["title"], "acme/widgets#12: Fix [login]");
        assert_eq!(row["source"]["run_id"], "run_1");
    }

    #[test]
    fn the_body_links_the_source() {
        let s = source(
            SpaceSourceKind::Slack,
            "https://acme.slack.com/archives/C1/p1",
        );
        assert_eq!(
            with_source("Fix it".into(), Some(&s)),
            "Fix it\n\nStarted from Slack: [acme/widgets#12: Fix login](https://acme.slack.com/archives/C1/p1)"
        );
        assert_eq!(with_source(String::new(), Some(&s)), source_line(&s));
        assert_eq!(with_source("Fix it".into(), None), "Fix it");
    }
}
