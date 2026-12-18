//! A turn's two time limits (docs/spaces.md "Turn time limits"):
//!
//! ```text
//! turn start ───────────────────────────────────────────────▶ time
//!   │  output   output          output                          │
//!   ▼    ▼        ▼               ▼                             ▼
//!   ├────┴────────┴───────────────┴──── silent ─────▶ inactivity cap: no output for N
//!   └─────────────────────────────────────────────────▶ absolute cap: N since the start
//! ```
//!
//! A turn that keeps producing output (a CI wait that prints, a test run)
//! is never cut for its length alone; only the absolute cap ends it, and
//! it is generous. The clock is passed in, so the tests move time by
//! adding durations: nothing waits.

use std::time::Duration;

use tokio::time::Instant;

/// Which limit ended a turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CapHit {
    /// No output for the inactivity cap.
    Inactivity,
    /// The turn ran for the absolute cap.
    Absolute,
}

impl CapHit {
    /// The `cap` attribute of the `agent.timed_out` log record.
    pub fn as_str(self) -> &'static str {
        match self {
            CapHit::Inactivity => "inactivity",
            CapHit::Absolute => "absolute",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Caps {
    inactivity: Option<Duration>,
    absolute: Option<Duration>,
    /// `None`: no turn is open (a process kept for background tasks), no
    /// cap runs.
    turn: Option<Turn>,
}

#[derive(Debug, Clone, Copy)]
struct Turn {
    started: Instant,
    last_activity: Instant,
}

fn limit(ms: u64) -> Option<Duration> {
    (ms > 0).then(|| Duration::from_millis(ms))
}

impl Caps {
    /// `0` disables a limit. A turn is open from `now`.
    pub fn new(inactivity_ms: u64, absolute_ms: u64, now: Instant) -> Self {
        Caps {
            inactivity: limit(inactivity_ms),
            absolute: limit(absolute_ms),
            turn: Some(Turn {
                started: now,
                last_activity: now,
            }),
        }
    }

    /// A turn opened (both clocks start over) or closed (none runs).
    pub fn set_turn(&mut self, open: bool, now: Instant) {
        self.turn = open.then_some(Turn {
            started: now,
            last_activity: now,
        });
    }

    /// The agent produced output or ran a tool.
    pub fn activity(&mut self, now: Instant) {
        if let Some(t) = &mut self.turn {
            t.last_activity = now;
        }
    }

    /// The next limit to come due and when; `None` with no turn or no limit.
    pub fn next(&self) -> Option<(Instant, CapHit)> {
        let t = self.turn?;
        let idle = self
            .inactivity
            .map(|d| (t.last_activity + d, CapHit::Inactivity));
        let abs = self.absolute.map(|d| (t.started + d, CapHit::Absolute));
        match (idle, abs) {
            (Some(i), Some(a)) => Some(if a.0 <= i.0 { a } else { i }),
            (i, a) => i.or(a),
        }
    }

    /// The limit that is due at `now`, if any.
    pub fn due(&self, now: Instant) -> Option<CapHit> {
        self.next().filter(|(at, _)| *at <= now).map(|(_, hit)| hit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: u64 = 60_000;

    fn at(t0: Instant, minutes: u64) -> Instant {
        t0 + Duration::from_millis(minutes * MIN)
    }

    fn caps(t0: Instant) -> Caps {
        // 60 min of silence, 8 h in all.
        Caps::new(60 * MIN, 8 * 60 * MIN, t0)
    }

    #[test]
    fn silence_ends_a_turn_after_the_inactivity_cap() {
        let t0 = Instant::now();
        let c = caps(t0);
        assert_eq!(c.due(at(t0, 59)), None);
        assert_eq!(c.due(at(t0, 60)), Some(CapHit::Inactivity));
    }

    #[test]
    fn output_pushes_the_inactivity_cap_out_so_a_long_turn_lives() {
        let t0 = Instant::now();
        let mut c = caps(t0);
        // Output every 30 minutes for 7 hours: far past the old 60-minute
        // wall-clock cap, never 60 minutes of silence.
        for m in (30..=420).step_by(30) {
            assert_eq!(c.due(at(t0, m)), None, "minute {m}");
            c.activity(at(t0, m));
        }
        assert_eq!(c.due(at(t0, 479)), None);
        assert_eq!(c.due(at(t0, 480 - 1)), None);
    }

    #[test]
    fn the_absolute_cap_ends_a_turn_that_never_goes_quiet() {
        let t0 = Instant::now();
        let mut c = caps(t0);
        for m in (10..480).step_by(10) {
            c.activity(at(t0, m));
            assert_eq!(c.due(at(t0, m)), None, "minute {m}");
        }
        c.activity(at(t0, 479));
        assert_eq!(c.due(at(t0, 480)), Some(CapHit::Absolute));
    }

    #[test]
    fn whichever_is_due_first_is_the_one_reported() {
        let t0 = Instant::now();
        // The absolute cap is shorter than the inactivity cap.
        let c = Caps::new(60 * MIN, 30 * MIN, t0);
        assert_eq!(c.due(at(t0, 30)), Some(CapHit::Absolute));
        assert_eq!(c.next().unwrap().1, CapHit::Absolute);
    }

    #[test]
    fn zero_disables_a_limit() {
        let t0 = Instant::now();
        let no_idle = Caps::new(0, 8 * 60 * MIN, t0);
        assert_eq!(no_idle.due(at(t0, 479)), None);
        assert_eq!(no_idle.due(at(t0, 480)), Some(CapHit::Absolute));
        let no_abs = Caps::new(60 * MIN, 0, t0);
        assert_eq!(no_abs.due(at(t0, 60)), Some(CapHit::Inactivity));
        let none = Caps::new(0, 0, t0);
        assert_eq!(none.next(), None);
    }

    #[test]
    fn no_open_turn_no_cap_and_a_new_turn_starts_both_clocks_over() {
        let t0 = Instant::now();
        let mut c = caps(t0);
        c.set_turn(false, at(t0, 5));
        assert_eq!(c.due(at(t0, 600)), None);
        c.set_turn(true, at(t0, 600));
        assert_eq!(c.due(at(t0, 659)), None);
        assert_eq!(c.due(at(t0, 660)), Some(CapHit::Inactivity));
    }
}
