//! Signals to a process or a process group, by syscall.
//!
//! The `kill` binary reads a negative pid differently per platform: BSD
//! `kill -KILL -1234` signals group 1234, procps on Linux parses `-1234` as
//! an option. A misread group kill took the test runner's own group down on
//! Linux CI. Here the target is never the caller's own group, nor 0 or 1.

use std::io;

use nix::sys::signal::{self, Signal as NixSignal};
use nix::unistd::{Pid, getpgrp};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    Term,
    Kill,
    Hup,
}

impl Signal {
    fn nix(self) -> NixSignal {
        match self {
            Signal::Term => NixSignal::SIGTERM,
            Signal::Kill => NixSignal::SIGKILL,
            Signal::Hup => NixSignal::SIGHUP,
        }
    }

    /// `"-TERM"` / `"TERM"` and friends.
    pub fn parse(s: &str) -> Option<Signal> {
        match s.trim_start_matches('-') {
            "TERM" => Some(Signal::Term),
            "KILL" => Some(Signal::Kill),
            "HUP" => Some(Signal::Hup),
            _ => None,
        }
    }
}

fn invalid(why: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, why.to_string())
}

fn target(id: u32) -> io::Result<Pid> {
    let id = i32::try_from(id).map_err(|_| invalid("pid out of range"))?;
    if id <= 1 {
        return Err(invalid("refusing to signal pid 0 or 1"));
    }
    Ok(Pid::from_raw(id))
}

/// Signals every process in group `pgid`. Refuses the caller's own group.
pub fn signal_group(pgid: u32, signal: Signal) -> io::Result<()> {
    let pgid = target(pgid)?;
    if pgid == getpgrp() {
        return Err(invalid("refusing to signal our own process group"));
    }
    signal::killpg(pgid, signal.nix()).map_err(io::Error::from)
}

/// Signals process `pid` alone. Refuses the caller itself.
pub fn signal_process(pid: u32, signal: Signal) -> io::Result<()> {
    if pid == std::process::id() {
        return Err(invalid("refusing to signal ourselves"));
    }
    signal::kill(target(pid)?, signal.nix()).map_err(io::Error::from)
}

/// The process groups under `root` other than its own: what its children
/// (and theirs) moved to with `setsid`/`setpgid` — Claude Code's shell tool
/// calls each get one. Read from `ps`, so only a snapshot: call it while
/// `root` lives (an orphan is re-parented to launchd and drops out). Never
/// the caller's own group, nor 0 or 1.
pub async fn descendant_groups(root: u32) -> Vec<u32> {
    let out = match tokio::process::Command::new("ps")
        .args(["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid="])
        .output()
        .await
    {
        Ok(o) if o.status.success() => o.stdout,
        _ => return Vec::new(),
    };
    groups_under(
        root,
        &String::from_utf8_lossy(&out),
        getpgrp().as_raw() as u32,
    )
}

/// [`descendant_groups`] over `ps -o pid=,ppid=,pgid=` lines.
fn groups_under(root: u32, ps: &str, own: u32) -> Vec<u32> {
    let rows: Vec<(u32, u32, u32)> = ps
        .lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace().map(|n| n.parse::<u32>().ok());
            Some((it.next()??, it.next()??, it.next()??))
        })
        .collect();
    let mut tree = vec![root];
    let mut i = 0;
    while i < tree.len() {
        let parent = tree[i];
        for &(pid, ppid, _) in &rows {
            if ppid == parent && !tree.contains(&pid) {
                tree.push(pid);
            }
        }
        i += 1;
    }
    let mut groups: Vec<u32> = rows
        .iter()
        .filter(|(pid, _, pgid)| *pid != root && tree.contains(pid) && *pgid != root)
        .map(|(_, _, pgid)| *pgid)
        .filter(|g| *g > 1 && *g != own)
        .collect();
    groups.sort_unstable();
    groups.dedup();
    groups
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_the_whole_system_nor_our_own_group() {
        assert!(signal_group(0, Signal::Term).is_err());
        assert!(signal_group(1, Signal::Term).is_err());
        assert!(signal_process(1, Signal::Term).is_err());
        assert!(signal_process(std::process::id(), Signal::Term).is_err());
        let own = getpgrp().as_raw() as u32;
        assert!(signal_group(own, Signal::Kill).is_err(), "still alive");
    }

    #[test]
    fn a_group_of_our_own_child_is_signalled() {
        use std::os::unix::process::CommandExt;
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .unwrap();
        signal_group(child.id(), Signal::Kill).unwrap();
        let status = child.wait().unwrap();
        assert!(!status.success());
    }

    #[test]
    fn groups_under_follow_the_tree_not_the_group() {
        // 10 the agent (its group 10); 11 a shell in its group; 20 a tool
        // shell in its own session, 21 its `sleep`; 30 someone else's.
        let ps = "  10   1  10\n  11  10  10\n  20  10  20\n  21  20  20\n  30   1  30\n  40  21  40\n  50  10  99\n";
        assert_eq!(groups_under(10, ps, 99), vec![20, 40], "own group skipped");
        assert_eq!(groups_under(30, ps, 99), Vec::<u32>::new());
    }

    #[tokio::test]
    async fn a_child_in_a_session_of_its_own_is_found() {
        use std::os::unix::process::CommandExt;
        // sh (own group) ─▶ sleep in a new group, as a shell tool call is.
        let mut child = std::process::Command::new("sh")
            .args([
                "-c",
                "perl -e 'setpgrp(0,0); exec \"sleep\", \"30\"' & wait",
            ])
            .process_group(0)
            .spawn()
            .unwrap();
        let mut groups = Vec::new();
        for _ in 0..50 {
            groups = descendant_groups(child.id()).await;
            if !groups.is_empty() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert_eq!(groups.len(), 1, "the sleep's own group");
        for g in &groups {
            signal_group(*g, Signal::Kill).unwrap();
        }
        signal_group(child.id(), Signal::Kill).unwrap();
        let _ = child.wait();
    }

    #[test]
    fn signal_names_parse_with_or_without_the_dash() {
        assert_eq!(Signal::parse("-TERM"), Some(Signal::Term));
        assert_eq!(Signal::parse("KILL"), Some(Signal::Kill));
        assert_eq!(Signal::parse("-0"), None);
    }
}
