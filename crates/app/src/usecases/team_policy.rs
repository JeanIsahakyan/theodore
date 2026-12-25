//! The org's policy (docs/team.md "Policies", docs/spaces.md "Org
//! policy"): which agents, models, modes and efforts a member's spaces may
//! use. Checked in the core at a space's start and at every turn's start,
//! whoever starts it (this computer, a phone through the fleet, a parent
//! space, the headless cloud host).
//!
//! ```text
//! start / turn ─▶ cached policy of the active team org?
//!                   none ─▶ run (nothing enforced)
//!                   some ─▶ check(agent, model, mode, effort)
//!                             ok ─▶ (where = cloud: also the cloud's check,
//!                                    which knows cloud hours) ─▶ run
//!                             blocked ─▶ refused: the space's error says
//!                                        `message`, code team.policy_blocked,
//!                                        audit `policy_blocked`
//! ```
//!
//! A running turn is never stopped by a policy change; the next one is
//! checked. Offline, the cached policy applies.

use theodore_contract::{SpaceMode, TeamBlocked, TeamPolicy, TeamPolicyRule};
use theodore_domain::AgentId;
use theodore_domain::team::{AuditKind, AuditWhere, POLICY_BLOCKED_CODE};

use crate::core::Core;
use crate::error::{AppError, AppResult};

/// Low to high; an effort not listed can't be compared.
pub const EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
pub const MODES: &[&str] = &["ask", "plan", "edit", "run"];

/// An effort outside low…max (`ultracode`, Codex's `minimal`) has no rank:
/// any cap refuses it, as the cloud and the phone do.
fn effort_rank(e: &str) -> Option<usize> {
    EFFORTS.iter().position(|x| *x == e)
}

/// Family aliases: each allows every id it is a whole dash-separated part of.
pub const MODEL_ALIASES: &[&str] = &["opus", "sonnet", "haiku", "fable"];

fn agent_label(a: &str) -> String {
    match a {
        "claude" => "Claude".into(),
        "codex" => "Codex".into(),
        "gemini" => "Gemini".into(),
        other => other.to_string(),
    }
}

fn mode_label(m: &str) -> String {
    let mut c = m.chars();
    match c.next() {
        Some(f) => f.to_uppercase().chain(c).collect(),
        None => String::new(),
    }
}

/// "A", "A and B", "A, B and C".
fn and_list(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

/// Whether `pattern` allows `model`: an exact id allows only itself; a
/// family alias (`MODEL_ALIASES`) allows every id it is a whole
/// dash-separated part of (`opus` ─▶ `claude-opus-4-1`, not `opusx`).
/// Matches the cloud's and the phone's check.
pub fn model_allowed(pattern: &str, model: &str) -> bool {
    let (p, m) = (pattern.trim(), model.trim());
    if p.is_empty() {
        return false;
    }
    if p.eq_ignore_ascii_case(m) {
        return true;
    }
    MODEL_ALIASES.iter().any(|a| a.eq_ignore_ascii_case(p))
        && m.split('-').any(|part| part.eq_ignore_ascii_case(p))
}

fn blocked(rule: TeamPolicyRule, message: String, allowed: Option<Vec<String>>) -> TeamBlocked {
    TeamBlocked {
        code: POLICY_BLOCKED_CODE.into(),
        rule,
        message,
        allowed,
    }
}

/// Pure: whether `policy` allows a run of `agent` on `model` in `mode` at
/// `effort`. `org` names the org in the message. `model: None` (the
/// agent's own default, unknown here) passes only when models aren't
/// limited; `effort: None` always passes. Cloud hours are the cloud's to
/// count (`GET /v1/team/policy/check`), not checked here.
pub fn check(
    org: &str,
    policy: &TeamPolicy,
    agent: &str,
    model: Option<&str>,
    mode: &str,
    effort: Option<&str>,
) -> Result<(), TeamBlocked> {
    if let Some(agents) = &policy.agents
        && !agents.iter().any(|a| a.eq_ignore_ascii_case(agent))
    {
        let labels: Vec<String> = agents.iter().map(|a| agent_label(a)).collect();
        let message = if labels.is_empty() {
            format!("{org} allows no agents.")
        } else {
            format!("{org} allows only {}.", and_list(&labels))
        };
        return Err(blocked(
            TeamPolicyRule::Agent,
            message,
            Some(agents.clone()),
        ));
    }
    if let Some(models) = &policy.models {
        let ok = model.is_some_and(|m| models.iter().any(|p| model_allowed(p, m)));
        if !ok {
            let list = and_list(models);
            let message = match model {
                _ if models.is_empty() => format!("{org} allows no models."),
                Some(m) => format!("{org} doesn't allow the model {m}: it allows {list}."),
                None => format!("{org} allows only the models {list}: pick one."),
            };
            return Err(blocked(
                TeamPolicyRule::Model,
                message,
                Some(models.clone()),
            ));
        }
    }
    if let Some(modes) = &policy.modes
        && !modes.iter().any(|m| m.eq_ignore_ascii_case(mode))
    {
        let labels: Vec<String> = modes.iter().map(|m| mode_label(m)).collect();
        let message = if labels.is_empty() {
            format!("{org} allows no modes.")
        } else {
            format!("{org} allows only {} mode.", and_list(&labels))
        };
        return Err(blocked(TeamPolicyRule::Mode, message, Some(modes.clone())));
    }
    if let (Some(max), Some(effort)) = (policy.max_effort.as_deref(), effort)
        && let Some(cap) = effort_rank(max)
    {
        let within = effort_rank(effort).is_some_and(|r| r <= cap);
        if !within {
            let allowed: Vec<String> = EFFORTS
                .iter()
                .filter(|e| effort_rank(e).is_some_and(|r| r <= cap))
                .map(|e| e.to_string())
                .collect();
            return Err(blocked(
                TeamPolicyRule::Effort,
                format!("{org} allows effort up to {max}."),
                Some(allowed),
            ));
        }
    }
    Ok(())
}

/// What an admin may save: known effort, non-negative hours.
pub fn validate(policy: &TeamPolicy) -> Result<(), String> {
    if let Some(e) = &policy.max_effort
        && !EFFORTS.contains(&e.as_str())
    {
        return Err(format!(
            "max effort {e:?} isn't one of {}",
            EFFORTS.join(", ")
        ));
    }
    if let Some(modes) = &policy.modes
        && let Some(m) = modes.iter().find(|m| !MODES.contains(&m.as_str()))
    {
        return Err(format!("{m:?} isn't a mode"));
    }
    let hours = policy.cloud_hours_per_member.into_iter().chain(
        policy
            .member_overrides
            .values()
            .filter_map(|o| o.cloud_hours),
    );
    for h in hours {
        if !h.is_finite() || h < 0.0 {
            return Err("cloud hours can't be negative".into());
        }
    }
    Ok(())
}

pub(crate) fn mode_str(m: SpaceMode) -> &'static str {
    match m {
        SpaceMode::Ask => "ask",
        SpaceMode::Plan => "plan",
        SpaceMode::Edit => "edit",
        SpaceMode::Run => "run",
    }
}

/// A run about to start, as the policy and the audit see it.
pub(crate) struct PolicyRun<'a> {
    pub space_id: &'a str,
    pub space_title: Option<String>,
    pub project: Option<String>,
    pub agent: AgentId,
    pub model: Option<&'a str>,
    pub mode: SpaceMode,
    pub effort: Option<&'a str>,
}

impl Core {
    /// Refuses `run` when the active team org's cached policy doesn't allow
    /// it (`check`); a headless host also asks the cloud, which knows cloud
    /// hours. A refusal is recorded as an audit `policy_blocked` event.
    pub(crate) async fn team_enforce(&self, run: PolicyRun<'_>) -> AppResult<()> {
        let Some((state, org_name)) = self.team_active_state() else {
            return Ok(());
        };
        let org = org_name.unwrap_or_else(|| "Your organization".into());
        let mode = mode_str(run.mode);
        let mut result = check(
            &org,
            &state.policy,
            run.agent.as_str(),
            run.model,
            mode,
            run.effort,
        );
        if result.is_ok()
            && self.team_where() == AuditWhere::Cloud
            && let Some(ctx) = self.team_ctx(false).await
        {
            let asked = self
                .0
                .deps
                .team
                .policy_check(
                    &ctx.auth,
                    &theodore_ports::PolicyCheck {
                        agent: run.agent.as_str(),
                        model: run.model,
                        mode,
                        effort: run.effort,
                        where_: AuditWhere::Cloud,
                    },
                )
                .await;
            // Unreachable: the local check stands.
            if let Ok(Err(b)) = asked {
                result = Err(b);
            }
        }
        let Err(b) = result else {
            return Ok(());
        };
        tracing::info!(
            error.code = POLICY_BLOCKED_CODE,
            rule = ?b.rule,
            agent = run.agent.as_str(),
            "the org's policy refused a run"
        );
        self.team_audit_record(crate::usecases::team_audit::Recorded {
            kind: AuditKind::PolicyBlocked,
            space_id: run.space_id.to_string(),
            space_title: run.space_title,
            project: run.project,
            agent: Some(run.agent.as_str().to_string()),
            model: run.model.map(str::to_string),
            mode: Some(mode.to_string()),
            effort: run.effort.map(str::to_string),
            pr_url: None,
            tools: None,
        })
        .await;
        Err(AppError::PolicyBlocked(b))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use theodore_contract::TeamMemberOverride;

    fn open() -> TeamPolicy {
        TeamPolicy::default()
    }

    fn strs(v: &[&str]) -> Option<Vec<String>> {
        Some(v.iter().map(|s| s.to_string()).collect())
    }

    fn rule(r: Result<(), TeamBlocked>) -> Option<TeamPolicyRule> {
        r.err().map(|b| b.rule)
    }

    #[test]
    fn no_limits_allow_everything() {
        for agent in ["claude", "codex", "gemini"] {
            for mode in MODES {
                for effort in EFFORTS
                    .iter()
                    .map(|e| Some(*e))
                    .chain([None, Some("weird")])
                {
                    for model in [None, Some("claude-opus-5-5"), Some("gpt-5")] {
                        assert_eq!(
                            check("Acme", &open(), agent, model, mode, effort),
                            Ok(()),
                            "{agent} {model:?} {mode} {effort:?}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn agents_outside_the_list_are_refused_with_the_org_named() {
        let p = TeamPolicy {
            agents: strs(&["claude", "codex"]),
            ..open()
        };
        assert_eq!(check("Acme", &p, "claude", None, "edit", None), Ok(()));
        assert_eq!(check("Acme", &p, "codex", None, "edit", None), Ok(()));
        let b = check("Acme", &p, "gemini", None, "edit", None).unwrap_err();
        assert_eq!(b.code, "team.policy_blocked");
        assert_eq!(b.rule, TeamPolicyRule::Agent);
        assert_eq!(b.message, "Acme allows only Claude and Codex.");
        assert_eq!(b.allowed, strs(&["claude", "codex"]));
        let three = TeamPolicy {
            agents: strs(&["claude", "codex", "gemini"]),
            ..open()
        };
        assert_eq!(check("Acme", &three, "gemini", None, "ask", None), Ok(()));
        let none = TeamPolicy {
            agents: Some(vec![]),
            ..open()
        };
        assert_eq!(
            check("Acme", &none, "claude", None, "ask", None)
                .unwrap_err()
                .message,
            "Acme allows no agents."
        );
    }

    #[test]
    fn lists_of_three_read_naturally() {
        assert_eq!(
            and_list(&["A".into(), "B".into(), "C".into()]),
            "A, B and C"
        );
        assert_eq!(and_list(&["A".into()]), "A");
        assert_eq!(and_list(&[]), "");
    }

    #[test]
    fn models_match_exact_ids_or_a_family_alias() {
        let p = TeamPolicy {
            models: strs(&["opus", "gpt-5-codex"]),
            ..open()
        };
        assert_eq!(
            check("Acme", &p, "claude", Some("claude-opus-5-5"), "edit", None),
            Ok(())
        );
        assert_eq!(
            check("Acme", &p, "claude", Some("opus"), "edit", None),
            Ok(())
        );
        assert_eq!(
            check(
                "Acme",
                &p,
                "claude",
                Some("claude-opus-4-6[1m]"),
                "edit",
                None
            ),
            Ok(())
        );
        assert_eq!(
            check("Acme", &p, "codex", Some("gpt-5-codex"), "edit", None),
            Ok(())
        );
        let b = check(
            "Acme",
            &p,
            "claude",
            Some("claude-sonnet-5-5"),
            "edit",
            None,
        )
        .unwrap_err();
        assert_eq!(b.rule, TeamPolicyRule::Model);
        assert_eq!(
            b.message,
            "Acme doesn't allow the model claude-sonnet-5-5: it allows opus and gpt-5-codex."
        );
        // A family isn't a substring: `opus` doesn't allow `opusx`.
        assert_eq!(
            rule(check(
                "Acme",
                &p,
                "claude",
                Some("claude-opusx-1"),
                "edit",
                None
            )),
            Some(TeamPolicyRule::Model)
        );
        // The agent's default model can't be known here: pick one.
        let b = check("Acme", &p, "claude", None, "edit", None).unwrap_err();
        assert_eq!(
            b.message,
            "Acme allows only the models opus and gpt-5-codex: pick one."
        );
        assert!(!model_allowed("", "x"));
        assert!(model_allowed("SONNET", "claude-sonnet-5-5"));
        assert!(model_allowed("opus", "claude-opus-4-1"));
        assert!(!model_allowed("opus", "claude-opusx-4-1"));
        // An exact id allows only itself; a part of it isn't an alias.
        assert!(!model_allowed("claude-opus-5-5", "claude-opus-5-5-fast"));
        assert!(!model_allowed("codex", "gpt-5-codex"));
    }

    #[test]
    fn modes_outside_the_list_are_refused() {
        let p = TeamPolicy {
            modes: strs(&["ask", "plan"]),
            ..open()
        };
        assert_eq!(check("Acme", &p, "claude", None, "ask", None), Ok(()));
        assert_eq!(check("Acme", &p, "claude", None, "plan", None), Ok(()));
        for m in ["edit", "run"] {
            let b = check("Acme", &p, "claude", None, m, None).unwrap_err();
            assert_eq!(b.rule, TeamPolicyRule::Mode);
            assert_eq!(b.message, "Acme allows only Ask and Plan mode.");
        }
    }

    #[test]
    fn effort_is_capped_in_order() {
        let p = TeamPolicy {
            max_effort: Some("high".into()),
            ..open()
        };
        for e in ["low", "medium", "high"] {
            assert_eq!(
                check("Acme", &p, "claude", None, "edit", Some(e)),
                Ok(()),
                "{e}"
            );
        }
        // Outside low…max counts as above any cap.
        for e in ["xhigh", "max", "ultracode", "ultra", "minimal"] {
            let b = check("Acme", &p, "claude", None, "edit", Some(e)).unwrap_err();
            assert_eq!(b.rule, TeamPolicyRule::Effort, "{e}");
            assert_eq!(b.message, "Acme allows effort up to high.");
            assert_eq!(b.allowed, strs(&["low", "medium", "high"]));
        }
        // The default effort isn't known: it passes.
        assert_eq!(check("Acme", &p, "claude", None, "edit", None), Ok(()));
        // A cap this build doesn't know limits nothing.
        let odd = TeamPolicy {
            max_effort: Some("turbo".into()),
            ..open()
        };
        assert_eq!(
            check("Acme", &odd, "claude", None, "edit", Some("max")),
            Ok(())
        );
        let max = TeamPolicy {
            max_effort: Some("max".into()),
            ..open()
        };
        assert_eq!(
            check("Acme", &max, "claude", None, "edit", Some("max")),
            Ok(())
        );
    }

    #[test]
    fn the_first_rule_broken_is_the_one_reported() {
        let p = TeamPolicy {
            agents: strs(&["claude"]),
            models: strs(&["sonnet"]),
            modes: strs(&["ask"]),
            max_effort: Some("low".into()),
            ..open()
        };
        assert_eq!(
            rule(check("A", &p, "codex", Some("gpt-5"), "run", Some("max"))),
            Some(TeamPolicyRule::Agent)
        );
        assert_eq!(
            rule(check("A", &p, "claude", Some("opus"), "run", Some("max"))),
            Some(TeamPolicyRule::Model)
        );
        assert_eq!(
            rule(check("A", &p, "claude", Some("sonnet"), "run", Some("max"))),
            Some(TeamPolicyRule::Mode)
        );
        assert_eq!(
            rule(check("A", &p, "claude", Some("sonnet"), "ask", Some("max"))),
            Some(TeamPolicyRule::Effort)
        );
        assert_eq!(
            check("A", &p, "claude", Some("sonnet"), "ask", Some("low")),
            Ok(())
        );
    }

    #[test]
    fn cloud_hours_are_not_checked_here() {
        let mut overrides = BTreeMap::new();
        overrides.insert(
            "u1".to_string(),
            TeamMemberOverride {
                cloud_hours: Some(0.0),
            },
        );
        let p = TeamPolicy {
            cloud_hours_per_member: Some(0.0),
            member_overrides: overrides,
            ..open()
        };
        assert_eq!(check("A", &p, "claude", None, "run", Some("max")), Ok(()));
    }

    #[test]
    fn validate_refuses_what_the_cloud_would() {
        assert!(validate(&open()).is_ok());
        assert!(
            validate(&TeamPolicy {
                max_effort: Some("ultra".into()),
                ..open()
            })
            .is_err()
        );
        assert!(
            validate(&TeamPolicy {
                modes: strs(&["ask", "yolo"]),
                ..open()
            })
            .is_err()
        );
        assert!(
            validate(&TeamPolicy {
                cloud_hours_per_member: Some(-1.0),
                ..open()
            })
            .is_err()
        );
        let mut o = BTreeMap::new();
        o.insert(
            "u".to_string(),
            TeamMemberOverride {
                cloud_hours: Some(f64::NAN),
            },
        );
        assert!(
            validate(&TeamPolicy {
                member_overrides: o,
                ..open()
            })
            .is_err()
        );
    }
}
