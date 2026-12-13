mod ingress;
pub use ingress::Ingress;

use crate::{
    domain::*,
    service::{self, AppState},
};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State, rejection::JsonRejection},
    http::{
        HeaderValue, StatusCode,
        header::{CACHE_CONTROL, REFERRER_POLICY, X_CONTENT_TYPE_OPTIONS},
    },
    response::{IntoResponse, Response},
    routing::{get, post},
};
use axum::{
    extract::{ConnectInfo, Request},
    http::{HeaderMap, header},
    middleware::{self, Next},
};
use chrono::Utc;
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use serde::Deserialize;
use serde_json::{Value, json};
use tower_http::{
    compression::CompressionLayer,
    services::{ServeDir, ServeFile},
    set_header::SetResponseHeaderLayer,
};

pub fn router(state: AppState, static_dir: Option<std::path::PathBuf>) -> Router {
    let api = Router::new()
        .route("/v1/capabilities", get(capabilities))
        .route("/v1/catalog", get(catalog))
        .route("/v1/nearby", post(crate::nearby::search))
        .route("/v1/board/updates", post(crate::delivery::poll))
        .route("/v1/board/stream", get(crate::delivery::stream))
        .route("/v1/board/query", post(board))
        .route("/v1/geocode", post(geocode))
        .fallback(not_found);
    #[cfg(has_route_tiles)]
    let api = api
        .route("/v1/routes", get(crate::tiles::manifest))
        .route("/v1/tiles/{version}/{z}/{x}/{y}", get(crate::tiles::tile));
    #[cfg(not(has_route_tiles))]
    let api = api.route(
        "/v1/routes",
        get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
    );
    let mut router = Router::new()
        .nest("/api", api)
        .nest(
            "/health",
            Router::new()
                .route("/live", get(|| async { Json(json!({"status":"ok"})) }))
                .route("/ready", get(ready))
                .fallback(not_found),
        )
        .nest(
            "/catalog",
            Router::new()
                .route("/{version}/places.json", get(versioned_catalog))
                .fallback(not_found),
        );
    router = if let Some(path) = static_dir {
        router
            .nest_service("/assets", ServeDir::new(path.join("assets")))
            .fallback_service(
                ServeDir::new(&path).fallback(ServeFile::new(path.join("index.html"))),
            )
    } else {
        router.fallback(not_found)
    };
    let maps = format!(
        "https://api.protomaps.com https://protomaps.github.io {}",
        state.settings.map_origins.join(" ")
    );
    let csp=HeaderValue::from_str(&format!("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: {maps}; connect-src 'self' blob: {maps}; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")).expect("validated HTTPS origins");
    let admission = state.admission.clone();
    router
        .layer(axum::Extension(crate::delivery::Connections::new(
            &state.metrics,
        )))
        .layer(middleware::from_fn_with_state(admission, admit))
        .layer(tower_http::timeout::TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            Duration::from_secs(15),
        ))
        .layer(middleware::from_fn_with_state(
            state.metrics.clone(),
            response_headers,
        ))
        .with_state(state)
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(CompressionLayer::new())
        .layer(SetResponseHeaderLayer::overriding(
            header::CONTENT_SECURITY_POLICY,
            csp,
        ))
        .layer(SetResponseHeaderLayer::if_not_present(
            X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .layer(SetResponseHeaderLayer::if_not_present(
            REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        ))
        .layer(SetResponseHeaderLayer::if_not_present(
            CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        ))
}
pub(crate) fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({"error":message}))).into_response()
}
async fn not_found() -> Response {
    error(StatusCode::NOT_FOUND, "Endpoint not found.")
}
async fn capabilities(State(state): State<AppState>) -> Json<Value> {
    let cache = state.cache.read().await;
    Json(
        json!({"schema_version":1,"delivery":1,"catalog_version":cache.catalog.data.version,"providers":state.providers(&cache, Utc::now()),"geocoding":state.settings.geocodio_key.is_some() && state.settings.geocode_budget>0,"limits":{"max_cards":MAX_CARDS,"max_radius_m":2000}}),
    )
}
async fn catalog(State(state): State<AppState>, headers: HeaderMap) -> Response {
    places(&state, None, &headers).await
}
async fn versioned_catalog(
    State(state): State<AppState>,
    Path(version): Path<String>,
    headers: HeaderMap,
) -> Response {
    places(&state, Some(&version), &headers).await
}
async fn places(state: &AppState, version: Option<&str>, headers: &HeaderMap) -> Response {
    let p = state.cache.read().await.catalog.clone();
    if version.is_some_and(|v| v != p.data.version) {
        return not_found().await;
    }
    let tag = format!("W/\"{}\"", p.data.version);
    let matches = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|h| h.to_str().ok())
        .is_some_and(|v| {
            v.split(',')
                .map(str::trim)
                .any(|v| v == "*" || v.trim_start_matches("W/") == tag.trim_start_matches("W/"))
        });
    let mut res = if matches {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        // Editors filter this public catalog locally. Ordinary streaming needs only pinned stops.
        let bytes = p
            .bytes
            .get_or_try_init(|| async {
                let catalog = p.clone();
                tokio::task::spawn_blocking(move || {
                    serde_json::to_vec(&catalog.data).map(axum::body::Bytes::from)
                })
                .await
                .map_err(|_| ())?
                .map_err(|_| ())
            })
            .await;
        let Ok(bytes) = bytes else {
            return error(StatusCode::SERVICE_UNAVAILABLE, "Catalog unavailable.");
        };
        ([(header::CONTENT_TYPE, "application/json")], bytes.clone()).into_response()
    };
    res.headers_mut()
        .insert(header::ETAG, tag.parse().expect("catalog digest is ASCII"));
    res.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
    res.headers_mut()
        .insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    res
}
pub(crate) async fn catalog_ready(state: &AppState) -> bool {
    !state.cache.read().await.catalog.data.places.is_empty()
}
async fn ready(State(state): State<AppState>) -> Response {
    if !catalog_ready(&state).await {
        return error(StatusCode::SERVICE_UNAVAILABLE, "Catalog unavailable.");
    }
    Json(json!({"status":"ready"})).into_response()
}
async fn board(
    State(state): State<AppState>,
    payload: Result<Json<BoardQuery>, JsonRejection>,
) -> Response {
    let Ok(Json(query)) = payload else {
        return error(
            StatusCode::BAD_REQUEST,
            "Expected a valid board query JSON object within 16 KiB.",
        );
    };
    if let Err(message) = query.validate() {
        return error(StatusCode::BAD_REQUEST, message);
    }
    match state.board(query, Utc::now()).await {
        Ok(data) => {
            state.metrics.count(crate::metrics::Count::Legacy);
            Json(data).into_response()
        }
        Err(e) => retry(StatusCode::SERVICE_UNAVAILABLE, e, 2),
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GeocodeQuery {
    query: String,
}
async fn geocode(
    State(state): State<AppState>,
    payload: Result<Json<GeocodeQuery>, JsonRejection>,
) -> Response {
    let Ok(Json(payload)) = payload else {
        return error(
            StatusCode::BAD_REQUEST,
            "Expected an address query JSON object.",
        );
    };
    let query = payload.query.trim();
    if !(3..=200).contains(&query.len()) || query.chars().any(char::is_control) {
        return error(
            StatusCode::BAD_REQUEST,
            "Enter an address between 3 and 200 characters.",
        );
    }
    if state.settings.geocodio_key.is_none() || state.settings.geocode_budget == 0 {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Address search is not connected. Use the map pin or your location.",
        );
    }
    let Ok(_permit) = state.geocode_slots.try_acquire() else {
        return retry(
            StatusCode::TOO_MANY_REQUESTS,
            "Address search is busy. Try again shortly.",
            2,
        );
    };
    match crate::quota::reserve(
        state.data_dir.clone(),
        "geocode",
        state.settings.geocode_budget,
        2,
    )
    .await
    {
        Ok(0) => {}
        Ok(wait) => {
            state.metrics.count(crate::metrics::Count::QuotaWait);
            return retry(
                StatusCode::TOO_MANY_REQUESTS,
                "Address search budget reached.",
                wait,
            );
        }
        Err(_) => {
            return retry(
                StatusCode::SERVICE_UNAVAILABLE,
                "Address search unavailable.",
                60,
            );
        }
    }
    match service::geocode(&state, query).await {
        Ok(value) => Json(value).into_response(),
        Err(feed_error) => {
            state.metrics.count(crate::metrics::Count::ProviderError);
            error(StatusCode::BAD_GATEWAY, feed_error.message)
        }
    }
}
pub(crate) fn retry(code: StatusCode, msg: &str, seconds: u64) -> Response {
    let mut r = error(code, msg);
    r.headers_mut().insert(header::RETRY_AFTER, seconds.into());
    r
}
struct Window {
    start: Instant,
    total: usize,
    clients: HashMap<IpAddr, usize>,
}
impl Window {
    fn expire(&mut self) {
        if self.start.elapsed() >= Duration::from_secs(60) {
            self.start = Instant::now();
            self.total = 0;
            self.clients.clear();
        }
    }
}

pub(crate) struct Admission {
    window: Mutex<Window>,
    slots: tokio::sync::Semaphore,
    ingress: Ingress,
}
impl Admission {
    pub(crate) fn new(ingress: Ingress) -> Self {
        Self {
            window: Mutex::new(Window {
                start: Instant::now(),
                total: 0,
                clients: HashMap::new(),
            }),
            slots: tokio::sync::Semaphore::new(64),
            ingress,
        }
    }
    pub(crate) fn expire(&self) {
        if let Ok(mut window) = self.window.lock() {
            window.expire();
        }
    }

    fn allow(&self, ip: Option<IpAddr>) -> bool {
        let Ok(mut w) = self.window.lock() else {
            return false;
        };
        w.expire();
        if w.total >= 6000 {
            return false;
        }
        if let Some(ip) = ip {
            let count = w.clients.entry(ip).or_default();
            if *count >= 600 {
                return false;
            }
            *count += 1;
        }
        w.total += 1;
        true
    }
}
async fn admit(State(a): State<Arc<Admission>>, req: Request, next: Next) -> Response {
    if matches!(req.uri().path(), "/health/live" | "/health/ready") {
        return next.run(req).await;
    }
    let Ok(_permit) = a.slots.try_acquire() else {
        return retry(StatusCode::SERVICE_UNAVAILABLE, "Server is busy.", 2);
    };
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|p| p.0.ip());
    let Ok(ip) = a.ingress.client_ip(peer, req.headers()).await else {
        return error(StatusCode::FORBIDDEN, "Request rejected.");
    };
    let mut req = req;
    if let Some(addr) = ip {
        req.extensions_mut().insert(crate::delivery::Peer(addr));
    }
    if !a.allow(ip) {
        return retry(StatusCode::TOO_MANY_REQUESTS, "Request budget reached.", 60);
    }
    next.run(req).await
}
async fn response_headers(
    State(metrics): State<crate::metrics::Metrics>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path();
    let group = crate::metrics::Endpoint::from_path(path);
    let asset = path.starts_with("/assets/");
    let public = !path.starts_with("/api/")
        && !path.starts_with("/health/")
        && !path.starts_with("/catalog/");
    let mut r = next.run(req).await;
    metrics.http(group, r.status());
    let ok = r.status().is_success();
    let h = r.headers_mut();
    h.insert(
        header::STRICT_TRANSPORT_SECURITY,
        HeaderValue::from_static("max-age=31536000"),
    );
    h.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    if public && ok {
        h.insert(
            CACHE_CONTROL,
            HeaderValue::from_static(if asset {
                "public, max-age=31536000, immutable"
            } else {
                "no-cache"
            }),
        );
    }
    h.insert(
        "permissions-policy",
        HeaderValue::from_static("geolocation=(self), camera=(), microphone=()"),
    );
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_rate_limit_addresses_are_removed_without_another_request() {
        let admission = Admission::new(Ingress::default());
        assert!(admission.allow(Some(IpAddr::from([192, 0, 2, 1]))));
        admission.expire();
        {
            let mut window = admission.window.lock().unwrap();
            assert_eq!(window.clients.len(), 1);
            window.start -= Duration::from_secs(60);
        }
        admission.expire();
        assert!(admission.window.lock().unwrap().clients.is_empty());
    }
}
