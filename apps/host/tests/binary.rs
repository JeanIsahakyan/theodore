//! `theodore-host` itself, against fakes: an in-test HTTP server for the
//! cloud (state, cache, GitHub API), a local bare repo for origin. Boots,
//! stops on SIGTERM with its state saved, boots again from that state; its
//! log never shows a secret; a wrong env exits 2.

mod common;

use std::io::{BufRead as _, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

use common::*;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const BIN: &str = env!("CARGO_BIN_EXE_theodore-host");
const UP: Duration = Duration::from_secs(180);

fn git(cwd: &Path, args: &[&str]) {
    let ok = Command::new("git")
        .current_dir(cwd)
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
        ])
        .args(args)
        .output()
        .unwrap()
        .status
        .success();
    assert!(ok, "git {args:?}");
}

fn origin(root: &Path) -> String {
    let work = root.join("work");
    std::fs::create_dir_all(&work).unwrap();
    git(&work, &["init", "-q", "-b", "main"]);
    std::fs::write(work.join("README.md"), "hello\n").unwrap();
    git(&work, &["add", "."]);
    git(&work, &["commit", "-qm", "first"]);
    let bare = root.join("origin.git");
    git(
        root,
        &["clone", "-q", "--bare", "work", bare.to_str().unwrap()],
    );
    git(&bare, &["config", "uploadpack.allowFilter", "true"]);
    format!("file://{}", bare.display())
}

/// The PATH a test host gets: git's, and the basics; no agent CLI.
fn path_env() -> String {
    let git = Command::new("sh")
        .args(["-c", "command -v git"])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let dir = Path::new(&git)
        .parent()
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    format!("{dir}:/usr/bin:/bin:/usr/sbin:/sbin")
}

struct Running {
    child: Child,
    lines: mpsc::Receiver<String>,
    seen: Vec<String>,
}

impl Running {
    fn start(vars: &[(String, String)], home: &Path) -> Running {
        let mut child = Command::new(BIN)
            .env_clear()
            .envs(vars.iter().cloned())
            .env("PATH", path_env())
            .env("HOME", home)
            .env("THEODORE_LOG", "info")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let out = child.stdout.take().unwrap();
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    return;
                }
            }
        });
        Running {
            child,
            lines,
            seen: Vec::new(),
        }
    }

    /// Reads the log until a line has `needle`.
    fn wait_for(&mut self, needle: &str, within: Duration) {
        let deadline = std::time::Instant::now() + within;
        while std::time::Instant::now() < deadline {
            if let Ok(line) = self.lines.recv_timeout(Duration::from_millis(200)) {
                let hit = line.contains(needle);
                self.seen.push(line);
                if hit {
                    return;
                }
            }
            if let Ok(Some(status)) = self.child.try_wait() {
                panic!(
                    "exited {status} before {needle:?}:\n{}",
                    self.seen.join("\n")
                );
            }
        }
        panic!("no {needle:?} in time:\n{}", self.seen.join("\n"));
    }

    /// SIGTERM, then the exit code (and the rest of the log).
    fn term(&mut self) -> i32 {
        let pid = self.child.id().to_string();
        assert!(
            Command::new("kill")
                .args(["-TERM", &pid])
                .status()
                .unwrap()
                .success()
        );
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                while let Ok(l) = self.lines.recv_timeout(Duration::from_millis(500)) {
                    self.seen.push(l);
                }
                return status.code().unwrap_or(-1);
            }
            assert!(std::time::Instant::now() < deadline, "no exit within 60 s");
            if let Ok(l) = self.lines.recv_timeout(Duration::from_millis(100)) {
                self.seen.push(l);
            }
        }
    }

    fn assert_no_secret(&self, extra: &[String]) {
        let text = self.seen.join("\n");
        for s in secret_values().iter().chain(extra) {
            assert!(!text.contains(s.as_str()), "{s} leaked:\n{text}");
        }
        for line in &self.seen {
            serde_json::from_str::<serde_json::Value>(line)
                .unwrap_or_else(|_| panic!("not a JSON line: {line}"));
        }
    }

    /// The host's own env holds none of its secrets (it re-executed
    /// without them).
    fn assert_env_clean(&self) {
        let pid = self.child.id();
        #[cfg(target_os = "linux")]
        let env = std::fs::read(format!("/proc/{pid}/environ"))
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        #[cfg(not(target_os = "linux"))]
        let env = Command::new("ps")
            .args(["eww", "-o", "command=", "-p", &pid.to_string()])
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
            .unwrap_or_default();
        if !env.contains("THEODORE_SPACE=") {
            eprintln!("can't read the host's env here: skipped");
            return;
        }
        for key in [
            "THEODORE_SHARD_TOKEN",
            "THEODORE_DEVICE_SEED",
            "THEODORE_GIT_TOKEN",
        ] {
            assert!(!env.contains(&format!("{key}=")), "{key} still in the env");
        }
        assert!(!env.contains(GIT_TOKEN));
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

async fn cloud(state: Option<Vec<u8>>) -> MockServer {
    let server = MockServer::start().await;
    let get = match state {
        Some(b) => ResponseTemplate::new(200).set_body_bytes(b),
        None => ResponseTemplate::new(404),
    };
    Mock::given(method("GET"))
        .and(path(format!("/v1/cloud/state/{SPACE}")))
        .respond_with(get)
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path(format!("/v1/cloud/state/{SPACE}")))
        .respond_with(ResponseTemplate::new(204))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/cloud/cache/acme/widgets"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path("/v1/cloud/cache/acme/widgets"))
        .respond_with(ResponseTemplate::new(204))
        .mount(&server)
        .await;
    // Everything else (the fleet socket, GitHub's API): 404.
    server
}

async fn saved_state(server: &MockServer) -> Option<Vec<u8>> {
    server
        .received_requests()
        .await
        .unwrap()
        .into_iter()
        .rfind(|r| r.method.as_str() == "PUT" && r.url.path() == format!("/v1/cloud/state/{SPACE}"))
        .map(|r| r.body)
}

#[tokio::test(flavor = "multi_thread")]
async fn boots_stops_on_sigterm_with_its_state_saved_and_boots_again_from_it() {
    let root = tempfile::tempdir().unwrap();
    let remote = origin(root.path());
    let home = root.path().join("home");
    std::fs::create_dir_all(home.join(".claude/projects/p")).unwrap();
    std::fs::write(home.join(".claude/projects/p/s.jsonl"), "turn").unwrap();

    // First boot: no state, no cache.
    let server = cloud(None).await;
    let data = root.path().join("data1");
    let mut v = vars(&server.uri(), data.to_str().unwrap());
    v.push(("THEODORE_DEV_REPO".into(), remote.clone()));
    v.push((
        "THEODORE_DEV_GITHUB_API".into(),
        format!("{}/gh/", server.uri()),
    ));
    let mut host = Running::start(&v, &home);
    host.wait_for("the cloud host is up", UP);
    host.assert_env_clean();
    assert_eq!(host.term(), 0, "{}", host.seen.join("\n"));
    host.assert_no_secret(&[]);
    let state = saved_state(&server)
        .await
        .expect("the state saved on SIGTERM");
    assert!(data.join("repos/github/acme/widgets.git/HEAD").exists());

    // The next container: a fresh disk and home, the state from the cloud.
    let server = cloud(Some(state)).await;
    let data = root.path().join("data2");
    let home2 = root.path().join("home2");
    std::fs::create_dir_all(&home2).unwrap();
    let mut v = vars(&server.uri(), data.to_str().unwrap());
    v.push(("THEODORE_DEV_REPO".into(), remote));
    v.push((
        "THEODORE_DEV_GITHUB_API".into(),
        format!("{}/gh/", server.uri()),
    ));
    let mut host = Running::start(&v, &home2);
    host.wait_for("restored the state bundle", UP);
    host.wait_for("the cloud host is up", UP);
    // The store came back: the project the first boot added is there.
    assert_eq!(host.term(), 0, "{}", host.seen.join("\n"));
    host.assert_no_secret(&[]);
    assert_eq!(
        std::fs::read_to_string(home2.join(".claude/projects/p/s.jsonl")).unwrap(),
        "turn"
    );
    let db = rusqlite::Connection::open(data.join("theodore.db")).unwrap();
    let settings: String = db
        .query_row(
            "SELECT value FROM kv WHERE key = 'fleet.settings'",
            [],
            |r| r.get(0),
        )
        .unwrap_or_default();
    assert!(settings.contains("Theodore Cloud"), "{settings}");
}

#[test]
fn a_wrong_env_exits_2_naming_the_variable_not_the_value() {
    let root = tempfile::tempdir().unwrap();
    let v = with(
        &vars("https://api.theodore.cloud", root.path().to_str().unwrap()),
        "THEODORE_PROJECT",
        "gitlab:SECRETproject/x",
    );
    let out = Command::new(BIN)
        .env_clear()
        .envs(v)
        .env("PATH", path_env())
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("THEODORE_PROJECT"), "{text}");
    assert!(!text.contains("SECRETproject"), "{text}");
    for s in secret_values() {
        assert!(!text.contains(&s), "{s} leaked: {text}");
    }
}
