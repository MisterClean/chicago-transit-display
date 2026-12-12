use crate::{
    domain::{Origin, Place, Vehicle, distance_m},
    service::{AppState, Places},
};
use axum::{
    Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};

impl Places {
    fn candidates(&self, point: Origin, radius: f64) -> impl Iterator<Item = &Place> {
        // Conservative bounds for the supported latitudes, followed by exact distances.
        let lat = radius / 110_000.;
        let lon = radius / 80_000.;
        let cut = |v| {
            self.by_lat
                .partition_point(|&i| self.data.places[i].lat < v)
        };
        self.by_lat[cut(point.lat - lat)..cut(point.lat + lat)]
            .iter()
            .map(|&i| &self.data.places[i])
            .filter(move |p| (p.lon - point.lon).abs() <= lon)
    }

    // Only public landmarks are used. No bike position is sent to a geocoder.
    pub(crate) fn label_ride(&self, v: &mut Vehicle) {
        if v.location_label.is_some() {
            return;
        }
        let point = Origin {
            lat: v.lat,
            lon: v.lon,
        };
        let mut nearest = None;
        let mut station = None;
        let (mut street_distance, mut station_distance) = (120., 200.);
        for p in self.candidates(point, 200.) {
            let d = distance_m(point, p.lat, p.lon);
            if d < street_distance && p.name.contains(" & ") {
                street_distance = d;
                nearest = Some(p.name.split(" (").next().unwrap_or(&p.name));
            }
            if d < station_distance && p.kind == "rail_station" {
                station_distance = d;
                station = Some(p);
            }
        }
        v.location_label = nearest
            .map(|s| format!("Near {s}"))
            .or_else(|| {
                station.map(|s| {
                    let heading = if station_distance > 50. {
                        let east = (v.lon - s.lon) * s.lat.to_radians().cos();
                        let i = (east.atan2(v.lat - s.lat).to_degrees() / 45.).round() as i32;
                        format!(
                            "{} of",
                            ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][i.rem_euclid(8) as usize]
                        )
                    } else {
                        "Near".to_owned()
                    };
                    format!("{heading} {} station", s.name)
                })
            })
            .filter(|s| s.len() <= 200);
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Search {
    origin: Origin,
    radius_m: u32,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    search: String,
    #[serde(default)]
    offset: usize,
    #[serde(default)]
    suggestions: bool,
    #[serde(default)]
    transit_only: bool,
}
#[derive(Serialize)]
struct Page<'a> {
    version: &'a str,
    coverage_note: &'a str,
    total: usize,
    places: Vec<&'a Place>,
}

pub(crate) async fn search(
    State(state): State<AppState>,
    payload: Result<Json<Search>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(req)) = payload else {
        return crate::api::error(StatusCode::BAD_REQUEST, "Invalid nearby search.");
    };
    if !req.origin.valid()
        || !(1..=80_000).contains(&req.radius_m)
        || req.offset > 30_000
        || req.search.len() > 240
        || req.search.chars().any(char::is_control)
        || !matches!(
            req.kind.as_deref(),
            None | Some("bus_stop" | "rail_station" | "metra_station" | "shared_station")
        )
        || (req.suggestions && (req.radius_m > 1600 || req.offset != 0))
    {
        return crate::api::error(StatusCode::BAD_REQUEST, "Invalid nearby search.");
    }
    let Ok(permit) = state.search_slots.clone().try_acquire_owned() else {
        return crate::api::retry(StatusCode::SERVICE_UNAVAILABLE, "Search busy.", 2);
    };
    let places = state.cache.read().await.catalog.clone();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let needle = req.search.trim().to_lowercase();
        let radius = f64::from(req.radius_m);
        let mut matches = Vec::new();
        for place in places.candidates(req.origin, radius) {
            if req.transit_only && place.kind == "shared_station" {
                continue;
            }
            if req.kind.as_ref().is_some_and(|kind| kind != &place.kind) {
                continue;
            }
            let d = distance_m(req.origin, place.lat, place.lon);
            if d > radius {
                continue;
            }
            if !needle.is_empty()
                && !format!(
                    "{} {} {}",
                    place.name,
                    place.routes.join(" "),
                    place.direction.as_deref().unwrap_or("")
                )
                .to_lowercase()
                .contains(&needle)
            {
                continue;
            }
            matches.push((d, place));
        }
        matches.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.id.cmp(&b.1.id)));
        let total = matches.len();
        let limit = if req.suggestions { 1500 } else { 100 };
        let page: Vec<_> = matches
            .into_iter()
            .skip(req.offset)
            .take(limit)
            .map(|(_, p)| p)
            .collect();
        Json(Page {
            version: &places.data.version,
            coverage_note: &places.data.coverage_note,
            total,
            places: page,
        })
        .into_response()
    })
    .await
    .unwrap_or_else(|_| StatusCode::SERVICE_UNAVAILABLE.into_response())
}
