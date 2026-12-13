//! Metric geometry shared by the offline importer and vector tile compiler.
use std::collections::HashMap;
use std::ops::{Add, Mul, Sub};

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Point(pub f64, pub f64);

impl Add for Point {
    type Output = Self;
    fn add(self, rhs: Self) -> Self {
        Self(self.0 + rhs.0, self.1 + rhs.1)
    }
}
impl Sub for Point {
    type Output = Self;
    fn sub(self, rhs: Self) -> Self {
        Self(self.0 - rhs.0, self.1 - rhs.1)
    }
}
impl Mul<f64> for Point {
    type Output = Self;
    fn mul(self, scale: f64) -> Self {
        Self(self.0 * scale, self.1 * scale)
    }
}

impl Point {
    pub(crate) fn project([lon, lat]: [f64; 2]) -> Self {
        Self((lon + 87.7) * 82_900., (lat - 41.9) * 111_100.)
    }
    pub(crate) fn coordinates(self) -> [f64; 2] {
        let round = |v: f64| (v * 10_000_000.).round() / 10_000_000.;
        [
            round(self.0 / 82_900. - 87.7),
            round(self.1 / 111_100. + 41.9),
        ]
    }
    pub(crate) fn dot(self, b: Self) -> f64 {
        self.0 * b.0 + self.1 * b.1
    }
    pub(crate) fn norm(self) -> f64 {
        self.dot(self).sqrt()
    }
    pub(crate) fn unit(self) -> Self {
        self * (1. / self.norm().max(1e-9))
    }
    pub(crate) fn left(self) -> Self {
        Self(-self.1, self.0)
    }
    pub(crate) fn closest(self, a: Self, b: Self) -> Self {
        let ab = b - a;
        a + ab * ((self - a).dot(ab) / ab.dot(ab).max(1e-12)).clamp(0., 1.)
    }
}

pub(crate) fn simplify(points: &[Point], tolerance: f64) -> Vec<Point> {
    if points.len() < 3 {
        return points.to_vec();
    }
    let mut keep = vec![false; points.len()];
    keep[0] = true;
    keep[points.len() - 1] = true;
    let mut stack = vec![(0, points.len() - 1)];
    while let Some((start, end)) = stack.pop() {
        let mut maximum = tolerance * tolerance;
        let mut split = None;
        for i in start + 1..end {
            let p = points[i];
            let d = p - p.closest(points[start], points[end]);
            if d.dot(d) > maximum {
                maximum = d.dot(d);
                split = Some(i);
            }
        }
        if let Some(i) = split {
            keep[i] = true;
            stack.push((start, i));
            stack.push((i, end));
        }
    }
    points
        .iter()
        .zip(keep)
        .filter_map(|(&p, k)| k.then_some(p))
        .collect()
}

pub(crate) fn samples(path: &[Point], step: f64) -> Vec<Point> {
    let mut result = vec![path[0]];
    for edge in path.windows(2) {
        let delta = edge[1] - edge[0];
        let count = (delta.norm() / step).ceil() as usize;
        for i in 1..=count {
            result.push(edge[0] + delta * (i as f64 / count as f64));
        }
    }
    result
}

#[derive(Default)]
pub(crate) struct Index {
    cells: HashMap<(i32, i32), Vec<(Point, Point)>>,
}

impl Index {
    fn cell(p: Point) -> (i32, i32) {
        ((p.0 / 40.).floor() as i32, (p.1 / 40.).floor() as i32)
    }

    pub(crate) fn add(&mut self, path: &[Point]) {
        // Subdivide long diagonals so the bounding boxes stay small.
        for edge in samples(path, 80.).windows(2) {
            let (a, b) = (edge[0], edge[1]);
            let (x, y) = Self::cell(a);
            let (u, v) = Self::cell(b);
            for i in x.min(u)..=x.max(u) {
                for j in y.min(v)..=y.max(v) {
                    self.cells.entry((i, j)).or_default().push((a, b));
                }
            }
        }
    }

    pub(crate) fn nearby(&self, p: Point) -> impl Iterator<Item = (Point, Point)> + '_ {
        let (x, y) = Self::cell(p);
        (x - 1..=x + 1)
            .flat_map(move |i| (y - 1..=y + 1).filter_map(move |j| self.cells.get(&(i, j))))
            .flatten()
            .copied()
    }
    pub(crate) fn is_empty(&self) -> bool {
        self.cells.is_empty()
    }
}

// Insert circular fillets tangent to both incident edges. Each corner owns
// less than half of each edge. Limit the cut across the inside of the bend
// even if the desired radius would fit on both long straight approaches.
pub(crate) fn rounded(points: &[Point], bus: bool) -> Vec<Point> {
    let mut result = vec![points[0]];
    for triple in points.windows(3) {
        let (a, b, c) = (triple[0], triple[1], triple[2]);
        let (v, w) = (b - a, c - b);
        let (u, t) = (v.unit(), w.unit());
        let angle = u.left().dot(t).atan2(u.dot(t));
        let half = 0.5 * angle.abs();
        if !(0.001..1.48).contains(&half) {
            result.push(b);
            continue;
        }
        // Broader radii along gently curving rights of way, tight turns at
        // intersections. At most 4 m (bus) or 7 m (rail) from the old corner.
        let deviation = if bus { 4. } else { 7. };
        let preferred: f64 = if bus { 120. } else { 450. };
        let radius = preferred
            .min(deviation / (1. / half.cos() - 1.))
            .min(0.48 * v.norm().min(w.norm()) / half.tan());
        let start = b - u * (radius * half.tan());
        let center = start + u.left() * (radius * angle.signum());
        let spoke = start - center;
        // Bound chord error (~10 cm) as well as the visible heading step.
        let step = (2. * (1. - 0.10 / radius).clamp(-1., 1.).acos()).min(0.16);
        let steps = (angle.abs() / step).ceil() as usize;
        for i in 0..=steps {
            let (sin, cos) = (angle * i as f64 / steps as f64).sin_cos();
            result.push(center + spoke * cos + spoke.left() * sin);
        }
    }
    result.push(points[points.len() - 1]);
    result
}
