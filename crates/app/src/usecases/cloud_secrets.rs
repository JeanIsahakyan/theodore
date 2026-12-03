//! Settings → Cloud (docs/cloud-spaces.md "Agent tokens: the vault"): the
//! agent tokens cloud spaces run with, stored in the cloud's vault, and the
//! GitHub account linked there. Every call goes through the account port
//! with the active account's access token; the UI never sees that token,
//! and a stored value is never kept here, shown back or logged.
//!
//! ```text
//! cloud_secrets        ─▶ GET    /v1/cloud/secrets          ─▶ agents (never values)
//! cloud_secret_put     ─▶ PUT    /v1/cloud/secrets/{agent}  {kind, value} ─▶ list again
//! cloud_secret_remove  ─▶ DELETE /v1/cloud/secrets/{agent}  ─▶ list again
//! cloud_github_link    ─▶ this computer's GitHub token, once ─▶ POST /v1/cloud/github ─▶ login (kept here)
//! cloud_github_unlink  ─▶ DELETE /v1/cloud/github ─▶ login forgotten here
//! ```

use theodore_contract::{CloudSecret, CloudSecretKind, CloudSecretPutRequest, CloudSecretsStatus};
use theodore_ports::AccountConfig;

use crate::core::Core;
use crate::error::{AppError, AppResult};

/// Store key of the GitHub login linked from this computer (not a secret:
/// the cloud has no route that lists it back).
pub(crate) const GITHUB_LOGIN_KEY: &str = "cloud.github_login";

/// The agents a cloud space can run with.
const AGENTS: &[&str] = &["claude", "codex", "gemini"];

/// Most bytes of a token the cloud accepts (it checks too).
const VALUE_MAX: usize = 4096;

fn kind_word(k: CloudSecretKind) -> &'static str {
    match k {
        CloudSecretKind::ApiKey => "api_key",
        CloudSecretKind::OauthToken => "oauth_token",
    }
}

fn known_agent(agent: &str) -> AppResult<&'static str> {
    AGENTS
        .iter()
        .find(|a| **a == agent)
        .copied()
        .ok_or_else(|| AppError::Invalid(format!("{agent:?} can't run in the cloud")))
}

impl Core {
    /// The account's config and a fresh access token, or why not.
    async fn cloud_auth(&self) -> AppResult<(AccountConfig, String)> {
        let cfg = self
            .account_config()
            .await
            .ok_or_else(|| AppError::Invalid("Theodore accounts aren't set up here".into()))?;
        let token = self
            .account_access_token()
            .await?
            .ok_or(AppError::AccountRequired)?;
        Ok((cfg, token))
    }

    async fn cloud_github_login(&self) -> Option<String> {
        let store = self.0.deps.store.clone();
        tokio::task::spawn_blocking(move || store.kv_get(GITHUB_LOGIN_KEY))
            .await
            .ok()
            .and_then(|r| r.ok())
            .flatten()
            .and_then(|v| v.as_str().map(str::to_string))
    }

    async fn cloud_set_github_login(&self, login: Option<&str>) -> AppResult<()> {
        let store = self.0.deps.store.clone();
        let value = login.map_or(serde_json::Value::Null, |l| serde_json::json!(l));
        tokio::task::spawn_blocking(move || store.kv_set(GITHUB_LOGIN_KEY, &value))
            .await
            .map_err(AppError::join)??;
        Ok(())
    }

    /// What is connected in the cloud, never a value.
    pub async fn cloud_secrets(&self) -> AppResult<CloudSecretsStatus> {
        let (cfg, token) = self.cloud_auth().await?;
        let listed = self
            .0
            .deps
            .account
            .cloud_secrets(&cfg, &token)
            .await
            .inspect_err(|e| {
                tracing::warn!(error.code = e.code(), "listing cloud secrets failed")
            })?;
        let agents = listed
            .into_iter()
            .filter_map(|e| {
                let agent = known_agent(&e.agent).ok()?;
                let kind = match e.kind.as_str() {
                    "oauth_token" => CloudSecretKind::OauthToken,
                    _ => CloudSecretKind::ApiKey,
                };
                Some(CloudSecret {
                    agent: agent.to_string(),
                    kind,
                    updated_ms: e.updated_ms,
                })
            })
            .collect();
        Ok(CloudSecretsStatus {
            agents,
            github_login: self.cloud_github_login().await,
        })
    }

    /// Stores (or replaces) one agent's token in the cloud.
    pub async fn cloud_secret_put(
        &self,
        req: CloudSecretPutRequest,
    ) -> AppResult<CloudSecretsStatus> {
        let agent = known_agent(&req.agent)?;
        if req.kind == CloudSecretKind::OauthToken && agent != "claude" {
            return Err(AppError::Invalid(
                "only Claude takes a subscription token; paste an API key".into(),
            ));
        }
        let value = req.value.trim();
        if value.is_empty() {
            return Err(AppError::Invalid("paste the key or token first".into()));
        }
        if value.len() > VALUE_MAX || value.chars().any(char::is_whitespace) {
            return Err(AppError::Invalid(
                "that doesn't look like a key or token: paste it as one line".into(),
            ));
        }
        let (cfg, token) = self.cloud_auth().await?;
        self.0
            .deps
            .account
            .put_cloud_secret(&cfg, &token, agent, kind_word(req.kind), value)
            .await
            .inspect_err(|e| {
                // The code only: never the value, its length or the cloud's words.
                tracing::warn!(
                    error.code = e.code(),
                    agent,
                    "storing a cloud secret failed"
                );
            })?;
        tracing::info!(agent, kind = kind_word(req.kind), "stored a cloud secret");
        self.cloud_secrets().await
    }

    /// Forgets one agent's token in the cloud.
    pub async fn cloud_secret_remove(&self, agent: String) -> AppResult<CloudSecretsStatus> {
        let agent = known_agent(&agent)?;
        let (cfg, token) = self.cloud_auth().await?;
        self.0
            .deps
            .account
            .delete_cloud_secret(&cfg, &token, agent)
            .await
            .inspect_err(|e| {
                tracing::warn!(
                    error.code = e.code(),
                    agent,
                    "removing a cloud secret failed"
                );
            })?;
        tracing::info!(agent, "removed a cloud secret");
        self.cloud_secrets().await
    }

    /// This computer's GitHub token: the keychain's, else `gh` / env.
    async fn github_token(&self) -> Option<String> {
        let secrets = self.0.deps.secrets.clone();
        let saved =
            tokio::task::spawn_blocking(move || secrets.get(theodore_secrets::GITHUB_TOKEN))
                .await
                .ok()
                .and_then(|r| r.ok())
                .flatten()
                .filter(|t| !t.trim().is_empty());
        saved.or_else(|| {
            self.0
                .deps
                .token_status
                .as_ref()
                .and_then(|s| s.github_token())
        })
    }

    /// Links this computer's GitHub account for cloud spaces: its token is
    /// sent once, the cloud keeps only the login.
    pub async fn cloud_github_link(&self) -> AppResult<CloudSecretsStatus> {
        let github = self.github_token().await.ok_or_else(|| {
            AppError::Invalid("sign in to GitHub on this computer first (Settings → GitHub)".into())
        })?;
        let (cfg, token) = self.cloud_auth().await?;
        let login = self
            .0
            .deps
            .account
            .link_cloud_github(&cfg, &token, &github)
            .await
            .inspect_err(|e| tracing::warn!(error.code = e.code(), "linking GitHub failed"))?;
        self.cloud_set_github_login(Some(&login)).await?;
        tracing::info!("linked GitHub for cloud spaces");
        self.cloud_secrets().await
    }

    /// Forgets the linked GitHub account.
    pub async fn cloud_github_unlink(&self) -> AppResult<CloudSecretsStatus> {
        let (cfg, token) = self.cloud_auth().await?;
        self.0
            .deps
            .account
            .unlink_cloud_github(&cfg, &token)
            .await
            .inspect_err(|e| tracing::warn!(error.code = e.code(), "unlinking GitHub failed"))?;
        self.cloud_set_github_login(None).await?;
        tracing::info!("unlinked GitHub for cloud spaces");
        self.cloud_secrets().await
    }
}
