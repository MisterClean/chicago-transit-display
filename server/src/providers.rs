use crate::{domain::*, transport::FeedError};
use chrono::{DateTime, Duration, Utc};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub fn text(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::to_owned)
        .or_else(|| value.as_i64().map(|n| n.to_string()))
        .filter(|s| !s.is_empty() && s.len() <= 200)
}
pub fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|x| x.is_finite())
}
pub fn integer(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| value.as_str()?.parse().ok())
}
pub fn flag(value: &Value) -> Option<bool> {
    value.as_bool().or_else(|| match value.as_str() {
        Some("true") => Some(true),
        Some("false") => Some(false),
        _ => match integer(value) {
            Some(0) => Some(false),
            Some(1) => Some(true),
            _ => None,
        },
    })
}
fn count(value: &Value) -> Option<u32> {
    integer(value)
        .filter(|n| (0..=100_000).contains(n))
        .map(|n| n as u32)
}

fn source_time(value: &Value, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    integer(value)
        .and_then(|s| DateTime::from_timestamp(s, 0))
        .filter(|t| *t <= now + Duration::seconds(30))
}
fn required(value: &Value) -> Result<String, FeedError> {
    text(value).ok_or_else(FeedError::invalid)
}

pub fn gbfs_meta(root: &Value, now: DateTime<Utc>) -> Result<(DateTime<Utc>, u64), FeedError> {
    if !root["version"]
        .as_str()
        .is_some_and(|v| v.starts_with("2."))
    {
        return Err(FeedError::invalid());
    }
    let source = source_time(&root["last_updated"], now).ok_or_else(FeedError::invalid)?;
    let ttl = integer(&root["ttl"])
        .filter(|v| (0..=86400).contains(v))
        .ok_or_else(FeedError::invalid)? as u64;
    Ok((source, ttl.max(60)))
}

pub fn parse_types(root: &Value) -> Result<HashMap<String, String>, FeedError> {
    let records = root["data"]["vehicle_types"]
        .as_array()
        .ok_or_else(FeedError::invalid)?;
    if records.is_empty() || records.len() > 100 {
        return Err(FeedError::invalid());
    }
    Ok(records
        .iter()
        .filter_map(|r| {
            let kind = match (r["form_factor"].as_str()?, r["propulsion_type"].as_str()?) {
                ("bicycle", "human") => "classic",
                ("bicycle", "electric_assist" | "electric") => "electric",
                ("scooter" | "scooter_standing" | "scooter_seated", "electric") => "scooter",
                _ => return None,
            };
            Some((text(&r["vehicle_type_id"])?, kind.into()))
        })
        .collect())
}

pub fn parse_stations(root: &Value) -> Result<Vec<Place>, FeedError> {
    let records = root["data"]["stations"]
        .as_array()
        .ok_or_else(FeedError::invalid)?;
    if records.len() > 10_000 {
        return Err(FeedError::invalid());
    }
    let mut result = Vec::new();
    let mut ids = HashSet::new();
    for r in records {
        let sid = required(&r["station_id"])?;
        let lat = number(&r["lat"]).ok_or_else(FeedError::invalid)?;
        let lon = number(&r["lon"]).ok_or_else(FeedError::invalid)?;
        if !(Origin { lat, lon }).valid() {
            continue;
        }
        if !ids.insert(sid.clone()) {
            return Err(FeedError::invalid());
        }
        result.push(Place {
            id: format!("divvy:shared_station:{sid}"),
            provider_id: ProviderId::Divvy,
            source_id: sid,
            kind: "shared_station".into(),
            name: required(&r["name"])?,
            lat,
            lon,
            routes: vec![],
            direction: if flag(&r["is_virtual_station"]) == Some(true) {
                Some("Virtual station".into())
            } else {
                None
            },
            color: None,
        });
    }
    Ok(result)
}

#[derive(Clone, Debug)]
pub struct StationSnapshot {
    pub availability: Availability,
    pub freshness: Freshness,
}

pub fn parse_station_status(
    root: &Value,
    types: &HashMap<String, String>,
    now: DateTime<Utc>,
) -> Result<HashMap<String, StationSnapshot>, FeedError> {
    let (source, _) = gbfs_meta(root, now)?;
    let records = root["data"]["stations"]
        .as_array()
        .ok_or_else(FeedError::invalid)?;
    if records.len() > 10_000 {
        return Err(FeedError::invalid());
    }
    let mut result = HashMap::new();
    for r in records {
        let id = required(&r["station_id"])?;
        let record_time = source_time(&r["last_reported"], now)
            .ok_or_else(FeedError::invalid)?
            .min(source);
        let mut counts = HashMap::<String, u32>::new();
        if let Some(available) = r["vehicle_types_available"].as_array() {
            if available.len() > 100 {
                return Err(FeedError::invalid());
            }
            let mut seen_types = HashSet::new();
            for t in available {
                let id = required(&t["vehicle_type_id"])?;
                if !seen_types.insert(id.clone()) {
                    return Err(FeedError::invalid());
                }
                if let Some(kind) = types.get(&id) {
                    let n = count(&t["count"]).ok_or_else(FeedError::invalid)?;
                    let total = counts.entry(kind.clone()).or_default();
                    *total = total
                        .checked_add(n)
                        .filter(|n| *n <= 100_000)
                        .ok_or_else(FeedError::invalid)?;
                }
            }
        }
        let renting = flag(&r["is_renting"]);
        let installed = flag(&r["is_installed"]);
        let rental_state = if renting == Some(false) || installed == Some(false) {
            "unavailable"
        } else if renting == Some(true) && installed == Some(true) {
            "available"
        } else {
            "unknown"
        };
        let availability = Availability {
            classic: counts.get("classic").copied(),
            electric: counts.get("electric").copied(),
            scooters: counts.get("scooter").copied(),
            docks: count(&r["num_docks_available"]),
            rental_state: rental_state.into(),
        };
        result.insert(
            id,
            StationSnapshot {
                availability,
                freshness: Freshness::new(now, Some(record_time), 90, 180),
            },
        );
    }
    Ok(result)
}

pub fn parse_vehicles(
    root: &Value,
    types: &HashMap<String, String>,
    now: DateTime<Utc>,
) -> Result<Vec<Vehicle>, FeedError> {
    let (source, _) = gbfs_meta(root, now)?;
    let records = root["data"]["bikes"]
        .as_array()
        .ok_or_else(FeedError::invalid)?;
    if records.len() > 30_000 {
        return Err(FeedError::invalid());
    }
    let mut result = Vec::new();
    let mut ids = HashSet::new();
    for r in records {
        // GBFS free_bike_status may contain docked, reserved or disabled vehicles.
        if flag(&r["is_reserved"]) != Some(false)
            || flag(&r["is_disabled"]) != Some(false)
            || text(&r["station_id"]).is_some()
        {
            continue;
        }
        let Some(kind) = text(&r["vehicle_type_id"]).and_then(|id| types.get(&id)) else {
            continue;
        };
        let (Some(lat), Some(lon), Some(id)) =
            (number(&r["lat"]), number(&r["lon"]), text(&r["bike_id"]))
        else {
            continue;
        };
        if !(Origin { lat, lon }).valid() || !ids.insert(id.clone()) {
            continue;
        }
        let record_time = if r["last_reported"].is_null() {
            source
        } else {
            let Some(t) = source_time(&r["last_reported"], now) else {
                continue;
            };
            t.min(source)
        };
        let freshness = Freshness::new(now, Some(record_time), 90, 120);
        if freshness.state == Age::Unavailable {
            continue;
        }
        result.push(Vehicle {
            id,
            lat,
            lon,
            vehicle_type: kind.clone(),
            distance_m: 0.0,
            location_label: None,
            freshness,
        });
    }
    Ok(result)
}
