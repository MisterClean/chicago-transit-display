//! Offline cartography for the route overlay. All tolerances are in local metres.
use crate::cartography::{Index, Point, rounded, samples, simplify};

fn length(path: &[Point]) -> f64 {
    path.windows(2).map(|p| (p[1] - p[0]).norm()).sum()
}

// Duplicate points and short stop excursions (A → curb → A) are common in
// the bus feeds. Removing the spikes *before* simplification keeps their
// tips from becoming the control points of an otherwise straight street.
fn clean(path: &[[f64; 2]], bus: bool) -> Vec<Point> {
    let mut result: Vec<Point> = Vec::new();
    for p in path.iter().copied().map(Point::project) {
        if bus
            && let [.., a, b] = result.as_slice()
            && (p - *a).norm() < 2.5
            && (p - *a).norm() < 0.45 * (*b - *a).norm()
            && (*b - *a).norm() <= 25.
        {
            result.pop();
            continue;
        }
        if result.last().is_none_or(|&q| (p - q).norm() > 0.05) {
            result.push(p);
        }
    }
    result
}

// An isolated transposition produces two near-reversals on a straight railway
// (e.g. SouthWest Service). Only repair a pair if a second trip corroborates
// all four points in the proposed order, in either direction.
fn repair_transpositions(line: &mut [Point], paths: &[Vec<[f64; 2]>]) {
    let agrees = |a: Point, q| (a - Point::project(q)).norm() <= 10.;
    for i in 0..line.len().saturating_sub(3) {
        let (a, b, c, d) = (line[i], line[i + 1], line[i + 2], line[i + 3]);
        let forward = (b - c).unit();
        if (c - a).unit().dot(forward) < 0.94
            || (d - b).unit().dot(forward) < 0.94
            || (b - c).norm() < 20.
        {
            continue;
        }
        let confirmed = paths.iter().any(|points| {
            points.windows(4).any(|w| {
                [a, c, b, d].into_iter().zip(w).all(|(p, &q)| agrees(p, q))
                    || [d, b, c, a].into_iter().zip(w).all(|(p, &q)| agrees(p, q))
            })
        });
        if confirmed {
            line.swap(i + 1, i + 2);
        }
    }
}

// A loop with a retraced stem has two possible drawing orders. Draw
// straight through the junction first so the returning arc meets a trunk
// with a well-defined tangent. This does not change the trip timetable.
fn orient_loop(line: &mut [Point]) {
    let Some(i) = line
        .iter()
        .zip(line.iter().rev())
        .position(|(&a, &b)| (a - b).norm() > 1.)
    else {
        return;
    };
    if i >= 2 {
        let junction = line[i - 1];
        let incoming = (junction - line[i - 2]).unit();
        let outgoing = (line[i] - junction).unit();
        let returning = (line[line.len() - 1 - i] - junction).unit();
        if incoming.dot(returning) > incoming.dot(outgoing) {
            line.reverse();
        }
    }
}

// Collapse opposing bus lanes to the middle of their local envelope. The
// envelope counts neither trips nor variants, so extra short turns do not
// pull the line to one curb. Reject cross streets and distant couplets.
fn center(path: &[Point], network: &Index) -> Vec<Point> {
    let reference = samples(path, 8.);
    let mut centered = reference.clone();
    for i in 1..centered.len() - 1 {
        let p = centered[i];
        let direction = (reference[i + 1] - reference[i - 1]).unit();
        let normal = direction.left();
        let (mut low, mut high) = (0_f64, 0_f64);
        for (a, b) in network.nearby(p) {
            let v = b - a;
            if v.dot(direction).abs() < 0.96 * v.norm() {
                continue;
            }
            let delta = p.closest(a, b) - p;
            if delta.dot(direction).abs() < 1. && delta.norm() <= 17. {
                let offset = delta.dot(normal);
                low = low.min(offset);
                high = high.max(offset);
            }
        }
        centered[i] = p + normal * ((low + high) * 0.5);
    }
    // A lane split can leave a one-sample notch. Smooth the offsets on
    // straight approaches without blurring the intersection itself.
    let mut result = centered.clone();
    for i in 1..centered.len() - 1 {
        let a = i.saturating_sub(3);
        let b = (i + 3).min(centered.len() - 1);
        let p = reference[i];
        let straight = (p - p.closest(reference[a], reference[b])).norm();
        if straight <= 6. {
            let mut sum = Point(0., 0.);
            let mut weight = 0.;
            for &q in &centered[a..=b] {
                let w = (26. - (q - p).norm()).max(0.);
                sum = sum + q * w;
                weight += w;
            }
            let normal = (reference[b] - reference[a]).unit().left();
            let shift = (sum * (1. / weight) - p).dot(normal).clamp(-8.5, 8.5);
            result[i] = p + normal * shift;
        }
    }
    result
}

// Some curb excursions survive as nearly folded edges even after the
// raw A-B-A pass. Limit removal to short hairpins with a nearby return.
fn trim_hairpins(line: &mut Vec<Point>) {
    let mut i = 1;
    while i + 1 < line.len() {
        let (a, b, c) = (line[i - 1], line[i], line[i + 1]);
        let (u, v) = (b - a, c - b);
        if (a - c).norm() < 6. && u.norm().max(v.norm()) < 18. && u.unit().dot(v.unit()) < -0.96 {
            line.remove(i);
            if (a - c).norm() < 0.05 && i + 1 < line.len() {
                line.remove(i);
            }
        } else {
            i += 1;
        }
    }
}

// A map stroke represents coverage, not a trip. Draw the longest alignment
// first, then splice in the uncovered parts of shorter and reverse trips.
// Compare samples along every edge, never just its endpoints (branch chords).
fn uncovered(path: &[Point], drawn: &Index, bus: bool) -> Vec<Vec<Point>> {
    if drawn.is_empty() {
        return vec![path.to_vec()];
    }
    let points = samples(path, 5.);
    let tolerance = if bus { 8. } else { 3. };
    let hits: Vec<_> = points
        .iter()
        .map(|&p| nearest(drawn, p, tolerance))
        .collect();
    let mut parts = Vec::new();
    let mut i = 0;
    while i < points.len() {
        if hits[i].is_some() {
            i += 1;
            continue;
        }
        let start = i;
        while i < points.len() && hits[i].is_none() {
            i += 1;
        }
        // A few inconsistent samples at a merge should not produce an
        // isolated teardrop on a single street. Retain long parallel runs
        // and any branch that actually leaves the corridor.
        let excursion = &points[start..i];
        if bus
            && (start > 0 || i < points.len())
            && length(excursion) < 50.
            && excursion.iter().all(|&p| nearest(drawn, p, 14.).is_some())
        {
            continue;
        }
        let mut part = excursion.to_vec();
        if start > 0 {
            part.insert(0, hits[start - 1].expect("preceding sample is covered"));
        }
        if i < points.len() {
            part.push(hits[i].expect("following sample is covered"));
        }
        if part.len() >= 2 {
            // Splice along a short tangent so a projected endpoint does
            // not add an abrupt hook where a branch rejoins the trunk.
            if bus && part.len() > 6 {
                if start > 0 {
                    ease_join(&mut part);
                }
                if i < points.len() {
                    part.reverse();
                    ease_join(&mut part);
                    part.reverse();
                }
            }
            parts.push(part);
        }
    }
    parts
}

fn ease_join(part: &mut [Point]) {
    let p = part[0];
    let mut end = 1;
    while end + 1 < part.len() / 2 && (part[end] - p).norm() < 24. {
        end += 1;
    }
    let q = part[end];
    for point in &mut part[1..end] {
        let delta = point.closest(p, q) - *point;
        if delta.norm() < 7. {
            *point =
                *point + delta * (1. - (*point - p).norm() / (q - p).norm().max(1.)).clamp(0., 1.);
        }
    }
}

pub(super) fn process(paths: &[Vec<[f64; 2]>], bus: bool) -> Result<Vec<Vec<[f64; 2]>>, String> {
    let mut lines = Vec::new();
    let mut network = Index::default();
    for path in paths {
        let mut clean = clean(path, bus);
        if !bus {
            repair_transpositions(&mut clean, paths);
            orient_loop(&mut clean);
        }
        if clean.len() < 2 {
            return Err("Empty or collapsed shape".into());
        }
        let line = simplify(&clean, if bus { 2.5 } else { 1.5 });
        network.add(&line);
        lines.push((length(&line), line));
    }
    // Break equal-length ties geometrically. Shape IDs often change with the timetable.
    lines.sort_by(|a, b| {
        b.0.total_cmp(&a.0).then_with(|| {
            a.1.iter()
                .map(|p| (p.0, p.1))
                .partial_cmp(b.1.iter().map(|p| (p.0, p.1)))
                .expect("finite coordinates")
        })
    });
    let mut drawn = Index::default();
    let mut result: Vec<Vec<[f64; 2]>> = Vec::new();
    for (_, line) in lines {
        let aligned = if bus {
            let centered = center(&line, &network);
            let mut street = simplify(&centered, 3.5);
            trim_hairpins(&mut street);
            street
        } else {
            line
        };
        let path = rounded(&aligned, bus);
        // Many 'L' trips go all the way around the Loop and then retrace
        // the same trunk within a single shape. Compare the return leg too.
        let split = if !bus && path.len() > 4 && path.first() == path.last() {
            path.len() / 2
        } else {
            path.len() - 1
        };
        for (leg, section) in [&path[..=split], &path[split..]].into_iter().enumerate() {
            if section.len() < 2 {
                continue;
            }
            for part in uncovered(section, &drawn, bus) {
                let stroke = simplify(&part, 0.1);
                let mut coords: Vec<_> = stroke.iter().map(|p| p.coordinates()).collect();
                coords.dedup();
                if coords.len() >= 2 {
                    check_distance(&stroke, &network, if bus { 16. } else { 10. })?;
                    drawn.add(&stroke);
                    if let Some(previous) = result.last_mut()
                        && leg == 1
                        && previous.last() == coords.first()
                    {
                        previous.extend_from_slice(&coords[1..]);
                    } else {
                        result.push(coords);
                    }
                }
            }
        }
    }
    for path in paths {
        let mut source: Vec<_> = path.iter().copied().map(Point::project).collect();
        if !bus {
            repair_transpositions(&mut source, paths);
        }
        check_distance(&source, &drawn, if bus { 25. } else { 12. })?;
    }
    Ok(result)
}

// Include all vertices and intermediate samples on long edges. Check in
// both directions: lost variants and invented shortcuts fail the import.
fn check_distance(path: &[Point], target: &Index, limit: f64) -> Result<(), String> {
    for p in samples(path, 10.) {
        if nearest(target, p, limit).is_none() {
            return Err(format!(
                "geometry differs by at least {limit} m at {:?}",
                p.coordinates()
            ));
        }
    }
    Ok(())
}

fn nearest(index: &Index, p: Point, limit: f64) -> Option<Point> {
    let mut best = limit * limit;
    let mut hit = None;
    for (a, b) in index.nearby(p) {
        let q = p.closest(a, b);
        let d = q - p;
        if d.dot(d) < best {
            best = d.dot(d);
            hit = Some(q);
        }
    }
    hit
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(points: &[(f64, f64)]) -> Vec<[f64; 2]> {
        points
            .iter()
            .map(|&(x, y)| Point(x, y).coordinates())
            .collect()
    }

    #[test]
    fn removes_the_short_curb_spur_but_keeps_a_real_turnaround() {
        let street = line(&[(0., 0.), (60., 0.), (60., 11.), (61., 0.), (120., 0.)]);
        let result = process(&[street], true).unwrap();
        assert_eq!(result, [line(&[(0., 0.), (120., 0.)])]);
        let loop_path = line(&[(0., 0.), (150., 0.), (150., 80.), (0., 80.), (0., 0.)]);
        let result = process(&[loop_path], true).unwrap();
        assert_eq!(result[0].first(), result[0].last());
        assert!(result[0].iter().any(|&p| Point::project(p).1 > 79.));
    }

    #[test]
    fn tangent_arcs_preserve_endpoints_and_stay_inside_the_corner_budget() {
        for bus in [false, true] {
            let input = [Point(0., 0.), Point(100., 0.), Point(100., 100.)];
            let curve = rounded(&input, bus);
            assert_eq!(curve.first(), input.first());
            assert_eq!(curve.last(), input.last());
            assert!(curve.len() >= 10);
            let radius = 100. - curve[1].0;
            let center = Point(curve[1].0, radius);
            assert!(radius > 9.);
            for &p in &curve[1..curve.len() - 1] {
                assert!(((p - center).norm() - radius).abs() < 1e-6);
            }
            let error = curve
                .iter()
                .map(|&p| (p - input[1]).norm())
                .fold(f64::INFINITY, f64::min);
            assert!(error <= if bus { 4.1 } else { 7.1 });
        }
    }

    #[test]
    fn consolidates_reverse_and_partial_variants_without_bridging_the_branch() {
        let mut paths = vec![
            line(&[(0., 0.), (600., 0.)]),
            line(&[(600., 0.), (0., 0.)]),
            line(&[(400., 0.), (200., 0.), (200., 100.)]),
            line(&[(0., 200.), (100., 200.)]),
        ];
        let result = process(&paths, true).unwrap();
        assert_eq!(result.len(), 3);
        paths.reverse();
        assert_eq!(result, process(&paths, true).unwrap());
        assert!(result.iter().flatten().all(|&p| {
            let Point(x, y) = Point::project(p);
            y.abs() < 10. || (x - 200.).abs() < 10. || (y - 200.).abs() < 10.
        }));
    }

    #[test]
    fn separates_buses_on_different_streets_and_merges_opposing_lanes() {
        let paths = [
            line(&[(0., 0.), (500., 0.)]),
            line(&[(500., 12.), (0., 12.)]),
            line(&[(500., 70.), (0., 70.)]),
        ];
        let result = process(&paths, true).unwrap();
        assert_eq!(result.len(), 2);
        let mut index = Index::default();
        for p in result {
            index.add(&p.into_iter().map(Point::project).collect::<Vec<_>>());
        }
        for y in [6., 70.] {
            assert!(nearest(&index, Point(250., y), 1.).is_some());
        }
    }

    #[test]
    fn repairs_a_rail_transposition_only_with_reverse_trip_evidence() {
        let suspect = line(&[(0., 0.), (300., 0.), (200., 0.), (500., 0.)]);
        let mut path = clean(&suspect, false);
        repair_transpositions(&mut path, std::slice::from_ref(&suspect));
        assert!(path[1].0 > path[2].0);
        let reverse = line(&[(500., 1.), (300., 1.), (200., 1.), (0., 1.)]);
        repair_transpositions(&mut path, &[suspect, reverse]);
        assert!(path[1].0 < path[2].0);
    }

    #[test]
    fn distance_check_samples_inside_long_edges() {
        let mut reference = Index::default();
        reference.add(&[Point(0., 0.), Point(0., 100.), Point(100., 100.)]);
        assert!(check_distance(&[Point(0., 0.), Point(100., 100.)], &reference, 12.).is_err());
    }
}
