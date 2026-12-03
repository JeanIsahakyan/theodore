//! The state bundle (docs/cloud-spaces.md "Persistence"): what a space
//! needs back after its container slept, besides its checkpoint ref.
//!
//! ```text
//! tar.gz
//! ├─ store/theodore.db                 VACUUM INTO of the open store (consistent, no WAL)
//! └─ home/.claude/projects/…           the agents' sessions
//!    home/.codex/sessions/…
//!    home/.gemini/…                    minus .env, oauth_creds.json, google_accounts.json,
//!                                      mcp-oauth-tokens.json: never a token
//! ```
//!
//! Unpacked only into those places, regular files and directories only;
//! anything else in an archive is skipped.

use std::io::Read as _;
use std::path::{Component, Path, PathBuf};

use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;

pub const STORE_FILE: &str = "theodore.db";

/// The agents' session dirs under home, kept across sleeps.
pub const SESSION_DIRS: [&str; 3] = [".claude/projects", ".codex/sessions", ".gemini"];

/// Files under a session dir that hold a credential: never bundled, never
/// restored.
const NEVER: [&str; 4] = [
    ".env",
    "oauth_creds.json",
    "google_accounts.json",
    "mcp-oauth-tokens.json",
];

#[derive(Debug, thiserror::Error)]
pub enum StateError {
    #[error("state bundle: {0}")]
    Io(#[from] std::io::Error),
    #[error("state bundle: the store snapshot failed: {0}")]
    Snapshot(String),
}

/// Where the bundle's parts live on this machine.
#[derive(Debug, Clone)]
pub struct Layout {
    pub data_dir: PathBuf,
    pub home: PathBuf,
}

impl Layout {
    pub fn store(&self) -> PathBuf {
        self.data_dir.join(STORE_FILE)
    }
}

/// A consistent copy of the SQLite store at `db`, while it may be open
/// and written (`VACUUM INTO` reads one snapshot).
pub fn snapshot_store(db: &Path, out: &Path) -> Result<(), StateError> {
    let _ = std::fs::remove_file(out);
    let conn = rusqlite::Connection::open_with_flags(
        db,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| StateError::Snapshot(e.to_string()))?;
    conn.busy_timeout(std::time::Duration::from_secs(10))
        .map_err(|e| StateError::Snapshot(e.to_string()))?;
    conn.execute("VACUUM INTO ?1", [out.to_string_lossy().as_ref()])
        .map_err(|e| StateError::Snapshot(e.to_string()))?;
    Ok(())
}

fn never(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| NEVER.contains(&n))
}

/// Packs the store (snapshotted) and the session dirs into a tar.gz.
pub fn pack(layout: &Layout) -> Result<Vec<u8>, StateError> {
    let gz = GzEncoder::new(Vec::new(), Compression::fast());
    let mut tar = tar::Builder::new(gz);
    tar.follow_symlinks(false);
    if layout.store().exists() {
        let tmp = layout.data_dir.join(".state-snapshot.db");
        snapshot_store(&layout.store(), &tmp)?;
        let added = tar.append_path_with_name(&tmp, format!("store/{STORE_FILE}"));
        let _ = std::fs::remove_file(&tmp);
        added?;
    }
    for dir in SESSION_DIRS {
        let root = layout.home.join(dir);
        if root.is_dir() {
            add_tree(&mut tar, &root, &PathBuf::from("home").join(dir))?;
        }
    }
    let gz = tar.into_inner()?;
    Ok(gz.finish()?)
}

fn add_tree(
    tar: &mut tar::Builder<GzEncoder<Vec<u8>>>,
    dir: &Path,
    name: &Path,
) -> Result<(), StateError> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let path = entry.path();
        let inner = name.join(entry.file_name());
        if never(&path) {
            continue;
        }
        if ty.is_dir() {
            add_tree(tar, &path, &inner)?;
        } else if ty.is_file() {
            tar.append_path_with_name(&path, &inner)?;
        }
    }
    Ok(())
}

/// Where an archive entry may go, or `None` to skip it.
fn target(layout: &Layout, entry: &Path) -> Option<PathBuf> {
    if entry
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
    {
        return None;
    }
    if entry == Path::new("store").join(STORE_FILE) {
        return Some(layout.store());
    }
    let rest = entry.strip_prefix("home").ok()?;
    if never(rest) {
        return None;
    }
    SESSION_DIRS
        .iter()
        .any(|d| rest.starts_with(d) && rest != Path::new(d))
        .then(|| layout.home.join(rest))
}

/// Unpacks a bundle made by [`pack`]; call before the store is opened.
/// Returns how many files were written.
pub fn unpack(layout: &Layout, bytes: &[u8]) -> Result<usize, StateError> {
    let mut archive = tar::Archive::new(GzDecoder::new(bytes));
    let mut written = 0;
    for entry in archive.entries()? {
        let mut entry = entry?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let path = entry.path()?.into_owned();
        let Some(to) = target(layout, &path) else {
            tracing::warn!(
                error.code = "host.state_entry_skipped",
                "skipped an entry of the state bundle"
            );
            continue;
        };
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if to == layout.store() {
            // A stale WAL next to a replaced database would corrupt it.
            for ext in ["-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{ext}", to.display()));
            }
        }
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf)?;
        std::fs::write(&to, buf)?;
        written += 1;
    }
    Ok(written)
}
