//! What a PR chat question carries besides its text (issue #309): the PR's
//! title and description, the diff lines it is about (a line, a shift-click
//! range, a hunk) and the group it was asked from. Before this the agent got
//! the typed text alone — the anchor was only a chip on the stored message —
//! so "what does this do?" reached it with no idea what "this" was.
//!
//! ```text
//! AskRequest { question, about, also, group }
//!      │
//!      ├─ about ─▶ selection(): the anchored lines of the revision's diff,
//!      │  + also   in diff order, across hunks, both sides (`-`/`+`/` `).
//!      │           Several ranges share one budget of MAX_SELECTION_LINES;
//!      │           a gap between hunks (collapsed in the UI) is not in the
//!      │           diff, so a range over it has a `@@` header there
//!      ├─ group ─▶ its title, why and files
//!      └─ PR    ─▶ title + description (capped)
//!                  │
//!                  ▼
//!          ask_prompt(): context block, then the question
//! ```

use std::path::Path;

use theodore_domain::{Anchor, DiffLine, Grouping, Hunk, LineKind, Revision, Side};

use crate::core::Core;

/// Lines of a selection sent in full; the rest is cut with a note (the
/// agent can still read the file through its tools).
const MAX_SELECTION_LINES: usize = 400;
/// The description is context, not the subject: capped.
const MAX_BODY_CHARS: usize = 4000;

/// The diff lines an anchor covers, rendered as a unified-diff excerpt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Selection {
    pub path: String,
    /// `L12` or `L12-L20`, per side: `old L3-new L5` when the range starts
    /// on the old side and ends on the new one.
    pub range: String,
    /// `new`, `old` or `old→new`.
    pub side: &'static str,
    /// Unified-diff lines (`+`, `-`, ` ` prefixes; `@@` between hunks).
    pub diff: String,
    /// Lines cut past `MAX_SELECTION_LINES`.
    pub cut: usize,
}

/// Everything besides the question that goes into the prompt.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AskContext {
    pub title: Option<String>,
    pub body: Option<String>,
    /// One per attached range, in the order attached.
    pub selections: Vec<Selection>,
    /// The anchors whose lines weren't found in the diff (outside every
    /// hunk, or a revision no longer loaded): still named, so the agent
    /// can open the file.
    pub locations: Vec<String>,
    pub group: Option<String>,
}

fn side_name(s: Side) -> &'static str {
    match s {
        Side::Old => "old",
        Side::New => "new",
    }
}

fn line_no(l: &DiffLine, side: Side) -> Option<u32> {
    match side {
        Side::Old => l.old_no,
        Side::New => l.new_no,
    }
}

fn prefix(k: LineKind) -> char {
    match k {
        LineKind::Add => '+',
        LineKind::Del => '-',
        LineKind::Ctx => ' ',
    }
}

/// `L3-L9`, or `old L3 to new L5` for a range starting on the other side.
fn range_label(a: &Anchor) -> String {
    let start_side = a.start_side.unwrap_or(a.side);
    match a.start_line {
        Some(s) if start_side != a.side => {
            format!(
                "{} L{s} to {} L{}",
                side_name(start_side),
                side_name(a.side),
                a.line
            )
        }
        Some(s) if s != a.line => format!("L{}-L{}", s.min(a.line), s.max(a.line)),
        _ => format!("L{}", a.line),
    }
}

fn side_label(a: &Anchor) -> &'static str {
    if a.start_side.unwrap_or(a.side) == a.side {
        side_name(a.side)
    } else {
        "old→new"
    }
}

/// `path:L3-L9 (new side)`, for an anchor whose lines weren't found.
pub fn anchor_label(a: &Anchor) -> String {
    format!("{}:{} ({} side)", a.path, range_label(a), side_label(a))
}

/// The lines of `rev` that `a` covers, in diff order. A range may start on
/// one side and end on the other, and may span hunks: everything between
/// its two ends in the file's diff is in it, with a `@@` header where a new
/// hunk starts. `None` when either end isn't a line of the diff.
#[cfg(test)]
pub fn selection(rev: &Revision, a: &Anchor) -> Option<Selection> {
    selection_capped(rev, a, MAX_SELECTION_LINES)
}

fn selection_capped(rev: &Revision, a: &Anchor, max: usize) -> Option<Selection> {
    let file = rev.files.iter().find(|f| f.path == a.path)?;
    let flat: Vec<(usize, &DiffLine)> = file
        .hunks
        .iter()
        .enumerate()
        .flat_map(|(h, hunk)| hunk.lines.iter().map(move |l| (h, l)))
        .collect();
    let start_side = a.start_side.unwrap_or(a.side);
    let start_no = a.start_line.unwrap_or(a.line);
    let find = |side: Side, n: u32| flat.iter().position(|(_, l)| line_no(l, side) == Some(n));
    let i = find(start_side, start_no)?;
    let j = find(a.side, a.line)?;
    let (from, to) = (i.min(j), i.max(j));

    let mut out = String::new();
    let mut last_hunk = None;
    let total = to - from + 1;
    for (h, l) in flat[from..=to].iter().take(max) {
        if last_hunk.is_some_and(|p| p != *h) {
            out.push_str(&hunk_header(&file.hunks[*h]));
            out.push('\n');
        }
        last_hunk = Some(*h);
        out.push(prefix(l.kind));
        out.push_str(&l.text);
        out.push('\n');
    }
    Some(Selection {
        path: a.path.clone(),
        range: range_label(a),
        side: side_label(a),
        diff: out.trim_end_matches('\n').to_string(),
        cut: total.saturating_sub(max),
    })
}

fn hunk_header(h: &Hunk) -> String {
    let mut s = format!(
        "@@ -{},{} +{},{} @@",
        h.old_start, h.old_lines, h.new_start, h.new_lines
    );
    if !h.header.is_empty() {
        s.push(' ');
        s.push_str(&h.header);
    }
    s
}

/// A group's title, why and files, for a question asked from it.
pub fn group_context(rev: &Revision, grouping: &Grouping, id: &str) -> Option<String> {
    let g = grouping.groups.iter().find(|g| g.id.0 == id)?;
    let mut files: Vec<&str> = Vec::new();
    for hid in &g.hunks {
        if let Some(h) = rev.hunks().find(|h| &h.id == hid)
            && !files.contains(&h.path.as_str())
        {
            files.push(&h.path);
        }
    }
    let mut s = format!("\"{}\"", g.title);
    if !g.why.is_empty() {
        s.push_str(&format!(" — {}", g.why));
    }
    if !files.is_empty() {
        s.push_str(&format!(
            "\nIts files: {}. Read its hunks with the `get_group` tool (group id `{id}`).",
            files.join(", ")
        ));
    }
    Some(s)
}

fn fence_for(text: &str) -> String {
    // A fence longer than any backtick run inside, so code with ``` in it
    // can't end the block early.
    let mut longest = 0;
    let mut run = 0;
    for c in text.chars() {
        if c == '`' {
            run += 1;
            longest = longest.max(run);
        } else {
            run = 0;
        }
    }
    "`".repeat((longest + 1).max(3))
}

fn cap(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push_str("\n… (cut)");
    out
}

/// The prompt the agent gets: the context block, then the question. With
/// no context at all, the question unchanged.
pub fn ask_prompt(question: &str, ctx: &AskContext) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(t) = ctx.title.as_deref().filter(|t| !t.trim().is_empty()) {
        parts.push(format!("Pull request: {t}"));
    }
    if let Some(b) = ctx.body.as_deref().map(str::trim).filter(|b| !b.is_empty()) {
        parts.push(format!(
            "Description:\n{}",
            cap(b, MAX_BODY_CHARS)
                .lines()
                .map(|l| format!("> {l}"))
                .collect::<Vec<_>>()
                .join("\n")
        ));
    }
    if let Some(g) = &ctx.group {
        parts.push(format!("Asked about the group {g}"));
    }
    for s in &ctx.selections {
        let fence = fence_for(&s.diff);
        let mut block = format!(
            "The question is about these lines the user selected in the diff — \
             {}:{} ({} side):\n{fence}diff\n{}\n{fence}",
            s.path, s.range, s.side, s.diff
        );
        if s.cut > 0 {
            block.push_str(&format!(
                "\n({} more selected lines cut; read the file for the rest.)",
                s.cut
            ));
        }
        parts.push(block);
    }
    for loc in &ctx.locations {
        parts.push(format!(
            "The question is about {loc} (outside the diff's hunks; read the file there)."
        ));
    }
    if parts.is_empty() {
        return question.to_string();
    }
    parts.push(format!("Question:\n{question}"));
    parts.join("\n\n")
}

impl Core {
    /// The context of a chat question on `pr`: what `ask_prompt` puts
    /// before it. Best effort — a PR whose detail or revision isn't loaded
    /// still gets the question, with whatever was found.
    pub(crate) async fn ask_context(
        &self,
        pr: &theodore_domain::PrId,
        about: &[Anchor],
        group: Option<&str>,
    ) -> AskContext {
        let mut ctx = AskContext::default();
        let snap = self.snapshot(pr).await.ok();
        if let Some(s) = &snap {
            ctx.title = Some(s.detail.summary.title.clone());
            ctx.body = Some(s.detail.body.clone());
        }
        // All the ranges share one budget of lines; one that finds the
        // budget spent is named, not quoted.
        let mut budget = MAX_SELECTION_LINES;
        for a in about {
            // The revision the anchor was made on, else the current one.
            let rev = self
                .0
                .revisions
                .read()
                .await
                .get(&(pr.clone(), a.rev.clone()))
                .map(|e| e.revision.clone())
                .or_else(|| snap.as_ref().map(|s| s.revision.clone()));
            let found = rev
                .as_deref()
                .and_then(|r| selection_capped(r, a, budget))
                .or_else(|| {
                    snap.as_ref()
                        .and_then(|s| file_selection(&s.worktree, a, budget))
                });
            match found {
                Some(sel) => {
                    budget = budget.saturating_sub(sel.diff.lines().count());
                    ctx.selections.push(sel);
                }
                None => ctx.locations.push(anchor_label(a)),
            }
        }
        if let (Some(id), Some(s)) = (group, &snap)
            && let Some(g) = &s.grouping
        {
            ctx.group = group_context(&s.revision, g, id);
        }
        ctx
    }
}

/// New-side lines outside the diff's hunks (an expanded gap): read from
/// the head checkout. Old-side lines outside the diff aren't on disk.
fn file_selection(worktree: &Path, a: &Anchor, max: usize) -> Option<Selection> {
    if a.side != Side::New || a.start_side.is_some_and(|s| s != Side::New) {
        return None;
    }
    // Repo-relative paths only: never read outside the checkout.
    let rel = Path::new(&a.path);
    if rel.is_absolute()
        || rel
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return None;
    }
    let text = std::fs::read_to_string(worktree.join(rel)).ok()?;
    let lines: Vec<&str> = text.lines().collect();
    let start = a.start_line.unwrap_or(a.line).min(a.line).max(1) as usize;
    let end = a.start_line.unwrap_or(a.line).max(a.line) as usize;
    if start > lines.len() {
        return None;
    }
    let end = end.min(lines.len());
    let total = end - start + 1;
    let diff = lines[start - 1..end]
        .iter()
        .take(max)
        .map(|l| format!(" {l}"))
        .collect::<Vec<_>>()
        .join("\n");
    Some(Selection {
        path: a.path.clone(),
        range: range_label(a),
        side: "new",
        diff,
        cut: total.saturating_sub(max),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use theodore_domain::{FileDiff, FileStatus, HunkId, Sha};

    fn line(kind: LineKind, text: &str, old: Option<u32>, new: Option<u32>) -> DiffLine {
        DiffLine {
            kind,
            text: text.into(),
            old_no: old,
            new_no: new,
        }
    }

    /// One file, two hunks:
    /// ```text
    /// @@ -1,3 +1,3 @@         @@ -20,2 +20,3 @@ fn tail
    ///   1  1  a                20 20  x
    ///   2     -b               21     -y
    ///      2  +B                  21  +Y
    ///   3  3  c                   22  +Z
    /// ```
    fn rev() -> Revision {
        let h0 = Hunk {
            id: HunkId("h0".into()),
            path: "src/lib.rs".into(),
            old_start: 1,
            old_lines: 3,
            new_start: 1,
            new_lines: 3,
            header: String::new(),
            lines: vec![
                line(LineKind::Ctx, "a", Some(1), Some(1)),
                line(LineKind::Del, "b", Some(2), None),
                line(LineKind::Add, "B", None, Some(2)),
                line(LineKind::Ctx, "c", Some(3), Some(3)),
            ],
        };
        let h1 = Hunk {
            id: HunkId("h1".into()),
            path: "src/lib.rs".into(),
            old_start: 20,
            old_lines: 2,
            new_start: 20,
            new_lines: 3,
            header: "fn tail".into(),
            lines: vec![
                line(LineKind::Ctx, "x", Some(20), Some(20)),
                line(LineKind::Del, "y", Some(21), None),
                line(LineKind::Add, "Y", None, Some(21)),
                line(LineKind::Add, "Z", None, Some(22)),
            ],
        };
        Revision {
            base: Sha("b".into()),
            head: Sha("h".into()),
            files: vec![FileDiff {
                path: "src/lib.rs".into(),
                old_path: None,
                status: FileStatus::Modified,
                similarity: None,
                old_mode: None,
                new_mode: None,
                flags: vec![],
                additions: 3,
                deletions: 2,
                hunks: vec![h0, h1],
            }],
        }
    }

    fn anchor(side: Side, line: u32, start: Option<(Side, u32)>) -> Anchor {
        Anchor {
            rev: Sha("h".into()),
            path: "src/lib.rs".into(),
            side,
            line,
            start_line: start.map(|s| s.1),
            start_side: start.map(|s| s.0),
        }
    }

    #[test]
    fn one_new_line() {
        let s = selection(&rev(), &anchor(Side::New, 2, None)).unwrap();
        assert_eq!(s.diff, "+B");
        assert_eq!(s.range, "L2");
        assert_eq!(s.side, "new");
    }

    #[test]
    fn one_old_line() {
        let s = selection(&rev(), &anchor(Side::Old, 21, None)).unwrap();
        assert_eq!(s.diff, "-y");
        assert_eq!(s.side, "old");
    }

    #[test]
    fn a_range_keeps_deleted_lines_between_its_ends() {
        let s = selection(&rev(), &anchor(Side::New, 3, Some((Side::New, 1)))).unwrap();
        assert_eq!(s.diff, " a\n-b\n+B\n c");
        assert_eq!(s.range, "L1-L3");
    }

    #[test]
    fn a_range_from_the_old_side_to_the_new() {
        let s = selection(&rev(), &anchor(Side::New, 2, Some((Side::Old, 2)))).unwrap();
        assert_eq!(s.diff, "-b\n+B");
        assert_eq!(s.side, "old→new");
    }

    #[test]
    fn a_range_across_hunks_gets_a_header_between() {
        let s = selection(&rev(), &anchor(Side::New, 21, Some((Side::New, 3)))).unwrap();
        assert_eq!(s.diff, " c\n@@ -20,2 +20,3 @@ fn tail\n x\n-y\n+Y");
    }

    #[test]
    fn a_range_picked_bottom_up_is_the_same_range() {
        let up = selection(&rev(), &anchor(Side::New, 1, Some((Side::New, 3)))).unwrap();
        assert_eq!(up.diff, " a\n-b\n+B\n c");
    }

    #[test]
    fn a_line_outside_the_diff_is_no_selection() {
        assert!(selection(&rev(), &anchor(Side::New, 10, None)).is_none());
        let mut other = anchor(Side::New, 2, None);
        other.path = "other.rs".into();
        assert!(selection(&rev(), &other).is_none());
    }

    #[test]
    fn the_prompt_has_the_pr_the_lines_and_the_question() {
        let ctx = AskContext {
            title: Some("Add tail".into()),
            body: Some("Adds Z.\nAlso renames y.".into()),
            selections: selection(&rev(), &anchor(Side::New, 22, Some((Side::New, 21))))
                .into_iter()
                .collect(),
            ..Default::default()
        };
        let p = ask_prompt("why Z?", &ctx);
        assert!(p.contains("Pull request: Add tail"), "{p}");
        assert!(p.contains("> Adds Z.\n> Also renames y."), "{p}");
        assert!(p.contains("src/lib.rs:L21-L22 (new side)"), "{p}");
        assert!(p.contains("```diff\n+Y\n+Z\n```"), "{p}");
        assert!(p.ends_with("Question:\nwhy Z?"), "{p}");
    }

    #[test]
    fn no_context_leaves_the_question_alone() {
        assert_eq!(ask_prompt("hi", &AskContext::default()), "hi");
    }

    #[test]
    fn code_with_a_fence_gets_a_longer_one() {
        let ctx = AskContext {
            selections: vec![Selection {
                path: "a.md".into(),
                range: "L1".into(),
                side: "new",
                diff: "+```rust".into(),
                cut: 0,
            }],
            ..Default::default()
        };
        assert!(ask_prompt("q", &ctx).contains("````diff\n+```rust\n````"));
    }

    #[test]
    fn a_long_selection_is_cut_with_a_note() {
        let mut r = rev();
        let lines = (1..=500)
            .map(|n| line(LineKind::Add, &format!("l{n}"), None, Some(n)))
            .collect::<Vec<_>>();
        r.files[0].hunks = vec![Hunk {
            lines,
            ..r.files[0].hunks[0].clone()
        }];
        let s = selection(&r, &anchor(Side::New, 500, Some((Side::New, 1)))).unwrap();
        assert_eq!(s.cut, 100);
        assert_eq!(s.diff.lines().count(), MAX_SELECTION_LINES);
        let p = ask_prompt(
            "q",
            &AskContext {
                selections: vec![s],
                ..Default::default()
            },
        );
        assert!(p.contains("100 more selected lines cut"));
    }

    #[test]
    fn lines_outside_the_hunks_come_from_the_checkout() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/lib.rs"), "one\ntwo\nthree\nfour\n").unwrap();
        let s = file_selection(
            dir.path(),
            &anchor(Side::New, 3, Some((Side::New, 2))),
            MAX_SELECTION_LINES,
        )
        .unwrap();
        assert_eq!(s.diff, " two\n three");
        let mut escape = anchor(Side::New, 1, None);
        escape.path = "../etc/passwd".into();
        assert!(file_selection(dir.path(), &escape, MAX_SELECTION_LINES).is_none());
        assert!(
            file_selection(dir.path(), &anchor(Side::Old, 1, None), MAX_SELECTION_LINES).is_none()
        );
    }

    #[test]
    fn a_long_description_is_capped() {
        let detail_body = "x".repeat(MAX_BODY_CHARS + 50);
        let p = ask_prompt(
            "q",
            &AskContext {
                body: Some(detail_body),
                ..Default::default()
            },
        );
        assert!(p.contains("… (cut)"));
        assert!(p.len() < MAX_BODY_CHARS + 200);
    }

    #[test]
    fn several_ranges_are_all_in_the_prompt() {
        let r = rev();
        let ctx = AskContext {
            selections: vec![
                selection(&r, &anchor(Side::New, 3, Some((Side::New, 1)))).unwrap(),
                selection(&r, &anchor(Side::New, 22, Some((Side::New, 21)))).unwrap(),
            ],
            ..Default::default()
        };
        let p = ask_prompt("q", &ctx);
        assert!(p.contains("src/lib.rs:L1-L3 (new side)"), "{p}");
        assert!(p.contains("```diff\n a\n-b\n+B\n c\n```"), "{p}");
        assert!(p.contains("src/lib.rs:L21-L22 (new side)"), "{p}");
        assert!(p.contains("```diff\n+Y\n+Z\n```"), "{p}");
    }

    #[test]
    fn a_smaller_budget_cuts_a_range_earlier() {
        let s = selection_capped(&rev(), &anchor(Side::New, 3, Some((Side::New, 1))), 2).unwrap();
        assert_eq!(s.diff, " a\n-b");
        assert_eq!(s.cut, 2);
    }
}
