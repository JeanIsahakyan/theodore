//! "Hide whitespace" on real git: `ignore_whitespace` is `diff -w`, and
//! the whitespace-only lines it yields map back onto the normal diff's own
//! hunks and line numbers.

use std::path::Path;
mod support;
use std::sync::Arc;

use tempfile::TempDir;
use theodore_domain::whitespace::whitespace_only;
use theodore_domain::{LineKind, RepoRef, Sha};
use theodore_git::GitCli;
use theodore_ports::{CredentialSource, DiffOptions, GitPort};

struct NoAuth;
impl CredentialSource for NoAuth {
    fn token_for(&self, _repo: &RepoRef) -> Option<String> {
        None
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = support::git_cmd(dir)
        .args(args)
        .output()
        .expect("git installed");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn commit(work: &Path, msg: &str) -> Sha {
    git(work, &["add", "-A"]);
    git(work, &["-c", "commit.gpgsign=false", "commit", "-qm", msg]);
    Sha::new(git(work, &["rev-parse", "HEAD"]))
}

const IGNORE_WS: DiffOptions = DiffOptions {
    context: 3,
    find_renames: true,
    max_file_lines: 5_000,
    ignore_whitespace: true,
};

#[tokio::test]
async fn diff_w_drops_whitespace_only_hunks_and_keeps_line_numbers() {
    let tmp = TempDir::new().unwrap();
    let work = tmp.path();
    git(work, &["init", "-q", "-b", "main"]);
    git(work, &["config", "user.email", "a@b.com"]);
    git(work, &["config", "user.name", "test"]);
    let cli = GitCli::new(work.join(".root"), Arc::new(NoAuth));

    let body: String = (1..=30).map(|i| format!("line {i}\n")).collect();
    std::fs::write(work.join("a.txt"), &body).unwrap();
    std::fs::write(work.join("fmt.txt"), "fn x() {\n  y();\n}\n").unwrap();
    let before = commit(work, "1");

    // a.txt: line 3 re-indented (whitespace only, its own hunk), line 25 a
    // real edit far below. fmt.txt: only re-indented.
    let edited = body
        .replace("line 3\n", "    line 3\n")
        .replace("line 25\n", "line twenty-five\n");
    std::fs::write(work.join("a.txt"), edited).unwrap();
    std::fs::write(work.join("fmt.txt"), "fn x() {\n    y();\n}\n").unwrap();
    let after = commit(work, "2");

    let diff = cli
        .diff(work, &before, &after, &DiffOptions::default())
        .await
        .unwrap();
    let ignoring = cli.diff(work, &before, &after, &IGNORE_WS).await.unwrap();

    // `-w` itself: the re-indent hunk and the re-indented file have no hunks.
    let a = diff.files.iter().find(|f| f.path == "a.txt").unwrap();
    assert_eq!(a.hunks.len(), 2);
    let a_w = ignoring.files.iter().find(|f| f.path == "a.txt").unwrap();
    assert_eq!(a_w.hunks.len(), 1, "{a_w:?}");
    assert!(
        ignoring
            .files
            .iter()
            .find(|f| f.path == "fmt.txt")
            .is_none_or(|f| f.hunks.is_empty())
    );
    // The real edit keeps its line numbers under `-w`.
    let changed = |h: &theodore_domain::Hunk| -> Vec<(LineKind, Option<u32>, Option<u32>)> {
        h.lines
            .iter()
            .filter(|l| l.kind != LineKind::Ctx)
            .map(|l| (l.kind, l.old_no, l.new_no))
            .collect()
    };
    assert_eq!(changed(&a_w.hunks[0]), changed(&a.hunks[1]));
    assert_eq!(
        changed(&a.hunks[1]),
        vec![
            (LineKind::Del, Some(25), None),
            (LineKind::Add, None, Some(25))
        ]
    );

    // Mapped back: the re-indent hunk and fmt.txt's hunk are whitespace
    // only, whole; the real edit's hunk isn't listed.
    let ws = whitespace_only(&diff.files, &ignoring.files);
    let fmt = diff.files.iter().find(|f| f.path == "fmt.txt").unwrap();
    let mut whole: Vec<_> = ws.iter().filter(|h| h.whole).map(|h| &h.hunk).collect();
    whole.sort();
    let mut expected = vec![&a.hunks[0].id, &fmt.hunks[0].id];
    expected.sort();
    assert_eq!(whole, expected);
    assert!(ws.iter().all(|h| h.hunk != a.hunks[1].id));
    let reindent = ws.iter().find(|h| h.hunk == a.hunks[0].id).unwrap();
    let kinds: Vec<_> = reindent
        .lines
        .iter()
        .map(|&i| a.hunks[0].lines[i as usize].kind)
        .collect();
    assert_eq!(kinds, vec![LineKind::Del, LineKind::Add]);
}
