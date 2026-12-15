//! Which open PRs the poller asks the host about, and how often (plan §6.6,
//! "API budget"). Pure: the poller feeds it the clock and the host budget.
//!
//! Every PR opened this session used to be polled every 15 s, for as long as
//! the app ran. Only the one on screen needs that; the others are kept
//! fresh on a slower beat, and a PR that is done is left alone.
//!
//! ```text
//! tier        who                                   every
//! foreground  the PR touched last (open/revision)   15 s
//! warm        touched in the last 30 min            2 min
//! cold        anything older                        5 min
//! finished    merged or closed                      never (until touched)
//!
//! budget      Normal                  as above
//!             Low  (< 10 % left)      foreground 60 s, the rest paused
//!             Paused { until }        nothing, until the reset
//! ```

use std::collections::HashMap;

use theodore_domain::PrId;

pub(crate) const FOREGROUND_MS: i64 = 15_000;
pub(crate) const WARM_MS: i64 = 2 * 60_000;
pub(crate) const COLD_MS: i64 = 5 * 60_000;
/// How long after it was last touched a PR still counts as warm.
pub(crate) const WARM_WINDOW_MS: i64 = 30 * 60_000;
/// The on-screen PR's beat while the quota is low.
pub(crate) const LOW_BUDGET_FOREGROUND_MS: i64 = 60_000;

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
    touched: i64,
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
    /// polled at once if it had been left alone.
    pub(crate) fn touch(&mut self, pr: &PrId, now: i64) {
        let e = self.prs.entry(pr.clone()).or_insert(Entry {
            touched: now,
            // Just opened: its fetch is the first poll.
            last_polled: Some(now),
            finished: false,
        });
        e.touched = now;
        if e.finished {
            e.finished = false;
            e.last_polled = None;
        }
        self.foreground = Some(pr.clone());
    }

    /// Keeps the plan to the PRs open this session: new ones start warm
    /// (opened, but not necessarily on screen), gone ones are dropped.
    pub(crate) fn sync_open<'a>(&mut self, open: impl Iterator<Item = &'a PrId>, now: i64) {
        let open: Vec<&PrId> = open.collect();
        self.prs.retain(|pr, _| open.contains(&pr));
        for pr in open {
            self.prs.entry(pr.clone()).or_insert(Entry {
                touched: now,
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

    /// Every PR is due again (the host is back after being unreachable,
    /// so the polls it skipped are made up at once).
    pub(crate) fn all_due(&mut self) {
        for e in self.prs.values_mut() {
            e.last_polled = None;
        }
    }

    fn interval(&self, pr: &PrId, e: &Entry, now: i64, budget: Budget) -> Option<i64> {
        if e.finished {
            return None;
        }
        let foreground = self.foreground.as_ref() == Some(pr);
        match budget {
            Budget::Paused { .. } => None,
            Budget::Low if !foreground => None,
            Budget::Low => Some(LOW_BUDGET_FOREGROUND_MS),
            Budget::Normal if foreground => Some(FOREGROUND_MS),
            Budget::Normal if now - e.touched < WARM_WINDOW_MS => Some(WARM_MS),
            Budget::Normal => Some(COLD_MS),
        }
    }

    /// The PRs to poll now, the on-screen one first.
    pub(crate) fn due(&self, now: i64, budget: Budget) -> Vec<PrId> {
        let mut due: Vec<(bool, i64, &PrId)> = self
            .prs
            .iter()
            .filter_map(|(pr, e)| {
                let every = self.interval(pr, e, now, budget)?;
                let ready = e.last_polled.is_none_or(|at| now - at >= every);
                ready.then(|| {
                    (
                        self.foreground.as_ref() != Some(pr),
                        e.last_polled.unwrap_or(0),
                        pr,
                    )
                })
            })
            .collect();
        due.sort();
        due.into_iter().map(|(_, _, pr)| pr.clone()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pr(n: u64) -> PrId {
        PrId(format!("github:acme/widgets#{n}"))
    }

    /// Polls `plan` every second for `secs`, counting polls per PR.
    fn simulate(plan: &mut PollPlan, from: i64, secs: i64, budget: Budget) -> HashMap<PrId, u32> {
        let mut counts = HashMap::new();
        for s in 0..secs {
            let now = from + s * 1000;
            for p in plan.due(now, budget) {
                plan.polled(&p, now);
                *counts.entry(p).or_insert(0) += 1;
            }
        }
        counts
    }

    #[test]
    fn only_the_pr_on_screen_is_polled_every_15_seconds() {
        let mut plan = PollPlan::default();
        let open = [pr(1), pr(2), pr(3), pr(4), pr(5)];
        plan.sync_open(open.iter(), 0);
        plan.touch(&pr(3), 0);

        // One hour.
        let counts = simulate(&mut plan, 0, 3600, Budget::Normal);
        assert_eq!(
            counts[&pr(3)],
            239,
            "15 s (the first is the fetch that opened it)"
        );
        for n in [1, 2, 4, 5] {
            // Warm for the first 30 min (2 min), cold after (5 min).
            assert!(
                (20..=22).contains(&counts[&pr(n)]),
                "pr {n}: {}",
                counts[&pr(n)]
            );
        }
        let total: u32 = counts.values().sum();
        assert!(total < 400, "was 1200 (5 PRs x 240): {total}");
    }

    #[test]
    fn looking_at_another_pr_moves_the_fast_beat_to_it() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2)].iter(), 0);
        plan.touch(&pr(1), 0);
        simulate(&mut plan, 0, 60, Budget::Normal);

        plan.touch(&pr(2), 60_000);
        let counts = simulate(&mut plan, 60_000, 60, Budget::Normal);
        assert_eq!(counts[&pr(2)], 4);
        assert!(counts.get(&pr(1)).copied().unwrap_or(0) <= 1);
    }

    #[test]
    fn a_finished_pr_is_left_alone_until_touched() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2)].iter(), 0);
        plan.touch(&pr(1), 0);
        simulate(&mut plan, 0, 20, Budget::Normal);
        plan.finished(&pr(1));
        plan.finished(&pr(2));

        assert!(simulate(&mut plan, 20_000, 600, Budget::Normal).is_empty());

        plan.touch(&pr(1), 700_000);
        assert_eq!(plan.due(700_000, Budget::Normal), vec![pr(1)]);
    }

    #[test]
    fn a_closed_tab_drops_out_of_the_plan() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2)].iter(), 0);
        plan.touch(&pr(2), 0);
        plan.sync_open([pr(1)].iter(), 1_000);
        assert_eq!(plan.due(1_000 + COLD_MS, Budget::Normal), vec![pr(1)]);
        assert!(plan.foreground.is_none());
    }

    #[test]
    fn a_low_budget_polls_only_the_screen_and_only_each_minute() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2), pr(3)].iter(), 0);
        plan.touch(&pr(1), 0);
        let counts = simulate(&mut plan, 0, 600, Budget::Low);
        assert_eq!(counts[&pr(1)], 9);
        assert!(!counts.contains_key(&pr(2)) && !counts.contains_key(&pr(3)));
    }

    #[test]
    fn a_paused_budget_polls_nothing_and_resumes_after() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1)].iter(), 0);
        plan.touch(&pr(1), 0);
        let paused = Budget::Paused { until: 600_000 };
        assert!(simulate(&mut plan, 0, 600, paused).is_empty());
        assert_eq!(plan.due(600_000, Budget::Normal), vec![pr(1)]);
    }

    #[test]
    fn on_screen_goes_first_and_everything_is_due_again_after_an_outage() {
        let mut plan = PollPlan::default();
        plan.sync_open([pr(1), pr(2)].iter(), 0);
        plan.touch(&pr(2), 0);
        assert!(
            plan.due(0, Budget::Normal).is_empty(),
            "opening was the first poll"
        );
        plan.all_due();
        assert_eq!(plan.due(0, Budget::Normal), vec![pr(2), pr(1)]);
        plan.polled(&pr(1), 0);
        plan.polled(&pr(2), 0);
        assert!(plan.due(1_000, Budget::Normal).is_empty());
        plan.all_due();
        assert_eq!(plan.due(1_000, Budget::Normal), vec![pr(2), pr(1)]);
    }
}
