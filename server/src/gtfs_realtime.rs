use crate::{
    domain::{CtaSnapshot, Freshness, TransitEvent, route_color, route_name},
    schedule::Feed,
    service::AppState,
    transport::{self, FeedError},
};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use prost::Message;
use reqwest::Url;
use std::{collections::HashMap, time::Duration};

pub(crate) const PROVIDERS: [&str; 2] = ["cta_bus", "cta_rail"];
const REFRESH_INTERVAL: Duration = Duration::from_secs(30);

// The fields used from the official GTFS Realtime protobuf schema. Prost skips
// unneeded fields, including vehicle positions, alerts, and extensions.
#[derive(Clone, Message)]
struct FeedMessage {
    #[prost(message, optional, tag = "1")]
    header: Option<FeedHeader>,
    #[prost(message, repeated, tag = "2")]
    entity: Vec<FeedEntity>,
}

#[derive(Clone, Message)]
struct FeedHeader {
    #[prost(string, tag = "1")]
    version: String,
    #[prost(int32, tag = "2")]
    incrementality: i32,
    #[prost(uint64, tag = "3")]
    timestamp: u64,
}

#[derive(Clone, Message)]
struct FeedEntity {
    #[prost(string, tag = "1")]
    id: String,
    #[prost(bool, tag = "2")]
    is_deleted: bool,
    #[prost(message, optional, tag = "3")]
    trip_update: Option<TripUpdate>,
}

#[derive(Clone, Message)]
struct TripUpdate {
    #[prost(message, optional, tag = "1")]
    trip: Option<TripDescriptor>,
    #[prost(message, repeated, tag = "2")]
    stop_time_update: Vec<StopTimeUpdate>,
    #[prost(uint64, optional, tag = "4")]
    timestamp: Option<u64>,
    #[prost(message, optional, tag = "6")]
    trip_properties: Option<TripProperties>,
}

#[derive(Clone, Message)]
struct TripProperties {
    #[prost(string, tag = "5")]
    trip_headsign: String,
}

#[derive(Clone, Message)]
struct TripDescriptor {
    #[prost(string, tag = "1")]
    trip_id: String,
    #[prost(int32, tag = "4")]
    schedule_relationship: i32,
    #[prost(string, tag = "5")]
    route_id: String,
}

#[derive(Clone, Message)]
struct StopTimeUpdate {
    #[prost(uint32, optional, tag = "1")]
    stop_sequence: Option<u32>,
    #[prost(message, optional, tag = "2")]
    arrival: Option<StopTimeEvent>,
    #[prost(message, optional, tag = "3")]
    departure: Option<StopTimeEvent>,
    #[prost(string, tag = "4")]
    stop_id: String,
    #[prost(int32, tag = "5")]
    schedule_relationship: i32,
    #[prost(message, optional, tag = "6")]
    stop_time_properties: Option<StopTimeProperties>,
}

#[derive(Clone, Message)]
struct StopTimeProperties {
    #[prost(string, tag = "1")]
    assigned_stop_id: String,
    #[prost(string, tag = "2")]
    stop_headsign: String,
    #[prost(int32, tag = "3")]
    pickup_type: i32,
}

#[derive(Clone, Message)]
struct StopTimeEvent {
    #[prost(int64, optional, tag = "2")]
    time: Option<i64>,
}

fn observation_time(timestamp: u64, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let time = DateTime::from_timestamp(i64::try_from(timestamp).ok()?, 0)?;
    (timestamp != 0 && time <= now + ChronoDuration::seconds(30)).then_some(time)
}

fn snapshot(
    bytes: &[u8],
    schedule: Option<&Feed>,
    now: DateTime<Utc>,
) -> Result<CtaSnapshot, FeedError> {
    let feed = FeedMessage::decode(bytes).map_err(|_| FeedError::invalid())?;
    let header = feed.header.ok_or_else(FeedError::invalid)?;
    if header.version != "2.0" || header.incrementality != 0 {
        return Err(FeedError::invalid());
    }
    let observed = observation_time(header.timestamp, now).ok_or_else(FeedError::invalid)?;
    let freshness = Freshness::new(now, Some(observed), 90, 180);
    if freshness.expires_at <= now {
        return Err(FeedError {
            message: "CTA returned an expired Trip Updates feed.",
            retry_after_s: None,
        });
    }

    let mut snapshot = CtaSnapshot {
        freshness,
        rail_mapped: schedule.is_some_and(|feed| !feed.rail_platforms.is_empty()),
        stops: HashMap::new(),
    };
    let trips: HashMap<_, _> = schedule
        .into_iter()
        .flat_map(|feed| feed.trips.iter().enumerate())
        .map(|(index, trip)| (trip.id.as_str(), index))
        .collect();

    for entity in feed.entity {
        let Some(update) = entity.trip_update.filter(|_| !entity.is_deleted) else {
            continue;
        };
        let Some(trip) = update.trip else {
            continue;
        };
        // Accept active relationships. Canceled and deleted trips cannot board.
        if entity.id.is_empty()
            || entity.id.len() > 120
            || !matches!(trip.schedule_relationship, 0..=2 | 5 | 6 | 8)
        {
            continue;
        }
        let source = match update.timestamp {
            Some(timestamp) => {
                let Some(time) = observation_time(timestamp, now) else {
                    continue;
                };
                time.min(observed)
            }
            None => observed,
        };
        let freshness = Freshness::new(now, Some(source), 90, 180);
        if freshness.expires_at <= now {
            continue;
        }
        let trip_index = trips.get(trip.trip_id.as_str()).copied();
        let static_trip = schedule
            .zip(trip_index)
            .map(|(feed, index)| &feed.trips[index]);
        let raw_route = if trip.route_id.is_empty() {
            let Some(static_trip) = static_trip else {
                continue;
            };
            &static_trip.route
        } else {
            &trip.route_id
        };
        if !valid_label(raw_route) {
            continue;
        }
        let route = route_name(raw_route);
        let color = route_color(&route);
        let trip_headsign = update
            .trip_properties
            .as_ref()
            .map(|props| props.trip_headsign.as_str())
            .filter(|label| valid_label(label));
        for stop in update.stop_time_update {
            if !matches!(stop.schedule_relationship, 0 | 3)
                || stop
                    .stop_time_properties
                    .as_ref()
                    .is_some_and(|props| props.pickup_type != 0)
            {
                continue;
            }
            let stop_id = stop
                .stop_time_properties
                .as_ref()
                .map(|props| props.assigned_stop_id.as_str())
                .filter(|id| !id.is_empty())
                .unwrap_or(&stop.stop_id);
            if stop_id.is_empty() || stop_id.len() > 120 {
                continue;
            }
            let (kind, at) = match (
                stop.arrival.and_then(|e| e.time),
                stop.departure.and_then(|e| e.time),
            ) {
                (Some(time), _) => ("arrival", time),
                (None, Some(time)) => ("departure", time),
                (None, None) => continue,
            };
            let Some(at) = DateTime::from_timestamp(at, 0).filter(|time| {
                *time >= now - ChronoDuration::seconds(30)
                    && *time <= now + ChronoDuration::hours(3)
            }) else {
                continue;
            };

            let station = schedule.and_then(|feed| feed.rail_platforms.get(stop_id));
            let place_id = match station {
                Some(station) => station.clone(),
                None if color.is_none() => format!("cta:bus_stop:{stop_id}"),
                None => continue,
            };
            let destination = stop
                .stop_time_properties
                .as_ref()
                .map(|props| props.stop_headsign.as_str())
                .filter(|label| valid_label(label))
                .or(trip_headsign)
                .or_else(|| {
                    let (feed, index) = schedule.zip(trip_index)?;
                    let actual_platform = station.and_then(|_| stop_id.parse().ok());
                    destination(
                        feed,
                        index,
                        &route,
                        &place_id,
                        stop.stop_sequence,
                        actual_platform,
                    )
                })
                .unwrap_or("Destination unavailable");
            snapshot
                .stops
                .entry(place_id)
                .or_default()
                .push(TransitEvent {
                    id: format!(
                        "cta-gtfs-rt:{}:{}:{}",
                        entity.id,
                        stop_id,
                        stop.stop_sequence.unwrap_or_default()
                    ),
                    color: color.clone(),
                    route: route.clone(),
                    destination: destination.into(),
                    expected_at: Some(at),
                    scheduled_at: None,
                    time_basis: "prediction".into(),
                    status: "normal".into(),
                    approaching: false,
                    event_kind: kind.into(),
                    freshness: freshness.clone(),
                });
        }
    }
    for events in snapshot.stops.values_mut() {
        events.sort_by(|a, b| (a.expected_at, &a.id).cmp(&(b.expected_at, &b.id)));
    }
    Ok(snapshot)
}

fn valid_label(label: &str) -> bool {
    !label.trim().is_empty() && label.len() <= 120 && !label.chars().any(char::is_control)
}

fn destination<'a>(
    feed: &'a Feed,
    trip: usize,
    route: &str,
    place_id: &str,
    sequence: Option<u32>,
    platform: Option<std::num::NonZeroU32>,
) -> Option<&'a str> {
    if feed.trips[trip].route != route {
        return None;
    }
    let mut calls = feed.stops.get(place_id)?.iter().filter(|call| {
        call.0 as usize == trip
            && sequence.is_none_or(|seq| call.2 == seq)
            && call.4.is_none_or(|candidate| platform == Some(candidate))
    });
    let headsign = calls.next()?.3;
    calls
        .all(|call| call.3 == headsign)
        .then(|| feed.destinations[headsign as usize].as_str())
}

pub(crate) async fn collect(state: AppState, key: String) {
    let mut url = Url::parse("https://transitdata.transitchicago.com/GtfsRealtime/TripUpdates.pb")
        .expect("constant CTA feed URL");
    url.query_pairs_mut().append_pair("key", &key);
    let mut failures = 0_u32;
    let mut next_attempt = tokio::time::Instant::now();
    loop {
        tokio::time::sleep_until(next_attempt).await;
        let schedules = {
            let mut cache = state.cache.write().await;
            cache.cleanup(Utc::now());
            cache.cta_demand.map(|_| cache.schedules.clone())
        };
        let Some(schedules) = schedules else {
            state.cta_wake.notified().await;
            continue;
        };
        let started_at = tokio::time::Instant::now();
        let result = match transport::bytes(&state.client, url.clone(), 8_000_000).await {
            Ok(bytes) => {
                let now = Utc::now();
                tokio::task::spawn_blocking(move || {
                    snapshot(&bytes, schedules.feed("cta_bus"), now)
                })
                .await
                .unwrap_or_else(|_| Err(FeedError::invalid()))
            }
            Err(error) => Err(error),
        };
        match result {
            Ok(snapshot) => {
                failures = 0;
                next_attempt = started_at + REFRESH_INTERVAL;
                let mut cache = state.cache.write().await;
                cache.cta = Some(snapshot);
                for provider in PROVIDERS {
                    cache.failed.remove(provider);
                }
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                let backoff = (30 * 2_u64.pow(failures.min(5))).min(900);
                let delay = error.retry_after_s.unwrap_or(0).clamp(backoff, 86_400);
                next_attempt = tokio::time::Instant::now() + Duration::from_secs(delay);
                let mut cache = state.cache.write().await;
                for provider in PROVIDERS {
                    cache.failed.insert(provider.into(), error.message);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schedule::{Call, ScheduleInfo, Trip};

    #[test]
    fn full_feed_maps_buses_and_both_headsigns_of_a_loop_train() {
        let now: DateTime<Utc> = "2026-12-07T02:00:00Z".parse().unwrap();
        let bus = "cta:bus_stop:11174";
        let rail = "cta:rail_station:40460";
        let date = now.date_naive();
        let schedule = Feed {
            operator: "cta".into(),
            info: ScheduleInfo {
                version: "fixture".into(),
                imported_at: now,
                coverage_start: date,
                coverage_end: date,
                valid_until: now + ChronoDuration::days(1),
            },
            services: [("daily".into(), vec![date])].into(),
            trips: vec![Trip {
                id: "brown".into(),
                service: "daily".into(),
                route: "Brown".into(),
                color: None,
            }],
            destinations: vec!["Loop".into(), "Kimball".into()],
            stops: [(
                rail.into(),
                vec![
                    Call(0, 0, 19, 0, "30091".parse().ok()),
                    Call(0, 0, 27, 1, "30090".parse().ok()),
                ],
            )]
            .into(),
            rail_platforms: [("30091".into(), rail.into()), ("30090".into(), rail.into())].into(),
            frequency_stops: Default::default(),
            untimed_stops: Default::default(),
        };
        let at = now + ChronoDuration::minutes(3);
        let bus_departure = StopTimeUpdate {
            stop_id: "11174".into(),
            departure: Some(StopTimeEvent {
                time: Some(at.timestamp()),
            }),
            ..Default::default()
        };
        let inbound = StopTimeUpdate {
            stop_id: "30091".into(),
            arrival: Some(StopTimeEvent {
                time: Some(at.timestamp()),
            }),
            ..Default::default()
        };
        let outbound = StopTimeUpdate {
            stop_id: "30090".into(),
            arrival: Some(StopTimeEvent {
                time: Some((at + ChronoDuration::minutes(10)).timestamp()),
            }),
            ..Default::default()
        };
        let skipped = StopTimeUpdate {
            schedule_relationship: 1,
            ..bus_departure.clone()
        };
        let entity = |id: &str, route: &str, schedule_relationship, stop_time_update| FeedEntity {
            id: id.into(),
            trip_update: Some(TripUpdate {
                trip: Some(TripDescriptor {
                    trip_id: id.into(),
                    route_id: route.into(),
                    schedule_relationship,
                }),
                stop_time_update,
                timestamp: Some((now - ChronoDuration::seconds(10)).timestamp() as u64),
                trip_properties: None,
            }),
            ..Default::default()
        };
        let feed = FeedMessage {
            header: Some(FeedHeader {
                version: "2.0".into(),
                timestamp: now.timestamp() as u64,
                incrementality: 0,
            }),
            entity: vec![
                entity("bus", "82", 0, vec![bus_departure.clone(), skipped]),
                entity("brown", "Brn", 0, vec![inbound, outbound]),
                entity("canceled", "82", 3, vec![bus_departure]),
            ],
        }
        .encode_to_vec();

        let board = snapshot(&feed, Some(&schedule), now).unwrap();
        assert_eq!(board.stops[bus].len(), 1);
        assert_eq!(board.stops[bus][0].event_kind, "departure");
        assert_eq!(board.stops[rail].len(), 2);
        let arrival = &board.stops[rail][0];
        assert_eq!(arrival.route, "Brown");
        assert_eq!(arrival.destination, "Loop");
        assert_eq!(board.stops[rail][1].destination, "Kimball");
        assert_eq!(arrival.expected_at, Some(at));
        assert_eq!(
            arrival.freshness.source_observed_at,
            Some(now - ChronoDuration::seconds(10))
        );
        assert!(snapshot(&feed, Some(&schedule), now + ChronoDuration::minutes(3)).is_err());
    }
}
