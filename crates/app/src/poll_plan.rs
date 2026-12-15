//! Which open PR the poller asks the host about, and how often (plan §6.6,
//! "API budget"). Pure: the poller feeds it the clock, the window's focus
//! and the host budget.
//!
//! Only the PR on screen is polled. A PR in a background tab is never
//! polled: the inbox's own query (one search or one notifications call)
//! keeps its row fresh, and looking at it again refreshes it once
//! (`touch`).
//!
//! ```text
//! PR                          beat
//! on screen, window focused   15 s
//! on screen, unfocused        2 min
//! any other                   never; one refresh when it comes on screen
//! merged / closed             never, until looked at again
//!
//! looking at a PR (open, switch tab, window regains focus)
//!   └─ last asked ≥ 10 s ago ─▶ one conditional refresh now
//!
//! budget      Normal                  as above
//!             Low  (< 10 % left)      on screen, once a minute
//!             Paused { until }        nothing, until the reset
//! ```

use std::collections::HashMap;

use theodore_domain::PrId;

pub(crate) const FOREGROUND_MS: i64 = 15_000;
/// The on-screen PR's beat while the window is in the background.
pub(crate) const UNFOCUSED_MS: i64 = 2 * 60_000;
/// The on-screen PR's beat while the quota is low.
pub(crate) const LOW_BUDGET_FOREGROUND_MS: i64 = 60_000;
/// Looking at a PR refreshes it unless it was asked about this recently.
pub(crate) const REFRESH_ON_LOOK_AFTER_MS: i64 = 10_000;

/// What the host quota allows right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Budget {
    Normal,
    /// Under a tenth of the window left: only the PR on screen, slowly.
    Low,
    /// The host said to wait (or the quota is spent): no calls at all
    /// until then (ms since the epoch).
    Paused {
        until: i64,
    },
}

#[derive(Debug, Clone)]
struct Entry {
    last_polled: Option<i64>,
    /// Merged or closed as of the last poll: nothing left to watch.
    finished: bool,
}

#[derive(Debug, Default)]
pub(crate) struct PollPlan {
    prs: HashMap<PrId, Entry>,
    /// The PR the user looked at last.
    foreground: Option<PrId>,
}

impl PollPlan {
    /// The user opened or looked at `pr`: it is the on-screen one now, and
    /// refreshed once at once unless it was asked about just now. Looking
    /// again at the PR already on screen adds nothing (its beat covers it).
    pub(crate) fn touch(&mut self, pr: &PrId, now: i64) {
        let switched = self.foreground.as_ref() != Some(pr);
        let e = self.prs.entry(pr.clone()).or_insert(Entry {
            // Just opened: its fetch is the first poll.
            last_polled: Some(now),
            finished: false,
        });
        if e.finished && Self::stale(e, now) {
            e.finished = false;
            e.last_polled = None;
        } else if switched && Self::stale(e, now) {
            e.last_polled = None;
        }
        self.foreground = Some(pr.clone());
    }

    /// The window came back to the front: the PR on screen is refreshed
    /// once, unless it was asked about just now.
    pub(crate) fn refocused(&mut self, now: i64) {
        let Some(pr) = self.foreground.clone() else {
            return;
        };
        if let Some(e) = self.prs.get_mut(&pr)
            && Self::stale(e, now)
        {
            e.last_polled = None;
        }
    }

    fn stale(e: &Entry, now: i64) -> bool {
        e.last_polled
            .is_none_or(|at| now - at >= REFRESH_ON_LOOK_AFTER_MS)
    }

    /// Keeps the plan to the PRs open this session: new ones start as just
    /// asked about, gone ones are dropped.
    pub(crate) fn sync_open<'a>(&mut self, open: impl Iterator<Item = &'a PrId>, now: i64) {
        let open: Vec<&PrId> = open.collect();
        self.prs.retain(|pr, _| open.contains(&pr));
        for pr in open {
            self.prs.entry(pr.clone()).or_insert(Entry {
                last_polled: Some(now),
                finished: false,
            });
        }
        if self
            .foreground
            .as_ref()
            .is_some_and(|f| !self.prs.contains_key(f))
        {
            self.foreground = None;
        }
    }

    pub(crate) fn polled(&mut self, pr: &PrId, now: i64) {
        if let Some(e) = self.prs.get_mut(pr) {
            e.last_polled = Some(now);
        }
    }

    /// The PR is merged or closed: not polled again until touched.
    pub(crate) fn finished(&mut self, pr: &PrId) {
        if let Some(e) = self.prs.get_mut(pr) {
            e.finished = true;
        }
    }

    /// The host is back after being unreachable: the polls it skipped are
    /// made up at once.
    pub(crate) fn all_due(&mut self) {
        for e in self.prs.values_mut() {
            e.last_polled = None;
        }
    }

    fn interval(budget: Budget, focused: bool) -> Option<i64> {
        match budget {
            Budget::Paused { .. } => None,
            Budget::Low => Some(LOW_BUDGET_FOREGROUND_MS),
            Budget::Normal if focused => Some(FOREGROUND_MS),
            Budget::Normal => Some(UNFOCUSED_MS),
        }
    }

    /// The PRs to poll now: at most the one on screen.
    pub(crate) fn due(&self, now: i64, budget: Budget, focused: bool) -> Vec<PrId> {
        let Some(pr) = self.foreground.as_ref() else {
            return Vec::new();
        };
        let Some(e) = self.prs.get(pr).filter(|e| !e.finished) else {
            return Vec::new();
        };
        let Some(every) = Self::interval(budget, focused) else {
            return Vec::new();
        };
        let ready = e.last_polled.is_none_or(|at| now - at >= every);
        // Looked at (never asked, or asked for before the beat): at once.
        if ready || e.last_polled.is_none() {
            vec![pr.clone()]
        } else {
            Vec::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pr(n: u64) -> PrId {
        PrId(format!("github:acme/widgets#{n}"))
    }

    /// Polls `plan` every second for `secs`, counting polls per PR.
    fn simulate(
        plan: &mut PollPlan,
        from: i64,
        secs: i64,
        budget: Budget,
        focused: bool,
    ) -> HashMap<PrId, u32> {
        let mut counts = HashMap::new();
        for s in 0..secs {
            let now = from + s * 1000;
            for p in plan.due(now, budget, focused) {
                plan.polled(&p, now);
                *counts.entry(p).or_insert(0) += 1;
            }
        }
        counts
    }

    #[test]
    fn only_the_pr_on_screen_is_polled_and_the_others_never() {
        let mut plan = PollPlan::default();
        let open = [pr(1), pr(2), pr(3), pr(4), pr(5)];
        plan.sync_open(open.iter(), 0);
        plan.touch(&pr(3), 0);

        let counts = simulate(&mut plan, 0, 3600, Budget::Normal, true);
        assert_eq!(
            counts[&pr(3)],
            239,
            "15 s (the first is the fetch that opened it)"
        );
        assert_eq!(counts.len(), 1, "no background PR is polled: {counts:?}");
    }

    #[test]
    fn nothing_is_polled_before_a_pr_is_on_screen() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2)].iter(), 0);
        assert!(simulate(&mut plan, 0, 3600, Budget::Normal, true).is_empty());
    }

    #[test]
    fn looking_at_another_pr_refreshes_it_once_and_moves_the_beat() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2)].iter(), 0);
        plan.touch(&pr(1), 0);
        simulate(&mut plan, 0, 60, Budget::Normal, true);

        // PR 2 was last asked about at 0: looking at it refreshes it now.
        plan.touch(&pr(2), 60_000);
        assert_eq!(plan.due(60_000, Budget::Normal, true), vec![pr(2)]);
        let counts = simulate(&mut plan, 60_000, 60, Budget::Normal, true);
        assert_eq!(counts[&pr(2)], 4, "now, then every 15 s");
        assert!(!counts.contains_key(&pr(1)));
    }

    #[test]
    fn looking_at_a_pr_asked_about_just_now_adds_no_request() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2)].iter(), 0);
        plan.touch(&pr(1), 0);
        plan.polled(&pr(2), 55_000);
        plan.touch(&pr(2), 60_000);
        assert!(plan.due(60_000, Budget::Normal, true).is_empty());
        // The PR already on screen: every action on it touches it again.
        plan.polled(&pr(2), 100_000);
        plan.touch(&pr(2), 130_000);
        plan.polled(&pr(2), 130_000);
        plan.touch(&pr(2), 131_000);
        assert!(plan.due(131_000, Budget::Normal, true).is_empty());
    }

    #[test]
    fn the_window_coming_back_refreshes_the_pr_on_screen_once() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2)].iter(), 0);
        plan.touch(&pr(1), 0);
        // Unfocused: the beat is 2 min.
        let counts = simulate(&mut plan, 0, 600, Budget::Normal, false);
        assert_eq!(counts[&pr(1)], 4, "every 2 min after the open: {counts:?}");
        plan.polled(&pr(1), 600_000);

        // Back in front a minute later: one refresh, then the 15 s beat.
        plan.refocused(660_000);
        assert_eq!(plan.due(660_000, Budget::Normal, true), vec![pr(1)]);
        plan.polled(&pr(1), 660_000);
        // Back again at once (a blur and a focus): nothing more.
        plan.refocused(662_000);
        assert!(plan.due(662_000, Budget::Normal, true).is_empty());
    }

    #[test]
    fn a_finished_pr_is_left_alone_until_looked_at() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2)].iter(), 0);
        plan.touch(&pr(1), 0);
        simulate(&mut plan, 0, 20, Budget::Normal, true);
        plan.finished(&pr(1));
        plan.finished(&pr(2));

        assert!(simulate(&mut plan, 20_000, 600, Budget::Normal, true).is_empty());

        plan.touch(&pr(1), 700_000);
        assert_eq!(plan.due(700_000, Budget::Normal, true), vec![pr(1)]);
    }

    #[test]
    fn a_closed_tab_drops_out_of_the_plan() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2)].iter(), 0);
        plan.touch(&pr(2), 0);
        plan.sync_open([pr(1)].iter(), 1_000);
        assert!(plan.foreground.is_none());
        assert!(plan.due(1_000_000, Budget::Normal, true).is_empty());
    }

    #[test]
    fn a_low_budget_polls_only_the_screen_and_only_each_minute() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2), pr(3)].iter(), 0);
        plan.touch(&pr(1), 0);
        let counts = simulate(&mut plan, 0, 600, Budget::Low, true);
        assert_eq!(counts[&pr(1)], 9);
        assert!(!counts.contains_key(&pr(2)) && !counts.contains_key(&pr(3)));
    }

    #[test]
    fn a_paused_budget_polls_nothing_and_resumes_after() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1)].iter(), 0);
        plan.touch(&pr(1), 0);
        let paused = Budget::Paused { until: 600_000 };
        assert!(simulate(&mut plan, 0, 600, paused, true).is_empty());
        assert_eq!(plan.due(600_000, Budget::Normal, true), vec![pr(1)]);
    }

    #[test]
    fn everything_is_due_again_after_an_outage_but_only_the_screen_is_asked() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2)].iter(), 0);
        plan.touch(&pr(2), 0);
        assert!(
            plan.due(0, Budget::Normal, true).is_empty(),
            "opening was the first poll"
        );
        plan.all_due();
        assert_eq!(plan.due(0, Budget::Normal, true), vec![pr(2)]);
        plan.polled(&pr(2), 0);
        assert!(plan.due(1_000, Budget::Normal, true).is_empty());
    }
}
