//! Per-call-site request counters: which endpoint or GraphQL operation is
//! spending the quota. Cheap (one lock, a counter bump) and always on; the
//! app reads them for the rate-limit telemetry (docs/telemetry.md) and the
//! session-budget test reads them for before/after numbers.

use std::collections::{BTreeMap, VecDeque};
use std::sync::Mutex;

use reqwest::Method;
use theodore_ports::CallSiteStat;

/// How many recent requests are kept for the "last N minutes" view.
const RECENT_CAP: usize = 4096;

/// How a request ended, for the counters.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
    Ok,
    NotModified,
    Error,
    /// Answered from a request already in flight or just made: no request.
    Shared,
}

#[derive(Debug, Clone)]
struct Event {
    at: i64,
    site: String,
    outcome: Outcome,
    points: u64,
}

#[derive(Debug, Default)]
struct Inner {
    totals: BTreeMap<String, CallSiteStat>,
    recent: VecDeque<Event>,
}

#[derive(Debug, Default)]
pub struct CallStats {
    inner: Mutex<Inner>,
}

impl CallStats {
    pub(crate) fn record(&self, now: i64, site: &str, outcome: Outcome, points: u64) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        bump(
            inner
                .totals
                .entry(site.to_string())
                .or_insert_with(|| CallSiteStat {
                    site: site.to_string(),
                    ..CallSiteStat::default()
                }),
            outcome,
            points,
        );
        if inner.recent.len() >= RECENT_CAP {
            inner.recent.pop_front();
        }
        inner.recent.push_back(Event {
            at: now,
            site: site.to_string(),
            outcome,
            points,
        });
    }

    /// Counters since start (`None`) or over the last `window_ms`, the
    /// biggest spenders first (points, then requests).
    pub fn snapshot(&self, now: i64, window_ms: Option<i64>) -> Vec<CallSiteStat> {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let mut out: Vec<CallSiteStat> = match window_ms {
            None => inner.totals.values().cloned().collect(),
            Some(window) => {
                let mut by_site: BTreeMap<&str, CallSiteStat> = BTreeMap::new();
                for e in inner.recent.iter().filter(|e| e.at > now - window) {
                    bump(
                        by_site
                            .entry(e.site.as_str())
                            .or_insert_with(|| CallSiteStat {
                                site: e.site.clone(),
                                ..CallSiteStat::default()
                            }),
                        e.outcome,
                        e.points,
                    );
                }
                by_site.into_values().collect()
            }
        };
        out.sort_by(|a, b| {
            b.points
                .cmp(&a.points)
                .then(b.requests.cmp(&a.requests))
                .then(a.site.cmp(&b.site))
        });
        out
    }
}

fn bump(stat: &mut CallSiteStat, outcome: Outcome, points: u64) {
    if outcome == Outcome::Shared {
        stat.shared += 1;
        return;
    }
    stat.requests += 1;
    stat.points += points;
    match outcome {
        Outcome::Ok => {}
        Outcome::NotModified => stat.not_modified += 1,
        Outcome::Error => stat.errors += 1,
        Outcome::Shared => {}
    }
}

/// A REST call's site: the method and the path with ids blanked, so
/// `repos/acme/widgets/pulls/42` and `.../pulls/43` count together.
///
/// ```text
/// GET repos/acme/widgets/commits/<40 hex>/check-runs?per_page=100
///   → GET repos/{owner}/{repo}/commits/{sha}/check-runs
/// ```
pub(crate) fn rest_site(method: &Method, path: &str) -> String {
    let path = path.split('?').next().unwrap_or("").trim_matches('/');
    let mut out: Vec<String> = Vec::new();
    for (i, seg) in path.split('/').enumerate() {
        let after_repos = |back: usize| i >= back && path.split('/').nth(i - back) == Some("repos");
        let blank = if after_repos(1) {
            "{owner}"
        } else if after_repos(2) {
            "{repo}"
        } else if !seg.is_empty() && seg.chars().all(|c| c.is_ascii_digit()) {
            "{n}"
        } else if seg.len() == 40 && seg.chars().all(|c| c.is_ascii_hexdigit()) {
            "{sha}"
        } else {
            seg
        };
        out.push(blank.to_string());
    }
    format!("{method} {}", out.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rest_paths_become_templates() {
        let sha = "a".repeat(40);
        assert_eq!(
            rest_site(&Method::GET, "repos/acme/widgets/pulls/42"),
            "GET repos/{owner}/{repo}/pulls/{n}"
        );
        assert_eq!(
            rest_site(
                &Method::GET,
                &format!("/repos/acme/widgets/commits/{sha}/check-runs?per_page=100")
            ),
            "GET repos/{owner}/{repo}/commits/{sha}/check-runs"
        );
        assert_eq!(
            rest_site(&Method::GET, "notifications"),
            "GET notifications"
        );
    }

    #[test]
    fn snapshot_orders_by_points_and_windows_by_time() {
        let stats = CallStats::default();
        stats.record(1_000, "query a", Outcome::Ok, 26);
        stats.record(2_000, "GET b", Outcome::NotModified, 0);
        stats.record(900_000, "GET b", Outcome::Ok, 1);
        stats.record(900_000, "GET c", Outcome::Error, 0);

        let all = stats.snapshot(900_000, None);
        assert_eq!(all[0].site, "query a");
        assert_eq!(all[0].points, 26);
        let b = all.iter().find(|s| s.site == "GET b").unwrap();
        assert_eq!((b.requests, b.not_modified, b.points), (2, 1, 1));

        // Last 10 minutes at t=900_000 leaves the two recent ones.
        let recent = stats.snapshot(900_000, Some(600_000));
        assert!(recent.iter().all(|s| s.site != "query a"));
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].site, "GET b");
    }

    #[test]
    fn recent_events_are_capped() {
        let stats = CallStats::default();
        for i in 0..(RECENT_CAP as i64 + 10) {
            stats.record(i, "GET x", Outcome::Ok, 1);
        }
        let all = stats.snapshot(0, None);
        assert_eq!(all[0].requests, RECENT_CAP as u64 + 10);
        let inner = stats.inner.lock().unwrap();
        assert_eq!(inner.recent.len(), RECENT_CAP);
    }
}
