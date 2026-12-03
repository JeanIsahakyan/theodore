//! Automation's HTTP API on the Theodore cloud (docs/automation.md "HTTP
//! API"): `/v1/automation/*`, Bearer = the account's access token. The
//! adapter only moves JSON; the core (`usecases::automation`) knows the
//! routes and their shapes.
//!
//! ```text
//! core ─call(access, method, "/v1/automation/…", body?)─▶ adapter ─HTTPS─▶ cloud
//!   ◀── Ok(Some(json)) | Ok(None) (204) | Err(Api{status, code, message} | Offline | …)
//! ```

use serde_json::Value;

/// Where to send it and as whom.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloudAccess {
    /// The cloud's base URL (`https://…`), without a trailing `/`.
    pub cloud_url: String,
    pub access_token: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpMethod {
    Get,
    Post,
    Put,
    Delete,
}

impl HttpMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            HttpMethod::Get => "GET",
            HttpMethod::Post => "POST",
            HttpMethod::Put => "PUT",
            HttpMethod::Delete => "DELETE",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CloudApiError {
    /// No automation client in this mode (fixtures, sandbox, tests by default).
    #[error("automation isn't available here")]
    Unavailable,
    /// The cloud couldn't be reached (no network, DNS, a timeout).
    #[error("the Theodore cloud can't be reached: {0}")]
    Offline(String),
    /// The cloud answered with an error: its `{error: {code, message}}`.
    #[error("{message}")]
    Api {
        status: u16,
        code: String,
        message: String,
    },
    /// An answer that isn't what the route promises.
    #[error("the Theodore cloud sent an answer Theodore can't read: {0}")]
    Malformed(String),
}

impl CloudApiError {
    /// The code shown and logged: the cloud's own (`automation.*`,
    /// `plan.*`, `cloud.*`), else ours.
    pub fn code(&self) -> String {
        match self {
            CloudApiError::Unavailable => "cloud.unavailable".into(),
            CloudApiError::Offline(_) => "cloud.offline".into(),
            CloudApiError::Api { code, .. } => code.clone(),
            CloudApiError::Malformed(_) => "cloud.malformed".into(),
        }
    }
}

#[async_trait::async_trait]
pub trait AutomationPort: Send + Sync {
    /// `false`: no automation client in this mode.
    fn enabled(&self) -> bool {
        true
    }

    /// `method path` with `body` as JSON. `Ok(None)`: no content (`204`).
    async fn call(
        &self,
        access: &CloudAccess,
        method: HttpMethod,
        path: &str,
        body: Option<Value>,
    ) -> Result<Option<Value>, CloudApiError>;
}

/// No automation: every call is `Unavailable`.
pub struct NoAutomation;

#[async_trait::async_trait]
impl AutomationPort for NoAutomation {
    fn enabled(&self) -> bool {
        false
    }

    async fn call(
        &self,
        _access: &CloudAccess,
        _method: HttpMethod,
        _path: &str,
        _body: Option<Value>,
    ) -> Result<Option<Value>, CloudApiError> {
        Err(CloudApiError::Unavailable)
    }
}
