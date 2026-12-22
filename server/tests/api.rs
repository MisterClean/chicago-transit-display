use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use near_and_next_server::{
    api::router,
    service::{AppState, Settings},
};
use serde_json::{Value, json};
use tower::ServiceExt;
async fn request(path: &str, body: Option<Value>) -> (StatusCode, Value) {
    let app = router(AppState::new(Settings::default()).unwrap(), None);
    let builder = Request::builder().uri(path);
    let request = if let Some(body) = body {
        builder
            .method("POST")
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    } else {
        builder.body(Body::empty()).unwrap()
    };
    let response = app.oneshot(request).await.unwrap();
    if path != "/api/v1/catalog" {
        assert_eq!(response.headers()["cache-control"], "no-store");
    }
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap())
}
fn query() -> Value {
    json!({"selections":[{"id":"test","place_id":"cta:rail_station:40460","limit":3}],"vehicle_rules":[]})
}
#[tokio::test]
async fn credential_free_server_serves_real_catalog_and_explicit_pending_cards() {
    let (status, cap) = request("/api/v1/capabilities", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cap["schema_version"], 1);
    let (_, catalog) = request("/api/v1/catalog", None).await;
    assert!(catalog["places"].as_array().unwrap().len() > 10_000);
    let (_, board) = request("/api/v1/board/query", Some(query())).await;
    assert_eq!(board["cards"][0]["state"], "not_connected");
    assert_eq!(board["cards"][0]["events"], json!([]));
    assert_eq!(request("/health/ready", None).await.0, StatusCode::OK);
}
#[tokio::test]
async fn invalid_filters_limits_origins_and_duplicate_ids_are_rejected() {
    let mut bad_limit = query();
    bad_limit["selections"][0]["limit"] = json!(6);
    let mut bad_origin = query();
    bad_origin["origin"] = json!({"lat":0,"lon":0});
    let mut duplicate = query();
    let first = duplicate["selections"][0].clone();
    duplicate["selections"].as_array_mut().unwrap().push(first);
    let missing_origin = json!({"selections":[],"vehicle_rules":[{"id":"rule","provider_id":"divvy","type":"electric","radius_m":2001,"limit":3}]});
    let mut too_many = query();
    too_many["selections"] = json!(vec![query()["selections"][0].clone(); 13]);
    for body in [
        bad_limit,
        bad_origin,
        duplicate,
        missing_origin,
        too_many,
        json!({"unexpected":true}),
    ] {
        let (status, error) = request("/api/v1/board/query", Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(error["error"].is_string());
    }
}
#[tokio::test]
async fn unknown_places_are_removed_cards_and_missing_routes_are_json_404() {
    let mut q = query();
    q["selections"][0]["place_id"] = json!("cta:rail_station:retired");
    let (status, board) = request("/api/v1/board/query", Some(q)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(board["cards"][0]["state"], "removed");
    assert_eq!(
        request("/api/v1/does-not-exist", None).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request("/catalog/obsolete/places.json", None).await.0,
        StatusCode::NOT_FOUND
    );
}
#[tokio::test]
async fn malformed_json_and_oversize_bodies_return_public_json_errors() {
    for body in ["{".to_owned(), "x".repeat(17_000)] {
        let app = router(AppState::new(Settings::default()).unwrap(), None);
        let request = Request::builder()
            .uri("/api/v1/board/query")
            .method("POST")
            .header("content-type", "application/json")
            .body(Body::from(body))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let value: Value =
            serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert!(value["error"].is_string());
    }
}
#[tokio::test]
async fn geocoder_missing_key_keeps_manual_setup_possible() {
    let (status, value) = request(
        "/api/v1/geocode",
        Some(json!({"query":"222 W Merchandise Mart Plaza, Chicago"})),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(value["error"].as_str().unwrap().contains("map pin"));
}

#[tokio::test]
async fn disabled_divvy_station_preserves_saved_selection_as_not_connected() {
    let mut q = query();
    q["selections"][0]["place_id"] =
        json!("divvy:shared_station:a3a5428e-a135-11e9-9cda-0a87ae2ba916");
    let (_, board) = request("/api/v1/board/query", Some(q)).await;
    assert_eq!(board["cards"][0]["state"], "not_connected");
    assert_eq!(board["cards"][0]["kind"], "shared_station");
    assert_eq!(board["cards"][0]["provider_id"], "divvy");
    assert!(board["cards"][0].get("availability").is_none());
}

#[tokio::test]
async fn only_display_routes_serve_the_application_shell() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    std::fs::write(path.join("index.html"), "Test app").unwrap();
    let app = router(
        AppState::new(Settings::default()).unwrap(),
        Some(path.into()),
    );
    for uri in [
        "/",
        "/display",
        "/display/",
        "/index.html",
        "/display?mode=live",
    ] {
        let response = app
            .clone()
            .oneshot(Request::get(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
        assert_eq!(response.headers()["cache-control"], "no-cache");
        assert!(
            response.headers()["content-type"]
                .to_str()
                .unwrap()
                .contains("text/html")
        );
        assert_eq!(
            response.into_body().collect().await.unwrap().to_bytes(),
            "Test app"
        );
    }
}

#[tokio::test]
async fn unlisted_files_and_unknown_routes_return_non_cacheable_json_404() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    std::fs::create_dir(path.join("assets")).unwrap();
    std::fs::create_dir(path.join("fonts")).unwrap();
    for file in [
        "index.html",
        ".env",
        "notes.txt",
        "fonts/notes.txt",
        "assets/settings.js",
        "assets/index-12345678.js.map",
    ] {
        std::fs::write(path.join(file), "private fixture").unwrap();
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(path.join("notes.txt"), path.join("privacy.html")).unwrap();
        std::os::unix::fs::symlink(path.join("notes.txt"), path.join("assets/link-12345678.js"))
            .unwrap();
    }
    let app = router(
        AppState::new(Settings::default()).unwrap(),
        Some(path.into()),
    );
    for uri in [
        "/api/unknown",
        "/unknown",
        "/display/unknown",
        "/.env",
        "/notes.txt",
        "/fonts/notes.txt",
        "/assets/settings.js",
        "/assets/index-12345678.js.map",
        "/assets/missing-12345678.js",
        "/privacy.html",
        "/assets/link-12345678.js",
    ] {
        let response = app
            .clone()
            .oneshot(Request::get(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{uri}");
        assert_eq!(response.headers()["content-type"], "application/json");
        assert_eq!(response.headers()["cache-control"], "no-store");
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"error":"Endpoint not found."})
        );
    }
}

#[tokio::test]
async fn public_resources_preserve_their_cache_policy() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    std::fs::create_dir(path.join("assets")).unwrap();
    std::fs::create_dir(path.join("fonts")).unwrap();
    let files = [
        "favicon.svg",
        "favicon.ico",
        "apple-touch-icon.png",
        "privacy.html",
        "data-notices.html",
        "sw.js",
        "fonts/dm-sans-latin-variable.woff2",
        "fonts/manrope-latin-variable.woff2",
        "fonts/big-shoulders-latin-variable.woff2",
        "fonts/inter-latin-variable.woff2",
        "fonts/DM-Sans-OFL.txt",
        "fonts/Manrope-OFL.txt",
        "fonts/Big-Shoulders-OFL.txt",
        "fonts/Inter-OFL.txt",
        "assets/maplibre-gl-worker-Ab_1-345.js",
        "assets/index-12345678.css",
    ];
    for file in files {
        std::fs::write(path.join(file), file).unwrap();
    }
    let app = router(
        AppState::new(Settings::default()).unwrap(),
        Some(path.into()),
    );
    for file in files {
        let response = app
            .clone()
            .oneshot(
                Request::get(format!("/{file}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{file}");
        match file {
            "favicon.ico" => assert_eq!(response.headers()["content-type"], "image/x-icon"),
            "apple-touch-icon.png" => assert_eq!(response.headers()["content-type"], "image/png"),
            _ => {}
        }
        let cache = if file.starts_with("assets/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        assert_eq!(response.headers()["cache-control"], cache);
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        assert_eq!(
            response.into_body().collect().await.unwrap().to_bytes(),
            file
        );
    }
}

#[tokio::test]
async fn apple_icon_aliases_only_serve_the_canonical_png() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let aliases = [
        "/apple-touch-icon-precomposed.png",
        "/apple-touch-icon-180x180.png",
        "/apple-touch-icon-240x240-precomposed.png",
    ];
    std::fs::write(root.join("apple-touch-icon.png"), b"canonical").unwrap();
    for path in aliases {
        std::fs::write(root.join(&path[1..]), b"unlisted").unwrap();
    }
    let app = router(
        AppState::new(Settings::default()).unwrap(),
        Some(root.into()),
    );
    for path in aliases {
        let res = app
            .clone()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()["content-type"], "image/png");
        assert_eq!(res.headers()["cache-control"], "no-cache");
        assert_eq!(
            res.into_body().collect().await.unwrap().to_bytes(),
            "canonical"
        );
    }
    let res = app
        .oneshot(
            Request::get("/apple-touch-icon-backup.png")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn both_catalog_routes_revalidate_and_exhausted_board_slots_offer_a_retry() {
    let state = AppState::new(Settings::default()).unwrap();
    let app = router(state.clone(), None);
    let tag = app
        .clone()
        .oneshot(Request::get("/api/v1/catalog").body(Body::empty()).unwrap())
        .await
        .unwrap()
        .headers()["etag"]
        .clone();
    let version = state.cache.read().await.catalog.data.version.clone();
    for path in [
        "/api/v1/catalog".to_owned(),
        format!("/catalog/{version}/places.json"),
    ] {
        let res = app
            .clone()
            .oneshot(
                Request::get(path)
                    .header("if-none-match", &tag)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_MODIFIED);
        assert!(
            res.headers()["vary"]
                .to_str()
                .unwrap()
                .contains("Accept-Encoding")
        );
        assert!(
            res.into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes()
                .is_empty()
        );
    }
    let _busy = state.slots.acquire_many(4).await.unwrap();
    let response = app
        .oneshot(
            Request::post("/api/v1/board/query")
                .header("content-type", "application/json")
                .body(Body::from(query().to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(response.headers().contains_key("retry-after"));
}

#[tokio::test]
async fn quota_is_shared_across_connections_and_survives_restart() {
    use near_and_next_server::quota::reserve;
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().to_owned();
    let (a, b) = tokio::join!(
        reserve(dir.clone(), "cta", 1, 0),
        reserve(dir.clone(), "cta", 1, 0)
    );
    let mut waits = [a.unwrap(), b.unwrap()];
    waits.sort();
    assert_eq!(waits[0], 0);
    assert!(waits[1] > 86000);
    assert!(reserve(dir.clone(), "cta", 1, 0).await.unwrap() > 86000);
    assert!(reserve(dir.clone(), "cta_positions", 1, 0).await.unwrap() > 86000);
    assert_eq!(
        reserve(dir.clone(), "cta_positions", 2, 60).await.unwrap(),
        0
    );
    assert!(reserve(dir.clone(), "cta", 2, 0).await.unwrap() > 86000);
    assert!(reserve(dir.clone(), "geocode", 0, 0).await.unwrap() > 0);
    assert_eq!(reserve(dir, "geocode", 1, 0).await.unwrap(), 0);
}

#[tokio::test]
async fn stateless_updates_validate_revisions_and_elide_unchanged_cards() {
    let path = "/api/v1/board/updates";
    let (status, first) = request(path, Some(json!({"query":query()}))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        first["metadata"]["cards"][0]["place"]["name"],
        "Merchandise Mart"
    );
    assert_eq!(first["revisions"].as_array().unwrap().len(), 3);
    let (_, delta) = request(
        path,
        Some(json!({"query":query(),"revisions":first["revisions"]})),
    )
    .await;
    assert_eq!(delta["cards"], json!([null]));
    assert!(delta.get("metadata").is_none());
    assert!(delta.get("positions").is_none());
    assert_eq!(
        request(path, Some(json!({"query":query(),"revisions":["wrong"]})))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn discovery_is_geographic_paginated_and_does_not_echo_an_origin() {
    let origin = json!({"lat":41.939751,"lon":-87.65338});
    let path = "/api/v1/nearby";
    let (status, first) = request(path, Some(json!({"origin":origin,"radius_m":2000}))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(first["places"].as_array().unwrap().len(), 100);
    assert!(first.get("origin").is_none());
    let (_, second) = request(
        path,
        Some(json!({"origin":origin,"radius_m":2000,"offset":100})),
    )
    .await;
    assert_eq!(second["total"], first["total"]);
    assert!(!second["places"].as_array().unwrap().is_empty());
    assert!(
        second["places"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| !first["places"].as_array().unwrap().contains(p))
    );
    let (_, filtered) = request(
        path,
        Some(json!({"origin":origin,"radius_m":800,"kind":"rail_station","search":"belmont"})),
    )
    .await;
    assert_eq!(filtered["places"][0]["id"], "cta:rail_station:41320");
    for body in [
        json!({"origin":origin,"radius_m":80001}),
        json!({"origin":origin,"radius_m":80000,"suggestions":true}),
        json!({"origin":{"lat":0,"lon":0},"radius_m":2000}),
    ] {
        assert_eq!(request(path, Some(body)).await.0, StatusCode::BAD_REQUEST);
    }
}

#[cfg(not(has_route_tiles))]
#[tokio::test]
async fn bootstrap_build_does_not_advertise_nonexistent_tiles() {
    let app = router(AppState::new(Settings::default()).unwrap(), None);
    let request = Request::builder()
        .uri("/api/v1/routes")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        app.oneshot(request).await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
}

#[cfg(has_route_tiles)]
#[tokio::test]
async fn route_tiles_are_small_immutable_and_version_scoped() {
    let (_, manifest) = request("/api/v1/routes", None).await;
    let version = manifest["version"].as_str().unwrap();
    let app = router(AppState::new(Settings::default()).unwrap(), None);
    let url = |version: &str| {
        Request::builder()
            .uri(format!("/api/v1/tiles/{version}/12/1050/1521"))
            .body(Body::empty())
            .unwrap()
    };
    let tile = app.clone().oneshot(url(version)).await.unwrap();
    assert_eq!(tile.status(), StatusCode::OK);
    assert!(
        tile.headers()["cache-control"]
            .to_str()
            .unwrap()
            .contains("immutable")
    );
    assert_eq!(
        tile.headers()["content-type"],
        "application/vnd.mapbox-vector-tile"
    );
    let size = tile.into_body().collect().await.unwrap().to_bytes().len();
    assert!((100..100_000).contains(&size));
    assert_eq!(
        app.oneshot(url("outdated")).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
}
