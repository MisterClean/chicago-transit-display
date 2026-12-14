//! Fixed-size process counters. No request, board, IP or arbitrary text enters a log.
use crate::{
    domain::{Age, BoardCard, CardState},
    schedule::{ImportState, Operator},
    service::{AppState, active},
};
use axum::http::StatusCode;
use jiff::{Timestamp, civil::Date};
use serde::Serialize;
use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::time::Instant;

#[derive(Default, Serialize, Debug)]
struct Day {
    observed_minutes: u64,
    stream_minutes: u64,
    peak_streams: u64,
    stream_limit: usize,
    valid_subscriptions: u64,
    first_writes: u64,
    first_failures: u64,
    // Exclusive buckets ending at 100, 500, 1000, 5000 ms and infinity.
    first_write_ms: [u64; 5],
    transit: [u64; 4],
    http_initial: u64,
    http_followup: u64,
    http_legacy: u64,
    upgrade_rejections: u64,
    http_errors: [HttpErrors; 5],
    import_failures: u64,
    provider_errors: u64,
    quota_waits: u64,
    cta_snapshots: u64,
    cta_events: u64,
    cta_unmapped: u64,
    cta_unmapped_by_reason: CtaUnmapped,
    cta_missing_time: u64,
    cta_ambiguous: u64,
    cta_unsupported: u64,
}

/// One reason per unmatched stop update, counted in decoder order.
#[derive(Default, Serialize, Debug)]
pub(crate) struct CtaUnmapped {
    pub route_mismatch: u64,
    pub invalid_stop_id: u64,
    pub invalid_route: u64,
    pub missing_place: u64,
    pub unknown_pickup: u64,
}

impl CtaUnmapped {
    pub fn total(&self) -> u64 {
        self.route_mismatch
            + self.invalid_stop_id
            + self.invalid_route
            + self.missing_place
            + self.unknown_pickup
    }
}

#[derive(Default, Serialize, Debug)]
struct HttpErrors {
    rate_limited: u64,
    server_errors: u64,
    timeouts: u64,
}

// Only the enum leaves the middleware. Never retain the incoming path.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Endpoint {
    Stream,
    Board,
    Catalog,
    Geocode,
    Other,
}

impl Endpoint {
    pub fn from_path(path: &str) -> Self {
        match path {
            "/api/v1/board/stream" => Self::Stream,
            "/api/v1/board/query" | "/api/v1/board/updates" => Self::Board,
            "/api/v1/catalog" | "/api/v1/nearby" | "/api/v1/capabilities" => Self::Catalog,
            "/api/v1/geocode" => Self::Geocode,
            _ => Self::Other,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, PartialOrd, Ord)]
pub(crate) enum Transit {
    Fresh,
    Degraded,
    Loading,
    Empty,
}

pub(crate) fn classify(cards: &[BoardCard]) -> Option<Transit> {
    cards
        .iter()
        .filter(|c| Operator::provider(c.provider_id).is_some())
        .map(|c| match c.state {
            CardState::Ready if c.events.iter().any(|e| e.freshness.state == Age::Fresh) => {
                Transit::Fresh
            }
            CardState::Empty => Transit::Empty,
            CardState::Loading => Transit::Loading,
            _ => Transit::Degraded,
        })
        .min()
}

#[derive(Default)]
struct State {
    day: Day,
    streams: u64,
    failures: u8,
    failure_alarm: bool,
    recent_errors: u64,
}

#[derive(Default, Clone)]
pub(crate) struct Metrics(Arc<Mutex<State>>);

pub(crate) enum Count {
    Subscription,
    InitialPoll,
    FollowupPoll,
    Legacy,
    ImportFailure,
    ProviderError,
    QuotaWait,
}

impl Metrics {
    // Observability is best effort. A poisoned counter must not interrupt board service.
    fn update(&self, change: impl FnOnce(&mut State)) {
        if let Ok(mut state) = self.0.lock() {
            change(&mut state);
        }
    }

    pub fn count(&self, count: Count) {
        self.update(|s| {
            let field = match count {
                Count::Subscription => &mut s.day.valid_subscriptions,
                Count::InitialPoll => &mut s.day.http_initial,
                Count::FollowupPoll => &mut s.day.http_followup,
                Count::Legacy => &mut s.day.http_legacy,
                Count::ImportFailure => &mut s.day.import_failures,
                Count::ProviderError => &mut s.day.provider_errors,
                Count::QuotaWait => &mut s.day.quota_waits,
            };
            *field += 1;
        });
    }

    pub fn snapshot(
        &self,
        events: usize,
        unmapped: CtaUnmapped,
        missing: u64,
        ambiguous: u64,
        unsupported: u64,
    ) {
        self.update(|s| {
            s.day.cta_snapshots += 1;
            s.day.cta_events += events as u64;
            let reasons = &mut s.day.cta_unmapped_by_reason;
            reasons.route_mismatch += unmapped.route_mismatch;
            reasons.invalid_stop_id += unmapped.invalid_stop_id;
            reasons.invalid_route += unmapped.invalid_route;
            reasons.missing_place += unmapped.missing_place;
            reasons.unknown_pickup += unmapped.unknown_pickup;
            s.day.cta_unmapped = reasons.total();
            s.day.cta_missing_time += missing;
            s.day.cta_ambiguous += ambiguous;
            s.day.cta_unsupported += unsupported;
        });
    }

    pub fn set_stream_limit(&self, limit: usize) {
        self.update(|s| s.day.stream_limit = limit);
    }

    pub fn http(&self, endpoint: Endpoint, status: StatusCode) {
        if !status.is_client_error() && !status.is_server_error() {
            return;
        }
        self.update(|s| {
            let counters = &mut s.day.http_errors[endpoint as usize];
            if endpoint == Endpoint::Stream {
                s.day.upgrade_rejections += 1;
            }
            if status == StatusCode::TOO_MANY_REQUESTS {
                counters.rate_limited += 1;
            }
            if status == StatusCode::REQUEST_TIMEOUT {
                counters.timeouts += 1;
            }
            if status.is_server_error() {
                counters.server_errors += 1;
            }
            if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT {
                s.recent_errors += 1;
            }
        });
    }

    pub fn failed_start(&self) {
        self.update(|s| {
            s.day.first_failures += 1;
            s.failures = s.failures.saturating_add(1);
            s.failure_alarm |= s.failures >= 3;
        });
    }

    pub fn opened(&self, elapsed: Duration, transit: Option<Transit>) -> OpenStream {
        self.update(|s| {
            s.failures = 0;
            s.day.first_writes += 1;
            s.streams += 1;
            s.day.peak_streams = s.streams.max(s.day.peak_streams);
            let bucket =
                [100, 500, 1000, 5000].partition_point(|ms| elapsed > Duration::from_millis(*ms));
            s.day.first_write_ms[bucket] += 1;
            if let Some(outcome) = transit {
                s.day.transit[outcome as usize] += 1;
            }
        });
        OpenStream(self.clone())
    }

    #[cfg(test)]
    pub(crate) fn finish_day(&self, now: Timestamp) -> serde_json::Value {
        let date = jiff::tz::TimeZone::UTC.to_datetime(now).date();
        summary(date, &self.minute(true).0.unwrap())
    }

    fn minute(&self, rollover: bool) -> (Option<Day>, bool, u64) {
        let mut previous = None;
        let mut failed = false;
        let mut errors = 0;
        self.update(|s| {
            s.day.observed_minutes += 1;
            s.day.stream_minutes += s.streams;
            s.day.peak_streams = s.day.peak_streams.max(s.streams);
            if rollover {
                let next = Day {
                    stream_limit: s.day.stream_limit,
                    ..Day::default()
                };
                previous = Some(std::mem::replace(&mut s.day, next));
            }
            failed = std::mem::take(&mut s.failure_alarm) || s.failures >= 3;
            errors = std::mem::take(&mut s.recent_errors);
        });
        (previous, failed, errors)
    }
}

pub(crate) struct OpenStream(Metrics);
impl Drop for OpenStream {
    fn drop(&mut self) {
        self.0.update(|s| s.streams -= 1);
    }
}

#[derive(Default)]
struct Alarm {
    since: Option<Instant>,
    firing: bool,
}

impl Alarm {
    fn transition(
        &mut self,
        condition: bool,
        now: Instant,
        delay: Duration,
    ) -> Option<&'static str> {
        if !condition {
            self.since = None;
        }
        let fire = condition && now.duration_since(*self.since.get_or_insert(now)) >= delay;
        if fire == self.firing {
            return None;
        }
        self.firing = fire;
        Some(if fire { "firing" } else { "resolved" })
    }

    fn check(&mut self, code: &'static str, condition: bool, delay: Duration) {
        if let Some(state) = self.transition(condition, Instant::now(), delay) {
            let level = if self.firing { "error" } else { "info" };
            let _ = writeln!(
                std::io::stdout().lock(),
                "{}",
                serde_json::json!({"type":"board_alarm","level":level,"code":code,"state":state,"message":code})
            );
        }
    }
}

#[derive(Default)]
struct Health {
    readiness: Alarm,
    failures: Alarm,
    stale: Alarm,
    imports: [Alarm; 2],
    coverage: [Alarm; 2],
    errors: Alarm,
    error_window: [u64; 5],
    quota: Alarm,
}

impl Health {
    async fn check_feeds(&mut self, state: &AppState, now: Timestamp) {
        let demanded = state.settings.gtfs_rt_key.is_some()
            && state.settings.cta_budget > 0
            && active(state.demand.lock().await.cta, now);
        let cache = state.cache.read().await.clone();
        for (index, op) in Operator::ALL.into_iter().enumerate() {
            let feed = cache.schedules.0.get(&op);
            let unavailable = matches!(cache.imports.get(&op), Some(ImportState::Unavailable));
            if let Some(f) = feed {
                f.prune(now);
            }
            self.imports[index].check(
                ["cta_import", "metra_import"][index],
                unavailable,
                Duration::ZERO,
            );
            self.coverage[index].check(
                ["cta_coverage", "metra_coverage"][index],
                feed.map_or(unavailable, |f| !f.covers(now)),
                Duration::ZERO,
            );
        }
        self.stale.check(
            "cta_stale",
            demanded
                && cache
                    .cta
                    .as_ref()
                    .is_none_or(|s| s.freshness.expires_at <= now),
            Duration::from_secs(300),
        );
    }
}

fn summary(date: Date, day: &Day) -> serde_json::Value {
    serde_json::json!({"type":"board_day","v":1,"day":date,"counts":day})
}

/// Sample without a public metrics route or an external monitoring client.
pub(crate) async fn observe(state: AppState) -> Result<(), crate::schedule::Error> {
    let mut health = Health::default();
    let mut day = jiff::tz::TimeZone::UTC.to_datetime(Timestamp::now()).date();
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    tick.tick().await;
    let mut missed = 0u8;
    let mut purge_due = Instant::now();
    loop {
        tick.tick().await;
        let now = Timestamp::now();
        let today = jiff::tz::TimeZone::UTC.to_datetime(now).date();
        let (previous, failures, errors) = state.metrics.minute(today != day);
        if let Some(previous) = previous {
            if state.settings.daily_summary {
                let _ = writeln!(std::io::stdout().lock(), "{}", summary(day, &previous));
            }
            day = today;
        }
        health
            .failures
            .check("stream_start", failures, Duration::ZERO);
        health.error_window.rotate_left(1);
        health.error_window[4] = errors;
        health.errors.check(
            "http_errors",
            health.error_window.iter().sum::<u64>() >= 5,
            Duration::ZERO,
        );
        let ready = tokio::time::timeout(Duration::from_secs(5), crate::api::catalog_ready(&state))
            .await
            .unwrap_or(false);
        missed = if ready { 0 } else { missed.saturating_add(1) };
        health
            .readiness
            .check("readiness", missed >= 2, Duration::ZERO);
        if ready {
            health.check_feeds(&state, now).await;
        }
        if Instant::now() >= purge_due {
            let failed = crate::quota::purge(state.data_dir.clone()).await.is_err();
            health.quota.check("quota_cleanup", failed, Duration::ZERO);
            purge_due = Instant::now() + Duration::from_secs(if failed { 900 } else { 86400 });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stalled_demand_must_be_continuous_and_recovery_is_emitted_once() {
        let mut a = Alarm::default();
        let t = Instant::now();
        let delay = Duration::from_secs(300);
        assert_eq!(a.transition(true, t, delay), None);
        assert_eq!(a.transition(false, t + delay, delay), None);
        assert_eq!(a.transition(true, t + delay, delay), None);
        assert_eq!(a.transition(true, t + delay * 2, delay), Some("firing"));
        assert_eq!(a.transition(true, t + delay * 3, delay), None);
        assert_eq!(a.transition(false, t + delay * 3, delay), Some("resolved"));
        assert_eq!(a.transition(false, t + delay * 4, delay), None);
    }

    #[test]
    fn stream_samples_survive_rollover_without_counting_restarts() {
        let m = Metrics::default();
        m.count(Count::Subscription);
        let guard = m.opened(Duration::from_millis(101), Some(Transit::Fresh));
        m.count(Count::InitialPoll);
        m.count(Count::FollowupPoll);
        m.minute(false);
        let d = m.minute(true).0.unwrap();
        assert_eq!(
            (
                d.first_writes,
                d.stream_minutes,
                d.http_initial,
                d.http_followup
            ),
            (1, 2, 1, 1)
        );
        assert_eq!(d.first_write_ms, [0, 1, 0, 0, 0]);
        assert_eq!(d.transit, [1, 0, 0, 0]);
        drop(guard);
        let d = m.minute(true).0.unwrap();
        assert_eq!(
            (d.peak_streams, d.stream_minutes, d.first_writes),
            (0, 0, 0)
        );
    }

    #[test]
    fn summaries_only_contain_numeric_counts_and_buckets() {
        let m = Metrics::default();
        m.set_stream_limit(300);
        m.http(
            Endpoint::from_path("/private-marker"),
            StatusCode::BAD_GATEWAY,
        );
        m.http(Endpoint::Stream, StatusCode::TOO_MANY_REQUESTS);
        let (day, _, errors) = m.minute(true);
        let day = day.unwrap();
        assert_eq!(errors, 1);
        assert_eq!(day.upgrade_rejections, 1);
        assert_eq!(day.http_errors[Endpoint::Other as usize].server_errors, 1);
        assert_eq!(day.http_errors[Endpoint::Stream as usize].rate_limited, 1);
        let record = summary(
            jiff::tz::TimeZone::UTC.to_datetime(Timestamp::now()).date(),
            &day,
        );
        fn numeric(value: &serde_json::Value) -> bool {
            match value {
                serde_json::Value::Object(fields) => fields.values().all(numeric),
                serde_json::Value::Array(buckets) => buckets.iter().all(numeric),
                _ => value.is_u64(),
            }
        }
        assert!(numeric(&record["counts"]));
        assert!(!record.to_string().contains("private-marker"));
        let next = m.minute(true).0.unwrap();
        assert_eq!(next.stream_limit, 300);
        assert_eq!(next.upgrade_rejections, 0);
    }

    #[test]
    fn failures_are_consecutive_and_survive_until_next_tick() {
        let m = Metrics::default();
        m.failed_start();
        m.failed_start();
        assert!(!m.minute(false).1);
        drop(m.opened(Duration::ZERO, None));
        for _ in 0..3 {
            m.failed_start();
        }
        drop(m.opened(Duration::ZERO, None));
        assert!(m.minute(false).1);
        assert!(!m.minute(false).1);
    }
}
