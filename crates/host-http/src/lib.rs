//! Shared HTTP client for host adapters: auth, conditional GETs, rate limits, retry, timeouts, redaction.
//!
//! One [`HttpClient`] per API endpoint (REST root, GraphQL endpoint); adapters
//! own the host-specific request/response shapes, this crate owns the
//! generic transport concerns (plan §6.1, §6.8).

mod client;
mod rate;
mod redact;
mod stats;
mod token;

pub use client::{
    CONNECT_TIMEOUT, HttpClient, HttpResponse, MAX_IN_FLIGHT, REQUEST_TIMEOUT, RawResponse,
    RetryConfig, host_reqwest_client,
};
pub use rate::reset_at_from_headers;
pub use stats::CallStats;
pub use token::{StaticToken, TokenSource};
