//! The container's env (docs/cloud-spaces.md "Container env"), read once
//! and checked before anything starts. Errors name the variable, never its
//! value.

use std::collections::HashMap;
use std::path::PathBuf;

use base64::Engine as _;
use theodore_domain::AgentId;
use theodore_fleet_protocol::MachineSize;

use crate::claims::{self, ShardClaims};
use crate::secret::Secret;

pub const CLOUD_URL: &str = "THEODORE_CLOUD_URL";
pub const SHARD_TOKEN: &str = "THEODORE_SHARD_TOKEN";
pub const DEVICE_ID: &str = "THEODORE_DEVICE_ID";
pub const DEVICE_SEED: &str = "THEODORE_DEVICE_SEED";
pub const SPACE: &str = "THEODORE_SPACE";
pub const TRUSTED_DEVICES: &str = "THEODORE_TRUSTED_DEVICES";
pub const PROJECT: &str = "THEODORE_PROJECT";
pub const GIT_TOKEN: &str = "THEODORE_GIT_TOKEN";
pub const GIT_AUTHOR_NAME: &str = "THEODORE_GIT_AUTHOR_NAME";
pub const GIT_AUTHOR_EMAIL: &str = "THEODORE_GIT_AUTHOR_EMAIL";
pub const MACHINE: &str = "THEODORE_MACHINE";
pub const DATA_DIR: &str = "THEODORE_DATA_DIR";
/// Local dev only (docs/cloud-host.md "Local run"): clone from this path or
/// URL instead of `https://github.com/<owner>/<repo>.git`.
pub const DEV_REPO: &str = "THEODORE_DEV_REPO";
/// Local dev and tests only: GitHub's REST base (ending in `/`) instead of
/// `https://api.github.com/`.
pub const DEV_GITHUB_API: &str = "THEODORE_DEV_GITHUB_API";

/// The host's own secrets: taken out of the process env before anything
/// else runs, so no child (agent, command, terminal) ever sees them.
pub const HOST_SECRETS: [&str; 3] = [SHARD_TOKEN, DEVICE_SEED, GIT_TOKEN];

/// Each agent's token vars, as the vault puts them in the env.
pub const AGENT_TOKENS: [(AgentId, &[&str]); 3] = [
    (
        AgentId::Claude,
        &["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
    ),
    (AgentId::Codex, &["CODEX_API_KEY", "OPENAI_API_KEY"]),
    (AgentId::Gemini, &["GEMINI_API_KEY"]),
];

pub const DEFAULT_DATA_DIR: &str = "/data";

#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum ConfigError {
    #[error("{0} is not set")]
    Missing(&'static str),
    #[error("{0} is invalid: {1}")]
    Invalid(&'static str, &'static str),
}

/// A device the host trusts from the start: the user's own, and the
/// user's automation device (kind `mcp`, `auto: "edit"`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct Trusted {
    pub device_id: String,
    pub public_key: String,
    pub kind: String,
    pub name: String,
    /// `"edit"` on the automation device only: its Edit starts and sends
    /// run at once, never Run.
    #[serde(default)]
    pub auto: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Repo {
    pub owner: String,
    pub name: String,
}

impl Repo {
    /// `github:<owner>/<repo>`: the fleet project id.
    pub fn project_id(&self) -> String {
        format!("github:{}/{}", self.owner, self.name)
    }

    pub fn github_url(&self) -> String {
        format!("https://github.com/{}/{}.git", self.owner, self.name)
    }
}

#[derive(Debug, Clone)]
pub struct HostConfig {
    pub cloud_url: String,
    pub shard_token: Secret,
    /// What the shard token says (decoded, not verified: the cloud does).
    pub claims: ShardClaims,
    pub device_id: String,
    pub device_seed: Secret,
    pub space: String,
    pub trusted: Vec<Trusted>,
    pub repo: Repo,
    pub git_token: Secret,
    pub author_name: String,
    pub author_email: String,
    pub machine: MachineSize,
    pub data_dir: PathBuf,
    /// Agents whose token reached the env.
    pub agents: Vec<AgentId>,
    /// Every agent token value in the env, for the log scrubber only.
    pub agent_secrets: Vec<Secret>,
    pub dev_repo: Option<String>,
    pub dev_github_api: Option<String>,
}

impl HostConfig {
    /// The 32-byte device key seed.
    pub fn seed(&self) -> [u8; 32] {
        decode_seed(self.device_seed.expose()).unwrap_or([0; 32])
    }

    /// Where the project is cloned from.
    pub fn remote_url(&self) -> String {
        self.dev_repo
            .clone()
            .unwrap_or_else(|| self.repo.github_url())
    }

    /// Every secret value this host holds, for the log scrubber.
    pub fn secrets(&self) -> Vec<String> {
        let mut out = vec![
            self.shard_token.expose().to_string(),
            self.device_seed.expose().to_string(),
            self.git_token.expose().to_string(),
        ];
        out.extend(self.agent_secrets.iter().map(|s| s.expose().to_string()));
        out
    }

    /// Reads and checks the config from `vars` (the process env).
    pub fn from_vars(
        vars: impl IntoIterator<Item = (String, String)>,
    ) -> Result<HostConfig, ConfigError> {
        let vars: HashMap<String, String> = vars.into_iter().collect();
        let get = |k: &'static str| {
            vars.get(k)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let need = |k: &'static str| get(k).ok_or(ConfigError::Missing(k));

        let cloud_url = need(CLOUD_URL)?.trim_end_matches('/').to_string();
        theodore_fleet::ws_url(&cloud_url)
            .map_err(|_| ConfigError::Invalid(CLOUD_URL, "https, or http on loopback"))?;

        let space = need(SPACE)?;
        if !valid_space(&space) {
            return Err(ConfigError::Invalid(SPACE, "not an rs_ id"));
        }
        let device_id = need(DEVICE_ID)?;
        if !valid_device_id(&device_id) {
            return Err(ConfigError::Invalid(DEVICE_ID, "not a dev_ id"));
        }

        let shard_token = need(SHARD_TOKEN)?;
        let claims = claims::decode(&shard_token)
            .ok_or(ConfigError::Invalid(SHARD_TOKEN, "not a tcs1 token"))?;
        if claims.space != space {
            return Err(ConfigError::Invalid(
                SHARD_TOKEN,
                "names another space than THEODORE_SPACE",
            ));
        }
        if claims.device != device_id {
            return Err(ConfigError::Invalid(
                SHARD_TOKEN,
                "names another device than THEODORE_DEVICE_ID",
            ));
        }

        let device_seed = need(DEVICE_SEED)?;
        if decode_seed(&device_seed).is_none() {
            return Err(ConfigError::Invalid(DEVICE_SEED, "not 32 bytes of base64"));
        }

        let trusted = parse_trusted(&need(TRUSTED_DEVICES)?)?;
        let repo = parse_project(&need(PROJECT)?)?;
        let git_token = need(GIT_TOKEN)?;
        let author_name = need(GIT_AUTHOR_NAME)?;
        let author_email = need(GIT_AUTHOR_EMAIL)?;
        if !author_email.contains('@') || author_email.contains(['\n', '<', '>']) {
            return Err(ConfigError::Invalid(GIT_AUTHOR_EMAIL, "not an email"));
        }
        if author_name.contains(['\n', '<', '>']) {
            return Err(ConfigError::Invalid(GIT_AUTHOR_NAME, "not a name"));
        }
        let machine = match get(MACHINE).as_deref() {
            None | Some("small") => MachineSize::Small,
            Some("standard") => MachineSize::Standard,
            Some("large") => MachineSize::Large,
            Some(_) => {
                return Err(ConfigError::Invalid(MACHINE, "small, standard or large"));
            }
        };
        let data_dir = PathBuf::from(get(DATA_DIR).unwrap_or_else(|| DEFAULT_DATA_DIR.into()));
        if !data_dir.is_absolute() {
            return Err(ConfigError::Invalid(DATA_DIR, "not an absolute path"));
        }

        let mut agents = Vec::new();
        let mut agent_secrets = Vec::new();
        for (agent, keys) in AGENT_TOKENS {
            let values: Vec<String> = keys.iter().filter_map(|k| get(k)).collect();
            if !values.is_empty() {
                agents.push(agent);
            }
            agent_secrets.extend(values.into_iter().map(Secret::new));
        }

        Ok(HostConfig {
            cloud_url,
            shard_token: Secret::new(shard_token),
            claims,
            device_id,
            device_seed: Secret::new(device_seed),
            space,
            trusted,
            repo,
            git_token: Secret::new(git_token),
            author_name,
            author_email,
            machine,
            data_dir,
            agents,
            agent_secrets,
            dev_repo: get(DEV_REPO),
            dev_github_api: get(DEV_GITHUB_API),
        })
    }
}

/// `rs_` and up to 64 more of `[A-Za-z0-9_-]`.
pub fn valid_space(id: &str) -> bool {
    id.strip_prefix("rs_").is_some_and(|rest| {
        !rest.is_empty()
            && rest.len() <= 64
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

/// `dev_` + a UUID, as the hub issues them.
fn valid_device_id(id: &str) -> bool {
    id.strip_prefix("dev_").is_some_and(|rest| {
        rest.len() == 36
            && rest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
    })
}

fn decode_seed(s: &str) -> Option<[u8; 32]> {
    let s = s.trim();
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(s))
        .ok()?
        .try_into()
        .ok()
}

/// A name part of a repo: what GitHub allows, never `.`/`..` or a leading
/// `-` (it becomes a path and a git argument).
fn valid_repo_part(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && !s.starts_with(['-', '.'])
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn parse_project(raw: &str) -> Result<Repo, ConfigError> {
    let bad = ConfigError::Invalid(PROJECT, "not github:<owner>/<repo>");
    let rest = raw.strip_prefix("github:").ok_or(bad.clone())?;
    let (owner, name) = rest.split_once('/').ok_or(bad.clone())?;
    if !valid_repo_part(owner) || !valid_repo_part(name) {
        return Err(bad);
    }
    Ok(Repo {
        owner: owner.into(),
        name: name.into(),
    })
}

/// The user's own devices, and the automation device as an `mcp` one with
/// `auto: "edit"`; any other `mcp`, a `cloud` one or an unknown kind is
/// dropped with a warning (docs/cloud-spaces.md "Trust").
fn parse_trusted(raw: &str) -> Result<Vec<Trusted>, ConfigError> {
    let list: Vec<Trusted> = serde_json::from_str(raw)
        .map_err(|_| ConfigError::Invalid(TRUSTED_DEVICES, "not a JSON list of devices"))?;
    let mut out = Vec::new();
    for t in list {
        if !valid_device_id(&t.device_id) {
            return Err(ConfigError::Invalid(
                TRUSTED_DEVICES,
                "a device id isn't dev_",
            ));
        }
        let key_ok = base64::engine::general_purpose::STANDARD
            .decode(t.public_key.trim())
            .is_ok_and(|k| k.len() == 32);
        if !key_ok {
            return Err(ConfigError::Invalid(
                TRUSTED_DEVICES,
                "a public key isn't 32 bytes of base64",
            ));
        }
        let own = matches!(t.kind.as_str(), "desktop" | "daemon" | "mobile" | "web");
        let automation = t.kind == "mcp" && t.auto.as_deref() == Some("edit");
        if (!own && !automation) || (own && t.auto.is_some()) {
            tracing::warn!(
                device = %t.device_id,
                kind = %t.kind,
                error.code = "host.trust_skipped",
                "not trusting a device of this kind"
            );
            continue;
        }
        out.push(t);
    }
    Ok(out)
}
