//! Cut the public transit overlay into Mapbox vector tiles once, at build time.
//! Only the compact encoded bytes and a sorted lookup table ship in the server.
use prost::Message;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, env, fs, path::PathBuf};

const SOURCE: &str = "../public/data/transit-routes.geojson";
const EXTENT: i32 = 4096;
const MIN_ZOOM: u32 = 8;
const MAX_ZOOM: u32 = 12;

#[derive(Deserialize)]
struct Routes {
    imported_at: String,
    features: Vec<Route>,
}
#[derive(Deserialize)]
struct Route {
    properties: Properties,
    geometry: Geometry,
}
#[derive(Deserialize)]
struct Properties {
    kind: String,
    route: String,
    name: String,
    color: String,
}
#[derive(Deserialize)]
struct Geometry {
    coordinates: Vec<Vec<[f64; 2]>>,
}

#[derive(Message)]
struct Tile {
    #[prost(message, required, tag = "3")]
    layer: Layer,
}
#[derive(Message)]
struct Layer {
    #[prost(uint32, required, tag = "15")]
    version: u32,
    #[prost(string, required, tag = "1")]
    name: String,
    #[prost(message, repeated, tag = "2")]
    features: Vec<Feature>,
    #[prost(string, repeated, tag = "3")]
    keys: Vec<String>,
    #[prost(message, repeated, tag = "4")]
    values: Vec<Value>,
    #[prost(uint32, required, tag = "5")]
    extent: u32,
}
#[derive(Message)]
struct Feature {
    #[prost(uint32, repeated, packed = "true", tag = "2")]
    tags: Vec<u32>,
    #[prost(uint32, required, tag = "3")]
    kind: u32,
    #[prost(uint32, repeated, packed = "true", tag = "4")]
    geometry: Vec<u32>,
}
#[derive(Message)]
struct Value {
    #[prost(string, required, tag = "1")]
    text: String,
}

type Point = (i32, i32);
type Key = (u32, i32, i32);

fn project([lon, lat]: [f64; 2], scale: f64) -> Point {
    let mercator = lat.to_radians().tan().asinh() / std::f64::consts::PI;
    (
        ((lon + 180.) / 360. * scale).round() as i32,
        ((1. - mercator) * 0.5 * scale).round() as i32,
    )
}

// Clip each edge to the tile plus a small stroke buffer. Skipping an edge
// must never connect unrelated trips or draw a chord across a neighborhood.
fn clip(a: Point, b: Point, offset: Point) -> Option<(Point, Point)> {
    let mut start = 0.0_f64;
    let mut end = 1.0_f64;
    for (from, to, origin) in [(a.0, b.0, offset.0), (a.1, b.1, offset.1)] {
        let min = origin - 32;
        let max = origin + EXTENT + 32;
        if from == to {
            if from < min || from > max {
                return None;
            }
            continue;
        }
        let t0 = f64::from(min - from) / f64::from(to - from);
        let t1 = f64::from(max - from) / f64::from(to - from);
        start = start.max(t0.min(t1));
        end = end.min(t0.max(t1));
        if start >= end {
            return None;
        }
    }
    let at = |t: f64| {
        let axis = |a: i32, b: i32, origin: i32| a - origin + (f64::from(b - a) * t).round() as i32;
        (axis(a.0, b.0, offset.0), axis(a.1, b.1, offset.1))
    };
    let pair = (at(start), at(end));
    (pair.0 != pair.1).then_some(pair)
}

#[derive(Default)]
struct Line {
    commands: Vec<u32>,
    cursor: Point,
    last: Option<(usize, usize)>,
    run: usize,
}
impl Line {
    fn point(&mut self, p: Point) {
        for d in [p.0 - self.cursor.0, p.1 - self.cursor.1] {
            self.commands.push(((d << 1) ^ (d >> 31)) as u32);
        }
        self.cursor = p;
    }
    fn edge(&mut self, path: usize, index: usize, a: Point, b: Point) {
        if self.cursor != a || self.last != Some((path, index)) {
            self.commands.push(9); // MoveTo(1)
            self.point(a);
            self.run = self.commands.len();
            self.commands.push(2); // LineTo, count filled below
        }
        self.commands[self.run] += 8;
        self.point(b);
        self.last = Some((path, index + 1));
    }
}

fn encode(routes: &Routes) -> BTreeMap<Key, Layer> {
    let mut layers = BTreeMap::new();
    for z in MIN_ZOOM..=MAX_ZOOM {
        for route in &routes.features {
            let mut lines = BTreeMap::<Key, Line>::new();
            for (path, points) in route.geometry.coordinates.iter().enumerate() {
                let scale = f64::from(EXTENT << z);
                let points: Vec<_> = points.iter().map(|p| project(*p, scale)).collect();
                for (i, pair) in points.windows(2).enumerate() {
                    let (a, b) = (pair[0], pair[1]);
                    let range =
                        |u: i32, v: i32| (u.min(v) - 32) / EXTENT..=(u.max(v) + 32) / EXTENT;
                    for x in range(a.0, b.0) {
                        for y in range(a.1, b.1) {
                            if let Some((u, v)) = clip(a, b, (x * EXTENT, y * EXTENT)) {
                                lines.entry((z, x, y)).or_default().edge(path, i, u, v);
                            }
                        }
                    }
                }
            }
            for (key, line) in lines {
                let layer = layers.entry(key).or_insert_with(|| Layer {
                    version: 2,
                    name: "routes".into(),
                    extent: EXTENT as u32,
                    keys: ["kind", "route", "name", "color"]
                        .map(String::from)
                        .to_vec(),
                    ..Default::default()
                });
                let p = &route.properties;
                let mut tags = Vec::with_capacity(8);
                for (index, text) in [&p.kind, &p.route, &p.name, &p.color]
                    .into_iter()
                    .enumerate()
                {
                    let id = layer
                        .values
                        .iter()
                        .position(|v| v.text == *text)
                        .unwrap_or_else(|| {
                            layer.values.push(Value { text: text.clone() });
                            layer.values.len() - 1
                        });
                    tags.extend([index as u32, id as u32]);
                }
                layer.features.push(Feature {
                    tags,
                    kind: 2,
                    geometry: line.commands,
                });
            }
        }
    }
    layers
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rerun-if-changed={SOURCE}");
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo output directory"));
    let routes: Routes = serde_json::from_slice(&fs::read(SOURCE)?)?;
    let mut bytes = Vec::new();
    let mut index = Vec::new();
    for (key, layer) in encode(&routes) {
        let start = bytes.len();
        Tile { layer }.encode(&mut bytes)?;
        index.push((key, start, bytes.len()));
    }
    let mut digest = Sha256::new();
    digest.update(&bytes);
    digest.update(format!("{index:?}"));
    let version = format!("{:x}", digest.finalize());
    fs::write(out.join("routes.bin"), bytes)?;
    fs::write(
        out.join("tiles.rs"),
        format!(
            "const VERSION:&str={version:?}; const IMPORTED:&str={:?}; const MIN:u32={MIN_ZOOM}; const MAX:u32={MAX_ZOOM}; static TILES:&[Entry]=&{index:?};",
            routes.imported_at
        ),
    )?;
    Ok(())
}
