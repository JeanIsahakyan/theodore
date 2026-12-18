//! Spawn + supervise a CLI subprocess, lifecycle per plan §8.2:
//!
//! ```text
//! spawn (cwd = worktree) ─▶ stream ─▶ Done
//!    │                                      │
//!    ├─ cancel ─▶ SIGTERM ─▶ 5 s ─▶ SIGKILL │  (its group and every group under it)
//!    ├─ exits on its own (or killed from outside) ─▶ reaped, stdout drained ≤ 2 s
//!    ├─ silent `stall_after_ms` ─▶ Stalled (keeps running)
//!    │     └─ last word was "can't connect" ─▶ stop ─▶ Error agent.offline
//!    └─ exit ≠ 0 ─▶ Error with stderr tail
//!          ├─ connection failure in message/stderr ─▶ Error agent.offline
//!          └─ usage limit in message/stderr ─▶ Limit, then Error agent.limited
//! ```
//!
//! With an [`Input`] (`spawn_with_input`) stdin stays open: the first
//! message goes in at once, steered ones as they come, and stdin closes
//! when the parser's terminal event says the run is over. A parser that
//! reports a [`Session`] can also keep the process past a turn's result,
//! for its background tasks (docs/spaces.md "Background tasks"):
//!
//! ```text
//! Turn ──result, tasks running────────────▶ Tasks ─ a turn starts ─▶ Turn
//!   │                                         │
//!   └──result, none, none expected─▶ Drained  ├─ last task gone, no reply expected ─▶ Drained
//!                                             ├─ last task gone, reply expected ─▶ Settling
//!                                             └─ LINGER_MAX_MS ─▶ TasksCapped, terminate
//! Settling ─ a turn starts ─▶ Turn   ·   ─ FOLLOW_UP_GRACE ─▶ Drained
//! Drained ─▶ stdin closes ─▶ the CLI exits (a control request pending waits for its answer first)
//! ```
//!
//! Stream parsing is CLI-specific (see `claude`, `codex`, `gemini`); this
//! module only owns the process, the channel, cancellation and stalls.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crate::caps::{CapHit, Caps};
use theodore_domain::{AgentId, AgentLimit, LimitStatus};
use theodore_ports::agent::{
    AGENT_OFFLINE_CODE, AGENT_SIGNED_OUT_CODE, AgentError, AgentEvent, AgentRun, ControlRequest,
    SteerMessage, is_auth_failure, is_connection_failure, offline_message, signed_out_message,
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

const GRACE_PERIOD: Duration = Duration::from_secs(5);
const STDERR_TAIL_BYTES: usize = 4096;
const CHANNEL_CAPACITY: usize = 256;
/// Bound on draining stderr once the run loop is done. A dead agent's own
/// pipe closes immediately; this only guards against an orphaned grandchild
/// (e.g. a shell command the agent spawned and didn't wait on) that escaped
/// `terminate`'s process-group signal and is still holding the write end open.
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
/// A single stdout "line" (between two `\n`s) longer than this is truncated
/// rather than buffered in full — a misbehaving or malicious agent CLI must
/// not be able to grow this process's memory without bound just by never
/// emitting a newline.
pub const MAX_STDOUT_LINE_BYTES: usize = 32 * 1024 * 1024;
/// Hard ceiling on a run's wall-clock time that isn't a space turn (a
/// grouping, a one-shot, a PR run), independent of the stall detector (which
/// only notices silence). `0` disables it. A space turn has the two limits of
/// [`crate::caps`] instead (`agents.inactivity_cap_ms`, `agents.max_runtime_ms`).
pub const DEFAULT_MAX_RUNTIME_MS: u64 = 30 * 60 * 1000;
/// How long a CLI process may stay alive for its background tasks, counted
/// from when the last turn on it ended: a forgotten `sleep 99999` doesn't
/// hold a process forever. A turn on it starts the clock over.
pub const LINGER_MAX_MS: u64 = 2 * 60 * 60 * 1000;
/// How long a process with no tasks left waits for the reply the CLI usually
/// starts when a task ends by itself, before closing.
const FOLLOW_UP_GRACE: Duration = Duration::from_secs(5);
/// A run whose last result is in but that still waits for a written
/// message to be taken this long closes stdin anyway: the CLI then finishes
/// with what it has instead of waiting for input forever.
pub const INPUT_GRACE: Duration = Duration::from_secs(30);
/// How long a run fed through stdin gets to exit on its own once stdin is
/// closed (it saves its session) before it is killed.
const EXIT_AFTER_INPUT: Duration = Duration::from_secs(5);

/// Turns one stdout line into zero or more `AgentEvent`s. Each call is a pure
/// function of `(self, line)`: no I/O, deterministic, unit-testable directly
/// against recorded fixtures line by line.
pub trait LineParser: Send + 'static {
    fn on_line(&mut self, line: &str) -> Vec<AgentEvent>;
    /// The process exited and no terminal event (`Done`/`Error`) was seen yet.
    fn on_exit(&mut self, success: bool, stderr_tail: &str) -> AgentEvent;
    /// Whether `line` is the CLI's own transport notice (a retry, a
    /// reconnect), not the agent's output: only those count as "it can't
    /// connect" when the run then goes quiet.
    fn is_transport_notice(&self, _line: &str) -> bool {
        false
    }
    /// A message was written to the CLI's stdin ([`Input`] runs only).
    fn on_input(&mut self) {}
    /// The CLI finished a turn but hasn't taken every written message yet:
    /// after [`INPUT_GRACE`] of that, stdin is closed.
    fn awaiting_input(&self) -> bool {
        false
    }
    /// Where the CLI's session stands, [`Input`] runs only.
    fn session(&self) -> Session {
        Session::Turn
    }
}

/// Where a CLI's session stands, between its lines.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Session {
    /// A turn is open: it answers, stalls count, its runtime cap runs.
    Turn,
    /// No turn open, background tasks running: the process stays.
    Tasks,
    /// No tasks left, a reply to the one that ended may still start.
    Settling,
    /// Nothing left to do: stdin closes.
    Drained,
}

/// Messages fed to a CLI that reads them from stdin while it runs.
pub struct Input {
    /// The first message, already one line of the CLI's input format.
    pub first: String,
    /// Steered messages, as plain text.
    pub messages: mpsc::Receiver<SteerMessage>,
    /// Plain text → one line of the CLI's input format.
    pub encode: fn(&str) -> String,
    /// A control request, with its id, → one line of the CLI's input format.
    pub encode_control: fn(&ControlRequest, &str) -> String,
}

/// The run's open stdin, while it takes messages.
struct Feed {
    stdin: Option<ChildStdin>,
    messages: Option<mpsc::Receiver<SteerMessage>>,
    encode: fn(&str) -> String,
    encode_control: fn(&ControlRequest, &str) -> String,
}

impl Feed {
    /// The next steered message; never resolves once stdin is closed.
    async fn next(&mut self) -> Option<SteerMessage> {
        match (&self.stdin, &mut self.messages) {
            (Some(_), Some(rx)) => rx.recv().await,
            _ => std::future::pending().await,
        }
    }

    async fn write(&mut self, line: &str) -> bool {
        let Some(stdin) = self.stdin.as_mut() else {
            return false;
        };
        let mut bytes = line.as_bytes().to_vec();
        bytes.push(b'\n');
        stdin.write_all(&bytes).await.is_ok() && stdin.flush().await.is_ok()
    }

    /// EOF for the CLI; anything still being steered is refused.
    fn close(&mut self) {
        self.stdin = None;
        self.messages = None;
    }
}

pub struct SpawnSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub stall_after_ms: u64,
    /// Hard cap on each turn's run time, from its start; `0` disables it.
    pub max_runtime_ms: u64,
    /// Cap on each turn's silence: no output for this long ends it; `0`
    /// disables it (docs/spaces.md "Turn time limits").
    pub max_idle_ms: u64,
    /// How long the process may linger for background tasks; `0`: no cap.
    /// See `LINGER_MAX_MS`.
    pub max_linger_ms: u64,
    /// Dropped only once the run loop ends (e.g. a Gemini temp settings file
    /// that must outlive the child process).
    pub guards: Vec<Box<dyn std::any::Any + Send>>,
    /// Where to record the child's pid while it runs, so a later process can
    /// reap it if Theodore dies without cleaning up (`reap_orphans`).
    pub pid_dir: Option<PathBuf>,
    /// For the log: `claude`, `codex`, `gemini`, and the CLI's version
    /// when known.
    pub agent: String,
    pub version: Option<String>,
    /// Called when the run fails because the CLI isn't signed in, so what
    /// the device offers stops listing it (docs/fleet.md "Sign-in").
    pub on_signed_out: Option<SignedOutHook>,
}

/// What a run that failed signed out tells (`SpawnSpec::on_signed_out`).
pub type SignedOutHook = std::sync::Arc<dyn Fn() + Send + Sync>;

/// What the log says about a run (docs/telemetry.md "Error codes").
#[derive(Clone)]
struct RunLog {
    agent: String,
    version: String,
    started: tokio::time::Instant,
    on_signed_out: Option<SignedOutHook>,
}

impl RunLog {
    fn ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }
}

/// The stderr tail sent with an `agent.crashed` record.
pub const LOGGED_STDERR_TAIL: usize = 2048;

/// Deletes the pid marker once the run loop ends.
struct PidMarker(PathBuf);

impl Drop for PidMarker {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Kill agent process groups recorded in `dir` by a previous Theodore process
/// that died without cleaning up. Only pids whose command is still an agent
/// CLI are signalled (pids get reused). Async (`tokio::process`, not
/// `std::process`) so a caller can run it without blocking the executing
/// worker thread; `AgentCli::with_pid_dir` spawns it instead of awaiting it
/// directly, so it never blocks startup either.
pub async fn reap_orphans(dir: &std::path::Path) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut killed = 0;
    for e in entries.flatten() {
        let path = e.path();
        let Some(pid) = path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.parse::<u32>().ok())
        else {
            continue;
        };
        let comm = tokio::process::Command::new("ps")
            .args(["-o", "command=", "-p", &pid.to_string()])
            .output()
            .await
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
            .unwrap_or_default();
        if ["claude", "codex", "gemini"]
            .iter()
            .any(|a| comm.contains(a))
        {
            let _ = crate::signals::signal_group(pid, crate::signals::Signal::Term);
            killed += 1;
        }
        let _ = std::fs::remove_file(&path);
    }
    killed
}

fn is_terminal(e: &AgentEvent) -> bool {
    matches!(e, AgentEvent::Done { .. } | AgentEvent::Error { .. })
}

/// Spawn the process and start streaming. Returns once the child is running;
/// the returned `AgentRun::events` receiver carries everything from here on.
pub fn spawn_and_stream(
    spec: SpawnSpec,
    parser: Box<dyn LineParser>,
) -> Result<AgentRun, AgentError> {
    spawn(spec, parser, None)
}

/// [`spawn_and_stream`] with stdin kept open for `input`.
pub fn spawn_with_input(
    spec: SpawnSpec,
    parser: Box<dyn LineParser>,
    input: Input,
) -> Result<AgentRun, AgentError> {
    spawn(spec, parser, Some(input))
}

fn spawn(
    spec: SpawnSpec,
    parser: Box<dyn LineParser>,
    input: Option<Input>,
) -> Result<AgentRun, AgentError> {
    let stall_after = Duration::from_millis(spec.stall_after_ms.max(1));
    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args)
        .current_dir(&spec.cwd)
        .env_clear()
        .envs(spec.env)
        .stdin(if input.is_some() {
            std::process::Stdio::piped()
        } else {
            std::process::Stdio::null()
        })
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        // Own process group so `terminate` can signal the whole tree (an
        // agent's own shell-tool children included), not just this one pid.
        .process_group(0);

    let log = RunLog {
        agent: spec.agent.clone(),
        version: spec.version.clone().unwrap_or_default(),
        started: tokio::time::Instant::now(),
        on_signed_out: spec.on_signed_out.clone(),
    };
    let mut child = cmd.spawn().map_err(|e| {
        tracing::warn!(
            error.code = "agent.spawn_failed",
            agent = %log.agent,
            agent_version = %log.version,
            error = %e,
            "agent CLI failed to start"
        );
        AgentError::Spawn(e.to_string())
    })?;
    tracing::info!(agent = %log.agent, agent_version = %log.version, "agent run started");
    let mut guards = spec.guards;
    if let (Some(dir), Some(pid)) = (&spec.pid_dir, child.id())
        && std::fs::create_dir_all(dir).is_ok()
    {
        let marker = dir.join(pid.to_string());
        if std::fs::write(&marker, spec.program.display().to_string()).is_ok() {
            guards.push(Box::new(PidMarker(marker)));
        }
    }
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let input = input.map(|i| {
        let feed = Feed {
            stdin: child.stdin.take(),
            messages: Some(i.messages),
            encode: i.encode,
            encode_control: i.encode_control,
        };
        (feed, i.first)
    });

    let (tx, rx) = mpsc::channel(CHANNEL_CAPACITY);
    let cancel = CancellationToken::new();
    let pgid = child.id();

    let caps = Caps::new(
        spec.max_idle_ms,
        spec.max_runtime_ms,
        tokio::time::Instant::now(),
    );

    // In the caller's span: the run's records keep the command's `op_id`.
    let span = tracing::info_span!("agent_run", agent = %log.agent, agent_version = %log.version);
    tokio::spawn(tracing::Instrument::instrument(
        run_loop(
            child,
            pgid,
            stdout,
            stderr,
            tx,
            cancel.clone(),
            stall_after,
            spec.max_linger_ms,
            spec.max_idle_ms,
            spec.max_runtime_ms,
            caps,
            parser,
            guards,
            log,
            input,
        ),
        span,
    ));

    Ok(AgentRun { events: rx, cancel })
}

/// A run's clocks, which depend on where its session stands: a turn has its
/// runtime cap, a linger its own.
struct SessionTimers {
    session: Session,
    max_linger_ms: u64,
    linger_deadline: Option<tokio::time::Instant>,
    settle_deadline: Option<tokio::time::Instant>,
}

impl SessionTimers {
    fn update(&mut self, session: Session, caps: &mut Caps) {
        if session == self.session {
            return;
        }
        self.session = session;
        let now = tokio::time::Instant::now();
        // A turn opening starts both of its clocks over.
        caps.set_turn(session == Session::Turn, now);
        self.linger_deadline = (session == Session::Tasks && self.max_linger_ms > 0)
            .then(|| now + Duration::from_millis(self.max_linger_ms));
        // Drained waits only for an unanswered control request, and not forever.
        self.settle_deadline =
            matches!(session, Session::Settling | Session::Drained).then(|| now + FOLLOW_UP_GRACE);
    }
}

/// What the chat shows when a turn hits a limit (docs/spaces.md "Turn time
/// limits"): which one, how long it is, and where it is set.
pub fn timed_out_message(hit: CapHit, max_idle_ms: u64, max_runtime_ms: u64) -> String {
    match hit {
        CapHit::Inactivity => format!(
            "The agent produced no output for {}, so Theodore stopped it. Send a message to \
             continue; the limit is the setting agents.inactivity_cap_ms.",
            human_duration(max_idle_ms)
        ),
        CapHit::Absolute => format!(
            "The agent ran for {}, the longest a single turn may take, so Theodore stopped it. \
             Send a message to continue; the limit is the setting agents.max_runtime_ms.",
            human_duration(max_runtime_ms)
        ),
    }
}

fn human_duration(ms: u64) -> String {
    let minutes = ms / 60_000;
    match (minutes / 60, minutes % 60) {
        (0, m) if m > 0 => format!("{m} min"),
        (h, 0) if h > 0 => format!("{h} h"),
        (h, m) if h > 0 => format!("{h} h {m} min"),
        _ => format!("{} s", ms / 1000),
    }
}

/// `deadline`'s `Sleep`, or a future that never resolves if there is none —
/// lets the runtime cap live as one more `tokio::select!` branch instead of
/// an `if`/`else` around the whole loop.
async fn sleep_until_or_pending(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(d) => tokio::time::sleep_until(d).await,
        None => std::future::pending().await,
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_loop(
    mut child: Child,
    pgid: Option<u32>,
    stdout: tokio::process::ChildStdout,
    mut stderr: tokio::process::ChildStderr,
    tx: mpsc::Sender<AgentEvent>,
    cancel: CancellationToken,
    stall_after: Duration,
    max_linger_ms: u64,
    max_idle_ms: u64,
    max_runtime_ms: u64,
    mut caps: Caps,
    mut parser: Box<dyn LineParser>,
    _guards: Vec<Box<dyn std::any::Any + Send>>,
    log: RunLog,
    input: Option<(Feed, String)>,
) {
    // Read on a task of its own: a line half read when another branch of
    // the loop fires (the process exiting, a steered message, a timer) would
    // be lost with the dropped read; a channel's `recv` loses nothing.
    let (lines_tx, mut lines) = mpsc::channel::<std::io::Result<(String, bool)>>(64);
    let reader_task = tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        loop {
            match read_line_capped(&mut reader, MAX_STDOUT_LINE_BYTES).await {
                Ok(Some(line)) => {
                    if lines_tx.send(Ok(line)).await.is_err() {
                        return;
                    }
                }
                Ok(None) => return,
                Err(e) => {
                    let _ = lines_tx.send(Err(e)).await;
                    return;
                }
            }
        }
    });
    // Ends the read once the loop is done, even on a stdout something the
    // agent started still holds open.
    let _reader_task = AbortOnDrop(reader_task);
    let fed = input.is_some();
    let mut timers = SessionTimers {
        session: Session::Turn,
        max_linger_ms,
        linger_deadline: None,
        settle_deadline: None,
    };
    // Written and not answered yet, by request id.
    let mut controls: HashMap<String, oneshot::Sender<Result<(), String>>> = HashMap::new();
    let mut next_control = 0u64;
    // Stopped while a send or a write waited: the process is ended after
    // the loop.
    let mut cut = false;
    let mut feed = match input {
        Some((mut feed, first)) => {
            match until_cancel(&cancel, feed.write(&first)).await {
                Some(true) => parser.on_input(),
                Some(false) => {}
                None => cut = true,
            }
            feed
        }
        None => Feed {
            stdin: None,
            messages: None,
            encode: |s| s.to_string(),
            encode_control: |_, _| String::new(),
        },
    };
    // Set while the parser waits for a written message to be taken.
    let mut input_deadline: Option<tokio::time::Instant> = None;
    let mut terminal_sent = false;
    // A `Limit` with status limited went out: an error needn't send another.
    let mut limited_sent = false;
    // Every task is gone and nothing else will start: stdin closes.
    let mut drained = false;
    let mut stalled_notified = false;
    let mut exit_success: Option<bool> = None;
    // The process exited by itself (or was killed from outside) while
    // something still holds its stdout: reaped, then stdout gets a moment.
    let mut exited = false;
    let mut exit_drain: Option<tokio::time::Instant> = None;
    // "It can't connect" signals, in ms since the run started (0 = never):
    // the last connection failure stderr showed, the last stdout transport
    // notice saying so, and the last real output. One newer than the last
    // output means the CLI is stuck retrying, not thinking.
    let stderr_offline_at = Arc::new(AtomicU64::new(0));
    let mut notice_offline_at = 0u64;
    let mut output_at = 0u64;

    // Drain stderr into a bounded tail buffer on its own task, trimming as
    // it goes (never buffering the whole stream before trimming).
    let stderr_task = {
        let offline_at = stderr_offline_at.clone();
        let log = log.clone();
        tokio::spawn(async move {
            let mut tail: Vec<u8> = Vec::new();
            let mut chunk = [0u8; 8192];
            loop {
                match stderr.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        push_capped_tail(&mut tail, &chunk[..n], STDERR_TAIL_BYTES);
                        if is_connection_failure(&String::from_utf8_lossy(&chunk[..n])) {
                            offline_at.store(log.ms().max(1), Ordering::SeqCst);
                        }
                    }
                }
            }
            tail
        })
    };

    'run: while !terminal_sent && !drained && !cut {
        tokio::select! {
            _ = cancel.cancelled() => {
                exit_success = Some(terminate(&mut child).await);
                tracing::info!(agent = %log.agent, duration_ms = log.ms(), "agent run cancelled");
                break;
            }
            _ = sleep_until_or_pending(timers.linger_deadline) => {
                tracing::warn!(
                    error.code = "agent.linger_capped",
                    agent = %log.agent,
                    duration_ms = log.ms(),
                    max_linger_ms,
                    "a process kept for background tasks hit its cap and was stopped"
                );
                let _ = emit(&tx, AgentEvent::TasksCapped, &cancel).await;
                exit_success = Some(terminate(&mut child).await);
                break;
            }
            _ = sleep_until_or_pending(timers.settle_deadline) => {
                // No reply came for the task that ended: the CLI is done.
                drained = true;
            }
            _ = sleep_until_or_pending(caps.next().map(|(at, _)| at)) => {
                let hit = caps.next().map_or(CapHit::Absolute, |(_, hit)| hit);
                let _ = terminate(&mut child).await;
                tracing::warn!(
                    error.code = "agent.timed_out",
                    agent = %log.agent,
                    agent_version = %log.version,
                    duration_ms = log.ms(),
                    cap = hit.as_str(),
                    max_idle_ms,
                    max_runtime_ms,
                    "agent run hit a time limit and was stopped"
                );
                terminal_sent = true;
                let ev = AgentEvent::Error {
                    message: timed_out_message(hit, max_idle_ms, max_runtime_ms),
                    stderr_tail: String::new(),
                };
                let _ = emit(&tx, ev, &cancel).await;
                break;
            }
            // Ended under us (killed from outside, crashed) while something
            // it started still holds stdout open: reaped now, not a zombie.
            status = child.wait(), if !exited => {
                exited = true;
                tracing::info!(
                    agent = %log.agent,
                    duration_ms = log.ms(),
                    exit_code = status.as_ref().ok().and_then(|s| s.code()),
                    "agent process exited"
                );
                exit_drain = Some(tokio::time::Instant::now() + STDERR_DRAIN_TIMEOUT);
            }
            _ = sleep_until_or_pending(exit_drain) => {
                // What still holds stdout is what it left behind: gone too.
                if let Some(pgid) = pgid {
                    let _ = crate::signals::signal_group(pgid, crate::signals::Signal::Kill);
                }
                tracing::warn!(
                    error.code = "agent.stdout_held",
                    agent = %log.agent,
                    duration_ms = log.ms(),
                    "agent exited and its stdout stayed open; leftovers killed"
                );
                break;
            }
            line = lines.recv() => {
                match line.transpose() {
                    Ok(Some((l, truncated))) => {
                        let l = if truncated {
                            tracing::warn!(
                                len = l.len(),
                                "agent stdout line exceeded the {}-byte cap; truncated",
                                MAX_STDOUT_LINE_BYTES
                            );
                            truncated_event(&l)
                        } else {
                            l
                        };
                        stalled_notified = false;
                        if parser.is_transport_notice(&l) {
                            if is_connection_failure(&l) {
                                notice_offline_at = log.ms().max(1);
                            }
                        } else if !l.trim().is_empty() {
                            output_at = log.ms().max(1);
                            // Output and tool activity keep the turn alive.
                            caps.activity(tokio::time::Instant::now());
                        }
                        let events = parser.on_line(&l);
                        if fed {
                            timers.update(parser.session(), &mut caps);
                        }
                        // The turn ended and the process stays: not the run's end.
                        let keep = matches!(timers.session, Session::Tasks | Session::Settling);
                        input_deadline = match (parser.awaiting_input(), feed.stdin.is_some()) {
                            (true, true) => input_deadline
                                .or_else(|| Some(tokio::time::Instant::now() + INPUT_GRACE)),
                            _ => None,
                        };
                        for ev in events {
                            if let AgentEvent::ControlResponse { request_id, error } = &ev {
                                if let Some(reply) = controls.remove(request_id) {
                                    let _ = reply.send(error.clone().map_or(Ok(()), Err));
                                }
                                continue;
                            }
                            let terminal = is_terminal(&ev);
                            if terminal && terminal_sent {
                                continue;
                            }
                            terminal_sent |= terminal && !keep;
                            let limit = limit_before(&ev, &log.agent, "", &mut limited_sent);
                            if let Some(limit) = limit {
                                match emit(&tx, limit, &cancel).await {
                                    Emit::Sent => {}
                                    Emit::Gone => return,
                                    Emit::Cut => {
                                        cut = true;
                                        break 'run;
                                    }
                                }
                            }
                            let (ev, failure) = classify_failure(ev, &log.agent, "");
                            log_terminal(&log, &ev, None, failure);
                            match emit(&tx, ev, &cancel).await {
                                Emit::Sent => {}
                                Emit::Gone => return,
                                Emit::Cut => {
                                    cut = true;
                                    break 'run;
                                }
                            }
                        }
                        // Every task gone and none of our requests unanswered.
                        drained |= timers.session == Session::Drained && controls.is_empty();
                    }
                    Ok(None) => break, // stdout closed; fall through to exit handling
                    Err(_) => break,
                }
            }
            msg = feed.next() => {
                match msg {
                    Some(SteerMessage::Text { text, delivered }) => {
                        let line = (feed.encode)(&text);
                        match until_cancel(&cancel, feed.write(&line)).await {
                            Some(true) => {
                                parser.on_input();
                                timers.update(parser.session(), &mut caps);
                                let _ = delivered.send(());
                            }
                            Some(false) => {}
                            None => {
                                cut = true;
                                break 'run;
                            }
                        }
                        // Not written: dropping `delivered` tells the sender.
                    }
                    Some(SteerMessage::Control { request, reply }) => {
                        next_control += 1;
                        let id = format!("theodore-{next_control}");
                        let line = (feed.encode_control)(&request, &id);
                        match until_cancel(&cancel, feed.write(&line)).await {
                            Some(true) => {
                                controls.insert(id, reply);
                            }
                            Some(false) => {
                                let _ = reply.send(Err(theodore_ports::agent::RUN_GONE.to_string()));
                            }
                            None => {
                                let _ = reply.send(Err(theodore_ports::agent::RUN_GONE.to_string()));
                                cut = true;
                                break 'run;
                            }
                        }
                    }
                    None => {
                        // Nobody can steer any more; stdin stays open for the run.
                        feed.messages = None;
                    }
                }
            }
            _ = sleep_until_or_pending(input_deadline) => {
                tracing::warn!(
                    agent = %log.agent,
                    duration_ms = log.ms(),
                    "agent never took a steered message; closing its input"
                );
                feed.close();
                input_deadline = None;
            }
            // Once stalled, this keeps re-checking every `stall_after` (no
            // second `Stalled`): the connection error may come after the
            // first stall.
            _ = tokio::time::sleep(stall_after), if timers.session == Session::Turn => {
                let offline_at = notice_offline_at.max(stderr_offline_at.load(Ordering::SeqCst));
                if offline_at > output_at {
                    // Quiet because it keeps failing to connect: retrying
                    // until the runtime cap would only keep the user waiting.
                    let _ = terminate(&mut child).await;
                    terminal_sent = true;
                    let ev = AgentEvent::Error {
                        message: offline_message(&log.agent),
                        stderr_tail: String::new(),
                    };
                    log_terminal(&log, &ev, None, Failure::Offline);
                    let _ = emit(&tx, ev, &cancel).await;
                    break;
                }
                if stalled_notified {
                    continue;
                }
                stalled_notified = true;
                tracing::warn!(
                    error.code = "agent.stalled",
                    agent = %log.agent,
                    agent_version = %log.version,
                    duration_ms = log.ms(),
                    silent_ms = stall_after.as_millis() as u64,
                    "agent went quiet"
                );
                match emit(&tx, AgentEvent::Stalled, &cancel).await {
                    Emit::Sent => {}
                    Emit::Gone => return,
                    Emit::Cut => {
                        cut = true;
                        break 'run;
                    }
                }
            }
        }
    }

    if cut {
        // Stopped while a send to a full channel or a write to a stdin
        // nobody reads waited: what the cancel branch does.
        exit_success = Some(terminate(&mut child).await);
        tracing::info!(agent = %log.agent, duration_ms = log.ms(), "agent run cancelled");
    }

    if fed {
        // The run is over: EOF lets the CLI save its session and exit.
        feed.close();
        if exit_success.is_none() && (terminal_sent || drained) {
            let _ = tokio::time::timeout(EXIT_AFTER_INPUT, child.wait()).await;
        }
    }

    let stderr_tail = tokio::time::timeout(STDERR_DRAIN_TIMEOUT, stderr_task)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    let tail_str = String::from_utf8_lossy(&stderr_tail).into_owned();

    // The turn's over and the process with it (kept for tasks, then exited):
    // nothing to report. A watcher sees the events end.
    let turn_open = !fed || timers.session == Session::Turn;
    if !terminal_sent && turn_open {
        let cancelled = exit_success.is_some();
        let (success, code) = match exit_success {
            Some(s) => (s, None),
            None => match child.wait().await {
                Ok(s) => (s.success(), s.code()),
                Err(_) => (false, None),
            },
        };
        let ev = parser.on_exit(success, &tail_str);
        let (ev, failure) = if cancelled {
            (ev, Failure::Crash)
        } else {
            if let Some(limit) = limit_before(&ev, &log.agent, &tail_str, &mut limited_sent) {
                let _ = emit(&tx, limit, &cancel).await;
            }
            classify_failure(ev, &log.agent, &tail_str)
        };
        if !cancelled {
            log_terminal(&log, &ev, Some((code, &tail_str)), failure);
        }
        let _ = emit(&tx, ev, &cancel).await;
    }
}

/// Aborts a task when dropped.
struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// How a send to the run's watcher went.
#[derive(Debug, PartialEq, Eq)]
enum Emit {
    Sent,
    /// Nobody listens any more.
    Gone,
    /// Cancelled while the channel was full: a watcher that stopped reading
    /// must not keep a stopped run (and its process) alive.
    Cut,
}

/// Sends `ev`, unless the run is cancelled while the channel is full.
async fn emit(tx: &mpsc::Sender<AgentEvent>, ev: AgentEvent, cancel: &CancellationToken) -> Emit {
    tokio::select! {
        biased;
        sent = tx.send(ev) => if sent.is_ok() { Emit::Sent } else { Emit::Gone },
        _ = cancel.cancelled() => Emit::Cut,
    }
}

/// `fut`, or `None` once the run is cancelled: a write into a stdin the CLI
/// stopped reading never holds up a stop.
async fn until_cancel<T>(
    cancel: &CancellationToken,
    fut: impl std::future::Future<Output = T>,
) -> Option<T> {
    tokio::select! {
        biased;
        out = fut => Some(out),
        _ = cancel.cancelled() => None,
    }
}

/// How Claude Code's error result starts when a turn was interrupted before
/// the model answered (`[ede_diagnostic] result_type=user …`).
const INTERRUPT_DIAGNOSTIC: &str = "[ede_diagnostic]";

/// Why an agent run ended in an `Error`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Failure {
    /// Anything else: logged as `agent.crashed`.
    Crash,
    /// The CLI couldn't reach its servers (the network, not the agent).
    Offline,
    /// The CLI has no valid credentials (the user's to fix).
    SignedOut,
    /// The CLI's answer to an interrupt: the user pressed Stop.
    Interrupted,
    /// The account hit its usage limit (the user's plan, not a crash).
    Limited,
}

/// The `error.code` of a run that ended because the agent's account hit its
/// usage limit.
pub const AGENT_LIMITED_CODE: &str = "agent.limited";

/// The agent a run's log names (`claude`, `codex`, `gemini`).
fn agent_id(name: &str) -> Option<AgentId> {
    AgentId::ALL.into_iter().find(|a| a.as_str() == name)
}

/// The usage limit an `Error`'s message, its stderr tail or the run's
/// `stderr` says the account hit (`limits::limit_in_error`), preferring the
/// one that tells when it resets. Never read from the agent's own text.
fn limit_in(ev: &AgentEvent, agent: &str, stderr: &str) -> Option<AgentLimit> {
    let AgentEvent::Error {
        message,
        stderr_tail,
    } = ev
    else {
        return None;
    };
    if message.starts_with(INTERRUPT_DIAGNOSTIC) {
        return None;
    }
    let agent = agent_id(agent)?;
    let now = chrono::Local::now();
    let found: Vec<AgentLimit> = [message.as_str(), stderr_tail, stderr]
        .into_iter()
        .filter(|t| !t.is_empty())
        .filter_map(|t| crate::limits::limit_in_error(agent, t, now))
        .collect();
    found
        .iter()
        .find(|l| l.resets_at.is_some())
        .or(found.first())
        .cloned()
}

/// The `Limit` to send right before `ev`: an `Error` that says the account
/// hit its usage limit, unless the run already sent a limited one (the
/// parser's own, from the CLI's structured events, says more).
fn limit_before(
    ev: &AgentEvent,
    agent: &str,
    stderr: &str,
    limited_sent: &mut bool,
) -> Option<AgentEvent> {
    if let AgentEvent::Limit { limit } = ev {
        *limited_sent |= limit.status == LimitStatus::Limited;
        return None;
    }
    if *limited_sent {
        return None;
    }
    let limit = limit_in(ev, agent, stderr)?;
    *limited_sent = true;
    Some(AgentEvent::Limit { limit })
}

/// An `Error` whose message or stderr says the account hit its usage limit
/// stays as the CLI wrote it (`Failure::Limited`). One that says the CLI
/// couldn't reach its servers becomes the plain offline message, and one
/// that says it isn't signed in becomes a sentence with the command to fix
/// it (`codex login`). The raw text moves to `stderr_tail`, which is only
/// logged.
/// Anything else passes through.
fn classify_failure(ev: AgentEvent, agent: &str, stderr: &str) -> (AgentEvent, Failure) {
    let limited = limit_in(&ev, agent, stderr).is_some();
    let AgentEvent::Error {
        message,
        stderr_tail,
    } = ev
    else {
        return (ev, Failure::Crash);
    };
    if message.starts_with(INTERRUPT_DIAGNOSTIC) {
        let ev = AgentEvent::Error {
            message,
            stderr_tail,
        };
        return (ev, Failure::Interrupted);
    }
    if limited {
        // The CLI's own words: they say when it resets, and what to do.
        let ev = AgentEvent::Error {
            message,
            stderr_tail,
        };
        return (ev, Failure::Limited);
    }
    let said = |f: fn(&str) -> bool| f(&message) || f(&stderr_tail) || f(stderr);
    if said(is_connection_failure) {
        let ev = AgentEvent::Error {
            message: offline_message(agent),
            stderr_tail,
        };
        return (ev, Failure::Offline);
    }
    if said(is_auth_failure) {
        let stderr_tail = if stderr_tail.is_empty() {
            message
        } else {
            format!("{message}\n{stderr_tail}")
        };
        let ev = AgentEvent::Error {
            message: signed_out_message(agent),
            stderr_tail,
        };
        return (ev, Failure::SignedOut);
    }
    (
        AgentEvent::Error {
            message,
            stderr_tail,
        },
        Failure::Crash,
    )
}

/// Logs how a run ended: `info` when done, `agent.crashed` with the exit
/// code and the end of stderr when it failed, `agent.offline` (info: the
/// network, not the agent) when it couldn't reach its servers,
/// `agent.limited` (info: the account's plan) when it hit its usage limit, and
/// `agent.signed_out` (info: the user's to fix) when it has no credentials.
fn log_terminal(
    log: &RunLog,
    ev: &AgentEvent,
    exit: Option<(Option<i32>, &str)>,
    failure: Failure,
) {
    match ev {
        AgentEvent::Done { .. } => {
            tracing::info!(agent = %log.agent, duration_ms = log.ms(), "agent run done");
        }
        AgentEvent::Error {
            message,
            stderr_tail,
        } => {
            let (code, tail) = match exit {
                Some((code, tail)) => (code, tail),
                None => (None, stderr_tail.as_str()),
            };
            let tail = tail_of(tail, LOGGED_STDERR_TAIL);
            if failure == Failure::Interrupted {
                tracing::info!(
                    agent = %log.agent,
                    duration_ms = log.ms(),
                    "agent run interrupted"
                );
                return;
            }
            if failure == Failure::Offline {
                tracing::info!(
                    error.code = AGENT_OFFLINE_CODE,
                    agent = %log.agent,
                    agent_version = %log.version,
                    duration_ms = log.ms(),
                    exit_code = code,
                    stderr_tail = tail,
                    "agent couldn't reach its servers"
                );
                return;
            }
            if failure == Failure::Limited {
                tracing::info!(
                    error.code = AGENT_LIMITED_CODE,
                    agent = %log.agent,
                    agent_version = %log.version,
                    duration_ms = log.ms(),
                    exit_code = code,
                    error = %message,
                    "agent account hit its usage limit"
                );
                return;
            }
            if failure == Failure::SignedOut {
                if let Some(hook) = &log.on_signed_out {
                    hook();
                }
                // The raw error (a 401 and its headers) is in `stderr_tail`.
                tracing::info!(
                    error.code = AGENT_SIGNED_OUT_CODE,
                    agent = %log.agent,
                    agent_version = %log.version,
                    duration_ms = log.ms(),
                    exit_code = code,
                    stderr_tail = tail,
                    "agent isn't signed in"
                );
                return;
            }
            tracing::warn!(
                error.code = "agent.crashed",
                agent = %log.agent,
                agent_version = %log.version,
                duration_ms = log.ms(),
                exit_code = code,
                stderr_tail = tail,
                error = %message,
                "agent run failed"
            );
        }
        _ => {}
    }
}

/// The last `max` bytes of `s`, on a char boundary.
fn tail_of(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut i = s.len() - max;
    while !s.is_char_boundary(i) {
        i += 1;
    }
    &s[i..]
}

/// SIGTERM, then up to `GRACE_PERIOD` for a clean exit, else SIGKILL. Signals
/// the whole process group (`process_group(0)` at spawn made the child its
/// own group leader), so a shell command the agent spawned and didn't wait on
/// dies with it instead of lingering as an orphan — and every group under
/// it: Claude Code runs each shell tool call in a session of its own, which
/// the agent's group signal misses (a `while true; do …; sleep …; done` held
/// a stopped turn forever). The tree is read before anything dies (an
/// orphan no longer says whose it was) and again before SIGKILL, so a tool
/// shell that left the agent's group during the grace period dies too.
async fn terminate(child: &mut Child) -> bool {
    use crate::signals::{Signal, descendant_groups, signal_group};
    let Some(pid) = child.id() else {
        // Already reaped.
        return child.wait().await.map(|s| s.success()).unwrap_or(false);
    };
    let mut groups = descendant_groups(pid).await;
    let _ = signal_group(pid, Signal::Term);
    for g in &groups {
        let _ = signal_group(*g, Signal::Term);
    }
    let ok = match tokio::time::timeout(GRACE_PERIOD, child.wait()).await {
        Ok(status) => status.map(|s| s.success()).unwrap_or(false),
        Err(_) => {
            // Read the tree again while the agent still lives: a tool shell
            // forked just before the stop may have moved to a group of its
            // own only after the first read (a slow `exec` + `setsid`), and
            // a kill on the agent's group alone would miss it.
            for g in descendant_groups(pid).await {
                if !groups.contains(&g) {
                    groups.push(g);
                }
            }
            for g in &groups {
                let _ = signal_group(*g, Signal::Kill);
            }
            let _ = signal_group(pid, Signal::Kill);
            let _ = child.start_kill();
            child.wait().await.map(|s| s.success()).unwrap_or(false)
        }
    };
    // Whatever ignored SIGTERM, in its own group or the agent's.
    let _ = signal_group(pid, Signal::Kill);
    for g in &groups {
        let _ = signal_group(*g, Signal::Kill);
    }
    ok
}

/// Appends `chunk` to `tail`, keeping at most `max` trailing bytes —
/// trims as it goes instead of accumulating the whole stream first (the
/// difference between a bounded tail and an unbounded buffer that happens
/// to get truncated at the end).
fn push_capped_tail(tail: &mut Vec<u8>, chunk: &[u8], max: usize) {
    tail.extend_from_slice(chunk);
    if tail.len() > max {
        let excess = tail.len() - max;
        tail.drain(0..excess);
    }
}

/// Replaces the cut-off prefix of an over-long stream-json line with a valid
/// event: the `type`, `subtype`, `id`, `uuid` and `session_id` strings found
/// in the prefix are kept and the content is marked `truncated`. A half
/// JSON line would corrupt the parse; this one never does.
fn truncated_event(prefix: &str) -> String {
    let mut obj = serde_json::Map::new();
    for key in ["type", "subtype", "id", "uuid", "session_id"] {
        if let Some(v) = first_string_field(prefix, key) {
            obj.insert(key.to_string(), serde_json::Value::String(v));
        }
    }
    obj.entry("type")
        .or_insert_with(|| serde_json::Value::String("truncated".into()));
    obj.insert("truncated".into(), serde_json::Value::Bool(true));
    obj.insert(
        "content".into(),
        serde_json::Value::String("[truncated: the line exceeded the size cap]".into()),
    );
    serde_json::Value::Object(obj).to_string()
}

/// The first `"key":"value"` string pair in `text`, value unescaped; `None`
/// when absent or itself cut off.
fn first_string_field(text: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let mut from = 0;
    while let Some(i) = text[from..].find(&needle) {
        let rest = text[from + i + needle.len()..].trim_start();
        if let Some(rest) = rest.strip_prefix(':') {
            let rest = rest.trim_start();
            if rest.starts_with('"') {
                let mut end = 1;
                let b = rest.as_bytes();
                while end < b.len() {
                    match b[end] {
                        b'\\' => end += 2,
                        b'"' => {
                            return serde_json::from_str::<String>(&rest[..=end]).ok();
                        }
                        _ => end += 1,
                    }
                }
                return None;
            }
        }
        from += i + needle.len();
    }
    None
}

/// Reads one `\n`-delimited line, capped at `max` bytes. Operates directly
/// on `reader`'s own buffer (`fill_buf`/`consume`) so a line with no
/// newline in sight is never copied into an ever-growing `Vec` the way
/// `AsyncBufReadExt::lines()` would: bytes beyond `max` are counted (to set
/// `truncated`) and discarded, never stored. Returns `Ok(None)` only at a
/// clean EOF with nothing left to return (including the trailing partial
/// line at EOF, which is still returned once).
async fn read_line_capped<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    max: usize,
) -> std::io::Result<Option<(String, bool)>> {
    let mut buf: Vec<u8> = Vec::new();
    let mut truncated = false;
    let mut any_bytes = false;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            break; // EOF
        }
        any_bytes = true;
        let newline_at = available.iter().position(|&b| b == b'\n');
        let take = newline_at.map_or(available.len(), |p| p + 1);
        let content = &available[..newline_at.unwrap_or(available.len())];
        if buf.len() < max {
            let room = max - buf.len();
            let n = room.min(content.len());
            buf.extend_from_slice(&content[..n]);
            truncated |= content.len() > n;
        } else {
            truncated |= !content.is_empty();
        }
        reader.consume(take);
        if newline_at.is_some() {
            break;
        }
    }
    if !any_bytes {
        return Ok(None);
    }
    Ok(Some((
        String::from_utf8_lossy(&buf).into_owned(),
        truncated,
    )))
}

#[cfg(test)]
mod bounded_io_tests {
    use super::*;
    use tokio::io::BufReader;

    #[test]
    fn capped_tail_never_grows_past_max() {
        let mut tail = Vec::new();
        for _ in 0..1000 {
            push_capped_tail(&mut tail, b"0123456789", 10);
            assert!(tail.len() <= 10);
        }
        assert_eq!(tail, b"0123456789");
    }

    #[tokio::test]
    async fn capped_line_under_the_limit_is_returned_whole() {
        let mut reader = BufReader::new(std::io::Cursor::new(b"hello\nworld\n".to_vec()));
        let (line, truncated) = read_line_capped(&mut reader, 1024).await.unwrap().unwrap();
        assert_eq!(line, "hello");
        assert!(!truncated);
        let (line, truncated) = read_line_capped(&mut reader, 1024).await.unwrap().unwrap();
        assert_eq!(line, "world");
        assert!(!truncated);
        assert!(read_line_capped(&mut reader, 1024).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn a_five_megabyte_json_line_is_read_whole() {
        let big = format!(
            "{{\"type\":\"user\",\"c\":\"{}\"}}\n",
            "x".repeat(5 * 1024 * 1024)
        );
        let mut reader = BufReader::new(big.as_bytes());
        let (line, truncated) = read_line_capped(&mut reader, MAX_STDOUT_LINE_BYTES)
            .await
            .unwrap()
            .unwrap();
        assert!(!truncated);
        assert!(serde_json::from_str::<serde_json::Value>(&line).is_ok());
    }

    #[test]
    fn truncated_line_becomes_a_valid_marked_event() {
        let prefix = r#"{"type":"user","session_id":"s\"1","message":{"content":[{"tool_use_id":"t","content":"aaaa"#;
        let ev: serde_json::Value = serde_json::from_str(&truncated_event(prefix)).unwrap();
        assert_eq!(ev["type"], "user");
        assert_eq!(ev["session_id"], "s\"1");
        assert_eq!(ev["truncated"], true);
        let ev: serde_json::Value = serde_json::from_str(&truncated_event("garbage")).unwrap();
        assert_eq!(ev["type"], "truncated");
    }

    #[tokio::test]
    async fn capped_line_over_the_limit_is_truncated_and_resyncs_on_the_next_line() {
        let input = format!("{}\nsecond\n", "a".repeat(50));
        let mut reader = BufReader::new(std::io::Cursor::new(input.into_bytes()));
        let (line, truncated) = read_line_capped(&mut reader, 10).await.unwrap().unwrap();
        assert_eq!(line, "a".repeat(10));
        assert!(truncated);
        // The overflow is discarded, not buffered — the next call picks up
        // cleanly at the next line rather than returning leftover "a"s.
        let (line, truncated) = read_line_capped(&mut reader, 10).await.unwrap().unwrap();
        assert_eq!(line, "second");
        assert!(!truncated);
    }

    #[test]
    fn an_interrupt_answer_isnt_a_crash() {
        let ev = AgentEvent::Error {
            message: "[ede_diagnostic] result_type=user stop_reason=null".into(),
            stderr_tail: String::new(),
        };
        assert_eq!(classify_failure(ev, "claude", "").1, Failure::Interrupted);
    }

    #[tokio::test]
    async fn trailing_line_without_a_newline_at_eof_is_still_returned_once() {
        let mut reader = BufReader::new(std::io::Cursor::new(b"no newline".to_vec()));
        let (line, truncated) = read_line_capped(&mut reader, 1024).await.unwrap().unwrap();
        assert_eq!(line, "no newline");
        assert!(!truncated);
        assert!(read_line_capped(&mut reader, 1024).await.unwrap().is_none());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn error(message: &str, stderr_tail: &str) -> AgentEvent {
        AgentEvent::Error {
            message: message.into(),
            stderr_tail: stderr_tail.into(),
        }
    }

    #[test]
    fn a_401_becomes_the_sign_in_sentence_and_the_raw_error_is_kept_for_the_log() {
        let raw = "unexpected status 401 Unauthorized: Missing bearer or basic authentication in \
                   header, url: https://api.openai.com/v1/responses, cf-ray: 9a1";
        let (ev, failure) = classify_failure(error(raw, ""), "codex", "");
        assert_eq!(failure, Failure::SignedOut);
        assert_eq!(
            ev,
            error(
                "Codex isn't signed in. Run `codex login` in a terminal.",
                raw
            )
        );
    }

    #[test]
    fn each_agent_gets_its_own_command() {
        let (ev, _) = classify_failure(
            error("Invalid API key · Please run /login", ""),
            "claude",
            "",
        );
        assert_eq!(
            ev,
            error(
                "Claude isn't signed in. Run `claude auth login` in a terminal.",
                "Invalid API key · Please run /login"
            )
        );
        let (ev, failure) =
            classify_failure(error("exit 1", ""), "gemini", "Please set an Auth method");
        assert_eq!(failure, Failure::SignedOut);
        let AgentEvent::Error {
            message,
            stderr_tail,
        } = ev
        else {
            panic!("not an error");
        };
        assert!(
            message.starts_with("Gemini isn't signed in. Run `gemini`"),
            "{message}"
        );
        assert_eq!(stderr_tail, "exit 1");
    }

    #[test]
    fn offline_and_other_errors_are_unchanged() {
        let (ev, failure) = classify_failure(error("fetch failed", ""), "claude", "");
        assert_eq!(failure, Failure::Offline);
        assert_eq!(ev, error(&offline_message("claude"), ""));
        let boom = error("agent exited with 2", "boom");
        assert_eq!(
            classify_failure(boom.clone(), "codex", ""),
            (boom, Failure::Crash)
        );
        let done = AgentEvent::Stalled;
        assert_eq!(
            classify_failure(done.clone(), "codex", "401 Unauthorized"),
            (done, Failure::Crash)
        );
    }

    /// What `run_loop` sends for a parser's events: a `Limit` before an
    /// error that says the account hit its limit, then the classified event.
    fn sent(
        parser: &mut dyn LineParser,
        agent: &str,
        lines: &[&str],
    ) -> Vec<(AgentEvent, Failure)> {
        let mut limited_sent = false;
        let mut out = Vec::new();
        for line in lines {
            for ev in parser.on_line(line) {
                if let Some(limit) = limit_before(&ev, agent, "", &mut limited_sent) {
                    out.push((limit, Failure::Crash));
                }
                out.push(classify_failure(ev, agent, ""));
            }
        }
        out
    }

    #[test]
    fn a_claude_usage_limit_result_sends_a_limit_then_its_own_error() {
        let text = "You've hit your session limit \u{b7} resets 6pm";
        let line = format!(r#"{{"type":"result","is_error":true,"result":"{text}"}}"#);
        let out = sent(&mut crate::claude::ClaudeParser::new(), "claude", &[&line]);
        let [(AgentEvent::Limit { limit }, _), (error, failure)] = &out[..] else {
            panic!("{out:?}");
        };
        assert_eq!(limit.status, LimitStatus::Limited);
        assert!(limit.resets_at.is_some(), "{limit:?}");
        assert_eq!(*failure, Failure::Limited);
        assert_eq!(*error, self::error(text, ""));
    }

    #[test]
    fn a_limit_the_cli_already_sent_isnt_sent_again() {
        let lines: Vec<&str> = include_str!("../tests/fixtures/claude_rate_limited.jsonl")
            .lines()
            .collect();
        let out = sent(&mut crate::claude::ClaudeParser::new(), "claude", &lines);
        let limits: Vec<&AgentLimit> = out
            .iter()
            .filter_map(|(e, _)| match e {
                AgentEvent::Limit { limit } => Some(limit),
                _ => None,
            })
            .collect();
        assert_eq!(limits.len(), 2, "{out:?}");
        assert_eq!(limits[0].status, LimitStatus::Warning);
        assert_eq!(limits[1].status, LimitStatus::Limited);
        assert_eq!(limits[1].resets_at, Some(1_795_003_600_000));
        let (last, failure) = out.last().unwrap();
        assert!(matches!(last, AgentEvent::Error { .. }));
        assert_eq!(*failure, Failure::Limited);
    }

    #[test]
    fn a_warning_doesnt_stand_for_the_limit() {
        let mut limited_sent = false;
        let warning = AgentEvent::Limit {
            limit: AgentLimit {
                status: LimitStatus::Warning,
                resets_at: None,
                window: None,
                used_pct: Some(95.0),
            },
        };
        assert_eq!(limit_before(&warning, "codex", "", &mut limited_sent), None);
        assert!(!limited_sent);
        let ev = error("You\u{2019}ve hit your usage limit.", "");
        assert!(matches!(
            limit_before(&ev, "codex", "", &mut limited_sent),
            Some(AgentEvent::Limit { .. })
        ));
        assert!(limited_sent);
        assert_eq!(limit_before(&ev, "codex", "", &mut limited_sent), None);
    }

    #[test]
    fn a_usage_limit_in_stderr_ends_the_run_limited() {
        let tail = "Error: You\u{2019}ve hit your usage limit. Try again in 3h 5m.";
        let ev = error("codex exited with a non-zero status", tail);
        let mut limited_sent = false;
        let Some(AgentEvent::Limit { limit }) = limit_before(&ev, "codex", tail, &mut limited_sent)
        else {
            panic!("no limit");
        };
        assert!(limit.resets_at.is_some());
        let (ev, failure) = classify_failure(ev, "codex", tail);
        assert_eq!(failure, Failure::Limited);
        assert_eq!(ev, error("codex exited with a non-zero status", tail));
    }

    #[test]
    fn a_gemini_quota_error_ends_the_run_limited() {
        let (_, failure) =
            classify_failure(error("exit 1", ""), "gemini", "429 RESOURCE_EXHAUSTED");
        assert_eq!(failure, Failure::Limited);
    }

    #[test]
    fn no_limit_for_an_unknown_agent_an_interrupt_or_a_claude_api_429() {
        let mut limited_sent = false;
        let text = "You've hit your session limit";
        assert_eq!(
            limit_before(&error(text, ""), "fake", "", &mut limited_sent),
            None
        );
        let interrupt = format!("{INTERRUPT_DIAGNOSTIC} result_type=user {text}");
        assert_eq!(
            limit_before(&error(&interrupt, ""), "claude", "", &mut limited_sent),
            None
        );
        let api = r#"API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}"#;
        assert_eq!(
            limit_before(&error(api, ""), "claude", "", &mut limited_sent),
            None
        );
        assert_eq!(
            classify_failure(error(api, ""), "claude", "").1,
            Failure::Crash
        );
        assert!(!limited_sent);
    }
}
