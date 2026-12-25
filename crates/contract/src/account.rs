//! Theodore account (plan "Theodore account"): an identity with Theodore
//! itself, separate from the host tokens; required wherever it's configured. `account_status`,
//! `account_sign_in_start` / `_poll` / `_cancel` / `_choose_organization`,
//! `account_sign_out`, `account_switch_organization`,
//! `account_organizations`; several accounts at once: `account_accounts`,
//! `account_switch`, `account_sign_out_of` (docs/cloud.md "Several
//! accounts"); the plan: `account_plan`, `account_billing_portal`.

use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountUser {
    pub id: String,
    pub email: String,
    /// First and last name joined; `None` when the provider has neither.
    pub name: Option<String>,
    pub avatar_url: Option<String>,
}

/// `available: false` hides the whole feature (no client id configured,
/// fixtures, sandbox). Signed in iff `user` is set.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountStatus {
    pub available: bool,
    /// Signing in is required before the app does any work: until `user` is
    /// set, only the sign-in screen shows and the core answers every other
    /// command with `account_required`. Set wherever the account is
    /// available.
    pub required: bool,
    pub user: Option<AccountUser>,
    /// Signed out because the provider ended the session (revoked, or the
    /// maximum session length reached), not by the user: the sign-in
    /// screen says so. Cleared by the next sign-in or sign-out.
    pub session_ended: bool,
    /// The organization the session is authorized in. `None` while
    /// signed out, in a build without the Theodore cloud, or until the
    /// personal one is set up (right after a first sign-in).
    pub organization: Option<AccountOrganizationRef>,
    /// Every account signed in on this computer, in sign-in order; the
    /// active one is `user`. Empty while signed out of every account.
    pub accounts: Vec<AccountEntry>,
}

/// One account signed in on this computer (`AccountStatus::accounts`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountEntry {
    pub user: AccountUser,
    /// The organization its session is in (the last one, while it needs
    /// a sign-in again).
    pub organization: Option<AccountOrganizationRef>,
    /// Its organizations as the cloud last listed them (`account_accounts`
    /// refreshes the list); empty until then, or without a cloud.
    pub organizations: Vec<AccountOrganization>,
    /// The one `AccountStatus::user` is: whose organization the fleet
    /// joins, and whose views show.
    pub active: bool,
    /// The provider ended its session (a rejected refresh): its row says
    /// "Sign in again"; signing in as that user replaces it.
    pub sign_in_required: bool,
}

/// `account_switch`: make `user_id` the active account, in
/// `organization_id` when given (else the organization its session is in).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountSwitchRequest {
    pub user_id: String,
    #[serde(default)]
    pub organization_id: Option<String>,
}

/// The session's organization, as its access token says.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountOrganizationRef {
    pub id: String,
    /// The user's role slug in it (`admin`, `member`, …).
    pub role: Option<String>,
}

/// One organization a sign-in can finish in
/// (`AccountSignInState::ChooseOrganization`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountOrganizationChoice {
    pub id: String,
    pub name: String,
}

/// `account_organizations`: one of the signed-in user's organizations,
/// the personal one first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountOrganization {
    pub id: String,
    pub name: String,
    pub role: Option<String>,
    /// The user's own personal organization.
    pub personal: bool,
}

/// `account_plan`: the active account's organization's plan and usage
/// (cloud `GET /v1/plan`, docs/plans.md), for Settings → Account. Plan
/// and status are the cloud's strings, so a plan added later still shows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountPlan {
    pub org_id: String,
    /// `free`, `pro`, `team`.
    pub plan: String,
    /// `none`, `active`, `trialing`, `past_due`, `canceled`.
    pub status: String,
    pub seats: u32,
    /// Devices per user.
    pub devices: u32,
    /// Cloud minutes included this billing month (Team: pooled over seats).
    pub cloud_minutes_included: u64,
    /// Cloud minutes used this billing month.
    pub cloud_minutes_used: u64,
    /// Cloud spaces that may run at once, and running now.
    pub parallel_cloud_spaces: u32,
    pub running_cloud_spaces: u32,
    /// Past the included minutes: billed per hour (`true`) or refused.
    pub overage: bool,
    /// The billing month, unix ms; usage resets at its end.
    pub period_start_ms: u64,
    pub period_end_ms: u64,
    /// The user may manage billing (an org admin): "Manage billing".
    pub can_manage_billing: bool,
    /// Where "Compare plans" points.
    pub upgrade_url: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AccountSignInMethod {
    /// Hosted sign-in page in the system browser, back to the app through
    /// a loopback redirect.
    Browser,
    /// A short code confirmed on the web, from any browser or device.
    DeviceCode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountSignInRequest {
    pub method: AccountSignInMethod,
    /// Pre-fills the email on the hosted page (browser method only).
    #[serde(default)]
    pub email: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "method", rename_all = "snake_case")]
pub enum AccountSignInStart {
    /// Open `url` in the system browser.
    Browser { url: String },
    DeviceCode {
        user_code: String,
        verification_uri: String,
        /// `verification_uri` with the code pre-filled.
        verification_uri_complete: Option<String>,
        expires_in: u32,
        interval: u32,
    },
}

/// `account_sign_in_poll`'s response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum AccountSignInState {
    Pending,
    /// Device code only: poll again no sooner than `interval` seconds.
    SlowDown {
        interval: u32,
    },
    Expired,
    Denied,
    Failed {
        message: String,
    },
    Done {
        status: AccountStatus,
    },
    /// The user is in several organizations: pick one and finish with
    /// `account_sign_in_choose_organization`. Reported until then (or a
    /// cancel); nothing is stored yet.
    ChooseOrganization {
        organizations: Vec<AccountOrganizationChoice>,
    },
}
