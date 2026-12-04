//! "Hide whitespace" (GitHub's `?w=1`): which changed lines of a diff git
//! no longer calls changed once it ignores whitespace (`diff -w`).
//!
//! The diff the review shows, groups and comments on stays the one it is;
//! this only marks lines in it. Hunk ids, line numbers and anchors are
//! untouched, so grouping and comments keep working with the toggle on.
//!
//! ```text
//! diff        ──▶ hunk h: -a  +a·  -b  +c      (lines 0..3)
//! diff -w     ──▶          -b  +c              (a / a· is context there)
//! whitespace  ──▶ { h: [0, 1] }                 h stays, 2 lines hidden
//! ```

use std::collections::{BTreeSet, HashMap};

use serde::{Deserialize, Serialize};

use crate::model::{FileDiff, HunkId, LineKind};

/// One hunk's whitespace-only changes: indexes into its `lines` of the
/// added / removed lines `diff -w` drops. A hunk whose every added and
/// removed line is listed has nothing left to show once whitespace is
/// hidden.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct WhitespaceHunk {
    pub hunk: HunkId,
    pub lines: Vec<u32>,
    /// Every changed line of the hunk is whitespace-only.
    pub whole: bool,
}

/// The whitespace-only lines of `diff`, given the same range diffed with
/// whitespace ignored. A changed line is whitespace-only when `ignoring`
/// doesn't change it too: its old line number isn't removed there, or its
/// new line number isn't added there. A file `ignoring` doesn't list (or
/// lists with no hunks) changed only whitespace.
pub fn whitespace_only(diff: &[FileDiff], ignoring: &[FileDiff]) -> Vec<WhitespaceHunk> {
    let by_path: HashMap<&str, &FileDiff> = ignoring.iter().map(|f| (f.path.as_str(), f)).collect();
    let mut out = Vec::new();
    for file in diff {
        let mut removed = BTreeSet::new();
        let mut added = BTreeSet::new();
        if let Some(w) = by_path.get(file.path.as_str()) {
            for l in w.hunks.iter().flat_map(|h| &h.lines) {
                match l.kind {
                    LineKind::Del => removed.extend(l.old_no),
                    LineKind::Add => added.extend(l.new_no),
                    LineKind::Ctx => {}
                }
            }
        }
        for h in &file.hunks {
            let mut changed = 0usize;
            let lines: Vec<u32> = h
                .lines
                .iter()
                .enumerate()
                .filter(|(_, l)| {
                    let kept = match l.kind {
                        LineKind::Ctx => return false,
                        LineKind::Del => l.old_no.is_some_and(|n| removed.contains(&n)),
                        LineKind::Add => l.new_no.is_some_and(|n| added.contains(&n)),
                    };
                    changed += 1;
                    !kept
                })
                .map(|(i, _)| i as u32)
                .collect();
            if !lines.is_empty() {
                out.push(WhitespaceHunk {
                    hunk: h.id.clone(),
                    whole: lines.len() == changed,
                    lines,
                });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{DiffLine, FileStatus, Hunk};

    fn line(kind: LineKind, old_no: Option<u32>, new_no: Option<u32>) -> DiffLine {
        DiffLine {
            kind,
            text: String::new(),
            old_no,
            new_no,
        }
    }

    fn file(path: &str, hunks: Vec<Hunk>) -> FileDiff {
        FileDiff {
            path: path.into(),
            old_path: None,
            status: FileStatus::Modified,
            similarity: None,
            old_mode: None,
            new_mode: None,
            flags: vec![],
            additions: 0,
            deletions: 0,
            hunks,
        }
    }

    fn hunk(id: &str, lines: Vec<DiffLine>) -> Hunk {
        Hunk {
            id: HunkId(id.into()),
            path: "a.rs".into(),
            old_start: 1,
            old_lines: 0,
            new_start: 1,
            new_lines: 0,
            header: String::new(),
            lines,
        }
    }

    use LineKind::{Add, Ctx, Del};

    #[test]
    fn marks_only_the_lines_diff_w_drops() {
        let diff = [file(
            "a.rs",
            vec![hunk(
                "h",
                vec![
                    line(Ctx, Some(1), Some(1)),
                    line(Del, Some(2), None),
                    line(Add, None, Some(2)),
                    line(Del, Some(3), None),
                    line(Add, None, Some(3)),
                ],
            )],
        )];
        // `-w`: line 2 is context, line 3 a real change.
        let ignoring = [file(
            "a.rs",
            vec![hunk(
                "w",
                vec![
                    line(Ctx, Some(2), Some(2)),
                    line(Del, Some(3), None),
                    line(Add, None, Some(3)),
                ],
            )],
        )];
        assert_eq!(
            whitespace_only(&diff, &ignoring),
            vec![WhitespaceHunk {
                hunk: HunkId("h".into()),
                lines: vec![1, 2],
                whole: false,
            }]
        );
    }

    #[test]
    fn a_file_diff_w_leaves_out_is_whitespace_only_throughout() {
        let diff = [
            file(
                "fmt.rs",
                vec![
                    hunk(
                        "a",
                        vec![line(Del, Some(4), None), line(Add, None, Some(4))],
                    ),
                    hunk(
                        "b",
                        vec![line(Add, None, Some(9)), line(Ctx, Some(9), Some(10))],
                    ),
                ],
            ),
            file("real.rs", vec![hunk("c", vec![line(Add, None, Some(1))])]),
        ];
        let ignoring = [file(
            "real.rs",
            vec![hunk("c", vec![line(Add, None, Some(1))])],
        )];
        let ws = whitespace_only(&diff, &ignoring);
        assert_eq!(ws.len(), 2);
        assert!(ws.iter().all(|h| h.whole));
        assert_eq!(ws[0].lines, vec![0, 1]);
        assert_eq!(ws[1].lines, vec![0]);
    }

    #[test]
    fn nothing_hidden_when_every_change_is_real() {
        let h = vec![hunk(
            "a",
            vec![line(Del, Some(1), None), line(Add, None, Some(1))],
        )];
        assert!(whitespace_only(&[file("a.rs", h.clone())], &[file("a.rs", h)]).is_empty());
    }
}
