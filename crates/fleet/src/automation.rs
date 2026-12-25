//! Automation's HTTP API (docs/automation.md "HTTP API") over reqwest:
//! JSON in, JSON out, Bearer = the account's access token.
//!
//! ```text
//! <cloud>/v1/automation/…  2xx ─▶ Ok(json) | 204 ─▶ Ok(None)
//!                          else ─▶ Api{status, error.code, error.message}
//! ```
//!
//! Logs carry the method, the route's first segments and the status only:
//! never the token or a body.

use std::time::Duration;

use serde_json::Value;
use theodore_ports::automation::{AutomationPort, CloudAccess, CloudApiError, HttpMethod};
use url::Url;

const TIMEOUT: Duration = Duration::from_secs(30);
/// An answer bigger than this isn't one of ours.
const MAX_BODY: usize = 4 * 1024 * 1024;

pub struct HttpAutomation {
    http: reqwest::Client,
}

impl Default for HttpAutomation {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpAutomation {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .user_agent("theodore")
            .timeout(TIMEOUT)
            .build()
            .unwrap_or_default();
        HttpAutomation { http }
    }
}

/// `cloud_url` + `path` (which starts with `/v1/automation/` and may carry a
/// query), keeping the cloud's own base path.
pub fn automation_url(cloud_url: &str, path: &str) -> Result<Url, CloudApiError> {
    if !path.starts_with("/v1/automation/") {
        return Err(CloudApiError::Malformed(format!(
            "not an automation route: {path}"
        )));
    }
    let mut url = Url::parse(cloud_url.trim())
        .map_err(|e| CloudApiError::Malformed(format!("cloud URL isn't a URL: {e}")))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(CloudApiError::Malformed(
            "cloud URL scheme isn't http(s)".into(),
        ));
    }
    let base = url.path().trim_end_matches('/').to_string();
    let (route, query) = match path.split_once('?') {
        Some((r, q)) => (r, Some(q)),
        None => (path, None),
    };
    url.set_path(&format!("{base}{route}"));
    url.set_query(query);
    url.set_fragment(None);
    Ok(url)
}

/// The error of a non-2xx answer: `{error: {code, message}}` (or a flat
/// `{code, message}`), else by status.
pub fn api_error(status: u16, body: &[u8]) -> CloudApiError {
    let v = serde_json::from_slice::<Value>(body).ok();
    let err = v.as_ref().map(|v| v.get("error").unwrap_or(v));
    let field = |k: &str| {
        err.and_then(|e| e.get(k))
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    let code = field("code").unwrap_or_else(|| match status {
        401 => "cloud.unauthorized".into(),
        403 => "cloud.forbidden".into(),
        404 => "cloud.not_found".into(),
        429 => "cloud.rate_limited".into(),
        s if s >= 500 => "cloud.unavailable".into(),
        _ => "cloud.invalid".into(),
    });
    let message = field("message").unwrap_or_else(|| format!("HTTP {status}"));
    CloudApiError::Api {
        status,
        code,
        message,
    }
}

fn network(e: reqwest::Error) -> CloudApiError {
    let kind = if e.is_timeout() {
        "timed out"
    } else if e.is_connect() {
        "couldn't connect"
    } else {
        "request failed"
    };
    CloudApiError::Offline(kind.to_string())
}

#[async_trait::async_trait]
impl AutomationPort for HttpAutomation {
    async fn call(
        &self,
        access: &CloudAccess,
        method: HttpMethod,
        path: &str,
        body: Option<Value>,
    ) -> Result<Option<Value>, CloudApiError> {
        let url = automation_url(&access.cloud_url, path)?;
        let m = match method {
            HttpMethod::Get => reqwest::Method::GET,
            HttpMethod::Post => reqwest::Method::POST,
            HttpMethod::Put => reqwest::Method::PUT,
            HttpMethod::Delete => reqwest::Method::DELETE,
        };
        let mut req = self
            .http
            .request(m, url)
            .bearer_auth(&access.access_token)
            .header(reqwest::header::ACCEPT, "application/json");
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await.map_err(network)?;
        let status = resp.status();
        let route: String = path
            .split('?')
            .next()
            .unwrap_or("")
            .split('/')
            .take(4)
            .collect::<Vec<_>>()
            .join("/");
        tracing::debug!(%status, method = method.as_str(), route, "automation api");
        if resp.content_length().is_some_and(|n| n > MAX_BODY as u64) {
            return Err(CloudApiError::Malformed("answer too large".into()));
        }
        let bytes = resp.bytes().await.map_err(network)?;
        if bytes.len() > MAX_BODY {
            return Err(CloudApiError::Malformed("answer too large".into()));
        }
        if !status.is_success() {
            return Err(api_error(status.as_u16(), &bytes));
        }
        if status == reqwest::StatusCode::NO_CONTENT || bytes.is_empty() {
            return Ok(None);
        }
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| CloudApiError::Malformed(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_keep_the_base_path_and_query() {
        let u = automation_url("https://x.example/base/", "/v1/automation/runs?limit=50").unwrap();
        assert_eq!(
            u.as_str(),
            "https://x.example/base/v1/automation/runs?limit=50"
        );
        let u = automation_url("http://127.0.0.1:8787", "/v1/automation/status").unwrap();
        assert_eq!(u.as_str(), "http://127.0.0.1:8787/v1/automation/status");
        assert!(automation_url("https://x.example", "/v1/fleet/ws").is_err());
        assert!(automation_url("ftp://x", "/v1/automation/status").is_err());
    }

    #[test]
    fn errors_carry_the_clouds_code() {
        let e = api_error(
            403,
            br#"{"error":{"code":"plan.limit_reached","message":"Upgrade to Pro"}}"#,
        );
        assert_eq!(e.code(), "plan.limit_reached");
        assert_eq!(e.to_string(), "Upgrade to Pro");
        assert_eq!(
            api_error(404, b"").code(),
            "cloud.not_found",
            "no body: by status"
        );
        assert_eq!(api_error(502, b"<html>").code(), "cloud.unavailable");
        assert_eq!(
            api_error(
                400,
                br#"{"code":"automation.invalid","message":"bad cron"}"#
            )
            .code(),
            "automation.invalid"
        );
    }
}
