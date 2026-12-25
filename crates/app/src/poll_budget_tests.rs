//! The API budget (plan "API budget"): which PR the poller asks about and
//! how often, what a spent or low quota holds back, and the one warning a
//! rate-limit episode logs.

use std::sync::atomic::Ordering;
use std::time::Duration;

use theodore_contract::OpenPrRequest;
use theodore_domain::{HostKind, PrId, PrRef, PrState, RepoRef, Sha};
use theodore_ports::{CallSiteStat, Fetched, HostError, RateStatus};

use crate::poll_plan::Budget;
use crate::testkit::{self, Fixtures, capture_lines, fixtures};
use crate::{Core, Receivers};

fn pr_ref() -> PrRef {
    PrRef {
        repo: RepoRef {
            host: HostKind::Github,
            owner: "acme".into(),
            name: "widgets".into(),
        },
        number: 7,
        host_id: Some("node-7".into()),
    }
}

async fn wait_until(mut cond: impl FnMut() -> bool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while std::time::Instant::now() < deadline {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(cond(), "condition not met in time");
}

/// The PR opened; its poller is running on the fake clock.
async fn opened(f: &Fixtures) -> (Core, Receivers, PrId) {
    f.host.push_get_pr(Ok(Fetched::Modified {
        etag: Some("etag-1".into()),
        value: testkit::sample_pr_detail(&pr_ref(), &Sha::new("base000"), &Sha::new("head111")),
    }));
    let (core, recv) = Core::start(f.deps());
    let resp = core
        .open_pr(OpenPrRequest {
            url: "https://github.com/acme/widgets/pull/7".into(),
        })
        .await
        .expect("open_pr");
    (core, recv, resp.pr)
}

fn polls(f: &Fixtures) -> usize {
    f.host.get_pr_calls.load(Ordering::SeqCst)
}

fn not_modified(f: &Fixtures, times: usize) {
    for _ in 0..times {
        f.host.push_get_pr(Ok(Fetched::NotModified));
    }
}

/// The inbox poller's finished passes so far.
fn inbox_ticks(core: &Core) -> u64 {
    *core.0.inbox_ticks.borrow()
}

/// Moves the fake clock, then waits for the inbox poller to finish two
/// whole passes: the one in flight may have read the old time, the next
/// one starts after the move. Whatever it does at the new time (a host
/// call, a pause) has happened when this returns. No real-time guess.
async fn advance_inbox(core: &Core, f: &Fixtures, by_ms: i64) {
    f.clock.advance(by_ms);
    let target = inbox_ticks(core) + 2;
    inbox_until(core, || inbox_ticks(core) >= target).await;
}

/// Waits, pass by pass, until `cond` holds. Driven by the poller's own
/// notification; the timeout only turns a real hang into a failure.
async fn inbox_until(core: &Core, mut cond: impl FnMut() -> bool) {
    let mut rx = core.0.inbox_ticks.subscribe();
    tokio::time::timeout(Duration::from_secs(120), async {
        while !cond() {
            rx.changed().await.expect("the poller stopped");
        }
    })
    .await
    .expect("the inbox poller never got there");
}

/// Lets the pollers run a few real ticks.
async fn settle() {
    tokio::time::sleep(Duration::from_millis(80)).await;
}

#[tokio::test]
async fn opening_a_pr_keeps_its_etag_so_the_first_poll_is_conditional() {
    let f = fixtures();
    let (core, _recv, pr) = opened(&f).await;
    assert_eq!(
        core.0.etags.read().await.get(&pr).map(String::as_str),
        Some("etag-1")
    );
    core.shutdown();
}

#[tokio::test]
async fn the_pr_on_screen_is_polled_every_15_seconds() {
    let f = fixtures();
    let (core, _recv, _pr) = opened(&f).await;
    settle().await;
    let base = polls(&f);
    not_modified(&f, 4);
    for i in 1..=4 {
        f.clock.advance(15_000);
        wait_until(|| polls(&f) == base + i).await;
    }
    core.shutdown();
}

#[tokio::test]
async fn a_merged_pr_is_not_polled_again_until_it_is_looked_at() {
    let f = fixtures();
    let (core, _recv, pr) = opened(&f).await;
    settle().await;
    let base = polls(&f);

    let mut merged =
        testkit::sample_pr_detail(&pr_ref(), &Sha::new("base000"), &Sha::new("head111"));
    merged.summary.state = PrState::Merged;
    f.host.push_get_pr(Ok(Fetched::Modified {
        etag: Some("etag-2".into()),
        value: merged,
    }));
    f.clock.advance(15_000);
    wait_until(|| polls(&f) == base + 1).await;

    // Ten minutes of nothing: it is done.
    not_modified(&f, 40);
    for _ in 0..40 {
        f.clock.advance(15_000);
        tokio::time::sleep(Duration::from_millis(3)).await;
    }
    settle().await;
    assert_eq!(polls(&f), base + 1);

    // Looking at it again polls it at once.
    core.ensure_open(&pr).await.unwrap();
    wait_until(|| polls(&f) == base + 2).await;
    core.shutdown();
}

#[tokio::test]
async fn a_rate_limit_holds_every_poll_until_the_reset() {
    let f = fixtures();
    let (core, _recv, _pr) = opened(&f).await;
    settle().await;
    let reset = f.clock_now() + 120_000;
    f.host
        .push_get_pr(Err(HostError::RateLimited { reset_at: reset }));
    let base = polls(&f);
    f.clock.advance(15_000);
    wait_until(|| polls(&f) == base + 1).await;
    wait_until(|| core.0.host_health.lock().unwrap().1 == Some(reset)).await;
    assert_eq!(core.poll_budget(), Budget::Paused { until: reset });

    // 105 s in, 15 s short of the reset: nothing asks the host — not the
    // PR, not the inbox.
    let inbox = f.host.changed_since_calls.load(Ordering::SeqCst);
    not_modified(&f, 20);
    for _ in 0..6 {
        f.clock.advance(15_000);
        settle().await;
    }
    assert_eq!(polls(&f), base + 1);
    assert_eq!(f.host.changed_since_calls.load(Ordering::SeqCst), inbox);

    // Past the reset it goes on, and a read that gets through clears the
    // banner.
    f.clock.advance(30_000);
    wait_until(|| polls(&f) > base + 1).await;
    wait_until(|| core.0.host_health.lock().unwrap().1.is_none()).await;
    assert_eq!(core.poll_budget(), Budget::Normal);
    core.shutdown();
}

#[tokio::test]
async fn a_low_quota_slows_the_screen_to_a_minute() {
    let f = fixtures();
    let (core, _recv, _pr) = opened(&f).await;
    settle().await;
    *f.host.rate_status.lock().unwrap() = Some(RateStatus {
        remaining: 400,
        limit: 5_000,
        reset_at: f.clock_now() + 3_600_000,
    });
    assert_eq!(core.poll_budget(), Budget::Low);

    let base = polls(&f);
    not_modified(&f, 5);
    for _ in 0..3 {
        f.clock.advance(15_000);
        settle().await;
    }
    assert_eq!(polls(&f), base, "45 s: not yet");
    f.clock.advance(20_000);
    wait_until(|| polls(&f) == base + 1).await;
    core.shutdown();
}

#[tokio::test]
async fn a_spent_quota_is_a_pause_until_its_reset() {
    let f = fixtures();
    let (core, _recv, _pr) = opened(&f).await;
    let reset = f.clock_now() + 600_000;
    *f.host.rate_status.lock().unwrap() = Some(RateStatus {
        remaining: 0,
        limit: 5_000,
        reset_at: reset,
    });
    assert_eq!(core.poll_budget(), Budget::Paused { until: reset });
    f.clock.advance(600_000);
    assert_eq!(core.poll_budget(), Budget::Normal, "the window reset");
    core.shutdown();
}

#[tokio::test]
async fn one_warning_per_rate_limit_episode_names_the_limit_and_the_spenders() {
    let (log, _guard) = capture_lines();
    let f = fixtures();
    *f.host.call_sites.lock().unwrap() = vec![
        CallSiteStat {
            site: "query repository.reviewThreads".into(),
            requests: 40,
            not_modified: 0,
            errors: 0,
            shared: 0,
            points: 1_040,
        },
        CallSiteStat {
            site: "GET repos/{owner}/{repo}/pulls/{n}".into(),
            requests: 300,
            not_modified: 290,
            errors: 0,
            shared: 0,
            points: 10,
        },
    ];
    *f.host.rate_status.lock().unwrap() = Some(RateStatus {
        remaining: 0,
        limit: 5_000,
        reset_at: 9_000_000,
    });
    let (core, _recv, _pr) = opened(&f).await;

    let limited = || {
        core.note_host::<()>(&Err(HostError::RateLimited {
            reset_at: 9_000_000,
        }))
    };
    limited();
    limited();
    limited();
    let lines = log.matching("host.rate_limited");
    assert_eq!(lines.len(), 1, "{lines:?}");
    let line = &lines[0];
    assert!(line.contains("limit=\"primary\""), "{line}");
    assert!(line.contains("reset_at=9000000"), "{line}");
    assert!(
        line.contains("query repository.reviewThreads x40 (0 not modified) 1040pt"),
        "{line}"
    );
    assert!(
        line.contains("pulls/{n} x300 (290 not modified) 10pt"),
        "{line}"
    );

    // A read that gets through ends the episode; the next limit warns again.
    core.note_host(&Ok(()));
    limited();
    assert_eq!(log.matching("host.rate_limited").len(), 2);
    core.shutdown();
}

#[tokio::test]
async fn the_inbox_waits_for_the_reset_after_a_limit() {
    let f = fixtures();
    let reset = f.clock_now() + 300_000;
    f.host
        .push_changed_since(Err(HostError::RateLimited { reset_at: reset }));
    let (core, _recv) = Core::start(f.deps());
    let calls = || f.host.changed_since_calls.load(Ordering::SeqCst);
    // Not `host_health`: the start-up inbox refresh succeeds concurrently
    // and may clear the reset there. The poller's own wait is what counts,
    // and a finished pass after the one call means it has set it.
    inbox_until(&core, || calls() == 1 && inbox_ticks(&core) > 0).await;
    let asked = inbox_ticks(&core);
    inbox_until(&core, || inbox_ticks(&core) > asked).await;

    for _ in 0..8 {
        advance_inbox(&core, &f, 30_000).await;
    }
    assert_eq!(calls(), 1, "240 s in, 60 s short of the reset");
    // Past the reset: the next pass asks again.
    advance_inbox(&core, &f, 60_000).await;
    assert_eq!(calls(), 2);
    core.shutdown();
}

// ── refresh on open, nothing in the background ───────────────────────────

fn pr_ref_n(n: u64) -> PrRef {
    PrRef {
        number: n,
        host_id: Some(format!("node-{n}")),
        ..pr_ref()
    }
}

fn polled_prs(f: &Fixtures) -> Vec<PrId> {
    f.host
        .get_pr_refs
        .lock()
        .unwrap()
        .iter()
        .map(|r| r.id())
        .collect()
}

async fn open_second(f: &Fixtures, core: &Core) -> PrId {
    f.host.push_get_pr(Ok(Fetched::Modified {
        etag: Some("etag-8".into()),
        value: testkit::sample_pr_detail(&pr_ref_n(8), &Sha::new("base000"), &Sha::new("head222")),
    }));
    core.open_pr(OpenPrRequest {
        url: "https://github.com/acme/widgets/pull/8".into(),
    })
    .await
    .unwrap()
    .pr
}

#[tokio::test]
async fn a_pr_in_a_background_tab_is_never_polled() {
    let f = fixtures();
    let (core, _recv, first) = opened(&f).await;
    let second = open_second(&f, &core).await;
    assert_ne!(first, second);
    settle().await;
    let before = polled_prs(&f).len();

    // Ten minutes: 40 beats of 15 s, all for the PR on screen.
    not_modified(&f, 80);
    for i in 1..=40 {
        f.clock.advance(15_000);
        wait_until(|| polled_prs(&f).len() >= before + i).await;
    }
    settle().await;
    let calls = polled_prs(&f);
    let background = calls[before..].iter().filter(|p| **p == first).count();
    assert_eq!(background, 0, "PR 7 was polled in the background");
    core.shutdown();
}

#[tokio::test]
async fn switching_to_a_pr_refreshes_it_once_at_once() {
    let f = fixtures();
    let (core, _recv, first) = opened(&f).await;
    open_second(&f, &core).await;
    settle().await;
    // A minute on PR 8: PR 7 was last asked about at the start.
    not_modified(&f, 20);
    f.clock.advance(60_000);
    settle().await;
    let before = polled_prs(&f).len();

    not_modified(&f, 5);
    core.ensure_open(&first).await.unwrap();
    wait_until(|| polled_prs(&f).len() > before).await;
    let calls = polled_prs(&f);
    assert_eq!(calls.last(), Some(&first));
    // Acting on the PR now on screen adds nothing: its beat covers it.
    let after = calls.len();
    core.ensure_open(&first).await.unwrap();
    core.ensure_open(&first).await.unwrap();
    settle().await;
    assert_eq!(polled_prs(&f).len(), after);
    core.shutdown();
}

#[tokio::test]
async fn the_window_coming_back_refreshes_the_pr_on_screen_and_a_background_window_polls_slowly() {
    let f = fixtures();
    let (core, _recv, pr) = opened(&f).await;
    settle().await;
    let base = polls(&f);
    not_modified(&f, 20);

    core.set_window_focused(false);
    for _ in 0..6 {
        f.clock.advance(15_000);
        settle().await;
    }
    assert_eq!(polls(&f), base, "90 s in the background: not yet");
    f.clock.advance(40_000);
    wait_until(|| polls(&f) == base + 1).await;

    // Back in front a minute later: once, now, for the PR on screen.
    f.clock.advance(60_000);
    settle().await;
    let before = polls(&f);
    core.set_window_focused(true);
    wait_until(|| polls(&f) > before).await;
    assert_eq!(polled_prs(&f).last(), Some(&pr));
    core.shutdown();
}

#[tokio::test]
async fn inbox_changes_raise_no_notice() {
    let f = fixtures();
    f.host.push_changed_since(Ok(theodore_ports::Changes {
        prs: vec![pr_ref(), pr_ref_n(8)],
        cursor: "1".into(),
        poll_after_ms: Some(60_000),
    }));
    let (core, mut recv) = Core::start(f.deps());
    wait_until(|| f.host.changed_since_calls.load(Ordering::SeqCst) >= 1).await;
    settle().await;
    while let Ok(e) = recv.ephemeral.try_recv() {
        assert!(
            !matches!(e, theodore_contract::Ephemeral::Toast { .. }),
            "a notice: {e:?}"
        );
    }
    core.shutdown();
}

#[tokio::test]
async fn the_inbox_looks_every_two_minutes_at_most_and_slower_in_the_background() {
    let f = fixtures();
    let (core, _recv) = Core::start(f.deps());
    let calls = || f.host.changed_since_calls.load(Ordering::SeqCst);
    inbox_until(&core, || calls() == 1).await;

    // The host asked for 60 s; the floor is two minutes.
    advance_inbox(&core, &f, 90_000).await;
    assert_eq!(calls(), 1);
    advance_inbox(&core, &f, 40_000).await;
    assert_eq!(calls(), 2);

    // In the background: the look after the next is five minutes on.
    core.set_window_focused(false);
    advance_inbox(&core, &f, 125_000).await;
    assert_eq!(calls(), 3);
    advance_inbox(&core, &f, 4 * 60_000).await;
    assert_eq!(calls(), 3);
    advance_inbox(&core, &f, 70_000).await;
    assert_eq!(calls(), 4);

    // Back in front with the last look old: one look at once.
    advance_inbox(&core, &f, 60_000).await;
    assert_eq!(calls(), 4);
    core.set_window_focused(true);
    inbox_until(&core, || calls() == 5).await;
    core.shutdown();
}
