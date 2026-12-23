//! Offline evaluation against future CTA reports. See docs/cta-motion.md.
use super::geometry::delta;
use super::*;
use crate::domain::{Freshness, route_color, route_name};
use jiff::Timestamp;
use sha2::{Digest, Sha256};
use std::{hint::black_box, path::PathBuf, time::Instant};

#[derive(Deserialize)]
struct Pair {
    route_id: String,
    trip_id: String,
    start_date: String,
    schedule_relationship: i32,
    observed: i64,
    lat: f64,
    lon: f64,
    bearing: Option<f32>,
    platform: String,
    fetched: f64,
    elapsed: f64,
    target_lat: f64,
    target_lon: f64,
}

impl Pair {
    fn input(&self) -> Result<(TripDescriptor, TransitPosition), Error> {
        let trip = TripDescriptor {
            trip_id: self.trip_id.clone(),
            start_date: self.start_date.clone(),
            route_id: self.route_id.clone(),
            schedule_relationship: self.schedule_relationship,
            ..Default::default()
        };
        let route = route_name(&trip.route_id);
        let rail = route_color(&route).is_some();
        let observed = Timestamp::from_second(self.observed)?;
        let report = TransitPosition {
            id: String::new(),
            route,
            provider_id: if rail {
                ProviderId::CtaRail
            } else {
                ProviderId::CtaBus
            },
            lat: self.lat,
            lon: self.lon,
            bearing: self.bearing.filter(|b| (0.0..360.0).contains(b)),
            freshness: Freshness::new(
                Timestamp::from_second(self.fetched as i64)?,
                Some(observed),
                90,
                120,
            ),
            estimate: Vec::new(),
        };
        Ok((trip, report))
    }
}

// Match the map's piecewise linear interpolation and final hold.
fn error(pair: &Pair, path: &[[f64; 3]]) -> f64 {
    let mut point = [pair.lat, pair.lon];
    let mut previous = 0.;
    for &[end, lat, lon] in path {
        let t = ((pair.elapsed - previous) / (end - previous)).min(1.);
        point[0] += (lat - point[0]) * t;
        point[1] += (lon - point[1]) * t;
        if t < 1. {
            break;
        }
        previous = end;
    }
    let [y, x] = delta(point, [pair.target_lat, pair.target_lon]);
    x.hypot(y)
}

#[test]
#[ignore = "requires a local motion model and held-out gtfsrt.io samples"]
fn score_archive() -> Result<(), Error> {
    let dir = PathBuf::from(std::env::var_os("CTA_MOTION_DIR").ok_or("need CTA_MOTION_DIR")?);
    let model = Model::load(&dir)?;
    // Compare the same directional paths and guards, changing only speeds.
    let mut simple = Model::read_profiles(&dir)?;
    let mut spatial = Model::read_profiles(&dir)?;
    let mut hourly = Model::read_profiles(&dir)?;
    for profiles in spatial.values_mut() {
        profiles.retain(|&((y, _, context), _), _| y != 0 || context == 0);
    }
    for profiles in hourly.values_mut() {
        profiles.retain(|&((y, _, context), _), _| y != 0 || context < 10);
    }
    for (route, profiles) in &mut simple {
        profiles.clear();
        let rail = route_color(&route_name(route)).is_some();
        profiles.insert(
            ((0, 0, 0), 0),
            Profile {
                samples: 1,
                mps: if rail { 7.5 } else { 4.5 },
            },
        );
    }
    let simple = Model::from_profiles(&dir, simple)?;
    let spatial = Model::from_profiles(&dir, spatial)?;
    let hourly = Model::from_profiles(&dir, hourly)?;
    let mut input = csv::Reader::from_path(dir.join("replay.csv"))?;
    let mut scores = csv::Writer::from_path(dir.join("scores.csv"))?;
    scores.write_record([
        "mode", "route", "elapsed", "ahead", "points", "held", "simple", "spatial", "hourly",
        "estimate",
    ])?;
    let mut count = 0;
    let mut projected = 0;
    let mut duration = std::time::Duration::ZERO;
    for row in input.deserialize() {
        let p: Pair = row?;
        let (trip, report) = p.input()?;
        let rail = report.provider_id == ProviderId::CtaRail;
        let start = Instant::now();
        let path = model
            .predict(&trip, &report, &p.platform)
            .unwrap_or_default();
        duration += start.elapsed();
        count += 1;
        projected += u32::from(!path.is_empty());
        let score = |candidate: &Model| {
            let predicted = candidate
                .predict(&trip, &report, &p.platform)
                .unwrap_or_default();
            error(&p, &predicted)
        };
        scores.serialize((
            if rail { "rail" } else { "bus" },
            &trip.route_id,
            p.elapsed,
            p.observed as f64 + p.elapsed - p.fetched,
            path.len(),
            error(&p, &[]),
            score(&simple),
            score(&spatial),
            score(&hourly),
            error(&p, &path),
        ))?;
    }
    scores.flush()?;
    assert!(
        projected > 0,
        "no forecasts, check that the static GTFS edition covers the replay dates"
    );
    println!(
        "{count} forecasts in {duration:?} ({:?} per observation)",
        duration / count
    );
    Ok(())
}

// Measure the shared collector's forecast work independently of CSV parsing,
// scoring, and the per-row timer in score_archive. Include misses and drops.
#[test]
#[ignore = "requires a local motion model and held-out gtfsrt.io samples"]
fn benchmark_forecasts() -> Result<(), Error> {
    let dir = PathBuf::from(std::env::var_os("CTA_MOTION_DIR").ok_or("need CTA_MOTION_DIR")?);
    let model = Model::load(&dir)?;
    let mut inputs = Vec::new();
    for row in csv::Reader::from_path(dir.join("replay.csv"))?.deserialize() {
        let pair: Pair = row?;
        let (trip, report) = pair.input()?;
        inputs.push((trip, report, pair.platform));
    }
    let mut digest = Sha256::new();
    let mut projected = 0;
    for (trip, report, stop) in &inputs {
        let path = model.predict(trip, report, stop);
        digest.update([u8::from(path.is_some())]);
        if let Some(path) = path {
            projected += 1;
            digest.update([u8::try_from(path.len())?]);
            for value in path.iter().flatten() {
                digest.update(value.to_le_bytes());
            }
        }
    }
    assert!(projected > 0, "no forecasts, check the static GTFS edition");
    println!(
        "{projected}/{} paths, SHA-256 {:x}",
        inputs.len(),
        digest.finalize()
    );
    for _ in 0..5 {
        let start = Instant::now();
        for (trip, report, stop) in &inputs {
            black_box(model.predict(trip, report, stop));
        }
        let elapsed = start.elapsed();
        println!(
            "{} forecasts in {elapsed:?} ({} ns/observation)",
            inputs.len(),
            elapsed.as_nanos() / inputs.len() as u128
        );
    }
    Ok(())
}
