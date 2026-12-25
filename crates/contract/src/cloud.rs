//! Settings → Cloud (docs/cloud-spaces.md "Agent tokens: the vault"): the
//! agent tokens stored in Theodore's cloud for cloud spaces, and the GitHub
//! account linked there. The UI never sees the account's access token or a
//! stored value: the core calls the cloud's vault routes.
//!
//! Commands: `cloud_secrets`, `cloud_secret_put`, `cloud_secret_remove`,
//! `cloud_github_link`, `cloud_github_unlink`.

use serde::{Deserialize, Serialize};
use specta::Type;

/// What a stored agent token is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum CloudSecretKind {
    /// A provider API key (`sk-ant-api…`, an OpenAI key, a Gemini key).
    ApiKey,
    /// Claude only: a subscription token from `claude setup-token`.
    OauthToken,
}

/// One agent with a token stored in the cloud; never its value.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct CloudSecret {
    /// `claude`, `codex` or `gemini`.
    pub agent: String,
    pub kind: CloudSecretKind,
    /// Unix ms it was stored.
    pub updated_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct CloudSecretsStatus {
    /// The agents with a token stored; one missing is not connected.
    pub agents: Vec<CloudSecret>,
    /// The GitHub login linked from this computer (`cloud_github_link`),
    /// as this computer last heard it; `None`: not linked from here.
    pub github_login: Option<String>,
}

/// `cloud_secret_put`: stores (or replaces) one agent's token. The value
/// goes to the cloud once and is never kept, shown back or logged.
#[derive(Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct CloudSecretPutRequest {
    pub agent: String,
    pub kind: CloudSecretKind,
    pub value: String,
}

impl std::fmt::Debug for CloudSecretPutRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CloudSecretPutRequest")
            .field("agent", &self.agent)
            .field("kind", &self.kind)
            .field("value", &"<redacted>")
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_put_never_prints_its_value() {
        let req = CloudSecretPutRequest {
            agent: "claude".into(),
            kind: CloudSecretKind::ApiKey,
            value: "sk-ant-api-secret".into(),
        };
        let printed = format!("{req:?}");
        assert!(!printed.contains("sk-ant"), "{printed}");
        assert!(printed.contains("claude"));
    }
}
