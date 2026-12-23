//! Optional, map-only forecasts. Compute once per report, independent of board
//! subscriptions. No look-ahead, retained vehicle tracks or changes to ETAs.
use super::TripDescriptor;
use crate::{
    domain::{Origin, ProviderId, TransitPosition},
    schedule::{CHICAGO, Error},
};
use jiff::civil::{Date, Weekday};
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

type Point = [f64; 2];
type Cell = (i32, i32, i32);
type Profiles = HashMap<(Cell, i32), Profile>;
const BUS_HORIZON: i32 = 75;
const MAX_POINTS: usize = 12;

#[derive(Deserialize)]
struct Geometry {
    shapes: HashMap<String, Shape>,
    days: HashMap<String, HashSet<u32>>,
}

#[derive(Deserialize)]
struct Shape {
    route: String,
    points: Vec<Point>,
    platforms: HashMap<String, f64>,
    trips: Vec<(u64, u64, u32)>,
}

struct Profile {
    samples: u32,
    mps: f64,
}

#[derive(Deserialize)]
struct SpeedRow {
    route_id: String,
    cell_y: i32,
    cell_x: i32,
    context: i32,
    seconds: i32,
    n: u32,
    mps: f64,
}

pub(super) struct Model {
    shapes: Vec<Shape>,
    // CTA trip_id and schd_trip_id aliases, sorted by numeric id. A short
    // alias can belong to several editions with disjoint service calendars.
    trips: Vec<(u64, u32, u32)>,
    days: HashMap<String, HashSet<u32>>,
    speeds: HashMap<String, Profiles>,
}

impl Model {
    pub(super) fn load(dir: &Path) -> Result<Self, Error> {
        let file = std::fs::File::open(dir.join("shapes.json"))?;
        let data: Geometry = serde_json::from_reader(std::io::BufReader::new(file))?;
        let mut shapes = Vec::with_capacity(data.shapes.len());
        let count = data.shapes.values().map(|s| s.trips.len()).sum::<usize>();
        let mut trips = Vec::with_capacity(count * 2);
        for mut shape in data.shapes.into_values() {
            if shape.points.len() < 2
                || shape
                    .points
                    .iter()
                    .any(|&[lat, lon]| !(Origin { lat, lon }).valid())
            {
                return Err("invalid CTA motion shape".into());
            }
            let index = u32::try_from(shapes.len())?;
            for (full, short, service) in std::mem::take(&mut shape.trips) {
                for id in [full, short] {
                    trips.push((id, service, index));
                }
            }
            shapes.push(shape);
        }
        trips.sort_unstable();
        trips.dedup();
        let mut speeds = HashMap::<String, Profiles>::new();
        let mut csv = csv::Reader::from_path(dir.join("speeds.csv"))?;
        for row in csv.deserialize::<SpeedRow>() {
            let row = row?;
            if row.n == 0
                || !(0.0..=30.0).contains(&row.mps)
                || !matches!(row.seconds, 0 | 20 | 40 | 60)
            {
                return Err("invalid CTA speed profile".into());
            }
            let cell = (row.cell_y, row.cell_x, row.context);
            speeds.entry(row.route_id).or_default().insert(
                (cell, row.seconds),
                Profile {
                    samples: row.n,
                    mps: row.mps,
                },
            );
        }
        if speeds.is_empty() || trips.is_empty() || data.days.is_empty() {
            return Err("empty CTA motion model".into());
        }
        Ok(Self {
            shapes,
            trips,
            days: data.days,
            speeds,
        })
    }

    fn shape(&self, trip: &TripDescriptor) -> Option<&Shape> {
        let active = self.days.get(&trip.start_date)?;
        let id = trip.trip_id.parse::<u64>().ok()?;
        let start = self.trips.partition_point(|t| t.0 < id);
        let mut matching = self.trips[start..]
            .iter()
            .take_while(|t| t.0 == id)
            .filter(|t| active.contains(&t.1))
            .map(|t| &self.shapes[t.2 as usize])
            .filter(|s| s.route == trip.route_id);
        let shape = matching.next()?;
        matching.next().is_none().then_some(shape)
    }

    pub(super) fn predict(
        &self,
        trip: &TripDescriptor,
        report: &TransitPosition,
        stop: &str,
    ) -> Option<Vec<[f64; 3]>> {
        if trip.schedule_relationship != 0 {
            return None;
        }
        let shape = self.shape(trip)?;
        let at = CHICAGO.to_datetime(report.freshness.source_observed_at?);
        let day = Date::strptime("%Y%m%d", &trip.start_date).ok()?;
        if day != at.date() && day != at.date().yesterday().ok()? {
            return None;
        }
        let rail = report.provider_id == ProviderId::CtaRail;
        let point = [report.lat, report.lon];
        // Use the actual approach to the reported platform. A train on
        // a loop can traverse the same track in both directions.
        let (cell, start, limit) = if rail {
            let end = *shape.platforms.get(stop)?;
            // CTA can name a platform several stops ahead. Limit the
            // search to the approaching leg and keep the ambiguity check.
            let start = shape.project(point, end - 5_000., end + 40., None)?;
            (cell(point, 5000., 5000., stop.parse().ok()?), start, end)
        } else {
            let bearing = f64::from(report.bearing?);
            let octant = ((bearing + 22.5) / 45.) as i32 % 8;
            let start = shape.project(point, 0., f64::INFINITY, Some(bearing))?;
            (cell(point, 500., 400., octant), start, f64::INFINITY)
        };
        if start < 20. || limit - start < 15. {
            return None;
        }
        let profiles = self.speeds.get(&trip.route_id)?;
        let mut path = Vec::new();
        let mut distance = start;
        let mut seconds = 0.;
        let horizons: &[i32] = if rail { &[20, 40, 60] } else { &[BUS_HORIZON] };
        for &horizon in horizons {
            let speed = pace(profiles, cell, day, at.hour(), horizon)?;
            let time = f64::from(horizon);
            // Independent horizon estimates may regress. Enforce monotone
            // travel and cap each interval, including after a station dwell.
            let max_step = (time - seconds) * if rail { 24. } else { 18. };
            let target = (start + time * speed).clamp(distance, distance + max_step);
            if target - distance < 15. {
                let [lat, lon] = path.last().map_or(point, |p: &[f64; 3]| [p[1], p[2]]);
                path.push([time, lat, lon]);
            } else {
                shape.trace(
                    &mut path,
                    distance,
                    target.min(limit),
                    seconds,
                    (target - distance) / (time - seconds),
                );
                distance = target;
            }
            if distance >= limit || path.len() == MAX_POINTS {
                break;
            }
            seconds = time;
        }
        (distance > start && !path.is_empty()).then_some(path)
    }
}

fn cell([lat, lon]: Point, y: f64, x: f64, direction: i32) -> Cell {
    (
        (lat * y).floor() as i32,
        (lon * x).floor() as i32,
        direction,
    )
}

// CTA runs a Sunday timetable on these six holidays. Check actual service
// eligibility separately against calendar.txt and calendar_dates.txt.
fn service_weekday(day: Date) -> i32 {
    let holiday = match (day.month(), day.day()) {
        (1, 1) | (7, 4) | (12, 25) => true,
        (5, 25..=31) | (9, 1..=7) => day.weekday() == Weekday::Monday,
        (11, 22..=28) => day.weekday() == Weekday::Thursday,
        _ => false,
    };
    if holiday {
        7
    } else {
        i32::from(day.weekday().to_monday_one_offset())
    }
}

// Shrink thin pools toward their parent. Preserve local differences (e.g.
// a slow turn vs an express segment) while applying the route's rush-hour
// multiplier. The counts are observations, not independent trips.
fn pace(profiles: &Profiles, cell: Cell, day: Date, hour: i8, horizon: i32) -> Option<f64> {
    let base = profiles.get(&((0, 0, 0), 0))?.mps;
    if base < 0.5 {
        return None;
    }
    let blend = |key, seconds, prior, weight| {
        profiles.get(&(key, seconds)).map_or(prior, |p| {
            let n = f64::from(p.samples);
            (p.mps * n + prior * weight) / (n + weight)
        })
    };
    let period = 1 + i32::from(hour) / 3;
    let usual = blend((0, 0, period), 0, base, 100.);
    let timed = blend((0, 0, service_weekday(day) * 10 + period), 0, usual, 250.);
    if horizon == BUS_HORIZON {
        let local = blend(cell, 0, base, 30.);
        Some(local * (timed / base).clamp(0.6, 1.6))
    } else {
        // Rail reports repeat at discrete track locations. Here the clock
        // informs the fallback only. Scaling every block distorts the dwells.
        let local = blend(cell, 0, timed, 30.);
        Some(blend(cell, horizon, local, 20.))
    }
}

// Local equirectangular metres over a short Chicago segment. Never use
// GTFS shape_dist_traveled as a metre count or the offset drawing tiles.
fn delta(a: Point, b: Point) -> Point {
    [(b[0] - a[0]) * 111195., (b[1] - a[1]) * 82800.]
}

impl Shape {
    fn project(&self, point: Point, min: f64, max: f64, bearing: Option<f64>) -> Option<f64> {
        let mut progress = 0.;
        let mut nearby = Vec::new();
        for pair in self.points.windows(2) {
            let [y, x] = delta(pair[0], pair[1]);
            let len = (y * y + x * x).sqrt();
            if len == 0. {
                continue;
            }
            let [v, u] = delta(pair[0], point);
            let t = ((x * u + y * v) / (len * len)).clamp(0., 1.);
            let along = progress + len * t;
            let error = (x * t - u).powi(2) + (y * t - v).powi(2);
            if (min..=max).contains(&along) && error <= 52. * 52. {
                nearby.push((error.sqrt(), along, y / len, x / len));
            }
            progress += len;
        }
        let &(error, found, north, east) = nearby.iter().min_by(|a, b| a.0.total_cmp(&b.0))?;
        if let Some(bearing) = bearing {
            let (sin, cos) = bearing.to_radians().sin_cos();
            if error > 30. || north * cos + east * sin < -std::f64::consts::FRAC_1_SQRT_2 {
                return None;
            }
        }
        // Reject detours and crossings with two plausible distances along the trip.
        let ambiguous = nearby
            .iter()
            .any(|(d, s, _, _)| *d <= error + 12. && (s - found).abs() > 80.);
        (error <= 40. && !ambiguous).then_some(found)
    }

    fn trace(&self, path: &mut Vec<[f64; 3]>, start: f64, end: f64, offset: f64, speed: f64) {
        let mut progress = 0.;
        for pair in self.points.windows(2) {
            let [y, x] = delta(pair[0], pair[1]);
            let len = (y * y + x * x).sqrt();
            let target = (progress + len).min(end);
            if target > start && len > 0. {
                let seconds = ((offset + (target - start) / speed) * 10.).round() / 10.;
                if seconds > path.last().map_or(0., |p: &[f64; 3]| p[0]) {
                    let t = (target - progress) / len;
                    let coord = |a: f64, b: f64| ((a + (b - a) * t) * 1e6).round() / 1e6;
                    path.push([
                        seconds,
                        coord(pair[0][0], pair[1][0]),
                        coord(pair[0][1], pair[1][1]),
                    ]);
                }
            }
            progress += len;
            if progress >= end || path.len() == MAX_POINTS {
                break;
            }
        }
    }
}

#[cfg(test)]
mod replay;
#[cfg(test)]
mod tests;
