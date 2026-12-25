//! `theodore-host`: the core, headless, hosting one cloud space as a shard
//! of the user's cloud device (docs/cloud-host.md, docs/cloud-spaces.md).

pub mod claims;
pub mod cloud;
pub mod config;
pub mod git;
pub mod host;
pub mod logs;
pub mod relaunch;
pub mod secret;
pub mod state;

pub use host::Exit;
