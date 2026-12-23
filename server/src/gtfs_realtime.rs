use crate::{
    domain::{
        CtaSnapshot, EventKind, EventTime, Freshness, ProviderId, TransitEvent, route_color,
        route_name,
    },
    metrics::CtaUnmapped,
    schedule::Feed,
    service::AppState,
    transport::{self, FeedError},
};
use jiff::{SignedDuration, Timestamp};
use prost::Message;
use reqwest::Url;
use std::{collections::HashMap, time::Duration};

mod motion;
pub(crate) mod positions;
#[cfg(test)]
mod tests;

// Pace both feeds within one rolling allowance, returning to the original
// Trip Updates cadence when no board has a map open.
fn request_spacing(limit: u32, positions: bool) -> i64 {
    let feeds = if positions { 2 } else { 1 };
    i64::from((86_400_u32 * feeds).div_ceil(limit.max(1)).max(30))
}

pub(crate) const PROVIDERS: [ProviderId; 2] = [ProviderId::CtaBus, ProviderId::CtaRail];
const REFRESH_INTERVAL: Duration = Duration::from_secs(30);

// Each collector decodes just the fields it uses from the GTFS Realtime schema.
// Read only the outer framing first. Each entity is decoded and dropped separately.
fn envelope(mut bytes: &[u8]) -> Result<(FeedHeader, Vec<&[u8]>), FeedError> {
    use prost::encoding::{WireType, decode_key, skip_field};
    let invalid = |_| FeedError::invalid();
    let mut header = None;
    let mut entities = Vec::new();
    while !bytes.is_empty() {
        let (tag, wire) = decode_key(&mut bytes).map_err(invalid)?;
        if !matches!(tag, 1 | 2) {
            skip_field(wire, tag, &mut bytes, Default::default()).map_err(invalid)?;
            continue;
        }
        let size = prost::decode_length_delimiter(&mut bytes).map_err(invalid)?;
        if wire != WireType::LengthDelimited || size > 131072 || size > bytes.len() {
            return Err(FeedError::invalid());
        }
        let (field, rest) = bytes.split_at(size);
        bytes = rest;
        match tag {
            1 if header.is_none() => header = Some(FeedHeader::decode(field).map_err(invalid)?),
            2 if entities.len() < 32768 => entities.push(field),
            _ => return Err(FeedError::invalid()),
        }
    }
    Ok((header.ok_or_else(FeedError::invalid)?, entities))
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
    #[prost(string, tag = "3")]
    start_date: String,
    #[prost(string, tag = "2")]
    start_time: String,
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
    #[prost(int32, optional, tag = "3")]
    pickup_type: Option<i32>,
}

#[derive(Clone, Message)]
struct StopTimeEvent {
    #[prost(int32, optional, tag = "1")]
    delay: Option<i32>,
    #[prost(int64, optional, tag = "2")]
    time: Option<i64>,
}

fn observation_time(timestamp: u64, now: Timestamp) -> Option<Timestamp> {
    let time = Timestamp::from_second(i64::try_from(timestamp).ok()?).ok()?;
    (timestamp != 0 && time <= now + SignedDuration::from_secs(30)).then_some(time)
}

pub fn snapshot(
    bytes: &[u8],
    schedule: Option<&Feed>,
    now: Timestamp,
) -> Result<CtaSnapshot, FeedError> {
    measured_snapshot(bytes, schedule, now, &crate::metrics::Metrics::default())
}

fn measured_snapshot(
    bytes: &[u8],
    schedule: Option<&Feed>,
    now: Timestamp,
    metrics: &crate::metrics::Metrics,
) -> Result<CtaSnapshot, FeedError> {
    let (header, entities) = envelope(bytes)?;
    let observed = observation_time(header.timestamp, now).ok_or_else(FeedError::invalid)?;
    if header.version != "2.0"
        || header.incrementality != 0
        || now.duration_since(observed) >= SignedDuration::from_secs(180)
    {
        return Err(FeedError::invalid());
    }
    let decode = |db: Option<&rusqlite::Connection>| {
        let mut stops = HashMap::<String, Vec<TransitEvent>>::new();
        let mut visited = 0usize;
        let mut unmatched = CtaUnmapped::default();
        let mut accepted = 0usize;
        let mut missing_times = 0;
        let mut unsupported = 0;
        let mut ambiguous = 0;
        for wire in entities {
            let entity = FeedEntity::decode(wire)?;

            let Some(update) = entity
                .trip_update
                .filter(|_| !entity.is_deleted && valid_label(&entity.id))
            else {
                continue;
            };
            let Some(trip) = update
                .trip
                .filter(|t| matches!(t.schedule_relationship, 0..=2 | 5 | 6 | 8))
            else {
                unsupported += 1;
                continue;
            };
            let Some(time) = observation_time(update.timestamp.unwrap_or(header.timestamp), now)
            else {
                continue;
            };
            let fresh = Freshness::new(now, Some(time.min(observed)), 90, 180);
            if fresh.expires_at <= now {
                continue;
            }
            let calls = match db {
                Some(db) => Feed::trip(db, &trip.trip_id)?,
                None => Vec::new(),
            };
            let day = if trip.schedule_relationship == 0 && trip.start_time.is_empty() {
                jiff::civil::Date::strptime("%Y%m%d", &trip.start_date).ok()
            } else {
                None
            };
            let epoch = match (day, db) {
                (Some(date), Some(db)) => {
                    let valid:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM trip JOIN service_day ON service_day.service=trip.service WHERE trip.source=? AND service_day.day=?)",rusqlite::params![trip.trip_id,date.to_string()],|r|r.get(0))?;
                    valid.then(|| crate::schedule::service_start(date).as_second())
                }
                _ => None,
            };
            if update.stop_time_update.len() > 4096 {
                return Err("too many updates for a trip".into());
            }
            for stop in update.stop_time_update {
                visited += 1;
                if visited > 120000 {
                    return Err("too many stop updates".into());
                }
                if !matches!(stop.schedule_relationship, 0 | 3) {
                    continue;
                }
                let props = stop.stop_time_properties.as_ref();
                let id = props
                    .map(|p| p.assigned_stop_id.as_str())
                    .filter(|v| !v.is_empty())
                    .unwrap_or(&stop.stop_id);
                let mut matches = calls.iter().filter(|c| match stop.stop_sequence {
                    Some(seq) => c.seq == seq,
                    None => c.source == id,
                });
                let call = matches.next();
                if matches.next().is_some() || (id.is_empty() && epoch.is_none()) {
                    ambiguous += 1;
                    continue;
                }
                if call.is_some_and(|c| {
                    !trip.route_id.is_empty() && c.route != route_name(&trip.route_id)
                }) {
                    unmatched.route_mismatch += 1;
                    continue;
                }
                let assigned = props.is_some_and(|p| !p.assigned_stop_id.is_empty());
                if !assigned && call.is_some_and(|c| !id.is_empty() && c.source != id) {
                    continue;
                }
                let pickup = props
                    .and_then(|p| p.pickup_type)
                    .or_else(|| call.map(|c| i32::from(c.pickup)));
                if pickup.is_some_and(|v| v != 0) {
                    continue;
                }
                let source = if id.is_empty() {
                    call.map(|c| c.source.as_str()).unwrap_or("")
                } else {
                    id
                };
                let raw_route = if trip.route_id.is_empty() {
                    call.map(|c| c.route.as_str()).unwrap_or("")
                } else {
                    &trip.route_id
                };
                if !valid_label(source) {
                    unmatched.invalid_stop_id += 1;
                    continue;
                }
                if !valid_label(raw_route) {
                    unmatched.invalid_route += 1;
                    continue;
                }
                let route = route_name(raw_route);
                let color = route_color(&route);
                let place = match call
                    .filter(|c| c.source == source)
                    .and_then(|c| c.place.clone())
                {
                    Some(place) => Some(place),
                    None => schedule.and_then(|f| f.stop_places.get(source).cloned()),
                }
                .or_else(|| {
                    (color.is_none() && schedule.is_none())
                        .then(|| format!("cta:bus_stop:{source}"))
                });
                let Some(place) = place else {
                    unmatched.missing_place += 1;
                    continue;
                };
                if trip.schedule_relationship == 0 && pickup.is_none() {
                    unmatched.unknown_pickup += 1;
                    continue;
                }
                let event_time = |event: Option<StopTimeEvent>, scheduled: Option<i64>| {
                    let e = event?;
                    e.time.or_else(|| {
                        epoch?
                            .checked_add(scheduled?)?
                            .checked_add(i64::from(e.delay?))
                    })
                };
                let (kind, at) = match (
                    event_time(stop.arrival, call.and_then(|c| c.arrival)),
                    event_time(stop.departure, call.and_then(|c| c.departure)),
                ) {
                    (Some(t), _) => (EventKind::Arrival, t),
                    (_, Some(t)) => (EventKind::Departure, t),
                    _ => {
                        missing_times += 1;
                        continue;
                    }
                };
                let Some(at) = Timestamp::from_second(at).ok().filter(|t| {
                    *t >= now - SignedDuration::from_secs(30)
                        && *t <= now + SignedDuration::from_hours(3)
                }) else {
                    continue;
                };
                let destination = props
                    .map(|p| p.stop_headsign.as_str())
                    .filter(|s| valid_label(s))
                    .or_else(|| {
                        update
                            .trip_properties
                            .as_ref()
                            .map(|p| p.trip_headsign.as_str())
                            .filter(|s| valid_label(s))
                    })
                    .or_else(|| {
                        call.filter(|c| c.route == route)
                            .map(|c| c.headsign.as_str())
                            .filter(|s| valid_label(s))
                    })
                    .unwrap_or("Destination unavailable");
                stops.entry(place).or_default().push(TransitEvent {
                    id: format!(
                        "cta-gtfs-rt:{}:{source}:{}",
                        entity.id,
                        stop.stop_sequence.unwrap_or_default()
                    ),
                    route,
                    destination: destination.into(),
                    time: EventTime::Prediction(at),
                    status: "normal",
                    approaching: false,
                    event_kind: kind,
                    color,
                    freshness: fresh.clone(),
                });
                accepted += 1;
            }
        }
        if unmatched.total() > 0 && accepted == 0 {
            return Err("CTA stop mappings unavailable".into());
        }
        for events in stops.values_mut() {
            events.sort_by(|a, b| (a.time.instant(), &a.id).cmp(&(b.time.instant(), &b.id)));
        }
        metrics.snapshot(accepted, unmatched, missing_times, ambiguous, unsupported);
        Ok(CtaSnapshot {
            freshness: Freshness::new(now, Some(observed), 90, 180),
            rail_mapped: schedule.is_some(),
            stops,
        })
    };
    match schedule {
        Some(f) => f.reader(true, |db| decode(Some(db))),
        None => decode(None),
    }
    .map_err(|_| FeedError::invalid())
}
fn valid_label(label: &str) -> bool {
    !label.trim().is_empty() && label.len() <= 120 && !label.chars().any(char::is_control)
}
pub(crate) async fn collect(state: AppState, key: String) {
    let mut url = Url::parse("https://transitdata.transitchicago.com/GtfsRealtime/TripUpdates.pb")
        .expect("constant CTA URL");
    url.query_pairs_mut().append_pair("key", &key);
    let mut failures = 0u32;
    loop {
        if !crate::service::active(state.demand.lock().await.cta, Timestamp::now()) {
            state.cta_wake.notified().await;
            continue;
        }
        let positions =
            crate::service::active(state.demand.lock().await.positions, Timestamp::now());
        let limit = state.settings.cta_budget;
        let reserve = crate::quota::reserve(
            state.data_dir.clone(),
            "cta",
            limit,
            request_spacing(limit, positions),
        )
        .await;
        match reserve {
            Ok(0) => {}
            Ok(wait) => {
                state.metrics.count(crate::metrics::Count::QuotaWait);
                tokio::time::sleep(Duration::from_secs(wait)).await;
                continue;
            }
            Err(_) => {
                eprintln!("cta_quota_storage_unavailable");
                tokio::time::sleep(Duration::from_secs(60)).await;
                continue;
            }
        }
        let edition = state
            .cache
            .read()
            .await
            .schedules
            .0
            .get(&crate::schedule::Operator::Cta)
            .cloned();
        let started = tokio::time::Instant::now();
        let result = match transport::bytes(&state.client, url.clone(), 8_000_000).await {
            Ok(bytes) => {
                let schedule = edition.clone();
                let metrics = state.metrics.clone();
                tokio::task::spawn_blocking(move || {
                    measured_snapshot(&bytes, schedule.as_deref(), Timestamp::now(), &metrics)
                })
                .await
                .unwrap_or_else(|_| Err(FeedError::invalid()))
            }
            Err(error) => Err(error),
        };
        let delay = {
            let mut cache = state.cache.write().await;
            match result {
                Ok(snapshot) => {
                    let still_current = cache
                        .schedules
                        .0
                        .get(&crate::schedule::Operator::Cta)
                        .map(std::sync::Arc::as_ptr)
                        == edition.as_ref().map(std::sync::Arc::as_ptr);
                    if still_current
                        && cache.cta.as_ref().is_none_or(|s| {
                            s.freshness.source_observed_at <= snapshot.freshness.source_observed_at
                        })
                    {
                        cache.cta = Some(snapshot.into());
                        for id in PROVIDERS {
                            cache.failed.remove(&id);
                        }
                    }
                    failures = 0;
                    REFRESH_INTERVAL
                }
                Err(e) => {
                    state.metrics.count(crate::metrics::Count::ProviderError);
                    for id in PROVIDERS {
                        cache.failed.insert(id, e.message);
                    }
                    failures = failures.saturating_add(1);
                    let jitter = Timestamp::now().subsec_millisecond() as u64 % 6;
                    Duration::from_secs(
                        jitter
                            + e.retry_after_s
                                .unwrap_or(0)
                                .max((30 << failures.min(5)).min(900)),
                    )
                }
            }
        };
        state.updates.send_modify(|f| f.cta += 1);
        tokio::time::sleep_until(started + delay).await;
    }
}
