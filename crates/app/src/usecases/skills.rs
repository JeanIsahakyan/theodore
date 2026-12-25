//! `list_skills` (plan §8.4): skills from `~/.claude/skills`, the open PR's
//! own `.claude/skills`, and a few built-in review skills shipped as files
//! in `crates/app/skills/`. Claude discovers the first two on its own; the
//! built-ins and every other agent need the `SKILL.md` text inlined into
//! the prompt (`usecases::agents::skill_prompt`).

use std::path::Path;

use theodore_contract::{Ephemeral, Project, SaveSkillRequest, SkillBody, SkillInfo, ToastLevel};
use theodore_domain::{HostKind, PrId};

use crate::core::Core;
use crate::error::{AppError, AppResult};

struct Builtin {
    id: &'static str,
    content: &'static str,
}

const BUILTINS: &[Builtin] = &[
    Builtin {
        id: "bugs",
        content: include_str!("../../skills/bugs/SKILL.md"),
    },
    Builtin {
        id: "security",
        content: include_str!("../../skills/security/SKILL.md"),
    },
    Builtin {
        id: "tests",
        content: include_str!("../../skills/tests/SKILL.md"),
    },
];

/// Front matter `name`/`description` (`---\nname: ...\ndescription: ...\n---`).
/// Handles the YAML shapes skill files actually use: plain and quoted
/// scalars, and block scalars (`>`, `>-`, `|`, `|-`) whose text sits on the
/// indented lines below the key.
fn front_matter(text: &str) -> (Option<String>, Option<String>) {
    let mut name = None;
    let mut description = None;
    let mut lines = text.lines().peekable();
    if lines.next().map(str::trim_end) != Some("---") {
        return (name, description);
    }
    while let Some(line) = lines.next() {
        if line.trim_end() == "---" {
            break;
        }
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        if key.starts_with([' ', '\t']) {
            continue;
        }
        let value = value.trim();
        let value = if value.starts_with(['>', '|']) {
            let folded = value.starts_with('>');
            let mut parts = Vec::new();
            while let Some(next) = lines.peek() {
                let indented = next.starts_with([' ', '\t']) || next.trim().is_empty();
                if next.trim_end() == "---" || !indented {
                    break;
                }
                parts.push(next.trim());
                lines.next();
            }
            let sep = if folded { " " } else { "\n" };
            parts
                .into_iter()
                .filter(|p| !folded || !p.is_empty())
                .collect::<Vec<_>>()
                .join(sep)
                .trim()
                .to_string()
        } else {
            unquote(value).to_string()
        };
        match key.trim() {
            "name" => name = Some(value),
            "description" => description = Some(value),
            _ => {}
        }
    }
    (name, description)
}

fn unquote(v: &str) -> &str {
    for q in ['"', '\''] {
        if let Some(inner) = v.strip_prefix(q).and_then(|v| v.strip_suffix(q)) {
            return inner;
        }
    }
    v
}

fn skill_info(id: &str, content: &str, source: &str) -> SkillInfo {
    let (name, description) = front_matter(content);
    SkillInfo {
        id: id.to_string(),
        title: name.unwrap_or_else(|| id.to_string()),
        description: description.unwrap_or_default(),
        source: source.to_string(),
    }
}

/// Every `<root>/*/SKILL.md`.
fn skills_in_dir(root: &Path, source: &str) -> Vec<SkillInfo> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(root) else {
        return out;
    };
    for entry in entries.flatten() {
        let Some(id) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let path = entry.path().join("SKILL.md");
        if let Ok(content) = std::fs::read_to_string(&path) {
            out.push(skill_info(&id, &content, source));
        }
    }
    out
}

/// How a skills list names the repo a skill comes from.
fn repo_label(project: &Project) -> String {
    if project.repo.host == HostKind::Local {
        project.repo.name.clone()
    } else {
        project.repo.slug()
    }
}

pub(crate) fn builtin_content(id: &str) -> Option<&'static str> {
    BUILTINS.iter().find(|b| b.id == id).map(|b| b.content)
}

/// A skill id is one path component: letters, digits, `-`, `_`, `.`, not
/// starting with `.`. It is joined into filesystem paths, so anything else
/// (`/`, `..`) would escape the skills directory.
pub(crate) fn is_valid_skill_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && !id.starts_with('.')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn check_skill_id(id: &str) -> AppResult<()> {
    if is_valid_skill_id(id) {
        Ok(())
    } else {
        Err(AppError::Invalid(format!("invalid skill id {id:?}")))
    }
}

/// Loads a skill's full `SKILL.md` text, for inlining into a non-Claude
/// agent's prompt. Yours wins (`claude_home`), then the PR worktree's own
/// `.claude/skills`, then the built-in — so a forked built-in is the one
/// that runs.
pub(crate) fn resolve_skill_content(
    id: &str,
    worktree: &Path,
    claude_home: &Path,
    org: Option<&Path>,
) -> Option<String> {
    if let Some(name) = org_skill_name(id) {
        // Yours or the repo's of that name win; a built-in doesn't.
        return [
            claude_home.join(name),
            worktree.join(".claude/skills").join(name),
        ]
        .into_iter()
        .find_map(|d| std::fs::read_to_string(d.join("SKILL.md")).ok())
        .or_else(|| read_org_skill(org?, name));
    }
    if is_valid_skill_id(id) {
        if let Ok(s) = std::fs::read_to_string(claude_home.join(id).join("SKILL.md")) {
            return Some(s);
        }
        if let Ok(s) =
            std::fs::read_to_string(worktree.join(".claude/skills").join(id).join("SKILL.md"))
        {
            return Some(s);
        }
    }
    builtin_content(id).map(str::to_string)
}

/// A space's `SKILL.md` for `id`: yours (`claude_home`) first, then the
/// space worktree's own `.claude/skills`, then for `org:<name>` the team
/// org's (`org`: `<data>/team/<org>/skills`), which a local skill of the
/// same name overrides. No built-ins — they are review skills that report
/// through Theodore's review tools.
pub(crate) fn space_skill_content(
    id: &str,
    worktree: &Path,
    claude_home: &Path,
    org: Option<&Path>,
) -> Option<String> {
    if let Some(name) = org_skill_name(id) {
        return space_skill_content(name, worktree, claude_home, None)
            .or_else(|| read_org_skill(org?, name));
    }
    if !is_valid_skill_id(id) {
        return None;
    }
    std::fs::read_to_string(claude_home.join(id).join("SKILL.md"))
        .or_else(|_| {
            std::fs::read_to_string(worktree.join(".claude/skills").join(id).join("SKILL.md"))
        })
        .ok()
}

/// The prefix of an org skill's id: `org:<name>`.
pub(crate) const ORG_PREFIX: &str = "org:";

/// `org:<name>` ─▶ `<name>`, when it's a valid org skill name.
pub(crate) fn org_skill_name(id: &str) -> Option<&str> {
    id.strip_prefix(ORG_PREFIX)
        .filter(|n| crate::usecases::team::is_valid_skill_name(n))
}

fn read_org_skill(org: &Path, name: &str) -> Option<String> {
    std::fs::read_to_string(org.join(name).join("SKILL.md")).ok()
}

/// The team org's skills (`<org>/<name>/SKILL.md`) as `org:<name>`, except
/// those a skill already listed in `local` (same name) overrides.
fn org_skills(org: Option<&Path>, local: &[SkillInfo]) -> Vec<SkillInfo> {
    let Some(org) = org else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(org) else {
        return out;
    };
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if !crate::usecases::team::is_valid_skill_name(&name) || local.iter().any(|s| s.id == name)
        {
            continue;
        }
        if let Some(content) = read_org_skill(org, &name) {
            out.push(skill_info(&format!("{ORG_PREFIX}{name}"), &content, "org"));
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// `/<id> [task]` at the start of a space message → that turn's prompt
/// with the skill's `SKILL.md` inlined. `None` (send the text as typed)
/// when the text doesn't start with a valid id or `lookup` has no such
/// skill.
pub(crate) fn expand_skill(
    text: &str,
    lookup: impl FnOnce(&str) -> Option<String>,
) -> Option<String> {
    let body = text.trim().strip_prefix('/')?;
    let (id, rest) = match body.find(char::is_whitespace) {
        Some(i) => (&body[..i], body[i..].trim()),
        None => (body, ""),
    };
    if !is_valid_skill_id(id) && org_skill_name(id).is_none() {
        return None;
    }
    let content = lookup(id)?;
    let task = if rest.is_empty() {
        "Apply it to the work in this space.".to_string()
    } else {
        format!("Task: {rest}")
    };
    Some(format!(
        "Use the `{id}` skill. Its instructions (SKILL.md):\n\n{}\n\n{task}",
        content.trim_end()
    ))
}

impl Core {
    pub async fn list_skills(&self, pr: Option<PrId>) -> AppResult<Vec<SkillInfo>> {
        let mut out: Vec<SkillInfo> = BUILTINS
            .iter()
            .map(|b| skill_info(b.id, b.content, "built-in"))
            .collect();

        out.extend(skills_in_dir(&self.0.deps.claude_home, "~/.claude/skills"));

        if let Some(pr) = pr {
            let worktree = {
                let head = self.0.current_head.read().await.get(&pr).cloned();
                match head {
                    Some(head) => self
                        .0
                        .revisions
                        .read()
                        .await
                        .get(&(pr.clone(), head))
                        .map(|e| e.worktree_path.clone()),
                    None => None,
                }
            };
            if let (Some(worktree), Some(pr_ref)) = (worktree, self.pr_ref(&pr).await) {
                let source = format!("{} · .claude/skills", pr_ref.repo.slug());
                out.extend(skills_in_dir(&worktree.join(".claude/skills"), &source));
            }
        }

        let org = org_skills(self.team_org_skills_dir().as_deref(), &out);
        out.extend(org);

        // A built-in you or the repo forked is replaced by that copy.
        let forked: std::collections::HashSet<String> = out
            .iter()
            .filter(|s| s.source != "built-in")
            .map(|s| s.id.clone())
            .collect();
        out.retain(|s| s.source != "built-in" || !forked.contains(&s.id));
        Ok(out)
    }

    /// Skills a space's chat can run with `/<id>`: yours
    /// (`~/.claude/skills`) and the space worktree's `.claude/skills`. No
    /// built-ins. A repo skill sharing an id with yours is listed too, but
    /// `/<id>` runs yours (`space_skill_content`). A worktree that isn't
    /// there (yet) just has no repo skills.
    pub async fn space_skills(&self, space: &str) -> AppResult<Vec<SkillInfo>> {
        let space = self.space_row(space).await?;
        let project = self.space_project(&space).await?;
        let mut out = skills_in_dir(&self.0.deps.claude_home, "~/.claude/skills");
        let label = repo_label(&project);
        out.extend(skills_in_dir(
            &Path::new(&space.worktree).join(".claude/skills"),
            &format!("{label} · .claude/skills"),
        ));
        let org = org_skills(self.team_org_skills_dir().as_deref(), &out);
        out.extend(org);
        Ok(out)
    }

    /// What a new space of `project` would see (`space_skills`), before it
    /// has a worktree: yours and the repo's at its default branch, from the
    /// cache a space's worktree comes from. A cache not ready yet just has
    /// no repo skills.
    pub async fn project_skills(&self, project: &str) -> AppResult<Vec<SkillInfo>> {
        let project = self
            .project_row(project)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("project {project}")))?;
        let mut out = skills_in_dir(&self.0.deps.claude_home, "~/.claude/skills");
        if let Some(base) = &project.default_branch
            && let Ok(repo_path) = self.ensure_project_cache(&project).await
            && let Ok(rev) = self.0.deps.git.resolve_ref(&repo_path, base).await
        {
            let git = &self.0.deps.git;
            let source = format!("{} · .claude/skills", repo_label(&project));
            let ids = git
                .list_dir(&repo_path, &rev, ".claude/skills")
                .await
                .unwrap_or_default();
            for id in ids {
                let path = format!(".claude/skills/{id}/SKILL.md");
                if let Ok(Some(bytes)) = git.show(&repo_path, &rev, &path).await {
                    out.push(skill_info(&id, &String::from_utf8_lossy(&bytes), &source));
                }
            }
        }
        let org = org_skills(self.team_org_skills_dir().as_deref(), &out);
        out.extend(org);
        Ok(out)
    }

    /// `SKILL.md` text for `id`, in precedence order: `~/.claude/skills`,
    /// the open PR's own `.claude/skills`, then the built-in (read-only).
    pub async fn get_skill(&self, id: &str, pr: Option<PrId>) -> AppResult<SkillBody> {
        if let Some(name) = org_skill_name(id)
            && let Some(content) = self
                .team_org_skills_dir()
                .and_then(|dir| read_org_skill(&dir, name))
        {
            // Edited in Settings → Organization, not here.
            return Ok(SkillBody {
                info: skill_info(id, &content, "org"),
                body: content,
                editable: false,
            });
        }
        if !is_valid_skill_id(id) {
            return self.builtin_skill(id);
        }
        let path = self.0.deps.claude_home.join(id).join("SKILL.md");
        if let Ok(content) = tokio::fs::read_to_string(&path).await {
            return Ok(SkillBody {
                info: skill_info(id, &content, "~/.claude/skills"),
                body: content,
                editable: true,
            });
        }
        if let Some(pr) = pr {
            let worktree = self.worktree_of(&pr).await;
            let pr_ref = self.pr_ref(&pr).await;
            if let (Some(worktree), Some(pr_ref)) = (worktree, pr_ref) {
                let path = worktree.join(".claude/skills").join(id).join("SKILL.md");
                if let Ok(content) = tokio::fs::read_to_string(&path).await {
                    let source = format!("{} · .claude/skills", pr_ref.repo.slug());
                    return Ok(SkillBody {
                        info: skill_info(id, &content, &source),
                        body: content,
                        editable: true,
                    });
                }
            }
        }
        self.builtin_skill(id)
    }

    fn builtin_skill(&self, id: &str) -> AppResult<SkillBody> {
        let content =
            builtin_content(id).ok_or_else(|| AppError::NotFound(format!("skill {id}")))?;
        Ok(SkillBody {
            info: skill_info(id, content, "built-in"),
            body: content.to_string(),
            editable: false,
        })
    }

    /// Writes a user skill to `~/.claude/skills/<id>/SKILL.md`, or a repo
    /// skill into the PR worktree's own `.claude/skills/<id>/SKILL.md` —
    /// never committed or pushed; the toast makes that explicit since
    /// `SkillInfo` has no field for it.
    pub async fn save_skill(&self, req: SaveSkillRequest) -> AppResult<SkillInfo> {
        check_skill_id(&req.id)?;
        match req.scope.as_str() {
            "user" => {
                let dir = self.0.deps.claude_home.join(&req.id);
                tokio::fs::create_dir_all(&dir)
                    .await
                    .map_err(|e| AppError::Invalid(e.to_string()))?;
                tokio::fs::write(dir.join("SKILL.md"), &req.body)
                    .await
                    .map_err(|e| AppError::Invalid(e.to_string()))?;
                Ok(skill_info(&req.id, &req.body, "~/.claude/skills"))
            }
            "repo" => {
                let pr = req
                    .pr
                    .clone()
                    .ok_or_else(|| AppError::Invalid("a repo-scoped skill needs a pr".into()))?;
                let worktree = self
                    .worktree_of(&pr)
                    .await
                    .ok_or_else(|| AppError::Invalid("pr is not open".into()))?;
                let pr_ref = self
                    .pr_ref(&pr)
                    .await
                    .ok_or_else(|| AppError::NotFound(format!("pr {pr}")))?;
                let dir = worktree.join(".claude/skills").join(&req.id);
                tokio::fs::create_dir_all(&dir)
                    .await
                    .map_err(|e| AppError::Invalid(e.to_string()))?;
                tokio::fs::write(dir.join("SKILL.md"), &req.body)
                    .await
                    .map_err(|e| AppError::Invalid(e.to_string()))?;
                let source = format!("{} · .claude/skills", pr_ref.repo.slug());
                self.emit(Ephemeral::Toast {
                    level: ToastLevel::Info,
                    text: format!(
                        "saved to the {} worktree only — commit and push it yourself to share",
                        pr_ref.repo.slug()
                    ),
                });
                Ok(skill_info(&req.id, &req.body, &source))
            }
            other => Err(AppError::Invalid(format!("unknown skill scope {other}"))),
        }
    }
}

#[cfg(test)]
mod front_matter_tests {
    use super::front_matter;

    #[test]
    fn reads_plain_quoted_and_block_scalars() {
        let plain = "---\nname: bugs\ndescription: Find bugs\n---\nbody";
        assert_eq!(
            front_matter(plain),
            (Some("bugs".into()), Some("Find bugs".into()))
        );

        let quoted = "---\nname: 'x'\ndescription: \"Say: hi\"\n---\n";
        assert_eq!(
            front_matter(quoted),
            (Some("x".into()), Some("Say: hi".into()))
        );

        let folded = "---\nname: autopilot\ndescription: >-\n  Drives the review\n  end to end.\nmodel: opus\n---\n";
        assert_eq!(
            front_matter(folded),
            (
                Some("autopilot".into()),
                Some("Drives the review end to end.".into())
            )
        );

        let literal = "---\ndescription: |\n  line one\n  line two\n---\n";
        assert_eq!(front_matter(literal).1, Some("line one\nline two".into()));
    }
}

#[cfg(test)]
mod skill_id_tests {
    use super::is_valid_skill_id;

    #[test]
    fn rejects_path_escapes() {
        for bad in [
            "",
            "..",
            "../x",
            "a/b",
            "a\\b",
            ".hidden",
            "../../Library/LaunchAgents/x",
        ] {
            assert!(!is_valid_skill_id(bad), "{bad}");
        }
        for ok in ["bugs", "security-review", "my_skill.v2"] {
            assert!(is_valid_skill_id(ok), "{ok}");
        }
    }
}

#[cfg(test)]
mod expand_skill_tests {
    use super::{expand_skill, org_skills, resolve_skill_content, space_skill_content};

    fn lookup(id: &str) -> Option<String> {
        (id == "polish").then(|| "---\nname: polish\n---\nTighten the code.\n".to_string())
    }

    #[test]
    fn inlines_the_skill_with_the_task() {
        assert_eq!(
            expand_skill("/polish  the login form ", lookup).as_deref(),
            Some(
                "Use the `polish` skill. Its instructions (SKILL.md):\n\n\
                 ---\nname: polish\n---\nTighten the code.\n\n\
                 Task: the login form"
            )
        );
        assert!(
            expand_skill("/polish\nline two", lookup)
                .unwrap()
                .ends_with("\n\nTask: line two")
        );
    }

    #[test]
    fn without_a_task_it_applies_to_the_space() {
        assert!(
            expand_skill("/polish", lookup)
                .unwrap()
                .ends_with("Tighten the code.\n\nApply it to the work in this space.")
        );
        assert!(expand_skill("  /polish  ", lookup).is_some());
    }

    #[test]
    fn anything_else_is_sent_as_typed() {
        for text in [
            "/unknown do it",
            "/",
            "/ polish",
            "please /polish this",
            "polish",
            "/polishing",
            "/polish/x",
            "//polish",
        ] {
            assert_eq!(expand_skill(text, lookup), None, "{text:?}");
        }
    }

    #[test]
    fn invalid_ids_never_reach_the_lookup() {
        for text in ["/../polish x", "/.polish", "/a/b x", "/a\\b"] {
            let looked_up = std::cell::Cell::new(false);
            let probe = |_: &str| {
                looked_up.set(true);
                Some(String::new())
            };
            assert_eq!(expand_skill(text, probe), None, "{text:?}");
            assert!(!looked_up.get(), "{text:?}");
        }
    }

    #[test]
    fn yours_wins_over_the_repo_and_built_ins_are_not_offered() {
        let home = tempfile::tempdir().unwrap();
        let wt = tempfile::tempdir().unwrap();
        let put = |root: &std::path::Path, id: &str, body: &str| {
            std::fs::create_dir_all(root.join(id)).unwrap();
            std::fs::write(root.join(id).join("SKILL.md"), body).unwrap();
        };
        put(home.path(), "both", "mine");
        put(&wt.path().join(".claude/skills"), "both", "repo's");
        put(&wt.path().join(".claude/skills"), "repo-only", "repo's");
        let get = |id| space_skill_content(id, wt.path(), home.path(), None);
        assert_eq!(get("both").as_deref(), Some("mine"));
        assert_eq!(get("repo-only").as_deref(), Some("repo's"));
        assert_eq!(get("bugs"), None);
        assert_eq!(get("../x"), None);
    }

    #[test]
    fn org_skills_are_offered_as_org_name_and_a_local_one_wins() {
        let home = tempfile::tempdir().unwrap();
        let wt = tempfile::tempdir().unwrap();
        let org = tempfile::tempdir().unwrap();
        let put = |root: &std::path::Path, id: &str, body: &str| {
            std::fs::create_dir_all(root.join(id)).unwrap();
            std::fs::write(root.join(id).join("SKILL.md"), body).unwrap();
        };
        put(org.path(), "lint", "---\nname: org:lint\n---\norg's lint");
        put(org.path(), "deploy", "org's deploy");
        put(org.path(), "Bad_Name", "skipped");
        put(home.path(), "deploy", "my deploy");
        let get = |id: &str| space_skill_content(id, wt.path(), home.path(), Some(org.path()));
        assert_eq!(
            get("org:lint").as_deref(),
            Some("---\nname: org:lint\n---\norg's lint")
        );
        assert_eq!(get("org:deploy").as_deref(), Some("my deploy"));
        assert_eq!(get("org:nope"), None);
        assert_eq!(get("org:../x"), None);
        assert_eq!(
            space_skill_content("org:lint", wt.path(), home.path(), None),
            None
        );
        assert_eq!(
            resolve_skill_content("org:lint", wt.path(), home.path(), Some(org.path())).as_deref(),
            Some("---\nname: org:lint\n---\norg's lint")
        );
        let local = vec![super::skill_info("deploy", "x", "~/.claude/skills")];
        let ids: Vec<String> = org_skills(Some(org.path()), &local)
            .into_iter()
            .map(|s| s.id)
            .collect();
        assert_eq!(ids, ["org:lint"]);
        let expanded = expand_skill("/org:lint check it", get).unwrap();
        assert!(
            expanded.starts_with("Use the `org:lint` skill."),
            "{expanded}"
        );
    }
}
