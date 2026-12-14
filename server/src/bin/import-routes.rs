//! Build a dated cartographic overlay, independently of live timetable refresh.
#[path = "../cartography.rs"]
mod cartography;
mod route_geometry;

use jiff::Timestamp;
use near_and_next_server::{domain::route_name, schedule::CHICAGO, transport};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    error::Error,
    fs,
    io::{Cursor, Read, Write},
    path::{Path, PathBuf},
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
type Row = BTreeMap<String, String>;
const SOURCES: [(&str, &str); 3] = [
    (
        "cta",
        "https://www.transitchicago.com/downloads/sch_data/google_transit.zip",
    ),
    ("metra", "https://schedules.metrarail.com/gtfs/schedule.zip"),
    ("pace", "https://www.pacebus.com/gtfsdownload"),
];
const LIMIT: u64 = 150_000_000;

#[derive(Deserialize)]
struct Trip {
    route_id: String,
    shape_id: String,
}

#[derive(Deserialize)]
struct ShapePoint {
    shape_id: String,
    shape_pt_sequence: u32,
    shape_pt_lon: f64,
    shape_pt_lat: f64,
}

fn table<T: DeserializeOwned>(
    archive: &mut zip::ZipArchive<Cursor<Vec<u8>>>,
    name: &str,
) -> Result<Vec<T>> {
    let file = archive.by_name(name)?;
    if file.size() > LIMIT {
        return Err(format!("{name} exceeds import size limit").into());
    }
    let mut reader = csv::ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_reader(file.take(LIMIT + 1));
    let rows = reader
        .deserialize()
        .collect::<std::result::Result<_, _>>()?;
    if reader.into_inner().limit() == 0 {
        return Err(format!("{name} exceeds import size limit").into());
    }
    Ok(rows)
}

fn features(
    routes: Vec<Row>,
    trips: Vec<Trip>,
    shapes: Vec<ShapePoint>,
    agency: &str,
) -> Result<Vec<Value>> {
    let mut route_shapes = BTreeMap::<String, BTreeSet<String>>::new();
    for trip in trips {
        if trip.route_id.is_empty() || trip.shape_id.is_empty() {
            return Err("Trip without route or geometry".into());
        }
        route_shapes
            .entry(trip.route_id)
            .or_default()
            .insert(trip.shape_id);
    }
    let mut points = BTreeMap::<String, Vec<(u32, [f64; 2])>>::new();
    for row in shapes {
        let (lon, lat) = (row.shape_pt_lon, row.shape_pt_lat);
        // Covers the entire region, including Kenosha and the outer suburbs.
        if !(-90.0..=-86.0).contains(&lon) || !(40.0..=43.5).contains(&lat) {
            return Err(format!("Invalid Chicago-area coordinates in {}", row.shape_id).into());
        }
        points
            .entry(row.shape_id)
            .or_default()
            .push((row.shape_pt_sequence, [lon, lat]));
    }
    for (id, shape) in &mut points {
        shape.sort_by_key(|p| p.0);
        if shape.windows(2).any(|w| w[0].0 == w[1].0) {
            return Err(format!("Duplicate sequence in shape {id}").into());
        }
    }
    let mut result = Vec::new();
    let mut seen = BTreeSet::new();
    for route in routes {
        let id = route.get("route_id").ok_or("Missing route ID")?;
        if !seen.insert(id.clone()) {
            return Err(format!("Duplicate route {agency}:{id}").into());
        }
        let Some(ids) = route_shapes.remove(id) else {
            continue;
        };
        let mut paths = Vec::new();
        for shape_id in ids {
            let shape = points
                .get(&shape_id)
                .ok_or_else(|| format!("{agency}:{id} refers to missing shape {shape_id}"))?;
            paths.push(shape.iter().map(|p| p.1).collect());
        }
        let kind = match (agency, route.get("route_type").map(String::as_str)) {
            ("metra", Some("2")) => "metra",
            ("pace", Some("3")) => "pace",
            ("cta", Some("3")) => "bus",
            ("cta", Some("1")) => "rail",
            _ => return Err(format!("Unknown type for {agency}:{id}").into()),
        };
        let lines = route_geometry::process(&paths, matches!(kind, "bus" | "pace"))
            .map_err(|e| format!("{agency}:{id} {e}"))?;
        let short = route
            .get("route_short_name")
            .filter(|s| !s.is_empty())
            .unwrap_or(id);
        let route_label = if kind == "rail" {
            route_name(id)
        } else {
            short.clone()
        };
        let color = route
            .get("route_color")
            .filter(|v| v.len() == 6 && v.bytes().all(|b| b.is_ascii_hexdigit()))
            .map(|s| format!("#{s}"))
            .unwrap_or_else(|| "#477b9b".into());
        result.push(json!({
            "type":"Feature",
            "properties":{"id":format!("{agency}:{id}"), "route":route_label, "name":route.get("route_long_name").unwrap_or(short), "kind":kind, "color":color},
            "geometry":{"type":"MultiLineString", "coordinates":lines}
        }));
    }
    if let Some(id) = route_shapes.keys().next() {
        return Err(format!("Trip refers to undefined route {agency}:{id}").into());
    }
    Ok(result)
}

fn validate(features: &[Value]) -> Result<()> {
    for (kind, min) in [("rail", 8), ("bus", 100), ("metra", 10), ("pace", 100)] {
        let count = features
            .iter()
            .filter(|f| f["properties"]["kind"] == kind)
            .count();
        if count < min {
            return Err(format!("Incomplete {kind} coverage ({count} routes)").into());
        }
        println!("{kind}  {count} routes");
    }
    Ok(())
}

// Compare rendered features, ignoring GTFS edition churn, re-zips and timetables.
fn changes(previous: &[Value], next: &[Value]) -> bool {
    fn by_id(features: &[Value]) -> BTreeMap<&str, &Value> {
        features
            .iter()
            .map(|f| (f["properties"]["id"].as_str().unwrap_or_default(), f))
            .collect()
    }
    let (before, after) = (by_id(previous), by_id(next));
    for (id, feature) in &after {
        match before.get(id) {
            None => println!("+ {id}"),
            Some(old) if old != feature => println!("~ {id}"),
            _ => {}
        }
    }
    for id in before.keys().filter(|id| !after.contains_key(*id)) {
        println!("- {id}");
    }
    before != after
}

fn publish(path: &Path, result: &Value) -> Result<()> {
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(dir)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut temp, result)?;
    temp.flush()?;
    temp.persist(path)?;
    Ok(())
}

async fn download(client: &reqwest::Client, agency: &str, url: &str) -> Result<Vec<u8>> {
    for attempt in 1..=3 {
        match transport::bytes(client, url.parse()?, LIMIT as usize).await {
            Ok(bytes) => return Ok(bytes),
            Err(error) => {
                let delay = error.retry_after_s.unwrap_or(5 * attempt);
                if attempt == 3 || delay > 30 {
                    return Err(format!("{agency} {}", error.message).into());
                }
                eprintln!("{agency} download failed, retrying in {delay}s");
                tokio::time::sleep(std::time::Duration::from_secs(delay)).await;
            }
        }
    }
    unreachable!("last attempt always returns")
}

fn import_time(now: Timestamp) -> String {
    now.to_zoned_datetime(CHICAGO.clone())
        .strftime("%Y-%m-%dT%H:%M:%S%.f%:z")
        .to_string()
}

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1).peekable();
    let check = args.next_if(|s| s == "--check").is_some();
    let output = args.next().map(PathBuf::from).unwrap_or_else(|| {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../.cache/routes/transit-routes.geojson")
    });
    let client = transport::https()
        // The suburban bus feed redirects to a different dated file each month.
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() <= 3
                && attempt.url().host_str() == Some("www.pacebus.com")
                && transport::allowed_url(attempt.url())
                && attempt
                    .previous()
                    .iter()
                    .all(|url| url.host_str() == Some("www.pacebus.com"))
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(150))
        .user_agent("ChicagoTransitDisplay/0.1 (GTFS geometry importer)")
        .build()?;
    let mut all = Vec::new();
    let mut sources = Vec::new();
    for (agency, url) in SOURCES {
        let bytes = if let Some(path) = args.next() {
            let mut bytes = Vec::new();
            fs::File::open(path)?
                .take(LIMIT + 1)
                .read_to_end(&mut bytes)?;
            if bytes.len() > LIMIT as usize {
                return Err(format!("{agency} archive exceeds import size limit").into());
            }
            bytes
        } else {
            download(&client, agency, url).await?
        };
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes))?;
        let shapes = table::<ShapePoint>(&mut archive, "shapes.txt")?;
        let trips = table::<Trip>(&mut archive, "trips.txt")?;
        let routes = table::<Row>(&mut archive, "routes.txt")?;
        let hash = format!("{:x}", Sha256::digest(archive.into_inner().into_inner()));
        sources.push(json!({"agency":agency,"url":url,"sha256":hash}));
        all.extend(features(routes, trips, shapes, agency)?);
    }
    if args.next().is_some() {
        return Err("Usage: import-routes [--check] [output [cta.zip metra.zip pace.zip]]".into());
    }
    validate(&all)?;
    all.sort_by(|a, b| {
        a["properties"]["id"]
            .as_str()
            .cmp(&b["properties"]["id"].as_str())
    });
    if output.try_exists()? {
        let previous: Value = serde_json::from_slice(&fs::read(&output)?)?;
        if !changes(
            previous["features"]
                .as_array()
                .ok_or("Invalid route snapshot")?,
            &all,
        ) {
            println!("Route overlay unchanged");
            return Ok(());
        }
    }
    if check {
        return Err("Route snapshot needs a refresh".into());
    }
    let result = json!({
        "type":"FeatureCollection",
        "imported_at":import_time(Timestamp::now()),
        "sources":sources,
        "note":"Smoothed route centerlines include service variants. Service and detours may differ. Not sponsored or operated by Metra. Data snapshot updated on imported_at.",
        "features":all
    });
    publish(&output, &result)?;
    println!("Imported {} routes to {}", all.len(), output.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_uses_rfc3339_with_the_chicago_offset() {
        for (utc, local) in [
            ("2026-01-01T05:00:00Z", "2025-12-31T23:00:00-06:00"),
            ("2026-07-01T12:00:00.123Z", "2026-07-01T07:00:00.123-05:00"),
        ] {
            assert_eq!(import_time(utc.parse().unwrap()), local);
        }
    }

    fn route(id: &str, kind: &str) -> Row {
        [("route_id", id), ("route_type", kind)]
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect()
    }
    fn trip(id: &str) -> Trip {
        Trip {
            route_id: id.into(),
            shape_id: "out".into(),
        }
    }
    fn point(seq: u32, lon: f64) -> ShapePoint {
        ShapePoint {
            shape_id: "out".into(),
            shape_pt_sequence: seq,
            shape_pt_lon: lon,
            shape_pt_lat: 41.88,
        }
    }
    #[test]
    fn sorts_points_and_labels_rail_and_suburban_routes_separately() {
        for (agency, id, mode, kind, label) in [
            ("cta", "Brn", "1", "rail", "Brown"),
            ("pace", "208", "3", "pace", "208"),
        ] {
            let result = features(
                vec![route(id, mode)],
                vec![trip(id)],
                vec![point(20, -87.62), point(10, -87.63)],
                agency,
            )
            .unwrap();
            assert_eq!(result[0]["properties"]["kind"], kind);
            assert_eq!(result[0]["properties"]["route"], label);
            assert_eq!(
                result[0]["geometry"]["coordinates"][0][0],
                json!([-87.63, 41.88])
            );
        }
    }

    #[test]
    fn rejects_missing_malformed_and_partial_feeds() {
        for shape in [
            vec![],
            vec![point(1, -87.6)],
            vec![point(1, -87.6), point(1, -87.61)],
            vec![point(1, -87.6), point(2, 0.)],
        ] {
            assert!(features(vec![route("4", "3")], vec![trip("4")], shape, "cta").is_err());
        }
        assert!(validate(&[]).is_err());
    }

    #[test]
    fn detects_changed_and_removed_routes_independently_of_feed_order() {
        let a = json!({"properties":{"id":"cta:1"},"geometry":[1]});
        let b = json!({"properties":{"id":"pace:1"},"geometry":[2]});
        let mut next = vec![b.clone(), a.clone()];
        let before = [a, b];
        assert!(!changes(&before, &next));
        next[0]["geometry"] = json!([3]);
        assert!(changes(&before, &next));
        assert!(changes(&before, &before[..1]));
    }
}
