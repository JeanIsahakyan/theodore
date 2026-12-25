//! The cloud's routes for a shard (docs/cloud-spaces.md), every one with
//! the current shard token as its bearer:
//!
//! ```text
//! POST /v1/cloud/shard/refresh            ─▶ {token}
//! POST /v1/cloud/shard/git-token          ─▶ {token, expires_ms}
//! GET  /v1/cloud/state/<rs_…>             ─▶ tar.gz | 404 (fresh)
//! PUT  /v1/cloud/state/<rs_…>             ◀─ tar.gz (≤ 512 MiB)
//! GET  /v1/cloud/cache/<owner>/<repo>     ─▶ git bundle | 404
//! PUT  /v1/cloud/cache/<owner>/<repo>     ◀─ git bundle
//! ```
//!
//! Errors carry the route and the status, never a token or a body.

use std::sync::{Arc, RwLock};
use std::time::Duration;

use crate::secret::Secret;

/// The state bundle's largest size (the route refuses more).
pub const MAX_STATE_BYTES: usize = 512 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum CloudError {
    #[error("{route}: HTTP {status}")]
    Status { route: &'static str, status: u16 },
    #[error("{route}: {message}")]
    Network {
        route: &'static str,
        message: String,
    },
    #[error("{route}: unreadable answer")]
    Answer { route: &'static str },
}

impl CloudError {
    pub fn code(&self) -> &'static str {
        match self {
            CloudError::Status { status: 401, .. } | CloudError::Status { status: 403, .. } => {
                "host.cloud_unauthorized"
            }
            CloudError::Status { .. } => "host.cloud_status",
            CloudError::Network { .. } => "host.cloud_network",
            CloudError::Answer { .. } => "host.cloud_answer",
        }
    }
}

/// A fresh GitHub installation token.
#[derive(Debug, Clone)]
pub struct GitToken {
    pub token: Secret,
    pub expires_ms: Option<i64>,
}

#[derive(Clone)]
pub struct Cloud {
    base: String,
    http: reqwest::Client,
    token: Arc<RwLock<Secret>>,
}

impl Cloud {
    pub fn new(base: &str, token: Secret) -> Self {
        Cloud {
            base: base.trim_end_matches('/').to_string(),
            http: reqwest::Client::builder()
                .user_agent(concat!("theodore-host/", env!("CARGO_PKG_VERSION")))
                .connect_timeout(Duration::from_secs(15))
                .build()
                .unwrap_or_default(),
            token: Arc::new(RwLock::new(token)),
        }
    }

    /// The current shard token.
    pub fn token(&self) -> Secret {
        self.token.read().unwrap_or_else(|p| p.into_inner()).clone()
    }

    pub fn set_token(&self, token: Secret) {
        *self.token.write().unwrap_or_else(|p| p.into_inner()) = token;
    }

    fn req(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.http
            .request(method, format!("{}{path}", self.base))
            .bearer_auth(self.token().expose())
    }

    async fn send(
        route: &'static str,
        rb: reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, CloudError> {
        rb.send().await.map_err(|e| CloudError::Network {
            route,
            // Only the kind: reqwest's text can carry the URL, never a token.
            message: if e.is_timeout() {
                "timed out".into()
            } else if e.is_connect() {
                "couldn't connect".into()
            } else {
                "request failed".into()
            },
        })
    }

    fn ok(route: &'static str, r: &reqwest::Response) -> Result<(), CloudError> {
        if r.status().is_success() {
            Ok(())
        } else {
            Err(CloudError::Status {
                route,
                status: r.status().as_u16(),
            })
        }
    }

    /// `POST /v1/cloud/shard/refresh`: a new shard token, kept as current.
    pub async fn refresh_shard(&self) -> Result<Secret, CloudError> {
        const ROUTE: &str = "shard/refresh";
        #[derive(serde::Deserialize)]
        struct Answer {
            token: String,
        }
        let r = Self::send(
            ROUTE,
            self.req(reqwest::Method::POST, "/v1/cloud/shard/refresh")
                .timeout(Duration::from_secs(30)),
        )
        .await?;
        Self::ok(ROUTE, &r)?;
        let a: Answer = r
            .json()
            .await
            .map_err(|_| CloudError::Answer { route: ROUTE })?;
        if !a.token.starts_with(crate::claims::PREFIX) {
            return Err(CloudError::Answer { route: ROUTE });
        }
        let token = Secret::new(a.token);
        self.set_token(token.clone());
        Ok(token)
    }

    /// `POST /v1/cloud/shard/git-token`: the repo's installation token.
    pub async fn git_token(&self) -> Result<GitToken, CloudError> {
        const ROUTE: &str = "shard/git-token";
        #[derive(serde::Deserialize)]
        struct Answer {
            token: String,
            #[serde(default)]
            expires_ms: Option<i64>,
        }
        let r = Self::send(
            ROUTE,
            self.req(reqwest::Method::POST, "/v1/cloud/shard/git-token")
                .timeout(Duration::from_secs(30)),
        )
        .await?;
        Self::ok(ROUTE, &r)?;
        let a: Answer = r
            .json()
            .await
            .map_err(|_| CloudError::Answer { route: ROUTE })?;
        if a.token.trim().is_empty() {
            return Err(CloudError::Answer { route: ROUTE });
        }
        Ok(GitToken {
            token: Secret::new(a.token),
            expires_ms: a.expires_ms,
        })
    }

    async fn get_bytes(
        &self,
        route: &'static str,
        path: &str,
    ) -> Result<Option<Vec<u8>>, CloudError> {
        let r = Self::send(
            route,
            self.req(reqwest::Method::GET, path)
                .timeout(Duration::from_secs(600)),
        )
        .await?;
        if r.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        Self::ok(route, &r)?;
        let bytes = r.bytes().await.map_err(|_| CloudError::Network {
            route,
            message: "the body broke off".into(),
        })?;
        Ok(Some(bytes.to_vec()))
    }

    async fn put_bytes(
        &self,
        route: &'static str,
        path: &str,
        body: Vec<u8>,
    ) -> Result<(), CloudError> {
        let r = Self::send(
            route,
            self.req(reqwest::Method::PUT, path)
                .header("content-type", "application/octet-stream")
                .timeout(Duration::from_secs(600))
                .body(body),
        )
        .await?;
        Self::ok(route, &r)
    }

    /// The space's state bundle; `None`: there is none (a fresh space).
    pub async fn get_state(&self, space: &str) -> Result<Option<Vec<u8>>, CloudError> {
        self.get_bytes("state", &format!("/v1/cloud/state/{space}"))
            .await
    }

    pub async fn put_state(&self, space: &str, bundle: Vec<u8>) -> Result<(), CloudError> {
        self.put_bytes("state", &format!("/v1/cloud/state/{space}"), bundle)
            .await
    }

    /// The clone cache's git bundle of the repo; `None`: not cached.
    pub async fn get_cache(&self, owner: &str, repo: &str) -> Result<Option<Vec<u8>>, CloudError> {
        self.get_bytes("cache", &format!("/v1/cloud/cache/{owner}/{repo}"))
            .await
    }

    pub async fn put_cache(
        &self,
        owner: &str,
        repo: &str,
        bundle: Vec<u8>,
    ) -> Result<(), CloudError> {
        self.put_bytes("cache", &format!("/v1/cloud/cache/{owner}/{repo}"), bundle)
            .await
    }
}
