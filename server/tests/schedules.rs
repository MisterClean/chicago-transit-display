use jiff::{SignedDuration, Timestamp, civil::Date};
use near_and_next_server::{
    domain::*,
    quota,
    schedule::{
        Feed, ImportState, Operator, ScheduleInfo, ScheduleStore, refresh::Candidate, service_start,
    },
    service::{AppState, Settings},
};
use std::{
    collections::HashMap,
    fs,
    io::{Cursor, Write},
    sync::Arc,
};
use zip::write::SimpleFileOptions;

fn instant(raw: &str) -> Timestamp {
    raw.parse().unwrap()
}
fn archive(overrides: &[(&str, &str)]) -> Cursor<Vec<u8>> {
    let mut files = HashMap::from([
        (
            "agency.txt",
            "agency_id,agency_timezone\nCTA,America/Chicago\n",
        ),
        (
            "stops.txt",
            "stop_id,stop_name,location_type,parent_station\n40460,Station,1,\n301,North platform,0,40460\n302,South platform,0,40460\n303,Terminal,0,\n",
        ),
        (
            "routes.txt",
            "route_id,route_short_name,route_type\nBrn,,1\n",
        ),
        (
            "trips.txt",
            "route_id,service_id,trip_id,trip_headsign\nBrn,weekday,T,Kimball\nBrn,weekday,U,Loop\nBrn,special,S,Special\n",
        ),
        (
            "calendar.txt",
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nweekday,1,1,1,1,1,0,0,20260101,20261231\nspecial,0,0,0,0,0,0,0,20260101,20261231\n",
        ),
        (
            "calendar_dates.txt",
            "service_id,date,exception_type\nweekday,20260917,2\nspecial,20260917,1\n",
        ),
        (
            "stop_times.txt",
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,stop_headsign\nT,25:10:00,25:10:00,301,1,0,North terminal\nU,10:20:00,10:20:00,302,1,0,\nU,10:30:00,10:30:00,301,2,1,\nS,10:10:00,10:10:00,301,1,0,\n",
        ),
    ]);
    for (file, data) in overrides {
        files.insert(file, data);
    }
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (file, data) in files {
        writer
            .start_file(file, SimpleFileOptions::default())
            .unwrap();
        writer.write_all(data.as_bytes()).unwrap();
    }
    writer.finish().unwrap()
}
fn edition(dir: &std::path::Path, overrides: &[(&str, &str)], at: Timestamp) -> Arc<Feed> {
    Candidate::build(dir, Operator::Cta, archive(overrides), at)
        .unwrap()
        .validate(at, 1, 1)
        .unwrap()
        .publish(dir)
        .unwrap()
}
fn fixture(overrides: &[(&str, &str)]) -> ScheduleStore {
    let dir = tempfile::tempdir().unwrap();
    ScheduleStore(
        [(
            Operator::Cta,
            edition(dir.path(), overrides, instant("2026-09-16T12:00:00Z")),
        )]
        .into(),
    )
}
fn selection() -> Selection {
    Selection {
        id: "rail".into(),
        place_id: "cta:rail_station:40460".into(),
        route: None,
        destination: None,
        limit: 2,
    }
}
fn card(store: &ScheduleStore, at: &str) -> BoardCard {
    let mut card = BoardCard::placeholder("rail", None);
    store
        .feed(ProviderId::CtaRail)
        .unwrap()
        .fill_card(&mut card, &selection(), instant(at));
    card
}
#[test]
fn existing_schedule_metadata_round_trips_without_a_schema_change() {
    let stored = serde_json::json!({
        "version": "cta-1789560000123456",
        "imported_at": "2026-09-16T12:00:00.123456Z",
        "coverage_start": "2026-01-01",
        "coverage_end": "2026-12-31",
        "valid_until": "2027-01-01T07:10:01Z"
    });
    let info: ScheduleInfo = serde_json::from_value(stored.clone()).unwrap();
    assert_eq!(serde_json::to_value(info).unwrap(), stored);
}

#[tokio::test]
async fn recovery_restores_departures_and_the_shared_cta_budget() {
    let backup = tempfile::tempdir().unwrap();
    let at = instant("2026-09-16T12:00:00Z");
    let files = ["cta.sqlite", "usage.sqlite"];
    let version = {
        let original = tempfile::tempdir().unwrap();
        let version = edition(original.path(), &[], at).info.version.clone();
        let delay = quota::reserve(original.path().to_owned(), "cta", 1, 0)
            .await
            .unwrap();
        assert_eq!(delay, 0);
        // Both databases are closed before the offline snapshot.
        for name in files {
            fs::copy(original.path().join(name), backup.path().join(name)).unwrap();
        }
        version
    };

    let restored = tempfile::tempdir().unwrap();
    for name in files {
        fs::copy(backup.path().join(name), restored.path().join(name)).unwrap();
    }
    let feed = Feed::open(&restored.path().join("cta.sqlite"), Operator::Cta).unwrap();
    assert_eq!(feed.info.version, version);
    assert!(feed.covers(at));
    let store = ScheduleStore([(Operator::Cta, Arc::new(feed))].into());
    let departures = card(&store, "2026-09-16T15:00:00Z");
    assert_eq!(departures.events.len(), 1);
    assert_eq!(
        departures.events[0].time,
        EventTime::Schedule(instant("2026-09-16T15:20:00Z"))
    );
    let delay = quota::reserve(restored.path().to_owned(), "cta_positions", 1, 0)
        .await
        .unwrap();
    assert!(delay > 0, "arrivals already spent the shared budget");
}

#[tokio::test]
async fn recovery_with_zero_budget_keeps_both_cta_feeds_paused_without_a_ledger() {
    let restored = tempfile::tempdir().unwrap();
    for feed in ["cta", "cta_positions"] {
        let delay = quota::reserve(restored.path().to_owned(), feed, 0, 0)
            .await
            .unwrap();
        assert!(delay > 0);
    }
    assert!(!restored.path().join("usage.sqlite").try_exists().unwrap());
}

#[test]
fn midnight_uses_previous_service_day_and_stop_headsign() {
    let store = fixture(&[]);
    // September 17 is a removed weekday service, but September 16's 25:10 still runs.
    let c = card(&store, "2026-09-17T05:50:00Z");
    assert_eq!(c.events.len(), 1);
    let e = &c.events[0];
    assert_eq!(e.time, EventTime::Schedule(instant("2026-09-17T06:10:00Z")));
    assert_eq!(e.destination, "North terminal");
    assert_eq!(e.route, "Brown");
    let wire = serde_json::to_value(e).unwrap();
    assert_eq!(wire["time_basis"], "schedule");
    assert_eq!(wire.get("expected_at"), Some(&serde_json::Value::Null));
    assert!(!e.approaching);
    assert!(e.id.contains("2026-09-16"));
    assert!(e.freshness.source_observed_at.is_none());
    assert_eq!(
        e.freshness
            .expires_at
            .duration_since(instant("2026-09-17T05:50:00Z"))
            .as_mins(),
        30
    );
}
#[test]
fn exceptions_pickup_rules_filters_and_parent_station_mapping() {
    let store = fixture(&[]);
    let c = card(&store, "2026-09-16T15:00:00Z");
    assert_eq!(c.events.len(), 1);
    assert_eq!(c.events[0].destination, "Loop");
    let holiday = card(&store, "2026-09-17T15:00:00Z");
    assert_eq!(holiday.events.len(), 1);
    assert_eq!(holiday.events[0].destination, "Special");
    let mut s = selection();
    s.destination = Some("No such destination".into());
    let mut c = BoardCard::placeholder("rail", None);
    store
        .feed(ProviderId::CtaRail)
        .unwrap()
        .fill_card(&mut c, &s, instant("2026-09-16T15:00:00Z"));
    assert_eq!(c.state, CardState::Empty);
    assert!(c.message.unwrap().contains("next 3 hours"));
    assert!(c.schedule.is_some());
}
#[test]
fn gtfs_dst_uses_noon_minus_twelve_elapsed_hours() {
    let spring: Date = "2026-03-08".parse().unwrap();
    let fall: Date = "2026-11-01".parse().unwrap();
    assert_eq!(service_start(spring), instant("2026-03-08T05:00:00Z"));
    assert_eq!(service_start(fall), instant("2026-11-01T06:00:00Z"));
}
#[test]
fn expired_and_future_schedules_are_unavailable_without_events() {
    let store = fixture(&[]);
    for at in ["2025-12-30T12:00:00Z", "2027-01-03T12:00:00Z"] {
        let c = card(&store, at);
        assert_eq!(c.state, CardState::Unavailable);
        assert!(c.events.is_empty());
    }
    let last = card(&store, "2027-01-01T06:50:00Z");
    assert_eq!(last.events.len(), 1);
    let expired = card(&store, "2027-01-01T08:00:00Z");
    assert_eq!(expired.state, CardState::Unavailable);
}
#[test]
fn frequency_templates_are_not_invented_exact_departures() {
    let frequencies =
        "trip_id,start_time,end_time,headway_secs,exact_times\nU,10:00:00,11:00:00,600,0\n";
    let store = fixture(&[("frequencies.txt", frequencies)]);
    let c = card(&store, "2026-09-16T15:00:00Z");
    assert_eq!(c.state, CardState::Empty);
    assert!(c.alerts[0].contains("frequency"));
    let exact = frequencies.replace(",0\n", ",1\n");
    let store = fixture(&[("frequencies.txt", &exact)]);
    let c = card(&store, "2026-09-16T15:05:00Z");
    assert_eq!(c.events.len(), 2);
    assert_eq!(
        c.events[0].time,
        EventTime::Schedule(instant("2026-09-16T15:10:00Z"))
    );
    assert_eq!(
        c.events[1].time,
        EventTime::Schedule(instant("2026-09-16T15:20:00Z"))
    );
}
#[test]
fn omitted_times_are_reported_and_trip_destination_can_use_terminal() {
    let times = "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type\nU,,,301,1,0\nU,10:30:00,10:30:00,302,2,0\nU,10:40:00,10:40:00,303,3,1\n";
    let trips = "route_id,service_id,trip_id\nBrn,weekday,U\n";
    let store = fixture(&[("stop_times.txt", times), ("trips.txt", trips)]);
    let c = card(&store, "2026-09-16T15:00:00Z");
    assert_eq!(c.events[0].destination, "Terminal");
    assert!(c.alerts[0].contains("no published time"));
}
#[tokio::test]
async fn no_key_uses_schedule_and_does_not_register_realtime_demand() {
    let state = AppState::new(Settings::default()).unwrap();
    state
        .install(
            Operator::Cta,
            fixture(&[]).0.remove(&Operator::Cta).unwrap(),
        )
        .await
        .unwrap();
    let now = instant("2026-09-16T15:00:00Z");
    let board = state
        .board(
            BoardQuery {
                include_positions: false,
                selections: vec![selection()],
                vehicle_rules: vec![],
                origin: None,
            },
            now,
        )
        .await
        .unwrap();
    assert_eq!(board.cards[0].state, CardState::Ready);
    assert_eq!(board.cards[0].events.len(), 1);
    assert!(state.demand.lock().await.cta.is_none());
    let p = board
        .providers
        .iter()
        .find(|p| p.id == ProviderId::CtaRail)
        .unwrap();
    assert_eq!(p.active_source, ActiveSource::Schedule);
    assert!(!p.realtime_configured);
    assert_eq!(p.connection_state, ConnectionState::Enabled);
}
#[tokio::test]
async fn configured_realtime_never_fills_empty_predictions_with_schedules() {
    let state = AppState::new(Settings {
        gtfs_rt_key: Some("fixture-key".into()),
        ..Default::default()
    })
    .unwrap();
    state
        .install(
            Operator::Cta,
            fixture(&[]).0.remove(&Operator::Cta).unwrap(),
        )
        .await
        .unwrap();
    let now = instant("2026-09-16T15:00:00Z");
    state.cache.write().await.cta = Some(
        CtaSnapshot {
            rail_mapped: true,
            freshness: Freshness::new(now, None, 90, 180),
            stops: HashMap::new(),
        }
        .into(),
    );
    let board = state
        .board(
            BoardQuery {
                include_positions: false,
                selections: vec![selection()],
                vehicle_rules: vec![],
                origin: None,
            },
            now,
        )
        .await
        .unwrap();
    assert_eq!(board.cards[0].state, CardState::Empty);
    assert!(board.cards[0].schedule.is_none());
    assert!(board.cards[0].events.is_empty());
    assert_eq!(
        board
            .providers
            .iter()
            .find(|p| p.id == ProviderId::CtaRail)
            .unwrap()
            .active_source,
        ActiveSource::Realtime
    );
}
#[test]
fn corrupt_sqlite_edition_is_rejected() {
    let file = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(file.path(), b"incomplete").unwrap();
    assert!(Feed::open(file.path(), Operator::Cta).is_err());
}
#[test]
fn date_only_calendars_and_conditional_pickups_are_supported() {
    let store = fixture(&[
        (
            "calendar.txt",
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n",
        ),
        (
            "calendar_dates.txt",
            "service_id,date,exception_type\nweekday,20260916,1\nspecial,20260916,2\n",
        ),
        (
            "stop_times.txt",
            "trip_id,departure_time,stop_id,stop_sequence,pickup_type\nU,10:20:00,301,1,2\nU,10:25:00,302,2,3\nU,10:30:00,301,3,0\n",
        ),
    ]);
    let c = card(&store, "2026-09-16T15:00:00Z");
    assert_eq!(c.events.len(), 1);
    assert_eq!(
        c.events[0].time,
        EventTime::Schedule(instant("2026-09-16T15:30:00Z"))
    );
}

#[test]
fn invalid_gtfs_times_are_rejected() {
    use near_and_next_server::schedule::import::seconds;
    for invalid in ["12:60:00", "24:00:60", "72:00:00", "12:30", "-1:00:00"] {
        assert!(seconds(invalid).is_err());
    }
    assert_eq!(seconds("25:10:00").unwrap(), 90600);
}

#[tokio::test]
async fn publication_preserves_previous_readers_and_failed_validation_preserves_active_edition() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let at = instant("2026-09-16T15:00:00Z");
    let previous = edition(root, &[], at);
    let state = AppState::new(Settings::default()).unwrap();
    state
        .cache
        .write()
        .await
        .imports
        .insert(Operator::Cta, ImportState::Loading);
    let query = || BoardQuery {
        include_positions: false,
        selections: vec![selection()],
        vehicle_rules: vec![],
        origin: None,
    };
    assert_eq!(
        state.board(query(), at).await.unwrap().cards[0].state,
        CardState::Loading
    );
    state
        .install(Operator::Cta, previous.clone())
        .await
        .unwrap();
    assert_eq!(
        state.board(query(), at).await.unwrap().cards[0].state,
        CardState::Ready
    );
    assert!(
        Candidate::build(root, Operator::Cta, archive(&[]), at)
            .unwrap()
            .validate(at, 1000, 1000)
            .is_err()
    );
    assert_eq!(
        Feed::open(&root.join("cta.sqlite"), Operator::Cta)
            .unwrap()
            .info
            .version,
        previous.info.version
    );
    state.demand.lock().await.divvy = Some(at);
    let replacement = edition(root, &[], at + SignedDuration::from_secs(1));
    state
        .install(Operator::Cta, replacement.clone())
        .await
        .unwrap();
    assert_eq!(state.demand.lock().await.divvy, Some(at));
    assert_eq!(
        Feed::open(&root.join("cta.previous.sqlite"), Operator::Cta)
            .unwrap()
            .info
            .version,
        previous.info.version
    );
    assert_eq!(
        Feed::open(&root.join("cta.sqlite"), Operator::Cta)
            .unwrap()
            .info
            .version,
        replacement.info.version
    );
    let mut old_card = BoardCard::placeholder("old", None);
    previous.fill_card(&mut old_card, &selection(), at);
    assert_eq!(old_card.schedule.unwrap().version, previous.info.version);
    assert_eq!(old_card.events.len(), 1);
}

#[test]
fn binary_trip_updates_join_direction_pickup_and_delay_to_the_correct_call() {
    // Synthetic v2 wire fixture with T, U and canceled S from archive() above.
    // T has regular, skipped, no-data and no-pickup updates at the same platform.
    // U has a delay-only prediction followed by a static drop-off-only call.
    let wire = include_bytes!("fixtures/trip-updates.pb");
    let schedules = fixture(&[]);
    let feed = schedules.feed(ProviderId::CtaRail);
    let now = instant("2026-09-16T15:00:00Z");
    let snapshot = near_and_next_server::gtfs_realtime::snapshot(wire, feed, now).unwrap();
    let events = &snapshot.stops["cta:rail_station:40460"];
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].destination, "North terminal");
    assert_eq!(events[1].destination, "Loop");
    assert_eq!(
        events[0].freshness.source_observed_at,
        Some(now - SignedDuration::from_secs(10))
    );
    assert_eq!(
        events[0].time,
        EventTime::Prediction(now + SignedDuration::from_mins(3))
    );
    assert_eq!(
        events[1].time,
        EventTime::Prediction(now + SignedDuration::from_mins(21))
    );
    assert!(
        near_and_next_server::gtfs_realtime::snapshot(
            wire,
            feed,
            now + SignedDuration::from_mins(3)
        )
        .is_err()
    );
}

#[test]
fn oversized_csv_record_cannot_replace_current_timetable() {
    let dir = tempfile::tempdir().unwrap();
    let data = format!(
        "trip_id,stop_sequence,stop_id,departure_time,stop_headsign\nT,1,301,10:00:00,\"{}\"\n",
        "x\n".repeat(40000)
    );
    assert!(
        Candidate::build(
            dir.path(),
            Operator::Cta,
            archive(&[("stop_times.txt", &data)]),
            instant("2026-09-16T12:00:00Z")
        )
        .is_err()
    );
    assert!(!dir.path().join("cta.sqlite").exists());
}

#[test]
fn corrupt_active_edition_and_failed_publish_preserve_the_last_good_backup() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    let at = instant("2026-09-16T15:00:00Z");
    let first = edition(root, &[], at);
    let second = edition(root, &[], at + SignedDuration::from_secs(1));
    let invalid_parent = root.join("cta.sqlite").join("not-a-directory");
    let candidate = Candidate::build(root, Operator::Cta, archive(&[]), at)
        .unwrap()
        .validate(at, 1, 1)
        .unwrap();
    assert!(candidate.publish(&invalid_parent).is_err());
    assert_eq!(
        Feed::open(&root.join("cta.sqlite"), Operator::Cta)
            .unwrap()
            .info
            .version,
        second.info.version
    );
    // Replace the pathname without modifying the inode that an existing reader owns.
    let corrupt = tempfile::NamedTempFile::new_in(root).unwrap();
    corrupt.persist(root.join("cta.sqlite")).unwrap();
    assert!(Feed::open(&root.join("cta.sqlite"), Operator::Cta).is_err());
    let replacement = edition(root, &[], at + SignedDuration::from_secs(2));
    assert_eq!(
        Feed::open(&root.join("cta.previous.sqlite"), Operator::Cta)
            .unwrap()
            .info
            .version,
        first.info.version
    );
    assert_eq!(
        Feed::open(&root.join("cta.sqlite"), Operator::Cta)
            .unwrap()
            .info
            .version,
        replacement.info.version
    );
    let mut board = BoardCard::placeholder("old", None);
    second.fill_card(&mut board, &selection(), at);
    assert_eq!(board.state, CardState::Ready);
}

#[test]
fn timetable_cache_reuses_fresh_rows_and_invalidates_after_departure() {
    let store = fixture(&[]);
    let before = card(&store, "2026-09-17T06:09:40Z");
    let again = card(&store, "2026-09-17T06:09:55Z");
    assert_eq!(before.events[0].id, again.events[0].id);
    assert_eq!(
        before.freshness.unwrap().fetched_at,
        again.freshness.unwrap().fetched_at
    );
    let after = card(&store, "2026-09-17T06:10:01Z");
    assert!(after.events.iter().all(|e| e.id != before.events[0].id));
}
