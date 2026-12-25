//! The shard token's claims (`tcs1.<b64url JSON>.<sig>`,
//! cloud/src/cloud/contract.ts `ShardClaims`), read without verifying: the
//! host only needs to know when it expires and what it names; the cloud
//! verifies it on every use.

use base64::Engine as _;

pub const PREFIX: &str = "tcs1.";

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct ShardClaims {
    pub v: u32,
    pub user: String,
    pub org: String,
    pub space: String,
    pub device: String,
    pub exp_ms: i64,
}

/// The claims of a well-formed `tcs1` token; `None` for anything else.
pub fn decode(token: &str) -> Option<ShardClaims> {
    let rest = token.strip_prefix(PREFIX)?;
    let mut parts = rest.split('.');
    let (body, sig) = (parts.next()?, parts.next()?);
    if parts.next().is_some() || sig.is_empty() {
        return None;
    }
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(body)
        .ok()?;
    let c: ShardClaims = serde_json::from_slice(&raw).ok()?;
    let filled = [&c.user, &c.org, &c.space, &c.device]
        .iter()
        .all(|s| !s.is_empty());
    (c.v == 1 && filled).then_some(c)
}

/// How long before a token's expiry the host asks for the next one.
pub const REFRESH_AHEAD_MS: i64 = 10 * 60_000;
/// The soonest a refresh is tried again.
pub const REFRESH_MIN_MS: i64 = 30_000;

/// When to refresh a token expiring at `exp_ms`, from `now_ms`: ten
/// minutes ahead, never sooner than 30 s from now.
pub fn refresh_in_ms(exp_ms: i64, now_ms: i64) -> i64 {
    (exp_ms - REFRESH_AHEAD_MS - now_ms).max(REFRESH_MIN_MS)
}

#[cfg(test)]
pub(crate) fn mint(claims: &serde_json::Value) -> String {
    let body = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims.to_string());
    format!("{PREFIX}{body}.c2ln")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claims() -> serde_json::Value {
        serde_json::json!({
            "v": 1, "user": "user_1", "org": "org_1", "space": "rs_abc",
            "device": "dev_00000000-0000-0000-0000-000000000001",
            "exp_ms": 1_700_000_000_000i64,
        })
    }

    #[test]
    fn a_token_decodes_to_its_claims_without_its_signature_checked() {
        let c = decode(&mint(&claims())).unwrap();
        assert_eq!(c.space, "rs_abc");
        assert_eq!(c.org, "org_1");
        assert_eq!(c.exp_ms, 1_700_000_000_000);
    }

    #[test]
    fn anything_else_is_none() {
        let good = mint(&claims());
        for bad in [
            "",
            "tcs1.",
            "tcs2.e30.sig",
            &good.replace(".c2ln", ""),
            &format!("{good}.extra"),
            &mint(
                &serde_json::json!({"v": 2, "user": "u", "org": "o", "space": "s", "device": "d", "exp_ms": 1}),
            ),
            &mint(
                &serde_json::json!({"v": 1, "user": "", "org": "o", "space": "s", "device": "d", "exp_ms": 1}),
            ),
        ] {
            assert_eq!(decode(bad), None, "{bad}");
        }
    }

    #[test]
    fn refresh_comes_ten_minutes_ahead_and_never_in_a_burst() {
        assert_eq!(refresh_in_ms(3_600_000, 0), 3_000_000);
        assert_eq!(refresh_in_ms(60_000, 0), REFRESH_MIN_MS);
        assert_eq!(refresh_in_ms(0, 10_000), REFRESH_MIN_MS);
    }
}
