//! Separate parallel services for display only. The exported geometry stays
//! on the geographic centerline and never inherits a screen-space offset.
use super::{
    Route,
    cartography::{Index, Point, rounded, samples},
};

pub(super) struct Track<'a> {
    route: &'a str,
    alignment: Index,
}

impl<'a> Track<'a> {
    pub(super) fn from_route(route: &'a Route) -> Self {
        let mut alignment = Index::default();
        for path in &route.geometry.coordinates {
            let points: Vec<_> = path.iter().copied().map(Point::project).collect();
            alignment.add(&points);
        }
        Self {
            route: &route.properties.route,
            alignment,
        }
    }
}

// Prefer a continuous guide around the Loop. Every service compares itself
// with the same guide, even when its GTFS trip runs the other way.
fn order(route: &str) -> (usize, &str) {
    let lanes = ["Brown", "Purple", "Green", "Pink", "Orange", "Blue"];
    (
        lanes
            .iter()
            .position(|&r| r == route)
            .unwrap_or(lanes.len()),
        route,
    )
}

pub(super) struct Layout {
    // A signed lateral displacement in units of one stroke spacing.
    points: Vec<(Point, Point)>,
    join: Option<(usize, usize)>,
}

impl Layout {
    pub(super) fn new(path: &[Point], route: &str, tracks: &[Track<'_>]) -> Self {
        let line = samples(path, 6.);
        let mut lanes = Vec::with_capacity(line.len());
        let mut normals = Vec::with_capacity(line.len());
        let mut corrections = Vec::with_capacity(line.len());
        let mut guides = Vec::with_capacity(line.len());
        for (i, &p) in line.iter().enumerate() {
            let before = line[i.saturating_sub(1)];
            let after = line[(i + 1).min(line.len() - 1)];
            let direction = ((p - before).unit() + (after - p).unit()).unit();
            normals.push(direction.left());
            let mut guide = order(route);
            let mut correction = 0.;
            let mut sign = 1.;
            let mut lane = 0.;
            for track in tracks {
                if track.route == route || track.alignment.is_empty() {
                    continue;
                }
                let mut distance = 3.5;
                let mut heading = 0.;
                let mut offset = 0.;
                for (a, b) in track.alignment.nearby(p) {
                    let parallel = (b - a).unit().dot(direction);
                    if parallel.abs() < 0.94 {
                        continue;
                    }
                    let delta = p.closest(a, b) - p;
                    let d = delta.norm();
                    if d < distance {
                        heading = parallel.signum();
                        offset = delta.dot(direction.left());
                        distance = d;
                    }
                }
                if heading != 0. {
                    let rank = order(track.route);
                    if rank < guide {
                        guide = rank;
                        correction = offset;
                        sign = heading;
                    }
                    lane += if rank < order(route) { 0.5 } else { -0.5 };
                }
            }
            // Green runs clockwise on the Loop, opposite the Brown and
            // Purple guide paths. Keep the west approach in the same order.
            if guide.1 == "Green" {
                sign = -sign;
            }
            lanes.push(lane * sign);
            corrections.push(correction);
            guides.push(guide);
        }

        // Feather lane changes over 50 m at splits and junctions. GTFS
        // variants can trace slightly different arcs on the same track.
        // Locally align their centerlines to the guide before spreading
        // them, so the inner line of a tight bend cannot kink inward.
        let mut distance = vec![0.];
        for (i, pair) in line.windows(2).enumerate() {
            distance.push(distance[i] + (pair[1] - pair[0]).norm());
        }
        let mut points = Vec::with_capacity(line.len());
        for (i, &p) in line.iter().enumerate() {
            let mut sum = 0.;
            let mut weight = 0.;
            let mut shift = 0.;
            let mut normal = Point(0., 0.);
            let mut local = 0.;
            let mut confidence = 1.0_f64;
            let start = distance.partition_point(|d| *d < distance[i] - 50.);
            for j in start..line.len() {
                let d = (distance[j] - distance[i]).abs();
                if d > 50. {
                    break;
                }
                let w = (1. - d / 50.).powi(2);
                weight += w;
                // Ease in only after a merge. A nearby diverging track
                // must not pull the next few points toward the switch.
                if guides[i] != guides[j] {
                    confidence = confidence.min(d / 40.);
                }
                if d < 12. {
                    let k = 1. - d / 12.;
                    shift += k * corrections[j];
                    normal = normal + normals[j] * k;
                    local += k;
                }
                sum += w * lanes[j];
            }
            let normal = normal.unit();
            points.push((
                p + normal * (confidence * shift / local),
                normal * (sum / weight),
            ));
        }
        let join = return_junction(&line, &distance);
        Self { points, join }
    }

    pub(super) fn at_zoom(&self, metres_per_pixel: f64) -> Vec<Point> {
        // Cap width when zoomed out so that inner arcs cannot fold back
        // and parallel services stay in the vicinity of their real tracks.
        let spacing = (metres_per_pixel * 4.5).min(5.5);
        let mut line: Vec<_> = self
            .points
            .iter()
            .map(|&(p, offset)| p + offset * spacing)
            .collect();
        if let Some((from, to)) = self.join {
            let (a, b) = (line[from], line[to]);
            let u = (a - line[from - 1]).unit();
            let v = (line[to - 1] - b).unit();
            let denominator = u.left().dot(v);
            if denominator.abs() > 0.8 {
                let t = (b - a).left().dot(v) / denominator;
                let corner = a + u * t;
                if (12.0..80.0).contains(&t) && (12.0..80.0).contains(&(b - corner).dot(v)) {
                    line.truncate(from);
                    line.extend(rounded(&[a, corner, b], false));
                }
            }
        }
        line
    }
}

// Some trains circle the Loop and rejoin their incoming stem. Moving the
// centerline sideways independently at the two visits would leave a gap.
// Locate both approaches in the unshifted path, then reconnect their
// displaced tangents separately at each zoom.
fn return_junction(line: &[Point], distance: &[f64]) -> Option<(usize, usize)> {
    let last = line.len() - 1;
    let end = line[last];
    let stem = line
        .windows(2)
        .enumerate()
        .find(|(i, pair)| {
            distance[last] - distance[*i] > 300.
                && (end - end.closest(pair[0], pair[1])).norm() < 0.25
        })?
        .0;
    let from = distance.partition_point(|&d| d < distance[last] - 52.);
    let to = distance.partition_point(|&d| d < distance[stem] - 38.);
    (from > 0 && to > 0 && from > to).then_some((from, to))
}
