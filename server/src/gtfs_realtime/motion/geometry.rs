//! Index candidate segments once, then use the original f64 projection and
//! rounding on every surviving segment in trip order.
use super::{MAX_POINTS, Point};
use std::collections::HashMap;

// Local equirectangular metres over a short Chicago segment. Never use
// GTFS shape_dist_traveled as a metre count or the offset drawing tiles.
const NORTH: f64 = 111195.;
const EAST: f64 = 82800.;

pub(super) fn delta(a: Point, b: Point) -> Point {
    [(b[0] - a[0]) * NORTH, (b[1] - a[1]) * EAST]
}

// Keep both values. Subtracting cumulative distances to recover length
// can change a rounded waypoint at a half-microdegree boundary.
pub(super) struct Segment {
    from: Point,
    to: Point,
    progress: f64,
    len: f64,
}

pub(super) struct Shape {
    pub(super) platforms: HashMap<String, f64>,
    segments: Vec<Segment>,
    // A bin spans every segment that could match, in trip order,
    // including retraced legs and crossings.
    low: Point,
    width: usize,
    bins: Vec<std::ops::Range<u32>>,
}

fn bin(low: Point, point: Point) -> [usize; 2] {
    delta(low, point).map(|metres| (metres / 500.) as usize)
}

impl Shape {
    pub(super) fn new(points: &[Point], platforms: HashMap<String, f64>) -> Self {
        let mut low = points[0];
        let mut high = points[0];
        let mut segments = Vec::with_capacity(points.len() - 1);
        let mut progress = 0.;
        for pair in points.windows(2) {
            let (from, to) = (pair[0], pair[1]);
            let [y, x] = delta(from, to);
            let len = (y * y + x * x).sqrt();
            if len == 0. {
                continue;
            }
            segments.push(Segment {
                from,
                to,
                progress,
                len,
            });
            progress += len;
            for axis in 0..2 {
                low[axis] = low[axis].min(to[axis]);
                high[axis] = high[axis].max(to[axis]);
            }
        }
        let [y, x] = bin(low, high);
        let width = x + 1;
        let mut bins = vec![0..0; width * (y + 1)];
        for (i, s) in segments.iter().enumerate() {
            // Pad beyond the exact 52 m gate so rounding at a cell boundary
            // cannot remove a candidate.
            let corner = |axis: usize, pad: f64| {
                (
                    s.from[axis].min(s.to[axis]) - pad,
                    s.from[axis].max(s.to[axis]) + pad,
                )
            };
            let (south, north) = corner(0, 53. / NORTH);
            let (west, east) = corner(1, 53. / EAST);
            let [y0, x0] = bin(low, [south, west]);
            let [y1, x1] = bin(low, [north, east]);
            for row in y0..=y1.min(y) {
                for cell in &mut bins[row * width + x0..=row * width + x1.min(x)] {
                    if cell.end == 0 {
                        cell.start = i as u32;
                    }
                    cell.end = i as u32 + 1;
                }
            }
        }
        Self {
            platforms,
            segments,
            low,
            width,
            bins,
        }
    }

    pub(super) fn project(
        &self,
        point: Point,
        min: f64,
        max: f64,
        bearing: Option<f64>,
    ) -> Option<(f64, &[Segment])> {
        let [y, x] = bin(self.low, point);
        let row = y.min(self.bins.len() / self.width - 1);
        let range = &self.bins[row * self.width + x.min(self.width - 1)];
        let mut nearby = self.segments[range.start as usize..range.end as usize]
            .iter()
            .enumerate()
            .filter_map(|(i, s)| {
                let [y, x] = delta(s.from, s.to);
                let [v, u] = delta(s.from, point);
                let t = ((x * u + y * v) / (s.len * s.len)).clamp(0., 1.);
                let along = s.progress + s.len * t;
                let error = (x * t - u).powi(2) + (y * t - v).powi(2);
                ((min..=max).contains(&along) && error <= 52. * 52.)
                    .then(|| (error.sqrt(), along, i))
            });
        let mut scan = nearby.clone();
        let mut closest = scan.next()?;
        let first = closest.1;
        let mut last = first;
        for candidate in scan {
            last = candidate.1;
            if candidate.0 < closest.0 {
                closest = candidate;
            }
        }
        let (error, found, index) = closest;
        let remaining = &self.segments[range.start as usize + index..];
        if let Some(bearing) = bearing {
            let (sin, cos) = bearing.to_radians().sin_cos();
            let s = &remaining[0];
            let [y, x] = delta(s.from, s.to);
            if error > 30. || y / s.len * cos + x / s.len * sin < -std::f64::consts::FRAC_1_SQRT_2 {
                return None;
            }
        }
        // Progress is ordered. Only recheck competing distances if some
        // candidate is far enough along the trip to create ambiguity.
        let ambiguous = (found - first > 80. || last - found > 80.)
            && nearby.any(|(d, s, _)| d <= error + 12. && (s - found).abs() > 80.);
        (error <= 40. && !ambiguous).then_some((found, remaining))
    }
}

pub(super) fn trace(
    segments: &[Segment],
    path: &mut Vec<[f64; 3]>,
    start: f64,
    end: f64,
    offset: f64,
    speed: f64,
) {
    for s in segments {
        let target = (s.progress + s.len).min(end);
        if target > start {
            let seconds = ((offset + (target - start) / speed) * 10.).round() / 10.;
            if seconds > path.last().map_or(0., |p: &[f64; 3]| p[0]) {
                let t = (target - s.progress) / s.len;
                let coord = |a: f64, b: f64| ((a + (b - a) * t) * 1e6).round() / 1e6;
                path.push([
                    seconds,
                    coord(s.from[0], s.to[0]),
                    coord(s.from[1], s.to[1]),
                ]);
            }
        }
        if s.progress + s.len >= end || path.len() == MAX_POINTS {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn complex_geometry_produces_a_bounded_monotone_path() {
        let shape = Shape::new(
            &(0..50)
                .map(|i| [41.94, -87.66 + f64::from(i) * 0.0001])
                .collect::<Vec<_>>(),
            HashMap::new(),
        );
        let mut path = vec![];
        trace(&shape.segments, &mut path, 0., 300., 0., 4.);
        assert_eq!(path.len(), MAX_POINTS);
        assert!(path.windows(2).all(|p| p[0][0] < p[1][0] && p[1][0] <= 75.));
    }

    #[test]
    fn grid_search_matches_an_exhaustive_scan_at_edges_and_overlaps() {
        let point = |y: f64, x: f64| [41.91 + y / NORTH, -87.70 + x / EAST];
        let vertices = vec![
            point(0., 0.),
            point(0., 0.),
            point(0., 1_500.),
            point(2_000., 1_500.),
            point(2_000., 501.),
            point(0., 501.),
            point(0., 490.),
            point(1_400., 490.),
            point(2_000., 0.),
        ];
        let indexed = Shape::new(&vertices, HashMap::new());
        let mut exhaustive = Shape::new(&vertices, HashMap::new());
        exhaustive.bins.fill(0..exhaustive.segments.len() as u32);
        for y in [-40., 0., 499., 500., 501., 900., 1_480., 1_999., 2_030.] {
            for x in (-53..=1_553).step_by(3) {
                let p = point(y, f64::from(x));
                for (min, max, bearing) in [
                    (0., f64::INFINITY, Some(90.)),
                    (0., 4_000., None),
                    (3_000., 9_000., None),
                ] {
                    let project = |shape: &Shape| {
                        shape
                            .project(p, min, max, bearing)
                            .map(|(along, remaining)| (along.to_bits(), remaining.len()))
                    };
                    assert_eq!(project(&indexed), project(&exhaustive), "{x}, {y}");
                }
            }
        }
        // Two distinct legs approach this point from opposite directions.
        assert!(
            indexed
                .project(point(1_000., 495.), 0., f64::INFINITY, None)
                .is_none()
        );
    }

    #[test]
    fn a_competing_leg_in_the_next_grid_cell_can_still_veto_a_forecast() {
        let point = |y: f64, x: f64| [41.91 + y / NORTH, -87.70 + x / EAST];
        let shape = Shape::new(
            &[
                point(0., 0.),
                point(0., 461.),
                point(2_000., 461.),
                point(2_000., 550.),
                point(0., 550.),
            ],
            HashMap::new(),
        );
        // The nearer leg is 39 m away. The other is 50 m away, across the
        // grid boundary and inside the 12 m ambiguity margin.
        let p = point(1_000., 499.9);
        assert!(shape.project(p, 0., f64::INFINITY, None).is_none());
        assert!(shape.project(p, 0., 2_000., None).is_some());
    }
}
