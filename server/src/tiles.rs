use axum::{
    Json,
    extract::Path,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
type Entry = ((u32, i32, i32), usize, usize);
include!(concat!(env!("OUT_DIR"), "/tiles.rs"));
static BYTES: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/routes.bin"));

pub(crate) async fn manifest() -> Json<Value> {
    Json(json!({"version":VERSION,"imported_at":IMPORTED,"minzoom":MIN,"maxzoom":MAX}))
}

pub(crate) async fn tile(Path((version, z, x, y)): Path<(String, u32, i32, i32)>) -> Response {
    if version != VERSION
        || !(MIN..=MAX).contains(&z)
        || !(0..1 << z).contains(&x)
        || !(0..1 << z).contains(&y)
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let headers = [
        (header::CONTENT_TYPE, "application/vnd.mapbox-vector-tile"),
        (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
    ];
    match TILES.binary_search_by_key(&(z, x, y), |v| v.0) {
        Ok(i) => {
            let (_, start, end) = TILES[i];
            (headers, &BYTES[start..end]).into_response()
        }
        Err(_) => (StatusCode::NO_CONTENT, headers).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use prost::Message;
    use std::collections::BTreeSet;

    // Decode the actual shipped MVT bytes using only the fields under test.
    #[derive(Message)]
    struct Tile {
        #[prost(message, required, tag = "3")]
        layer: Layer,
    }
    #[derive(Message)]
    struct Layer {
        #[prost(message, repeated, tag = "2")]
        features: Vec<Feature>,
        #[prost(message, repeated, tag = "4")]
        values: Vec<Text>,
        #[prost(uint32, required, tag = "5")]
        extent: u32,
    }
    #[derive(Message)]
    struct Text {
        #[prost(string, required, tag = "1")]
        value: String,
    }
    #[derive(Message)]
    struct Feature {
        #[prost(uint32, repeated, tag = "2")]
        tags: Vec<u32>,
        #[prost(uint32, repeated, tag = "4")]
        geometry: Vec<u32>,
    }

    #[test]
    fn the_loop_has_distinct_tracks_at_street_scale() {
        // Lake between State and Wabash, where five elevated lines run together.
        let i = TILES
            .binary_search_by_key(&(16, 16815, 24356), |entry| entry.0)
            .unwrap();
        let (_, start, end) = TILES[i];
        let layer = Tile::decode(&BYTES[start..end]).unwrap().layer;
        assert_eq!(layer.extent, 8192);
        let mut crossings = Vec::new();
        let delta = |v: u32| ((v >> 1) as i32) ^ -((v & 1) as i32);
        for feature in layer.features {
            let value = |tag: usize| {
                layer.values[feature.tags[2 * tag + 1] as usize]
                    .value
                    .as_str()
            };
            if value(0) != "rail" {
                continue;
            }
            let (mut x, mut y) = (0, 0);
            let mut commands = feature.geometry.into_iter();
            while let Some(command) = commands.next() {
                let op = command & 7;
                assert!(op == 1 || op == 2);
                for _ in 0..command >> 3 {
                    let nx = x + delta(commands.next().unwrap());
                    let ny = y + delta(commands.next().unwrap());
                    if op == 2 && (x < 6482) != (nx < 6482) {
                        let height = y + (6482 - x) * (ny - y) / (nx - x);
                        if (100..600).contains(&height) {
                            crossings.push((height, value(1)));
                        }
                    }
                    (x, y) = (nx, ny);
                }
            }
        }
        crossings.sort();
        assert_eq!(
            crossings.iter().map(|p| p.1).collect::<BTreeSet<_>>(),
            BTreeSet::from(["Brown", "Purple", "Green", "Pink", "Orange"])
        );
        assert!(
            crossings.windows(2).all(|pair| pair[1].0 - pair[0].0 >= 48),
            "{crossings:?}"
        );
    }

    #[test]
    fn tile_archive_is_sorted_bounded_and_contains_all_networks() {
        assert!(
            TILES
                .windows(2)
                .all(|w| w[0].0 < w[1].0 && w[0].2 == w[1].1)
        );
        let mut kinds = BTreeSet::new();
        for &((z, _, _), start, end) in TILES {
            assert!(end - start < 100_000);
            if z == MIN {
                let layer = Tile::decode(&BYTES[start..end]).unwrap().layer;
                for f in layer.features {
                    kinds.insert(layer.values[f.tags[1] as usize].value.clone());
                }
            }
        }
        assert_eq!(
            kinds,
            BTreeSet::from(["bus", "pace", "rail", "metra"].map(str::to_owned))
        );
    }
}
