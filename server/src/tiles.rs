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
