//! `list_spaces` and the sub-space tree of `read_space` for another device
//! (docs/fleet.md "Any space on a computer"): every live top-level space
//! here, paged, in compact rows that always fit the reply.
//!
//! ```text
//! live = not archived, not done, not a mirror of another device's space
//!   top-level: no parent, or its parent isn't live ─▶ a row
//!   sub-space under a live parent ─▶ counted on its top-level row
//!                                    (sub_spaces {total, running, waiting});
//!                                    named in the parent's read_space tree
//! rows newest activity first (updated_at, then id)
//!   cursor "<updated_at>:<id>" of the last row sent ─▶ the rows after it
//!   a page: ≤ limit rows (default 100, ≤ 200), then ≤ REPLY_VALUE_MAX_BYTES
//!   rows left ─▶ next_cursor (+ truncated); none ─▶ the last page
//! ```

use std::collections::{HashMap, HashSet};

use serde_json::Value;
use theodore_contract::{Space, SpaceContext, SpaceStatus};
use theodore_fleet_protocol::{
    LIST_SPACES_PAGE, LIST_SPACES_PAGE_MAX, ListSpacesPage, ListedParent, ListedSpace,
    READ_SPACE_TREE_MAX, REPLY_VALUE_MAX_BYTES, SubSpaceCounts, codes,
};
use theodore_ports::OTHER_SPACE_NOTE;

use crate::core::Core;
use crate::usecases::fleet_host::Refusal;
use crate::usecases::space_children::{mode_word, status_word, title_of};

/// How deep a sub-space tree is walked.
const DEPTH_MAX: u32 = 10;

/// Not archived, not shipped or merged, this device's own.
fn live(s: &Space) -> bool {
    s.status != SpaceStatus::Archived && s.done_at.is_none() && s.remote.is_none()
}

fn waits(s: &Space) -> bool {
    matches!(status_word(s), "question" | "waiting")
}

fn row(s: &Space, fleet_space: Option<&String>) -> ListedSpace {
    ListedSpace {
        space: s.id.clone(),
        name: s.name.clone(),
        title: title_of(s),
        project: s.project.clone(),
        status: status_word(s).into(),
        mode: mode_word(s.mode).into(),
        updated_at: s.updated_at,
        waiting: waits(s),
        parent: None,
        sub_spaces: SubSpaceCounts::default(),
        fleet_space: fleet_space.cloned(),
    }
}

/// The live spaces, by id, and each one's live children (newest first).
struct Live<'a> {
    by_id: HashMap<&'a str, &'a Space>,
    children: HashMap<&'a str, Vec<&'a Space>>,
}

impl<'a> Live<'a> {
    fn of(all: &'a [Space]) -> Self {
        let by_id: HashMap<&str, &Space> = all
            .iter()
            .filter(|s| live(s))
            .map(|s| (s.id.as_str(), s))
            .collect();
        let mut children: HashMap<&str, Vec<&Space>> = HashMap::new();
        for s in all.iter().filter(|s| live(s)) {
            if let Some(p) = s
                .parent
                .as_ref()
                .filter(|p| by_id.contains_key(p.space.as_str()))
            {
                children.entry(p.space.as_str()).or_default().push(s);
            }
        }
        for kids in children.values_mut() {
            kids.sort_by(|a, b| order(a, b));
        }
        Self { by_id, children }
    }

    /// A row of its own: no live parent.
    fn top_level(&self, s: &Space) -> bool {
        s.parent
            .as_ref()
            .is_none_or(|p| !self.by_id.contains_key(p.space.as_str()))
    }

    /// `root`'s live sub-spaces, any depth, parents before children.
    fn tree(&self, root: &str) -> Vec<(&'a Space, &'a str, u32)> {
        let mut out = Vec::new();
        let mut seen = HashSet::from([root.to_string()]);
        self.walk(root, 1, &mut seen, &mut out);
        out
    }

    fn walk(
        &self,
        parent: &str,
        depth: u32,
        seen: &mut HashSet<String>,
        out: &mut Vec<(&'a Space, &'a str, u32)>,
    ) {
        if depth > DEPTH_MAX {
            return;
        }
        for s in self.children.get(parent).into_iter().flatten() {
            if !seen.insert(s.id.clone()) {
                continue;
            }
            let p = s.parent.as_ref().map_or("", |p| p.space.as_str());
            out.push((s, p, depth));
            self.walk(&s.id, depth + 1, seen, out);
        }
    }

    fn counts(&self, root: &str) -> SubSpaceCounts {
        let mut c = SubSpaceCounts::default();
        for (s, _, _) in self.tree(root) {
            c.total += 1;
            if matches!(status_word(s), "running" | "setting_up") {
                c.running += 1;
            }
            if waits(s) {
                c.waiting += 1;
            }
        }
        c
    }
}

/// Newest activity first; the id breaks ties, so a cursor is exact.
fn order(a: &Space, b: &Space) -> std::cmp::Ordering {
    b.updated_at
        .cmp(&a.updated_at)
        .then_with(|| a.id.cmp(&b.id))
}

fn cursor_of(r: &ListedSpace) -> String {
    format!("{}:{}", r.updated_at, r.space)
}

/// `(updated_at, id)` of a cursor; `None` when it isn't one.
fn parse_cursor(c: &str) -> Option<(i64, &str)> {
    let (at, id) = c.split_once(':')?;
    Some((at.parse().ok()?, id)).filter(|(_, id)| !id.is_empty())
}

/// `v`'s size as it sits in the signed reply (as `fit_reply` counts it).
fn reply_size(v: &impl serde::Serialize) -> usize {
    serde_json::to_string(v)
        .ok()
        .and_then(|t| serde_json::to_string(&t).ok())
        .map_or(usize::MAX, |t| t.len())
}

/// One `list_spaces` page of `all` (every space here, any order), after
/// `cursor`, at most `limit` rows and within [`REPLY_VALUE_MAX_BYTES`];
/// `fleet_ids`: the `rs_` id of each space hosted here for the fleet.
pub(crate) fn list_page(
    all: &[Space],
    project: Option<&str>,
    cursor: Option<&str>,
    limit: Option<u32>,
    fleet_ids: &HashMap<String, String>,
) -> Result<ListSpacesPage, Refusal> {
    let after = match cursor {
        Some(c) => Some(
            parse_cursor(c)
                .ok_or_else(|| (codes::INVALID, "not a list_spaces cursor".to_string()))?,
        ),
        None => None,
    };
    let limit = limit
        .unwrap_or(LIST_SPACES_PAGE)
        .clamp(1, LIST_SPACES_PAGE_MAX) as usize;
    let tree = Live::of(all);
    let mut tops: Vec<&Space> = tree
        .by_id
        .values()
        .copied()
        .filter(|s| tree.top_level(s))
        .filter(|s| project.is_none_or(|p| s.project == p))
        .filter(|s| {
            after.is_none_or(|(at, id)| {
                s.updated_at < at || (s.updated_at == at && s.id.as_str() > id)
            })
        })
        .collect();
    tops.sort_by(|a, b| order(a, b));
    let more = tops.len() > limit;
    let mut page = ListSpacesPage {
        note: OTHER_SPACE_NOTE.to_string(),
        spaces: tops
            .iter()
            .take(limit)
            .map(|s| ListedSpace {
                sub_spaces: tree.counts(&s.id),
                ..row(s, fleet_ids.get(&s.id))
            })
            .collect(),
        truncated: false,
        next_cursor: None,
    };
    let mut cut = more;
    // Room for the cursor and the flag the cut adds.
    let budget = REPLY_VALUE_MAX_BYTES - 256;
    while page.spaces.len() > 1 && reply_size(&page) > budget {
        page.spaces.pop();
        cut = true;
    }
    if cut {
        page.next_cursor = page.spaces.last().map(cursor_of);
        page.truncated = page.next_cursor.is_some();
    }
    Ok(page)
}

/// `root`'s live sub-spaces as a `read_space` value names them
/// (`sub_spaces`), parents first, at most [`READ_SPACE_TREE_MAX`].
pub(crate) fn sub_tree(
    all: &[Space],
    root: &str,
    fleet_ids: &HashMap<String, String>,
) -> Vec<ListedSpace> {
    let tree = Live::of(all);
    tree.tree(root)
        .into_iter()
        .take(READ_SPACE_TREE_MAX)
        .map(|(s, parent, depth)| ListedSpace {
            parent: Some(ListedParent {
                space: parent.to_string(),
                depth,
            }),
            ..row(s, fleet_ids.get(&s.id))
        })
        .collect()
}

impl Core {
    /// The `rs_` id of each space hosted here for the fleet, by local id.
    fn fleet_ids_by_local(&self) -> HashMap<String, String> {
        self.fleet()
            .hosted
            .iter()
            .map(|(rs, h)| (h.row.local_space.clone(), rs.clone()))
            .collect()
    }

    /// `list_spaces`: one page of this computer's live top-level spaces.
    pub(crate) async fn fleet_list_spaces(
        &self,
        project: Option<&str>,
        cursor: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Value, Refusal> {
        let all = self
            .list_spaces(None)
            .await
            .map_err(crate::usecases::fleet_host::app_refusal)?;
        let page = list_page(&all, project, cursor, limit, &self.fleet_ids_by_local())?;
        serde_json::to_value(page).map_err(|e| (codes::INTERNAL, e.to_string()))
    }

    /// `read_space`'s value with `space`'s live sub-space tree
    /// (`sub_spaces`, empty without any: a phone clears the one it read
    /// before; an older host sends no such key).
    pub(crate) async fn fleet_with_sub_tree(&self, space: &str, mut v: Value) -> Value {
        let Ok(all) = self.list_spaces(None).await else {
            return v;
        };
        let tree = sub_tree(&all, space, &self.fleet_ids_by_local());
        if let (Some(o), Ok(t)) = (v.as_object_mut(), serde_json::to_value(tree)) {
            o.insert("sub_spaces".into(), t);
        }
        v
    }
}

/// `read_space`'s value with the agent's context window (`context`:
/// `{used, window?, at}`, as the mirrored row carries it). Left out while
/// the agent reports none (Codex, Gemini, a space before its first turn),
/// and by an older host: a phone hides its ring then.
pub(crate) fn with_context(mut v: Value, context: Option<&SpaceContext>) -> Value {
    if let (Some(o), Some(c)) = (
        v.as_object_mut(),
        context.and_then(|c| serde_json::to_value(c).ok()),
    ) {
        o.insert("context".into(), c);
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    use theodore_contract::{SpaceMode, SpaceParent};

    fn space(id: &str, at: i64, parent: Option<&str>) -> Space {
        let mut s: Space = serde_json::from_value(serde_json::json!({
            "id": id,
            "project": "p1",
            "name": format!("name-{id}"),
            "goal": format!("{}\n{}", "a long goal ".repeat(4), "x".repeat(5000)),
            "status": "idle",
            "mode": "edit",
            "agent": "claude",
            "worktree": "/w",
            "branch": "b",
            "base": "main",
            "base_sha": "0000000000000000000000000000000000000000",
            "head_sha": "0000000000000000000000000000000000000000",
            "turns": 1,
            "created_at": at,
            "updated_at": at,
        }))
        .unwrap_or_else(|e| panic!("a space fixture: {e}"));
        s.mode = SpaceMode::Edit;
        s.parent = parent.map(|p| SpaceParent {
            space: p.into(),
            depth: 1,
        });
        s
    }

    /// 90 top-level spaces, each of the first 30 with two sub-spaces (one
    /// nested in the other): 150 live spaces, as a busy Mac has.
    fn busy() -> Vec<Space> {
        let mut all = Vec::new();
        for i in 0..90 {
            let id = format!("top{i:03}");
            all.push(space(&id, 1_000_000 - i, None));
            if i < 30 {
                let kid = format!("kid{i:03}");
                all.push(space(&kid, 2_000_000 - i, Some(&id)));
                all.push(space(&format!("sub{i:03}"), 10, Some(&kid)));
            }
        }
        all
    }

    fn pages(all: &[Space], limit: Option<u32>) -> Vec<ListSpacesPage> {
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let p = list_page(all, None, cursor.as_deref(), limit, &HashMap::new()).unwrap();
            assert!(reply_size(&p) <= REPLY_VALUE_MAX_BYTES);
            assert_eq!(p.truncated, p.next_cursor.is_some());
            cursor = p.next_cursor.clone();
            out.push(p);
            if cursor.is_none() {
                return out;
            }
            assert!(out.len() < 100, "paging never ends");
        }
    }

    #[test]
    fn every_live_top_level_space_is_listed_once_newest_first_with_its_sub_spaces_counted() {
        let mut all = busy();
        let mut gone = space("archived", 5_000_000, None);
        gone.status = SpaceStatus::Archived;
        all.push(gone);
        let mut done = space("done", 5_000_000, None);
        done.done_at = Some(1);
        all.push(done);
        let ps = pages(&all, Some(40));
        assert_eq!(ps.len(), 3);
        let rows: Vec<&ListedSpace> = ps.iter().flat_map(|p| &p.spaces).collect();
        let ids: Vec<&str> = rows.iter().map(|r| r.space.as_str()).collect();
        let want: Vec<String> = (0..90).map(|i| format!("top{i:03}")).collect();
        assert_eq!(ids, want, "every top-level one, once, newest first");
        // Sub-spaces aren't rows: counted on their top-level space.
        assert_eq!(rows[0].sub_spaces.total, 2);
        assert_eq!(rows[89].sub_spaces, SubSpaceCounts::default());
        // Compact: a title, no goal.
        let v = serde_json::to_value(rows[0]).unwrap();
        assert!(v.get("goal").is_none());
        assert_eq!(
            v["title"],
            "a long goal a long goal a long goal a long goal"
        );
        assert!(rows[89].parent.is_none());
        assert!(
            serde_json::to_value(rows[89])
                .unwrap()
                .get("sub_spaces")
                .is_none()
        );
    }

    #[test]
    fn a_page_defaults_to_100_rows_and_the_rest_follows_the_cursor() {
        let all = busy();
        let first = list_page(&all, None, None, None, &HashMap::new()).unwrap();
        assert_eq!(first.spaces.len(), 90);
        assert!(first.next_cursor.is_none() && !first.truncated);
        let ps = pages(&all, Some(1000));
        assert_eq!(ps.len(), 1, "the limit is capped, not refused");
        assert!(list_page(&all, None, Some("nope"), None, &HashMap::new()).is_err());
        // One space at a time: still every one.
        let one: usize = pages(&all, Some(1)).iter().map(|p| p.spaces.len()).sum();
        assert_eq!(one, 90);
    }

    #[test]
    fn a_page_too_big_for_the_reply_ends_early_with_a_cursor_never_dropping_rows() {
        // Long names and titles: 200 rows can't fit 128 KB.
        let all: Vec<Space> = (0..500)
            .map(|i| {
                let mut s = space(&format!("s{i:04}"), 10_000 - i, None);
                s.name = format!("{i}-{}", "n".repeat(600));
                s.title = Some("\"t\"".repeat(200));
                s
            })
            .collect();
        let ps = pages(&all, Some(200));
        assert!(ps[0].spaces.len() < 200, "cut by size");
        let ids: HashSet<String> = ps
            .iter()
            .flat_map(|p| p.spaces.iter().map(|r| r.space.clone()))
            .collect();
        assert_eq!(ids.len(), 500, "every row, on some page");
    }

    #[test]
    fn an_orphaned_sub_space_is_a_row_and_the_tree_names_parents_first() {
        let mut all = busy();
        // Its parent archived: nothing else would show it.
        let mut p = space("parent", 1, None);
        p.status = SpaceStatus::Archived;
        all.push(p);
        all.push(space("orphan", 2, Some("parent")));
        let ids: Vec<String> = pages(&all, None)
            .iter()
            .flat_map(|p| p.spaces.iter().map(|r| r.space.clone()))
            .collect();
        assert!(ids.contains(&"orphan".to_string()));

        let tree = sub_tree(&all, "top000", &HashMap::new());
        let named: Vec<(&str, &str, u32)> = tree
            .iter()
            .map(|r| {
                let p = r.parent.as_ref().unwrap();
                (r.space.as_str(), p.space.as_str(), p.depth)
            })
            .collect();
        assert_eq!(named, [("kid000", "top000", 1), ("sub000", "kid000", 2)]);
        assert!(sub_tree(&all, "top089", &HashMap::new()).is_empty());
    }

    #[test]
    fn read_space_carries_the_context_window_only_when_there_is_one() {
        let base = serde_json::json!({ "goal": "g" });
        assert_eq!(with_context(base.clone(), None), base);
        let c = SpaceContext {
            used: 158_000,
            window: Some(200_000),
            at: 7,
        };
        assert_eq!(
            with_context(base.clone(), Some(&c)),
            serde_json::json!({ "goal": "g", "context": { "used": 158_000, "window": 200_000, "at": 7 } })
        );
        let unknown = SpaceContext {
            used: 9,
            window: None,
            at: 1,
        };
        assert_eq!(
            with_context(base, Some(&unknown))["context"],
            serde_json::json!({ "used": 9, "window": null, "at": 1 })
        );
    }
}
