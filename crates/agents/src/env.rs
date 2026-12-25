//! Child process environment: pass the parent env through, minus Theodore's own secrets.

/// Filter out `THEODORE_*` vars from an env var list. Pure, so the rule is testable
/// without mutating the real process env.
pub fn filtered(vars: impl IntoIterator<Item = (String, String)>) -> Vec<(String, String)> {
    vars.into_iter()
        .filter(|(k, _)| !k.starts_with("THEODORE_"))
        .collect()
}

/// Parent env minus `THEODORE_*` vars. Agents keep their own auth vars
/// (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...) untouched.
pub fn filtered_env() -> Vec<(String, String)> {
    filtered(std::env::vars())
}

/// Each agent's own auth vars: what another agent's process never needs
/// (`only_own_provider`).
const PROVIDER_VARS: &[(theodore_domain::AgentId, &[&str])] = &[
    (
        theodore_domain::AgentId::Claude,
        &[
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
        ],
    ),
    (
        theodore_domain::AgentId::Codex,
        &["CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_API_KEY"],
    ),
    (
        theodore_domain::AgentId::Gemini,
        &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    ),
];

/// Drops every other agent's auth vars from `env`, keeping `agent`'s own:
/// a cloud container holds all the user's tokens, and each agent gets only
/// its provider's (docs/cloud-spaces.md "Trust").
pub fn only_own_provider(agent: theodore_domain::AgentId, env: &mut Vec<(String, String)>) {
    let own: &[&str] = PROVIDER_VARS
        .iter()
        .find(|(a, _)| *a == agent)
        .map_or(&[], |(_, v)| v);
    env.retain(|(k, _)| {
        own.contains(&k.as_str())
            || !PROVIDER_VARS
                .iter()
                .any(|(_, vars)| vars.contains(&k.as_str()))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_agent_keeps_only_its_own_provider_token() {
        let all = || {
            vec![
                ("ANTHROPIC_API_KEY".to_string(), "a".to_string()),
                ("CLAUDE_CODE_OAUTH_TOKEN".to_string(), "o".to_string()),
                ("CODEX_API_KEY".to_string(), "c".to_string()),
                ("OPENAI_API_KEY".to_string(), "p".to_string()),
                ("GEMINI_API_KEY".to_string(), "g".to_string()),
                ("PATH".to_string(), "/bin".to_string()),
            ]
        };
        let keys = |agent| {
            let mut env = all();
            only_own_provider(agent, &mut env);
            env.into_iter().map(|(k, _)| k).collect::<Vec<_>>()
        };
        use theodore_domain::AgentId;
        assert_eq!(
            keys(AgentId::Claude),
            ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "PATH"]
        );
        assert_eq!(
            keys(AgentId::Codex),
            ["CODEX_API_KEY", "OPENAI_API_KEY", "PATH"]
        );
        assert_eq!(keys(AgentId::Gemini), ["GEMINI_API_KEY", "PATH"]);
    }

    #[test]
    fn strips_theodore_vars_only() {
        let input = vec![
            ("THEODORE_SECRET_TOKEN".to_string(), "x".to_string()),
            ("ANTHROPIC_API_KEY".to_string(), "keep-me".to_string()),
        ];
        let out = filtered(input);
        assert_eq!(
            out,
            vec![("ANTHROPIC_API_KEY".to_string(), "keep-me".to_string())]
        );
    }
}
