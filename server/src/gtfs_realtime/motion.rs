//! Optional, map-only forecasts. Compute once per report, independent of board
//! subscriptions. No look-ahead, retained vehicle tracks or changes to ETAs.
mod geometry;

use self::geometry::{Shape, trace};
use super::TripDescriptor;
use crate::{
    domain::{Origin, ProviderId, TransitPosition},
    schedule::{CHICAGO, Error},
};
use jiff::{
    Timestamp,
    civil::{Date, Weekday},
};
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
    shapes: HashMap<String, ShapeData>,
    days: HashMap<String, HashSet<u32>>,
}

#[derive(Deserialize)]
struct ShapeData {
    route: String,
    points: Vec<Point>,
    platforms: HashMap<String, f64>,
    trips: Vec<(u64, u64, u32)>,
}

#[derive(Default, Copy, Clone)]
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

struct ServiceDay {
    weekday: usize,
    active: Vec<bool>,
    boundaries: [i64; 17],
}

impl ServiceDay {
    fn new(date: Date, active: Vec<bool>) -> Result<Self, Error> {
        // Reports can be on the service date or the next local date. Convert
        // each wall-clock boundary separately to handle both DST transitions.
        let mut boundaries = [0; 17];
        let mut day = date;
        for (i, boundary) in boundaries.iter_mut().enumerate() {
            if i == 8 || i == 16 {
                day = day.tomorrow()?;
            }
            *boundary = CHICAGO
                .to_timestamp(day.at((i % 8 * 3) as i8, 0, 0, 0))?
                .as_second();
        }
        Ok(Self {
            weekday: service_weekday(date),
            active,
            boundaries,
        })
    }

    fn period(&self, observed: Timestamp) -> Option<usize> {
        match self
            .boundaries
            .partition_point(|&at| at <= observed.as_second())
        {
            i @ 1..=16 => Some((i - 1) % 8),
            _ => None,
        }
    }
}

struct Route {
    id: String,
    speeds: Speeds,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Trip {
    service: u32,
    shape: u32,
    route: u32,
}

// Most ids have one interpretation. Keep the common case in the index.
enum Trips {
    One(Trip),
    Several(Vec<Trip>),
}

impl Trips {
    fn insert(&mut self, trip: Trip) {
        if self.candidates().contains(&trip) {
            return;
        }
        match self {
            Self::One(first) => *self = Self::Several(vec![*first, trip]),
            Self::Several(trips) => trips.push(trip),
        }
    }

    fn candidates(&self) -> &[Trip] {
        match self {
            Self::One(trip) => std::slice::from_ref(trip),
            Self::Several(trips) => trips,
        }
    }
}

pub(super) struct Model {
    shapes: Vec<Shape>,
    routes: Vec<Route>,
    // A short alias can refer to several routes and service calendars.
    trips: HashMap<u64, Trips>,
    days: HashMap<String, ServiceDay>,
}

impl Model {
    pub(super) fn load(dir: &Path) -> Result<Self, Error> {
        Self::from_profiles(dir, Self::read_profiles(dir)?)
    }

    fn read_profiles(dir: &Path) -> Result<HashMap<String, Profiles>, Error> {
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
        Ok(speeds)
    }

    fn from_profiles(dir: &Path, speeds: HashMap<String, Profiles>) -> Result<Self, Error> {
        let file = std::fs::File::open(dir.join("shapes.json"))?;
        let data: Geometry = serde_json::from_reader(std::io::BufReader::new(file))?;
        let mut days = HashMap::with_capacity(data.days.len());
        // Dense service indices make calendar checks a single array lookup.
        let mut services = HashMap::new();
        for &id in data.days.values().flatten() {
            let ordinal = u32::try_from(services.len())?;
            services.entry(id).or_insert(ordinal);
        }
        for (key, active) in data.days {
            // A malformed date cannot match a report. Preserve all other dates.
            if let Ok(date) = Date::strptime("%Y%m%d", &key) {
                let mut enabled = vec![false; services.len()];
                for id in active {
                    enabled[services[&id] as usize] = true;
                }
                days.insert(key, ServiceDay::new(date, enabled)?);
            }
        }
        let routes: Vec<_> = speeds
            .into_iter()
            .filter_map(|(id, profiles)| {
                Some(Route {
                    id,
                    speeds: Speeds::new(profiles)?,
                })
            })
            .collect();
        let by_id: HashMap<_, _> = routes
            .iter()
            .enumerate()
            .map(|(i, route)| (route.id.as_str(), i))
            .collect();
        let count = data.shapes.values().map(|s| s.trips.len()).sum::<usize>();
        let mut trips = HashMap::<u64, Trips>::with_capacity(count * 2);
        let mut shapes = Vec::with_capacity(data.shapes.len());
        for shape in data.shapes.into_values() {
            if shape.points.len() < 2
                || shape.points.len() > u32::MAX as usize
                || shape
                    .points
                    .iter()
                    .any(|&[lat, lon]| !(Origin { lat, lon }).valid())
            {
                return Err("invalid CTA motion shape".into());
            }
            let Some(&route) = by_id.get(shape.route.as_str()) else {
                continue;
            };
            let route = u32::try_from(route)?;
            let index = u32::try_from(shapes.len())?;
            for (full, short, service) in shape.trips {
                let Some(&service) = services.get(&service) else {
                    continue;
                };
                let trip = Trip {
                    service,
                    shape: index,
                    route,
                };
                for id in [full, short] {
                    trips
                        .entry(id)
                        .and_modify(|entries| entries.insert(trip))
                        .or_insert(Trips::One(trip));
                }
            }
            shapes.push(Shape::new(&shape.points, shape.platforms));
        }
        if days.is_empty() || trips.is_empty() {
            return Err("empty CTA motion model".into());
        }
        Ok(Self {
            shapes,
            routes,
            trips,
            days,
        })
    }

    fn shape(&self, trip: &TripDescriptor) -> Option<(&Shape, &Speeds, &ServiceDay)> {
        let day = self.days.get(&trip.start_date)?;
        let id = trip.trip_id.parse::<u64>().ok()?;
        let mut matching = self.trips.get(&id)?.candidates().iter().filter(|t| {
            day.active[t.service as usize] && self.routes[t.route as usize].id == trip.route_id
        });
        let found = matching.next()?;
        matching.next().is_none().then(|| {
            (
                &self.shapes[found.shape as usize],
                &self.routes[found.route as usize].speeds,
                day,
            )
        })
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
        let (shape, speeds, day) = self.shape(trip)?;
        let period = day.period(report.freshness.source_observed_at?)?;
        let rail = report.provider_id == ProviderId::CtaRail;
        let point = [report.lat, report.lon];
        // Use the actual approach to the reported platform. A train on
        // a loop can traverse the same track in both directions.
        let (cell, (start, remaining), limit) = if rail {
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
        let pace = speeds.pace(cell, day.weekday, period, rail);
        // The 95th percentile path lengths in the replay. Longer paths still grow.
        let mut path = Vec::with_capacity(if rail { 7 } else { 4 });
        let mut distance = start;
        let mut seconds = 0.;
        let horizons: &[i32] = if rail { &[20, 40, 60] } else { &[BUS_HORIZON] };
        for &horizon in horizons {
            let speed = pace(horizon);
            let time = f64::from(horizon);
            // Independent horizon estimates may regress. Enforce monotone
            // travel and cap each interval, including after a station dwell.
            let max_step = (time - seconds) * if rail { 24. } else { 18. };
            let target = (start + time * speed).clamp(distance, distance + max_step);
            if target - distance < 15. {
                let [lat, lon] = path.last().map_or(point, |p: &[f64; 3]| [p[1], p[2]]);
                path.push([time, lat, lon]);
            } else {
                trace(
                    remaining,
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
fn service_weekday(day: Date) -> usize {
    let holiday = match (day.month(), day.day()) {
        (1, 1) | (7, 4) | (12, 25) => true,
        (5, 25..=31) | (9, 1..=7) => day.weekday() == Weekday::Monday,
        (11, 22..=28) => day.weekday() == Weekday::Thursday,
        _ => false,
    };
    if holiday {
        7
    } else {
        day.weekday().to_monday_one_offset() as usize
    }
}

struct Speeds {
    base: f64,
    // Precompute all weekday and three-hour combinations once per route.
    timed: [[f64; 8]; 7],
    // Per cell, store the baseline and 20, 40, 60 s rail profiles in one lookup.
    // The loader rejects zero counts, so a zero marks a missing profile.
    local: HashMap<Cell, [Profile; 4]>,
}

// Shrink thin pools toward their parent. The counts are observations,
// not independent trips.
fn blend(profile: Option<&Profile>, prior: f64, weight: f64) -> f64 {
    profile.map_or(prior, |p| {
        let n = f64::from(p.samples);
        (p.mps * n + prior * weight) / (n + weight)
    })
}

impl Speeds {
    fn new(profiles: Profiles) -> Option<Self> {
        let base = profiles.get(&((0, 0, 0), 0))?.mps;
        if base < 0.5 {
            return None;
        }
        let timed = std::array::from_fn(|day| {
            std::array::from_fn(|slot| {
                let period = 1 + slot as i32;
                let weekday = 1 + day as i32;
                let usual = blend(profiles.get(&((0, 0, period), 0)), base, 100.);
                blend(
                    profiles.get(&((0, 0, weekday * 10 + period), 0)),
                    usual,
                    250.,
                )
            })
        });
        let mut local = HashMap::<Cell, [Profile; 4]>::new();
        for ((cell, seconds), profile) in profiles {
            if cell.0 != 0 || cell.1 != 0 {
                local.entry(cell).or_default()[seconds as usize / 20] = profile;
            }
        }
        Some(Self { base, timed, local })
    }

    fn pace(&self, cell: Cell, weekday: usize, period: usize, rail: bool) -> impl Fn(i32) -> f64 {
        let timed = self.timed[weekday - 1][period];
        let local = self.local.get(&cell);
        let profile = move |seconds: i32| {
            local
                .map(|p| &p[seconds as usize / 20])
                .filter(|p| p.samples > 0)
        };
        let speed = blend(profile(0), if rail { timed } else { self.base }, 30.);
        // Rail reports repeat at discrete track locations. The clock informs
        // the fallback only. Scaling every block distorts the dwells.
        move |horizon| {
            if rail {
                blend(profile(horizon), speed, 20.)
            } else {
                speed * (timed / self.base).clamp(0.6, 1.6)
            }
        }
    }
}

#[cfg(test)]
mod replay;
#[cfg(test)]
mod tests;
