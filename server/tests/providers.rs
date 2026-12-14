//! Synthetic contract fixtures: these are not captured rider or vehicle histories.
use jiff::{SignedDuration, Timestamp};
use near_and_next_server::{
    domain::*,
    providers::*,
    service::{AppState, Settings},
    transport,
};
use serde_json::{Value, json};
use std::collections::HashMap;
fn now() -> Timestamp {
    "2026-09-14T16:00:00Z".parse().unwrap()
}
fn gbfs(data: Value) -> Value {
    json!({"version":"2.3","last_updated":now().as_second(),"ttl":60,"data":data})
}
fn types() -> HashMap<String, String> {
    HashMap::from([
        ("1".into(), "classic".into()),
        ("2".into(), "electric".into()),
        ("3".into(), "scooter".into()),
    ])
}
fn station() -> Value {
    json!({"station_id":"test-station","last_reported":now().as_second(),"is_installed":1,"is_renting":1,"num_docks_available":5,"vehicle_types_available":[{"vehicle_type_id":"1","count":0},{"vehicle_type_id":"2","count":"4"},{"vehicle_type_id":"3","count":2}]})
}
fn vehicle(id: &str) -> Value {
    json!({"bike_id":id,"vehicle_type_id":"2","lat":41.89,"lon":-87.635,"is_reserved":0,"is_disabled":0})
}
fn selection(id: &str) -> BoardQuery {
    serde_json::from_value(
        json!({"selections":[{"id":"card","place_id":id,"limit":3}],"vehicle_rules":[]}),
    )
    .unwrap()
}

#[test]
fn counts_distinguish_zero_unknown_and_mixed_types() {
    let parsed =
        parse_station_status(&gbfs(json!({"stations":[station()]})), &types(), now()).unwrap();
    let a = &parsed["test-station"].availability;
    assert_eq!(a.classic, Some(0));
    assert_eq!(a.electric, Some(4));
    assert_eq!(a.scooters, Some(2));
    let mut unknown = station();
    unknown
        .as_object_mut()
        .unwrap()
        .remove("vehicle_types_available");
    unknown["is_renting"] = json!(false);
    let parsed =
        parse_station_status(&gbfs(json!({"stations":[unknown]})), &types(), now()).unwrap();
    assert_eq!(parsed["test-station"].availability.classic, None);
    assert_eq!(
        parsed["test-station"].availability.rental_state,
        "unavailable"
    );
}
#[test]
fn duplicate_invalid_and_excess_counts_fail_closed() {
    for entries in [
        json!([{"vehicle_type_id":"2","count":-1}]),
        json!([{"vehicle_type_id":"2","count":4},{"vehicle_type_id":"2","count":5}]),
        json!(vec![json!({"vehicle_type_id":"2","count":100000}); 101]),
    ] {
        let mut r = station();
        r["vehicle_types_available"] = entries;
        assert!(parse_station_status(&gbfs(json!({"stations":[r]})), &types(), now()).is_err());
    }
}
#[test]
fn station_record_age_overrides_fresh_feed_envelope() {
    let mut r = station();
    r["last_reported"] = json!(86400);
    let parsed = parse_station_status(&gbfs(json!({"stations":[r]})), &types(), now()).unwrap();
    assert_eq!(parsed["test-station"].freshness.state, Age::Unavailable);
}
#[test]
fn vehicles_require_positive_availability_type_and_undocked_status() {
    let good = vehicle("available");
    let mut reserved = vehicle("reserved");
    reserved["is_reserved"] = json!("1");
    let mut disabled = vehicle("disabled");
    disabled["is_disabled"] = json!(true);
    let mut docked = vehicle("docked");
    docked["station_id"] = json!("test-station");
    let mut unknown = vehicle("unknown");
    unknown["vehicle_type_id"] = json!("unknown");
    let mut missing = vehicle("missing");
    missing.as_object_mut().unwrap().remove("is_disabled");
    let result = parse_vehicles(
        &gbfs(json!({"bikes":[good,reserved,disabled,docked,unknown,missing]})),
        &types(),
        now(),
    )
    .unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].id, "available");
    assert!(
        parse_vehicles(&gbfs(json!({"bikes":[]})), &types(), now())
            .unwrap()
            .is_empty()
    );
}
#[test]
fn future_gbfs_timestamps_fail_and_expired_vehicle_positions_are_suppressed() {
    let mut root = gbfs(json!({"bikes":[vehicle("test")]}));
    root["last_updated"] = json!((now() + SignedDuration::from_hours(1)).as_second());
    assert!(parse_vehicles(&root, &types(), now()).is_err());
    root["last_updated"] = json!((now() - SignedDuration::from_secs(120)).as_second());
    assert!(parse_vehicles(&root, &types(), now()).unwrap().is_empty());
}
#[test]
fn transport_rejects_arbitrary_urls_and_credential_forwarding() {
    for raw in [
        "http://gbfs.lyft.com/x",
        "https://127.0.0.1/x",
        "https://gbfs.lyft.com.evil.invalid/x",
        "https://gbfs.lyft.com:8443/x",
        "https://user:pass@gbfs.lyft.com/x",
    ] {
        assert!(!transport::allowed_url(&raw.parse().unwrap()));
    }
    assert!(transport::allowed_url(
        &"https://gbfs.lyft.com/gbfs/2.3/chi/en/station_status.json"
            .parse()
            .unwrap()
    ));
}
fn rail_prediction(id: &str, destination: &str, minutes: i64) -> TransitEvent {
    TransitEvent {
        id: id.into(),
        route: "Brown".into(),
        destination: destination.into(),
        time: EventTime::Prediction(now() + SignedDuration::from_mins(minutes)),
        status: "normal",
        approaching: false,
        event_kind: EventKind::Arrival,
        color: None,
        freshness: Freshness::new(now(), Some(now()), 90, 180),
    }
}

#[tokio::test]
async fn shared_cta_failure_keeps_predictions_stale_until_expiry_and_preserves_divvy() {
    let state = AppState::new(Settings {
        gtfs_rt_key: Some("synthetic-test".into()),
        divvy_enabled: true,
        ..Settings::default()
    })
    .unwrap();
    {
        let mut cache = state.cache.write().await;
        cache.cta = Some(
            CtaSnapshot {
                rail_mapped: true,
                freshness: Freshness::new(now(), Some(now()), 90, 180),
                stops: HashMap::from([(
                    "cta:rail_station:40460".into(),
                    vec![rail_prediction("rail", "Loop", 5)],
                )]),
            }
            .into(),
        );
        cache
            .failed
            .insert(ProviderId::CtaBus, "The provider could not be reached.");
        cache
            .failed
            .insert(ProviderId::CtaRail, "The provider could not be reached.");
        cache.vehicles =
            parse_vehicles(&gbfs(json!({"bikes":[vehicle("nearby")]})), &types(), now())
                .unwrap()
                .into();
        cache.vehicles_freshness = Some(Freshness::new(now(), Some(now()), 90, 120));
    }
    let query = serde_json::from_value(json!({
        "selections":[{"id":"rail","place_id":"cta:rail_station:40460","limit":3}],
        "vehicle_rules":[{"id":"bike","provider_id":"divvy","type":"electric","radius_m":1000,"limit":1}],
        "origin":{"lat":41.89,"lon":-87.635}
    })).unwrap();
    let board = state.board(query, now()).await.unwrap();
    assert_eq!(board.cards[0].state, CardState::Stale);
    assert_eq!(board.cards[0].events.len(), 1);
    assert_eq!(board.cards[1].state, CardState::Ready);
    let expired = state
        .board(
            selection("cta:rail_station:40460"),
            now() + SignedDuration::from_secs(181),
        )
        .await
        .unwrap();
    assert_eq!(expired.cards[0].state, CardState::Unavailable);
    assert!(expired.cards[0].events.is_empty());
    state
        .cache
        .write()
        .await
        .cleanup(now() + SignedDuration::from_secs(181));
    assert!(
        state
            .cache
            .read()
            .await
            .cta
            .as_ref()
            .unwrap()
            .stops
            .is_empty()
    );
}

#[tokio::test]
async fn different_stops_share_demand_and_it_expires_when_idle() {
    let state = AppState::new(Settings {
        gtfs_rt_key: Some("synthetic-test".into()),
        ..Settings::default()
    })
    .unwrap();
    for stop in ["cta:bus_stop:4626", "cta:rail_station:40460"] {
        let board = state.board(selection(stop), now()).await.unwrap();
        assert_eq!(board.cards[0].state, CardState::Loading);
        assert_eq!(board.next_poll_after_s, 5);
    }
    assert_eq!(state.demand.lock().await.cta, Some(now()));
    state
        .cache
        .write()
        .await
        .cleanup(now() + SignedDuration::from_secs(301));
    assert!(!near_and_next_server::service::active(
        state.demand.lock().await.cta,
        now() + SignedDuration::from_secs(301)
    ));
}

#[tokio::test]
async fn nearest_vehicles_are_ranked_before_limit_and_disappearing_entities_are_removed() {
    let state = AppState::new(Settings {
        divvy_enabled: true,
        ..Settings::default()
    })
    .unwrap();
    let mut farther = vehicle("farther");
    farther["lat"] = json!(41.891);
    let root = gbfs(json!({"bikes":[farther,vehicle("nearer")]}));
    {
        let mut cache = state.cache.write().await;
        cache.vehicles = parse_vehicles(&root, &types(), now()).unwrap().into();
        cache.vehicles_freshness = Some(Freshness::new(now(), Some(now()), 90, 120));
    }
    let query = || {
        serde_json::from_value(json!({"selections":[],"vehicle_rules":[{"id":"rule","provider_id":"divvy","type":"electric","radius_m":2000,"limit":1}],"origin":{"lat":41.89,"lon":-87.635}})).unwrap()
    };
    assert_eq!(
        state.board(query(), now()).await.unwrap().cards[0].vehicles[0].id,
        "nearer"
    );
    state.cache.write().await.vehicles =
        parse_vehicles(&gbfs(json!({"bikes":[]})), &types(), now())
            .unwrap()
            .into();
    assert_eq!(
        state.board(query(), now()).await.unwrap().cards[0].state,
        CardState::Empty
    );
    let board = state
        .board(query(), now() + SignedDuration::from_secs(121))
        .await
        .unwrap();
    assert_eq!(board.cards[0].state, CardState::Unavailable);
    assert!(board.cards[0].vehicles.is_empty());
}

#[tokio::test]
async fn stale_nearest_vehicle_cannot_hide_a_fresh_farther_vehicle() {
    let state = AppState::new(Settings {
        divvy_enabled: true,
        ..Settings::default()
    })
    .unwrap();
    let mut farther = vehicle("fresh-farther");
    farther["lat"] = json!(41.891);
    let mut stale = vehicle("stale-nearest");
    stale["last_reported"] = json!((now() - SignedDuration::from_secs(95)).as_second());
    {
        let mut cache = state.cache.write().await;
        cache.vehicles = parse_vehicles(&gbfs(json!({"bikes":[stale,farther]})), &types(), now())
            .unwrap()
            .into();
        cache.vehicles_freshness = Some(Freshness::new(now(), Some(now()), 90, 120));
    }
    let query = serde_json::from_value(json!({"selections":[],"vehicle_rules":[{"id":"rule","provider_id":"divvy","type":"electric","radius_m":2000,"limit":1}],"origin":{"lat":41.89,"lon":-87.635}})).unwrap();
    let board = state.board(query, now()).await.unwrap();
    assert_eq!(board.cards[0].vehicles[0].id, "fresh-farther");
}

#[tokio::test]
async fn board_keeps_two_predictions_per_direction_even_with_a_one_entry_list_limit() {
    let state = AppState::new(Settings {
        gtfs_rt_key: Some("fixture".into()),
        ..Settings::default()
    })
    .unwrap();
    let records = (0..8)
        .map(|i| {
            rail_prediction(
                &format!("train-{i}"),
                if i < 4 { "Kimball" } else { "Loop" },
                i + 1,
            )
        })
        .collect();
    state.cache.write().await.cta = Some(
        CtaSnapshot {
            rail_mapped: true,
            freshness: Freshness::new(now(), Some(now()), 90, 180),
            stops: HashMap::from([("cta:rail_station:40460".into(), records)]),
        }
        .into(),
    );
    let mut query = selection("cta:rail_station:40460");
    query.selections[0].limit = 1;
    let board = state.board(query, now()).await.unwrap();
    assert_eq!(board.cards[0].events.len(), 4);
    for destination in ["Kimball", "Loop"] {
        assert_eq!(
            board.cards[0]
                .events
                .iter()
                .filter(|event| event.destination == destination)
                .count(),
            2
        );
    }
}
