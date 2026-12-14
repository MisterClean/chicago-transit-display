use super::*;
use crate::{metrics::Metrics, schedule::Operator};
use serde_json::json;

const NOW: i64 = 1_800_000_000;

#[derive(Message)]
struct Updates {
    #[prost(message, required, tag = "1")]
    header: FeedHeader,
    #[prost(message, repeated, tag = "2")]
    entities: Vec<FeedEntity>,
}

fn wire(entities: Vec<FeedEntity>) -> Vec<u8> {
    Updates {
        header: FeedHeader {
            version: "2.0".into(),
            timestamp: NOW as u64,
            ..Default::default()
        },
        entities,
    }
    .encode_to_vec()
}

fn update(route: &str, stop: &str, relationship: i32) -> FeedEntity {
    FeedEntity {
        id: format!("fixture-{route}-{stop}"),
        trip_update: Some(TripUpdate {
            trip: Some(TripDescriptor {
                trip_id: "fixture-trip".into(),
                route_id: route.into(),
                schedule_relationship: relationship,
                ..Default::default()
            }),
            stop_time_update: vec![StopTimeUpdate {
                stop_id: stop.into(),
                arrival: Some(StopTimeEvent {
                    time: Some(NOW + 60),
                    ..Default::default()
                }),
                ..Default::default()
            }],
            ..Default::default()
        }),
        ..Default::default()
    }
}

#[test]
fn mixed_snapshots_reconcile_reasons_and_roll_over_without_identifiers() {
    let now = DateTime::from_timestamp(NOW, 0).unwrap();
    let metrics = Metrics::default();
    let mut untimed = update("8", "untimed", 1);
    untimed.trip_update.as_mut().unwrap().stop_time_update[0].arrival = None;
    let bytes = wire(vec![
        update("8", "accepted", 1),
        update("8", "   ", 1),
        update("", "bad-route", 1),
        update("Red", "no-mapping", 0),
        update("8", "no-pickup-rule", 0),
        update("8", "", 1), // ambiguous
        update("8", "cancelled", 3),
        untimed,
    ]);
    for _ in 0..2 {
        let result = measured_snapshot(&bytes, None, now, &metrics).unwrap();
        assert_eq!(result.stops.len(), 1);
        assert_eq!(result.stops["cta:bus_stop:accepted"].len(), 1);
    }

    let record = metrics.finish_day(now.date_naive());
    assert!(!record.to_string().contains("fixture-"));
    let counts = &record["counts"];
    assert_eq!(counts["cta_snapshots"], 2);
    assert_eq!(counts["cta_events"], 2);
    assert_eq!(counts["cta_missing_time"], 2);
    assert_eq!(counts["cta_ambiguous"], 2);
    assert_eq!(counts["cta_unsupported"], 2);
    assert_eq!(counts["cta_unmapped"], 8);
    assert_eq!(
        counts["cta_unmapped_by_reason"],
        json!({
            "route_mismatch": 0, "invalid_stop_id": 2, "invalid_route": 2,
            "missing_place": 2, "unknown_pickup": 2
        })
    );
    let reset = metrics.finish_day(now.date_naive());
    assert_eq!(reset["counts"]["cta_unmapped"], 0);
    assert_eq!(
        reset["counts"]["cta_unmapped_by_reason"],
        json!(CtaUnmapped::default())
    );
}

#[test]
fn a_route_conflict_is_counted_once_and_normalized_routes_still_match() {
    // Only the read-only projections used by Feed::open and Feed::trip are needed.
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("fixture.sqlite");
    rusqlite::Connection::open(&path).unwrap().execute_batch(r#"
        PRAGMA user_version = 1;
        CREATE VIEW edition AS SELECT 'cta' operator,
          '{"version":"fixture","imported_at":"2026-01-01T00:00:00Z","coverage_start":"2026-01-01",
          "coverage_end":"2027-12-31","valid_until":"2028-01-01T00:00:00Z"}' info;
        CREATE VIEW coverage AS SELECT 'station' place, 'Brown' route, 0 untimed, 0 frequency;
        CREATE VIEW trip AS SELECT 1 id, 'fixture-trip' source, 'Brown' route, 'Loop' headsign;
        CREATE VIEW stop AS SELECT 1 id, 'platform' source, 'station' place;
        CREATE VIEW call AS SELECT 1 trip, 1 seq, 1 stop, '' headsign, 0 pickup, 0 arrival, 0 departure;
    "#).unwrap();
    let feed = Feed::open(&path, Operator::Cta).unwrap();
    let metrics = Metrics::default();
    let now = DateTime::from_timestamp(NOW, 0).unwrap();
    let bad = update("Red", "platform", 0);
    assert!(measured_snapshot(&wire(vec![bad.clone()]), Some(&feed), now, &metrics).is_err());
    let bytes = wire(vec![bad, update("Brn", "platform", 0)]);
    let result = measured_snapshot(&bytes, Some(&feed), now, &metrics).unwrap();
    assert_eq!(result.stops["station"].len(), 1);
    assert_eq!(result.stops["station"][0].route, "Brown");
    let record = metrics.finish_day(now.date_naive());
    let counts = &record["counts"];
    assert_eq!(counts["cta_snapshots"], 1);
    assert_eq!(counts["cta_events"], 1);
    assert_eq!(counts["cta_unmapped"], 1);
    assert_eq!(counts["cta_unmapped_by_reason"]["route_mismatch"], 1);
}
