//! GitHub API budget (plan "API budget"): an hour of a review session —
//! the app's own poller, the real `GithubAdapter` and a mock GitHub that
//! counts requests and rate-limit points per call site. The numbers are
//! printed (`cargo test -p theodore-runtime --test github_budget --
//! --nocapture`) and bounded, so a change that makes the session spend more
//! than it should fails here.
//!
//! The session (simulated clock, one step = 15 s):
//!
//! ```text
//!  min  0   open 5 PRs (one is a review: 60 files, 30 comments); inbox of 40
//!  min  0-10  PR 1: CI running (check runs change every minute)
//!  min  5-25  PR 3 (the one on screen): CI running (every 45 s)
//!  min 15   PR 3: a comment lands (the PR resource changes, same head)
//!  min 30   user looks at PR 1 for ten minutes, then back to PR 3
//!  min 50   PR 5 is merged
//! ```
//!
//! The mock charges what GitHub charges: a REST call 1 point (a 304 none), a
//! GraphQL query 1 point — except the review-threads page, 26 while it asks
//! `reactors(first: 1)` under 50 x 50 comments (measured with
//! `rateLimit { cost }`).

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use theodore_app::Core;
use theodore_app::testkit::fixtures;
use theodore_contract::OpenPrRequest;
use theodore_domain::PrId;
use theodore_host_github::GithubAdapter;
use theodore_host_http::StaticToken;
use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

const CORE: &str = include_str!("../../host-github/tests/fixtures/pr_core.json");
const STEP_MS: i64 = 15_000;
const HOUR_MS: i64 = 3_600_000;

fn sha(n: u64) -> String {
    format!("{n:0>40}")
}

#[derive(Default)]
struct World {
    /// Bumped when the PR resource changes (a comment, a merge).
    pull_gen: BTreeMap<u64, u32>,
    /// Bumped when a check run moves.
    runs_gen: BTreeMap<u64, u32>,
    running: BTreeMap<u64, bool>,
    merged: BTreeMap<u64, bool>,
}

#[derive(Default)]
struct Ledger {
    /// site → (requests, not modified, points)
    sites: BTreeMap<String, (u64, u64, u64)>,
}

struct Gh {
    world: Mutex<World>,
    ledger: Mutex<Ledger>,
    gql_used: AtomicU64,
    notified: AtomicU64,
    reset_epoch_s: u64,
}

impl Gh {
    fn charge(&self, site: &str, status: u16, points: u64) {
        let mut l = self.ledger.lock().unwrap();
        let e = l.sites.entry(site.to_string()).or_default();
        e.0 += 1;
        if status == 304 {
            e.1 += 1;
        }
        e.2 += points;
    }

    fn core_for(&self, n: u64) -> Value {
        let w = self.world.lock().unwrap();
        let mut v: Value = serde_json::from_str(CORE).unwrap();
        let pr = &mut v["data"]["repository"]["pullRequest"];
        pr["id"] = json!(format!("PR_node_{n}"));
        pr["url"] = json!(format!("https://github.com/acme/widgets/pull/{n}"));
        pr["headRefOid"] = json!(sha(n));
        pr["title"] = json!(format!("PR {n}"));
        pr["updatedAt"] = json!(format!(
            "2024-01-02T03:{:02}:05Z",
            w.pull_gen.get(&n).copied().unwrap_or(0) % 60
        ));
        if w.merged.get(&n).copied().unwrap_or(false) {
            pr["state"] = json!("MERGED");
        }
        let running = w.running.get(&n).copied().unwrap_or(false);
        pr["statusCheckRollup"] = checks(running);
        v
    }

    fn checks_only(&self, n: u64) -> Value {
        let running = self
            .world
            .lock()
            .unwrap()
            .running
            .get(&n)
            .copied()
            .unwrap_or(false);
        json!({"data": {"repository": {"pullRequest": {"statusCheckRollup": checks(running)}}}})
    }
}

fn checks(running: bool) -> Value {
    let mut v: Value = serde_json::from_str(CORE).unwrap();
    let mut roll = v["data"]["repository"]["pullRequest"]["statusCheckRollup"].take();
    if running {
        roll["state"] = json!("PENDING");
        roll["contexts"]["nodes"][0]["status"] = json!("IN_PROGRESS");
        roll["contexts"]["nodes"][0]["conclusion"] = Value::Null;
        roll["contexts"]["nodes"][0]["completedAt"] = Value::Null;
    }
    roll
}

fn files(count: usize) -> Value {
    let nodes: Vec<Value> = (0..count)
        .map(|i| json!({"path": format!("src/file{i}.rs"), "viewerViewedState": "UNVIEWED"}))
        .collect();
    json!({"data": {"repository": {"pullRequest": {"files": {
        "pageInfo": {"hasNextPage": false, "endCursor": null}, "nodes": nodes}}}}})
}

/// 15 threads x 2 comments = 30 comments.
fn threads() -> Value {
    let nodes: Vec<Value> = (0..15)
        .map(|t| {
            let comments: Vec<Value> = (0..2)
                .map(|c| {
                    json!({
                        "fullDatabaseId": 10_000 + t * 10 + c,
                        "body": format!("comment {t}.{c}"),
                        "createdAt": "2024-01-02T04:05:00Z",
                        "lastEditedAt": null,
                        "author": {"login": "bob", "avatarUrl": null, "name": "Bob"},
                        "reactionGroups": [
                            {"content": "THUMBS_UP", "viewerHasReacted": false,
                             "reactors": {"totalCount": 1}}
                        ]
                    })
                })
                .collect();
            json!({
                "id": format!("thread_{t}"), "isResolved": false, "isOutdated": false,
                "path": format!("src/file{t}.rs"), "line": 3, "startLine": null,
                "diffSide": "RIGHT", "startDiffSide": null,
                "comments": {"pageInfo": {"hasNextPage": false, "endCursor": null},
                             "nodes": comments}
            })
        })
        .collect();
    json!({"data": {"repository": {"pullRequest": {"reviewThreads": {
        "pageInfo": {"hasNextPage": false, "endCursor": null}, "nodes": nodes}}}}})
}

fn inbox(count: u64) -> Value {
    let nodes: Vec<Value> = (0..count)
        .map(|i| {
            json!({
                "__typename": "PullRequest", "number": 100 + i, "title": format!("Inbox {i}"),
                "url": format!("https://github.com/acme/widgets/pull/{}", 100 + i),
                "state": "OPEN", "isDraft": false, "additions": 1, "deletions": 1,
                "changedFiles": 1, "baseRefName": "main", "headRefName": format!("b{i}"),
                "headRefOid": sha(100 + i), "createdAt": "2024-01-01T00:00:00Z",
                "updatedAt": "2024-01-01T00:00:00Z", "reviewDecision": null,
                "mergeable": "MERGEABLE",
                "repository": {"name": "widgets", "owner": {"login": "acme"}},
                "author": {"login": "bob", "avatarUrl": null, "name": "Bob"},
                "latestReviews": {"nodes": []}, "statusCheckRollup": null
            })
        })
        .collect();
    json!({"data": {"search": {"issueCount": count,
        "pageInfo": {"hasNextPage": false, "endCursor": null}, "nodes": nodes}}})
}

/// The PR number a REST path or a GraphQL variables object is about.
fn pr_number(path: &str) -> Option<u64> {
    path.split('/').rev().find_map(|s| s.parse().ok())
}

struct Responder(Arc<Gh>);

impl Respond for Responder {
    fn respond(&self, req: &Request) -> ResponseTemplate {
        let gh = &self.0;
        let path = req.url.path().to_string();
        if req.method.as_str() == "POST" {
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            let query = body["query"].as_str().unwrap_or_default();
            let n = body["variables"]["number"].as_u64().unwrap_or(0);
            let (site, cost, data) = if query.contains("search(") {
                ("query search", 1, inbox(40))
            } else if query.contains("viewerViewedState") {
                ("query repository.files", 1, files(60))
            } else if query.contains("reviewThreads") {
                // 50 threads x 50 comments x `reactors(first: 1)` is 26
                // points; without the nested page it is one.
                let cost = if query.contains("reactors(first") {
                    26
                } else {
                    1
                };
                ("query repository.reviewThreads", cost, threads())
            } else if query.contains("statusCheckRollup") && !query.contains("reviewDecision") {
                ("query repository.statusCheckRollup", 1, gh.checks_only(n))
            } else if query.contains("statusCheckRollup") {
                ("query viewer (pull request)", 1, gh.core_for(n))
            } else {
                ("query other", 1, json!({"data": {}}))
            };
            let used = gh.gql_used.fetch_add(cost, Ordering::SeqCst) + cost;
            gh.charge(site, 200, cost);
            return ResponseTemplate::new(200)
                .insert_header("x-ratelimit-limit", "5000")
                .insert_header("x-ratelimit-remaining", (5000 - used.min(5000)).to_string())
                .insert_header("x-ratelimit-used", used.to_string())
                .insert_header("x-ratelimit-reset", gh.reset_epoch_s.to_string())
                .set_body_json(data);
        }

        let inm = req
            .headers
            .get("if-none-match")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        if path == "/notifications" {
            let first = gh.notified.fetch_add(1, Ordering::SeqCst) == 0;
            let status = if first { 200 } else { 304 };
            gh.charge("GET notifications", status, u64::from(first));
            return ResponseTemplate::new(status)
                .insert_header("x-poll-interval", "60")
                .insert_header("last-modified", "Mon, 01 Jan 2024 00:00:00 GMT")
                .set_body_json(json!([]));
        }
        let w = gh.world.lock().unwrap();
        let (site, n, etag) = if path.ends_with("/check-runs") {
            let n: u64 = path
                .split('/')
                .rev()
                .nth(1)
                .and_then(|h| h.parse().ok())
                .unwrap();
            (
                "GET repos/{owner}/{repo}/commits/{sha}/check-runs",
                n,
                format!("\"r{n}-{}\"", w.runs_gen.get(&n).copied().unwrap_or(0)),
            )
        } else if path.ends_with("/status") {
            let n: u64 = path
                .split('/')
                .rev()
                .nth(1)
                .and_then(|h| h.parse().ok())
                .unwrap();
            (
                "GET repos/{owner}/{repo}/commits/{sha}/status",
                n,
                format!("\"s{n}\""),
            )
        } else {
            let n = pr_number(&path).unwrap();
            (
                "GET repos/{owner}/{repo}/pulls/{n}",
                n,
                format!("\"p{n}-{}\"", w.pull_gen.get(&n).copied().unwrap_or(0)),
            )
        };
        drop(w);
        if inm.as_deref() == Some(etag.as_str()) {
            gh.charge(site, 304, 0);
            return ResponseTemplate::new(304);
        }
        gh.charge(site, 200, 1);
        let body = if site.ends_with("pulls/{n}") {
            json!({"head": {"sha": sha(n)}})
        } else if site.ends_with("check-runs") {
            json!({"check_runs": []})
        } else {
            json!({"statuses": []})
        };
        ResponseTemplate::new(200)
            .insert_header("etag", etag)
            .set_body_json(body)
    }
}

struct Totals {
    requests: u64,
    not_modified: u64,
    points: u64,
}

fn report(gh: &Gh) -> Totals {
    let l = gh.ledger.lock().unwrap();
    let mut rows: Vec<_> = l.sites.iter().collect();
    rows.sort_by_key(|(_, v)| std::cmp::Reverse(v.2));
    eprintln!(
        "\n{:<52} {:>9} {:>6} {:>7}",
        "call site (one session hour)", "requests", "304", "points"
    );
    let mut t = Totals {
        requests: 0,
        not_modified: 0,
        points: 0,
    };
    for (site, (r, nm, p)) in rows {
        eprintln!("{site:<52} {r:>9} {nm:>6} {p:>7}");
        t.requests += r;
        t.not_modified += nm;
        t.points += p;
    }
    eprintln!(
        "{:<52} {:>9} {:>6} {:>7}\n",
        "TOTAL", t.requests, t.not_modified, t.points
    );
    t
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_hour_of_review_stays_within_the_api_budget() {
    let server = MockServer::start().await;
    let f = fixtures();
    let gh = Arc::new(Gh {
        world: Mutex::new(World::default()),
        ledger: Mutex::new(Ledger::default()),
        gql_used: AtomicU64::new(0),
        notified: AtomicU64::new(0),
        reset_epoch_s: (1_000_000 + 2 * HOUR_MS as u64) / 1000,
    });
    Mock::given(wiremock::matchers::any())
        .respond_with(Responder(gh.clone()))
        .mount(&server)
        .await;

    let adapter = GithubAdapter::with_base_urls(
        url::Url::parse(&format!("{}/", server.uri())).unwrap(),
        url::Url::parse(&format!("{}/graphql", server.uri())).unwrap(),
        Arc::new(StaticToken(Some("t".into()))),
        f.clock.clone(),
    );
    let mut deps = f.deps();
    deps.host = Arc::new(adapter);
    let (core, _receivers) = Core::start(deps);

    let pr_id = |n: u64| PrId(format!("github:acme/widgets#{n}"));
    // Five PRs, opened one after the other; the user ends on PR 3.
    for n in 1..=5 {
        core.open_pr(OpenPrRequest {
            url: format!("https://github.com/acme/widgets/pull/{n}"),
        })
        .await
        .unwrap_or_else(|e| panic!("open PR {n}: {e}"));
    }
    {
        let mut w = gh.world.lock().unwrap();
        w.running.insert(1, true);
    }
    core.ensure_open(&pr_id(3)).await.unwrap();

    for step in 0..(HOUR_MS / STEP_MS) {
        let min = step * STEP_MS / 60_000;
        let sec = step * STEP_MS / 1000;
        {
            let mut w = gh.world.lock().unwrap();
            if min < 10 && sec % 60 == 0 {
                *w.runs_gen.entry(1).or_default() += 1;
            }
            if min == 10 && sec % 60 == 0 {
                w.running.insert(1, false);
                *w.runs_gen.entry(1).or_default() += 1;
            }
            if (5..25).contains(&min) {
                w.running.insert(3, true);
                if sec % 45 == 0 {
                    *w.runs_gen.entry(3).or_default() += 1;
                }
            }
            if min == 25 && sec % 60 == 0 {
                w.running.insert(3, false);
                *w.runs_gen.entry(3).or_default() += 1;
            }
            if sec == 15 * 60 {
                *w.pull_gen.entry(3).or_default() += 1;
            }
            if sec == 50 * 60 {
                w.merged.insert(5, true);
                *w.pull_gen.entry(5).or_default() += 1;
            }
        }
        if sec == 30 * 60 {
            core.ensure_open(&pr_id(1)).await.unwrap();
        }
        if sec == 40 * 60 {
            core.ensure_open(&pr_id(3)).await.unwrap();
        }
        f.clock.advance(STEP_MS);
        tokio::time::sleep(Duration::from_millis(45)).await;
    }

    let t = report(&gh);
    let threads_points = gh
        .ledger
        .lock()
        .unwrap()
        .sites
        .get("query repository.reviewThreads")
        .map(|s| s.2)
        .unwrap_or(0);

    // Before (same session, measured on the code this replaced): 3899
    // requests, 294 of them counted against the quota, 1569 points — 1326
    // of them the review-threads query, 51 times. After #351: 882 requests,
    // 140 points. Now (only the PR on screen is polled; the others wait for
    // the inbox and are refreshed when looked at): 582, 108.
    let pulls = gh
        .ledger
        .lock()
        .unwrap()
        .sites
        .get("GET repos/{owner}/{repo}/pulls/{n}")
        .map(|s| s.0)
        .unwrap_or(0);
    assert!(
        pulls <= 260,
        "{pulls} conditional PR fetches: one PR on screen is 240 an hour"
    );
    let counted = t.requests - t.not_modified;
    assert!(
        threads_points <= 20,
        "the review-threads query is cheap: {threads_points} points"
    );
    assert!(
        t.points <= 130,
        "an hour of review cost {} points",
        t.points
    );
    assert!(
        counted <= 130,
        "{counted} requests counted against the quota"
    );
    assert!(
        t.requests <= 700,
        "{} requests in an hour (was 3899, then 882)",
        t.requests
    );
    core.shutdown();
}
