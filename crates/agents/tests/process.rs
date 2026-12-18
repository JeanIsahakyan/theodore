//! Process lifecycle tests against `tests/fake_agent.sh`: a stand-in for a
//! real CLI so these never touch the network or spend money.

use std::path::PathBuf;
use std::time::Duration;

use theodore_agents::claude::{ClaudeParser, user_message_line};
use theodore_agents::process::{LineParser, SpawnSpec, reap_orphans, spawn_and_stream};
use theodore_ports::agent::{AgentEvent, AgentRun};

fn fake_agent() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fake_agent.sh")
}

/// Minimal parser: `{"line":N}` → `Text`, anything else ignored. Matches
/// `LineParser`'s contract (pure per call) without pulling in a real CLI's
/// schema.
struct EchoParser;

impl LineParser for EchoParser {
    fn on_line(&mut self, line: &str) -> Vec<AgentEvent> {
        if line.trim().is_empty() {
            return vec![];
        }
        vec![AgentEvent::Text {
            text: line.to_string(),
        }]
    }

    fn on_exit(&mut self, success: bool, stderr_tail: &str) -> AgentEvent {
        if success {
            AgentEvent::Done {
                final_text: "done".into(),
                usage: Default::default(),
            }
        } else {
            AgentEvent::Error {
                message: "fake agent exited non-zero".into(),
                stderr_tail: stderr_tail.into(),
            }
        }
    }
}

fn spec(mode: &str, stall_after_ms: u64) -> SpawnSpec {
    spec_with_runtime_cap(mode, stall_after_ms, 0)
}

fn spec_with_runtime_cap(mode: &str, stall_after_ms: u64, max_runtime_ms: u64) -> SpawnSpec {
    SpawnSpec {
        pid_dir: None,
        program: fake_agent(),
        args: vec![mode.to_string()],
        cwd: std::env::temp_dir(),
        env: vec![],
        stall_after_ms,
        max_runtime_ms,
        max_idle_ms: 0,
        max_linger_ms: 0,
        guards: vec![],
        agent: "fake".into(),
        version: None,
        on_signed_out: None,
    }
}

async fn collect(mut rx: tokio::sync::mpsc::Receiver<AgentEvent>) -> Vec<AgentEvent> {
    let mut events = Vec::new();
    while let Some(ev) = rx.recv().await {
        let terminal = matches!(ev, AgentEvent::Done { .. } | AgentEvent::Error { .. });
        events.push(ev);
        if terminal {
            break;
        }
    }
    events
}

#[tokio::test]
async fn normal_run_ends_in_exactly_one_done() {
    let run = spawn_and_stream(spec("normal", 5_000), Box::new(EchoParser)).unwrap();
    let events = collect(run.events).await;
    assert_eq!(
        events,
        vec![
            AgentEvent::Text {
                text: r#"{"line":1}"#.into()
            },
            AgentEvent::Done {
                final_text: "done".into(),
                usage: Default::default(),
            }
        ]
    );
}

#[tokio::test]
async fn crash_exit_becomes_one_error_with_stderr_tail() {
    let run = spawn_and_stream(spec("crash", 5_000), Box::new(EchoParser)).unwrap();
    let events = collect(run.events).await;
    assert_eq!(events.len(), 1);
    match &events[0] {
        AgentEvent::Error {
            message,
            stderr_tail,
        } => {
            assert_eq!(message, "fake agent exited non-zero");
            assert!(
                stderr_tail.contains("something broke"),
                "tail was: {stderr_tail:?}"
            );
        }
        other => panic!("expected Error, got {other:?}"),
    }
}

#[tokio::test]
async fn a_connection_failure_on_stderr_ends_as_offline_not_a_crash() {
    let run = spawn_and_stream(spec("offline", 5_000), Box::new(EchoParser)).unwrap();
    let events = collect(run.events).await;
    match events.as_slice() {
        [
            AgentEvent::Error {
                message,
                stderr_tail,
            },
        ] => {
            assert_eq!(
                message,
                "Couldn't reach Fake's servers — check your connection"
            );
            assert!(stderr_tail.contains("ENOTFOUND"), "{stderr_tail:?}");
        }
        other => panic!("expected one offline Error, got {other:?}"),
    }
}

#[tokio::test]
async fn going_quiet_while_failing_to_connect_ends_the_run_as_offline() {
    // "offline_hang" sleeps 60 s after its connection error: the first
    // stall must end it instead of waiting for the runtime cap.
    let run = spawn_and_stream(spec("offline_hang", 200), Box::new(EchoParser)).unwrap();
    let events = tokio::time::timeout(Duration::from_secs(10), collect(run.events))
        .await
        .expect("an offline stall must end the run well under the agent's own sleep");
    match events.last() {
        Some(AgentEvent::Error { message, .. }) => {
            assert!(message.starts_with("Couldn't reach"), "{message:?}");
        }
        other => panic!("expected an offline Error, got {other:?}"),
    }
}

#[tokio::test]
async fn output_after_a_connection_error_means_it_recovered() {
    // The agent speaks, fails to connect, speaks again (0.5 s on, well
    // under the 3 s stall: stderr and stdout are read separately, so a
    // tight gap could reorder them), then goes silent until the test has
    // seen `Stalled` and lets it finish. Only that first gap is timed.
    let dir = pid_dir("offline-recovered");
    let mut spec = spec_in("offline_recovered", &dir);
    spec.stall_after_ms = 3_000;
    let run = spawn_and_stream(spec, Box::new(EchoParser)).unwrap();
    let mut rx = run.events;
    let mut events = Vec::new();
    while let Some(ev) = rx.recv().await {
        if ev == AgentEvent::Stalled {
            std::fs::write(dir.join("go"), "").unwrap();
        }
        events.push(ev);
    }
    assert!(events.contains(&AgentEvent::Stalled), "{events:?}");
    assert!(
        matches!(events.last(), Some(AgentEvent::Done { .. })),
        "{events:?}"
    );
}

#[tokio::test]
async fn silent_period_emits_stalled_but_keeps_running() {
    // "stall" mode sleeps 1s between its two lines; a 100ms stall threshold
    // must fire at least one `Stalled` without ending the run.
    let run = spawn_and_stream(spec("stall", 100), Box::new(EchoParser)).unwrap();
    let mut rx = run.events;
    let mut saw_stalled = false;
    let mut saw_second_line = false;
    let mut saw_done = false;
    while let Some(ev) = rx.recv().await {
        match ev {
            AgentEvent::Stalled => saw_stalled = true,
            AgentEvent::Text { ref text } if text.contains("\"line\":2") => saw_second_line = true,
            AgentEvent::Done { .. } => {
                saw_done = true;
                break;
            }
            _ => {}
        }
    }
    assert!(saw_stalled, "expected at least one Stalled event");
    assert!(saw_second_line, "run must keep going after a stall");
    assert!(saw_done, "run must still reach a terminal event");
}

#[tokio::test]
async fn cancel_kills_a_hanging_process_well_before_its_own_sleep() {
    let run = spawn_and_stream(spec("hang", 5_000), Box::new(EchoParser)).unwrap();
    let cancel = run.cancel.clone();
    let mut rx = run.events;

    tokio::time::sleep(Duration::from_millis(50)).await;
    cancel.cancel();

    let result = tokio::time::timeout(Duration::from_secs(10), async {
        let mut last = None;
        while let Some(ev) = rx.recv().await {
            last = Some(ev);
        }
        last
    })
    .await;

    let last = result.expect("cancellation must end the run well under fake_agent.sh's 60s sleep");
    assert!(
        matches!(last, Some(AgentEvent::Error { .. })),
        "expected a terminal Error after cancel, got {last:?}"
    );
}

/// A fresh directory for a fake agent's pid files.
fn pid_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("theodore-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn spec_in(mode: &str, dir: &std::path::Path) -> SpawnSpec {
    let mut s = spec(mode, 60_000);
    s.args.push(dir.display().to_string());
    s
}

/// The pid the fake wrote to `dir/name`, once it has.
async fn pid_in(dir: &std::path::Path, name: &str) -> u32 {
    for _ in 0..200 {
        if let Some(pid) = std::fs::read_to_string(dir.join(name))
            .ok()
            .and_then(|s| s.trim().parse().ok())
        {
            return pid;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("no pid in {}", dir.join(name).display());
}

/// `ps`'s state of `pid`: `None` once it is gone (reaped), `Some("Z…")` for
/// a zombie.
fn state(pid: u32) -> Option<String> {
    let out = std::process::Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// Waits up to `secs` for `pid` to be gone: reaped, not a zombie.
async fn gone_within(pid: u32, secs: u64) -> bool {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    while tokio::time::Instant::now() < deadline {
        if state(pid).is_none() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

fn kill(pid: u32) {
    let _ = std::process::Command::new("kill")
        .args(["-KILL", &pid.to_string()])
        .stderr(std::process::Stdio::null())
        .status();
}

/// The hang a stopped space kept: the watcher stopped reading, the runner
/// waited to send into the full channel and never saw the cancel.
#[tokio::test]
async fn cancel_ends_a_run_whose_events_nobody_reads() {
    let dir = pid_dir("flood");
    let run = spawn_and_stream(spec_in("flood", &dir), Box::new(EchoParser)).unwrap();
    let agent = pid_in(&dir, "agent").await;
    // Far more than the channel holds, none of it read.
    tokio::time::sleep(Duration::from_millis(500)).await;
    run.cancel.cancel();
    let ended = gone_within(agent, 10).await;
    if !ended {
        kill(agent);
    }
    drop(run);
    assert!(ended, "the process outlived its cancel: {:?}", state(agent));
}

/// Stop on an agent that ignores the first signal, blocked on a tool shell
/// that sits in a session of its own and ignores SIGTERM too (a `while true;
/// do gh run view …; sleep …; done`): both are gone, and the run ends.
#[tokio::test]
async fn cancel_kills_the_agent_and_a_tool_shell_in_its_own_group() {
    stop_kills_agent_and_tool("stubborn").await;
}

/// The same with a tool shell that leaves the agent's group only after the
/// stop's SIGTERM: the SIGKILL still finds it.
#[tokio::test]
async fn cancel_kills_a_tool_shell_that_left_the_group_after_sigterm() {
    stop_kills_agent_and_tool("stubborn_late").await;
}

async fn stop_kills_agent_and_tool(mode: &str) {
    let dir = pid_dir(mode);
    let mut run = spawn_and_stream(spec_in(mode, &dir), Box::new(EchoParser)).unwrap();
    let agent = pid_in(&dir, "agent").await;
    let tool = pid_in(&dir, "tool").await;
    assert!(matches!(
        run.events.recv().await,
        Some(AgentEvent::Text { .. })
    ));
    run.cancel.cancel();
    let ended = tokio::time::timeout(Duration::from_secs(15), async {
        while run.events.recv().await.is_some() {}
    })
    .await
    .is_ok();
    let agent_gone = gone_within(agent, 5).await;
    let tool_gone = gone_within(tool, 5).await;
    kill(tool);
    kill(agent);
    assert!(ended, "the run's events never ended");
    assert!(
        agent_gone,
        "the agent outlived the stop: {:?}",
        state(agent)
    );
    assert!(
        tool_gone,
        "the tool shell outlived the stop: {:?}",
        state(tool)
    );
}

/// The agent killed from outside while something it started keeps stdout
/// open: reaped (no zombie), what it left killed, and the run ends failed.
#[tokio::test]
async fn an_agent_killed_from_outside_is_reaped_and_its_run_ends() {
    let dir = pid_dir("leaky");
    let mut run = spawn_and_stream(spec_in("leaky", &dir), Box::new(EchoParser)).unwrap();
    let agent = pid_in(&dir, "agent").await;
    let tool = pid_in(&dir, "tool").await;
    assert!(matches!(
        run.events.recv().await,
        Some(AgentEvent::Text { .. })
    ));
    let _ = std::process::Command::new("kill")
        .args(["-TERM", &agent.to_string()])
        .status();
    let last = tokio::time::timeout(Duration::from_secs(10), async {
        let mut last = None;
        while let Some(ev) = run.events.recv().await {
            last = Some(ev);
        }
        last
    })
    .await;
    let agent_gone = gone_within(agent, 5).await;
    let tool_gone = gone_within(tool, 5).await;
    kill(tool);
    let last = last.expect("the run kept going on a dead agent");
    assert!(matches!(last, Some(AgentEvent::Error { .. })), "{last:?}");
    assert!(agent_gone, "the agent stayed a zombie: {:?}", state(agent));
    assert!(tool_gone, "what it left kept running: {:?}", state(tool));
}

#[tokio::test]
async fn exactly_one_terminal_event_even_with_extra_output_after() {
    // Regression guard: terminal-event dedup lives in the run loop, not in
    // any one parser, so exercise it here instead of per-CLI.
    let run = spawn_and_stream(spec("normal", 5_000), Box::new(EchoParser)).unwrap();
    let events = collect(run.events).await;
    let terminals = events
        .iter()
        .filter(|e| matches!(e, AgentEvent::Done { .. } | AgentEvent::Error { .. }))
        .count();
    assert_eq!(terminals, 1);
}

#[tokio::test]
async fn stderr_tail_is_bounded_even_for_output_far_larger_than_the_cap() {
    // Regression guard for the `read_to_end`-before-trimming bug: this
    // writes ~20KB to stderr, five times the 4KB tail, so a reintroduced
    // unbounded buffer would still "pass" functionally but defeat the point.
    let run = spawn_and_stream(spec("bigstderr", 5_000), Box::new(EchoParser)).unwrap();
    let events = collect(run.events).await;
    match events.last() {
        Some(AgentEvent::Error { stderr_tail, .. }) => {
            assert!(
                stderr_tail.len() <= 4096,
                "tail was {} bytes",
                stderr_tail.len()
            );
            assert!(
                stderr_tail.ends_with("END"),
                "tail must keep the most recent bytes: {stderr_tail:?}"
            );
        }
        other => panic!("expected a terminal Error, got {other:?}"),
    }
}

#[tokio::test]
async fn long_stdout_line_under_the_cap_arrives_whole() {
    let run = spawn_and_stream(spec("bigline", 5_000), Box::new(EchoParser)).unwrap();
    let events = collect(run.events).await;
    let text = events
        .iter()
        .find_map(|e| match e {
            AgentEvent::Text { text } => Some(text.clone()),
            _ => None,
        })
        .expect("expected a Text event for the oversized line");
    assert_eq!(
        text.len(),
        3_000_000,
        "a line under MAX_STDOUT_LINE_BYTES must arrive whole"
    );
    assert!(matches!(events.last(), Some(AgentEvent::Done { .. })));
}

#[tokio::test]
async fn runtime_cap_terminates_a_hanging_process_well_before_its_own_sleep() {
    // "hang" sleeps 60s; a 100ms cap must end it long before that, the same
    // way `cancel` does, but driven by the cap instead of an explicit cancel.
    let run = spawn_and_stream(
        spec_with_runtime_cap("hang", 5_000, 100),
        Box::new(EchoParser),
    )
    .unwrap();
    let result = tokio::time::timeout(Duration::from_secs(10), collect(run.events)).await;
    let events = result.expect("the runtime cap must end the run well under 10s");
    match events.last() {
        Some(AgentEvent::Error { message, .. }) => {
            assert!(
                message.contains("agents.max_runtime_ms"),
                "expected a maximum-run-time message, got {message:?}"
            );
        }
        other => panic!("expected a terminal Error, got {other:?}"),
    }
}

/// Time is the runtime's, paused: the hour of silence passes at once (the
/// runtime advances it when every task waits), so nothing really waits.
#[tokio::test(start_paused = true)]
async fn an_hour_without_output_ends_the_turn_as_inactivity() {
    let mut spec = spec_with_runtime_cap("hang", 5_000, 8 * 60 * 60 * 1000);
    spec.max_idle_ms = 60 * 60 * 1000;
    let started = tokio::time::Instant::now();
    let run = spawn_and_stream(spec, Box::new(EchoParser)).unwrap();
    let events = collect(run.events).await;
    match events.last() {
        Some(AgentEvent::Error { message, .. }) => {
            assert!(message.contains("no output for 1 h"), "{message}");
            assert!(message.contains("agents.inactivity_cap_ms"), "{message}");
        }
        other => panic!("expected a terminal Error, got {other:?}"),
    }
    // Ended by the inactivity cap, not the 8 h one.
    assert!(started.elapsed() < Duration::from_secs(2 * 60 * 60));
}

#[tokio::test(start_paused = true)]
async fn the_absolute_cap_ends_a_turn_even_when_the_idle_cap_is_off() {
    let mut spec = spec_with_runtime_cap("hang", 5_000, 8 * 60 * 60 * 1000);
    spec.max_idle_ms = 0;
    let run = spawn_and_stream(spec, Box::new(EchoParser)).unwrap();
    let events = collect(run.events).await;
    match events.last() {
        Some(AgentEvent::Error { message, .. }) => {
            assert!(message.contains("8 h"), "{message}");
            assert!(message.contains("agents.max_runtime_ms"), "{message}");
        }
        other => panic!("expected a terminal Error, got {other:?}"),
    }
}

#[tokio::test]
async fn reap_orphans_is_async_and_cleans_up_stale_markers() {
    // `reap_orphans` is `async` precisely so its `ps`/`kill` calls (now
    // `tokio::process`, not `std::process`) never block the executing
    // worker thread; this just exercises it as an async fn end to end.
    let dir = tempfile::tempdir().unwrap();
    // A pid astronomically unlikely to be a real, running process.
    std::fs::write(dir.path().join("999999999"), "claude").unwrap();

    let killed = reap_orphans(dir.path()).await;

    assert_eq!(killed, 0, "no live process should match that pid");
    assert!(
        !dir.path().join("999999999").exists(),
        "the stale marker must be removed regardless"
    );
}

// ── stdin input (steerable runs) ─────────────────────────────────────────

fn steerable(
    work_secs: &str,
) -> (
    theodore_ports::agent::AgentRun,
    theodore_ports::agent::Steer,
) {
    let (steer, messages) = theodore_ports::agent::Steer::channel();
    let input = theodore_agents::process::Input {
        first: user_message_line("first"),
        messages,
        encode: user_message_line,
        encode_control: theodore_agents::claude::control_request_line,
    };
    let spec = SpawnSpec {
        program: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fake_claude_stream.sh"),
        args: vec![work_secs.to_string()],
        ..spec("normal", 5_000)
    };
    let run = theodore_agents::process::spawn_with_input(
        spec,
        Box::new(ClaudeParser::with_stdin_input()),
        input,
    )
    .unwrap();
    (run, steer)
}

fn final_text(events: &[AgentEvent]) -> String {
    match events.last() {
        Some(AgentEvent::Done { final_text, .. }) => final_text.clone(),
        other => panic!("expected Done last, got {other:?}"),
    }
}

#[tokio::test]
async fn a_steered_message_joins_the_running_turn() {
    let (run, steer) = steerable("1");
    assert!(steer.send("second".into()).await, "the run took it");
    let events = tokio::time::timeout(Duration::from_secs(10), collect(run.events))
        .await
        .expect("the run ends once both are answered");
    assert_eq!(final_text(&events), "turn 1 took 2");
    assert!(
        !steer.send("too late".into()).await,
        "a finished run refuses"
    );
}

#[tokio::test]
async fn an_unsteered_run_ends_after_its_one_turn() {
    let (run, _steer) = steerable("1");
    let events = tokio::time::timeout(Duration::from_secs(10), collect(run.events))
        .await
        .expect("stdin closes after the result");
    assert_eq!(final_text(&events), "turn 1 took 1");
}

fn task_run(mode: &str, max_linger_ms: u64) -> (AgentRun, theodore_ports::agent::Steer) {
    let (steer, messages) = theodore_ports::agent::Steer::channel();
    let input = theodore_agents::process::Input {
        first: user_message_line("first"),
        messages,
        encode: user_message_line,
        encode_control: theodore_agents::claude::control_request_line,
    };
    let spec = SpawnSpec {
        program: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fake_claude_tasks.sh"),
        args: vec![mode.to_string()],
        max_linger_ms,
        ..spec("normal", 60_000)
    };
    let run = theodore_agents::process::spawn_with_input(
        spec,
        Box::new(ClaudeParser::with_stdin_input()),
        input,
    )
    .unwrap();
    (run, steer)
}

async fn until_done(run: &mut AgentRun) -> Vec<AgentEvent> {
    let mut events = Vec::new();
    while let Some(e) = tokio::time::timeout(Duration::from_secs(10), run.events.recv())
        .await
        .expect("events in time")
    {
        let done = matches!(e, AgentEvent::Done { .. });
        events.push(e);
        if done {
            break;
        }
    }
    events
}

/// The rest of a run's events, once it ends.
async fn to_the_end(run: &mut AgentRun) -> Vec<AgentEvent> {
    let mut events = Vec::new();
    while let Some(e) = tokio::time::timeout(Duration::from_secs(10), run.events.recv())
        .await
        .expect("the run ends in time")
    {
        events.push(e);
    }
    events
}

/// Stop's request and response: the process stays until it's answered, then
/// with the last task gone stdin closes and the run ends.
#[tokio::test]
async fn stopping_the_last_task_answers_then_ends_the_process() {
    let (mut run, steer) = task_run("stop", 60_000);
    let turn = until_done(&mut run).await;
    assert!(turn.contains(&AgentEvent::Lingering), "{turn:?}");
    steer.stop_task("t1").await.expect("the CLI answered");
    let rest = to_the_end(&mut run).await;
    assert!(rest.iter().any(|e| matches!(
        e,
        AgentEvent::TaskEnded { status, .. } if status == "stopped"
    )));
    // Nothing more can be written to it.
    assert!(steer.stop_task("t1").await.is_err());
}

/// A task ending by itself: the CLI's own turn on the same process, with a
/// `Done` of its own, and the process ends once nothing's left.
#[tokio::test]
async fn a_task_ending_by_itself_starts_a_turn_on_the_same_process() {
    let (mut run, _steer) = task_run("natural", 60_000);
    until_done(&mut run).await;
    let follow = until_done(&mut run).await;
    assert!(follow.contains(&AgentEvent::FollowUp));
    assert!(matches!(
        follow.last(),
        Some(AgentEvent::Done { final_text, .. }) if final_text == "it finished"
    ));
    // Nothing left: the process closes (no reply expected from "completed"
    // after its reply already came, idle) without another `Done`.
    assert!(
        !to_the_end(&mut run)
            .await
            .iter()
            .any(|e| matches!(e, AgentEvent::Done { .. }))
    );
}

/// A message of yours goes down the same stdin; the first task keeps running.
#[tokio::test]
async fn a_message_on_a_lingering_process_is_a_turn_of_the_same_process() {
    let (mut run, steer) = task_run("message", 60_000);
    until_done(&mut run).await;
    assert!(steer.send("second".into()).await);
    let turn = until_done(&mut run).await;
    assert!(turn.iter().all(|e| *e != AgentEvent::FollowUp), "{turn:?}");
    assert!(matches!(
        turn.last(),
        Some(AgentEvent::Done { final_text, .. }) if final_text == "second answer"
    ));
    run.cancel.cancel();
    to_the_end(&mut run).await;
}

/// The linger cap: a task that never ends stops the process, and says so.
#[tokio::test]
async fn a_forgotten_task_hits_the_linger_cap() {
    let (mut run, _steer) = task_run("hang", 300);
    until_done(&mut run).await;
    let rest = to_the_end(&mut run).await;
    assert!(rest.contains(&AgentEvent::TasksCapped), "{rest:?}");
}

/// The process dies while tasks run: the events end, no error for a turn
/// that wasn't open.
#[tokio::test]
async fn a_crash_while_lingering_ends_the_events_quietly() {
    let (mut run, _steer) = task_run("crash", 60_000);
    until_done(&mut run).await;
    let rest = to_the_end(&mut run).await;
    assert!(
        rest.iter().all(|e| !matches!(e, AgentEvent::Error { .. })),
        "{rest:?}"
    );
}
