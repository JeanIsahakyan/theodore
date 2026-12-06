//! Preview groups: a first cut of the diff by file and relatedness, made
//! without the agent, shown the moment a grouping run starts (issue #162,
//! docs/grouping-eval.md "Time to the first group"). The agent's groups
//! replace them as they stream in; the final grouping never holds one.
//!
//! ```text
//! relatedness graph ─▶ communities of 2+ files ─▶ one preview each
//!                      single files ─────────────▶ one per area (top dir;
//!                                                  config/CI/docs together)
//! over the PR's size target ─▶ the smallest joins its most related
//!                              (else its neighbour) until it fits
//! ```

use std::collections::{BTreeMap, BTreeSet};

use theodore_domain::{Group, GroupId, GroupKind, HunkId, PREVIEW_GROUP_PREFIX, Revision};

use crate::coarsen;
use crate::graph::RelGraph;
use crate::prepass::PrePass;
use crate::target;

/// The preview groups of `rev`'s visible (not hidden) hunks, in the
/// order their first file appears in the diff. Empty when nothing is
/// visible.
pub(crate) fn preview_groups(rev: &Revision, prepass: &PrePass, graph: &RelGraph) -> Vec<Group> {
    let index: BTreeMap<&str, usize> = rev
        .files
        .iter()
        .enumerate()
        .map(|(i, f)| (f.path.as_str(), i))
        .collect();
    // Units of file paths: a community of 2+ files, or the lone files of
    // one area.
    let mut units: Vec<Vec<&str>> = Vec::new();
    let mut by_area: BTreeMap<String, usize> = BTreeMap::new();
    for community in graph.communities() {
        let files: Vec<&str> = community.iter().map(|&i| graph.files[i].as_str()).collect();
        if files.len() > 1 {
            units.push(files);
            continue;
        }
        let Some(&path) = files.first() else { continue };
        let area = coarsen::merge_area(path);
        match by_area.get(&area) {
            Some(&u) => units[u].push(path),
            None => {
                by_area.insert(area, units.len());
                units.push(vec![path]);
            }
        }
    }
    let first = |u: &[&str]| u.iter().filter_map(|p| index.get(p)).min().copied();
    units.sort_by_key(|u| first(u));

    let mut groups: Vec<Group> = units
        .into_iter()
        .filter_map(|mut files| {
            files.sort_by_key(|p| index.get(p).copied());
            let wanted: BTreeSet<&str> = files.iter().copied().collect();
            let hunks: Vec<HunkId> = rev
                .files
                .iter()
                .filter(|f| wanted.contains(f.path.as_str()) && !prepass.is_hidden(&f.path))
                .flat_map(|f| f.hunks.iter().map(|h| h.id.clone()))
                .collect();
            (!hunks.is_empty()).then(|| group(&files, hunks, prepass))
        })
        .collect();

    let visible: usize = groups.iter().map(|g| g.hunks.len()).sum();
    let (_, max) = target::target_group_count(visible);
    while groups.len() > max.max(1) {
        let Some(victim) = (0..groups.len()).min_by_key(|&i| (groups[i].hunks.len(), i)) else {
            break;
        };
        let absorbed = groups.remove(victim);
        let into = (0..groups.len())
            .map(|i| (i, coarsen::relatedness(graph, &absorbed, &groups[i])))
            .filter(|(_, w)| *w > 0.0)
            .max_by(|a, b| {
                a.1.total_cmp(&b.1)
                    .then_with(|| b.0.abs_diff(victim).cmp(&a.0.abs_diff(victim)))
            })
            .map(|(i, _)| i)
            .unwrap_or(victim.saturating_sub(1).min(groups.len() - 1));
        let target = &mut groups[into];
        target.hunks.extend(absorbed.hunks);
        if absorbed.kind == GroupKind::Normal {
            target.kind = GroupKind::Normal;
        }
        target.title = merged_title(&target.title, &absorbed.title);
    }
    // Hunks back in diff order inside each group, ids by final position.
    let order: BTreeMap<&HunkId, usize> =
        rev.hunks().enumerate().map(|(i, h)| (&h.id, i)).collect();
    for (i, g) in groups.iter_mut().enumerate() {
        g.hunks.sort_by_key(|h| order.get(h).copied());
        g.id = GroupId(format!("{PREVIEW_GROUP_PREFIX}{}", i + 1));
    }
    groups
}

const WHY: &str = "A first cut by file while the agent groups the change: \
                   its groups replace this one as they arrive.";

fn group(files: &[&str], hunks: Vec<HunkId>, prepass: &PrePass) -> Group {
    let kind = if hunks.iter().all(|h| prepass.skim.contains_key(h)) {
        GroupKind::Skim
    } else {
        GroupKind::Normal
    };
    Group {
        id: GroupId(PREVIEW_GROUP_PREFIX.to_string()),
        title: title(files),
        why: WHY.into(),
        kind,
        risk: None,
        check: vec![],
        hunks,
        outliers: vec![],
    }
}

/// The files' shared directory (or the one file), and how many files.
fn title(files: &[&str]) -> String {
    match files {
        [one] => (*one).to_string(),
        _ => {
            let dir = common_dir(files);
            let place = if dir.is_empty() {
                "Across the repository".to_string()
            } else {
                format!("{dir}/")
            };
            format!("{place} · {} files", files.len())
        }
    }
}

/// The longest directory every path is under (`""`: none).
fn common_dir(files: &[&str]) -> String {
    let mut parts: Option<Vec<&str>> = None;
    for f in files {
        let dirs: Vec<&str> = f.split('/').collect();
        let dirs = &dirs[..dirs.len().saturating_sub(1)];
        parts = Some(match parts {
            None => dirs.to_vec(),
            Some(p) => p
                .iter()
                .zip(dirs)
                .take_while(|(a, b)| a == b)
                .map(|(a, _)| *a)
                .collect(),
        });
    }
    parts.unwrap_or_default().join("/")
}

fn merged_title(a: &str, b: &str) -> String {
    const MORE: &str = " and more";
    if a.ends_with(MORE) || a == b {
        a.to_string()
    } else {
        format!("{a}{MORE}")
    }
}

#[cfg(test)]
mod tests {
    use theodore_domain::grouping::RepoContext;
    use theodore_domain::{DiffLine, FileDiff, FileStatus, Hunk, LineKind, Sha};

    use super::*;
    use crate::prepass;

    fn hunk(path: &str, text: &str) -> Hunk {
        let lines = vec![DiffLine {
            kind: LineKind::Add,
            text: text.into(),
            old_no: None,
            new_no: Some(1),
        }];
        Hunk {
            id: theodore_domain::interdiff::hunk_id(path, &lines),
            path: path.into(),
            old_start: 1,
            old_lines: 0,
            new_start: 1,
            new_lines: 1,
            header: String::new(),
            lines,
        }
    }

    fn file(path: &str, hunks: usize) -> FileDiff {
        FileDiff {
            path: path.into(),
            old_path: None,
            status: FileStatus::Modified,
            similarity: None,
            old_mode: None,
            new_mode: None,
            flags: vec![],
            additions: hunks as u32,
            deletions: 0,
            hunks: (0..hunks)
                .map(|i| hunk(path, &format!("line {i} of {path}")))
                .collect(),
        }
    }

    fn rev(files: Vec<FileDiff>) -> Revision {
        Revision {
            base: Sha::new("b"),
            head: Sha::new("h"),
            files,
        }
    }

    fn previews(rev: &Revision) -> Vec<Group> {
        let pre = prepass::run(rev);
        let graph = RelGraph::build(rev, &pre, &RepoContext::default());
        preview_groups(rev, &pre, &graph)
    }

    #[test]
    fn previews_cover_every_visible_hunk_once_in_diff_order() {
        let r = rev(vec![
            file("src/a.rs", 2),
            file("docs/guide.md", 1),
            file("src/b.rs", 1),
            file("Cargo.lock", 3),
        ]);
        let groups = previews(&r);
        let shown: Vec<&HunkId> = groups.iter().flat_map(|g| &g.hunks).collect();
        let visible: Vec<&HunkId> = r
            .files
            .iter()
            .filter(|f| f.path != "Cargo.lock")
            .flat_map(|f| f.hunks.iter().map(|h| &h.id))
            .collect();
        let mut sorted = shown.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), shown.len(), "a hunk in two previews");
        assert_eq!(shown.len(), visible.len(), "{groups:#?}");
        assert!(groups.iter().all(Group::is_preview));
        // One area per lone file: `src/` together, `docs/` apart.
        let src = groups.iter().find(|g| g.title.starts_with("src/")).unwrap();
        assert_eq!(src.hunks.len(), 3);
        assert_eq!(src.title, "src/ · 2 files");
        assert_eq!(groups[0].id.0, "preview:1");
    }

    #[test]
    fn previews_stay_within_the_pr_size_target() {
        // 30 top-level dirs, one file each: 30 areas, over the target.
        let files: Vec<FileDiff> = (0..30).map(|i| file(&format!("d{i}/f.rs"), 2)).collect();
        let r = rev(files);
        let groups = previews(&r);
        let (_, max) = target::target_group_count(60);
        assert!(groups.len() <= max, "{} > {max}", groups.len());
        assert_eq!(groups.iter().map(|g| g.hunks.len()).sum::<usize>(), 60);
        assert!(groups.iter().any(|g| g.title.ends_with(" and more")));
    }

    #[test]
    fn an_all_hidden_diff_has_no_preview() {
        assert!(previews(&rev(vec![file("Cargo.lock", 2)])).is_empty());
        assert!(previews(&rev(vec![])).is_empty());
    }

    #[test]
    fn common_dir_is_the_shared_directory() {
        assert_eq!(common_dir(&["a/b/c.rs", "a/b/d/e.rs"]), "a/b");
        assert_eq!(common_dir(&["a/x.rs", "b/y.rs"]), "");
        assert_eq!(
            title(&["README.md", "x.rs"]),
            "Across the repository · 2 files"
        );
    }
}
