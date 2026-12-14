//! CTA's independent, full-snapshot Vehicle Positions feed.
use super::{TripDescriptor, envelope, observation_time, valid_label};
use crate::{
    domain::{
        Age, BoardQuery, Freshness, Origin, PositionSnapshot, ProviderId, TransitPosition,
        distance_m, route_color, route_name,
    },
    service::{AppState, Places, active},
    transport::{self, FeedError},
};
use jiff::Timestamp;
use prost::Message;
use reqwest::Url;
use std::{collections::HashMap, time::Duration};

#[derive(Clone, Message)]
struct Entity {
    #[prost(string, tag = "1")]
    id: String,
    #[prost(bool, tag = "2")]
    deleted: bool,
    #[prost(message, optional, tag = "4")]
    vehicle: Option<VehiclePosition>,
}

#[derive(Clone, Message)]
struct VehiclePosition {
    #[prost(message, optional, tag = "1")]
    trip: Option<TripDescriptor>,
    #[prost(message, optional, tag = "2")]
    position: Option<Coordinates>,
    #[prost(uint64, optional, tag = "5")]
    timestamp: Option<u64>,
}

#[derive(Clone, Message)]
struct Coordinates {
    #[prost(float, tag = "1")]
    lat: f32,
    #[prost(float, tag = "2")]
    lon: f32,
    #[prost(float, optional, tag = "3")]
    bearing: Option<f32>,
}

fn decode(bytes: &[u8], now: Timestamp) -> Result<PositionSnapshot, FeedError> {
    let (header, entities) = envelope(bytes)?;
    let observed = observation_time(header.timestamp, now).ok_or_else(FeedError::invalid)?;
    let freshness = Freshness::new(now, Some(observed), 90, 120);
    if header.version != "2.0" || header.incrementality != 0 || freshness.state != Age::Fresh {
        return Err(FeedError::invalid());
    }
    let mut vehicles = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for bytes in entities {
        let entity = Entity::decode(bytes).map_err(|_| FeedError::invalid())?;
        let Some(vehicle) = entity.vehicle else {
            continue;
        };
        let (Some(trip), Some(point)) = (vehicle.trip, vehicle.position) else {
            continue;
        };
        let Some(time) = observation_time(vehicle.timestamp.unwrap_or(header.timestamp), now)
        else {
            continue;
        };
        let fresh = Freshness::new(now, Some(time.min(observed)), 90, 120);
        let lat = f64::from(point.lat);
        let lon = f64::from(point.lon);
        if entity.deleted
            || !valid_label(&entity.id)
            || !valid_label(&trip.route_id)
            || !(Origin { lat, lon }).valid()
            || !matches!(trip.schedule_relationship, 0..=2 | 5 | 6 | 8)
            || fresh.state != Age::Fresh
            || !seen.insert(entity.id.clone())
        {
            continue;
        }
        let route = route_name(&trip.route_id);
        let provider_id = if route_color(&route).is_some() {
            ProviderId::CtaRail
        } else {
            ProviderId::CtaBus
        };
        vehicles.push(TransitPosition {
            id: entity.id,
            provider_id,
            route,
            lat,
            lon,
            bearing: point.bearing.filter(|v| (0.0..360.0).contains(v)),
            freshness: fresh,
        });
    }
    Ok(PositionSnapshot {
        freshness,
        vehicles,
    })
}

// Ask the browser to check just after the next expected refresh. A poll just
// before refresh can otherwise leave a display with a 90-second-old map.
pub(crate) fn poll_in(snapshot: &PositionSnapshot, now: Timestamp, budget: u32) -> u32 {
    let elapsed = now.duration_since(snapshot.freshness.fetched_at).as_secs();
    let remaining = super::request_spacing(budget, true) - elapsed;
    if remaining < 0 {
        return 30;
    }
    (remaining + 2).clamp(5, 30) as u32
}

// No precise board origin is required. Scope the public response to selected
// lines near their pinned stops, even if the client requests a wide map.
pub(crate) fn for_board(
    snapshot: &PositionSnapshot,
    query: &BoardQuery,
    catalog: &Places,
    now: Timestamp,
) -> Option<PositionSnapshot> {
    if snapshot.freshness.stale_at <= now {
        return None;
    }
    let mut routes = HashMap::<_, Vec<Origin>>::new();
    for selection in &query.selections {
        let Some(place) = catalog.get(&selection.place_id) else {
            continue;
        };
        if !super::PROVIDERS.contains(&place.provider_id) {
            continue;
        }
        for route in &place.routes {
            if selection
                .route
                .as_ref()
                .is_none_or(|filter| filter == route)
            {
                routes
                    .entry((place.provider_id, route.as_str()))
                    .or_default()
                    .push(Origin {
                        lat: place.lat,
                        lon: place.lon,
                    });
            }
        }
    }
    if routes.is_empty() {
        return None;
    }
    let mut nearby = Vec::new();
    for vehicle in &snapshot.vehicles {
        if vehicle.freshness.stale_at <= now {
            continue;
        }
        let Some(stops) = routes.get(&(vehicle.provider_id, vehicle.route.as_str())) else {
            continue;
        };
        let distance = stops
            .iter()
            .map(|stop| distance_m(*stop, vehicle.lat, vehicle.lon))
            .fold(f64::INFINITY, f64::min);
        if distance <= 3200.0 {
            nearby.push((distance, vehicle));
        }
    }
    nearby.sort_unstable_by(|(a, v), (b, w)| a.total_cmp(b).then_with(|| v.id.cmp(&w.id)));
    Some(PositionSnapshot {
        freshness: snapshot.freshness.clone(),
        vehicles: nearby
            .into_iter()
            .take(96)
            .map(|(_, vehicle)| vehicle.clone())
            .collect(),
    })
}

pub(crate) async fn collect(state: AppState, key: String) {
    let mut url =
        Url::parse("https://transitdata.transitchicago.com/GtfsRealtime/VehiclePositions.pb")
            .expect("constant CTA URL");
    url.query_pairs_mut().append_pair("key", &key);
    let mut failures = 0u32;
    loop {
        if !active(state.demand.lock().await.positions, Timestamp::now()) {
            state.positions_wake.notified().await;
            continue;
        }
        let limit = state.settings.cta_budget;
        let spacing = super::request_spacing(limit, true);
        match crate::quota::reserve(state.data_dir.clone(), "cta_positions", limit, spacing).await {
            Ok(0) => {}
            Ok(wait) => {
                state.metrics.count(crate::metrics::Count::QuotaWait);
                tokio::time::sleep(Duration::from_secs(wait)).await;
                continue;
            }
            Err(_) => {
                eprintln!("cta_position_quota_storage_unavailable");
                tokio::time::sleep(Duration::from_secs(60)).await;
                continue;
            }
        }
        let started = tokio::time::Instant::now();
        let result = match transport::bytes(&state.client, url.clone(), 2_000_000).await {
            Ok(bytes) => tokio::task::spawn_blocking(move || decode(&bytes, Timestamp::now()))
                .await
                .unwrap_or_else(|_| Err(FeedError::invalid())),
            Err(error) => Err(error),
        };
        let delay = match result {
            Ok(snapshot) => {
                let mut cache = state.cache.write().await;
                if cache.positions.as_ref().is_none_or(|old| {
                    old.freshness.source_observed_at <= snapshot.freshness.source_observed_at
                }) {
                    cache.positions = Some(snapshot.into());
                    state.updates.send_modify(|f| f.positions += 1);
                }
                failures = 0;
                super::REFRESH_INTERVAL
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                state.metrics.count(crate::metrics::Count::ProviderError);
                Duration::from_secs(
                    error
                        .retry_after_s
                        .unwrap_or(0)
                        .max((30 << failures.min(5)).min(900)),
                )
            }
        };
        tokio::time::sleep_until(started + delay).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{gtfs_realtime::FeedHeader, service::Settings};
    use jiff::SignedDuration;
    use serde_json::json;

    const TIMESTAMP: u64 = 1_800_000_000;

    #[derive(Clone, Message)]
    struct Feed {
        #[prost(message, required, tag = "1")]
        header: FeedHeader,
        #[prost(message, repeated, tag = "2")]
        entities: Vec<Entity>,
    }

    fn feed(entities: Vec<Entity>) -> Feed {
        Feed {
            header: FeedHeader {
                version: "2.0".into(),
                incrementality: 0,
                timestamp: TIMESTAMP,
            },
            entities,
        }
    }

    fn entity(id: &str, route: &str, timestamp: u64, lat: f32) -> Entity {
        Entity {
            id: id.into(),
            deleted: false,
            vehicle: Some(VehiclePosition {
                trip: Some(TripDescriptor {
                    route_id: route.into(),
                    ..Default::default()
                }),
                position: Some(Coordinates {
                    lat,
                    lon: -87.653,
                    bearing: Some(90.0),
                }),
                timestamp: Some(timestamp),
            }),
        }
    }

    #[test]
    fn accepts_only_recent_valid_observations_in_a_full_snapshot() {
        let now = Timestamp::from_second(TIMESTAMP as i64).unwrap();
        let mut message = feed(vec![
            entity("train", "Brn", TIMESTAMP, 41.94),
            entity("bus", "77", TIMESTAMP - 10, 41.94),
            entity("bus", "77", TIMESTAMP, 41.94),
            entity("bad", "77", TIMESTAMP, f32::NAN),
            entity("old", "77", TIMESTAMP - 90, 41.94),
            entity("future", "77", TIMESTAMP + 31, 41.94),
            entity("missing", "", TIMESTAMP, 41.94),
            Entity {
                deleted: true,
                ..entity("gone", "Red", TIMESTAMP, 41.94)
            },
        ]);
        let snapshot = decode(&message.encode_to_vec(), now).unwrap();
        assert_eq!(snapshot.vehicles.len(), 2);
        assert_eq!(snapshot.vehicles[0].provider_id, ProviderId::CtaRail);
        assert_eq!(snapshot.vehicles[0].route, "Brown");
        assert_eq!(snapshot.vehicles[1].provider_id, ProviderId::CtaBus);
        assert_eq!(super::super::request_spacing(2880, false), 30);
        assert_eq!(super::super::request_spacing(2880, true), 60);
        assert_eq!(
            poll_in(&snapshot, now + SignedDuration::from_secs(50), 2880),
            12
        );
        assert_eq!(
            snapshot.vehicles[1].freshness.stale_at,
            now + SignedDuration::from_secs(80)
        );
        assert!(
            decode(
                &message.encode_to_vec(),
                now + SignedDuration::from_secs(90)
            )
            .is_err()
        );
        message.header.incrementality = 1;
        assert!(decode(&message.encode_to_vec(), now).is_err());
    }

    #[tokio::test]
    async fn positions_require_a_map_and_match_recent_nearby_trains_on_the_selected_line() {
        let now = Timestamp::from_second(TIMESTAMP as i64).unwrap();
        let state = AppState::new(Settings {
            gtfs_rt_key: Some("fixture".into()),
            ..Default::default()
        })
        .unwrap();
        let message = feed(vec![
            entity("selected", "Red", TIMESTAMP, 41.94),
            entity("other", "Brn", TIMESTAMP, 41.94),
            entity("far", "Red", TIMESTAMP, 41.8),
            entity("old", "Red", TIMESTAMP - 80, 41.94),
        ]);
        state.cache.write().await.positions =
            Some(decode(&message.encode_to_vec(), now).unwrap().into());
        let mut body = json!({
            "selections": [{"id": "belmont", "place_id": "cta:rail_station:41320", "route": "Red", "limit": 2}],
            "vehicle_rules": []
        });
        let board = state
            .board(serde_json::from_value(body.clone()).unwrap(), now)
            .await
            .unwrap();
        assert!(board.transit_positions.is_none());
        assert!(state.demand.lock().await.positions.is_none());
        body["include_positions"] = json!(true);
        let query = || serde_json::from_value(body.clone()).unwrap();
        let at = now + SignedDuration::from_secs(10);
        let board = state.board(query(), at).await.unwrap();
        assert_eq!(state.demand.lock().await.positions, Some(at));
        let positions = board.transit_positions.unwrap();
        assert_eq!(positions.vehicles.len(), 1);
        assert_eq!(positions.vehicles[0].id, "selected");
        let expired = state
            .board(query(), now + SignedDuration::from_secs(90))
            .await
            .unwrap();
        assert!(expired.transit_positions.is_none());
    }
}
